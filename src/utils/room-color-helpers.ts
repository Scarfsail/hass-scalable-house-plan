import type { HomeAssistant } from "../../types/ha";
import type { Room, EntityConfig } from "../cards/types";
import type { ScalableHousePlanConfig } from "../cards/scalable-house-plan";

/**
 * Result of dynamic color calculation
 */
export interface DynamicColorResult {
    color: string;
    type: 'motion' | 'ambient_lights' | 'lights' | 'default' | 'transparent';
    activeTypes: ('motion' | 'ambient_lights' | 'lights' | 'default')[];  // All active states, not just priority
}

/**
 * Gradient definition for radial gradient
 */
export interface GradientDefinition {
    id: string;
    cx: string;
    cy: string;
    innerColor: string;
    outerColor: string;
}

/**
 * Cached entity IDs for performance optimization
 */
export interface CachedEntityIds {
    motionSensors: string[];
    occupancySensors: string[];
    ambientLights: string[];
    lights: string[];
    all: string[];
}

/**
 * Calculate polygon center point from boundary coordinates
 */
export function calculatePolygonCenter(boundary: [number, number][]): { x: number; y: number } {
    const sumX = boundary.reduce((sum, point) => sum + point[0], 0);
    const sumY = boundary.reduce((sum, point) => sum + point[1], 0);
    
    return {
        x: sumX / boundary.length,
        y: sumY / boundary.length
    };
}

/**
 * The parts of the horizontal line at `y` that are inside the polygon, as [from, to]
 */
function getHorizontalSpans(boundary: [number, number][], y: number): [number, number][] {
    const crossings = boundary.flatMap(([x1, y1], index) => {
        const [x2, y2] = boundary[(index + 1) % boundary.length];
        return (y1 <= y) === (y2 <= y) ? [] : [x1 + (y - y1) / (y2 - y1) * (x2 - x1)];
    }).sort((a, b) => a - b);
    return crossings.flatMap((to, index): [number, number][] => index % 2 ? [[crossings[index - 1], to]] : []);
}

/**
 * Calculate the point for a room's label: the polygon center, or when that is outside
 * (an L-shaped room) the middle of the largest horizontal strip between two vertices
 */
export function calculatePolygonLabelPoint(boundary: [number, number][]): { x: number; y: number } {
    const center = calculatePolygonCenter(boundary);
    if (getHorizontalSpans(boundary, center.y).some(([from, to]) => from <= center.x && center.x <= to)) return center;

    let point = center;
    let largest = 0;
    const ys = boundary.map(([, y]) => y).sort((a, b) => a - b);
    for (let i = 1; i < ys.length; i++) {
        const y = (ys[i - 1] + ys[i]) / 2;
        for (const [from, to] of getHorizontalSpans(boundary, y)) {
            const size = (to - from) * (ys[i] - ys[i - 1]);
            if (size > largest) {
                largest = size;
                point = { x: (from + to) / 2, y };
            }
        }
    }
    return point;
}

/**
 * Adjust opacity of rgba color string
 */
export function adjustOpacity(rgbaColor: string, opacity: number): string {
    // Match rgba pattern: rgba(r, g, b, a)
    const match = rgbaColor.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*[\d.]+)?\)/);
    if (!match) return rgbaColor;

    return `rgba(${match[1]}, ${match[2]}, ${match[3]}, ${opacity})`;
}

/**
 * Extract alpha channel from rgba/rgb color string.
 * Returns the alpha value (0.0–1.0), defaulting to 1.0 if absent or unparseable.
 */
export function extractAlpha(rgbaColor: string): number {
    const match = rgbaColor.match(/rgba?\(\d+,\s*\d+,\s*\d+(?:,\s*([\d.]+))?\)/);
    if (!match || match[1] === undefined) return 1.0;
    const alpha = parseFloat(match[1]);
    return isNaN(alpha) ? 1.0 : Math.max(0, Math.min(1, alpha));
}

/**
 * Create gradient definition for SVG rendering
 */
export function createGradientDefinition(
    baseColor: string,
    gradientId: string,
    centerX: number,
    centerY: number,
    bounds: { minX: number; minY: number; width: number; height: number }
): GradientDefinition {
    // Calculate center as percentage of room bounds
    const cx = ((centerX - bounds.minX) / bounds.width * 100).toFixed(1);
    const cy = ((centerY - bounds.minY) / bounds.height * 100).toFixed(1);
    
    // cat4: honor user-configured alpha; inner = baseColor as-is, outer = 25% of inner alpha
    const outerColor = adjustOpacity(baseColor, extractAlpha(baseColor) * 0.25);
    
    return {
        id: gradientId,
        cx: `${cx}%`,
        cy: `${cy}%`,
        innerColor: baseColor,
        outerColor
    };
}

/**
 * Check if entity should be excluded from dynamic color evaluation
 */
function isEntityExcluded(entityConfig: EntityConfig): boolean {
    if (typeof entityConfig === 'string') return false;
    return entityConfig.plan?.disable_dynamic_color === true;
}

/**
 * Check if any motion/occupancy sensors are active using cached entity IDs
 * This is the optimized version that avoids calling getRoomEntities
 * Uses timestamp-based delay checking instead of timers
 */
export function hasActiveMotionOrOccupancy(
    hass: HomeAssistant,
    cachedIds: CachedEntityIds,
    delaySeconds: number
): boolean {
    const now = Date.now();
    
    // Check motion sensors (active if on OR changed to off within delay period)
    for (const entityId of cachedIds.motionSensors) {
        const stateObj = hass.states[entityId];
        if (!stateObj) continue;
        
        const state = stateObj.state;
        
        // Motion detected: sensor is currently on
        if (state === 'on') {
            return true;
        }
        
        // Motion delay: sensor is off but changed recently (within delay period)
        if (state === 'off') {
            const lastChanged = new Date(stateObj.last_changed).getTime();
            const secondsSinceChange = (now - lastChanged) / 1000;
            
            if (secondsSinceChange < delaySeconds) {
                return true;
            }
        }
    }
    
    // Check occupancy sensors (no delay, just current state)
    for (const entityId of cachedIds.occupancySensors) {
        const state = hass.states[entityId]?.state;
        if (state === 'on') {
            return true;
        }
    }
    
    return false;
}

/**
 * Check if any lights are on using cached entity IDs
 * This is the optimized version that avoids calling getRoomEntities
 */
export function hasActiveLights(
    hass: HomeAssistant,
    cachedIds: CachedEntityIds
): boolean {
    for (const entityId of cachedIds.lights) {
        const state = hass.states[entityId]?.state;
        if (state === 'on') {
            return true;
        }
    }
    return false;
}

/**
 * Check if any ambient lights are on using cached entity IDs
 * This is the optimized version that avoids calling getRoomEntities
 */
export function hasActiveAmbientLights(
    hass: HomeAssistant,
    cachedIds: CachedEntityIds
): boolean {
    for (const entityId of cachedIds.ambientLights) {
        const state = hass.states[entityId]?.state;
        if (state === 'on') {
            return true;
        }
    }
    return false;
}

/**
 * Calculate dynamic room color based on entity states (optimized with cached entity IDs)
 * Uses cached entity IDs to avoid expensive getRoomEntities calls on every render
 * 
 * Precedence: Motion/Occupancy > Lights > Ambient Lights > Default
 */
export function calculateDynamicRoomColor(
    hass: HomeAssistant,
    room: Room,
    config: ScalableHousePlanConfig | undefined,
    cachedIds: CachedEntityIds
): DynamicColorResult {
    // Check if room has dynamic colors disabled
    if (room.disable_dynamic_color === true) {
        return { color: 'transparent', type: 'transparent', activeTypes: [] };
    }
    
    // Check if global show_room_backgrounds is enabled (debugging mode)
    if (config?.show_room_backgrounds === true) {
        return { color: room.color || 'transparent', type: 'transparent', activeTypes: [] };
    }
    
    // Get configured colors with defaults
    // cat4: defaults updated to 0.20 so unmodified configs produce the same visual after the alpha fix
    const motionColor = config?.dynamic_colors?.motion_occupancy || 'rgba(135, 206, 250, 0.20)';
    const lightsColor = config?.dynamic_colors?.lights || 'rgba(255, 245, 170, 0.20)';
    const ambientLightsColor = config?.dynamic_colors?.ambient_lights || 'rgba(220, 180, 255, 0.20)';
    const defaultColor = config?.dynamic_colors?.default || 'rgba(100, 100, 100, 0.20)';
    const delaySeconds = config?.dynamic_colors?.motion_delay_seconds ?? 60;
    
    // Check all states (do all checks once to build complete picture)
    const hasMotion = hasActiveMotionOrOccupancy(hass, cachedIds, delaySeconds);
    const hasLights = hasActiveLights(hass, cachedIds);
    const hasAmbientLights = hasActiveAmbientLights(hass, cachedIds);
    
    // Build list of all active types
    const activeTypes: ('motion' | 'ambient_lights' | 'lights' | 'default')[] = [];
    if (hasMotion) activeTypes.push('motion');
    if (hasLights) activeTypes.push('lights');
    if (hasAmbientLights) activeTypes.push('ambient_lights');
    
    // Determine primary color based on priority: Motion > Lights > Ambient Lights > Default
    if (hasMotion) {
        return { color: motionColor, type: 'motion', activeTypes };
    }
    if (hasLights) {
        return { color: lightsColor, type: 'lights', activeTypes };
    }
    if (hasAmbientLights) {
        return { color: ambientLightsColor, type: 'ambient_lights', activeTypes };
    }
    
    // Default (idle) — cat1: transparent by default, opt in via show_idle_overlay
    if (!(config?.dynamic_colors?.show_idle_overlay ?? false)) {
        return { color: 'transparent', type: 'transparent', activeTypes };
    }
    activeTypes.push('default');
    return { color: defaultColor, type: 'default', activeTypes };
}
