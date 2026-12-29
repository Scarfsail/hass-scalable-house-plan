import { LitElement, css, html, nothing, svg } from "lit";
import { customElement, property } from "lit/decorators.js";
import type { HomeAssistant } from "../../types/ha";
import type { Room } from "../cards/types";
import type { Point } from "../utils/element-position";
import { isSamePoint, type PathLine, type PlanHighlight } from "../utils/electricity";
import { BOX_ICON, renderDeviceIcon, toneStyles } from "./electricity-ui";

const MARKER_PX = 38;
/** From the middle of a marker to the arrow before it. */
const MARKER_GAP_PX = 26;
const ARROW_PX = 13;
/** From one pulse of a line to the next. */
const PULSE_SPACING_PX = 70;
/** How fast the pulses move, px/s, by the level of the power. */
const PULSE_SPEEDS = [20, 35, 55, 80];

/**
 * Over the overview: the outline of the open room, and the way to the selected device or box
 * with the rooms it powers. An arrow shows the direction, and pulses move along a line while
 * power flows through it. Lets the taps through to the plan.
 */
@customElement("electricity-highlight-shp")
export class ElectricityHighlight extends LitElement {
    // Static styles
    static styles = [toneStyles, css`
        :host {
            position: absolute;
            inset: 0;
            pointer-events: none;
        }

        /* In pixels of the screen, as the plan is scaled differently in width and height */
        .unscaled {
            position: absolute;
            top: 0;
            left: 0;
            transform-origin: 0 0;
        }

        svg {
            position: absolute;
            inset: 0;
            stroke-width: 3;
        }

        .room {
            fill: rgba(79, 195, 247, 0.45);
            stroke: #4fc3f7;
        }

        .open-room {
            fill: none;
            stroke: white;
        }

        /* Lies along the x axis and is turned around its start */
        .line {
            position: absolute;
            height: 5px;
            margin-top: -2.5px;
            transform-origin: 0 50%;
        }

        .beam {
            position: absolute;
            inset: 0 ${ARROW_PX - 1}px 0 0;
            overflow: hidden;
            background: linear-gradient(#4fc3f7, #4fc3f7) center / 100% 3px no-repeat;
        }

        .arrow {
            position: absolute;
            top: 50%;
            right: 0;
            translate: 0 -50%;
            width: ${ARROW_PX}px;
            height: ${ARROW_PX}px;
            background: #4fc3f7;
            clip-path: polygon(0 0, 100% 50%, 0 100%);
        }

        .pulses {
            display: none;
            position: absolute;
            inset: 0 0 0 -${PULSE_SPACING_PX}px;
            background: repeating-linear-gradient(to right, transparent 0 ${PULSE_SPACING_PX - 26}px, white ${PULSE_SPACING_PX - 3}px, transparent ${PULSE_SPACING_PX}px);
        }

        @media (prefers-reduced-motion: no-preference) {
            .pulses {
                display: block;
                animation: pulse linear infinite;
            }
        }

        @keyframes pulse {
            to { transform: translateX(${PULSE_SPACING_PX}px); }
        }

        .marker {
            position: absolute;
            translate: -50% -50%;
            box-sizing: border-box;
            width: ${MARKER_PX}px;
            height: ${MARKER_PX}px;
            padding: 5px;
            border: 2px solid #4fc3f7;
            border-radius: 8px;
            background: #0b2733;
            --mdc-icon-size: 24px;
            /* As in the dark theme, on every theme */
            --primary-text-color: white;
            --secondary-text-color: #b0bec5;
        }

        .marker.box {
            --tone-color: white;
        }

        .marker.selected-device {
            border-radius: 50%;
        }

        /* The parts of dashboard rooms under a marker: a tap or a hold there must not switch anything */
        .dashboard {
            fill: none;
            pointer-events: fill;
        }
    `];

    // Public properties
    @property({ attribute: false }) public hass!: HomeAssistant;
    @property({ attribute: false }) public planRooms!: Room[];
    @property({ attribute: false }) public openRoomIndex?: number;
    @property({ attribute: false }) public highlight?: PlanHighlight;
    @property({ attribute: false }) public size!: { width: number; height: number };
    @property({ attribute: false }) public scale!: { scaleX: number; scaleY: number };

    // Render method
    render() {
        const { scaleX, scaleY } = this.scale;
        const width = this.size.width * scaleX;
        const height = this.size.height * scaleY;
        const { rooms = [], lines = [], boxes = [], icon } = this.highlight ?? {};
        const markers = icon ? [...boxes, icon] : boxes;
        const dashboards = [...this.planRooms.keys()].filter((index) => this.planRooms[index].show_as_dashboard);
        return html`
            <div class="unscaled" style="width: ${width}px; height: ${height}px; transform: scale(${1 / scaleX}, ${1 / scaleY})">
                ${svg`
                    <svg width=${width} height=${height} viewBox="0 0 ${width} ${height}">
                        ${rooms.map((room) => this._renderRoom("room", room))}
                        ${this.openRoomIndex === undefined ? nothing : this._renderRoom("open-room", this.openRoomIndex)}
                        <clipPath id="markers">${markers.map((marker) => this._renderMarkerShape(marker.point, marker === icon))}</clipPath>
                        <g clip-path="url(#markers)">${dashboards.map((index) => this._renderRoom("dashboard", index))}</g>
                    </svg>
                `}
                ${lines.map((line) => this._renderLine(line, markers.some(({ point }) => isSamePoint(point, line.to))))}
                ${boxes.map((box) => this._renderMarker("box", box, html`<ha-icon icon=${BOX_ICON}></ha-icon>`))}
                ${icon ? this._renderMarker(`selected-device ${icon.tone}`, icon, renderDeviceIcon(this.hass, icon.device)) : nothing}
            </div>
        `;
    }

    // Private helper methods
    private _renderRoom(className: string, index: number) {
        const { scaleX, scaleY } = this.scale;
        const points = this.planRooms[index].boundary.map(([x, y]) => `${x * scaleX},${y * scaleY}`).join(" ");
        return svg`<polygon class=${className} data-room-index=${index} points=${points} />`;
    }

    private _renderLine({ from, to, level }: PathLine, endsAtMarker: boolean) {
        const [start, end] = [this._toScreen(from), this._toScreen(to)];
        const [x, y] = [end.x - start.x, end.y - start.y];
        const length = Math.max(0, Math.hypot(x, y) - (endsAtMarker ? MARKER_GAP_PX : 0));
        return html`
            <div class="line" style="left: ${start.x}px; top: ${start.y}px; width: ${length}px; transform: rotate(${Math.atan2(y, x)}rad)">
                <div class="beam">
                    ${level === undefined ? nothing : html`
                        <div class="pulses" style="animation-duration: ${PULSE_SPACING_PX / PULSE_SPEEDS[level]}s"></div>
                    `}
                </div>
                <div class="arrow"></div>
            </div>
        `;
    }

    private _renderMarker(className: string, { point }: { point: Point }, content: unknown) {
        const { x, y } = this._toScreen(point);
        return html`<div class="marker ${className}" style="left: ${x}px; top: ${y}px">${content}</div>`;
    }

    private _renderMarkerShape(point: Point, isRound: boolean) {
        const { x, y } = this._toScreen(point);
        const half = MARKER_PX / 2;
        return svg`<rect x=${x - half} y=${y - half} width=${MARKER_PX} height=${MARKER_PX} rx=${isRound ? half : 8} />`;
    }

    private _toScreen({ x, y }: Point): Point {
        return { x: x * this.scale.scaleX, y: y * this.scale.scaleY };
    }
}
