import type { HomeAssistant } from "../../types/ha";

/** Helman's public element that opens a device's detail for an entity (Scarfsail/hass-helman). */
export const HELMAN_ENTITY_DETAIL_TAG = "helman-entity-detail";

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
    devices: ElectricityDevice[];
}

export interface ElectricityDevice {
    id: string;
    name: string;
    icon: string | null;
    powerEntityId: string | null;
    /** The power is Helman's estimate, not a reading. */
    isEstimated: boolean;
    switchEntityId: string | null;
    coverEntityId: string | null;
    areaIds: string[];
    /** The one of its areas its own power counts in. */
    countedAreaId: string | null;
    isBreaker: boolean;
    roomCircuit: RoomCircuit[];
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

/** Entities of the Helman devices that serve the area, one per device. */
export function getHelmanAreaEntities(areaId: string): readonly string[] {
    return helmanAreas.get(areaId) ?? [];
}

/** Ids of the areas served by the device Helman lists the entity for; empty for any other entity of that device. */
export function getHelmanEntityAreas(entityId: string): string[] {
    return [...helmanAreas].filter(([, entityIds]) => entityIds.includes(entityId)).map(([areaId]) => areaId);
}
