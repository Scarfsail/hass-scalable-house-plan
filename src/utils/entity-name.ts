import type { HomeAssistant } from "../../types/ha";

/**
 * Returns an entity's own display name (without its device prefix) via HA's
 * `formatEntityName`, falling back to `friendly_name` and then `entityId`.
 */
export function entityDisplayName(hass: HomeAssistant | undefined, entityId: string): string {
    const stateObj = hass?.states?.[entityId];
    if (!hass || !stateObj) return entityId;

    if (typeof hass.formatEntityName === "function") {
        const name = hass.formatEntityName(stateObj, { type: "entity" });
        if (name) return name;
    }

    return stateObj.attributes?.friendly_name || entityId;
}
