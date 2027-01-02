import { test, expect } from "@playwright/test";
import type { HomeAssistant } from "../../types/ha";
import type { Room } from "../../src/cards/types";
import type { ElectricityBox, ElectricityDevice, ElectricityTree } from "../../src/utils/helman";
import {
    computeElectricity,
    computeHighlight,
    computeRoomTree,
    computeSharedTree,
    formatPower,
    getAreaPower,
    getBoxSections,
    canSwitch,
    getConsumers,
    getFoundSections,
    getElectricityViewOptions,
    getHousePower,
    getHouseShare,
    getListedRooms,
    getPowerColor,
    getPlaceSections,
    getPowerLevel,
    getRoomsByName,
    getRoomsByPower,
    getRoomsWithoutUse,
    getSelectionAbove,
    keepSelection,
    searchElectricity,
    type BoxReading,
    type DeviceNode,
    type DeviceState,
    type ElectricityPlace,
    type ElectricitySelection,
    type TreeSection,
} from "../../src/utils/electricity";
import { getPanelLimits, limitPanelSize } from "../../src/utils/electricity-panel";
import { getIconCenter } from "../../src/utils/element-position";
import { calculatePolygonCenter, calculatePolygonLabelPoint } from "../../src/utils/room-color-helpers";

type Overrides = Partial<ElectricityDevice>;
type Values = Record<string, string | number | [number | string, string | undefined]>;

/** A device named after its id, in area A unless said otherwise. */
function device(id: string, overrides: Overrides = {}): ElectricityDevice {
    const areaIds = overrides.areaIds ?? ["a"];
    return {
        id, name: id, icon: null, entityIds: [`sensor.${id}`], detailEntityId: `sensor.${id}`,
        powerEntityId: `sensor.${id}`, isEstimated: false, switchEntityId: null, coverEntityId: null,
        areaIds, countedAreaId: areaIds.length === 1 ? areaIds[0] : null, boxId: null, isBreaker: false, roomCircuit: [],
        offInModes: [], children: [],
        ...overrides,
    };
}

function breaker(id: string, overrides: Overrides = {}): ElectricityDevice {
    return device(id, { switchEntityId: `switch.${id}`, isBreaker: true, ...overrides });
}

/** States by entity id: a number is a power reading in W, a pair a reading with its unit. */
function statesOf(values: Values): HomeAssistant["states"] {
    return Object.fromEntries(Object.entries(values).map(([id, value]) => {
        const [state, unit] = Array.isArray(value) ? value : [value, typeof value === "number" ? "W" : undefined];
        return [id, { entity_id: id, state: String(state), attributes: { unit_of_measurement: unit } }];
    })) as unknown as HomeAssistant["states"];
}

const room = (area?: string): Room => ({ name: area ?? "none", area, boundary: [], entities: [] });
const treeOf = (...devices: ElectricityDevice[]): ElectricityTree =>
    ({ housePower: { entityId: "sensor.house", sign: 1 }, houseModeEntityId: null, houseModes: [], boxes: [], devices });

/**
 * Stands in for Helman: the house and each device with a power sensor and others under it get an unmeasured sensor,
 * `<power sensor>_rest`. It reads what everything under it leaves, a made-up value, unless the test sets it.
 */
function publishRests(tree: ElectricityTree, values: Values): { tree: ElectricityTree; states: HomeAssistant["states"] } {
    const rests: Values = {};
    const read = (entityId: string | null) => {
        const value = values[entityId ?? ""];
        return typeof value === "number" ? value : 0;
    };
    const sumOf = (devices: ElectricityDevice[]): number => devices.reduce((sum, { powerEntityId, children }) =>
        sum + (children.length > 0 ? Math.max(read(powerEntityId), sumOf(children)) : read(powerEntityId)), 0);
    const addRest = (powerEntityId: string, under: ElectricityDevice[]) => {
        rests[`${powerEntityId}_rest`] = Math.max(0, read(powerEntityId) - sumOf(under));
        return `${powerEntityId}_rest`;
    };
    const withRest = (item: ElectricityDevice): ElectricityDevice => ({
        unmeasuredPowerEntityId: item.powerEntityId !== null && item.children.length > 0 ? addRest(item.powerEntityId, item.children) : null,
        ...item, children: item.children.map(withRest),
    });
    const withRests = { houseUnmeasuredPowerEntityId: addRest(tree.housePower!.entityId, tree.devices), ...tree, devices: tree.devices.map(withRest) };
    return { tree: withRests, states: statesOf({ ...rests, ...values }) };
}

function compute(devices: ElectricityDevice[], values: Values, rooms = [room("a"), room("b")]) {
    const { tree, states } = publishRests(treeOf(...devices), values);
    const model = computeElectricity(tree, states, rooms);
    // A normal room sums only its own area, and has to agree with the whole model
    rooms.forEach(({ area }, index) => {
        if (area) expect(getAreaPower(tree, states, area)).toEqual(model.rooms[index]!.total);
    });
    return {
        ...model,
        state: (id: string): DeviceState => model.devices.find((reading) => reading.device.id === id)!.state,
        isOn: (id: string): boolean => model.devices.find((reading) => reading.device.id === id)!.isOn,
        power: (index = 0) => model.rooms[index]!.total.power,
    };
}

test.describe("device states", () => {
    const plug: Overrides = { switchEntityId: "switch.x" };
    const cover: Overrides = { coverEntityId: "cover.x" };
    // The last one is whether it is on
    const rows: [string, ElectricityDevice, Values, DeviceState, boolean][] = [
        ["an unavailable control", device("x", plug), { "switch.x": "unavailable", "sensor.x": 20 }, "unreachable", false],
        ["an unknown control", device("x", plug), { "switch.x": "unknown", "sensor.x": 20 }, "unreachable", false],
        ["a control missing in Home Assistant", device("x", plug), { "sensor.x": 20 }, "unreachable", false],
        ["an unavailable power sensor without a control", device("x"), { "sensor.x": "unavailable" }, "unreachable", false],
        ["an unavailable power sensor of a device that is on", device("x", plug), { "switch.x": "on", "sensor.x": "unavailable" }, "unknown", true],
        ["a breaker that is off with an old reading", breaker("x"), { "switch.x": "off", "sensor.x": 90 }, "cut", false],
        ["at least 1 W", device("x"), { "sensor.x": 1 }, "using", true],
        ["a charger that is off and draws 5 W", device("x", plug), { "switch.x": "off", "sensor.x": 5 }, "using", false],
        ["off without power", device("x", plug), { "switch.x": "off", "sensor.x": 0 }, "off", false],
        ["off without a power sensor", device("x", { ...plug, powerEntityId: null }), { "switch.x": "off" }, "off", false],
        ["less than 1 W", device("x", plug), { "switch.x": "on", "sensor.x": 0.9 }, "idle", true],
        ["less than 1 W without a switch", device("x"), { "sensor.x": 0 }, "idle", true],
        ["another state than off, such as a climate's", device("x", plug), { "switch.x": "cool", "sensor.x": 0 }, "idle", true],
        ["a breaker that is on and has no power sensor", breaker("x", { powerEntityId: null }), { "switch.x": "on" }, "unknown", true],
        ["a breaker with only an energy meter", breaker("x", { powerEntityId: null, switchEntityId: null }), {}, "unknown", false],
        ["no reading of its own, over a device that uses power", device("x", { powerEntityId: null, children: [device("tv")] }), { "sensor.tv": 90 }, "unknown", true],
        ["an open cover without a power sensor", device("x", { ...cover, powerEntityId: null }), { "cover.x": "open" }, "unknown", true],
        ["an open cover that stands still", device("x", cover), { "cover.x": "open", "sensor.x": 0 }, "idle", true],
        ["a closed cover", device("x", cover), { "cover.x": "closed", "sensor.x": 0 }, "idle", false],
        ["an unavailable cover", device("x", cover), { "cover.x": "unavailable", "sensor.x": 0 }, "unreachable", false],
        ["the switch before the cover", device("x", { ...plug, ...cover }), { "switch.x": "off", "cover.x": "unavailable" }, "off", false],
    ];
    for (const [name, tested, values, expected, isOn] of rows) {
        test(`${name}: ${expected}, ${isOn ? "on" : "not on"}`, () => {
            const model = compute([tested], values);
            expect([model.state("x"), model.isOn("x")]).toEqual([expected, isOn]);
        });
    }

    test("a device under a smart plug under a breaker has no power when either cuts it", () => {
        const devices = [breaker("breaker", {
            children: [device("plug", { switchEntityId: "switch.plug", children: [device("lamp", { switchEntityId: "light.lamp" })] })],
        })];
        const values = { "sensor.breaker": 0, "sensor.plug": 0, "sensor.lamp": 0, "light.lamp": "unavailable" };

        const breakerOff = compute(devices, { ...values, "switch.breaker": "off", "switch.plug": "unavailable" });
        expect(["breaker", "plug", "lamp"].map(breakerOff.state)).toEqual(["cut", "no_power", "no_power"]);

        const plugOff = compute(devices, { ...values, "switch.breaker": "on", "switch.plug": "off" });
        expect(["breaker", "plug", "lamp"].map(plugOff.state)).toEqual(["idle", "cut", "no_power"]);
        const lampOn = compute(devices, { ...values, "switch.breaker": "on", "switch.plug": "off", "light.lamp": "on" });
        expect(["breaker", "plug", "lamp"].map(lampOn.isOn)).toEqual([true, false, false]);

        const allOn = compute(devices, { ...values, "switch.breaker": "on", "switch.plug": "on" });
        expect(["breaker", "plug", "lamp"].map(allOn.state)).toEqual(["idle", "idle", "unreachable"]);
    });

    test("an unreachable breaker says nothing about the devices under it", () => {
        const model = compute([breaker("breaker", { children: [device("fridge")] })],
            { "switch.breaker": "unavailable", "sensor.breaker": "unavailable", "sensor.fridge": 60 });
        expect(["breaker", "fridge"].map(model.state)).toEqual(["unreachable", "using"]);
    });
});

test.describe("rooms without power", () => {
    const sockets = (id: string) => breaker(id, { roomCircuit: ["sockets"] });
    const lights = (id: string) => breaker(id, { roomCircuit: ["lights"], areaIds: ["a", "b"] });
    const marks = (devices: ElectricityDevice[], states: Record<string, string>) =>
        compute(devices, Object.fromEntries(Object.entries(states).map(([id, state]) => [`switch.${id}`, state])))
            .rooms.map((result) => result!.withoutPower);

    test("a breaker for lights is off, in every room it serves", () => {
        expect(marks([lights("l"), sockets("s")], { l: "off", s: "on" })).toEqual([["lights"], ["lights"]]);
    });

    test("one of two socket breakers is off", () => {
        expect(marks([sockets("s1"), sockets("s2"), lights("l")], { s1: "off", s2: "on", l: "on" })).toEqual([["sockets"], []]);
        // Not everything, although every breaker for lights is off
        expect(marks([sockets("s1"), sockets("s2"), lights("l")], { s1: "off", s2: "on", l: "off" })).toEqual([["lights", "sockets"], ["lights"]]);
    });

    test("everything only when both kinds are known and all are off", () => {
        expect(marks([sockets("s1"), sockets("s2"), lights("l")], { s1: "off", s2: "off", l: "off" })).toEqual([["everything"], ["lights"]]);
    });

    test("one breaker for both", () => {
        const both = breaker("x", { roomCircuit: ["lights", "sockets"] });
        expect(marks([both], { x: "off" })).toEqual([["everything"], []]);
        expect(marks([both], { x: "on" })).toEqual([[], []]);
    });

    test("an unreachable breaker is not known to be off", () => {
        expect(marks([sockets("s"), lights("l")], { s: "unavailable", l: "off" })).toEqual([["lights"], ["lights"]]);
        expect(marks([sockets("s"), lights("l")], { s: "unavailable" })).toEqual([[], []]);
    });

    test("a breaker that is not a room circuit marks nothing", () => {
        expect(marks([breaker("oven")], { oven: "off" })).toEqual([[], []]);
    });
});

test.describe("totals", () => {
    test("add up the readings unrounded: ten devices with 0.8 W are 8 W", () => {
        const ids = Array.from({ length: 10 }, (_, index) => `d${index}`);
        const model = compute(ids.map((id) => device(id)), Object.fromEntries(ids.map((id) => [`sensor.${id}`, 0.8])));
        expect(model.power()).toBeCloseTo(8);
        expect(model.state("d0")).toBe("idle");
    });

    test("count what Helman leaves unmeasured under a breaker, whatever its state", () => {
        const devices = [breaker("breaker", {
            areaIds: ["a", "b"], countedAreaId: "a", children: [device("tv"), device("other", { areaIds: ["b"] })],
        })];
        const values = { "sensor.breaker": 100, "sensor.tv": 30, "sensor.other": 20 };
        for (const state of ["on", "off", "unavailable"]) {
            const model = compute(devices, { ...values, "switch.breaker": state });
            // The breaker counts in area A: the 50 W of its rest, and the TV
            expect([model.power(0), model.power(1)]).toEqual([80, 20]);
        }
    });

    test("a reading below 0 is taken off", () => {
        expect(compute([device("tv"), device("export")], { "sensor.tv": 30, "sensor.export": -5 }).power()).toBe(25);
    });

    test("a parent without a power sensor adds nothing, and Helman doesn't take the devices under it off the breaker", () => {
        const model = compute([breaker("breaker", {
            children: [device("strip", { powerEntityId: null, children: [device("tv"), device("console")] })],
        })], { "switch.breaker": "on", "sensor.breaker": 100, "sensor.breaker_rest": 100, "sensor.tv": 30, "sensor.console": 20 });
        expect(model.devices.map(({ ownPower }) => ownPower)).toEqual([100, null, 30, 20]);
        expect(model.power()).toBe(150);
    });

    test("a parent that reads less than its devices adds nothing, and Helman takes only its reading off the breaker", () => {
        const model = compute([breaker("breaker", {
            children: [device("plug", { children: [device("tv")] })],
        })], { "switch.breaker": "on", "sensor.breaker": 100, "sensor.breaker_rest": 90, "sensor.plug": 10, "sensor.plug_rest": 0, "sensor.tv": 40 });
        expect(model.devices.map(({ ownPower }) => ownPower)).toEqual([90, 0, 40]);
        expect(model.power()).toBe(130);
    });

    test("convert W, kW and MW, and count what can't be read as 0", () => {
        const model = compute(["w", "none", "kw", "mw", "milli", "text", "gone", "missing"].map((id) => device(id)), {
            "sensor.w": 1, "sensor.none": [2, undefined], "sensor.kw": [0.5, "kW"], "sensor.mw": [0.001, "MW"],
            "sensor.milli": [7, "mW"], "sensor.text": "abc", "sensor.gone": "unavailable",
        });
        expect(model.power()).toBe(1 + 2 + 500 + 1000);
    });

    test("are estimated when more than half is", () => {
        const devices = [device("measured"), device("estimated", { isEstimated: true })];
        const isEstimated = (measured: number, estimated: number) =>
            compute(devices, { "sensor.measured": measured, "sensor.estimated": estimated }).rooms[0]!.total.isEstimated;
        expect(isEstimated(10, 11)).toBe(true);
        expect(isEstimated(10, 10)).toBe(false);
        expect(isEstimated(-10, 0)).toBe(false);
        expect(isEstimated(0, 0)).toBe(false);
    });

    test("name the largest consumer", () => {
        const model = compute([breaker("breaker", { children: [device("tv"), device("lamp")] })],
            { "switch.breaker": "on", "sensor.breaker": 100, "sensor.tv": 70, "sensor.lamp": 25 });
        expect(model.rooms[0]!.largest?.device.id).toBe("tv");
        expect(model.rooms[1]!.largest).toBeUndefined();
    });

    test("a room without an area has none", () => {
        expect(compute([device("tv")], { "sensor.tv": 1 }, [room()]).rooms).toEqual([undefined]);
    });

    test("shared between rooms: devices that count in none of their areas", () => {
        const model = compute([
            breaker("lights", { areaIds: ["a", "b"], children: [device("lamp")] }),
            device("pump", { areaIds: ["b", "off_plan"] }),
            device("counted", { areaIds: ["a", "b"], countedAreaId: "b" }),
            device("nowhere", { areaIds: [] }),
            device("off_plan", { areaIds: ["off_plan"] }),
            device("shared_off_plan", { areaIds: ["off_plan", "off_plan_2"] }),
        ], {
            "switch.lights": "on", "sensor.lights": 15, "sensor.lamp": 10, "sensor.pump": 40,
            "sensor.counted": 100, "sensor.nowhere": 200, "sensor.off_plan": 300, "sensor.shared_off_plan": 400,
        });
        expect(model.shared.devices.map(({ device, ownPower }) => [device.id, ownPower])).toEqual([["pump", 40], ["lights", 5]]);
        expect(model.shared.total).toEqual({ power: 45, isEstimated: false });
        expect([model.power(0), model.power(1)]).toEqual([10, 100]);
    });

    test("the rooms by power, from 1 W", () => {
        const model = compute(["a", "b", "c", "d"].map((id) => device(id, { areaIds: [id] })),
            { "sensor.a": 40, "sensor.b": 0.9, "sensor.c": 1, "sensor.d": 700 }, ["a", "b", "c", "d", undefined].map(room));
        expect(getRoomsByPower(model)).toEqual([3, 0, 2]);
        expect(getRoomsWithoutUse(model, [0, 1, 2, 3, 4])).toEqual([1, 4]);
    });

    test("of the rooms below 1 W those without any power are first", () => {
        const both = (id: string) => breaker(id, { areaIds: [id], roomCircuit: ["lights", "sockets"] });
        const model = compute([both("b"), breaker("c", { areaIds: ["c"], roomCircuit: ["lights"] }), both("d"), device("e", { areaIds: ["e"] })],
            { "switch.b": "on", "switch.c": "off", "switch.d": "off", "sensor.e": 5 }, ["a", "b", "c", "d", "e"].map(room));
        expect(getRoomsWithoutUse(model, [0, 1, 2, 3, 4])).toEqual([3, 0, 1, 2]);
    });

    test("only rooms with a device or a box from Helman are listed, whatever their state, and the open one", () => {
        const byName = new Intl.Collator("en").compare;
        const placed = (entity: string) => [{ entity, plan: {} }];
        const rooms: Room[] = [
            { ...room("a"), name: "Room with a device" },
            { ...room(), name: "Placed room", entities: placed("switch.pump") },
            { ...room("c"), name: "Box room" },
            { ...room("d"), name: "Empty room" },
            { ...room(), name: "Info panel room", entities: placed("light.x") },
        ];
        const tree = { ...treeOf(
            breaker("sockets", { roomCircuit: ["lights", "sockets"], children: [device("solar pannel")] }),
            device("pump", { areaIds: [], entityIds: ["switch.pump"], switchEntityId: "switch.pump" }),
        ), boxes: [{ id: "main", displayName: "Main", areaId: "c", fedBy: null, backedUp: false }] };
        const on: Values = { "switch.sockets": "on", "sensor.sockets": 60, "sensor.solar pannel": 60, "switch.pump": "on", "sensor.pump": 40, "light.x": "on" };
        for (const [values, withoutUse] of [
            [on, [1, 2]],
            [{ ...on, "sensor.sockets": 0, "sensor.solar pannel": 0, "switch.pump": "off", "sensor.pump": 0 }, [0, 1, 2]],
            [{ ...on, "switch.sockets": "off", "sensor.sockets": 0, "sensor.solar pannel": 0 }, [0, 1, 2]],
            [{ "switch.sockets": "unavailable", "switch.pump": "unavailable" }, [0, 1, 2]],
        ] as const) {
            const states = statesOf(values as Values);
            const hass = { states } as HomeAssistant;
            const model = computeElectricity(tree, states, rooms);
            const listed = getListedRooms(model, hass, { rooms });
            expect(listed).toEqual([0, 1, 2]);
            expect(getRoomsByName(hass, { rooms }, listed, byName)).toEqual([2, 1, 0]);
            expect(getRoomsWithoutUse(model, listed)).toEqual(withoutUse);
            expect(searchElectricity(model, hass, { rooms }, "room")!.rooms).toEqual([0, 1, 2]);
            // The room is no match, so a close spelling of a device is
            const { rooms: found, devices } = searchElectricity(model, hass, { rooms }, "panel")!;
            expect([found, [...devices]]).toEqual([[], ["solar pannel"]]);

            expect(([0, 3, 4, "shared"] as const).map((place) => getListedRooms(model, hass, { rooms }, place)))
                .toEqual([[0, 1, 2], [0, 1, 2, 3], [0, 1, 2, 4], [0, 1, 2]]);
        }
    });
});

test.describe("the house and its limits", () => {
    test("the house meter's sign", () => {
        const tree = (sign: 1 | -1): ElectricityTree => ({ ...treeOf(), housePower: { entityId: "sensor.house", sign } });
        expect(getHousePower(tree(1), statesOf({ "sensor.house": [1.6, "kW"] }))?.power).toBe(1600);
        expect(getHousePower(tree(-1), statesOf({ "sensor.house": -900 }))?.power).toBe(900);
        expect(getHousePower(tree(1), statesOf({ "sensor.house": "unavailable" }))).toBeUndefined();
        expect(getHousePower({ ...treeOf(), housePower: null }, {})).toBeUndefined();
    });

    test("a limit is reached by its own value", () => {
        expect([49.9, 50, 300, 1000].map((power) => getPowerLevel(power, [50, 300, 1000]))).toEqual([0, 1, 2, 3]);
    });

    test("a row is yellow also below the first limit", () => {
        expect([1, 50, 300, 1000].map((power) => getPowerColor(power, [50, 300, 1000]))).toEqual(["#ffc83d", "#ffc83d", "#ff9124", "#ff5136"]);
    });

    test("a row's share of the house", () => {
        const watts = (power: number) => ({ power, isEstimated: false });
        expect(getHouseShare(watts(250), watts(1000))).toBe(0.25);
        // The house's reading can be older than the device's
        expect(getHouseShare(watts(1200), watts(1000))).toBe(1);
        expect(getHouseShare(watts(0.9), watts(1000))).toBeUndefined();
        expect(getHouseShare(null, watts(1000))).toBeUndefined();
        for (const house of [undefined, watts(0), watts(-300)]) expect(getHouseShare(watts(250), house)).toBeUndefined();
    });

    test("formatPower", () => {
        const format = (power: number, isEstimated = false) => formatPower({ power, isEstimated });
        expect([format(0.4), format(661.4), format(999.6), format(1649), format(139, true)])
            .toEqual(["0 W", "661 W", "1.0 kW", "1.6 kW", "≈ 139 W"]);
    });
});

test.describe("a room's tree", () => {
    const inBox = (boxId: string, item: ElectricityDevice): ElectricityDevice =>
        ({ ...item, boxId, children: item.children.map((child) => inBox(boxId, child)) });
    const box = (id: string, overrides: Partial<ElectricityBox> = {}): ElectricityBox =>
        ({ id, displayName: id, areaId: null, fedBy: null, backedUp: null, ...overrides });
    /** The branch's meter is live, those of the plug and the TV keep an old reading once the plug is off. */
    const OLD_READING_BRANCH = breaker("x", { powerEntityId: null, children: [
        device("branch", { children: [device("plug", { switchEntityId: "switch.plug", children: [device("tv")] })] }),
    ] });
    const NIGHT = { houseModeEntityId: "select.mode", houseModes: [{ id: "normal", option: "0", name: "Normal" }, { id: "n", option: "1", name: "Night" }] };

    /** The electricity of a plan with the rooms A to E, and the tree of one of them. */
    function open(
        devices: ElectricityDevice[],
        values: Values = {},
        { boxes = [], areaId = "a", entities = [], helman = {} }:
            { boxes?: ElectricityBox[]; areaId?: string; entities?: Room["entities"]; helman?: Partial<ElectricityTree> } = {},
    ) {
        const rooms = ["a", "b", "c", "d", "e"].map((id, index): Room => ({
            ...room(id), entities: id === areaId ? entities : [],
            boundary: [[index * 1000, 100], [index * 1000 + 400, 100], [index * 1000 + 400, 400], [index * 1000, 400]],
        }));
        const { tree: helmanTree, states } = publishRests({ ...treeOf(...devices), boxes, ...helman }, values);
        const hass = { states } as HomeAssistant;
        const model = computeElectricity(helmanTree, states, rooms);
        const openIndex = rooms.findIndex(({ area }) => area === areaId);
        const tree = computeRoomTree(model, hass, rooms[openIndex]);

        /** A room's area for the place of its label, else the place itself. */
        const placeName = ({ x, y }: { x: number; y: number }) => y === 250 && x % 1000 === 200 ? rooms[(x - 200) / 1000].area : `${x},${y}`;
        const compute = (type: "device" | "box", id: string) =>
            computeHighlight(model, hass, { rooms }, [50, 300, 1000], { list: "boxes", type, id }, openIndex);
        const highlight = (type: "device" | "box", id: string) => {
            const result = compute(type, id);
            return result && {
                rooms: result.rooms.map((index) => rooms[index].area),
                boxes: result.boxes.map(({ point }) => placeName(point)),
                /** From, to and the level of the power, "-" for a still line. */
                lines: result.lines.map(({ from, to, level }) => `${placeName(from)} > ${placeName(to)}: ${level ?? "-"}`),
                icon: result.icon && [result.icon.device.id, placeName(result.icon.point), result.icon.isOn ? "on" : "off"],
            };
        };
        /** What is muted beside the open room, and which lines are between boxes. */
        const looks = (type: "device" | "box", id: string) => {
            const { mutedRooms, boxes, lines } = compute(type, id)!;
            const names = (shown: typeof lines) => shown.map(({ from, to }) => `${placeName(from)} > ${placeName(to)}`);
            return {
                mutedRooms: mutedRooms.map((index) => rooms[index].area),
                mutedBoxes: boxes.filter(({ isMuted }) => isMuted).map(({ point }) => placeName(point)),
                mutedLines: names(lines.filter(({ isMuted }) => isMuted)),
                betweenBoxes: names(lines.filter(({ isBetweenBoxes }) => isBetweenBoxes)),
            };
        };
        return { model, hass, rooms, tree, highlight, looks };
    }

    /** Rows as nested ids. */
    const idsOf = (nodes: DeviceNode[]): unknown[] =>
        nodes.map(({ device, children }) => children.length > 0 ? [device.id, idsOf(children)] : device.id);
    /** Sections as { heading: rows }. */
    const outline = (sections: TreeSection[]) => sections.map(({ heading, nodes }) =>
        [typeof heading !== "object" ? heading : "place" in heading ? heading.place : "box" in heading ? heading.box.id : "unexplained", idsOf(nodes)]);

    test.describe("what a row shows", () => {
        const plug: Overrides = { switchEntityId: "switch.x" };
        const lamp = device("lamp", { areaIds: ["b"] });
        const watts = (power: number, isEstimated = false) => ({ power, isEstimated });
        const using = (power: number, isEstimated = false) => ({ text: "power", power: watts(power, isEstimated), tone: "using" });
        const idle = { text: "power", power: watts(0), tone: "idle" };
        const on = { text: "on", power: null, tone: "idle" };
        const unknown = { text: "power", power: null, tone: "off" };
        const off = { text: "off", power: null, tone: "off" };
        const cut = { text: "off", power: null, tone: "no_power" };
        const unreachable = { text: "unreachable", power: null, tone: "off" };
        const unmeasured: Overrides = { powerEntityId: null };
        const feeds = (roomCount: number) => [{ type: "feeds", roomCount }];
        const circuit: Overrides = { roomCircuit: ["sockets"] };
        // The last one is the whole that the row's power is a part of
        const rows: [string, ElectricityDevice, Values, object, object[], object?][] = [
            ["using power", device("x"), { "sensor.x": 27 }, using(27), []],
            ["using power, estimated", device("x", { isEstimated: true }), { "sensor.x": 27 }, using(27, true), []],
            ["a switched plug without a meter, over a TV that uses power", device("x", { ...plug, ...unmeasured, children: [device("tv")] }),
                { "switch.x": "on", "sensor.tv": 90 }, using(90), [{ type: "smart_plug" }]],
            ["the same plug over a TV that uses nothing", device("x", { ...plug, ...unmeasured, children: [device("tv")] }),
                { "switch.x": "on", "sensor.tv": 0.9 }, on, [{ type: "smart_plug" }]],
            ["without a switch and a meter, over a TV that uses power", device("x", { ...unmeasured, children: [device("tv")] }), { "sensor.tv": 90 }, using(90), []],
            ["idle, also from half a watt", device("x"), { "sensor.x": 0.9 }, idle, []],
            ["unknown, with a switch", device("x", { ...plug, ...unmeasured }), { "switch.x": "on" }, on, []],
            ["unknown, without a switch", device("x", unmeasured), {}, unknown, []],
            ["a closed cover", device("x", { coverEntityId: "cover.x", ...unmeasured }), { "cover.x": "closed" }, unknown, []],
            ["off", device("x", plug), { "switch.x": "off", "sensor.x": 0 }, off, []],
            ["not reachable", device("x", plug), { "switch.x": "unavailable" }, unreachable, [{ type: "not_reachable" }]],
            ["a plug that is off, with a device under it", device("x", { ...plug, children: [device("tv")] }), { "switch.x": "off", "sensor.x": 90 }, cut, [{ type: "smart_plug" }]],
            ["a smart plug with a device under it", device("x", { ...plug, children: [device("tv")] }), { "switch.x": "on", "sensor.x": 98 },
                using(98), [{ type: "smart_plug" }]],

            ["a breaker whose devices are all in another room", breaker("x", { areaIds: ["a", "b"], children: [lamp] }), { "switch.x": "on", "sensor.x": 64 },
                idle, feeds(2), watts(64)],
            ["the same breaker without a power sensor", breaker("x", { areaIds: ["a", "b"], ...unmeasured, children: [lamp] }),
                { "switch.x": "on", "sensor.lamp": 12 }, idle, feeds(2), watts(12)],
            ["a breaker shared between rooms", breaker("x", { areaIds: ["a", "b"], children: [device("tv"), lamp] }),
                { "switch.x": "on", "sensor.x": 64, "sensor.tv": 30, "sensor.lamp": 20 }, using(30), feeds(2), watts(64)],
            ["a shared breaker whose part here is estimated", breaker("x", { areaIds: ["a", "b"], children: [device("tv", { isEstimated: true }), lamp] }),
                { "switch.x": "on", "sensor.x": 64, "sensor.tv": 30, "sensor.lamp": 20 }, using(30, true), feeds(2), watts(64)],
            ["a shared breaker whose part here reads the same as the whole", breaker("x", { areaIds: ["a", "b"], children: [device("tv"), lamp] }),
                { "switch.x": "on", "sensor.x": 1240, "sensor.tv": 1210, "sensor.lamp": 20 }, using(1240), feeds(2)],
            ["a shared breaker that reads less than its device here", breaker("x", { areaIds: ["a", "b"], children: [device("tv"), lamp] }),
                { "switch.x": "on", "sensor.x": 20, "sensor.tv": 30 }, using(20), feeds(2)],
            ["an appliance that counts in another room", device("x", { areaIds: ["a", "b"], countedAreaId: "b" }), { "sensor.x": 620 }, using(620), []],
            ["a breaker without a power sensor, over a plug that is off with old readings",
                breaker("x", { ...unmeasured, children: [device("plug", { switchEntityId: "switch.plug", children: [device("tv")] })] }),
                { "switch.x": "on", "switch.plug": "off", "sensor.plug": 40, "sensor.tv": 40 }, on, feeds(1)],
            ["a breaker without a power sensor, over a measured branch with a plug that is off with a larger old reading", OLD_READING_BRANCH,
                { "switch.x": "on", "sensor.branch": 100, "switch.plug": "off", "sensor.plug": 150, "sensor.tv": 150 }, on, feeds(1)],
            ["an idle breaker", breaker("x", circuit), { "switch.x": "on", "sensor.x": 0 }, idle, feeds(1)],
            ["a room circuit without known devices", breaker("x", { ...unmeasured, ...circuit }), { "switch.x": "on" }, on, feeds(1)],
            ["a room circuit without a control", breaker("x", { switchEntityId: null, ...circuit }), { "sensor.x": 64 }, using(64), feeds(1)],
            ["a room circuit with only an energy meter", breaker("x", { switchEntityId: null, ...unmeasured, ...circuit }), {}, unknown, feeds(1)],
            ["an unreachable room circuit", breaker("x", circuit), { "switch.x": "unavailable", "sensor.x": 64 }, unreachable, [{ type: "not_reachable" }]],
            ["a room circuit that is off", breaker("x", circuit), { "switch.x": "off", "sensor.x": 64 }, cut, []],
            ["an appliance with its own breaker", breaker("x"), { "switch.x": "on", "sensor.x": 620 }, using(620), [{ type: "own_breaker" }]],
            ["an appliance whose own breaker is off", breaker("x"), { "switch.x": "off", "sensor.x": 90 }, cut, [{ type: "own_breaker" }]],
        ];
        for (const [name, item, values, status, notes, whole] of rows) {
            test(name, () => {
                const [node] = open([item], values).tree.nodes;
                expect(node.status).toEqual(status);
                expect(node.notes).toEqual(notes);
                expect(node.whole).toEqual(whole);
            });
        }

        test("a breaker is on also when its part here is 0 W", () => {
            const [node] = open([breaker("x", { areaIds: ["a", "b"], children: [lamp] })], { "switch.x": "on", "sensor.x": 64 }).tree.nodes;
            expect([node.status, node.isOn]).toEqual([idle, true]);
        });

        test("no power, under a breaker that is off", () => {
            const { tree } = open([breaker("x", { children: [device("tv"), breaker("y")] })], { "switch.x": "off", "sensor.tv": "unavailable", "switch.y": "on" });
            const noPower = { text: "no_power", power: null, tone: "no_power" };
            expect(tree.nodes[0].children.map(({ status }) => status)).toEqual([noPower, noPower]);
        });

        test("off in the house mode that switches it off, in both rows that say Off", () => {
            const notes = (option: string, state: string) => open(
                [device("lamp", { ...plug, offInModes: ["n"] }), breaker("pump", { offInModes: ["n"] }), device("other", plug)],
                { "switch.x": state, "sensor.lamp": 0, "sensor.other": 0, "switch.pump": state, "select.mode": option },
                { helman: NIGHT },
            ).tree.nodes.map((node) => node.notes.filter(({ type }) => type === "off_in_mode"));
            const night = [{ type: "off_in_mode", mode: "Night" }];
            expect(notes("1", "off")).toEqual([night, night, []]);
            expect(notes("0", "off")).toEqual([[], [], []]);
            expect(notes("1", "on")).toEqual([[], [], []]);
        });
    });

    test("devices of the area and those placed in the room, each once, with everything above them", () => {
        const { tree } = open([
            breaker("lights", { areaIds: ["b"], children: [device("placed", { areaIds: ["b"], entityIds: ["light.x", "sensor.placed"] }), device("away", { areaIds: ["b"] })] }),
            breaker("sockets", { areaIds: ["a", "b"], children: [device("plug", { areaIds: ["b"], children: [device("tv")] })] }),
            device("in_a_group", { areaIds: ["b"] }),
            device("gate", { areaIds: ["b"], entityIds: ["cover.gate"] }),
            device("listed_only", { areaIds: ["b"] }),
            device("elsewhere", { areaIds: ["b"] }),
        ], {}, { entities: [
            { entity: "light.x", plan: { left: 1 } },
            { entity: "sensor.placed", plan: { left: 2 } },
            { entity: "binary_sensor.gate", plan: { element: { control_entity: "cover.gate" } } },
            { entity: "", plan: { element: { type: "custom:group-shp", children: [{ entity: "sensor.in_a_group", plan: {} }] } } },
            "sensor.listed_only",
        ] });
        expect(idsOf(tree.nodes)).toEqual([["lights", ["placed"]], ["sockets", [["plug", ["tv"]]]], "in_a_group", "gate"]);
    });

    test("one list over all boxes, the largest part of the room first, whatever the circuit and the whole", () => {
        const { tree } = open([
            inBox("first", breaker("lights", { areaIds: ["a", "b"], roomCircuit: ["lights"], children: [device("lamp"), device("b_lamp", { areaIds: ["b"] })] })),
            inBox("first", breaker("cut", { roomCircuit: ["sockets"] })), inBox("second", breaker("oven")), device("free"),
            inBox("second", breaker("sockets", { roomCircuit: ["sockets"], children: [device("small"), device("off", { switchEntityId: "switch.off" }), device("large")] })),
        ], {
            "switch.lights": "on", "sensor.lights": 900, "sensor.lamp": 12, "sensor.b_lamp": 888, "switch.cut": "off", "sensor.cut": 700,
            "switch.oven": "on", "sensor.oven": 30, "sensor.free": 20, "switch.sockets": "on", "sensor.sockets": 60, "sensor.small": 10,
            "switch.off": "off", "sensor.off": 0, "sensor.large": 50,
        }, { boxes: [box("first"), box("second"), box("empty")] });
        expect(idsOf(tree.nodes)).toEqual([["sockets", ["large", "small", "off"]], "oven", "free", ["lights", ["lamp"]], "cut"]);
        expect(tree.nodes.map(({ notes }) => notes.some(({ type }) => type === "own_breaker"))).toEqual([false, true, false, false, false]);
    });

    test("under a breaker: its devices in the room by power, and other things only when they count there", () => {
        const devices = [breaker("x", { areaIds: ["a", "b", "c"], children: [
            device("small"), device("large"), device("b1", { areaIds: ["b"] }), device("b2", { areaIds: ["b", "c"] }), device("nowhere", { areaIds: [] }),
        ] })];
        const values = { "switch.x": "on", "sensor.small": 5, "sensor.large": 50, "sensor.b1": 1, "sensor.b2": 2, "sensor.nowhere": 0 };
        const node = (watts: number, overrides: Overrides = {}, state = "on") =>
            open([{ ...devices[0], ...overrides }], { ...values, "sensor.x": watts, "switch.x": state }).tree.nodes[0];

        const rest = ({ otherThings, count }: DeviceNode) => [otherThings, count];
        expect(node(76).children.map(({ device }) => device.id)).toEqual(["large", "small"]);
        expect(rest(node(76))).toEqual([undefined, 2]);
        expect(rest(node(76, { countedAreaId: "b" }))).toEqual([undefined, 2]);
        expect(rest(node(76, { countedAreaId: "a" }))).toEqual([{ power: { power: 18, isEstimated: false }, areaId: "a" }, 3]);
        expect(rest(node(58.9, { countedAreaId: "a" }))).toEqual([undefined, 2]);
        // An old reading behind a cut
        expect(rest(node(76, { countedAreaId: "a" }, "off"))).toEqual([undefined, 2]);
    });

    test.describe("Helman's unmeasured power of a breaker", () => {
        const gates = [device("gate_1"), device("gate_2")];
        const values = { "switch.x": "on", "sensor.x": 17, "sensor.gate_1": 8, "sensor.gate_2": 8 };
        const boxes = [box("main")];
        /** The breaker for two gates, in its room. */
        const openGates = (rest: number | string, overrides: Overrides = {}) => {
            const { model, tree } = open([inBox("main", breaker("x", { children: gates, ...overrides }))], { ...values, "sensor.x_rest": rest }, { boxes });
            const [{ otherThings, count }] = tree.nodes;
            return { otherThings, count, room: model.rooms[0]!.total.power, box: model.boxes[0].total!.power };
        };

        test("of 0 W lists no other things, although the breaker reads a watt more than its devices", () => {
            expect(openGates(0)).toEqual({ otherThings: undefined, count: 2, room: 16, box: 16 });
        });

        test("counts in the row, the room and the box as Helman has it, not as the readings leave it", () => {
            expect(openGates(5)).toEqual({ otherThings: { power: { power: 5, isEstimated: false }, areaId: "a" }, count: 3, room: 21, box: 21 });
        });

        test("counts as 0 while it can't be read, and is none in an older Helman", () => {
            const none = { otherThings: undefined, count: 2, room: 16, box: 16 };
            expect(openGates("unavailable")).toEqual(none);
            expect(openGates(5, { unmeasuredPowerEntityId: undefined })).toEqual(none);
        });

        test("is the shared power of a breaker for several rooms, which stays listed there while it can't be read", () => {
            const openShared = (rest: number | string) => {
                const { model } = open([breaker("x", { areaIds: ["a", "b"], children: gates })], { ...values, "sensor.x_rest": rest });
                return [model.shared.total.power, computeSharedTree(model).nodes.map(({ device, otherThings }) => [device.id, otherThings?.power.power])];
            };
            expect(openShared(5)).toEqual([5, [["x", 5]]]);
            expect(openShared("unavailable")).toEqual([0, [["x", undefined]]]);
        });
    });

    test("a device with others under it is split into the room's part and the whole at every level, not in a room without an area", () => {
        const plug = device("plug", { areaIds: ["a", "b"], children: [device("plug_b", { areaIds: ["b"] })] });
        const values = { "switch.x": "on", "sensor.x": 100, "sensor.plug": 40, "sensor.plug_b": 40 };
        const { model, tree } = open([breaker("x", { areaIds: ["a", "b"], children: [plug] })], values);
        const [node] = tree.nodes;
        expect([node.children[0].whole?.power, node.children[0].status.power?.power]).toEqual([40, 0]);

        const withoutArea = computeRoomTree(model, { states: statesOf(values) } as HomeAssistant, { ...room(), entities: [{ entity: "sensor.plug", plan: {} }] });
        const [placed] = withoutArea.nodes;
        expect([placed.whole, placed.status.power?.power]).toEqual([undefined, 100]);
        // Nor do other things count in it
        expect([placed.otherThings, placed.count]).toEqual([undefined, 1]);
    });

    test("the parts of a room add up to its total", () => {
        const { model, tree } = open([
            inBox("main", breaker("lights", { areaIds: ["a", "b"], children: [device("lamp"), device("b_lamp", { areaIds: ["b"] })] })),
            inBox("main", breaker("sockets", { countedAreaId: "a", areaIds: ["a", "b"], children: [
                device("plug", { children: [device("tv"), device("b_tv", { areaIds: ["b"] })] }),
            ] })),
            inBox("last", device("charger")), device("b_only", { areaIds: ["b"] }),
        ], {
            "switch.lights": "on", "sensor.lights": 64, "sensor.lamp": 12, "sensor.b_lamp": 20, "switch.sockets": "on", "sensor.sockets": 100,
            "sensor.plug": 80, "sensor.tv": 30, "sensor.b_tv": 40, "sensor.charger": 3000, "sensor.b_only": 7,
        }, { boxes: [box("main"), box("last")] });
        const powerOf = ({ status, whole }: DeviceNode) => [status.power?.power, whole?.power];
        expect(tree.nodes.map(powerOf)).toEqual([[3000, undefined], [60, 100], [12, 64]]);
        expect(model.rooms[0]!.total.power).toBe(3000 + 60 + 12);
        // So do the rows under a breaker and a plug
        const [sockets] = [tree.nodes[1]];
        const [plug] = sockets.children;
        expect([powerOf(plug), sockets.otherThings!.power.power]).toEqual([[40, 80], 20]);
        expect([powerOf(plug.children[0]), plug.otherThings!.power.power]).toEqual([[30, undefined], 10]);
    });

    test("one known device does not make a breaker its own", () => {
        const { tree } = open([breaker("x", { children: [device("boiler")] })], { "switch.x": "on" });
        expect(tree.nodes[0].notes).toEqual([{ type: "feeds", roomCount: 1 }]);
    });

    test("what is placed in the room and Helman doesn't know is last", () => {
        const placed = (entity: string) => ({ entity, plan: {} });
        const { tree } = open([device("lamp", { entityIds: ["light.lamp"] })], { "light.x": "off", "fan.x": "on", "climate.x": "unavailable" }, {
            entities: ["light.lamp", "light.x", "fan.x", "climate.x", "sensor.x", "lock.x"].map(placed),
        });
        expect([idsOf(tree.nodes), idsOf(tree.unknown)]).toEqual([["lamp"], ["light.x", "fan.x", "climate.x"]]);
        expect(tree.unknown.map(({ status }) => status.text)).toEqual(["off", "on", "unreachable"]);
    });

    test("a listed entity does not hide its element, also in a group", () => {
        const group = (...children: Room["entities"]) => ({ entity: "", plan: { element: { type: "custom:group-shp", children } } });
        const { tree } = open(["tv", "lamp"].map((id) => device(id, { areaIds: ["b"], entityIds: [`switch.${id}`] })), {}, { entities: [
            "switch.tv", { entity: "switch.tv", plan: { left: 1 } }, "switch.lamp", "switch.x",
            group("switch.lamp", { entity: "switch.lamp", plan: {} }, { entity: "switch.x", plan: {} }),
        ] });
        expect([idsOf(tree.nodes), idsOf(tree.unknown)]).toEqual([["tv", "lamp"], ["switch.x"]]);
    });

    test("listed climate entities are in the room when its info box shows them", () => {
        const infoBox = (climate?: object) => ({ entity: "", plan: { element: { type: "custom:info-box-shp", types: { climate } } } });
        const devices = [device("ac", { areaIds: ["b"], entityIds: ["climate.ac"] }), device("tv", { areaIds: ["b"], entityIds: ["switch.tv"] })];
        const listed = ["climate.ac", "climate.x", "switch.tv", "switch.x", { entity: "climate.hidden", plan: { exclude_from_info_box: true } }];
        const show = (entities: Room["entities"], defaults?: object) => {
            const { model } = open(devices);
            const { nodes, unknown } = computeRoomTree(model, { states: {} } as HomeAssistant, { ...room("a"), entities },
                defaults && [{ element: { type: "custom:info-box-shp", types: { climate: defaults } } }]);
            return [idsOf(nodes), idsOf(unknown)];
        };
        const shown = [["ac"], ["climate.hidden", "climate.x"]];
        const notShown = [[], ["climate.hidden"]];

        expect(show([infoBox(), ...listed])).toEqual(shown);
        expect(show(listed)).toEqual(notShown);
        expect(show([infoBox({ visible_overview: false }), ...listed])).toEqual(shown);
        expect(show([infoBox({ visible_detail: false }), ...listed])).toEqual(notShown);
        // The house's defaults, under the element's own options
        expect(show([infoBox(), ...listed], { visible_detail: false })).toEqual(notShown);
        expect(show([infoBox({ visible_detail: true }), ...listed], { visible_detail: false })).toEqual(shown);
    });

    test("a breaker without areas names no rooms", () => {
        const { tree } = open([breaker("x", { areaIds: [], children: [device("lamp", { areaIds: [] })] })],
            { "switch.x": "on", "sensor.x": 64 }, { entities: [{ entity: "sensor.lamp", plan: {} }] });
        expect(tree.nodes[0].notes).toEqual([]);
    });

    test("a room without devices, and one without an area", () => {
        expect(open([device("tv")], {}, { areaId: "b" }).tree).toEqual({ nodes: [], unknown: [] });
        const model = computeElectricity({ ...treeOf(device("nowhere", { areaIds: [] })), boxes: [box("lost")] }, {}, [room()]);
        expect(computeRoomTree(model, { states: {} } as HomeAssistant, room())).toEqual({ nodes: [], unknown: [] });
        expect(model.boxes[0].roomIndex).toBeUndefined();
    });

    test("an air conditioning breaker with units in four rooms, seen from one of them", () => {
        const unit = (areaId: string) => device(`unit_${areaId}`, { areaIds: [areaId] });
        const { model, tree, highlight } = open(
            [inBox("main", breaker("ac", { areaIds: ["a", "b", "c", "d"], children: ["a", "b", "c", "d"].map(unit) }))],
            { "switch.ac": "on", "sensor.ac": 900 },
            { boxes: [box("main", { areaId: "e" })] },
        );
        expect(idsOf(tree.nodes)).toEqual([["ac", ["unit_a"]]]);
        expect(tree.nodes[0].count).toBe(1);

        const [inList] = getBoxSections(model, { list: "boxes", type: "box", id: "main" });
        expect(inList.nodes.map(({ device, notes, children }) => [device.id, notes, children])).toEqual(
            [["ac", [{ type: "rooms", areaIds: ["a", "b", "c", "d"] }], []]]);

        // Its 900 W count in no single room, so they may flow to each of them
        expect(highlight("device", "ac")).toEqual({
            rooms: ["a", "b", "c", "d"], boxes: ["e"], lines: ["e > a: 2", "e > b: 2", "e > c: 2", "e > d: 2"], icon: undefined,
        });
    });

    test.describe("the way to a device", () => {
        const boxes = [box("main", { areaId: "b" })];
        const placed = (entity: string, plan: object = { left: 30, top: 60 }) => ({ entity, plan });

        test("leads to its element, also from another room and from a box in the same room", () => {
            const lamp = (areaId: string) => [inBox("main", breaker("x", { areaIds: ["a", "b"], children: [device("lamp", { areaIds: [areaId], switchEntityId: "light.lamp" })] }))];
            // Off, but still drawing power
            const values = { "switch.x": "on", "sensor.x": 20, "sensor.lamp": 12, "light.lamp": "off" };
            expect(open(lamp("a"), values, { boxes, entities: [placed("sensor.lamp")] }).highlight("device", "lamp"))
                .toEqual({ rooms: ["a"], boxes: ["b"], lines: ["b > 50,180: 0"], icon: ["lamp", "50,180", "off"] });
            expect(open(lamp("b"), values, { boxes, areaId: "b", entities: [placed("sensor.lamp")] }).highlight("device", "lamp"))
                .toEqual({ rooms: ["b"], boxes: ["b"], lines: ["b > 1050,180: 0"], icon: ["lamp", "1050,180", "off"] });
            // Without an element it is where the room's label is, also when the box is there
            expect(open(lamp("a"), values, { boxes }).highlight("device", "lamp"))
                .toEqual({ rooms: ["a"], boxes: ["b"], lines: ["b > a: 0"], icon: ["lamp", "a", "off"] });
            expect(open(lamp("b"), values, { boxes }).highlight("device", "lamp"))
                .toEqual({ rooms: ["b"], boxes: ["b"], lines: ["b > b: 0"], icon: ["lamp", "b", "off"] });
        });

        test("only a line between two boxes is one, also where the device is in the place of a box", () => {
            const chain = [box("main", { areaId: "a" }), box("sub", { areaId: "b", fedBy: "main" }), box("last", { areaId: "a", fedBy: "sub" })];
            const { highlight, looks } = open(["sub", "last"].map((id) => inBox(id, breaker(`in_${id}`, { areaIds: ["b"] }))),
                { "switch.in_sub": "on", "sensor.in_sub": 60 }, { boxes: chain, areaId: "b" });
            expect(highlight("device", "in_sub")).toEqual({ rooms: ["b"], boxes: ["a", "b"], lines: ["a > b: 1", "b > b: 1"], icon: ["in_sub", "b", "on"] });
            expect(looks("device", "in_sub").betweenBoxes).toEqual(["a > b"]);
            // From a box in the first one's room it has a line of its own beside the one between the boxes
            expect(highlight("device", "in_last")!.lines).toEqual(["a > b: -", "b > a: -", "a > b: -"]);
            expect(looks("device", "in_last").betweenBoxes).toEqual(["a > b", "b > a"]);
        });

        test("finds a gate by its control, the first of two elements, and none in a group", () => {
            const lead = (entities: Room["entities"], ...ids: string[]) => {
                const devices = ids.map((id) => inBox("main", device(id, { entityIds: ["switch.x", `cover.${id}`] })));
                const { highlight } = open(devices, {}, { boxes, entities });
                return ids.map((id) => highlight("device", id)!.icon![1]);
            };
            const gate = (plan: object) => ({ entity: "binary_sensor.gate", plan: { ...plan, element: { control_entity: "cover.gate" } } });
            expect(lead([gate({ left: 30, top: 60 })], "gate")).toEqual(["50,180"]);
            expect(lead(["cover.gate", gate({ left: 30, top: 60 }), placed("cover.gate", { left: 0, top: 0 })], "gate")).toEqual(["50,180"]);
            expect(lead([{ entity: "", plan: { element: { type: "custom:group-shp", children: [placed("cover.gate")] } } }], "gate")).toEqual(["a"]);
            // An element of a switch that two devices share is the place of both
            expect(lead([placed("switch.x")], "first", "second")).toEqual(["50,180", "50,180"]);
        });

        test("a breaker that uses power in one of two rooms", () => {
            const { highlight } = open([inBox("main", breaker("x", { areaIds: ["a", "c"], children: [device("tv"), device("lamp", { areaIds: ["c"] })] }))],
                { "switch.x": "on", "sensor.x": 400, "sensor.tv": 390, "sensor.lamp": 0 }, { boxes });
            expect(highlight("device", "x")!.lines).toEqual(["b > a: 2", "b > c: -"]);
        });

        test("nothing flows to a device that is off, nor to what is behind a cut with old readings", () => {
            const lines = (state: string) => open([
                inBox("main", device("lamp", { switchEntityId: "switch.x" })),
                inBox("main", breaker("x", { areaIds: ["a", "c"], children: [device("tv")] })),
            ], { "switch.x": state, "sensor.lamp": 0, "sensor.x": 900, "sensor.tv": 400 }, { boxes });
            expect(lines("off").highlight("device", "lamp")!.lines).toEqual(["b > a: -"]);
            expect(lines("off").highlight("device", "x")!.lines).toEqual(["b > a: -", "b > c: -"]);
            expect(lines("off").highlight("device", "tv")!.lines).toEqual(["b > a: -"]);
            expect(lines("off").highlight("box", "main")!.lines).toEqual(["b > a: -", "b > c: -"]);
            expect(lines("on").highlight("device", "x")!.lines).toEqual(["b > a: 2", "b > c: -"]);
        });

        test("an old reading behind a cut, larger than the rest of the branch, leaves no flow above it, as Helman takes it off", () => {
            const { model, highlight } = open([inBox("main", OLD_READING_BRANCH)],
                { "switch.x": "on", "sensor.branch": 100, "switch.plug": "off", "sensor.plug": 150, "sensor.tv": 150 }, { boxes });
            for (const id of ["x", "branch", "plug"]) expect(highlight("device", id)!.lines).toEqual(["b > a: -"]);
            expect(highlight("box", "main")!.lines).toEqual(["b > a: -"]);
            expect(model.rooms[0]!.total.power).toBe(150);
        });

        test("power that counts in no single room moves the lines, also when the box's own room, which has none, uses some", () => {
            const { highlight } = open([inBox("main", breaker("x", { areaIds: ["a", "b", "c"], children: [device("washer", { areaIds: ["b"] })] }))],
                { "switch.x": "on", "sensor.x": 1320, "sensor.washer": 420 }, { boxes });
            for (const [type, id] of [["device", "x"], ["box", "main"]] as const) {
                expect(highlight(type, id)!.lines).toEqual(["b > a: 2", "b > c: 2"]);
            }
        });

        test("a device that Helman doesn't know has only its place in the open room", () => {
            const { highlight } = open([], { "light.x": "on", "light.y": "off" }, { boxes, entities: [
                placed("light.x"), { entity: "", plan: { element: { type: "custom:group-shp", children: [placed("light.y")] } } },
            ] });
            expect(highlight("device", "light.x")).toEqual({ rooms: ["a"], boxes: [], lines: [], icon: ["light.x", "50,180", "on"] });
            expect(highlight("device", "light.y")!.icon).toEqual(["light.y", "a", "off"]);
        });

        test("a device or a box that is gone has none", () => {
            const { highlight } = open([], {}, { boxes });
            expect([highlight("device", "gone"), highlight("box", "gone")]).toEqual([undefined, undefined]);
        });
    });

    test.describe("beside the open room", () => {
        const nothing = { mutedRooms: [], mutedBoxes: [], mutedLines: [] };
        const boxes = [box("main", { areaId: "a" }), box("middle", { areaId: "off_plan", fedBy: "main" }), box("last", { areaId: "c", fedBy: "middle" })];
        const devices = [
            inBox("main", breaker("x", { areaIds: ["b", "d"] })), inBox("last", breaker("y", { areaIds: ["d"] })), inBox("last", device("own", { areaIds: ["c"] })),
        ];

        test("the other rooms of a breaker are muted, unless it doesn't power the open one", () => {
            expect(open(devices, {}, { boxes, areaId: "b" }).looks("device", "x"))
                .toEqual({ mutedRooms: ["d"], mutedBoxes: [], mutedLines: ["a > d"], betweenBoxes: [] });
            for (const areaId of ["a", "c", "e"]) expect(open(devices, {}, { boxes, areaId }).looks("device", "x")).toMatchObject(nothing);
        });

        test("the way to the open room stands out through all boxes, also one that is not on the plan", () => {
            expect(open(devices, {}, { boxes, areaId: "d" }).looks("box", "main"))
                .toEqual({ mutedRooms: ["b", "c"], mutedBoxes: [], mutedLines: ["a > b"], betweenBoxes: ["a > c"] });
            // Room B hangs on the first box only
            expect(open(devices, {}, { boxes, areaId: "b" }).looks("box", "main"))
                .toEqual({ mutedRooms: ["c", "d"], mutedBoxes: ["c"], mutedLines: ["a > c", "a > d", "c > d"], betweenBoxes: ["a > c"] });
        });

        test("the line to a box in the open room stands out, although none leads on to the room", () => {
            expect(open(devices, {}, { boxes, areaId: "c" }).looks("box", "main"))
                .toEqual({ mutedRooms: ["b", "d"], mutedBoxes: [], mutedLines: ["a > b", "a > d", "c > d"], betweenBoxes: ["a > c"] });
        });

        test("a line for a box and for the room it is in is one between boxes, muted only when both are", () => {
            const shared = [...devices, inBox("main", breaker("z", { areaIds: ["c"] }))];
            expect(open(shared, {}, { boxes, areaId: "c" }).looks("box", "main")).toMatchObject({ mutedLines: ["a > b", "a > d", "c > d"], betweenBoxes: ["a > c"] });
            expect(open(shared, {}, { boxes, areaId: "b" }).looks("box", "main")).toMatchObject({ mutedLines: ["a > c", "a > d", "c > d"], betweenBoxes: ["a > c"] });
        });
    });

    test.describe("the selection check", () => {
        const { model, hass, rooms } = open([
            inBox("main", breaker("lights", { areaIds: ["a", "b"], children: [device("lamp"), device("kids_lamp", { areaIds: ["b"] })] })),
            inBox("store", device("heater", { children: [device("fan")] })), device("tv"),
        ], { "light.x": "on" }, {
            boxes: [box("main", { areaId: "b" }), box("store", { areaId: "d" })], entities: [{ entity: "light.x", plan: {} }],
        });
        const isKept = (selection: ElectricitySelection) => {
            const kept = keepSelection(model, hass, { rooms }, selection);
            // A new object would scroll to it
            if (kept) expect(kept).toBe(selection);
            return !!kept;
        };
        const inRoom = (place: number | "shared", id: string) => isKept({ list: "rooms", place, type: "device", id });

        test("keeps a room that is in the config, and the shared power while there is any", () => {
            expect([0, 4, 5, "shared" as const].map((place) => isKept({ list: "rooms", place, type: "room" }))).toEqual([true, true, false, true]);
            const { model: unshared } = open([device("tv")]);
            expect(keepSelection(unshared, hass, { rooms }, { list: "rooms", place: "shared", type: "room" })).toBeUndefined();
        });

        test("keeps a device at any level of its room, also one that Helman doesn't know", () => {
            expect(["lights", "lamp", "heater", "fan", "tv", "light.x"].map((id) => inRoom(0, id))).toEqual([true, true, true, true, true, true]);
            expect(["lights", "kids_lamp"].map((id) => inRoom(1, id))).toEqual([true, true]);
            expect(inRoom("shared", "lights")).toBe(true);
        });

        test("clears a device that its room doesn't list, although a box does", () => {
            expect([inRoom(0, "kids_lamp"), inRoom(1, "lamp"), inRoom(2, "lights"), inRoom(1, "light.x"), inRoom("shared", "lamp"), inRoom(0, "gone"), inRoom(9, "lights")])
                .toEqual([false, false, false, false, false, false, false]);
        });

        test("keeps a consumer and what is under it, also in no box; a search only one that matches by its own name", () => {
            const inConsumers = (id: string) => ({ list: "consumers", type: "device", id }) as const;
            expect(["lights", "lamp", "tv", "light.x", "gone"].map((id) => isKept(inConsumers(id)))).toEqual([true, true, true, false, false]);
            const matches = searchElectricity(model, hass, { rooms }, "lamp")!;
            const lamp = inConsumers("lamp");
            expect(keepSelection(model, hass, { rooms }, lamp, matches)).toBe(lamp);
            expect(keepSelection(model, hass, { rooms }, inConsumers("lights"), matches)).toBeUndefined();
        });

        test("keeps a box and what is in it at any depth, and clears a device in no box", () => {
            expect(["lights", "lamp", "fan", "tv", "light.x", "gone"].map((id) => isKept({ list: "boxes", type: "device", id })))
                .toEqual([true, true, true, false, false, false]);
            expect(["main", "gone"].map((id) => isKept({ list: "boxes", type: "box", id }))).toEqual([true, false]);
        });
    });

    test.describe("the shared place", () => {
        const areas: Overrides = { areaIds: ["a", "b"] };
        const boxes = [box("main"), box("second"), box("unread"), box("unshared")];
        const plug = (id: string): Overrides => ({ switchEntityId: `switch.${id}` });
        const { model } = open([
            // Over a plug that is off with an old reading
            inBox("main", breaker("lights", { ...areas, children: [
                device("lamp"), device("old", { ...plug("old"), areaIds: ["b"], children: [device("tv", { areaIds: ["b"] })] }),
            ] })),
            inBox("main", breaker("own", { children: [device("kettle")] })),
            inBox("main", breaker("quiet", { ...areas, children: [device("heater", { areaIds: ["b"], children: [device("fan")] })] })),
            // Shared under a breaker of one room
            inBox("second", breaker("sockets", { children: [device("strip", { ...areas, children: [device("radio")] }), device("fridge")] })),
            inBox("second", device("off", { ...areas, ...plug("off") })),
            inBox("unread", breaker("unread", areas)),
            inBox("unshared", device("charger")),
            device("pump", areas),
        ], {
            "switch.lights": "on", "sensor.lights": 51, "sensor.lamp": 0, "switch.old": "off", "sensor.old": 31, "sensor.tv": 31,
            "switch.own": "on", "sensor.own": 9, "sensor.kettle": 5, "switch.quiet": "on", "sensor.quiet": 30, "sensor.heater": 30, "sensor.fan": 10,
            "switch.sockets": "on", "sensor.sockets": 100, "sensor.strip": 40, "sensor.radio": 25, "sensor.fridge": 50,
            "switch.off": "off", "sensor.off": 0, "switch.unread": "on", "sensor.unread": "unavailable", "sensor.charger": 3000, "sensor.pump": 7,
        }, { boxes });
        const { nodes, unknown } = computeSharedTree(model);
        const [lights, sockets, pump, quiet, off] = nodes;
        const [strip] = sockets.children;
        const powerOf = ({ status, whole }: DeviceNode) => [status.power?.power, whole?.power];

        test("lists what is shared with everything above it, the largest shared part first, and nothing that counts in a room", () => {
            expect(idsOf(nodes)).toEqual(["lights", ["sockets", ["strip"]], "pump", "quiet", "off", "unread"]);
            expect(unknown).toEqual([]);
            expect(lights.notes).toEqual([{ type: "rooms", areaIds: ["a", "b"] }]);
        });

        test("breakers and what has devices under it show the shared part of the whole", () => {
            // Helman takes off the old reading of the plug too
            expect(powerOf(lights)).toEqual([20, 51]);
            expect(lights.otherThings).toEqual({ power: { power: 20, isEstimated: false }, areaId: null });
            expect(powerOf(quiet)).toEqual([0, 30]);
            expect([powerOf(sockets), powerOf(strip)]).toEqual([[15, 100], [15, 40]]);
            // The rest of the breaker itself counts in its room
            expect(sockets.otherThings).toBeUndefined();
        });

        test("a breaker that reads less than the old reading of a shared device under it, or nothing, shows that part, as the total does", () => {
            const read = (watts: number, old: number) => {
                const { model } = open([inBox("main", breaker("x", { ...areas, children: [device("off", { ...plug("off"), children: [device("tv", areas)] })] }))],
                    { "switch.x": "on", "sensor.x": watts, "switch.off": "off", "sensor.off": old, "sensor.tv": old }, { boxes });
                const [node] = computeSharedTree(model).nodes;
                return { total: model.shared.total.power, status: node.status, whole: node.whole };
            };
            const part = { total: 31, status: { text: "power", power: { power: 31, isEstimated: false }, tone: "using" }, whole: undefined };
            expect([read(20, 31), read(0.5, 31), read(0, 31)]).toEqual([part, part, part]);
            // Idle as in a room while the part is below 1 W too
            expect(read(0, 0.9)).toMatchObject({ status: { text: "power", power: { power: 0, isEstimated: false }, tone: "idle" }, whole: undefined });
        });

        test("what has no devices under it, or is off, is shown as it is", () => {
            expect(powerOf(pump)).toEqual([7, undefined]);
            expect([off.status, off.whole]).toEqual([{ text: "off", power: null, tone: "off" }, undefined]);
        });

        test("the parts add up to the total", () => {
            expect(nodes.reduce((sum, { status }) => sum + (status.power?.power ?? 0), 0)).toBe(20 + 15 + 7);
            expect(model.shared.total.power).toBe(20 + 15 + 7);
        });

        test("counts what is listed directly under a row", () => {
            // Other things only; nothing; the strip; other things of the strip
            expect([lights, quiet, sockets, strip].map(({ count }) => count)).toEqual([1, 0, 1, 1]);
        });
    });

    test.describe("how many rows are under a row", () => {
        const boxes = [box("main"), box("second")];
        const devices = [
            inBox("main", breaker("lights", { areaIds: ["a", "b"], children: [
                device("a1"), device("a2"), device("b1", { areaIds: ["b"] }), device("b2", { areaIds: ["b"] }),
            ] })),
            inBox("main", breaker("washer", { areaIds: ["b"] })), inBox("second", breaker("sockets", { children: [device("plug", { children: [device("tv")] })] })),
            device("free"),
        ];
        const values = { "switch.lights": "on", "sensor.lights": 20, "switch.sockets": "on", "sensor.sockets": 0 };

        test("in the house: of a breaker the same open and folded, with other things from 1 W", () => {
            const { model } = open(devices, values, { boxes });
            const counts = (id: string, list = getBoxSections(model, { list: "boxes", type: "device", id })) =>
                [list.map(({ count }) => count), list[0].nodes.map(({ count }) => count)];
            expect(counts("lights")).toEqual([[2, 1], [5, 0]]);
            expect(counts("washer")).toEqual([[2, 1], [5, 0]]);
            // A closed box has it too
            expect(getBoxSections(model).map(({ count }) => count)).toEqual([2, 1]);

            const { model: quiet } = open(devices, { ...values, "sensor.lights": 0.9 }, { boxes });
            expect(getBoxSections(quiet, { list: "boxes", type: "box", id: "main" })[0].nodes[0].count).toBe(4);
        });

        test("in a room: only of what is listed there", () => {
            const { nodes } = open(devices, values, { boxes }).tree;
            const [lights, sockets] = ["lights", "sockets"].map((id) => nodes.find(({ device }) => device.id === id)!);
            // Neither the lamps of the other room nor other things, which don't count here
            expect([lights.count, lights.children.length, lights.otherThings]).toEqual([2, 2, undefined]);
            expect([sockets.count, sockets.children[0].count, sockets.children[0].children[0].count]).toEqual([1, 1, 0]);
        });

        test("of a room: its first level over all boxes, in no box and not known to Helman", () => {
            const { model, hass, rooms } = open(devices, values, { boxes, entities: [{ entity: "light.x", plan: {} }] });
            expect(getPlaceSections(model, hass, { rooms }, [0])[0].count).toBe(4);
        });
    });

    test.describe("distribution boxes", () => {
        const CHAIN = [
            box("main", { areaId: "a", fedBy: "backup_line", backedUp: true }), box("middle", { areaId: "off_plan", fedBy: "main" }),
            box("last", { areaId: "c", fedBy: "middle" }), box("grid", { fedBy: "grid_line", backedUp: false }),
        ];

        test("what feeds a box, what it feeds, and where it is", () => {
            const { model } = open([], {}, { boxes: CHAIN });
            expect(model.boxes.map(({ fedBy, feeds, roomIndex }) => [fedBy?.box.id, feeds.map(({ box }) => box.id), roomIndex])).toEqual([
                [undefined, ["middle"], 0], ["main", ["last"], undefined], ["middle", [], 2], [undefined, [], undefined],
            ]);
            expect(model.rooms.map((result) => result!.boxes.map(({ box }) => box.id))).toEqual([["main"], [], ["last"], [], []]);
        });

        test("a room has all boxes in its area, in Helman's order, also when another one uses more", () => {
            const boxes = [box("one", { areaId: "b" }), box("two", { areaId: "a" }), box("three", { areaId: "b" })];
            const { model } = open([inBox("three", device("charger"))], { "sensor.charger": 3000 }, { boxes });
            expect(model.rooms.map((result) => result!.boxes.map(({ box }) => box.id))).toEqual([["two"], ["one", "three"], [], [], []]);
        });

        test("a box's total has its own devices whatever their state, not those of the boxes it feeds", () => {
            const { model } = open([
                inBox("main", breaker("x", { children: [device("tv")] })), inBox("main", breaker("off")), inBox("middle", device("quiet")),
                inBox("last", device("charger", { isEstimated: true })), inBox("grid", breaker("unmeasured", { powerEntityId: null })), inBox("grid", device("gone")),
            ], {
                "switch.x": "on", "sensor.x": 100, "sensor.tv": 30, "switch.off": "off", "sensor.off": 40, "sensor.quiet": 0,
                "sensor.charger": 3000, "switch.unmeasured": "on", "sensor.gone": "unavailable",
            }, { boxes: [...CHAIN, box("empty")] });
            expect(model.boxes.map(({ total }) => total)).toEqual([
                { power: 140, isEstimated: false }, { power: 0, isEstimated: false }, { power: 3000, isEstimated: true }, null, null,
            ]);
        });

        test("a box is on when anything in it is, also under another device, but not by the boxes it feeds", () => {
            const { model } = open([
                inBox("main", breaker("x", { children: [device("tv")] })), inBox("main", device("plug", { switchEntityId: "switch.plug" })),
                inBox("middle", breaker("gone", { children: [device("pump")] })), inBox("last", device("fridge")), inBox("grid", device("unmeasured", { powerEntityId: null })),
            ], {
                // Behind the cut the meters keep their old readings
                "switch.x": "off", "sensor.x": 100, "sensor.tv": 30, "switch.plug": "off", "sensor.plug": 5,
                "switch.gone": "unavailable", "sensor.pump": 0, "sensor.fridge": 0,
            }, { boxes: [...CHAIN, box("empty")] });
            expect(model.boxes.map(({ isOn }) => isOn)).toEqual([false, true, true, false, false]);
        });

        test("a room is on when anything listed in it is, open or closed, but not by the boxes in it", () => {
            const lights = breaker("lights", { areaIds: ["a", "b"], children: [
                device("lamp", { switchEntityId: "light.lamp" }), device("other", { areaIds: ["b"], switchEntityId: "light.other" }),
            ] });
            const tv = device("tv", { areaIds: ["c"] });
            const entities = [{ entity: "light.x", plan: {} }];
            const off: Values = { "switch.lights": "off", "sensor.lights": 0, "light.lamp": "off", "sensor.lamp": 5, "light.other": "off", "sensor.tv": 0, "light.x": "off" };
            const isOn = (values: Values) => {
                // The box is on by the TV, which is in another room
                const { model, hass, rooms } = open([lights, inBox("one", tv)], { ...off, ...values }, { boxes: [box("one", { areaId: "a" })], entities });
                // The same room once more without its area
                const config = { rooms: [rooms[0], { ...rooms[0], area: undefined }] };
                const read = (selection?: ElectricitySelection) =>
                    getPlaceSections(model, hass, config, [0, 1], selection).map(({ heading }) => (heading as { isOn: boolean }).isOn);
                expect(read({ list: "rooms", place: 0, type: "room" })).toEqual(read());
                return read();
            };
            expect(isOn({})).toEqual([false, false]);
            expect(isOn({ "switch.lights": "unavailable", "light.lamp": "unavailable", "light.x": "unavailable" })).toEqual([false, false]);
            expect(isOn({ "switch.lights": "on" })).toEqual([true, false]);
            expect(isOn({ "switch.lights": "unavailable", "light.lamp": "on" })).toEqual([true, false]);
            // Its lamp for the other room isn't listed
            expect(isOn({ "switch.lights": "unavailable", "light.other": "on" })).toEqual([false, false]);
            // Helman doesn't know it
            expect(isOn({ "light.x": "on" })).toEqual([true, true]);
        });

        test("the list has the boxes by their watts, equal ones in Helman's order and those without a reading last", () => {
            const [x, y, z] = ["x", "y", "z"].map((id) => inBox(id, device(id)));
            const boxes = ["empty", "x", "y", "z", "unread"].map((id) => box(id));
            const order = (values: Values) => {
                const { model } = open([x, y, z, inBox("unread", device("gone"))], values, { boxes });
                // The way on the plan needs them in Helman's
                expect(model.boxes.map(({ box }) => box.id)).toEqual(["empty", "x", "y", "z", "unread"]);
                return outline(getBoxSections(model)).map(([id]) => id);
            };
            expect(order({ "sensor.x": 20, "sensor.y": 3000, "sensor.z": 20 })).toEqual(["y", "x", "z", "empty", "unread"]);
            expect(order({ "sensor.x": 0, "sensor.y": 10, "sensor.z": 500 })).toEqual(["z", "y", "x", "empty", "unread"]);
        });

        test("not reachable only when every breaker is, and nothing in the box uses power", () => {
            const items = ["b1", "b2", "charger"].map((id) => inBox("main", id === "charger" ? device(id) : breaker(id)));
            const state = (b1: string, b2: string, charger: number, devices = items) => open(devices,
                { "switch.b1": b1, "switch.b2": b2, "sensor.charger": charger }, { boxes: [box("main")] }).model.boxes[0].isUnreachable;
            expect(state("unavailable", "unavailable", 0)).toBe(true);
            expect(state("unavailable", "on", 0)).toBe(false);
            expect(state("unavailable", "off", 0)).toBe(false);
            expect(state("unavailable", "unavailable", 3000)).toBe(false);
            // Without breakers there is nothing to tell it from
            expect(state("", "", 0, [items[2]])).toBe(false);
        });

        test("a device under an unreachable breaker that uses power", () => {
            const { model } = open([inBox("main", breaker("x", { children: [device("fridge")] }))],
                { "switch.x": "unavailable", "sensor.fridge": 60 }, { boxes: [box("main")] });
            expect(model.boxes[0]).toMatchObject({ isUnreachable: false });
        });

        test("the way of a breaker three boxes down leaves out the one that is not on the plan", () => {
            const { highlight } = open([inBox("last", breaker("x", { areaIds: ["b", "d", "off_plan"], children: [device("tv", { areaIds: ["d"] })] }))],
                { "switch.x": "on", "sensor.x": 70, "sensor.tv": 60 }, { boxes: CHAIN });
            expect(highlight("device", "x")).toEqual({
                rooms: ["b", "d"], boxes: ["a", "c"], lines: ["a > c: 1", "c > b: -", "c > d: 1"], icon: undefined,
            });
        });

        test("a box powers the rooms of its devices, and of the boxes below it from where they are", () => {
            const { highlight } = open([
                inBox("main", breaker("x", { areaIds: ["b"] })), inBox("middle", breaker("y", { areaIds: ["e"] })),
                inBox("last", device("charger", { areaIds: ["d"] })), inBox("grid", breaker("z", { areaIds: ["e"] })),
            ], { "switch.x": "on", "sensor.x": 20, "switch.y": "on", "sensor.y": 0, "sensor.charger": 3000, "switch.z": "on", "sensor.z": 9 }, { boxes: CHAIN });
            // The middle one is not on the plan, so its lines start at the main one
            expect(highlight("box", "main")).toEqual({
                rooms: ["b", "d", "e"], boxes: ["a", "c"], lines: ["a > c: 3", "a > b: 0", "a > e: -", "c > d: 3"], icon: undefined,
            });
            expect(highlight("box", "middle")).toMatchObject({ rooms: ["d", "e"], lines: ["a > c: 3", "a > e: -", "c > d: 3"] });
            expect(highlight("box", "last")).toMatchObject({ rooms: ["d"], lines: ["a > c: 3", "c > d: 3"] });
        });

        test("the lines of a box move by each of its breakers on its own", () => {
            const { highlight } = open([
                inBox("main", breaker("sockets", { areaIds: ["b"] })), inBox("main", breaker("ac", { areaIds: ["b", "c", "d"] })),
            ], { "switch.sockets": "on", "sensor.sockets": 90, "switch.ac": "on", "sensor.ac": 900 }, { boxes: [box("main", { areaId: "a" })] });
            // Room B gets both, 990 W
            expect(highlight("box", "main")!.lines).toEqual(["a > b: 2", "a > c: 2", "a > d: 2"]);
        });

        test("a device under one in another box counts once, from its own box", () => {
            const { highlight } = open([breaker("x", { boxId: "main", areaIds: ["b"], children: [device("y", { boxId: "sub", areaIds: ["d"] })] })],
                { "switch.x": "on", "sensor.x": 80, "sensor.y": 40 }, { boxes: [box("main", { areaId: "a" }), box("sub", { areaId: "c", fedBy: "main" })] });
            expect(highlight("box", "main")!.lines).toEqual(["a > c: 0", "a > b: 0", "c > d: 0"]);
        });

        test("a box with only a car charger, in its own room", () => {
            const { model, highlight } = open([inBox("garage", device("charger", { areaIds: ["b"] }))], { "sensor.charger": 0 },
                { boxes: [box("garage", { areaId: "b" })], areaId: "b" });
            expect(highlight("box", "garage")).toEqual({ rooms: ["b"], boxes: ["b"], lines: [], icon: undefined });
            expect(model.boxes[0].isUnreachable).toBe(false);
        });

        test("a box lists its devices while it, or one in it, is selected in that list, with the whole branch that has the selection", () => {
            const { model } = open([
                inBox("one", breaker("x", { children: [device("plug", { children: [device("tv")] }), device("lamp", { areaIds: ["b"] })] })),
                inBox("one", breaker("z", { children: [device("fridge")] })), inBox("one", device("charger")), inBox("two", breaker("y")),
            ], {}, { boxes: [box("one"), box("two")] });
            const listed = (selection?: ElectricitySelection) => outline(getBoxSections(model, selection));
            const closed = [["one", []], ["two", []]];
            const unfolded = [["one", ["x", "z", "charger"]], ["two", []]];
            expect(listed()).toEqual(closed);
            expect(listed({ type: "box", id: "one", list: "boxes" })).toEqual(unfolded);
            expect(listed({ type: "device", id: "charger", list: "boxes" })).toEqual(unfolded);
            for (const id of ["x", "plug", "tv", "lamp"]) {
                expect(listed({ type: "device", id, list: "boxes" })).toEqual([["one", [["x", [["plug", ["tv"]], "lamp"]], "z", "charger"]], ["two", []]]);
            }
            expect(listed({ list: "rooms", place: 0, type: "room" })).toEqual(closed);
            expect(listed({ list: "rooms", place: 0, type: "device", id: "tv" })).toEqual(closed);
        });

        test("the devices in a box are listed by what they use, equal ones in Helman's order, whatever the circuit", () => {
            const { model } = open([
                inBox("one", breaker("lights", { roomCircuit: ["lights"] })), inBox("one", breaker("sockets", { roomCircuit: ["sockets"] })), inBox("one", device("idle")),
                inBox("one", breaker("gone", { children: [device("fridge")] })), inBox("one", device("charger")),
            ], {
                "switch.lights": "off", "sensor.lights": 900, "switch.sockets": "on", "sensor.sockets": 20, "sensor.idle": 0,
                // It has no watts in its row
                "switch.gone": "unavailable", "sensor.gone": "unavailable", "sensor.fridge": 60, "sensor.charger": 3000,
            }, { boxes: [box("one")] });
            const [{ nodes }] = getBoxSections(model, { list: "boxes", type: "box", id: "one" });
            expect(idsOf(nodes)).toEqual(["charger", "gone", "sockets", "lights", "idle"]);
        });

        test("a room lists everything in it while it, or a device in it, is selected in that list", () => {
            const { model, hass, rooms } = open([
                inBox("one", breaker("x", { areaIds: ["a", "b"], children: [device("tv"), device("lamp", { areaIds: ["b"] })] })), device("free"),
            ], {}, { boxes: [box("one")], entities: [{ entity: "light.x", plan: {} }] });
            const listed = (selection?: ElectricitySelection) =>
                getPlaceSections(model, hass, { rooms }, [1, 0, "shared"], selection).map(({ heading, nodes, unknown = [], count }) => [(heading as { place: ElectricityPlace }).place, idsOf(nodes), idsOf(unknown), count]);
            const [closedB, closedA, closedShared] = [[1, [], [], 1], [0, [], [], 3], ["shared", [], [], 1]];
            expect(listed()).toEqual([closedB, closedA, closedShared]);
            const openA = [0, [["x", ["tv"]], "free"], ["light.x"], 3];
            expect(listed({ list: "rooms", place: 0, type: "room" })).toEqual([closedB, openA, closedShared]);
            expect(listed({ list: "rooms", place: 0, type: "device", id: "tv" })).toEqual([closedB, openA, closedShared]);
            expect(listed({ list: "rooms", place: "shared", type: "room" })).toEqual([closedB, closedA, ["shared", ["x"], [], 1]]);
            expect(listed({ list: "boxes", type: "device", id: "tv" })).toEqual([closedB, closedA, closedShared]);
        });

        test("other things count in the list of boxes, with the area they are in", () => {
            const other = (countedAreaId: string | null) => {
                const { model } = open([inBox("one", breaker("x", { areaIds: ["a", "b"], countedAreaId, children: [device("tv")] }))],
                    { "switch.x": "on", "sensor.x": 50, "sensor.tv": 30 }, { boxes: [box("one")] });
                const [section] = getBoxSections(model, { list: "boxes", type: "device", id: "x" });
                // Always the whole
                expect([section.nodes[0].whole, section.nodes[0].status.power?.power]).toEqual([undefined, 50]);
                return section.nodes[0].otherThings;
            };
            const power = { power: 20, isEstimated: false };
            expect(other("b")).toEqual({ power, areaId: "b" });
            expect(other(null)).toEqual({ power, areaId: null });
        });

        test("a second tap goes from a device to what it hangs on, to its box or its room, and closes that", () => {
            const { model } = open([inBox("one", breaker("x", { children: [device("plug", { children: [device("tv")] })] })), device("free")], {}, { boxes: [box("one")] });
            const tapFrom = (selection: ElectricitySelection) => {
                const taps: ElectricitySelection[] = [];
                for (let above = getSelectionAbove(model, selection); above; above = getSelectionAbove(model, above)) taps.push(above);
                return taps;
            };
            expect(tapFrom({ list: "boxes", type: "device", id: "tv" })).toEqual([
                { list: "boxes", type: "device", id: "plug" }, { list: "boxes", type: "device", id: "x" }, { list: "boxes", type: "box", id: "one" },
            ]);
            for (const place of [0, "shared"] as const) {
                const [open, inPlace] = [{ list: "rooms", place, type: "room" } as const, (id: string) => ({ list: "rooms", place, type: "device", id }) as const];
                expect(tapFrom(inPlace("tv"))).toEqual([inPlace("plug"), inPlace("x"), open]);
                // In no box, and one that Helman doesn't know
                expect([tapFrom(inPlace("free")), tapFrom(inPlace("light.x"))]).toEqual([[open], [open]]);
            }
        });

        test("a box without an area is in no room, and its breaker's rooms are marked without a way", () => {
            const { model, highlight } = open([inBox("grid", breaker("x", { areaIds: ["a", "b"] }))], {}, { boxes: CHAIN });
            expect(model.boxes[3].roomIndex).toBeUndefined();
            for (const [type, id] of [["device", "x"], ["box", "grid"]] as const) {
                expect(highlight(type, id)).toEqual({ rooms: ["a", "b"], boxes: [], lines: [], icon: undefined });
            }
        });

        test("boxes that feed each other in a circle", () => {
            const { highlight } = open([inBox("one", breaker("x", { areaIds: ["c"] })), inBox("two", breaker("y", { areaIds: ["d"] }))], {},
                { boxes: [box("one", { areaId: "a", fedBy: "two" }), box("two", { areaId: "b", fedBy: "one" })] });
            expect(highlight("box", "one")).toMatchObject({ rooms: ["c", "d"], lines: ["b > a: -", "a > c: -", "b > d: -"] });
            expect(highlight("device", "x")).toMatchObject({ rooms: ["c"], lines: ["b > a: -", "a > c: -"] });
        });
    });

    test.describe("the consumers", () => {
        // The kettle's breaker is the only one with a device under it
        const POWERS = { lights: 60, heater: 900, off: 0, tv: 110, kettle: 500, fridge: 40, idle: 0, charger: 7000, lamp: 5 };
        const DEVICES = [
            breaker("lights", { areaIds: ["a", "b"] }), device("heater"), breaker("off"), device("tv"),
            breaker("kettle", { children: [device("boiler", { children: [device("pump")] })] }), device("fridge"), device("idle"), device("charger"),
            device("lamp", { switchEntityId: "light.lamp" }),
        ];
        const HOUSE = Object.values(POWERS).reduce((sum, power) => sum + power, 0);
        const openHouse = (values: Values = {}) => open(DEVICES, {
            ...Object.fromEntries(Object.entries(POWERS).map(([id, power]) => [`sensor.${id}`, power])),
            "sensor.boiler": 450, "sensor.pump": 50, "switch.lights": "on", "switch.kettle": "on", "switch.off": "off", "light.lamp": "off",
            "sensor.house": HOUSE + 28, ...values,
        }).model;
        const select = (id: string): ElectricitySelection => ({ list: "consumers", type: "device", id });
        /** The rows in the list, and how many are left out: all, those that are off. */
        const listed = (model: ReturnType<typeof openHouse>, { narrow = false, showsAll = false } = {}, selection?: ElectricitySelection) => {
            const { sections, hiddenCount, hiddenOffCount, isLong } = getConsumers(model, { narrow, showsAll }, selection);
            return [sections.map(({ heading, nodes }) => heading === "consumer" ? idsOf(nodes)[0] : "unexplained"), isLong && [hiddenCount, hiddenOffCount]];
        };
        const using = ["charger", "heater", "kettle", "tv", "lights", "fridge", "lamp"];

        test("the top-level devices by power: five beside the plan, all that use some and the unexplained rest under it", () => {
            const model = openHouse();
            expect(listed(model)).toEqual([using.slice(0, 5), [4, 1]]);
            // The lamp is off and uses some
            expect(listed(model, { narrow: true })).toEqual([[...using, "unexplained"], [2, 1]]);
            for (const narrow of [false, true]) {
                expect(listed(model, { narrow, showsAll: true })).toEqual([[...using, "unexplained", "off", "idle"], [0, 0]]);
            }
            // A row names its rooms and has the number of those under it
            const { sections } = getConsumers(model, { narrow: false, showsAll: false });
            expect(sections[4].nodes[0].notes).toEqual([{ type: "rooms", areaIds: ["a", "b"] }]);
            expect(sections.map(({ nodes }) => nodes[0].count)).toEqual([0, 0, 2, 0, 0]);
        });

        test("the order follows the power, also of a device without a reading of its own", () => {
            const { model } = open([device("tv"), device("plug", { powerEntityId: null, children: [device("pc")] }), device("gone")], { "sensor.tv": 100, "sensor.pc": 150 });
            expect(listed(model)).toEqual([["plug", "tv", "gone"], false]);
            expect(listed(openHouse({ "sensor.fridge": 8000 }))[0]).toEqual(["fridge", "charger", "heater", "kettle", "tv"]);
        });

        test("the one with the selection stays listed with everything under it", () => {
            const kettle = ["kettle", [["boiler", ["pump"]]]];
            const model = openHouse({ "sensor.kettle": 45, "sensor.boiler": 40, "sensor.pump": 30, "sensor.tv": 120, "sensor.fridge": 50 });
            expect(listed(model)[0]).toEqual(["charger", "heater", "tv", "lights", "fridge"]);
            for (const id of ["kettle", "boiler", "pump"]) {
                expect(listed(model, {}, select(id))).toEqual([["charger", "heater", "tv", "lights", "fridge", kettle], [3, 1]]);
            }
            const idle = openHouse({ "sensor.kettle": 0, "sensor.boiler": 0, "sensor.pump": 0 });
            expect(listed(idle, { narrow: true }, select("pump"))).toEqual([[...using.filter((id) => id !== "kettle"), "unexplained", kettle], [2, 1]]);
            // Selected in another list it isn't open here
            expect(listed(model, {}, { list: "boxes", type: "device", id: "pump" })).toEqual(listed(model));
        });

        test("the unexplained rest is from 1 W, and never the only row that is left out", () => {
            const five = DEVICES.slice(0, 5);
            const values = { "sensor.heater": 900, "sensor.tv": 110 };
            const rest = (house?: number | string) => listed(open(five, { ...values, ...(house === undefined ? {} : { "sensor.house": house }) }).model);
            expect(rest(1011)).toEqual([["heater", "tv", "unexplained", "lights", "off", "kettle"], false]);
            for (const house of [undefined, "unavailable", 1010.9, 1010, 400]) {
                expect(rest(house)).toEqual([["heater", "tv", "lights", "off", "kettle"], false]);
            }
            // The sixth one is hidden with it, and shown by a selection
            const six = open([...five, device("last")], { ...values, "sensor.house": 1100 }).model;
            expect(listed(six)).toEqual([["heater", "tv", "lights", "off", "kettle"], [1, 0]]);
            expect(listed(six, {}, select("last"))).toEqual([["heater", "tv", "unexplained", "lights", "off", "kettle", "last"], false]);
        });

        test("with all listed, the open one alone is nothing to hide again", () => {
            const isLong = (model: ReturnType<typeof openHouse>, narrow: boolean, id?: string) => listed(model, { narrow, showsAll: true }, id ? select(id) : undefined)[1] !== false;
            const six = open([...DEVICES.slice(0, 5), device("last")], { "sensor.heater": 900 }).model;
            const oneIdle = open([device("tv"), device("last")], { "sensor.tv": 110 }).model;
            for (const [model, narrow, other] of [[six, false, "heater"], [oneIdle, true, "tv"]] as const) {
                expect([isLong(model, narrow), isLong(model, narrow, other), isLong(model, narrow, "last")]).toEqual([true, true, false]);
            }
        });

        test("one that can't be reached is ranked and listed by the power it has or that is under it, one that is off isn't", () => {
            for (const meter of ["unavailable", 3000]) {
                const model = openHouse({
                    "switch.kettle": "unavailable", "sensor.kettle": meter, "sensor.boiler": 3000, "sensor.off": 5000, "sensor.house": HOUSE + 7528,
                });
                expect(listed(model)).toEqual([["charger", "kettle", "heater", "tv", "lights"], [4, 1]]);
                expect(listed(model, { narrow: true })).toEqual([["charger", "kettle", "heater", "tv", "lights", "fridge", "lamp", "unexplained"], [2, 1]]);
                expect(getConsumers(model, { narrow: true, showsAll: false }).sections[1].nodes[0].status).toEqual({ text: "unreachable", power: null, tone: "off" });
            }
        });

        test("what no device explains is Helman's unmeasured power of the house, also without the house's reading", () => {
            const getUnexplained = (rest: number | string, house: number | string = 130, helman: Partial<ElectricityTree> = {}) => {
                const { model } = open([device("tv")], { "sensor.tv": 100, "sensor.house": house, "sensor.house_rest": rest }, { helman });
                return getConsumers(model, { narrow: false, showsAll: false }).sections.map(({ heading }) => heading).slice(1);
            };
            for (const house of [130, "unavailable"]) expect(getUnexplained(27, house)).toEqual([{ unexplained: { power: 27, isEstimated: false } }]);
            for (const rest of [0, 0.9, "unavailable"]) expect(getUnexplained(rest)).toEqual([]);
            // An older Helman
            expect(getUnexplained(27, 130, { houseUnmeasuredPowerEntityId: undefined })).toEqual([]);
        });

        test("a second tap ends at the consumer, also when it is in a box", () => {
            const { model } = open([inBox("one", breaker("x", { children: [device("tv")] }))], {}, { boxes: [box("one")] });
            expect(getSelectionAbove(model, select("tv"))).toEqual(select("x"));
            expect(getSelectionAbove(model, select("x"))).toBeUndefined();
        });
    });

    test.describe("a search", () => {
        const [inA, inB] = [{ areaIds: ["a"] }, { areaIds: ["b"] }];
        const HOUSE = [
            inBox("main", breaker("lights", { areaIds: ["a", "b"], roomCircuit: ["lights"], children: [
                device("ceiling light", inA), device("floor lamp", inA), device("hallway light", inB), device("attic lamp", inB),
            ] })),
            inBox("main", breaker("sockets", { children: [device("plug", { children: [device("tv")] })] })),
            inBox("garage box", device("charger", { areaIds: ["c"] })),
            device("sauna", { areaIds: ["d"] }),
        ];
        const VALUES = {
            "switch.lights": "on", "sensor.lights": 40, "sensor.floor lamp": 12, "sensor.hallway light": 7, "sensor.attic lamp": 5,
            "switch.sockets": "on", "sensor.sockets": 90, "sensor.plug": 90, "sensor.tv": 80, "sensor.charger": 3000, "switch.garland": "on",
        };
        const AREAS = { a: "Living room", b: "Kitchen", c: "Garage", d: "Bathroom", e: "Fauna" };

        function search(text: string) {
            const { model, hass, rooms } = open(HOUSE, VALUES, {
                boxes: [box("main", { areaId: "a" }), box("garage box"), box("spare", { areaId: "e" })], entities: [{ entity: "switch.garland", plan: {} }],
            });
            Object.assign(hass, { areas: Object.fromEntries(Object.entries(AREAS).map(([id, name]) => [id, { name }])) });
            return { model, hass, rooms, matches: searchElectricity(model, hass, { rooms }, text) };
        }

        /** Rows as nested ids, with the rest of a breaker. */
        const rowsOf = (nodes: DeviceNode[]): unknown[] => nodes.map(({ device, children, otherThings }) => {
            const under = [...rowsOf(children), ...(otherThings ? ["other things"] : [])];
            return under.length > 0 ? [device.id, under] : device.id;
        });

        /** The found rooms, the consumers with their rows, and the boxes with theirs. */
        function find(text: string, selection?: ElectricitySelection) {
            const { model, hass, rooms, matches } = search(text);
            if (!matches) return undefined;
            const { consumers, boxes } = getFoundSections(model, hass, { rooms }, matches, selection);
            return {
                ...(matches.rooms.length > 0 && { rooms: matches.rooms.map((index) => rooms[index].area) }),
                ...(consumers.length > 0 && { consumers: consumers.flatMap(({ nodes }) => rowsOf(nodes)) }),
                ...(boxes.length > 0 && { boxes: Object.fromEntries(boxes.map(({ heading, nodes }) => [(heading as BoxReading).box.id, rowsOf(nodes)])) }),
            };
        }

        const LIGHT = { consumers: [["lights", ["hallway light", "ceiling light"]]] };
        const results: [title: string, text: string, expected: object | undefined][] = [
            ["lamps under their breaker, the largest first", "lamp", { consumers: [["lights", ["floor lamp", "attic lamp"]]] }],
            ["a device deep under a breaker, with all above it", "tv", { consumers: [["sockets", [["plug", ["tv"]]]]] }],
            ["a breaker that matches, with only the matching lamps", "light", LIGHT],
            ["a breaker that matches alone", "lights", { consumers: ["lights"] }],
            ["a box by its name, not by the devices in it", "main", { boxes: { main: [] } }],
            ["a box with nothing in it", "spare", { boxes: { spare: [] } }],
            ["a device in no box", "sauna", { consumers: ["sauna"] }],
            ["no device that Helman doesn't know", "garland", {}],
            ["rooms by power, also one that uses nothing", "room", { rooms: ["a", "d"] }],
            ["a room and a box", "garage", { rooms: ["c"], boxes: { "garage box": [] } }],
            ["all three", "ar", { rooms: ["c"], consumers: ["charger"], boxes: { "garage box": [], spare: [] } }],
            ["a close spelling, when nothing matches exactly", "ligth", LIGHT],
            ["no close spelling of a room beside a device", "sauna", { consumers: ["sauna"] }],
            ["no close spelling of a device beside a room", "fauna", { rooms: ["e"] }],
            ["both when neither matches exactly", "auna", { rooms: ["e"], consumers: ["sauna"] }],
            ["both by a close spelling", "xauna", { rooms: ["e"], consumers: ["sauna"] }],
            ["never other things", "other", {}],
            ["no match", "xyz", {}],
            ["no word", "  ", undefined],
        ];
        for (const [title, text, expected] of results) {
            test(`finds ${title}`, () => {
                expect(find(text)).toEqual(expected);
            });
        }

        const LIGHTS_WHOLE = ["lights", ["floor lamp", "hallway light", "attic lamp", "ceiling light", "other things"]];
        const PLUG = ["plug", ["tv", "other things"]];
        const taps: [title: string, text: string, id: string, consumers: unknown[]][] = [
            ["a breaker: everything under it", "light", "lights", [LIGHTS_WHOLE]],
            ["a found plug: everything under it", "plug", "plug", [["sockets", [PLUG]]]],
            ["a found lamp: nothing more", "light", "hallway light", LIGHT.consumers],
            ["a lamp that is no match: everything on its breaker", "light", "attic lamp", [LIGHTS_WHOLE]],
            ["a device under a plug, that is no match", "plug", "tv", [["sockets", [PLUG]]]],
        ];
        for (const [title, text, id, consumers] of taps) {
            test(`a tap lists more, on ${title}`, () => {
                expect(find(text, { list: "consumers", type: "device", id })).toEqual({ consumers });
                // Not one in a room or in a box
                expect(find(text, { list: "rooms", place: 0, type: "device", id })).toEqual(find(text));
                expect(find(text, { list: "boxes", type: "device", id })).toEqual(find(text));
            });
        }

        test("a found box opens as in the normal list, whatever matches in it", () => {
            expect(find("main", { list: "boxes", type: "box", id: "main" })).toEqual({ boxes: { main: ["sockets", "lights"] } });
            expect(find("main", { list: "boxes", type: "device", id: "tv" })).toEqual({ boxes: { main: [["sockets", [PLUG]], "lights"] } });
        });

        test("the consumers and the boxes are listed by their watts, those without a reading last", () => {
            const { model, hass, rooms, matches } = search("a");
            const { consumers, boxes } = getFoundSections(model, hass, { rooms }, matches!);
            expect(consumers.map(({ nodes }) => nodes[0].device.id)).toEqual(["charger", "lights", "sauna"]);
            // Main has 130 W and the spare one nothing
            expect(outline(boxes).map(([id]) => id)).toEqual(["garage box", "main", "spare"]);
        });

        test("the rows keep their number, their watts and their rooms", () => {
            const { model, hass, rooms, matches } = search("light");
            const [{ nodes: [lights] }] = getFoundSections(model, hass, { rooms }, matches!).consumers;
            // All four lamps with other things
            expect([lights.count, lights.status.power?.power, lights.notes]).toEqual([5, 40, [{ type: "rooms", areaIds: ["a", "b"] }]]);
        });

        test("a changed text keeps a box or a consumer where it finds it by its own name", () => {
            const lists: [type: "box" | "device", id: string, text: string, isKept: boolean][] = [
                ["device", "ceiling light", "light", true],
                ["device", "ceiling light", "ligth", true],
                ["device", "ceiling light", "xyz", false],
                // Its breaker is found, or a lamp under it
                ["device", "floor lamp", "lights", false],
                ["device", "lights", "floor", false],
                ["device", "sauna", "sauna", true],
                ["box", "main", "main", true],
                ["box", "main", "light", false],
            ];
            for (const [type, id, text, isKept] of lists) {
                const { model, hass, rooms, matches } = search(text);
                const selection: ElectricitySelection = type === "box" ? { list: "boxes", type, id } : { list: "consumers", type, id };
                // A new object would scroll to it
                expect(keepSelection(model, hass, { rooms }, selection, matches), `${id}, ${text}`).toBe(isKept ? selection : undefined);
            }
        });

        test("a changed text keeps an open room by its own name, and moves a device that matches from another one to the consumers", () => {
            const keep = (text: string, selection: ElectricitySelection) => {
                const { model, hass, rooms, matches } = search(text);
                return keepSelection(model, hass, { rooms }, selection, matches);
            };
            const living: ElectricitySelection = { list: "rooms", place: 0, type: "room" };
            const shared: ElectricitySelection = { list: "rooms", place: "shared", type: "room" };
            expect([keep("living", living), keep("kitchen", living), keep("shared", shared)]).toEqual([living, undefined, undefined]);

            const inLiving = (id: string): ElectricitySelection => ({ list: "rooms", place: 0, type: "device", id });
            const inConsumers = (id: string): ElectricitySelection => ({ list: "consumers", type: "device", id });
            expect(keep("living", inLiving("ceiling light"))).toEqual(inLiving("ceiling light"));
            expect(keep("light", inLiving("ceiling light"))).toEqual(inConsumers("ceiling light"));
            expect(keep("lamp", inLiving("ceiling light"))).toBeUndefined();
            expect(keep("light", { list: "rooms", place: "shared", type: "device", id: "lights" })).toEqual(inConsumers("lights"));
            // Helman doesn't know it
            expect([keep("living", inLiving("switch.garland")), keep("garland", inLiving("switch.garland"))]).toEqual([inLiving("switch.garland"), undefined]);

            // The same for a device in a box
            const inMain: ElectricitySelection = { list: "boxes", type: "device", id: "ceiling light" };
            expect(keep("main", inMain)).toBe(inMain);
            expect(keep("light", inMain)).toEqual(inConsumers("ceiling light"));
            expect(keep("lamp", inMain)).toBeUndefined();
        });
    });

    test.describe("by name, for the toggles", () => {
        const byName = new Intl.Collator("cs", { numeric: true }).compare;
        const inB = { areaIds: ["b"] };
        const openHouse = (values: Values = {}) => open([
            inBox("box 10", breaker("lights", { areaIds: ["a", "b"], children: [device("lamp 10"), device("lamp 2"), device("hall lamp", inB)] })),
            inBox("box 10", breaker("dryer")), inBox("box 2", device("čerpadlo", inB)), inBox("box 2", device("camera", inB)),
        ], {
            "switch.lights": "on", "sensor.lights": 100, "sensor.lamp 10": 50, "sensor.lamp 2": 5, "sensor.hall lamp": 7, "switch.dryer": "off", "sensor.dryer": 0,
            "sensor.čerpadlo": 30, "sensor.camera": 0, "sensor.house": 900, "light.spot_10": "on", "light.spot_2": "off", ...values,
        }, {
            boxes: [box("box 10"), box("box 2"), box("box 1", { areaId: "d" })],
            entities: [{ entity: "light.spot_10", plan: {} }, { entity: "light.spot_2", plan: {} }],
        });
        const openLights = ["lights", ["hall lamp", "lamp 2", "lamp 10"]];
        const inList = (list: "consumers" | "boxes", id: string): ElectricitySelection => ({ list, type: "device", id });

        test("the consumers with and without watts are one list with nothing left out, the same for any watts", () => {
            const otherPower: Values = { "sensor.camera": 7000, "sensor.čerpadlo": 0, "sensor.lamp 2": 90, "switch.dryer": "on" };
            for (const values of [{}, otherPower]) {
                const { model } = openHouse(values);
                for (const [narrow, showsAll] of [[false, false], [false, true], [true, false], [true, true]]) {
                    const { sections, ...rest } = getConsumers(model, { narrow, showsAll }, inList("consumers", "lights"), byName);
                    expect(outline(sections)).toEqual(["camera", "čerpadlo", "dryer", openLights].map((row) => ["consumer", [row]]));
                    expect(rest).toEqual({ hiddenCount: 0, hiddenOffCount: 0, isLong: false });
                }
            }
        });

        test("the boxes, what is in them and what is under a breaker", () => {
            const { model } = openHouse();
            expect(outline(getBoxSections(model, inList("boxes", "lamp 2"), byName))).toEqual([["box 1", []], ["box 2", []], ["box 10", ["dryer", openLights]]]);
        });

        test("a room with what Helman doesn't know, and the shared power", () => {
            const { model, hass, rooms } = openHouse();
            const { nodes, unknown } = computeRoomTree(model, hass, rooms[0], undefined, byName);
            expect([idsOf(nodes), idsOf(unknown)]).toEqual([["dryer", ["lights", ["lamp 2", "lamp 10"]]], ["light.spot_2", "light.spot_10"]]);
            const shared = open([device("b 10", { areaIds: ["a", "b"] }), device("b 9", { areaIds: ["a", "b"] })], { "sensor.b 10": 40 }).model;
            expect(idsOf(computeSharedTree(shared, byName).nodes)).toEqual(["b 9", "b 10"]);
        });

        test("nothing has other things, nor are they counted", () => {
            const { model, hass, rooms } = openHouse();
            const unmeasured = ({ otherThings, count }: DeviceNode) => [otherThings?.power.power, count];
            const lights = (compareNames?: typeof byName) => [
                getConsumers(model, { narrow: false, showsAll: true }, inList("consumers", "lights"), compareNames).sections,
                getBoxSections(model, inList("boxes", "lights"), compareNames),
            ].map((sections) => unmeasured(sections.flatMap(({ nodes }) => nodes).find(({ device }) => device.id === "lights")!));
            expect(lights()).toEqual([[38, 4], [38, 4]]);
            expect(lights(byName)).toEqual([[undefined, 3], [undefined, 3]]);
            expect(computeSharedTree(model).nodes.map(unmeasured)).toEqual([[38, 1]]);
            expect(computeSharedTree(model, byName).nodes.map(unmeasured)).toEqual([[undefined, 0]]);
            expect(getPlaceSections(model, hass, { rooms }, [0], undefined, byName)[0].count).toBe(4);
        });

        test("the rooms, all the listed or the found ones, and what else a search finds", () => {
            const { model, hass, rooms } = openHouse();
            const names = { a: "Room 10", b: "Room 9", c: "Hall", d: "room 1", e: "Šatna" };
            Object.assign(hass, { areas: Object.fromEntries(Object.entries(names).map(([id, name]) => [id, { name }])) });
            expect(getRoomsByName(hass, { rooms }, [0, 1, 2, 3, 4], byName).map((index) => rooms[index].area)).toEqual(["c", "d", "b", "a", "e"]);

            const find = (text: string, compareNames?: typeof byName) => {
                const found = getFoundSections(model, hass, { rooms }, searchElectricity(model, hass, { rooms }, text)!, undefined, compareNames);
                return [found.rooms, found.consumers, found.boxes].map(outline);
            };
            expect(find("room")[0]).toEqual([[0, []], [1, []], [3, []]]);
            expect(find("room", byName)[0]).toEqual([[3, []], [1, []], [0, []]]);
            expect(find("r", byName)[1]).toEqual(["camera", "čerpadlo", "dryer"].map((id) => ["consumer", [id]]));
            expect(find("lamp", byName)[1]).toEqual([["consumer", [openLights]]]);
            expect(find("box", byName)[2]).toEqual([["box 1", []], ["box 2", []], ["box 10", []]]);
        });
    });

    test("only a climate and a media player need both on and off to be switched", () => {
        const states = Object.fromEntries([["climate.both", 1 | 128 | 256], ["climate.on", 128], ["climate.none", undefined], ["media_player.both", 384], ["media_player.off", 256], ["light.x", undefined], ["switch.x", 0]]
            .map(([id, supported_features]) => [id, { attributes: { supported_features } }])) as unknown as HomeAssistant["states"];
        expect(Object.keys(states).filter((id) => canSwitch(states, id))).toEqual(["climate.both", "media_player.both", "light.x", "switch.x"]);
    });
});

test.describe("the place of an element", () => {
    // 400 x 300, away from the plan's origin
    const inRoom: Room = { ...room(), boundary: [[600, 100], [1000, 100], [1000, 400], [600, 400]] };

    test("the middle of its icon, from any side of the room and in %", () => {
        expect(getIconCenter({ left: 50, top: 30 }, inRoom)).toEqual({ x: 670, y: 150 });
        expect(getIconCenter({ right: 50, bottom: 30 }, inRoom)).toEqual({ x: 930, y: 350 });
        expect(getIconCenter({ left: "50%", bottom: "10%" }, inRoom)).toEqual({ x: 820, y: 350 });
        expect(getIconCenter({ left: 50, right: 50, top: 0 }, inRoom)).toEqual({ x: 670, y: 120 });
    });

    test("without a position it is in the corner of the room", () => {
        expect(getIconCenter({}, inRoom)).toEqual({ x: 620, y: 120 });
    });
});

test.describe("the options", () => {
    const defaults = { position: "bottom_right", offset_x: "2%", offset_y: "3%", show_power: true, show_sources: true, return_after: 2, limits: [50, 300, 1000], panel_width: 380, panel_height: 56 };

    test("an option that is missing or empty in YAML takes its default", () => {
        expect(getElectricityViewOptions()).toEqual(defaults);
        expect(getElectricityViewOptions(null)).toEqual(defaults);
        const empty = { position: null, offset_x: null, offset_y: null, show_power: null, show_sources: null, return_after: null, limits: null, panel_width: null, panel_height: null } as any;
        expect(getElectricityViewOptions(empty)).toEqual(defaults);
        expect(getElectricityViewOptions({ position: "top_left", offset_x: 0, show_power: false, show_sources: false, return_after: 0 }))
            .toEqual({ ...defaults, position: "top_left", offset_x: 0, show_power: false, show_sources: false, return_after: 0 });
    });

    test("an offset is pixels, or percent with %; anything else takes the default", () => {
        const offsets = (value: any) => {
            const { offset_x, offset_y } = getElectricityViewOptions({ offset_x: value, offset_y: value });
            return [offset_x, offset_y];
        };
        for (const [value, offset] of [[100, 100], ["100", 100], ["2.5", 2.5], ["2%", "2%"], ["2 %", "2%"]]) {
            expect(offsets(value)).toEqual([offset, offset]);
        }
        for (const value of ["20px", "", "2.%", -5, "-5%", null]) expect(offsets(value)).toEqual(["2%", "3%"]);
    });

    test("there are always three limits", () => {
        const limits = (values: unknown[]) => getElectricityViewOptions({ limits: values as number[] }).limits;
        expect(limits([10, 20])).toEqual([10, 20, 1000]);
        expect(limits([10, null, 30])).toEqual([10, 300, 30]);
        expect(limits([10, 20, 30, 40])).toEqual([10, 20, 30]);
    });

    test("the panel's size is kept within what the card has space for", () => {
        const size = (value: number, card: { width: number; height: number }, narrow: boolean) => limitPanelSize(value, getPanelLimits(card, narrow));
        const { panel_width, panel_height } = getElectricityViewOptions({ panel_width: 500, panel_height: 70 });
        const [wide, phone, low] = [{ width: 1280, height: 800 }, { width: 390, height: 800 }, { width: 390, height: 200 }];
        expect([panel_width, 100, 2000].map((value) => size(value, wide, false))).toEqual([500, 300, 832]);
        expect(size(700, { width: 800, height: 800 }, false)).toBe(520);
        expect([panel_height, 10, 95].map((value) => size(value, phone, true))).toEqual([70, 25, 85]);
        // At least 160 px
        expect([56, 82, 95].map((value) => size(value, low, true))).toEqual([80, 82, 85]);
        expect(size(56, { width: 390, height: 160 }, true)).toBe(100);
    });
});

test.describe("the place of a room's label", () => {
    test("the center, when it is inside the room", () => {
        const boundary: [number, number][] = [[0, 0], [400, 0], [400, 300], [100, 300], [100, 200], [0, 200]];
        expect(calculatePolygonLabelPoint(boundary)).toEqual(calculatePolygonCenter(boundary));
    });

    test("a point well inside an L-shaped room, whose center is outside", () => {
        expect(calculatePolygonLabelPoint([[0, 0], [400, 0], [400, 100], [100, 100], [100, 400], [0, 400]])).toEqual({ x: 200, y: 50 });
        // Not in the wider but very low strip at the top
        expect(calculatePolygonLabelPoint([[0, 0], [402, 0], [402, 2], [400, 2], [400, 100], [100, 100], [100, 400], [0, 400]]))
            .toEqual({ x: 200, y: 51 });
    });
});
