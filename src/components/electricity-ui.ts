import { css, html, nothing } from "lit";
import type { HomeAssistant } from "../../types/ha";
import type { LocalizeFunction } from "../localize";
import { DEFAULT_DEVICE_ICON, formatPower, getHouseShare, getPowerColor, type DeviceStatus, type PowerTotal } from "../utils/electricity";
import type { ElectricityDevice } from "../utils/helman";

export const BOX_ICON = "mdi:dip-switch";

/** The colours of a device's state, for its icon in a row and on the plan. */
export const toneStyles = css`
    .using {
        --tone-color: #ffc107;
    }

    .idle {
        --tone-color: var(--primary-text-color);
    }

    .off {
        --tone-color: var(--secondary-text-color);
    }

    /* Not the red of the gauge */
    .no_power {
        --tone-color: #ef6c5a;
    }

    ha-icon,
    ha-state-icon {
        display: flex;
        flex-shrink: 0;
        color: var(--tone-color, var(--secondary-text-color));
    }
`;

/** Rows of the electricity panel. */
export const electricityStyles = [toneStyles, css`
    button {
        padding: 0;
        border: none;
        background: none;
        color: inherit;
        font: inherit;
        cursor: pointer;
    }

    .row {
        position: relative;
        isolation: isolate;
        display: flex;
        align-items: center;
        gap: 12px;
        width: 100%;
        min-height: 34px;
        box-sizing: border-box;
        padding: 1px 8px;
        border-radius: 6px;
        text-align: start;
        --mdc-icon-size: 22px;
    }

    .gauge {
        position: absolute;
        inset: 0 auto 0 0;
        z-index: -1;
        border-radius: 6px;
        opacity: 0.35;
    }

    .text {
        flex: 1;
        min-width: 0;
        overflow-wrap: anywhere;
    }

    .name,
    .note {
        display: block;
        line-height: 18px;
    }

    .note {
        color: var(--secondary-text-color);
        font-size: 12px;
        line-height: 14px;
    }

    .value {
        font-weight: 500;
        white-space: nowrap;
    }

    .off .name,
    .no_power .name,
    .off .value {
        color: var(--secondary-text-color);
    }

    /* Darker in the light theme, to be read on white */
    .no_power .value {
        color: color-mix(in srgb, #ef6c5a 80%, var(--primary-text-color));
    }
`];

/** Its own icon, else the one Home Assistant gives what switches it. */
export function renderDeviceIcon(hass: HomeAssistant, device: ElectricityDevice) {
    const control = hass.states[device.switchEntityId ?? device.coverEntityId ?? ""];
    return !device.icon && control
        ? html`<ha-state-icon .hass=${hass} .stateObj=${control}></ha-state-icon>`
        : html`<ha-icon icon=${device.icon ?? DEFAULT_DEVICE_ICON}></ha-icon>`;
}

/** Behind a row: its part of the house's power. */
export function renderGauge(power: PowerTotal | null, house: PowerTotal | undefined, limits: number[]) {
    const share = getHouseShare(power, house);
    return share === undefined ? nothing
        : html`<span class="gauge" style="width: ${share * 100}%; background: ${getPowerColor(power!.power, limits)}"></span>`;
}

export function getStatusText({ text, power }: DeviceStatus, localize: LocalizeFunction): string {
    if (text !== "power") return localize(`electricity.${text}`);
    return power ? formatPower(power) : "—";
}
