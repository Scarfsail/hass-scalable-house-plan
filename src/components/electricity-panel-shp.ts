import { LitElement, css, html, nothing, type TemplateResult } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import type { HomeAssistant } from "../../types/ha";
import type { ScalableHousePlanConfig } from "../cards/scalable-house-plan";
import { getLocalizeFunction, localizeCount, type LocalizeFunction } from "../localize";
import {
    formatPower,
    getBoxSections,
    getConsumers,
    getFoundSections,
    getListedRooms,
    getPlaceSections,
    getRoomsByName,
    getRoomsByPower,
    getRoomsWithoutUse,
    keepSelection,
    searchElectricity,
    type CompareNames,
    type ElectricityList,
    type ElectricityMatches,
    type ElectricityModel,
    type ElectricityPlace,
    type ElectricitySelection,
    type TreeSection,
} from "../utils/electricity";
import { readPanelMemory, savePanelMemory } from "../utils/electricity-panel";
import { hasHelmanHouseStatus } from "../utils/helman";
import { wordsOf, type NameMatch } from "../utils/name-search";
import { electricityStyles, switchStyles } from "./electricity-ui";
import type { ElectricityTreeElement } from "./electricity-tree-shp";
import "./electricity-tree-shp";

/** The title of a list, and the tabs, with the line under them. */
const TITLE_PX = 45;

/** While searching. */
const HEADER_PX = 72;

/** The names of the lists on their tabs; as titles they are longer. */
const TABS: Record<ElectricityList, string> = { rooms: "rooms_by_power", consumers: "consumers", boxes: "boxes_tab" };
const TITLES: Record<ElectricityList, string> = { ...TABS, boxes: "boxes" };

/** The house's rooms by power, its largest consumers and its distribution boxes, one of them open with its devices. Beside the plan the lists are below each other, under it each has a tab. */
@customElement("electricity-panel-shp")
export class ElectricityPanel extends LitElement {
    // Static styles
    static styles = [...electricityStyles, switchStyles, css`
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

        /* When all of it doesn't fit, the switch is on a second line, at the right */
        .header {
            position: relative;
            z-index: 2;
            display: flex;
            flex-wrap: wrap;
            align-items: center;
            justify-content: flex-end;
            gap: 8px;
            box-sizing: border-box;
            min-height: 60px;
            padding: 8px 6px;
            background: var(--card-background-color);
        }

        /* Helman's icon in place of the title. Its halo reaches 26 px past it, and the panel would cut it at its edge. */
        .header.with-icon {
            padding: 26px 6px 8px 16px;
        }

        .header helman-house-status {
            flex: none;
        }

        .sources {
            position: relative;
            z-index: 2;
            margin: 0 6px 8px;
        }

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

        .mode {
            background: color-mix(in srgb, var(--primary-text-color) 8%, transparent);
        }

        .mode .half {
            --tone-color: currentcolor;
            height: 32px;
            padding: 0 8px;
        }

        .mode .half:not(.lit) {
            color: var(--secondary-text-color);
        }

        /* As wide for any watts, so that new ones don't wrap the header */
        .mode .half:last-child {
            min-width: 58px;
        }

        /* A long name is cut, but the switch wraps before less than a short one is left */
        .house-mode {
            display: flex;
            align-items: center;
            gap: 4px;
            flex: 1 1 110px;
            min-width: 0;
            max-width: max-content;
            box-sizing: border-box;
            padding: 6px 4px 6px 10px;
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

        /* While searching: the title and the watts on one small line, and under it only the field, which doesn't scroll away */
        .header.searching {
            position: sticky;
            top: 0;
            display: block;
            height: ${HEADER_PX}px;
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

        /* Over the list that scrolls under them */
        .list-title,
        .tabs {
            position: sticky;
            top: 0;
            z-index: 1;
            display: flex;
            align-items: center;
            box-sizing: border-box;
            width: 100%;
            height: ${TITLE_PX}px;
            border-bottom: 1px solid var(--divider-color);
            background: var(--card-background-color);
        }

        .searching ~ .list > .list-title,
        .searching ~ .list > .tabs {
            top: ${HEADER_PX}px;
        }

        .list-title {
            justify-content: space-between;
            padding: 0 6px;
            font-weight: 500;
            --mdc-icon-size: 20px;
        }

        .tabs button {
            flex: 1;
            align-self: stretch;
            /* On the line under the tabs */
            margin-bottom: -1px;
            border-bottom: 2px solid transparent;
            color: var(--secondary-text-color);
            font-weight: 500;
        }

        .tabs button[aria-selected="true"] {
            border-color: #ffc107;
            color: inherit;
        }

        .content {
            padding: 6px 0;
        }

        /* With the tabs as high as the panel, so that they stay at its top over a short list too */
        .list.tabbed {
            min-height: 100%;
        }
    `];

    // Private properties
    private _localize!: LocalizeFunction;
    private _matches?: ElectricityMatches;  // Of the search, missing without a word
    private _language?: string;
    private _compareNames!: CompareNames;  // In this language
    private _tapped?: { row: HTMLElement; top: number };  // The row that has changed the selection, and where it was on the screen

    // Public properties
    @property({ attribute: false }) public hass!: HomeAssistant;
    @property({ attribute: false }) public electricity!: ElectricityModel;
    @property({ attribute: false }) public config!: ScalableHousePlanConfig;
    @property({ attribute: false }) public limits!: number[];
    /** The pills of the house's sources, from a Helman that has them. */
    @property({ type: Boolean }) public showSources = true;
    /** Under the plan. */
    @property({ type: Boolean }) public narrow = false;
    @property({ attribute: false }) public selection?: ElectricitySelection;
    @property({ attribute: false }) public onSelect!: (selection: ElectricitySelection | undefined) => void;

    // State properties
    @state() private _searchText?: string;  // Missing while the search is closed
    @state() private _showsAllRooms = false;
    @state() private _showsAllConsumers = false;
    @state() private _tab: ElectricityList = "rooms";  // The open one, under the plan
    @state() private _folded = readPanelMemory().folded;  // Beside the plan
    @state() private _showsWatts = readPanelMemory().showsWatts ?? false;  // Instead of the toggles

    constructor() {
        super();
        this.addEventListener("keydown", this._closeSearchOnEscape);
    }

    // Lifecycle methods
    willUpdate(changedProperties: Map<string, unknown>) {
        this._localize = getLocalizeFunction(this.hass);
        const language = this.hass.locale?.language ?? this.hass.language;
        if (language !== this._language) {
            this._language = language;
            this._compareNames = new Intl.Collator(language, { numeric: true }).compare;
        }
        if (["electricity", "config", "_searchText"].some((key) => changedProperties.has(key))) {
            this._matches = this._search(this._searchText);
        }
        // The list with the selection is open
        if (this.selection && !this._matches && ["selection", "narrow", "_searchText"].some((key) => changedProperties.has(key))) {
            const { list } = this.selection;
            if (this.narrow) this._tab = list;
            else if (this._folded.includes(list)) this._fold(list, false);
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
        // Under the title or the tabs. Not while searching: Chrome scrolls to what is typed too, and that is in the header.
        this.style.scrollPaddingTop = this._searchText === undefined ? `${TITLE_PX}px` : "";
        if (["selection", "narrow", "_showsWatts"].some((key) => changedProperties.has(key)) || (isTextChanged && hadWord !== hasWord)) {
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
        const total = house ? html`<span class="total">${formatPower(house)}</span>` : undefined;
        const title = html`<div class="title">${this._localize("electricity.house")}</div>`;
        if (this._searchText !== undefined) {
            return html`
                <div class="header searching">
                    <div class="summary">${title}${total ?? nothing}</div>
                    ${this._renderSearchField(this._searchText)}
                </div>
            `;
        }
        const hasStatus = hasHelmanHouseStatus();
        return html`
            <div class="header ${hasStatus ? "with-icon" : ""}">
                ${hasStatus ? html`<helman-house-status variant="house" .hass=${this.hass}></helman-house-status>` : title}
                <button class="search-open" title=${this._localize("electricity.search")} @click=${() => this._setSearch("", "input")}>
                    <ha-icon icon="mdi:magnify"></ha-icon>
                </button>
                ${this._renderHouseMode()}
                ${this._renderModeSwitch(total)}
            </div>
            ${hasStatus && this.showSources
                ? html`<helman-house-status class="sources" variant="sources" .hass=${this.hass}></helman-house-status>` : nothing}
        `;
    }

    /** The half of what the rows show now is lit; a tap on either one shows the other. */
    private _renderModeSwitch(total?: TemplateResult) {
        const label = this._localize(this._showsWatts ? "electricity.show_toggles" : "electricity.show_watts");
        return html`
            <button class="switch mode" title=${label} aria-label=${label} @click=${this._toggleMode}>
                <span class="half ${this._showsWatts ? "" : "lit"}"><ha-icon icon="mdi:toggle-switch-outline"></ha-icon></span>
                <span class="half ${this._showsWatts ? "lit" : ""}">${total ?? html`<ha-icon icon="mdi:flash"></ha-icon>`}</span>
            </button>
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

    /** What the search lists instead of the normal lists: in the same order what it has found for each of them. */
    private _renderFound(matches: ElectricityMatches) {
        const { rooms, devices, boxes, match } = matches;
        if (rooms.length + devices.size + boxes.size === 0) {
            return html`<div class="no-match">${this._localize("electricity.search_none").replace("{text}", () => this._searchText!.trim())}</div>`;
        }
        const found = getFoundSections(this.electricity, this.hass, this.config, matches, this.selection, this._byName);
        return html`
            <div class="found">
                ${(["rooms", "consumers", "boxes"] as const).map((list) => this._renderFoundList(list, found[list], match))}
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

    /** The lists: under the plan only that of the open tab. */
    private _renderHouse() {
        const lists: ElectricityList[] = ["rooms", "consumers", ...(this.electricity.boxes.length > 0 ? ["boxes" as const] : [])];
        if (this.narrow) {
            return html`
                <div class="list tabbed">
                    <div class="tabs" role="tablist">
                        ${lists.map((list) => html`
                            <button role="tab" data-list=${list} aria-selected=${list === this._tab} @click=${() => this._openTab(list)}>${this._localize(`electricity.${TABS[list]}`)}</button>
                        `)}
                    </div>
                    <div class="content" role="tabpanel">${this._renderContent(this._tab)}</div>
                </div>
            `;
        }
        return lists.map((list) => {
            const isFolded = this._folded.includes(list);
            return html`
                <div class="list">
                    <button class="list-title" data-list=${list} aria-expanded=${!isFolded} @click=${() => this._toggleList(list)}>
                        <span>${this._localize(`electricity.${TITLES[list]}`)}</span>
                        <ha-icon icon=${isFolded ? "mdi:chevron-down" : "mdi:chevron-up"}></ha-icon>
                    </button>
                    ${isFolded ? nothing : html`<div class="content">${this._renderContent(list)}</div>`}
                </div>
            `;
        });
    }

    private _renderContent(list: ElectricityList) {
        switch (list) {
            case "rooms": return this._renderRooms();
            case "consumers": return this._renderConsumers();
            case "boxes": return this._renderTree("boxes", getBoxSections(this.electricity, this.selection, this._byName));
        }
    }

    /** With watts the rooms that use power, the shared power, and the other listed ones: all of them, or only the open one. With toggles the listed rooms, then the shared power. */
    private _renderRooms() {
        const shared = this.electricity.shared.devices.length > 0 ? ["shared" as const] : [];
        const renderPlaces = (places: ElectricityPlace[]) =>
            this._renderTree("rooms", getPlaceSections(this.electricity, this.hass, this.config, places, this.selection, this._byName));
        const openPlace = this.selection?.list === "rooms" ? this.selection.place : undefined;
        const rooms = getListedRooms(this.electricity, this.hass, this.config, openPlace);
        if (!this._showsWatts) return renderPlaces([...getRoomsByName(this.hass, this.config, rooms, this._compareNames), ...shared]);

        const others = getRoomsWithoutUse(this.electricity, rooms);
        const listed = this._showsAllRooms ? others : others.filter((index) => index === openPlace);
        const hiddenCount = others.length - listed.length;
        return html`
            ${renderPlaces([...getRoomsByPower(this.electricity), ...shared, ...listed])}
            ${hiddenCount > 0 || (this._showsAllRooms && others.length > 0)
                ? this._renderMore("rooms", hiddenCount, this._showsAllRooms, () => { this._showsAllRooms = !this._showsAllRooms; }) : nothing}
        `;
    }

    private _renderConsumers() {
        const { sections, hiddenCount, hiddenOffCount, isLong } = getConsumers(
            this.electricity, { narrow: this.narrow, showsAll: this._showsAllConsumers }, this.selection, this._byName);
        const note = hiddenOffCount > 0 ? localizeCount(this._localize, "electricity.more_off", hiddenOffCount) : undefined;
        return html`
            ${this._renderTree("consumers", sections)}
            ${isLong ? this._renderMore("consumers", hiddenCount, this._showsAllConsumers, () => { this._showsAllConsumers = !this._showsAllConsumers; }, note) : nothing}
        `;
    }

    /** The line that lists the others, and hides them again. */
    private _renderMore(list: "rooms" | "consumers", hiddenCount: number, showsAll: boolean, onToggle: () => void, note?: string) {
        return html`
            <button class="row more" aria-expanded=${showsAll} @click=${onToggle}>
                <ha-icon icon=${showsAll ? "mdi:chevron-up" : "mdi:chevron-down"}></ha-icon>
                <span class="text">
                    <span class="name">${showsAll ? this._localize(`electricity.fewer_${list}`) : localizeCount(this._localize, `electricity.more_${list}`, hiddenCount)}</span>
                    ${note ? html`<span class="note">${note}</span>` : nothing}
                </span>
            </button>
        `;
    }

    private _renderFoundList(list: ElectricityList, sections: TreeSection[], match: NameMatch) {
        if (sections.length === 0) return nothing;
        return html`
            <div class="list">
                <div class="label">${this._localize(`electricity.${TITLES[list]}`)}</div>
                ${this._renderTree(list, sections, match)}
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
                .rooms=${this.config.rooms}
                .sections=${sections}
                .list=${list}
                .showsWatts=${this._showsWatts}
                .selection=${this.selection}
                .onSelect=${this._select}
                .onOpenBox=${this._openBox}
                .match=${match}
            ></electricity-tree-shp>
        `;
    }

    /** The order of the lists with toggles; missing with watts. */
    private get _byName(): CompareNames | undefined {
        return this._showsWatts ? undefined : this._compareNames;
    }

    private _toggleMode() {
        this._showsWatts = !this._showsWatts;
        savePanelMemory({ showsWatts: this._showsWatts });
    }

    /** Another tab starts at its top, with nothing selected; a tap on the open one returns to the header. */
    private _openTab(list: ElectricityList) {
        if (list === this._tab) {
            this.scrollTop = 0;
            return;
        }
        this._scrollToStart(".tabs");
        this.onSelect(undefined);
        this._tab = list;
    }

    private _toggleList(list: ElectricityList) {
        const isFolded = this._folded.includes(list);
        if (!isFolded) {
            this._scrollToStart(`[data-list=${list}]`);
            if (this.selection?.list === list) this.onSelect(undefined);
        }
        this._fold(list, !isFolded);
    }

    private _fold(list: ElectricityList, isFolded: boolean) {
        this._folded = [...this._folded.filter((folded) => folded !== list), ...(isFolded ? [list] : [])];
        savePanelMemory({ folded: this._folded });
    }

    /** Scrolls a list that is under its title, or under the tabs, back to its start: then they stay where they are when it is replaced. */
    private _scrollToStart(title: string) {
        const list = this.renderRoot.querySelector(title)!.parentElement!;
        const distance = list.getBoundingClientRect().top - this.getBoundingClientRect().top - this.clientTop - this._headerHeight;
        if (distance < 0) this.scrollTop += distance;
    }

    /** Of the header that stays at the top. */
    private get _headerHeight(): number {
        return this._searchText === undefined ? 0 : HEADER_PX;
    }

    private _select = (selection: ElectricitySelection | undefined, row: HTMLElement) => {
        this._tapped = { row, top: row.getBoundingClientRect().top };
        this.onSelect(selection);
    };

    /** From a room to a box that is in it, in the normal list. */
    private _openBox = (id: string) => {
        this.endSearch();
        // Known already when the end of the search opens the list with the selection
        this.selection = { list: "boxes", type: "box", id };
        this.onSelect(this.selection);
    };

    /** Keeps the tapped row under the finger when something above it has closed, then shows what the tap has opened. */
    private async _showSelection() {
        const tapped = this._tapped;
        this._tapped = undefined;
        const trees = [...this.renderRoot.querySelectorAll<ElectricityTreeElement>("electricity-tree-shp")];
        await Promise.all(trees.map((tree) => tree.updateComplete));
        if (tapped?.row.isConnected) this.scrollTop += tapped.row.getBoundingClientRect().top - tapped.top;
        const opened = trees.map((tree) => tree.renderRoot.querySelector(".selected")).find((row) => row !== null)?.closest(".item, .section");
        // Clear of what stays at the top, and what is higher than the panel with its first row
        const { scrollPaddingTop } = this.style;
        this.style.scrollPaddingTop = `${this._headerHeight + (this._matches ? 0 : TITLE_PX)}px`;
        opened?.scrollIntoView({ block: "nearest" });
        opened?.querySelector(".row")!.scrollIntoView({ block: "nearest" });
        this.style.scrollPaddingTop = scrollPaddingTop;
    }

    private _search(text = ""): ElectricityMatches | undefined {
        return searchElectricity(this.electricity, this.hass, this.config, text);
    }

    /** Keeps the selection only where the new text finds it, or where the normal list has it when that returns. */
    private _changeSearchText(text: string | undefined) {
        const matches = this._search(text);
        if (this.selection && (matches || this._matches)) {
            // Known already when it is rendered at once
            this.selection = keepSelection(this.electricity, this.hass, this.config, this.selection, matches);
            this.onSelect(this.selection);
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
