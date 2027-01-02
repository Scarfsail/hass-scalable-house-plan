import { css, html, nothing } from "lit";
import type { HomeAssistant } from "../../types/ha";
import type { LocalizeFunction } from "../localize";
import { DEFAULT_DEVICE_ICON, formatPower, getHouseShare, getPowerColor, type DeviceStatus, type PowerTotal } from "../utils/electricity";
import type { ElectricityDevice } from "../utils/helman";
import type { NameMatch } from "../utils/name-search";

export const BOX_ICON = "mdi:dip-switch";

/** The colour of an icon in a row and on the plan: orange is on, as in Home Assistant, everything else is grey. */
export const toneStyles = css`
    .on {
        --tone-color: #ffc107;
    }

    ha-icon,
    ha-state-icon {
        display: flex;
        flex-shrink: 0;
        color: var(--tone-color, var(--secondary-text-color));
    }
`;

/** One button with two halves, the one of what is open lit. */
export const switchStyles = css`
    .switch {
        display: flex;
        padding: 3px;
        border-radius: 999px;
        font-size: 15px;
        font-weight: 500;
        white-space: nowrap;
        --mdc-icon-size: 20px;
    }

    .half {
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
        border-radius: 999px;
    }

    .lit {
        background: #ffc107;
        color: #1c1c1c;
    }
`;

/** Rows of the electricity panel. */
export const electricityStyles = [toneStyles, css`
    /* Power in use: the watts and the line to the row. Darker in the light theme, to be read on white. */
    :host {
        --using-color: color-mix(in srgb, #3cb043 60%, var(--primary-text-color));
        /* Not the red of the share line */
        --no-power-color: color-mix(in srgb, #ef6c5a 80%, var(--primary-text-color));
    }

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
        /* The share line is at the bottom */
        padding: 0 8px 2px;
        border-radius: 6px;
        text-align: start;
        --mdc-icon-size: 22px;
    }

    /* Under the name, clear of the outline of a selected row. As long in every row, so that they compare; takes no tap from the row. */
    .share-line {
        position: absolute;
        left: 42px;
        bottom: 1px;
        width: 72px;
        height: 2px;
        pointer-events: none;
        background: color-mix(in srgb, var(--primary-text-color) 20%, transparent);
    }

    .share {
        position: absolute;
        inset: 0 auto 0 0;
        min-width: 2px;
    }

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
    .on .count {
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

    /* Up from the share line, which would cut its letters */
    .note {
        position: relative;
        top: -1px;
        color: var(--secondary-text-color);
        font-size: 12px;
        line-height: 14px;
    }

    /* What a search has found in a name */
    mark {
        border-radius: 2px;
        background: color-mix(in srgb, var(--primary-color) 45%, transparent);
        color: inherit;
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

    .using .value {
        color: var(--using-color);
    }

    .off .name,
    .no_power .name,
    .off .value {
        color: var(--secondary-text-color);
    }

    .no_power .value {
        color: var(--no-power-color);
    }
`];

/** Its own icon, else the one Home Assistant gives what switches it. */
export function renderDeviceIcon(hass: HomeAssistant, device: ElectricityDevice) {
    const control = hass.states[device.switchEntityId ?? device.coverEntityId ?? ""];
    return !device.icon && control
        ? html`<ha-state-icon .hass=${hass} .stateObj=${control}></ha-state-icon>`
        : html`<ha-icon icon=${device.icon ?? DEFAULT_DEVICE_ICON}></ha-icon>`;
}

/** A name, with the parts marked that a search has found in it. */
export function renderName(name: string, match?: NameMatch) {
    const ranges = match?.(name);
    if (!ranges) return name;
    return html`${ranges.map(([start, end], index) =>
        html`${name.slice(ranges[index - 1]?.[1] ?? 0, start)}<mark>${name.slice(start, end)}</mark>`)}${name.slice(ranges[ranges.length - 1][1])}`;
}

/** How many rows are directly under this one, on its icon; none for 0. */
export function renderCount(count: number) {
    return count > 0 ? html`<span class="count" aria-hidden="true">${count}</span>` : nothing;
}

/** The share of the house's power, on a track as long as all of it: the whole in grey, and over it the part in the colour of its power. None without a share. */
export function renderShareLine(part: PowerTotal | null, whole: PowerTotal | null, house: PowerTotal | undefined, limits: number[]) {
    const [partShare, wholeShare] = [getHouseShare(part, house), getHouseShare(whole, house)];
    return partShare === undefined && wholeShare === undefined ? nothing : html`
        <span class="share-line">
            ${wholeShare === undefined ? nothing : html`<span class="share neutral" style="width: ${wholeShare * 100}%"></span>`}
            ${partShare === undefined ? nothing
                : html`<span class="share" style="width: ${partShare * 100}%; background: ${getPowerColor(part!.power, limits)}"></span>`}
        </span>
    `;
}

/** A value, and under it the whole it is a part of. */
export function renderPower(value: string, whole: PowerTotal | undefined, localize: LocalizeFunction) {
    return html`
        <span class="power">
            <span class="value">${value}</span>
            ${whole ? html`<span class="whole">${localize("electricity.of_total").replace("{power}", () => formatPower(whole))}</span>` : nothing}
        </span>
    `;
}

export function getStatusText({ text, power }: DeviceStatus, localize: LocalizeFunction): string {
    if (text !== "power") return localize(`electricity.${text}`);
    return power ? formatPower(power) : "—";
}
