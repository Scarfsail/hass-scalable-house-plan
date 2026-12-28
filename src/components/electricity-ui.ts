import { css, html } from "lit";
import type { HomeAssistant } from "../../types/ha";
import type { LocalizeFunction } from "../localize";
import { DEFAULT_DEVICE_ICON, formatPower, type DeviceStatus } from "../utils/electricity";
import type { ElectricityDevice } from "../utils/helman";

export const BOX_ICON = "mdi:dip-switch";

/** Rows and buttons of a room's electricity view, and the colours of a device's state. */
export const electricityStyles = css`
    ha-icon,
    ha-state-icon {
        display: flex;
        flex-shrink: 0;
    }

    button {
        border: none;
        background: none;
        color: inherit;
        font: inherit;
        cursor: pointer;
    }

    .row {
        display: flex;
        align-items: center;
        gap: 12px;
        width: 100%;
        min-height: 48px;
        box-sizing: border-box;
        padding: 6px 10px 6px 8px;
        text-align: start;
        --mdc-icon-size: 22px;
    }

    .text {
        flex: 1;
        min-width: 0;
        overflow-wrap: anywhere;
    }

    .name,
    .note {
        display: block;
    }

    .note {
        color: var(--secondary-text-color);
        font-size: 12px;
    }

    .value {
        font-weight: 500;
        white-space: nowrap;
    }

    .row > ha-icon {
        color: var(--secondary-text-color);
    }

    .using ha-icon,
    .using ha-state-icon {
        color: #ffc107;
    }

    .on ha-icon,
    .on ha-state-icon,
    .on .value {
        color: #66bb6a;
    }

    .warning ha-icon,
    .warning ha-state-icon,
    .warning .value {
        color: #ff9800;
    }

    .muted ha-icon,
    .muted ha-state-icon,
    .muted .value {
        color: var(--secondary-text-color);
    }

    .buttons {
        display: flex;
        flex-wrap: wrap;
        gap: 8px;
        padding: 6px 10px 10px;
    }

    .buttons button {
        padding: 8px 16px;
        border-radius: 999px;
        background: rgba(127, 127, 127, 0.35);
        font-size: 13px;
        font-weight: 500;
    }
`;

/** Its own icon, else the one Home Assistant gives what switches it. */
export function renderDeviceIcon(hass: HomeAssistant, device: ElectricityDevice) {
    const control = hass.states[device.switchEntityId ?? device.coverEntityId ?? ""];
    return !device.icon && control
        ? html`<ha-state-icon .hass=${hass} .stateObj=${control}></ha-state-icon>`
        : html`<ha-icon icon=${device.icon ?? DEFAULT_DEVICE_ICON}></ha-icon>`;
}

export function getStatusText({ text, power }: DeviceStatus, localize: LocalizeFunction): string {
    if (text !== "power") return localize(`electricity.${text}`);
    return power ? formatPower(power) : "—";
}
