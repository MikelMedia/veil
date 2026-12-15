import {
  CustomTermSpec,
  DEFAULT_SETTINGS,
  ExtensionMessage,
  ExtensionSettings,
  SyncedState,
  VaultPair,
} from "./types";

/**
 * Ephemeral in-memory Privacy Vault (RAM only — NEVER written to disk or synced to cloud).
 * Only non-sensitive user preferences (profileId, toggles, theme) are stored in chrome.storage.local.
 */
let settings: ExtensionSettings = { ...DEFAULT_SETTINGS };
const vaultByToken = new Map<string, VaultPair>();
const customTerms: CustomTermSpec[] = [];
let protectedCount = 0;

async function loadSettings(): Promise<ExtensionSettings> {
  try {
    const res = await chrome.storage.local.get("veil_ext_settings");
    if (res?.veil_ext_settings && typeof res.veil_ext_settings === "object") {
      settings = { ...DEFAULT_SETTINGS, ...(res.veil_ext_settings as Partial<ExtensionSettings>) };
    }
  } catch {
    // ignore storage errors
  }
  return settings;
}

function getSyncedState(): SyncedState {
  return {
    settings: { ...settings },
    vault: Array.from(vaultByToken.values()),
    customTerms: [...customTerms],
    protectedCount,
  };
}

async function broadcastState(): Promise<void> {
  const payload: ExtensionMessage = { type: "VEIL_STATE_PUSH", state: getSyncedState() };
  try {
    const tabs = await chrome.tabs.query({});
    for (const tab of tabs) {
      if (tab.id !== undefined) {
        chrome.tabs.sendMessage(tab.id, payload).catch(() => {
          // tab doesn't have our content script
        });
      }
    }
  } catch {
    // ignore query error
  }
  chrome.runtime.sendMessage(payload).catch(() => {
    // sidepanel not open
  });
}

chrome.runtime.onInstalled.addListener(() => {
  loadSettings();
  chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  loadSettings();
  chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch(() => {});
});

// Ensure action icon opens Side Panel immediately
chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch(() => {});

chrome.runtime.onMessage.addListener((msg: ExtensionMessage, sender, sendResponse) => {
  (async () => {
    await loadSettings();

    if (msg.type === "VEIL_OPEN_SIDEPANEL") {
      try {
        const winId = sender.tab?.windowId;
        if (winId !== undefined) {
          await chrome.sidePanel.open({ windowId: winId });
        }
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: String(err) });
      }
      return;
    }

    if (msg.type === "VEIL_GET_STATE") {
      sendResponse({ ok: true, state: getSyncedState() });
      return;
    }

    if (msg.type === "VEIL_UPDATE_SETTINGS") {
      settings = { ...settings, ...msg.patch };
      await chrome.storage.local.set({ veil_ext_settings: settings });
      await broadcastState();
      sendResponse({ ok: true, state: getSyncedState() });
      return;
    }

    if (msg.type === "VEIL_REGISTER_PAIRS") {
      for (const pair of msg.pairs) {
        if (pair.token && pair.real) {
          vaultByToken.set(pair.token, pair);
        }
      }
      if (msg.customTerms) {
        for (const ct of msg.customTerms) {
          if (!customTerms.some((x) => x.term.toLowerCase() === ct.term.toLowerCase())) {
            customTerms.push(ct);
          }
        }
      }
      if (msg.deltaProtected && msg.deltaProtected > 0) {
        protectedCount += msg.deltaProtected;
      }
      await broadcastState();
      sendResponse({ ok: true, state: getSyncedState() });
      return;
    }

    if (msg.type === "VEIL_CLEAR_VAULT") {
      vaultByToken.clear();
      customTerms.length = 0;
      protectedCount = 0;
      await broadcastState();
      sendResponse({ ok: true, state: getSyncedState() });
      return;
    }

    sendResponse({ ok: false });
  })();
  return true;
});
