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
/** From a marker to a box drawn beside it: half a marker, a visible piece of the line, its arrow and the gap. */
const BOX_DISTANCE_PX = 80;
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

        /* Powered too, but not the open room */
        .room.muted {
            fill: rgba(79, 195, 247, 0.25);
            stroke-width: 1.5;
        }

        .open-room {
            fill: none;
            stroke: white;
        }

        /* Lies along the x axis and is turned around its start */
        .line {
            --line-color: #4fc3f7;
            --beam: 3px;
            --arrow: 13px;
            position: absolute;
            height: 5px;
            margin-top: -2.5px;
            transform-origin: 0 50%;
        }

        .line.between-boxes {
            --line-color: #b388ff;
        }

        .line.muted {
            --beam: 1.5px;
            --arrow: 9px;
        }

        .beam {
            position: absolute;
            inset: 0 calc(var(--arrow) - 1px) 0 0;
            overflow: hidden;
            background: linear-gradient(var(--line-color), var(--line-color)) center / 100% var(--beam) no-repeat;
        }

        .arrow {
            position: absolute;
            top: 50%;
            right: 0;
            translate: 0 -50%;
            width: var(--arrow);
            height: var(--arrow);
            background: var(--line-color);
            clip-path: polygon(0 0, 100% 50%, 0 100%);
        }

        .pulses {
            display: none;
            position: absolute;
            inset: 0 0 0 -${PULSE_SPACING_PX}px;
            background: repeating-linear-gradient(to right, transparent 0 ${PULSE_SPACING_PX - 26}px, white ${PULSE_SPACING_PX - 3}px, transparent ${PULSE_SPACING_PX}px);
        }

        .muted .pulses {
            top: 1.5px;
            bottom: 1.5px;
            opacity: 0.6;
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

        .marker.muted {
            --tone-color: #90a4ae;
            border-color: #35748f;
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
        const { rooms = [], mutedRooms = [], lines = [], boxes = [], icon } = this.highlight ?? {};
        const boxPlaces = this._placeBoxes(boxes, lines, icon?.point);
        const iconPlace = icon && this._toScreen(icon.point);
        /** A line starts at a box, and with an icon it ends there or at another box. */
        const getPlace = (point: Point) => boxPlaces[boxes.findIndex((box) => isSamePoint(box.point, point))];
        const getEnd = ({ to, isBetweenBoxes }: PathLine) => icon && !isBetweenBoxes ? iconPlace : getPlace(to);
        // Under the lines to the open room
        const mutedFirst = [...lines].sort((a, b) => Number(b.isMuted) - Number(a.isMuted));
        const dashboards = [...this.planRooms.keys()].filter((index) => this.planRooms[index].show_as_dashboard);
        return html`
            <div class="unscaled" style="width: ${width}px; height: ${height}px; transform: scale(${1 / scaleX}, ${1 / scaleY})">
                ${svg`
                    <svg width=${width} height=${height} viewBox="0 0 ${width} ${height}">
                        ${rooms.map((room) => this._renderRoom(mutedRooms.includes(room) ? "room muted" : "room", room))}
                        ${this.openRoomIndex === undefined ? nothing : this._renderRoom("open-room", this.openRoomIndex)}
                        <clipPath id="markers">${boxPlaces.map((place) => this._renderMarkerShape(place, false))}${iconPlace ? this._renderMarkerShape(iconPlace, true) : nothing}</clipPath>
                        <g clip-path="url(#markers)">${dashboards.map((index) => this._renderRoom("dashboard", index))}</g>
                    </svg>
                `}
                ${mutedFirst.map((line) => this._renderLine(line, getPlace(line.from), getEnd(line)))}
                ${boxes.map((box, index) => this._renderMarker(box.isMuted ? "box muted" : "box", boxPlaces[index], html`<ha-icon icon=${BOX_ICON}></ha-icon>`))}
                ${icon ? this._renderMarker(`selected-device ${icon.isOn ? "on" : ""}`, iconPlace!, renderDeviceIcon(this.hass, icon.device)) : nothing}
            </div>
        `;
    }

    // Private helper methods
    /**
     * Where the boxes are on the screen. One too close to the device's icon is beside it, so that the line
     * between them shows: inside the plan, nearest to the box that feeds it (without one, to its own place), and
     * not on or right beside another box.
     */
    private _placeBoxes(boxes: PlanHighlight["boxes"], lines: PathLine[], iconPoint?: Point): Point[] {
        const places = boxes.map(({ point }) => this._toScreen(point));
        if (!iconPoint) return places;
        const icon = this._toScreen(iconPoint);
        const max = this._toScreen({ x: this.size.width, y: this.size.height });
        const half = MARKER_PX / 2;
        const sides = [[-1, 0], [1, 0], [0, -1], [0, 1]]
            .map(([x, y]) => ({ x: icon.x + x * BOX_DISTANCE_PX, y: icon.y + y * BOX_DISTANCE_PX }))
            .filter(({ x, y }) => x >= half && y >= half && x <= max.x - half && y <= max.y - half);
        boxes.forEach(({ point }, index) => {
            if (getDistance(places[index], icon) >= BOX_DISTANCE_PX) return;
            const from = lines.find(({ to, isBetweenBoxes }) => isBetweenBoxes && isSamePoint(to, point))?.from;
            const feeding = from && places[boxes.findIndex((box) => isSamePoint(box.point, from))];
            const towards = feeding ?? places[index];
            const nearest = [...sides].sort((a, b) => getDistance(a, towards) - getDistance(b, towards));
            const isFree = (side: Point) => places.every((place, other) => other === index || getDistance(place, side) >= BOX_DISTANCE_PX);
            places[index] = nearest.find(isFree) ?? nearest[0] ?? places[index];
        });
        return places;
    }

    private _renderRoom(className: string, index: number) {
        const { scaleX, scaleY } = this.scale;
        const points = this.planRooms[index].boundary.map(([x, y]) => `${x * scaleX},${y * scaleY}`).join(" ");
        return svg`<polygon class=${className} data-room-index=${index} points=${points} />`;
    }

    /** Without a marker at its end it leads right to the point there. */
    private _renderLine({ to, level, isBetweenBoxes, isMuted }: PathLine, start: Point, marker?: Point) {
        const end = marker ?? this._toScreen(to);
        const [x, y] = [end.x - start.x, end.y - start.y];
        const length = Math.max(0, Math.hypot(x, y) - (marker ? MARKER_GAP_PX : 0));
        return html`
            <div class="line ${isBetweenBoxes ? "between-boxes" : ""} ${isMuted ? "muted" : ""}" style="left: ${start.x}px; top: ${start.y}px; width: ${length}px; transform: rotate(${Math.atan2(y, x)}rad)">
                <div class="beam">
                    ${level === undefined ? nothing : html`
                        <div class="pulses" style="animation-duration: ${PULSE_SPACING_PX / PULSE_SPEEDS[level]}s"></div>
                    `}
                </div>
                <div class="arrow"></div>
            </div>
        `;
    }

    private _renderMarker(className: string, { x, y }: Point, content: unknown) {
        return html`<div class="marker ${className}" style="left: ${x}px; top: ${y}px">${content}</div>`;
    }

    private _renderMarkerShape({ x, y }: Point, isRound: boolean) {
        const half = MARKER_PX / 2;
        return svg`<rect x=${x - half} y=${y - half} width=${MARKER_PX} height=${MARKER_PX} rx=${isRound ? half : 8} />`;
    }

    private _toScreen({ x, y }: Point): Point {
        return { x: x * this.scale.scaleX, y: y * this.scale.scaleY };
    }
}

function getDistance(a: Point, b: Point): number {
    return Math.hypot(a.x - b.x, a.y - b.y);
}
