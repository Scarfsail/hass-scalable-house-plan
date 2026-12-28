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
        housePower: { entityId: "sensor.shp_house", sign: -1 }, houseModeEntityId: null, houseModes: [], boxes: [] as object[],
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
    const floatingBar = (page: Page) => page.locator(".electricity-bar");
    const layer = (page: Page) => page.locator("electricity-layer-shp");
    const labels = (page: Page) => layer(page).locator(".power");
    const detail = (page: Page) => page.locator("scalable-house-plan-detail");
    const electricityOpen = (page: Page) => page.evaluate(() => (window as any).__shp.el._electricityView as boolean);
    const serviceCalls = (page: Page) => page.evaluate(() => (window as any).__shp.calls.map((call: any) => call.args));
    const historyView = (page: Page) => page.evaluate(() => window.history.state?.view);
    const returnTimerRuns = (page: Page) => page.evaluate(() => (window as any).__shp.el._returnTimer !== undefined);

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

    async function select(page: Page, button: "plan" | "electricity"): Promise<void> {
        await toggle(page).locator(`.${button}`).click();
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

    /** The browser's back button. */
    async function goBack(page: Page): Promise<void> {
        await page.evaluate(async () => {
            const popped = new Promise((resolve) => window.addEventListener("popstate", resolve, { once: true }));
            window.history.back();
            await popped;
        });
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
        await expect(layer(page)).toHaveCount(1);
        await floatingBar(page).locator(".shared-power").click();
        await expect(page.locator("electricity-shared-shp")).toHaveCount(1);
        await setConfig(page, { position: "hidden" });
        await expect(layer(page)).toHaveCount(0);
        expect(await returnTimerRuns(page)).toBe(false);

        // Brought back by an option left empty, the view opens without the list
        await setConfig(page, { position: null, limits: null });
        await select(page, "electricity");
        await expect(layer(page)).toHaveCount(1);
        await expect(page.locator("electricity-shared-shp")).toHaveCount(0);
    });

    test("the switch sits in every corner with its offsets, and shows the house's power", async ({ page }) => {
        await setupElectricity(page);
        await expect(toggle(page)).toHaveText("1.6 kW");
        const card = (await page.locator("scalable-house-plan").first().boundingBox())!;
        const distances = async () => {
            const box = (await toggle(page).boundingBox())!;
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

        // Also beside the shared power, which is on the inner side
        await select(page, "electricity");
        for (const vertical of ["top", "bottom"] as const) {
            for (const horizontal of ["left", "right"] as const) {
                await setConfig(page, { position: `${vertical}_${horizontal}`, offset_x: 10, offset_y: 20 });
                const corner = await distances();
                expect(corner[horizontal]).toBeCloseTo(10, 0);
                expect(corner[vertical]).toBeCloseTo(20, 0);
            }
        }
    });

    test("the plan: colours, labels, dashboard rooms and the shared power", async ({ page }) => {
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

        const shared = floatingBar(page).locator(".shared-power");
        await expect(shared).toContainText("18 W");
        await shared.click();
        const list = page.locator("electricity-shared-shp .device");
        await expect(list).toHaveCount(1);
        await expect(list).toContainText("pump");
        await expect(list).toContainText(`${AREA_A}, ${AREA_B}`);
        await page.locator("electricity-shared-shp .close").click();
        await expect(list).toHaveCount(0);

        await select(page, "plan");
        await expect(rooms).toHaveCount(3);
        await expect(rooms.first().locator("state-icon-shp")).toHaveCount(1);
        await expect(layer(page)).toHaveCount(0);
        await expect(shared).toHaveCount(0);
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

    test("the view carries over into a room and back", async ({ page }) => {
        await setupElectricity(page);
        await select(page, "electricity");
        await openDetail(page);
        await expect(toggle(page)).toHaveCount(1);
        await expect(toggle(page).locator(".electricity")).toHaveAttribute("aria-pressed", "true");
        await expect(toggle(page)).toHaveText("≈ 139 W");
        await expect(detail(page).locator("electricity-panel-shp")).toHaveCount(1);
        await expect(detail(page).locator("state-icon-shp")).toHaveCount(0);
        await closeDetail(page);
        await expect(layer(page)).toHaveCount(1);

        // Switched in the room, it is switched on the plan too
        await openDetail(page);
        await select(page, "plan");
        await expect(detail(page).locator("electricity-panel-shp")).toHaveCount(0);
        await expect(detail(page).locator("state-icon-shp")).toHaveCount(1);
        await closeDetail(page);
        await expect(layer(page)).toHaveCount(0);
    });

    test("a phone-wide room header keeps the back button, the badge and the switch inside", async ({ page }) => {
        await page.setViewportSize({ width: 360, height: 740 });
        await setupElectricity(page, { rooms: [{ ...ROOMS[0], name: "Children's bedroom upstairs" }, ...ROOMS.slice(1)] });
        await select(page, "electricity");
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
        await expect(toggle(page)).toHaveText("≈ 70 W");

        // An open room without the switch
        expect(await computations(async () => {
            await setConfig(page, { position: "hidden" });
            await publish(90)();
        })).toBe(0);
        await expect(detail(page)).toHaveCount(1);
    });

    test("tap and hold on a room make no service call", async ({ page }) => {
        await setupElectricity(page);
        const center = await (async () => {
            await select(page, "electricity");
            return roomCenter(page, 0);
        })();
        const hold = async () => {
            await page.mouse.move(...center);
            await page.mouse.down();
            await page.clock.runFor(600);
            await page.mouse.up();
            await settle(page);
        };

        await hold();
        await expect(detail(page)).toHaveCount(0);
        await page.mouse.click(...center);
        await settle(page);
        await expect(detail(page)).toHaveCount(1);
        expect(await serviceCalls(page)).toEqual([]);

        // The same hold on the normal plan toggles the room's light
        await closeDetail(page);
        await select(page, "plan");
        await hold();
        expect(await serviceCalls(page)).toEqual([["light", "turn_on", { entity_id: LIGHT }]]);
    });

    test("a room with detail_view opens in this card from the electricity view only", async ({ page }) => {
        const [usualRoom, clickableRoom, dashboardRoom] = ROOMS;
        await setupElectricity(page, { rooms: [{ ...usualRoom, detail_view: DETAIL_VIEW }, clickableRoom, dashboardRoom] });
        await select(page, "electricity");
        const center = await roomCenter(page, 0);
        // The second one has elements_clickable_on_overview too
        for (const index of [0, 1]) {
            await tapRoom(page, index);
            await expect(detail(page)).toHaveCount(1);
            expect(await historyView(page)).toBe("room-detail");
            await closeDetail(page);
        }
        expect(await serviceCalls(page)).toEqual([]);

        await select(page, "plan");
        expect(page.url()).not.toContain(DETAIL_VIEW);
        await page.mouse.click(...center);
        await expect(page).toHaveURL(DETAIL_VIEW);
        await expect(detail(page)).toHaveCount(0);
    });

    test("in Editor mode a tapped room stays open when the config changes", async ({ page }) => {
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
        await preview.locator("electricity-switch-shp .electricity").click();
        await preview.locator("electricity-layer-shp .room").first().click();
        await expect(preview.locator("scalable-house-plan-detail")).toHaveCount(1);
        expect(await editor.evaluate((el: any) => el._previewRoomIndex)).toBe(0);

        await editor.evaluate((el: any) => el._configChanged());
        await preview.evaluate((el: any) => el.updateComplete);
        await expect(preview.locator("scalable-house-plan-detail")).toHaveCount(1);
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

        const panel = (page: Page) => page.locator("electricity-panel-shp");
        const row = (page: Page, id: string) => panel(page).locator(`.row[data-device-id=${id}]`);
        const icons = (page: Page) => page.locator("electricity-room-shp .device");
        const icon = (page: Page, id: string) => page.locator(`electricity-room-shp [data-device-id=${id}]`);
        const branch = (page: Page) => page.locator(".branch");
        const highlight = (page: Page) => page.locator("electricity-highlight-shp");
        const highlightLabel = (page: Page) => page.locator(".plan-highlight");
        const deviceIds = (rows: Locator) => rows.evaluateAll((items) => items.map((item) => (item as HTMLElement).dataset.deviceId));

        async function openPlan(page: Page, rooms = PLACED_ROOMS as object[]): Promise<void> {
            await setupElectricity(page, { tree: ROOM_TREE, rooms });
            await push(page, ROOM_STATES);
            await idle(page);
            await select(page, "electricity");
        }

        async function openRoom(page: Page): Promise<void> {
            await openPlan(page);
            await tapRoom(page, 0);
            await expect(panel(page)).toHaveCount(1);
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

        test("a tap selects both ways, and a breaker marks all its icons", async ({ page }) => {
            await openRoom(page);
            const marked = page.locator("electricity-room-shp .marked");
            const onWay = panel(page).locator(".on-way");
            expect(await deviceIds(panel(page).locator(".row.device"))).toEqual(["lights", "lamp", "sockets", "first", "second", "gate"]);
            await expect(detail(page).locator("scalable-house-plan-room")).toHaveCount(0);

            await tap(page, row(page, "lamp"));
            expect(await deviceIds(marked)).toEqual(["lamp"]);
            // Its box, its breaker and itself
            await expect(onWay).toHaveCount(3);
            await expect(panel(page).locator(".buttons button")).toHaveCount(1);

            await tap(page, row(page, "sockets"));
            expect(await deviceIds(marked)).toEqual(["first", "gate"]);
            await expect(panel(page).locator(".buttons button")).toHaveCount(2);

            await tap(page, icon(page, "lamp"));
            await expect(row(page, "lamp")).toHaveClass(/selected/);
            expect(await deviceIds(marked)).toEqual(["lamp"]);

            // An entity that two devices share selects the first
            await tap(page, icon(page, "first"));
            await expect(row(page, "first")).toHaveClass(/selected/);
            await tap(page, row(page, "second"));
            expect(await deviceIds(marked)).toEqual(["first"]);

            await tap(page, row(page, "second"));
            await expect(marked).toHaveCount(0);
            await expect(onWay).toHaveCount(0);
        });

        test("a tapped icon scrolls the tree to its row, also again", async ({ page }) => {
            await page.setViewportSize({ width: 1280, height: 420 });
            await openRoom(page);
            const scrollTop = () => panel(page).evaluate((el) => el.scrollTop);
            expect(await scrollTop()).toBe(0);
            for (let i = 0; i < 2; i++) {
                await tap(page, icon(page, "gate"));
                expect(await scrollTop()).toBeGreaterThan(0);
                await expect(row(page, "gate")).toBeInViewport({ ratio: 1 });
                await panel(page).evaluate((el) => { el.scrollTop = 0; });
            }
        });

        test("icons keep the places of their elements, a gate's too", async ({ page }) => {
            await openPlan(page);
            await select(page, "plan");
            await openDetail(page);
            // The same scale for both: the space beside the panel, without its margin
            const centers = async (places: Locator) => places.evaluateAll((items) => items.map((item) => {
                const [box, room] = [item, item.parentElement!].map((el) => el.getBoundingClientRect());
                return [(box.x - room.x) / room.width, (room.right - box.right) / room.width];
            }));
            const elements = await centers(detail(page).locator(".elements-container > .element-wrapper"));
            await select(page, "electricity");
            const places = await centers(page.locator("electricity-room-shp .place"));
            expect(await deviceIds(icons(page))).toEqual(["lamp", "first", "gate"]);
            expect(places[0][0]).toBeCloseTo(elements[0][0], 2);
            expect(places[1][0]).toBeCloseTo(elements[1][0], 2);
            // Placed from the right
            expect(places[2][1]).toBeCloseTo(elements[2][1], 2);
            await expect(icon(page, "gate").locator("ha-state-icon")).toHaveCount(1);
            await expect(icon(page, "gate").locator(".value")).toHaveText("0 W");
        });

        test("tap and hold on an icon and on a row make no service call", async ({ page }) => {
            await openRoom(page);
            for (const target of [icon(page, "lamp"), icon(page, "gate"), row(page, "lamp"), row(page, "sockets"), row(page, "gate")]) {
                await tap(page, target);
                const box = (await target.boundingBox())!;
                await hold(page, box.x + box.width / 2, box.y + box.height / 2);
            }
            expect(await serviceCalls(page)).toEqual([]);
            await expect(page.locator("helman-entity-detail")).toHaveCount(0);
        });

        test("Details opens Helman's detail, also for the second of two that share a switch", async ({ page }) => {
            await openRoom(page);
            const helmanDetail = page.locator("helman-entity-detail");
            for (const id of ["second", "first", "lights"]) {
                await tap(page, row(page, id));
                await tap(page, panel(page).locator(".details"));
                await expect(helmanDetail).toHaveJSProperty("entityId", `sensor.shp_${id}`);
                await helmanDetail.evaluate((el) => el.dispatchEvent(new CustomEvent("closed")));
                await settle(page);
                await expect(helmanDetail).toHaveCount(0);
            }
        });

        test("a dashboard room opened through a box shows its electricity, and Back leads to the plan", async ({ page }) => {
            await openPlan(page);
            await page.evaluate(() => window.history.replaceState({ plan: true }, ""));
            // From the plan it is the usual room, with its elements
            await page.evaluate(() => (window as any).__shp.el._openRoomDetail(2));
            await settle(page);
            await expect(panel(page)).toHaveCount(0);
            await expect(detail(page).locator("scalable-house-plan-room state-icon-shp")).toHaveCount(1);
            await goBack(page);

            await tapRoom(page, 0);
            await tap(page, row(page, "lamp"));
            await tap(page, panel(page).locator("button.box", { hasText: /^\s*Main box/ }));
            await expect(panel(page)).toHaveCount(1);
            // Its light is only on the plan
            expect(await deviceIds(panel(page).locator(".row.device"))).toEqual(["washer", garage.entities[0].entity]);
            await expect(panel(page).locator(".buttons")).toHaveCount(0);
            await expect(detail(page).locator("scalable-house-plan-room")).toHaveCount(0);

            // The box of this room lists what it feeds, which leads to the next room
            await tap(page, panel(page).locator(".boxes button.box"));
            expect(await deviceIds(panel(page).locator(".boxes .row.device"))).toEqual(["lights", "washer"]);
            // The same breaker again, selected only where it was tapped
            await tap(page, panel(page).locator(".boxes .row[data-device-id=washer]"));
            await expect(panel(page).locator(".selected")).toHaveCount(1);
            await tap(page, panel(page).locator("button.box", { hasText: "Sub box" }));
            await expect(detail(page).locator(".room-name")).toHaveText("Kids' room");
            expect(await historyView(page)).toBe("room-detail");
            expect(await serviceCalls(page)).toEqual([]);

            await goBack(page);
            await expect(detail(page)).toHaveCount(0);
            await expect(layer(page)).toHaveCount(1);
            expect(await page.evaluate(() => window.history.state?.plan)).toBe(true);
        });

        test("Show on the plan marks the rooms of a breaker and of a box, and closes again", async ({ page }) => {
            await openPlan(page);
            await expect(layer(page).locator(".box")).toHaveCount(1);  // Not in the dashboard room
            const marked = () => highlight(page).locator(".room").evaluateAll((items) => items.map((item) => (item as SVGElement).dataset.roomIndex));

            await tapRoom(page, 0);
            await tap(page, row(page, "sockets"));
            await tap(page, panel(page).locator(".show-on-plan"));
            await expect(detail(page)).toHaveCount(0);
            await expect.poll(() => historyView(page)).toBeUndefined();
            expect(await marked()).toEqual(["0"]);
            await expect(highlight(page).locator(".to-box")).toHaveCount(1);
            await expect(highlight(page).locator(".to-room")).toHaveCount(1);
            await expect(highlight(page).locator(".box")).toHaveCount(2);
            await expect(highlightLabel(page)).toContainText("sockets: Main box › Sub box › ");
            await expect(labels(page)).toHaveCount(0);

            // The rooms can still be opened
            await tapRoom(page, 0);
            await expect(panel(page)).toHaveCount(1);
            await tap(page, panel(page).locator("button.box", { hasText: /^\s*Main box/ }));
            await tap(page, panel(page).locator(".boxes button.box"));
            await tap(page, panel(page).locator(".show-on-plan"));
            // Its own devices' rooms and, through the box below it, the living room
            expect(await marked()).toEqual(["0", "1", "2"]);
            await expect(highlight(page).locator(".to-box")).toHaveCount(0);

            await tap(page, highlightLabel(page));
            await expect(highlight(page)).toHaveCount(0);
            await expect(highlightLabel(page)).toHaveCount(0);
            await expect(layer(page)).toHaveCount(1);
        });

        test("a hold on a box marker does nothing, the rest of its dashboard room keeps its controls", async ({ page }) => {
            await openPlan(page);
            await push(page, { "light.svetlo_garaz": { state: "off" } });
            await idle(page);
            await tapRoom(page, 0);
            await tap(page, row(page, "lights"));
            await tap(page, panel(page).locator(".show-on-plan"));
            const marker = (await highlight(page).locator(".box").boundingBox())!;
            const center = [marker.x + marker.width / 2, marker.y + marker.height / 2] as const;
            await hold(page, ...center);
            await page.mouse.click(...center);
            await settle(page);
            expect(await serviceCalls(page)).toEqual([]);
            await expect(detail(page)).toHaveCount(0);

            await hold(page, marker.x - 30, marker.y);
            expect(await serviceCalls(page)).toEqual([["light", "turn_on", { entity_id: "light.svetlo_garaz" }]]);
        });

        test("the labels of icons at every edge of the room are in the picture", async ({ page }) => {
            const [name, entity] = ["A lamp with a long name", (id: string) => `light.shp_${id}`];
            // The room is 400 x 300, an icon 40 x 40
            const places: Record<string, object> = {
                left: { left: 0, top: 100 }, top: { left: 180, top: 0 }, right: { right: 0, top: 100 },
                bottom: { left: 180, bottom: 0 }, corner: { left: 360, top: 260 }, opposite: { right: 360, bottom: 260 },
            };
            const lamps = Object.keys(places).map((id) => device(id, [], { name, switchEntityId: entity(id), entityIds: [entity(id)] }));
            await setupElectricity(page, {
                tree: { ...TREE, devices: [breaker("lights", [], { children: lamps })] },
                rooms: [{ ...ROOMS[0], entities: Object.entries(places).map(([id, plan]) => ({ entity: entity(id), plan })) }],
            });
            await push(page, { "switch.shp_lights": { state: "on" }, "sensor.shp_lights": power(64) });
            await idle(page);
            await select(page, "electricity");
            await openDetail(page);
            // The breaker is only above them, and has no rooms to count
            await expect(row(page, "lights").locator(".note")).toHaveText("64 W");

            for (const [width, height] of [[1200, 720], [1200, 420], [790, 720], [390, 800]]) {
                for (const ratio of [0, 0.25, 1]) {
                    await page.setViewportSize({ width: 1500, height });
                    await setCardWidth(page, width);
                    await page.evaluate((element_detail_scale_ratio) => {
                        const el = (window as any).__shp.el;
                        el.setConfig({ ...el.config, element_detail_scale_ratio });
                    }, ratio);
                    await settle(page);
                    if (width < 800) await tap(page, detail(page).locator(".tab-room"));
                    await expect(icons(page)).toHaveCount(lamps.length);
                    const visible = (await detail(page).locator(".electricity > .picture").boundingBox())!;
                    for (const label of await icons(page).locator(".value, .name").all()) {
                        const box = (await label.boundingBox())!;
                        const message = `${await label.textContent()} at ${width} x ${height}, ratio ${ratio}`;
                        expect(box.x, message).toBeGreaterThanOrEqual(visible.x);
                        expect(box.y, message).toBeGreaterThanOrEqual(visible.y);
                        expect(box.x + box.width, message).toBeLessThanOrEqual(visible.x + visible.width);
                        expect(box.y + box.height, message).toBeLessThanOrEqual(visible.y + visible.height);
                    }
                }
            }
        });

        test("the selection and the marked rooms are gone after the return to the normal plan", async ({ page }) => {
            await openRoom(page);
            await tap(page, row(page, "lights"));
            await select(page, "plan");
            await expect(detail(page).locator("scalable-house-plan-room")).toHaveCount(1);
            await select(page, "electricity");
            await expect(panel(page).locator(".selected")).toHaveCount(0);

            await tap(page, row(page, "lights"));
            await tap(page, panel(page).locator(".show-on-plan"));
            await expect(highlight(page)).toHaveCount(1);
            await page.clock.runFor(2.1 * 60_000);
            await settle(page);
            expect(await electricityOpen(page)).toBe(false);
            await select(page, "electricity");
            await expect(highlight(page)).toHaveCount(0);
        });

        test("nothing is drawn again while nothing changed", async ({ page }) => {
            await openRoom(page);
            await tap(page, row(page, "lamp"));
            const renders = await page.evaluate(async () => {
                const shp = (window as any).__shp;
                let count = 0;
                for (const tag of ["electricity-panel-shp", "electricity-tree-shp"]) {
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

        test("below 800 px of the card's width the list is first, and Room shows only the selected branch", async ({ page }) => {
            await openPlan(page);
            await setCardWidth(page, 790);
            await openDetail(page);
            await expect(panel(page)).toBeVisible();
            await expect(icons(page)).toHaveCount(0);

            // Only a device with an icon can be shown in the room
            await tap(page, row(page, "sockets"));
            await expect(panel(page).locator(".show-in-room")).toHaveCount(0);
            await tap(page, row(page, "lamp"));
            await tap(page, panel(page).locator(".show-in-room"));
            await expect(panel(page)).toBeHidden();
            expect(await deviceIds(page.locator("electricity-room-shp .marked"))).toEqual(["lamp"]);
            expect(await deviceIds(branch(page).locator(".row"))).toEqual([undefined, "lights", "lamp"]);

            await tap(page, icon(page, "gate"));
            expect(await deviceIds(branch(page).locator(".row"))).toEqual([undefined, "sockets", "gate"]);
            await tap(page, branch(page).locator(".show-in-list"));
            await expect(branch(page)).toHaveCount(0);
            await expect(row(page, "gate")).toHaveClass(/selected/);
            await expect(row(page, "gate")).toBeInViewport();

            // Back from the normal plan the list is first again
            const [listTab, roomTab] = [detail(page).locator(".tab-list"), detail(page).locator(".tab-room")];
            await tap(page, roomTab);
            await select(page, "plan");
            await select(page, "electricity");
            await expect(listTab).toHaveAttribute("aria-selected", "true");

            // Another room opens on it too
            await tap(page, row(page, "lamp"));
            await tap(page, roomTab);
            await tap(page, branch(page).locator("button.box"));
            await expect(listTab).toHaveAttribute("aria-selected", "true");

            // A device selected in a box of the room, and back to it
            const inBox = panel(page).locator(".boxes .row[data-device-id=washer]");
            await tap(page, panel(page).locator(".boxes button.box"));
            await tap(page, inBox);
            await tap(page, roomTab);
            expect(await deviceIds(branch(page).locator(".row"))).toEqual([undefined, "washer"]);
            await expect(branch(page).locator(".selected")).toHaveCount(1);
            await expect(branch(page).locator(".details")).toHaveCount(1);
            await tap(page, branch(page).locator(".show-in-list"));
            await expect(inBox).toHaveClass(/selected/);
            await expect(inBox).toBeInViewport();
            await expect(panel(page).locator(".selected")).toHaveCount(1);
            expect(await serviceCalls(page)).toEqual([]);
        });

        test("from 800 px the tree is beside the room, and a tap on the background goes back", async ({ page }) => {
            await openPlan(page);
            await setCardWidth(page, 800);
            await openDetail(page);
            await expect(detail(page).locator(".tabs")).toHaveCount(0);
            const [picture, tree] = [(await page.locator("electricity-room-shp").boundingBox())!, (await panel(page).boundingBox())!];
            expect(tree.width).toBe(380);
            expect(picture.x + picture.width).toBeLessThanOrEqual(tree.x);

            // The room itself doesn't take it for the background
            await page.mouse.click(picture.x + 5, picture.y + 5);
            await settle(page);
            await expect(detail(page)).toHaveCount(1);
            await page.mouse.click(picture.x + 5, picture.y - 10);
            await settle(page);
            await expect(detail(page)).toHaveCount(0);
        });
    });

    test.describe("return to the normal plan", () => {
        const MINUTE = 60_000;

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

        test("from a room and from its entities, with the back button working afterwards", async ({ page }) => {
            await setupElectricity(page, { options: { return_after: 1 } });
            for (const entities of [false, true]) {
                await select(page, "electricity");
                await tapRoom(page, 0);
                if (entities) {
                    await page.evaluate(() => (window as any).__shp.el._openEntitiesView());
                    await settle(page);
                }
                await page.clock.runFor(1.1 * MINUTE);
                await settle(page);
                await expect(detail(page)).toHaveCount(0);
                await expect(layer(page)).toHaveCount(0);
                expect(await electricityOpen(page)).toBe(false);
                await expect.poll(() => historyView(page)).toBeUndefined();

                // A room opened now closes with one press
                await openDetail(page);
                await goBack(page);
                await expect(detail(page)).toHaveCount(0);
                expect(await historyView(page)).toBeUndefined();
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
            await page.evaluate((entityId) => (window as any).__shp.el.shadowRoot.querySelector("scalable-house-plan-detail")
                .dispatchEvent(new CustomEvent("hass-more-info", { detail: { entityId }, bubbles: true, composed: true })), LIGHT);
            await settle(page);
            const helmanDetail = page.locator("helman-entity-detail");
            await expect(helmanDetail).toHaveCount(1);
            expect(await returnTimerRuns(page)).toBe(false);
            await detail(page).locator(".room-name").click();
            await page.clock.runFor(10 * MINUTE);
            await expect(detail(page)).toHaveCount(1);

            await helmanDetail.evaluate((el) => el.dispatchEvent(new CustomEvent("closed")));
            await settle(page);
            await page.clock.runFor(1.9 * MINUTE);
            expect(await electricityOpen(page)).toBe(true);
            await page.clock.runFor(0.2 * MINUTE);
            expect(await electricityOpen(page)).toBe(false);
        });

        test("waits while a Home Assistant dialog covers the room", async ({ page }) => {
            await setupElectricity(page);
            await select(page, "electricity");
            await tapRoom(page, 0);
            // What Home Assistant does when it opens a dialog
            await page.evaluate(() => window.history.pushState({ dialog: "ha-more-info-dialog" }, ""));
            await page.clock.runFor(3 * MINUTE);
            expect(await electricityOpen(page)).toBe(true);
            await goBack(page);
            expect(await historyView(page)).toBe("room-detail");
            await page.clock.runFor(2 * MINUTE);
            expect(await electricityOpen(page)).toBe(false);
            await expect.poll(() => historyView(page)).toBeUndefined();
        });

        test("waits while a Home Assistant dialog covers the room's entities, which stay open under it", async ({ page }) => {
            await setupElectricity(page);
            const entities = page.locator("scalable-house-plan-entities");
            await page.evaluate(() => window.history.replaceState({ plan: true }, ""));
            await select(page, "electricity");
            await tapRoom(page, 0);
            await page.evaluate(() => (window as any).__shp.el._openEntitiesView());
            await page.evaluate(() => window.history.pushState({ dialog: "ha-more-info-dialog" }, ""));
            await page.clock.runFor(3 * MINUTE);
            expect(await electricityOpen(page)).toBe(true);
            await goBack(page);
            expect(await historyView(page)).toBe("room-entities");
            await expect(entities).toHaveCount(1);
            await page.clock.runFor(2 * MINUTE);
            expect(await electricityOpen(page)).toBe(false);
            await expect(entities).toHaveCount(0);
            // Back on the plan's own entry, with none of the room's left behind it
            await expect.poll(() => page.evaluate(() => window.history.state?.plan)).toBe(true);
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
        await provisionTestDashboard(page, buildDashboardConfig({ ...CLEAN_CARD_CONFIG, electricity_view: { position: null, limits: [50] } }));
        await openTestDashboard(page);
        await enterDashboardEditMode(page);
        await openCardEditor(page);

        const editor = page.locator("scalable-house-plan-editor");
        await editor.locator(".section-header").filter({ hasText: "Pohled na elektřinu" }).click();
        const section = editor.locator(".electricity-view");
        await section.getByText("Vlevo nahoře").click();
        for (const option of ["offset_x", "offset_y", "return_after"]) {
            await section.locator(`[data-option=${option}] input[type=number], [data-option=${option}] [role=spinbutton]`).first().fill("7");
        }
        await section.locator(".limits input").nth(1).fill("400");

        await expect.poll(() => editor.evaluate((el: any) => el._config.electricity_view)).toEqual({
            position: "top_left", offset_x: 7, offset_y: 7, return_after: 7, limits: [50, 400, 1000],
        });
    });
});
