import { LitElement, css, html } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import type { HomeAssistant } from "../../types/ha";

/** How long the wanted state is shown after its call, until the real one should have arrived. */
const CONFIRM_MS = 2000;

/** Switches a device in its row of the electricity panel. It moves at once, before the device reports its new state. */
@customElement("electricity-toggle-shp")
export class ElectricityToggle extends LitElement {
    // Static styles
    static styles = css`
        /* As high as the row. Above the button that covers all of it. */
        :host {
            position: relative;
            z-index: 1;
            display: flex;
            flex-shrink: 0;
            align-self: stretch;
            align-items: center;
        }

        button {
            --track-color: var(--secondary-text-color);
            display: flex;
            align-items: center;
            box-sizing: border-box;
            width: 38px;
            height: 20px;
            padding: 0 1px;
            border: 2px solid var(--track-color);
            border-radius: 10px;
            background: color-mix(in srgb, var(--track-color) 15%, transparent);
            cursor: pointer;
        }

        /* The tap area reaches the edges of the row */
        button::after {
            content: "";
            position: absolute;
            inset: 0 -8px -2px;
        }

        button.cuts[aria-checked="false"] {
            --track-color: var(--no-power-color);
        }

        button[aria-checked="true"] {
            --track-color: #ffc107;
            background: var(--track-color);
        }

        .thumb {
            width: 14px;
            height: 14px;
            border-radius: 50%;
            background: var(--secondary-text-color);
            transition: transform 0.15s;
        }

        [aria-checked="true"] .thumb {
            background: #1c1c1c;
            transform: translateX(18px);
        }
    `;

    // Private properties
    private _lastTap = 0;  // What an earlier one has started is ignored
    private _confirmTimer?: number;

    // Public properties
    @property({ attribute: false }) public hass!: HomeAssistant;
    @property({ attribute: false }) public entityId!: string;
    /** The name of the device. */
    @property({ attribute: false }) public label!: string;
    @property({ type: Boolean }) public on = false;
    /** What is off here cuts power. */
    @property({ type: Boolean }) public cuts = false;

    // State properties
    @state() private _wanted?: boolean;

    // Lifecycle methods
    disconnectedCallback() {
        super.disconnectedCallback();
        this._showReal();
    }

    // Render method
    render() {
        return html`
            <button class=${this.cuts ? "cuts" : ""} role="switch" aria-checked=${this._wanted ?? this.on} aria-label=${this.label} @click=${this._switch}>
                <span class="thumb"></span>
            </button>
        `;
    }

    // Private helper methods
    /** Not with `toggle`, so that the command matches what the user saw. */
    private _switch() {
        const wanted = !(this._wanted ?? this.on);
        this._showReal();
        this._wanted = wanted;
        const tap = this._lastTap;
        const ifLast = (action: () => void) => () => { if (tap === this._lastTap) action(); };
        // Home Assistant itself shows the error of a failed call
        this.hass.callService("homeassistant", wanted ? "turn_on" : "turn_off", { entity_id: this.entityId }).then(
            ifLast(() => { this._confirmTimer = window.setTimeout(() => this._showReal(), CONFIRM_MS); }),
            ifLast(() => this._showReal()),
        );
    }

    /** Ends what the last tap has started. */
    private _showReal() {
        clearTimeout(this._confirmTimer);
        this._wanted = undefined;
        this._lastTap++;
    }
}
