import { LitElement, css, html, nothing } from "lit";
import { customElement, property } from "lit/decorators.js";
import type { HomeAssistant } from "../../types/ha";
import { getLocalizeFunction } from "../localize";
import { formatPower, type PowerTotal } from "../utils/electricity";

/** Two buttons that switch between the normal plan and the electricity view, with the watts beside the bolt. */
@customElement("electricity-switch-shp")
export class ElectricitySwitch extends LitElement {
    // Static styles
    static styles = css`
        :host {
            display: flex;
            flex-shrink: 0;
            padding: 3px;
            border-radius: 999px;
            background: rgba(20, 20, 20, 0.85);
        }

        ha-icon {
            display: flex;
        }

        button {
            display: flex;
            align-items: center;
            gap: 6px;
            height: 36px;
            padding: 0 12px;
            border: none;
            border-radius: 999px;
            background: none;
            color: #e1e1e1;
            font: inherit;
            font-size: 15px;
            font-weight: 500;
            white-space: nowrap;
            cursor: pointer;
            --mdc-icon-size: 20px;
        }

        button[aria-pressed="true"] {
            background: #ffc107;
            color: #1c1c1c;
        }

        @media (max-width: 480px) {
            button {
                padding: 0 8px;
            }
        }
    `;

    // Public properties
    @property({ attribute: false }) public hass!: HomeAssistant;
    /** The electricity view is the chosen one. */
    @property({ type: Boolean }) public active = false;
    @property({ attribute: false }) public total?: PowerTotal;
    @property({ attribute: false }) public onSelect!: (electricity: boolean) => void;

    // Render method
    render() {
        const localize = getLocalizeFunction(this.hass);
        return html`
            <button class="plan" aria-pressed=${!this.active} title=${localize('electricity.normal_plan')} @click=${() => this.onSelect(false)}>
                <ha-icon icon="mdi:floor-plan"></ha-icon>
            </button>
            <button class="electricity" aria-pressed=${this.active} title=${localize('electricity.electricity_view')} @click=${() => this.onSelect(true)}>
                <ha-icon icon="mdi:flash"></ha-icon>
                ${this.total ? html`<span>${formatPower(this.total)}</span>` : nothing}
            </button>
        `;
    }
}
