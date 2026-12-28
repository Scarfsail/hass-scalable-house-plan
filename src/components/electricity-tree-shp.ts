import { LitElement, css, html, nothing, type TemplateResult } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import type { HomeAssistant } from "../../types/ha";
import { getLocalizeFunction, localizeCount, type LocalizeFunction } from "../localize";
import { getAreaName, shortenAreaNames } from "../utils/area-helpers";
import {
    formatPower,
    getWayIds,
    type BoxReading,
    type DeviceNode,
    type DeviceNote,
    type DeviceSelection,
    type DeviceStatus,
    type ElectricityModel,
    type PlanTarget,
    type TreeSection,
} from "../utils/electricity";
import { BOX_ICON, electricityStyles, getStatusText, renderDeviceIcon } from "./electricity-ui";

/**
 * Rows from the distribution box down to the devices: a room's whole tree, the way to one
 * device, or what is in one box. A tap selects a row, only the buttons under it do something.
 */
@customElement("electricity-tree-shp")
export class ElectricityTreeElement extends LitElement {
    // Static styles
    static styles = [electricityStyles, css`
        :host {
            display: block;
        }

        .section + .section {
            margin-top: 12px;
        }

        .heading {
            border-bottom: 1px solid var(--divider-color);
            color: var(--secondary-text-color);
        }

        .heading .name {
            color: var(--primary-text-color);
            font-weight: 500;
        }

        .heading .backed-up {
            color: #66bb6a;
            --mdc-icon-size: 16px;
        }

        .under {
            margin-left: 24px;
        }

        /* The line down from the parent, with a branch to every row; the last one ends it */
        .item {
            position: relative;
        }

        .under > .item {
            padding-left: 14px;
        }

        .under > .item::before,
        .under > .item::after {
            content: "";
            position: absolute;
            left: 0;
            border-left: 1px solid var(--divider-color);
        }

        .under > .item::before {
            top: 0;
            width: 10px;
            height: 24px;
            border-bottom: 1px solid var(--divider-color);
        }

        .under > .item:not(:last-child)::after {
            top: 24px;
            bottom: 0;
        }

        .row {
            border-left: 3px solid transparent;
        }

        .on-way {
            border-left-color: #4fc3f7;
            border-radius: 8px;
        }

        .selected,
        .buttons {
            background: rgba(127, 127, 127, 0.25);
        }

        .selected {
            border-radius: 8px 8px 0 0;
        }

        .buttons {
            border-radius: 0 0 8px 8px;
        }
    `];

    // Private properties
    private _localize!: LocalizeFunction;
    /** The selected device and those above it; empty when it is selected in another list. */
    private _wayIds: ReadonlySet<string> = new Set();

    // Public properties
    @property({ attribute: false }) public hass!: HomeAssistant;
    @property({ attribute: false }) public electricity!: ElectricityModel;
    @property({ attribute: false }) public sections: TreeSection[] = [];
    /** The room shown; its own box can't be opened from here. */
    @property({ attribute: false }) public roomIndex!: number;
    /** The rows of this box in the room, instead of `sections`. */
    @property({ attribute: false }) public box?: { reading: BoxReading; nodes: DeviceNode[] };
    @property({ attribute: false }) public selection?: DeviceSelection;
    @property({ attribute: false }) public onSelect!: (selection: DeviceSelection | undefined) => void;
    @property({ attribute: false }) public onOpenRoom!: (roomIndex: number) => void;
    @property({ attribute: false }) public onShowOnPlan!: (target: PlanTarget) => void;
    /** On a narrow card, from the list to a device in the room's picture. */
    @property({ attribute: false }) public onShowInRoom?: () => void;
    /** The devices with an icon in the picture. */
    @property({ attribute: false }) public placedIds?: ReadonlySet<string>;
    /** On a narrow card, from the room's picture to the list. */
    @property({ attribute: false }) public onShowInList?: () => void;

    // State properties
    @state() private _unfolded: ReadonlySet<string> = new Set();

    // Lifecycle methods
    willUpdate() {
        this._localize = getLocalizeFunction(this.hass);
        // The branch under the room's picture shows the selection from every list
        const isHere = this.selection && (this.onShowInList || this.selection.boxId === this.box?.reading.box.id);
        this._wayIds = isHere ? getWayIds(this.electricity, this.selection!.deviceId) : new Set();
    }

    updated(changedProperties: Map<string, unknown>) {
        // Also when the same device is selected again, from the room's picture
        if (changedProperties.has("selection") && this._wayIds.size > 0) {
            this.renderRoot.querySelector(".selected-item")?.scrollIntoView({ block: "nearest" });
        }
    }

    // Render method
    render() {
        if (this.box) {
            const { reading, nodes } = this.box;
            const { fedBy, feeds } = reading;
            return html`
                <div class="under">
                    ${typeof fedBy === "string" ? html`
                        <div class="item">
                            <div class="row">
                                <ha-icon icon="mdi:flash"></ha-icon>
                                <span class="text"><span class="name">${this._localize(`electricity.${fedBy}`)}</span>
                                <span class="note">${this._localize("electricity.fed_by")}</span></span>
                            </div>
                        </div>
                    ` : fedBy ? this._renderLinkedBox(fedBy, "electricity.fed_by") : nothing}
                    ${feeds.map((box) => this._renderLinkedBox(box, "electricity.feeds"))}
                    ${nodes.map((node) => this._renderNode(node))}
                </div>
            `;
        }
        return this.sections.map(({ heading, nodes }) => html`
            <div class="section">
                ${typeof heading === "string"
                    ? html`<div class="row heading"><span class="name">${this._localize(`electricity.${heading}`)}</span></div>`
                    : this._renderBoxHeading(heading, nodes)}
                ${nodes.map((node) => this._renderNode(node))}
            </div>
        `);
    }

    // Private helper methods
    private _renderBoxHeading(reading: BoxReading, nodes: DeviceNode[]) {
        const { box, fedBy, isUnreachable } = reading;
        const notes = [
            typeof fedBy === "object" ? this._localize("electricity.fed_by_box").replace("{box}", () => fedBy.box.displayName) : "",
            isUnreachable ? this._localize("electricity.box_unreachable") : "",
        ].filter(Boolean);
        return this._renderBoxRow(reading, `heading ${nodes.some(({ device }) => this._wayIds.has(device.id)) ? "on-way" : ""}`, html`
            <span class="text">
                <span class="name">${box.displayName}</span>
                ${notes.length > 0 ? html`<span class="note">${notes.join(" · ")}</span>` : nothing}
            </span>
            ${box.backedUp ? html`<ha-icon class="backed-up" icon="mdi:battery" title=${this._localize("electricity.backed_up")}></ha-icon>` : nothing}
        `);
    }

    private _renderLinkedBox(reading: BoxReading, note: string) {
        return html`
            <div class="item">${this._renderBoxRow(reading, "", html`
                <span class="text"><span class="name">${reading.box.displayName}</span><span class="note">${this._localize(note)}</span></span>
            `)}</div>
        `;
    }

    /** Opens the box's room when that is another one on the plan. */
    private _renderBoxRow({ roomIndex }: BoxReading, classes: string, content: TemplateResult) {
        const icon = html`<ha-icon icon=${BOX_ICON} title=${this._localize("electricity.box")}></ha-icon>`;
        return roomIndex === undefined || roomIndex === this.roomIndex
            ? html`<div class="row box ${classes}">${icon}${content}</div>`
            : html`<button class="row box ${classes}" @click=${() => this.onOpenRoom(roomIndex)}>
                ${icon}${content}<ha-icon icon="mdi:chevron-right"></ha-icon>
            </button>`;
    }

    private _renderNode({ device, status, notes, children, otherThings, elsewhere }: DeviceNode): TemplateResult {
        const isSelected = this._wayIds.size > 0 && this.selection!.deviceId === device.id;
        const isUnfolded = this._unfolded.has(device.id);
        return html`
            <div class="item">
                <div class=${isSelected ? "selected-item" : ""}>
                    <button
                        class="row device ${status.tone} ${this._wayIds.has(device.id) ? "on-way" : ""} ${isSelected ? "selected" : ""}"
                        data-device-id=${device.id}
                        aria-expanded=${isSelected}
                        @click=${() => this._select(device.id, isSelected)}
                    >
                        ${renderDeviceIcon(this.hass, device)}
                        <span class="text">
                            <span class="name">${device.name}</span>
                            ${notes.length > 0 ? html`<span class="note">${notes.map((note) => this._getNoteText(note)).join(" · ")}</span>` : nothing}
                        </span>
                        <span class="value">${getStatusText(status, this._localize)}</span>
                    </button>
                    ${isSelected ? this._renderButtons(device) : nothing}
                </div>
                ${children.length > 0 || otherThings || elsewhere ? html`
                    <div class="under">
                        ${children.map((child) => this._renderNode(child))}
                        ${otherThings ? this._renderOtherThings(otherThings) : nothing}
                        ${elsewhere ? html`
                            <div class="item">
                                <button class="row more" aria-expanded=${isUnfolded} @click=${() => this._toggle(device.id)}>
                                    <ha-icon icon=${isUnfolded ? "mdi:chevron-down" : "mdi:chevron-right"}></ha-icon>
                                    <span class="text">${this._getMoreText(elsewhere)}</span>
                                </button>
                            </div>
                            ${isUnfolded ? elsewhere.nodes.map((child) => this._renderNode(child)) : nothing}
                        ` : nothing}
                    </div>
                ` : nothing}
            </div>
        `;
    }

    private _renderOtherThings({ power, countedElsewhere }: NonNullable<DeviceNode["otherThings"]>) {
        const note = countedElsewhere === undefined ? undefined
            : countedElsewhere === null ? this._localize("electricity.room_unknown")
            : this._localize("electricity.counted_in").replace("{room}", () => getAreaName(this.hass, countedElsewhere) ?? countedElsewhere);
        return html`
            <div class="item">
                <div class="row other-things using">
                    <ha-icon icon="mdi:power-plug"></ha-icon>
                    <span class="text">
                        <span class="name">${this._localize("electricity.other_things")}</span>
                        ${note ? html`<span class="note">${note}</span>` : nothing}
                    </span>
                    <span class="value">${formatPower(power)}</span>
                </div>
            </div>
        `;
    }

    private _renderButtons(device: DeviceNode["device"]) {
        return html`
            <div class="buttons">
                ${this.onShowInList ? html`
                    <button class="show-in-list" @click=${this.onShowInList}>${this._localize("electricity.show_in_list")}</button>
                ` : nothing}
                ${this.onShowInRoom && this.placedIds?.has(device.id) ? html`
                    <button class="show-in-room" @click=${this.onShowInRoom}>${this._localize("electricity.show_in_room")}</button>
                ` : nothing}
                <button class="details" @click=${() => this._openDetails(device.detailEntityId)}>${this._localize("electricity.details")}</button>
                ${device.isBreaker ? html`
                    <button class="show-on-plan" @click=${() => this.onShowOnPlan({ deviceId: device.id })}>${this._localize("electricity.show_on_plan")}</button>
                ` : nothing}
            </div>
        `;
    }

    private _getNoteText(note: DeviceNote): string {
        switch (note.type) {
            case "rooms": return shortenAreaNames(this.hass, note.areaIds, "electricity.areas", this._localize);
            case "off_in_mode": return this._localize("electricity.off_in_mode").replace("{mode}", () => note.mode);
            case "feeds": {
                const rooms = note.roomCount > 0 ? localizeCount(this._localize, "electricity.rooms", note.roomCount) : "";
                const power = note.power ? formatPower(note.power) : "";
                return power && rooms
                    ? this._localize("electricity.power_in_rooms").replace("{power}", power).replace("{rooms}", rooms)
                    : power || rooms;
            }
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

    private _select(deviceId: string, isSelected: boolean) {
        this.onSelect(isSelected ? undefined : { deviceId, boxId: this.box?.reading.box.id });
    }

    private _toggle(deviceId: string) {
        const unfolded = new Set(this._unfolded);
        if (!unfolded.delete(deviceId)) unfolded.add(deviceId);
        this._unfolded = unfolded;
    }

    /** The card opens Helman's detail for an entity that has one. */
    private _openDetails(entityId: string) {
        this.dispatchEvent(new CustomEvent("hass-more-info", { detail: { entityId }, bubbles: true, composed: true }));
    }
}
