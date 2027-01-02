import { LitElement, css, html, nothing } from "lit";
import { customElement, property } from "lit/decorators.js";
import type { HomeAssistant } from "../../types/ha";
import { getLocalizeFunction } from "../localize";
import { formatPower, type PowerTotal } from "../utils/electricity";
import { switchStyles } from "./electricity-ui";

/** One button that switches between the normal plan and the electricity view; the half of the open one is lit, with the watts beside the bolt. */
@customElement("electricity-switch-shp")
export class ElectricitySwitch extends LitElement {
    // Static styles
    static styles = [switchStyles, css`
        :host {
            display: flex;
            flex-shrink: 0;
        }

        ha-icon {
            display: flex;
        }

        button {
            border: none;
            background: rgba(20, 20, 20, 0.85);
            color: #e1e1e1;
            font: inherit;
            cursor: pointer;
        }

        .half {
            height: 36px;
            padding: 0 12px;
        }

        @media (max-width: 480px) {
            .half {
                padding: 0 8px;
            }
        }
    `];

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
            <button class="switch" title=${label} aria-label=${label} @click=${() => this.onToggle()}>
                <span class="half plan ${this.active ? '' : 'lit'}">
                    <ha-icon icon="mdi:floor-plan"></ha-icon>
                </span>
                <span class="half electricity ${this.active ? 'lit' : ''}">
                    <ha-icon icon="mdi:flash"></ha-icon>
                    ${this.total ? html`<span>${formatPower(this.total)}</span>` : nothing}
                </span>
            </button>
        `;
    }
}
