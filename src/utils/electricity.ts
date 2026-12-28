import type { HomeAssistant } from "../../types/ha";
import type { ElectricityViewConfig, ElementDefaultConfig, PlanConfig, Room } from "../cards/types";
import { entityDisplayName } from "./entity-name";
import type { ElectricityBox, ElectricityDevice, ElectricityTree, RoomCircuit } from "./helman";
import { getElementEntityIds, getInfoBoxClimateIds, getPlacedEntityIds } from "./room-entity-helpers";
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

/** The supply lines that can feed a distribution box, besides another box. */
const SUPPLY_LINES = ["backup_line", "grid_line"] as const;

/** What is listed in a room's tree although Helman doesn't know it. */
const POWERED_DOMAINS = ["light", "switch", "fan", "climate", "media_player"];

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
    parent?: DeviceReading;
    children: DeviceReading[];
}

export interface BoxReading {
    box: ElectricityBox;
    /** Where it is on the plan; `undefined` without an area, or with one that is not there. */
    roomIndex?: number;
    /** All its breakers are unreachable and nothing in it uses power. That may be a fault too, so never "off". */
    isUnreachable: boolean;
    breakerCount: number;
    /** Of its own devices, without the boxes it feeds. */
    total: PowerTotal;
    /** The line or the box that feeds it. */
    fedBy?: (typeof SUPPLY_LINES)[number] | BoxReading;
    feeds: BoxReading[];
}

export interface RoomElectricity {
    total: PowerTotal;
    /** The device that uses the most in the room. */
    largest?: DeviceReading;
    /** What a switched-off breaker leaves without power; `everything` replaces the single circuits. */
    withoutPower: (RoomCircuit | "everything")[];
    hasBox: boolean;
}

export interface ElectricityModel {
    /** Every device, parents before their children. */
    devices: DeviceReading[];
    /** By room index; `undefined` for a room without an area. */
    rooms: (RoomElectricity | undefined)[];
    /** Devices that serve several areas without counting in one of them, the largest first. */
    shared: { total: PowerTotal; devices: DeviceReading[] };
    /** In Helman's order: a box is followed by the ones it feeds. */
    boxes: BoxReading[];
    houseMode?: ElectricityTree["houseModes"][number];
}

/** What a device's row and its icon show: a word, or the power, which is `null` when it is not known. */
export interface DeviceStatus {
    text: "on" | "off" | "no_power" | "unreachable" | "power";
    power: PowerTotal | null;
    tone: "using" | "on" | "warning" | "muted";
}

/** What is under a device's name. */
export type DeviceNote =
    | { type: "own_breaker" | "smart_plug" | "not_reachable" }
    | { type: "off_in_mode"; mode: string }
    | { type: "rooms"; areaIds: string[] }
    | { type: "feeds"; power: PowerTotal | null; roomCount: number };

/** A row of the tree, with what is under it. */
export interface DeviceNode {
    device: ElectricityDevice;
    status: DeviceStatus;
    notes: DeviceNote[];
    children: DeviceNode[];
    /** What it reads beyond the devices under it. */
    otherThings?: {
        power: PowerTotal;
        /** Where it counts when that is not this room: an area, or `null` for none. */
        countedElsewhere?: string | null;
    };
    /** The devices under it that are not in this room. */
    elsewhere?: { nodes: DeviceNode[]; roomCount: number };
}

export interface TreeSection {
    heading: BoxReading | "no_box" | "not_in_helman";
    nodes: DeviceNode[];
}

/** An element of the room that belongs to a device. */
export interface PlacedDevice {
    plan: PlanConfig;
    device: ElectricityDevice;
    status: DeviceStatus;
    /** All devices that share its entity, `device` first. */
    deviceIds: string[];
}

export interface RoomTree {
    /** The room's devices with nothing under them; those in an unknown state are in none. */
    counts: Record<"using" | "idle" | "without_power" | "unreachable", number>;
    sections: TreeSection[];
    /** The boxes in the room, with their devices from all rooms. */
    boxes: { reading: BoxReading; nodes: DeviceNode[] }[];
    placed: PlacedDevice[];
}

/** The selected row. `boxId` is set in the list of a box in the room, where the same device can be again. */
export interface DeviceSelection {
    deviceId: string;
    boxId?: string;
}

/** The breaker or box shown on the plan. */
export type PlanTarget = { deviceId: string } | { boxId: string };

export interface PlanHighlight {
    /** The breaker; a box is the last of `boxes`. */
    device?: ElectricityDevice;
    /** The way to it, from the box that feeds the others. */
    boxes: ElectricityBox[];
    /** Rooms of those boxes in the same order, without the boxes that are not on the plan. */
    boxRooms: number[];
    /** Rooms it powers. */
    rooms: number[];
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
    const boxes = readBoxes(tree.boxes, devices, rooms);
    const planAreaIds = new Set(rooms.map((room) => room.area));
    const shared = devices
        .filter(({ device, ownPower }) => ownPower !== null && device.countedAreaId === null
            && device.areaIds.length > 1 && device.areaIds.some((areaId) => planAreaIds.has(areaId)))
        .sort((a, b) => b.ownPower! - a.ownPower!);
    return {
        devices,
        rooms: rooms.map((room, index) => room.area ? computeRoom(devices, boxes, room.area) : undefined),
        shared: { total: sumOwnPower(shared), devices: shared },
        boxes,
        houseMode: tree.houseModes.find(({ option }) => option === states[tree.houseModeEntityId ?? ""]?.state),
    };
}

/** One room's devices from the distribution box down, the boxes in the room and the devices to place in its picture. */
export function computeRoomTree(model: ElectricityModel, hass: HomeAssistant, room: Room, elementDefaults?: ElementDefaultConfig[]): RoomTree {
    const placedEntityIds = new Set([...getPlacedEntityIds(room.entities), ...getInfoBoxClimateIds(hass, room, elementDefaults)]);
    const isInRoom = ({ device }: DeviceReading) =>
        device.areaIds.includes(room.area!) || device.entityIds.some((id) => placedEntityIds.has(id));
    const isShown = (reading: DeviceReading): boolean => isInRoom(reading) || reading.children.some(isShown);
    const topLevel = model.devices.filter(({ parent }) => !parent).sort(byCircuit);
    const boxOf = ({ device }: DeviceReading) => model.boxes.find(({ box }) => box.id === device.boxId);

    const shown = topLevel.filter(isShown);
    const sections: TreeSection[] = [...model.boxes, undefined].map((box) => ({
        heading: box ?? "no_box",
        nodes: shown.filter((reading) => boxOf(reading) === box).map((reading) => createNode(model, reading, { room, isShown })),
    }));
    const unknownToHelman = [...placedEntityIds].filter((id) =>
        POWERED_DOMAINS.includes(id.split(".")[0]) && !model.devices.some(({ device }) => device.entityIds.includes(id)));
    sections.push({
        heading: "not_in_helman",
        nodes: readDevices(unknownToHelman.map((id) => toDevice(hass, id)), hass.states).map((reading) => createNode(model, reading)),
    });

    const states = model.devices.filter((reading) => reading.children.length === 0 && isInRoom(reading)).map(({ state }) => state);
    const count = (...counted: DeviceState[]) => states.filter((state) => counted.includes(state)).length;
    return {
        counts: {
            using: count("using"),
            idle: count("off", "idle"),
            without_power: count("no_power", "cut"),
            unreachable: count("unreachable"),
        },
        sections: sections.filter(({ nodes }) => nodes.length > 0),
        boxes: model.boxes.filter(({ box }) => box.areaId !== null && box.areaId === room.area).map((reading) => ({
            reading,
            nodes: topLevel.filter((device) => boxOf(device) === reading).map((device) => createNode(model, device, { withRooms: true })),
        })),
        placed: room.entities.flatMap((element): PlacedDevice[] => {
            // The element's own entity before its control
            const sharing = getElementEntityIds(element)
                .map((id) => model.devices.filter(({ device }) => device.entityIds.includes(id)))
                .find((devices) => devices.length > 0);
            return sharing && typeof element !== "string" ? [{
                plan: element.plan!,
                device: sharing[0].device,
                status: getStatus(sharing[0]),
                deviceIds: sharing.map(({ device }) => device.id),
            }] : [];
        }),
    };
}

/** Only the way to one device, out of the room's tree or of a box's list. */
export function getBranch(model: ElectricityModel, tree: RoomTree, deviceId: string): TreeSection {
    const way = getWay(model, deviceId);
    if (way.length === 0) {
        const nodes = tree.sections.flatMap((section) => section.nodes).filter(({ device }) => device.id === deviceId);
        return { heading: "not_in_helman", nodes };
    }
    const nodes = way.reduceRight<DeviceNode[]>((under, reading) => [{ ...createNode(model, reading), children: under }], []);
    return { heading: model.boxes.find(({ box }) => box.id === way[0].device.boxId) ?? "no_box", nodes };
}

/** Ids of the device and of everything above it. */
export function getWayIds(model: ElectricityModel, deviceId: string): Set<string> {
    return new Set([deviceId, ...getWay(model, deviceId).map(({ device }) => device.id)]);
}

/** Ids of the device and of everything under it. */
export function getIdsUnder(model: ElectricityModel, deviceId: string): Set<string> {
    const reading = model.devices.find(({ device }) => device.id === deviceId);
    return new Set([deviceId, ...(reading ? getAllUnder(reading) : []).map(({ device }) => device.id)]);
}

/** What a breaker or a box powers, and the boxes on the way to it. */
export function computeHighlight(model: ElectricityModel, rooms: Room[], target: PlanTarget): PlanHighlight {
    const device = "deviceId" in target ? model.devices.find((reading) => reading.device.id === target.deviceId)!.device : undefined;
    const boxId = "boxId" in target ? target.boxId : device!.boxId;
    const way = getBoxWay(model.boxes.find(({ box }) => box.id === boxId));

    const fedBoxes = device ? [] : getFedBoxes(way[way.length - 1]).map(({ box }) => box.id);
    const powered = device ? [device] : model.devices.map((reading) => reading.device).filter((item) => fedBoxes.includes(item.boxId!));
    const areaIds = new Set(powered.flatMap((item) => item.areaIds));
    return {
        device,
        boxes: way.map(({ box }) => box),
        boxRooms: way.flatMap(({ roomIndex }) => roomIndex ?? []),
        rooms: [...rooms.keys()].filter((index) => areaIds.has(rooms[index].area!)),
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

function computeRoom(devices: DeviceReading[], boxes: BoxReading[], areaId: string): RoomElectricity {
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
        hasBox: boxes.some(({ box }) => box.areaId === areaId),
    };
}

function readBoxes(boxes: ElectricityBox[], devices: DeviceReading[], rooms: Room[]): BoxReading[] {
    const readings = boxes.map((box): BoxReading => {
        const inBox = devices.filter(({ device }) => device.boxId === box.id);
        const breakers = inBox.filter(({ device }) => device.isBreaker);
        const roomIndex = rooms.findIndex(({ area }) => area && area === box.areaId);
        return {
            box,
            roomIndex: roomIndex < 0 ? undefined : roomIndex,
            isUnreachable: breakers.length > 0 && breakers.every(({ state }) => state === "unreachable")
                && !inBox.some(({ state }) => state === "using"),
            breakerCount: breakers.length,
            total: sumOwnPower(inBox),
            feeds: [],
        };
    });
    for (const reading of readings) {
        const { fedBy } = reading.box;
        reading.fedBy = SUPPLY_LINES.find((line) => line === fedBy) ?? readings.find(({ box }) => box.id === fedBy);
        reading.feeds = readings.filter(({ box }) => box.fedBy === reading.box.id);
    }
    return readings;
}

/** The box and those that feed it, the first one first. Boxes can feed each other in a circle. */
function getBoxWay(reading: BoxReading | undefined): BoxReading[] {
    const way: BoxReading[] = [];
    for (let box = reading; box && !way.includes(box); box = typeof box.fedBy === "object" ? box.fedBy : undefined) way.unshift(box);
    return way;
}

/** The box and those below it. */
function getFedBoxes(reading: BoxReading): BoxReading[] {
    const fed = new Set([reading]);
    // The set grows while it is read
    for (const box of fed) box.feeds.forEach((next) => fed.add(next));
    return [...fed];
}

/** The device and those above it, the top-level one first. */
function getWay(model: ElectricityModel, deviceId: string): DeviceReading[] {
    const way: DeviceReading[] = [];
    for (let reading = model.devices.find(({ device }) => device.id === deviceId); reading; reading = reading.parent) way.unshift(reading);
    return way;
}

function getAllUnder(reading: DeviceReading): DeviceReading[] {
    return reading.children.flatMap((child) => [child, ...getAllUnder(child)]);
}

/** An entity of the plan as a device, so that it gets the same states. */
function toDevice(hass: HomeAssistant, entityId: string): ElectricityDevice {
    return {
        id: entityId, name: entityDisplayName(hass, entityId), icon: null, entityIds: [entityId], detailEntityId: entityId,
        powerEntityId: null, isEstimated: false, switchEntityId: entityId, coverEntityId: null, areaIds: [], countedAreaId: null,
        boxId: null, isBreaker: false, roomCircuit: [], offInModes: [], children: [],
    };
}

interface NodeOptions {
    /** Which of the devices under it are shown at once, the rest are `elsewhere`. Without it nothing is under the row. */
    isShown?: (reading: DeviceReading) => boolean;
    room?: Room;
    /** Name its rooms under the name. */
    withRooms?: boolean;
}

function createNode(model: ElectricityModel, reading: DeviceReading, options: NodeOptions = {}): DeviceNode {
    const { device, ownPower, state } = reading;
    const { room, isShown, withRooms = false } = options;
    const node: DeviceNode = { device, status: getStatus(reading), notes: getNotes(model, reading, withRooms), children: [] };
    if (!isShown) return node;

    const children = [...reading.children].sort(byPower);
    const elsewhere = children.filter((child) => !isShown(child));
    node.children = children.filter(isShown).map((child) => createNode(model, child, options));
    // A meter behind a cut keeps its old reading
    if (children.length > 0 && ownPower !== null && ownPower >= USING_FROM_W && state !== "cut" && state !== "no_power") {
        node.otherThings = {
            power: { power: ownPower, isEstimated: device.isEstimated },
            countedElsewhere: device.countedAreaId === room?.area ? undefined : device.countedAreaId,
        };
    }
    if (elsewhere.length > 0) {
        node.elsewhere = {
            nodes: elsewhere.map((child) => createNode(model, child, { room, isShown: () => true, withRooms: true })),
            roomCount: new Set(elsewhere.flatMap((child) => child.device.areaIds)).size,
        };
    }
    return node;
}

/** A breaker for rooms or for several devices; any other breaker is one appliance's own. */
function isDistributing(device: ElectricityDevice): boolean {
    return device.isBreaker && (device.children.length > 0 || device.roomCircuit.length > 0);
}

function getStatus(reading: DeviceReading): DeviceStatus {
    const { device, state } = reading;
    if (state === "no_power") return { text: "no_power", power: null, tone: "warning" };
    if (state === "unreachable") return { text: "unreachable", power: null, tone: "muted" };
    if (state === "cut") return { text: "off", power: null, tone: "warning" };
    if (isDistributing(device)) {
        const hasControl = getControlId(device) !== null;
        return { text: hasControl ? "on" : "power", power: hasControl ? null : getTotal(reading), tone: "on" };
    }
    if (state === "using") return { text: "power", power: getTotal(reading), tone: "using" };
    if (state === "off") return { text: "off", power: null, tone: "muted" };
    return { text: "power", power: state === "idle" ? { power: 0, isEstimated: false } : null, tone: "muted" };
}

function getNotes(model: ElectricityModel, reading: DeviceReading, withRooms: boolean): DeviceNote[] {
    const { device } = reading;
    const { text, tone } = getStatus(reading);
    const notes: DeviceNote[] = [];
    if (withRooms) {
        if (device.areaIds.length > 0) notes.push({ type: "rooms", areaIds: device.areaIds });
    } else if (tone === "on") {
        // Without a control the total is beside the name already
        const power = text === "on" ? getTotal(reading) : null;
        if (power || device.areaIds.length > 0) notes.push({ type: "feeds", power, roomCount: device.areaIds.length });
    } else if (device.isBreaker && !isDistributing(device)) {
        notes.push({ type: "own_breaker" });
    } else if (!device.isBreaker && device.children.length > 0 && device.switchEntityId) {
        notes.push({ type: "smart_plug" });
    }
    if (text === "unreachable") notes.push({ type: "not_reachable" });
    if (text === "off" && model.houseMode && device.offInModes.includes(model.houseMode.id)) {
        notes.push({ type: "off_in_mode", mode: model.houseMode.name });
    }
    return notes;
}

/** What the device and everything under it use: its reading, else the sum of those under it. */
function getTotal(reading: DeviceReading): PowerTotal | null {
    if (reading.power !== null) return { power: reading.power, isEstimated: reading.device.isEstimated };
    const under = getAllUnder(reading);
    return under.some(({ power }) => power !== null) ? sumOwnPower(under) : null;
}

/** Breakers for lights, then for sockets, then everything else. */
function byCircuit(a: DeviceReading, b: DeviceReading): number {
    const rank = ({ device }: DeviceReading) =>
        device.roomCircuit.includes("lights") ? 0 : device.roomCircuit.includes("sockets") ? 1 : 2;
    return rank(a) - rank(b);
}

function byPower(a: DeviceReading, b: DeviceReading): number {
    return (getTotal(b)?.power ?? 0) - (getTotal(a)?.power ?? 0);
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
    const read = (device: ElectricityDevice, isCutAbove: boolean, parent?: DeviceReading): number => {
        const controlId = getControlId(device);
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

        const reading: DeviceReading = { device, state, power, ownPower: null, parent, children: [] };
        readings.push(reading);
        parent?.children.push(reading);

        const under = device.children.reduce((sum, child) => sum + read(child, isCutAbove || cuts, reading), 0);
        if (device.children.length === 0) reading.ownPower = power ?? 0;
        else if (device.powerEntityId !== null) reading.ownPower = Math.max(0, (power ?? 0) - under);
        return under + (reading.ownPower ?? 0);
    };
    devices.forEach((device) => read(device, false));
    return readings;
}

function getControlId(device: ElectricityDevice): string | null {
    return device.switchEntityId ?? device.coverEntityId;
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
