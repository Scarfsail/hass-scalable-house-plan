import { LitElement, css, html, nothing, type TemplateResult } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { repeat } from "lit/directives/repeat.js";
import type { HomeAssistant } from "../../types/ha";
import { getLocalizeFunction, localizeCount, type LocalizeFunction } from "../localize";
import { getAreaName, shortenAreaNames } from "../utils/area-helpers";
import {
    formatPower,
    getSelectionAbove,
    getShownWhole,
    getWayIds,
    USING_FROM_W,
    type BoxReading,
    type DeviceNode,
    type DeviceNote,
    type ElectricityList,
    type ElectricityModel,
    type ElectricitySelection,
    type PowerTotal,
    type TreeSection,
} from "../utils/electricity";
import type { ElectricityDevice } from "../utils/helman";
import type { NameMatch } from "../utils/name-search";
import { BOX_ICON, electricityStyles, getStatusText, renderCount, renderDeviceIcon, renderName, renderPower, renderShareLine } from "./electricity-ui";

/** Looks of the lines to the rows, the strongest first: the way to the selected row, the row's tone, the row that unfolds more. */
const LINE_LOOKS = ["way", "using", "idle", "no_power", "off", "more"] as const;

/** A row under another one, which draws its lines. */
interface LinkedRow {
    key: string;
    look: (typeof LINE_LOOKS)[number];
    render: (lines: TemplateResult) => TemplateResult;
}

/**
 * Rows from the distribution box down to the devices: the whole tree of an open place, or boxes with
 * what is in them. A tap selects a row, nothing is switched.
 */
@customElement("electricity-tree-shp")
export class ElectricityTreeElement extends LitElement {
    // Static styles
    static styles = [...electricityStyles, css`
        :host {
            display: block;
        }

        .section + .section {
            margin-top: 14px;
        }

        /* A distribution box, around what is in it */
        .frame {
            overflow: clip;
            border: 1px solid color-mix(in srgb, var(--primary-text-color) 30%, transparent);
            border-radius: 8px;
        }

        .frame:has(> .selected) {
            border-color: #4fc3f7;
        }

        .frame > .item {
            margin: 0 5px;
        }

        .frame > .item:last-child {
            margin-bottom: 6px;
        }

        .heading {
            min-height: 40px;
            border-bottom: 1px solid var(--divider-color);
            border-radius: 0;
        }

        .heading .name {
            font-weight: 500;
        }

        .heading.box {
            min-height: 43px;
            padding: 4px 8px 7px;
            border-bottom: none;
            background: color-mix(in srgb, var(--primary-text-color) 8%, transparent);
        }

        .heading .share-line {
            bottom: 3px;
        }

        .heading .backed-up {
            color: #66bb6a;
            --mdc-icon-size: 16px;
        }

        /* A breaker is apart from what is above it. In the padding, so that the lines go through. */
        .item {
            position: relative;
            --gap: 0px;
            padding-top: var(--gap);
        }

        .item.breaker,
        .box + .item {
            --gap: 10px;
        }

        /* The lines start under the parent's icon and turn to the middle of a usual row */
        .under {
            margin-left: 34px;
        }

        .line {
            --line: 2px solid color-mix(in srgb, var(--primary-text-color) 65%, transparent);
            --half: 1px;
            position: absolute;
            left: calc(-15px - var(--half));
            border: 0;
        }

        .line.way {
            --line: 3px solid #4fc3f7;
            --half: 1.5px;
        }

        .line.using {
            --line: 3px solid var(--using-color);
            --half: 1.5px;
        }

        .line.no_power {
            --line: 2px dashed #ef6c5a;
        }

        .line.off {
            --line: 2px dashed color-mix(in srgb, var(--secondary-text-color) 60%, transparent);
        }

        .line.more {
            --line: 2px solid color-mix(in srgb, var(--secondary-text-color) 45%, transparent);
        }

        .down,
        .past {
            border-left: var(--line);
        }

        .down {
            top: 0;
            height: calc(var(--gap) + 17px);
        }

        .past {
            top: calc(var(--gap) + 17px);
            bottom: 0;
        }

        .branch {
            top: calc(var(--gap) + 17px - var(--half));
            width: 15px;
            border-top: var(--line);
        }

        /* The whole row is the button, under the icon that opens the detail */
        .select {
            display: flex;
            align-items: center;
            gap: 12px;
            flex: 1;
            min-width: 0;
            text-align: start;
        }

        .select::after {
            content: "";
            position: absolute;
            inset: 0;
            border-radius: inherit;
        }

        /* Takes the place of the icon alone; the tap area is as high as a usual row, up to the name */
        .detail {
            position: relative;
            z-index: 1;
            display: flex;
            align-items: center;
            justify-content: center;
            flex-shrink: 0;
            width: 30px;
            height: 30px;
            margin: 0 -4px;
            border-radius: 50%;
            background: color-mix(in srgb, var(--tone-color, var(--secondary-text-color)) 20%, transparent);
        }

        .detail::after {
            content: "";
            position: absolute;
            inset: -1px -8px -3px -4px;
        }

        /* A touch screen would keep it after a tap */
        @media (hover: hover) {
            .detail:hover {
                background: color-mix(in srgb, var(--tone-color, var(--secondary-text-color)) 38%, transparent);
            }
        }

        .on-way .name {
            color: color-mix(in srgb, #4fc3f7 60%, var(--primary-text-color));
        }

        .heading.on-way {
            --tone-color: #4fc3f7;
        }

        .selected {
            border-radius: 6px;
            outline: 1px solid #4fc3f7;
            outline-offset: -1px;
            background: rgba(79, 195, 247, 0.15);
        }

        .selected .name {
            color: var(--primary-text-color);
        }

        /* The frame has the outline */
        .heading.selected {
            border-radius: 0;
            outline: none;
            background: rgba(79, 195, 247, 0.2);
        }
    `];

    // Private properties
    private _localize!: LocalizeFunction;
    /** The selected device and those above it; empty when it is selected in another list. */
    private _wayIds: ReadonlySet<string> = new Set();

    // Public properties
    @property({ attribute: false }) public hass!: HomeAssistant;
    @property({ attribute: false }) public electricity!: ElectricityModel;
    @property({ attribute: false }) public limits!: number[];
    @property({ attribute: false }) public sections!: TreeSection[];
    @property({ attribute: false }) public list!: ElectricityList;
    @property({ attribute: false }) public selection?: ElectricitySelection;
    @property({ attribute: false }) public onSelect!: (selection: ElectricitySelection | undefined) => void;
    /** For the rows of a search: finds the parts of a name to highlight. */
    @property({ attribute: false }) public match?: NameMatch;

    // State properties
    @state() private _unfolded: ReadonlySet<string> = new Set();

    // Lifecycle methods
    willUpdate() {
        this._localize = getLocalizeFunction(this.hass);
        const { type, id, list } = this.selection ?? {};
        this._wayIds = type === "device" && list === this.list ? getWayIds(this.electricity, id!) : new Set();
    }

    update(changedProperties: Map<string, unknown>) {
        // A row that moves in its list loses the focus, and then the panel doesn't get the keys
        const focused = this.shadowRoot!.activeElement as HTMLElement | null;
        super.update(changedProperties);
        focused?.focus({ preventScroll: true });
    }

    updated(changedProperties: Map<string, unknown>) {
        // A box that folds above the tapped row moves it
        if (changedProperties.has("selection")) {
            const row = this.renderRoot.querySelector(".selected");
            // First what the tap has opened under it, which can be higher than the panel
            if (this.list === "boxes" || this.match) row?.closest(".item, .section")!.scrollIntoView({ block: "nearest" });
            row?.scrollIntoView({ block: "nearest" });
        }
    }

    // Render method
    render() {
        return this.sections.map((section) => html`
            <div class="section ${typeof section.heading === "object" ? "frame" : ""}">
                ${typeof section.heading === "object" ? this._renderBox(section.heading, section)
                    : html`<div class="row heading"><span class="name">${this._localize(`electricity.${section.heading}`)}</span></div>`}
                ${repeat(section.nodes, ({ device }) => device.id, (node) => this._renderNode(node))}
            </div>
        `);
    }

    // Private helper methods
    private _renderBox({ box, fedBy, isUnreachable, total }: BoxReading, { roomPart, nodes, count }: TreeSection) {
        const isSelected = this._isSelected("box", box.id);
        const isOnWay = nodes.some(({ device }) => this._wayIds.has(device.id));
        const power = roomPart ?? total;
        const note = isUnreachable ? this._localize("electricity.box_unreachable")
            : fedBy ? this._localize("electricity.fed_by_box").replace("{box}", () => fedBy.box.displayName) : undefined;
        return html`
            <div class="row box heading ${power && power.power >= USING_FROM_W ? "using" : ""} ${isOnWay ? "on-way" : ""} ${isSelected ? "selected" : ""}" data-box-id=${box.id}>
                <button class="select" aria-pressed=${isSelected} @click=${() => this._select("box", box.id, isSelected)}>
                    <span class="icon"><ha-icon icon=${BOX_ICON} title=${this._localize("electricity.box")}></ha-icon>${renderCount(count)}</span>
                    <span class="text">
                        <span class="name">${renderName(box.displayName, this.match)}</span>
                        ${note ? html`<span class="note">${note}</span>` : nothing}
                    </span>
                </button>
                ${box.backedUp ? html`<ha-icon class="backed-up" icon="mdi:battery" title=${this._localize("electricity.backed_up")}></ha-icon>` : nothing}
                ${renderPower(power ? formatPower(power) : "—", power ? getShownWhole(power, total) : undefined, this._localize)}
                ${renderShareLine(power, total, this.electricity.house, this.limits)}
            </div>
        `;
    }

    private _renderNode(node: DeviceNode, lines: TemplateResult | typeof nothing = nothing): TemplateResult {
        const { device, status, isOn, whole, notes, count } = node;
        const isSelected = this._isSelected("device", device.id);
        const under = this._getRowsUnder(node);
        const detailsText = this._localize("electricity.details");
        return html`
            <div class="item ${device.isBreaker ? "breaker" : ""}">
                ${lines}
                <div
                    class="row device ${status.tone} ${isOn ? "on" : ""} ${this._wayIds.has(device.id) ? "on-way" : ""} ${isSelected ? "selected" : ""}"
                    data-device-id=${device.id}
                >
                    <button class="detail" title=${detailsText} aria-label="${detailsText}: ${device.name}" @click=${() => this._openDetails(device, isSelected)}>
                        ${renderDeviceIcon(this.hass, device)}
                        ${renderCount(count)}
                    </button>
                    <button class="select" aria-pressed=${isSelected} @click=${() => this._select("device", device.id, isSelected)}>
                        <span class="text">
                            <span class="name">${renderName(device.name, this.match)}</span>
                            ${notes.length > 0 ? html`<span class="note">${notes.map((note) => this._getNoteText(note)).join(" · ")}</span>` : nothing}
                        </span>
                    </button>
                    ${renderPower(getStatusText(status, this._localize), whole, this._localize)}
                    ${renderShareLine(status.power, whole ?? null, this.electricity.house, this.limits)}
                </div>
                ${under.length > 0 ? html`<div class="under">${repeat(under, ({ key }) => key, ({ look, render }, index) => render(html`
                    <span class="line down ${getStrongestLook(under.slice(index))}"></span>
                    <span class="line branch ${look}"></span>
                    ${index < under.length - 1 ? html`<span class="line past ${getStrongestLook(under.slice(index + 1))}"></span>` : nothing}
                `))}</div>` : nothing}
            </div>
        `;
    }

    private _getRowsUnder({ device, children, otherThings, elsewhere }: DeviceNode): LinkedRow[] {
        const toRow = (node: DeviceNode): LinkedRow => ({
            key: node.device.id,
            look: this._wayIds.has(node.device.id) ? "way" : node.status.tone,
            render: (lines) => this._renderNode(node, lines),
        });
        const rows = children.map(toRow);
        if (otherThings) rows.push({ key: "other_things", look: otherThings.isCountedHere ? "using" : "more", render: (lines) => this._renderOtherThings(otherThings, lines) });
        if (elsewhere) {
            rows.push({ key: "more", look: "more", render: (lines) => this._renderMore(device.id, elsewhere, lines) });
            if (this._unfolded.has(device.id)) rows.push(...elsewhere.nodes.map(toRow));
        }
        return rows;
    }

    private _renderOtherThings({ power, isCountedHere, areaId }: NonNullable<DeviceNode["otherThings"]>, lines: TemplateResult) {
        const areaName = areaId === null ? undefined : getAreaName(this.hass, areaId) ?? areaId;
        // The boxes are those of the whole house, so there it only names the room
        const note = this.list === "boxes" ? areaName
            : isCountedHere ? undefined
            : areaName === undefined ? this._localize("electricity.room_unknown")
            : this._localize("electricity.counted_in").replace("{room}", () => areaName);
        return html`
            <div class="item">
                ${lines}
                <div class="row other-things ${isCountedHere ? "using on" : "off"}">
                    <ha-icon icon="mdi:power-plug"></ha-icon>
                    <span class="text">
                        <span class="name">${this._localize("electricity.other_things")}</span>
                        ${note ? html`<span class="note">${note}</span>` : nothing}
                    </span>
                    <span class="value">${formatPower(power)}</span>
                    ${renderShareLine(isCountedHere ? power : null, power, this.electricity.house, this.limits)}
                </div>
            </div>
        `;
    }

    private _renderMore(deviceId: string, elsewhere: NonNullable<DeviceNode["elsewhere"]>, lines: TemplateResult) {
        const isUnfolded = this._unfolded.has(deviceId);
        return html`
            <div class="item">
                ${lines}
                <button class="row more off" aria-expanded=${isUnfolded} @click=${() => this._toggle(deviceId, elsewhere.nodes)}>
                    <ha-icon icon=${isUnfolded ? "mdi:chevron-down" : "mdi:chevron-right"}></ha-icon>
                    <span class="text"><span class="name">${this._getMoreText(elsewhere)}</span></span>
                </button>
            </div>
        `;
    }

    private _getNoteText(note: DeviceNote): string {
        switch (note.type) {
            case "rooms": return shortenAreaNames(this.hass, note.areaIds, "electricity.areas", this._localize);
            case "off_in_mode": return this._localize("electricity.off_in_mode").replace("{mode}", () => note.mode);
            case "feeds": return localizeCount(this._localize, "electricity.rooms", note.roomCount);
            default: return this._localize(`electricity.${note.type}`);
        }
    }

    private _getMoreText({ nodes, roomCount }: NonNullable<DeviceNode["elsewhere"]>): string {
        // Devices without an area
        if (roomCount === 0) return this._localize("electricity.more").replace("{count}", nodes.length.toString());
        return this._localize("electricity.more_in_rooms")
            .replace("{count}", nodes.length.toString())
            .replace("{rooms}", localizeCount(this._localize, "electricity.other_rooms", roomCount));
    }

    private _isSelected(type: ElectricitySelection["type"], id: string): boolean {
        return this.selection?.list === this.list && this.selection.type === type && this.selection.id === id;
    }

    /** A second tap unselects the row; in the boxes, where the selection opens what is under it, it goes one level up, but not in the rows of a search. */
    private _select(type: ElectricitySelection["type"], id: string, isSelected: boolean) {
        const selection = { type, id, list: this.list };
        this.onSelect(!isSelected ? selection : this.list === "boxes" && !this.match ? getSelectionAbove(this.electricity, selection) : undefined);
    }

    private _toggle(deviceId: string, nodes: DeviceNode[]) {
        const unfolded = new Set(this._unfolded);
        if (!unfolded.delete(deviceId)) {
            unfolded.add(deviceId);
        } else if (nodes.some(({ device }) => this._wayIds.has(device.id))) {
            // The way of a device that is no longer listed would stay on the plan
            this.onSelect(undefined);
        }
        this._unfolded = unfolded;
    }

    /** Selects the device too. The card opens Helman's detail for an entity that has one. */
    private _openDetails({ id, detailEntityId }: ElectricityDevice, isSelected: boolean) {
        if (!isSelected) this._select("device", id, isSelected);
        this.dispatchEvent(new CustomEvent("hass-more-info", { detail: { entityId: detailEntityId }, bubbles: true, composed: true }));
    }
}

function getStrongestLook(rows: LinkedRow[]): LinkedRow["look"] {
    return LINE_LOOKS.find((look) => rows.some((row) => row.look === look))!;
}
