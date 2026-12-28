import { LitElement, css, html, nothing } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import type { HomeAssistant } from "../../types/ha";
import { getLocalizeFunction, localizeCount } from "../localize";
import {
    formatPower,
    type BoxReading,
    type DeviceSelection,
    type ElectricityModel,
    type PlanTarget,
    type RoomTree,
} from "../utils/electricity";
import { electricityStyles } from "./electricity-ui";
import "./electricity-tree-shp";

/** Beside the room's picture: its power, how many devices use it, their tree, and the distribution boxes in the room. */
@customElement("electricity-panel-shp")
export class ElectricityPanel extends LitElement {
    // Static styles
    static styles = [electricityStyles, css`
        :host {
            display: block;
            box-sizing: border-box;
            overflow-y: auto;
            padding: 16px 12px;
            background: var(--card-background-color);
            color: var(--primary-text-color);
            font-size: 15px;
        }

        .total {
            font-size: 30px;
            font-weight: 500;
        }

        .title,
        .counts,
        .empty {
            color: var(--secondary-text-color);
            font-size: 13px;
        }

        .counts {
            margin-bottom: 12px;
        }

        .boxes {
            margin-top: 20px;
        }
    `];

    // Private properties
    private _placedIds: ReadonlySet<string> = new Set();

    // Public properties
    @property({ attribute: false }) public hass!: HomeAssistant;
    @property({ attribute: false }) public electricity!: ElectricityModel;
    @property({ attribute: false }) public tree!: RoomTree;
    @property({ attribute: false }) public roomIndex!: number;
    @property({ attribute: false }) public selection?: DeviceSelection;
    @property({ attribute: false }) public onSelect!: (selection: DeviceSelection | undefined) => void;
    @property({ attribute: false }) public onOpenRoom!: (roomIndex: number) => void;
    @property({ attribute: false }) public onShowOnPlan!: (target: PlanTarget) => void;
    /** On a narrow card, to a device in the room's picture. */
    @property({ attribute: false }) public onShowInRoom?: () => void;

    // State properties
    @state() private _unfoldedBoxes: ReadonlySet<string> = new Set();

    // Lifecycle methods
    willUpdate(changedProperties: Map<string, unknown>) {
        if (changedProperties.has("tree")) {
            this._placedIds = new Set(this.tree.placed.flatMap(({ deviceIds }) => deviceIds));
        }
    }

    // Render method
    render() {
        const localize = getLocalizeFunction(this.hass);
        const total = this.electricity.rooms[this.roomIndex]?.total;
        const { counts, sections, boxes } = this.tree;
        const countTexts = (Object.keys(counts) as (keyof RoomTree["counts"])[])
            .filter((key) => counts[key] > 0)
            .map((key) => localize(`electricity.count_${key}`).replace("{count}", counts[key].toString()));
        return html`
            ${total ? html`
                <div class="title">${localize("electricity.uses_now")}</div>
                <div class="total">${formatPower(total)}</div>
            ` : nothing}
            <div class="counts">${countTexts.join(" · ")}</div>
            ${sections.length > 0 ? this._renderTree() : html`<div class="empty">${localize("electricity.no_devices")}</div>`}
            ${boxes.length > 0 ? html`
                <div class="boxes">
                    <div class="title">${localize("electricity.boxes_in_room")}</div>
                    ${boxes.map((box) => this._renderBox(box))}
                </div>
            ` : nothing}
        `;
    }

    // Private helper methods
    private _renderTree(box?: RoomTree["boxes"][number]) {
        return html`
            <electricity-tree-shp
                .hass=${this.hass}
                .electricity=${this.electricity}
                .sections=${this.tree.sections}
                .box=${box}
                .roomIndex=${this.roomIndex}
                .selection=${this.selection}
                .onSelect=${this.onSelect}
                .onOpenRoom=${this.onOpenRoom}
                .onShowOnPlan=${this.onShowOnPlan}
                .onShowInRoom=${this.onShowInRoom}
                .placedIds=${this._placedIds}
            ></electricity-tree-shp>
        `;
    }

    private _renderBox(box: RoomTree["boxes"][number]) {
        const localize = getLocalizeFunction(this.hass);
        const { box: { id, displayName, backedUp }, breakerCount, isUnreachable, total } = box.reading;
        const isUnfolded = this._unfoldedBoxes.has(id);
        const notes = isUnreachable ? [localize("electricity.box_unreachable")] : [
            breakerCount > 0 ? localizeCount(localize, "electricity.breakers", breakerCount) : "",
            backedUp === null ? "" : localize(backedUp ? "electricity.backed_up" : "electricity.grid_only"),
        ].filter(Boolean);
        return html`
            <button class="row box" aria-expanded=${isUnfolded} @click=${() => this._toggleBox(box.reading)}>
                <ha-icon icon=${isUnfolded ? "mdi:chevron-down" : "mdi:chevron-right"}></ha-icon>
                <span class="text">
                    <span class="name">${displayName}</span>
                    ${notes.length > 0 ? html`<span class="note">${notes.join(" · ")}</span>` : nothing}
                </span>
                <span class="value">${isUnreachable ? localize("electricity.unreachable") : formatPower(total)}</span>
            </button>
            ${isUnfolded ? html`
                <div class="buttons">
                    <button class="show-on-plan" @click=${() => this.onShowOnPlan({ boxId: id })}>${localize("electricity.show_on_plan")}</button>
                </div>
                ${this._renderTree(box)}
            ` : nothing}
        `;
    }

    private _toggleBox({ box }: BoxReading) {
        const unfolded = new Set(this._unfoldedBoxes);
        if (!unfolded.delete(box.id)) unfolded.add(box.id);
        this._unfoldedBoxes = unfolded;
    }
}
