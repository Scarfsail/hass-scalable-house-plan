import type { HomeAssistant } from "../../types/ha";
import type { Room } from "../cards/types";
import type { LocalizeFunction } from "../localize";
import { getHelmanAreaEntities } from "./helman";

/**
 * Get display name for an area by its area_id
 * @param hass - HomeAssistant instance
 * @param areaId - Area registry ID
 * @returns Area name or undefined if not found
 */
export function getAreaName(hass: HomeAssistant, areaId: string): string | undefined {
    return hass.areas?.[areaId]?.name;
}

/**
 * Get icon for an area by its area_id
 * @param hass - HomeAssistant instance
 * @param areaId - Area registry ID
 * @returns Area icon or undefined/null if not found
 */
export function getAreaIcon(hass: HomeAssistant, areaId: string): string | null | undefined {
    return hass.areas?.[areaId]?.icon;
}

/**
 * Get all entity IDs for a given area
 * Hidden entities and entities with an entity category (config, diagnostic) are
 * ignored: never returned, and never a device's main entity.
 * An entity with its own area belongs to that area only. An entity without one
 * belongs to its device's area if it is a main entity of the device (no name of
 * its own) or if the device has no main entity at all.
 * The entities of Helman devices that serve the area are added to these; the
 * rules above don't apply to them.
 * @param hass - HomeAssistant instance
 * @param areaId - Area registry ID
 * @returns Array of entity IDs
 */
export function getAreaEntities(hass: HomeAssistant, areaId: string): string[] {
    if (!hass.entities || !hass.devices) {
        return [];
    }

    // Devices with at least one main entity (unnamed, shown under the device's name)
    const devicesWithMain = new Set<string>();
    for (const entityEntry of Object.values(hass.entities)) {
        if (entityEntry.hidden || entityEntry.entity_category) {
            continue;
        }
        if (entityEntry.device_id && !entityEntry.name) {
            devicesWithMain.add(entityEntry.device_id);
        }
    }

    const entityIds: string[] = [];

    for (const [entityId, entityEntry] of Object.entries(hass.entities)) {
        if (entityEntry.hidden || entityEntry.entity_category) {
            continue;
        }

        // Own area assignment wins over the device's area
        if (entityEntry.area_id) {
            if (entityEntry.area_id === areaId) {
                entityIds.push(entityId);
            }
            continue;
        }

        // Device-based area assignment: main entities only, or all if the device has none
        if (entityEntry.device_id && hass.devices[entityEntry.device_id]?.area_id === areaId) {
            if (!entityEntry.name || !devicesWithMain.has(entityEntry.device_id)) {
                entityIds.push(entityId);
            }
        }
    }

    return [...new Set([...entityIds, ...getHelmanAreaEntities(areaId)])];
}

/**
 * Get the text naming the other areas a shared device serves: up to two names,
 * then the number of the rest
 * @param hass - HomeAssistant instance
 * @param areaIds - All areas the device serves
 * @param roomAreaId - Area of the room the text is shown in, left out of the names
 * @param localize - Localize function
 * @returns Text or undefined if the device doesn't serve several areas
 */
export function getAlsoServesText(
    hass: HomeAssistant,
    areaIds: string[],
    roomAreaId: string | undefined,
    localize: LocalizeFunction
): string | undefined {
    if (areaIds.length < 2) {
        return undefined;
    }

    return shortenAreaNames(hass, areaIds.filter((areaId) => areaId !== roomAreaId), 'entities.also_serves', localize);
}

/** Get the names of the areas in alphabetical order */
export function getSortedAreaNames(hass: HomeAssistant, areaIds: string[]): string[] {
    return areaIds
        .map((areaId) => getAreaName(hass, areaId) ?? areaId)
        .sort((a, b) => a.localeCompare(b));
}

/**
 * Get a text naming areas: up to two names, then the number of the rest
 * @param hass - HomeAssistant instance
 * @param areaIds - Areas to name
 * @param key - Text with {areas}; its `_more` form also has {count}
 * @param localize - Localize function
 * @returns Text
 */
export function shortenAreaNames(hass: HomeAssistant, areaIds: string[], key: string, localize: LocalizeFunction): string {
    const names = getSortedAreaNames(hass, areaIds);

    return localize(names.length > 2 ? `${key}_more` : key)
        .replace('{count}', (names.length - 2).toString())
        .replace('{areas}', () => names.slice(0, 2).join(', '));
}

/**
 * Get display name for a room
 * Returns area name if area is set, otherwise returns room.name
 * @param hass - HomeAssistant instance
 * @param room - Room configuration
 * @returns Display name for the room
 */
export function getRoomName(hass: HomeAssistant, room: Room): string {
    if (room.area) {
        const areaName = getAreaName(hass, room.area);
        if (areaName) {
            return areaName;
        }
    }
    return room.name;
}

/**
 * Get icon for a room
 * Returns area icon if area is set and has icon, otherwise returns default room icon
 * @param hass - HomeAssistant instance
 * @param room - Room configuration
 * @param defaultIcon - Default icon to use if no area icon (default: 'mdi:home')
 * @returns Icon string
 */
export function getRoomIcon(hass: HomeAssistant, room: Room, defaultIcon: string = 'mdi:home'): string {
    if (room.area) {
        const areaIcon = getAreaIcon(hass, room.area);
        if (areaIcon) {
            return areaIcon;
        }
    }
    return defaultIcon;
}
