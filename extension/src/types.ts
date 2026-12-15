export interface VaultPair {
  token: string;
  real: string;
  kind: string;
}

export interface CustomTermSpec {
  term: string;
  kind: string;
}

export interface ExtensionSettings {
  profileId: string;
  autoProtect: boolean;
  autoRehydrate: boolean;
  screenShare: boolean;
  theme: "light" | "dark" | "system";
}

export const DEFAULT_SETTINGS: ExtensionSettings = {
  profileId: "max",
  autoProtect: true,
  autoRehydrate: true,
  screenShare: false,
  theme: "system",
};

export interface SyncedState {
  settings: ExtensionSettings;
  vault: VaultPair[];
  customTerms: CustomTermSpec[];
  protectedCount: number;
}

export type ExtensionMessage =
  | { type: "VEIL_OPEN_SIDEPANEL" }
  | { type: "VEIL_GET_STATE" }
  | { type: "VEIL_UPDATE_SETTINGS"; patch: Partial<ExtensionSettings> }
  | { type: "VEIL_REGISTER_PAIRS"; pairs: VaultPair[]; customTerms?: CustomTermSpec[]; deltaProtected?: number }
  | { type: "VEIL_CLEAR_VAULT" }
  | { type: "VEIL_STATE_PUSH"; state: SyncedState }
  | { type: "VEIL_INJECT_TEXT"; text: string }
  | { type: "VEIL_INJECT_FILE"; filename: string; mimeType: string; bytes: number[]; fallbackText: string }
  | { type: "VEIL_PROTECT_CURRENT_INPUT" }
  | { type: "VEIL_REHYDRATE_NOW" }
  | { type: "VEIL_PING_SITE" };
