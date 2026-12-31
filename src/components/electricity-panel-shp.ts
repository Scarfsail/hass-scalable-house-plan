import { LitElement, css, html, nothing } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import type { HomeAssistant } from "../../types/ha";
import type { ScalableHousePlanConfig } from "../cards/scalable-house-plan";
import { getLocalizeFunction, localizeCount, type LocalizeFunction } from "../localize";
import {
    formatPower,
    getBoxSections,
    getFoundSections,
    getPlaceSections,
    getRoomsByPower,
    getRoomsWithoutUse,
    keepSelection,
    searchElectricity,
    type ElectricityList,
    type ElectricityMatches,
    type ElectricityModel,
    type ElectricitySelection,
    type TreeSection,
} from "../utils/electricity";
import { wordsOf, type NameMatch } from "../utils/name-search";
import { electricityStyles, renderPower } from "./electricity-ui";
import type { ElectricityTreeElement } from "./electricity-tree-shp";
import "./electricity-tree-shp";

/** Beside the plan: the house's rooms by power and its distribution boxes, one of them open with its devices. */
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
            padding: 8px 6px;
            background: var(--card-background-color);
        }

        /* A long name of the house mode is cut instead of it */
        .title {
            flex: none;
            font-size: 18px;
            font-weight: 500;
            line-height: 22px;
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

        .summary .title {
            flex: 1;
            font-size: 13px;
            line-height: 18px;
        }

        .summary .total {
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

        .label {
            padding: 10px 6px 6px;
            color: var(--secondary-text-color);
            font-size: 13px;
        }

        .more {
            color: var(--secondary-text-color);
        }
    `];

    // Private properties
    private _localize!: LocalizeFunction;
    private _matches?: ElectricityMatches;  // Of the search, missing without a word
    private _tapped?: { row: HTMLElement; top: number };  // The row that has changed the selection, and where it was on the screen

    // Public properties
    @property({ attribute: false }) public hass!: HomeAssistant;
    @property({ attribute: false }) public electricity!: ElectricityModel;
    @property({ attribute: false }) public config!: ScalableHousePlanConfig;
    @property({ attribute: false }) public limits!: number[];
    @property({ attribute: false }) public selection?: ElectricitySelection;
    @property({ attribute: false }) public onSelect!: (selection: ElectricitySelection | undefined) => void;

    // State properties
    @state() private _searchText?: string;  // Missing while the search is closed
    @state() private _showsAllRooms = false;

    constructor() {
        super();
        this.addEventListener("keydown", this._closeSearchOnEscape);
    }

    // Lifecycle methods
    willUpdate(changedProperties: Map<string, unknown>) {
        this._localize = getLocalizeFunction(this.hass);
        if (["electricity", "config", "_searchText"].some((key) => changedProperties.has(key))) {
            this._matches = this._search(this._searchText);
        }
    }

    updated(changedProperties: Map<string, unknown>) {
        const [hadWord, hasWord] = [changedProperties.get("_searchText") as string | undefined, this._searchText]
            .map((text = "") => wordsOf(text).length > 0);
        const isTextChanged = changedProperties.has("_searchText");
        // Another text has another list; without a word in it the normal list stays as it is
        if (isTextChanged && (hadWord || hasWord)) {
            this.scrollTop = 0;
        }
        if (changedProperties.has("selection") || (isTextChanged && hadWord !== hasWord)) {
            this._showSelection();
        }
    }

    /** Returns to the normal lists; whether there was a search. */
    public endSearch(): boolean {
        const isSearching = this._searchText !== undefined;
        this._searchText = undefined;
        return isSearching;
    }

    // Render method
    render() {
        return html`
            ${this._renderHeader()}
            ${this._matches ? this._renderFound(this._matches) : this._renderHouse()}
        `;
    }

    // Private helper methods
    private _renderHeader() {
        const { house } = this.electricity;
        const total = house ? renderPower(formatPower(house), undefined, this._localize, "total") : nothing;
        const title = html`<div class="title">${this._localize("electricity.house")}</div>`;
        if (this._searchText !== undefined) {
            return html`
                <div class="header searching">
                    <div class="summary">${title}${total}</div>
                    ${this._renderSearchField(this._searchText)}
                </div>
            `;
        }
        return html`
            <div class="header">
                ${title}
                <button class="search-open" title=${this._localize("electricity.search")} @click=${() => this._setSearch("", "input")}>
                    <ha-icon icon="mdi:magnify"></ha-icon>
                </button>
                ${this._renderHouseMode()}
                ${total}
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

    /** What the search lists instead of the normal lists: the rooms, and the boxes with their devices. */
    private _renderFound(matches: ElectricityMatches) {
        const { rooms, match } = matches;
        const boxes = getFoundSections(this.electricity, matches, this.selection);
        if (rooms.length + boxes.length === 0) {
            return html`<div class="no-match">${this._localize("electricity.search_none").replace("{text}", () => this._searchText!.trim())}</div>`;
        }
        return html`
            <div class="found">
                ${this._renderList("rooms", getPlaceSections(this.electricity, this.hass, this.config, rooms, this.selection), match)}
                ${this._renderList("boxes", boxes, match)}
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

    /** The rooms that use power, the shared power, and the other rooms: all of them, or only the open one. */
    private _renderHouse() {
        const others = getRoomsWithoutUse(this.electricity);
        const isOpen = (index: number) => this.selection?.list === "rooms" && this.selection.place === index;
        const listed = this._showsAllRooms ? others : others.filter(isOpen);
        const places = [...getRoomsByPower(this.electricity), ...(this.electricity.shared.devices.length > 0 ? ["shared" as const] : []), ...listed];
        const hiddenCount = others.length - listed.length;
        return html`
            ${this._renderList("rooms", getPlaceSections(this.electricity, this.hass, this.config, places, this.selection), undefined,
                hiddenCount > 0 || (this._showsAllRooms && others.length > 0) ? this._renderMore(hiddenCount) : nothing)}
            ${this._renderList("boxes", getBoxSections(this.electricity, this.selection))}
        `;
    }

    /** The line that lists the rooms without use, and hides them again. */
    private _renderMore(hiddenCount: number) {
        return html`
            <button class="row more" aria-expanded=${this._showsAllRooms} @click=${() => { this._showsAllRooms = !this._showsAllRooms; }}>
                <ha-icon icon=${this._showsAllRooms ? "mdi:chevron-up" : "mdi:chevron-down"}></ha-icon>
                <span>${this._showsAllRooms ? this._localize("electricity.fewer_rooms") : localizeCount(this._localize, "electricity.more_rooms", hiddenCount)}</span>
            </button>
        `;
    }

    private _renderList(list: ElectricityList, sections: TreeSection[], match?: NameMatch, more: unknown = nothing) {
        if (sections.length === 0 && more === nothing) return nothing;
        return html`
            <div class="list">
                <div class="label">${this._localize(list === "rooms" ? "electricity.rooms_by_power" : "electricity.boxes")}</div>
                <electricity-tree-shp
                    class=${list}
                    .hass=${this.hass}
                    .electricity=${this.electricity}
                    .limits=${this.limits}
                    .rooms=${this.config.rooms}
                    .sections=${sections}
                    .list=${list}
                    .selection=${this.selection}
                    .onSelect=${this._select}
                    .match=${match}
                ></electricity-tree-shp>
                ${more}
            </div>
        `;
    }

    private _select = (selection: ElectricitySelection | undefined, row: HTMLElement) => {
        this._tapped = { row, top: row.getBoundingClientRect().top };
        this.onSelect(selection);
    };

    /** Keeps the tapped row under the finger when something above it has closed, then shows what the tap has opened. */
    private async _showSelection() {
        const tapped = this._tapped;
        this._tapped = undefined;
        const trees = [...this.renderRoot.querySelectorAll<ElectricityTreeElement>("electricity-tree-shp")];
        await Promise.all(trees.map((tree) => tree.updateComplete));
        if (tapped?.row.isConnected) this.scrollTop += tapped.row.getBoundingClientRect().top - tapped.top;
        const opened = trees.map((tree) => tree.renderRoot.querySelector(".selected")).find((row) => row !== null)?.closest(".item, .section");
        // Clear of the title, and what is higher than the panel with its first row
        this.style.scrollPaddingTop = `${this.renderRoot.querySelector<HTMLElement>(".header")!.offsetHeight}px`;
        opened?.scrollIntoView({ block: "nearest" });
        opened?.querySelector(".row")!.scrollIntoView({ block: "nearest" });
    }

    private _search(text = ""): ElectricityMatches | undefined {
        return searchElectricity(this.electricity, this.hass, this.config, text);
    }

    /** Keeps the selection only where the new text finds it, or where the normal list has it when that returns. */
    private _changeSearchText(text: string | undefined) {
        const matches = this._search(text);
        if (this.selection && (matches || this._matches)) {
            this.onSelect(keepSelection(this.electricity, this.hass, this.config, this.selection, matches));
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
