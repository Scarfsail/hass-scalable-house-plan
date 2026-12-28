import { test, expect } from "@playwright/test";
import type { HomeAssistant } from "../../types/ha";
import type { Room } from "../../src/cards/types";
import type { ElectricityBox, ElectricityDevice, ElectricityTree } from "../../src/utils/helman";
import {
    computeElectricity,
    computeHighlight,
    computeRoomTree,
    formatPower,
    getAreaPower,
    getBranch,
    getElectricityViewOptions,
    getHousePower,
    getIdsUnder,
    getPowerLevel,
    type DeviceNode,
    type DeviceState,
    type PlanTarget,
    type TreeSection,
} from "../../src/utils/electricity";
import { calculatePolygonCenter, calculatePolygonLabelPoint } from "../../src/utils/room-color-helpers";

type Overrides = Partial<ElectricityDevice>;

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
function statesOf(values: Record<string, string | number | [number | string, string | undefined]>): HomeAssistant["states"] {
    return Object.fromEntries(Object.entries(values).map(([id, value]) => {
        const [state, unit] = Array.isArray(value) ? value : [value, typeof value === "number" ? "W" : undefined];
        return [id, { entity_id: id, state: String(state), attributes: { unit_of_measurement: unit } }];
    })) as unknown as HomeAssistant["states"];
}

const room = (area?: string): Room => ({ name: area ?? "none", area, boundary: [], entities: [] });
const treeOf = (...devices: ElectricityDevice[]): ElectricityTree =>
    ({ housePower: { entityId: "sensor.house", sign: 1 }, houseModeEntityId: null, houseModes: [], boxes: [], devices });

function compute(devices: ElectricityDevice[], values: Parameters<typeof statesOf>[0], rooms = [room("a"), room("b")]) {
    const tree = treeOf(...devices);
    const states = statesOf(values);
    const model = computeElectricity(tree, states, rooms);
    // A normal room sums only its own area, and has to agree with the whole model
    rooms.forEach(({ area }, index) => {
        if (area) expect(getAreaPower(tree, states, area)).toEqual(model.rooms[index]!.total);
    });
    return {
        ...model,
        state: (id: string): DeviceState => model.devices.find((reading) => reading.device.id === id)!.state,
        power: (index = 0) => model.rooms[index]!.total.power,
    };
}

test.describe("device states", () => {
    const plug: Overrides = { switchEntityId: "switch.x" };
    const cover: Overrides = { coverEntityId: "cover.x" };
    const rows: [string, ElectricityDevice, Parameters<typeof statesOf>[0], DeviceState][] = [
        ["an unavailable control", device("x", plug), { "switch.x": "unavailable", "sensor.x": 20 }, "unreachable"],
        ["an unknown control", device("x", plug), { "switch.x": "unknown", "sensor.x": 20 }, "unreachable"],
        ["a control missing in Home Assistant", device("x", plug), { "sensor.x": 20 }, "unreachable"],
        ["an unavailable power sensor without a control", device("x"), { "sensor.x": "unavailable" }, "unreachable"],
        ["an unavailable power sensor of a device that is on", device("x", plug), { "switch.x": "on", "sensor.x": "unavailable" }, "unknown"],
        ["a breaker that is off with an old reading", breaker("x"), { "switch.x": "off", "sensor.x": 90 }, "cut"],
        ["at least 1 W", device("x"), { "sensor.x": 1 }, "using"],
        ["a charger that is off and draws 5 W", device("x", plug), { "switch.x": "off", "sensor.x": 5 }, "using"],
        ["off without power", device("x", plug), { "switch.x": "off", "sensor.x": 0 }, "off"],
        ["off without a power sensor", device("x", { ...plug, powerEntityId: null }), { "switch.x": "off" }, "off"],
        ["less than 1 W", device("x", plug), { "switch.x": "on", "sensor.x": 0.9 }, "idle"],
        ["another state than off, such as a climate's", device("x", plug), { "switch.x": "cool", "sensor.x": 0 }, "idle"],
        ["a breaker that is on and has no power sensor", breaker("x", { powerEntityId: null }), { "switch.x": "on" }, "unknown"],
        ["a breaker with only an energy meter", breaker("x", { powerEntityId: null, switchEntityId: null }), {}, "unknown"],
        ["an open cover without a power sensor", device("x", { ...cover, powerEntityId: null }), { "cover.x": "open" }, "unknown"],
        ["an open cover that stands still", device("x", cover), { "cover.x": "open", "sensor.x": 0 }, "idle"],
        ["an unavailable cover", device("x", cover), { "cover.x": "unavailable", "sensor.x": 0 }, "unreachable"],
        ["the switch before the cover", device("x", { ...plug, ...cover }), { "switch.x": "off", "cover.x": "unavailable" }, "off"],
    ];
    for (const [name, tested, values, expected] of rows) {
        test(`${name}: ${expected}`, () => {
            expect(compute([tested], values).state("x")).toBe(expected);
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

    test("count a breaker's reading beyond its devices, whatever its state", () => {
        const devices = [breaker("breaker", {
            areaIds: ["a", "b"], countedAreaId: "a", children: [device("tv"), device("other", { areaIds: ["b"] })],
        })];
        const values = { "sensor.breaker": 100, "sensor.tv": 30, "sensor.other": 20 };
        for (const state of ["on", "off", "unavailable"]) {
            const model = compute(devices, { ...values, "switch.breaker": state });
            // The breaker counts in area A: 50 W of its own, and the TV
            expect([model.power(0), model.power(1)]).toEqual([80, 20]);
        }
    });

    test("only the remainder is kept from going below 0", () => {
        const devices = [breaker("breaker", { children: [device("tv")] }), device("export")];
        const model = compute(devices, { "switch.breaker": "on", "sensor.breaker": 20, "sensor.tv": 30, "sensor.export": -5 });
        expect(model.power()).toBe(25);
    });

    test("a parent without a power sensor adds nothing and accounts for the devices under it", () => {
        const model = compute([breaker("breaker", {
            children: [device("strip", { powerEntityId: null, children: [device("tv"), device("console")] })],
        })], { "switch.breaker": "on", "sensor.breaker": 100, "sensor.tv": 30, "sensor.console": 20 });
        expect(model.devices.map(({ ownPower }) => ownPower)).toEqual([50, null, 30, 20]);
        expect(model.power()).toBe(100);
    });

    test("a parent that reads less than its devices still accounts for all of them", () => {
        const model = compute([breaker("breaker", {
            children: [device("plug", { children: [device("tv")] })],
        })], { "switch.breaker": "on", "sensor.breaker": 100, "sensor.plug": 10, "sensor.tv": 40 });
        expect(model.devices.map(({ ownPower }) => ownPower)).toEqual([60, 0, 40]);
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
    const NIGHT = { houseModeEntityId: "select.mode", houseModes: [{ id: "normal", option: "0", name: "Normal" }, { id: "n", option: "1", name: "Night" }] };

    /** The electricity of a plan with the rooms A to E, and the tree of one of them. */
    function open(
        devices: ElectricityDevice[],
        values: Parameters<typeof statesOf>[0] = {},
        { boxes = [], areaId = "a", entities = [], modes = {} }:
            { boxes?: ElectricityBox[]; areaId?: string; entities?: Room["entities"]; modes?: Partial<ElectricityTree> } = {},
    ) {
        const rooms = ["a", "b", "c", "d", "e"].map((id) => id === areaId ? { ...room(id), entities } : room(id));
        const states = statesOf(values);
        const model = computeElectricity({ ...treeOf(...devices), boxes, ...modes }, states, rooms);
        const tree = computeRoomTree(model, { states } as HomeAssistant, rooms.find(({ area }) => area === areaId)!);
        const highlight = (target: PlanTarget) => {
            const result = computeHighlight(model, rooms, target);
            return { ...result, boxes: result.boxes.map(({ id }) => id), rooms: result.rooms.map((index) => rooms[index].area) };
        };
        return { model, tree, highlight };
    }

    /** Sections as { heading: rows }, rows as nested ids. */
    const outline = (sections: TreeSection[]) => {
        const ids = (nodes: DeviceNode[]): unknown[] =>
            nodes.map(({ device, children }) => children.length > 0 ? [device.id, ids(children)] : device.id);
        return sections.map(({ heading, nodes }) => [typeof heading === "string" ? heading : heading.box.id, ids(nodes)]);
    };

    test.describe("what a row shows", () => {
        const plug: Overrides = { switchEntityId: "switch.x" };
        const lamp = device("lamp", { areaIds: ["b"] });
        const watts = (power: number, isEstimated = false) => ({ power, isEstimated });
        const rows: [string, ElectricityDevice, Parameters<typeof statesOf>[0], object, object[]][] = [
            ["using power", device("x"), { "sensor.x": 27 }, { text: "power", power: watts(27), tone: "using" }, []],
            ["using power, estimated", device("x", { isEstimated: true }), { "sensor.x": 27 }, { text: "power", power: watts(27, true), tone: "using" }, []],
            ["idle, also from half a watt", device("x"), { "sensor.x": 0.9 }, { text: "power", power: watts(0), tone: "muted" }, []],
            ["unknown", device("x", { powerEntityId: null }), {}, { text: "power", power: null, tone: "muted" }, []],
            ["off", device("x", plug), { "switch.x": "off", "sensor.x": 0 }, { text: "off", power: null, tone: "muted" }, []],
            ["cut", breaker("x"), { "switch.x": "off", "sensor.x": 90 }, { text: "off", power: null, tone: "warning" }, [{ type: "own_breaker" }]],
            ["not reachable", device("x", plug), { "switch.x": "unavailable" }, { text: "unreachable", power: null, tone: "muted" }, [{ type: "not_reachable" }]],
            ["a breaker with devices under it", breaker("x", { areaIds: ["a", "b"], children: [lamp] }), { "switch.x": "on", "sensor.x": 64 },
                { text: "on", power: null, tone: "on" }, [{ type: "feeds", power: watts(64), roomCount: 2 }]],
            ["a breaker without a power sensor", breaker("x", { areaIds: ["a", "b"], powerEntityId: null, children: [lamp] }), { "switch.x": "on", "sensor.lamp": 12 },
                { text: "on", power: null, tone: "on" }, [{ type: "feeds", power: watts(12), roomCount: 2 }]],
            ["a room circuit without known devices", breaker("x", { powerEntityId: null, roomCircuit: ["sockets"] }), { "switch.x": "on" },
                { text: "on", power: null, tone: "on" }, [{ type: "feeds", power: null, roomCount: 1 }]],
            ["a room circuit without a control", breaker("x", { switchEntityId: null, roomCircuit: ["sockets"] }), { "sensor.x": 64 },
                { text: "power", power: watts(64), tone: "on" }, [{ type: "feeds", power: null, roomCount: 1 }]],
            ["an unreachable room circuit", breaker("x", { roomCircuit: ["sockets"] }), { "switch.x": "unavailable", "sensor.x": 64 },
                { text: "unreachable", power: null, tone: "muted" }, [{ type: "not_reachable" }]],
            ["a room circuit that is off", breaker("x", { roomCircuit: ["sockets"] }), { "switch.x": "off", "sensor.x": 64 },
                { text: "off", power: null, tone: "warning" }, []],
            ["an appliance with its own breaker", breaker("x"), { "switch.x": "on", "sensor.x": 620 },
                { text: "power", power: watts(620), tone: "using" }, [{ type: "own_breaker" }]],
            ["a smart plug with a device under it", device("x", { ...plug, children: [device("tv")] }), { "switch.x": "on", "sensor.x": 98 },
                { text: "power", power: watts(98), tone: "using" }, [{ type: "smart_plug" }]],
        ];
        for (const [name, item, values, status, notes] of rows) {
            test(name, () => {
                const [node] = open([item], values).tree.sections[0].nodes;
                expect(node.status).toEqual(status);
                expect(node.notes).toEqual(notes);
            });
        }

        test("no power, under a breaker that is off", () => {
            const { tree } = open([breaker("x", { children: [device("tv")] })], { "switch.x": "off", "sensor.tv": "unavailable" });
            expect(tree.sections[0].nodes[0].children[0].status).toEqual({ text: "no_power", power: null, tone: "warning" });
        });

        test("off in the house mode that switches it off, in both rows that say Off", () => {
            const notes = (option: string, state: string) => open(
                [device("lamp", { ...plug, offInModes: ["n"] }), breaker("pump", { offInModes: ["n"] }), device("other", plug)],
                { "switch.x": state, "sensor.lamp": 0, "sensor.other": 0, "switch.pump": state, "select.mode": option },
                { modes: NIGHT },
            ).tree.sections[0].nodes.map((node) => node.notes.filter(({ type }) => type === "off_in_mode"));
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
        expect(outline(tree.sections)).toEqual([["no_box", [["lights", ["placed"]], ["sockets", [["plug", ["tv"]]]], "in_a_group", "gate"]]]);
        // Both elements of one device have its icon, the one in the group has none
        expect(tree.placed.map((placed) => [placed.device.id, placed.plan.left])).toEqual([["placed", 1], ["placed", 2], ["gate", undefined]]);
    });

    test("boxes in Helman's order, then no box; breakers for lights, for sockets, then the others", () => {
        const { tree } = open([
            device("free"), device("unknown_box", { boxId: "gone" }),
            inBox("second", breaker("oven")),
            inBox("first", device("charger")), inBox("first", breaker("sockets", { roomCircuit: ["sockets"] })),
            inBox("first", breaker("both", { roomCircuit: ["lights", "sockets"] })), inBox("first", breaker("heating")),
        ], {}, { boxes: [box("first"), box("second"), box("empty")] });
        expect(outline(tree.sections)).toEqual([
            ["first", ["both", "sockets", "charger", "heating"]], ["second", ["oven"]], ["no_box", ["free", "unknown_box"]],
        ]);
        expect(tree.sections[0].nodes.map(({ notes }) => notes.some(({ type }) => type === "own_breaker"))).toEqual([false, false, false, true]);
    });

    test("under a breaker: devices by power, other things, and the devices of other rooms", () => {
        const devices = [breaker("x", { areaIds: ["a", "b", "c"], children: [
            device("small"), device("large"), device("b1", { areaIds: ["b"] }), device("b2", { areaIds: ["b", "c"] }), device("nowhere", { areaIds: [] }),
        ] })];
        const values = { "switch.x": "on", "sensor.small": 5, "sensor.large": 50, "sensor.b1": 1, "sensor.b2": 2, "sensor.nowhere": 0 };
        const node = (watts: number, overrides: Overrides = {}, state = "on") =>
            open([{ ...devices[0], ...overrides }], { ...values, "sensor.x": watts, "switch.x": state }).tree.sections[0].nodes[0];

        const { children, elsewhere, otherThings } = node(76);
        expect(children.map(({ device }) => device.id)).toEqual(["large", "small"]);
        expect(elsewhere!.nodes.map(({ device }) => device.id)).toEqual(["b2", "b1", "nowhere"]);
        expect(elsewhere!.nodes[0].notes).toEqual([{ type: "rooms", areaIds: ["b", "c"] }]);
        expect(elsewhere!.roomCount).toBe(2);
        expect(otherThings).toEqual({ power: { power: 18, isEstimated: false }, countedElsewhere: null });

        expect(node(76, { countedAreaId: "a" }).otherThings!.countedElsewhere).toBeUndefined();
        expect(node(76, { countedAreaId: "b" }).otherThings!.countedElsewhere).toBe("b");
        expect(node(58.9).otherThings).toBeUndefined();
        // An old reading behind a cut
        expect(node(76, {}, "off").otherThings).toBeUndefined();
    });

    test("one known device does not make a breaker its own", () => {
        const { tree } = open([breaker("x", { children: [device("boiler")] })], { "switch.x": "on" });
        expect(tree.sections[0].nodes[0].notes).toEqual([{ type: "feeds", power: null, roomCount: 1 }]);
    });

    test("what is placed in the room and Helman doesn't know is last", () => {
        const placed = (entity: string) => ({ entity, plan: {} });
        const { tree } = open([device("lamp", { entityIds: ["light.lamp"] })], { "light.x": "off", "fan.x": "on", "climate.x": "unavailable" }, {
            entities: ["light.lamp", "light.x", "fan.x", "climate.x", "sensor.x", "lock.x"].map(placed),
        });
        expect(outline(tree.sections)).toEqual([["no_box", ["lamp"]], ["not_in_helman", ["light.x", "fan.x", "climate.x"]]]);
        expect(tree.sections[1].nodes.map(({ status }) => status.text)).toEqual(["off", "power", "unreachable"]);
        expect(tree.placed.map(({ device }) => device.id)).toEqual(["lamp"]);
    });

    test("a listed entity does not hide its element, also in a group", () => {
        const group = (...children: Room["entities"]) => ({ entity: "", plan: { element: { type: "custom:group-shp", children } } });
        const { tree } = open(["tv", "lamp"].map((id) => device(id, { areaIds: ["b"], entityIds: [`switch.${id}`] })), {}, { entities: [
            "switch.tv", { entity: "switch.tv", plan: { left: 1 } }, "switch.lamp", "switch.x",
            group("switch.lamp", { entity: "switch.lamp", plan: {} }, { entity: "switch.x", plan: {} }),
        ] });
        expect(outline(tree.sections)).toEqual([["no_box", ["tv", "lamp"]], ["not_in_helman", ["switch.x"]]]);
        expect(tree.placed.map(({ device }) => device.id)).toEqual(["tv"]);
    });

    test("listed climate entities are in the room when its info box shows them, without an icon", () => {
        const infoBox = (climate?: object) => ({ entity: "", plan: { element: { type: "custom:info-box-shp", types: { climate } } } });
        const devices = [device("ac", { areaIds: ["b"], entityIds: ["climate.ac"] }), device("tv", { areaIds: ["b"], entityIds: ["switch.tv"] })];
        const listed = ["climate.ac", "climate.x", "switch.tv", "switch.x", { entity: "climate.hidden", plan: { exclude_from_info_box: true } }];
        const show = (entities: Room["entities"], defaults?: object) => {
            const { model } = open(devices);
            return computeRoomTree(model, { states: {} } as HomeAssistant, { ...room("a"), entities },
                defaults && [{ element: { type: "custom:info-box-shp", types: { climate: defaults } } }]);
        };
        const shown = [["no_box", ["ac"]], ["not_in_helman", ["climate.hidden", "climate.x"]]];
        const notShown = [["not_in_helman", ["climate.hidden"]]];

        expect(outline(show([infoBox(), ...listed]).sections)).toEqual(shown);
        expect(show([infoBox(), ...listed]).placed).toEqual([]);
        expect(outline(show(listed).sections)).toEqual(notShown);
        expect(outline(show([infoBox({ visible_overview: false }), ...listed]).sections)).toEqual(shown);
        expect(outline(show([infoBox({ visible_detail: false }), ...listed]).sections)).toEqual(notShown);
        // The house's defaults, under the element's own options
        expect(outline(show([infoBox(), ...listed], { visible_detail: false }).sections)).toEqual(notShown);
        expect(outline(show([infoBox({ visible_detail: true }), ...listed], { visible_detail: false }).sections)).toEqual(shown);
    });

    test("a breaker without areas names no rooms, and nothing without its power", () => {
        const notes = (powerEntityId: string | null) => open(
            [breaker("x", { areaIds: [], powerEntityId, children: [device("lamp", { areaIds: [], powerEntityId: null })] })],
            { "switch.x": "on", "sensor.x": 64 }, { entities: [{ entity: "sensor.lamp", plan: {} }] },
        ).tree.sections[0].nodes[0].notes;
        expect(notes("sensor.x")).toEqual([{ type: "feeds", power: { power: 64, isEstimated: false }, roomCount: 0 }]);
        expect(notes(null)).toEqual([]);
    });

    test("the counts: the room's devices with nothing under them", () => {
        const { tree } = open([
            breaker("own_off"), breaker("off", { children: [device("dead")] }),
            breaker("on", { children: [device("using"), device("idle"), device("elsewhere", { areaIds: ["b"] })] }),
            device("switched_off", { switchEntityId: "switch.switched_off" }),
            device("unknown", { powerEntityId: null }), device("lost"),
        ], {
            "switch.own_off": "off", "switch.off": "off", "switch.on": "on", "sensor.on": 90, "sensor.using": 5, "sensor.idle": 0,
            "sensor.elsewhere": 5, "switch.switched_off": "off", "sensor.lost": "unavailable",
        });
        expect(tree.counts).toEqual({ using: 1, idle: 2, without_power: 2, unreachable: 1 });
    });

    test("a room without devices, and one without an area", () => {
        expect(open([device("tv")], {}, { areaId: "b" }).tree).toEqual({
            counts: { using: 0, idle: 0, without_power: 0, unreachable: 0 }, sections: [], boxes: [], placed: [],
        });
        const model = computeElectricity({ ...treeOf(device("nowhere", { areaIds: [] })), boxes: [box("lost")] }, {}, [room()]);
        const tree = computeRoomTree(model, { states: {} } as HomeAssistant, room());
        expect([tree.sections, tree.boxes, model.boxes[0].roomIndex]).toEqual([[], [], undefined]);
    });

    test("two devices that share a switch: the icon is the first one's, and stands for both", () => {
        const shared: Overrides = { switchEntityId: "switch.x" };
        const { model, tree } = open([
            device("first", { ...shared, entityIds: ["switch.x", "sensor.first"] }), device("second", { ...shared, entityIds: ["switch.x", "sensor.second"] }),
        ], {}, { entities: [{ entity: "switch.x", plan: {} }] });
        expect(tree.placed.map(({ device, deviceIds }) => [device.id, deviceIds])).toEqual([["first", ["first", "second"]]]);
        expect(outline([getBranch(model, tree, "second")])).toEqual([["no_box", ["second"]]]);
    });

    test("an air conditioning breaker with units in four rooms, seen from one of them", () => {
        const unit = (areaId: string) => device(`unit_${areaId}`, { areaIds: [areaId] });
        const { model, tree, highlight } = open(
            [inBox("main", breaker("ac", { areaIds: ["a", "b", "c", "d"], children: ["a", "b", "c", "d"].map(unit) }))],
            { "switch.ac": "on", "sensor.ac": 900 },
            { boxes: [box("main", { areaId: "a" })] },
        );
        expect(outline(tree.sections)).toEqual([["main", [["ac", ["unit_a"]]]]]);
        const [node] = tree.sections[0].nodes;
        expect([node.elsewhere!.nodes.length, node.elsewhere!.roomCount]).toEqual([3, 3]);

        const branch = getBranch(model, tree, "unit_a");
        expect(outline([branch])).toEqual([["main", [["ac", ["unit_a"]]]]]);
        expect([branch.nodes[0].elsewhere, branch.nodes[0].otherThings]).toEqual([undefined, undefined]);
        expect(branch.nodes[0].notes).toEqual(node.notes);
        expect([...getIdsUnder(model, "ac")]).toEqual(["ac", "unit_a", "unit_b", "unit_c", "unit_d"]);

        const [inRoom] = tree.boxes;
        expect(inRoom.nodes.map(({ device, notes, children }) => [device.id, notes, children])).toEqual(
            [["ac", [{ type: "rooms", areaIds: ["a", "b", "c", "d"] }], []]]);
        expect(highlight({ deviceId: "ac" }).rooms).toEqual(["a", "b", "c", "d"]);
    });

    test("a branch of something Helman doesn't know", () => {
        const { model, tree } = open([], { "light.x": "on" }, { entities: [{ entity: "light.x", plan: {} }, { entity: "fan.x", plan: {} }] });
        expect(outline([getBranch(model, tree, "light.x")])).toEqual([["not_in_helman", ["light.x"]]]);
    });

    test.describe("distribution boxes", () => {
        const CHAIN = [
            box("main", { areaId: "a", fedBy: "backup_line", backedUp: true }), box("middle", { areaId: "off_plan", fedBy: "main" }),
            box("last", { areaId: "c", fedBy: "middle" }), box("grid", { fedBy: "grid_line", backedUp: false }),
        ];

        test("what feeds a box, what it feeds, and where it is", () => {
            const { model } = open([], {}, { boxes: CHAIN });
            const link = (reading: unknown) => typeof reading === "object" ? (reading as { box: ElectricityBox }).box.id : reading;
            expect(model.boxes.map(({ fedBy, feeds, roomIndex }) => [link(fedBy), feeds.map(link), roomIndex])).toEqual([
                ["backup_line", ["middle"], 0], ["main", ["last"], undefined], ["middle", [], 2], ["grid_line", [], undefined],
            ]);
            expect(model.rooms.map((result) => result!.hasBox)).toEqual([true, false, true, false, false]);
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
            expect(model.boxes[0]).toMatchObject({ isUnreachable: false, breakerCount: 1, total: { power: 60 } });
        });

        test("the way of a breaker three boxes down leaves out the one that is not on the plan", () => {
            const { highlight } = open([inBox("last", breaker("x", { areaIds: ["b", "d", "off_plan"] }))], {}, { boxes: CHAIN });
            expect(highlight({ deviceId: "x" })).toMatchObject({
                device: { id: "x" }, boxes: ["main", "middle", "last"], boxRooms: [0, 2], rooms: ["b", "d"],
            });
        });

        test("a box powers the rooms of all its devices and of the boxes below it", () => {
            const { highlight } = open([
                inBox("main", breaker("x", { areaIds: ["b"] })), inBox("middle", breaker("y", { areaIds: ["c"] })),
                inBox("last", device("charger", { areaIds: ["d"] })), inBox("grid", breaker("z", { areaIds: ["e"] })),
            ], {}, { boxes: CHAIN });
            expect(highlight({ boxId: "main" })).toEqual({ device: undefined, boxes: ["main"], boxRooms: [0], rooms: ["b", "c", "d"] });
            expect(highlight({ boxId: "last" })).toMatchObject({ boxes: ["main", "middle", "last"], rooms: ["d"] });
        });

        test("a box with only a car charger", () => {
            const { model, tree, highlight } = open([inBox("garage", device("charger", { areaIds: ["b"] }))], { "sensor.charger": 0 },
                { boxes: [box("garage", { areaId: "b" })], areaId: "b" });
            expect(highlight({ boxId: "garage" }).rooms).toEqual(["b"]);
            expect(model.boxes[0]).toMatchObject({ isUnreachable: false, breakerCount: 0 });
            expect(tree.boxes[0].nodes.map(({ device }) => device.id)).toEqual(["charger"]);
        });

        test("a box without an area is in no room, and its breaker's rooms are marked without a way", () => {
            const { model, tree, highlight } = open([inBox("grid", breaker("x", { areaIds: ["a"] }))], {}, { boxes: CHAIN });
            expect(model.boxes[3].roomIndex).toBeUndefined();
            expect(tree.boxes.map(({ reading }) => reading.box.id)).toEqual(["main"]);
            expect(highlight({ deviceId: "x" })).toMatchObject({ boxes: ["grid"], boxRooms: [], rooms: ["a"] });
        });

        test("boxes that feed each other in a circle", () => {
            const { highlight } = open([inBox("one", breaker("x")), inBox("two", breaker("y", { areaIds: ["b"] }))], {},
                { boxes: [box("one", { fedBy: "two" }), box("two", { fedBy: "one" })] });
            expect(highlight({ boxId: "one" })).toMatchObject({ boxes: ["two", "one"], rooms: ["a", "b"] });
        });
    });
});

test.describe("the options", () => {
    const defaults = { position: "bottom_right", offset_x: 2, offset_y: 3, return_after: 2, limits: [50, 300, 1000] };

    test("an option that is missing or empty in YAML takes its default", () => {
        expect(getElectricityViewOptions()).toEqual(defaults);
        expect(getElectricityViewOptions(null)).toEqual(defaults);
        const empty = { position: null, offset_x: null, offset_y: null, return_after: null, limits: null } as any;
        expect(getElectricityViewOptions(empty)).toEqual(defaults);
        expect(getElectricityViewOptions({ position: "top_left", offset_x: 0, return_after: 0 }))
            .toEqual({ ...defaults, position: "top_left", offset_x: 0, return_after: 0 });
    });

    test("there are always three limits", () => {
        const limits = (values: unknown[]) => getElectricityViewOptions({ limits: values as number[] }).limits;
        expect(limits([10, 20])).toEqual([10, 20, 1000]);
        expect(limits([10, null, 30])).toEqual([10, 300, 30]);
        expect(limits([10, 20, 30, 40])).toEqual([10, 20, 30]);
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
