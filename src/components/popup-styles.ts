import { css } from "lit";

/** A panel in the middle of the screen over a blurred backdrop, opened by the main card. */
export const popupStyles = css`
    :host {
        position: fixed;
        inset: 0;
        z-index: 10;
        display: flex;
        align-items: center;
        justify-content: center;
    }

    .backdrop {
        position: absolute;
        inset: 0;
        backdrop-filter: blur(8px) brightness(0.7);
        -webkit-backdrop-filter: blur(8px) brightness(0.7);
        background: rgba(0, 0, 0, 0.3);
        cursor: pointer;
    }

    .panel {
        position: relative;
        width: min(360px, calc(100vw - 32px));
        box-sizing: border-box;
        padding: 16px;
        border-radius: var(--ha-card-border-radius, 12px);
        background: var(--card-background-color, #1c1c1c);
        color: var(--primary-text-color);
        box-shadow: 0 8px 32px rgba(0, 0, 0, 0.5);
        display: flex;
        flex-direction: column;
        gap: 10px;
        font-size: 14px;
    }

    .header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        font-size: 18px;
        font-weight: 500;
    }

    .close {
        border: none;
        background: none;
        color: var(--secondary-text-color);
        font-size: 18px;
        cursor: pointer;
        padding: 0 4px;
    }

    .secondary {
        color: var(--secondary-text-color);
    }
`;
