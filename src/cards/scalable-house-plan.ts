import { LitElement, html, css } from "lit-element"
import { nothing } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import type { HomeAssistant, LovelaceCard, LovelaceCardConfig, LovelaceCardEditor } from "../../types/ha";
import { getAreaEntities, getAllRoomEntityIds, analyzeRoomEntities, isGroupShp } from "../utils";
import "./scalable-house-plan-overview";
import "./scalable-house-plan-detail";
import "./scalable-house-plan-entities";
import { cleanupDragControllers } from "../components/element-renderer-shp";
import { getReadabilityModeCssVars } from "../utils/plan-styles";
import {
    computeElectricity,
    computeHighlight,
    formatPower,
    getAreaPower,
    getElectricityViewOptions,
    getHousePower,
    type DeviceSelection,
    type ElectricityModel,
    type PlanHighlight,
    type PlanTarget,
    type PowerTotal,
} from "../utils/electricity";
import { HELMAN_ENTITY_DETAIL_TAG, loadHelmanAreas, loadHelmanElectricity, loadHelmanEntityIds, type ElectricityTree } from "../utils/helman";
import { watchHassRestart } from "../utils/restart-reload";
import { getLocalizeFunction, localizeCount } from "../localize";
import "../components/door-window-detail-shp";
import "../components/electricity-shared-shp";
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

    private config?: ScalableHousePlanConfig;

    // Entities with a Helman device detail: their more-info opens that detail instead (read once per page load)
    private _helmanEntityIds: ReadonlySet<string> = new Set();

    private _electricityOptions = getElectricityViewOptions();
    private _electricity?: ElectricityModel;  // Computed only while the electricity view is open
    private _highlight?: PlanHighlight;  // What `_highlighted` powers
    private _returnTimer?: number;  // Back to the normal plan; runs only in the electricity view

    // Set by HA on cards shown in the card-editor dialog
    @property({ type: Boolean }) public preview = false;

    @state() private _selectedRoomIndex: number | null = null;
    @state() private _currentView: 'overview' | 'detail' | 'entities' = 'overview';
    @state() private _editorMode = false;
    @state() private _selectedElementKey: string | null = null;
    @state() private _selectedBoundaryPointIndex: number | null = null;
    @state() private _hass?: HomeAssistant;
    @state() private _helmanEntityId?: string;  // Entity whose Helman device detail is open
    @state() private _doorWindowDetail?: { entityId: string; controlEntityId?: string };  // Door/window whose popup is open
    @state() private _electricityTree?: ElectricityTree;  // Missing without Helman: no switch and no view
    @state() private _electricityView = false;
    @state() private _sharedPowerOpen = false;  // The list of devices shared between rooms
    @state() private _openedThroughBox = false;  // The room was opened from a distribution box: a dashboard room shows its electricity too
    @state() private _selection?: DeviceSelection;  // Device selected in the room's electricity view
    @state() private _highlighted?: PlanTarget;  // Breaker or box whose rooms are marked on the plan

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
            
            /* Above the plan; the switch stays in the corner when the shared power wraps to another line */
            .electricity-bar {
                position: absolute;
                display: flex;
                flex-wrap: wrap;
                align-items: center;
                justify-content: flex-end;
                gap: 8px;
                pointer-events: none;
            }

            .electricity-bar.top {
                flex-wrap: wrap-reverse;
            }

            .electricity-bar.left {
                flex-direction: row-reverse;
            }

            .electricity-bar > * {
                pointer-events: auto;
            }

            .shared-power {
                display: flex;
                align-items: center;
                gap: 8px;
                height: 42px;
                padding: 0 14px;
                border: none;
                border-radius: 999px;
                background: rgba(20, 20, 20, 0.85);
                color: #e1e1e1;
                font: inherit;
                font-size: 15px;
                white-space: nowrap;
                cursor: pointer;
                --mdc-icon-size: 18px;
            }

            .shared-power ha-icon {
                display: flex;
                color: #ffc107;
            }

            /* Clear of the switch, which is in one of the corners */
            .plan-highlight {
                position: absolute;
                left: 50%;
                transform: translateX(-50%);
                display: flex;
                align-items: center;
                gap: 10px;
                width: max-content;
                max-width: calc(100% - 24px);
                box-sizing: border-box;
                padding: 8px 14px;
                border: 2px solid #4fc3f7;
                border-radius: 20px;
                background: #0b2733;
                color: white;
                font: inherit;
                font-size: 15px;
                cursor: pointer;
                --mdc-icon-size: 18px;
            }

            .plan-highlight ha-icon {
                display: flex;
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
            loadHelmanElectricity(hass).then((tree) => this._electricityTree = tree);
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
        this.config = {
            ...config,
            rooms: config.rooms || [],
        };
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
            this._highlighted = undefined;
            this._highlight = undefined;
            return;
        }
        const isModelChanged = ['_hass', '_electricityView', '_roomEntityCache'].some((key) => changedProperties.has(key));
        if (isModelChanged) {
            this._electricity = computeElectricity(this._electricityTree!, this._hass!.states, this.config!.rooms);
        }
        if (isModelChanged || changedProperties.has('_highlighted')) {
            this._highlight = this._highlighted && computeHighlight(this._electricity!, this.config!.rooms, this._highlighted);
        }
    }

    updated(changedProperties: Map<string | number | symbol, unknown>) {
        super.updated(changedProperties);

        // Clean up drag controllers when editor mode is turned off
        if (changedProperties.has('_editorMode') && changedProperties.get('_editorMode') === true && !this._editorMode) {
            cleanupDragControllers();
        }

        if (changedProperties.has('_electricityView') || changedProperties.has('_helmanEntityId')) {
            this._restartReturnTimer();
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

        const helmanDetailHtml = this._helmanEntityId ? html`
            <helman-entity-detail
                .hass=${this._hass}
                .entityId=${this._helmanEntityId}
                @closed=${(e: Event) => { if (e.target === e.currentTarget) this._helmanEntityId = undefined; }}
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
                .onRoomClick=${(room: Room, index: number) => this._openRoomDetail(index)}
                .roomEntityCache=${this._roomEntityCache}
                .houseCache=${this._houseCache}
                .editorMode=${this._editorMode}
                .selectedElementKey=${this._selectedElementKey}
                .electricity=${this._electricity}
                .electricityLimits=${this._electricityOptions.limits}
                .electricityHighlight=${this._highlight}
            ></scalable-house-plan-overview>
        `;
        
        const room = this._currentView === 'detail' && this._selectedRoomIndex !== null
            ? this.config.rooms[this._selectedRoomIndex]
            : undefined;
        // Dashboard rooms keep their controls, unless a distribution box led here
        const showsElectricity = room && (!room.show_as_dashboard || this._openedThroughBox);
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
                        .electricity=${showsElectricity ? this._electricity : undefined}
                        .selection=${this._selection}
                        .onSelectDevice=${this._selectDevice}
                        .onOpenBoxRoom=${this._openBoxRoom}
                        .onShowOnPlan=${this._showOnPlan}
                    >${roomSwitch}</scalable-house-plan-detail>
                </div>
            </div>
        `: html``;;

        // Show room detail as overlay on top of overview
        return html`
            ${overviewHtml}
            ${this._currentView === 'overview' ? this._renderElectricityBar() : nothing}
            ${this._currentView === 'overview' && this._highlight ? this._renderHighlightLabel(this._highlight) : nothing}
            ${detailHtml}
            ${editModeBadge}
            ${doorWindowDetailHtml}
            ${helmanDetailHtml}
        `;
    }

    /** The switch on the plan and, in the electricity view, the power shared between rooms. */
    private _renderElectricityBar() {
        if (!this._electricityTree || !this._hass || this._electricityOptions.position === 'hidden') return nothing;
        const { position, offset_x, offset_y } = this._electricityOptions;
        const [vertical, horizontal] = position.split('_');
        const shared = this._electricity?.shared;
        return html`
            <div class="electricity-bar ${vertical} ${horizontal}" style="${horizontal}: ${offset_x}%; ${vertical}: ${offset_y}%">
                ${shared?.devices.length ? html`
                    <button class="shared-power" @click=${() => this._sharedPowerOpen = true}>
                        <ha-icon icon="mdi:share-variant-outline"></ha-icon>
                        ${getLocalizeFunction(this._hass)('electricity.shared')} ${formatPower(shared.total)}
                    </button>
                ` : nothing}
                ${this._renderElectricitySwitch(getHousePower(this._electricityTree, this._hass.states))}
            </div>
            ${shared && this._sharedPowerOpen ? html`
                <electricity-shared-shp
                    .hass=${this._hass}
                    .devices=${shared.devices}
                    @closed=${() => this._sharedPowerOpen = false}
                ></electricity-shared-shp>
            ` : nothing}
        `;
    }

    /** Names the way to the marked rooms, and closes it. */
    private _renderHighlightLabel({ device, boxes, rooms }: PlanHighlight) {
        const way = [...boxes.map(({ displayName }) => displayName),
            localizeCount(getLocalizeFunction(this._hass!), 'electricity.rooms', rooms.length)].join(' › ');
        const side = this._electricityOptions.position.startsWith('top') ? 'bottom' : 'top';
        return html`
            <button class="plan-highlight" style="${side}: 12px" @click=${() => this._highlighted = undefined}>
                <span>${device ? `${device.name}: ` : ''}${way}</span>
                <ha-icon icon="mdi:close"></ha-icon>
            </button>
        `;
    }

    private _renderElectricitySwitch(total: PowerTotal | undefined) {
        if (!this._electricityTree || this._electricityOptions.position === 'hidden') return nothing;
        return html`
            <electricity-switch-shp
                slot="electricity-switch"
                .hass=${this._hass}
                .active=${this._electricityView}
                .total=${total}
                .onSelect=${this._selectElectricityView}
            ></electricity-switch-shp>
        `;
    }

    private _selectElectricityView = (electricity: boolean) => {
        this._flushHass();
        this._electricityView = electricity;
        this._sharedPowerOpen = false;
    };

    private _selectDevice = (selection: DeviceSelection | undefined) => {
        this._selection = selection;
    };

    /** From one room to another through a distribution box; Back still leads to the plan. */
    private _openBoxRoom = (roomIndex: number) => {
        this._flushHass();
        this._selection = undefined;
        this._selectedRoomIndex = roomIndex;
        this._openedThroughBox = true;
        if (this._isEditMode()) {
            // Tell the editor which room is open, as a tap on the plan does
            window.dispatchEvent(new CustomEvent('scalable-house-plan-room-preview', { detail: { roomIndex, showPreview: true } }));
        } else {
            history.replaceState({ view: 'room-detail', roomIndex }, '', '');
        }
    };

    private _showOnPlan = (target: PlanTarget) => {
        this._highlighted = target;
        this._closeRoomDetail();
    };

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
        if (!this._electricityView || this._helmanEntityId || !minutes || !this.isConnected) return;
        this._returnTimer = window.setTimeout(this._returnToNormalPlan, minutes * 60_000);
    };

    private _clearReturnTimer() {
        clearTimeout(this._returnTimer);
        this._returnTimer = undefined;
    }

    private _returnToNormalPlan = () => {
        // A Home Assistant dialog open over the room has its own history entry on top of the room's
        const isRoomCovered = this._currentView !== 'overview' && !!window.history.state?.dialog;
        if (this._isBeingEdited() || isRoomCovered) {
            this._restartReturnTimer();
            return;
        }
        this._selectElectricityView(false);
        this._doorWindowDetail = undefined;
        if (this._currentView !== 'overview') {
            this._closeRoomDetail();
        }
    };

    private _openRoomDetail(roomIndex: number) {
        this._flushHass();
        const room = this.config!.rooms[roomIndex];

        // In the electricity view only the dashboard rooms, which stay as they are, open their own view
        const opensDetailView = !this._electricityView || room.show_as_dashboard;
        if (room.detail_view && opensDetailView && !this._isEditMode()) {
            this._navigateToView(room.detail_view);
            return;
        }

        this._selection = undefined;
        this._openedThroughBox = false;
        this._selectedRoomIndex = roomIndex;
        this._currentView = 'detail';
        // Only use history API when not in edit mode to avoid conflicts
        if (!this._isEditMode()) {
            history.pushState({ view: 'room-detail', roomIndex }, '', '');
        }
        this.requestUpdate();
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
        const closingRoomIndex = this._selectedRoomIndex;
        this._selectedRoomIndex = null;
        this._currentView = 'overview';
        // In edit mode: notify editor to clear _previewRoomIndex (emulate eye icon toggle off)
        if (this._isEditMode() && closingRoomIndex !== null) {
            window.dispatchEvent(new CustomEvent('scalable-house-plan-room-preview', {
                detail: { roomIndex: closingRoomIndex, showPreview: false }
            }));
        }
        // Only pop history when not in edit mode
        if (!this._isEditMode() && window.history.state?.view === 'room-detail') {
            history.back();
        } else if (!this._isEditMode() && window.history.state?.view === 'room-entities') {
            // The return from the electricity view closes the room under its entities too
            history.go(-2);
        }
        this.requestUpdate();
    }

    private _openEntitiesView() {
        this._flushHass();
        this._currentView = 'entities';
        // Only use history API when not in edit mode
        if (!this._isEditMode()) {
            history.pushState({ view: 'room-entities', roomIndex: this._selectedRoomIndex }, '', '');
        }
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
        this._helmanEntityId = undefined;
        this._doorWindowDetail = undefined;
        this._sharedPowerOpen = false;

        // Don't interfere with edit mode history handling
        if (this._isEditMode()) {
            return;
        }

        const currentState = window.history.state;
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
    };

    connectedCallback() {
        super.connectedCallback();
        const element = document.querySelector("home-assistant")?.shadowRoot?.querySelector("home-assistant-main")?.shadowRoot?.querySelector("partial-panel-resolver")?.querySelector("ha-panel-lovelace")?.shadowRoot?.querySelector("hui-root")?.shadowRoot?.querySelector("div");
        if (element)
            this.resizeObserver.observe(element);

        // Listen for browser back button
        window.addEventListener('popstate', this._handlePopState);
        window.addEventListener('pointerdown', this._restartReturnTimer, true);
        this.addEventListener('hass-more-info', this._handleMoreInfo);
        this.addEventListener('shp-door-window-detail', this._handleDoorWindowDetail);

        this._flushHass();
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
        this.removeEventListener('hass-more-info', this._handleMoreInfo);
        this.removeEventListener('shp-door-window-detail', this._handleDoorWindowDetail);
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
        this._helmanEntityId = entityId;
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
