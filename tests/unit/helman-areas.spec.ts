import { test, expect } from "@playwright/test";
import type { HomeAssistant } from "../../types/ha";
import type * as AreaHelpers from "../../src/utils/area-helpers";
import type * as Helman from "../../src/utils/helman";
import { localize } from "../../src/localize";

/** Fresh copies of the modules, as Helman's areas are read once per page load. */
function loadModules(helmanEntityDetail: unknown): typeof AreaHelpers & typeof Helman {
    (globalThis as any).customElements = { whenDefined: async () => helmanEntityDetail };
    for (const path of ["../../src/utils/helman", "../../src/utils/area-helpers"]) {
        delete require.cache[require.resolve(path)];
    }
    return { ...require("../../src/utils/helman"), ...require("../../src/utils/area-helpers") };
}

function helmanWith(areas: Record<string, string[]>) {
    return {
        entityIds: async () => new Set(Object.values(areas).flat()),
        entityIdsByArea: async () => new Map(Object.entries(areas)),
    };
}

/** Home Assistant has the breaker in area A, the shared pump in no area. */
const hass = {
    entities: {
        "switch.breaker": { entity_id: "switch.breaker", area_id: "a" },
        "light.lamp": { entity_id: "light.lamp", area_id: "a" },
        "switch.pump": { entity_id: "switch.pump" },
    },
    devices: {},
    areas: { a: { name: "Attic" }, b: { name: "Bathroom" }, c: { name: "Cellar" }, d: { name: "Den" } },
} as unknown as HomeAssistant;

const HA_ENTITIES = ["switch.breaker", "light.lamp"];

test.afterEach(() => {
    delete (globalThis as any).customElements;
});

test.describe("getAreaEntities with Helman", () => {
    test("before loading it returns the Home Assistant result", () => {
        const { getAreaEntities } = loadModules(helmanWith({ a: ["switch.pump"] }));

        expect(getAreaEntities(hass, "a")).toEqual(HA_ENTITIES);
    });

    for (const [name, lookup] of [
        ["missing", {}],
        ["rejecting", { entityIdsByArea: async () => { throw new Error("not ready"); } }],
    ] as const) {
        test(`a ${name} area lookup keeps the Home Assistant result and the entity ids`, async () => {
            const { getAreaEntities, loadHelmanAreas, loadHelmanEntityIds } = loadModules({
                entityIds: async () => new Set(["switch.pump"]),
                ...lookup,
            });
            const entityIds = loadHelmanEntityIds(hass);
            await loadHelmanAreas(hass);

            expect(getAreaEntities(hass, "a")).toEqual(HA_ENTITIES);
            expect(await entityIds).toEqual(new Set(["switch.pump"]));
        });
    }

    test("a device in several areas is in each, whatever its Home Assistant area", async () => {
        const { getAreaEntities, loadHelmanAreas } = loadModules(helmanWith({
            a: ["switch.breaker", "switch.pump"],
            b: ["switch.breaker", "switch.pump"],
        }));
        await loadHelmanAreas(hass);

        // The breaker comes from both sources for area A, once
        expect(getAreaEntities(hass, "a")).toEqual([...HA_ENTITIES, "switch.pump"]);
        expect(getAreaEntities(hass, "b")).toEqual(["switch.breaker", "switch.pump"]);
        expect(getAreaEntities(hass, "c")).toEqual([]);
    });
});

test.describe("loadHelmanElectricity", () => {
    const lookup = async (electricityTree?: () => Promise<unknown>) => {
        const { getAreaEntities, loadHelmanAreas, loadHelmanElectricity, loadHelmanEntityIds } =
            loadModules({ ...helmanWith({ b: ["switch.pump"] }), electricityTree });
        const tree = await loadHelmanElectricity(hass);
        await loadHelmanAreas(hass);
        // The other lookups keep working
        expect(getAreaEntities(hass, "b")).toEqual(["switch.pump"]);
        expect(await loadHelmanEntityIds(hass)).toEqual(new Set(["switch.pump"]));
        return tree;
    };

    test("returns the tree", async () => {
        const tree = { housePower: null, devices: [{ id: "tv" }] };
        expect(await lookup(async () => tree)).toBe(tree);
    });

    test("is empty with an older Helman, an error or no devices", async () => {
        expect(await lookup()).toBeUndefined();
        expect(await lookup(async () => { throw new Error("not ready"); })).toBeUndefined();
        expect(await lookup(async () => ({ housePower: null, devices: [] }))).toBeUndefined();
    });
});

test.describe("getAlsoServesText", () => {
    const serves = async (areaIds: string[], roomAreaId?: string) => {
        const { getAlsoServesText, getHelmanEntityAreas, loadHelmanAreas } = loadModules(
            helmanWith(Object.fromEntries(areaIds.map((areaId) => [areaId, ["switch.breaker"]]))),
        );
        await loadHelmanAreas(hass);
        return getAlsoServesText(hass, getHelmanEntityAreas("switch.breaker"), roomAreaId, localize);
    };

    test("names one or two other areas, sorted", async () => {
        expect(await serves(["a", "b"], "a")).toBe("also Bathroom");
        expect(await serves(["c", "a", "b"], "a")).toBe("also Bathroom, Cellar");
    });

    test("names two of three or more other areas and counts the rest", async () => {
        expect(await serves(["d", "c", "a", "b"], "a")).toBe("also Bathroom, Cellar + 1 more");
    });

    test("names all areas in a room without an area or outside them", async () => {
        expect(await serves(["b", "a"])).toBe("also Attic, Bathroom");
        expect(await serves(["b", "a"], "c")).toBe("also Attic, Bathroom");
    });

    test("falls back to the area id", async () => {
        expect(await serves(["a", "gone"], "a")).toBe("also gone");
    });

    test("is empty for a device in one area", async () => {
        expect(await serves(["a"], "a")).toBeUndefined();
        expect(await serves(["a"])).toBeUndefined();
    });
});
