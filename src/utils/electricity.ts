import type { HomeAssistant } from "../../types/ha";
import type { ElectricityViewConfig, ElementDefaultConfig, EntityConfig, Room } from "../cards/types";
import { getRoomName } from "./area-helpers";
import { getIconCenter, type Point } from "./element-position";
import { entityDisplayName } from "./entity-name";
import type { ElectricityBox, ElectricityDevice, ElectricityTree, RoomCircuit } from "./helman";
import { matchName, wordsOf, type NameMatch } from "./name-search";
import { calculatePolygonLabelPoint } from "./room-color-helpers";
import { getElementEntityIds, getInfoBoxClimateIds, getPlacedEntityIds } from "./room-entity-helpers";
import { shortenNumberAndAddPrefixUnits } from "./shortenNumberAndAddPrefixUnits";

/** Defaults of the card's `electricity_view` option. */
const ELECTRICITY_VIEW_DEFAULTS: Required<ElectricityViewConfig> = {
    position: "bottom_right",
    offset_x: "2%",
    offset_y: "3%",
    show_power: true,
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
export const USING_FROM_W = 1;

const ROOM_CIRCUITS: RoomCircuit[] = ["lights", "sockets"];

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
    /** On, open, or without a switch and not without a reading: the colour of its icon. A device that is off can still use power. */
    isOn: boolean;
    /** Its power sensor in W; `null` without a readable one. */
    power: number | null;
    /** What it uses itself, beyond the devices under it; `null` for a parent without a power sensor. */
    ownPower: number | null;
    /** The same without what a meter behind a cut still reads: 0 in the states Cut and No power, and not taken off those above. */
    livePower: number;
    parent?: DeviceReading;
    children: DeviceReading[];
}

export interface BoxReading {
    box: ElectricityBox;
    /** Where it is on the plan; `undefined` without an area, or with one that is not there. */
    roomIndex?: number;
    /** All its breakers are unreachable and nothing in it uses power. That may be a fault too, so never "off". */
    isUnreachable: boolean;
    /** The box that feeds it; `undefined` when a supply line does. */
    fedBy?: BoxReading;
    feeds: BoxReading[];
    /** What its own breakers and devices use, without the boxes it feeds; `null` when none of them has a reading. */
    total: PowerTotal | null;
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
    /** The house's consumption; `undefined` without a reading. */
    house?: PowerTotal;
    /** Every device, parents before their children. */
    devices: DeviceReading[];
    /** By room index; `undefined` for a room without an area. */
    rooms: (RoomElectricity | undefined)[];
    /** Devices that serve several areas without counting in one of them, the largest first. */
    shared: { total: PowerTotal; devices: DeviceReading[] };
    /** In Helman's order: a box is followed by the ones it feeds. */
    boxes: BoxReading[];
    houseModeEntityId: string | null;
    houseModes: ElectricityTree["houseModes"];
    /** The current one; `undefined` when it is not known. */
    houseMode?: ElectricityTree["houseModes"][number];
}

/** What a device's row shows: a word, or the power, which is `null` when it is not known. The tone is the colour of these, of the name and of the line to the row. */
export interface DeviceStatus {
    text: "on" | "off" | "no_power" | "unreachable" | "power";
    power: PowerTotal | null;
    tone: "using" | "idle" | "off" | "no_power";
}

/** What is under a device's name. */
export type DeviceNote =
    | { type: "own_breaker" | "smart_plug" | "not_reachable" }
    | { type: "off_in_mode"; mode: string }
    | { type: "rooms"; areaIds: string[] }
    | { type: "feeds"; roomCount: number };

/** A row of the tree, with what is under it. */
export interface DeviceNode {
    device: ElectricityDevice;
    status: DeviceStatus;
    isOn: boolean;
    /** What it uses in all rooms, when `status` has only the open room's part of it. */
    whole?: PowerTotal;
    notes: DeviceNote[];
    children: DeviceNode[];
    /** The rows directly under it, also while they are not listed. The devices of other rooms are none. */
    count: number;
    /** What it reads beyond the devices under it. */
    otherThings?: {
        power: PowerTotal;
        /** Whether it counts in the open place; in the house everything does. */
        isCountedHere: boolean;
        /** The area it counts in, or `null` for none. */
        areaId: string | null;
    };
    /** The devices under it that are not in this room. */
    elsewhere?: { nodes: DeviceNode[]; roomCount: number };
}

export interface TreeSection {
    heading: BoxReading | "no_box" | "not_in_helman";
    /** The open place's part of what a box as the heading uses. */
    roomPart?: PowerTotal;
    nodes: DeviceNode[];
    /** The rows directly under the heading, also while a box doesn't list them. */
    count: number;
}

/** What the panel shows instead of the house: a room by its index, or the power shared between rooms. */
export type ElectricityPlace = number | "shared";

export interface RoomTree {
    sections: TreeSection[];
    /** The boxes in the room. */
    boxes: BoxReading[];
}

/** The lists of the panel. The same device or box can be in several at once, a box in the tree is a heading. */
export type ElectricityList = "tree" | "boxes";

/** The selected row, and the list it was tapped in. */
export interface ElectricitySelection {
    type: "device" | "box";
    id: string;
    list: ElectricityList;
}

/** What a search has found by its name, whatever is selected. */
export interface ElectricityMatches {
    /** Ids of the devices found in the open place. */
    placeDevices: ReadonlySet<string>;
    /** Ids of the other devices, found in the rest of the house. */
    restDevices: ReadonlySet<string>;
    /** Ids of the boxes, always found in the rest. */
    boxes: ReadonlySet<string>;
    /** Indexes of the rooms without the open one, the largest consumer first. */
    rooms: number[];
    /** Finds the parts of a name to highlight. */
    match: NameMatch;
}

/** The rows of a search: the open place's part of them, and the rest of the house. */
export interface FoundSections {
    place: TreeSection[];
    rest: TreeSection[];
}

/** A line from a box to another one, to a room or to the selected device, in the picture's pixels. */
export interface PathLine {
    from: Point;
    to: Point;
    /** The level (0 to 3) of the power that flows through it; none when nothing does. */
    level?: number;
    /** It leads from a box to one that it feeds. */
    isBetweenBoxes: boolean;
    /** It leads only to other rooms than the open one. */
    isMuted: boolean;
}

/** The way to the selected device or box, and what it powers. */
export interface PlanHighlight {
    /** Rooms it powers. */
    rooms: number[];
    /** Those beside the open one; none when it isn't powered either. */
    mutedRooms: number[];
    /** The boxes on the way, one for a room. */
    boxes: { room: number; point: Point; isMuted: boolean }[];
    lines: PathLine[];
    /** The selected device, when it serves one room. */
    icon?: { device: ElectricityDevice; isOn: boolean; room: number; point: Point };
}

/** An offset of the switch: a number is picture pixels, a string has %. Anything else, also a negative one, is none. */
export function parseSwitchOffset(value: unknown): number | string | undefined {
    const text = String(value).replace(/\s/g, "");
    if (!/^\d*\.?\d+%?$/.test(text)) return undefined;
    return text.endsWith("%") ? text : Number(text);
}

/** The card's `electricity_view` with the defaults of what is missing or left empty, and always three limits. */
export function getElectricityViewOptions(config?: ElectricityViewConfig | null): Required<ElectricityViewConfig> {
    const defaults = ELECTRICITY_VIEW_DEFAULTS;
    return {
        position: config?.position ?? defaults.position,
        offset_x: parseSwitchOffset(config?.offset_x) ?? defaults.offset_x,
        offset_y: parseSwitchOffset(config?.offset_y) ?? defaults.offset_y,
        show_power: config?.show_power ?? defaults.show_power,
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
        house: getHousePower(tree, states),
        devices,
        rooms: rooms.map((room, index) => room.area ? computeRoom(devices, boxes, room.area) : undefined),
        shared: { total: sumOwnPower(shared), devices: shared },
        boxes,
        houseModeEntityId: tree.houseModeEntityId,
        houseModes: tree.houseModes,
        houseMode: tree.houseModes.find(({ option }) => option === states[tree.houseModeEntityId ?? ""]?.state),
    };
}

/** One room's devices from the distribution box down, and the boxes in the room. */
export function computeRoomTree(model: ElectricityModel, hass: HomeAssistant, room: Room, elementDefaults?: ElementDefaultConfig[]): RoomTree {
    const placedEntityIds = getRoomEntityIds(hass, room, elementDefaults);
    const isInRoom = ({ device }: DeviceReading) =>
        device.areaIds.includes(room.area!) || device.entityIds.some((id) => placedEntityIds.has(id));
    const sections = getTreeSections(model, isInRoom, {
        isCountedHere: ({ device }) => device.countedAreaId === room.area,
        partOf: room.area ? "livePower" : undefined,
    });
    const unknown = readUnknownDevices(model, hass, placedEntityIds).map((reading) => createNode(model, reading));
    if (unknown.length > 0) sections.push({ heading: "not_in_helman", nodes: unknown, count: unknown.length });
    return { sections, boxes: model.boxes.filter(({ box }) => box.areaId !== null && box.areaId === room.area) };
}

/** The devices shared between rooms with everything above them, and the part of their power that counts as shared. */
export function computeSharedTree(model: ElectricityModel): RoomTree {
    const shared = new Set(model.shared.devices);
    const isShared = (reading: DeviceReading) => shared.has(reading);
    // The own power, as in the total of the shared devices
    return { sections: getTreeSections(model, isShared, { isCountedHere: isShared, partOf: "ownPower", withRooms: true }), boxes: [] };
}

/** The tree of what is open in the panel. */
export function computePlaceTree(
    model: ElectricityModel,
    hass: HomeAssistant,
    { rooms, element_defaults }: { rooms: Room[]; element_defaults?: ElementDefaultConfig[] },
    place: ElectricityPlace,
): RoomTree {
    return place === "shared" ? computeSharedTree(model) : computeRoomTree(model, hass, rooms[place], element_defaults);
}

// Computed once for a room object: a change in Helman or in the registry may need a page refresh
const roomCounts = new WeakMap<Room, number>();

/** How many rows are on the first level of the room's tree, over all boxes. */
export function getRoomCount(model: ElectricityModel, hass: HomeAssistant, room: Room, elementDefaults?: ElementDefaultConfig[]): number {
    let count = roomCounts.get(room);
    if (count === undefined) {
        count = countRows(computeRoomTree(model, hass, room, elementDefaults));
        roomCounts.set(room, count);
    }
    return count;
}

/** The rows on the first level of a tree. */
export function countRows({ sections }: RoomTree): number {
    return sections.reduce((total, { count }) => total + count, 0);
}

/**
 * The boxes with their devices from all rooms under the one that is selected in this list, or that a selected device is in.
 * Everything under the breaker or other device on the way to the selected one is listed too.
 */
export function getBoxSections(model: ElectricityModel, boxes: BoxReading[], selection?: ElectricitySelection): TreeSection[] {
    const { type, id } = selection?.list === "boxes" ? selection : {};
    const way = type === "device" ? getWay(model, id!) : [];
    const openId = type === "device" ? way[0]?.device.boxId : id;
    const topLevel = getTopLevel(model);
    return boxes.map((heading) => {
        const inBox = topLevel.filter(({ device }) => device.boxId === heading.box.id);
        return {
            heading,
            nodes: heading.box.id !== openId ? []
                : inBox.map((reading) => createNode(model, reading, { withRooms: true, isShown: reading === way[0] ? () => true : undefined })),
            count: inBox.length,
        };
    });
}

/** One level up from the selection, in the same list: the device it hangs on, else its box. */
export function getSelectionAbove(model: ElectricityModel, { type, id, list }: ElectricitySelection): ElectricitySelection | undefined {
    const reading = type === "device" ? model.devices.find(({ device }) => device.id === id) : undefined;
    if (reading?.parent) return { type: "device", id: reading.parent.device.id, list };
    return reading?.device.boxId ? { type: "box", id: reading.device.boxId, list } : undefined;
}

/** The selection in another place, or without one in the house; `undefined` when that doesn't list the device or box at once. */
export function keepSelection(
    model: ElectricityModel,
    hass: HomeAssistant,
    config: { rooms: Room[]; element_defaults?: ElementDefaultConfig[] },
    { type, id }: ElectricitySelection,
    place?: ElectricityPlace,
): ElectricitySelection | undefined {
    const { sections, boxes }: RoomTree = place === undefined ? { sections: [], boxes: model.boxes } : computePlaceTree(model, hass, config, place);
    const isListed = (node: DeviceNode): boolean => node.device.id === id || node.children.some(isListed);
    if (sections.some(({ heading, nodes }) => type === "device" ? nodes.some(isListed) : typeof heading === "object" && heading.box.id === id)) {
        return { type, id, list: "tree" };
    }
    const boxId = type === "box" ? id : model.devices.find(({ device }) => device.id === id)?.device.boxId;
    return boxes.some(({ box }) => box.id === boxId) ? { type, id, list: "boxes" } : undefined;
}

/** Indexes of the rooms that use power, or of the listed ones, the largest consumer first. */
export function getRoomsByPower({ rooms }: ElectricityModel, isListed?: (index: number) => boolean): number[] {
    const power = (index: number) => rooms[index]?.total.power ?? 0;
    return [...rooms.keys()].filter(isListed ?? ((index) => power(index) >= USING_FROM_W)).sort((a, b) => power(b) - power(a));
}

/**
 * What the text finds in the names of the devices, boxes and rooms, or `undefined` without a word in it.
 * Close spellings count only when nothing matches exactly. A device of the open place's tree isn't found again in the rest.
 */
export function searchElectricity(
    model: ElectricityModel,
    hass: HomeAssistant,
    { rooms }: { rooms: Room[] },
    text: string,
    place?: ElectricityPlace,
    tree?: RoomTree,
): ElectricityMatches | undefined {
    if (wordsOf(text).length === 0) return undefined;
    const getDevices = (nodes: DeviceNode[]): ElectricityDevice[] => nodes.flatMap(({ device, children }) => [device, ...getDevices(children)]);
    const placeDevices = getDevices(tree?.sections.flatMap(({ nodes }) => nodes) ?? []);
    const search = (isClose: boolean): ElectricityMatches => {
        const match: NameMatch = (name) => matchName(text, name, isClose);
        const getFoundIds = (devices: ElectricityDevice[]) => devices.filter(({ name }) => match(name)).map(({ id }) => id);
        const foundInPlace = new Set(getFoundIds(placeDevices));
        return {
            placeDevices: foundInPlace,
            restDevices: new Set(getFoundIds(model.devices.map(({ device }) => device)).filter((id) => !foundInPlace.has(id))),
            boxes: new Set(model.boxes.filter(({ box }) => match(box.displayName)).map(({ box }) => box.id)),
            rooms: getRoomsByPower(model, (index) => index !== place && match(getRoomName(hass, rooms[index])) !== null),
            match,
        };
    };
    const exact = search(false);
    const isFound = exact.placeDevices.size + exact.restDevices.size + exact.boxes.size + exact.rooms.length > 0;
    return isFound ? exact : search(true);
}

/** The matches with everything above them, and what the selection lists besides. The number of rows under a row stays that of all of them. */
export function getFoundSections(model: ElectricityModel, matches: ElectricityMatches, tree?: RoomTree, selection?: ElectricitySelection): FoundSections {
    const rest = getTreeSections(model, () => true, { isCountedHere: () => true, withRooms: true, withEmptyBoxes: true });
    const getSelected = (list: ElectricityList) => selection?.list === list ? selection : undefined;
    return {
        place: cutToMatches(tree?.sections ?? [], matches.placeDevices, new Set(), getSelected("tree")),
        rest: cutToMatches(rest, matches.restDevices, matches.boxes, getSelected("boxes")),
    };
}

/** The selection after a change of the text: in the part of the result that has found it, or `undefined` when its own name doesn't match. */
export function keepFoundSelection(
    { placeDevices, restDevices, boxes }: ElectricityMatches,
    selection: ElectricitySelection,
): ElectricitySelection | undefined {
    const { type, id } = selection;
    const list: ElectricityList | undefined = type === "device" && placeDevices.has(id) ? "tree"
        : (type === "device" ? restDevices : boxes).has(id) ? "boxes" : undefined;
    return list === selection.list ? selection : list && { type, id, list };
}

/** Ids of the device and of everything above it. */
export function getWayIds(model: ElectricityModel, deviceId: string): Set<string> {
    return new Set([deviceId, ...getWay(model, deviceId).map(({ device }) => device.id)]);
}

/**
 * What the selected device or box powers and the boxes on the way to it; `undefined` when it is gone.
 * A device that Helman doesn't know is only in the open room.
 */
export function computeHighlight(
    model: ElectricityModel,
    hass: HomeAssistant,
    { rooms, element_defaults }: { rooms: Room[]; element_defaults?: ElementDefaultConfig[] },
    limits: number[],
    { type, id }: ElectricitySelection,
    openRoomIndex?: number,
): PlanHighlight | undefined {
    const labelPoints = rooms.map(({ boundary }) => calculatePolygonLabelPoint(boundary));
    const target = type === "device" ? model.devices.find(({ device }) => device.id === id) : undefined;
    if (type === "device" && !target) {
        const room = openRoomIndex === undefined ? undefined : rooms[openRoomIndex];
        const unknown = room && readUnknownDevices(model, hass, getRoomEntityIds(hass, room, element_defaults)).find(({ device }) => device.id === id);
        if (!unknown) return undefined;
        const point = findPlace(room, (element) => getElementEntityIds(element).includes(id)) ?? labelPoints[openRoomIndex!];
        return {
            rooms: [openRoomIndex!], mutedRooms: [], boxes: [], lines: [],
            icon: { device: unknown.device, isOn: unknown.isOn, room: openRoomIndex!, point },
        };
    }

    const targetBox = model.boxes.find(({ box }) => box.id === (target ? target.device.boxId : id));
    if (!target && !targetBox) return undefined;

    const way = getBoxWay(targetBox);
    const devicesOf = (boxes: BoxReading[]) => model.devices.filter(({ device }) => boxes.some(({ box }) => box.id === device.boxId));
    // Where the lines to rooms start, with the devices they are for: of a box, each of its top-level ones
    const sources = target
        ? [{ box: targetBox, devices: [target, ...getAllUnder(target)] }]
        : getFedBoxes(targetBox!).flatMap((box) => devicesOf([box])
            .filter(({ device, parent }) => parent?.device.boxId !== device.boxId)
            .map((reading) => ({ box, devices: getAllInBox(reading) })));
    const powered = sources.flatMap(({ devices }) => devices);
    const servedRooms = (devices: DeviceReading[]) => {
        const areaIds = new Set(devices.flatMap(({ device }) => device.areaIds));
        return [...rooms.keys()].filter((index) => areaIds.has(rooms[index].area!));
    };

    const marked = servedRooms(powered);
    // The open room leads: what is only for the others is muted
    const isOpenServed = openRoomIndex !== undefined && marked.includes(openRoomIndex);
    const openWay = sources.filter(({ devices }) => servedRooms(devices).includes(openRoomIndex!)).flatMap(({ box }) => getBoxWay(box));
    const icon = target && marked.length === 1 ? {
        device: target.device,
        isOn: target.isOn,
        room: marked[0],
        point: findPlace(rooms[marked[0]], (element) => findElementDevices(model, element).includes(target)) ?? labelPoints[marked[0]],
    } : undefined;

    // One line between two places, whatever it is for
    const lines = new Map<string, Omit<PathLine, "level"> & { power: number }>();
    /** A box that is not on the plan is skipped. */
    const getStart = (boxesAbove: BoxReading[]): Point | undefined => {
        const start = boxesAbove.filter(({ roomIndex }) => roomIndex !== undefined).pop();
        return start && labelPoints[start.roomIndex!];
    };
    const addLine = (from: Point, to: Point, power: number, isBetweenBoxes: boolean, isMuted: boolean) => {
        // A line to the device's icon is never one between boxes, also where another box is
        const key = [from.x, from.y, to.x, to.y, !!icon && isBetweenBoxes].join();
        const same = lines.get(key);
        lines.set(key, {
            from, to, power: power + (same?.power ?? 0),
            isBetweenBoxes: isBetweenBoxes || !!same?.isBetweenBoxes,
            isMuted: isMuted && (same?.isMuted ?? true),
        });
    };

    const boxes = [...new Set([...way, ...(target ? [] : getFedBoxes(targetBox!))])];
    for (const box of boxes.slice(1)) {
        const from = getStart(getBoxWay(box).slice(0, -1));
        if (!from || box.roomIndex === undefined || isSamePoint(from, labelPoints[box.roomIndex])) continue;
        const isMuted = isOpenServed && box.roomIndex !== openRoomIndex && !openWay.includes(box);
        addLine(from, labelPoints[box.roomIndex], sumFlow(way.includes(box) ? powered : devicesOf(getFedBoxes(box))), true, isMuted);
    }
    for (const { box, devices } of sources) {
        const from = getStart(getBoxWay(box));
        if (!from) continue;
        const getEnd = (index: number) => icon?.point ?? labelPoints[index];
        // Only the rooms with a line: there is none to where it starts, but one to an icon, which the box is drawn beside
        const served = servedRooms(devices).filter((index) => icon || !isSamePoint(from, labelPoints[index]));
        const counted = (index: number) => sumFlow(devices.filter(({ device }) => device.countedAreaId === rooms[index].area));
        // What counts in no single room may be in any of its rooms
        const uncounted = (index: number) => sumFlow(devices.filter(({ device }) =>
            device.countedAreaId === null && device.areaIds.includes(rooms[index].area!)));
        const flow = served.some((index) => counted(index) >= USING_FROM_W) ? counted : uncounted;
        for (const index of served) addLine(from, getEnd(index), flow(index), false, isOpenServed && index !== openRoomIndex);
    }

    const boxRooms = [...new Set(boxes.flatMap(({ roomIndex }) => roomIndex ?? []))];
    return {
        rooms: marked,
        mutedRooms: isOpenServed ? marked.filter((index) => index !== openRoomIndex) : [],
        boxes: boxRooms
            .map((room) => ({ room, point: labelPoints[room], isMuted: isOpenServed && !openWay.some(({ roomIndex }) => roomIndex === room) })),
        lines: [...lines.values()].map(({ power, ...line }) => ({ ...line, level: power >= USING_FROM_W ? getPowerLevel(power, limits) : undefined })),
        icon,
    };
}

export function isSamePoint(a: Point, b: Point): boolean {
    return a.x === b.x && a.y === b.y;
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

/** The colour of a row that uses power: that of a room, but yellow also below the first limit. */
export function getPowerColor(power: number, limits: number[]): string {
    return LIMIT_COLORS[Math.max(1, getPowerLevel(power, limits)) - 1];
}

/** The part of the house's power, at most 1; `undefined` below 1 W and when the house's is not known or not above 0. */
export function getHouseShare(power: PowerTotal | null, house: PowerTotal | undefined): number | undefined {
    return power && power.power >= USING_FROM_W && house && house.power > 0 ? Math.min(1, power.power / house.power) : undefined;
}

/** "661 W", "1.6 kW", and with "≈" in front when it is estimated. */
export function formatPower({ power, isEstimated }: PowerTotal): string {
    const { value, units } = shortenNumberAndAddPrefixUnits(Math.round(power), "W");
    return `${isEstimated ? "≈ " : ""}${value.toFixed(units === "W" ? 0 : 1)} ${units}`;
}

/** The whole to name beside its part: none unless the part is below it and both read differently. */
export function getShownWhole(part: PowerTotal, whole: PowerTotal | null | undefined): PowerTotal | undefined {
    const format = ({ power }: PowerTotal) => formatPower({ power, isEstimated: false });
    return whole && part.power < whole.power && format(part) !== format(whole) ? whole : undefined;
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
            feeds: [],
            total: inBox.some(({ power }) => power !== null) ? sumOwnPower(inBox) : null,
        };
    });
    for (const reading of readings) {
        reading.fedBy = readings.find(({ box }) => box.id === reading.box.fedBy);
        reading.feeds = readings.filter(({ box }) => box.fedBy === reading.box.id);
    }
    return readings;
}

/** The box and those that feed it, the first one first. Boxes can feed each other in a circle. */
function getBoxWay(reading: BoxReading | undefined): BoxReading[] {
    const way: BoxReading[] = [];
    for (let box = reading; box && !way.includes(box); box = box.fedBy) way.unshift(box);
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

/** The device and those under it in the same box. */
function getAllInBox(reading: DeviceReading): DeviceReading[] {
    return [reading, ...reading.children.filter(({ device }) => device.boxId === reading.device.boxId).flatMap(getAllInBox)];
}

function getTopLevel({ devices }: ElectricityModel): DeviceReading[] {
    return devices.filter(({ parent }) => !parent).sort(byCircuit);
}

/** The entities placed in the room, and the climates in its info box. */
function getRoomEntityIds(hass: HomeAssistant, room: Room, elementDefaults?: ElementDefaultConfig[]): Set<string> {
    return new Set([...getPlacedEntityIds(room.entities), ...getInfoBoxClimateIds(hass, room, elementDefaults)]);
}

/** Those of the entities that use power, but Helman doesn't know them. */
function readUnknownDevices({ devices }: ElectricityModel, hass: HomeAssistant, entityIds: Set<string>): DeviceReading[] {
    const unknown = [...entityIds].filter((id) =>
        POWERED_DOMAINS.includes(id.split(".")[0]) && !devices.some(({ device }) => device.entityIds.includes(id)));
    return readDevices(unknown.map((id) => toDevice(hass, id)), hass.states);
}

/** The devices of an element: those of its own entity, else those of its control. */
function findElementDevices({ devices }: ElectricityModel, element: EntityConfig): DeviceReading[] {
    return getElementEntityIds(element)
        .map((id) => devices.filter(({ device }) => device.entityIds.includes(id)))
        .find((sharing) => sharing.length > 0) ?? [];
}

/** Where the first matching element of the room is on the plan; one in a group or an info box has no place of its own. */
function findPlace(room: Room, matches: (element: EntityConfig) => boolean): Point | undefined {
    const element = room.entities.find(matches);
    return typeof element === "object" ? getIconCenter(element.plan!, room) : undefined;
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
    /** What counts in the open place; everything without it. */
    isCountedHere?: (reading: DeviceReading) => boolean;
    /** Split a breaker or a device with others under it into the part that counts here, a sum of this power, and the whole. */
    partOf?: "ownPower" | "livePower";
    /** Name its rooms under the name. */
    withRooms?: boolean;
}

/** Copies of the sections with only the matches of one list, what is above them, and what its selection lists. */
function cutToMatches(
    sections: TreeSection[],
    devices: ReadonlySet<string>,
    boxes: ReadonlySet<string>,
    selection: ElectricitySelection | undefined,
): TreeSection[] {
    const selectedId = (type: ElectricitySelection["type"]) => selection?.type === type ? selection.id : undefined;
    const [deviceId, boxId] = [selectedId("device"), selectedId("box")];
    const hasSelection = ({ device, children, elsewhere }: DeviceNode): boolean =>
        device.id === deviceId || [...children, ...(elsewhere?.nodes ?? [])].some(hasSelection);
    // A selected row that is no match is listed only with everything on its breaker
    const isUnfound = deviceId !== undefined && !devices.has(deviceId);
    const cut = (node: DeviceNode, isKept = false): DeviceNode[] => {
        if (node.device.id === deviceId || (isUnfound && hasSelection(node))) return [node];
        const children = node.children.flatMap((child) => cut(child));
        return isKept || devices.has(node.device.id) || children.length > 0
            ? [{ ...node, children, otherThings: undefined, elsewhere: undefined }] : [];
    };
    return sections.flatMap((section) => {
        const id = typeof section.heading === "object" ? section.heading.box.id : undefined;
        const nodes = section.nodes.flatMap((node) => cut(node, id !== undefined && id === boxId));
        return nodes.length > 0 || (id !== undefined && boxes.has(id)) ? [{ ...section, nodes }] : [];
    });
}

/** The listed devices with everything above them, by box, then those in no box. */
function getTreeSections(
    model: ElectricityModel,
    isListed: (reading: DeviceReading) => boolean,
    { withEmptyBoxes = false, ...options }: NodeOptions & Required<Pick<NodeOptions, "isCountedHere">> & { withEmptyBoxes?: boolean },
): TreeSection[] {
    const isShown = (reading: DeviceReading): boolean => isListed(reading) || reading.children.some(isShown);
    const boxOf = ({ device }: DeviceReading) => model.boxes.find(({ box }) => box.id === device.boxId);

    const shown = getTopLevel(model).filter(isShown);
    return [...model.boxes, undefined].map((box): TreeSection => {
        const nodes = shown.filter((reading) => boxOf(reading) === box).map((reading) => createNode(model, reading, { ...options, isShown }));
        return {
            heading: box ?? "no_box",
            roomPart: box?.total && options.partOf
                ? sumOwnPower(model.devices.filter((reading) => reading.device.boxId === box.box.id && options.isCountedHere(reading))) : undefined,
            nodes,
            count: nodes.length,
        };
    }).filter(({ heading, count }) => count > 0 || (withEmptyBoxes && heading !== "no_box"));
}

function createNode(model: ElectricityModel, reading: DeviceReading, options: NodeOptions = {}): DeviceNode {
    const { device, isOn, ownPower } = reading;
    const { isShown, isCountedHere = () => true, partOf, withRooms = false } = options;
    // A meter behind a cut keeps its old reading
    const otherPower = reading.children.length > 0 && ownPower !== null && ownPower >= USING_FROM_W && hasPower(reading) ? ownPower : undefined;
    const node: DeviceNode = {
        device, status: getStatus(reading), isOn, notes: getNotes(model, reading, withRooms), children: [],
        count: (isShown ? reading.children.filter(isShown) : reading.children).length + (otherPower === undefined ? 0 : 1),
    };
    if (!isShown) return node;

    // An idle row can be over an old reading that counts as shared
    const isSplit = node.status.tone === "using" || (partOf === "ownPower" && node.status.power !== null);
    if (partOf && isSplit && (device.isBreaker || reading.children.length > 0)) {
        const part = sumOwnPower([reading, ...getAllUnder(reading)].filter(isCountedHere), partOf);
        node.whole = getShownWhole(part, node.status.power);
        // The shared parts add up to their total, also when the breaker reads less than what is under it
        if (node.whole || partOf === "ownPower") node.status = toStatus(part);
    }

    const children = [...reading.children].sort(byPower);
    const elsewhere = children.filter((child) => !isShown(child));
    node.children = children.filter(isShown).map((child) => createNode(model, child, options));
    if (otherPower !== undefined) {
        node.otherThings = {
            power: { power: otherPower, isEstimated: device.isEstimated }, isCountedHere: isCountedHere(reading), areaId: device.countedAreaId,
        };
    }
    if (elsewhere.length > 0) {
        node.elsewhere = {
            nodes: elsewhere.map((child) => createNode(model, child, { isCountedHere, isShown: () => true, withRooms: true })),
            roomCount: new Set(elsewhere.flatMap((child) => child.device.areaIds)).size,
        };
    }
    return node;
}

/** A breaker for rooms or for several devices; any other breaker is one appliance's own. */
function isDistributing(device: ElectricityDevice): boolean {
    return device.isBreaker && (device.children.length > 0 || device.roomCircuit.length > 0);
}

const IDLE: DeviceStatus = { text: "power", power: { power: 0, isEstimated: false }, tone: "idle" };

const usingStatus = (power: PowerTotal): DeviceStatus => ({ text: "power", power, tone: "using" });

const toStatus = (power: PowerTotal): DeviceStatus => power.power >= USING_FROM_W ? usingStatus(power) : IDLE;

function getStatus(reading: DeviceReading): DeviceStatus {
    switch (reading.state) {
        case "no_power": return { text: "no_power", power: null, tone: "no_power" };
        case "cut": return { text: "off", power: null, tone: "no_power" };
        case "unreachable": return { text: "unreachable", power: null, tone: "off" };
        case "off": return { text: "off", power: null, tone: "off" };
        case "idle": return IDLE;
    }
    // Without a reading of its own it uses what those under it do
    const total = getTotal(reading);
    if (total && total.power >= USING_FROM_W) return usingStatus(total);
    return reading.device.switchEntityId ? { text: "on", power: null, tone: "idle" } : { text: "power", power: null, tone: "off" };
}

function getNotes(model: ElectricityModel, reading: DeviceReading, withRooms: boolean): DeviceNote[] {
    const { device, state } = reading;
    const { text } = getStatus(reading);
    const notes: DeviceNote[] = [];
    if (withRooms) {
        if (device.areaIds.length > 0) notes.push({ type: "rooms", areaIds: device.areaIds });
    } else if (isDistributing(device)) {
        if (hasPower(reading) && state !== "unreachable" && device.areaIds.length > 0) notes.push({ type: "feeds", roomCount: device.areaIds.length });
    } else if (device.isBreaker) {
        notes.push({ type: "own_breaker" });
    } else if (device.children.length > 0 && device.switchEntityId) {
        notes.push({ type: "smart_plug" });
    }
    if (text === "unreachable") notes.push({ type: "not_reachable" });
    if (text === "off" && model.houseMode && device.offInModes.includes(model.houseMode.id)) {
        notes.push({ type: "off_in_mode", mode: model.houseMode.name });
    }
    return notes;
}

/** Neither it nor anything above it is off; a meter behind a cut keeps its old reading. */
function hasPower({ state }: DeviceReading): boolean {
    return state !== "cut" && state !== "no_power";
}

/** What the device and everything under it use: its reading, else the sum of those under it that have power. */
function getTotal(reading: DeviceReading): PowerTotal | null {
    if (reading.power !== null) return { power: reading.power, isEstimated: reading.device.isEstimated };
    const under = getAllUnder(reading).filter(hasPower);
    return under.some(({ power }) => power !== null) ? sumOwnPower(under, "livePower") : null;
}

/** What flows to the devices now, in W. */
function sumFlow(devices: DeviceReading[]): number {
    return sumOwnPower(devices, "livePower").power;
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

function sumOwnPower(devices: DeviceReading[], key: "ownPower" | "livePower" = "ownPower"): PowerTotal {
    const sum = (readings: DeviceReading[]) => readings.reduce((total, reading) => total + (reading[key] ?? 0), 0);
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
    /** Returns what the device and those under it account for, as their own and as their live power. */
    const read = (device: ElectricityDevice, isCutAbove: boolean, parent?: DeviceReading): { own: number; live: number } => {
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

        const reading: DeviceReading = { device, state, isOn: false, power, ownPower: null, livePower: 0, parent, children: [] };
        readings.push(reading);
        parent?.children.push(reading);

        const under = { own: 0, live: 0 };
        for (const child of device.children) {
            const { own, live } = read(child, isCutAbove || cuts, reading);
            under.own += own;
            under.live += live;
        }
        const getBeyond = (used: number) => device.children.length === 0 ? power ?? 0
            : device.powerEntityId === null ? null : Math.max(0, (power ?? 0) - used);
        reading.ownPower = getBeyond(under.own);
        if (hasPower(reading)) reading.livePower = getBeyond(under.live) ?? 0;
        // Without a control it has a reading, or what is under it uses power
        reading.isOn = hasPower(reading) && state !== "unreachable"
            && (controlId === null ? getStatus(reading).tone !== "off" : !["off", "closed"].includes(states[controlId].state));
        return { own: under.own + (reading.ownPower ?? 0), live: under.live + reading.livePower };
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