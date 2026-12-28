import { LitElement, css, html, nothing, svg } from "lit";
import { customElement, property } from "lit/decorators.js";
import type { Room } from "../cards/types";
import type { PlanHighlight } from "../utils/electricity";
import { calculatePolygonLabelPoint } from "../utils/room-color-helpers";
import { BOX_ICON } from "./electricity-ui";

type Point = { x: number; y: number };

/**
 * What a breaker or a box powers, drawn over the overview: the rooms, a dashed line to each of
 * them from the box, and solid lines along the boxes that feed it. Lets the taps through to the plan.
 */
@customElement("electricity-highlight-shp")
export class ElectricityHighlight extends LitElement {
    // Static styles
    static styles = css`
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
            stroke: #4fc3f7;
            stroke-width: 3;
        }

        .room {
            fill: rgba(79, 195, 247, 0.45);
        }

        .to-room {
            stroke-dasharray: 9 7;
        }

        .end {
            fill: #4fc3f7;
            stroke: none;
        }

        .box {
            position: absolute;
            translate: -50% -50%;
            padding: 5px;
            border: 2px solid #4fc3f7;
            border-radius: 8px;
            background: #0b2733;
            color: white;
            /* Does nothing itself, but a hold must not switch the lights of a dashboard room under it */
            pointer-events: auto;
            --mdc-icon-size: 24px;
        }

        ha-icon {
            display: flex;
        }
    `;

    // Public properties
    @property({ attribute: false }) public planRooms!: Room[];
    @property({ attribute: false }) public highlight!: PlanHighlight;
    @property({ attribute: false }) public size!: { width: number; height: number };
    @property({ attribute: false }) public scale!: { scaleX: number; scaleY: number };

    // Render method
    render() {
        const { scaleX, scaleY } = this.scale;
        const width = this.size.width * scaleX;
        const height = this.size.height * scaleY;
        const { rooms, boxRooms } = this.highlight;
        const points = this.planRooms.map(({ boundary }): Point => {
            const { x, y } = calculatePolygonLabelPoint(boundary);
            return { x: x * scaleX, y: y * scaleY };
        });
        const source = boxRooms[boxRooms.length - 1];
        // A room with a box has its icon in that place
        const ends = rooms.filter((room) => !boxRooms.includes(room));
        return html`
            <div class="unscaled" style="width: ${width}px; height: ${height}px; transform: scale(${1 / scaleX}, ${1 / scaleY})">
                ${svg`
                    <svg width=${width} height=${height} viewBox="0 0 ${width} ${height}">
                        ${rooms.map((room) => svg`
                            <polygon class="room" data-room-index=${room}
                                points=${this.planRooms[room].boundary.map(([x, y]) => `${x * scaleX},${y * scaleY}`).join(" ")} />
                        `)}
                        ${boxRooms.slice(1).map((room, index) => this._renderLine("to-box", points[boxRooms[index]], points[room]))}
                        ${source === undefined ? nothing : rooms.filter((room) => room !== source)
                            .map((room) => this._renderLine("to-room", points[source], points[room]))}
                        ${ends.map((room) => svg`<circle class="end" cx=${points[room].x} cy=${points[room].y} r="7" />`)}
                    </svg>
                `}
                ${[...new Set(boxRooms)].map((room) => html`
                    <div class="box" style="left: ${points[room].x}px; top: ${points[room].y}px"><ha-icon icon=${BOX_ICON}></ha-icon></div>
                `)}
            </div>
        `;
    }

    // Private helper methods
    /** Nothing between two boxes in one room. */
    private _renderLine(className: string, from: Point, to: Point) {
        return from === to ? nothing : svg`<line class=${className} x1=${from.x} y1=${from.y} x2=${to.x} y2=${to.y} />`;
    }
}
