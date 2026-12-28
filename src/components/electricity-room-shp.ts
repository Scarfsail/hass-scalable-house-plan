import { LitElement, css, html } from "lit";
import { customElement, property } from "lit/decorators.js";
import type { HomeAssistant } from "../../types/ha";
import type { Room } from "../cards/types";
import type { ScalableHousePlanConfig } from "../cards/scalable-house-plan";
import { getLocalizeFunction } from "../localize";
import type { PlacedDevice } from "../utils/electricity";
import { electricityStyles, getStatusText, renderDeviceIcon } from "./electricity-ui";
import { calculatePositionStyles, getElementScales, getRoomBounds } from "./element-renderer-shp";

/** The room's picture in the electricity view, with an icon in the place of every element that belongs to a Helman device. */
@customElement("electricity-room-shp")
export class ElectricityRoom extends LitElement {
    // Static styles
    static styles = [electricityStyles, css`
        :host {
            flex-shrink: 0;
            /* Taps beside the room's shape go to the background */
            pointer-events: none;
        }

        .room {
            position: relative;
        }

        .picture {
            position: absolute;
            inset: 0;
            pointer-events: auto;
        }

        .picture img {
            position: absolute;
            max-width: none;
        }

        .picture::after {
            content: "";
            position: absolute;
            inset: 0;
            background: rgba(0, 0, 0, 0.35);
        }

        /* The box of a usual icon element, so that the icon is where that one is */
        .place {
            width: 40px;
            height: 40px;
        }

        .device {
            pointer-events: auto;
            position: absolute;
            top: -4px;
            left: 50%;
            translate: -50% 0;
            display: flex;
            flex-direction: column;
            align-items: center;
            gap: 2px;
            padding: 2px 4px;
            border: 2px solid transparent;
            border-radius: 10px;
            color: white;
            font-size: 12px;
            text-shadow: 0 0 3px black, 0 0 3px black;
            --secondary-text-color: #b0bec5;
            --mdc-icon-size: 28px;
        }

        .device.marked {
            border-color: #4fc3f7;
        }

        .device ha-icon,
        .device ha-state-icon {
            align-items: center;
            height: 40px;
            filter: drop-shadow(0 0 2px black);
        }

        .value {
            padding: 1px 8px;
            border-radius: 999px;
            background: rgba(20, 20, 20, 0.85);
        }

        .name {
            max-width: 96px;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }
    `];

    // Public properties
    @property({ attribute: false }) public hass!: HomeAssistant;
    @property({ attribute: false }) public room!: Room;
    @property({ attribute: false }) public config!: ScalableHousePlanConfig;
    @property({ attribute: false }) public scale!: number;
    @property({ attribute: false }) public placed!: PlacedDevice[];
    /** The selected device and everything on it. */
    @property({ attribute: false }) public markedIds!: ReadonlySet<string>;
    @property({ attribute: false }) public onSelect!: (deviceId: string) => void;

    // Render method
    render() {
        const { scale, room, config } = this;
        const { minX, minY, width, height } = getRoomBounds(room);
        const shape = room.boundary.map(([x, y]) => `${(x - minX) * scale}px ${(y - minY) * scale}px`).join(", ");
        return html`
            <div class="room" style="width: ${width * scale}px; height: ${height * scale}px">
                <div class="picture" style="clip-path: polygon(${shape})">
                    <img
                        src=${config.image}
                        alt=""
                        style="left: ${-minX * scale}px; top: ${-minY * scale}px; width: ${config.image_width * scale}px; height: ${config.image_height * scale}px"
                    />
                </div>
                ${this.placed.map((placed) => this._renderDevice(placed, { width, height }))}
            </div>
        `;
    }

    // Private helper methods
    private _renderDevice({ plan, device, status, deviceIds }: PlacedDevice, bounds: { width: number; height: number }) {
        const scaleRatio = this.config.element_detail_scale_ratio ?? 0.25;
        const { elementScale, lengthScale } = getElementScales(this.scale, scaleRatio, false);
        const { styleString, transform, transformOrigin } =
            calculatePositionStyles(plan, this.scale, scaleRatio, bounds, elementScale, lengthScale);
        return html`
            <div class="place" style="${styleString}; transform: ${transform}; transform-origin: ${transformOrigin}">
                <button
                    class="device ${status.tone} ${deviceIds.some((id) => this.markedIds.has(id)) ? "marked" : ""}"
                    data-device-id=${device.id}
                    title=${device.name}
                    @click=${() => this.onSelect(device.id)}
                >
                    ${renderDeviceIcon(this.hass, device)}
                    <span class="value">${getStatusText(status, getLocalizeFunction(this.hass))}</span>
                    <span class="name">${device.name}</span>
                </button>
            </div>
        `;
    }
}
