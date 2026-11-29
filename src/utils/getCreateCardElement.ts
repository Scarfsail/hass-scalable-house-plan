import type { LovelaceCard, LovelaceCardConfig } from "../../types/ha";

export type CreateCardElement = ((config: LovelaceCardConfig) => LovelaceCard) | null;

export async function getCreateCardElement(): Promise<CreateCardElement> {
    if ((window as any).loadCardHelpers) {
        const helpers = await (window as any).loadCardHelpers() as { createCardElement(config: LovelaceCardConfig): LovelaceCard }
        return helpers.createCardElement;
    }
    return null;
}