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
        housePower: { entityId: "sensor.shp_house", sign: -1 }, houseUnmeasuredPowerEntityId: "sensor.shp_house_rest",
        houseModeEntityId: null as string | null, houseModes: [] as object[], boxes: [] as object[],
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
        "sensor.shp_house_rest": power(792),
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
    const panelTitle = (page: Page) => panel(page).locator(".title");
    /** What is open in the panel, and the row in it that is selected. */
    const frames = (page: Page) => panel(page).locator(".framed");
    const selected = (page: Page) => panel(page).locator(".selected");
    const roomRow = (page: Page, index: number) => panel(page).locator(`.row.room[data-room-index='${index}']`);
    const sharedRow = (page: Page) => panel(page).locator(".row.shared");
    const moreRooms = (page: Page) => panel(page).locator(".rooms + .more");
    /** The title of a list beside the plan, and its tab under it. */
    const listTitle = (page: Page, list: List) => panel(page).locator(`.list-title[data-list=${list}]`);
    const tabs = (page: Page) => panel(page).locator(".tabs");
    const tab = (page: Page, list: List) => tabs(page).locator(`[data-list=${list}]`);
    /** The rooms list in its order: indexes, and the shared power. */
    const listedRooms = (page: Page) => panel(page).locator(".row.room, .row.shared").evaluateAll((rows) => rows.map((row) => (row as HTMLElement).dataset.roomIndex ?? "shared"));
    const openedRoom = (page: Page) => page.locator("electricity-highlight-shp .open-room");
    /** Home Assistant keeps its sidebar docked for a moment after a resize, which narrows the panel. */
    const resize = async (page: Page, width: 1280 | 390) => {
        await page.setViewportSize({ width, height: 844 });
        await expect.poll(async () => (await panel(page).boundingBox())!.width).toBe(width === 390 ? 390 : 380);
    };
    const electricityOpen = (page: Page) => page.evaluate(() => (window as any).__shp.el._electricityView as boolean);
    const serviceCalls = (page: Page) => page.evaluate(() => (window as any).__shp.calls.map((call: any) => call.args));
    const historyView = (page: Page) => page.evaluate(() => window.history.state?.view);
    const cardEntries = (page: Page) => page.evaluate(() => window.history.state?.cardEntries as number | undefined);
    const returnTimerRuns = (page: Page) => page.evaluate(() => (window as any).__shp.el._returnTimer !== undefined);
    const urlQuery = (page: Page) => page.evaluate(() => window.location.search);

    type List = "rooms" | "consumers" | "boxes";
    type FakeHelman = "older" | "failing" | "empty" | "tree";

    /** With `houseStatus` it is a Helman that has the house icon and the source pills. */
    async function installHelman(page: Page, helman: FakeHelman, tree = TREE, houseStatus = false): Promise<void> {
        await page.evaluate(({ helman, tree, light, houseStatus }) => {
            if (houseStatus) {
                // As high as Helman's: the icon with the largest halo, or the three pills
                customElements.define("helman-house-status", class extends HTMLElement {
                    connectedCallback() {
                        const isIcon = this.getAttribute("variant") === "house";
                        this.style.display = "block";
                        this.attachShadow({ mode: "open" }).innerHTML = `<style>
                            div { display: flex; gap: 6px; height: ${isIcon ? 40 : 30}px; }
                            button { flex: 1; min-width: ${isIcon ? 40 : 0}px; padding: 0; border: 0; position: relative; }
                            i { position: absolute; inset: -26px; pointer-events: none; }
                        </style><div>${(isIcon ? ["house"] : ["solar", "battery", "grid"])
                            .map((node) => `<button data-node=${node}>${isIcon ? "<i></i>" : ""}</button>`).join("")}</div>`;
                        this.shadowRoot!.addEventListener("click", (event) => this.dispatchEvent(new CustomEvent("helman-open-node", {
                            detail: { node: (event.target as HTMLElement).dataset.node }, bubbles: true, composed: true,
                        })));
                    }
                });
            }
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
        }, { helman, tree, light: LIGHT, houseStatus });
    }

    /** Open the plan with a fake Helman; without `helman` it is not installed. Without `showsWatts` the panel has what the browser remembers, at first toggles. */
    async function setupElectricity(
        page: Page,
        { helman = "tree", tree, houseStatus, options, rooms = ROOMS, showsWatts = true }:
            { helman?: "missing" | FakeHelman; tree?: typeof TREE; houseStatus?: boolean; options?: object; rooms?: object[]; showsWatts?: boolean } = {},
    ): Promise<void> {
        // Helman's real bundle registers the same tag
        await page.route("**/helman_frontend/**", (route) => route.abort());
        await setupPlan(page, { rooms, electricity_view: options });
        // Minutes of the faked clock pass at once: the real answer to Home Assistant's ping would come
        // too late, and it would reconnect and replace the card.
        await page.evaluate(() => {
            (document.querySelector("home-assistant") as any).hass.connection.ping = async () => {};
        });
        if (showsWatts) await page.evaluate(() => localStorage.setItem("scalable-house-plan-electricity-panel", '{"showsWatts":true}'));
        await push(page, STATES);
        if (helman !== "missing") await installHelman(page, helman, tree, houseStatus);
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
        await tap(page, toggle(page).locator(`.${view}`));
        await expectLeft(page);
    }

    /** The card has gone back over its history entries. */
    async function expectLeft(page: Page): Promise<void> {
        await expect.poll(() => page.evaluate(() => (window as any).__shp.el._isLeavingView)).toBe(false);
        await settle(page);
    }

    /** One room, or the shared power, is open in the list; nothing without a name. */
    async function expectOpen(page: Page, name?: string): Promise<void> {
        const rows = panel(page).locator(".rooms .section.framed > .row .name");
        if (name === undefined) await expect(rows).toHaveCount(0);
        else await expect(rows).toHaveText([name]);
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
        await expectOpen(page);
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
            await expectLeft(page);
            await expect(layer(page)).toHaveCount(0);

            await openDetail(page);
            await tap(page, toggle(page).locator(half));
            await expectOpen(page, livingRoom.name);
            await tap(page, toggle(page).locator(half));
            await expectLeft(page);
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

    test("the panel shows the house: rooms by power with their shares, the shared power, then the other rooms", async ({ page }) => {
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
        expect(await listedRooms(page)).toEqual(["2", "0", "shared"]);

        await expect(moreRooms(page)).toHaveText("Další místnosti: 1");
        await tap(page, moreRooms(page));
        expect(await listedRooms(page)).toEqual(["2", "0", "shared", "1"]);
        await expect(moreRooms(page)).toHaveText("Zobrazit méně místností");
        // It stays without watts, whatever it reads
        await expect(roomRow(page, 1).locator(".value")).toHaveText("Bez proudu");
        await expect(roomRow(page, 1).locator(".share-line, .note")).toHaveCount(0);
        await tap(page, moreRooms(page));
        expect(await listedRooms(page)).toEqual(["2", "0", "shared"]);

        // Without the house's reading there is no share
        await push(page, { "sensor.shp_house": { state: "unavailable" } });
        await idle(page);
        await expect(panel(page).locator(".total")).toHaveCount(0);
        await expect(rooms).toHaveCount(2);
        await expect(panel(page).locator(".share-line")).toHaveCount(0);
    });

    test("the rooms without use: those without any power first, the others as in the config, with a note for each circuit that is off", async ({ page }) => {
        const circuit = (id: string, areaIds: string[], roomCircuit: string[]) =>
            device(id, areaIds, { switchEntityId: `switch.shp_${id}`, isBreaker: true, roomCircuit });
        const areas = ["none", "lights", "both", "sockets", "dead", "using"].map((id) => `shp_${id}`);
        await setupElectricity(page, {
            tree: { ...TREE, devices: [
                circuit("l", areas.slice(1, 3), ["lights"]), circuit("s1", [areas[2], areas[3]], ["sockets"]), circuit("s2", [areas[2]], ["sockets"]),
                circuit("all", [areas[4], areas[5]], ["lights", "sockets"]), circuit("on", [areas[5]], ["lights"]), device("tv", [areas[5]]),
                device("idle", [areas[0]]), device("placed", []),
            ] },
            rooms: [{ ...ROOMS[0], name: "No area", area: undefined, entities: [{ entity: "sensor.shp_placed", plan: { left: 50, top: 50 } }] }, ...areas.map((area) => ({ ...ROOMS[0], name: area, area }))],
        });
        await push(page, { ...Object.fromEntries(["l", "s1", "all"].map((id) => [`switch.shp_${id}`, { state: "off" }])), "switch.shp_s2": { state: "on" }, "switch.shp_on": { state: "on" } });
        await idle(page);
        await select(page, "electricity");
        // It uses power, and one of its breakers for lights is on
        await expect(roomRow(page, 6).locator(".value")).toHaveText("139 W");
        await expect(roomRow(page, 6).locator(".note")).toHaveText("Jistič světel je vypnutý · Jistič zásuvek je vypnutý");
        await expect(moreRooms(page)).toHaveText("Další místnosti: 6");
        await tap(page, moreRooms(page));
        expect((await listedRooms(page)).filter((index) => index !== "shared")).toEqual(["6", "5", "0", "1", "2", "3", "4"]);
        const texts = (index: number) => roomRow(page, index).locator(".value, .note").allTextContents();
        expect(await texts(5)).toEqual(["Bez proudu"]);
        expect(await texts(0)).toEqual([]);
        expect(await texts(1)).toEqual(["0 W"]);
        expect(await texts(2)).toEqual(["Jistič světel je vypnutý", "0 W"]);
        expect(await texts(3)).toEqual(["Jistič světel je vypnutý · Jistič zásuvek je vypnutý", "0 W"]);
        expect(await texts(4)).toEqual(["Jistič zásuvek je vypnutý", "0 W"]);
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

        test("the button stays with a room open, there is none while the mode is not known", async ({ page }) => {
            await openHouse(page);
            await tapRoom(page, 0);
            await expectOpen(page, livingRoom.name);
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

        test("a long name is cut, and the button for toggles or watts is on a second line under the whole title", async ({ page }) => {
            await openHouse(page, [MODES[0], { ...MODES[1], name: "Everybody is away for a long summer holiday" }]);
            // Under the plan, and beside it in the default width and the smallest one
            for (const width of [390, 380, 300]) {
                await page.setViewportSize({ width: width === 390 ? 390 : 1280, height: 844 });
                await setConfig(page, { panel_width: width });
                await expect.poll(async () => (await panel(page).boundingBox())!.width).toBe(width);
                const isCut = (target: Locator) => target.evaluate((el) => el.scrollWidth > el.clientWidth);
                expect(await isCut(button(page).locator("span"))).toBe(true);
                expect(await isCut(panel(page))).toBe(false);
                const [header, title, mode, rows] = await Promise.all([".header", ".title", ".house-mode", ".mode"]
                    .map(async (part) => (await panel(page).locator(part).boundingBox())!));
                expect(title.height).toBeLessThan(30);
                expect(title.x + title.width).toBeLessThanOrEqual(mode.x);
                expect(rows.y).toBeGreaterThanOrEqual(mode.y + mode.height);
                // Both end at the right
                for (const { x, width } of [mode, rows]) expect(x + width).toBeCloseTo(header.x + header.width - 6, 1);
            }
        });
    });

    test.describe("Helman's house icon and source pills", () => {
        const icon = (page: Page) => panel(page).locator(".header helman-house-status[variant=house]");
        const pills = (page: Page) => panel(page).locator("helman-house-status[variant=sources]");
        const helmanDetail = (page: Page) => page.locator("helman-entity-detail");
        const boxOf = async (target: Locator) => (await target.boundingBox())!;

        test("the icon is in the place of the title and the pills are under it, except while searching", async ({ page }) => {
            await setupElectricity(page, { houseStatus: true });
            await select(page, "electricity");
            for (const width of [1280, 390] as const) {
                await resize(page, width);
                await expect(icon(page)).toHaveCount(1);
                await expect(pills(page)).toHaveCount(1);
                await expect(panelTitle(page)).toHaveCount(0);
                await expect(panel(page).locator(".header .total")).toHaveText("1.6 kW");
                const [header, sources, list] = await Promise.all([panel(page).locator(".header"), pills(page), panel(page).locator(".list").first()].map(boxOf));
                expect(sources.y).toBeGreaterThanOrEqual(header.y + header.height);
                expect(sources.y + sources.height).toBeLessThanOrEqual(list.y);

                await tap(page, panel(page).locator(".search-open"));
                await expect(panelTitle(page)).toHaveText("Celý dům");
                await expect(panel(page).locator("helman-house-status")).toHaveCount(0);
                await tap(page, panel(page).locator(".search-close"));
                await expect(pills(page)).toHaveCount(1);
            }
            // Both get every new state
            await push(page, { "sensor.shp_house": power(-2000) });
            await idle(page);
            for (const status of [icon(page), pills(page)]) {
                expect(await status.evaluate((el: any) => el.hass.states["sensor.shp_house"].state)).toBe("-2000");
            }
        });

        test("show_sources: false hides only the pills", async ({ page }) => {
            await setupElectricity(page, { houseStatus: true, options: { show_sources: false } });
            await select(page, "electricity");
            await expect(icon(page)).toHaveCount(1);
            await expect(pills(page)).toHaveCount(0);
            await setConfig(page, {});
            await expect(pills(page)).toHaveCount(1);
        });

        test("an older Helman has the title and no pills", async ({ page }) => {
            await setupElectricity(page, { options: { show_sources: true } });
            await select(page, "electricity");
            await expect(panelTitle(page)).toHaveText("Celý dům");
            await expect(panel(page).locator("helman-house-status")).toHaveCount(0);
        });

        test("the header fits a panel 300 px wide with a long house mode, and the halo isn't cut", async ({ page }) => {
            const houseModes = [{ id: "normal", option: "0", name: "Normal" }, { id: "night", option: "1", name: "Everybody is away", icon: "mdi:weather-night" }];
            await setupElectricity(page, { houseStatus: true, options: { panel_width: 300 }, tree: { ...TREE, houseModeEntityId: "select.shp_mode", houseModes } });
            await push(page, { "select.shp_mode": { state: "1" }, "sensor.shp_house": power(-10_100) });
            await idle(page);
            await select(page, "electricity");
            await expect.poll(async () => (await boxOf(panel(page))).width).toBe(300);
            const parts = await Promise.all([icon(page), ...[".search-open", ".house-mode"].map((part) => panel(page).locator(part))].map(boxOf));
            for (const [index, part] of parts.slice(1).entries()) {
                expect(part.x).toBeGreaterThanOrEqual(parts[index].x + parts[index].width);
            }
            const [area, halo, sources, rows] = await Promise.all([panel(page), icon(page).locator("i"), pills(page), panel(page).locator(".mode")].map(boxOf));
            expect(rows.y).toBeGreaterThanOrEqual(parts[2].y + parts[2].height);
            for (const { x, width } of [parts[2], rows, sources]) expect(x + width).toBeCloseTo(area.x + area.width - 16, 1);
            expect(await panel(page).evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
            // Under the panel's border
            expect(halo.x).toBeGreaterThanOrEqual(area.x + 1);
            expect(halo.y).toBeGreaterThanOrEqual(area.y);
        });

        test("with a short house mode the header is one line at the default width, and new watts never change its height", async ({ page }) => {
            const houseModes = [{ id: "normal", option: "0", name: "Normal" }, { id: "night", option: "1", name: "Night", icon: "mdi:weather-night" }];
            await setupElectricity(page, { houseStatus: true, tree: { ...TREE, houseModeEntityId: "select.shp_mode", houseModes } });
            await push(page, { "select.shp_mode": { state: "1" } });
            await idle(page);
            await select(page, "electricity");
            const header = panel(page).locator(".header");
            const heights = new Set<number>();
            for (const width of [380, 365, 360, 355, 350, 345, 340, 330, 320]) {
                await setConfig(page, { panel_width: width });
                await expect.poll(async () => (await boxOf(panel(page))).width).toBe(width);
                const sizes = [];
                for (const house of [power(-3), power(-999), power(-10_100), { state: "unavailable" }]) {
                    await push(page, { "sensor.shp_house": house });
                    await idle(page);
                    sizes.push([(await boxOf(header)).height, (await boxOf(panel(page).locator(".mode"))).width]);
                }
                expect(new Set(sizes.map(String)).size, `${width} px`).toBe(1);
                // Helman's icon is the highest part of one line. Also with a scrollbar, which takes up to 15 px.
                if (width >= 365) expect(sizes[0][0]).toBe(26 + 40 + 8);
                heights.add(sizes[0][0]);
            }
            // It wraps at one of them
            expect(heights.size).toBe(2);
        });

        test("they scroll away with the header", async ({ page }) => {
            await page.setViewportSize({ width: 390, height: 500 });
            await setupElectricity(page, { houseStatus: true });
            await select(page, "electricity");
            await panel(page).evaluate((el) => { el.scrollTop = el.scrollHeight; });
            const [area, sources, stuck] = await Promise.all([panel(page), pills(page), tabs(page)].map(boxOf));
            expect(sources.y + sources.height).toBeLessThanOrEqual(stuck.y);
            expect(stuck.y).toBe(area.y + 1);
        });

        test("a tap opens Helman's detail of the house or the source, and the return to the normal plan waits for it", async ({ page }) => {
            await setupElectricity(page, { houseStatus: true });
            await select(page, "electricity");
            await tapRoom(page, 0);
            for (const node of ["house", "solar", "battery", "grid"]) {
                await tap(page, panel(page).locator(`helman-house-status [data-node=${node}]`));
                await expect(helmanDetail(page)).toHaveJSProperty("node", node);
                await expect(helmanDetail(page)).toHaveJSProperty("entityId", undefined);
                expect(await returnTimerRuns(page)).toBe(false);
                await page.clock.runFor(10 * 60_000);
                await expectOpen(page, livingRoom.name);

                await helmanDetail(page).evaluate((el) => el.dispatchEvent(new CustomEvent("closed")));
                await settle(page);
                await expect(helmanDetail(page)).toHaveCount(0);
                expect(await returnTimerRuns(page)).toBe(true);
            }
            expect(await serviceCalls(page)).toEqual([]);
        });
    });

    test("the power shared between rooms opens and closes like a room, with nothing marked on the plan", async ({ page }) => {
        await setupElectricity(page);
        await select(page, "electricity");
        const highlight = page.locator("electricity-highlight-shp");
        await tap(page, sharedRow(page));
        await expectOpen(page, "Společné pro více místností");
        await expect(panelTitle(page)).toHaveText("Celý dům");
        await expect(highlight).toHaveCount(0);
        await expect(layer(page).locator(".faint")).toHaveCount(0);
        // It has no box, so it has no way, only its rooms, and none of them is muted
        const pump = panel(page).locator(".rooms .device");
        await expect(pump).toHaveCount(1);
        await expect(pump).toContainText("18 W");
        await tap(page, pump);
        await expect(highlight.locator(".room")).toHaveCount(2);
        await expect(highlight.locator(".line, .muted, .open-room")).toHaveCount(0);
        await tap(page, pump);
        await expect(sharedRow(page)).toHaveClass(/selected/);
        await tap(page, sharedRow(page));
        await expectOpen(page);

        // A tap on a room in the plan opens that instead
        await tap(page, sharedRow(page));
        await tapRoom(page, 0);
        await expectOpen(page, livingRoom.name);
        expect(await serviceCalls(page)).toEqual([]);
    });

    test("a device names two of its rooms and the number of the others, in the shared power and in its box", async ({ page }) => {
        const areaIds = [AREA_A, AREA_B, AREA_C, "shp_area_d"];
        await setupElectricity(page, { tree: {
            ...TREE,
            boxes: [{ id: "main", displayName: "Main box", areaId: AREA_C, fedBy: "grid_line", backedUp: false }],
            devices: [device("pump", areaIds, { boxId: "main" })],
        } });
        await select(page, "electricity");
        for (const row of [sharedRow(page), panel(page).locator(".row.box")]) {
            await tap(page, row);
            await expect(panel(page).locator("electricity-tree-shp:not(.consumers) .device .note")).toHaveText(`${AREA_A}, ${AREA_B} a další (2)`);
        }
    });

    test("a tap on the plan or in the list opens a room in its place, a second one closes it", async ({ page }) => {
        await setupElectricity(page);
        await select(page, "electricity");
        for (const tapIt of [() => tapRoom(page, 0), () => tap(page, roomRow(page, 0))]) {
            await tapIt();
            await expectOpen(page, livingRoom.name);
            await expect(selected(page)).toHaveAttribute("data-room-index", "0");
            await expect(frames(page)).toHaveCount(1);
            await expect(openedRoom(page)).toHaveAttribute("data-room-index", "0");
            await expect(detail(page)).toHaveCount(0);
            // The rest of the house stays
            await expect(panelTitle(page)).toHaveText("Celý dům");
            await expect(panel(page).locator(".total")).toHaveText("1.6 kW");
            expect(await listedRooms(page)).toEqual(["2", "0", "shared"]);
            await tapIt();
            await expectOpen(page);
            await expect(frames(page)).toHaveCount(0);
            await expect(openedRoom(page)).toHaveCount(0);
        }
        // Also with a device in it selected
        await tapRoom(page, 0);
        await tap(page, panel(page).locator(".rooms .device[data-device-id=tv] .select"));
        await expect(openedRoom(page)).toHaveCount(1);
        await tapRoom(page, 0);
        await expectOpen(page);
        await expect(selected(page)).toHaveCount(0);
        // One room at a time
        await tap(page, roomRow(page, 0));
        await tap(page, roomRow(page, 2));
        await expectOpen(page, garage.name);
        expect(await serviceCalls(page)).toEqual([]);
    });

    test("a hidden room joins the list while it is open", async ({ page }) => {
        await setupElectricity(page);
        await select(page, "electricity");
        await tapRoom(page, 1);
        await expectOpen(page, "Kids' room");
        expect(await listedRooms(page)).toEqual(["2", "0", "shared", "1"]);
        // It was the only one
        await expect(moreRooms(page)).toHaveCount(0);
        await tap(page, panel(page).locator(".rooms .device[data-device-id=breaker] .select"));
        expect(await listedRooms(page)).toEqual(["2", "0", "shared", "1"]);
        await tapRoom(page, 0);
        expect(await listedRooms(page)).toEqual(["2", "0", "shared"]);
        await expect(moreRooms(page)).toHaveCount(1);

        // Listed with the rest it is not there twice
        await tap(page, moreRooms(page));
        await tapRoom(page, 1);
        expect(await listedRooms(page)).toEqual(["2", "0", "shared", "1"]);
        await tapRoom(page, 1);
        expect(await listedRooms(page)).toEqual(["2", "0", "shared", "1"]);
    });

    test("an open room stays listed when it uses nothing any more", async ({ page }) => {
        await setupElectricity(page);
        await select(page, "electricity");
        await tapRoom(page, 0);
        await push(page, { "sensor.shp_tv": power(0) });
        await idle(page);
        await expectOpen(page, livingRoom.name);
        await expect(roomRow(page, 0).locator(".value")).toHaveText("0 W");
        expect(await listedRooms(page)).toEqual(["2", "shared", "0"]);
        await tap(page, roomRow(page, 0));
        expect(await listedRooms(page)).toEqual(["2", "shared"]);
        await expect(moreRooms(page)).toHaveText("Další místnosti: 2");
    });

    test("the open room keeps its colour, label and hatching on the plan, the others are faint", async ({ page }) => {
        await setupElectricity(page);
        await select(page, "electricity");
        const faint = () => layer(page).locator(".room").evaluateAll((rooms) => rooms.map((room) => getComputedStyle(room).fillOpacity !== "0.6"));
        expect(await faint()).toEqual([false, false]);
        await tapRoom(page, 0);
        expect(await faint()).toEqual([false, true]);
        await expect(labels(page)).toHaveText(["≈ 139 W"]);
        await expect(layer(page).locator(".label.faint .without-power")).toHaveCount(1);
        await expect(layer(page).locator(".hatch")).toHaveClass(/faint/);
        await expect(openedRoom(page)).toHaveCSS("stroke", "rgb(255, 255, 255)");

        await tapRoom(page, 1);
        expect(await faint()).toEqual([true, false]);
        await expect(layer(page).locator(".hatch")).not.toHaveClass(/faint/);
        await expect(layer(page).locator(".label:not(.faint) .without-power")).toHaveCount(1);
        await expect(layer(page).locator(".label.faint .power")).toHaveCount(1);
        await tapRoom(page, 1);
        expect(await faint()).toEqual([false, false]);
    });

    test("a room with nothing from Helman is listed only while it is open, and says so", async ({ page }) => {
        await setupElectricity(page, { rooms: [{ ...ROOMS[0], name: "Hall", area: "shp_area_e", entities: [] }, ...ROOMS.slice(1)] });
        await select(page, "electricity");
        /** A tap on the plan lists it between the others, a second one doesn't any more. */
        const expectListedWhileOpen = async (closed: string[], open: string[]) => {
            expect(await listedRooms(page)).toEqual(closed);
            await tapRoom(page, 0);
            await expectOpen(page, "Hall");
            expect(await listedRooms(page)).toEqual(open);
            await expect(panel(page).locator(".framed .empty")).toHaveText("Helman v této místnosti nemá žádná zařízení.");
            await expect(panel(page).locator(".rooms .device")).toHaveCount(0);
            await tapRoom(page, 0);
            expect(await listedRooms(page)).toEqual(closed);
        };
        await expect(moreRooms(page)).toHaveText("Další místnosti: 1");
        await expectListedWhileOpen(["2", "shared"], ["2", "shared", "0"]);
        await tap(page, moreRooms(page));
        await expectListedWhileOpen(["2", "shared", "1"], ["2", "shared", "1", "0"]);
        await tap(page, panel(page).locator(".mode"));
        await expectListedWhileOpen(["2", "1", "shared"], ["2", "0", "1", "shared"]);

        await tap(page, panel(page).locator(".search-open"));
        await panel(page).locator("input").fill("hall");
        await settle(page);
        await expect(panel(page).locator(".no-match")).toBeVisible();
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
                await expect(openedRoom(page)).toHaveAttribute("data-room-index", String(index));
            }
            await tapRoom(page, 1);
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
        await expectOpen(page, livingRoom.name);
        // In the place of the room's entry, so Back doesn't return to it
        expect([await historyView(page), await cardEntries(page)]).toEqual(["electricity", 1]);
        await goBack(page);
        await expect(panel(page)).toHaveCount(0);
        await expect(detail(page)).toHaveCount(0);
        await expectPlanEntry(page);

        await openDetail(page);
        await select(page, "electricity");
        await tapRoom(page, 1);
        await select(page, "plan");
        await expect(panel(page)).toHaveCount(0);
        await expect(detail(page)).toHaveCount(0);
        await expect(layer(page)).toHaveCount(0);
        await expectPlanEntry(page);

        // In the view again it starts with everything closed
        await select(page, "electricity");
        await expectOpen(page);
        await select(page, "plan");
        await expectPlanEntry(page);
    });

    test("a dashboard room opens its own view from the plan, and in its place from the list", async ({ page }) => {
        await setupElectricity(page);
        await markPlanEntry(page);
        await select(page, "electricity");
        await tap(page, roomRow(page, 2));
        await expectOpen(page, garage.name);
        await expect(openedRoom(page)).toHaveAttribute("data-room-index", "2");
        await expect(detail(page)).toHaveCount(0);
        expect(await cardEntries(page)).toBe(1);

        const openDashboardRoom = async () => {
            const box = (await page.locator("scalable-house-plan-overview scalable-house-plan-room .room-polygon").boundingBox())!;
            await page.mouse.click(box.x + box.width / 2, box.y + box.height / 4);
            await settle(page);
            await expect(detail(page).locator("state-icon-shp")).toHaveCount(1);
            expect([await historyView(page), await cardEntries(page)]).toEqual(["room-detail", 2]);
        };
        // Back returns to the view with what is open in it
        await tapRoom(page, 0);
        await tap(page, panel(page).locator(".rooms .device[data-device-id=tv] .select"));
        await openDashboardRoom();
        await goBack(page);
        await expect(detail(page)).toHaveCount(0);
        await expectOpen(page, livingRoom.name);
        await expect(selected(page)).toHaveAttribute("data-device-id", "tv");

        // The lit half of its switch leads to the normal plan too
        await openDashboardRoom();
        await tap(page, toggle(page).locator(".electricity"));
        await expectLeft(page);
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
        await expect(roomRow(page, 0).locator(".value")).toHaveText("≈ 70 W");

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
        await expectOpen(page);
        await page.mouse.click(...center);
        await settle(page);
        await expectOpen(page, livingRoom.name);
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
            await expectOpen(page, name);
            await expect(page).not.toHaveURL(DETAIL_VIEW);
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
        await expect(side.locator(".rooms .framed > .row .name")).toHaveText(livingRoom.name);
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
            await expectOpen(page, "Kids' room");
        }
        // A room that is gone closes
        await setEditorConfig({ rooms: ROOMS.slice(0, 1) });
        await expectOpen(page);

        // So does one with another in its place, with the device selected in it
        await tapRoom(page, 0);
        await tap(page, panel(page).locator(".rooms .device[data-device-id=tv] .select"));
        await setEditorConfig({ rooms: ROOMS });
        await expect(selected(page)).toHaveCount(1);
        await setEditorConfig({ rooms: [ROOMS[1], ROOMS[0], ROOMS[2]] });
        await expect(selected(page)).toHaveCount(0);
        await expect(page.locator("electricity-highlight-shp")).toHaveCount(0);

        // And a device that is no longer placed in the room
        const [usualRoom, ...otherRooms] = ROOMS;
        const placed = [{ ...usualRoom, entities: [{ entity: "sensor.shp_oven", plan: { left: 50, top: 50 } }] }, ...otherRooms];
        await setEditorConfig({ rooms: placed });
        await tapRoom(page, 0);
        await tap(page, panel(page).locator(".rooms .device[data-device-id=oven] .select"));
        await setEditorConfig({ max_scale: 10 });
        await expect(selected(page)).toHaveAttribute("data-device-id", "oven");
        await setEditorConfig({ rooms: ROOMS });
        await expect(selected(page)).toHaveCount(0);
        // Nothing of it is in the history
        expect(await urlQuery(page)).toBe("?edit=1");
        await expectPlanEntry(page);
    });

    test.describe("the view in the URL", () => {
        const showPlanAt = (page: Page, query: string) => page.evaluate((query) => window.history.replaceState({ plan: true }, "", query), query);

        /** What Home Assistant does with a card of another view of the dashboard. */
        const showAgain = (page: Page, query: string) => page.evaluate((query) => {
            const { el } = (window as any).__shp;
            const parent = el.parentNode;
            el.remove();
            window.history.replaceState({ plan: true }, "", query);
            parent.append(el);
        }, query).then(() => settle(page));

        test("the switch adds one entry with the view and goes back over it, and the rest of the URL stays", async ({ page }) => {
            await setupElectricity(page);
            await showPlanAt(page, "?kiosk=1#top");
            const getHash = () => page.evaluate(() => window.location.hash);
            // By itself and by a tap
            for (const leave of [() => page.clock.runFor(2.1 * 60_000), () => select(page, "plan")]) {
                await select(page, "electricity");
                expect([await urlQuery(page), await getHash()]).toEqual(["?kiosk=1&view=electricity", "#top"]);
                expect([await historyView(page), await cardEntries(page)]).toEqual(["electricity", 1]);
                await leave();
                await expectLeft(page);
                await expectPlanEntry(page);
                expect([await urlQuery(page), await getHash()]).toEqual(["?kiosk=1", "#top"]);
                await expect(layer(page)).toHaveCount(0);
            }
            // The entry it has left is still ahead
            await goBack(page, -1);
            await expect(layer(page)).toHaveCount(1);
            expect(await urlQuery(page)).toBe("?kiosk=1&view=electricity");
        });

        test("rooms, breakers and boxes add no entry", async ({ page }) => {
            await setupElectricity(page, { tree: {
                ...TREE,
                boxes: [{ id: "main", displayName: "Main box", areaId: AREA_C, fedBy: "grid_line", backedUp: false }],
                devices: TREE.devices.map((item) => device(item.id, item.areaIds, { ...item, boxId: "main" })),
            } });
            await markPlanEntry(page);
            await select(page, "electricity");
            const entries = await page.evaluate(() => window.history.length);
            for (let count = 0; count < 5; count++) {
                await tapRoom(page, 0);
                await tapRoom(page, 1);
            }
            await tap(page, roomRow(page, 2));
            await tap(page, panel(page).locator(".rooms .device .select").first());
            for (const target of [".row.box[data-box-id=main]", ".row[data-device-id=breaker]"]) {
                const row = panel(page).locator(`.boxes ${target}`);
                await tap(page, row);
                await expect(row).toHaveClass(/selected/);
            }
            expect(await page.evaluate(() => window.history.length)).toBe(entries);
            expect(await cardEntries(page)).toBe(1);
            await goBack(page);
            await expectPlanEntry(page);
        });

        test("Back closes the view with or without a room open, Forward opens it with everything closed", async ({ page }) => {
            await setupElectricity(page);
            await showPlanAt(page, "?kiosk=1");
            await select(page, "electricity");
            for (const isRoomOpen of [false, true]) {
                if (isRoomOpen) await tapRoom(page, 0);
                await goBack(page);
                await expect(layer(page)).toHaveCount(0);
                await expect(panel(page)).toHaveCount(0);
                await expectPlanEntry(page);
                expect(await urlQuery(page)).toBe("?kiosk=1");
                expect(await returnTimerRuns(page)).toBe(false);
                await goBack(page, -1);
                await expect(layer(page)).toHaveCount(1);
                await expectOpen(page);
                expect(await returnTimerRuns(page)).toBe(true);
            }
            // The switch knows the entry it has returned to
            await select(page, "plan");
            await expectPlanEntry(page);
        });

        test("a link has no entry of the card: the switch only removes the parameter, also under a dashboard room", async ({ page }) => {
            await setupElectricity(page);
            for (const isRoomOpen of [false, true]) {
                await showAgain(page, "?kiosk=1&view=electricity");
                await expect(layer(page)).toHaveCount(1);
                expect(await cardEntries(page)).toBeUndefined();
                if (isRoomOpen) {
                    await page.evaluate(() => (window as any).__shp.el._openRoomDetail(2));
                    await settle(page);
                    expect(await cardEntries(page)).toBe(1);
                    expect(await urlQuery(page)).toBe("?kiosk=1&view=electricity");
                }
                await select(page, "plan");
                await expect(detail(page)).toHaveCount(0);
                await expect(layer(page)).toHaveCount(0);
                await expectPlanEntry(page);
                expect(await urlQuery(page)).toBe("?kiosk=1");
            }
        });

        test("is not read from another page, nor written by a card that has not opened the view", async ({ page }) => {
            await setupElectricity(page);
            await showPlanAt(page, "?view=other");
            await openDetail(page);
            await closeDetail(page);
            expect(await urlQuery(page)).toBe("?view=other");

            // The card gets the event before Home Assistant removes it
            await select(page, "electricity");
            const otherPage = await page.evaluate(() => {
                window.history.pushState(null, "", "/shp-other-page");
                (window as any).__shp.el._handlePopState();
                return window.location.search;
            });
            expect(otherPage).toBe("");
            expect(await electricityOpen(page)).toBe(true);
            await goBack(page);
            await expect(layer(page)).toHaveCount(1);
        });

        test("opens and closes the view when the card is shown again", async ({ page }) => {
            await setupElectricity(page);
            await showAgain(page, "?view=other");
            await expect(layer(page)).toHaveCount(0);
            expect(await urlQuery(page)).toBe("?view=other");
            await showAgain(page, "?view=electricity");
            await expect(layer(page)).toHaveCount(1);
            await tapRoom(page, 0);
            await showAgain(page, "?view=electricity");
            await expectOpen(page, livingRoom.name);
            await showAgain(page, "?");
            await expect(layer(page)).toHaveCount(0);
            expect(await urlQuery(page)).toBe("");
            await setConfig(page, { position: "hidden" });
            await showAgain(page, "?view=electricity");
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
        test.describe("in the browser's own history", () => {
            const OTHER_VIEW = "/shp-e2e-test/1";
            // A reload loses the fake Helman; until it is installed again the card waits for the answer
            const answerHelman = async (page: Page) => {
                await installHelman(page, "tree");
                await expect(toggle(page)).toHaveCount(1);
            };
            const reload = async (page: Page) => {
                await page.reload();
                await page.locator("scalable-house-plan-room").first().waitFor({ state: "attached", timeout: 30_000 });
            };
            const isLeaving = (page: Page) => page.locator("scalable-house-plan").first().evaluate((el: any) => el._isLeavingView as boolean);
            /** Without the parameter, and not on the way back any more. */
            const expectNormalPlan = async (page: Page) => {
                await expect(layer(page)).toHaveCount(0);
                await expect.poll(() => isLeaving(page)).toBe(false);
                expect(await urlQuery(page)).toBe("");
            };

            test.beforeEach(async ({ page }) => {
                await page.route("**/helman_frontend/**", (route) => route.abort());
                await openTestDashboard(page);
                const config = buildDashboardConfig({ ...FIXTURE_CARD, rooms: ROOMS.map((room) => ({ ...room, entities: [] })) });
                config.views.push({ title: "Other", panel: true, cards: [{ type: "markdown", content: "Other view" }] });
                await provisionTestDashboard(page, config);
                await openTestDashboard(page);
                await answerHelman(page);
            });

            test("a reload opens the view with everything closed, and the switch and Back still lead to the normal plan", async ({ page }) => {
                for (const leave of [() => toggle(page).click(), () => page.goBack()]) {
                    for (const isRoomOpen of [false, true]) {
                        await toggle(page).click();
                        await expect(page).toHaveURL(/\?view=electricity$/);
                        if (isRoomOpen) {
                            await layer(page).locator(".room").first().click();
                            await expectOpen(page, livingRoom.name);
                        }
                        await reload(page);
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
                        await answerHelman(page);
                        await expect(layer(page)).toHaveCount(1);
                        await expectOpen(page);
                        await leave();
                        await expectNormalPlan(page);
                        expect(await cardEntries(page)).toBeUndefined();
                    }
                }
                await reload(page);
                await answerHelman(page);
                await expect(layer(page)).toHaveCount(0);
            });

            test("after the switch the normal plan's entry is the current one: Back leaves the page, Forward returns to the view", async ({ page }) => {
                await page.goto("/profile");
                await openTestDashboard(page);
                await answerHelman(page);
                await toggle(page).click();
                await expect(layer(page)).toHaveCount(1);
                await layer(page).locator(".room").first().click();
                await toggle(page).click();
                await expectNormalPlan(page);
                await page.goForward();
                await expect(layer(page)).toHaveCount(1);
                await toggle(page).click();
                await expectNormalPlan(page);
                await page.goBack();
                await expect(page).toHaveURL(/\/profile/);
            });

            test("a link opens the view, and Back leaves the page also after the switch", async ({ page }) => {
                for (const isSwitched of [false, true]) {
                    await page.goto("/profile");
                    await page.goto("/shp-e2e-test?view=electricity");
                    await page.locator("scalable-house-plan-room").first().waitFor({ state: "attached", timeout: 30_000 });
                    await answerHelman(page);
                    await expect(layer(page)).toHaveCount(1);
                    if (isSwitched) {
                        await toggle(page).click();
                        await expectNormalPlan(page);
                    }
                    await page.goBack();
                    await expect(page).toHaveURL(/\/profile/);
                }
            });

            test("another view of the dashboard and back keeps the open room, and Back then leads to the normal plan", async ({ page }) => {
                await toggle(page).click();
                await layer(page).locator(".room").first().click();
                await expectOpen(page, livingRoom.name);
                await page.evaluate((path) => {
                    window.history.pushState(null, "", path);
                    window.dispatchEvent(new CustomEvent("location-changed", { detail: { replace: false } }));
                }, OTHER_VIEW);
                await expect(page.getByText("Other view")).toBeVisible();
                await expect(layer(page)).toHaveCount(0);
                await page.goBack();
                await expectOpen(page, livingRoom.name);
                await page.goBack();
                await expectNormalPlan(page);
            });

            test("the end of the dashboard's edit mode writes the view", async ({ page }) => {
                // The same card is a preview while the dashboard is edited
                await enterDashboardEditMode(page);
                await toggle(page).locator("button").evaluate((button: HTMLElement) => button.click());
                await expect(layer(page)).toHaveCount(1);
                expect(await urlQuery(page)).toBe("?edit=1");
                await page.locator("ha-panel-lovelace").evaluate((el: any) => el.lovelace.setEditMode(false));
                await expect.poll(() => urlQuery(page)).toBe("?view=electricity");
                await expect(layer(page)).toHaveCount(1);
                await toggle(page).click();
                await expectNormalPlan(page);
            });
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
                breaker("lights", [AREA_A, AREA_B], { ...main, unmeasuredPowerEntityId: "sensor.shp_lights_rest", roomCircuit: ["lights"], children: [
                    device("lamp", [AREA_A], { ...main, switchEntityId: "light.shp_lamp", entityIds: ["light.shp_lamp", "sensor.shp_lamp"] }),
                    device("kids_lamp", [AREA_B], main),
                ] }),
                breaker("sockets", [AREA_A], { ...sub, unmeasuredPowerEntityId: "sensor.shp_sockets_rest", roomCircuit: ["sockets"], children: [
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
            "switch.shp_lights": { state: "on" }, "sensor.shp_lights": power(40), "sensor.shp_lights_rest": power(5), "light.shp_lamp": { state: "on" }, "sensor.shp_lamp": power(27),
            "sensor.shp_kids_lamp": power(8), "switch.shp_sockets": { state: "on" }, "sensor.shp_sockets": power(30), "sensor.shp_sockets_rest": power(0),
            "switch.shp_shared": { state: "on" }, "sensor.shp_first": power(20), "sensor.shp_second": power(10),
            "cover.shp_gate": { state: "closed" }, "sensor.shp_gate": power(0), "binary_sensor.shp_gate": { state: "off", attributes: { device_class: "door" } },
            "switch.shp_washer": { state: "on" }, "sensor.shp_washer": power(0),
        };

        const row = (page: Page, id: string) => panel(page).locator(`.rooms .row[data-device-id=${id}]`);
        const inConsumers = (page: Page, id: string) => panel(page).locator(`.consumers .row[data-device-id=${id}]`);
        const inBoxes = (page: Page, id: string) => panel(page).locator(`.boxes .row[data-device-id=${id}]`);
        const boxRow = (page: Page, id: string) => panel(page).locator(`.boxes .row[data-box-id=${id}]`);
        /** In an open room, the rows that lead to its boxes. */
        const boxLinks = (page: Page) => panel(page).locator(".rooms .box-link");
        const captions = (page: Page) => panel(page).locator(".rooms .caption");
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
            await expectOpen(page, livingRoom.name);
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
            // Everything in the room, the largest part first
            expect(await deviceIds(panel(page).locator(".rooms .row.device"))).toEqual(["sockets", "first", "second", "gate", "lights", "lamp"]);
            await expect(lines(page)).toHaveCount(0);

            // From its box in the garage to its element
            await tap(page, row(page, "lamp"));
            await expectSelected(page, row(page, "lamp"));
            expect(await deviceIds(panel(page).locator(".device.on-way"))).toEqual(["lights", "lamp"]);
            await expect(roomRow(page, 0)).toHaveClass(/on-way/);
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

            // The box closes the room: its devices are in every room, and it feeds the other box
            await tap(page, boxRow(page, "main"));
            await expectSelected(page, boxRow(page, "main"));
            await expectOpen(page);
            expect(await markedRooms(page)).toEqual(["0", "1", "2"]);
            await expect(boxMarkers(page)).toHaveCount(2);
            await expect(lines(page)).toHaveCount(3);

            await tap(page, boxRow(page, "main"));
            await expect(selected(page)).toHaveCount(0);
            await expect(way(page)).toHaveCount(0);
            expect(await serviceCalls(page)).toEqual([]);
        });

        test("in a room a second tap goes one level up, and on the room it closes it", async ({ page }) => {
            await openRoom(page);
            await tap(page, row(page, "lamp"));
            for (const above of [row(page, "lights"), roomRow(page, 0)]) {
                await tap(page, selected(page));
                await expectSelected(page, above);
                // All of it stays listed
                await expect(panel(page).locator(".rooms .row.device")).toHaveCount(6);
            }
            await expect(way(page).locator(".marker, .line")).toHaveCount(0);
            await tap(page, selected(page));
            await expect(selected(page)).toHaveCount(0);
            await expectOpen(page);
            // The row of a room with a selected device selects the room
            await tapRoom(page, 0);
            await tap(page, row(page, "lamp"));
            await tap(page, roomRow(page, 0));
            await expectSelected(page, roomRow(page, 0));
            expect(await serviceCalls(page)).toEqual([]);
        });

        test("one frame is around what is open and one around the selected row with rows under it", async ({ page }) => {
            await openPlan(page);
            await expect(frames(page)).toHaveCount(0);
            const framedRows = () => frames(page).evaluateAll((items) => items.map((item) => {
                const { deviceId, boxId, roomIndex } = (item.querySelector(".row") as HTMLElement).dataset;
                return deviceId ?? boxId ?? roomIndex;
            }));
            const steps: [Locator, string[]][] = [
                [roomRow(page, 0), ["0"]], [row(page, "sockets"), ["0", "sockets"]], [row(page, "first"), ["0"]], [row(page, "lights"), ["0", "lights"]],
                [boxRow(page, "main"), ["main"]], [inBoxes(page, "lights"), ["main", "lights"]], [inBoxes(page, "lamp"), ["main"]], [inBoxes(page, "washer"), ["main"]],
            ];
            for (const [target, framed] of steps) {
                // Opened or selected, a row keeps its place from the side
                const getX = () => target.locator(".name").evaluate((name) => name.getBoundingClientRect().x);
                const before = await getX();
                await tap(page, target);
                expect(await framedRows()).toEqual(framed);
                expect(await getX()).toBe(before);
                await expectSelected(page, target);
            }
        });

        test("the tapped row stays in its place when a room above it closes, and what it opens is shown", async ({ page }) => {
            const fans = Array.from({ length: 12 }, (_, index) => device(`fan_${index}`, [AREA_A], main));
            await page.setViewportSize({ width: 1280, height: 520 });
            // Boxes after the tapped one, so that the list can still be scrolled
            const spare = Array.from({ length: 20 }, (_, index) => ({ id: `spare_${index}`, displayName: `Spare ${index}`, areaId: null, fedBy: null, backedUp: null }));
            await setupElectricity(page, { tree: { ...ROOM_TREE, boxes: [...ROOM_TREE.boxes, ...spare], devices: [...ROOM_TREE.devices, ...fans] }, rooms: PLACED_ROOMS });
            await push(page, ROOM_STATES);
            await idle(page);
            await select(page, "electricity");
            const getY = async (target: Locator) => (await target.boundingBox())!.y;
            await tapRoom(page, 0);
            // The room is higher than the panel, so its first row is shown
            const header = (await panel(page).locator(".header").boundingBox())!;
            expect(await getY(roomRow(page, 0))).toBeGreaterThanOrEqual(header.y + header.height - 1);
            await expect(roomRow(page, 0)).toBeInViewport({ ratio: 1 });

            // The boxes are far under it
            await boxRow(page, "sub").evaluate((el) => el.scrollIntoView({ block: "center" }));
            const before = await getY(boxRow(page, "sub"));
            await tap(page, boxRow(page, "sub"));
            await expectOpen(page);
            expect(await panel(page).evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
            expect(Math.abs(await getY(boxRow(page, "sub")) - before)).toBeLessThanOrEqual(1);
            // Also once the browser has drawn it
            await page.waitForTimeout(100);
            expect(Math.abs(await getY(boxRow(page, "sub")) - before)).toBeLessThanOrEqual(1);
            await expect(inBoxes(page, "sockets")).toBeInViewport({ ratio: 1 });

            // Also when new watts come with the tap and move its box: up, and back down
            const boxIds = () => panel(page).locator(".boxes .row.box").evaluateAll((rows) => rows.slice(0, 2).map((row) => (row as HTMLElement).dataset.boxId));
            for (const [id, watts, rest, order] of [["sockets", 500, 470, ["sub", "main"]], ["first", 30, 0, ["main", "sub"]]] as const) {
                expect(await boxIds()).toEqual([...order].reverse());
                const place = await getY(inBoxes(page, id));
                await inBoxes(page, id).locator(".select").evaluate((button: HTMLElement, states) => {
                    (window as any).__shp.push(states);
                    button.click();
                }, { "sensor.shp_sockets": power(watts), "sensor.shp_sockets_rest": power(rest) });
                await settle(page);
                expect(await boxIds()).toEqual(order);
                expect(Math.abs(await getY(inBoxes(page, id)) - place)).toBeLessThanOrEqual(1);
                await expectSelected(page, inBoxes(page, id));
                await idle(page);
            }

            // A tap on the plan scrolls to the room from anywhere
            await panel(page).evaluate((el) => { el.scrollTop = el.scrollHeight; });
            await tapRoom(page, 1);
            await expect(roomRow(page, 1)).toBeInViewport({ ratio: 1 });
        });

        test("beside a way the other rooms are faint, and those on it have no label", async ({ page }) => {
            await openPlan(page);
            await push(page, { "sensor.shp_sockets": power(700), "sensor.shp_sockets_rest": power(670), "sensor.shp_kids_lamp": power(80) });
            await idle(page);
            const opacities = () => layer(page).locator(".room").evaluateAll((rooms) => rooms.map((room) => getComputedStyle(room).fillOpacity));
            await expect(labels(page)).toHaveCount(2);
            expect(await opacities()).toEqual(["0.6", "0.6"]);
            await tapRoom(page, 0);
            await tap(page, row(page, "lamp"));
            await expect(labels(page)).toHaveText(["80 W"]);
            await expect(layer(page).locator(".label.faint")).toHaveCount(1);
            expect(await opacities()).toEqual(["0.6", "0.2"]);
            // Its box is in the other room
            await tap(page, row(page, "first"));
            await expect(labels(page)).toHaveCount(0);
            // Without an open room all are faint
            await tap(page, boxRow(page, "main"));
            expect(await opacities()).toEqual(["0.2", "0.2"]);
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

        test("a box lists its devices while it or one of them is selected, marked only in that list", async ({ page }) => {
            await openPlan(page);
            await push(page, { "sensor.shp_sockets": power(34), "sensor.shp_sockets_rest": power(4) });
            await idle(page);
            const listed = panel(page).locator(".boxes .row.device");
            await expect(boxRow(page, "sub")).toContainText("Main box");
            await tap(page, boxRow(page, "main"));
            expect(await deviceIds(listed)).toEqual(["lights", "washer"]);
            // By what they use now
            for (const [watts, order] of [[500, ["washer", "lights"]], [0, ["lights", "washer"]]] as const) {
                await push(page, { "sensor.shp_washer": power(watts) });
                await idle(page);
                expect(await deviceIds(listed)).toEqual(order);
            }
            await tap(page, boxRow(page, "sub"));
            expect(await deviceIds(listed)).toEqual(["sockets"]);
            const sockets = inBoxes(page, "sockets");
            await tap(page, sockets);
            await expectSelected(page, sockets);
            expect(await deviceIds(listed)).toEqual(["sockets", "first", "second", "gate"]);
            // The rest is a part of the box too, with the room it counts in
            const otherThings = panel(page).locator(".boxes .other-things");
            await expect(otherThings).toHaveClass(/using/);
            await expect(otherThings).toContainText("4 W");
            await expect(otherThings.locator(".note")).toHaveText(AREA_A);
            await tap(page, sockets);
            await expectSelected(page, boxRow(page, "sub"));
            expect(await deviceIds(listed)).toEqual(["sockets"]);
            await tap(page, boxRow(page, "sub"));
            await expect(listed).toHaveCount(0);
            await expect(selected(page)).toHaveCount(0);

            // The washer is in its box and in the garage, but only one of them is open
            await tap(page, moreRooms(page));
            await tap(page, boxRow(page, "main"));
            await tap(page, inBoxes(page, "washer"));
            await expectSelected(page, inBoxes(page, "washer"));
            await tap(page, roomRow(page, 2));
            await expect(listed).toHaveCount(0);
            await tap(page, row(page, "washer"));
            await expectSelected(page, row(page, "washer"));
            await expect(listed).toHaveCount(0);
            expect(await serviceCalls(page)).toEqual([]);
        });

        test("a room links to the box in it after everything else, and the link opens the box in its list", async ({ page }) => {
            const rooms = [PLACED_ROOMS[0], { ...ROOMS[1], entities: [{ entity: "light.shp_extra", plan: { left: 50, top: 50 } }] }, ROOMS[2]];
            await setupElectricity(page, { tree: ROOM_TREE, rooms });
            await push(page, { ...ROOM_STATES, "light.shp_extra": { state: "off" } });
            await idle(page);
            await select(page, "electricity");
            await tap(page, listTitle(page, "boxes"));
            await tapRoom(page, 0);
            await expect(boxLinks(page)).toHaveCount(0);
            await expect(captions(page)).toHaveCount(0);
            await tapRoom(page, 1);
            await expect(boxLinks(page).locator(".name")).toHaveText(["Sub box"]);
            await expect(boxLinks(page).locator(".value, .share-line, .count")).toHaveCount(0);
            await expect(panel(page).locator(".rooms .item:has(.box-link) .line")).toHaveCount(0);
            await expect(captions(page)).toHaveText(["Na půdorysu, ale ne v Helmanu", "Rozvaděče"]);
            await expect(boxLinks(page).locator("button")).toHaveAttribute("aria-label", "Otevřít rozvaděč: Sub box");
            // The breaker for lights and the light that Helman doesn't know
            await expect(roomRow(page, 1).locator(".count")).toHaveText("2");
            const y = async (target: Locator) => (await target.boundingBox())!.y;
            const [extra, title, link] = [await y(row(page, "light\\.shp_extra")), await y(captions(page).last()), await y(boxLinks(page))];
            expect(title).toBeGreaterThan(extra);
            expect(link).toBeGreaterThan(title);

            // Its icon has the colour that it has in the list
            const icon = boxLinks(page).locator("ha-icon").first();
            await expect(icon).toHaveCSS("color", "rgb(255, 193, 7)");
            const off = { state: "off" };
            await push(page, { "switch.shp_sockets": off, "switch.shp_shared": off });
            await idle(page);
            await expect(icon).not.toHaveCSS("color", "rgb(255, 193, 7)");

            const entries = await cardEntries(page);
            await tap(page, boxLinks(page));
            await expectOpen(page);
            await expect(boxLinks(page)).toHaveCount(0);
            await expect(listTitle(page, "boxes")).toHaveAttribute("aria-expanded", "true");
            await expectSelected(page, boxRow(page, "sub"));
            await expect(boxRow(page, "sub")).toBeInViewport({ ratio: 1 });
            expect(await deviceIds(panel(page).locator(".boxes .row.device"))).toEqual(["sockets"]);
            await expect(boxMarkers(page)).toHaveCount(2);
            expect(await cardEntries(page)).toBe(entries);
            expect(await serviceCalls(page)).toEqual([]);
        });

        test("on a narrow card the link opens the tab with the boxes, also one of two in a room without devices", async ({ page }) => {
            const boxes = ROOM_TREE.boxes.map((box) => ({ ...box, areaId: AREA_C }));
            const rooms = [...PLACED_ROOMS.slice(0, 2), { ...ROOMS[2], entities: [] }];
            await setupElectricity(page, { tree: { ...ROOM_TREE, boxes, devices: ROOM_TREE.devices.slice(0, 2) }, rooms });
            await push(page, ROOM_STATES);
            await idle(page);
            await select(page, "electricity");
            await resize(page, 390);
            await tap(page, moreRooms(page));
            await tap(page, roomRow(page, 2));
            await expect(captions(page)).toHaveText(["Rozvaděče"]);
            await expect(boxLinks(page).locator(".name")).toHaveText(["Main box", "Sub box"]);
            await expect(panel(page).locator(".rooms .empty")).toHaveCount(0);
            await expect(roomRow(page, 2).locator(".count")).toHaveCount(0);
            await tap(page, boxLinks(page).nth(1));
            await expect(tab(page, "boxes")).toHaveAttribute("aria-selected", "true");
            await expectSelected(page, boxRow(page, "sub"));
            await expect(boxRow(page, "sub")).toBeInViewport({ ratio: 1 });
            expect(await serviceCalls(page)).toEqual([]);
        });

        test("a breaker in a box opens, and each second tap goes one level up", async ({ page }) => {
            await openPlan(page);
            const listed = panel(page).locator(".boxes .row.device");
            await tap(page, boxRow(page, "main"));
            await tap(page, inBoxes(page, "lights"));
            await expectSelected(page, inBoxes(page, "lights"));
            expect(await deviceIds(listed)).toEqual(["lights", "lamp", "kids_lamp", "washer"]);
            // They are a part of the box, although they count in no room
            const otherThings = panel(page).locator(".boxes .other-things");
            await expect(otherThings).toHaveClass(/using/);
            await expect(otherThings).toContainText("5 W");
            await expect(otherThings.locator(".note")).toHaveCount(0);

            await tap(page, inBoxes(page, "lamp"));
            await expectSelected(page, inBoxes(page, "lamp"));
            expect(await deviceIds(listed)).toEqual(["lights", "lamp", "kids_lamp", "washer"]);
            expect(await deviceIds(panel(page).locator(".boxes .device.on-way"))).toEqual(["lights", "lamp"]);
            await expect(boxRow(page, "main")).toHaveClass(/on-way/);
            await expect(panel(page).locator(".boxes .line.branch.way")).toHaveCount(1);
            await expectPlace(page, icon(page), [170, 170]);

            await tap(page, inBoxes(page, "lamp"));
            await expectSelected(page, inBoxes(page, "lights"));
            await tap(page, inBoxes(page, "lights"));
            await expectSelected(page, boxRow(page, "main"));
            expect(await deviceIds(listed)).toEqual(["lights", "washer"]);
            await tap(page, boxRow(page, "main"));
            await expect(selected(page)).toHaveCount(0);
            await expect(listed).toHaveCount(0);
            expect(await serviceCalls(page)).toEqual([]);
        });

        test("a breaker opened at the lower edge shows its rows, its own row stays below the title", async ({ page }) => {
            const under = (id: string, count: number) => breaker(id, [AREA_C], {
                ...main, children: Array.from({ length: count }, (_, index) => device(`${id}_${index}`, [AREA_C], main)),
            });
            await setupElectricity(page, {
                tree: { ...ROOM_TREE, devices: [...Array.from({ length: 12 }, (_, index) => under(`single_${index}`, 0)), under("few", 4), under("many", 40)] },
                rooms: PLACED_ROOMS,
            });
            await select(page, "electricity");
            const boxOf = async (target: Locator) => (await target.boundingBox())!;

            for (const [viewport, titles] of [[{ width: 1280, height: 720 }, listTitle(page, "boxes")], [{ width: 390, height: 844 }, tabs(page)]] as const) {
                await page.setViewportSize(viewport);
                await expect(titles).toHaveCount(1);
                if (viewport.width === 390) await tap(page, tab(page, "boxes"));
                await tap(page, boxRow(page, "main"));
                for (const id of ["few", "many"]) {
                    const [row, area] = [await boxOf(inBoxes(page, id)), await boxOf(panel(page))];
                    await panel(page).evaluate((el, distance) => { el.scrollTop += distance; }, row.y + row.height - area.y - area.height);
                    await tap(page, inBoxes(page, id));
                    await expectSelected(page, inBoxes(page, id));
                    const title = await boxOf(titles);
                    const opened = await boxOf(inBoxes(page, id));
                    expect(opened.y).toBeGreaterThanOrEqual(title.y + title.height - 1);
                    if (id === "few") {
                        const last = await boxOf(inBoxes(page, "few_3"));
                        expect(last.y + last.height).toBeLessThanOrEqual(area.y + area.height + 1);
                    } else {
                        // As much as fits: only the gap above a breaker is between them
                        expect(opened.y - title.y - title.height).toBeLessThan(12);
                    }
                }
                await tap(page, inBoxes(page, "many"));
                await tap(page, boxRow(page, "main"));
            }
            expect(await serviceCalls(page)).toEqual([]);
        });

        test("the shared power has the shared part of a breaker, with no room muted", async ({ page }) => {
            await openPlan(page);
            await tap(page, sharedRow(page));
            await tap(page, row(page, "lights"));
            await expect(row(page, "lights")).toContainText("5 W");
            await expect(row(page, "lights").locator(".whole")).toHaveText("z 40 W");
            // The lamps count in their rooms
            await expect(panel(page).locator(".rooms .row.device")).toHaveCount(1);
            await expect(panel(page).locator(".rooms .other-things")).toContainText("5 W");
            await expect(lines(page)).toHaveCount(2);
            await expect(way(page).locator(".muted, .open-room")).toHaveCount(0);
            expect(await serviceCalls(page)).toEqual([]);
        });

        test("the number of rows under a row takes no height", async ({ page }) => {
            await openPlan(page);
            const counts = (rows: string) => panel(page).locator(rows).evaluateAll((items) =>
                items.map((item) => item.querySelector(".count")?.textContent ?? ""));
            expect(await counts(".row.room, .row.shared")).toEqual(["2", "2", "1"]);
            expect(await counts(".boxes .row.box")).toEqual(["2", "1"]);
            await tap(page, boxRow(page, "main"));
            await tap(page, inBoxes(page, "lights"));
            // Two lamps and other things; the lamps and the washer have nothing under them
            expect(await counts(".boxes .row.device")).toEqual(["3", "", "", ""]);

            const heights = () => panel(page).locator(".row").evaluateAll((items) => items.map((item) => item.getBoundingClientRect().height));
            const withCounts = await heights();
            await panel(page).locator(".count").evaluateAll((items) => items.forEach((item) => item.remove()));
            expect(await heights()).toEqual(withCounts);
            expect(await serviceCalls(page)).toEqual([]);
        });

        test("another room closes the open one with its selected device, and the normal plan clears all", async ({ page }) => {
            await openRoom(page);
            await tap(page, row(page, "lights"));
            await expect(lines(page)).toHaveCount(2);
            await tapRoom(page, 1);
            await expectOpen(page, "Kids' room");
            await expectSelected(page, roomRow(page, 1));
            await expect(lines(page)).toHaveCount(0);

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
            await tap(page, row(page, "lights"));
            expect(await mutedParts()).toEqual([["0"], 1, 0]);

            // The boxes are in no open room
            await tap(page, boxRow(page, "main"));
            await expect(lines(page)).toHaveCount(3);
            expect(await mutedParts()).toEqual([[], 0, 0]);
            const colors = () => lines(page).locator(".arrow").evaluateAll((arrows) => arrows.map((arrow) => getComputedStyle(arrow).backgroundColor).sort());
            expect(await colors()).toEqual(["rgb(179, 136, 255)", "rgb(79, 195, 247)", "rgb(79, 195, 247)"]);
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

        test("a breaker shows the open room's part of the whole, on a grey line of the whole; a box is always whole", async ({ page }) => {
            await openRoom(page);
            const powerOf = (target: Locator) => target.locator(".value, .whole").allTextContents();
            const lights = row(page, "lights");
            expect(await powerOf(lights)).toEqual(["27 W", "z 40 W"]);
            // What counts in no single room is not listed
            await expect(panel(page).locator(".other-things")).toHaveCount(0);
            expect([await powerOf(boxRow(page, "main")), await powerOf(boxRow(page, "sub"))]).toEqual([["40 W"], ["30 W"]]);

            await push(page, { "sensor.shp_house": power(-400) });
            await idle(page);
            const share = await shareLine(lights);
            expect(share.part).toBeCloseTo(27 / 400 * 72, 1);
            expect(share.whole).toBeCloseTo(40 / 400 * 72, 1);
            // As grey as "of 40 W", and the yellow of little power
            await expect(lights.locator(".share.neutral")).toHaveCSS("background-color", await lights.locator(".whole").evaluate((el) => getComputedStyle(el).color));
            await expect(lights.locator(".share:not(.neutral)")).toHaveCSS("background-color", "rgb(255, 200, 61)");

            await push(page, { "sensor.shp_lamp": power(0) });
            await idle(page);
            expect(await powerOf(lights)).toEqual(["0 W", "z 40 W"]);
            const idleShare = await shareLine(lights);
            expect(idleShare).toMatchObject({ length: 72, part: undefined });
            expect(idleShare.whole).toBeCloseTo(40 / 400 * 72, 1);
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
            await expectSelected(page, row(page, "first"));

            // The rest of the dashboard room keeps its controls, also under the line to the other box
            const under = [0.08, 0.15].map((part) => [dashboard[0] + (coloured[0] - dashboard[0]) * part, dashboard[1] + (coloured[1] - dashboard[1]) * part]);
            await hold(page, under[1][0], under[1][1]);
            expect(await serviceCalls(page)).toEqual([["light", "turn_on", { entity_id: "light.svetlo_garaz" }]]);

            await page.mouse.click(...coloured);
            await settle(page);
            await expectOpen(page, "Kids' room");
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
            await expectSelected(page, row(page, "lamp"));

            // The coloured half is the room's: a tap on the open one closes it
            await page.mouse.click(x, border - 12);
            await settle(page);
            await expect(selected(page)).toHaveCount(0);

            // Without the marker the dashboard room has its controls there
            await expect(icon(page)).toHaveCount(0);
            await hold(page, x, border + 12);
            expect(await serviceCalls(page)).toEqual([["light", "turn_on", { entity_id: "light.svetlo_garaz" }]]);
        });

        test("tap and hold on a row make no service call", async ({ page }) => {
            await openRoom(page);
            for (const target of [row(page, "lamp"), row(page, "sockets"), row(page, "gate")]) {
                await tap(page, target);
                const box = (await target.boundingBox())!;
                await hold(page, box.x + box.width / 2, box.y + box.height / 2);
            }
            // By coordinates, as the row's button covers them. The name starts right beside the tap area of the icon.
            const lamp = row(page, "lamp");
            for (const [target, selectedRow] of [
                [lamp.locator(".name"), lamp], [lamp.locator(".value"), row(page, "lights")],
                [roomRow(page, 0).locator("ha-icon"), roomRow(page, 0)], [boxRow(page, "sub").locator("ha-icon").first(), boxRow(page, "sub")],
            ] as const) {
                await target.scrollIntoViewIfNeeded();
                const box = (await target.boundingBox())!;
                await page.mouse.click(box.x + 2, box.y + box.height / 2);
                await settle(page);
                await expectSelected(page, selectedRow);
            }
            expect(await serviceCalls(page)).toEqual([]);
            await expect(page.locator("helman-entity-detail")).toHaveCount(0);

            await tapRoom(page, 0);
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
            const sockets = await box("sockets");
            const heading = (await roomRow(page, 0).boundingBox())!;
            expect([heading.height, sockets.y]).toEqual([34, heading.y + heading.height + 10]);
            // A closed row is plain, whatever it is
            await tap(page, selected(page));
            const heights = await panel(page).locator(".row.room, .row.shared, .row.box").evaluateAll((rows) => rows.map((item) => item.getBoundingClientRect().height));
            expect(new Set(heights)).toEqual(new Set([34]));
        });

        test("the share line is under the name, as long in every row, and a tap on it selects the row", async ({ page }) => {
            await openPlan(page);
            /** From the line to the bottom of its row. */
            const expectLine = async (target: Locator) => {
                const [row, line, name] = await Promise.all([target, target.locator(".share-line"), target.locator(".name")].map(async (part) => (await part.boundingBox())!));
                expect([line.width, line.height]).toEqual([72, 2]);
                expect(line.x).toBeCloseTo(name.x, 1);
                expect(row.y + row.height - line.y - line.height).toBeCloseTo(1, 1);
            };
            for (const width of [1280, 390] as const) {
                await resize(page, width);
                await expectLine(roomRow(page, 0));
                if (width === 390) await tap(page, tab(page, "boxes"));
                await expectLine(boxRow(page, "main"));
                await tapRoom(page, 0);
                await expectLine(roomRow(page, 0));
                await expectLine(row(page, "lights"));
                await expectLine(row(page, "lamp"));
                await expect(row(page, "gate").locator(".share-line")).toHaveCount(0);

                // By coordinates, as the row's button covers it
                const line = (await row(page, "lamp").locator(".share-line").boundingBox())!;
                await page.mouse.click(line.x + 5, line.y + 1);
                await settle(page);
                await expectSelected(page, row(page, "lamp"));
                await tapRoom(page, 0);
                await expect(selected(page)).toHaveCount(0);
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
                expect(await colorOf(panel(page).locator(".item:has(> div > .row[data-device-id=first]) > .line.branch"), "border-top-color")).toBe(green);
                expect(await colorOf(roomRow(page, 0).locator(".value"))).toBe(green);
                expect(await colorOf(roomRow(page, 0).locator("ha-icon"))).toBe(orange);
                for (const id of ["main", "sub"]) {
                    expect(await colorOf(boxRow(page, id).locator(".value"))).toBe(green);
                    expect(await colorOf(boxRow(page, id).locator(".icon ha-icon"))).toBe(orange);
                }
                expect(await countLooks(row(page, "lights"))).toEqual(["#1c1c1c", orange]);

                // On the plan as in the row, with a grey for the marker's dark background
                await tap(page, row(page, "second"));
                expect(await colorOf(icon(page).locator(":scope > *"))).toBe(orange);
                await tap(page, row(page, "lamp"));
                expect(await colorOf(icon(page).locator(":scope > *"))).toBe("#b0bec5");
                await tap(page, roomRow(page, 0));

                await push(page, { "sensor.shp_lamp": power(0), "switch.shp_sockets": { state: "off" } });
                await idle(page);
                expect(await looks("lamp")).toEqual([secondary, secondary, secondary]);
                expect(await looks("sockets")).toEqual([secondary, secondary, red]);
                expect(await looks("first")).toEqual([secondary, secondary, red]);
                expect(await countLooks(row(page, "sockets"))).toEqual([card, secondary]);
                await expect(row(page, "sockets").locator(".share-line")).toHaveCount(0);
                // The washer and the breaker for lights are on in one box, nothing is in the other, whose meters keep their old readings
                expect(await countLooks(boxRow(page, "main"))).toEqual(["#1c1c1c", orange]);
                expect(await colorOf(boxRow(page, "sub").locator(".icon ha-icon"))).toBe(secondary);
                expect(await countLooks(boxRow(page, "sub"))).toEqual([card, secondary]);
                expect(await colorOf(boxRow(page, "sub").locator(".value"))).toBe(green);

                // Only the breaker for lights is on, in the open room and in a closed one, and uses nothing
                const mode = panel(page).locator(".mode");
                const expectRoomIcons = async (color: string) => {
                    for (const index of [0, 1]) expect(await colorOf(roomRow(page, index).locator(".icon ha-icon"))).toBe(color);
                };
                await tap(page, moreRooms(page));
                await push(page, { "sensor.shp_lights": power(0), "sensor.shp_lights_rest": power(0), "sensor.shp_kids_lamp": { state: "unavailable" } });
                await idle(page);
                await expectRoomIcons(orange);
                await tap(page, mode);
                await expectRoomIcons(orange);
                // The closed room keeps the old reading of its lamp
                await push(page, { "switch.shp_lights": { state: "off" }, "sensor.shp_kids_lamp": power(8) });
                await idle(page);
                await expectRoomIcons(secondary);
                await tap(page, mode);
                await expectRoomIcons(secondary);
                expect(await colorOf(roomRow(page, 1).locator(".value"))).toBe(green);
            });
        }

        test("the lines to the rows have the look of their state, the way to the selected one is blue", async ({ page }) => {
            await openRoom(page);
            const looks = () => panel(page).locator(".rooms .item:has(> div > .row[data-device-id=sockets]) > div > .under > .item").evaluateAll((items) =>
                items.map((item) => [...item.querySelectorAll(":scope > .line")].map((line) => line.classList[2]).join(" ")));
            // First and second use power, the gate is idle: down to a row, to the row, past it
            expect(await looks()).toEqual(["using using using", "using using idle", "idle idle"]);
            await tap(page, row(page, "second"));
            expect(await looks()).toEqual(["way using way", "way way idle", "idle idle"]);
            await tapRoom(page, 0);
            await tapRoom(page, 0);
            await push(page, { "switch.shp_sockets": { state: "off" } });
            await idle(page);
            expect(await looks()).toEqual(["no_power no_power no_power", "no_power no_power no_power", "no_power no_power"]);
            await expect(row(page, "sockets")).toHaveClass(/no_power/);
        });

        test("new power keeps the scrolling and all rooms listed", async ({ page }) => {
            await page.setViewportSize({ width: 1280, height: 260 });
            await openRoom(page);
            await tap(page, moreRooms(page));
            await panel(page).evaluate((el) => { el.scrollTop = 60; });
            await push(page, { "sensor.shp_lamp": power(28) });
            await idle(page);
            await expect(row(page, "lamp")).toContainText("28 W");
            await expect(roomRow(page, 2)).toHaveCount(1);
            expect(await panel(page).evaluate((el) => el.scrollTop)).toBe(60);
            // The title of the list stays, the header doesn't
            const top = (await panel(page).boundingBox())!.y;
            expect((await listTitle(page, "rooms").boundingBox())!.y).toBe(top);
            expect((await panel(page).locator(".header").boundingBox())!.y).toBe(top - 60);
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

        test.describe("the toggles", () => {
            const toggleOf = (target: Locator) => target.locator("electricity-toggle-shp button");
            const modeButton = (page: Page) => panel(page).locator(".mode");
            const switchCall = (service: "turn_on" | "turn_off", entityId: string) => ["homeassistant", service, { entity_id: entityId }];
            const expectOn = (target: Locator, isOn: boolean) => expect(toggleOf(target)).toHaveAttribute("aria-checked", String(isOn));
            const callCount = (page: Page) => page.evaluate(() => (window as any).__shp.calls.length as number);
            /** Name, place and height of every row. */
            const placesOf = (page: Page) => panel(page).locator(".row").evaluateAll((rows) =>
                rows.map((item) => [item.querySelector(".name")!.textContent, item.getBoundingClientRect().y, item.getBoundingClientRect().height]));

            async function openToggles(page: Page, { tree = ROOM_TREE, states = {} }: { tree?: typeof TREE; states?: StatePatch } = {}): Promise<void> {
                await setupElectricity(page, { tree, rooms: PLACED_ROOMS, showsWatts: false });
                await push(page, { ...ROOM_STATES, ...states });
                await idle(page);
                await select(page, "electricity");
            }

            /** What the row's toggle calls is the mock, never Home Assistant. */
            async function expectMocked(target: Locator): Promise<void> {
                expect(await target.locator("electricity-toggle-shp").evaluate((toggle: any) => {
                    const { el, base, haCallService } = (window as any).__shp;
                    return toggle.hass === el._hass && el._incomingHass.callService === base.callService && base.callService !== haCallService;
                })).toBe(true);
            }

            async function tapToggle(page: Page, target: Locator): Promise<void> {
                await expectMocked(target);
                await tap(page, toggleOf(target));
            }

            async function failCall(page: Page, index: number): Promise<void> {
                await page.evaluate(async (i) => {
                    const call = (window as any).__shp.calls[i];
                    call.reject(new Error("failed"));
                    await call.promise.catch(() => {});
                }, index);
                await settle(page);
            }

            test("a tap sends the command and moves the toggle at once, without selecting the row", async ({ page }) => {
                await openToggles(page);
                await tapRoom(page, 0);
                const lamp = row(page, "lamp");
                await expectOn(lamp, true);
                await expect(toggleOf(lamp)).toHaveRole("switch");
                await expect(toggleOf(lamp)).toHaveAccessibleName("lamp");
                await tapToggle(page, lamp);
                expect(await serviceCalls(page)).toEqual([switchCall("turn_off", "light.shp_lamp")]);
                await expectOn(lamp, false);
                await expectSelected(page, roomRow(page, 0));
                // Without a new state it returns 2 s after the call has settled
                await page.clock.runFor(5_000);
                await expectOn(lamp, false);
                await resolveCall(page, 0);
                await page.clock.runFor(1_900);
                await settle(page);
                await expectOn(lamp, false);
                await page.clock.runFor(200);
                await settle(page);
                await expectOn(lamp, true);

                // It stays when the state follows
                await tapToggle(page, lamp);
                await resolveCall(page, 1);
                await push(page, { "light.shp_lamp": { state: "off" } });
                await page.clock.runFor(3_000);
                await settle(page);
                await expectOn(lamp, false);

                // And returns at once when the call fails
                await tapToggle(page, lamp);
                expect((await serviceCalls(page))[2]).toEqual(switchCall("turn_on", "light.shp_lamp"));
                await expectOn(lamp, true);
                await failCall(page, 2);
                await expectOn(lamp, false);
                await expectSelected(page, roomRow(page, 0));
            });

            test("the tap area of a toggle is as high as its row and reaches the edge", async ({ page }) => {
                await openToggles(page);
                const lights = inConsumers(page, "lights");
                await expectMocked(lights);
                const { x, y, width, height } = (await lights.boundingBox())!;
                expect(height).toBe(34);
                for (const [index, offset] of [1, height - 1].entries()) {
                    await page.mouse.click(x + width - 1, y + offset);
                    await settle(page);
                    expect(await callCount(page)).toBe(index + 1);
                    await expect(selected(page)).toHaveCount(0);
                }
                // Beside it is the row
                await page.mouse.click(x + width - 70, y + height / 2);
                await settle(page);
                expect(await callCount(page)).toBe(2);
                await expectSelected(page, lights);
            });

            test("after two quick taps only the last one counts", async ({ page }) => {
                await openToggles(page, { states: { "light.shp_lamp": { state: "off" } } });
                await tapRoom(page, 0);
                const lamp = row(page, "lamp");
                await tapToggle(page, lamp);
                await tapToggle(page, lamp);
                expect(await serviceCalls(page)).toEqual([switchCall("turn_on", "light.shp_lamp"), switchCall("turn_off", "light.shp_lamp")]);
                await expectOn(lamp, false);
                await resolveCall(page, 0);
                await push(page, { "light.shp_lamp": { state: "on" } });
                await settle(page);
                await expectOn(lamp, false);
                // Longer than the first call alone would show it
                await page.clock.runFor(3_000);
                await settle(page);
                await expectOn(lamp, false);
                await resolveCall(page, 1);
                await push(page, { "light.shp_lamp": { state: "off" } });
                await page.clock.runFor(3_000);
                await settle(page);
                await expectOn(lamp, false);

                // Nor does a failure of the first one
                await tapToggle(page, lamp);
                await tapToggle(page, lamp);
                await tapToggle(page, lamp);
                await failCall(page, 2);
                await expectOn(lamp, true);
            });

            test("a card that is attached again shows the real state", async ({ page }) => {
                await openToggles(page);
                await tapRoom(page, 0);
                const lamp = row(page, "lamp");
                for (const isSettled of [true, false]) {
                    await tapToggle(page, lamp);
                    if (isSettled) await resolveCall(page, 0);
                    await expectOn(lamp, false);
                    await page.evaluate(() => {
                        const { el } = (window as any).__shp;
                        const [parent, next] = [el.parentNode, el.nextSibling];
                        document.createElement("div").appendChild(el);
                        parent.insertBefore(el, next);
                    });
                    await settle(page);
                    await expectOn(lamp, true);
                }
            });

            test("a breaker that is off has a red outline, and what it cuts has no toggle until it is on", async ({ page }) => {
                await openToggles(page, { states: { "switch.shp_sockets": { state: "off" }, "light.shp_lamp": { state: "off" } } });
                await tapRoom(page, 0);
                const sockets = row(page, "sockets");
                const noPower = "Bez proudu";
                await expectOn(sockets, false);
                const colorOf = (target: Locator, property: string) => target.evaluate((el, property) => getComputedStyle(el).getPropertyValue(property), property);
                const red = await colorOf(row(page, "gate").locator(".value"), "color");
                expect(await colorOf(toggleOf(sockets), "border-top-color")).toBe(red);
                // What is only off cuts nothing
                await expectOn(row(page, "lamp"), false);
                expect(await colorOf(toggleOf(row(page, "lamp")), "border-top-color")).not.toBe(red);
                for (const id of ["first", "gate"]) {
                    await expect(row(page, id).locator(".value")).toHaveText(noPower);
                    await expect(toggleOf(row(page, id))).toHaveCount(0);
                }

                await tapToggle(page, sockets);
                expect(await serviceCalls(page)).toEqual([switchCall("turn_on", "switch.shp_sockets")]);
                await expectOn(sockets, true);
                await expect(row(page, "gate").locator(".value")).toHaveText(noPower);
                await push(page, { "switch.shp_sockets": { state: "on" } });
                await settle(page);
                const closed = await page.evaluate(() => {
                    const { _hass } = (window as any).__shp.el;
                    return _hass.formatEntityState(_hass.states["cover.shp_gate"]);
                });
                expect(closed).not.toBe(noPower);
                await expect(row(page, "gate").locator(".value")).toHaveText(closed);
                await expectOn(row(page, "first"), true);
                expect(await colorOf(toggleOf(sockets), "border-top-color")).toBe("rgb(255, 193, 7)");
            });

            test("only what can be switched has a toggle, other devices have their state as a word or nothing", async ({ page }) => {
                const controls: [id: string, controls: object, states: StatePatch, expected: "toggle" | "state" | "?" | "nothing"][] = [
                    ["gate", { coverEntityId: "cover.shp_gate" }, { "cover.shp_gate": { state: "open" } }, "state"],
                    ["awning", { switchEntityId: "switch.shp_awning", coverEntityId: "cover.shp_awning" }, { "switch.shp_awning": { state: "on" }, "cover.shp_awning": { state: "closed" } }, "toggle"],
                    ["lost", { switchEntityId: "switch.shp_lost" }, { "switch.shp_lost": { state: "unavailable" } }, "?"],
                    ["heating", { switchEntityId: "climate.shp_heating" }, { "climate.shp_heating": { state: "heat", attributes: { supported_features: 1 } } }, "state"],
                    ["cooling", { switchEntityId: "climate.shp_cooling" }, { "climate.shp_cooling": { state: "cool", attributes: { supported_features: 385 } } }, "toggle"],
                    ["radio", { switchEntityId: "media_player.shp_radio" }, { "media_player.shp_radio": { state: "playing", attributes: { supported_features: 128 } } }, "state"],
                    ["fan", { switchEntityId: "fan.shp_fan" }, { "fan.shp_fan": { state: "on" } }, "toggle"],
                    ["fridge", {}, {}, "nothing"],
                ];
                await openToggles(page, {
                    tree: { ...ROOM_TREE, devices: controls.map(([id, overrides]) => device(id, [AREA_A], { ...main, ...overrides })) },
                    states: Object.assign({}, ...controls.flatMap(([id, , states]) => [states, { [`sensor.shp_${id}`]: power(5) }])),
                });
                for (const [id, control, , expected] of controls) {
                    const target = inConsumers(page, id);
                    await expect(toggleOf(target), id).toHaveCount(expected === "toggle" ? 1 : 0);
                    const texts = expected === "state" ? [await page.evaluate((entityId) => {
                        const { _hass } = (window as any).__shp.el;
                        return _hass.formatEntityState(_hass.states[entityId]);
                    }, Object.values(control)[0] as string)] : expected === "?" ? ["?"] : [];
                    expect(await target.locator(".value").allTextContents(), id).toEqual(texts);
                }
            });

            test("a room has only No power, the shared power and the boxes nothing", async ({ page }) => {
                await setupElectricity(page, { showsWatts: false });
                await select(page, "electricity");
                // By name: the garage, Kids' room and the living room
                expect(await listedRooms(page)).toEqual(["2", "1", "0", "shared"]);
                await expect(panel(page).locator(".rooms .value")).toHaveText(["Bez proudu"]);
                await expect(roomRow(page, 1).locator(".value")).toHaveText("Bez proudu");
                await expect(roomRow(page, 2).locator(".share-line")).toHaveCount(1);
                await expect(panel(page).locator(".more")).toHaveCount(0);
            });

            test("a device switched off and new power move no row and remove none", async ({ page }) => {
                await openToggles(page);
                await tap(page, inConsumers(page, "lights"));
                const before = await placesOf(page);
                // Rooms, shared power, consumers with the two lamps, boxes; the usual rows are 34 px high, also with a note
                expect(before).toHaveLength(3 + 1 + 5 + 2);
                expect(new Set(before.map(([, , height]) => height))).toEqual(new Set([34]));
                await expect(panel(page).locator(".other-things, .unexplained")).toHaveCount(0);
                await expect(inConsumers(page, "lights").locator(".count")).toHaveText("2");
                for (const patch of [
                    { "sensor.shp_lights_rest": power(0.5), "sensor.shp_house_rest": power(0) },
                    { "light.shp_lamp": { state: "off" }, "sensor.shp_lamp": power(0), "sensor.shp_kids_lamp": power(800), "sensor.shp_washer": power(2_000) },
                    { "sensor.shp_lights_rest": power(1), "sensor.shp_house_rest": power(792) },
                    { "switch.shp_lights": { state: "off" }, "sensor.shp_lights": power(0), "sensor.shp_kids_lamp": power(0) },
                ] as StatePatch[]) {
                    await push(page, patch);
                    await idle(page);
                    expect(await placesOf(page)).toEqual(before);
                }
                expect(await serviceCalls(page)).toEqual([]);
            });

            test("in a narrow panel a cut wraps no name under it", async ({ page }) => {
                // Fits beside a toggle, not beside "Bez proudu"
                const name = "Garážové světlo";
                const children = [device("lamp", [AREA_A], { ...main, name, switchEntityId: "light.shp_lamp" }), device("fridge", [AREA_A], { ...main, name })];
                await openToggles(page, {
                    tree: { ...ROOM_TREE, devices: [breaker("sockets", [AREA_A], { ...main, children }), breaker("washer", [AREA_C], main)] },
                    states: { "sensor.shp_fridge": power(5) },
                });
                await setConfig(page, { panel_width: 300 });
                await expect.poll(async () => (await panel(page).boundingBox())!.width).toBe(300);
                await tap(page, inConsumers(page, "sockets"));
                await expectOn(inConsumers(page, "lamp"), true);
                await expect(inConsumers(page, "fridge").locator("electricity-toggle-shp, .value")).toHaveCount(0);
                const before = await placesOf(page);
                await push(page, { "switch.shp_sockets": { state: "off" } });
                await idle(page);
                for (const id of ["lamp", "fridge"]) await expect(inConsumers(page, id).locator(".value")).toHaveText("Bez proudu");
                expect(await placesOf(page)).toEqual(before);
            });

            test("a search has toggles in its results, by name, and not the button for the watts", async ({ page }) => {
                await openToggles(page);
                await tap(page, panel(page).locator(".search-open"));
                await expect(modeButton(page)).toHaveCount(0);
                await expect(panel(page).locator(".header .total")).toHaveText("1.6 kW");
                await panel(page).locator(".search-field input").fill("a");
                await settle(page);
                await expect(modeButton(page)).toHaveCount(0);
                const found = panel(page).locator(".found");
                expect(await deviceIds(found.locator(".consumers .row.device"))).toEqual(["lights", "kids_lamp", "lamp", "sockets", "gate", "washer"]);
                expect(await found.locator("electricity-toggle-shp").evaluateAll((toggles: any[]) => toggles.map(({ label }) => label))).toEqual(["lights", "lamp", "sockets", "washer"]);
                expect(await found.locator(".row.room").evaluateAll((rows) => rows.map((item) => (item as HTMLElement).dataset.roomIndex))).toEqual(["2", "0"]);
            });
        });

        test.describe("the lists and the size of the panel", () => {
            const card = (page: Page) => page.locator("scalable-house-plan").first();
            const moreConsumers = (page: Page) => panel(page).locator(".consumers + .more");
            const unexplained = (page: Page) => panel(page).locator(".consumers .unexplained");
            const separator = (page: Page) => page.locator("electricity-divider-shp [role=separator]");
            const boxOf = async (target: Locator) => (await target.boundingBox())!;
            const scrollTop = (page: Page) => panel(page).evaluate((el) => el.scrollTop);
            /** A tap by coordinates: Playwright scrolls to what it clicks, and a title or a tab at the top belongs elsewhere. */
            const press = async (page: Page, target: Locator) => {
                const { x, y, width, height } = await boxOf(target);
                await page.mouse.click(x + width / 2, y + height / 2);
                await settle(page);
            };
            const scrollTo = (page: Page, top: number) => panel(page).evaluate((el, top) => { el.scrollTop = top; }, top);
            const remembered = (page: Page) => page.evaluate(() => JSON.parse(localStorage.getItem("scalable-house-plan-electricity-panel") ?? "{}"));

            /** Six more consumers: the heater, four fans that use less than the breakers, and a pump that is switched off. */
            const LONG_TREE = { ...ROOM_TREE, devices: [
                ...ROOM_TREE.devices, device("heater", [AREA_B], main), ...[0, 1, 2, 3].map((index) => device(`fan_${index}`, [AREA_C], main)),
                device("sump", [AREA_C], { ...main, switchEntityId: "switch.shp_sump" }),
            ] };
            const LONG_STATES: StatePatch = {
                ...ROOM_STATES, "sensor.shp_house_rest": power(649), "sensor.shp_heater": power(900), ...Object.fromEntries([0, 1, 2, 3].map((index) => [`sensor.shp_fan_${index}`, power(9 - index)])),
                "sensor.shp_sump": power(0), "switch.shp_sump": { state: "off" },
            };

            async function openLong(
                page: Page,
                { options, moreIds = [], showsWatts = false }: { options?: object; moreIds?: string[]; showsWatts?: boolean } = {},
            ): Promise<void> {
                const tree = { ...LONG_TREE, devices: [...LONG_TREE.devices, ...moreIds.map((id) => device(id, [AREA_C], main))] };
                await setupElectricity(page, { tree, rooms: PLACED_ROOMS, options, showsWatts });
                await push(page, { ...LONG_STATES, ...Object.fromEntries(moreIds.map((id) => [`sensor.shp_${id}`, power(5)])) });
                await idle(page);
                await select(page, "electricity");
            }

            /** The panel is under the plan, or beside it, once the browser has told the card its size. */
            async function expectNarrow(page: Page, isNarrow: boolean): Promise<void> {
                await expect(tabs(page)).toHaveCount(isNarrow ? 1 : 0);
                await settle(page);
            }

            async function reload(page: Page): Promise<void> {
                // The test's clock is started again with the page
                await page.clock.resume();
                await openLong(page);
            }

            /** What the panel has in the layout's direction. */
            const sizeOf = async (page: Page, isNarrow: boolean) => (await boxOf(panel(page)))[isNarrow ? "height" : "width"];

            /** Presses the grip and moves by the pixels that make the panel larger; the frame of the faked clock is drawn. */
            async function drag(page: Page, isNarrow: boolean, distance: number, { release = true } = {}): Promise<void> {
                const { x, y, width, height } = await boxOf(separator(page));
                const [startX, startY] = [x + width / 2, y + height / 2];
                await page.mouse.move(startX, startY);
                await page.mouse.down();
                for (const part of [0.5, 1]) await page.mouse.move(startX - (isNarrow ? 0 : distance * part), startY - (isNarrow ? distance * part : 0));
                await page.clock.runFor(20);
                if (release) await page.mouse.up();
                await settle(page);
            }

            test("the consumers are the top-level devices by power, five beside the plan and under it all that use some", async ({ page }) => {
                await openLong(page, { showsWatts: true });
                const ids = () => deviceIds(panel(page).locator(".consumers .row.device"));
                expect(await ids()).toEqual(["heater", "lights", "sockets", "fan_0", "fan_1"]);
                await expect(inConsumers(page, "lights").locator(".note")).toHaveText(`${AREA_A}, ${AREA_B}`);
                await expect(inConsumers(page, "lights").locator(".count")).toHaveText("3");
                await expect(unexplained(page)).toHaveCount(0);
                await expect(moreConsumers(page).locator(".name")).toHaveText("Další spotřebiče: 4");
                await expect(moreConsumers(page).locator(".note")).toHaveText("Z toho vypnuté: 1");

                const all = ["heater", "lights", "sockets", "fan_0", "fan_1", "fan_2", "fan_3", "washer", "sump"];
                await tap(page, moreConsumers(page));
                expect(await ids()).toEqual(all);
                await expect(moreConsumers(page)).toHaveText("Zobrazit méně spotřebičů");
                await expect(unexplained(page)).toContainText("Nevysvětleno žádným zařízením");
                await expect(unexplained(page).locator(".value")).toHaveText("649 W");
                await expect(unexplained(page).locator(".share-line")).toHaveCount(1);
                const [above, rest, below] = [await boxOf(inConsumers(page, "fan_3")), await boxOf(unexplained(page)), await boxOf(inConsumers(page, "washer"))];
                expect([rest.y - above.y, below.y - rest.y]).toEqual([34, 34]);
                // It is no button
                await tap(page, unexplained(page));
                await expect(selected(page)).toHaveCount(0);
                await tap(page, moreConsumers(page));

                await resize(page, 390);
                await tap(page, tab(page, "consumers"));
                expect(await ids()).toEqual(all.slice(0, 7));
                await expect(unexplained(page)).toHaveCount(1);
                await expect(moreConsumers(page).locator(".name")).toHaveText("Další spotřebiče: 2");
                await push(page, { "sensor.shp_house": { state: "unavailable" }, "sensor.shp_fan_3": power(50) });
                await idle(page);
                expect(await ids()).toEqual(["heater", "fan_3", "lights", "sockets", "fan_0", "fan_1", "fan_2"]);
                // It doesn't depend on the house's reading, only its share does
                await expect(unexplained(page).locator(".value")).toHaveText("649 W");
                await expect(unexplained(page).locator(".share-line")).toHaveCount(0);
                await push(page, { "sensor.shp_house_rest": { state: "unavailable" } });
                await idle(page);
                await expect(unexplained(page)).toHaveCount(0);
                expect(await serviceCalls(page)).toEqual([]);
            });

            test("a consumer opens with everything under it in one frame, and stays listed while it is open", async ({ page }) => {
                await openLong(page, { showsWatts: true });
                const framed = () => frames(page).evaluateAll((items) => items.map((item) => (item.querySelector(".row") as HTMLElement).dataset.deviceId));
                const getX = () => inConsumers(page, "sockets").locator(".name").evaluate((name) => name.getBoundingClientRect().x);
                const before = await getX();
                await tap(page, inConsumers(page, "sockets"));
                await expectSelected(page, inConsumers(page, "sockets"));
                expect(await getX()).toBe(before);
                expect(await framed()).toEqual(["sockets"]);
                for (const id of ["first", "second", "gate"]) await expect(inConsumers(page, id)).toHaveCount(1);
                await expect(lines(page)).toHaveCount(2);
                await tap(page, inConsumers(page, "first"));
                expect(await framed()).toEqual(["sockets"]);
                await expect(inConsumers(page, "sockets")).toHaveClass(/on-way/);
                await expectPlace(page, icon(page), [270, 270]);

                // It is the last one now, and then uses nothing
                for (const watts of [5, 0]) {
                    await push(page, { "sensor.shp_sockets": power(watts), "sensor.shp_first": power(0), "sensor.shp_second": power(0) });
                    await idle(page);
                    expect(await deviceIds(panel(page).locator(".consumers .section > .item > div > .row"))).toEqual(["heater", "lights", "fan_0", "fan_1", "fan_2", "sockets"]);
                    await expectSelected(page, inConsumers(page, "first"));
                }
                await tap(page, inConsumers(page, "first"));
                await expectSelected(page, inConsumers(page, "sockets"));
                await tap(page, inConsumers(page, "sockets"));
                await expect(selected(page)).toHaveCount(0);
                await expect(inConsumers(page, "sockets")).toHaveCount(0);
                // One without anything under it has no frame
                await tap(page, inConsumers(page, "heater"));
                await expectSelected(page, inConsumers(page, "heater"));
                expect(await framed()).toEqual([]);
                // One thing is open in all lists
                await tap(page, boxRow(page, "sub"));
                await expectSelected(page, boxRow(page, "sub"));
                expect(await serviceCalls(page)).toEqual([]);
            });

            test("a consumer that a search finds stays selected, and its tab is open when the search is closed", async ({ page }) => {
                await openLong(page);
                await resize(page, 390);
                await tap(page, tab(page, "consumers"));
                await tap(page, inConsumers(page, "lights"));
                await tap(page, inConsumers(page, "lamp"));
                await scrollTo(page, 0);
                await tap(page, panel(page).locator(".search-open"));
                await panel(page).locator(".search-field input").fill("lamp");
                await settle(page);
                await expect(tabs(page)).toHaveCount(0);
                await expect(panel(page).locator(".found .label")).toHaveText(["Spotřebiče"]);
                await expectSelected(page, inConsumers(page, "lamp"));
                await tap(page, panel(page).locator(".search-close"));
                await expect(tab(page, "consumers")).toHaveAttribute("aria-selected", "true");
                await expectSelected(page, inConsumers(page, "lamp"));

                // Also one from a box, whose tab was open
                await tap(page, tab(page, "boxes"));
                await tap(page, boxRow(page, "main"));
                await tap(page, inBoxes(page, "sump"));
                await tap(page, panel(page).locator(".search-open"));
                await panel(page).locator(".search-field input").fill("sump");
                await settle(page);
                await expectSelected(page, inConsumers(page, "sump"));
                await tap(page, panel(page).locator(".search-close"));
                await expect(tab(page, "consumers")).toHaveAttribute("aria-selected", "true");
                await expectSelected(page, inConsumers(page, "sump"));
            });

            test("tabs below 800 px and titles from 800 px, also after the entities view", async ({ page }) => {
                await openLong(page);
                const names = { titles: ["Místnosti", "Spotřebiče", "Rozvaděče"], tabs: ["Místnosti", "Spotřebiče", "Rozvaděče"] };
                const expectLayout = async (width: 800 | 799) => {
                    await setCardWidth(page, width);
                    await expectNarrow(page, width === 799);
                    await expect(panel(page).locator(".list-title")).toHaveText(width === 800 ? names.titles : []);
                    await expect(tabs(page).locator("button")).toHaveText(width === 799 ? names.tabs : []);
                    await expect(panel(page).locator("electricity-tree-shp")).toHaveCount(width === 800 ? 3 : 1);
                    expect((await boxOf(width === 800 ? listTitle(page, "rooms") : tabs(page))).height).toBe(45);
                };
                await expectLayout(800);
                await expectLayout(799);
                await expect(tab(page, "rooms")).toHaveAttribute("aria-selected", "true");

                for (const method of ["_openRoomDetail", "_openEntitiesView"]) {
                    await page.evaluate((method) => (window as any).__shp.el[method](2), method);
                    await settle(page);
                }
                await expect(panel(page)).toHaveCount(0);
                await goBack(page);
                await goBack(page);
                await expectLayout(800);
                await expectLayout(799);
            });

            test("a tab unselects what is selected in another one, and the open list follows the selection into another layout", async ({ page }) => {
                await openLong(page);
                await tap(page, listTitle(page, "consumers"));
                await tap(page, boxRow(page, "sub"));
                await resize(page, 390);
                await expect(tab(page, "boxes")).toHaveAttribute("aria-selected", "true");
                await expectSelected(page, boxRow(page, "sub"));
                await expect(boxRow(page, "sub")).toBeInViewport({ ratio: 1 });
                // Folding has no effect here
                await tap(page, tab(page, "consumers"));
                await expect(selected(page)).toHaveCount(0);
                await tap(page, inConsumers(page, "lights"));
                expect((await remembered(page)).folded).toEqual(["consumers"]);
                await resize(page, 1280);
                await expect(listTitle(page, "consumers")).toHaveAttribute("aria-expanded", "true");
                await expectSelected(page, inConsumers(page, "lights"));
                await expect(inConsumers(page, "lights")).toBeInViewport({ ratio: 1 });
            });

            test("a tap on a title folds its list and unselects in it, also after a reload", async ({ page }) => {
                await openLong(page);
                await tap(page, inConsumers(page, "lights"));
                await tap(page, listTitle(page, "rooms"));
                // Only what is in it
                await expectSelected(page, inConsumers(page, "lights"));
                await tap(page, listTitle(page, "consumers"));
                await expect(selected(page)).toHaveCount(0);
                await expect(way(page)).toHaveCount(0);
                const expectFolded = async () => {
                    for (const [list, isFolded] of [["rooms", true], ["consumers", true], ["boxes", false]] as const) {
                        await expect(listTitle(page, list)).toHaveAttribute("aria-expanded", String(!isFolded));
                        await expect(listTitle(page, list).locator("ha-icon")).toHaveJSProperty("icon", isFolded ? "mdi:chevron-down" : "mdi:chevron-up");
                        await expect(panel(page).locator(`electricity-tree-shp.${list}`)).toHaveCount(isFolded ? 0 : 1);
                    }
                };
                await expectFolded();
                // The automatic return keeps it
                await select(page, "plan");
                await select(page, "electricity");
                await expectFolded();
                await reload(page);
                await expectFolded();
                await tap(page, listTitle(page, "rooms"));
                await expect(roomRow(page, 0)).toBeVisible();
                expect((await remembered(page)).folded).toEqual(["consumers"]);
            });

            test("toggles are shown at first, the button in the header changes all lists, and the browser remembers the choice", async ({ page }) => {
                await openLong(page);
                const button = panel(page).locator(".mode");
                const expectMode = async (showsWatts: boolean) => {
                    await expect(button).toHaveAttribute("title", showsWatts ? "Zobrazit vypínače" : "Zobrazit příkon");
                    await expect(button.locator(".lit")).toHaveText(showsWatts ? "1.6 kW" : "");
                    await expect(panel(page).locator("electricity-tree-shp")).toHaveCount(3);
                    for (const list of ["consumers", "boxes"]) {
                        expect(await panel(page).locator(`.${list} electricity-toggle-shp`).count() === 0).toBe(showsWatts);
                    }
                    await expect(roomRow(page, 0).locator(".value")).toHaveCount(showsWatts ? 1 : 0);
                    await expect(boxRow(page, "sub").locator(".value")).toHaveCount(showsWatts ? 1 : 0);
                    expect(await listedRooms(page)).toEqual(showsWatts ? ["1", "0", "2", "shared"] : ["2", "1", "0", "shared"]);
                    await expect(moreConsumers(page)).toHaveCount(showsWatts ? 1 : 0);
                };
                await tap(page, boxRow(page, "main"));
                await expectMode(false);
                await tap(page, button);
                await expectMode(true);
                await expectSelected(page, boxRow(page, "main"));
                await expect(boxRow(page, "main")).toBeInViewport({ ratio: 1 });
                // Another change keeps it
                await drag(page, false, 60);
                expect(await remembered(page)).toMatchObject({ width: 440, showsWatts: true });
                await reload(page);
                await tap(page, boxRow(page, "main"));
                await expectMode(true);
                await tap(page, button);
                await expectMode(false);
                await select(page, "plan");
                await select(page, "electricity");
                await tap(page, boxRow(page, "main"));
                await expectMode(false);
                expect(await serviceCalls(page)).toEqual([]);
            });

            test("a tap on the plan unfolds the rooms, and opens their tab", async ({ page }) => {
                await openLong(page);
                await tap(page, listTitle(page, "rooms"));
                await tapRoom(page, 0);
                await expect(listTitle(page, "rooms")).toHaveAttribute("aria-expanded", "true");
                await expectOpen(page, livingRoom.name);
                await tapRoom(page, 0);
                await resize(page, 390);
                await tap(page, tab(page, "consumers"));
                await scrollTo(page, 10_000);
                await tapRoom(page, 0);
                await expect(tab(page, "rooms")).toHaveAttribute("aria-selected", "true");
                await expectOpen(page, livingRoom.name);
                const [bar, opened] = [await boxOf(tabs(page)), await boxOf(roomRow(page, 0))];
                expect(opened.y).toBeGreaterThanOrEqual(bar.y + bar.height - 1);
                await expect(roomRow(page, 0)).toBeInViewport({ ratio: 1 });
            });

            test("the header scrolls away and the tabs or the title of the list stay; while searching the field stays", async ({ page }) => {
                await page.setViewportSize({ width: 1280, height: 400 });
                await openLong(page);
                const header = panel(page).locator(".header");
                const top = async () => (await boxOf(panel(page))).y;
                await scrollTo(page, 100);
                expect((await boxOf(listTitle(page, "rooms"))).y).toBe(await top());
                expect((await boxOf(header)).y + 60).toBeLessThanOrEqual(await top());
                // Folded and unfolded there, it stays in its place
                for (const isExpanded of ["false", "true"]) {
                    await press(page, listTitle(page, "rooms"));
                    await expect(listTitle(page, "rooms")).toHaveAttribute("aria-expanded", isExpanded);
                    expect((await boxOf(listTitle(page, "rooms"))).y).toBe(await top());
                }
                await inConsumers(page, "lights").evaluate((el) => el.scrollIntoView({ block: "start" }));
                expect((await boxOf(listTitle(page, "consumers"))).y).toBe(await top());
                expect((await boxOf(listTitle(page, "rooms"))).y).toBeLessThan(await top());

                await scrollTo(page, 0);
                await tap(page, panel(page).locator(".search-open"));
                await scrollTo(page, 100);
                expect((await boxOf(header)).y).toBe(await top());
                expect((await boxOf(listTitle(page, "rooms"))).y).toBe(await top() + 72);
                await tap(page, panel(page).locator(".search-close"));

                await page.setViewportSize({ width: 390, height: 500 });
                await expectNarrow(page, true);
                await tap(page, tab(page, "consumers"));
                await scrollTo(page, 100);
                // Under the panel's border
                expect((await boxOf(tabs(page))).y).toBe(await top() + 1);
                expect((await boxOf(header)).y + 60).toBeLessThanOrEqual(await top() + 1);
            });

            test("the tabs stay in their place between a long and a short list, also in a resized panel; the open one leads to the header", async ({ page }) => {
                await openLong(page, { moreIds: [...Array(20).keys()].map((index) => `more_${index}`) });
                await resize(page, 390);
                const top = async () => (await boxOf(tabs(page))).y - (await boxOf(panel(page))).y;
                // The boxes are shorter than the panel, the consumers much longer
                for (const isResized of [false, true]) {
                    if (isResized) await drag(page, true, 120);
                    await press(page, tab(page, "consumers"));
                    await scrollTo(page, 10_000);
                    expect(await scrollTop(page)).toBeGreaterThan(200);
                    expect(await top()).toBe(1);
                    for (const list of ["boxes", "consumers", "rooms", "boxes"] as const) {
                        await press(page, tab(page, list));
                        expect(await top()).toBe(1);
                        // The list is at its start
                        const [bar, first] = [await boxOf(tabs(page)), await boxOf(panel(page).locator(`.${list} .row`).first())];
                        expect(first.y).toBeGreaterThanOrEqual(bar.y + bar.height);
                        expect(first.y).toBeLessThan(bar.y + bar.height + 20);
                    }
                    await press(page, tab(page, "boxes"));
                    expect(await scrollTop(page)).toBe(0);
                    expect(await top()).toBe(61);
                    // From the header the tabs stay under it
                    await press(page, tab(page, "rooms"));
                    expect(await top()).toBe(61);
                }
            });

            for (const isNarrow of [false, true]) {
                const side = isNarrow ? "height" : "width";
                const open = async (page: Page, options?: object) => {
                    if (isNarrow) await page.setViewportSize({ width: 390, height: 844 });
                    await openLong(page, { options });
                    await expectNarrow(page, isNarrow);
                };

                test(`the panel's ${side} follows a drag within its limits, and is the same after a reload`, async ({ page }) => {
                    await open(page);
                    const [before, whole] = [await sizeOf(page, isNarrow), (await boxOf(card(page)))[side]];
                    const limits = isNarrow ? [0.25 * whole, 0.85 * whole] : [300, 0.65 * whole];
                    const toValue = (size: number) => Math.round(isNarrow ? size / whole * 100 : size);
                    const line = await boxOf(separator(page));
                    expect(line[isNarrow ? "height" : "width"]).toBe(24);
                    await expect(separator(page)).toHaveCSS("touch-action", "none");
                    await expect(separator(page)).toHaveAttribute("aria-orientation", isNarrow ? "horizontal" : "vertical");
                    for (const [name, value] of [["now", before], ["min", limits[0]], ["max", limits[1]]] as const) {
                        await expect(separator(page)).toHaveAttribute(`aria-value${name}`, String(toValue(value)));
                    }

                    // The panel follows while it is dragged, the rest waits for its end
                    await drag(page, isNarrow, 60, { release: false });
                    expect(await sizeOf(page, isNarrow)).toBeCloseTo(before + 60, 0);
                    await expect(separator(page)).toHaveAttribute("aria-valuenow", String(toValue(before)));
                    expect(await remembered(page)).toEqual({});
                    await page.mouse.up();
                    await settle(page);
                    expect(await sizeOf(page, isNarrow)).toBeCloseTo(before + 60, 0);
                    await expect(separator(page)).toHaveAttribute("aria-valuenow", String(toValue(before + 60)));
                    expect((await remembered(page))[side]).toBeCloseTo(isNarrow ? (before + 60) / whole * 100 : before + 60, 0);

                    // The normal plan and a reload keep it
                    await select(page, "plan");
                    await select(page, "electricity");
                    expect(await sizeOf(page, isNarrow)).toBeCloseTo(before + 60, 0);
                    await reload(page);
                    expect(await sizeOf(page, isNarrow)).toBeCloseTo(before + 60, 0);

                    await drag(page, isNarrow, 1000);
                    expect(await sizeOf(page, isNarrow)).toBeCloseTo(limits[1], 0);
                    await drag(page, isNarrow, -1000);
                    expect(await sizeOf(page, isNarrow)).toBeCloseTo(limits[0], 0);
                    expect(await serviceCalls(page)).toEqual([]);
                });

                test(`a double-tap returns to the ${side} of the config, two short drags don't`, async ({ page }) => {
                    await open(page, isNarrow ? { panel_height: 50 } : { panel_width: 400 });
                    const configured = await sizeOf(page, isNarrow);
                    expect(configured).toBeCloseTo(isNarrow ? (await boxOf(card(page))).height / 2 : 400, 0);
                    // What is remembered for the other layout stays
                    const other = isNarrow ? { width: 500 } : { height: 70 };
                    await page.evaluate((other) => localStorage.setItem("scalable-house-plan-electricity-panel", JSON.stringify(other)), other);
                    for (let count = 0; count < 2; count++) await drag(page, isNarrow, 10);
                    expect(await sizeOf(page, isNarrow)).toBeCloseTo(configured + 20, 0);
                    // Two taps, that are not close to each other
                    for (let count = 0; count < 2; count++) {
                        await drag(page, isNarrow, 4);
                        await page.clock.runFor(1_000);
                    }
                    expect(await sizeOf(page, isNarrow)).toBeCloseTo(configured + 20, 0);
                    for (let count = 0; count < 2; count++) await drag(page, isNarrow, 4);
                    expect(await sizeOf(page, isNarrow)).toBeCloseTo(configured, 0);
                    expect(await remembered(page)).toMatchObject(other);
                    expect((await remembered(page))[side]).toBeUndefined();
                });

                test(`a drag of the ${side} ends where its own pointer is released`, async ({ page }) => {
                    await open(page);
                    const before = await sizeOf(page, isNarrow);
                    // Released further than the last move, which alone can be that of a tap
                    for (const [moved, released, more] of [[2, 20, 20], [2, 20, 40], [30, 50, 90]]) {
                        const { x, y, width, height } = await boxOf(separator(page));
                        const [startX, startY] = [x + width / 2, y + height / 2];
                        await drag(page, isNarrow, moved, { release: false });
                        await separator(page).dispatchEvent("pointerup", {
                            pointerId: 1, clientX: startX - (isNarrow ? 0 : released), clientY: startY - (isNarrow ? released : 0),
                        });
                        await page.mouse.up();
                        await settle(page);
                        expect(await sizeOf(page, isNarrow)).toBeCloseTo(before + more, 0);
                    }
                });

                test(`a second finger that leaves the line doesn't end a drag of the ${side}`, async ({ page }) => {
                    await open(page);
                    const before = await sizeOf(page, isNarrow);
                    const { x, y, width, height } = await boxOf(separator(page));
                    await drag(page, isNarrow, 10, { release: false });
                    await separator(page).dispatchEvent("lostpointercapture", { pointerId: 2 });
                    await page.mouse.move(x + width / 2 - (isNarrow ? 0 : 40), y + height / 2 - (isNarrow ? 40 : 0));
                    await page.mouse.up();
                    await settle(page);
                    expect(await sizeOf(page, isNarrow)).toBeCloseTo(before + 40, 0);
                });

                test(`the arrow keys change the ${side}, and a lost pointer leaves it where it is`, async ({ page }) => {
                    await open(page);
                    const before = await sizeOf(page, isNarrow);
                    const [larger, smaller, across] = isNarrow ? ["ArrowUp", "ArrowDown", "ArrowLeft"] : ["ArrowLeft", "ArrowRight", "ArrowUp"];
                    const step = isNarrow ? (await boxOf(card(page))).height * 0.02 : 20;
                    await separator(page).focus();
                    for (const [key, steps] of [[larger, 1], [larger, 2], [smaller, 1], [across, 1]] as const) {
                        await page.keyboard.press(key);
                        await settle(page);
                        expect(await sizeOf(page, isNarrow)).toBeCloseTo(before + steps * step, 0);
                    }
                    expect((await remembered(page))[side]).toBeGreaterThan(0);

                    await drag(page, isNarrow, 50, { release: false });
                    await separator(page).evaluate((el) => el.releasePointerCapture(1));
                    await page.mouse.move(200, 200);
                    await page.clock.runFor(20);
                    await page.mouse.up();
                    await settle(page);
                    expect(await sizeOf(page, isNarrow)).toBeCloseTo(before + step + 50, 0);
                    await expect(separator(page)).toHaveAttribute("aria-valuenow", String(Math.round(isNarrow ? (before + step + 50) / (await boxOf(card(page))).height * 100 : before + 70)));
                });
            }

            test("a card turned while its panel is dragged has the size of the new direction", async ({ page }) => {
                await openLong(page);
                await page.evaluate(() => localStorage.setItem("scalable-house-plan-electricity-panel", '{"height":70}'));
                await select(page, "plan");
                await select(page, "electricity");
                const expectHeight = async (more = 0) => expect(await sizeOf(page, true)).toBeCloseTo((await boxOf(card(page))).height * 0.7 + more, 0);
                await drag(page, false, 0);
                const { x, y, width, height } = await boxOf(separator(page));
                await page.mouse.move(x + width / 2, y + height / 2);
                await page.mouse.down();
                await page.mouse.move(x - 60, y + height / 2);
                // The frame of the move comes only after the turn
                await setCardWidth(page, 799);
                await expectNarrow(page, true);
                await page.clock.runFor(20);
                await expectHeight();
                await page.mouse.move(x - 90, y + height / 2 - 50);
                await page.clock.runFor(20);
                await page.mouse.up();
                await settle(page);
                await expectHeight();
                // With the tap from before the turn it is no double-tap
                await drag(page, true, 0);
                await expectHeight();
                expect(await remembered(page)).toEqual({ height: 70 });
                await drag(page, true, 30);
                await expectHeight(30);
            });

            test("the limits are those of the card now, what is remembered stays", async ({ page }) => {
                await page.setViewportSize({ width: 1280, height: 844 });
                await openLong(page);
                await drag(page, false, 180);
                expect(await sizeOf(page, false)).toBe(560);
                await setCardWidth(page, 800);
                await expect.poll(() => sizeOf(page, false)).toBe(520);
                await expect(separator(page)).toHaveAttribute("aria-valuemax", "520");
                expect((await remembered(page)).width).toBe(560);
                await setCardWidth(page, 1000);
                await expect.poll(() => sizeOf(page, false)).toBe(560);

                // Nothing that can be read
                for (const content of ["{", "null", '{"width":"wide","folded":3}']) {
                    await page.evaluate((content) => localStorage.setItem("scalable-house-plan-electricity-panel", content), content);
                    await select(page, "plan");
                    await select(page, "electricity");
                    expect(await sizeOf(page, false)).toBe(380);
                    await expect(panel(page).locator("electricity-tree-shp")).toHaveCount(3);
                }
            });

            test("a low card has at least 160 px for the panel, and one without a height is 400 px high", async ({ page }) => {
                await page.setViewportSize({ width: 390, height: 844 });
                await openLong(page);
                const setHeight = (height: string) => card(page).evaluate((el: HTMLElement, height) => { el.style.height = height; }, height);
                await setHeight("200px");
                await expect.poll(() => sizeOf(page, true)).toBeCloseTo(160, 0);
                expect((await boxOf(planArea(page))).height).toBeCloseTo(40, 0);
                await expect(separator(page)).toHaveAttribute("aria-valuemin", "80");
                await scrollTo(page, 60);
                await expect(tabs(page)).toBeInViewport({ ratio: 1 });
                for (const index of [2, 1]) await expect(roomRow(page, index)).toBeInViewport({ ratio: 1 });

                await setHeight("auto");
                await expect.poll(() => sizeOf(page, true)).toBeCloseTo(400 * 0.56, 0);
                expect((await boxOf(card(page))).height).toBe(400);
                await page.setViewportSize({ width: 1280, height: 844 });
                await expectNarrow(page, false);
                expect((await boxOf(card(page))).height).toBe(400);
                expect([(await boxOf(panel(page))).height, (await boxOf(planArea(page))).height]).toEqual([400, 400]);
            });
        });

        test.describe("the search", () => {
            const field = (page: Page) => panel(page).locator(".search-field input");
            const openButton = (page: Page) => panel(page).locator(".search-open");
            const found = (page: Page) => panel(page).locator(".found");
            const foundRow = (page: Page, id: string) => found(page).locator(`.consumers .row[data-device-id=${id}]`);
            const foundRoom = (page: Page, index: number) => found(page).locator(`.row.room[data-room-index='${index}']`);
            const foundIds = (page: Page) => deviceIds(found(page).locator(".consumers .row.device"));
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
                    // Home Assistant's menu gives its button another id each time
                    const getHeader = async () => (await header.innerHTML()).replace(/ id="[^"]*"/, "");
                    const before = await getHeader();
                    const [title, button] = [await boxOf(panelTitle(page)), await boxOf(openButton(page))];
                    // Two lines with the long house mode
                    const { height } = await boxOf(header);
                    expect(height).toBeGreaterThan(72);
                    expect(button.x - title.x - title.width).toBe(8);
                    await expect(header.locator(".house-mode")).toHaveCount(1);

                    await tap(page, openButton(page));
                    expect((await boxOf(header)).height).toBe(72);
                    await expect(panelTitle(page)).toHaveText("Celý dům");
                    await expect(header.locator(".total")).toHaveText("1.6 kW");
                    expect(await header.locator(".title, .total").evaluateAll((parts) => parts.map((part) => getComputedStyle(part).fontSize))).toEqual(["13px", "13px"]);
                    const [summary, line, input] = [await boxOf(header.locator(".summary")), await boxOf(header.locator(".total")), await boxOf(header.locator(".search-field"))];
                    expect(summary.height).toBe(18);
                    expect(line.x + line.width).toBeLessThanOrEqual(input.x + input.width);
                    expect(input.y).toBeGreaterThanOrEqual(summary.y + summary.height);
                    await expect(header.locator("button")).toHaveCount(1);
                    await expect(header.locator(".house-mode, .mode")).toHaveCount(0);
                    await expect(field(page)).toHaveCSS("font-size", "16px");
                    await expect(field(page)).toHaveAttribute("aria-label", "Hledat v domě");

                    await closeSearch(page);
                    expect(await getHeader()).toBe(before);
                    expect((await boxOf(header)).height).toBe(height);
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

            test("it lists the rooms, the consumers and the boxes of the whole house, with the found parts marked", async ({ page }) => {
                await openRoom(page);
                await search(page, "LÁMP");
                await expect(found(page).locator(".label")).toHaveText(["Spotřebiče"]);
                expect(await foundIds(page)).toEqual(["lights", "lamp", "kids_lamp"]);
                await expect(found(page).locator("mark")).toHaveText(["lamp", "lamp"]);
                await expect(foundRow(page, "kids_lamp").locator(".name")).toHaveText("kids_lamp");
                // Always the whole
                await expect(foundRow(page, "lights")).toContainText("40 W");
                await expect(foundRow(page, "lights").locator(".note")).toHaveText(`${AREA_A}, ${AREA_B}`);
                // The breaker is not open, it only lists its matches
                await expect(frames(page)).toHaveCount(0);

                await search(page, "kids");
                await expect(found(page).locator(".label")).toHaveText(["Místnosti", "Spotřebiče"]);
                await expect(found(page).locator(".row.room .name")).toHaveText("Kids' room");
                await expect(found(page).locator(".row.room .value")).toHaveText("8 W");
                await expect(found(page).locator(".row.room mark")).toHaveText("Kids");
                await expect(found(page).locator(".row.room")).toHaveClass(/using on/);
                await search(page, "sub");
                await expect(found(page).locator(".label")).toHaveText(["Rozvaděče"]);
                await expect(found(page).locator(".row.box mark")).toHaveText("Sub");
                await search(page, "a");
                await expect(found(page).locator(".label")).toHaveText(["Místnosti", "Spotřebiče", "Rozvaděče"]);
                expect(await foundIds(page)).toEqual(["lights", "lamp", "kids_lamp", "sockets", "gate", "washer"]);
                await expect(found(page).locator(".row.box .name")).toHaveText(["Main box"]);
                await expect(found(page).locator(".boxes .row.device")).toHaveCount(0);
                await search(page, "xyz");
                await expect(found(page)).toHaveCount(0);

                await search(page, "garaz");
                await expect(found(page).locator(".label")).toHaveText(["Místnosti"]);
                // It uses nothing now, but its breaker is on
                await expect(found(page).locator(".row.room .value")).toHaveText("0 W");
                await expect(found(page).locator(".row.room")).toHaveClass(/room +on/);
                await search(page, " ");
                await expect(found(page)).toHaveCount(0);
                await expect(boxRow(page, "main")).toBeVisible();
            });

            test("a tap on a result selects it and lists what is under it, a second one leaves the matches", async ({ page }) => {
                await openPlan(page);
                await search(page, "lamp");
                const matches = ["lights", "lamp", "kids_lamp"];

                await tap(page, foundRow(page, "lights"));
                await expectSelected(page, foundRow(page, "lights"));
                await expect(frames(page)).toHaveCount(1);
                await expect(lines(page)).toHaveCount(2);
                expect(await foundIds(page)).toEqual(matches);
                await expect(found(page).locator(".other-things")).toHaveCount(1);
                await tap(page, foundRow(page, "lights"));
                await expect(found(page).locator(".other-things, .selected, .framed")).toHaveCount(0);
                await expect(way(page)).toHaveCount(0);

                // Not one level up, as without a search
                await tap(page, foundRow(page, "kids_lamp"));
                expect(await foundIds(page)).toEqual(matches);
                await expect(frames(page)).toHaveCount(1);
                await tap(page, foundRow(page, "kids_lamp"));
                await expect(selected(page)).toHaveCount(0);

                // The detail opens over the search
                await tap(page, foundRow(page, "lamp").locator(".detail"));
                const helmanDetail = page.locator("helman-entity-detail");
                await expect(helmanDetail).toHaveCount(1);
                await helmanDetail.evaluate((el) => el.dispatchEvent(new CustomEvent("closed")));
                await settle(page);
                await expect(field(page)).toHaveValue("lamp");
                await expectSelected(page, foundRow(page, "lamp"));
                expect(await serviceCalls(page)).toEqual([]);
            });

            test("a found box opens in the result by the same rules, and stays open in the normal list", async ({ page }) => {
                await openPlan(page);
                await search(page, "main");
                const main = found(page).locator(".row.box");
                const inBox = () => deviceIds(found(page).locator(".boxes .row.device"));
                expect(await inBox()).toEqual([]);
                await tap(page, main);
                await expectSelected(page, main);
                expect(await inBox()).toEqual(["lights", "washer"]);
                await tap(page, inBoxes(page, "lights"));
                expect(await inBox()).toEqual(["lights", "lamp", "kids_lamp", "washer"]);
                await tap(page, inBoxes(page, "lamp"));
                await expectSelected(page, inBoxes(page, "lamp"));
                // One level up, as in the normal list
                await tap(page, inBoxes(page, "lamp"));
                await expectSelected(page, inBoxes(page, "lights"));
                await tap(page, inBoxes(page, "lights"));
                await expectSelected(page, main);
                await tap(page, main);
                await expect(selected(page)).toHaveCount(0);
                expect(await inBox()).toEqual([]);

                await tap(page, main);
                await tap(page, inBoxes(page, "washer"));
                await closeSearch(page);
                await expectSelected(page, inBoxes(page, "washer"));
                expect(await serviceCalls(page)).toEqual([]);
            });

            test("a found room opens in the result by the same rules, and stays open in the normal list", async ({ page }) => {
                await openPlan(page);
                await search(page, "garaz");
                await tap(page, foundRoom(page, 2));
                await expectSelected(page, foundRoom(page, 2));
                await expect(detail(page)).toHaveCount(0);
                await expect(openedRoom(page)).toHaveAttribute("data-room-index", "2");
                await expect(field(page)).toHaveValue("garaz");
                await tap(page, row(page, "washer"));
                await expectSelected(page, row(page, "washer"));
                await tap(page, row(page, "washer"));
                await expectSelected(page, foundRoom(page, 2));
                await tap(page, foundRoom(page, 2));
                await expect(selected(page)).toHaveCount(0);

                // A hidden room joins the normal list
                await tap(page, foundRoom(page, 2));
                await tap(page, row(page, "washer"));
                await closeSearch(page);
                await expectOpen(page, garage.name);
                await expectSelected(page, row(page, "washer"));
                expect(await listedRooms(page)).toEqual(["0", "1", "shared", "2"]);
                expect(await serviceCalls(page)).toEqual([]);
            });

            test("a changed text keeps an open room by its name, and moves a device that matches from it to the consumers", async ({ page }) => {
                await openPlan(page);
                await search(page, "kids");
                await tap(page, foundRoom(page, 1));
                // The room is still found
                await search(page, "room");
                await expectSelected(page, foundRoom(page, 1));
                await search(page, "kids");
                await tap(page, row(page, "kids_lamp"));
                await search(page, "kid");
                await expectSelected(page, row(page, "kids_lamp"));
                await expect(foundRoom(page, 1)).toHaveClass(/on-way/);
                // Only the lamp is
                await search(page, "lamp");
                await expectSelected(page, foundRow(page, "kids_lamp"));
                await expect(openedRoom(page)).toHaveCount(0);
                await search(page, "washer");
                await expect(selected(page)).toHaveCount(0);

                // The same from the normal list
                await closeSearch(page);
                await tapRoom(page, 0);
                await search(page, "lamp");
                await expect(selected(page)).toHaveCount(0);
                await closeSearch(page);
                await tapRoom(page, 0);
                await tap(page, row(page, "lamp"));
                await search(page, "lamp");
                await expectSelected(page, foundRow(page, "lamp"));
                // It stays there in the normal lists
                await closeSearch(page);
                await expectOpen(page);
                await expectSelected(page, inConsumers(page, "lamp"));

                // The same from a box
                await tap(page, boxRow(page, "main"));
                await tap(page, inBoxes(page, "washer"));
                await search(page, "main");
                await expectSelected(page, inBoxes(page, "washer"));
                await search(page, "washer");
                await expectSelected(page, foundRow(page, "washer"));
                await expect(found(page).locator(".label")).toHaveText(["Spotřebiče"]);
            });

            test("a changed text keeps only a selected match, a new reading keeps an unfolded breaker", async ({ page }) => {
                await openPlan(page);
                await search(page, "lamp");
                await tap(page, foundRow(page, "lamp"));
                await search(page, "lapm");
                await expect(foundRow(page, "lamp")).toHaveClass(/selected/);
                await search(page, "lights");
                await expect(selected(page)).toHaveCount(0);
                await expect(lines(page)).toHaveCount(0);

                await tap(page, foundRow(page, "lights"));
                await push(page, { "sensor.shp_lamp": power(31) });
                await idle(page);
                await expect(foundRow(page, "lamp")).toContainText("31 W");
                await expect(foundRow(page, "lights")).toHaveClass(/selected/);
                await expect(field(page)).toHaveValue("lights");
            });

            test("closing it keeps the selected device open among the consumers, also one in no box", async ({ page }) => {
                await page.setViewportSize({ width: 1280, height: 400 });
                const fans = [0, 1, 2, 3].map((index) => device(`fan_${index}`, [AREA_C], main));
                await setupElectricity(page, { tree: { ...ROOM_TREE, devices: [...ROOM_TREE.devices, ...fans, device("sauna", [AREA_C])] }, rooms: PLACED_ROOMS });
                await push(page, { ...ROOM_STATES, ...Object.fromEntries([0, 1, 2, 3].map((index) => [`sensor.shp_fan_${index}`, power(5)])) });
                await idle(page);
                await select(page, "electricity");
                for (const close of [() => closeSearch(page), () => search(page, "")]) {
                    await search(page, "washer");
                    // The second time it is still selected
                    if (await selected(page).count() === 0) await tap(page, foundRow(page, "washer"));
                    await expect(foundRow(page, "washer")).toHaveClass(/selected/);
                    await close();
                    await expectSelected(page, inConsumers(page, "washer"));
                    await expect(inConsumers(page, "washer")).toBeInViewport({ ratio: 1 });
                    // It is not one of the five largest
                    expect(await deviceIds(panel(page).locator(".consumers .row.device"))).toEqual(["lights", "sockets", "fan_0", "fan_1", "fan_2", "washer"]);
                    await expect(way(page).locator(".marker").first()).toBeVisible();
                }
                await search(page, "sauna");
                await tap(page, foundRow(page, "sauna"));
                await expectSelected(page, foundRow(page, "sauna"));
                await closeSearch(page);
                await expectSelected(page, inConsumers(page, "sauna"));
                await expect(way(page)).toHaveCount(1);
            });

            test("a tap on the plan ends it and opens the room, a dashboard room's detail over the view doesn't", async ({ page }) => {
                await openPlan(page);
                await search(page, "lamp");
                await tapRoom(page, 0);
                await expect(field(page)).toHaveCount(0);
                await expect(found(page)).toHaveCount(0);
                await expectOpen(page, livingRoom.name);
                // Also the room that is open in the result
                await search(page, "kids");
                await tap(page, foundRoom(page, 1));
                await tapRoom(page, 1);
                await expect(field(page)).toHaveCount(0);
                await expectOpen(page, "Kids' room");

                await search(page, "lamp");
                await page.evaluate(() => (window as any).__shp.el._openRoomDetail(2));
                await settle(page);
                await expect(detail(page)).toHaveCount(1);
                await goBack(page);
                await expect(detail(page)).toHaveCount(0);
                await expect(field(page)).toHaveValue("lamp");
                expect(await foundIds(page)).toEqual(["lights", "lamp", "kids_lamp"]);
            });

            test("a tap on the plan ends it without unfolding the consumers, where the selected device was", async ({ page }) => {
                await openPlan(page);
                for (const list of ["consumers", "rooms"] as const) await tap(page, listTitle(page, list));
                await search(page, "lamp");
                await tap(page, foundRow(page, "lamp"));
                await tapRoom(page, 0);
                await expectOpen(page, livingRoom.name);
                await expect(listTitle(page, "rooms")).toHaveAttribute("aria-expanded", "true");
                await expect(listTitle(page, "consumers")).toHaveAttribute("aria-expanded", "false");
                expect(await page.evaluate(() => JSON.parse(localStorage.getItem("scalable-house-plan-electricity-panel")!).folded)).toEqual(["consumers"]);
            });

            test("a room's link to its box ends it and opens the box, without unfolding the rooms", async ({ page }) => {
                await openPlan(page);
                for (const list of ["boxes", "rooms"] as const) await tap(page, listTitle(page, list));
                await search(page, "kids");
                await tap(page, foundRoom(page, 1));
                await tap(page, boxLinks(page));
                await expect(field(page)).toHaveCount(0);
                await expect(found(page)).toHaveCount(0);
                await expectSelected(page, boxRow(page, "sub"));
                await expect(boxRow(page, "sub")).toBeInViewport({ ratio: 1 });
                expect(await deviceIds(panel(page).locator(".boxes .row.device"))).toEqual(["sockets"]);
                await expect(listTitle(page, "rooms")).toHaveAttribute("aria-expanded", "false");
                expect(await page.evaluate(() => JSON.parse(localStorage.getItem("scalable-house-plan-electricity-panel")!).folded)).toEqual(["rooms"]);
            });

            test("the entities of a dashboard room end it, and what is selected stays where the normal list has it", async ({ page }) => {
                await openPlan(page);
                await search(page, "lamp");
                await tap(page, foundRow(page, "lamp"));
                await page.evaluate(() => (window as any).__shp.el._openRoomDetail(2));
                await settle(page);
                await page.evaluate(() => (window as any).__shp.el._openEntitiesView());
                await settle(page);
                await goBack(page);
                await goBack(page);
                await expect(field(page)).toHaveCount(0);
                await expectSelected(page, inConsumers(page, "lamp"));
                await expect(icon(page)).toHaveCount(1);
            });

            test("Esc closes it from the field and from a result, and returns the focus to the button", async ({ page }) => {
                await openRoom(page);
                await page.evaluate(() => {
                    (window as any).escapes = 0;
                    window.addEventListener("keydown", ({ key }) => { if (key === "Escape") (window as any).escapes++; });
                });
                const escapes = () => page.evaluate(() => (window as any).escapes);
                const tapFound = async (...ids: string[]) => {
                    for (const id of ids) await tap(page, foundRow(page, id));
                };
                for (const focus of [
                    async () => {},
                    // Rows under the tapped one go away
                    () => tapFound("lights", "kids_lamp"),
                    // The tapped row moves under another one
                    async () => {
                        await tapFound("lights", "lamp");
                        await push(page, { "sensor.shp_lamp": power(5) });
                        await idle(page);
                        expect(await foundIds(page)).toEqual(["lights", "kids_lamp", "lamp"]);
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

            test("without a word the normal list stays as it is, with what is selected in it", async ({ page }) => {
                await openRoom(page);
                await tap(page, moreRooms(page));
                await tap(page, row(page, "lamp"));
                await search(page, " ");
                await expectSelected(page, row(page, "lamp"));
                await closeSearch(page);
                await expectSelected(page, row(page, "lamp"));

                await search(page, "gate");
                await expect(selected(page)).toHaveCount(0);
                await closeSearch(page);
                await expect(selected(page)).toHaveCount(0);
                // All rooms are still listed
                await expect(roomRow(page, 2)).toHaveCount(1);
            });

            test("a changed text lists from the top", async ({ page }) => {
                await page.setViewportSize({ width: 1280, height: 260 });
                await openRoom(page);
                await panel(page).evaluate((el) => { el.scrollTop = 60; });
                const scrollTop = () => panel(page).evaluate((el) => el.scrollTop);
                const place = async () => (await row(page, "lights").boundingBox())!.y;
                const before = await place();
                // Playwright scrolls to what it clicks
                const openSearch = async () => {
                    await openButton(page).evaluate((button: HTMLElement) => button.click());
                    await settle(page);
                };
                await openSearch();
                expect(await place()).toBe(before);
                await page.keyboard.press("Escape");
                await settle(page);
                expect(await place()).toBe(before);
                // Without a word the panel leaves the list where it is. Only by events, as Chrome scrolls a little to typed text.
                await openSearch();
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

                // What a tap opens is shown too
                await page.setViewportSize({ width: 1280, height: 340 });
                await search(page, "lights");
                await tap(page, foundRow(page, "lights"));
                await expect(foundRow(page, "lights")).toBeInViewport({ ratio: 1 });
                await expect(found(page).locator(".other-things")).toBeInViewport({ ratio: 1 });
            });

            test("a selection from the normal list is shown below the higher title", async ({ page }) => {
                await page.setViewportSize({ width: 1280, height: 400 });
                // With its rows the box is higher than the panel, so the result scrolls to its start
                const fans = Array.from({ length: 12 }, (_, index) => device(`fan_${index}`, [AREA_C], main));
                await setupElectricity(page, { tree: { ...ROOM_TREE, devices: [...ROOM_TREE.devices, ...fans] }, rooms: PLACED_ROOMS });
                await select(page, "electricity");
                await tap(page, boxRow(page, "main"));
                await search(page, "main");
                const target = found(page).locator(".boxes .row.box");
                await expect(target).toHaveClass(/selected/);
                expect(await panel(page).evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
                const [header, box] = [(await panel(page).locator(".header").boundingBox())!, (await target.boundingBox())!];
                expect(box.y).toBeGreaterThanOrEqual(header.y + header.height - 1);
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

        test("from a room in the panel, and from a dashboard room and its entities over it, with one step back", async ({ page }) => {
            await setupElectricity(page, { options: { return_after: 1 } });
            await markPlanEntry(page);
            // A room in the panel, then the dashboard room and its entities
            const steps = [["_openRoomDetail", 0], ["_openRoomDetail", 2], ["_openEntitiesView"]] as const;
            for (const count of [1, 2, 3]) {
                await select(page, "electricity");
                for (const [method, index] of steps.slice(0, count)) {
                    await page.evaluate(({ method, index }) => (window as any).__shp.el[method](index), { method, index });
                    await settle(page);
                }
                expect(await cardEntries(page)).toBe(count);
                await page.clock.runFor(1.1 * MINUTE);
                await expectLeft(page);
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

        test("waits while another plan card has a room open on top; the switch leaves that room and only closes the view", async ({ page }) => {
            await setupElectricity(page, { options: { return_after: 1 } });
            await markPlanEntry(page);
            await page.evaluate(() => {
                const { el, last } = (window as any).__shp;
                const other = document.createElement("scalable-house-plan") as any;
                other.setConfig({ ...el.config, electricity_view: { position: "hidden" } });
                other.hass = last;
                document.body.append(other);
                (window as any).otherCard = other;
            });
            const openOther = () => page.evaluate(() => (window as any).otherCard._openRoomDetail(0));
            const otherCardsRoom = () => page.evaluate(() => (window as any).otherCard._selectedRoomIndex);

            await select(page, "electricity");
            await tapRoom(page, 0);
            await openOther();
            expect(await cardEntries(page)).toBe(2);
            await page.clock.runFor(3 * MINUTE);
            expect(await electricityOpen(page)).toBe(true);
            // Back closes that room, and then the view returns by itself
            await goBack(page);
            expect(await otherCardsRoom()).toBe(null);
            await expectOpen(page, livingRoom.name);
            await page.clock.runFor(1.1 * MINUTE);
            await expectLeft(page);
            expect(await electricityOpen(page)).toBe(false);
            await expectPlanEntry(page);

            // Over the view, and between it and a dashboard room of this card
            for (const isBetween of [false, true]) {
                await select(page, "electricity");
                await openOther();
                if (isBetween) await page.evaluate(() => (window as any).__shp.el._openRoomDetail(2));
                await select(page, "plan");
                expect(await electricityOpen(page)).toBe(false);
                expect(await page.evaluate(() => (window as any).__shp.el._selectedRoomIndex)).toBe(null);
                expect([await otherCardsRoom(), await cardEntries(page), await urlQuery(page)]).toEqual([0, 2, ""]);
                // The entry under it is still the view's
                await goBack(page);
                expect(await otherCardsRoom()).toBe(null);
                await expect(layer(page)).toHaveCount(1);
                await select(page, "plan");
                await expectPlanEntry(page);
            }

            // Opened over the other one's room it returns to that
            await openOther();
            await select(page, "electricity");
            expect(await cardEntries(page)).toBe(2);
            await page.clock.runFor(1.1 * MINUTE);
            await expectLeft(page);
            expect([await otherCardsRoom(), await cardEntries(page)]).toEqual([0, 1]);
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
            await expectOpen(page, livingRoom.name);

            await helmanDetail.evaluate((el) => el.dispatchEvent(new CustomEvent("closed")));
            await settle(page);
            await page.clock.runFor(1.9 * MINUTE);
            expect(await electricityOpen(page)).toBe(true);
            await page.clock.runFor(0.2 * MINUTE);
            expect(await electricityOpen(page)).toBe(false);
        });

        test("waits while a Home Assistant dialog is on top, and keeps what is selected", async ({ page }) => {
            await setupElectricity(page, { tree: BOX_TREE });
            const pump = panel(page).locator(".rooms .device[data-device-id=pump]");
            for (const isLink of [false, true]) {
                await page.evaluate((query) => window.history.replaceState({ plan: true }, "", query), "?");
                if (isLink) {
                    await page.evaluate(() => {
                        window.history.replaceState({ plan: true }, "", "?view=electricity");
                        (window as any).__shp.el._syncViewWithUrl();
                    });
                    await settle(page);
                } else {
                    await select(page, "electricity");
                }
                await tapRoom(page, 0);
                await tap(page, pump);
                // One dialog over another; the first one is still on top when the second one closes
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
                await goBack(page);
                expect(await cardEntries(page)).toBe(isLink ? undefined : 1);
                await expectOpen(page, livingRoom.name);
                await expect(pump).toHaveClass(/selected/);
                await page.clock.runFor(2.1 * MINUTE);
                await expectLeft(page);
                expect(await electricityOpen(page)).toBe(false);
                await expectPlanEntry(page);
                expect(await urlQuery(page)).toBe("");
            }
            expect(await serviceCalls(page)).toEqual([]);
        });

        test("Back from a dashboard room's entities and detail keeps the room and the selected device", async ({ page }) => {
            await setupElectricity(page);
            const entities = page.locator("scalable-house-plan-entities");
            await markPlanEntry(page);
            await select(page, "electricity");
            await tapRoom(page, 0);
            await tap(page, panel(page).locator(".rooms .device[data-device-id=tv]"));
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
            expect(await historyView(page)).toBe("electricity");
            await expectOpen(page, livingRoom.name);
            await expect(selected(page)).toHaveAttribute("data-device-id", "tv");
            await expect(page.locator("electricity-highlight-shp .marker")).toHaveCount(1);
            await goBack(page);
            await expect(panel(page)).toHaveCount(0);
            await expectPlanEntry(page);
        });
    });

    test("Back inside Helman's detail stays in it, and what is under it doesn't change", async ({ page }) => {
        await setupElectricity(page, { houseStatus: true });
        await markPlanEntry(page);
        const helmanDetail = page.locator("helman-entity-detail");
        const helmanEntry = () => page.evaluate(() => window.history.state?.helmanDetail as number | undefined);
        /** As Helman's dialog does: an entry for each detail, on top of the state it finds, and Back from the first one closes it. */
        const openDetails = () => helmanDetail.evaluate((el) => {
            for (const helmanDetail of [1, 2]) window.history.pushState({ ...window.history.state, helmanDetail }, "");
            const onPop = () => {
                if (window.history.state?.helmanDetail) return;
                window.removeEventListener("popstate", onPop);
                el.dispatchEvent(new CustomEvent("closed"));
            };
            window.addEventListener("popstate", onPop);
        });
        const showDetail = () => page.evaluate((entityId) => (window as any).__shp.el.shadowRoot.querySelector(".layout")
            .dispatchEvent(new CustomEvent("hass-more-info", { detail: { entityId }, bubbles: true, composed: true })), LIGHT).then(() => settle(page));

        for (const [view, target] of [["electricity", ".rooms .device[data-device-id=tv] .detail"], ["electricity", "[data-node=house]"], ["plan"]] as const) {
            if (view === "electricity") {
                await select(page, view);
                await tapRoom(page, 0);
                await tap(page, panel(page).locator(target));
            } else {
                await openDetail(page);
                await showDetail();
            }
            const expectUnder = () => view === "electricity" ? expectOpen(page, livingRoom.name) : expect(detail(page)).toHaveCount(1);
            await openDetails();
            await goBack(page);
            expect(await helmanEntry()).toBe(1);
            await expect(helmanDetail).toHaveCount(1);
            await expectUnder();
            await goBack(page);
            expect(await helmanEntry()).toBeUndefined();
            await expect(helmanDetail).toHaveCount(0);
            await expectUnder();
            await goBack(page);
            await expectPlanEntry(page);
        }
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
        await section.locator("[data-option=show_sources] ha-switch").click();
        await section.locator("[data-option=return_after]").locator("input[type=number], [role=spinbutton]").first().fill("7");
        await section.locator(".limits input").nth(1).fill("400");
        await expect(section.locator("[data-option=panel_width] input")).toHaveValue("380");
        await section.locator("[data-option=panel_width] input").fill("450");
        await section.locator("[data-option=panel_height]").locator("input[type=number], [role=spinbutton]").first().fill("70");

        await expect.poll(() => editor.evaluate((el: any) => el._config.electricity_view)).toEqual({
            position: "top_left", offset_x: 100, offset_y: "5%", show_power: false, show_sources: false, return_after: 7, limits: [50, 400, 1000], panel_width: 450, panel_height: 70,
        });
    });
});
