import type { PositionScalingMode, PlanConfig, Room } from "../cards/types";

/** An icon element's width and height in the picture's pixels. */
const ICON_PX = 40;

export interface Point { x: number; y: number }

/**
 * Cached position/style calculations to avoid recomputing on every render
 */
export interface PositionCache {
    style: Record<string, string>;  // Position styles (left, top, right, bottom)
    transformOrigin: string;        // Transform origin based on positioning
    transform: string;              // Transform scale string
    styleString: string;            // Pre-built CSS string (including custom styles)
}

/**
 * Calculate position styles (expensive operation - cached)
 */
export function calculatePositionStyles(
    plan: any,
    scale: number,
    scaleRatio: number,
    roomBounds: { width: number; height: number },
    elementScale: number,
    lengthScale: number
): PositionCache {
    // Get position scaling modes
    const horizontalScaling: PositionScalingMode = plan.position_scaling_horizontal || "plan";
    const verticalScaling: PositionScalingMode = plan.position_scaling_vertical || "plan";
    
    // Calculate position scale factors
    const getPositionScale = (mode: PositionScalingMode): number => {
        if (scaleRatio === 0) return scale;
        
        switch (mode) {
            case "element":
                return 1 + (scale - 1) * scaleRatio;
            case "fixed":
                return 1;
            case "plan":
            default:
                return scale;
        }
    };
    
    const horizontalPositionScale = getPositionScale(horizontalScaling);
    const verticalPositionScale = getPositionScale(verticalScaling);
    
    // Calculate percentage-based positions
    const style: Record<string, string> = {
        position: 'absolute'
    };

    if (plan.left !== undefined) {
        if (typeof plan.left === 'string' && plan.left.includes('%')) {
            style.left = plan.left;
        } else if (typeof plan.left === 'number') {
            const scaledLeft = plan.left * horizontalPositionScale;
            const percentage = (scaledLeft / (roomBounds.width * scale)) * 100;
            style.left = `${percentage}%`;
        }
    }
    
    if (plan.top !== undefined) {
        if (typeof plan.top === 'string' && plan.top.includes('%')) {
            style.top = plan.top;
        } else if (typeof plan.top === 'number') {
            const scaledTop = plan.top * verticalPositionScale;
            const percentage = (scaledTop / (roomBounds.height * scale)) * 100;
            style.top = `${percentage}%`;
        }
    }
    
    if (plan.right !== undefined) {
        if (typeof plan.right === 'string' && plan.right.includes('%')) {
            style.right = plan.right;
        } else if (typeof plan.right === 'number') {
            const scaledRight = plan.right * horizontalPositionScale;
            const percentage = (scaledRight / (roomBounds.width * scale)) * 100;
            style.right = `${percentage}%`;
        }
    }
    
    if (plan.bottom !== undefined) {
        if (typeof plan.bottom === 'string' && plan.bottom.includes('%')) {
            style.bottom = plan.bottom;
        } else if (typeof plan.bottom === 'number') {
            const scaledBottom = plan.bottom * verticalPositionScale;
            const percentage = (scaledBottom / (roomBounds.height * scale)) * 100;
            style.bottom = `${percentage}%`;
        }
    }

    // Calculate transform-origin
    const horizontalOrigin = plan.left !== undefined ? 'left' : 
                            plan.right !== undefined ? 'right' : 'center';
    const verticalOrigin = plan.top !== undefined ? 'top' : 
                          plan.bottom !== undefined ? 'bottom' : 'center';
    const transformOrigin = `${horizontalOrigin} ${verticalOrigin}`;

    // Calculate transform
    const transform = elementScale !== 1 ? `scale(${elementScale})` : '';
    
    // Build style string
    let styleString = Object.entries(style)
        .map(([k, v]) => `${k}: ${v}`)
        .join('; ');

    // Lengths along the plan (door/window bars) follow the plan scale, not the element scale
    styleString += `; --shp-length-scale: ${lengthScale}`;

    // Apply custom styles
    if (plan.style) {
        const customStyles = typeof plan.style === 'string'
            ? plan.style
            : Object.entries(plan.style)
                .map(([k, v]) => `${k}: ${v}`)
                .join('; ');

        if (customStyles) {
            styleString += `; ${customStyles}`;
        }
    }

    return {
        style,
        transformOrigin,
        transform,
        styleString
    };
}

/**
 * Calculate room bounding box
 */
export function getRoomBounds(room: Room): { minX: number; minY: number; maxX: number; maxY: number; width: number; height: number } {
    if (!room.boundary || room.boundary.length === 0) {
        return { minX: 0, minY: 0, maxX: 100, maxY: 100, width: 100, height: 100 };
    }
    
    const xs = room.boundary.map(p => p[0]);
    const ys = room.boundary.map(p => p[1]);
    
    const minX = Math.min(...xs);
    const minY = Math.min(...ys);
    const maxX = Math.max(...xs);
    const maxY = Math.max(...ys);
    
    return {
        minX,
        minY,
        maxX,
        maxY,
        width: maxX - minX,
        height: maxY - minY
    };
}

/**
 * The middle of an icon element on the plan, in the picture's pixels, where the overview places it
 */
export function getIconCenter(plan: PlanConfig, room: Room): Point {
    const { minX, minY, width, height } = getRoomBounds(room);
    const { style } = calculatePositionStyles(plan, 1, 0, { width, height }, 1, 1);
    const along = (start: string | undefined, end: string | undefined, size: number) =>
        start === undefined && end !== undefined
            ? size - parseFloat(end) / 100 * size - ICON_PX / 2
            : parseFloat(start ?? '0') / 100 * size + ICON_PX / 2;
    return { x: minX + along(style.left, style.right, width), y: minY + along(style.top, style.bottom, height) };
}
