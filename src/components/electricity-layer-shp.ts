import { LitElement, css, html, nothing, svg } from "lit";
import { customElement, property } from "lit/decorators.js";
import type { Room } from "../cards/types";
import { actionHandler, type ActionHandlerEvent } from "../utils/action-handler";
import { DEFAULT_DEVICE_ICON, LIMIT_COLORS, formatPower, getPowerLevel, type PlanHighlight, type RoomElectricity } from "../utils/electricity";
import { calculatePolygonLabelPoint } from "../utils/room-color-helpers";
import { BOX_ICON } from "./electricity-ui";

const WITHOUT_POWER_ICONS: Record<RoomElectricity["withoutPower"][number], string> = {
    lights: "mdi:lightbulb-off-outline",
    sockets: "mdi:power-plug-off-outline",
    everything: "mdi:flash-off",
};

/**
 * The electricity view of the overview: the picture dimmed, and every room coloured and
 * labelled by its power. Dashboard rooms are left out, the overview draws them as usual.
 */
@customElement("electricity-layer-shp")
export class ElectricityLayer extends LitElement {
    // Static styles
    static styles = css`
        :host {
            position: absolute;
            inset: 0;
        }

        svg {
            position: absolute;
            inset: 0;
        }

        .dim {
            fill: rgba(0, 0, 0, 0.55);
        }

        .room {
            pointer-events: fill;
            cursor: pointer;
            fill-opacity: 0.6;
            stroke-width: 2;
        }

        .hatch {
            pointer-events: none;
        }

        /* Beside the open room, or the way to the selected device or box */
        .room.faint {
            fill-opacity: 0.2;
            stroke-opacity: 0.33;
        }

        .hatch.faint {
            opacity: 0.33;
        }

        .label.faint {
            opacity: 0.5;
        }

        /* Placed by its centre and scaled back, as the plan is scaled differently in width and height */
        .label {
            position: absolute;
            display: flex;
            flex-direction: column;
            align-items: center;
            gap: 4px;
            width: max-content;
            pointer-events: none;
            color: white;
            font-size: 15px;
            font-weight: 500;
            --mdc-icon-size: 18px;
        }

        :host([narrow]) .label {
            font-size: 11px;
            --mdc-icon-size: 14px;
        }

        .power,
        .without-power {
            display: flex;
            align-items: center;
            gap: 6px;
            padding: 4px 10px;
            border-radius: 999px;
            background: rgba(20, 20, 20, 0.85);
        }

        .without-power {
            padding: 4px;
            border-radius: 8px;
        }

        ha-icon {
            display: flex;
        }

        .power ha-icon {
            color: #ffc107;
        }

        .box {
            padding: 4px;
            border-radius: 8px;
            background: rgba(20, 20, 20, 0.85);
        }
    `;

    // Public properties
    @property({ attribute: false }) public planRooms!: Room[];
    @property({ attribute: false }) public electricity!: (RoomElectricity | undefined)[];
    @property({ attribute: false }) public limits!: number[];
    @property({ attribute: false }) public size!: { width: number; height: number };
    @property({ attribute: false }) public scale!: { scaleX: number; scaleY: number };
    /** On a narrow card a room is labelled from the second limit. */
    @property({ type: Boolean, reflect: true }) public narrow = false;
    /** The way to the selected device or box: the rooms are faint under it, and its own have no labels. */
    @property({ attribute: false }) public highlight?: PlanHighlight;
    /** The room open in the panel keeps its colour and its label, the others are faint beside it. */
    @property({ attribute: false }) public openRoomIndex?: number;
    @property({ attribute: false }) public onRoomClick!: (room: Room, index: number) => void;

    // Render method
    render() {
        const { width, height } = this.size;
        const { scaleX, scaleY } = this.scale;
        const { rooms = [], boxes = [], icon } = this.highlight ?? {};
        const onWay = new Set([...rooms, ...boxes.map(({ room }) => room), icon?.room]);
        return html`
            ${svg`
                <svg width=${width} height=${height} viewBox="0 0 ${width} ${height}">
                    <defs>
                        <pattern id="hatch" width="9" height="9" patternUnits="userSpaceOnUse"
                                 patternTransform="scale(${1 / scaleX} ${1 / scaleY}) rotate(45)">
                            <rect width="3" height="9" fill="rgba(255, 255, 255, 0.35)" />
                        </pattern>
                    </defs>
                    <rect class="dim" width=${width} height=${height} />
                    ${this.planRooms.map((room, index) => room.show_as_dashboard ? nothing : this._renderRoom(room, index))}
                </svg>
            `}
            ${this.planRooms.map((room, index) =>
                room.show_as_dashboard || onWay.has(index) ? nothing : this._renderLabel(room, index))}
        `;
    }

    // Private helper methods
    private _getFaintClass(index: number): string {
        const isFaint = this.openRoomIndex === undefined ? !!this.highlight : index !== this.openRoomIndex;
        return isFaint ? 'faint' : '';
    }

    private _renderRoom(room: Room, index: number) {
        const points = room.boundary.map((point) => point.join(',')).join(' ');
        const electricity = this.electricity[index];
        const level = electricity ? getPowerLevel(electricity.total.power, this.limits) : 0;
        return svg`
            <polygon
                class="room ${this._getFaintClass(index)}"
                points=${points}
                fill=${level > 0 ? LIMIT_COLORS[level - 1] : 'transparent'}
                stroke=${level > 0 ? 'rgba(255, 255, 255, 0.6)' : 'none'}
                @action=${(event: ActionHandlerEvent) => this._handleAction(event, room, index)}
                .actionHandler=${actionHandler({ hasHold: true })}
            />
            ${electricity?.withoutPower.includes('everything') ? svg`<polygon class="hatch ${this._getFaintClass(index)}" points=${points} fill="url(#hatch)" />` : nothing}
        `;
    }

    private _renderLabel(room: Room, index: number) {
        const electricity = this.electricity[index];
        if (!electricity) return nothing;
        const { total, largest, withoutPower, boxes } = electricity;
        const hasPower = getPowerLevel(total.power, this.limits) >= (this.narrow ? 2 : 1);
        const { x, y } = calculatePolygonLabelPoint(room.boundary);
        const { scaleX, scaleY } = this.scale;
        return html`
            <div class="label ${this._getFaintClass(index)}" style="left: ${x}px; top: ${y}px; transform: translate(-50%, -50%) scale(${1 / scaleX}, ${1 / scaleY})">
                ${hasPower ? html`
                    <div class="power">
                        <ha-icon icon=${largest?.device.icon ?? DEFAULT_DEVICE_ICON}></ha-icon>
                        <span>${formatPower(total)}</span>
                    </div>
                ` : nothing}
                ${withoutPower.length > 0 ? html`
                    <div class="without-power">
                        ${withoutPower.map((circuit) => html`<ha-icon icon=${WITHOUT_POWER_ICONS[circuit]}></ha-icon>`)}
                    </div>
                ` : nothing}
                ${boxes.length > 0 ? html`<ha-icon class="box" icon=${BOX_ICON}></ha-icon>` : nothing}
            </div>
        `;
    }

    /** A tap opens the room. A hold is recognised only so that it does nothing. */
    private _handleAction(event: ActionHandlerEvent, room: Room, index: number) {
        event.stopPropagation();
        if (event.detail.action !== 'tap') return;
        this.onRoomClick(room, index);
    }
}
