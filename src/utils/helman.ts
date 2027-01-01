import type { HomeAssistant } from "../../types/ha";

/** Helman's public element that opens a device's detail for an entity (Scarfsail/hass-helman). */
export const HELMAN_ENTITY_DETAIL_TAG = "helman-entity-detail";

/** What Helman's detail is open for: a device's entity, or the house or one of its sources. */
export type HelmanDetailTarget = { entityId: string; node?: undefined } | { node: "house" | "solar" | "battery" | "grid"; entityId?: undefined };

interface HelmanEntityDetailClass {
    entityIds(hass: HomeAssistant): Promise<ReadonlySet<string>>;
    entityIdsByArea(hass: HomeAssistant): Promise<ReadonlyMap<string, readonly string[]>>;  // Missing in older Helman versions
    electricityTree(hass: HomeAssistant): Promise<ElectricityTree>;  // Missing in older Helman versions
}

/** What a breaker can power in the areas it serves. */
export type RoomCircuit = "lights" | "sockets";

/** The part of Helman's electricity tree the card uses: structure and entity ids, whose states it reads itself. */
export interface ElectricityTree {
    /** The house's raw reading × sign is its consumption; `null` without a house power sensor. */
    housePower: { entityId: string; sign: 1 | -1 } | null;
    /** The sensor of what the house uses beyond all devices; `null` when Helman has none. Missing in older Helman versions. */
    houseUnmeasuredPowerEntityId?: string | null;
    houseModeEntityId: string | null;
    /** `option` is the mode's state of the house mode entity, `color` any CSS colour. Older Helman versions have no icons and colours. */
    houseModes: { id: string; option: string; name: string; icon?: string; color?: string }[];
    /** In chain order: a box is followed by the ones it feeds. */
    boxes: ElectricityBox[];
    devices: ElectricityDevice[];
}

/** A distribution box. */
export interface ElectricityBox {
    id: string;
    displayName: string;
    areaId: string | null;
    /** `backup_line`, `grid_line` or the id of another box. */
    fedBy: string | null;
    /** Whether it works in a power cut; `null` when that is not known. */
    backedUp: boolean | null;
}

export interface ElectricityDevice {
    id: string;
    name: string;
    icon: string | null;
    /** Everything that is this device, to match elements with. */
    entityIds: string[];
    /** The one that opens this device's detail; other entities may be shared with another device. */
    detailEntityId: string;
    powerEntityId: string | null;
    /** The sensor of what it uses beyond the devices under it; `null` when Helman has none. Missing in older Helman versions. */
    unmeasuredPowerEntityId?: string | null;
    /** The power is Helman's estimate, not a reading. */
    isEstimated: boolean;
    switchEntityId: string | null;
    coverEntityId: string | null;
    areaIds: string[];
    /** The one of its areas its own power counts in. */
    countedAreaId: string | null;
    /** The box of the top-level device, also for the devices under it. */
    boxId: string | null;
    isBreaker: boolean;
    roomCircuit: RoomCircuit[];
    /** Ids of the house modes that switch it off. */
    offInModes: string[];
    children: ElectricityDevice[];
}

// Shared by all cards: read once per page load
let helmanEntityIds: Promise<ReadonlySet<string>> | undefined;
let helmanAreasLoad: Promise<void> | undefined;
let helmanElectricity: Promise<ElectricityTree | undefined> | undefined;

// Area id -> one entity per Helman device that serves the area; empty until loaded
let helmanAreas: ReadonlyMap<string, readonly string[]> = new Map();

/** Entity ids that have a Helman device detail. Never resolves when Helman isn't loaded. */
export function loadHelmanEntityIds(hass: HomeAssistant): Promise<ReadonlySet<string>> {
    return helmanEntityIds ??= customElements.whenDefined(HELMAN_ENTITY_DETAIL_TAG)
        .then((ctor) => (ctor as unknown as HelmanEntityDetailClass).entityIds(hass))
        .catch(() => new Set<string>());
}

/** Loads the areas Helman's devices serve. Never resolves when Helman isn't loaded; a failed lookup leaves them empty. */
export function loadHelmanAreas(hass: HomeAssistant): Promise<void> {
    return helmanAreasLoad ??= customElements.whenDefined(HELMAN_ENTITY_DETAIL_TAG)
        .then((ctor) => (ctor as unknown as HelmanEntityDetailClass).entityIdsByArea(hass))
        .then((areas) => { helmanAreas = areas; })
        .catch(() => {});
}

/** Helman's electricity tree; `undefined` when it can't be read or has no devices. Never resolves when Helman isn't loaded. */
export function loadHelmanElectricity(hass: HomeAssistant): Promise<ElectricityTree | undefined> {
    return helmanElectricity ??= customElements.whenDefined(HELMAN_ENTITY_DETAIL_TAG)
        .then((ctor) => (ctor as unknown as HelmanEntityDetailClass).electricityTree(hass))
        .then((tree) => tree.devices.length > 0 ? tree : undefined)
        .catch(() => undefined);
}

/** Whether Helman has the house icon and the source pills, `helman-house-status`; an older version doesn't. Known once its electricity tree is loaded. */
export function hasHelmanHouseStatus(): boolean {
    return customElements.get("helman-house-status") !== undefined;
}

/** Entities of the Helman devices that serve the area, one per device. */
export function getHelmanAreaEntities(areaId: string): readonly string[] {
    return helmanAreas.get(areaId) ?? [];
}

/** Ids of the areas served by the device Helman lists the entity for; empty for any other entity of that device. */
export function getHelmanEntityAreas(entityId: string): string[] {
    return [...helmanAreas].filter(([, entityIds]) => entityIds.includes(entityId)).map(([areaId]) => areaId);
}
