import { LitElement, css, html, nothing } from "lit";
import { customElement, property, state } from "lit/decorators.js";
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
    getFoundSections,
    getRoomCount,
    getRoomsByPower,
    getShownWhole,
    keepFoundSelection,
    keepSelection,
    searchElectricity,
    USING_FROM_W,
    type BoxReading,
    type ElectricityList,
    type ElectricityMatches,
    type ElectricityModel,
    type ElectricityPlace,
    type ElectricitySelection,
    type FoundSections,
    type RoomTree,
    type TreeSection,
} from "../utils/electricity";
import { wordsOf, type NameMatch } from "../utils/name-search";
import { electricityStyles, renderCount, renderName, renderPower, renderShareLine } from "./electricity-ui";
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
            min-width: 0;
            font-size: 18px;
            font-weight: 500;
            line-height: 22px;
            overflow-wrap: anywhere;
        }

        /* The house's, without the cross before it: a long name of the house mode is cut instead */
        .room-name:first-child {
            flex: none;
        }

        /* The free space is after it */
        .search-open {
            --tone-color: var(--primary-text-color);
            flex-shrink: 0;
            margin-right: auto;
            padding: 8px;
            border-radius: 50%;
            background: color-mix(in srgb, var(--primary-text-color) 8%, transparent);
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

        /* While searching: the title and the watts on one small line, and under it only the field */
        .header.searching {
            display: block;
            padding: 4px 6px 6px;
        }

        .summary {
            display: flex;
            gap: 8px;
            margin-bottom: 4px;
        }

        .summary .room-name {
            flex: 1;
            overflow: hidden;
            font-size: 13px;
            line-height: 18px;
            text-overflow: ellipsis;
            white-space: nowrap;
        }

        .summary .power {
            flex-direction: row;
            gap: 4px;
        }

        .summary .power > * {
            color: var(--secondary-text-color);
            font-size: 13px;
            font-weight: 400;
            line-height: 18px;
        }

        .search-field {
            display: flex;
            align-items: center;
            gap: 8px;
            box-sizing: border-box;
            height: 40px;
            padding-left: 14px;
            border: 1px solid var(--primary-color);
            border-radius: 999px;
            --mdc-icon-size: 20px;
        }

        .search-field input {
            flex: 1;
            min-width: 0;
            height: 100%;
            padding: 0;
            border: none;
            outline: none;
            background: none;
            color: inherit;
            font-family: inherit;
            /* iOS zooms in on a field with a smaller text */
            font-size: 16px;
        }

        .search-close {
            padding: 9px 14px;
        }

        .no-match {
            padding: 20px 6px;
            color: var(--secondary-text-color);
            text-align: center;
            overflow-wrap: anywhere;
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

        .label + .tree {
            margin-top: 0;
        }
    `];

    // Private properties
    private _localize!: LocalizeFunction;
    private _tree?: RoomTree;  // Of the open place, computed when what it depends on changes
    private _matches?: ElectricityMatches;  // Of the search, missing without a word
    private _found?: FoundSections;  // The rows for `_matches` and the selection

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

    // State properties
    @state() private _searchText?: string;  // Missing while the search is closed

    constructor() {
        super();
        this.addEventListener("keydown", this._closeSearchOnEscape);
    }

    // Lifecycle methods
    willUpdate(changedProperties: Map<string, unknown>) {
        this._localize = getLocalizeFunction(this.hass);
        const isPlaceChanged = ["electricity", "config", "place"].some((key) => changedProperties.has(key));
        if (isPlaceChanged) {
            this._tree = this.place === undefined ? undefined : computePlaceTree(this.electricity, this.hass, this.config, this.place);
        }
        const isSearchChanged = isPlaceChanged || changedProperties.has("_searchText");
        if (isSearchChanged) {
            this._matches = this._search(this._searchText);
        }
        if (isSearchChanged || changedProperties.has("selection")) {
            this._found = this._matches && getFoundSections(this.electricity, this._matches, this._tree, this.selection);
        }
    }

    updated(changedProperties: Map<string, unknown>) {
        // The trees update after the panel and scroll to the selected row, which has to stay clear of the title
        if (changedProperties.has("selection") || changedProperties.has("_searchText")) {
            this.style.scrollPaddingTop = `${this.renderRoot.querySelector<HTMLElement>(".header")!.offsetHeight}px`;
        }
        // Another text has another list; without a word in it the normal list stays as it is
        const texts = [changedProperties.get("_searchText") as string | undefined, this._searchText];
        if (changedProperties.has("_searchText") && texts.some((text = "") => wordsOf(text).length > 0)) {
            this.scrollTop = 0;
        }
    }

    // Render method
    render() {
        // The normal lists are hidden and not removed while there is a result: only they know which of their rows are unfolded
        return html`
            ${this._renderHeader()}
            <div ?hidden=${this._found !== undefined}>${this._tree ? this._renderPlace(this._tree) : this._renderHouse()}</div>
            ${this._found ? this._renderFound(this._found, this._matches!) : nothing}
        `;
    }

    // Private helper methods
    private _renderHeader() {
        const { place, electricity } = this;
        const total = place === undefined ? electricity.house
            : place === "shared" ? electricity.shared.total : electricity.rooms[place]?.total;
        const power = total ? renderPower(formatPower(total), getShownWhole(total, electricity.house), this._localize, "total") : nothing;
        const title = html`<div class="room-name">${this._getPlaceName()}</div>`;
        if (this._searchText !== undefined) {
            return html`
                <div class="header searching">
                    <div class="summary">${title}${power}</div>
                    ${this._renderSearchField(this._searchText)}
                </div>
            `;
        }
        const searchButton = html`
            <button class="search-open" title=${this._localize("electricity.search")} @click=${() => this._setSearch("", "input")}>
                <ha-icon icon="mdi:magnify"></ha-icon>
            </button>
        `;
        return html`
            <div class="header">
                ${place === undefined ? html`
                    ${title}
                    ${searchButton}
                    ${this._renderHouseMode()}
                    ${power}
                ` : html`
                    <button class="close" title=${this._localize("electricity.show_house")} @click=${this.onCloseRoom}>
                        <ha-icon icon="mdi:close"></ha-icon>
                    </button>
                    ${title}
                    ${searchButton}
                    ${power}
                    ${total ? renderShareLine(total, null, electricity.house, this.limits) : nothing}
                `}
            </div>
        `;
    }

    private _renderSearchField(text: string) {
        const label = this._localize("electricity.search");
        return html`
            <div class="search-field">
                <ha-icon icon="mdi:magnify"></ha-icon>
                <input
                    type="text"
                    autocomplete="off"
                    spellcheck="false"
                    placeholder=${label}
                    aria-label=${label}
                    .value=${text}
                    @input=${(event: Event) => this._changeSearchText((event.target as HTMLInputElement).value)}
                >
                <button class="search-close" title=${this._localize("electricity.search_close")} @click=${this._closeSearch}>
                    <ha-icon icon="mdi:close"></ha-icon>
                </button>
            </div>
        `;
    }

    /** What the search lists instead of the normal lists: the matches in the open place, the rooms, and the rest of the house. */
    private _renderFound({ place, rest }: FoundSections, { rooms, match }: ElectricityMatches) {
        if (place.length + rooms.length + rest.length === 0) {
            return html`<div class="no-match">${this._localize("electricity.search_none").replace("{text}", () => this._searchText!.trim())}</div>`;
        }
        return html`
            <div class="found">
                ${place.length > 0 ? this._renderList(this._getPlaceName(), this._renderTree("tree", place, match)) : nothing}
                ${rooms.length > 0 ? this._renderList(this._localize("electricity.rooms_by_power"), rooms.map((index) => this._renderRoom(index, match))) : nothing}
                ${rest.length > 0 ? this._renderList(
                    this._localize(this.place === undefined ? "electricity.boxes" : "electricity.rest_of_house"), this._renderTree("boxes", rest, match)) : nothing}
            </div>
        `;
    }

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
        const { shared, boxes } = this.electricity;
        return html`
            ${this._renderList(this._localize("electricity.rooms_by_power"), html`
                ${getRoomsByPower(this.electricity).map((index) => this._renderRoom(index))}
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
            `)}
            ${this._renderBoxes("electricity.boxes", boxes)}
        `;
    }

    /** A search lists also a room that uses nothing, or has no area and so no watts. */
    private _renderRoom(index: number, match?: NameMatch) {
        const { total, largest } = this.electricity.rooms[index] ?? {};
        const room = this.config.rooms[index];
        return html`
            <button class="row room ${total && total.power >= USING_FROM_W ? "using on" : ""}" data-room-index=${index} @click=${() => this.onOpenRoom(index)}>
                <span class="icon">
                    <ha-icon icon=${largest?.device.icon ?? DEFAULT_DEVICE_ICON}></ha-icon>
                    ${renderCount(getRoomCount(this.electricity, this.hass, room, this.config.element_defaults))}
                </span>
                <span class="text">${renderName(getRoomName(this.hass, room), match)}</span>
                ${total ? html`<span class="value">${formatPower(total)}</span>` : nothing}
                ${renderShareLine(total ?? null, null, this.electricity.house, this.limits)}
            </button>
        `;
    }

    private _renderPlace({ sections, boxes }: RoomTree) {
        return html`
            ${sections.length > 0 ? this._renderTree("tree", sections) : html`<div class="empty">${this._localize("electricity.no_devices")}</div>`}
            ${this._renderBoxes("electricity.boxes_in_room", boxes)}
        `;
    }

    private _renderBoxes(title: string, boxes: BoxReading[]) {
        return boxes.length === 0 ? nothing
            : this._renderList(this._localize(title), this._renderTree("boxes", getBoxSections(this.electricity, boxes, this.selection)));
    }

    private _renderList(title: string, rows: unknown) {
        return html`
            <div class="list">
                <div class="label">${title}</div>
                ${rows}
            </div>
        `;
    }

    private _renderTree(list: ElectricityList, sections: TreeSection[], match?: NameMatch) {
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
                .match=${match}
            ></electricity-tree-shp>
        `;
    }

    private _getPlaceName(): string {
        if (this.place === undefined) return this._localize("electricity.house");
        return this.place === "shared" ? this._localize("electricity.shared") : getRoomName(this.hass, this.config.rooms[this.place]);
    }

    private _search(text = ""): ElectricityMatches | undefined {
        return searchElectricity(this.electricity, this.hass, this.config, text, this.place, this._tree);
    }

    /** Keeps the selection only where the new text finds it, or where the normal list has it when that returns. */
    private _changeSearchText(text: string | undefined) {
        if (this.selection) {
            const matches = this._search(text);
            if (matches || this._matches) {
                this.onSelect(matches ? keepFoundSelection(matches, this.selection)
                    : keepSelection(this.electricity, this.hass, this.config, this.selection, this.place));
            }
        }
        this._searchText = text;
    }

    /** Rendered at once, because iOS opens the keyboard only for a focus made within the tap. A focus in the title would scroll the list to its top. */
    private _setSearch(text: string | undefined, focus: string) {
        this._changeSearchText(text);
        this.performUpdate();
        this.renderRoot.querySelector<HTMLElement>(focus)!.focus({ preventScroll: true });
    }

    private _closeSearch = () => this._setSearch(undefined, ".search-open");

    /** Also in a list, where the focus is after a tap on a result. */
    private _closeSearchOnEscape = (event: KeyboardEvent) => {
        if (event.key !== "Escape" || this._searchText === undefined) return;
        event.stopPropagation();
        this._closeSearch();
    };

    private _selectHouseMode = ({ detail }: CustomEvent<{ item: { value: string } }>) => {
        const option = detail.item.value;
        if (option === this.electricity.houseMode?.option) return;
        this.hass.callService("select", "select_option", { entity_id: this.electricity.houseModeEntityId, option });
    };
}
