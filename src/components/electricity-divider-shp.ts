import { LitElement, css, html } from "lit";
import { customElement, property } from "lit/decorators.js";
import type { HomeAssistant } from "../../types/ha";
import { getLocalizeFunction } from "../localize";
import { limitPanelSize, type PanelLimits } from "../utils/electricity-panel";

/** A press that moves less is a tap. */
const DRAG_FROM_PX = 5;

const DOUBLE_TAP_MS = 300;

/** What an arrow key adds or takes: px beside the plan, % of the card's height under it. */
const KEY_STEP = { wide: 20, narrow: 2 };

/**
 * The edge of the electricity panel. Dragging it, or the arrow keys, change the panel's size, and a double-tap returns
 * to that of the config.
 */
@customElement("electricity-divider-shp")
export class ElectricityDivider extends LitElement {
    // Static styles
    static styles = css`
        :host {
            display: block;
        }

        div {
            display: flex;
            align-items: center;
            justify-content: center;
            height: 100%;
            outline: none;
            cursor: col-resize;
            touch-action: none;
            user-select: none;
            -webkit-user-select: none;
        }

        div[aria-orientation="horizontal"] {
            cursor: row-resize;
        }

        span {
            width: 6px;
            height: 44px;
            border-radius: 3px;
            background: #888;
        }

        div[aria-orientation="horizontal"] span {
            width: 44px;
            height: 6px;
        }

        div:active span,
        div:focus-visible span {
            background: var(--primary-color);
        }
    `;

    // Private properties
    private _press?: { id: number; x: number; y: number; size: number; isDrag: boolean };
    private _draggedSize = 0;
    private _frame?: number;
    private _lastTap = -Infinity;

    // Public properties
    @property({ attribute: false }) public hass!: HomeAssistant;
    /** The panel is under the plan. */
    @property({ type: Boolean }) public narrow = false;
    /** Of the panel: in px beside the plan, in % of the card's height under it. */
    @property({ attribute: false }) public size!: number;
    @property({ attribute: false }) public limits!: PanelLimits;
    @property({ attribute: false }) public cardHeight!: number;
    /** While dragging, at most once in a frame. */
    @property({ attribute: false }) public onDrag!: (size: number) => void;
    /** At the end, and without a size to return to that of the config. */
    @property({ attribute: false }) public onResize!: (size?: number) => void;

    // Lifecycle methods
    disconnectedCallback() {
        super.disconnectedCallback();
        this._end();
    }

    willUpdate(changedProperties: Map<string, unknown>) {
        // A card turned under the finger has another size to drag
        if (changedProperties.has("narrow")) {
            this._press = undefined;
            this._lastTap = -Infinity;
            this._cancelFrame();
        }
    }

    // Render method
    render() {
        const label = getLocalizeFunction(this.hass)("electricity.resize");
        return html`
            <div
                role="separator"
                tabindex="0"
                title=${label}
                aria-label=${label}
                aria-orientation=${this.narrow ? "horizontal" : "vertical"}
                aria-valuenow=${Math.round(this.size)}
                aria-valuemin=${Math.round(this.limits.min)}
                aria-valuemax=${Math.round(this.limits.max)}
                @pointerdown=${this._start}
                @pointermove=${this._move}
                @pointerup=${this._release}
                @lostpointercapture=${this._lose}
                @keydown=${this._handleKey}
            ><span></span></div>
        `;
    }

    // Private helper methods
    private _start(event: PointerEvent) {
        if (event.button !== 0 || !event.isPrimary) return;
        (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
        this._press = { id: event.pointerId, x: event.clientX, y: event.clientY, size: this.size, isDrag: false };
    }

    private _move({ pointerId, clientX, clientY }: PointerEvent) {
        const press = this._press;
        if (press?.id !== pointerId) return;
        const [x, y] = [press.x - clientX, press.y - clientY];
        press.isDrag ||= Math.hypot(x, y) >= DRAG_FROM_PX;
        if (!press.isDrag) return;
        this._draggedSize = limitPanelSize(press.size + (this.narrow ? y / this.cardHeight * 100 : x), this.limits);
        this._frame ??= requestAnimationFrame(() => {
            this._frame = undefined;
            this.onDrag(this._draggedSize);
        });
    }

    private _release(event: PointerEvent) {
        if (this._press?.id !== event.pointerId) return;
        // It can be further than the last move
        this._move(event);
        if (this._press.isDrag) {
            this._lastTap = -Infinity;
            this._end();
            return;
        }
        this._press = undefined;
        const isDoubleTap = event.timeStamp - this._lastTap < DOUBLE_TAP_MS;
        this._lastTap = isDoubleTap ? -Infinity : event.timeStamp;
        if (isDoubleTap) this.onResize();
    }

    /** Not of another finger on the line. */
    private _lose({ pointerId }: PointerEvent) {
        if (this._press?.id === pointerId) this._end();
    }

    /** Also of a cancelled drag or a lost pointer: the panel stays as it is. */
    private _end() {
        const isDrag = this._press?.isDrag;
        this._press = undefined;
        if (!isDrag) return;
        this._cancelFrame();
        this.onDrag(this._draggedSize);
        this.onResize(this._draggedSize);
    }

    private _cancelFrame() {
        cancelAnimationFrame(this._frame!);
        this._frame = undefined;
    }

    private _handleKey(event: KeyboardEvent) {
        const [larger, smaller] = this.narrow ? ["ArrowUp", "ArrowDown"] : ["ArrowLeft", "ArrowRight"];
        if (event.key !== larger && event.key !== smaller) return;
        event.preventDefault();
        const step = this.narrow ? KEY_STEP.narrow : KEY_STEP.wide;
        this.onResize(limitPanelSize(this.size + (event.key === larger ? step : -step), this.limits));
    }
}
