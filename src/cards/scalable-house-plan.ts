import { LitElement, html, css } from "lit-element"
import { nothing } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import type { HomeAssistant, LovelaceCard, LovelaceCardConfig, LovelaceCardEditor } from "../../types/ha";
import { getAreaEntities, getAllRoomEntityIds, analyzeRoomEntities, isGroupShp } from "../utils";
import "./scalable-house-plan-overview";
import type { ScalableHousePlanOverview } from "./scalable-house-plan-overview";
import "./scalable-house-plan-detail";
import "./scalable-house-plan-entities";
import { cleanupDragControllers } from "../components/element-renderer-shp";
import { getReadabilityModeCssVars } from "../utils/plan-styles";
import {
    computeElectricity,
    computeHighlight,
    getAreaPower,
    getElectricityViewOptions,
    getHousePower,
    keepSelection,
    type ElectricityModel,
    type ElectricitySelection,
    type PlanHighlight,
    type PowerTotal,
} from "../utils/electricity";
import { NARROW_CARD_PX, getPanelLimits, limitPanelSize, readPanelMemory, savePanelMemory, type PanelMemory } from "../utils/electricity-panel";
import {
    HELMAN_ENTITY_DETAIL_TAG,
    loadHelmanAreas,
    loadHelmanElectricity,
    loadHelmanEntityIds,
    type ElectricityTree,
    type HelmanDetailTarget,
} from "../utils/helman";
import { watchHassRestart } from "../utils/restart-reload";
import "../components/door-window-detail-shp";
import "../components/electricity-divider-shp";
import "../components/electricity-panel-shp";
import type { ElectricityPanel } from "../components/electricity-panel-shp";
import "../components/electricity-switch-shp";
import type {
    PositionScalingMode,
    ReadabilityMode,
    ElementDefaultConfig,
    Room,
    PlanConfig,
    EntityConfig,
    DynamicColorsConfig,
    ElectricityViewConfig,
    RoomEntityCache
} from "./types";

// The size of the electricity panel is the layout's alone. Inherited, each step of a drag would restyle all that is in the card.
CSS.registerProperty?.({ name: '--panel-size', syntax: '*', inherits: false });

// Legacy interface for internal processing (after transformation)
interface PictureElement {
    type: string;
    style: any;
    entity?: string;
    tap_action?: any;
    left?: string | number;
    right?: string | number;
    top?: string | number;
    bottom?: string | number;
    width?: string | number;
    height?: string | number;
    [key: string]: any;
}

/**
 * House cache - contains all performance caches for element rendering
 * Shared across all views and rooms within a card instance
 */
export class HouseCache {
    position: Map<string, any> = new Map();
}

export interface ScalableHousePlanConfig extends LovelaceCardConfig {
    rooms: Room[];
    image: string;
    style?: any
    readability_mode?: ReadabilityMode;
    image_width: number;
    image_height: number;
    max_scale?: number;
    min_scale?: number;
    element_detail_scale_ratio?: number;  // Proportional element scaling ratio for detail view (0=no scale, 1=full scale, default=0.25)
    card_size?: number;
    show_room_backgrounds?: boolean;  // Show room background colors (helpful for editing boundaries)
    realtime_updates?: boolean;  // Pass every hass update to children immediately (default: coalesce to once per second)
    dynamic_colors?: DynamicColorsConfig;  // Dynamic room color configuration
    electricity_view?: ElectricityViewConfig;  // The switch to the electricity view and its options (needs Helman)
    element_defaults?: ElementDefaultConfig[];  // House-level element defaults (keyed by element type)
    _previewRoomIndex?: number;  // Internal: room index to preview in detail view (not persisted, used during editing)
    _editorMode?: boolean;  // Internal: interactive editor mode enabled (not persisted, used during editing)
    _selectedElementKey?: string | null;  // Internal: currently selected element uniqueKey (not persisted, used during editing)
    _selectedBoundaryPointIndex?: number | null;  // Internal: currently selected boundary point index (not persisted, used during editing)
}


@customElement("scalable-house-plan")
export class ScalableHousePlan extends LitElement implements LovelaceCard {
    private static readonly HASS_PUBLISH_INTERVAL_MS = 1000;
    private static readonly SERVICE_SETTLE_MS = 5000;

    private resizeObserver: ResizeObserver;

    // The card's own size, at once: the electricity panel is laid out by it
    private _cardObserver = new ResizeObserver(([{ contentRect }]) => this._measureCard(contentRect));
    private _observedCard?: Element;
    private _cardSize?: { width: number; height: number };

    private config?: ScalableHousePlanConfig;

    // Entities with a Helman device detail: their more-info opens that detail instead (read once per page load)
    private _helmanEntityIds: ReadonlySet<string> = new Set();

    private _electricityOptions = getElectricityViewOptions();
    private _electricity?: ElectricityModel;  // Computed only while the electricity view is open
    private _highlight?: PlanHighlight;  // The way to `_selection` and what it powers
    private _returnTimer?: number;  // Back to the normal plan; runs only in the electricity view
    private _urlPath?: string;  // The page of the card, whose URL has the view
    private _viewEntry = 0;  // The `cardEntries` of the electricity view's history entry; 0 when it was opened by a link
    private _detailEntry = 0;  // The same of the open room detail; its entities have the next one
    private _isLeavingView = false;  // On the way back from the electricity view, until the browser reports the entry under it

    // Set by HA on cards shown in the card-editor dialog
    @property({ type: Boolean }) public preview = false;

    @state() private _selectedRoomIndex: number | null = null;
    @state() private _currentView: 'overview' | 'detail' | 'entities' = 'overview';
    @state() private _editorMode = false;
    @state() private _selectedElementKey: string | null = null;
    @state() private _selectedBoundaryPointIndex: number | null = null;
    @state() private _hass?: HomeAssistant;
    @state() private _helmanDetail?: HelmanDetailTarget;  // The entity or the node whose Helman detail is open
    @state() private _doorWindowDetail?: { entityId: string; controlEntityId?: string };  // Door/window whose popup is open
    @state() private _electricityTree?: ElectricityTree;  // Missing without Helman: no switch and no view
    @state() private _electricityView = false;
    @state() private _selection?: ElectricitySelection;  // What is open in the electricity panel
    @state() private _panelMemory: PanelMemory = { folded: [] };  // The size of the panel dragged on this device

    // Performance optimization: Cache entity IDs per room to avoid expensive lookups.
    // Replaced, never mutated, so that the views notice. Keyed by the room object: names may repeat.
    @state() private _roomEntityCache: Map<Room, RoomEntityCache> = new Map();

    // Element renderer caches (shared across all views and rooms)
    private _houseCache: HouseCache = new HouseCache();

    // Debounce timer for resize events
    private _resizeTimer?: number;

    // hass coalescing: HA's latest object is kept here and published to children
    // (as _hass) at most once per HASS_PUBLISH_INTERVAL_MS, except in immediate mode
    // (a service call from the plan is pending or settled less than SERVICE_SETTLE_MS ago)
    private _incomingHass?: HomeAssistant;
    private _hassDirty = false;
    private _lastHassPublish = -Infinity;  // performance.now() of the last publish
    private _hassPublishTimer?: number;
    private _pendingServiceCalls = 0;
    private _serviceCallGeneration = 0;  // Bumped when realtime_updates resets the counter, so older calls don't settle into it
    private _serviceSettleTimer?: number;

    static get styles() {
        return css`
            :host {
                display: block;
                height: 100%;
                position: relative;
            }
            scalable-house-plan-overview,
            scalable-house-plan-detail,
            scalable-house-plan-entities {
                display: block;
                height: 100%;
            }
            
            .card-width,
            .layout {
                height: 100%;
            }

            /* The electricity panel is beside the plan, on a narrow card under it. They fill the card; the plan's own height
               would make it higher. A card without a height of its own, as in the card editor, is 400 px high. */
            .layout.with-panel {
                display: grid;
                grid-template: minmax(0, 1fr) / minmax(0, 1fr) var(--panel-size);
                contain: size;
                contain-intrinsic-height: 400px;
            }

            .layout.narrow {
                grid-template: minmax(0, 1fr) var(--panel-size) / minmax(0, 1fr);
            }

            .plan-area {
                position: relative;
                height: 100%;
            }

            electricity-panel-shp {
                grid-area: 1 / 2;
                border-left: 1px solid var(--divider-color);
            }

            /* Over the line between the plan and the panel, clear of the panel's rows */
            electricity-divider-shp {
                grid-area: 1 / 2;
                position: relative;
                width: 24px;
                margin-left: -14px;
            }

            .narrow electricity-panel-shp {
                grid-area: 2 / 1;
                border-left: none;
                border-top: 1px solid var(--divider-color);
            }

            .narrow electricity-divider-shp {
                grid-area: 2 / 1;
                width: auto;
                height: 24px;
                margin: -14px 0 0;
            }

            /* Also over the edge of the panel */
            .electricity-bar {
                position: absolute;
                z-index: 1;
            }

            .detail-overlay {
                position: absolute;
                top: 0;
                left: 0;
                width: 100%;
                height: 100%;
                display: flex;
                align-items: center;
                justify-content: center;
            }
            
            .detail-backdrop {
                position: absolute;
                top: 0;
                left: 0;
                width: 100%;
                height: 100%;
                backdrop-filter: blur(8px) brightness(0.7);
                -webkit-backdrop-filter: blur(8px) brightness(0.7);
                background: rgba(0, 0, 0, 0.3);
                cursor: pointer;
            }
            
            .detail-content {
                position: relative;
                width: 100%;
                height: 100%;
            }
            
            .edit-mode-badge {
                position: absolute;
                top: 12px;
                right: 12px;
                display: flex;
                align-items: center;
                gap: 6px;
                padding: 6px 12px;
                background: var(--primary-color, #03a9f4);
                color: white;
                border-radius: 16px;
                font-size: 12px;
                font-weight: 500;
                box-shadow: 0 2px 8px rgba(0, 0, 0, 0.2);
                z-index: 10;
                pointer-events: none;
            }
            
            .edit-mode-badge ha-icon {
                --mdc-icon-size: 16px;
            }
        `;
    }

    getCardSize() {
        return this.config?.card_size ?? 1;
    }

    private _getReadabilityStyleString(): string {
        const mode = this.config?.readability_mode ?? 'bright-image';
        return Object.entries(getReadabilityModeCssVars(mode))
            .map(([key, value]) => `${key}: ${value}`)
            .join('; ');
    }

    /**
     * Check if the dashboard is in edit mode.
     * Home Assistant adds ?edit=1 to the URL when in edit mode.
     */
    private _isEditMode(): boolean {
        const urlParams = new URLSearchParams(window.location.search);
        return urlParams.get('edit') === '1';
    }

    /** Whether the card is being edited: the dashboard, or the card in its editor. */
    private _isBeingEdited(): boolean {
        return this._editorMode || this.preview || this._isEditMode();
    }


    constructor() {
        super();
        this.resizeObserver = new ResizeObserver(this.onResize.bind(this));
    }

    set hass(hass: HomeAssistant | undefined) {
        if (!hass) return;
        watchHassRestart(hass, () => !this.isConnected || this._isBeingEdited());
        if (!this._incomingHass) {
            loadHelmanEntityIds(hass).then((ids) => this._helmanEntityIds = ids);
            loadHelmanAreas(hass).then(() => this._computeRoomEntityCaches());
            loadHelmanElectricity(hass).then((tree) => {
                this._electricityTree = tree;
                this._syncViewWithUrl();
            });
        }
        this._incomingHass = hass;

        // Opt-out: publish every object as-is (no copy, no callService wrapper, no timers)
        if (this.config?.realtime_updates) {
            this._hass = hass;
            return;
        }

        this._hassDirty = true;
        // Detached: connectedCallback publishes on reconnect
        if (!this.isConnected) return;

        const immediateMode = this._pendingServiceCalls > 0 || this._serviceSettleTimer !== undefined;
        const nextPublish = this._lastHassPublish + ScalableHousePlan.HASS_PUBLISH_INTERVAL_MS;
        if (immediateMode || performance.now() >= nextPublish) {
            this._publishHass();
        } else if (this._hassPublishTimer === undefined) {
            // Throttle, never debounce: a pending timer is never restarted
            this._hassPublishTimer = window.setTimeout(() => this._publishHass(), nextPublish - performance.now());
        }
    }

    get hass(): HomeAssistant | undefined {
        return this._incomingHass;
    }

    setConfig(config: ScalableHousePlanConfig) {
        const wasRealtime = !!this.config?.realtime_updates;
        const previousRooms = this.config?.rooms;
        this.config = {
            ...config,
            rooms: config.rooms || [],
        };
        // Another room is in the place of the open one; what else is gone shows once the model is computed
        const openIndex = this._electricityRoomIndex;
        if (openIndex !== undefined && this.config.rooms[openIndex]?.area !== previousRooms![openIndex].area) {
            this._selection = undefined;
        }
        this._electricityOptions = getElectricityViewOptions(config.electricity_view);
        if (this._electricityOptions.position === 'hidden') {
            this._electricityView = false;
        }
        this._restartReturnTimer();

        // Switching realtime_updates on: drop coalescing state and publish HA's object as-is.
        // Switching it off: publish the wrapped copy so calls from the plan enter immediate mode.
        if (!!config.realtime_updates !== wasRealtime && this._incomingHass) {
            if (config.realtime_updates) {
                this._clearHassTimers();
                this._pendingServiceCalls = 0;
                this._serviceCallGeneration++;
                this._hassDirty = false;
                this._hass = this._incomingHass;
            } else {
                this._publishHass();
            }
        }

        // Automatically show detail view for preview room (used during editing)
        if (this._isEditMode() && config._previewRoomIndex !== undefined && config._previewRoomIndex !== null) {
            this._selectedRoomIndex = config._previewRoomIndex;
            this._currentView = 'detail';
        } else if (this._isEditMode() && config._previewRoomIndex === null) {
            // Reset to overview when preview is cleared
            this._selectedRoomIndex = null;
            this._currentView = 'overview';
        }

        // Update editor mode state (used during editing)
        if (this._isEditMode()) {
            this._editorMode = config._editorMode || false;
            this._selectedElementKey = config._selectedElementKey || null;
            this._selectedBoundaryPointIndex = config._selectedBoundaryPointIndex ?? null;
        }

        // Recompute entity cache immediately when config changes and hass is already available
        // (covers config re-saves; initial load is handled by willUpdate on first hass assignment)
        if (this._hass) {
            this._computeRoomEntityCaches();
        }
    }

    /**
     * Lifecycle hook - compute entity caches when hass is first set or entity registry changes
     */
    willUpdate(changedProperties: Map<string | number | symbol, unknown>) {
        super.willUpdate(changedProperties);

        // Recompute entity cache on:
        //   - First hass assignment (initial card load; config already set via setConfig)
        //   - Entity/device registry change (entity reassigned to different area in HA UI)
        // Does NOT run on normal state updates (hass.states changes) — entities/devices refs are stable
        if (changedProperties.has('_hass') && this.config && this._hass) {
            const prevHass = changedProperties.get('_hass') as HomeAssistant | undefined;
            if (!prevHass || prevHass.entities !== this._hass.entities || prevHass.devices !== this._hass.devices) {
                this._computeRoomEntityCaches();
            }
        }

        // Once per published hass; a changed config replaces the room caches
        if (!this._electricityView) {
            this._electricity = undefined;
            this._selection = undefined;
            this._highlight = undefined;
            return;
        }
        if (changedProperties.has('_electricityView')) {
            this._panelMemory = readPanelMemory();
        }
        const isModelChanged = ['_hass', '_electricityView', '_roomEntityCache'].some((key) => changedProperties.has(key));
        if (isModelChanged) {
            this._electricity = computeElectricity(this._electricityTree!, this._hass!.states, this.config!.rooms);
        }
        if (changedProperties.has('_roomEntityCache')) {
            this._keepSelection();
        }
        if (isModelChanged || changedProperties.has('_selection')) {
            this._highlight = this._selection && computeHighlight(
                this._electricity!, this._hass!, this.config!, this._electricityOptions.limits, this._selection, this._electricityRoomIndex);
        }
    }

    updated(changedProperties: Map<string | number | symbol, unknown>) {
        super.updated(changedProperties);
        this._observeCard();

        // Clean up drag controllers when editor mode is turned off
        if (changedProperties.has('_editorMode') && changedProperties.get('_editorMode') === true && !this._editorMode) {
            cleanupDragControllers();
        }

        if (changedProperties.has('_electricityView') || changedProperties.has('_helmanDetail')) {
            this._restartReturnTimer();
        }

        // The dashboard's edit mode has ended. It has no history, and Home Assistant has replaced the state of the entry.
        if (changedProperties.get('preview') === true && !this.preview && this._electricityTree && this._electricityOptions.position !== 'hidden') {
            this._viewEntry = window.history.state?.cardEntries ?? 0;
            this._writeViewToUrl();
        }
    }

    /**
     * Compute and cache entity IDs for all rooms
     * This expensive operation runs when the config, the registry or Helman's areas change, not on every render
     */
    private _computeRoomEntityCaches(): void {
        if (!this.config || !this._hass) return;

        const cache = new Map<Room, RoomEntityCache>();

        for (const room of this.config.rooms) {
            // Get area entities once for this room (expensive call)
            const areaEntityIds = room.area ? getAreaEntities(this._hass, room.area) : [];

            // Get all entity IDs (uses getAllRoomEntityIds logic)
            const allEntityIds = getAllRoomEntityIds(this._hass, room, areaEntityIds);

            // Analyze and categorize entities in a single traversal (optimization)
            const {
                motionSensorIds,
                ambientLightIds,
                lightIds,
                occupancySensorIds
            } = analyzeRoomEntities(this._hass, room, areaEntityIds);

            // Store in cache
            cache.set(room, {
                allEntityIds,
                areaEntityIds,
                motionSensorIds,
                ambientLightIds,
                lightIds,
                occupancySensorIds
            });
        }

        this._roomEntityCache = cache;
    }

    public getLayoutOptions() {
        const rows = this.config?.image_height ? (Math.ceil((this.config?.image_height - 8) / 56)) : 1
        return {
            grid_rows: rows,
            grid_columns: 4,
            grid_min_rows: rows,
        };
    }

    render() {
        if (!this.config) {
            return html`<div>Config is not defined</div>`;
        }

        const helmanDetailHtml = this._helmanDetail ? html`
            <helman-entity-detail
                .hass=${this._hass}
                .entityId=${this._helmanDetail.entityId}
                .node=${this._helmanDetail.node}
                @closed=${(e: Event) => { if (e.target === e.currentTarget) this._helmanDetail = undefined; }}
            ></helman-entity-detail>
        ` : nothing;

        const doorWindowDetailHtml = this._doorWindowDetail ? html`
            <door-window-detail-shp
                .hass=${this._hass}
                .entityId=${this._doorWindowDetail.entityId}
                .controlEntityId=${this._doorWindowDetail.controlEntityId}
                .helmanEntityIds=${this._helmanEntityIds}
                @closed=${() => this._doorWindowDetail = undefined}
            ></door-window-detail-shp>
        ` : nothing;

        // Show entities list view
        if (this._currentView === 'entities' && this._selectedRoomIndex !== null && this.config.rooms[this._selectedRoomIndex]) {
            const room = this.config.rooms[this._selectedRoomIndex];
            return html`
                <scalable-house-plan-entities
                    .hass=${this._hass}
                    .room=${room}
                    .roomEntityCache=${this._roomEntityCache}
                    .onBack=${() => this._closeEntitiesView()}
                ></scalable-house-plan-entities>
                ${doorWindowDetailHtml}
                ${helmanDetailHtml}
            `;
        }

        // Edit mode badge
        const editModeBadge = this._editorMode ? html`
            <div class="edit-mode-badge">
                <ha-icon icon="mdi:pencil"></ha-icon>
            </div>
        ` : '';
        
        // Always show overview as base layer
        const readabilityStyle = this._getReadabilityStyleString();
        const overviewHtml = html`
            <scalable-house-plan-overview
                style="${readabilityStyle}"
                .hass=${this._hass}
                .config=${this.config}
                .onRoomClick=${this._handleRoomClick}
                .roomEntityCache=${this._roomEntityCache}
                .houseCache=${this._houseCache}
                .editorMode=${this._editorMode}
                .selectedElementKey=${this._selectedElementKey}
                .electricity=${this._electricity}
                .electricityLimits=${this._electricityOptions.limits}
                .electricityHighlight=${this._highlight}
                .electricityRoomIndex=${this._electricityRoomIndex}
            ></scalable-house-plan-overview>
        `;
        
        const room = this._currentView === 'detail' && this._selectedRoomIndex !== null
            ? this.config.rooms[this._selectedRoomIndex]
            : undefined;
        const roomSwitch = room ? this._renderElectricitySwitch(this._getRoomPower(this._selectedRoomIndex!)) : nothing;

        let detailHtml = room ?
        html`
            <div class="detail-overlay">
                <div class="detail-backdrop" @click=${() => this._closeRoomDetail()}></div>
                <div class="detail-content">
                    <scalable-house-plan-detail
                        style="${readabilityStyle}"
                        ?electricity-switch=${roomSwitch !== nothing}
                        .hass=${this._hass}
                        .room=${room}
                        .config=${this.config}
                        .onBack=${() => this._closeRoomDetail()}
                        .onShowEntities=${() => this._openEntitiesView()}
                        .roomEntityCache=${this._roomEntityCache}
                        .houseCache=${this._houseCache}
                        .editorMode=${this._editorMode}
                        .selectedElementKey=${this._selectedElementKey}
                        .selectedBoundaryPointIndex=${this._selectedBoundaryPointIndex}
                        .roomIndex=${this._selectedRoomIndex}
                    >${roomSwitch}</scalable-house-plan-detail>
                </div>
            </div>
        `: html``;;

        const panel = this._electricity && this._cardSize ? this._getPanelLayout(this._cardSize) : undefined;

        // Show room detail as overlay on top of overview
        return html`
            <div class="card-width">
                <div
                    class="layout ${panel ? 'with-panel' : ''} ${panel?.isNarrow ? 'narrow' : ''}"
                    style=${panel ? `--panel-size: ${panel.size}${panel.unit}` : nothing}
                >
                    <div class="plan-area">
                        ${overviewHtml}
                        ${this._currentView === 'overview' ? this._renderElectricityBar() : nothing}
                    </div>
                    ${panel ? this._renderElectricityPanel(this._electricity!, panel) : nothing}
                </div>
            </div>
            ${detailHtml}
            ${editModeBadge}
            ${doorWindowDetailHtml}
            ${helmanDetailHtml}
        `;
    }

    /** The switch on the plan. */
    private _renderElectricityBar() {
        if (!this._electricityTree || !this._hass || this._electricityOptions.position === 'hidden') return nothing;
        const { position, offset_x, offset_y, show_power } = this._electricityOptions;
        const [vertical, horizontal] = position.split('_');
        const toPercent = (offset: number | string, size: number) => typeof offset === 'number' ? `${offset / size * 100}%` : offset;
        const [x, y] = [toPercent(offset_x, this.config!.image_width), toPercent(offset_y, this.config!.image_height)];
        return html`
            <div class="electricity-bar" style="${horizontal}: ${x}; ${vertical}: ${y}">
                ${this._renderElectricitySwitch(show_power ? getHousePower(this._electricityTree, this._hass.states) : undefined)}
            </div>
        `;
    }

    /** The place of the panel and its size: the dragged one, else that of the config, within the limits of this card. */
    private _getPanelLayout(card: { width: number; height: number }) {
        const isNarrow = card.width < NARROW_CARD_PX;
        const limits = getPanelLimits(card, isNarrow);
        const { panel_width, panel_height } = this._electricityOptions;
        const { width = panel_width, height = panel_height } = this._panelMemory;
        return { isNarrow, limits, size: limitPanelSize(isNarrow ? height : width, limits), unit: isNarrow ? '%' : 'px', cardHeight: card.height };
    }

    private _renderElectricityPanel(electricity: ElectricityModel, panel: ReturnType<ScalableHousePlan['_getPanelLayout']>) {
        const { isNarrow, limits, size, unit, cardHeight } = panel;
        return html`
            <electricity-panel-shp
                .hass=${this._hass}
                .electricity=${electricity}
                .config=${this.config}
                .limits=${this._electricityOptions.limits}
                .showSources=${this._electricityOptions.show_sources}
                .narrow=${isNarrow}
                .selection=${this._selection}
                .onSelect=${this._selectInPanel}
            ></electricity-panel-shp>
            <electricity-divider-shp
                .hass=${this._hass}
                .narrow=${isNarrow}
                .size=${size}
                .limits=${limits}
                .cardHeight=${cardHeight}
                .onDrag=${(dragged: number) => this.renderRoot.querySelector<HTMLElement>('.layout')?.style.setProperty('--panel-size', `${dragged}${unit}`)}
                .onResize=${(resized?: number) => this._resizePanel(isNarrow ? 'height' : 'width', resized)}
            ></electricity-divider-shp>
        `;
    }

    private _resizePanel(side: 'width' | 'height', size?: number) {
        this._panelMemory = { ...this._panelMemory, [side]: size };
        savePanelMemory({ [side]: size });
    }

    private _renderElectricitySwitch(total: PowerTotal | undefined) {
        if (!this._electricityTree || this._electricityOptions.position === 'hidden') return nothing;
        return html`
            <electricity-switch-shp
                slot="electricity-switch"
                .hass=${this._hass}
                .active=${this._electricityView}
                .total=${total}
                .onToggle=${this._toggleElectricityView}
            ></electricity-switch-shp>
        `;
    }

    /** The way to the normal plan closes everything the card has opened, the other one leads from a room to the same one in the panel. */
    private _toggleElectricityView = () => {
        if (this._electricityView) {
            this._showNormalPlan();
            return;
        }
        this._flushHass();
        this._electricityView = true;
        this._urlPath = window.location.pathname;
        const roomIndex = this._selectedRoomIndex;
        const { state } = window.history;
        if (roomIndex !== null) {
            this._leaveRoomDetail();
            this._selection = { list: 'rooms', place: roomIndex, type: 'room' };
        }
        // Back leads to the normal plan also from there
        if (roomIndex !== null && !this._isEditMode() && state?.view === 'room-detail' && state.cardEntries === this._detailEntry) {
            history.replaceState({ ...state, view: 'electricity' }, '', this._getViewUrl());
        } else {
            this._pushHistory('electricity', this._getViewUrl());
        }
        this._viewEntry = window.history.state?.cardEntries ?? 0;
    };

    /** Shows the view that the URL has, when the card is shown and after Back and Forward. */
    private _syncViewWithUrl() {
        if (!this._electricityTree || this._electricityOptions.position === 'hidden' || this.preview || !this.isConnected) return;
        const { state } = window.history;
        // The view's own entry, also after a refresh. On another one, such as a link's, it is as if it was opened there.
        if (state?.view === 'electricity' || !this._electricityView) {
            this._viewEntry = state?.cardEntries ?? 0;
        }
        this._urlPath = window.location.pathname;
        this._electricityView = this._isViewInUrl();
    }

    private _isViewInUrl(): boolean {
        return new URLSearchParams(window.location.search).get('view') === 'electricity';
    }

    /** The current URL with the view; the normal plan has no parameter. */
    private _getViewUrl(): URL {
        const url = new URL(window.location.href);
        if (this._electricityView) {
            url.searchParams.set('view', 'electricity');
        } else {
            url.searchParams.delete('view');
        }
        return url;
    }

    /** Makes the URL match the view, without a history entry. */
    private _writeViewToUrl() {
        if (this.preview || !this.isConnected || this._isViewInUrl() === this._electricityView) return;
        history.replaceState(window.history.state, '', this._getViewUrl());
    }

    /** Goes back over the entries of what the card has open in the electricity view. */
    private _showNormalPlan() {
        this._flushHass();
        // Only the entries on top: over them, or between them, can be those of another plan card
        const opened = this._openedEntries;
        const cardEntries = window.history.state?.cardEntries ?? 0;
        let entries = 0;
        while (entries < cardEntries && opened[entries] === cardEntries - entries) entries++;

        this._electricityView = false;
        this._leaveRoomDetail();
        if (this._isEditMode()) return;
        // Without an entry of the card nothing is left: go(0) would reload the page
        if (entries > 0) {
            this._isLeavingView = true;
            history.go(-entries);
        } else {
            this._writeViewToUrl();
        }
    }

    /** The `cardEntries` of what the card has open in the electricity view, the last opened first. */
    private get _openedEntries(): number[] {
        const opened = [this._viewEntry];
        if (this._currentView !== 'overview') opened.unshift(this._detailEntry);
        if (this._currentView === 'entities') opened.unshift(this._detailEntry + 1);
        return opened;
    }

    /** Clears the selection when a new panel, or one with another config, doesn't list it. */
    private _keepSelection() {
        this._selection = this._selection && keepSelection(this._electricity!, this._hass!, this.config!, this._selection);
    }

    private _selectInPanel = (selection: ElectricitySelection | undefined) => {
        this._selection = selection;
    };

    /** The room open in the electricity panel; none for the power shared between rooms. */
    private get _electricityRoomIndex(): number | undefined {
        const place = this._selection?.list === 'rooms' ? this._selection.place : undefined;
        return place === 'shared' ? undefined : place;
    }

    /** A tap on a room in the plan opens it in the panel's normal list, a second one closes it. */
    private _tapElectricityRoom(index: number) {
        this._flushHass();
        const panel = this.renderRoot.querySelector<ElectricityPanel>('electricity-panel-shp');
        const wasSearching = panel?.endSearch();
        const isOpen = this._electricityRoomIndex === index && !wasSearching;
        this._selection = isOpen ? undefined : { list: 'rooms', place: index, type: 'room' };
        // The end of the search updates the panel before the card does, and it opens the list with the selection
        if (panel) panel.selection = this._selection;
    }

    /** The room's power: from the model in the electricity view, else only this room's sum. None without the switch. */
    private _getRoomPower(roomIndex: number): PowerTotal | undefined {
        if (this._electricityOptions.position === 'hidden') return undefined;
        if (this._electricity) return this._electricity.rooms[roomIndex]?.total;
        const { area } = this.config!.rooms[roomIndex];
        return area && this._electricityTree && this._hass ? getAreaPower(this._electricityTree, this._hass.states, area) : undefined;
    }

    /** Counts the time to the return to the normal plan from now; not while Helman's detail is open. */
    private _restartReturnTimer = () => {
        this._clearReturnTimer();
        const minutes = this._electricityOptions.return_after;
        if (!this._electricityView || this._helmanDetail || !minutes || !this.isConnected) return;
        this._returnTimer = window.setTimeout(this._returnToNormalPlan, minutes * 60_000);
    };

    private _clearReturnTimer() {
        clearTimeout(this._returnTimer);
        this._returnTimer = undefined;
    }

    private _returnToNormalPlan = () => {
        // A Home Assistant dialog, or a room of another plan card, has its own history entry on top of this card's
        const { dialog, cardEntries = 0 } = window.history.state ?? {};
        if (this._isBeingEdited() || dialog || cardEntries !== this._openedEntries[0]) {
            this._restartReturnTimer();
            return;
        }
        this._doorWindowDetail = undefined;
        this._showNormalPlan();
    };

    private _handleRoomClick = (_room: Room, index: number) => this._openRoomDetail(index);

    private _openRoomDetail(roomIndex: number) {
        const room = this.config!.rooms[roomIndex];
        // In the electricity view only the dashboard rooms, which stay as they are, open their own view
        if (this._electricityView && !room.show_as_dashboard) {
            this._tapElectricityRoom(roomIndex);
            return;
        }

        this._flushHass();
        if (room.detail_view && !this._isEditMode()) {
            this._navigateToView(room.detail_view);
            return;
        }

        this._selectedRoomIndex = roomIndex;
        this._currentView = 'detail';
        this._pushHistory('room-detail');
        this._detailEntry = window.history.state?.cardEntries ?? 0;
        this.requestUpdate();
    }

    /** The card's entries know how many of them are open, so that they can be left at once. */
    private _pushHistory(view: 'electricity' | 'room-detail' | 'room-entities', url: string | URL = '') {
        // Only use history API when not in edit mode to avoid conflicts
        if (this._isEditMode()) return;
        const { cardEntries = 0 } = window.history.state ?? {};
        history.pushState({ view, cardEntries: cardEntries + 1 }, '', url);
    }

    private _navigateToView(detailView: string) {
        const path = detailView.startsWith('/') ? detailView : `/${detailView}`;
        window.history.pushState(null, '', path);
        window.dispatchEvent(new CustomEvent('location-changed', {
            detail: { replace: false },
            bubbles: true,
            composed: true,
        }));
    }

    private _closeRoomDetail() {
        this._flushHass();
        this._leaveRoomDetail();
        // Only pop history when not in edit mode
        if (!this._isEditMode() && window.history.state?.view === 'room-detail') {
            history.back();
        }
        this.requestUpdate();
    }

    private _leaveRoomDetail() {
        const closingRoomIndex = this._selectedRoomIndex;
        this._selectedRoomIndex = null;
        this._currentView = 'overview';
        // In edit mode: notify editor to clear _previewRoomIndex (emulate eye icon toggle off)
        if (this._isEditMode() && closingRoomIndex !== null) {
            window.dispatchEvent(new CustomEvent('scalable-house-plan-room-preview', {
                detail: { roomIndex: closingRoomIndex, showPreview: false }
            }));
        }
    }

    private _openEntitiesView() {
        this._flushHass();
        // They take the place of the panel too, and Back builds a new one, without a search
        this._keepSelection();
        this._currentView = 'entities';
        this._pushHistory('room-entities');
        this.requestUpdate();
    }

    private _closeEntitiesView() {
        this._flushHass();
        this._currentView = 'detail';
        // Only pop history when not in edit mode
        if (!this._isEditMode() && window.history.state?.view === 'room-entities') {
            history.back();
        }
        this.requestUpdate();
    }

    private _handlePopState = (event: PopStateEvent) => {
        // Helman's detail keeps its own entries, and closes by itself
        this._doorWindowDetail = undefined;

        // Don't interfere with edit mode history handling
        if (this._isEditMode()) {
            return;
        }

        const currentState = window.history.state;
        // Back from one Home Assistant dialog to another, which still covers the card
        if (currentState?.dialog) return;
        this._flushHass();

        // Handle navigation based on current view
        if (this._currentView === 'entities') {
            // Going back from entities view -> detail view
            if (currentState?.view !== 'room-entities') {
                this._currentView = 'detail';
                this.requestUpdate();
            }
        } else if (this._currentView === 'detail') {
            // Going back from detail view -> overview
            if (!currentState || currentState.view !== 'room-detail') {
                this._selectedRoomIndex = null;
                this._currentView = 'overview';
                this.requestUpdate();
            }
        }

        // On another page the URL isn't the card's
        if (window.location.pathname !== this._urlPath) return;
        if (this._isLeavingView) {
            // The entry of a link has the parameter too
            this._isLeavingView = false;
            this._writeViewToUrl();
        } else {
            this._syncViewWithUrl();
        }
    };

    connectedCallback() {
        super.connectedCallback();
        const element = document.querySelector("home-assistant")?.shadowRoot?.querySelector("home-assistant-main")?.shadowRoot?.querySelector("partial-panel-resolver")?.querySelector("ha-panel-lovelace")?.shadowRoot?.querySelector("hui-root")?.shadowRoot?.querySelector("div");
        if (element)
            this.resizeObserver.observe(element);

        // Listen for browser back button
        window.addEventListener('popstate', this._handlePopState);
        window.addEventListener('pointerdown', this._restartReturnTimer, true);
        window.addEventListener('input', this._restartReturnTimer, true);
        this.addEventListener('hass-more-info', this._handleMoreInfo);
        this.addEventListener('helman-open-node', this._handleOpenNode);
        this.addEventListener('shp-door-window-detail', this._handleDoorWindowDetail);

        this._flushHass();
        this._syncViewWithUrl();
        this._restartReturnTimer();
    }

    disconnectedCallback() {
        this.resizeObserver.disconnect();
        // Clear any pending resize debounce timer
        if (this._resizeTimer !== undefined) {
            clearTimeout(this._resizeTimer);
            this._resizeTimer = undefined;
        }
        cleanupDragControllers();
        super.disconnectedCallback();
        this._clearHassTimers();
        this._clearReturnTimer();

        // Remove popstate listener
        window.removeEventListener('popstate', this._handlePopState);
        window.removeEventListener('pointerdown', this._restartReturnTimer, true);
        window.removeEventListener('input', this._restartReturnTimer, true);
        this.removeEventListener('hass-more-info', this._handleMoreInfo);
        this.removeEventListener('helman-open-node', this._handleOpenNode);
        this.removeEventListener('shp-door-window-detail', this._handleDoorWindowDetail);
    }

    /** It is a new element after the entities view was open. */
    private _observeCard() {
        const card = this.renderRoot.querySelector('.card-width') ?? undefined;
        if (card === this._observedCard) return;
        this._cardObserver.disconnect();
        if (card) this._cardObserver.observe(card);
        this._observedCard = card;
    }

    private _measureCard({ width, height }: DOMRectReadOnly) {
        // Not shown
        if (width === 0) return;
        this._cardSize = { width, height };
        // Only the panel depends on it
        if (this._electricityView) this.requestUpdate();
    }

    onResize() {
        // Debounce resize events: ResizeObserver fires ~60/s during window drag.
        // Only trigger a re-render 100ms after the last resize event.
        if (this._resizeTimer !== undefined) {
            clearTimeout(this._resizeTimer);
        }
        this._resizeTimer = window.setTimeout(() => {
            this._resizeTimer = undefined;
            this.requestUpdate();
            // The part of the plan on the screen can change while its own size doesn't
            this.renderRoot.querySelector<ScalableHousePlanOverview>("scalable-house-plan-overview")?.requestUpdate();
        }, 100);
    }

    private _publishHass() {
        clearTimeout(this._hassPublishTimer);
        this._hassPublishTimer = undefined;
        this._hassDirty = false;
        this._lastHassPublish = performance.now();
        // Fresh shallow copy so children see a new object; HA's shared hass is never modified
        this._hass = { ...this._incomingHass!, callService: this._callService };
    }

    private _flushHass() {
        if (this._hassDirty) {
            this._publishHass();
        }
    }

    private _clearHassTimers() {
        clearTimeout(this._hassPublishTimer);
        this._hassPublishTimer = undefined;
        clearTimeout(this._serviceSettleTimer);
        this._serviceSettleTimer = undefined;
    }

    // Service calls made from the plan switch to immediate publishing until
    // SERVICE_SETTLE_MS after the last call settles (confirming states often arrive later)
    private _callService: HomeAssistant['callService'] = (...args) => {
        this._pendingServiceCalls++;
        this._flushHass();
        const generation = this._serviceCallGeneration;
        const settled = () => this._serviceCallSettled(generation);
        const promise = this._incomingHass!.callService(...args);
        promise.then(settled, settled);
        return promise;
    };

    private _serviceCallSettled(generation: number) {
        // Counter was reset by switching realtime_updates on while the call was in flight
        if (generation !== this._serviceCallGeneration) return;
        if (--this._pendingServiceCalls > 0) return;
        clearTimeout(this._serviceSettleTimer);
        this._serviceSettleTimer = window.setTimeout(() => {
            this._serviceSettleTimer = undefined;
        }, ScalableHousePlan.SERVICE_SETTLE_MS);
    }

    // Every more-info from inside the card bubbles here; Helman entities get Helman's device detail.
    // Helman's own more-info fallbacks (dispatched from inside its detail) and the door/window
    // popup's links (shpSkipHelman) pass through to HA.
    private _handleMoreInfo = (event: Event) => {
        const { entityId, shpSkipHelman } = (event as CustomEvent<{ entityId: string; shpSkipHelman?: boolean }>).detail;
        if (shpSkipHelman || !this._helmanEntityIds.has(entityId)) return;
        if (event.composedPath().some((node) => (node as Element).localName === HELMAN_ENTITY_DETAIL_TAG)) return;
        event.stopPropagation();
        this._helmanDetail = { entityId };
    };

    // A tap on Helman's house icon or on one of its source pills in the electricity panel
    private _handleOpenNode = (event: Event) => {
        event.stopPropagation();
        this._helmanDetail = (event as CustomEvent<HelmanDetailTarget>).detail;
    };

    // A tap on a door/window opens its popup above every view
    private _handleDoorWindowDetail = (event: Event) => {
        event.stopPropagation();
        this._doorWindowDetail = (event as CustomEvent<{ entityId: string; controlEntityId?: string }>).detail;
    };

    public static async getConfigElement(): Promise<LovelaceCardEditor> {
        await import("./scalable-house-plan-editor");
        return document.createElement("scalable-house-plan-editor") as LovelaceCardEditor;
    }

    public static getStubConfig(): ScalableHousePlanConfig {
        return {
            type: "custom:scalable-house-plan",
            image: "/local/path/to/image.png",
            image_width: 1360,
            image_height: 849,
            rooms: [
                {
                    name: "Living Room",
                    boundary: [
                        [100, 100],
                        [400, 100],
                        [400, 300],
                        [100, 300]
                    ],
                    entities: []
                }
            ]
        };
    }
}

// Register card in window.customCards for Home Assistant
declare global {
    interface Window {
        customCards: Array<{
            type: string;
            name: string;
            description: string;
        }>;
    }
}

window.customCards = window.customCards || [];
window.customCards.push({
    type: "scalable-house-plan",
    name: "Scalable House Plan",
    description: "A scalable house plan card with room-based organization"
});
