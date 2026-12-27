import { LitElement, css, html } from "lit";
import { customElement, property } from "lit/decorators.js";
import type { HomeAssistant } from "../../types/ha";
import { getLocalizeFunction } from "../localize";
import { getAreaName } from "../utils/area-helpers";
import { DEFAULT_DEVICE_ICON, formatPower, type DeviceReading } from "../utils/electricity";
import { popupStyles } from "./popup-styles";

/**
 * Popup with the devices that serve several rooms without counting in one of them.
 * Rendered by the main card above the overview; fires `closed`.
 */
@customElement("electricity-shared-shp")
export class ElectricityShared extends LitElement {
    // Static styles
    static styles = [popupStyles, css`
        .devices {
            display: flex;
            flex-direction: column;
            gap: 10px;
            max-height: 60vh;
            overflow-y: auto;
        }

        .device {
            display: flex;
            align-items: center;
            gap: 12px;
        }

        ha-icon {
            display: flex;
        }

        .name {
            flex: 1;
            min-width: 0;
        }

        .secondary {
            font-size: 12px;
        }

        .power {
            white-space: nowrap;
        }
    `];

    // Public properties
    @property({ attribute: false }) public hass!: HomeAssistant;
    @property({ attribute: false }) public devices!: DeviceReading[];

    // Lifecycle methods
    connectedCallback() {
        super.connectedCallback();
        window.addEventListener('keydown', this._handleKeyDown);
    }

    disconnectedCallback() {
        super.disconnectedCallback();
        window.removeEventListener('keydown', this._handleKeyDown);
    }

    // Render method
    render() {
        return html`
            <div class="backdrop" @click=${this._close}></div>
            <div class="panel">
                <div class="header">
                    <span>${getLocalizeFunction(this.hass)('electricity.shared')}</span>
                    <button class="close" @click=${this._close}>✕</button>
                </div>
                <div class="devices">
                    ${this.devices.map(({ device, ownPower }) => html`
                        <div class="device">
                            <ha-icon icon=${device.icon ?? DEFAULT_DEVICE_ICON}></ha-icon>
                            <div class="name">
                                ${device.name}
                                <div class="secondary">${device.areaIds.map((areaId) => getAreaName(this.hass, areaId) ?? areaId).join(', ')}</div>
                            </div>
                            <span class="power">${formatPower({ power: ownPower!, isEstimated: device.isEstimated })}</span>
                        </div>
                    `)}
                </div>
            </div>
        `;
    }

    // Private helper methods
    private _handleKeyDown = (ev: KeyboardEvent) => {
        if (ev.key === 'Escape') this._close();
    };

    private _close() {
        this.dispatchEvent(new CustomEvent('closed'));
    }
}
