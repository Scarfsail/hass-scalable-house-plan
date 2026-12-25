import { html, css, nothing } from "lit"
import { customElement, property } from "lit/decorators.js";
import { ElementBase, ElementBaseConfig } from "./base";
import type { HassEntity } from "home-assistant-js-websocket";
import type { InfoBoxTypeConfig } from "../cards/types";
import { getCreateCardElement, CreateCardElement } from "../utils/getCreateCardElement";
import { getOrCreateElementCard } from "../utils/card-element-cache";
import { isEntityActive } from "../utils/entity-active-state";

export interface InfoBoxElementConfig extends ElementBaseConfig {
    room_entities: string[];  // All entity IDs in the room
    mode?: 'overview' | 'detail';  // Current view mode (default: 'detail')
    show_background?: boolean;  // Whether to show background (mode-specific)
    types?: {
        motion?: InfoBoxTypeConfig;
        occupancy?: InfoBoxTypeConfig;
        temperature?: InfoBoxTypeConfig;
        humidity?: InfoBoxTypeConfig;
        climate?: InfoBoxTypeConfig;
    }
}

interface InfoBoxItem {
    icon: string;
    entity: HassEntity;
    type: string;
    size: string;  // Percentage scale (e.g., "100%", "200%")
    icon_position: 'inline' | 'separate';  // Icon layout
}

// Pre-computed type config for caching
interface TypeConfigCache {
    show: boolean;
    show_icon: boolean;  // Whether the leading icon is shown in the current mode
    size: string;
    scale: number;  // Pre-parsed scale value
    icon_position: 'inline' | 'separate';
    overview_active_only: boolean;  // On overview, only show when the entity is "active"
    element?: Record<string, any>;  // Parameters to spread to child component
}

// Type order for sorting - defined once as static constant
const TYPE_ORDER = ['motion', 'occupancy', 'temperature', 'humidity', 'climate'] as const;

@customElement("info-box-shp")
export class InfoBoxElement extends ElementBase<InfoBoxElementConfig> {
    // Cached type configurations (computed once in setConfig)
    private _typeConfigs!: Record<string, TypeConfigCache>;
    private _containerClass!: string;
    private _isOverview!: boolean;
    // Cache for created card elements (key: entityId, value: card instance)
    private _elementCache = new Map<string, any>();
    // Home Assistant card creator function
    private _createCardElement: CreateCardElement | null = null;

    // All entity IDs in the room, updated by the renderer (the config only has those known when the card was created)
    @property({ attribute: false }) public roomEntities?: string[];

    static override styles = css`
        :host {
            display: block;
            font-family: var(--primary-font-family, sans-serif);
        }

        .info-box-container {
            display: flex;
            flex-direction: column;
            gap: 4px;
            padding: 6px 10px;
            background: var(--shp-overlay-surface, rgba(0, 0, 0, 0.6));
            border-radius: 8px;
            align-items: flex-start;
            font-size: 12px;
            color: var(--shp-overlay-surface-text-color, white);
            white-space: nowrap;
        }

        .info-box-container:not(.no-background) {
            --shp-plan-text-color: var(--shp-overlay-surface-text-color, rgba(255, 255, 255, 0.97));
            --shp-plan-text-shadow: var(--shp-overlay-surface-text-shadow, 0 0 4px rgba(0,0,0,0.9), 0 0 8px rgba(0,0,0,0.6));
            --shp-plan-drop-shadow: var(--shp-overlay-surface-drop-shadow, drop-shadow(0 0 4px rgba(0,0,0,0.9)) drop-shadow(0 0 8px rgba(0,0,0,0.6)));
            --shp-gauge-track: var(--shp-overlay-surface-gauge-track, rgba(255, 255, 255, 0.16));
            --shp-gauge-track-inset: var(--shp-overlay-surface-gauge-track-inset, rgba(255, 255, 255, 0.1));
        }

        .info-box-container.overview {
            padding-left: 0;
            padding-right: 0;
        }

        .info-box-container.no-background {
            background: transparent;
            color: var(--shp-plan-text-color, inherit);
        }

        .info-item {
            display: flex;
            align-items: center;
            gap: 3px;
            cursor: pointer;
            transition: opacity 0.2s;
        }

        .info-item.separate {
            flex-direction: column;
            align-items: center;
            gap: 2px;
        }

        /* Climate is the last row and reads as a control rather than a reading;
           center it horizontally in the box while sensor rows stay left-aligned. */
        .info-item.climate {
            align-self: center;
        }

        .info-item.separate last-change-text-shp {
            display: block;
        }

        .info-item:hover {
            opacity: 0.7;
        }

        ha-icon {
            --mdc-icon-size: 13px;
        }

        .value {
            font-weight: 500;
        }

        .value-wrapper {
            display: inline-flex;
            align-items: center;
        }
    `;

    async setConfig(config: InfoBoxElementConfig) {
        await super.setConfig(config);
        
        // Clear element cache on config change
        this._elementCache.clear();
        
        // Initialize card creator
        if (!this._createCardElement) {
            this._createCardElement = await getCreateCardElement();
        }
        
        // Pre-compute container class
        const mode = config.mode || 'detail';
        this._isOverview = mode === 'overview';
        const showBackground = config.show_background ?? true;
        const classes = ['info-box-container'];
        if (mode === 'overview') classes.push('overview');
        if (!showBackground) classes.push('no-background');
        this._containerClass = classes.join(' ');
        
        // Pre-compute type configurations
        const typesConfig = config.types || {};
        this._typeConfigs = {};
        
        for (const type of TYPE_ORDER) {
            const typeConfig = typesConfig[type as keyof typeof typesConfig];
            
            // Check mode-specific visibility (new) or fallback to legacy show (deprecated)
            let show: boolean;
            if (mode === 'overview') {
                show = typeConfig?.visible_overview ?? typeConfig?.show ?? true;
            } else {
                show = typeConfig?.visible_detail ?? typeConfig?.show ?? true;
            }
            
            // Mode-specific icon visibility (default: only in detail view)
            const iconVisibility = typeConfig?.icon_visibility ?? 'detail';
            const showIcon = iconVisibility === 'all' || iconVisibility === mode;

            const size = typeConfig?.size ?? "100%";
            this._typeConfigs[type] = {
                show,
                show_icon: showIcon,
                size,
                scale: parseFloat(size) / 100,
                icon_position: typeConfig?.icon_position ?? 'inline',
                // Match plan-placed elements: climate hides on overview when off.
                overview_active_only: typeConfig?.overview_active_only ?? (type === 'climate'),
                element: typeConfig?.element
            };
        }

        // The first render ran while getCreateCardElement() was pending (before the
        // card creator and type configs above existed): render again now instead of
        // waiting for the next hass update
        this.requestUpdate();
    }

    protected renderContent() {
        if (!this._config || !this.hass) {
            return nothing;
        }

        const items = this._collectInfoBoxItems();
        
        if (items.length === 0) {
            return nothing;  // Don't render if no data
        }

        return html`
            <div class="${this._containerClass}">
                ${items.map(item => {
                    const typeConfig = this._typeConfigs[item.type];
                    const isSeparate = typeConfig.icon_position === 'separate';
                    // Climate renders the interactive climate-shp element, which
                    // handles its own taps (dropdown) — don't wrap it in a
                    // more-info click that would also fire.
                    const isClimate = item.type === 'climate';
                    const itemClass = `info-item${isSeparate ? ' separate' : ''}${isClimate ? ' climate' : ''}`;
                    // Use `zoom` instead of `transform: scale()` so the scaled content
                    // still occupies layout space; `transform` scales only visually and
                    // makes enlarged items overflow the info box. Zoom the value only
                    // (not the leading icon) so icons stay a consistent size and keep
                    // their left alignment across rows.
                    const valueStyle = typeConfig.scale !== 1
                        ? `zoom: ${typeConfig.scale};`
                        : '';

                    return html`
                        <div
                            class="${itemClass}"
                            @click=${isClimate ? nothing : () => this._showMoreInfo(item.entity.entity_id)}
                        >
                            ${typeConfig.show_icon && item.icon ? html`<ha-icon icon="${item.icon}"></ha-icon>` : nothing}
                            <span class="value-wrapper" style="${valueStyle}">
                                ${this._renderCardElement(item.entity, typeConfig.element || {}, item.type)}
                            </span>
                        </div>
                    `;
                })}
            </div>
        `;
    }

    private _showMoreInfo(entityId: string): void {
        const event = new CustomEvent("hass-more-info", {
            detail: { entityId },
            bubbles: true,
            composed: true,
        });
        this.dispatchEvent(event);
    }

    /**
     * Render card element using standard card creation
     * @param entity - The entity to display
     * @param elementProps - Additional properties from config
     * @param type - The info-box item type (motion/occupancy/temperature/humidity/climate)
     * @returns Card element with hass set
     */
    private _renderCardElement(entity: HassEntity, elementProps: Record<string, any>, type: string) {
        const entityId = entity.entity_id;

        // Determine card type and merge properties
        let cardConfig: any;
        if (type === 'motion' || type === 'occupancy') {
            // Use motion-sensor-shp with hide_icon: true
            cardConfig = {
                type: 'custom:motion-sensor-shp',
                hide_icon: true,
                ...elementProps
            };
        } else if (type === 'climate') {
            cardConfig = {
                type: 'custom:climate-shp',
                ...elementProps
            };
        } else {
            cardConfig = {
                type: 'custom:analog-shp',
                gauge: true,
                ...elementProps
            };
        }
        
        // Get or create card using shared utility
        const card = getOrCreateElementCard(
            entityId,
            entityId,
            cardConfig,
            this._createCardElement,
            this._elementCache
        );
        
        // Update hass on card
        if (card && this.hass) {
            card.hass = this.hass;
        }
        
        return card;
    }

    private _collectInfoBoxItems(): InfoBoxItem[] {
        if (!this._config || !this.hass || !this._typeConfigs) {
            return [];
        }

        const items: InfoBoxItem[] = [];

        // Process each entity in the room
        for (const entityId of this.roomEntities ?? this._config.room_entities) {
            const entity = this.hass.states[entityId];
            if (!entity) continue;
            
            const deviceClass = entity.attributes.device_class;

            // Motion sensors
            if (deviceClass === 'motion') {
                const config = this._typeConfigs.motion;
                if (config.show) {
                    items.push({
                        icon: 'mdi:motion-sensor',
                        entity: entity,
                        type: 'motion',
                        size: config.size,
                        icon_position: config.icon_position
                    });
                }
            }

            // Occupancy sensors
            else if (deviceClass === 'occupancy') {
                const config = this._typeConfigs.occupancy;
                if (config.show) {
                    items.push({
                        icon: 'mdi:motion-sensor',
                        entity: entity,
                        type: 'occupancy',
                        size: config.size,
                        icon_position: config.icon_position
                    });
                }
            }

            // Temperature sensors
            else if (deviceClass === 'temperature') {
                const config = this._typeConfigs.temperature;
                if (config.show) {
                    const temp = parseFloat(entity.state);
                    if (!isNaN(temp)) {
                        items.push({
                            icon: 'mdi:thermometer',
                            entity: entity,
                            type: 'temperature',
                            size: config.size,
                            icon_position: config.icon_position
                        });
                    }
                }
            }

            // Humidity sensors
            else if (deviceClass === 'humidity') {
                const config = this._typeConfigs.humidity;
                if (config.show) {
                    const humidity = parseFloat(entity.state);
                    if (!isNaN(humidity)) {
                        items.push({
                            icon: 'mdi:water-percent',
                            entity: entity,
                            type: 'humidity',
                            size: config.size,
                            icon_position: config.icon_position
                        });
                    }
                }
            }

            // Climate entities (no device_class; matched by domain). The
            // climate-shp element renders its own state icon, so no leading
            // info-box icon is supplied.
            else if (entityId.split('.')[0] === 'climate') {
                const config = this._typeConfigs.climate;
                if (config.show) {
                    items.push({
                        icon: '',
                        entity: entity,
                        type: 'climate',
                        size: config.size,
                        icon_position: config.icon_position
                    });
                }
            }
        }

        // On overview, drop active-only items (climate by default) whose entity
        // isn't active, matching plan-placed elements' overview_active_only.
        const visibleItems = this._isOverview
            ? items.filter(item =>
                !this._typeConfigs[item.type].overview_active_only ||
                isEntityActive(this.hass, item.entity.entity_id))
            : items;

        // Sort by type order using static constant
        visibleItems.sort((a, b) => TYPE_ORDER.indexOf(a.type as typeof TYPE_ORDER[number]) - TYPE_ORDER.indexOf(b.type as typeof TYPE_ORDER[number]));

        return visibleItems;
    }
}
