import type { HomeAssistant } from "../../types/ha";
import type { ElectricityViewConfig, Room } from "../cards/types";
import type { ElectricityDevice, ElectricityTree, RoomCircuit } from "./helman";
import { shortenNumberAndAddPrefixUnits } from "./shortenNumberAndAddPrefixUnits";

/** Defaults of the card's `electricity_view` option. */
const ELECTRICITY_VIEW_DEFAULTS: Required<ElectricityViewConfig> = {
    position: "bottom_right",
    offset_x: 2,
    offset_y: 3,
    return_after: 2,
    limits: [50, 300, 1000],
};

/** For display only: totals add up the readings, whatever the state. */
export type DeviceState = "no_power" | "unreachable" | "cut" | "using" | "off" | "idle" | "unknown";

/** Room colours, by the limit reached. */
export const LIMIT_COLORS = ["#ffc83d", "#ff9124", "#ff5136"];

/** For a device without an icon of its own. */
export const DEFAULT_DEVICE_ICON = "mdi:power-plug";

/** Power units a reading converts from, to W; any other is no reading. */
const WATTS: Record<string, number> = { w: 1, kw: 1000, mw: 1_000_000 };

/** From this reading (W) a device is using power. */
const USING_FROM_W = 1;

const ROOM_CIRCUITS: RoomCircuit[] = ["lights", "sockets"];

type States = HomeAssistant["states"];

export interface PowerTotal {
    power: number;
    /** More than half of it is Helman's estimate. */
    isEstimated: boolean;
}

export interface DeviceReading {
    device: ElectricityDevice;
    state: DeviceState;
    /** Its power sensor in W; `null` without a readable one. */
    power: number | null;
    /** What it uses itself, beyond the devices under it; `null` for a parent without a power sensor. */
    ownPower: number | null;
}

export interface RoomElectricity {
    total: PowerTotal;
    /** The device that uses the most in the room. */
    largest?: DeviceReading;
    /** What a switched-off breaker leaves without power; `everything` replaces the single circuits. */
    withoutPower: (RoomCircuit | "everything")[];
}

export interface ElectricityModel {
    /** Every device, parents before their children. */
    devices: DeviceReading[];
    /** By room index; `undefined` for a room without an area. */
    rooms: (RoomElectricity | undefined)[];
    /** Devices that serve several areas without counting in one of them, the largest first. */
    shared: { total: PowerTotal; devices: DeviceReading[] };
}

/** The card's `electricity_view` with the defaults of what is missing or left empty, and always three limits. */
export function getElectricityViewOptions(config?: ElectricityViewConfig | null): Required<ElectricityViewConfig> {
    const defaults = ELECTRICITY_VIEW_DEFAULTS;
    return {
        position: config?.position ?? defaults.position,
        offset_x: config?.offset_x ?? defaults.offset_x,
        offset_y: config?.offset_y ?? defaults.offset_y,
        return_after: config?.return_after ?? defaults.return_after,
        limits: defaults.limits.map((limit, index) => config?.limits?.[index] ?? limit),
    };
}

/** Everything the electricity view shows, from Helman's tree and the current states. */
export function computeElectricity(tree: ElectricityTree, states: States, rooms: Room[]): ElectricityModel {
    const devices = readDevices(tree.devices, states);
    const planAreaIds = new Set(rooms.map((room) => room.area));
    const shared = devices
        .filter(({ device, ownPower }) => ownPower !== null && device.countedAreaId === null
            && device.areaIds.length > 1 && device.areaIds.some((areaId) => planAreaIds.has(areaId)))
        .sort((a, b) => b.ownPower! - a.ownPower!);
    return {
        devices,
        rooms: rooms.map((room) => room.area ? computeRoom(devices, room.area) : undefined),
        shared: { total: sumOwnPower(shared), devices: shared },
    };
}

/** The power of one room's area, the same as in the whole model. */
export function getAreaPower(tree: ElectricityTree, states: States, areaId: string): PowerTotal {
    // A parent serves its children's areas too, so nothing under the others counts here
    const devices = readDevices(tree.devices.filter((device) => device.areaIds.includes(areaId)), states);
    return sumOwnPower(devices.filter(({ device }) => device.countedAreaId === areaId));
}

/** The house's consumption; `undefined` without a reading. */
export function getHousePower({ housePower }: ElectricityTree, states: States): PowerTotal | undefined {
    const power = housePower && readPower(states, housePower.entityId);
    return power === null ? undefined : { power: power * housePower!.sign, isEstimated: false };
}

/** How many of the limits the power reaches: 0 is none, 3 is all. */
export function getPowerLevel(power: number, limits: number[]): number {
    return limits.filter((limit) => power >= limit).length;
}

/** "661 W", "1.6 kW", and with "≈" in front when it is estimated. */
export function formatPower({ power, isEstimated }: PowerTotal): string {
    const { value, units } = shortenNumberAndAddPrefixUnits(Math.round(power), "W");
    return `${isEstimated ? "≈ " : ""}${value.toFixed(units === "W" ? 0 : 1)} ${units}`;
}

function computeRoom(devices: DeviceReading[], areaId: string): RoomElectricity {
    const counted = devices.filter(({ device }) => device.countedAreaId === areaId);
    const breakers = devices.filter(({ device }) => device.isBreaker && device.areaIds.includes(areaId));
    const breakersFor = (circuit: RoomCircuit) => breakers.filter(({ device }) => device.roomCircuit.includes(circuit));
    const isCut = ({ state }: DeviceReading) => state === "cut";
    const isDead = ROOM_CIRCUITS.every((circuit) => breakersFor(circuit).length > 0 && breakersFor(circuit).every(isCut));
    return {
        total: sumOwnPower(counted),
        largest: counted.reduce<DeviceReading | undefined>(
            (largest, reading) => (reading.ownPower ?? 0) > (largest?.ownPower ?? 0) ? reading : largest, undefined),
        withoutPower: isDead ? ["everything"] : ROOM_CIRCUITS.filter((circuit) => breakersFor(circuit).some(isCut)),
    };
}

function sumOwnPower(devices: DeviceReading[]): PowerTotal {
    const sum = (readings: DeviceReading[]) => readings.reduce((total, { ownPower }) => total + (ownPower ?? 0), 0);
    const power = sum(devices);
    const estimated = sum(devices.filter(({ device }) => device.isEstimated));
    return { power, isEstimated: estimated > 0 && estimated > power / 2 };
}

/**
 * The devices with everything under them. The own power follows the Areas view of
 * Helman's card (`_ownParts` in its house-devices-section.ts), so that the totals agree.
 */
function readDevices(devices: ElectricityDevice[], states: States): DeviceReading[] {
    const readings: DeviceReading[] = [];
    /** Returns what the device and those under it account for. */
    const read = (device: ElectricityDevice, isCutAbove: boolean): number => {
        const controlId = device.switchEntityId ?? device.coverEntityId;
        const isOff = controlId !== null && states[controlId]?.state === "off";
        const cuts = isOff && (device.isBreaker || device.children.length > 0);
        const power = device.powerEntityId === null ? null : readPower(states, device.powerEntityId);
        const watchedId = controlId ?? device.powerEntityId;

        let state: DeviceState;
        if (isCutAbove) state = "no_power";
        else if (watchedId !== null && !isReadable(states, watchedId)) state = "unreachable";
        else if (cuts) state = "cut";
        else if (power !== null && power >= USING_FROM_W) state = "using";
        else if (isOff) state = "off";
        else if (power !== null) state = "idle";
        else state = "unknown";

        const reading: DeviceReading = { device, state, power, ownPower: null };
        readings.push(reading);

        const under = device.children.reduce((sum, child) => sum + read(child, isCutAbove || cuts), 0);
        if (device.children.length === 0) reading.ownPower = power ?? 0;
        else if (device.powerEntityId !== null) reading.ownPower = Math.max(0, (power ?? 0) - under);
        return under + (reading.ownPower ?? 0);
    };
    devices.forEach((device) => read(device, false));
    return readings;
}

function isReadable(states: States, entityId: string): boolean {
    const state = states[entityId]?.state;
    return !!state && state !== "unavailable" && state !== "unknown";
}

function readPower(states: States, entityId: string): number | null {
    if (!isReadable(states, entityId)) return null;
    const { state, attributes } = states[entityId];
    const unit: string | undefined = attributes.unit_of_measurement;
    // Without a unit it is W; mW is not MW
    const factor = !unit ? 1 : unit === "mW" ? undefined : WATTS[unit.toLowerCase()];
    const value = parseFloat(state);
    return factor === undefined || !Number.isFinite(value) ? null : value * factor;
}
