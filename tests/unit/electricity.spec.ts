import { test, expect } from "@playwright/test";
import type { HomeAssistant } from "../../types/ha";
import type { Room } from "../../src/cards/types";
import type { ElectricityDevice, ElectricityTree } from "../../src/utils/helman";
import {
    computeElectricity,
    formatPower,
    getAreaPower,
    getElectricityViewOptions,
    getHousePower,
    getPowerLevel,
    type DeviceState,
} from "../../src/utils/electricity";
import { calculatePolygonCenter, calculatePolygonLabelPoint } from "../../src/utils/room-color-helpers";

type Overrides = Partial<ElectricityDevice>;

/** A device named after its id, in area A unless said otherwise. */
function device(id: string, overrides: Overrides = {}): ElectricityDevice {
    const areaIds = overrides.areaIds ?? ["a"];
    return {
        id, name: id, icon: null, powerEntityId: `sensor.${id}`, isEstimated: false, switchEntityId: null, coverEntityId: null,
        areaIds, countedAreaId: areaIds.length === 1 ? areaIds[0] : null, isBreaker: false, roomCircuit: [], children: [],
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
const treeOf = (...devices: ElectricityDevice[]): ElectricityTree => ({ housePower: { entityId: "sensor.house", sign: 1 }, devices });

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
        const tree = (sign: 1 | -1): ElectricityTree => ({ housePower: { entityId: "sensor.house", sign }, devices: [] });
        expect(getHousePower(tree(1), statesOf({ "sensor.house": [1.6, "kW"] }))?.power).toBe(1600);
        expect(getHousePower(tree(-1), statesOf({ "sensor.house": -900 }))?.power).toBe(900);
        expect(getHousePower(tree(1), statesOf({ "sensor.house": "unavailable" }))).toBeUndefined();
        expect(getHousePower({ housePower: null, devices: [] }, {})).toBeUndefined();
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
