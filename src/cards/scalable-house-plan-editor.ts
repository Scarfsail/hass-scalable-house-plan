import { LitElement, html, css } from "lit-element";
import { customElement, property, state, query } from "lit/decorators.js";
import type { HomeAssistant, LovelaceCardEditor } from "../../types/ha";
import type { ElectricityViewConfig, Room, EntityConfig, PositionScalingMode } from "./types";
import type { ScalableHousePlanConfig } from "./scalable-house-plan";
import { sharedStyles } from "./editor-components/shared-styles";
import { loadHaEntityPicker } from "../utils/load-ha-elements";
import { LIMIT_COLORS, getElectricityViewOptions, parseSwitchOffset } from "../utils/electricity";
import { loadHelmanAreas } from "../utils/helman";
import { generateElementKey } from "../components/element-renderer-shp";
import { getLocalizeFunction, type LocalizeFunction } from "../localize";
import "./editor-components/editor-rooms-shp";

@customElement("scalable-house-plan-editor")
export class ScalableHousePlanEditor extends LitElement implements LovelaceCardEditor {
    @property({ attribute: false }) public hass!: HomeAssistant;
    @state() private _config!: ScalableHousePlanConfig;
    @state() private _expandedSections: Set<string> = new Set(['rooms']);
    @state() private _previewRoomIndex: number | null = null;
    @state() private _editorMode = true;
    @state() private _selectedElementKey: string | null = null;
    @state() private _selectedBoundaryPointIndex: number | null = null;
    @query('editor-rooms-shp') private _roomsEditor?: any;
    private _localize?: LocalizeFunction;

    // Lazy-load localize function and cache it
    private get localize(): LocalizeFunction {
        if (!this._localize) {
            this._localize = getLocalizeFunction(this.hass);
        }
        return this._localize;
    }

    async connectedCallback() {
        super.connectedCallback();
        // Load ha-entity-picker once for all element editors
        await loadHaEntityPicker();
        // Listen for element selection events from card preview (via window)
        // HA editor and preview are in separate DOM contexts, so use window events
        window.addEventListener('scalable-house-plan-element-selected', this._handleElementSelection as EventListener);
        // Phase 2: Listen for element moved events from card preview
        window.addEventListener('scalable-house-plan-element-moved', this._handleElementMoved as EventListener);
        // Phase 3: Listen for element focus events from editor panel
        window.addEventListener('scalable-house-plan-element-focused', this._handleElementFocus as EventListener);
        // Listen for room preview events from card preview (room click / back button)
        window.addEventListener('scalable-house-plan-room-preview', this._handleRoomPreviewFromCard as EventListener);
        // Listen for boundary point events from boundary handles
        window.addEventListener('scalable-house-plan-boundary-point-changed', this._handleBoundaryPointChanged as EventListener);
        window.addEventListener('scalable-house-plan-boundary-point-deleted', this._handleBoundaryPointDeleted as EventListener);
        window.addEventListener('scalable-house-plan-boundary-point-selected', this._handleBoundaryPointSelected as EventListener);
        // Keyboard arrow controls for nudging selected elements
        document.addEventListener('keydown', this._handleKeyboardArrow);
    }

    disconnectedCallback() {
        super.disconnectedCallback();
        // Clean up event listener
        window.removeEventListener('scalable-house-plan-element-selected', this._handleElementSelection as EventListener);
        // Phase 2: Clean up element moved listener
        window.removeEventListener('scalable-house-plan-element-moved', this._handleElementMoved as EventListener);
        // Phase 3: Clean up element focus listener
        window.removeEventListener('scalable-house-plan-element-focused', this._handleElementFocus as EventListener);
        // Clean up room preview listener
        window.removeEventListener('scalable-house-plan-room-preview', this._handleRoomPreviewFromCard as EventListener);
        // Clean up boundary point listeners
        window.removeEventListener('scalable-house-plan-boundary-point-changed', this._handleBoundaryPointChanged as EventListener);
        window.removeEventListener('scalable-house-plan-boundary-point-deleted', this._handleBoundaryPointDeleted as EventListener);
        window.removeEventListener('scalable-house-plan-boundary-point-selected', this._handleBoundaryPointSelected as EventListener);
        // Clean up keyboard listener
        document.removeEventListener('keydown', this._handleKeyboardArrow);
    }

    willUpdate(changedProperties: Map<string | number | symbol, unknown>) {
        super.willUpdate(changedProperties);
        // First hass: load Helman's areas for the entity pickers
        if (changedProperties.has('hass') && !changedProperties.get('hass')) {
            loadHelmanAreas(this.hass);
        }
    }

    static styles = [
        sharedStyles,
        css`
            .basic-config {
                display: grid;
                grid-template-columns: 1fr 1fr;
                gap: 16px;
            }

            .basic-config ha-input {
                width: 100%;
            }

            .basic-config ha-select {
                width: 100%;
            }

            .electricity-view {
                display: flex;
                flex-direction: column;
                gap: 16px;
            }

            .electricity-view .secondary {
                color: var(--secondary-text-color);
            }

            .limits {
                display: flex;
                flex-wrap: wrap;
                gap: 16px;
            }

            .limits .color-field-wrapper {
                flex: 1;
                min-width: 130px;
            }

            .limits ha-selector {
                flex: 1;
            }
        `
    ];

    public setConfig(config: ScalableHousePlanConfig): void {
        this._config = { 
            ...config,
            rooms: config.rooms || []
        };
    }

    protected render() {
        if (!this._config) {
            return html`<div>${this.localize('editor.loading')}</div>`;
        }

        return html`
            <div class="card-config">
                <!-- Editor Mode Toggle Header -->
                <div style="display: flex; align-items: center; justify-content: space-between; padding: 12px 0; margin-bottom: 8px;">
                    <div style="display: flex; align-items: center; gap: 8px;">
                        <ha-icon icon="mdi:home-floor-plan" style="--mdc-icon-size: 20px; color: var(--primary-color);"></ha-icon>
                        <span style="font-size: 18px; font-weight: 600; color: var(--primary-text-color);">
                            ${this.localize('editor.house_plan_editor')}
                        </span>
                    </div>
                    <div style="display: flex; border-radius: 16px; overflow: hidden; border: 1px solid var(--divider-color);">
                        <button
                            class="icon-button ${!this._editorMode ? 'toggled' : ''}"
                            @click=${() => this._setEditorMode(false)}
                            title="${this.localize('editor.preview')}"
                            style="display: flex; align-items: center; gap: 6px; padding: 8px 12px; border-radius: 0; border: none; ${!this._editorMode ? 'background: var(--primary-color); color: white;' : 'background: transparent; color: var(--primary-text-color);'}"
                        >
                            <ha-icon icon="mdi:eye"></ha-icon>
                            <span style="font-size: 14px; font-weight: 500;">${this.localize('editor.preview')}</span>
                        </button>
                        <button
                            class="icon-button ${this._editorMode ? 'toggled' : ''}"
                            @click=${() => this._setEditorMode(true)}
                            title="${this.localize('editor.editor')}"
                            style="display: flex; align-items: center; gap: 6px; padding: 8px 12px; border-radius: 0; border: none; ${this._editorMode ? 'background: var(--primary-color); color: white;' : 'background: transparent; color: var(--primary-text-color);'}"
                        >
                            <ha-icon icon="mdi:pencil"></ha-icon>
                            <span style="font-size: 14px; font-weight: 500;">${this.localize('editor.editor')}</span>
                        </button>
                    </div>
                </div>

                <!-- Basic Configuration Section -->
                <div class="config-section collapsible-section">
                    <div class="section-header ${this._expandedSections.has('basic') ? 'expanded' : ''}" @click=${() => this._toggleSection('basic')}>
                        <div class="section-title">
                            <ha-icon 
                                icon="mdi:chevron-right" 
                                class="expand-icon ${this._expandedSections.has('basic') ? 'expanded' : ''}"
                            ></ha-icon>
                            <ha-icon icon="mdi:cog"></ha-icon>
                            ${this.localize('editor.basic_configuration')}
                        </div>
                    </div>
                    <div class="section-content ${this._expandedSections.has('basic') ? 'expanded' : ''}">
                        <div class="basic-config">
                        <ha-select
                            label="${this.localize('editor.readability_mode')}"
                            .value=${this._config.readability_mode ?? 'bright-image'}
                            .options=${[
                                {
                                    value: 'bright-image',
                                    label: this.localize('editor.readability_mode_bright_image')
                                },
                                {
                                    value: 'dark-image',
                                    label: this.localize('editor.readability_mode_dark_image')
                                }
                            ]}
                            @selected=${this._readabilityModeChanged}
                            @closed=${(e: Event) => e.stopPropagation()}
                        ></ha-select>
                        <ha-input
                            label="${this.localize('editor.image_url')}"
                            .value=${this._config.image || ""}
                            @input=${this._imageChanged}
                            placeholder="${this.localize('editor.image_url_placeholder')}"
                        ></ha-input>
                        <ha-input
                            label="${this.localize('editor.image_width')}"
                            type="number"
                            .value=${this._config.image_width || 1360}
                            @input=${this._imageWidthChanged}
                        ></ha-input>
                        <ha-input
                            label="${this.localize('editor.image_height')}"
                            type="number"
                            .value=${this._config.image_height || 849}
                            @input=${this._imageHeightChanged}
                        ></ha-input>
                        <ha-input
                            label="${this.localize('editor.min_scale')}"
                            type="number"
                            step="0.1"
                            .value=${this._config.min_scale || 0.5}
                            @input=${this._minScaleChanged}
                        ></ha-input>
                        <ha-input
                            label="${this.localize('editor.max_scale')}"
                            type="number"
                            step="0.1"
                            .value=${this._config.max_scale || 3}
                            @input=${this._maxScaleChanged}
                        ></ha-input>
                        <ha-input
                            label="${this.localize('editor.element_detail_scale_ratio')}"
                            type="number"
                            step="0.05"
                            min="0"
                            max="1"
                            .value=${this._config.element_detail_scale_ratio ?? 0.1}
                            @input=${this._elementDetailScaleRatioChanged}
                            helper-text="${this.localize('editor.element_detail_scale_ratio_helper')}"
                        ></ha-input>
                        <ha-formfield label="${this.localize('editor.show_room_backgrounds')}">
                            <ha-switch
                                .checked=${this._config.show_room_backgrounds || false}
                                @change=${this._showRoomBackgroundsChanged}
                            ></ha-switch>
                        </ha-formfield>
                        <ha-formfield label="${this.localize('editor.realtime_updates')}">
                            <ha-switch
                                .checked=${this._config.realtime_updates || false}
                                @change=${this._realtimeUpdatesChanged}
                            ></ha-switch>
                        </ha-formfield>
                        </div>
                    </div>
                </div>

                <!-- Dynamic Room Colors Section -->
                <div class="config-section collapsible-section">
                    <div class="section-header ${this._expandedSections.has('dynamicColors') ? 'expanded' : ''}" @click=${() => this._toggleSection('dynamicColors')}>
                        <div class="section-title">
                            <ha-icon 
                                icon="mdi:chevron-right" 
                                class="expand-icon ${this._expandedSections.has('dynamicColors') ? 'expanded' : ''}"
                            ></ha-icon>
                            <ha-icon icon="mdi:palette"></ha-icon>
                            ${this.localize('editor.dynamic_room_colors')}
                        </div>
                    </div>
                    <div class="section-content ${this._expandedSections.has('dynamicColors') ? 'expanded' : ''}">
                        <div class="basic-config">
                            ${this._renderColorField(
                                this.localize('editor.ambient_lights_color'),
                                this._config.dynamic_colors?.ambient_lights || 'rgba(220, 180, 255, 0.20)',
                                'rgba(220, 180, 255, 0.20)',
                                this._ambientLightsColorChanged
                            )}
                            ${this._renderColorField(
                                this.localize('editor.lights_color'),
                                this._config.dynamic_colors?.lights || 'rgba(255, 245, 170, 0.20)',
                                'rgba(255, 245, 170, 0.20)',
                                this._lightsColorChanged
                            )}
                            ${this._renderColorField(
                                this.localize('editor.motion_occupancy_color'),
                                this._config.dynamic_colors?.motion_occupancy || 'rgba(135, 206, 250, 0.20)',
                                'rgba(135, 206, 250, 0.20)',
                                this._motionOccupancyColorChanged
                            )}
                            ${this._renderColorField(
                                this.localize('editor.default_color'),
                                this._config.dynamic_colors?.default || 'rgba(100, 100, 100, 0.20)',
                                'rgba(100, 100, 100, 0.20)',
                                this._defaultColorChanged
                            )}
                            <ha-input
                                label="${this.localize('editor.motion_delay_seconds')}"
                                type="number"
                                min="0"
                                step="1"
                                .value=${this._config.dynamic_colors?.motion_delay_seconds ?? 60}
                                @input=${this._motionDelaySecondsChanged}
                            ></ha-input>
                            <ha-formfield label="${this.localize('editor.show_idle_overlay')}">
                                <ha-switch
                                    .checked=${this._config.dynamic_colors?.show_idle_overlay ?? false}
                                    @change=${this._showIdleOverlayChanged}
                                ></ha-switch>
                            </ha-formfield>
                            <ha-formfield label="${this.localize('editor.show_border')}">
                                <ha-switch
                                    .checked=${this._config.dynamic_colors?.show_border ?? false}
                                    @change=${this._showBorderChanged}
                                ></ha-switch>
                            </ha-formfield>
                        </div>
                    </div>
                </div>

                <!-- Electricity View Section -->
                <div class="config-section collapsible-section">
                    <div class="section-header ${this._expandedSections.has('electricityView') ? 'expanded' : ''}" @click=${() => this._toggleSection('electricityView')}>
                        <div class="section-title">
                            <ha-icon 
                                icon="mdi:chevron-right" 
                                class="expand-icon ${this._expandedSections.has('electricityView') ? 'expanded' : ''}"
                            ></ha-icon>
                            <ha-icon icon="mdi:flash"></ha-icon>
                            ${this.localize('editor.electricity_view')}
                        </div>
                    </div>
                    <div class="section-content ${this._expandedSections.has('electricityView') ? 'expanded' : ''}">
                        ${this._renderElectricityView()}
                    </div>
                </div>

                <!-- Rooms Section -->
                <div class="config-section collapsible-section">
                    <div class="section-header ${this._expandedSections.has('rooms') ? 'expanded' : ''}" @click=${() => this._toggleSection('rooms')}>
                        <div class="section-title">
                            <ha-icon 
                                icon="mdi:chevron-right" 
                                class="expand-icon ${this._expandedSections.has('rooms') ? 'expanded' : ''}"
                            ></ha-icon>
                            <ha-icon icon="mdi:floor-plan"></ha-icon>
                            ${this.localize('editor.rooms_count').replace('{count}', (this._config.rooms?.length || 0).toString())}
                        </div>
                        <button
                            class="add-button"
                            @click=${(e: Event) => { e.stopPropagation(); this._addRoom(); }}
                        >
                            <ha-icon icon="mdi:plus"></ha-icon>
                            ${this.localize('editor.add_room')}
                        </button>
                    </div>
                    <div class="section-content ${this._expandedSections.has('rooms') ? 'expanded' : ''}">
                                <editor-rooms-shp
                            .hass=${this.hass}
                            .rooms=${this._config.rooms || []}
                            .selectedElementKey=${this._selectedElementKey}
                            @room-add=${this._addRoom}
                            @room-update=${this._updateRoom}
                            @room-remove=${this._removeRoom}
                            @rooms-reorder=${this._reorderRooms}
                            @room-preview-detail=${this._handlePreviewDetail}
                        ></editor-rooms-shp>
                    </div>
                </div>
            </div>
        `;
    }

    // Section toggle handler
    private _toggleSection(section: string): void {
        if (this._expandedSections.has(section)) {
            this._expandedSections.delete(section);
        } else {
            this._expandedSections.add(section);
        }
        this.requestUpdate();
    }

    // Editor mode setter handler
    private _setEditorMode(mode: boolean): void {
        this._editorMode = mode;

        // Clear selection when switching to Preview mode
        if (!this._editorMode) {
            this._selectedElementKey = null;
            this._selectedBoundaryPointIndex = null;
        }

        // Update preview with new mode state
        this._configChanged();
    }

    // Handle element selection from preview
    private _handleElementSelection = (ev: CustomEvent): void => {
        const { uniqueKey, roomIndex, parentGroupKey } = ev.detail;
        this._selectedElementKey = uniqueKey;
        // Mutual exclusion: clear boundary point selection
        this._selectedBoundaryPointIndex = null;

        // Auto-expand element in editor (Phase 4)
        if (this._editorMode && roomIndex !== undefined && uniqueKey) {
            this.updateComplete.then(() => {
                this._roomsEditor?.expandElementAtPath(roomIndex, uniqueKey, parentGroupKey);
            });
        }

        // Update preview with new selection
        this._configChanged();
    }

    // Phase 3: Handle element focus from editor panel
    private _handleElementFocus = (ev: CustomEvent): void => {
        // Only update selection when in editor mode
        if (!this._editorMode) return;

        const { uniqueKey } = ev.detail;
        this._selectedElementKey = uniqueKey;
        // Mutual exclusion: clear boundary point selection
        this._selectedBoundaryPointIndex = null;
        this._configChanged();
    }

    // Handle keyboard arrow keys to nudge selected element by 1 unit
    private _handleKeyboardArrow = (ev: KeyboardEvent): void => {
        // Only handle arrow keys when:
        // - Editor mode is active
        // - An element is selected
        // - A room is in preview (detail view)
        // - Not typing in an input field
        // - Not handling boundary point selection (boundary handles component owns that)
        if (!this._editorMode || !this._selectedElementKey || this._previewRoomIndex === null) return;
        if (this._selectedBoundaryPointIndex !== null) return;
        
        // Don't interfere with typing in input fields
        const target = ev.target as HTMLElement;
        if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable) return;

        // Check for arrow keys
        const arrowKeys: Record<string, { axis: 'x' | 'y', delta: number }> = {
            'ArrowLeft': { axis: 'x', delta: -1 },
            'ArrowRight': { axis: 'x', delta: 1 },
            'ArrowUp': { axis: 'y', delta: -1 },
            'ArrowDown': { axis: 'y', delta: 1 }
        };

        const movement = arrowKeys[ev.key];
        if (!movement) return;

        // Prevent default scrolling behavior
        ev.preventDefault();

        // Find the selected element in config
        const roomIndex = this._previewRoomIndex;
        const rooms = [...(this._config.rooms || [])];
        if (roomIndex < 0 || roomIndex >= rooms.length) return;
        const room = { ...rooms[roomIndex] };

        // Find entity in room or group
        let entityIndex = -1;
        let targetEntityConfig: EntityConfig | null = null;
        let isGroupChild = false;
        let parentGroupIndex = -1;
        let parentGroupKey: string | undefined;

        // Try to find as root-level entity first
        entityIndex = this._findEntityIndex(room.entities, this._selectedElementKey, roomIndex);
        if (entityIndex >= 0) {
            targetEntityConfig = room.entities[entityIndex];
        } else {
            // Search within groups
            for (let i = 0; i < room.entities.length; i++) {
                const entity = room.entities[i];
                if (typeof entity !== 'string' && entity.plan?.element?.type === 'custom:group-shp') {
                    const children = (entity.plan.element as any).children || [];
                    const childIndex = this._findEntityIndex(children, this._selectedElementKey, roomIndex);
                    if (childIndex >= 0) {
                        entityIndex = childIndex;
                        targetEntityConfig = children[childIndex];
                        isGroupChild = true;
                        parentGroupIndex = i;
                        parentGroupKey = generateElementKey(entity.plan.element.type, entity.plan, roomIndex, i);
                        break;
                    }
                }
            }
        }

        if (!targetEntityConfig || entityIndex < 0) return;

        // Convert string entity to object if needed
        const entityObj = typeof targetEntityConfig === 'string' 
            ? { entity: targetEntityConfig, plan: {} } 
            : { ...targetEntityConfig, plan: { ...(targetEntityConfig.plan || {}) } };

        // Update position by 1 unit based on arrow key direction
        if (movement.axis === 'x') {
            // Horizontal movement (left/right arrows)
            if (entityObj.plan?.left !== undefined) {
                const oldValue = entityObj.plan.left;
                if (typeof oldValue === 'string' && oldValue.endsWith('%')) {
                    // Percentage value: increment by 1%
                    const oldPct = parseFloat(oldValue);
                    entityObj.plan.left = `${Math.round((oldPct + movement.delta) * 10) / 10}%`;
                } else {
                    // Numeric (px) value: increment by 1
                    entityObj.plan.left = Math.round(Number(oldValue) + movement.delta);
                }
            } else if (entityObj.plan?.right !== undefined) {
                // Right anchor: moving right decreases right value (invert delta)
                const oldValue = entityObj.plan.right;
                if (typeof oldValue === 'string' && oldValue.endsWith('%')) {
                    const oldPct = parseFloat(oldValue);
                    entityObj.plan.right = `${Math.round((oldPct - movement.delta) * 10) / 10}%`;
                } else {
                    entityObj.plan.right = Math.round(Number(oldValue) - movement.delta);
                }
            }
        } else {
            // Vertical movement (up/down arrows)
            if (entityObj.plan?.top !== undefined) {
                const oldValue = entityObj.plan.top;
                if (typeof oldValue === 'string' && oldValue.endsWith('%')) {
                    // Percentage value: increment by 1%
                    const oldPct = parseFloat(oldValue);
                    entityObj.plan.top = `${Math.round((oldPct + movement.delta) * 10) / 10}%`;
                } else {
                    // Numeric (px) value: increment by 1
                    entityObj.plan.top = Math.round(Number(oldValue) + movement.delta);
                }
            } else if (entityObj.plan?.bottom !== undefined) {
                // Bottom anchor: moving down decreases bottom value (invert delta)
                const oldValue = entityObj.plan.bottom;
                if (typeof oldValue === 'string' && oldValue.endsWith('%')) {
                    const oldPct = parseFloat(oldValue);
                    entityObj.plan.bottom = `${Math.round((oldPct - movement.delta) * 10) / 10}%`;
                } else {
                    entityObj.plan.bottom = Math.round(Number(oldValue) - movement.delta);
                }
            }
        }

        // Update config
        if (isGroupChild && parentGroupIndex >= 0) {
            // Update child in group
            const parentGroupEntity = room.entities[parentGroupIndex];
            if (typeof parentGroupEntity !== 'string') {
                const parentGroup = { ...parentGroupEntity };
                const groupElement = { ...(parentGroup.plan?.element || {}) };
                const children = [...((groupElement as any).children || [])];
                children[entityIndex] = entityObj;
                parentGroup.plan = {
                    ...parentGroup.plan,
                    element: {
                        ...groupElement,
                        children
                    }
                };
                room.entities = [...room.entities];
                room.entities[parentGroupIndex] = parentGroup;
            }
        } else {
            // Update root entity
            room.entities = [...room.entities];
            room.entities[entityIndex] = entityObj;
        }

        // Update rooms array and config
        rooms[roomIndex] = room;
        this._config = {
            ...this._config,
            rooms
        };

        this._configChanged();
    }

    // Phase 2: Handle element moved from preview - update config with new position
    private _handleElementMoved = (ev: CustomEvent): void => {
        const { 
            uniqueKey, 
            roomIndex, 
            deltaXPx, 
            deltaYPx, 
            scale, 
            scaleRatio, 
            roomBoundsWidth, 
            roomBoundsHeight,
            parentGroupKey
        } = ev.detail;

        // Get room
        const rooms = [...(this._config.rooms || [])];
        if (roomIndex < 0 || roomIndex >= rooms.length) return;
        const room = { ...rooms[roomIndex] };

        // Find entity in room or group
        let entityIndex = -1;
        let targetEntityConfig: EntityConfig | null = null;
        let isGroupChild = false;
        let parentGroupIndex = -1;

        if (parentGroupKey) {
            // Element is inside a group - find parent group first
            parentGroupIndex = this._findEntityIndex(room.entities, parentGroupKey, roomIndex);

            if (parentGroupIndex >= 0) {
                const parentGroup = room.entities[parentGroupIndex];
                if (typeof parentGroup !== 'string' && parentGroup.plan?.element?.type === 'custom:group-shp') {
                    const children = (parentGroup.plan.element as any).children || [];
                    entityIndex = this._findEntityIndex(children, uniqueKey, roomIndex);
                    if (entityIndex >= 0) {
                        targetEntityConfig = children[entityIndex];
                        isGroupChild = true;
                    }
                }
            }
        } else {
            // Root-level entity
            entityIndex = this._findEntityIndex(room.entities, uniqueKey, roomIndex);
            if (entityIndex >= 0) {
                targetEntityConfig = room.entities[entityIndex];
            }
        }

        if (!targetEntityConfig || entityIndex < 0) return;

        // Convert string entity to object if needed
        const entityObj = typeof targetEntityConfig === 'string' 
            ? { entity: targetEntityConfig, plan: {} } 
            : { ...targetEntityConfig, plan: { ...(targetEntityConfig.plan || {}) } };

        // Group children use simple pixel positioning (no scaling)
        // Room elements use complex scaling calculations
        if (isGroupChild) {
            // SIMPLE PATH: Group child positions are raw pixels, no scaling
            // Just add the delta directly (or negate for right/bottom)
            
            // Update horizontal position (left or right)
            if (entityObj.plan?.left !== undefined) {
                const oldValue = entityObj.plan.left;
                if (typeof oldValue === 'string' && oldValue.endsWith('%')) {
                    // Percentage value (rare for group children but supported)
                    const oldPct = parseFloat(oldValue);
                    const containerWidthPx = roomBoundsWidth * scale;
                    const newPct = oldPct + (deltaXPx / containerWidthPx) * 100;
                    entityObj.plan.left = `${Math.round(newPct * 10) / 10}%`;
                } else {
                    // Numeric (px) value - simple addition
                    entityObj.plan.left = Math.round(Number(oldValue) + deltaXPx);
                }
            } else if (entityObj.plan?.right !== undefined) {
                const oldValue = entityObj.plan.right;
                if (typeof oldValue === 'string' && oldValue.endsWith('%')) {
                    const oldPct = parseFloat(oldValue);
                    const containerWidthPx = roomBoundsWidth * scale;
                    const newPct = oldPct - (deltaXPx / containerWidthPx) * 100;
                    entityObj.plan.right = `${Math.round(newPct * 10) / 10}%`;
                } else {
                    // Right anchor - negate delta
                    entityObj.plan.right = Math.round(Number(oldValue) - deltaXPx);
                }
            }

            // Update vertical position (top or bottom)
            if (entityObj.plan?.top !== undefined) {
                const oldValue = entityObj.plan.top;
                if (typeof oldValue === 'string' && oldValue.endsWith('%')) {
                    const oldPct = parseFloat(oldValue);
                    const containerHeightPx = roomBoundsHeight * scale;
                    const newPct = oldPct + (deltaYPx / containerHeightPx) * 100;
                    entityObj.plan.top = `${Math.round(newPct * 10) / 10}%`;
                } else {
                    // Numeric (px) value - simple addition
                    entityObj.plan.top = Math.round(Number(oldValue) + deltaYPx);
                }
            } else if (entityObj.plan?.bottom !== undefined) {
                const oldValue = entityObj.plan.bottom;
                if (typeof oldValue === 'string' && oldValue.endsWith('%')) {
                    const oldPct = parseFloat(oldValue);
                    const containerHeightPx = roomBoundsHeight * scale;
                    const newPct = oldPct - (deltaYPx / containerHeightPx) * 100;
                    entityObj.plan.bottom = `${Math.round(newPct * 10) / 10}%`;
                } else {
                    // Bottom anchor - negate delta
                    entityObj.plan.bottom = Math.round(Number(oldValue) - deltaYPx);
                }
            }
        } else {
            // COMPLEX PATH: Room elements use scaling calculations
            const getPositionScale = (mode: PositionScalingMode): number => {
                if (scaleRatio === 0) return scale;
                switch (mode) {
                    case "element": return 1 + (scale - 1) * scaleRatio;
                    case "fixed": return 1;
                    case "plan":
                    default: return scale;
                }
            };

            const horizontalScale = getPositionScale(entityObj.plan?.position_scaling_horizontal || 'plan');
            const verticalScale = getPositionScale(entityObj.plan?.position_scaling_vertical || 'plan');

            // Container dimensions in pixels
            const containerWidthPx = roomBoundsWidth * scale;
            const containerHeightPx = roomBoundsHeight * scale;

            // Update horizontal position (left or right)
            if (entityObj.plan?.left !== undefined) {
                const oldValue = entityObj.plan.left;
                if (typeof oldValue === 'string' && oldValue.endsWith('%')) {
                    // Percentage value
                    const oldPct = parseFloat(oldValue);
                    const newPct = oldPct + (deltaXPx / containerWidthPx) * 100;
                    entityObj.plan.left = `${Math.round(newPct * 10) / 10}%`;
                } else {
                    // Numeric (px) value
                    const configDelta = deltaXPx / horizontalScale;
                    entityObj.plan.left = Math.round(Number(oldValue) + configDelta);
                }
            } else if (entityObj.plan?.right !== undefined) {
                // Right anchor - negate delta (moving right decreases right value)
                const oldValue = entityObj.plan.right;
                if (typeof oldValue === 'string' && oldValue.endsWith('%')) {
                    const oldPct = parseFloat(oldValue);
                    const newPct = oldPct - (deltaXPx / containerWidthPx) * 100;
                    entityObj.plan.right = `${Math.round(newPct * 10) / 10}%`;
                } else {
                    const configDelta = -deltaXPx / horizontalScale;
                    entityObj.plan.right = Math.round(Number(oldValue) + configDelta);
                }
            }

            // Update vertical position (top or bottom)
            if (entityObj.plan?.top !== undefined) {
                const oldValue = entityObj.plan.top;
                if (typeof oldValue === 'string' && oldValue.endsWith('%')) {
                    const oldPct = parseFloat(oldValue);
                    const newPct = oldPct + (deltaYPx / containerHeightPx) * 100;
                    entityObj.plan.top = `${Math.round(newPct * 10) / 10}%`;
                } else {
                    const configDelta = deltaYPx / verticalScale;
                    entityObj.plan.top = Math.round(Number(oldValue) + configDelta);
                }
            } else if (entityObj.plan?.bottom !== undefined) {
                // Bottom anchor - negate delta
                const oldValue = entityObj.plan.bottom;
                if (typeof oldValue === 'string' && oldValue.endsWith('%')) {
                    const oldPct = parseFloat(oldValue);
                    const newPct = oldPct - (deltaYPx / containerHeightPx) * 100;
                    entityObj.plan.bottom = `${Math.round(newPct * 10) / 10}%`;
                } else {
                    const configDelta = -deltaYPx / verticalScale;
                    entityObj.plan.bottom = Math.round(Number(oldValue) + configDelta);
                }
            }
        }

        // Update config
        if (isGroupChild && parentGroupIndex >= 0) {
            // Update child in group
            const parentGroupEntity = room.entities[parentGroupIndex];
            if (typeof parentGroupEntity !== 'string') {
                const parentGroup = { ...parentGroupEntity };
                const groupElement = { ...(parentGroup.plan?.element || {}) };
                const children = [...((groupElement as any).children || [])];
                children[entityIndex] = entityObj;
                parentGroup.plan = {
                    ...parentGroup.plan,
                    element: {
                        ...groupElement,
                        children
                    }
                };
                room.entities = [...room.entities];
                room.entities[parentGroupIndex] = parentGroup;
            }
        } else {
            // Update root entity
            room.entities = [...room.entities];
            room.entities[entityIndex] = entityObj;
        }

        // Update rooms array and config
        rooms[roomIndex] = room;
        this._config = {
            ...this._config,
            rooms
        };

        this._configChanged();
    }

    /**
     * Handle boundary point move or copy from boundary handles component
     */
    private _handleBoundaryPointChanged = (ev: CustomEvent): void => {
        const { roomIndex, pointIndex, newPoint, mode } = ev.detail;

        const rooms = [...(this._config.rooms || [])];
        if (roomIndex < 0 || roomIndex >= rooms.length) return;

        const room = { ...rooms[roomIndex] };
        const boundary = [...room.boundary];

        if (pointIndex < 0 || pointIndex >= boundary.length) return;

        if (mode === 'move') {
            boundary[pointIndex] = newPoint;
        } else if (mode === 'copy') {
            // Insert new point after the dragged point
            boundary.splice(pointIndex + 1, 0, newPoint);
            // Select the newly created point for better UX
            this._selectedBoundaryPointIndex = pointIndex + 1;
        }

        room.boundary = boundary;
        rooms[roomIndex] = room;
        this._config = { ...this._config, rooms };
        this._configChanged();
    };

    /**
     * Handle boundary point selection from boundary handles component
     */
    private _handleBoundaryPointSelected = (ev: CustomEvent): void => {
        const { pointIndex } = ev.detail;
        this._selectedBoundaryPointIndex = pointIndex;
        // Mutual exclusion: clear element selection
        this._selectedElementKey = null;
        this._configChanged();
    };

    /**
     * Handle boundary point deletion from boundary handles component
     */
    private _handleBoundaryPointDeleted = (ev: CustomEvent): void => {
        const { roomIndex, pointIndex } = ev.detail;

        const rooms = [...(this._config.rooms || [])];
        if (roomIndex < 0 || roomIndex >= rooms.length) return;

        const room = { ...rooms[roomIndex] };
        const boundary = [...room.boundary];

        // Minimum 3 points for a valid polygon
        if (boundary.length <= 3) return;
        if (pointIndex < 0 || pointIndex >= boundary.length) return;

        boundary.splice(pointIndex, 1);
        room.boundary = boundary;
        rooms[roomIndex] = room;
        this._config = { ...this._config, rooms };
        this._configChanged();
    };

    // Room handlers
    private _handlePreviewDetail(ev: CustomEvent): void {
        this._applyRoomPreview(ev.detail.roomIndex, ev.detail.showPreview);
    }

    /**
     * Handle room preview events from the card preview (via window event).
     * Triggered when user clicks a room polygon in overview (open detail)
     * or clicks the back button in detail view (close detail).
     */
    private _handleRoomPreviewFromCard = (ev: CustomEvent): void => {
        const { roomIndex, showPreview } = ev.detail;
        this._applyRoomPreview(roomIndex, showPreview);

        // Sync eye icon state in the room editor component
        this.updateComplete.then(() => {
            // Guard: only sync if this still matches current preview state
            const isStillRelevant = showPreview
                ? this._previewRoomIndex === roomIndex
                : this._previewRoomIndex === null;
            if (!isStillRelevant) return;

            const roomComponents = this._roomsEditor?.shadowRoot?.querySelectorAll('editor-room-shp');
            const roomComponent = roomComponents?.[roomIndex] as any;
            if (roomComponent) {
                roomComponent._previewDetailView = showPreview;
            }
        });
    }

    /**
     * Shared logic for toggling room detail preview.
     * Used by both the eye icon (DOM event) and card preview clicks (window event).
     */
    private _applyRoomPreview(roomIndex: number, showPreview: boolean): void {
        // Clear selection when switching rooms
        if (this._previewRoomIndex !== null && roomIndex !== this._previewRoomIndex) {
            this._selectedElementKey = null;
            this._selectedBoundaryPointIndex = null;
        }

        this._previewRoomIndex = showPreview ? roomIndex : null;

        // Clear selection when hiding preview
        if (!showPreview) {
            this._selectedElementKey = null;
            this._selectedBoundaryPointIndex = null;
        }

        // Trigger config update to update the preview
        this._configChanged();
    }

    private _addRoom(): void {
        const newRoom: Room = {
            name: this.localize('editor.new_room'),
            boundary: [
                [100, 100],
                [300, 100],
                [300, 200],
                [100, 200]
            ],
            entities: []
        };

        this._config = {
            ...this._config,
            rooms: [...(this._config.rooms || []), newRoom]
        };
        
        this._configChanged();
    }

    private _updateRoom(ev: CustomEvent): void {
        const { roomIndex, room } = ev.detail;
        const rooms = [...(this._config.rooms || [])];
        rooms[roomIndex] = room;

        this._config = {
            ...this._config,
            rooms
        };

        this._configChanged();
    }

    private _removeRoom(ev: CustomEvent): void {
        const { roomIndex } = ev.detail;
        const rooms = [...(this._config.rooms || [])];
        rooms.splice(roomIndex, 1);

        this._config = {
            ...this._config,
            rooms
        };

        this._configChanged();
    }

    private _reorderRooms(ev: CustomEvent): void {
        const { rooms } = ev.detail;

        this._config = {
            ...this._config,
            rooms
        };

        this._configChanged();
    }

    // Basic config change handlers
    private _imageChanged(ev: any): void {
        this._config = { ...this._config, image: ev.target.value };
        this._configChanged();
    }

    private _imageWidthChanged(ev: any): void {
        this._config = { ...this._config, image_width: parseInt(ev.target.value) || 1360 };
        this._configChanged();
    }

    private _imageHeightChanged(ev: any): void {
        this._config = { ...this._config, image_height: parseInt(ev.target.value) || 849 };
        this._configChanged();
    }

    private _minScaleChanged(ev: any): void {
        this._config = { ...this._config, min_scale: parseFloat(ev.target.value) || 0.5 };
        this._configChanged();
    }

    private _maxScaleChanged(ev: any): void {
        this._config = { ...this._config, max_scale: parseFloat(ev.target.value) || 3 };
        this._configChanged();
    }

    private _elementDetailScaleRatioChanged(ev: any): void {
        const value = parseFloat(ev.target.value);
        if (!isNaN(value)) {
            this._config = { ...this._config, element_detail_scale_ratio: Math.max(0, Math.min(1, value)) };
            this._configChanged();
        }
    }

    private _showRoomBackgroundsChanged(ev: any): void {
        this._config = { ...this._config, show_room_backgrounds: ev.target.checked };
        this._configChanged();
    }

    private _realtimeUpdatesChanged(ev: any): void {
        this._config = { ...this._config, realtime_updates: ev.target.checked };
        this._configChanged();
    }

    private _readabilityModeChanged(ev: CustomEvent): void {
        const value = ev.detail.value as 'bright-image' | 'dark-image' | undefined;
        if (!value) return;
        this._config = { ...this._config, readability_mode: value };
        this._configChanged();
    }

    // Dynamic colors change handlers
    private _ambientLightsColorChanged(ev: any): void {
        this._config = { 
            ...this._config, 
            dynamic_colors: {
                ...this._config.dynamic_colors,
                ambient_lights: ev.target.value
            }
        };
        this._configChanged();
    }

    private _motionOccupancyColorChanged(ev: any): void {
        this._config = { 
            ...this._config, 
            dynamic_colors: {
                ...this._config.dynamic_colors,
                motion_occupancy: ev.target.value
            }
        };
        this._configChanged();
    }

    private _lightsColorChanged(ev: any): void {
        this._config = { 
            ...this._config, 
            dynamic_colors: {
                ...this._config.dynamic_colors,
                lights: ev.target.value
            }
        };
        this._configChanged();
    }

    private _defaultColorChanged(ev: any): void {
        this._config = { 
            ...this._config, 
            dynamic_colors: {
                ...this._config.dynamic_colors,
                default: ev.target.value
            }
        };
        this._configChanged();
    }

    private _motionDelaySecondsChanged(ev: any): void {
        const value = parseInt(ev.target.value);
        if (!isNaN(value) && value >= 0) {
            this._config = {
                ...this._config,
                dynamic_colors: {
                    ...this._config.dynamic_colors,
                    motion_delay_seconds: value
                }
            };
            this._configChanged();
        }
    }

    private _showIdleOverlayChanged(ev: Event): void {
        this._config = {
            ...this._config,
            dynamic_colors: { ...this._config.dynamic_colors, show_idle_overlay: (ev.target as any).checked }
        };
        this._configChanged();
    }

    private _showBorderChanged(ev: Event): void {
        this._config = {
            ...this._config,
            dynamic_colors: { ...this._config.dynamic_colors, show_border: (ev.target as any).checked }
        };
        this._configChanged();
    }

    private _renderElectricityView() {
        const options = getElectricityViewOptions(this._config.electricity_view);
        const positions = ['top_left', 'top_right', 'bottom_left', 'bottom_right', 'hidden'];
        // As text: the selector shows the number 0 as empty
        const offset = (option: 'offset_x' | 'offset_y') => this._renderElectricityOption(option, this.localize(`editor.electricity_${option}`),
            String(options[option]), { text: {} }, this.localize('editor.electricity_offset_helper'), parseSwitchOffset);
        return html`
            <div class="electricity-view">
                <div class="secondary">${this.localize('editor.electricity_view_helper')}</div>
                ${this._renderElectricityOption('position', this.localize('editor.electricity_position'), options.position, {
                    select: {
                        mode: 'box',
                        options: positions.map((value) => ({ value, label: this.localize(`editor.${value}`) })),
                    },
                })}
                ${offset('offset_x')}
                ${offset('offset_y')}
                ${this._renderElectricityOption('show_power', this.localize('editor.electricity_show_power'), options.show_power, { boolean: {} },
                    this.localize('editor.electricity_show_power_helper'))}
                ${this._renderElectricityOption('show_sources', this.localize('editor.electricity_show_sources'), options.show_sources, { boolean: {} },
                    this.localize('editor.electricity_show_sources_helper'))}
                ${this._renderElectricityOption('return_after', this.localize('editor.electricity_return_after'), options.return_after,
                    { number: { min: 0, max: 15, mode: 'slider', unit_of_measurement: 'min' } },
                    this.localize('editor.electricity_return_after_helper'))}
                ${this._renderElectricityOption('panel_width', this.localize('editor.electricity_panel_width'), options.panel_width,
                    { number: { min: 300, mode: 'box', unit_of_measurement: 'px' } }, this.localize('editor.electricity_panel_size_helper'))}
                ${this._renderElectricityOption('panel_height', this.localize('editor.electricity_panel_height'), options.panel_height,
                    { number: { min: 25, max: 85, mode: 'slider', unit_of_measurement: '%' } }, this.localize('editor.electricity_panel_size_helper'))}
                <div>${this.localize('editor.electricity_limits')}</div>
                <div class="limits">
                    ${['yellow', 'orange', 'red'].map((color, index) => html`
                        <div class="color-field-wrapper">
                            <div class="color-swatch" style="background-color: ${LIMIT_COLORS[index]}"></div>
                            <ha-selector
                                .hass=${this.hass}
                                .selector=${{ number: { min: 0, mode: 'box', unit_of_measurement: 'W' } }}
                                .label=${this.localize(`editor.${color}`)}
                                .required=${false}
                                .value=${options.limits[index]}
                                @value-changed=${(ev: CustomEvent) => this._electricityOptionChanged(ev, 'limits',
                                    options.limits.map((limit, i) => i === index ? ev.detail.value : limit))}
                            ></ha-selector>
                        </div>
                    `)}
                </div>
            </div>
        `;
    }

    private _renderElectricityOption(option: keyof ElectricityViewConfig, label: string, value: unknown, selector: object, helper?: string,
        parse = (value: unknown) => value) {
        return html`
            <ha-selector
                data-option=${option}
                .hass=${this.hass}
                .selector=${selector}
                .label=${label}
                .required=${false}
                .value=${value}
                .helper=${helper}
                @value-changed=${(ev: CustomEvent) => this._electricityOptionChanged(ev, option, parse(ev.detail.value))}
            ></ha-selector>
        `;
    }

    private _electricityOptionChanged(ev: CustomEvent, option: keyof ElectricityViewConfig, value: unknown): void {
        ev.stopPropagation();
        if (ev.detail.value === undefined || value === undefined) return;  // An emptied field, or a text that is no offset
        this._config = { ...this._config, electricity_view: { ...this._config.electricity_view, [option]: value } };
        this._configChanged();
    }

    private _renderColorField(
        label: string,
        value: string,
        placeholder: string,
        handler: (ev: Event) => void
    ) {
        return html`
            <div class="color-field-wrapper">
                <ha-input
                    label="${label}"
                    .value=${value}
                    @input=${handler}
                    placeholder="${placeholder}"
                ></ha-input>
                <div class="color-swatch" style="background-color: ${value}" title="${value}"></div>
            </div>
        `;
    }

    private _configChanged(): void {
        const event = new CustomEvent("config-changed", {
            detail: {
                config: {
                    ...this._config,
                    _previewRoomIndex: this._previewRoomIndex,
                    _editorMode: this._editorMode,
                    _selectedElementKey: this._selectedElementKey,
                    _selectedBoundaryPointIndex: this._selectedBoundaryPointIndex
                }
            },
            bubbles: true,
            composed: true,
        });
        this.dispatchEvent(event);
    }

    /** Find entity index by uniqueKey, matching both entity IDs and generated keys for no-entity elements */
    private _findEntityIndex(entities: EntityConfig[], uniqueKey: string, roomIndex?: number): number {
        // First, filter entities the same way buildElementStructure does
        // This ensures elementIndex matches between renderer and editor
        const filteredEntities = entities.filter((entityConfig: EntityConfig) => {
            if (typeof entityConfig === 'string') return false;
            return !!entityConfig.plan;
        });
        
        // Find in filtered array using filtered indices
        const filteredIndex = filteredEntities.findIndex((el, elementIndex) => {
            const entity = typeof el === 'string' ? el : el.entity;
            if (entity && entity === uniqueKey) return true;
            // For no-entity elements (groups, decorations), match by generated key
            if (!entity) {
                const plan = typeof el === 'string' ? undefined : el.plan;
                if (plan?.element?.type) {
                    return generateElementKey(plan.element.type, plan, roomIndex, elementIndex) === uniqueKey;
                }
            }
            return false;
        });
        
        if (filteredIndex === -1) return -1;
        
        // Convert filtered index back to original array index
        const filteredElement = filteredEntities[filteredIndex];
        return entities.indexOf(filteredElement);
    }
}
