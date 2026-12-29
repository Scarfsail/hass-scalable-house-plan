import { test, expect } from "@playwright/test";
import { PinchZoomController } from "../../src/utils/pinch-zoom-controller";

/** A controller of a plan of 1000 x 800 px in a space of 500 x 400 px, zoomed by two fingers on it. */
function createController() {
    const listeners: Record<string, (event: object) => void> = {};
    const outer = {
        addEventListener: (type: string, listener: (event: object) => void) => { listeners[type] = listener; },
        getBoundingClientRect: () => ({ left: 0, top: 0 }),
    };
    const controller = new PinchZoomController(outer as unknown as HTMLElement, { style: {} } as HTMLElement, () => {});
    controller.attach();
    const touch = (type: string, ...points: [number, number][]) =>
        listeners[type]({ touches: points.map(([clientX, clientY]) => ({ clientX, clientY })), preventDefault: () => {} });
    /** From the fingers' distance to another one, both around the middle of the space. */
    const pinch = (from: number, to: number) => {
        touch("touchstart", [250 - from / 2, 200], [250 + from / 2, 200]);
        touch("touchmove", [250 - to / 2, 200], [250 + to / 2, 200]);
        touch("touchend");
    };
    const pan = (x: number, y: number) => {
        touch("touchstart", [200, 200]);
        touch("touchmove", [200 + x, 200 + y]);
        touch("touchend");
    };
    const update = (scale: number, width: number) => controller.updateBaseScale(scale, scale, width, 400, 1000, 800);
    const transform = () => [controller.userZoom, controller.panX, controller.panY];
    return { pinch, pan, update, transform };
}

test.describe("PinchZoomController.updateBaseScale tells whether the zoom or the pan changed", () => {
    test("a zoomed plan is reset by another scale", () => {
        const { pinch, update, transform } = createController();
        expect(update(0.5, 500)).toBe(false);
        pinch(100, 200);
        expect(update(0.5, 500)).toBe(false);
        expect(update(0.4, 400)).toBe(true);
        expect(transform()).toEqual([1, 0, 0]);
        expect(update(0.4, 400)).toBe(false);
    });

    test("the same scale in a wider space moves a plan at its right edge", () => {
        const { pinch, pan, update, transform } = createController();
        update(0.5, 500);
        pinch(100, 200);
        pan(-900, 0);
        expect(transform()).toEqual([2, -500, -200]);
        expect(update(0.5, 700)).toBe(true);
        expect(transform()).toEqual([2, -300, -200]);
        expect(update(0.5, 700)).toBe(false);
    });

    test("a pan left at zoom 1 is reset by another scale", () => {
        const { pinch, pan, update, transform } = createController();
        // A plan larger than its space, as with min_scale
        update(0.9, 500);
        pinch(100, 200);
        pan(-300, 0);
        pinch(200, 100);
        expect(transform()).toEqual([1, -150, 0]);
        expect(update(1, 500)).toBe(true);
        expect(transform()).toEqual([1, 0, 0]);
    });
});
