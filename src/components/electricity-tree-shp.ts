import { LitElement, css, html, nothing, type TemplateResult } from "lit";
import { customElement, property } from "lit/decorators.js";
import { ifDefined } from "lit/directives/if-defined.js";
import { repeat } from "lit/directives/repeat.js";
import type { HomeAssistant } from "../../types/ha";
import type { Room } from "../cards/types";
import { getLocalizeFunction, localizeCount, type LocalizeFunction } from "../localize";
import { getAreaName, getRoomName, shortenAreaNames } from "../utils/area-helpers";
import {
    canSwitch,
    DEFAULT_DEVICE_ICON,
    formatPower,
    getSelectionAbove,
    getWayIds,
    isWithoutPower,
    USING_FROM_W,
    type BoxReading,
    type DeviceNode,
    type DeviceNote,
    type ElectricityList,
    type ElectricityModel,
    type ElectricityPlace,
    type ElectricitySelection,
    type PowerTotal,
    type TreeSection,
} from "../utils/electricity";
import type { ElectricityDevice } from "../utils/helman";
import type { NameMatch } from "../utils/name-search";
import { BOX_ICON, electricityStyles, getStatusText, renderCount, renderDeviceIcon, renderName, renderPower, renderShareLine } from "./electricity-ui";
import "./electricity-toggle-shp";

/** Looks of the lines to the rows, the strongest first: the way to the selected row, the row's tone. */
const LINE_LOOKS = ["way", "using", "idle", "no_power", "off"] as const;

/** A row under another one, which draws its lines. */
interface LinkedRow {
    key: string;
    look: (typeof LINE_LOOKS)[number];
    render: (lines: TemplateResult) => TemplateResult;
}

/** What an outermost row shows. */
interface HeadingRow {
    /** The classes of its kind and of its state. */
    className: string;
    icon: string;
    name: string;
    note?: string;
    value?: string;
    /** For the share line; missing when the value isn't watts. */
    power?: PowerTotal | null;
    /** After the name. */
    mark?: TemplateResult;
}

/**
 * A list of the panel: rooms, consumers or distribution boxes, and in the open one its devices. A tap selects a row
 * and opens what is in it, a tap on its toggle only switches the device.
 */
@customElement("electricity-tree-shp")
export class ElectricityTreeElement extends LitElement {
    // Static styles
    static styles = [...electricityStyles, css`
        :host {
            display: block;
        }

        /* Around the outermost open row and around the selected one, with everything in it. Takes no space, so nothing moves sideways. */
        .framed {
            overflow: clip;
            border-radius: 8px;
            outline: 1px solid #4fc3f7;
        }

        .section.framed {
            margin: 4px 0;
            padding-bottom: 6px;
        }

        .section > .item,
        .section > .empty {
            margin: 0 5px;
        }

        /* An outermost row like a room's */
        .section.consumer > .item {
            --gap: 0px;
            margin: 0;
        }

        /* A frame in it is clear of its own */
        .section.consumer > .item > div > .under {
            margin-right: 5px;
        }

        /* What isn't in Helman, and the links to boxes */
        .caption,
        .empty {
            padding: 10px 8px 6px;
            color: var(--secondary-text-color);
            font-size: 13px;
        }

        .backed-up {
            color: #66bb6a;
            --mdc-icon-size: 16px;
        }

        /* A breaker is apart from what is above it. In the padding, so that the lines go through. */
        .item {
            position: relative;
            --gap: 0px;
            padding-top: var(--gap);
        }

        .item.breaker {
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

        /* As wide next to a toggle or nothing as next to "No power" in the longest translation, so that a cut wraps no name and moves no toggle */
        .under.toggles .select {
            max-width: calc(100% - 22px - 12px - 12px - 80px);
            margin-inline-end: auto;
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

        .selected {
            background: rgba(79, 195, 247, 0.2);
        }

        .selected .name {
            color: var(--primary-text-color);
        }
    `];

    // Private properties
    private _localize!: LocalizeFunction;
    /** The selected device and those above it; empty when it is selected in another list. */
    private _wayIds: ReadonlySet<string> = new Set();
    private _selectedDeviceId?: string;
    /** The room, or the shared power, that is open in this list. */
    private _openPlace?: ElectricityPlace;

    // Public properties
    @property({ attribute: false }) public hass!: HomeAssistant;
    @property({ attribute: false }) public electricity!: ElectricityModel;
    @property({ attribute: false }) public limits!: number[];
    @property({ attribute: false }) public rooms!: Room[];
    @property({ attribute: false }) public sections!: TreeSection[];
    @property({ attribute: false }) public list!: ElectricityList;
    /** Instead of the toggles. */
    @property({ type: Boolean }) public showsWatts = false;
    @property({ attribute: false }) public selection?: ElectricitySelection;
    /** With the tapped row. */
    @property({ attribute: false }) public onSelect!: (selection: ElectricitySelection | undefined, row: HTMLElement) => void;
    /** With the id of a box, from its link in a room. */
    @property({ attribute: false }) public onOpenBox!: (id: string) => void;
    /** For the rows of a search: finds the parts of a name to highlight. */
    @property({ attribute: false }) public match?: NameMatch;

    // Lifecycle methods
    willUpdate() {
        this._localize = getLocalizeFunction(this.hass);
        const selection = this.selection?.list === this.list ? this.selection : undefined;
        this._openPlace = selection?.list === "rooms" ? selection.place : undefined;
        this._selectedDeviceId = selection?.type === "device" ? selection.id : undefined;
        this._wayIds = this._selectedDeviceId === undefined ? new Set() : getWayIds(this.electricity, this._selectedDeviceId);
    }

    update(changedProperties: Map<string, unknown>) {
        // A row that moves in its list loses the focus, and then the panel doesn't get the keys
        const focused = this.shadowRoot!.activeElement as HTMLElement | null;
        super.update(changedProperties);
        focused?.focus({ preventScroll: true });
    }

    // Render method
    render() {
        return repeat(this.sections, getSectionKey, (section) => this._renderSection(section));
    }

    // Private helper methods
    private _renderSection({ heading, nodes, unknown = [], count }: TreeSection) {
        const items = (shown: DeviceNode[]) => repeat(shown, ({ device }) => device.id, (node) => this._renderNode(node));
        if (heading === "consumer") {
            const [node] = nodes;
            const isOpen = this._wayIds.has(node.device.id) && this._getRowsUnder(node).length > 0;
            return html`<div class="section consumer ${isOpen ? "framed" : ""}">${this._renderNode(node, nothing, false)}</div>`;
        }
        if ("unexplained" in heading) {
            return html`<div class="section">${this._renderFixedRow("unexplained", "mdi:help-circle-outline", "unexplained", heading.unexplained)}</div>`;
        }
        const isRoom = "place" in heading;
        const selection: ElectricitySelection = isRoom ? { list: "rooms", place: heading.place, type: "room" } : { list: "boxes", type: "box", id: heading.box.id };
        const hasSelectedDevice = isRoom ? heading.place === this._openPlace && this._selectedDeviceId !== undefined
            : nodes.some(({ device }) => this._wayIds.has(device.id));
        const isSelected = isRoom ? heading.place === this._openPlace && !hasSelectedDevice
            : this.selection?.type === "box" && this.selection.id === heading.box.id;
        const isOpen = isSelected || hasSelectedDevice;
        const boxes = isRoom && isOpen && heading.place !== "shared" ? this.electricity.rooms[heading.place]?.boxes ?? [] : [];
        return html`
            <div class="section ${isOpen ? "framed" : ""}">
                ${this._renderHeading(isRoom ? this._getRoomRow(heading.place, heading.isOn) : this._getBoxRow(heading), selection, count, isSelected, hasSelectedDevice)}
                ${items(nodes)}
                ${unknown.length > 0 ? html`<div class="caption">${this._localize("electricity.not_in_helman")}</div>${items(unknown)}` : nothing}
                ${isRoom && isOpen && nodes.length + unknown.length + boxes.length === 0 ? html`<div class="empty">${this._localize("electricity.no_devices")}</div>` : nothing}
                ${boxes.length > 0 ? html`<div class="caption">${this._localize("electricity.boxes")}</div>${boxes.map((reading) => this._renderBoxLink(reading))}` : nothing}
            </div>
        `;
    }

    private _getRoomRow(place: ElectricityPlace, isOn: boolean): HeadingRow {
        const { rooms, shared } = this.electricity;
        const isUsing = ({ power }: PowerTotal) => power >= USING_FROM_W;
        if (place === "shared") {
            return {
                className: `shared ${isUsing(shared.total) ? "using" : ""}`, icon: "mdi:share-variant-outline",
                name: this._localize("electricity.shared"), value: formatPower(shared.total), power: shared.total,
            };
        }
        const room = rooms[place];
        const row = { icon: room?.largest?.device.icon ?? DEFAULT_DEVICE_ICON, name: getRoomName(this.hass, this.rooms[place]) };
        const on = isOn ? "on" : "";
        // Without an area it has no watts
        if (!room) return { ...row, className: `room ${on}` };
        if (isWithoutPower(room)) return { ...row, className: `room no_power ${on}`, value: this._localize("electricity.no_power") };
        return {
            ...row, className: `room ${isUsing(room.total) ? "using" : ""} ${on}`, value: formatPower(room.total), power: room.total,
            note: room.withoutPower.map((circuit) => this._localize(`electricity.${circuit}_off`)).join(" · "),
        };
    }

    private _getBoxRow({ box, fedBy, isOn, isUnreachable, total }: BoxReading): HeadingRow {
        return {
            className: `box ${total && total.power >= USING_FROM_W ? "using" : ""} ${isOn ? "on" : ""}`, icon: BOX_ICON,
            name: box.displayName, value: total ? formatPower(total) : "—", power: total,
            note: isUnreachable ? this._localize("electricity.box_unreachable")
                : fedBy ? this._localize("electricity.fed_by_box").replace("{box}", () => fedBy.box.displayName) : undefined,
            mark: box.backedUp ? html`<ha-icon class="backed-up" icon="mdi:battery" title=${this._localize("electricity.backed_up")}></ha-icon>` : undefined,
        };
    }

    private _renderHeading(
        { className, icon, name, note, value, power, mark }: HeadingRow,
        selection: ElectricitySelection,
        count: number,
        isSelected: boolean,
        isOnWay: boolean,
    ) {
        const roomIndex = selection.type === "room" && selection.place !== "shared" ? selection.place : undefined;
        return html`
            <div
                class="row ${className} ${isOnWay ? "on-way" : ""} ${isSelected ? "selected" : ""}"
                data-room-index=${ifDefined(roomIndex)}
                data-box-id=${ifDefined(selection.type === "box" ? selection.id : undefined)}
            >
                <button class="select" aria-pressed=${isSelected} @click=${(event: Event) => this._select(event, selection, isSelected)}>
                    <span class="icon"><ha-icon icon=${icon}></ha-icon>${renderCount(count)}</span>
                    <span class="text">
                        <span class="name">${renderName(name, this.match)}</span>
                        ${note ? html`<span class="note">${note}</span>` : nothing}
                    </span>
                </button>
                ${mark ?? nothing}
                ${value && (this.showsWatts || power === undefined) ? renderPower(value, undefined, this._localize) : nothing}
                ${renderShareLine(power ?? null, null, this.electricity.house, this.limits)}
            </div>
        `;
    }

    /** Leads from the room to a box in it. Without watts, because they aren't part of the room's. */
    private _renderBoxLink({ box, isOn }: BoxReading) {
        const text = this._localize("electricity.open_box");
        return html`
            <div class="item">
                <div class="row box-link" data-box-id=${box.id}>
                    <button class="select" title=${text} aria-label="${text}: ${box.displayName}" @click=${() => this.onOpenBox(box.id)}>
                        <ha-icon class=${isOn ? "on" : ""} icon=${BOX_ICON}></ha-icon>
                        <span class="text"><span class="name">${renderName(box.displayName, this.match)}</span></span>
                        <ha-icon icon="mdi:chevron-right"></ha-icon>
                    </button>
                </div>
            </div>
        `;
    }

    /** The frame of an outermost row is around its section. */
    private _renderNode(node: DeviceNode, lines: TemplateResult | typeof nothing = nothing, hasOwnFrame = true): TemplateResult {
        const { device, status, isOn, whole, notes, count } = node;
        const isSelected = device.id === this._selectedDeviceId;
        const selection: ElectricitySelection = this.list === "rooms" ? { list: "rooms", place: this._openPlace!, type: "device", id: device.id }
            : { list: this.list, type: "device", id: device.id };
        const under = this._getRowsUnder(node);
        const detailsText = this._localize("electricity.details");
        return html`
            <div class="item ${device.isBreaker ? "breaker" : ""}">
                ${lines}
                <div class=${isSelected && hasOwnFrame && under.length > 0 ? "framed" : ""}>
                    <div
                        class="row device ${status.tone} ${isOn ? "on" : ""} ${this._wayIds.has(device.id) ? "on-way" : ""} ${isSelected ? "selected" : ""}"
                        data-device-id=${device.id}
                    >
                        <button class="detail" title=${detailsText} aria-label="${detailsText}: ${device.name}" @click=${(event: Event) => this._openDetails(event, device, selection, isSelected)}>
                            ${renderDeviceIcon(this.hass, device)}
                            ${renderCount(count)}
                        </button>
                        <button class="select" aria-pressed=${isSelected} @click=${(event: Event) => this._select(event, selection, isSelected)}>
                            <span class="text">
                                <span class="name">${renderName(device.name, this.match)}</span>
                                ${notes.length > 0 ? html`<span class="note">${notes.map((note) => this._getNoteText(note)).join(" · ")}</span>` : nothing}
                            </span>
                        </button>
                        ${this.showsWatts ? renderPower(getStatusText(status, this._localize), whole, this._localize) : this._renderControl(node)}
                        ${renderShareLine(status.power, whole ?? null, this.electricity.house, this.limits)}
                    </div>
                    ${under.length > 0 ? html`<div class="under ${this.showsWatts ? "" : "toggles"}">${repeat(under, ({ key }) => key, ({ look, render }, index) => render(html`
                        <span class="line down ${getStrongestLook(under.slice(index))}"></span>
                        <span class="line branch ${look}"></span>
                        ${index < under.length - 1 ? html`<span class="line past ${getStrongestLook(under.slice(index + 1))}"></span>` : nothing}
                    `))}</div>` : nothing}
                </div>
            </div>
        `;
    }

    /** A toggle, or a word for a problem and for what can't be switched here; nothing for a device without a control. */
    private _renderControl({ device, status, isOn }: DeviceNode) {
        const { switchEntityId, coverEntityId, name } = device;
        const renderWord = (word: string) => renderPower(word, undefined, this._localize);
        if (status.text === "no_power" || status.text === "unreachable") return renderWord(getStatusText(status, this._localize));
        if (switchEntityId && canSwitch(this.hass.states, switchEntityId)) {
            return html`
                <electricity-toggle-shp
                    .hass=${this.hass}
                    .entityId=${switchEntityId}
                    .label=${name}
                    .on=${isOn}
                    .cuts=${status.text === "off" && status.tone === "no_power"}
                ></electricity-toggle-shp>
            `;
        }
        const control = this.hass.states[switchEntityId ?? coverEntityId ?? ""];
        return control ? renderWord(this.hass.formatEntityState(control)) : nothing;
    }

    private _getRowsUnder({ children, otherThings }: DeviceNode): LinkedRow[] {
        const toRow = (node: DeviceNode): LinkedRow => ({
            key: node.device.id,
            look: this._wayIds.has(node.device.id) ? "way" : node.status.tone,
            render: (lines) => this._renderNode(node, lines),
        });
        const rows = children.map(toRow);
        if (otherThings) rows.push({ key: "other_things", look: "using", render: (lines) => this._renderOtherThings(otherThings, lines) });
        return rows;
    }

    private _renderOtherThings({ power, areaId }: NonNullable<DeviceNode["otherThings"]>, lines: TemplateResult) {
        // In a room they count there
        const note = this.list !== "rooms" && areaId !== null ? getAreaName(this.hass, areaId) ?? areaId : undefined;
        return html`
            <div class="item">
                ${lines}
                ${this._renderFixedRow("other-things", "mdi:power-plug", "other_things", power, note)}
            </div>
        `;
    }

    /** Power that is no device's, so its row can't be selected. */
    private _renderFixedRow(className: string, icon: string, text: string, power: PowerTotal, note?: string) {
        return html`
            <div class="row ${className} using on">
                <ha-icon icon=${icon}></ha-icon>
                <span class="text">
                    <span class="name">${this._localize(`electricity.${text}`)}</span>
                    ${note ? html`<span class="note">${note}</span>` : nothing}
                </span>
                <span class="value">${formatPower(power)}</span>
                ${renderShareLine(power, null, this.electricity.house, this.limits)}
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

    /** A second tap goes one level up, and on the outermost row it closes it. Among the consumers of a search it leaves only the matches. */
    private _select(event: Event, selection: ElectricitySelection, isSelected: boolean) {
        const next = !isSelected ? selection : this.list === "consumers" && this.match ? undefined : getSelectionAbove(this.electricity, selection);
        this.onSelect(next, (event.currentTarget as HTMLElement).closest<HTMLElement>(".row")!);
    }

    /** Selects the device too. The card opens Helman's detail for an entity that has one. */
    private _openDetails(event: Event, { detailEntityId }: ElectricityDevice, selection: ElectricitySelection, isSelected: boolean) {
        if (!isSelected) this._select(event, selection, isSelected);
        this.dispatchEvent(new CustomEvent("hass-more-info", { detail: { entityId: detailEntityId }, bubbles: true, composed: true }));
    }
}

/** Stays the same while its row moves in the list. */
function getSectionKey({ heading, nodes }: TreeSection): string | number {
    if (heading === "consumer") return nodes[0].device.id;
    if ("unexplained" in heading) return "unexplained";
    return "place" in heading ? heading.place : heading.box.id;
}

function getStrongestLook(rows: LinkedRow[]): LinkedRow["look"] {
    return LINE_LOOKS.find((look) => rows.some((row) => row.look === look))!;
}
