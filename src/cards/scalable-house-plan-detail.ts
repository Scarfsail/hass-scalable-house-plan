import { LitElement, html, css } from "lit-element";
import { keyed } from "lit/directives/keyed.js";
import { customElement, property, state } from "lit/decorators.js";
import type { HomeAssistant } from "../../types/ha";
import type { Room, RoomEntityCache } from "./types";
import type { ScalableHousePlanConfig, HouseCache } from "./scalable-house-plan";
import { CreateCardElement, getCreateCardElement, getRoomName, getRoomIcon, getAreaEntities, getEntitiesNotOnDetailCount, applyScaleLimits, hasViewportChanged } from "../utils";
import { getLocalizeFunction } from "../localize";
import {
    computeRoomTree,
    getBranch,
    getIdsUnder,
    type DeviceSelection,
    type ElectricityModel,
    type PlanTarget,
    type RoomTree,
    type TreeSection,
} from "../utils/electricity";
import { getRoomBounds } from "../components/element-renderer-shp";
import "../components/electricity-panel-shp";
import "../components/electricity-room-shp";
import "../components/electricity-tree-shp";
import "../components/scalable-house-plan-room";

const HEADER_PX = 60;
const ELECTRICITY_PANEL_PX = 380;
/** Below this width of the card the electricity view's tree and picture are in two tabs. */
const NARROW_CARD_PX = 800;
const TABS_PX = 48;
/** An icon in the room's picture, and how far its label reaches beyond it, both before the icon's scale. */
const ICON_PX = 40;
const LABEL_PX = 46;
/** The rest of the height under the room's picture is for the selected device. */
const NARROW_BRANCH_RATIO = 0.4;

/**
 * Room detail SVG view component
 * Displays the selected room's shape with positioned elements on it
 * 
 * Scaling behavior:
 * - Room SVG scales to fit container (uniform scale, maintains aspect ratio)
 * - Element positions use percentages (maintain relative position regardless of room scale)
 * - Element sizes remain at original size (no scaling)
 */
@customElement("scalable-house-plan-detail")
export class ScalableHousePlanDetail extends LitElement {
    @property({ attribute: false }) public hass?: HomeAssistant;
    @property({ attribute: false }) public room?: Room;
    @property({ attribute: false }) public config?: ScalableHousePlanConfig;
    @property({ attribute: false }) public onBack?: () => void;
    @property({ attribute: false }) public onShowEntities?: () => void;
    @property({ attribute: false }) public roomEntityCache?: Map<Room, RoomEntityCache>;
    @property({ attribute: false }) public houseCache!: HouseCache;
    @property({ type: Boolean }) public editorMode = false;
    @property({ attribute: false }) public selectedElementKey?: string | null;
    @property({ attribute: false }) public selectedBoundaryPointIndex?: number | null;
    @property({ type: Number }) public roomIndex?: number;
    @property({ attribute: false }) public electricity?: ElectricityModel;  // Set when the room shows its electricity view
    @property({ attribute: false }) public selection?: DeviceSelection;  // Device selected in the electricity view
    @property({ attribute: false }) public onSelectDevice!: (selection: DeviceSelection | undefined) => void;
    @property({ attribute: false }) public onOpenBoxRoom!: (roomIndex: number) => void;
    @property({ attribute: false }) public onShowOnPlan!: (target: PlanTarget) => void;

    @state() private _createCardElement: CreateCardElement = null;
    @state() private _entitiesNotOnDetailCount: number = 0;
    @state() private _tab: 'list' | 'room' = 'list';  // Of the electricity view on a narrow card
    // Cache for element cards (key: entity_id, value: card element)
    private _elementCards: Map<string, any> = new Map();
    private previousViewport = { width: 0, height: 0 };

    // The electricity view, computed when what it depends on changes
    private _tree?: RoomTree;
    private _branch: TreeSection[] = [];
    private _markedIds: ReadonlySet<string> = new Set();

    static get styles() {
        return css`
            :host {
                display: block;
                position: relative;
                height: 100%;
                background: transparent;
            }

            .header {
                display: flex;
                align-items: center;
                padding: 8px 12px;
                background: var(--card-background-color);
                border-bottom: 1px solid var(--divider-color);
                position: sticky;
                top: 0;
            }

            .back-button {
                margin-right: 8px;
                cursor: pointer;
                color: var(--primary-text-color);
                --mdc-icon-button-size: 36px;
            }

            .room-icon {
                margin-right: 8px;
                color: var(--primary-text-color);
            }

            .room-name {
                font-size: 18px;
                font-weight: 500;
                margin: 0;
                color: var(--primary-text-color);
            }

            :host([electricity-switch]) .room-name {
                min-width: 0;
                overflow: hidden;
                text-overflow: ellipsis;
                white-space: nowrap;
            }

            .entity-badge {
                display: flex;
                align-items: center;
                justify-content: center;
                min-width: 32px;
                height: 32px;
                padding: 0 8px;
                border-radius: 16px;
                background: var(--primary-color);
                color: white;
                font-size: 14px;
                font-weight: 600;
                cursor: pointer;
                margin-left: 12px;
                transition: background-color 0.2s, transform 0.1s;
            }

            .entity-badge.empty {
                background: var(--disabled-text-color);
            }

            .entity-badge:hover {
                transform: scale(1.05);
            }

            .entity-badge:active {
                transform: scale(0.95);
            }

            .content {
                height: calc(100% - 60px);
                position: relative;
                overflow: hidden;
                display: flex;
                align-items: center;
                justify-content: center;
            }

            .clickable-background {
                position: absolute;
                top: 0;
                left: 0;
                width: 100%;
                height: 100%;
                cursor: pointer;
            }

            /* The electricity view: the picture beside the tree, or one of them under the tabs */
            .electricity {
                flex-direction: row;
                align-items: stretch;
            }

            .electricity.narrow {
                flex-direction: column;
            }

            .picture {
                position: relative;
                flex: 1;
                min-width: 0;
                min-height: 0;
                display: flex;
                align-items: center;
                justify-content: center;
                overflow: hidden;
            }

            .electricity electricity-panel-shp {
                width: ${ELECTRICITY_PANEL_PX}px;
                flex-shrink: 0;
                border-left: 1px solid var(--divider-color);
            }

            .narrow electricity-panel-shp {
                width: 100%;
                flex: 1;
                min-height: 0;
                border-left: none;
            }

            .electricity .hidden {
                display: none;
            }

            .tabs {
                display: flex;
                flex-shrink: 0;
                height: ${TABS_PX}px;
                background: var(--card-background-color);
            }

            .tabs button {
                flex: 1;
                border: none;
                border-bottom: 3px solid var(--divider-color);
                background: none;
                color: var(--secondary-text-color);
                font: inherit;
                font-weight: 500;
                cursor: pointer;
            }

            .tabs button[aria-selected="true"] {
                border-bottom-color: #ffc107;
                color: var(--primary-text-color);
            }

            .branch {
                box-sizing: border-box;
                height: ${NARROW_BRANCH_RATIO * 100}%;
                flex-shrink: 0;
                overflow-y: auto;
                padding: 8px 12px;
                background: var(--card-background-color);
                color: var(--primary-text-color);
            }

            .hint {
                color: var(--secondary-text-color);
                text-align: center;
            }

            /* On a phone the electricity switch leaves little room for the name */
            @media (max-width: 480px) {
                :host([electricity-switch]) .header {
                    padding: 8px;
                }

                :host([electricity-switch]) .back-button {
                    margin-right: 4px;
                }

                :host([electricity-switch]) .entity-badge {
                    margin: 0 6px;
                }

                :host([electricity-switch]) .room-icon {
                    display: none;
                }
            }
        `;
    }

    async connectedCallback() {
        super.connectedCallback();
        this._createCardElement = await getCreateCardElement();
    }

    willUpdate(changedProperties: Map<string | number | symbol, unknown>) {
        super.willUpdate(changedProperties);
        // Detect viewport changes and schedule a follow-up render if dimensions changed.
        // Must be in willUpdate (not render) to avoid scheduling new renders mid-render.
        if (hasViewportChanged(this.previousViewport)) {
            this.requestUpdate();
        }

        if (changedProperties.has('room') || !this.electricity) {
            this._tab = 'list';
        }
        if (['electricity', 'room', 'selection'].some((key) => changedProperties.has(key))) {
            this._updateElectricity(changedProperties.has('electricity') || changedProperties.has('room'));
        }
    }

    updated(changedProperties: Map<string, any>) {
        super.updated(changedProperties);

        // Clear element cache when room changes
        if (changedProperties.has('room')) {
            this._elementCards.clear();
        }
        if (changedProperties.has('room') || changedProperties.has('roomEntityCache')) {
            this._calculateEntitiesNotOnDetail();
        }
    }

    private _calculateEntitiesNotOnDetail() {
        if (!this.room || !this.hass) {
            this._entitiesNotOnDetailCount = 0;
            return;
        }

        // Use cached area entity IDs from parent (avoid live scan)
        const areaEntityIds = this.roomEntityCache?.get(this.room)?.areaEntityIds
            ?? (this.room.area ? getAreaEntities(this.hass, this.room.area) : []);
        
        // Use shared utility function to get count
        this._entitiesNotOnDetailCount = getEntitiesNotOnDetailCount(this.hass, this.room, areaEntityIds);
    }

    render() {
        if (!this.room || !this.hass || !this.config) {
            return html`<div>Loading...</div>`;
        }

        return html`
            <div class="header">
                <ha-icon-button
                    class="back-button"
                    .label=${"Back"}
                    @click=${this._handleBack}
                >
                    <ha-icon icon="mdi:arrow-left"></ha-icon>
                </ha-icon-button>
                <ha-icon class="room-icon" icon=${getRoomIcon(this.hass, this.room)}></ha-icon>
                <h1 class="room-name">${getRoomName(this.hass, this.room)}</h1>
                <div class="entity-badge ${this._entitiesNotOnDetailCount === 0 ? 'empty' : ''}" @click=${this._handleShowEntities}>
                    ${this._entitiesNotOnDetailCount}
                </div>
                <div style="flex: 1;"></div>
                <slot name="electricity-switch"></slot>
            </div>

            ${this.electricity && this._tree ? this._renderElectricity(this.electricity, this._tree) : html`
                <div class="content">
                    <div class="clickable-background" @click=${this._handleBack}></div>
                    ${this._renderRoomDetail()}
                </div>
            `}
        `;
    }

    private _updateElectricity(isTreeChanged: boolean) {
        if (!this.electricity || !this.room || !this.hass) {
            this._tree = undefined;
            return;
        }
        if (isTreeChanged || !this._tree) {
            this._tree = computeRoomTree(this.electricity, this.hass, this.room, this.config?.element_defaults);
        }
        const deviceId = this.selection?.deviceId;
        this._markedIds = deviceId === undefined ? new Set() : getIdsUnder(this.electricity, deviceId);
        this._branch = deviceId === undefined ? [] : [getBranch(this.electricity, this._tree, deviceId)];
    }

    private _renderElectricity(electricity: ElectricityModel, tree: RoomTree) {
        const localize = getLocalizeFunction(this.hass!);
        const { width, height } = this.getBoundingClientRect();
        const isNarrow = width < NARROW_CARD_PX;
        const showsRoom = !isNarrow || this._tab === 'room';
        const contentHeight = height - HEADER_PX;
        const [pictureWidth, pictureHeight] = isNarrow
            ? [width, contentHeight * (1 - NARROW_BRANCH_RATIO) - TABS_PX]
            : [width - ELECTRICITY_PANEL_PX, contentHeight];
        const scale = this._getPictureScale(pictureWidth, pictureHeight);
        // A new room starts folded and at the top
        return html`
            <div class="content electricity ${isNarrow ? 'narrow' : ''}">
                ${isNarrow ? html`
                    <div class="tabs" role="tablist">
                        ${(['list', 'room'] as const).map((tab) => html`
                            <button role="tab" class="tab-${tab}" aria-selected=${this._tab === tab} @click=${() => this._tab = tab}>
                                ${localize(`electricity.tab_${tab}`)}
                            </button>
                        `)}
                    </div>
                ` : ''}
                ${showsRoom ? html`
                    <div class="picture">
                        <div class="clickable-background" @click=${this._handleBack}></div>
                        <electricity-room-shp
                            .hass=${this.hass!}
                            .room=${this.room!}
                            .config=${this.config!}
                            .scale=${scale}
                            .placed=${tree.placed}
                            .markedIds=${this._markedIds}
                            .onSelect=${this._handleSelectInRoom}
                        ></electricity-room-shp>
                    </div>
                ` : ''}
                ${keyed(this.room, html`
                    <electricity-panel-shp
                        class=${isNarrow && showsRoom ? 'hidden' : ''}
                        .hass=${this.hass!}
                        .electricity=${electricity}
                        .tree=${tree}
                        .roomIndex=${this.roomIndex!}
                        .selection=${this.selection}
                        .onSelect=${this.onSelectDevice}
                        .onOpenRoom=${this.onOpenBoxRoom}
                        .onShowOnPlan=${this.onShowOnPlan}
                        .onShowInRoom=${isNarrow ? this._showInRoom : undefined}
                    ></electricity-panel-shp>
                `)}
                ${isNarrow && showsRoom ? html`
                    <div class="branch">
                        ${this.selection ? html`
                            <electricity-tree-shp
                                .hass=${this.hass!}
                                .electricity=${electricity}
                                .sections=${this._branch}
                                .roomIndex=${this.roomIndex!}
                                .selection=${this.selection}
                                .onSelect=${this.onSelectDevice}
                                .onOpenRoom=${this.onOpenBoxRoom}
                                .onShowOnPlan=${this.onShowOnPlan}
                                .onShowInList=${this._showInList}
                            ></electricity-tree-shp>
                        ` : html`<p class="hint">${localize('electricity.select_hint')}</p>`}
                    </div>
                ` : ''}
            </div>
        `;
    }

    private _handleSelectInRoom = (deviceId: string) => this.onSelectDevice({ deviceId });

    private _showInRoom = () => this._tab = 'room';

    private _showInList = () => {
        this._tab = 'list';
        // Selected again, so that the list scrolls to it
        this.onSelectDevice({ ...this.selection! });
    };

    private _renderRoomDetail() {
        if (!this.room || !this.config) {
            return html``;
        }

        const clientRect = this.getBoundingClientRect();
        const scale = this._getRoomScale(clientRect.width, clientRect.height - HEADER_PX);

        return html`
            <scalable-house-plan-room
                .mode=${'detail'}
                .room=${this.room}
                .hass=${this.hass!}
                .config=${this.config}
                .scale=${scale}
                .createCardElement=${this._createCardElement}
                .elementCards=${this._elementCards}
                .cachedEntityIds=${this.roomEntityCache?.get(this.room)}
                .houseCache=${this.houseCache}
                .editorMode=${this.editorMode}
                .selectedElementKey=${this.selectedElementKey}
                .selectedBoundaryPointIndex=${this.selectedBoundaryPointIndex}
                .roomIndex=${this.roomIndex}
                .viewId=${'detail-dialog'}
            ></scalable-house-plan-room>
        `;
    }

    /** The scale that fits the room into a space with the labels of the icons at its edges */
    private _getPictureScale(width: number, height: number): number {
        const scaleRatio = this.config!.element_detail_scale_ratio ?? 0.25;
        const fit = (overhangPx: number) => {
            // Icons have the scale 1 + (scale - 1) * scaleRatio: a part of their space grows with the room, the rest is fixed
            const reserved = 2 * (LABEL_PX + overhangPx);
            const fixed = reserved * (1 - scaleRatio);
            return this._getRoomScale(width - fixed, height - fixed, reserved * scaleRatio - 2 * overhangPx);
        };
        const scale = fit(0);
        // Below 1 an icon shrinks less than the room, so that it reaches over the edge too.
        // In a low card at least half of the space is for the room.
        return Math.max(scale < 1 ? fit(ICON_PX) : scale, this._getRoomScale(width / 2, height / 2));
    }

    /** Calculate the uniform scale (maintain aspect ratio) that fits the room, with some space around it, into a space */
    private _getRoomScale(fitIntoWidth: number, fitIntoHeight: number, around = 0): number {
        const roomBounds = getRoomBounds(this.room!);
        return applyScaleLimits(
            Math.min(fitIntoWidth / (roomBounds.width + around), fitIntoHeight / (roomBounds.height + around)),
            this.config!.min_scale,
            this.config!.max_scale
        ) as number;
    }

    private _handleBack() {
        if (this.onBack) {
            this.onBack();
        }
    }

    private _handleShowEntities() {
        if (this.onShowEntities) {
            this.onShowEntities();
        }
    }
}
