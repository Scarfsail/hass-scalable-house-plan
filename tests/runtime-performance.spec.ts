import { test, expect, type Locator, type Page } from "@playwright/test";
import { openTestDashboard, enterDashboardEditMode, openCardEditor } from "./helpers/ha";
import { provisionTestDashboard, buildDashboardConfig, CLEAN_CARD_CONFIG } from "./helpers/dashboard";

/**
 * Runtime tests for hass coalescing at the top card (issue #1).
 *
 * The card is isolated from the live HA stream: HA's own `hass` assignments are
 * dropped by an instance-level property, and the test pushes shallow-copied
 * `hass` objects (with modified `states` and a mocked `callService`) through the
 * card's real setter. Timers are controlled with `page.clock`. No backend entity
 * writes and no real device calls happen.
 */

const LIGHT = "light.svetlo_obyvak";
const OTHER_LIGHT = "light.svetlo_kuchyn";
const MOTION = "binary_sensor.pohyb_u_terasy_filtrovany";
// climate.obyvak exists locally but is unavailable; tests inject a "heat" state for it.
const CLIMATE = "climate.obyvak";

const FIXTURE_CARD = {
    ...CLEAN_CARD_CONFIG,
    dynamic_colors: { motion_delay_seconds: 10 },
    rooms: [
        {
            name: "Obývák",
            boundary: [[100, 100], [500, 100], [500, 400], [100, 400]],
            entities: [
                { entity: LIGHT, plan: { left: 50, top: 50 } },
                { entity: MOTION, plan: { left: 150, top: 50 } },
                { entity: CLIMATE, plan: { left: 250, top: 50 } },
            ],
        },
        {
            name: "Kuchyň",
            boundary: [[600, 100], [900, 100], [900, 400], [600, 400]],
            entities: [{ entity: OTHER_LIGHT, plan: { left: 50, top: 50 } }],
        },
        {
            name: "Garáž",
            boundary: [[100, 500], [500, 500], [500, 800], [100, 800]],
            entities: [{ entity: "light.svetlo_garaz", plan: { left: 50, top: 50 } }],
        },
    ],
};

type StatePatch = Record<string, { state?: string; attributes?: Record<string, unknown>; last_changed_ago_ms?: number }>;

/**
 * Provision the fixture, open it with a controllable clock, and install the
 * in-page harness (`window.__shp`).
 */
async function setupPlan(page: Page, cardOverrides: Record<string, unknown> = {}): Promise<void> {
    await page.clock.install();
    await openTestDashboard(page);
    await provisionTestDashboard(page, buildDashboardConfig({ ...FIXTURE_CARD, ...cardOverrides }));
    await openTestDashboard(page);
    await page.locator("scalable-house-plan-room").first().waitFor({ state: "attached", timeout: 30_000 });

    const now = await page.evaluate(() => Date.now());
    await page.clock.pauseAt(now + 500);

    await page.locator("scalable-house-plan").first().evaluate((el: any) => {
        const w = window as any;
        const proto = customElements.get("scalable-house-plan")!.prototype;
        const hassDesc = Object.getOwnPropertyDescriptor(proto, "hass")!;

        // Drop HA's live assignments; the test feeds the card through its real setter.
        Object.defineProperty(el, "hass", { get: hassDesc.get, set: () => {}, configurable: true });

        // Count publishes (assignments of the reactive `_hass`).
        const stateDesc = Object.getOwnPropertyDescriptor(proto, "_hass")!;
        Object.defineProperty(proto, "_hass", {
            get: stateDesc.get,
            set(value) {
                w.__shp.publishes.push({ t: Date.now(), value });
                stateDesc.set!.call(this, value);
            },
            configurable: true,
        });

        // Count overview room renders.
        const roomProto = customElements.get("scalable-house-plan-room")!.prototype as any;
        const origRender = roomProto.render;
        roomProto.render = function (...args: unknown[]) {
            if (this.mode === "overview") w.__shp.roomRenders++;
            return origRender.apply(this, args);
        };

        const deepAll = (root: Document | ShadowRoot, selector: string): any[] => {
            const out: any[] = [];
            const stack: (Document | ShadowRoot)[] = [root];
            while (stack.length) {
                const r = stack.shift()!;
                out.push(...r.querySelectorAll(selector));
                r.querySelectorAll("*").forEach((n) => {
                    if ((n as any).shadowRoot) stack.push((n as any).shadowRoot);
                });
            }
            return out;
        };

        const haHass = (document.querySelector("home-assistant") as any).hass;
        const calls: any[] = [];
        const mockCallService = (...args: unknown[]) => {
            const call: any = { args };
            call.promise = new Promise((resolve, reject) => {
                call.resolve = resolve;
                call.reject = reject;
            });
            calls.push(call);
            return call.promise;
        };

        w.__shp = {
            el,
            deepAll,
            calls,
            haCallService: haHass.callService,
            publishes: [] as any[],
            roomRenders: 0,
            // Never mutate HA's shared object: the test base is a copy.
            base: { ...haHass, callService: mockCallService },
            last: undefined as any,
            push(patch: StatePatch = {}, newRegistry = false) {
                const states = { ...this.base.states };
                for (const [id, p] of Object.entries(patch)) {
                    const prev = states[id] ?? { entity_id: id, attributes: {} };  // A made-up entity of a test
                    states[id] = {
                        ...prev,
                        state: p.state ?? prev.state,
                        attributes: { ...prev.attributes, ...p.attributes },
                        last_changed: p.last_changed_ago_ms !== undefined
                            ? new Date(Date.now() - p.last_changed_ago_ms).toISOString()
                            : prev.last_changed,
                    };
                }
                this.base = { ...this.base, states, ...(newRegistry ? { entities: { ...this.base.entities } } : {}) };
                this.last = { ...this.base };
                hassDesc.set!.call(el, this.last);
            },
            reset() {
                this.publishes.length = 0;
                this.roomRenders = 0;
            },
            async settle() {
                await el.updateComplete;
                for (const c of deepAll(el.shadowRoot, "*")) {
                    if (c.updateComplete) await c.updateComplete;
                }
            },
        };
    });

    // Initial snapshot: an active climate (shown on overview) and a recent motion change.
    await push(page, {
        [CLIMATE]: {
            state: "heat",
            attributes: { hvac_modes: ["off", "heat"], temperature: 21, min_temp: 7, max_temp: 30, target_temp_step: 0.5 },
        },
        [MOTION]: { state: "off", last_changed_ago_ms: 30_000 },
        [LIGHT]: { state: "off" },
    });
    await idle(page);
    await page.evaluate(() => (window as any).__shp.reset());
}

async function push(page: Page, patch: StatePatch = {}, newRegistry = false): Promise<void> {
    await page.evaluate(({ patch, newRegistry }) => (window as any).__shp.push(patch, newRegistry), { patch, newRegistry });
}

/** Push an object whose only change is a sequence number on OTHER_LIGHT. */
async function pushSeq(page: Page, seq: number): Promise<void> {
    await push(page, { [OTHER_LIGHT]: { attributes: { seq } } });
}

async function publishCount(page: Page): Promise<number> {
    return page.evaluate(() => (window as any).__shp.publishes.length);
}

/** seq attribute of OTHER_LIGHT in the currently published hass. */
async function publishedSeq(page: Page): Promise<unknown> {
    return page.evaluate((id) => (window as any).__shp.el._hass.states[id].attributes.seq, OTHER_LIGHT);
}

async function cardTimers(page: Page) {
    return page.evaluate(() => {
        const el = (window as any).__shp.el;
        return {
            publish: el._hassPublishTimer !== undefined,
            settle: el._serviceSettleTimer !== undefined,
            pendingCalls: el._pendingServiceCalls,
        };
    });
}

async function openDetail(page: Page): Promise<void> {
    await page.evaluate(() => (window as any).__shp.el._openRoomDetail(0));
    await settle(page);
}

/** Close detail and wait for the history.back() it issues to land. */
async function closeDetail(page: Page): Promise<void> {
    await page.evaluate(async () => {
        const popped = new Promise((resolve) => window.addEventListener("popstate", resolve, { once: true }));
        (window as any).__shp.el._closeRoomDetail();
        await popped;
    });
    await settle(page);
}

async function settle(page: Page): Promise<void> {
    await page.evaluate(() => (window as any).__shp.settle());
}

/** Let a pending trailing publish fire and a full interval pass after it, so the card is idle. */
async function idle(page: Page): Promise<void> {
    await page.clock.runFor(2_100);
    await settle(page);
}

/** Start a service call through the wrapper the children receive; returns the call index. */
async function startCall(page: Page, domain = "light", service = "turn_on"): Promise<number> {
    return page.evaluate(({ domain, service, entity }) => {
        const shp = (window as any).__shp;
        const returned = shp.el._hass.callService(domain, service, { entity_id: entity });
        const call = shp.calls[shp.calls.length - 1];
        if (returned !== call.promise) throw new Error("wrapper did not return the original promise");
        call.returned = returned;
        return shp.calls.length - 1;
    }, { domain, service, entity: LIGHT });
}

async function resolveCall(page: Page, index: number): Promise<void> {
    await page.evaluate(async (i) => {
        const call = (window as any).__shp.calls[i];
        call.resolve({ context: {} });
        await call.returned;
    }, index);
}

/**
 * Assert that pushing an object publishes it at once (immediate mode),
 * even right after a previous publish.
 */
async function expectImmediate(page: Page, seq: number): Promise<void> {
    const before = await publishCount(page);
    await pushSeq(page, seq);
    expect(await publishCount(page)).toBe(before + 1);
    expect(await publishedSeq(page)).toBe(seq);
}

/** Assert that a push right after a publish is held back by the throttle. */
async function expectThrottled(page: Page, seq: number): Promise<void> {
    const before = await publishCount(page);
    await pushSeq(page, seq);
    expect(await publishCount(page)).toBe(before);
    expect((await cardTimers(page)).publish).toBe(true);
}

test.describe("Scalable House Plan - hass coalescing", () => {
    test("runs the coalescing bundle", async ({ page }) => {
        await setupPlan(page);
        // Guards against a stale dist/ bundle: the coalescing members must exist.
        const hasCoalescing = await page.evaluate(() => {
            const el = (window as any).__shp.el;
            return typeof el._callService === "function" && "_pendingServiceCalls" in el;
        });
        expect(hasCoalescing).toBe(true);
    });

    test("throttle: burst, steady stream, idle, latest states", async ({ page }) => {
        await setupPlan(page);

        // 50 objects within 1 s: the immediate first one and one trailing publish.
        for (let i = 0; i < 50; i++) {
            await pushSeq(page, i);
            if (i < 49) await page.clock.runFor(19);
        }
        expect(await publishCount(page)).toBe(1);
        await page.clock.runFor(100);
        await settle(page);
        expect(await publishCount(page)).toBe(2);
        expect(await publishedSeq(page)).toBe(49);
        // Every overview room re-rendered once per publish, not once per object.
        expect(await page.evaluate(() => (window as any).__shp.roomRenders)).toBe(2 * FIXTURE_CARD.rooms.length);

        // Idle: no publishes and no running timer.
        await page.clock.runFor(5_000);
        expect(await publishCount(page)).toBe(2);
        expect(await cardTimers(page)).toEqual({ publish: false, settle: false, pendingCalls: 0 });

        // Steady 6/s for 5 s: one publish per second.
        await page.evaluate(() => (window as any).__shp.reset());
        let seq = 100;
        for (let i = 0; i < 30; i++) {
            await pushSeq(page, seq++);
            await page.clock.runFor(167);
        }
        await page.clock.runFor(1_000);
        const times: number[] = await page.evaluate(() => (window as any).__shp.publishes.map((p: any) => p.t));
        expect(times.length).toBe(6);
        for (let i = 1; i < times.length; i++) {
            expect(times[i] - times[i - 1]).toBeGreaterThanOrEqual(1_000);
        }
        expect(await publishedSeq(page)).toBe(seq - 1);
        expect((await cardTimers(page)).publish).toBe(false);
    });

    test("navigation flushes the pending state", async ({ page }) => {
        await setupPlan(page);

        await pushSeq(page, 1);
        await page.clock.runFor(100);
        await pushSeq(page, 2);
        await page.clock.runFor(200);
        expect(await publishedSeq(page)).toBe(1);

        // Open detail: shows the state that arrived 200 ms earlier without waiting for the tick.
        await openDetail(page);
        const detailSeq = await page.evaluate((id) => {
            const detail = (window as any).__shp.el.shadowRoot.querySelector("scalable-house-plan-detail");
            return detail.hass.states[id].attributes.seq;
        }, OTHER_LIGHT);
        expect(detailSeq).toBe(2);

        // Close detail the same way.
        await pushSeq(page, 3);
        await page.clock.runFor(200);
        expect(await publishedSeq(page)).toBe(2);
        await closeDetail(page);
        const overviewSeq = await page.evaluate((id) => {
            const shp = (window as any).__shp;
            if (shp.el.shadowRoot.querySelector("scalable-house-plan-detail")) throw new Error("detail still open");
            return shp.el.shadowRoot.querySelector("scalable-house-plan-overview").hass.states[id].attributes.seq;
        }, OTHER_LIGHT);
        expect(overviewSeq).toBe(3);
    });

    test("detail renders the info box without waiting for a hass publish", async ({ page }) => {
        const [livingRoom, ...otherRooms] = FIXTURE_CARD.rooms;
        await setupPlan(page, {
            rooms: [
                {
                    ...livingRoom,
                    entities: [
                        ...livingRoom.entities,
                        { entity: "", plan: { left: 350, top: 50, element: { type: "custom:info-box-shp" } } },
                    ],
                },
                ...otherRooms,
            ],
        });

        // The clock stays paused and nothing is pushed, so no further publish can re-render the detail.
        const before = await publishCount(page);
        await openDetail(page);
        await expect.poll(() => page.evaluate(() => {
            const detail = (window as any).__shp.el.shadowRoot.querySelector("scalable-house-plan-detail");
            const infoBox = detail?.shadowRoot.querySelector("scalable-house-plan-room")?.shadowRoot.querySelector("info-box-shp");
            return infoBox?.shadowRoot?.querySelectorAll(".info-item").length ?? 0;
        }), { timeout: 5_000 }).toBeGreaterThan(0);
        expect(await publishCount(page)).toBe(before);
    });

    test("explicit element types without matching element_defaults render (issue #8)", async ({ page }) => {
        const [livingRoom, ...otherRooms] = FIXTURE_CARD.rooms;
        await setupPlan(page, {
            // HA hands the card a frozen config; without a matching default, the explicit-type
            // element config used to be that frozen object and the per-render writes threw.
            element_defaults: [],
            rooms: [
                {
                    ...livingRoom,
                    entities: [
                        { entity: LIGHT, plan: { left: 50, top: 50, element: { type: "custom:state-icon-shp" } } },
                        { entity: "", plan: { left: 350, top: 50, element: { type: "custom:info-box-shp" } } },
                    ],
                },
                ...otherRooms,
            ],
        });

        const rendered = await page.evaluate(() => {
            const shp = (window as any).__shp;
            const [room] = shp.deepAll(shp.el.shadowRoot, "scalable-house-plan-room");
            return {
                stateIcon: shp.deepAll(room.shadowRoot, "state-icon-shp").length,
                infoBox: shp.deepAll(room.shadowRoot, "info-box-shp").length,
            };
        });
        expect(rendered).toEqual({ stateIcon: 1, infoBox: 1 });
    });

    test("actions: immediate publishing until 5 s after the last call settles", async ({ page }) => {
        await setupPlan(page);
        const haCallServiceSame = () =>
            page.evaluate(() => (document.querySelector("home-assistant") as any).hass.callService === (window as any).__shp.haCallService);
        expect(await haCallServiceSame()).toBe(true);

        // Confirmation arriving before the call resolves.
        await pushSeq(page, 1);
        const c0 = await startCall(page);
        expect((await cardTimers(page)).pendingCalls).toBe(1);
        await expectImmediate(page, 2);
        await expectImmediate(page, 3);
        await resolveCall(page, c0);

        // Confirmation arriving after it resolves but within 5 s.
        await page.clock.runFor(2_000);
        await expectImmediate(page, 4);
        await page.clock.runFor(100);
        await expectImmediate(page, 5);
        await page.clock.runFor(2_800);   // 4.9 s after settle
        await expectImmediate(page, 6);
        await page.clock.runFor(200);     // 5.1 s after settle: throttling resumes
        expect((await cardTimers(page)).settle).toBe(false);
        await expectThrottled(page, 7);
        await idle(page);

        // Two overlapping calls: immediate until 5 s after the second settles.
        const c1 = await startCall(page);
        const c2 = await startCall(page);
        expect((await cardTimers(page)).pendingCalls).toBe(2);
        await resolveCall(page, c1);
        await page.clock.runFor(6_000);
        await expectImmediate(page, 10);
        await expectImmediate(page, 11);
        await resolveCall(page, c2);
        await page.clock.runFor(4_900);
        await expectImmediate(page, 12);
        await page.clock.runFor(200);
        await expectThrottled(page, 13);
        await idle(page);

        // A rejected call: the rejection reaches the caller unchanged.
        const c3 = await startCall(page);
        await expectImmediate(page, 20);
        const sameError = await page.evaluate(async (i) => {
            const call = (window as any).__shp.calls[i];
            const err = new Error("boom");
            call.reject(err);
            try {
                await call.returned;
                return false;
            } catch (e) {
                return e === err;
            }
        }, c3);
        expect(sameError).toBe(true);
        await page.clock.runFor(4_900);
        await expectImmediate(page, 21);
        await page.clock.runFor(200);
        await expectThrottled(page, 22);

        expect(await haCallServiceSame()).toBe(true);
    });

    test("receivers: room long-press and climate control use the wrapper", async ({ page }) => {
        await setupPlan(page);

        // Room long-press toggles the room's lights.
        await page.evaluate(() => {
            const shp = (window as any).__shp;
            const room = shp.deepAll(shp.el.shadowRoot, "scalable-house-plan-room")
                .find((r: any) => r.mode === "overview" && r.room.name === "Obývák");
            if (room.hass.callService !== shp.el._callService) throw new Error("room did not receive the wrapper");
            room.shadowRoot.querySelector(".room-polygon")
                .dispatchEvent(new CustomEvent("action", { detail: { action: "hold" } }));
        });
        let calls = await page.evaluate(() => (window as any).__shp.calls.map((c: any) => c.args));
        expect(calls).toEqual([["light", "turn_on", { entity_id: LIGHT }]]);
        expect((await cardTimers(page)).pendingCalls).toBe(1);

        // Climate HVAC mode selection.
        await page.evaluate(() => {
            const shp = (window as any).__shp;
            const climate = shp.deepAll(shp.el.shadowRoot, "climate-shp")[0];
            if (!climate) throw new Error("climate-shp not rendered");
            climate._handleMenuSelect({ detail: { item: { value: "off" } } });
        });
        calls = await page.evaluate(() => (window as any).__shp.calls.map((c: any) => c.args));
        expect(calls[1]).toEqual(["climate", "set_hvac_mode", { entity_id: CLIMATE, hvac_mode: "off" }]);
        expect((await cardTimers(page)).pendingCalls).toBe(2);
    });

    test("plan light tap opens more-info and hold toggles", async ({ page }) => {
        await setupPlan(page);

        const result = await page.evaluate((entityId) => {
            const shp = (window as any).__shp;
            const room = shp.deepAll(shp.el.shadowRoot, "scalable-house-plan-room")
                .find((r: any) => r.mode === "overview" && r.room.name === "Obývák");
            const light = shp.deepAll(room.shadowRoot, "state-icon-shp")
                .find((icon: any) => icon._config?.entity === entityId);
            if (!light) throw new Error("overview light icon not rendered");
            const inner = light.shadowRoot.querySelector("hui-state-icon-element");
            const badge = inner?.shadowRoot?.querySelector("state-badge");
            if (!badge) throw new Error("light action target not rendered");

            const moreInfo: string[] = [];
            shp.el.addEventListener("hass-more-info", (event: Event) => {
                moreInfo.push((event as CustomEvent).detail.entityId);
            });
            badge.dispatchEvent(new CustomEvent("action", { detail: { action: "tap" }, bubbles: true, composed: true }));
            const callsAfterTap = shp.calls.map((call: any) => call.args);
            badge.dispatchEvent(new CustomEvent("action", { detail: { action: "hold" }, bubbles: true, composed: true }));
            return { moreInfo, callsAfterTap, callsAfterHold: shp.calls.map((call: any) => call.args) };
        }, LIGHT);

        expect(result.moreInfo).toEqual([LIGHT]);
        expect(result.callsAfterTap).toEqual([]);
        expect(result.callsAfterHold).toEqual([["light", "turn_on", { entity_id: LIGHT }]]);
    });

    test("base-managed custom light opens details on tap and toggles on hold", async ({ page }) => {
        const [livingRoom, ...otherRooms] = FIXTURE_CARD.rooms;
        await setupPlan(page, {
            rooms: [
                {
                    ...livingRoom,
                    entities: [
                        { entity: LIGHT, plan: { left: 50, top: 50, element: { type: "custom:analog-shp" } } },
                    ],
                },
                ...otherRooms,
            ],
        });

        const tapped = await page.evaluate((entityId) => {
            const shp = (window as any).__shp;
            const analog = shp.deepAll(shp.el.shadowRoot, "analog-shp")
                .find((element: any) => element._config?.entity === entityId);
            if (!analog) throw new Error("custom analog light not rendered");
            const target = analog.shadowRoot.querySelector("div");
            if (!target) throw new Error("custom analog action target not rendered");
            const moreInfo: string[] = [];
            shp.el.addEventListener("hass-more-info", (event: Event) => {
                moreInfo.push((event as CustomEvent).detail.entityId);
            });
            target.click();
            return { moreInfo, calls: shp.calls.map((call: any) => call.args) };
        }, LIGHT);
        expect(tapped).toEqual({ moreInfo: [LIGHT], calls: [] });

        await page.evaluate((entityId) => {
            const shp = (window as any).__shp;
            const analog = shp.deepAll(shp.el.shadowRoot, "analog-shp")
                .find((element: any) => element._config?.entity === entityId);
            analog.shadowRoot.querySelector("div").dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
        }, LIGHT);
        await page.clock.runFor(550);
        const held = await page.evaluate((entityId) => {
            const shp = (window as any).__shp;
            const analog = shp.deepAll(shp.el.shadowRoot, "analog-shp")
                .find((element: any) => element._config?.entity === entityId);
            const target = analog.shadowRoot.querySelector("div");
            target.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
            target.click();
            return shp.calls.map((call: any) => call.args);
        }, LIGHT);
        expect(held).toEqual([["homeassistant", "toggle", { entity_id: LIGHT }]]);
    });

    test("opt-out: realtime_updates publishes every object as-is", async ({ page }) => {
        await setupPlan(page, { realtime_updates: true });

        for (let i = 0; i < 5; i++) {
            await pushSeq(page, i);
            const sameObject = await page.evaluate(() => (window as any).__shp.el._hass === (window as any).__shp.last);
            expect(sameObject).toBe(true);
            expect(await cardTimers(page)).toEqual({ publish: false, settle: false, pendingCalls: 0 });
        }
        expect(await publishCount(page)).toBe(5);

        // No wrapper: children call the mocked (incoming) callService directly.
        await page.evaluate(() => {
            (window as any).__shp.el._hass.callService("light", "turn_on", {});
        });
        expect(await cardTimers(page)).toEqual({ publish: false, settle: false, pendingCalls: 0 });
    });

    test("opt-out: runtime switch flushes pending state and back resumes throttling", async ({ page }) => {
        await setupPlan(page);

        // Throttle timer pending with a dirty object.
        await pushSeq(page, 3);
        await expectThrottled(page, 4);
        // false -> true: pending object published as-is, no timers left.
        await page.evaluate(() => {
            const el = (window as any).__shp.el;
            el.setConfig({ ...el.config, realtime_updates: true });
        });
        expect(await page.evaluate(() => (window as any).__shp.el._hass === (window as any).__shp.last)).toBe(true);
        expect(await publishedSeq(page)).toBe(4);
        expect(await cardTimers(page)).toEqual({ publish: false, settle: false, pendingCalls: 0 });

        await pushSeq(page, 5);
        expect(await page.evaluate(() => (window as any).__shp.el._hass === (window as any).__shp.last)).toBe(true);

        // A call started before the switch and settling after it leaves no timer behind.
        await page.evaluate(() => {
            const el = (window as any).__shp.el;
            el.setConfig({ ...el.config, realtime_updates: false });
        });
        await idle(page);
        await pushSeq(page, 10);
        const c0 = await startCall(page);
        await page.evaluate(() => {
            const el = (window as any).__shp.el;
            el.setConfig({ ...el.config, realtime_updates: true });
        });
        expect(await cardTimers(page)).toEqual({ publish: false, settle: false, pendingCalls: 0 });
        await resolveCall(page, c0);
        expect(await cardTimers(page)).toEqual({ publish: false, settle: false, pendingCalls: 0 });

        // true -> false: throttling resumes.
        await page.evaluate(() => {
            const el = (window as any).__shp.el;
            el.setConfig({ ...el.config, realtime_updates: false });
        });
        await idle(page);
        await expectImmediate(page, 6);
        expect(await page.evaluate(() => (window as any).__shp.el._hass !== (window as any).__shp.last)).toBe(true);
        await expectThrottled(page, 7);
    });

    test("lifecycle: disconnect clears timers, reconnect publishes, detail cycles leave no timers", async ({ page }) => {
        await setupPlan(page);
        // Move the card into a detached holder: hui-card re-appends a card left without a parent.
        const detach = () => page.evaluate(() => {
            const shp = (window as any).__shp;
            shp.parent = shp.el.parentNode;
            shp.next = shp.el.nextSibling;
            document.createElement("div").appendChild(shp.el);
        });
        const reattach = () => page.evaluate(() => {
            const shp = (window as any).__shp;
            shp.parent.insertBefore(shp.el, shp.next);
        });

        // Settle timer pending -> cleared on disconnect.
        const c0 = await startCall(page);
        await resolveCall(page, c0);
        expect((await cardTimers(page)).settle).toBe(true);
        await detach();
        expect(await cardTimers(page)).toEqual({ publish: false, settle: false, pendingCalls: 0 });
        await reattach();
        await idle(page);

        // Throttle timer pending with a dirty object -> cleared; reconnect publishes at once.
        await pushSeq(page, 1);
        await expectThrottled(page, 2);
        await detach();
        expect((await cardTimers(page)).publish).toBe(false);
        const before = await publishCount(page);
        await page.clock.runFor(2_000);
        expect(await publishCount(page)).toBe(before);
        await reattach();
        expect(await publishCount(page)).toBe(before + 1);
        expect(await publishedSeq(page)).toBe(2);
        await idle(page);

        // 30 detail open/close cycles with incoming objects in between.
        for (let i = 0; i < 30; i++) {
            await pushSeq(page, 100 + i);
            await openDetail(page);
            await page.clock.runFor(50);
            await pushSeq(page, 200 + i);
            await closeDetail(page);
            await page.clock.runFor(50);
        }
        expect(await publishedSeq(page)).toBe(229);
        expect(await cardTimers(page)).toEqual({ publish: false, settle: false, pendingCalls: 0 });
    });

    test("regression: elapsed labels tick, motion delay expires, registry change recomputes caches", async ({ page }) => {
        await setupPlan(page);

        // Elapsed-time label ticks without any publish.
        await push(page, { [MOTION]: { state: "off", last_changed_ago_ms: 10_000 } });
        await settle(page);
        const labelText = () => page.evaluate(() => {
            const shp = (window as any).__shp;
            return shp.deepAll(shp.el.shadowRoot, "last-change-text-shp")[0]._text as string;
        });
        const first = await labelText();
        const publishesBefore = await publishCount(page);
        await page.clock.runFor(3_000);
        await settle(page);
        expect(await labelText()).not.toBe(first);
        expect(await publishCount(page)).toBe(publishesBefore);

        // Motion-delay expiry recolors the room (motion_delay_seconds: 10).
        const roomColor = () => page.evaluate(() => {
            const shp = (window as any).__shp;
            const room = shp.deepAll(shp.el.shadowRoot, "scalable-house-plan-room")
                .find((r: any) => r.mode === "overview" && r.room.name === "Obývák");
            return room._currentColor?.type as string;
        });
        await push(page, { [MOTION]: { state: "on", last_changed_ago_ms: 0 } });
        await settle(page);
        expect(await roomColor()).toBe("motion");
        await idle(page);
        await push(page, { [MOTION]: { state: "off", last_changed_ago_ms: 0 } });
        await settle(page);
        expect(await roomColor()).toBe("motion");
        // The room recomputes its color on the next published hass after the delay
        // expires; feed a steady 6/s stream of unrelated updates as HA does.
        const streamFor = async (ms: number) => {
            for (let t = 0; t < ms; t += 167) {
                await pushSeq(page, t);
                await page.clock.runFor(167);
            }
            await settle(page);
        };
        await streamFor(9_500);
        expect(await roomColor()).toBe("motion");
        await streamFor(1_700);   // delay expired at 10 s; at most one publish interval later
        expect(await roomColor()).not.toBe("motion");

        // Registry change (new `entities` ref) recomputes room caches; a states-only change does not.
        await page.evaluate(() => {
            const el = (window as any).__shp.el;
            const orig = el._computeRoomEntityCaches;
            el.__cacheRuns = 0;
            el._computeRoomEntityCaches = function () {
                el.__cacheRuns++;
                return orig.call(this);
            };
            el.__cacheBefore = el._roomEntityCache.get(el.config.rooms[0]);
        });
        await idle(page);
        await pushSeq(page, 1);
        await settle(page);
        expect(await page.evaluate(() => (window as any).__shp.el.__cacheRuns)).toBe(0);
        await idle(page);
        await push(page, {}, true);
        await settle(page);
        const recomputed = await page.evaluate(() => {
            const el = (window as any).__shp.el;
            return { runs: el.__cacheRuns, replaced: el._roomEntityCache.get(el.config.rooms[0]) !== el.__cacheBefore };
        });
        expect(recomputed).toEqual({ runs: 1, replaced: true });
    });
});

test.describe("Scalable House Plan - Helman areas", () => {
    // Areas unknown to Home Assistant: everything in them comes from the faked Helman.
    const AREA_A = "shp_area_a";
    const AREA_B = "shp_area_b";
    const [roomA, roomB] = FIXTURE_CARD.rooms;
    // Same name on purpose: the rooms must keep their own entities.
    const ROOMS = [
        {
            ...roomA,
            name: "Nová místnost",
            area: AREA_A,
            entities: [MOTION, { entity: "", plan: { left: 50, top: 50, element: { type: "custom:info-box-shp" } } }],
        },
        { ...roomB, name: "Nová místnost", area: AREA_B, entities: [] },
    ];

    const badge = (page: Page) => page.locator("scalable-house-plan-detail .entity-badge");
    const tiles = (page: Page) => page.locator("scalable-house-plan-entities .entity-card");

    /** Open the plan without Helman; `loadHelman` brings a fake one. */
    async function setupHelmanPlan(page: Page): Promise<void> {
        // Helman's real bundle registers the same tag
        await page.route("**/helman_frontend/**", (route) => route.abort());
        await setupPlan(page, { rooms: ROOMS });
    }

    /**
     * Load a fake Helman, which answers the area lookup the card has been waiting for,
     * and check that no new hass was involved. Defined in the open page, as HA replaces
     * `customElements` while it starts.
     */
    async function loadHelman(page: Page, areas: Record<string, string[]>): Promise<void> {
        const before = await publishCount(page);
        await page.evaluate((entries) => {
            customElements.define("helman-entity-detail", class extends HTMLElement {
                static entityIds = async () => new Set();
                static entityIdsByArea = async () => new Map(entries);
            });
        }, Object.entries(areas));
        await settle(page);
        expect(await publishCount(page)).toBe(before);
    }

    test("the badge and a drawn info box take over a device loaded later", async ({ page }) => {
        await setupHelmanPlan(page);
        await openDetail(page);
        const infoBox = page.locator("scalable-house-plan-detail info-box-shp");
        await expect(infoBox.locator("motion-sensor-shp")).toHaveCount(1);
        await expect(infoBox.locator("climate-shp")).toHaveCount(0);
        await expect(badge(page)).toHaveText("0");

        await loadHelman(page, { [AREA_A]: [CLIMATE] });

        await expect(infoBox.locator("climate-shp")).toHaveCount(1);
        await expect(infoBox.locator("motion-sensor-shp")).toHaveCount(1);
        await expect(badge(page)).toHaveText("1");
    });

    test("the open entities view takes over a device loaded later and names its other area", async ({ page }) => {
        await setupHelmanPlan(page);
        await openDetail(page);
        await page.evaluate(() => (window as any).__shp.el._openEntitiesView());
        await settle(page);
        await expect(page.locator("scalable-house-plan-entities .header")).toBeVisible();
        await expect(tiles(page)).toHaveCount(0);

        await loadHelman(page, { [AREA_A]: [LIGHT, CLIMATE], [AREA_B]: [LIGHT] });

        await expect(tiles(page)).toHaveCount(2);
        const line = page.locator("scalable-house-plan-entities .also-serves");
        await expect(line).toHaveText([`také ${AREA_B}`]);

        // Inside the tile's frame, below its state, in the primary color
        const tile = page.locator("scalable-house-plan-entities .shared");
        const [lineBox, frameBox, stateBox] = await Promise.all(
            [line, tile.locator("ha-card"), tile.locator("state-display")].map(async (l) => (await l.boundingBox())!));
        expect(lineBox.y).toBeGreaterThanOrEqual(stateBox.y + stateBox.height - 1);
        expect(lineBox.y + lineBox.height).toBeLessThan(frameBox.y + frameBox.height);
        const [color, primary] = await line.evaluate((el) => {
            const probe = el.parentElement!.appendChild(document.createElement("span"));
            probe.style.color = "var(--primary-color)";
            const colors = [getComputedStyle(el).color, getComputedStyle(probe).color];
            probe.remove();
            return colors;
        });
        expect(color).toBe(primary);
    });

    test("rooms with the same name keep their own entities", async ({ page }) => {
        await setupHelmanPlan(page);
        await loadHelman(page, { [AREA_A]: [CLIMATE], [AREA_B]: [LIGHT, OTHER_LIGHT] });

        for (const [index, count] of [[0, 1], [1, 2]]) {
            await page.evaluate((i) => (window as any).__shp.el._openRoomDetail(i), index);
            await expect(badge(page)).toHaveText(String(count));
            await page.evaluate(() => (window as any).__shp.el._openEntitiesView());
            await expect(tiles(page)).toHaveCount(count);
        }
    });
});

test.describe("Scalable House Plan - electricity view", () => {
    const AREA_A = "shp_area_a";
    const AREA_B = "shp_area_b";
    const AREA_C = "shp_area_c";
    const [livingRoom, kitchen, garage] = FIXTURE_CARD.rooms;
    const DETAIL_VIEW = "/shp-e2e-test/0?from=room";
    // A usual room, one that opens another view on a tap, and a dashboard room
    const ROOMS = [
        { ...livingRoom, area: AREA_A },
        { ...kitchen, name: "Kids' room", area: AREA_B, detail_view: DETAIL_VIEW, elements_clickable_on_overview: true },
        { ...garage, area: AREA_C, show_as_dashboard: true },
    ];

    const device = (id: string, areaIds: string[], overrides: Record<string, unknown> = {}) => ({
        id, name: id, icon: null, entityIds: [`sensor.shp_${id}`], detailEntityId: `sensor.shp_${id}`,
        powerEntityId: `sensor.shp_${id}`, isEstimated: false, switchEntityId: null, coverEntityId: null,
        areaIds, countedAreaId: areaIds.length === 1 ? areaIds[0] : null, boxId: null, isBreaker: false, roomCircuit: [],
        offInModes: [], children: [],
        ...overrides,
    });
    const TREE = {
        housePower: { entityId: "sensor.shp_house", sign: -1 }, houseModeEntityId: null as string | null, houseModes: [] as object[], boxes: [] as object[],
        devices: [
            device("tv", [AREA_A], { icon: "mdi:television", isEstimated: true }),
            device("oven", [AREA_C]),
            device("pump", [AREA_A, AREA_B]),
            device("breaker", [AREA_B], { switchEntityId: "switch.shp_breaker", isBreaker: true, roomCircuit: ["lights", "sockets"] }),
        ],
    };
    const power = (watts: number) => ({ state: String(watts), attributes: { unit_of_measurement: "W" } });
    const STATES: StatePatch = {
        "sensor.shp_house": power(-1649),
        "sensor.shp_tv": power(139),
        "sensor.shp_oven": power(700),
        "sensor.shp_pump": power(18),
        "sensor.shp_breaker": power(0),
        "switch.shp_breaker": { state: "off" },
    };

    const toggle = (page: Page) => page.locator("electricity-switch-shp");
    const planArea = (page: Page) => page.locator("scalable-house-plan .plan-area").first();
    const layer = (page: Page) => page.locator("electricity-layer-shp");
    const labels = (page: Page) => layer(page).locator(".power");
    /** A row's share line in pixels: its length, and those of the part in colour and of the whole in grey. */
    const shareLine = (target: Locator) => target.locator(".share-line").evaluate((line) => {
        const [length, part, whole] = [line, line.querySelector(".share:not(.neutral)"), line.querySelector(".neutral")].map((el) => el?.getBoundingClientRect().width);
        return { length, part, whole };
    });
    const detail = (page: Page) => page.locator("scalable-house-plan-detail");
    const panel = (page: Page) => page.locator("electricity-panel-shp");
    const panelTitle = (page: Page) => panel(page).locator(".room-name");
    /** Home Assistant keeps its sidebar docked for a moment after a resize, which narrows the panel. */
    const resize = async (page: Page, width: 1280 | 390) => {
        await page.setViewportSize({ width, height: 844 });
        await expect.poll(async () => (await panel(page).boundingBox())!.width).toBe(width === 390 ? 390 : 380);
    };
    const electricityOpen = (page: Page) => page.evaluate(() => (window as any).__shp.el._electricityView as boolean);
    const serviceCalls = (page: Page) => page.evaluate(() => (window as any).__shp.calls.map((call: any) => call.args));
    const historyView = (page: Page) => page.evaluate(() => window.history.state?.view);
    const returnTimerRuns = (page: Page) => page.evaluate(() => (window as any).__shp.el._returnTimer !== undefined);
    const urlQuery = (page: Page) => page.evaluate(() => window.location.search);

    type FakeHelman = "older" | "failing" | "empty" | "tree";

    async function installHelman(page: Page, helman: FakeHelman, tree = TREE): Promise<void> {
        await page.evaluate(({ helman, tree, light }) => {
            const entityIds = (devices: any[]): string[] => devices.flatMap((item) => [...item.entityIds, ...entityIds(item.children)]);
            const lookups: Record<string, () => Promise<unknown>> = {
                failing: async () => { throw new Error("not ready"); },
                empty: async () => ({ housePower: null, devices: [] }),
                tree: async () => tree,
            };
            customElements.define("helman-entity-detail", class extends HTMLElement {
                static entityIds = async () => new Set([light, ...entityIds(tree.devices)]);
                static entityIdsByArea = async () => new Map();
                static electricityTree = lookups[helman];
            });
        }, { helman, tree, light: LIGHT });
    }

    /** Open the plan with a fake Helman; without `helman` it is not installed. */
    async function setupElectricity(
        page: Page,
        { helman = "tree", tree, options, rooms = ROOMS }:
            { helman?: "missing" | FakeHelman; tree?: typeof TREE; options?: object; rooms?: object[] } = {},
    ): Promise<void> {
        // Helman's real bundle registers the same tag
        await page.route("**/helman_frontend/**", (route) => route.abort());
        await setupPlan(page, { rooms, electricity_view: options });
        // Minutes of the faked clock pass at once: the real answer to Home Assistant's ping would come
        // too late, and it would reconnect and replace the card.
        await page.evaluate(() => {
            (document.querySelector("home-assistant") as any).hass.connection.ping = async () => {};
        });
        await push(page, STATES);
        if (helman !== "missing") await installHelman(page, helman, tree);
        await idle(page);
    }

    async function setConfig(page: Page, electricityView: object): Promise<void> {
        await page.evaluate((electricity_view) => {
            const el = (window as any).__shp.el;
            el.setConfig({ ...el.config, electricity_view });
        }, electricityView);
        await settle(page);
    }

    /** Switches to the view; a tap in the open one would leave it. */
    async function select(page: Page, view: "plan" | "electricity"): Promise<void> {
        if (await electricityOpen(page) === (view === "electricity")) return;
        await toggle(page).locator(`.${view}`).click();
        await settle(page);
    }

    /** The middle of a room's polygon in the electricity view, clear of the switch. */
    async function roomCenter(page: Page, index: number): Promise<[number, number]> {
        const box = (await layer(page).locator(".room").nth(index).boundingBox())!;
        return [box.x + box.width / 2, box.y + box.height / 2];
    }

    async function tapRoom(page: Page, index: number): Promise<void> {
        await page.mouse.click(...await roomCenter(page, index));
        await settle(page);
    }

    async function tap(page: Page, target: Locator): Promise<void> {
        await target.click();
        await settle(page);
    }

    async function hold(page: Page, x: number, y: number): Promise<void> {
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.clock.runFor(1_000);
        await page.mouse.up();
        await settle(page);
    }

    async function setCardWidth(page: Page, width: number): Promise<void> {
        await page.locator("scalable-house-plan").first().evaluate((el: HTMLElement, width) => { el.style.width = `${width}px`; }, width);
    }

    /** Marks the plan's own history entry, to see whether the card left all of its own. */
    async function markPlanEntry(page: Page): Promise<void> {
        await page.evaluate(() => window.history.replaceState({ plan: true }, ""));
    }

    async function expectPlanEntry(page: Page): Promise<void> {
        await expect.poll(() => page.evaluate(() => window.history.state?.plan)).toBe(true);
    }

    /** What Home Assistant does when it opens a dialog; the browser's back button closes it. */
    async function openDialogEntry(page: Page): Promise<void> {
        await page.evaluate(() => {
            window.history.replaceState({ ...window.history.state, opensDialog: true }, "");
            window.history.pushState({ dialog: "ha-more-info-dialog" }, "");
        });
    }

    /** The browser's back button, or a jump over several entries. */
    async function goBack(page: Page, entries = 1): Promise<void> {
        await page.evaluate(async (entries) => {
            const popped = new Promise((resolve) => window.addEventListener("popstate", resolve, { once: true }));
            window.history.go(-entries);
            await popped;
        }, entries);
        await settle(page);
    }

    for (const helman of ["missing", "older", "failing", "empty"] as const) {
        test(`no switch with Helman ${helman}`, async ({ page }) => {
            await setupElectricity(page, { helman });
            await expect(toggle(page)).toHaveCount(0);
            await openDetail(page);
            await expect(detail(page).locator(".header")).toBeVisible();
            await expect(toggle(page)).toHaveCount(0);
        });
    }

    test("position: hidden removes both switches and closes the view", async ({ page }) => {
        await setupElectricity(page, { options: { position: "hidden" } });
        await expect(toggle(page)).toHaveCount(0);
        await openDetail(page);
        await expect(toggle(page)).toHaveCount(0);
        await closeDetail(page);

        await setConfig(page, {});
        await select(page, "electricity");
        await tapRoom(page, 0);
        await expect(panel(page)).toHaveCount(1);
        await setConfig(page, { position: "hidden" });
        await expect(layer(page)).toHaveCount(0);
        await expect(panel(page)).toHaveCount(0);
        expect(await returnTimerRuns(page)).toBe(false);

        // Brought back by an option left empty, the view opens with the house
        await setConfig(page, { position: null, limits: null });
        await select(page, "electricity");
        await expect(layer(page)).toHaveCount(1);
        await expect(panel(page).locator(".close")).toHaveCount(0);
    });

    test("the switch sits in every corner with its offsets, and shows the house's power", async ({ page }) => {
        await setupElectricity(page);
        await expect(toggle(page)).toHaveText("1.6 kW");
        const distances = async () => {
            const [box, card] = [(await toggle(page).boundingBox())!, (await planArea(page).boundingBox())!];
            return {
                left: (box.x - card.x) / card.width * 100,
                right: (card.x + card.width - box.x - box.width) / card.width * 100,
                top: (box.y - card.y) / card.height * 100,
                bottom: (card.y + card.height - box.y - box.height) / card.height * 100,
            };
        };
        const defaults = await distances();
        expect(defaults.right).toBeCloseTo(2, 0);
        expect(defaults.bottom).toBeCloseTo(3, 0);

        // Beside the panel it is in the corner of the plan
        await select(page, "electricity");
        for (const vertical of ["top", "bottom"] as const) {
            for (const horizontal of ["left", "right"] as const) {
                // Percent, and pixels of the picture of 1360 × 849
                for (const [offset_x, offset_y, x, y] of [["10%", "20%", 10, 20], [272, 84.9, 20, 10]] as const) {
                    await setConfig(page, { position: `${vertical}_${horizontal}`, offset_x, offset_y });
                    const corner = await distances();
                    expect(corner[horizontal]).toBeCloseTo(x, 0);
                    expect(corner[vertical]).toBeCloseTo(y, 0);
                }
            }
        }
    });

    test("a tap on either half changes the view, on the plan and in a room", async ({ page }) => {
        await setupElectricity(page);
        const button = toggle(page).locator("button");
        for (const half of [".plan", ".electricity"]) {
            await expect(button).toHaveAttribute("aria-label", "Pohled na elektřinu");
            await expect(button.locator(".lit")).toHaveClass(/plan/);
            await tap(page, toggle(page).locator(half));
            await expect(layer(page)).toHaveCount(1);
            await expect(button).toHaveAttribute("aria-label", "Běžný půdorys");
            await expect(button.locator(".lit")).toHaveClass(/electricity/);
            await tap(page, toggle(page).locator(half));
            await expect(layer(page)).toHaveCount(0);

            await openDetail(page);
            await tap(page, toggle(page).locator(half));
            await expect(panelTitle(page)).toHaveText(livingRoom.name);
            await tap(page, toggle(page).locator(half));
            await expect(layer(page)).toHaveCount(0);
        }
    });

    test("show_power: false hides the watts on the plan, not in a room", async ({ page }) => {
        await setupElectricity(page, { options: { show_power: false } });
        for (const view of ["plan", "electricity"] as const) {
            await select(page, view);
            await expect(toggle(page).locator("ha-icon")).toHaveCount(2);
            await expect(toggle(page)).toHaveText("");
        }
        await select(page, "plan");
        await openDetail(page);
        await expect(toggle(page)).toHaveText("≈ 139 W");
    });

    test("the plan: colours, labels and dashboard rooms", async ({ page }) => {
        await setupElectricity(page);
        const rooms = page.locator("scalable-house-plan-overview scalable-house-plan-room");
        await expect(rooms).toHaveCount(3);
        await expect(layer(page)).toHaveCount(0);

        await select(page, "electricity");
        // The normal elements are gone, the dashboard room stays with its element
        await expect(rooms).toHaveCount(1);
        await expect(rooms.locator("state-icon-shp")).toHaveCount(1);
        await expect(layer(page).locator(".room")).toHaveCount(2);
        await expect(labels(page)).toHaveText(["≈ 139 W"]);
        await expect(labels(page).locator("ha-icon")).toHaveJSProperty("icon", "mdi:television");
        await expect(layer(page).locator(".room").first()).toHaveAttribute("fill", "#ffc83d");
        await expect(toggle(page)).toHaveText("1.6 kW");

        await select(page, "plan");
        await expect(rooms).toHaveCount(3);
        await expect(rooms.first().locator("state-icon-shp")).toHaveCount(1);
        await expect(layer(page)).toHaveCount(0);
        await expect(panel(page)).toHaveCount(0);
    });

    test("the panel shows the house: rooms by power with their shares, then the shared power", async ({ page }) => {
        await setupElectricity(page);
        await select(page, "electricity");
        await expect(panelTitle(page)).toHaveText("Celý dům");
        await expect(panel(page).locator(".total")).toHaveText("1.6 kW");
        const rooms = panel(page).locator(".row.room");
        expect(await rooms.evaluateAll((rows) => rows.map((row) => (row as HTMLElement).dataset.roomIndex))).toEqual(["2", "0"]);
        await expect(rooms.first()).toContainText("700 W");
        await expect(rooms.first().locator("ha-icon")).toHaveJSProperty("icon", "mdi:power-plug");
        const share = await shareLine(rooms.first());
        expect(share).toMatchObject({ length: 72, whole: undefined });
        expect(share.part).toBeCloseTo(700 / 1649 * 72, 1);

        const shared = panel(page).locator(".row.shared");
        await expect(shared).toContainText("18 W");
        await expect(shared.locator(".count")).toHaveText("1");
        // Less than 3% is a dot
        expect(await shareLine(shared)).toEqual({ length: 72, part: 2, whole: undefined });

        // Last also when it uses more than the largest room
        await push(page, { "sensor.shp_pump": power(900) });
        await idle(page);
        await expect(shared).toContainText("900 W");
        expect(await panel(page).locator(".list .row").evaluateAll((rows) => rows.map((row) => (row as HTMLElement).dataset.roomIndex ?? row.className)))
            .toEqual(["2", "0", "row shared using"]);

        // Without the house's reading there is no share
        await push(page, { "sensor.shp_house": { state: "unavailable" } });
        await idle(page);
        await expect(panel(page).locator(".total")).toHaveCount(0);
        await expect(rooms).toHaveCount(2);
        await expect(panel(page).locator(".share-line")).toHaveCount(0);
    });

    test("an open room's title has its share of the house, from 1 W and while that is known", async ({ page }) => {
        await setupElectricity(page);
        await select(page, "electricity");
        const header = panel(page).locator(".header");
        await expect(header.locator(".whole, .share-line")).toHaveCount(0);
        await tapRoom(page, 1);
        await expect(header.locator(".total")).toHaveText("0 W");
        await expect(header.locator(".whole")).toHaveText("z 1.6 kW");
        await expect(header.locator(".share-line")).toHaveCount(0);
        await tapRoom(page, 0);
        await expect(header.locator(".total")).toHaveText("≈ 139 W");
        await expect(header.locator(".whole")).toHaveText("z 1.6 kW");
        const share = await shareLine(header);
        expect(share.length).toBe(72);
        expect(share.part).toBeCloseTo(139 / 1649 * 72, 1);
        expect((await header.boundingBox())!.height).toBe(60);

        await push(page, { "sensor.shp_house": { state: "unavailable" } });
        await idle(page);
        await expect(header.locator(".total")).toHaveText("≈ 139 W");
        await expect(panel(page).locator(".whole, .share-line")).toHaveCount(0);
    });

    test("a room's title is higher only for a name of more than two lines, which stays off the share line", async ({ page }) => {
        const names = ["Hall", "The children's playroom upstairs", "The children's playroom upstairs with a very long name that takes several lines"];
        await setupElectricity(page, { rooms: ROOMS.map((room, index) => ({ ...room, name: names[index] })) });
        // Without power a room has no line
        await push(page, { "sensor.shp_breaker": power(20) });
        await idle(page);
        await select(page, "electricity");
        for (const [index, name] of names.entries()) {
            await page.evaluate((index) => (window as any).__shp.el._openElectricityRoom(index), index);
            await settle(page);
            await expect(panelTitle(page)).toHaveText(name);
            await expect(panel(page).locator(".header .whole")).toHaveCount(1);
            const [header, title, line] = await Promise.all([".header", ".room-name", ".header .share-line"]
                .map(async (part) => (await panel(page).locator(part).boundingBox())!));
            if (index < 2) expect(header.height).toBe(60);
            else expect(header.height).toBeGreaterThan(60);
            expect(title.y + title.height).toBeLessThan(line.y);
        }
    });

    test.describe("the house mode", () => {
        const MODES = [
            { id: "normal", option: "0", name: "Normal", icon: "mdi:home", color: "rgb(168, 85, 247)" },
            { id: "night", option: "1", name: "Night", icon: "mdi:weather-night", color: "rgb(1, 2, 3)" },
        ];
        const button = (page: Page) => panel(page).locator(".house-mode");
        const items = (page: Page) => panel(page).locator("ha-dropdown-item");

        async function openHouse(page: Page, houseModes: object[] = MODES, state = "1"): Promise<void> {
            await setupElectricity(page, { tree: { ...TREE, houseModeEntityId: "select.shp_mode", houseModes } });
            await push(page, { "select.shp_mode": { state } });
            await idle(page);
            await select(page, "electricity");
        }

        async function pick(page: Page, name: string): Promise<void> {
            await tap(page, button(page));
            // The menu opens with an animation
            await page.clock.runFor(1_000);
            await tap(page, items(page).filter({ hasText: name }));
            await page.clock.runFor(1_000);
        }

        test("a pick in the menu switches it once, and the button follows the entity", async ({ page }) => {
            await openHouse(page);
            await expect(button(page)).toHaveText("Night");
            await expect(button(page)).toHaveAttribute("title", "Režim domu");
            await expect(button(page).locator("ha-icon").first()).toHaveJSProperty("icon", "mdi:weather-night");
            await expect(button(page).locator("ha-icon").first()).toHaveCSS("color", "rgb(1, 2, 3)");
            await expect(items(page)).toHaveText(["Normal", "Night"]);
            await expect(items(page).nth(0).locator("ha-icon")).toHaveCSS("color", "rgb(168, 85, 247)");

            await pick(page, "Night");
            expect(await serviceCalls(page)).toEqual([]);
            await pick(page, "Normal");
            expect(await serviceCalls(page)).toEqual([["select", "select_option", { entity_id: "select.shp_mode", option: "0" }]]);
            await expect(button(page)).toHaveText("Night");
            // Published at once after a call from the card
            await push(page, { "select.shp_mode": { state: "0" } });
            await settle(page);
            await expect(button(page)).toHaveText("Normal");
        });

        test("modes of an older Helman have only names", async ({ page }) => {
            await openHouse(page, MODES.map(({ id, option, name }) => ({ id, option, name })));
            await expect(button(page)).toHaveText("Night");
            await expect(button(page).locator("ha-icon")).toHaveCount(1);
            await expect(items(page)).toHaveText(["Normal", "Night"]);
            await expect(items(page).locator("ha-icon")).toHaveCount(0);
        });

        test("no button in a room, nor while the mode is not known", async ({ page }) => {
            await openHouse(page);
            await tapRoom(page, 0);
            await expect(button(page)).toHaveCount(0);
            await tap(page, panel(page).locator(".close"));
            await expect(button(page)).toHaveCount(1);
            await push(page, { "select.shp_mode": { state: "unavailable" } });
            await idle(page);
            await expect(panelTitle(page)).toHaveText("Celý dům");
            await expect(button(page)).toHaveCount(0);
        });

        test("no button with one mode only", async ({ page }) => {
            await openHouse(page, MODES.slice(1));
            await expect(panelTitle(page)).toHaveText("Celý dům");
            await expect(button(page)).toHaveCount(0);
        });

        test("a long name is cut, the title and the watts are whole", async ({ page }) => {
            await openHouse(page, [MODES[0], { ...MODES[1], name: "Everybody is away for a long summer holiday" }]);
            for (const width of [1280, 390] as const) {
                await resize(page, width);
                const isCut = (target: Locator) => target.evaluate((el) => el.scrollWidth > el.clientWidth);
                expect(await isCut(button(page).locator("span"))).toBe(true);
                expect(await isCut(panel(page))).toBe(false);
                const [header, title, mode, total] = await Promise.all([".header", ".room-name", ".house-mode", ".total"]
                    .map(async (part) => (await panel(page).locator(part).boundingBox())!));
                expect(header.height).toBe(60);
                expect(title.height).toBeLessThan(30);
                expect(title.x + title.width).toBeLessThanOrEqual(mode.x);
                expect(mode.x + mode.width).toBeLessThanOrEqual(total.x);
                expect(total.x + total.width).toBeLessThanOrEqual(header.x + header.width);
            }
        });
    });

    test("the power shared between rooms opens and closes like a room, with nothing marked on the plan", async ({ page }) => {
        await setupElectricity(page);
        await markPlanEntry(page);
        await select(page, "electricity");
        const shared = panel(page).locator(".row.shared");
        const highlight = page.locator("electricity-highlight-shp");
        const expectShared = () => expect(panelTitle(page)).toHaveText("Společné pro více místností");
        const expectHouse = async () => {
            await expect(panelTitle(page)).toHaveText("Celý dům");
            await expect(highlight).toHaveCount(0);
            await expectPlanEntry(page);
        };

        await tap(page, shared);
        await expectShared();
        await expect(panel(page).locator(".header .total")).toHaveText("18 W");
        await expect(panel(page).locator(".header .whole")).toHaveText("z 1.6 kW");
        await expect(panel(page).locator(".header .share-line")).toHaveCount(1);
        await expect(highlight.locator(".open-room, .room, .marker, .line")).toHaveCount(0);
        expect(await historyView(page)).toBe("electricity-room");
        // It has no box, so it has no way, only its rooms, and none of them is muted
        const devices = panel(page).locator(".tree .device");
        await expect(devices).toHaveCount(1);
        await expect(devices).toContainText("pump");
        await tap(page, devices);
        await expect(highlight.locator(".room")).toHaveCount(2);
        await expect(highlight.locator(".line, .muted, .open-room")).toHaveCount(0);

        // A tap on a room in the plan opens that, Back returns to the shared place, and the cross to the house from both
        await tapRoom(page, 0);
        await expect(panelTitle(page)).toHaveText(livingRoom.name);
        await expect(highlight.locator(".open-room")).toHaveCount(1);
        await goBack(page);
        await expectShared();
        await expect(devices).toHaveClass(/selected/);
        await tapRoom(page, 0);
        await tap(page, panel(page).locator(".close"));
        await expectHouse();

        await tap(page, shared);
        await goBack(page);
        await expectHouse();

        await tap(page, shared);
        await page.clock.runFor(2.1 * 60_000);
        expect(await electricityOpen(page)).toBe(false);
        await expectPlanEntry(page);
        expect(await serviceCalls(page)).toEqual([]);
    });

    test("a device names two of its rooms and the number of the others, in the shared place and in its box", async ({ page }) => {
        const areaIds = [AREA_A, AREA_B, AREA_C, "shp_area_d"];
        await setupElectricity(page, { tree: {
            ...TREE,
            boxes: [{ id: "main", displayName: "Main box", areaId: AREA_C, fedBy: "grid_line", backedUp: false }],
            devices: [device("pump", areaIds, { boxId: "main" })],
        } });
        await select(page, "electricity");
        await tap(page, panel(page).locator(".row.shared"));
        await expect(panel(page).locator(".tree .device .note")).toHaveText(`${AREA_A}, ${AREA_B} a další (2)`);
        await tap(page, panel(page).locator(".close"));
        await tap(page, panel(page).locator(".boxes .row.box"));
        await expect(panel(page).locator(".boxes .device .note")).toHaveText(`${AREA_A}, ${AREA_B} a další (2)`);
    });

    test("a tap opens a room in the panel; the same tap and the cross return to the house from all opened rooms at once", async ({ page }) => {
        await setupElectricity(page);
        await markPlanEntry(page);
        await select(page, "electricity");
        const outline = page.locator("electricity-highlight-shp .open-room");
        const closings = [() => tapRoom(page, 0), () => tap(page, panel(page).locator(".close"))];
        for (const close of closings) {
            await tapRoom(page, 1);
            await tapRoom(page, 0);
            await expect(panelTitle(page)).toHaveText(livingRoom.name);
            await expect(outline).toHaveAttribute("data-room-index", "0");
            await expect(detail(page)).toHaveCount(0);
            expect(await historyView(page)).toBe("electricity-room");
            await close();
            await expect(panelTitle(page)).toHaveText("Celý dům");
            await expect(outline).toHaveCount(0);
            await expectPlanEntry(page);
        }
        await tap(page, panel(page).locator(".row.room[data-room-index='0']"));
        await expect(panelTitle(page)).toHaveText(livingRoom.name);
        await goBack(page);
        await expect(panelTitle(page)).toHaveText("Celý dům");
        await expectPlanEntry(page);
    });

    test("Back goes through the rooms opened in the panel to the house, with the selected device where it is listed", async ({ page }) => {
        await setupElectricity(page);
        await markPlanEntry(page);
        await select(page, "electricity");
        const openRooms = async () => {
            await tapRoom(page, 0);
            await tap(page, panel(page).locator(".device[data-device-id=tv] .select"));
            await tapRoom(page, 1);
            await tapRoom(page, 0);
            await tap(page, panel(page).locator(".device[data-device-id=tv] .select"));
        };
        await openRooms();
        for (const name of ["Kids' room", livingRoom.name, "Celý dům"]) {
            await goBack(page);
            await expect(panelTitle(page)).toHaveText(name);
            await expect(panel(page).locator(".selected")).toHaveCount(0);
        }
        await expectPlanEntry(page);

        // Over two entries at once
        await openRooms();
        await goBack(page, 2);
        await expect(panelTitle(page)).toHaveText(livingRoom.name);
        await expect(panel(page).locator(".selected")).toHaveAttribute("data-device-id", "tv");
        await goBack(page);
        await expect(panelTitle(page)).toHaveText("Celý dům");
        // It is in no box
        await expect(panel(page).locator(".selected")).toHaveCount(0);
        await expectPlanEntry(page);
    });

    test("Back returns to a room left open while another view of the dashboard was shown", async ({ page }) => {
        await setupElectricity(page);
        await select(page, "electricity");
        await tapRoom(page, 0);
        await tapRoom(page, 1);
        // Home Assistant keeps the card, and shows the view again with an entry of its own
        await page.evaluate(() => window.history.pushState({ plan: true }, ""));
        await tapRoom(page, 0);
        await goBack(page);
        await expect(panelTitle(page)).toHaveText("Kids' room");
        await expectPlanEntry(page);
    });

    test("the plan keeps its size beside the panel, under it on a narrow card, and after the window is resized", async ({ page }) => {
        await page.setViewportSize({ width: 1500, height: 720 });
        await setupElectricity(page);
        /** The picture fills `space`, once the browser has told the plan its new size. */
        const expectFilled = (space: Locator) => expect(async () => {
            const [box, picture] = [(await space.boundingBox())!, (await page.locator("#overview-content > img").boundingBox())!];
            for (const key of ["x", "y", "width", "height"] as const) expect(picture[key]).toBeCloseTo(box[key], 0);
        }).toPass({ timeout: 5_000 });
        const boxes = async () => {
            await expectFilled(planArea(page));
            const [card, plan, side] = await Promise.all([page.locator("scalable-house-plan").first(), planArea(page), panel(page)]
                .map(async (l) => (await l.boundingBox())!));
            return { card, plan, side };
        };
        await select(page, "electricity");
        const wide = await boxes();
        expect(wide.side.width).toBe(380);
        expect(wide.side.height).toBe(wide.card.height);
        expect(wide.plan.width).toBeCloseTo(wide.card.width - 380, 0);

        for (const width of [800, 799]) {
            await setCardWidth(page, width);
            await settle(page);
            const { card, plan, side } = await boxes();
            expect(card.width).toBe(width);
            expect(plan.width).toBeCloseTo(width === 800 ? 420 : 799, 0);
            expect(plan.height / card.height).toBeCloseTo(width === 800 ? 1 : 0.44, 2);
            if (width === 799) {
                expect(side.y).toBeCloseTo(plan.y + plan.height, 0);
                expect(side.height).toBeCloseTo(card.height * 0.56, 0);
            }
            // Every coloured room can still be tapped
            for (const index of [0, 1]) {
                await tapRoom(page, index);
                await expect(page.locator("electricity-highlight-shp .open-room")).toHaveAttribute("data-room-index", String(index));
            }
            await goBack(page, 2);
        }

        await page.locator("scalable-house-plan").first().evaluate((el: HTMLElement) => { el.style.width = ""; });
        await page.setViewportSize({ width: 1300, height: 600 });
        await settle(page);
        expect((await boxes()).plan.width).toBeLessThan(wide.plan.width);
        await select(page, "plan");
        await expectFilled(page.locator("scalable-house-plan").first());
    });

    test("a short card is not made higher, wide or narrow", async ({ page }) => {
        await page.setViewportSize({ width: 1500, height: 720 });
        await setupElectricity(page);
        await page.locator("scalable-house-plan").first().evaluate((el: HTMLElement) => { el.style.height = "300px"; });
        await select(page, "electricity");
        for (const [width, planHeight, panelHeight] of [[1000, 300, 300], [700, 132, 168]]) {
            await setCardWidth(page, width);
            await settle(page);
            expect((await planArea(page).boundingBox())!.height).toBeCloseTo(planHeight, 0);
            expect((await panel(page).boundingBox())!.height).toBeCloseTo(panelHeight, 0);
        }
    });

    test("a card that keeps its size draws the part of the plan in a resized window", async ({ page }) => {
        await setupElectricity(page);
        await page.locator("scalable-house-plan").first().evaluate((el: HTMLElement) => { el.style.height = "2000px"; });
        await page.setViewportSize({ width: 1280, height: 700 });
        const visible = () => page.locator("#overview-viewport").evaluate((el) => parseFloat((el as HTMLElement).style.height));
        const resized = async () => {
            // The observer reports in a frame, the card waits for the end of the resizing
            await page.evaluate(() => (window as any).__shp.el.onResize());
            await page.clock.runFor(200);
            await settle(page);
            return visible();
        };
        const before = await resized();
        await page.setViewportSize({ width: 1280, height: 500 });
        expect(await resized()).toBeCloseTo(before - 200, 0);
    });

    test("on a phone the card stays as high as in the normal view", async ({ page }) => {
        await page.setViewportSize({ width: 390, height: 844 });
        await setupElectricity(page);
        const height = async (target: Locator) => (await target.boundingBox())!.height;
        const card = page.locator("scalable-house-plan").first();
        const before = await height(card);
        await select(page, "electricity");
        expect(await height(card)).toBe(before);
        expect(await height(planArea(page))).toBeCloseTo(before * 0.44, 0);
        expect(await height(panel(page))).toBeCloseTo(before * 0.56, 0);
        await select(page, "plan");
        expect(await height(card)).toBe(before);
    });

    test("a zoomed plan is whole again after switching to the view and back", async ({ page }) => {
        await setupElectricity(page);
        const picture = page.locator("#overview-content > img");
        const overview = await page.locator("scalable-house-plan-overview").elementHandle();
        for (const button of ["electricity", "plan"] as const) {
            const plan = (await planArea(page).boundingBox())!;
            await page.mouse.move(plan.x + 50, plan.y + 50);
            await page.keyboard.down("Control");
            await page.mouse.wheel(0, -300);
            await page.keyboard.up("Control");
            await expect.poll(async () => (await picture.boundingBox())!.width).toBeGreaterThan(plan.width * 1.5);
            await select(page, button);
            const [space, box] = [(await planArea(page).boundingBox())!, (await picture.boundingBox())!];
            for (const key of ["x", "y", "width", "height"] as const) expect(box[key]).toBeCloseTo(space[key], 0);
        }
        // The same element all the time
        expect(await overview!.evaluate((el) => el.isConnected)).toBe(true);
    });

    test("a room named \"Kids' room\" without power is hatched in its place", async ({ page }) => {
        await setupElectricity(page);
        await select(page, "electricity");

        const hatch = layer(page).locator(".hatch");
        await expect(hatch).toHaveCount(1);
        await expect(layer(page).locator(".without-power ha-icon")).toHaveJSProperty("icon", "mdi:flash-off");
        const [hatchBox, picture, label] = await Promise.all(
            [hatch, page.locator("#overview-content > img"), layer(page).locator(".without-power")].map(async (l) => (await l.boundingBox())!));
        const [scaleX, scaleY] = [picture.width / 1360, picture.height / 849];
        expect(hatchBox.x - picture.x).toBeCloseTo(600 * scaleX, 0);
        expect(hatchBox.y - picture.y).toBeCloseTo(100 * scaleY, 0);
        expect(hatchBox.width).toBeCloseTo(300 * scaleX, 0);
        expect(hatchBox.height).toBeCloseTo(300 * scaleY, 0);
        // Scaled back: the icon keeps its proportions, in the middle of the room
        expect(label.width).toBeCloseTo(label.height, 0);
        expect(label.x + label.width / 2).toBeCloseTo(hatchBox.x + hatchBox.width / 2, 0);

        // Its fill points to a pattern of the layer
        const filledBy = await hatch.evaluate((el) =>
            (el.getRootNode() as ShadowRoot).querySelector(el.getAttribute("fill")!.slice(4, -1))?.localName);
        expect(filledBy).toBe("pattern");
    });

    test("changed limits change the colours", async ({ page }) => {
        await setupElectricity(page, { options: { limits: [10, 100, 1000] } });
        await select(page, "electricity");
        const fill = () => layer(page).locator(".room").first().getAttribute("fill");
        expect(await fill()).toBe("#ff9124");
        await setConfig(page, { limits: [10, 20, 30] });
        expect(await fill()).toBe("#ff5136");
        await setConfig(page, { limits: [200, 300, 1000] });
        expect(await fill()).toBe("transparent");
        await expect(labels(page)).toHaveCount(0);
    });

    test("on a narrow card the label starts at the second limit, the colour does not", async ({ page }) => {
        await page.setViewportSize({ width: 500, height: 800 });
        await setupElectricity(page);
        await select(page, "electricity");
        await expect(layer(page).locator(".room").first()).toHaveAttribute("fill", "#ffc83d");
        await expect(labels(page)).toHaveCount(0);
        await setConfig(page, { limits: [50, 100, 1000] });
        await expect(labels(page)).toHaveText(["≈ 139 W"]);
    });

    test("the switch leads from a room to the same one in the panel, and from there to the normal plan", async ({ page }) => {
        await setupElectricity(page);
        await markPlanEntry(page);
        await openDetail(page);
        await expect(toggle(page)).toHaveText("≈ 139 W");
        await expect(detail(page).locator("state-icon-shp")).toHaveCount(1);
        await select(page, "electricity");
        await expect(detail(page)).toHaveCount(0);
        await expect(toggle(page)).toHaveCount(1);
        await expect(panelTitle(page)).toHaveText(livingRoom.name);
        await goBack(page);
        await expect(panelTitle(page)).toHaveText("Celý dům");
        await expectPlanEntry(page);

        await tapRoom(page, 0);
        await tapRoom(page, 1);
        await tapRoom(page, 0);
        await select(page, "plan");
        await expect(panel(page)).toHaveCount(0);
        await expect(detail(page)).toHaveCount(0);
        await expect(layer(page)).toHaveCount(0);
        await expectPlanEntry(page);

        // In the view again it starts with the house; without an entry of its own the card leaves the history alone
        await select(page, "electricity");
        await expect(panelTitle(page)).toHaveText("Celý dům");
        await select(page, "plan");
        await expect(layer(page)).toHaveCount(0);
        await expectPlanEntry(page);
    });

    test("a dashboard room opens its own view from the plan, and in the panel from the list", async ({ page }) => {
        await setupElectricity(page);
        await markPlanEntry(page);
        await select(page, "electricity");
        const openInPanel = () => tap(page, panel(page).locator(".row.room[data-room-index='2']"));
        await openInPanel();
        await expect(panelTitle(page)).toHaveText(garage.name);
        await expect(detail(page)).toHaveCount(0);
        await goBack(page);

        const openDashboardRoom = async () => {
            const box = (await page.locator("scalable-house-plan-overview scalable-house-plan-room .room-polygon").boundingBox())!;
            await page.mouse.click(box.x + box.width / 2, box.y + box.height / 4);
            await settle(page);
            await expect(detail(page).locator("state-icon-shp")).toHaveCount(1);
        };
        // Over the open room; Back returns to it
        await tapRoom(page, 0);
        await tap(page, panel(page).locator(".device[data-device-id=tv] .select"));
        await openDashboardRoom();
        await goBack(page);
        await expect(detail(page)).toHaveCount(0);
        await expect(panelTitle(page)).toHaveText(livingRoom.name);
        await expect(panel(page).locator(".selected")).toHaveCount(1);
        await goBack(page);

        // The lit half of its switch leads to the normal plan too, over another room in the panel and over itself
        for (const openRoom of [() => tapRoom(page, 0), openInPanel]) {
            await openRoom();
            await openDashboardRoom();
            await tap(page, toggle(page).locator(".electricity"));
            await expect(detail(page)).toHaveCount(0);
            await expect(panel(page)).toHaveCount(0);
            await expectPlanEntry(page);
            await select(page, "electricity");
            await expect(panelTitle(page)).toHaveText("Celý dům");
        }

        await tapRoom(page, 0);
        await tapRoom(page, 1);
        await openDashboardRoom();
        await select(page, "plan");
        await expect(detail(page)).toHaveCount(0);
        await expect(panel(page)).toHaveCount(0);
        await expectPlanEntry(page);
        expect(await serviceCalls(page)).toEqual([]);
    });

    test("a phone-wide room header keeps the back button, the badge and the switch inside", async ({ page }) => {
        await page.setViewportSize({ width: 360, height: 740 });
        await setupElectricity(page, { rooms: [{ ...ROOMS[0], name: "Children's bedroom upstairs" }, ...ROOMS.slice(1)] });
        await openDetail(page);
        await expect(toggle(page)).toHaveText("≈ 139 W");
        await push(page, { "sensor.shp_tv": power(1600) });
        await idle(page);
        await expect(toggle(page)).toHaveText("≈ 1.6 kW");

        const card = (await page.locator("scalable-house-plan").first().boundingBox())!;
        for (const part of [detail(page).locator(".back-button"), detail(page).locator(".entity-badge"),
            toggle(page).locator(".plan"), toggle(page).locator(".electricity")]) {
            const box = (await part.boundingBox())!;
            expect(box.x).toBeGreaterThanOrEqual(card.x);
            expect(box.x + box.width).toBeLessThanOrEqual(card.x + card.width);
        }
    });

    test("the power is computed once per published hass, and only where it is shown", async ({ page }) => {
        await setupElectricity(page);
        // Every computation, of the whole model or of one room, reads the tree's devices once
        await page.evaluate(() => {
            const shp = (window as any).__shp;
            const { devices } = shp.el._electricityTree;
            Object.defineProperty(shp.el._electricityTree, "devices", { get: () => { shp.computations++; return devices; } });
        });
        const computations = async (action: () => Promise<void>) => {
            await page.evaluate(() => { (window as any).__shp.computations = 0; });
            await action();
            return page.evaluate(() => (window as any).__shp.computations as number);
        };
        const publish = (watts: number) => async () => {
            await push(page, { "sensor.shp_tv": power(watts) });
            await idle(page);
        };
        const render = async () => {
            await page.evaluate(() => (window as any).__shp.el.requestUpdate());
            await settle(page);
        };

        // The normal plan computes nothing, a room its own power
        expect(await computations(publish(100))).toBe(0);
        expect(await computations(() => openDetail(page))).toBe(1);
        await expect(toggle(page)).toHaveText("≈ 100 W");
        expect(await computations(publish(80))).toBe(1);
        await closeDetail(page);

        expect(await computations(() => select(page, "electricity"))).toBe(1);
        expect(await computations(render)).toBe(0);
        expect(await computations(publish(60))).toBe(1);
        await expect(labels(page)).toHaveText(["≈ 60 W"]);
        expect(await computations(() => openDetail(page))).toBe(0);
        expect(await computations(publish(70))).toBe(1);
        await expect(panel(page).locator(".total")).toHaveText("≈ 70 W");

        // An open room without the switch
        await select(page, "plan");
        expect(await computations(async () => {
            await setConfig(page, { position: "hidden" });
            await openDetail(page);
            await publish(90)();
        })).toBe(0);
        await expect(detail(page)).toHaveCount(1);
    });

    test("tap and hold on a room make no service call", async ({ page }) => {
        await setupElectricity(page);
        await select(page, "electricity");
        const center = await roomCenter(page, 0);
        await hold(page, ...center);
        await expect(panelTitle(page)).toHaveText("Celý dům");
        await page.mouse.click(...center);
        await settle(page);
        await expect(panelTitle(page)).toHaveText(livingRoom.name);
        expect(await serviceCalls(page)).toEqual([]);

        // The same hold on the normal plan toggles the room's light
        await select(page, "plan");
        const room = (await page.locator("scalable-house-plan-overview .room-polygon").first().boundingBox())!;
        await hold(page, room.x + room.width / 2, room.y + room.height * 0.75);
        expect(await serviceCalls(page)).toEqual([["light", "turn_on", { entity_id: LIGHT }]]);
    });

    test("a room with detail_view opens in the panel from the electricity view only", async ({ page }) => {
        const [usualRoom, clickableRoom, dashboardRoom] = ROOMS;
        await setupElectricity(page, { rooms: [{ ...usualRoom, detail_view: DETAIL_VIEW }, clickableRoom, dashboardRoom] });
        await select(page, "electricity");
        // The second one has elements_clickable_on_overview too
        for (const [index, name] of [[0, livingRoom.name], [1, "Kids' room"]] as const) {
            await tapRoom(page, index);
            await expect(panelTitle(page)).toHaveText(name);
            expect(await historyView(page)).toBe("electricity-room");
        }
        expect(await serviceCalls(page)).toEqual([]);

        await select(page, "plan");
        expect(page.url()).not.toContain(DETAIL_VIEW);
        const room = (await page.locator("scalable-house-plan-overview .room-polygon").first().boundingBox())!;
        await page.mouse.click(room.x + room.width / 2, room.y + room.height * 0.75);
        await expect(page).toHaveURL(DETAIL_VIEW);
        await expect(detail(page)).toHaveCount(0);
    });

    test("in the card editor a room in the panel is no preview, and the switch clears that of a previewed room", async ({ page }) => {
        await page.route("**/helman_frontend/**", (route) => route.abort());
        await openTestDashboard(page);
        // Without elements, so that nothing in the preview can be switched
        await provisionTestDashboard(page, buildDashboardConfig({ ...FIXTURE_CARD, rooms: ROOMS.map((room) => ({ ...room, entities: [] })) }));
        await openTestDashboard(page);
        await installHelman(page, "tree");
        await enterDashboardEditMode(page);
        await openCardEditor(page);

        const editor = page.locator("scalable-house-plan-editor");
        const preview = page.locator("hui-dialog-edit-card scalable-house-plan");
        await editor.locator('.icon-button:has(ha-icon[icon="mdi:pencil"])').first().click();
        await expect(preview.locator(".edit-mode-badge")).toHaveCount(1);
        const [plan, side] = [preview.locator("scalable-house-plan-overview"), preview.locator("electricity-panel-shp")];
        await preview.locator("electricity-switch-shp .electricity").click();
        // The preview has no height of its own: the panel is under the plan, not over it
        const [planBox, sideBox] = [(await plan.boundingBox())!, (await side.boundingBox())!];
        expect(sideBox.y).toBeCloseTo(planBox.y + planBox.height, 0);
        expect(sideBox.height).toBeGreaterThan(planBox.height);
        await preview.locator("electricity-layer-shp .room").first().click();
        await expect(side.locator(".room-name")).toHaveText(livingRoom.name);
        expect(await editor.evaluate((el: any) => el._previewRoomIndex)).toBeNull();
        await expect(preview.locator("scalable-house-plan-detail")).toHaveCount(0);
        // The preview leaves the URL alone, also with a view in it
        expect(await urlQuery(page)).toBe("?edit=1");
        await page.evaluate(() => window.history.replaceState(window.history.state, "", "?edit=1&view=electricity"));

        // The editor's eye opens the normal detail, in a new preview with the normal plan
        await editor.evaluate((el: any) => el._applyRoomPreview(1, true));
        await expect(preview.locator("scalable-house-plan-detail .room-name")).toHaveText("Kids' room");
        await preview.locator("scalable-house-plan-detail electricity-switch-shp .electricity").click();
        await expect.poll(() => editor.evaluate((el: any) => el._previewRoomIndex)).toBeNull();
        await editor.evaluate((el: any) => { el._config = { ...el._config, max_scale: 9 }; el._configChanged(); });
        await expect(preview.locator("scalable-house-plan-detail")).toHaveCount(0);
        await expect(side).toHaveCount(0);
        expect(await urlQuery(page)).toBe("?edit=1&view=electricity");
    });

    test("in edit mode the switch in a previewed room keeps its view after the next config changes", async ({ page }) => {
        await setupElectricity(page);
        const setEditorConfig = (changes: object) => page.evaluate((changes) => {
            const el = (window as any).__shp.el;
            el.setConfig({ ...el.config, ...changes });
        }, changes).then(() => settle(page));
        await page.evaluate(() => {
            window.history.replaceState({ plan: true }, "", "?edit=1");
            window.addEventListener("scalable-house-plan-room-preview", (event) => ((window as any).__shp.previews ??= []).push((event as CustomEvent).detail));
        });
        await select(page, "electricity");
        await tapRoom(page, 0);
        // The editor's eye opens the normal detail, also over the panel
        await setEditorConfig({ _previewRoomIndex: 1 });
        await expect(detail(page).locator(".room-name")).toHaveText("Kids' room");
        const previews = () => page.evaluate(() => (window as any).__shp.previews);
        await tap(page, toggle(page).locator(".electricity"));
        expect(await previews()).toEqual([{ roomIndex: 1, showPreview: false }]);
        await setEditorConfig({ _previewRoomIndex: null });
        await expect(detail(page)).toHaveCount(0);
        await expect(panel(page)).toHaveCount(0);

        // From the normal plan it leads to the room in the panel
        await setEditorConfig({ _previewRoomIndex: 1 });
        await select(page, "electricity");
        expect(await previews()).toHaveLength(2);
        for (const changes of [{ _previewRoomIndex: null }, { max_scale: 9 }]) {
            await setEditorConfig(changes);
            await expect(detail(page)).toHaveCount(0);
            await expect(panelTitle(page)).toHaveText("Kids' room");
        }
        // A room that is gone closes
        await setEditorConfig({ rooms: ROOMS.slice(0, 1) });
        await expect(panelTitle(page)).toHaveText("Celý dům");

        // So does one with another in its place, with the device selected in it
        await tapRoom(page, 0);
        await tap(page, panel(page).locator(".device[data-device-id=tv] .select"));
        await setEditorConfig({ rooms: ROOMS });
        await expect(panel(page).locator(".selected")).toHaveCount(1);
        await setEditorConfig({ rooms: [ROOMS[1], ROOMS[0], ROOMS[2]] });
        await expect(panelTitle(page)).toHaveText("Celý dům");
        await expect(page.locator("electricity-highlight-shp")).toHaveCount(0);
        await expectPlanEntry(page);
    });

    test.describe("the view in the URL", () => {
        const showPlanAt = (page: Page, query: string) => page.evaluate((query) => window.history.replaceState({ plan: true }, "", query), query);

        test("follows the switch, Back and the automatic return, and keeps the rest of the URL and the history", async ({ page }) => {
            await setupElectricity(page);
            await showPlanAt(page, "?kiosk=1#top");
            const entries = await page.evaluate(() => window.history.length);
            await select(page, "electricity");
            expect(await urlQuery(page)).toBe("?kiosk=1&view=electricity");
            await select(page, "plan");
            expect(await urlQuery(page)).toBe("?kiosk=1");
            expect(await page.evaluate(() => [window.location.hash, window.history.length])).toEqual(["#top", entries]);
            await expectPlanEntry(page);

            // By itself and by a tap, from rooms in the panel
            for (const leave of [() => page.clock.runFor(2.1 * 60_000), () => select(page, "plan")]) {
                await select(page, "electricity");
                await tapRoom(page, 0);
                await tapRoom(page, 1);
                expect(await urlQuery(page)).toBe("?kiosk=1&view=electricity");
                await leave();
                await expectPlanEntry(page);
                await expect.poll(() => urlQuery(page)).toBe("?kiosk=1");
            }

            // Back to an entry from before the switch
            await openDetail(page);
            await select(page, "electricity");
            await goBack(page);
            await expect(panelTitle(page)).toHaveText("Celý dům");
            await expectPlanEntry(page);
            expect(await urlQuery(page)).toBe("?kiosk=1&view=electricity");
            await page.evaluate(() => window.history.pushState(null, ""));
            await select(page, "plan");
            await goBack(page);
            await expectPlanEntry(page);
            expect(await urlQuery(page)).toBe("?kiosk=1");
        });

        test("is not written to another page, nor by a card that has not opened the view", async ({ page }) => {
            await setupElectricity(page);
            await showPlanAt(page, "?view=electricity");
            await openDetail(page);
            await closeDetail(page);
            expect(await urlQuery(page)).toBe("?view=electricity");

            // The card gets the event before Home Assistant removes it
            await select(page, "electricity");
            const otherPage = await page.evaluate(() => {
                window.history.pushState(null, "", "/shp-other-page");
                (window as any).__shp.el._handlePopState();
                return window.location.search;
            });
            expect(otherPage).toBe("");
            await goBack(page);
        });

        test("opens the view when the card is shown again, and a kept view goes to the URL", async ({ page }) => {
            await setupElectricity(page);
            const showAgain = (query: string) => page.evaluate((query) => {
                const { el } = (window as any).__shp;
                const parent = el.parentNode;
                el.remove();
                window.history.replaceState({ plan: true }, "", query);
                parent.append(el);
            }, query).then(() => settle(page));
            await showAgain("?view=other");
            await expect(layer(page)).toHaveCount(0);
            expect(await urlQuery(page)).toBe("?view=other");
            await showAgain("?view=electricity");
            await expect(layer(page)).toHaveCount(1);
            await showAgain("?");
            await expect(layer(page)).toHaveCount(1);
            expect(await urlQuery(page)).toBe("?view=electricity");
            await select(page, "plan");
            await setConfig(page, { position: "hidden" });
            await showAgain("?view=electricity");
            await expect(layer(page)).toHaveCount(0);
            expect(await urlQuery(page)).toBe("?view=electricity");
        });

        test("is neither read nor changed with preview, whose end makes it match the view", async ({ page }) => {
            await setupElectricity(page);
            const setPreview = (preview: boolean) => page.evaluate((preview) => { (window as any).__shp.el.preview = preview; }, preview).then(() => settle(page));
            await showPlanAt(page, "?edit=1&view=electricity");
            await setPreview(true);
            await page.evaluate(() => {
                const { el } = (window as any).__shp;
                const parent = el.parentNode;
                el.remove();
                parent.append(el);
            });
            await settle(page);
            await expect(layer(page)).toHaveCount(0);
            await setPreview(false);
            expect(await urlQuery(page)).toBe("?edit=1");

            await setPreview(true);
            await select(page, "electricity");
            expect(await urlQuery(page)).toBe("?edit=1");
            await setPreview(false);
            expect(await urlQuery(page)).toBe("?edit=1&view=electricity");

            // Without the view the parameter is another card's
            await setConfig(page, { position: "hidden" });
            await showPlanAt(page, "?view=electricity");
            await setPreview(true);
            await setPreview(false);
            expect(await urlQuery(page)).toBe("?view=electricity");
        });

        // With Home Assistant's own states and clock: no element, so that nothing can be switched
        test("a reload opens the view with the house, and the end of the dashboard's edit mode writes it", async ({ page }) => {
            await page.route("**/helman_frontend/**", (route) => route.abort());
            await openTestDashboard(page);
            await provisionTestDashboard(page, buildDashboardConfig({ ...FIXTURE_CARD, rooms: ROOMS.map((room) => ({ ...room, entities: [] })) }));
            await openTestDashboard(page);
            // A reload loses the fake Helman; until it is installed again the card waits for the answer
            const answerHelman = async () => {
                await installHelman(page, "tree");
                await expect(toggle(page)).toHaveCount(1);
            };
            const reload = async () => {
                await page.reload();
                await page.locator("scalable-house-plan-room").first().waitFor({ state: "attached", timeout: 30_000 });
            };
            await answerHelman();
            await toggle(page).click();
            for (const isRoomOpen of [false, true]) {
                if (isRoomOpen) {
                    await layer(page).locator(".room").first().click();
                    await expect(panelTitle(page)).toHaveText(livingRoom.name);
                }
                await reload();
                await expect(toggle(page)).toHaveCount(0);
                await expect(page).toHaveURL(/\?view=electricity$/);
                // Nor does the end of preview before the answer
                await page.locator("scalable-house-plan").first().evaluate(async (el: any) => {
                    for (const preview of [true, false]) {
                        el.preview = preview;
                        await el.updateComplete;
                    }
                });
                await expect(page).toHaveURL(/\?view=electricity$/);
                await answerHelman();
                await expect(panelTitle(page)).toHaveText("Celý dům");
                await expect(page).toHaveURL(/\?view=electricity$/);
            }
            await toggle(page).click();
            await expect(layer(page)).toHaveCount(0);
            await expect.poll(() => urlQuery(page)).toBe("");
            await reload();
            await answerHelman();
            await expect(layer(page)).toHaveCount(0);

            // The same card is a preview while the dashboard is edited
            await enterDashboardEditMode(page);
            await toggle(page).locator("button").evaluate((button: HTMLElement) => button.click());
            await expect(layer(page)).toHaveCount(1);
            expect(await urlQuery(page)).toBe("?edit=1");
            await page.locator("ha-panel-lovelace").evaluate((el: any) => el.lovelace.setEditMode(false));
            await expect.poll(() => urlQuery(page)).toBe("?view=electricity");
            await expect(layer(page)).toHaveCount(1);
        });
    });

    test.describe("a room and its distribution boxes", () => {
        const breaker = (id: string, areaIds: string[], overrides: Record<string, unknown>) =>
            device(id, areaIds, { switchEntityId: `switch.shp_${id}`, entityIds: [`switch.shp_${id}`, `sensor.shp_${id}`], isBreaker: true, ...overrides });
        const [main, sub] = [{ boxId: "main" }, { boxId: "sub" }];
        const shared = (id: string) =>
            device(id, [AREA_A], { ...sub, switchEntityId: "switch.shp_shared", entityIds: ["switch.shp_shared", `sensor.shp_${id}`] });
        const ROOM_TREE = {
            ...TREE,
            boxes: [
                { id: "main", displayName: "Main box", areaId: AREA_C, fedBy: "grid_line", backedUp: false },
                { id: "sub", displayName: "Sub box", areaId: AREA_B, fedBy: "main", backedUp: true },
            ],
            devices: [
                breaker("lights", [AREA_A, AREA_B], { ...main, roomCircuit: ["lights"], children: [
                    device("lamp", [AREA_A], { ...main, switchEntityId: "light.shp_lamp", entityIds: ["light.shp_lamp", "sensor.shp_lamp"] }),
                    device("kids_lamp", [AREA_B], main),
                ] }),
                breaker("sockets", [AREA_A], { ...sub, roomCircuit: ["sockets"], children: [
                    shared("first"), shared("second"),
                    device("gate", [AREA_A], { ...sub, coverEntityId: "cover.shp_gate", entityIds: ["cover.shp_gate", "sensor.shp_gate"] }),
                ] }),
                breaker("washer", [AREA_C], main),
            ],
        };
        const PLACED_ROOMS = [
            { ...ROOMS[0], entities: [
                { entity: "light.shp_lamp", plan: { left: 50, top: 50 } },
                { entity: "switch.shp_shared", plan: { left: 150, top: 150 } },
                { entity: "binary_sensor.shp_gate", plan: { right: 50, bottom: 50, element: { type: "custom:door-window-shp", width: 40, control_entity: "cover.shp_gate" } } },
            ] },
            ...ROOMS.slice(1),
        ];
        const ROOM_STATES: StatePatch = {
            "switch.shp_lights": { state: "on" }, "sensor.shp_lights": power(40), "light.shp_lamp": { state: "on" }, "sensor.shp_lamp": power(27),
            "sensor.shp_kids_lamp": power(8), "switch.shp_sockets": { state: "on" }, "sensor.shp_sockets": power(30),
            "switch.shp_shared": { state: "on" }, "sensor.shp_first": power(20), "sensor.shp_second": power(10),
            "cover.shp_gate": { state: "closed" }, "sensor.shp_gate": power(0), "binary_sensor.shp_gate": { state: "off", attributes: { device_class: "door" } },
            "switch.shp_washer": { state: "on" }, "sensor.shp_washer": power(0),
        };

        const row = (page: Page, id: string) => panel(page).locator(`.tree .row[data-device-id=${id}]`);
        const boxRow = (page: Page, list: "tree" | "boxes", id: string) => panel(page).locator(`.${list} .row[data-box-id=${id}]`);
        const selected = (page: Page) => panel(page).locator(".selected");
        const way = (page: Page) => page.locator("electricity-highlight-shp");
        const lines = (page: Page) => way(page).locator(".line");
        const pulses = (page: Page) => way(page).locator(".pulses");
        const boxMarkers = (page: Page) => way(page).locator(".marker.box");
        const icon = (page: Page) => way(page).locator(".marker.selected-device");
        const markedRooms = (page: Page) => way(page).locator(".room").evaluateAll((items) => items.map((item) => (item as SVGElement).dataset.roomIndex));
        const deviceIds = (rows: Locator) => rows.evaluateAll((items) => items.map((item) => (item as HTMLElement).dataset.deviceId));

        async function openPlan(page: Page): Promise<void> {
            await setupElectricity(page, { tree: ROOM_TREE, rooms: PLACED_ROOMS });
            await push(page, ROOM_STATES);
            await idle(page);
            await select(page, "electricity");
        }

        async function openRoom(page: Page): Promise<void> {
            await openPlan(page);
            await tapRoom(page, 0);
            await expect(panelTitle(page)).toHaveText(livingRoom.name);
        }

        async function expectSelected(page: Page, target: Locator): Promise<void> {
            await expect(selected(page)).toHaveCount(1);
            await expect(target).toHaveClass(/selected/);
        }

        /** The middle of something on the plan, in the picture's pixels. */
        async function placeOf(page: Page, target: Locator): Promise<[number, number]> {
            const [box, picture] = [(await target.boundingBox())!, (await page.locator("#overview-content > img").boundingBox())!];
            return [(box.x + box.width / 2 - picture.x) / picture.width * 1360, (box.y + box.height / 2 - picture.y) / picture.height * 849];
        }

        async function expectPlace(page: Page, target: Locator, [x, y]: [number, number]): Promise<void> {
            const place = await placeOf(page, target);
            expect(Math.abs(place[0] - x)).toBeLessThan(2);
            expect(Math.abs(place[1] - y)).toBeLessThan(2);
        }

        test("every selected row shows its way on the plan at once", async ({ page }) => {
            await openRoom(page);
            expect(await deviceIds(panel(page).locator(".row.device"))).toEqual(["lights", "lamp", "sockets", "first", "second", "gate"]);
            await expect(lines(page)).toHaveCount(0);

            // From its box in the garage to its element
            await tap(page, row(page, "lamp"));
            await expectSelected(page, row(page, "lamp"));
            expect(await deviceIds(panel(page).locator(".device.on-way"))).toEqual(["lights", "lamp"]);
            await expect(boxRow(page, "tree", "main")).toHaveClass(/on-way/);
            expect(await markedRooms(page)).toEqual(["0"]);
            await expect(boxMarkers(page)).toHaveCount(1);
            await expect(lines(page)).toHaveCount(1);
            await expect(pulses(page)).toHaveCount(1);
            await expectPlace(page, icon(page), [170, 170]);

            // Another device, through the second box
            await tap(page, row(page, "second"));
            await expectSelected(page, row(page, "second"));
            await expect(boxMarkers(page)).toHaveCount(2);
            await expect(lines(page)).toHaveCount(2);
            await expectPlace(page, icon(page), [270, 270]);

            // A closed gate uses nothing, so the lines are still; its place is that of the element it controls
            await tap(page, row(page, "gate"));
            await expect(lines(page)).toHaveCount(2);
            await expect(pulses(page)).toHaveCount(0);
            await expectPlace(page, icon(page), [430, 330]);
            await expect(row(page, "gate")).toContainText("0 W");

            await tap(page, row(page, "lights"));
            expect(await markedRooms(page)).toEqual(["0", "1"]);
            await expect(lines(page)).toHaveCount(2);
            await expect(icon(page)).toHaveCount(0);

            // The box: its devices are in every room, and it feeds the other box
            await tap(page, boxRow(page, "tree", "main"));
            await expectSelected(page, boxRow(page, "tree", "main"));
            expect(await markedRooms(page)).toEqual(["0", "1", "2"]);
            await expect(boxMarkers(page)).toHaveCount(2);
            await expect(lines(page)).toHaveCount(3);
            await expect(panelTitle(page)).toHaveText(livingRoom.name);

            // The second tap unselects
            await tap(page, boxRow(page, "tree", "main"));
            await expect(selected(page)).toHaveCount(0);
            await expect(way(page).locator(".room, .marker, .line")).toHaveCount(0);
            expect(await serviceCalls(page)).toEqual([]);
        });

        test("beside a way the other rooms are faint, and those on it have no label", async ({ page }) => {
            await openPlan(page);
            await push(page, { "sensor.shp_sockets": power(700), "sensor.shp_kids_lamp": power(80) });
            await idle(page);
            const opacity = () => layer(page).locator(".room").first().evaluate((el) => Number(getComputedStyle(el).fillOpacity));
            await expect(labels(page)).toHaveCount(2);
            expect(await opacity()).toBeCloseTo(0.6);
            await tapRoom(page, 0);
            await tap(page, row(page, "lamp"));
            await expect(labels(page)).toHaveText(["80 W"]);
            await expect(layer(page).locator(".label.faint")).toHaveCount(1);
            expect(await opacity()).toBeCloseTo(0.2);
            // Its box is in the other room
            await tap(page, row(page, "first"));
            await expect(labels(page)).toHaveCount(0);
        });

        test("the pulses are faster with more power, and still with reduced motion", async ({ page }) => {
            await openRoom(page);
            await tap(page, row(page, "lamp"));
            const seconds = () => pulses(page).evaluate((el) => parseFloat(getComputedStyle(el).animationDuration));
            const slow = await seconds();
            await push(page, { "sensor.shp_lamp": power(400) });
            await idle(page);
            expect(await seconds()).toBeLessThan(slow);
            await page.emulateMedia({ reducedMotion: "reduce" });
            await expect(pulses(page)).toBeHidden();
            await expect(lines(page).locator(".beam")).toBeVisible();
        });

        test("a device of another room is selected from this one, which stays open", async ({ page }) => {
            await openRoom(page);
            await tap(page, panel(page).locator(".row.more"));
            await tap(page, row(page, "kids_lamp"));
            await expectSelected(page, row(page, "kids_lamp"));
            expect(await markedRooms(page)).toEqual(["1"]);
            // In the place of the room's label, which has a box too
            await expectPlace(page, icon(page), [750, 250]);
            await expect(panelTitle(page)).toHaveText(livingRoom.name);

            // Folded, the row takes the selection with it, but not that of another row
            await tap(page, panel(page).locator(".row.more"));
            await expect(row(page, "kids_lamp")).toHaveCount(0);
            await expect(way(page).locator(".room, .marker, .line")).toHaveCount(0);
            await tap(page, panel(page).locator(".row.more"));
            await tap(page, row(page, "lamp"));
            await tap(page, panel(page).locator(".row.more"));
            await expectSelected(page, row(page, "lamp"));
        });

        test("a box lists its devices while it or one of them is selected, marked only in that list", async ({ page }) => {
            await openPlan(page);
            await push(page, { "sensor.shp_sockets": power(34) });
            await idle(page);
            const listed = panel(page).locator(".boxes .row.device");
            await expect(boxRow(page, "boxes", "sub")).toContainText("Main box");
            await tap(page, boxRow(page, "boxes", "main"));
            expect(await deviceIds(listed)).toEqual(["lights", "washer"]);
            await tap(page, boxRow(page, "boxes", "sub"));
            expect(await deviceIds(listed)).toEqual(["sockets"]);
            const sockets = panel(page).locator(".boxes .row[data-device-id=sockets]");
            await tap(page, sockets);
            await expectSelected(page, sockets);
            expect(await deviceIds(listed)).toEqual(["sockets", "first", "second", "gate"]);
            // The rest is a part of the box too, with the room it counts in
            const otherThings = panel(page).locator(".boxes .other-things");
            await expect(otherThings).toHaveClass(/using/);
            await expect(otherThings).toContainText("4 W");
            await expect(otherThings.locator(".note")).toHaveText(AREA_A);
            await tap(page, sockets);
            await expectSelected(page, boxRow(page, "boxes", "sub"));
            expect(await deviceIds(listed)).toEqual(["sockets"]);
            await tap(page, boxRow(page, "boxes", "sub"));
            await expect(listed).toHaveCount(0);
            await expect(selected(page)).toHaveCount(0);

            // The garage has the washer in its tree, and in the box that is there
            await page.evaluate(() => (window as any).__shp.el._openElectricityRoom(2));
            await settle(page);
            await tap(page, boxRow(page, "boxes", "main"));
            await tap(page, panel(page).locator(".boxes .row[data-device-id=washer]"));
            await expectSelected(page, panel(page).locator(".boxes .row[data-device-id=washer]"));
            await tap(page, row(page, "washer"));
            await expectSelected(page, row(page, "washer"));
            await expect(listed).toHaveCount(0);
            expect(await serviceCalls(page)).toEqual([]);
        });

        test("a breaker in a box opens, and each second tap goes one level up", async ({ page }) => {
            await openPlan(page);
            const listed = panel(page).locator(".boxes .row.device");
            const inBoxes = (id: string) => panel(page).locator(`.boxes .row[data-device-id=${id}]`);
            await tap(page, boxRow(page, "boxes", "main"));
            await tap(page, inBoxes("lights"));
            await expectSelected(page, inBoxes("lights"));
            expect(await deviceIds(listed)).toEqual(["lights", "lamp", "kids_lamp", "washer"]);
            // They are a part of the box, although they count in no room
            const otherThings = panel(page).locator(".boxes .other-things");
            await expect(otherThings).toHaveClass(/using/);
            await expect(otherThings).toContainText("5 W");
            await expect(otherThings.locator(".note")).toHaveCount(0);

            await tap(page, inBoxes("lamp"));
            await expectSelected(page, inBoxes("lamp"));
            expect(await deviceIds(listed)).toEqual(["lights", "lamp", "kids_lamp", "washer"]);
            expect(await deviceIds(panel(page).locator(".boxes .device.on-way"))).toEqual(["lights", "lamp"]);
            await expect(boxRow(page, "boxes", "main")).toHaveClass(/on-way/);
            await expect(panel(page).locator(".boxes .line.branch.way")).toHaveCount(1);
            await expectPlace(page, icon(page), [170, 170]);

            await tap(page, inBoxes("lamp"));
            await expectSelected(page, inBoxes("lights"));
            await tap(page, inBoxes("lights"));
            await expectSelected(page, boxRow(page, "boxes", "main"));
            expect(await deviceIds(listed)).toEqual(["lights", "washer"]);
            await tap(page, boxRow(page, "boxes", "main"));
            await expect(selected(page)).toHaveCount(0);
            await expect(listed).toHaveCount(0);
            expect(await serviceCalls(page)).toEqual([]);
        });

        test("a breaker opened at the lower edge shows its rows, its own row stays below the title", async ({ page }) => {
            const under = (id: string, count: number) => breaker(id, [AREA_C], {
                ...main, children: Array.from({ length: count }, (_, index) => device(`${id}_${index}`, [AREA_C], main)),
            });
            const name = "The children's playroom upstairs with a very long name that takes several lines";
            await setupElectricity(page, {
                tree: { ...ROOM_TREE, devices: [...Array.from({ length: 12 }, (_, index) => under(`single_${index}`, 0)), under("few", 4), under("many", 40)] },
                rooms: [...PLACED_ROOMS.slice(0, 2), { ...ROOMS[2], name }],
            });
            await select(page, "electricity");
            const boxOf = async (target: Locator) => (await target.boundingBox())!;
            const inBoxes = (id: string) => panel(page).locator(`.boxes .row[data-device-id=${id}]`);

            for (const viewport of [{ width: 1280, height: 720 }, { width: 390, height: 844 }]) {
                await page.setViewportSize(viewport);
                for (const place of ["house", "room"]) {
                    if (place === "room") {
                        await page.evaluate(() => (window as any).__shp.el._openElectricityRoom(2));
                        await settle(page);
                        expect((await boxOf(panel(page).locator(".header"))).height).toBeGreaterThan(60);
                    }
                    await tap(page, boxRow(page, "boxes", "main"));
                    for (const id of ["few", "many"]) {
                        const [row, area] = [await boxOf(inBoxes(id)), await boxOf(panel(page))];
                        await panel(page).evaluate((el, distance) => { el.scrollTop += distance; }, row.y + row.height - area.y - area.height);
                        await tap(page, inBoxes(id));
                        await expectSelected(page, inBoxes(id));
                        const title = await boxOf(panel(page).locator(".header"));
                        const opened = await boxOf(inBoxes(id));
                        expect(opened.y).toBeGreaterThanOrEqual(title.y + title.height - 1);
                        if (id === "few") {
                            const last = await boxOf(inBoxes("few_3"));
                            expect(last.y + last.height).toBeLessThanOrEqual(area.y + area.height + 1);
                        } else {
                            // As much as fits: only the gap above a breaker is between them
                            expect(opened.y - title.y - title.height).toBeLessThan(12);
                        }
                    }
                    await tap(page, inBoxes("many"));
                    await tap(page, boxRow(page, "boxes", "main"));
                    if (place === "room") await tap(page, panel(page).locator(".close"));
                }
            }
            expect(await serviceCalls(page)).toEqual([]);
        });

        test("the selection stays between the house, a room and the shared power that list it", async ({ page }) => {
            await openPlan(page);
            const inBoxes = panel(page).locator(".boxes .row[data-device-id=lights]");
            await tap(page, boxRow(page, "boxes", "main"));
            await tap(page, inBoxes);
            await tapRoom(page, 0);
            await expectSelected(page, row(page, "lights"));
            await goBack(page);
            await expectSelected(page, inBoxes);
            await tap(page, panel(page).locator(".row.shared"));
            await expectSelected(page, row(page, "lights"));
            await expect(row(page, "lights")).toContainText("5 W");
            await expect(row(page, "lights").locator(".whole")).toHaveText("z 40 W");
            await expect(lines(page)).toHaveCount(2);
            await expect(way(page).locator(".muted")).toHaveCount(0);
            await tap(page, panel(page).locator(".close"));
            await expectSelected(page, inBoxes);
            expect(await serviceCalls(page)).toEqual([]);
        });

        test("the number of rows under a row takes no height", async ({ page }) => {
            await openPlan(page);
            const counts = (rows: string) => panel(page).locator(rows).evaluateAll((items) =>
                items.map((item) => item.querySelector(".count")?.textContent ?? ""));
            expect(await counts(".row.room, .row.shared")).toEqual(["2", "2", "1"]);
            expect(await counts(".boxes .row.box")).toEqual(["2", "1"]);
            await tap(page, boxRow(page, "boxes", "main"));
            await tap(page, panel(page).locator(".boxes .row[data-device-id=lights]"));
            // Two lamps and other things; the lamps and the washer have nothing under them
            expect(await counts(".boxes .row.device")).toEqual(["3", "", "", ""]);

            const heights = () => panel(page).locator(".row").evaluateAll((items) => items.map((item) => item.getBoundingClientRect().height));
            const withCounts = await heights();
            await panel(page).locator(".count").evaluateAll((items) => items.forEach((item) => item.remove()));
            expect(await heights()).toEqual(withCounts);
            expect(await serviceCalls(page)).toEqual([]);
        });

        test("the selection stays in another room and in the house that list it, the normal plan clears it", async ({ page }) => {
            await openRoom(page);
            await tap(page, row(page, "lights"));
            await tapRoom(page, 1);
            await expect(panelTitle(page)).toHaveText("Kids' room");
            await expectSelected(page, row(page, "lights"));
            await expect(lines(page)).toHaveCount(2);
            // In the house its box unfolds for it
            await tap(page, panel(page).locator(".close"));
            await expectSelected(page, panel(page).locator(".boxes .row[data-device-id=lights]"));
            await expect(lines(page)).toHaveCount(2);
            await tapRoom(page, 0);
            await expectSelected(page, row(page, "lights"));

            // The lamp is only among the folded devices of other rooms there
            await tap(page, row(page, "lamp"));
            await tapRoom(page, 1);
            await expect(selected(page)).toHaveCount(0);
            await expect(way(page).locator(".room, .marker, .line")).toHaveCount(0);

            await tap(page, row(page, "lights"));
            await select(page, "plan");
            await select(page, "electricity");
            await expect(selected(page)).toHaveCount(0);
            await expect(way(page)).toHaveCount(0);
        });

        test("beside the open room the others that the selection powers are muted, and the line between boxes is violet", async ({ page }) => {
            await openRoom(page);
            const mutedRooms = () => way(page).locator(".room.muted").evaluateAll((items) => items.map((item) => (item as SVGElement).dataset.roomIndex));
            const mutedParts = async () => [await mutedRooms(), await way(page).locator(".line.muted").count(), await way(page).locator(".marker.muted").count()];
            await tap(page, row(page, "lights"));
            expect(await mutedParts()).toEqual([["1"], 1, 0]);
            // Under the line to the open room
            await expect(lines(page).first()).toHaveClass(/muted/);
            await expect(way(page).locator(".between-boxes")).toHaveCount(0);
            await tapRoom(page, 1);
            expect(await mutedParts()).toEqual([["0"], 1, 0]);

            // The first box powers all rooms; the second one, in the kids' room, is on the way to the living room
            await tapRoom(page, 0);
            await tap(page, boxRow(page, "tree", "main"));
            expect(await mutedParts()).toEqual([["1", "2"], 0, 0]);
            const colors = () => lines(page).locator(".arrow").evaluateAll((arrows) => arrows.map((arrow) => getComputedStyle(arrow).backgroundColor).sort());
            expect(await colors()).toEqual(["rgb(179, 136, 255)", "rgb(79, 195, 247)", "rgb(79, 195, 247)"]);
            // To the washer in the garage it is not
            await page.evaluate(() => (window as any).__shp.el._openElectricityRoom(2));
            await settle(page);
            expect(await mutedParts()).toEqual([["0", "1"], 3, 1]);
            // The house has no open room
            await tap(page, panel(page).locator(".close"));
            await expect(lines(page)).toHaveCount(3);
            expect(await mutedParts()).toEqual([[], 0, 0]);
        });

        /** The kids' room is open and its heater, in the box that stands there too, is selected. */
        async function selectHeater(
            page: Page,
            { entities = [], fedBy = "main", garage = {} }: { entities?: object[]; fedBy?: string; garage?: object } = {},
        ): Promise<void> {
            const [mainBox, subBox] = ROOM_TREE.boxes;
            await setupElectricity(page, {
                tree: { ...ROOM_TREE, boxes: [mainBox, { ...subBox, fedBy }], devices: [device("heater", [AREA_B], sub)] },
                rooms: [ROOMS[0], { ...ROOMS[1], entities }, { ...ROOMS[2], ...garage }],
            });
            await push(page, { "sensor.shp_heater": power(500) });
            await idle(page);
            await select(page, "electricity");
            await tapRoom(page, 1);
            await tap(page, row(page, "heater"));
        }

        /** The box that feeds the heater is drawn beside its icon, with everything that belongs to it. */
        async function expectBoxBeside(page: Page): Promise<void> {
            const boxOf = async (target: Locator) => (await target.boundingBox())!;
            const middle = async (target: Locator) => {
                const { x, y, width, height } = await boxOf(target);
                return { x: x + width / 2, y: y + height / 2 };
            };
            const distance = async (a: Locator, b: Locator) => {
                const [from, to] = [await middle(a), await middle(b)];
                return Math.hypot(from.x - to.x, from.y - to.y);
            };
            const marker = boxMarkers(page).last();
            // Once the browser has told the plan its new size
            await expect(async () => {
                expect(await distance(marker, icon(page))).toBeCloseTo(80, 0);
                const plan = await boxOf(planArea(page));
                for (const target of [marker, icon(page)]) {
                    const { x, y, width, height } = await boxOf(target);
                    expect(x).toBeGreaterThanOrEqual(plan.x);
                    expect(y).toBeGreaterThanOrEqual(plan.y);
                    expect(x + width).toBeLessThanOrEqual(plan.x + plan.width);
                    expect(y + height).toBeLessThanOrEqual(plan.y + plan.height);
                }
            }).toPass({ timeout: 5_000 });
            // Every line shows from under the marker of its box to the gap before the next one
            const lengths = await lines(page).evaluateAll((items) => items.map((item) => (item as HTMLElement).offsetWidth - 38 / 2));
            expect(Math.min(...lengths)).toBeGreaterThan(30);
            const blue = way(page).locator(".line:not(.between-boxes)");
            await expect(blue).toHaveCount(1);
            expect(await distance(blue.locator(".arrow"), icon(page))).toBeLessThan(38);
            for (const arrow of await way(page).locator(".between-boxes .arrow").all()) {
                expect(await distance(arrow, marker)).toBeLessThan(38);
                expect(await distance(arrow, icon(page))).toBeGreaterThan(38);
            }
            // Nothing on the plan is tapped through the markers where they are now
            const shapes = await way(page).locator("clipPath rect").evaluateAll((items) => (items as SVGRectElement[]).map(({ x, y }) =>
                [Math.round(x.baseVal.value + 19), Math.round(y.baseVal.value + 19)]));
            const places = await way(page).locator(".marker").evaluateAll((items) => (items as HTMLElement[]).map(({ style }) =>
                [Math.round(parseFloat(style.left)), Math.round(parseFloat(style.top))]));
            expect(shapes).toEqual(places);
        }

        test("a box in the place of the device's icon is drawn beside it", async ({ page }) => {
            await selectHeater(page);
            for (const width of [1280, 390]) {
                await page.setViewportSize({ width, height: 844 });
                await expectBoxBeside(page);
                await expectPlace(page, icon(page), [750, 250]);
                await expect(boxMarkers(page)).toHaveCount(2);
                await expect(way(page).locator(".between-boxes")).toHaveCount(1);
            }
        });

        test("so is one that no other box on the plan feeds", async ({ page }) => {
            await selectHeater(page, { fedBy: "grid_line" });
            await expectBoxBeside(page);
            await expect(boxMarkers(page)).toHaveCount(1);
            await expect(way(page).locator(".between-boxes")).toHaveCount(0);
        });

        test("and stays on its own side of the icon", async ({ page }) => {
            // On a phone the heater's icon is under 80 px to the left of its box
            await selectHeater(page, { fedBy: "grid_line", entities: [{ entity: "sensor.shp_heater", plan: { left: 80, top: 150 } }] });
            await page.setViewportSize({ width: 390, height: 844 });
            await expectBoxBeside(page);
            expect((await placeOf(page, boxMarkers(page).last()))[0]).toBeGreaterThan((await placeOf(page, icon(page)))[0]);
        });

        test("it is on another side when the box that feeds it is in the way", async ({ page }) => {
            await selectHeater(page, { garage: { boundary: [[510, 100], [570, 100], [570, 400], [510, 400]] } });
            await expectBoxBeside(page);
            await expectPlace(page, boxMarkers(page).first(), [540, 250]);
            expect((await placeOf(page, boxMarkers(page).last()))[0]).toBeCloseTo(750, 0);
        });

        test("a box near the device's own place is moved only where the plan is small", async ({ page }) => {
            await selectHeater(page, { entities: [{ entity: "sensor.shp_heater", plan: { left: 250, top: 240 } }] });
            await expectPlace(page, icon(page), [870, 360]);
            await expectPlace(page, boxMarkers(page).last(), [750, 250]);
            await page.setViewportSize({ width: 390, height: 844 });
            await expectBoxBeside(page);
            await expectPlace(page, icon(page), [870, 360]);
            await expect(way(page).locator(".between-boxes")).toHaveCount(1);
        });

        test("boxes and breakers show the open room's part of the whole, on a grey line of the whole", async ({ page }) => {
            await openRoom(page);
            const powerOf = (target: Locator) => target.locator(".value, .whole").allTextContents();
            const [lights, main, sub] = [row(page, "lights"), boxRow(page, "tree", "main"), boxRow(page, "tree", "sub")];
            expect([await powerOf(lights), await powerOf(main), await powerOf(sub)]).toEqual([["27 W", "z 40 W"], ["27 W", "z 40 W"], ["30 W"]]);
            // What counts in no single room is grey
            await expect(panel(page).locator(".other-things")).toHaveClass(/off/);
            await expect(panel(page).locator(".other-things .share")).toHaveClass(/neutral/);
            await expect(panel(page).locator(".item:has(> .other-things) > .line.branch")).toHaveClass(/more/);

            await push(page, { "sensor.shp_house": power(-400) });
            await idle(page);
            for (const target of [lights, main]) {
                const share = await shareLine(target);
                expect(share.part).toBeCloseTo(27 / 400 * 72, 1);
                expect(share.whole).toBeCloseTo(40 / 400 * 72, 1);
                // As grey as "of 40 W", and the yellow of little power
                await expect(target.locator(".share.neutral")).toHaveCSS("background-color", await target.locator(".whole").evaluate((el) => getComputedStyle(el).color));
                await expect(target.locator(".share:not(.neutral)")).toHaveCSS("background-color", "rgb(255, 200, 61)");
            }

            await push(page, { "sensor.shp_lamp": power(0) });
            await idle(page);
            for (const target of [lights, main]) {
                expect(await powerOf(target)).toEqual(["0 W", "z 40 W"]);
                const share = await shareLine(target);
                expect(share).toMatchObject({ length: 72, part: undefined });
                expect(share.whole).toBeCloseTo(40 / 400 * 72, 1);
            }

            // The house has the whole boxes
            await tap(page, panel(page).locator(".close"));
            expect([await powerOf(boxRow(page, "boxes", "main")), await powerOf(boxRow(page, "boxes", "sub"))]).toEqual([["40 W"], ["30 W"]]);
        });

        test("a coloured room is tapped through a marker; one over a dashboard room does nothing", async ({ page }) => {
            await openPlan(page);
            await push(page, { "light.svetlo_garaz": { state: "off" } });
            await idle(page);
            await tapRoom(page, 0);
            await tap(page, row(page, "first"));
            const centerOf = async (marker: Locator) => {
                const box = (await marker.boundingBox())!;
                return [box.x + box.width / 2, box.y + box.height / 2] as const;
            };
            // The first box is in the dashboard room, the second one in the kids' room
            const [dashboard, coloured] = [await centerOf(boxMarkers(page).first()), await centerOf(boxMarkers(page).last())];
            await hold(page, ...coloured);
            await hold(page, ...dashboard);
            await page.mouse.click(...dashboard);
            await settle(page);
            expect(await serviceCalls(page)).toEqual([]);
            await expect(detail(page)).toHaveCount(0);
            await expect(panelTitle(page)).toHaveText(livingRoom.name);

            // The rest of the dashboard room keeps its controls, also under the line to the other box
            const under = [0.08, 0.15].map((part) => [dashboard[0] + (coloured[0] - dashboard[0]) * part, dashboard[1] + (coloured[1] - dashboard[1]) * part]);
            await hold(page, under[1][0], under[1][1]);
            expect(await serviceCalls(page)).toEqual([["light", "turn_on", { entity_id: "light.svetlo_garaz" }]]);

            await page.mouse.click(...coloured);
            await settle(page);
            await expect(panelTitle(page)).toHaveText("Kids' room");
        });

        test("a marker over the border of a dashboard room stops the taps only there", async ({ page }) => {
            // The lamp is in the middle of the border between the living room and the garage right under it
            const rooms = [
                { ...PLACED_ROOMS[0], entities: [{ entity: "light.shp_lamp", plan: { left: 180, top: 280 } }] },
                PLACED_ROOMS[1],
                { ...PLACED_ROOMS[2], boundary: [[100, 400], [500, 400], [500, 800], [100, 800]] },
            ];
            await setupElectricity(page, { tree: ROOM_TREE, rooms });
            await push(page, { ...ROOM_STATES, "light.svetlo_garaz": { state: "off" } });
            await idle(page);
            await select(page, "electricity");
            await tapRoom(page, 0);
            await tap(page, row(page, "lamp"));
            await expectPlace(page, icon(page), [300, 400]);
            const marker = (await icon(page).boundingBox())!;
            expect([marker.width, marker.height]).toEqual([38, 38]);
            const [x, border] = [marker.x + 19, marker.y + 19];

            for (const y of [border - 12, border + 5, border + 16]) await hold(page, x, y);
            await page.mouse.click(x, border + 12);
            await settle(page);
            expect(await serviceCalls(page)).toEqual([]);
            await expect(detail(page)).toHaveCount(0);
            await expect(panelTitle(page)).toHaveText(livingRoom.name);

            // The coloured half is the room's: a tap on the open one closes it
            await page.mouse.click(x, border - 12);
            await settle(page);
            await expect(panelTitle(page)).toHaveText("Celý dům");

            // Without the marker the dashboard room has its controls there. The house keeps the lamp, under its breaker and box.
            for (let level = 0; level < 3; level++) await tap(page, selected(page));
            await expect(icon(page)).toHaveCount(0);
            await hold(page, x, border + 12);
            expect(await serviceCalls(page)).toEqual([["light", "turn_on", { entity_id: "light.svetlo_garaz" }]]);
        });

        test("tap and hold on a row make no service call", async ({ page }) => {
            await openRoom(page);
            for (const target of [row(page, "lamp"), row(page, "sockets"), row(page, "gate"), boxRow(page, "tree", "sub")]) {
                await tap(page, target);
                const box = (await target.boundingBox())!;
                await hold(page, box.x + box.width / 2, box.y + box.height / 2);
            }
            // By coordinates, as the row's button covers them. The name starts right beside the tap area of the icon.
            const [lamp, sub] = [row(page, "lamp"), boxRow(page, "tree", "sub")];
            for (const [target, selectedRow] of [[lamp.locator(".name"), lamp], [lamp.locator(".value"), undefined], [sub.locator("ha-icon").first(), sub]] as const) {
                const box = (await target.boundingBox())!;
                await page.mouse.click(box.x + 2, box.y + box.height / 2);
                await settle(page);
                if (selectedRow) await expectSelected(page, selectedRow);
                else await expect(selected(page)).toHaveCount(0);
            }
            expect(await serviceCalls(page)).toEqual([]);
            await expect(page.locator("helman-entity-detail")).toHaveCount(0);

            const deviceIcon = lamp.locator(".detail");
            const box = (await deviceIcon.boundingBox())!;
            await hold(page, box.x + box.width / 2, box.y + box.height / 2);
            await tap(page, deviceIcon);
            expect(await serviceCalls(page)).toEqual([]);
        });

        test("a device's icon selects it and opens Helman's detail, also for the second of two that share a switch", async ({ page }) => {
            await openRoom(page);
            const helmanDetail = page.locator("helman-entity-detail");
            for (const id of ["second", "first", "lights"]) {
                const height = (await row(page, id).boundingBox())!.height;
                // The second tap is on a selected row
                for (let count = 0; count < 2; count++) {
                    await tap(page, row(page, id).locator(".detail"));
                    await expect(helmanDetail).toHaveJSProperty("entityId", `sensor.shp_${id}`);
                    await helmanDetail.evaluate((el) => el.dispatchEvent(new CustomEvent("closed")));
                    await settle(page);
                    await expect(helmanDetail).toHaveCount(0);
                    await expectSelected(page, row(page, id));
                    expect((await row(page, id).boundingBox())!.height).toBe(height);
                }
            }
        });

        test("rows are close together, breakers apart", async ({ page }) => {
            await openRoom(page);
            const box = async (id: string) => (await row(page, id).boundingBox())!;
            const [lights, lamp, first, second] = [await box("lights"), await box("lamp"), await box("first"), await box("second")];
            expect([lights.height, lamp.height, second.y - first.y]).toEqual([34, 34, 34]);
            expect(lamp.y).toBe(lights.y + 34);
            const heading = (await boxRow(page, "tree", "main").boundingBox())!;
            expect(lights.y).toBe(heading.y + heading.height + 10);
        });

        test("the share line is under the watts, as long in every row, and a tap on it selects the row", async ({ page }) => {
            await openPlan(page);
            /** From the line to the bottom of its row. */
            const expectLine = async (target: Locator, distance: number, value = ".value") => {
                const [row, line, watts] = await Promise.all([target, target.locator(".share-line"), target.locator(value)].map(async (part) => (await part.boundingBox())!));
                expect([line.width, line.height]).toEqual([72, 2]);
                expect(line.x + line.width).toBeCloseTo(watts.x + watts.width, 1);
                expect(row.y + row.height - line.y - line.height).toBeCloseTo(distance, 1);
            };
            for (const width of [1280, 390] as const) {
                await resize(page, width);
                await expectLine(panel(page).locator(".row.room").first(), 1);
                await expectLine(boxRow(page, "boxes", "main"), 3);
                await tapRoom(page, 0);
                await expectLine(panel(page).locator(".header"), 0, ".total");
                await expectLine(boxRow(page, "tree", "main"), 3);
                expect((await boxRow(page, "tree", "main").boundingBox())!.height).toBe(43);
                await expectLine(row(page, "lights"), 1);
                await expectLine(row(page, "lamp"), 1);
                await expect(row(page, "gate").locator(".share-line")).toHaveCount(0);

                // By coordinates, as the row's button covers it
                const line = (await row(page, "lamp").locator(".share-line").boundingBox())!;
                await page.mouse.click(line.x + 5, line.y + 1);
                await settle(page);
                await expectSelected(page, row(page, "lamp"));
                await tap(page, row(page, "lamp"));
                await tap(page, panel(page).locator(".close"));
            }
        });

        for (const [theme, { primary, secondary, card, green, red }] of Object.entries({
            dark: { primary: "#e1e1e1", secondary: "#9b9b9b", card: "#1c1c1c", green: "#7ec482", red: "#ec8375" },
            light: { primary: "#212121", secondary: "#727272", card: "#ffffff", green: "#317735", red: "#c65d4f" },
        })) {
            test(`the icon is orange or grey for on or off, the watts and the line are green for power in use, ${theme} theme`, async ({ page }) => {
                await openRoom(page);
                await page.locator("scalable-house-plan").first().evaluate((el: HTMLElement, colors) => {
                    for (const [name, color] of Object.entries(colors)) el.style.setProperty(name, color);
                }, { "--primary-text-color": primary, "--secondary-text-color": secondary, "--card-background-color": card });
                const orange = "#ffc107";

                /** As it is drawn, whatever the format of the computed colour. */
                const colorOf = (target: Locator, property = "color") => target.evaluate((el, property) => {
                    const context = document.createElement("canvas").getContext("2d")!;
                    context.fillStyle = getComputedStyle(el).getPropertyValue(property);
                    context.fillRect(0, 0, 1, 1);
                    return "#" + [...context.getImageData(0, 0, 1, 1).data.slice(0, 3)].map((part) => part.toString(16).padStart(2, "0")).join("");
                }, property);
                const looks = async (id: string) => [
                    await colorOf(row(page, id).locator(".detail > :first-child")), await colorOf(row(page, id).locator(".name")), await colorOf(row(page, id).locator(".value")),
                ];
                const countLooks = async (target: Locator) => [await colorOf(target.locator(".count")), await colorOf(target.locator(".count"), "background-color")];

                // Second is on without power, the lamp is off and still draws some, the gate is closed
                await push(page, { "sensor.shp_second": power(0), "light.shp_lamp": { state: "off" }, "sensor.shp_lamp": power(5) });
                await idle(page);
                expect(await looks("lights")).toEqual([orange, primary, green]);
                expect(await looks("first")).toEqual([orange, primary, green]);
                expect(await looks("second")).toEqual([orange, primary, primary]);
                expect(await looks("gate")).toEqual([secondary, primary, primary]);
                expect(await looks("lamp")).toEqual([secondary, primary, green]);
                await expect(row(page, "lamp").locator(".share-line")).toHaveCount(1);
                expect(await colorOf(panel(page).locator(".item:has(> .row[data-device-id=first]) > .line.branch"), "border-top-color")).toBe(green);
                expect(await colorOf(boxRow(page, "tree", "main").locator(".value"))).toBe(green);
                expect(await countLooks(row(page, "lights"))).toEqual(["#1c1c1c", orange]);

                // On the plan as in the row, with a grey for the marker's dark background
                await tap(page, row(page, "second"));
                expect(await colorOf(icon(page).locator(":scope > *"))).toBe(orange);
                await tap(page, row(page, "lamp"));
                expect(await colorOf(icon(page).locator(":scope > *"))).toBe("#b0bec5");
                expect(await countLooks(boxRow(page, "tree", "main"))).toEqual(["#1c1c1c", "#4fc3f7"]);
                await tap(page, row(page, "lamp"));

                await push(page, { "sensor.shp_lamp": power(0), "switch.shp_sockets": { state: "off" } });
                await idle(page);
                expect(await looks("lamp")).toEqual([secondary, secondary, secondary]);
                expect(await looks("sockets")).toEqual([secondary, secondary, red]);
                expect(await looks("first")).toEqual([secondary, secondary, red]);
                expect(await countLooks(row(page, "sockets"))).toEqual([card, secondary]);
                await expect(row(page, "sockets").locator(".share-line")).toHaveCount(0);
            });
        }

        test("the lines to the rows have the look of their state, the way to the selected one is blue", async ({ page }) => {
            await openRoom(page);
            const looks = () => panel(page).locator(".tree .item:has(> .row[data-device-id=sockets]) > .under > .item").evaluateAll((items) =>
                items.map((item) => [...item.querySelectorAll(":scope > .line")].map((line) => line.classList[2]).join(" ")));
            // First and second use power, the gate is idle: down to a row, to the row, past it
            expect(await looks()).toEqual(["using using using", "using using idle", "idle idle"]);
            await tap(page, row(page, "second"));
            expect(await looks()).toEqual(["way using way", "way way idle", "idle idle"]);
            await tap(page, row(page, "second"));
            await push(page, { "switch.shp_sockets": { state: "off" } });
            await idle(page);
            expect(await looks()).toEqual(["no_power no_power no_power", "no_power no_power no_power", "no_power no_power"]);
            await expect(row(page, "sockets")).toHaveClass(/no_power/);
        });

        test("new power keeps the scrolling and the unfolded rows, another room starts folded and at the top", async ({ page }) => {
            await page.setViewportSize({ width: 1280, height: 260 });
            await openRoom(page);
            await tap(page, panel(page).locator(".row.more"));
            await panel(page).evaluate((el) => { el.scrollTop = 60; });
            await push(page, { "sensor.shp_lamp": power(30) });
            await idle(page);
            await expect(row(page, "lamp")).toContainText("30 W");
            await expect(row(page, "kids_lamp")).toHaveCount(1);
            const scrollTop = () => panel(page).evaluate((el) => el.scrollTop);
            expect(await scrollTop()).toBe(60);
            // The header stays
            expect((await panel(page).locator(".header").boundingBox())!.y).toBe((await panel(page).boundingBox())!.y);

            await page.evaluate(() => (window as any).__shp.el._openElectricityRoom(1));
            await page.evaluate(() => (window as any).__shp.el._openElectricityRoom(0));
            await settle(page);
            expect(await scrollTop()).toBe(0);
            await expect(row(page, "kids_lamp")).toHaveCount(0);

            // So does the same room, two entries back
            await tap(page, panel(page).locator(".row.more"));
            await expect(row(page, "kids_lamp")).toHaveCount(1);
            await goBack(page, 2);
            await expect(panelTitle(page)).toHaveText(livingRoom.name);
            await expect(row(page, "kids_lamp")).toHaveCount(0);
        });

        test("nothing is drawn again while nothing changed", async ({ page }) => {
            await openRoom(page);
            await tap(page, row(page, "lamp"));
            const renders = await page.evaluate(async () => {
                const shp = (window as any).__shp;
                let count = 0;
                for (const tag of ["scalable-house-plan-overview", "electricity-layer-shp", "electricity-highlight-shp", "electricity-panel-shp", "electricity-tree-shp"]) {
                    const proto = customElements.get(tag)!.prototype as any;
                    const { render } = proto;
                    proto.render = function () { count++; return render.call(this); };
                }
                shp.el.requestUpdate();
                await shp.settle();
                return count;
            });
            expect(renders).toBe(0);
        });

        test.describe("the search", () => {
            const field = (page: Page) => panel(page).locator(".search-field input");
            const openButton = (page: Page) => panel(page).locator(".search-open");
            const found = (page: Page) => panel(page).locator(".found");
            const foundRow = (page: Page, list: "tree" | "boxes", id: string) => found(page).locator(`.${list} .row[data-device-id=${id}]`);
            /** The found devices of the open place and of the rest of the house. */
            const foundIds = async (page: Page) => [await deviceIds(found(page).locator(".tree .row.device")), await deviceIds(found(page).locator(".boxes .row.device"))];
            const isFocused = (target: Locator) => target.evaluate((el) => (el.getRootNode() as ShadowRoot).activeElement === el);

            async function search(page: Page, text: string): Promise<void> {
                if (await field(page).count() === 0) await tap(page, openButton(page));
                await field(page).fill(text);
                await settle(page);
            }

            async function closeSearch(page: Page): Promise<void> {
                await tap(page, panel(page).locator(".search-close"));
                await expect(field(page)).toHaveCount(0);
            }

            test("the header has only the field under a small title, and comes back as it was", async ({ page }) => {
                const houseModes = [{ id: "normal", option: "0", name: "Normal" }, { id: "night", option: "1", name: "Everybody is away for a long summer holiday" }];
                await setupElectricity(page, { tree: { ...ROOM_TREE, houseModeEntityId: "select.shp_mode", houseModes }, rooms: PLACED_ROOMS });
                await push(page, { ...ROOM_STATES, "select.shp_mode": { state: "1" } });
                await idle(page);
                await select(page, "electricity");
                const header = panel(page).locator(".header");
                const boxOf = async (target: Locator) => (await target.boundingBox())!;
                for (const width of [1280, 390] as const) {
                    await resize(page, width);
                    for (const [place, name, watts] of [[undefined, "Celý dům", "1.6 kW"], [0, livingRoom.name, "57 W z 1.6 kW"], ["shared", "Společné pro více místností", "5 W z 1.6 kW"]] as const) {
                        if (place !== undefined) {
                            await page.evaluate((place) => (window as any).__shp.el._openElectricityRoom(place), place);
                            await settle(page);
                        }
                        // Home Assistant's menu gives its button another id each time
                        const getHeader = async () => (await header.innerHTML()).replace(/ id="[^"]*"/, "");
                        const before = await getHeader();
                        const [title, button] = [await boxOf(panelTitle(page)), await boxOf(openButton(page))];
                        expect((await boxOf(header)).height).toBe(60);
                        expect(button.x - title.x - title.width).toBe(8);
                        await expect(header.locator(".house-mode")).toHaveCount(place === undefined ? 1 : 0);
                        await expect(header.locator(".close, .share-line")).toHaveCount(place === undefined ? 0 : 2);

                        await tap(page, openButton(page));
                        expect((await boxOf(header)).height).toBe(72);
                        await expect(panelTitle(page)).toHaveText(name);
                        expect((await header.locator(".power").innerText()).replace(/\s+/g, " ")).toBe(watts);
                        expect(await header.locator(".room-name, .power > *").evaluateAll((parts) => parts.map((part) => getComputedStyle(part).fontSize)))
                            .toEqual(place === undefined ? ["13px", "13px"] : ["13px", "13px", "13px"]);
                        const [summary, line, input] = [await boxOf(header.locator(".summary")), await boxOf(header.locator(".power")), await boxOf(header.locator(".search-field"))];
                        expect(summary.height).toBe(18);
                        expect(line.x + line.width).toBeLessThanOrEqual(input.x + input.width);
                        expect(input.y).toBeGreaterThanOrEqual(summary.y + summary.height);
                        await expect(header.locator("button")).toHaveCount(1);
                        await expect(header.locator(".house-mode, .share-line")).toHaveCount(0);
                        await expect(field(page)).toHaveCSS("font-size", "16px");
                        await expect(field(page)).toHaveAttribute("aria-label", "Hledat v domě");

                        await closeSearch(page);
                        expect(await getHeader()).toBe(before);
                        expect((await boxOf(header)).height).toBe(60);
                    }
                    await tap(page, panel(page).locator(".close"));
                }
                expect(await serviceCalls(page)).toEqual([]);
            });

            test("the field has the focus within the tap, for the keyboard of iOS, and the letters that are shortcuts are only typed", async ({ page }) => {
                await openPlan(page);
                const isFocusedAtOnce = await openButton(page).evaluate((button: HTMLElement) => {
                    const root = button.getRootNode() as ShadowRoot;
                    button.click();
                    return root.activeElement?.localName === "input";
                });
                expect(isFocusedAtOnce).toBe(true);
                /** The page, and Home Assistant's dialogs. */
                const getPage = () => page.evaluate(() => [window.location.href, window.history.length,
                    ...[...document.querySelector("home-assistant")!.shadowRoot!.children].map(({ localName }) => localName)]);
                const before = await getPage();
                for (const letter of "ecdam") await page.keyboard.press(letter);
                await page.clock.runFor(1_000);
                await expect(field(page)).toHaveValue("ecdam");
                expect(await getPage()).toEqual(before);
                await expect(panel(page).locator(".no-match")).toHaveText("Nic neodpovídá „ecdam“");
            });

            test("the open room's matches are first, then the rooms and the rest of the house, with the found parts marked", async ({ page }) => {
                await openRoom(page);
                await search(page, "LÁMP");
                await expect(found(page).locator(".label")).toHaveText([livingRoom.name, "Zbytek domu"]);
                expect(await foundIds(page)).toEqual([["lights", "lamp"], ["lights", "kids_lamp"]]);
                await expect(found(page).locator("mark")).toHaveText(["lamp", "lamp"]);
                await expect(foundRow(page, "boxes", "kids_lamp").locator(".name")).toHaveText("kids_lamp");
                // The part of the room, and the whole
                await expect(foundRow(page, "tree", "lights")).toContainText("27 W");
                await expect(foundRow(page, "boxes", "lights")).toContainText("40 W");
                await expect(row(page, "sockets")).toBeHidden();

                await search(page, "kids");
                await expect(found(page).locator(".label")).toHaveText(["Místnosti", "Zbytek domu"]);
                await expect(found(page).locator(".row.room")).toHaveText(/Kids' room\s*8 W/);
                await expect(found(page).locator(".row.room mark")).toHaveText("Kids");
                await expect(found(page).locator(".row.room")).toHaveClass(/using on/);
                await search(page, "sub");
                await expect(found(page).locator(".row.box mark")).toHaveText("Sub");
                await search(page, "xyz");
                await expect(found(page)).toHaveCount(0);

                await tap(page, panel(page).locator(".search-close"));
                await tap(page, panel(page).locator(".close"));
                await search(page, "garaz");
                await expect(found(page).locator(".label")).toHaveText(["Místnosti"]);
                // It uses nothing now
                await expect(found(page).locator(".row.room")).toHaveText(/Garáž\s*0 W/);
                await expect(found(page).locator(".row.room")).not.toHaveClass(/using|on\b/);
                await search(page, "washer");
                await expect(found(page).locator(".label")).toHaveText(["Rozvaděče"]);
                await search(page, " ");
                await expect(found(page)).toHaveCount(0);
                await expect(boxRow(page, "boxes", "main")).toBeVisible();
            });

            test("a tap on a result selects it and lists what is under it, a second one leaves the matches", async ({ page }) => {
                await openRoom(page);
                await search(page, "lamp");
                const matches = [["lights", "lamp"], ["lights", "kids_lamp"]];
                const selectedFound = found(page).locator(".selected");

                await tap(page, foundRow(page, "tree", "lights"));
                await expect(foundRow(page, "tree", "lights")).toHaveClass(/selected/);
                await expect(selectedFound).toHaveCount(1);
                await expect(lines(page)).toHaveCount(2);
                expect(await foundIds(page)).toEqual(matches);
                await expect(found(page).locator(".tree .other-things, .tree .row.more")).toHaveCount(2);
                await expect(found(page).locator(".boxes .other-things")).toHaveCount(0);
                await tap(page, foundRow(page, "tree", "lights"));
                await expect(found(page).locator(".other-things, .row.more, .selected")).toHaveCount(0);
                await expect(way(page).locator(".line, .marker")).toHaveCount(0);

                // In the boxes too, where it goes one level up without a search
                await tap(page, foundRow(page, "boxes", "lights"));
                expect(await foundIds(page)).toEqual([["lights", "lamp"], ["lights", "lamp", "kids_lamp"]]);
                await tap(page, foundRow(page, "boxes", "lamp"));
                await expect(foundRow(page, "boxes", "lamp")).toHaveClass(/selected/);
                expect(await foundIds(page)).toEqual([["lights", "lamp"], ["lights", "lamp", "kids_lamp"]]);
                await tap(page, foundRow(page, "boxes", "kids_lamp"));
                expect(await foundIds(page)).toEqual(matches);
                await tap(page, foundRow(page, "boxes", "kids_lamp"));
                await expect(selectedFound).toHaveCount(0);
                expect(await foundIds(page)).toEqual(matches);

                await tap(page, found(page).locator(".boxes .row.box"));
                expect(await foundIds(page)).toEqual([["lights", "lamp"], ["lights", "kids_lamp", "washer"]]);

                // The detail opens over the search
                await tap(page, foundRow(page, "tree", "lamp").locator(".detail"));
                const helmanDetail = page.locator("helman-entity-detail");
                await expect(helmanDetail).toHaveCount(1);
                await helmanDetail.evaluate((el) => el.dispatchEvent(new CustomEvent("closed")));
                await settle(page);
                await expect(field(page)).toHaveValue("lamp");
                await expect(foundRow(page, "tree", "lamp")).toHaveClass(/selected/);
                expect(await serviceCalls(page)).toEqual([]);
            });

            test("a changed text keeps only a selected match, a new reading keeps an unfolded breaker", async ({ page }) => {
                await openRoom(page);
                await search(page, "lamp");
                await tap(page, foundRow(page, "tree", "lamp"));
                await search(page, "lapm");
                await expect(foundRow(page, "tree", "lamp")).toHaveClass(/selected/);
                await search(page, "lights");
                await expect(selected(page)).toHaveCount(0);
                await expect(lines(page)).toHaveCount(0);

                await tap(page, foundRow(page, "tree", "lights"));
                await push(page, { "sensor.shp_lamp": power(31) });
                await idle(page);
                await expect(foundRow(page, "tree", "lamp")).toContainText("31 W");
                await expect(foundRow(page, "tree", "lights")).toHaveClass(/selected/);
                await expect(field(page)).toHaveValue("lights");
            });

            test("closing it in the house opens the box at the selected device, in a room it clears one that isn't there", async ({ page }) => {
                await page.setViewportSize({ width: 1280, height: 400 });
                await openPlan(page);
                const inBoxes = (id: string) => panel(page).locator(`.boxes .row[data-device-id=${id}]`);
                for (const close of [() => closeSearch(page), () => search(page, "")]) {
                    await search(page, "washer");
                    // The second time it is still selected
                    if (await selected(page).count() === 0) await tap(page, foundRow(page, "boxes", "washer"));
                    await expect(foundRow(page, "boxes", "washer")).toHaveClass(/selected/);
                    await close();
                    await expectSelected(page, inBoxes("washer"));
                    await expect(inBoxes("washer")).toBeInViewport({ ratio: 1 });
                    expect(await deviceIds(panel(page).locator(".boxes .row.device"))).toEqual(["lights", "washer"]);
                    await expect(way(page).locator(".marker").first()).toBeVisible();
                }
                await closeSearch(page);

                await tapRoom(page, 0);
                for (const [id, count] of [["lamp", 1], ["kids_lamp", 0]] as const) {
                    await search(page, id);
                    await tap(page, foundRow(page, id === "lamp" ? "tree" : "boxes", id));
                    await expect(foundRow(page, id === "lamp" ? "tree" : "boxes", id)).toHaveClass(/selected/);
                    await closeSearch(page);
                    await expect(selected(page)).toHaveCount(count);
                    await expect(lines(page)).toHaveCount(count);
                }
            });

            test("another place in the panel ends it, a dashboard room's detail over the view doesn't", async ({ page }) => {
                await openPlan(page);
                const expectEnded = async (name: string) => {
                    await expect(panelTitle(page)).toHaveText(name);
                    await expect(field(page)).toHaveCount(0);
                    await expect(found(page)).toHaveCount(0);
                };
                // Also a dashboard room from the list
                await search(page, "garaz");
                await tap(page, found(page).locator(".row.room"));
                await expectEnded(garage.name);
                await expect(detail(page)).toHaveCount(0);
                await search(page, "lamp");
                await goBack(page);
                await expectEnded("Celý dům");
                await search(page, "lamp");
                await tapRoom(page, 0);
                await expectEnded(livingRoom.name);

                await search(page, "lamp");
                await page.evaluate(() => (window as any).__shp.el._openRoomDetail(2));
                await settle(page);
                await expect(detail(page)).toHaveCount(1);
                await goBack(page);
                await expect(detail(page)).toHaveCount(0);
                await expect(field(page)).toHaveValue("lamp");
                expect(await foundIds(page)).toEqual([["lights", "lamp"], ["lights", "kids_lamp"]]);
            });

            test("the entities of a dashboard room end it, with the selected device only where the open room lists it", async ({ page }) => {
                await openRoom(page);
                for (const [list, id, count] of [["tree", "lamp", 1], ["boxes", "kids_lamp", 0]] as const) {
                    await search(page, id);
                    await tap(page, foundRow(page, list, id));
                    await page.evaluate(() => (window as any).__shp.el._openRoomDetail(2));
                    await settle(page);
                    await page.evaluate(() => (window as any).__shp.el._openEntitiesView());
                    await settle(page);
                    await goBack(page);
                    await goBack(page);
                    await expect(panelTitle(page)).toHaveText(livingRoom.name);
                    await expect(field(page)).toHaveCount(0);
                    await expect(selected(page)).toHaveCount(count);
                    await expect(way(page).locator(".marker.selected-device")).toHaveCount(count);
                }
            });

            test("Esc closes it from the field and from a result, and returns the focus to the button", async ({ page }) => {
                await openRoom(page);
                await page.evaluate(() => {
                    (window as any).escapes = 0;
                    window.addEventListener("keydown", ({ key }) => { if (key === "Escape") (window as any).escapes++; });
                });
                const escapes = () => page.evaluate(() => (window as any).escapes);
                const tapInRest = async (...ids: string[]) => {
                    for (const id of ids) await tap(page, foundRow(page, "boxes", id));
                };
                for (const focus of [
                    async () => {},
                    () => tap(page, foundRow(page, "tree", "lamp")),
                    // The row above the tapped one goes away
                    () => tapInRest("lights", "kids_lamp"),
                    // The tapped row moves under another one
                    async () => {
                        await tapInRest("lights", "lamp");
                        await push(page, { "sensor.shp_lamp": power(5) });
                        await idle(page);
                        expect((await foundIds(page))[1]).toEqual(["lights", "kids_lamp", "lamp"]);
                    },
                ]) {
                    await search(page, "lamp");
                    await focus();
                    await page.keyboard.press("Escape");
                    await settle(page);
                    await expect(field(page)).toHaveCount(0);
                    await expect(found(page)).toHaveCount(0);
                    expect(await isFocused(openButton(page))).toBe(true);
                    expect(await escapes()).toBe(0);
                }
                // Not the panel's without a search
                await page.keyboard.press("Escape");
                expect(await escapes()).toBe(1);
            });

            test("the normal list keeps its unfolded rows, and without a word also the selected one among them", async ({ page }) => {
                await openRoom(page);
                await tap(page, panel(page).locator(".row.more"));
                await tap(page, row(page, "kids_lamp"));
                await search(page, " ");
                await expectSelected(page, row(page, "kids_lamp"));
                await closeSearch(page);
                await expectSelected(page, row(page, "kids_lamp"));

                await search(page, "gate");
                await expect(row(page, "kids_lamp")).toBeHidden();
                await closeSearch(page);
                await expect(row(page, "kids_lamp")).toBeVisible();
                await expect(selected(page)).toHaveCount(0);
            });

            test("a changed text lists from the top", async ({ page }) => {
                await page.setViewportSize({ width: 1280, height: 260 });
                await openRoom(page);
                await panel(page).evaluate((el) => { el.scrollTop = 60; });
                const scrollTop = () => panel(page).evaluate((el) => el.scrollTop);
                const place = async () => (await row(page, "sockets").boundingBox())!.y;
                const before = await place();
                await tap(page, openButton(page));
                expect(await place()).toBe(before);
                // Playwright scrolls to what it clicks
                await page.keyboard.press("Escape");
                await settle(page);
                expect(await place()).toBe(before);
                // Without a word the panel leaves the list where it is. Only by events, as Chrome scrolls a little to typed text.
                await tap(page, openButton(page));
                await panel(page).evaluate((el) => { el.scrollTop = 72; });
                expect(await place()).toBe(before);
                for (const text of [" ", "", " "]) {
                    await field(page).evaluate((input: HTMLInputElement, text) => {
                        input.value = text;
                        input.dispatchEvent(new InputEvent("input"));
                    }, text);
                    await settle(page);
                    expect(await place()).toBe(before);
                }
                await page.keyboard.press("Escape");
                await settle(page);
                expect(await place()).toBe(before);
                await search(page, "lamp");
                expect(await scrollTop()).toBe(0);

                // What a tap opens is shown too, also in the open room's part
                await page.setViewportSize({ width: 1280, height: 320 });
                await search(page, "lights");
                await tap(page, foundRow(page, "tree", "lights"));
                await expect(foundRow(page, "tree", "lights")).toBeInViewport({ ratio: 1 });
                await expect(found(page).locator(".tree .row.more")).toBeInViewport({ ratio: 1 });
            });

            test("a selection from the normal list is shown below the higher title", async ({ page }) => {
                await page.setViewportSize({ width: 1280, height: 400 });
                // With its rows the box is higher than the panel, so the result scrolls to its start
                const fans = Array.from({ length: 12 }, (_, index) => device(`fan_${index}`, [AREA_C], main));
                await setupElectricity(page, { tree: { ...ROOM_TREE, devices: [...ROOM_TREE.devices, ...fans] }, rooms: PLACED_ROOMS });
                await select(page, "electricity");
                await tap(page, boxRow(page, "boxes", "main"));
                await search(page, "main");
                const target = found(page).locator(".boxes .row.box");
                await expect(target).toHaveClass(/selected/);
                expect(await panel(page).evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
                const [header, box] = [(await panel(page).locator(".header").boundingBox())!, (await target.boundingBox())!];
                expect(box.y).toBeGreaterThanOrEqual(header.y + header.height);
                await expect(target).toBeInViewport({ ratio: 1 });
            });

            test("typing postpones the return to the normal plan", async ({ page }) => {
                const MINUTE = 60_000;
                await openPlan(page);
                await tap(page, openButton(page));
                await page.clock.runFor(1.5 * MINUTE);
                await page.keyboard.press("l");
                await page.clock.runFor(1.5 * MINUTE);
                expect(await electricityOpen(page)).toBe(true);
                await expect(field(page)).toHaveValue("l");
                await page.clock.runFor(0.6 * MINUTE);
                expect(await electricityOpen(page)).toBe(false);
            });
        });
    });

    test.describe("return to the normal plan", () => {
        const MINUTE = 60_000;
        const BOX_TREE = {
            ...TREE,
            boxes: [{ id: "main", displayName: "Main box", areaId: AREA_C, fedBy: "grid_line", backedUp: false }],
            devices: [device("pump", [AREA_A, AREA_B], { boxId: "main" })],
        };

        test("from the plan, after the last touch; no timer in the normal view", async ({ page }) => {
            await setupElectricity(page);
            expect(await returnTimerRuns(page)).toBe(false);
            await select(page, "electricity");
            expect(await returnTimerRuns(page)).toBe(true);

            await page.clock.runFor(1.5 * MINUTE);
            await page.mouse.click(5, 5);
            await page.clock.runFor(1.5 * MINUTE);
            expect(await electricityOpen(page)).toBe(true);
            await page.clock.runFor(0.6 * MINUTE);
            expect(await electricityOpen(page)).toBe(false);
            expect(await returnTimerRuns(page)).toBe(false);
        });

        test("from the rooms in the panel, and from a dashboard room and its entities over it, with one step back", async ({ page }) => {
            await setupElectricity(page, { options: { return_after: 1 } });
            await markPlanEntry(page);
            // Two rooms in the panel, then the dashboard room and its entities
            const steps = [["_openRoomDetail", 0], ["_openRoomDetail", 1], ["_openRoomDetail", 2], ["_openEntitiesView"]] as const;
            for (const count of [1, 2, 3, 4]) {
                await select(page, "electricity");
                for (const [method, index] of steps.slice(0, count)) {
                    await page.evaluate(({ method, index }) => (window as any).__shp.el[method](index), { method, index });
                    await settle(page);
                }
                await page.clock.runFor(1.1 * MINUTE);
                await settle(page);
                await expect(detail(page)).toHaveCount(0);
                await expect(panel(page)).toHaveCount(0);
                await expect(layer(page)).toHaveCount(0);
                expect(await electricityOpen(page)).toBe(false);
                await expectPlanEntry(page);

                // A room opened now closes with one press
                await openDetail(page);
                await goBack(page);
                await expect(detail(page)).toHaveCount(0);
                await expectPlanEntry(page);
            }
        });

        test("leaves the history entries of another plan card", async ({ page }) => {
            await setupElectricity(page, { options: { return_after: 1 } });
            await markPlanEntry(page);
            const pushOtherCardsEntry = () => page.evaluate(() => {
                const { cardEntries = 0 } = window.history.state;
                window.history.pushState({ view: "room-detail", cardEntries: cardEntries + 1 }, "");
            });
            // With nothing open in this card, then with a room under what the other one opened
            await select(page, "electricity");
            await pushOtherCardsEntry();
            await page.clock.runFor(1.1 * MINUTE);
            expect(await electricityOpen(page)).toBe(false);
            expect(await historyView(page)).toBe("room-detail");

            await goBack(page);
            await expectPlanEntry(page);
            await pushOtherCardsEntry();
            await select(page, "electricity");
            await tapRoom(page, 0);
            await select(page, "plan");
            await expect.poll(() => historyView(page)).toBe("room-detail");

            // Back from the other one's room keeps the open one, and the cross stops at the other one's
            const cardEntries = () => page.evaluate(() => window.history.state?.cardEntries);
            await select(page, "electricity");
            await tapRoom(page, 0);
            await pushOtherCardsEntry();
            await goBack(page);
            await expect(panelTitle(page)).toHaveText(livingRoom.name);
            await pushOtherCardsEntry();
            await tapRoom(page, 1);
            expect(await cardEntries()).toBe(4);
            await tap(page, panel(page).locator(".close"));
            await expect(panelTitle(page)).toHaveText("Celý dům");
            await expect.poll(cardEntries).toBe(3);

            // A real second card keeps its room, opened over this card's or between them
            await page.evaluate(() => {
                const { el, last } = (window as any).__shp;
                const other = document.createElement("scalable-house-plan") as any;
                other.setConfig({ ...el.config, electricity_view: { position: "hidden" } });
                other.hass = last;
                document.body.append(other);
                (window as any).otherCard = other;
            });
            const otherCardsRoom = () => page.evaluate(() => (window as any).otherCard._selectedRoomIndex);
            const returnInTime = () => page.clock.runFor(1.1 * MINUTE);
            for (const leave of [returnInTime, () => select(page, "plan")]) {
                for (const isBetween of [false, true]) {
                    await markPlanEntry(page);
                    await select(page, "electricity");
                    await tapRoom(page, 0);
                    await page.evaluate(() => (window as any).otherCard._openRoomDetail(0));
                    if (isBetween) {
                        await page.evaluate(() => {
                            (window as any).__shp.el._openRoomDetail(2);
                            (window as any).__shp.el._openEntitiesView();
                        });
                        // The plan button is in the room, not in its entities
                        if (leave !== returnInTime) await goBack(page);
                    }
                    await leave();
                    await settle(page);
                    expect(await electricityOpen(page)).toBe(false);
                    await expect.poll(cardEntries).toBe(2);
                    expect(await otherCardsRoom()).toBe(0);
                    await goBack(page);
                    expect(await otherCardsRoom()).toBe(null);
                }
            }
        });

        test("never with 0", async ({ page }) => {
            await setupElectricity(page, { options: { return_after: 0 } });
            await select(page, "electricity");
            expect(await returnTimerRuns(page)).toBe(false);
            await page.clock.runFor(60 * MINUTE);
            expect(await electricityOpen(page)).toBe(true);
        });

        test("follows a changed return_after at once", async ({ page }) => {
            await setupElectricity(page, { options: { return_after: 1 } });
            await select(page, "electricity");
            await setConfig(page, { return_after: 0 });
            await page.clock.runFor(10 * MINUTE);
            expect(await electricityOpen(page)).toBe(true);
            await setConfig(page, { return_after: 1 });
            await page.clock.runFor(1.1 * MINUTE);
            expect(await electricityOpen(page)).toBe(false);
        });

        test("not in the editor", async ({ page }) => {
            await setupElectricity(page);
            await select(page, "electricity");
            await page.evaluate(() => { (window as any).__shp.el.preview = true; });
            await page.clock.runFor(10 * MINUTE);
            expect(await electricityOpen(page)).toBe(true);
        });

        test("waits while Helman's detail is open", async ({ page }) => {
            await setupElectricity(page);
            await select(page, "electricity");
            await tapRoom(page, 0);
            await page.evaluate((entityId) => (window as any).__shp.el.shadowRoot.querySelector("electricity-panel-shp")
                .dispatchEvent(new CustomEvent("hass-more-info", { detail: { entityId }, bubbles: true, composed: true })), LIGHT);
            await settle(page);
            const helmanDetail = page.locator("helman-entity-detail");
            await expect(helmanDetail).toHaveCount(1);
            expect(await returnTimerRuns(page)).toBe(false);
            await panelTitle(page).click();
            await page.clock.runFor(10 * MINUTE);
            await expect(panelTitle(page)).toHaveText(livingRoom.name);

            await helmanDetail.evaluate((el) => el.dispatchEvent(new CustomEvent("closed")));
            await settle(page);
            await page.clock.runFor(1.9 * MINUTE);
            expect(await electricityOpen(page)).toBe(true);
            await page.clock.runFor(0.2 * MINUTE);
            expect(await electricityOpen(page)).toBe(false);
        });

        test("waits while a Home Assistant dialog covers the room, which it keeps with the selected device", async ({ page }) => {
            await setupElectricity(page);
            await markPlanEntry(page);
            await select(page, "electricity");
            await tapRoom(page, 0);
            await tap(page, panel(page).locator(".device[data-device-id=tv]"));
            // One dialog over another; the first one still covers the room when the second one closes
            await openDialogEntry(page);
            await openDialogEntry(page);
            await page.evaluate(async () => {
                const popped = new Promise((resolve) => window.addEventListener("popstate", resolve, { once: true }));
                window.history.back();
                // Home Assistant leaves the entry of a dialog that is not really open
                window.history.back = () => {};
                await popped;
                delete (window.history as Partial<History>).back;
            });
            await settle(page);
            await page.clock.runFor(3 * MINUTE);
            expect(await electricityOpen(page)).toBe(true);
            await expect(panelTitle(page)).toHaveText(livingRoom.name);
            await goBack(page);
            expect(await historyView(page)).toBe("electricity-room");
            await expect(panelTitle(page)).toHaveText(livingRoom.name);
            await expect(panel(page).locator(".selected")).toHaveCount(1);
            await page.clock.runFor(2 * MINUTE);
            expect(await electricityOpen(page)).toBe(false);
            await expectPlanEntry(page);
        });

        test("does not wait under a dialog over the house, whose selection a closed dialog keeps", async ({ page }) => {
            await setupElectricity(page, { tree: BOX_TREE });
            await markPlanEntry(page);
            await select(page, "electricity");
            await tap(page, panel(page).locator(".boxes .row.box"));
            await tap(page, panel(page).locator(".boxes .device"));
            await openDialogEntry(page);
            await goBack(page);
            await expect(panel(page).locator(".boxes .device.selected")).toHaveCount(1);
            await openDialogEntry(page);
            await page.clock.runFor(2.1 * MINUTE);
            expect(await electricityOpen(page)).toBe(false);
            expect(await page.evaluate(() => window.history.state.dialog)).toBeTruthy();
        });

        test("waits under a dialog over the power shared between rooms, which stays open with the selected device", async ({ page }) => {
            await setupElectricity(page, { tree: BOX_TREE });
            await markPlanEntry(page);
            await select(page, "electricity");
            await tap(page, panel(page).locator(".row.shared"));
            await tap(page, panel(page).locator(".tree .device"));
            await openDialogEntry(page);
            await page.clock.runFor(3 * MINUTE);
            expect(await electricityOpen(page)).toBe(true);
            await goBack(page);
            await expect(panel(page).locator(".close")).toHaveCount(1);
            await expect(panel(page).locator(".tree .device.selected")).toHaveCount(1);
            await page.clock.runFor(2.1 * MINUTE);
            expect(await electricityOpen(page)).toBe(false);
            await expectPlanEntry(page);
            expect(await serviceCalls(page)).toEqual([]);
        });

        test("Back from a dashboard room's entities and detail keeps the room and the selected device", async ({ page }) => {
            await setupElectricity(page);
            const entities = page.locator("scalable-house-plan-entities");
            await markPlanEntry(page);
            await select(page, "electricity");
            await tapRoom(page, 0);
            await tap(page, panel(page).locator(".device[data-device-id=tv]"));
            await page.evaluate(() => (window as any).__shp.el._openRoomDetail(2));
            await settle(page);
            await page.evaluate(() => (window as any).__shp.el._openEntitiesView());
            await openDialogEntry(page);
            await page.clock.runFor(3 * MINUTE);
            expect(await electricityOpen(page)).toBe(true);
            await goBack(page);
            expect(await historyView(page)).toBe("room-entities");
            await expect(entities).toHaveCount(1);

            await goBack(page);
            await expect(detail(page)).toHaveCount(1);
            await goBack(page);
            await expect(detail(page)).toHaveCount(0);
            await expect(panelTitle(page)).toHaveText(livingRoom.name);
            await expect(panel(page).locator(".selected")).toHaveCount(1);
            await expect(page.locator("electricity-highlight-shp .marker")).toHaveCount(1);
            await goBack(page);
            await expect(panelTitle(page)).toHaveText("Celý dům");
            await expectPlanEntry(page);
        });
    });
});

test.describe("Scalable House Plan - gate touch controls", () => {
    test.use({ hasTouch: true });

    test("touching a gate button calls its cover service", async ({ page }) => {
        const [livingRoom, ...otherRooms] = FIXTURE_CARD.rooms;
        await setupPlan(page, {
            rooms: [
                {
                    ...livingRoom,
                    entities: [
                        { entity: LIGHT, plan: { left: 50, top: 50, element: { type: "custom:gate-buttons-shp", orientation: "horizontal" } } },
                    ],
                },
                ...otherRooms,
            ],
        });
        await push(page, { [LIGHT]: { state: "closed" } });
        await idle(page);
        await openDetail(page);

        await page.evaluate(() => {
            const shp = (window as any).__shp;
            shp.moreInfo = [];
            shp.el.addEventListener("hass-more-info", (event: Event) => {
                shp.moreInfo.push((event as CustomEvent).detail.entityId);
            });
        });

        const button = page.locator("gate-buttons-shp ha-button").last();
        await expect(button).toBeVisible();
        const bounds = await button.boundingBox();
        if (!bounds) throw new Error("gate button has no touch target");
        await page.touchscreen.tap(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
        await page.clock.runFor(350);

        const result = await page.evaluate(() => {
            const shp = (window as any).__shp;
            return { calls: shp.calls.map((call: any) => call.args), moreInfo: shp.moreInfo };
        });
        expect(result).toEqual({
            calls: [["cover", "open_cover", { entity_id: LIGHT }]],
            moreInfo: [],
        });
    });
});

test.describe("Scalable House Plan - realtime_updates editor switch", () => {
    test("writes the realtime_updates option", async ({ page }) => {
        await openTestDashboard(page);
        await provisionTestDashboard(page);
        await openTestDashboard(page);
        await enterDashboardEditMode(page);
        await openCardEditor(page);

        const editor = page.locator("scalable-house-plan-editor");
        // Expand the basic configuration section (first collapsible section).
        await editor.locator(".config-section .section-header").first().click();
        const toggle = editor.locator('ha-formfield[label^="Aktualizace v reálném čase"] ha-switch');
        await toggle.click();

        const value = await editor.evaluate((el: any) => el._config.realtime_updates);
        expect(value).toBe(true);
    });
});

test.describe("Scalable House Plan - electricity view editor", () => {
    test("writes the electricity_view options", async ({ page }) => {
        await openTestDashboard(page);
        // Options left empty or incomplete in YAML show their defaults
        await provisionTestDashboard(page, buildDashboardConfig({ ...CLEAN_CARD_CONFIG, electricity_view: { position: null, offset_y: 0, limits: [50] } }));
        await openTestDashboard(page);
        await enterDashboardEditMode(page);
        await openCardEditor(page);

        const editor = page.locator("scalable-house-plan-editor");
        await editor.locator(".section-header").filter({ hasText: "Pohled na elektřinu" }).click();
        const section = editor.locator(".electricity-view");
        await section.getByText("Vlevo nahoře").click();
        const [offsetX, offsetY] = ["offset_x", "offset_y"].map((option) => section.locator(`[data-option=${option}] input`));
        await expect(offsetX).toHaveValue("2%");
        await expect(offsetY).toHaveValue("0");
        await offsetX.fill("100");
        await offsetY.fill("5 %");
        // Not saved
        await offsetX.fill("px");
        await section.locator("[data-option=show_power] ha-switch").click();
        await section.locator("[data-option=return_after]").locator("input[type=number], [role=spinbutton]").first().fill("7");
        await section.locator(".limits input").nth(1).fill("400");

        await expect.poll(() => editor.evaluate((el: any) => el._config.electricity_view)).toEqual({
            position: "top_left", offset_x: 100, offset_y: "5%", show_power: false, return_after: 7, limits: [50, 400, 1000],
        });
    });
});
