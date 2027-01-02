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
    show_sources: true,
    return_after: 2,
    limits: [50, 300, 1000],
    panel_width: 380,
    panel_height: 56,
};

/** How many devices the consumers list has beside the plan until it is unfolded. */
const LARGEST_CONSUMERS = 5;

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

/** In a climate's and a media player's `supported_features`: turn on and turn off, the same in both domains. */
const ON_OFF_FEATURES = 128 | 256;

type States = HomeAssistant["states"];

/**
 * Of two names for a sort. The functions behind the lists of the panel get it while it has toggles: then everything is
 * listed by name, without the unmeasured power, so that no row moves. Without it they sort by watts.
 */
export type CompareNames = (a: string, b: string) => number;

/** The part of the card's config with the rooms. */
interface RoomsConfig {
    rooms: Room[];
    element_defaults?: ElementDefaultConfig[];
}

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
    /** What it uses itself: of a parent Helman's unmeasured power, `null` without a sensor for it. What can't be read is 0. */
    ownPower: number | null;
    /** The same without what a meter behind a cut still reads: 0 in the states Cut and No power. */
    livePower: number;
    parent?: DeviceReading;
    children: DeviceReading[];
}

export interface BoxReading {
    box: ElectricityBox;
    /** Where it is on the plan; `undefined` without an area, or with one that is not there. */
    roomIndex?: number;
    /** Anything in it is on, without the boxes it feeds: the colour of its icon. */
    isOn: boolean;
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
    /** The boxes in the room, in Helman's order. */
    boxes: BoxReading[];
}

export interface ElectricityModel {
    /** The house's consumption; `undefined` without a reading. */
    house?: PowerTotal;
    /** Helman's unmeasured power of the house in W; `null` without a reading. */
    houseUnmeasured: number | null;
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

/** A device's row, with what is under it. */
export interface DeviceNode {
    device: ElectricityDevice;
    status: DeviceStatus;
    isOn: boolean;
    /** What it uses in all rooms, when `status` has only the open room's part of it. */
    whole?: PowerTotal;
    notes: DeviceNote[];
    children: DeviceNode[];
    /** The rows directly under it, also while they are not listed. */
    count: number;
    /** Helman's unmeasured power of it, from 1 W, with the area that counts in, or `null` for none. In a room only what counts there. */
    otherThings?: { power: PowerTotal; areaId: string | null };
}

/** What the rooms list opens: a room by its index, or the power shared between rooms. */
export type ElectricityPlace = number | "shared";

/** What is in a room or in the shared power. */
export interface PlaceTree {
    nodes: DeviceNode[];
    /** Placed in the room, but Helman doesn't know them. */
    unknown: DeviceNode[];
}

/** The outermost row of a list, with the rows it lists while it is open. */
export interface TreeSection {
    /** A consumer is its own heading: the only one of the nodes. A place is on when anything in it is: the colour of a room's icon. */
    heading: { place: ElectricityPlace; isOn: boolean } | BoxReading | "consumer" | { unexplained: PowerTotal };
    nodes: DeviceNode[];
    /** In a room, below the others. */
    unknown?: DeviceNode[];
    /** The rows directly under the heading, also while they are not listed. */
    count: number;
}

/** What the consumers list shows. */
export interface Consumers {
    /** By power, and between those that use some and the others what no device explains. */
    sections: TreeSection[];
    /** The devices left out, and how many of them are switched off. */
    hiddenCount: number;
    hiddenOffCount: number;
    /** Something can be left out, also while all is listed. */
    isLong: boolean;
}

/** The lists of the panel. The same device can be in all of them. */
export type ElectricityList = "rooms" | "consumers" | "boxes";

/** The selected row, and the list it was tapped in; in the rooms also the place it is in, which is open. */
export type ElectricitySelection =
    | { list: "rooms"; place: ElectricityPlace; type: "room" }
    | { list: "rooms"; place: ElectricityPlace; type: "device"; id: string }
    | { list: "consumers"; type: "device"; id: string }
    | { list: "boxes"; type: "device" | "box"; id: string };

/** What a search has found by its name in the whole house, whatever is selected. */
export interface ElectricityMatches {
    /** Ids of the devices. */
    devices: ReadonlySet<string>;
    /** Ids of the boxes. */
    boxes: ReadonlySet<string>;
    /** Indexes of the rooms, the largest consumer first. */
    rooms: number[];
    /** Finds the parts of a name to highlight. */
    match: NameMatch;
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
        show_sources: config?.show_sources ?? defaults.show_sources,
        return_after: config?.return_after ?? defaults.return_after,
        limits: defaults.limits.map((limit, index) => config?.limits?.[index] ?? limit),
        panel_width: config?.panel_width ?? defaults.panel_width,
        panel_height: config?.panel_height ?? defaults.panel_height,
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
        houseUnmeasured: readPower(states, tree.houseUnmeasuredPowerEntityId),
        devices,
        rooms: rooms.map((room, index) => room.area ? computeRoom(devices, boxes, room.area) : undefined),
        shared: { total: sumOwnPower(shared), devices: shared },
        boxes,
        houseModeEntityId: tree.houseModeEntityId,
        houseModes: tree.houseModes,
        houseMode: tree.houseModes.find(({ option }) => option === states[tree.houseModeEntityId ?? ""]?.state),
    };
}

/** One room's devices with everything above them, the largest part first or by name. */
export function computeRoomTree(
    model: ElectricityModel,
    hass: HomeAssistant,
    room: Room,
    elementDefaults?: ElementDefaultConfig[],
    compareNames?: CompareNames,
): PlaceTree {
    const placedEntityIds = getRoomEntityIds(hass, room, elementDefaults);
    const unknown = readUnknownDevices(model, hass, placedEntityIds).map((reading) => createNode(model, reading));
    return {
        nodes: getPlaceNodes(model, isDeviceOf(room, placedEntityIds), {
            // Nothing counts in a room without an area
            isCountedHere: ({ device }) => device.countedAreaId === room.area,
            partOf: room.area ? "livePower" : undefined,
            compareNames,
        }),
        unknown: compareNames ? sortNodes(unknown, compareNames) : unknown,
    };
}

/** Whether a device is in the room: by its area, or by an element placed there. */
function isDeviceOf(room: Room, placedEntityIds: Set<string>): (reading: DeviceReading) => boolean {
    return ({ device }) => device.areaIds.includes(room.area!) || device.entityIds.some((id) => placedEntityIds.has(id));
}

/** The devices shared between rooms with everything above them, and the part of their power that counts as shared. */
export function computeSharedTree(model: ElectricityModel, compareNames?: CompareNames): PlaceTree {
    const shared = new Set(model.shared.devices);
    const isShared = (reading: DeviceReading) => shared.has(reading);
    // The own power, as in the total of the shared devices
    return { nodes: getPlaceNodes(model, isShared, { isCountedHere: isShared, partOf: "ownPower", withRooms: true, compareNames }), unknown: [] };
}

function computePlaceTree(
    model: ElectricityModel,
    hass: HomeAssistant,
    { rooms, element_defaults }: RoomsConfig,
    place: ElectricityPlace,
    compareNames?: CompareNames,
): PlaceTree {
    return place === "shared" ? computeSharedTree(model, compareNames) : computeRoomTree(model, hass, rooms[place], element_defaults, compareNames);
}

/** The rooms and the shared power as sections, with everything in the one that is selected or that a selected device is in. */
export function getPlaceSections(
    model: ElectricityModel,
    hass: HomeAssistant,
    config: RoomsConfig,
    places: ElectricityPlace[],
    selection?: ElectricitySelection,
    compareNames?: CompareNames,
): TreeSection[] {
    const openPlace = selection?.list === "rooms" ? selection.place : undefined;
    const isAnyOn = ({ isOn, children }: DeviceNode): boolean => isOn || children.some(isAnyOn);
    return places.map((place) => {
        const tree = computePlaceTree(model, hass, config, place, compareNames);
        const rows = [...tree.nodes, ...tree.unknown];
        return {
            heading: { place, isOn: rows.some(isAnyOn) },
            ...(place === openPlace ? tree : { nodes: [] }),
            count: rows.length,
        };
    });
}

/**
 * The boxes by power or by name, with their devices from all rooms in the same order under the one that is selected in
 * this list, or that a selected device is in.
 * Everything under the breaker or other device on the way to the selected one is listed too.
 */
export function getBoxSections(model: ElectricityModel, selection?: ElectricitySelection, compareNames?: CompareNames): TreeSection[] {
    const { type, id } = selection?.list === "boxes" ? selection : {};
    const way = type === "device" ? getWay(model, id!) : [];
    const openId = type === "device" ? way[0]?.device.boxId : id;
    const topLevel = getTopLevel(model, (reading) => reading === way[0], compareNames).map(({ node }) => node);
    return getBoxes(model, compareNames).map((heading) => {
        const inBox = topLevel.filter(({ device }) => device.boxId === heading.box.id);
        return { heading, nodes: heading.box.id === openId ? inBox : [], count: inBox.length };
    });
}

/**
 * The top-level devices by power, with everything under the one that is selected in this list, or that a selected device
 * is in. The short list has the largest ones beside the plan, and all that use power under it. The one with the selection
 * is always listed. By name all of them are.
 */
export function getConsumers(
    model: ElectricityModel,
    { narrow, showsAll }: { narrow: boolean; showsAll: boolean },
    selection?: ElectricitySelection,
    compareNames?: CompareNames,
): Consumers {
    const [open] = selection?.list === "consumers" ? getWay(model, selection.id) : [];
    const consumers = getTopLevel(model, (reading) => reading === open, compareNames);
    if (compareNames) return { sections: consumers.map(({ node }) => toConsumerSection(node)), hiddenCount: 0, hiddenOffCount: 0, isLong: false };
    const others = consumers.filter(({ node, power }, index) => node.device !== open?.device && (narrow ? power === 0 : index >= LARGEST_CONSUMERS));
    const hidden = showsAll ? [] : others;

    const listed = consumers.filter((consumer) => !hidden.includes(consumer));
    const unexplained = getUnexplained(model);
    // Never the only one that is left out
    const showsUnexplained = unexplained && (narrow || hidden.length === 0);
    return {
        sections: [
            ...listed.filter(({ power }) => power > 0).map(({ node }) => toConsumerSection(node)),
            ...(showsUnexplained ? [{ heading: { unexplained }, nodes: [], count: 0 }] : []),
            ...listed.filter(({ power }) => power === 0).map(({ node }) => toConsumerSection(node)),
        ],
        hiddenCount: hidden.length,
        hiddenOffCount: hidden.filter(({ node }) => node.status.text === "off").length,
        isLong: others.length > 0,
    };
}

/** The top-level devices, the largest consumer first or by name, with everything under the open ones. */
function getTopLevel(
    model: ElectricityModel,
    isOpen: (reading: DeviceReading) => boolean,
    compareNames?: CompareNames,
): { power: number; node: DeviceNode }[] {
    return model.devices.filter(({ parent }) => !parent).map((reading) => ({
        power: getUsedPower(reading),
        node: createNode(model, reading, { withRooms: true, isShown: isOpen(reading) ? () => true : undefined, compareNames }),
    })).sort((a, b) => compareNames ? compareNames(a.node.device.name, b.node.device.name) : b.power - a.power);
}

function toConsumerSection(node: DeviceNode): TreeSection {
    return { heading: "consumer", nodes: [node], count: node.count };
}

/** What no device explains, from 1 W. */
function getUnexplained({ houseUnmeasured }: ElectricityModel): PowerTotal | undefined {
    return houseUnmeasured !== null && houseUnmeasured >= USING_FROM_W ? { power: houseUnmeasured, isEstimated: false } : undefined;
}

/** One level up from the selection, in the same list: the device it hangs on, else its room or its box; none from these, nor from a consumer. */
export function getSelectionAbove(model: ElectricityModel, selection: ElectricitySelection): ElectricitySelection | undefined {
    if (selection.type !== "device") return undefined;
    const reading = model.devices.find(({ device }) => device.id === selection.id);
    if (reading?.parent) return { ...selection, id: reading.parent.device.id };
    if (selection.list === "rooms") return { list: "rooms", place: selection.place, type: "room" };
    return selection.list === "boxes" && reading?.device.boxId ? { list: "boxes", type: "box", id: reading.device.boxId } : undefined;
}

/**
 * The selection when its list can show it, else `undefined`: the normal list, or the result of a search. That has a room
 * and a box by their own names, and a device from one that it doesn't have among the consumers.
 */
export function keepSelection(
    model: ElectricityModel,
    hass: HomeAssistant,
    config: RoomsConfig,
    selection: ElectricitySelection,
    matches?: ElectricityMatches,
): ElectricitySelection | undefined {
    const toConsumer = (id: string): ElectricitySelection | undefined =>
        matches?.devices.has(id) ? { list: "consumers", type: "device", id } : undefined;
    if (selection.list === "rooms") {
        const { place } = selection;
        const isPlaceListed = place === "shared" ? !matches && model.shared.devices.length > 0
            : matches ? matches.rooms.includes(place) : place < config.rooms.length;
        if (selection.type === "room") return isPlaceListed ? selection : undefined;
        const isListed = ({ device, children }: DeviceNode): boolean => device.id === selection.id || children.some(isListed);
        const tree = isPlaceListed ? computePlaceTree(model, hass, config, place) : undefined;
        if (tree && [...tree.nodes, ...tree.unknown].some(isListed)) return selection;
        return toConsumer(selection.id);
    }
    const { type, id } = selection;
    if (selection.list === "consumers") {
        return (matches ? matches.devices.has(id) : model.devices.some(({ device }) => device.id === id)) ? selection : undefined;
    }
    const boxId = type === "box" ? id : model.devices.find(({ device }) => device.id === id)?.device.boxId;
    if (model.boxes.some(({ box }) => box.id === boxId && (!matches || matches.boxes.has(box.id)))) return selection;
    return type === "device" ? toConsumer(id) : undefined;
}

/**
 * Indexes of the rooms in which Helman has a device or a box, and of the open one. The others can exist only on the plan.
 * It doesn't depend on any state, so that no toggle moves.
 */
export function getListedRooms(
    model: ElectricityModel,
    hass: HomeAssistant,
    { rooms, element_defaults }: RoomsConfig,
    openPlace?: ElectricityPlace,
): number[] {
    return [...rooms.keys()].filter((index) => index === openPlace || !!model.rooms[index]?.boxes.length
        || model.devices.some(isDeviceOf(rooms[index], getRoomEntityIds(hass, rooms[index], element_defaults))));
}

/** Indexes of the rooms that use power, or of the listed ones, the largest consumer first. */
export function getRoomsByPower({ rooms }: ElectricityModel, isListed?: (index: number) => boolean): number[] {
    const power = (index: number) => rooms[index]?.total.power ?? 0;
    return [...rooms.keys()].filter(isListed ?? ((index) => power(index) >= USING_FROM_W)).sort((a, b) => power(b) - power(a));
}

/** The listed rooms by name. */
export function getRoomsByName(hass: HomeAssistant, { rooms }: RoomsConfig, listed: number[], compareNames: CompareNames): number[] {
    const names = rooms.map((room) => getRoomName(hass, room));
    return [...listed].sort((a, b) => compareNames(names[a], names[b]));
}

/** The listed rooms that use no power: those without any power first, then as in the config. */
export function getRoomsWithoutUse(model: ElectricityModel, listed: number[]): number[] {
    const using = new Set(getRoomsByPower(model));
    const rank = (index: number) => isWithoutPower(model.rooms[index]) ? 0 : 1;
    return listed.filter((index) => !using.has(index)).sort((a, b) => rank(a) - rank(b));
}

/** Whether a device's switch can be turned on and off. */
export function canSwitch(states: States, entityId: string): boolean {
    return !["climate", "media_player"].includes(entityId.split(".")[0])
        || ((states[entityId].attributes.supported_features ?? 0) & ON_OFF_FEATURES) === ON_OFF_FEATURES;
}

/** All of the room's breakers are off. */
export function isWithoutPower(room: RoomElectricity | undefined): boolean {
    return !!room?.withoutPower.includes("everything");
}

/**
 * What the text finds in the names of the devices, boxes and rooms, or `undefined` without a word in it.
 * Close spellings count only when nothing matches exactly.
 */
export function searchElectricity(model: ElectricityModel, hass: HomeAssistant, config: RoomsConfig, text: string): ElectricityMatches | undefined {
    if (wordsOf(text).length === 0) return undefined;
    const listed = getListedRooms(model, hass, config);
    const search = (isClose: boolean): ElectricityMatches => {
        const match: NameMatch = (name) => matchName(text, name, isClose);
        return {
            devices: new Set(model.devices.filter(({ device }) => match(device.name)).map(({ device }) => device.id)),
            boxes: new Set(model.boxes.filter(({ box }) => match(box.displayName)).map(({ box }) => box.id)),
            rooms: getRoomsByPower(model, (index) => listed.includes(index) && match(getRoomName(hass, config.rooms[index])) !== null),
            match,
        };
    };
    const exact = search(false);
    return exact.devices.size + exact.boxes.size + exact.rooms.length > 0 ? exact : search(true);
}

/** The result of a search in the lists of the panel: the matching rooms and boxes as in their normal lists, and the consumers with the matching devices. */
export function getFoundSections(
    model: ElectricityModel,
    hass: HomeAssistant,
    config: RoomsConfig,
    matches: ElectricityMatches,
    selection?: ElectricitySelection,
    compareNames?: CompareNames,
): Record<ElectricityList, TreeSection[]> {
    const rooms = compareNames ? getRoomsByName(hass, config, matches.rooms, compareNames) : matches.rooms;
    return {
        rooms: getPlaceSections(model, hass, config, rooms, selection, compareNames),
        consumers: getFoundConsumers(model, matches, selection, compareNames),
        boxes: getBoxSections(model, selection, compareNames).filter(({ heading }) => matches.boxes.has((heading as BoxReading).box.id)),
    };
}

/**
 * The matching devices with everything above them, the largest consumer first or by name, and what the selection lists
 * besides. The number of rows under a row stays that of all of them.
 */
function getFoundConsumers(
    model: ElectricityModel,
    matches: ElectricityMatches,
    selection?: ElectricitySelection,
    compareNames?: CompareNames,
): TreeSection[] {
    const deviceId = selection?.list === "consumers" ? selection.id : undefined;
    const hasSelection = ({ device, children }: DeviceNode): boolean => device.id === deviceId || children.some(hasSelection);
    // A selected row that is no match is listed only with everything on its breaker
    const isUnfound = deviceId !== undefined && !matches.devices.has(deviceId);
    const cut = (node: DeviceNode): DeviceNode[] => {
        if (node.device.id === deviceId || (isUnfound && hasSelection(node))) return [node];
        const children = node.children.flatMap(cut);
        return matches.devices.has(node.device.id) || children.length > 0 ? [{ ...node, children, otherThings: undefined }] : [];
    };
    return getTopLevel(model, () => true, compareNames).flatMap(({ node }) => cut(node)).map(toConsumerSection);
}

/** Ids of the device and of everything above it. */
export function getWayIds(model: ElectricityModel, deviceId: string): Set<string> {
    return new Set([deviceId, ...getWay(model, deviceId).map(({ device }) => device.id)]);
}

/**
 * What the selected device or box powers and the boxes on the way to it; `undefined` for a room, and when it is gone.
 * A device that Helman doesn't know is only in the open room.
 */
export function computeHighlight(
    model: ElectricityModel,
    hass: HomeAssistant,
    { rooms, element_defaults }: RoomsConfig,
    limits: number[],
    selection: ElectricitySelection,
    openRoomIndex?: number,
): PlanHighlight | undefined {
    if (selection.type === "room") return undefined;
    const { type, id } = selection;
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
function getShownWhole(part: PowerTotal, whole: PowerTotal | null | undefined): PowerTotal | undefined {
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
        boxes: boxes.filter(({ box }) => box.areaId === areaId),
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
            isOn: inBox.some(({ isOn }) => isOn),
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

/** For the lists: by name, or the largest consumer first and those without a reading last. */
function getBoxes({ boxes }: ElectricityModel, compareNames?: CompareNames): BoxReading[] {
    const power = ({ total }: BoxReading) => total?.power ?? -Number.MAX_VALUE;
    return [...boxes].sort((a, b) => compareNames ? compareNames(a.box.displayName, b.box.displayName) : power(b) - power(a));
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
    /** Which of the devices under it are listed. Without it nothing is under the row. */
    isShown?: (reading: DeviceReading) => boolean;
    /** What counts in the open place; everything without it. */
    isCountedHere?: (reading: DeviceReading) => boolean;
    /** Split a breaker or a device with others under it into the part that counts here, a sum of this power, and the whole. */
    partOf?: "ownPower" | "livePower";
    /** Name its rooms under the name. */
    withRooms?: boolean;
    compareNames?: CompareNames;
}

/** The listed devices with everything above them, the largest part first or by name. */
function getPlaceNodes(model: ElectricityModel, isListed: (reading: DeviceReading) => boolean, options: NodeOptions): DeviceNode[] {
    const isShown = (reading: DeviceReading): boolean => isListed(reading) || reading.children.some(isShown);
    return sortNodes(model.devices.filter((reading) => !reading.parent && isShown(reading))
        .map((reading) => createNode(model, reading, { ...options, isShown })), options.compareNames);
}

function createNode(model: ElectricityModel, reading: DeviceReading, options: NodeOptions = {}): DeviceNode {
    const { device, isOn, ownPower } = reading;
    const { isShown, isCountedHere = () => true, partOf, withRooms = false, compareNames } = options;
    // They come and go with the power, which would move the toggles. A meter behind a cut keeps its old reading.
    const hasOtherThings = !compareNames && reading.children.length > 0 && ownPower !== null && ownPower >= USING_FROM_W && hasPower(reading) && isCountedHere(reading);
    const children = isShown ? reading.children.filter(isShown) : reading.children;
    const node: DeviceNode = {
        device, status: getStatus(reading), isOn, notes: getNotes(model, reading, withRooms), children: [],
        count: children.length + (hasOtherThings ? 1 : 0),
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

    node.children = sortNodes(children.map((child) => createNode(model, child, options)), compareNames);
    if (hasOtherThings) node.otherThings = { power: { power: ownPower, isEstimated: device.isEstimated }, areaId: device.countedAreaId };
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

/** What the device and everything under it use now, in W: 0 below what counts as using power. Also of an unreachable one, whose row has no watts. */
function getUsedPower(reading: DeviceReading): number {
    const power = hasPower(reading) ? getTotal(reading)?.power ?? 0 : 0;
    return power >= USING_FROM_W ? power : 0;
}

/** What flows to the devices now, in W. */
function sumFlow(devices: DeviceReading[]): number {
    return sumOwnPower(devices, "livePower").power;
}

/** By name, or by the watts in the rows: a row with a word instead of them is among those that use nothing. */
function sortNodes(nodes: DeviceNode[], compareNames?: CompareNames): DeviceNode[] {
    const power = ({ status }: DeviceNode) => status.power?.power ?? 0;
    return nodes.sort((a, b) => compareNames ? compareNames(a.device.name, b.device.name) : power(b) - power(a));
}

function sumOwnPower(devices: DeviceReading[], key: "ownPower" | "livePower" = "ownPower"): PowerTotal {
    const sum = (readings: DeviceReading[]) => readings.reduce((total, reading) => total + (reading[key] ?? 0), 0);
    const power = sum(devices);
    const estimated = sum(devices.filter(({ device }) => device.isEstimated));
    return { power, isEstimated: estimated > 0 && estimated > power / 2 };
}

/** The devices with everything under them. */
function readDevices(devices: ElectricityDevice[], states: States): DeviceReading[] {
    const readings: DeviceReading[] = [];
    const read = (device: ElectricityDevice, isCutAbove: boolean, parent?: DeviceReading): void => {
        const controlId = getControlId(device);
        const isOff = controlId !== null && states[controlId]?.state === "off";
        const cuts = isOff && (device.isBreaker || device.children.length > 0);
        const power = readPower(states, device.powerEntityId);
        const ownPower = device.children.length === 0 ? power ?? 0
            : device.unmeasuredPowerEntityId ? readPower(states, device.unmeasuredPowerEntityId) ?? 0 : null;
        const watchedId = controlId ?? device.powerEntityId;

        let state: DeviceState;
        if (isCutAbove) state = "no_power";
        else if (watchedId !== null && !isReadable(states, watchedId)) state = "unreachable";
        else if (cuts) state = "cut";
        else if (power !== null && power >= USING_FROM_W) state = "using";
        else if (isOff) state = "off";
        else if (power !== null) state = "idle";
        else state = "unknown";

        const reading: DeviceReading = { device, state, isOn: false, power, ownPower, livePower: 0, parent, children: [] };
        readings.push(reading);
        parent?.children.push(reading);

        if (hasPower(reading)) reading.livePower = ownPower ?? 0;
        device.children.forEach((child) => read(child, isCutAbove || cuts, reading));
        // Without a control it has a reading, or what is under it uses power
        reading.isOn = hasPower(reading) && state !== "unreachable"
            && (controlId === null ? getStatus(reading).tone !== "off" : !["off", "closed"].includes(states[controlId].state));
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

/** In W; `null` without a sensor or a reading. */
function readPower(states: States, entityId: string | null | undefined): number | null {
    if (!entityId || !isReadable(states, entityId)) return null;
    const { state, attributes } = states[entityId];
    const unit: string | undefined = attributes.unit_of_measurement;
    // Without a unit it is W; mW is not MW
    const factor = !unit ? 1 : unit === "mW" ? undefined : WATTS[unit.toLowerCase()];
    const value = parseFloat(state);
    return factor === undefined || !Number.isFinite(value) ? null : value * factor;
}