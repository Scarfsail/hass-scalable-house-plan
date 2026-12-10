import { test, expect } from "@playwright/test";
import type { EntityRegistryDisplayEntry, HomeAssistant } from "../../types/ha";
import { getAreaEntities } from "../../src/utils/area-helpers";

type Entry = Omit<EntityRegistryDisplayEntry, "entity_id">;

function makeHass(
    entities: Record<string, Entry>,
    devices: Record<string, string | null>,
): HomeAssistant {
    return {
        entities: Object.fromEntries(
            Object.entries(entities).map(([entityId, entry]) => [entityId, { entity_id: entityId, ...entry }]),
        ),
        devices: Object.fromEntries(
            Object.entries(devices).map(([deviceId, areaId]) => [deviceId, { area_id: areaId }]),
        ),
    } as unknown as HomeAssistant;
}

test.describe("getAreaEntities", () => {
    test("device in area with a main entity brings only the main entity", () => {
        const hass = makeHass(
            {
                "switch.plug": { device_id: "plug" },
                "sensor.plug_power": { device_id: "plug", name: "Power" },
                "sensor.plug_energy": { device_id: "plug", name: "Energy" },
            },
            { plug: "a" },
        );

        expect(getAreaEntities(hass, "a")).toEqual(["switch.plug"]);
    });

    test("device in area with only named entities brings all of them", () => {
        const hass = makeHass(
            {
                "sensor.multi_temperature": { device_id: "multi", name: "Temperature" },
                "sensor.multi_humidity": { device_id: "multi", name: "Humidity" },
            },
            { multi: "a" },
        );

        expect(getAreaEntities(hass, "a")).toEqual(["sensor.multi_temperature", "sensor.multi_humidity"]);
    });

    test("device with two unnamed entities brings both", () => {
        const hass = makeHass(
            {
                "sensor.inverter_power": { device_id: "inverter" },
                "sensor.inverter_energy": { device_id: "inverter" },
            },
            { inverter: "a" },
        );

        expect(getAreaEntities(hass, "a")).toEqual(["sensor.inverter_power", "sensor.inverter_energy"]);
    });

    test("entity with own area A and device elsewhere is included in A", () => {
        const hass = makeHass(
            { "sensor.plug_power": { device_id: "plug", area_id: "a", name: "Power" } },
            { plug: "b" },
        );

        expect(getAreaEntities(hass, "a")).toEqual(["sensor.plug_power"]);
    });

    test("entity with own area B and device in A is excluded from A and included in B", () => {
        const hass = makeHass(
            { "switch.plug": { device_id: "plug", area_id: "b" } },
            { plug: "a" },
        );

        expect(getAreaEntities(hass, "a")).toEqual([]);
        expect(getAreaEntities(hass, "b")).toEqual(["switch.plug"]);
    });

    test("entity without device and own area A is included", () => {
        const hass = makeHass({ "input_boolean.guest_mode": { area_id: "a", name: "Guest mode" } }, {});

        expect(getAreaEntities(hass, "a")).toEqual(["input_boolean.guest_mode"]);
    });

    test("named entity with own area A is included next to the device's main entity", () => {
        const hass = makeHass(
            {
                "switch.plug": { device_id: "plug" },
                "sensor.plug_power": { device_id: "plug", area_id: "a", name: "Power" },
                "sensor.plug_voltage": { device_id: "plug", name: "Voltage" },
            },
            { plug: "a" },
        );

        expect(getAreaEntities(hass, "a")).toEqual(["switch.plug", "sensor.plug_power"]);
    });

    test("main entity with own area B still hides its named siblings from the device's area", () => {
        const hass = makeHass(
            {
                "switch.plug": { device_id: "plug", area_id: "b" },
                "sensor.plug_power": { device_id: "plug", name: "Power" },
            },
            { plug: "a" },
        );

        expect(getAreaEntities(hass, "a")).toEqual([]);
    });

    test("empty name behaves like a missing name", () => {
        const hass = makeHass(
            {
                "switch.plug": { device_id: "plug", name: "" },
                "sensor.plug_power": { device_id: "plug", name: "Power" },
            },
            { plug: "a" },
        );

        expect(getAreaEntities(hass, "a")).toEqual(["switch.plug"]);
    });

    test("unnamed config entity is not a main entity", () => {
        const hass = makeHass(
            {
                "update.bulb_firmware": { device_id: "bulb", entity_category: "config" },
                "light.bulb": { device_id: "bulb", name: "Light" },
            },
            { bulb: "a" },
        );

        expect(getAreaEntities(hass, "a")).toEqual(["light.bulb"]);
    });

    test("unnamed hidden entity is not a main entity", () => {
        const hass = makeHass(
            {
                "switch.relay": { device_id: "relay", hidden: true },
                "light.relay": { device_id: "relay", name: "Light" },
            },
            { relay: "a" },
        );

        expect(getAreaEntities(hass, "a")).toEqual(["light.relay"]);
    });

    test("device with a main entity and an unnamed config entity brings only the main entity", () => {
        const hass = makeHass(
            {
                "light.bulb": { device_id: "bulb" },
                "update.bulb_firmware": { device_id: "bulb", entity_category: "config" },
                "sensor.bulb_power": { device_id: "bulb", name: "Power" },
            },
            { bulb: "a" },
        );

        expect(getAreaEntities(hass, "a")).toEqual(["light.bulb"]);
    });

    test("hidden entity with own area A is excluded", () => {
        const hass = makeHass({ "switch.hidden": { area_id: "a", hidden: true } }, {});

        expect(getAreaEntities(hass, "a")).toEqual([]);
    });

    test("diagnostic entity with own area A is excluded", () => {
        const hass = makeHass(
            { "sensor.plug_signal": { device_id: "plug", area_id: "a", name: "Signal", entity_category: "diagnostic" } },
            { plug: "a" },
        );

        expect(getAreaEntities(hass, "a")).toEqual([]);
    });

    test("device without a main entity leaves out its hidden and config entities", () => {
        const hass = makeHass(
            {
                "light.relay": { device_id: "relay", name: "Light" },
                "select.relay_power_on": { device_id: "relay", name: "Power-on behaviour", entity_category: "config" },
                "switch.relay": { device_id: "relay", name: "Switch", hidden: true },
            },
            { relay: "a" },
        );

        expect(getAreaEntities(hass, "a")).toEqual(["light.relay"]);
    });
});
