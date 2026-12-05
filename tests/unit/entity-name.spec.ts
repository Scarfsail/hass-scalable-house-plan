import { test, expect } from "@playwright/test";
import type { HassEntity } from "home-assistant-js-websocket";
import type { HomeAssistant } from "../../types/ha";
import { entityDisplayName } from "../../src/utils/entity-name";

function makeState(entityId: string, friendlyName?: string): HassEntity {
    return {
        entity_id: entityId,
        state: "off",
        attributes: friendlyName !== undefined ? { friendly_name: friendlyName } : {},
        last_changed: "2026-12-05T10:00:00Z",
        last_updated: "2026-12-05T10:00:00Z",
        context: { id: "ctx", parent_id: null, user_id: null },
    };
}

function makeHass(
    states: Record<string, HassEntity>,
    formatEntityName?: HomeAssistant["formatEntityName"],
): HomeAssistant {
    return {
        states,
        ...(formatEntityName !== undefined ? { formatEntityName } : {}),
    } as unknown as HomeAssistant;
}

test.describe("entityDisplayName", () => {
    test("returns entity's own name from formatEntityName instead of device-prefixed friendly_name", () => {
        const entityId = "binary_sensor.rsc_door_bedroom_contact";
        const stateObj = makeState(entityId, "Půda obývák Dveře ložnice");
        const calls: unknown[][] = [];
        const hass = makeHass({ [entityId]: stateObj }, (state, type) => {
            calls.push([state, type]);
            return "Dveře ložnice";
        });

        expect(entityDisplayName(hass, entityId)).toBe("Dveře ložnice");
        expect(calls).toEqual([[stateObj, { type: "entity" }]]);
    });

    test("returns device name when entity has no own name", () => {
        const entityId = "binary_sensor.rsc_door_shelter_contact";
        const stateObj = makeState(entityId, "Dveře úkryt");
        const hass = makeHass({ [entityId]: stateObj }, () => "Dveře úkryt");

        expect(entityDisplayName(hass, entityId)).toBe("Dveře úkryt");
    });

    test("falls back to friendly_name then entityId when formatEntityName returns empty string", () => {
        const withFriendly = "binary_sensor.with_friendly";
        const withoutFriendly = "binary_sensor.without_friendly";
        const emptyFriendly = "binary_sensor.empty_friendly";
        const hass = makeHass(
            {
                [withFriendly]: makeState(withFriendly, "Dveře předsíň"),
                [withoutFriendly]: makeState(withoutFriendly),
                [emptyFriendly]: makeState(emptyFriendly, ""),
            },
            () => "",
        );

        expect(entityDisplayName(hass, withFriendly)).toBe("Dveře předsíň");
        expect(entityDisplayName(hass, withoutFriendly)).toBe(withoutFriendly);
        expect(entityDisplayName(hass, emptyFriendly)).toBe(emptyFriendly);
    });

    test("falls back to friendly_name then entityId when formatEntityName is missing", () => {
        const withFriendly = "binary_sensor.with_friendly";
        const withoutFriendly = "binary_sensor.without_friendly";
        const hass = makeHass({
            [withFriendly]: makeState(withFriendly, "Půda obývák Dveře ložnice"),
            [withoutFriendly]: makeState(withoutFriendly),
        });

        expect(entityDisplayName(hass, withFriendly)).toBe("Půda obývák Dveře ložnice");
        expect(entityDisplayName(hass, withoutFriendly)).toBe(withoutFriendly);
    });

    test("returns entityId when entity is missing or hass is undefined", () => {
        const missingId = "binary_sensor.missing";
        expect(entityDisplayName(makeHass({}), missingId)).toBe(missingId);
        expect(entityDisplayName(undefined, missingId)).toBe(missingId);
    });
});
