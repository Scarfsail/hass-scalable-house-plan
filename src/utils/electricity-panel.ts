import type { ElectricityList } from "./electricity";

/** On a narrower card the electricity panel is under the plan. */
export const NARROW_CARD_PX = 800;

/** So that a few rows fit under the tabs on a low card. */
const MIN_HEIGHT_PX = 160;

const STORAGE_KEY = "scalable-house-plan-electricity-panel";

/** Of the panel's size: in px beside the plan, in % of the card's height under it. */
export interface PanelLimits {
    min: number;
    max: number;
}

/** What the browser remembers of the panel, for all plan cards. */
export interface PanelMemory {
    /** Beside the plan, in px; missing until the user drags it. */
    width?: number;
    /** Under the plan, in % of the card's height. */
    height?: number;
    /** Beside the plan. */
    folded: ElectricityList[];
    /** Watts in the rows instead of toggles. */
    showsWatts?: boolean;
}

export function getPanelLimits(card: { width: number; height: number }, narrow: boolean): PanelLimits {
    if (!narrow) return { min: 300, max: card.width * 0.65 };
    const min = Math.max(25, MIN_HEIGHT_PX / card.height * 100);
    return { min, max: Math.max(min, 85) };
}

export function limitPanelSize(size: number, { min, max }: PanelLimits): number {
    return Math.min(max, Math.max(min, size));
}

/** Nothing without a storage or with a content that can't be read. */
export function readPanelMemory(): PanelMemory {
    try {
        const { width, height, folded, showsWatts } = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}");
        const toSize = (value: unknown) => typeof value === "number" ? value : undefined;
        return { width: toSize(width), height: toSize(height), folded: Array.isArray(folded) ? folded : [], showsWatts: showsWatts === true };
    } catch {
        return { folded: [] };
    }
}

export function savePanelMemory(change: Partial<PanelMemory>): void {
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...readPanelMemory(), ...change }));
    } catch {
        // Without a storage it lasts until the panel is closed
    }
}
