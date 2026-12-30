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

    /* At the bottom of a box's heading and of the open room's title */
    .share-line {
        position: absolute;
        inset: auto 0 0;
        height: 3px;
        background: color-mix(in srgb, var(--primary-text-color) 20%, transparent);
    }

    .share {
        position: absolute;
        inset: 0 auto 0 0;
    }

    .gauge.neutral,
    .share.neutral {
        background: var(--secondary-text-color);
    }

    .icon {
        position: relative;
        flex-shrink: 0;
    }

    /* At the corner of a row's icon, within the usual height of the row; takes no tap from what is under it */
    .count {
        position: absolute;
        right: calc(50% - 20px);
        bottom: calc(50% - 16px);
        box-sizing: border-box;
        min-width: 15px;
        height: 15px;
        padding: 0 3px;
        border-radius: 8px;
        box-shadow: 0 0 0 1px var(--card-background-color);
        background: var(--tone-color, var(--secondary-text-color));
        color: var(--card-background-color);
        font-size: 11px;
        font-weight: 700;
        line-height: 15px;
        text-align: center;
        pointer-events: none;
    }

    /* White can't be read on these */
    .using .count,
    .no_power .count,
    .box.on-way .count {
        color: #1c1c1c;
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

    .power {
        display: flex;
        flex-direction: column;
        flex-shrink: 0;
        align-items: flex-end;
        white-space: nowrap;
    }

    .value {
        font-weight: 500;
        line-height: 18px;
        white-space: nowrap;
    }

    .whole {
        color: var(--secondary-text-color);
        font-size: 12px;
        line-height: 14px;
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

/** How many rows are directly under this one, on its icon; none for 0. */
export function renderCount(count: number) {
    return count > 0 ? html`<span class="count" aria-hidden="true">${count}</span>` : nothing;
}

/** Behind a row: its part of the house's power, over the `whole` it is a part of. */
export function renderGauge(power: PowerTotal | null, house: PowerTotal | undefined, limits: number[], whole: PowerTotal | null = null) {
    return renderShares("gauge", power, whole, house, limits);
}

/** The same as a line, on a track as long as the house's power; none while that is not known. */
export function renderShareLine(part: PowerTotal | null, whole: PowerTotal | null, house: PowerTotal | undefined, limits: number[]) {
    return house && house.power > 0 ? html`<span class="share-line">${renderShares("share", part, whole, house, limits)}</span>` : nothing;
}

/** The whole in grey, and over it the part in the colour of its power. */
function renderShares(className: string, part: PowerTotal | null, whole: PowerTotal | null, house: PowerTotal | undefined, limits: number[]) {
    const [partShare, wholeShare] = [getHouseShare(part, house), getHouseShare(whole, house)];
    return html`
        ${wholeShare === undefined ? nothing : html`<span class="${className} neutral" style="width: ${wholeShare * 100}%"></span>`}
        ${partShare === undefined ? nothing
            : html`<span class=${className} style="width: ${partShare * 100}%; background: ${getPowerColor(part!.power, limits)}"></span>`}
    `;
}

/** A value, and under it the whole it is a part of. */
export function renderPower(value: string, whole: PowerTotal | undefined, localize: LocalizeFunction, className = "value") {
    return html`
        <span class="power">
            <span class=${className}>${value}</span>
            ${whole ? html`<span class="whole">${localize("electricity.of_total").replace("{power}", () => formatPower(whole))}</span>` : nothing}
        </span>
    `;
}

export function getStatusText({ text, power }: DeviceStatus, localize: LocalizeFunction): string {
    if (text !== "power") return localize(`electricity.${text}`);
    return power ? formatPower(power) : "—";
}
