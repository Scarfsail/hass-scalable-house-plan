import { LitElement, css, html, nothing } from "lit";
import { customElement, property } from "lit/decorators.js";
import type { HomeAssistant } from "../../types/ha";
import { getLocalizeFunction } from "../localize";
import { formatPower, type PowerTotal } from "../utils/electricity";

/** One button that switches between the normal plan and the electricity view; the half of the open one is lit, with the watts beside the bolt. */
@customElement("electricity-switch-shp")
export class ElectricitySwitch extends LitElement {
    // Static styles
    static styles = css`
        :host {
            display: flex;
            flex-shrink: 0;
        }

        ha-icon {
            display: flex;
        }

        button {
            display: flex;
            padding: 3px;
            border: none;
            border-radius: 999px;
            background: rgba(20, 20, 20, 0.85);
            color: #e1e1e1;
            font: inherit;
            font-size: 15px;
            font-weight: 500;
            white-space: nowrap;
            cursor: pointer;
            --mdc-icon-size: 20px;
        }

        .plan,
        .electricity {
            display: flex;
            align-items: center;
            gap: 6px;
            height: 36px;
            padding: 0 12px;
            border-radius: 999px;
        }

        .lit {
            background: #ffc107;
            color: #1c1c1c;
        }

        @media (max-width: 480px) {
            .plan,
            .electricity {
                padding: 0 8px;
            }
        }
    `;

    // Public properties
    @property({ attribute: false }) public hass!: HomeAssistant;
    /** The electricity view is the open one. */
    @property({ type: Boolean }) public active = false;
    @property({ attribute: false }) public total?: PowerTotal;
    @property({ attribute: false }) public onToggle!: () => void;

    // Render method
    render() {
        // The view that a tap opens
        const label = getLocalizeFunction(this.hass)(this.active ? 'electricity.normal_plan' : 'electricity.electricity_view');
        return html`
            <button title=${label} aria-label=${label} @click=${() => this.onToggle()}>
                <span class="plan ${this.active ? '' : 'lit'}">
                    <ha-icon icon="mdi:floor-plan"></ha-icon>
                </span>
                <span class="electricity ${this.active ? 'lit' : ''}">
                    <ha-icon icon="mdi:flash"></ha-icon>
                    ${this.total ? html`<span>${formatPower(this.total)}</span>` : nothing}
                </span>
            </button>
        `;
    }
}
