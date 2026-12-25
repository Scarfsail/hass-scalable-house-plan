/**
 * The Home Assistant frontend types the card uses, vendored from
 * home-assistant/frontend (`src/types.ts` and the modules it names below) and
 * trimmed to the members the card reads. The websocket types come from
 * `home-assistant-js-websocket`, as they do in HA itself.
 */
import type {
  Connection,
  Context,
  HassConfig,
  HassEntities,
  HassEntity,
  HassServiceTarget,
  MessageBase,
} from "home-assistant-js-websocket";

/** `data/entity/entity_registry.ts`. */
export interface EntityRegistryDisplayEntry {
  entity_id: string;
  device_id?: string;
  area_id?: string;
  /** The entity's own name; HA omits it for a device's main entity. */
  name?: string;
  hidden?: boolean;
  entity_category?: "config" | "diagnostic";
}

/** `data/device/device_registry.ts`. */
export interface DeviceRegistryEntry {
  area_id: string | null;
}

/** `data/area/area_registry.ts`. */
export interface AreaRegistryEntry {
  name: string;
  icon: string | null;
}

/** `types.ts`. */
export interface CurrentUser {
  id: string;
  is_owner: boolean;
  is_admin: boolean;
  name: string;
}

export interface ServiceCallResponse<T = any> {
  context: Context;
  response?: T;
}

export interface HomeAssistant {
  connection: Connection;
  connected: boolean;
  states: HassEntities;
  entities: Record<string, EntityRegistryDisplayEntry>;
  devices: Record<string, DeviceRegistryEntry>;
  areas: Record<string, AreaRegistryEntry>;
  config: HassConfig;
  user?: CurrentUser;
  language: string;
  locale: { language: string };
  localize(key: string, values?: Record<string, any>): string;
  callService<T = any>(
    domain: string,
    service: string,
    serviceData?: Record<string, any>,
    target?: HassServiceTarget,
    notifyOnError?: boolean,
    returnResponse?: boolean,
  ): Promise<ServiceCallResponse<T>>;
  callApi<T>(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    parameters?: Record<string, any>,
    headers?: Record<string, string>,
  ): Promise<T>;
  callWS<T>(msg: MessageBase): Promise<T>;
  formatEntityState(stateObj: HassEntity, state?: string): string;
  formatEntityAttributeValue(stateObj: HassEntity, attribute: string, value?: any): string;
  formatEntityName?(
    stateObj: HassEntity,
    type:
      | string
      | { type: "entity" | "device" | "area" | "floor" }
      | { type: "text"; text: string }
      | Array<{ type: "entity" | "device" | "area" | "floor" } | { type: "text"; text: string }>
      | undefined,
  ): string;
}

/** `data/lovelace/config/card.ts`. */
export interface LovelaceCardConfig {
  type: string;
  [key: string]: any;
}

/** `panels/lovelace/types.ts`. */
export interface LovelaceCard extends HTMLElement {
  hass?: HomeAssistant;
  getCardSize(): number | Promise<number>;
  setConfig(config: LovelaceCardConfig): void;
}

export interface LovelaceCardEditor extends HTMLElement {
  hass?: HomeAssistant;
  setConfig(config: LovelaceCardConfig): void;
}
