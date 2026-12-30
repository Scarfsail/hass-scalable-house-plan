import { LitElement, css, html, nothing } from "lit";
import { customElement, property } from "lit/decorators.js";
import type { HomeAssistant } from "../../types/ha";
import type { ScalableHousePlanConfig } from "../cards/scalable-house-plan";
import { getLocalizeFunction, type LocalizeFunction } from "../localize";
import { getRoomName } from "../utils/area-helpers";
import {
    DEFAULT_DEVICE_ICON,
    computePlaceTree,
    computeSharedTree,
    countRows,
    formatPower,
    getBoxSections,
    getRoomCount,
    getRoomsByPower,
    getShownWhole,
    USING_FROM_W,
    type BoxReading,
    type ElectricityList,
    type ElectricityModel,
    type ElectricityPlace,
    type ElectricitySelection,
    type RoomTree,
    type TreeSection,
} from "../utils/electricity";
import { electricityStyles, renderCount, renderPower, renderShareLine } from "./electricity-ui";
import "./electricity-tree-shp";

/** Beside the plan: the house's rooms by power and its distribution boxes, or the devices of one room or those shared between rooms. */
@customElement("electricity-panel-shp")
export class ElectricityPanel extends LitElement {
    // Static styles
    static styles = [...electricityStyles, css`
        :host {
            display: block;
            isolation: isolate;
            box-sizing: border-box;
            overflow-y: auto;
            padding: 0 10px 16px;
            background: var(--card-background-color);
            color: var(--primary-text-color);
            font-size: 15px;
        }

        .header {
            position: sticky;
            top: 0;
            z-index: 1;
            display: flex;
            align-items: center;
            gap: 8px;
            box-sizing: border-box;
            min-height: 60px;
            /* Keeps a long name off the share line, two lines of it fit in the height */
            padding: 8px 6px;
            background: var(--card-background-color);
        }

        .header .share-line {
            right: 6px;
            bottom: 0;
        }

        .room-name {
            flex: 1;
            min-width: 0;
            font-size: 18px;
            font-weight: 500;
            line-height: 22px;
            overflow-wrap: anywhere;
        }

        /* The house's, without the cross before it: a long name of the house mode is cut instead */
        .room-name:first-child {
            flex: 1 0 auto;
        }

        .total {
            font-size: 22px;
            font-weight: 500;
            line-height: 26px;
        }

        .house-mode {
            display: flex;
            align-items: center;
            gap: 6px;
            min-width: 0;
            padding: 6px 8px 6px 12px;
            border: 1px solid color-mix(in srgb, var(--tone-color, var(--secondary-text-color)) 60%, transparent);
            border-radius: 999px;
            background: color-mix(in srgb, var(--tone-color, var(--secondary-text-color)) 15%, transparent);
            font-size: 14px;
            font-weight: 500;
            --mdc-icon-size: 20px;
        }

        .house-mode span {
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }

        .close {
            padding: 8px;
            --mdc-icon-size: 22px;
        }

        .label,
        .empty {
            color: var(--secondary-text-color);
            font-size: 13px;
        }

        .list > .label {
            padding: 10px 6px 6px;
        }

        .tree {
            margin-top: 12px;
        }
    `];

    // Private properties
    private _localize!: LocalizeFunction;
    private _tree?: RoomTree;  // Of the open place, computed when what it depends on changes

    // Public properties
    @property({ attribute: false }) public hass!: HomeAssistant;
    @property({ attribute: false }) public electricity!: ElectricityModel;
    @property({ attribute: false }) public config!: ScalableHousePlanConfig;
    @property({ attribute: false }) public limits!: number[];
    /** What is open; the whole house without it. */
    @property({ attribute: false }) public place?: ElectricityPlace;
    @property({ attribute: false }) public selection?: ElectricitySelection;
    @property({ attribute: false }) public onSelect!: (selection: ElectricitySelection | undefined) => void;
    @property({ attribute: false }) public onOpenRoom!: (place: ElectricityPlace) => void;
    @property({ attribute: false }) public onCloseRoom!: () => void;

    // Lifecycle methods
    willUpdate(changedProperties: Map<string, unknown>) {
        this._localize = getLocalizeFunction(this.hass);
        if (["electricity", "config", "place"].some((key) => changedProperties.has(key))) {
            this._tree = this.place === undefined ? undefined : computePlaceTree(this.electricity, this.hass, this.config, this.place);
        }
    }

    updated(changedProperties: Map<string, unknown>) {
        // The trees update after the panel and scroll to the selected row, which has to stay clear of the title
        if (changedProperties.has("selection")) {
            this.style.scrollPaddingTop = `${this.renderRoot.querySelector<HTMLElement>(".header")!.offsetHeight}px`;
        }
    }

    // Render method
    render() {
        const { place, electricity } = this;
        const total = place === undefined ? electricity.house
            : place === "shared" ? electricity.shared.total : electricity.rooms[place]?.total;
        const power = total ? renderPower(formatPower(total), getShownWhole(total, electricity.house), this._localize, "total") : nothing;
        return html`
            <div class="header">
                ${place === undefined ? html`
                    <div class="room-name">${this._localize("electricity.house")}</div>
                    ${this._renderHouseMode()}
                    ${power}
                ` : html`
                    <button class="close" title=${this._localize("electricity.show_house")} @click=${this.onCloseRoom}>
                        <ha-icon icon="mdi:close"></ha-icon>
                    </button>
                    <div class="room-name">${place === "shared" ? this._localize("electricity.shared") : getRoomName(this.hass, this.config.rooms[place])}</div>
                    ${power}
                    ${total ? renderShareLine(total, null, electricity.house, this.limits) : nothing}
                `}
            </div>
            ${this._tree ? this._renderPlace(this._tree) : this._renderHouse()}
        `;
    }

    // Private helper methods
    /** A button with the current house mode, which opens a menu with all of them. */
    private _renderHouseMode() {
        const { houseMode, houseModes } = this.electricity;
        if (!houseMode || houseModes.length < 2) return nothing;
        // The colour of the mode's icon, and of the button
        const getStyle = ({ color }: typeof houseMode) => color ? `--tone-color: ${color}` : nothing;
        return html`
            <ha-dropdown placement="bottom-end" @wa-select=${this._selectHouseMode}>
                <button class="house-mode" slot="trigger" title=${this._localize("electricity.house_mode")} style=${getStyle(houseMode)}>
                    ${houseMode.icon ? html`<ha-icon icon=${houseMode.icon}></ha-icon>` : nothing}
                    <span>${houseMode.name}</span>
                    <ha-icon icon="mdi:menu-down"></ha-icon>
                </button>
                ${houseModes.map((mode) => html`
                    <ha-dropdown-item .value=${mode.option} ?selected=${mode === houseMode}>
                        ${mode.name}
                        ${mode.icon ? html`<ha-icon slot="icon" icon=${mode.icon} style=${getStyle(mode)}></ha-icon>` : nothing}
                    </ha-dropdown-item>
                `)}
            </ha-dropdown>
        `;
    }

    private _renderHouse() {
        const { rooms, shared, boxes } = this.electricity;
        return html`
            <div class="list">
                <div class="label">${this._localize("electricity.rooms_by_power")}</div>
                ${getRoomsByPower(this.electricity).map((index) => {
                    const { total, largest } = rooms[index]!;
                    const room = this.config.rooms[index];
                    return html`
                        <button class="row room using on" data-room-index=${index} @click=${() => this.onOpenRoom(index)}>
                            <span class="icon">
                                <ha-icon icon=${largest?.device.icon ?? DEFAULT_DEVICE_ICON}></ha-icon>
                                ${renderCount(getRoomCount(this.electricity, this.hass, room, this.config.element_defaults))}
                            </span>
                            <span class="text">${getRoomName(this.hass, room)}</span>
                            <span class="value">${formatPower(total)}</span>
                            ${renderShareLine(total, null, this.electricity.house, this.limits)}
                        </button>
                    `;
                })}
                ${shared.devices.length > 0 ? html`
                    <button class="row shared ${shared.total.power >= USING_FROM_W ? "using" : ""}" @click=${() => this.onOpenRoom("shared")}>
                        <span class="icon">
                            <ha-icon icon="mdi:share-variant-outline"></ha-icon>
                            ${renderCount(countRows(computeSharedTree(this.electricity)))}
                        </span>
                        <span class="text">${this._localize("electricity.shared")}</span>
                        <span class="value">${formatPower(shared.total)}</span>
                        ${renderShareLine(shared.total, null, this.electricity.house, this.limits)}
                    </button>
                ` : nothing}
            </div>
            ${this._renderBoxes("electricity.boxes", boxes)}
        `;
    }

    private _renderPlace({ sections, boxes }: RoomTree) {
        return html`
            ${sections.length > 0 ? this._renderTree("tree", sections) : html`<div class="empty">${this._localize("electricity.no_devices")}</div>`}
            ${this._renderBoxes("electricity.boxes_in_room", boxes)}
        `;
    }

    private _renderBoxes(title: string, boxes: BoxReading[]) {
        return boxes.length === 0 ? nothing : html`
            <div class="list">
                <div class="label">${this._localize(title)}</div>
                ${this._renderTree("boxes", getBoxSections(this.electricity, boxes, this.selection))}
            </div>
        `;
    }

    private _renderTree(list: ElectricityList, sections: TreeSection[]) {
        return html`
            <electricity-tree-shp
                class=${list}
                .hass=${this.hass}
                .electricity=${this.electricity}
                .limits=${this.limits}
                .sections=${sections}
                .list=${list}
                .selection=${this.selection}
                .onSelect=${this.onSelect}
            ></electricity-tree-shp>
        `;
    }

    private _selectHouseMode = ({ detail }: CustomEvent<{ item: { value: string } }>) => {
        const option = detail.item.value;
        if (option === this.electricity.houseMode?.option) return;
        this.hass.callService("select", "select_option", { entity_id: this.electricity.houseModeEntityId, option });
    };
}
