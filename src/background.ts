import { registerNativePackTracking } from "./native-pack-store.js";
import { registerAppleTranslation } from "./apple-translation-background.js";
registerAppleTranslation();
import {
  supportsConfigurationSync,
  hostPermissionPattern,
  isSafari,
  requiresDirectPermissionRequest,
  canOpenPermissionPopup,
  websiteResourcePermissions,
} from "./browser.js";
import {
  translationEngine,
  validateTranslationEngine,
  translationEngineSupported,
  MICROSOFT_ORIGIN,
} from "./translation-engine.js";
import { microsoftTranslate } from "./microsoft-translation.js";
import { nativeTranslationPort } from "./native-translation-port.js";
import { configurationStorage } from "./extension-storage.js";
import { createSecretRedactor } from "./redaction.js";
import { ConfigurationSync } from "./config-sync.js";
import { resolveLocale } from "./locale.js";
import { trackRecentTabs, switchRecentTab } from "./recent-tabs.js";
import { RequestScheduler } from "./scheduler.js";
import { callDecision } from "./decision.js";
import {
  validateCandidates,
  lightsDecisionInput,
  lightsEffect,
  lightsCacheKey,
} from "./lights-decision.js";
import type { LightCandidate, LightDecision } from "./lights-decision.js";
import { resolveWebsite, updateWebsite, websiteHostname } from "./website.js";
import {
  hasOutputLanguage,
  requiresInstructions,
  resolveOutputLanguage,
  DEFAULT_OUTPUT_LENGTH,
  OUTPUT_LENGTH_PROMPTS,
} from "./prompts.js";
import type {
  Action,
  Settings,
  Connection,
  RequestMessage,
  ProcessPayload,
  PublicConfig,
  UsageSource,
  UsageRecord,
  UsageDetails,
  Tokens,
  UsageUpdate,
} from "./types.js";
import type { ModelCall } from "./providers.js";
import {
  initialize,
  readStore,
  snapshot,
  mutate,
  publicSettings,
  addCollection,
  resetStore,
} from "./store.js";
import {
  endpoint,
  modelsEndpoint,
  listModels,
  reasoningBody,
  connectionPurpose,
  defaultConnectionKey,
  connectionAvailable,
  DECISION_MODELS_ENABLED,
  callModel,
  ModelError,
  modelError,
} from "./providers.js";
import { createProcessor, processingPolicy } from "./processor.js";
import { IndexedResultCache } from "./cache.js";
import {
  addUsage,
  listUsage,
  getUsageDetails,
  usageOverview,
  clearUsage,
} from "./usage-store.js";
import { actionLimitError, isPresetAction } from "./action-policy.js";
import { hasSameLanguages, validateTranslationScope } from "./translation.js";
const resultCache = new IndexedResultCache();
const processContent = createProcessor(resultCache);
let resetting: Promise<boolean> | undefined;
let resetGeneration = 0;
const requests = new Set<Promise<unknown>>();
const processJobs = new Map<
  chrome.runtime.Port,
  {
    controller: AbortController;
    done: Promise<void>;
  }
>();
import { localizeAction, messages, usesPresetDefaults } from "./copy.js";
const extensionOrigin = chrome.runtime.getURL("");
const trusted = (sender: chrome.runtime.MessageSender | undefined) =>
  sender?.id === chrome.runtime.id && sender.url?.startsWith(extensionOrigin);
const localeOf = (settings: Settings) =>
  resolveLocale(settings.preferences.locale);
const resolveAction = (action: Action | undefined, settings: Settings) =>
  action ? localizeAction(action, localeOf(settings)) : undefined;
function validateOutputLanguage(
  value: string | undefined,
  allowInstruction = false,
) {
  if (
    value !== undefined &&
    value !== "interface" &&
    !(allowInstruction && value === "instruction") &&
    (value === "auto" || !Object.hasOwn(messages.en.languages, value))
  )
    throw new ModelError("invalidAction");
}
function validateOutputLength(value: string | undefined) {
  if (value !== undefined && !Object.hasOwn(OUTPUT_LENGTH_PROMPTS, value))
    throw new ModelError("invalidAction");
}
const publicConfig = (settings: Settings): PublicConfig => ({
  ...publicSettings(settings),
  actions: settings.actions.map((a) => resolveAction(a, settings)!),
  // Locale formatters are local functions, not part of the wire payload.
  // Chrome omits them during JSON serialization; Firefox rejects them.
  strings: Object.fromEntries(
    Object.entries(messages[localeOf(settings)].real).filter(
      ([, value]) => typeof value !== "function",
    ),
  ) as PublicConfig["strings"],
});
// Eligibility follows the top-level website, even for related about/data/blob
// frames. All URL/frame fields here are supplied by Chrome, never by a message.
function lightsWebsite(sender: chrome.runtime.MessageSender): string {
  const top = sender.tab?.url || (sender.frameId === 0 ? sender.url : "") || "";
  const frame = sender.url || "";
  if (
    sender.tab?.id === undefined ||
    !/^https?:\/\//i.test(top) ||
    !(
      /^https?:\/\//i.test(frame) ||
      (Boolean(sender.frameId) &&
        /^(about:(blank|srcdoc)(?:[?#]|$)|blob:|data:)/i.test(frame))
    )
  )
    throw new ModelError("notAllowed");
  return top;
}
async function ensureLights(tabId: number) {
  // A normal settings acknowledgement may come from content.js instead. Probe
  // the lights controller explicitly before recovering a missing receiver.
  const status = await chrome.tabs
    .sendMessage(tabId, { type: "lights.status" }, { frameId: 0 })
    .catch(() => null);
  if (status) return;
  await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    files: ["lights.js"],
  });
  // The controller replies after reading and applying the saved configuration.
  await chrome.tabs.sendMessage(
    tabId,
    { type: "lights.status" },
    { frameId: 0 },
  );
}
async function broadcastSettings(
  settings: Settings,
  recoverLightsFor?: string,
  sourceTabId?: number,
  reset = false,
) {
  const config = publicConfig(settings);
  await Promise.all(
    (await chrome.tabs.query({}))
      .filter((tab) => tab.id !== undefined)
      .map((tab) => {
        const update = (async () => {
          await chrome.tabs
            .sendMessage(tab.id!, { type: "settings.updated", config, reset })
            .catch(() => {});
          if (
            recoverLightsFor !== undefined &&
            /^https?:\/\//i.test(tab.url || "") &&
            websiteHostname(tab.url!) === recoverLightsFor
          )
            // Closed/restricted tabs must not prevent other pages from syncing.
            await ensureLights(tab.id!).catch(() => {});
        })();
        // Persistence must not wait for acknowledgements from unrelated pages.
        // A website control still waits for its own page to apply the change.
        if (tab.id === sourceTabId) return update;
      }),
  );
  return config;
}
const failure = (caught: unknown) => {
  const error = modelError(caught);
  return {
    ok: false,
    error: error.code,
    detail: error.message !== error.code ? error.message : "",
  };
};
async function inject(tabId: number | undefined) {
  if (tabId === undefined) throw new ModelError("notAllowed");
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ["extract.js", "content.js"],
  });
  // Bundled classic scripts start initialization asynchronously. Wait for the
  // shared controller promise before delivering the action to its listener.
  const [controller] = await chrome.scripting.executeScript({
    target: { tabId },
    func: async () => {
      try {
        if (!globalThis.__pagework) return { ready: false, detail: "" };
        await globalThis.__pagework;
        return { ready: true, detail: "" };
      } catch (error) {
        return {
          ready: false,
          detail: error instanceof Error ? error.message : String(error),
        };
      }
    },
  });
  if (!controller?.result?.ready)
    throw new ModelError("extensionDisconnected", controller?.result?.detail);
  return tabId;
}
async function openSettings(tabId: number | undefined, route = "home") {
  await chrome.tabs.create({
    url: chrome.runtime.getURL(
      `index.html${tabId ? `?tab=${tabId}` : ""}#${route}`,
    ),
  });
}
async function authorizePagePermission(
  tab: chrome.tabs.Tab,
  feature: "translation" | "lights",
  pageUrl = "",
) {
  const permissions =
    feature === "lights"
      ? websiteResourcePermissions(pageUrl)
      : { origins: [MICROSOFT_ORIGIN] };
  // Chromium forwards the click activation with the message.
  if (!requiresDirectPermissionRequest)
    return chrome.permissions.request(permissions);
  if (await chrome.permissions.contains(permissions)) return true;
  const url = new URL(chrome.runtime.getURL("page-permission.html"));
  url.searchParams.set("feature", feature);
  if (isSafari && feature === "lights")
    url.searchParams.set("site", new URL(pageUrl).origin);
  if (await canOpenPermissionPopup())
    return authorizeFromPopup(tab, url, permissions);
  const permissionTab = await chrome.tabs.create({
    url: url.href,
    openerTabId: tab.id,
  });
  const id = permissionTab.id!;
  return new Promise<boolean>((resolve, reject) => {
    const closed = (tabId: number) => {
      if (tabId !== id) return;
      chrome.tabs.onRemoved.removeListener(closed);
      chrome.permissions.contains(permissions).then(resolve, reject);
    };
    chrome.tabs.onRemoved.addListener(closed);
    void chrome.tabs.get(id).catch(() => closed(id));
  });
}
let popupAuthorization: { url: string; result: Promise<boolean> } | undefined;
function authorizeFromPopup(
  tab: chrome.tabs.Tab,
  url: URL,
  permissions: chrome.permissions.Permissions,
) {
  if (popupAuthorization)
    return popupAuthorization.url === url.href
      ? popupAuthorization.result
      : false;
  const tabId = tab.id!;
  const popup = new URL(url);
  popup.hash = crypto.randomUUID();
  const result = (async () => {
    const original = await chrome.action.getPopup({ tabId });
    const restorePopup =
      original && new URL(original, url).pathname === url.pathname
        ? (chrome.runtime.getManifest().action?.default_popup ?? "")
        : original;
    await chrome.action.setPopup({ tabId, popup: popup.href });
    try {
      if (!(await chrome.tabs.get(tabId)).active) return false;
      return await new Promise<boolean>((resolve, reject) => {
        const popupLoadTimeoutMs = 5000;
        const permissionResponseTimeoutMs = 60000;
        let settled = false;
        let timeout = setTimeout(() => finish(false), popupLoadTimeoutMs);
        let permissionPort: chrome.runtime.Port | undefined;
        function cleanUp() {
          settled = true;
          clearTimeout(timeout);
          chrome.runtime.onConnect.removeListener(connect);
          chrome.permissions.onAdded.removeListener(granted);
          permissionPort?.disconnect();
        }
        function finish(value: boolean) {
          if (settled) return;
          cleanUp();
          resolve(value);
        }
        function granted(added: chrome.permissions.Permissions) {
          if (!added.origins?.length) return;
          void chrome.permissions.contains(permissions).then((allowed) => {
            if (allowed) finish(true);
          });
        }
        function connect(port: chrome.runtime.Port) {
          if (
            port.name !== popup.hash ||
            port.sender?.id !== chrome.runtime.id ||
            port.sender.url !== popup.href
          )
            return;
          clearTimeout(timeout);
          chrome.runtime.onConnect.removeListener(connect);
          permissionPort = port;
          let requested = false;
          port.onMessage.addListener((message) => {
            if (settled) return;
            if (typeof message === "boolean") finish(message);
            else if (message === "keep-alive" && isSafari) {
              // WebKit counts messages sent by the background as activity.
              port.postMessage({ type: "keep-alive" });
            } else if (message === "requesting" || message === "idle") {
              requested = message === "requesting";
            }
          });
          port.onDisconnect.addListener(() => {
            permissionPort = undefined;
            if (settled) return;
            if (!requested) finish(false);
            // The browser prompt can outlive the toolbar popup.
            else
              timeout = setTimeout(
                () => finish(false),
                permissionResponseTimeoutMs,
              );
          });
        }
        chrome.permissions.onAdded.addListener(granted);
        chrome.runtime.onConnect.addListener(connect);
        chrome.action.openPopup({ windowId: tab.windowId }).catch((error) => {
          cleanUp();
          reject(error);
        });
      });
    } finally {
      // A closed tab discards its override automatically.
      await chrome.action
        .setPopup({ tabId, popup: restorePopup })
        .catch(() => {});
    }
  })().finally(() => {
    popupAuthorization = undefined;
  });
  popupAuthorization = { url: url.href, result };
  return result;
}
function assertTrusted(sender: chrome.runtime.MessageSender) {
  if (!trusted(sender)) throw new ModelError("notAllowed");
}
async function connectionFor(settings: Settings, id: string | undefined) {
  const connection = settings.connections.find(
    (c) => c.id === (id === "default" ? settings.defaultConnection : id),
  );
  if (!connection?.id || connectionPurpose(connection) !== "generation")
    throw new ModelError("noConnection");
  return connection;
}
let selectionMenuUpdate = Promise.resolve();
function syncSelectionMenu() {
  // Menu rebuilds must stay ordered when action and language saves overlap.
  const update = selectionMenuUpdate
    .catch(() => {})
    .then(async () => {
      const { settings } = await readStore();
      const create = (item: chrome.contextMenus.CreateProperties) =>
        new Promise<void>((resolve, reject) => {
          chrome.contextMenus.create(item, () => {
            if (chrome.runtime.lastError)
              reject(new Error(chrome.runtime.lastError.message));
            else resolve();
          });
        });
      await new Promise<void>((resolve, reject) => {
        chrome.contextMenus.removeAll(() => {
          if (chrome.runtime.lastError)
            reject(new Error(chrome.runtime.lastError.message));
          else resolve();
        });
      });
      await create({
        id: "selection",
        title: messages[localeOf(settings)].real.processSelection,
        contexts: ["selection"],
        enabled: settings.actions.length > 0,
      });
      for (const action of settings.actions) {
        await create({
          id: `selection:${action.id}`,
          parentId: "selection",
          title: resolveAction(action, settings)!.name,
          contexts: ["selection"],
        });
      }
    });
  selectionMenuUpdate = update;
  return update;
}
const configurationSync = supportsConfigurationSync
  ? new ConfigurationSync({
      storage: configurationStorage,
      mutate,
      applied: async () => {
        await syncSelectionMenu();
        await broadcastSettings((await readStore()).settings);
        await chrome.runtime
          .sendMessage({ type: "sync.applied" })
          .catch(() => {});
      },
    })
  : null;
configurationSync?.start();
chrome.runtime.onInstalled.addListener(async (details) => {
  await initialize();
  const registrations = await chrome.scripting.getRegisteredContentScripts();
  const sites = registrations
    .filter((script) => script.id.startsWith("site-"))
    .map((script) => script.id);
  if (sites.length)
    await chrome.scripting.unregisterContentScripts({ ids: sites });
  await syncSelectionMenu();
  if (details.reason === "update") {
    const tabs = await chrome.tabs.query({
      url: ["http://*/*", "https://*/*"],
    });
    await Promise.all(
      tabs.map(async (tab) => {
        if (tab.id === undefined || !tab.url) return;
        const origin = hostPermissionPattern(tab.url);
        if (await chrome.permissions.contains({ origins: [origin] }))
          await inject(tab.id).catch(() => {});
      }),
    );
  }
});
chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (
    info.parentMenuItemId !== "selection" ||
    typeof info.menuItemId !== "string" ||
    tab?.id === undefined ||
    !info.selectionText?.trim()
  )
    return;
  try {
    await initialize();
    const { settings } = await readStore();
    const action = settings.actions.find(
      (action) => `selection:${action.id}` === info.menuItemId,
    );
    if (!action) return;
    await inject(tab.id);
    await chrome.tabs.sendMessage(tab.id, {
      type: "selection.process",
      actionId: action.id,
      text: info.selectionText,
    });
  } catch (error) {
    console.error("Aside could not open the selection panel:", error);
  }
});
trackRecentTabs();
chrome.commands.onCommand.addListener(async (command, sourceTab) => {
  if (command === "switch-recent-tab") {
    await switchRecentTab(sourceTab?.windowId);
    return;
  }
  if (command !== "quick-question" && command !== "text-translate") return;
  const tab =
    sourceTab ||
    (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
  if (tab?.id === undefined || !/^https?:\/\//i.test(tab.url || "")) return;
  try {
    await initialize();
    const { settings } = await readStore();
    const kind = command === "text-translate" ? "translate" : "qa";
    const actionId = settings.actions.find(
      (action) => action.kind === kind,
    )?.id;
    if (!actionId) {
      await openSettings(tab.id, "actions");
      return;
    }
    await inject(tab.id);
    await chrome.tabs.sendMessage(
      tab.id,
      command === "text-translate"
        ? { type: "text-translation.open" }
        : { type: "question.open" },
    );
  } catch (error) {
    // Chrome can also reject injection on protected HTTP(S) pages.
    console.info("Aside could not open the shortcut panel:", error);
  }
});
chrome.runtime.onMessage.addListener(
  (message: RequestMessage, sender, respond) => {
    if (message.type === "settings.reset") {
      if (!trusted(sender)) {
        respond(failure(new ModelError("notAllowed")));
        return false;
      }
      resetting ??= resetExtension().finally(() => {
        resetting = undefined;
      });
      resetting.then(
        (value) => respond({ ok: true, value }),
        (error) => respond(failure(error)),
      );
      return true;
    }
    if (resetting) {
      respond(failure(new ModelError("cancelled")));
      return false;
    }
    if (message.type === "translation.authorize") {
      // Permission prompts may remain open while settings are being reset.
      (async () => {
        if (
          sender.id !== chrome.runtime.id ||
          sender.frameId !== 0 ||
          trusted(sender)
        )
          throw new ModelError("notAllowed");
        lightsWebsite(sender);
        return authorizePagePermission(sender.tab!, "translation");
      })().then(
        (value) => respond({ ok: true, value }),
        (error) => respond(failure(error)),
      );
      return true;
    }
    const request = (async () => {
      if (sender.id !== chrome.runtime.id) throw new ModelError("notAllowed");
      if (message.type === "tab.run" && message.requestMicrosoftPermission) {
        assertTrusted(sender);
        const generation = resetGeneration;
        const originalTab = chrome.tabs
          .get(message.tabId)
          .catch(() => undefined);
        // Chrome may close the popup when showing permission UI. Request before
        // the first await to retain its gesture, and continue in the worker.
        const permissions = { origins: [MICROSOFT_ORIGIN] };
        const granted = requiresDirectPermissionRequest
          ? await chrome.permissions.contains(permissions)
          : await chrome.permissions.request(permissions);
        if (!granted) throw new ModelError("translationPermission");
        const previous = await originalTab;
        const current = await chrome.tabs
          .get(message.tabId)
          .catch(() => undefined);
        if (
          generation !== resetGeneration ||
          !previous ||
          !current ||
          previous.url !== current.url
        )
          throw new ModelError("cancelled");
      }
      if (message.type === "website.update") {
        const fromPage = !trusted(sender);
        let pageUrl = fromPage ? lightsWebsite(sender) : "";
        const tabId = fromPage ? sender.tab?.id : message.tabId;
        if (fromPage) {
          // The floating control can change only its own top-level site's lights.
          if (
            sender.frameId !== 0 ||
            message.tabId !== undefined ||
            !message.patch ||
            Object.keys(message.patch).length !== 1 ||
            !["on", "off", "system"].includes(message.patch.lights as string)
          )
            throw new ModelError("notAllowed");
        }
        if (["on", "system"].includes(message.patch?.lights as string)) {
          if (fromPage && requiresDirectPermissionRequest) {
            const generation = resetGeneration;
            const granted = await authorizePagePermission(
              sender.tab!,
              "lights",
              pageUrl,
            );
            const tab = await chrome.tabs
              .get(sender.tab!.id!)
              .catch(() => null);
            if (
              !granted ||
              generation !== resetGeneration ||
              tab?.url !== pageUrl
            )
              throw new ModelError("cancelled");
          } else {
            // The toolbar popup acquires the permission itself on Safari/Firefox.
            if (isSafari) {
              if (tabId === undefined) throw new ModelError("invalidInput");
              pageUrl = (await chrome.tabs.get(tabId)).url ?? "";
            }
            const permissions = websiteResourcePermissions(pageUrl);
            const granted = requiresDirectPermissionRequest
              ? await chrome.permissions.contains(permissions)
              : await chrome.permissions.request(permissions);
            if (!granted)
              throw new ModelError(
                requiresDirectPermissionRequest
                  ? "lightsPermissionRequired"
                  : "permissionRequired",
              );
          }
        }
        await initialize();
        if (!DECISION_MODELS_ENABLED && message.patch?.enhance === true)
          throw new ModelError("notAllowed");
        const lightsChanged =
          message.patch === null ||
          Object.hasOwn(message.patch, "lights") ||
          Object.hasOwn(message.patch, "enhance");
        let hostname: string | undefined;
        if (lightsChanged) {
          if (tabId === undefined) throw new ModelError("invalidInput");
          hostname = websiteHostname(
            pageUrl || ((await chrome.tabs.get(tabId)).url ?? ""),
          );
        }
        const website = await mutate((data) => {
          updateWebsite(data.settings.website, hostname, message.patch);
          return data.settings.website;
        });
        await broadcastSettings(
          (await readStore()).settings,
          lightsChanged ? hostname : undefined,
          tabId,
        );
        return website;
      }
      await initialize();
      if (message.type === "lights.context") {
        const hostname = websiteHostname(lightsWebsite(sender));
        return { hostname, config: publicConfig((await readStore()).settings) };
      }
      if (message.type === "lights.cancel") {
        lightsWebsite(sender);
        enhancementJobs
          .get(`${sender.tab!.id}:${sender.frameId || 0}`)
          ?.abort();
        return true;
      }
      if (message.type === "lights.cached")
        return cachedLights(message.candidates, sender);
      if (message.type === "lights.enhance")
        return withKeepAlive(() => enhanceLights(message.candidates, sender));
      if (message.type === "lights.proxy") {
        const top = lightsWebsite(sender);
        const website = (await readStore()).settings.website;
        if (resolveWebsite(website, websiteHostname(top)).lights === "off")
          return false;
        await chrome.scripting.executeScript({
          target: { tabId: sender.tab!.id!, frameIds: [sender.frameId || 0] },
          world: "MAIN",
          files: ["lights-proxy.js"],
        });
        return true;
      }
      if (message.type === "lights.fetch") {
        lightsWebsite(sender);
        const url = new URL(message.url);
        if (!/^https?:$/.test(url.protocol) || url.username || url.password)
          throw new ModelError("notAllowed");
        const response = await fetch(url.href, {
          credentials: "omit",
          signal: AbortSignal.timeout(15000),
        });
        const type = response.headers.get("content-type") || "";
        // An upstream failure is not an extension permission denial. Keep its
        // HTTP/type context so the engine reports why this resource was skipped.
        if (!response.ok)
          throw new ModelError(
            "networkError",
            `Lights resource HTTP ${response.status}: ${url.origin}${url.pathname}`,
          );
        if (!/^(text\/css|image\/)/i.test(type))
          throw new ModelError(
            "invalidInput",
            `Lights resource unsupported Content-Type ${type || "(missing)"}: ${url.origin}${url.pathname}`,
          );
        const body = new Uint8Array(await response.arrayBuffer());
        if (body.length > 4 * 1024 * 1024) throw new ModelError("invalidInput");
        if (type.startsWith("text/css"))
          return { body: new TextDecoder().decode(body), type, binary: false };
        let binary = "";
        for (let offset = 0; offset < body.length; offset += 8192)
          binary += String.fromCharCode(
            ...body.subarray(offset, offset + 8192),
          );
        return { body: btoa(binary), type, binary: true };
      }
      if (message.type === "settings.public") {
        const settings = (await readStore()).settings;
        return publicConfig(settings);
      }
      if (message.type === "settings.open") {
        await openSettings(
          sender.tab?.id || message.tabId || undefined,
          message.route === "connections" || message.route === "language-packs"
            ? message.route
            : "home",
        );
        return true;
      }
      if (message.type === "collection.add") return addCollection(message.item);
      if (message.type === "page.status" && sender.tab) {
        chrome.runtime
          .sendMessage({ ...message, tabId: sender.tab.id })
          .catch(() => {});
        return true;
      }
      if (message.type === "actions.save") {
        await mutate((data) => {
          // Content scripts can edit actions, but cannot replace settings or credentials.
          const settings = data.settings;
          const previousCount = settings.actions.length;
          for (const change of message.changes) {
            const index = settings.actions.findIndex((a) => a.id === change.id);
            if ((change.create && index >= 0) || (!change.create && index < 0))
              throw new ModelError("notAllowed");
            if (!change.name?.trim() || typeof change.instruction !== "string")
              throw new ModelError("invalidAction");
            const original: Action =
              index >= 0
                ? resolveAction(settings.actions[index], settings)!
                : {
                    id: change.id,
                    name: "",
                    instruction: "",
                    model: "default",
                    kind: "custom",
                    icon: "spark",
                    mode: "whole",
                    placement: "panel",
                    quick: false,
                  };
            const next = {
              ...original,
              name: index >= 0 ? original.name : change.name.trim(),
              instruction: change.instruction.trim(),
              model: change.model,
              translationEngine:
                change.translationEngine ?? original.translationEngine,
            };
            if (
              translationEngine(next) === "ai" &&
              next.model !== "default" &&
              !settings.connections.some(
                (c) =>
                  c.id === next.model &&
                  c.connected &&
                  connectionPurpose(c) === "generation",
              )
            )
              throw new ModelError("noConnection");
            next.builtin = usesPresetDefaults(next, localeOf(settings));
            if (next.kind === "translate") {
              const languages = messages[localeOf(settings)].languages;
              if (
                !change.sourceLanguage ||
                !(change.sourceLanguage in languages) ||
                !change.targetLanguage ||
                change.targetLanguage === "auto" ||
                (change.targetLanguage !== "interface" &&
                  change.targetLanguage !== "instruction" &&
                  !(change.targetLanguage in languages))
              )
                throw new ModelError("invalidAction");
              next.sourceLanguage = change.sourceLanguage;
              next.targetLanguage = change.targetLanguage;
              if (hasSameLanguages(next, localeOf(settings)))
                throw new ModelError("sameLanguages");
            }
            if (hasOutputLanguage(next)) {
              validateOutputLanguage(change.outputLanguage, true);
              next.outputLanguage = change.outputLanguage || "interface";
            }
            if (next.kind === "qa") {
              validateOutputLength(change.outputLength);
              next.outputLength = change.outputLength || DEFAULT_OUTPUT_LENGTH;
            }
            validateTranslationEngine(next);
            validateTranslationScope(next);
            if (requiresInstructions(next) && !next.instruction)
              throw new ModelError("invalidAction");
            if (next.instruction !== original.instruction)
              delete next.description;
            if (index < 0) settings.actions.push(next);
            else settings.actions[index] = next;
          }
          const limit = actionLimitError(settings.actions, previousCount);
          if (limit) throw new ModelError(limit);
        });
        await syncSelectionMenu();
        return broadcastSettings((await readStore()).settings);
      }
      assertTrusted(sender);
      if (message.type === "snapshot") return snapshot();
      if (message.type.startsWith("sync.")) {
        if (!configurationSync) throw new ModelError("notAllowed");
        if (message.type === "sync.status") return configurationSync.status();
        if (message.type === "sync.connect")
          return configurationSync.connect(
            message.passphrase,
            message.action,
            message.revision,
          );
        if (message.type === "sync.run") return configurationSync.run();
        if (message.type === "sync.stop") return configurationSync.stop();
        if (message.type === "sync.clear") return configurationSync.clear();
      }
      if (message.type === "cache.stats") return resultCache.stats();
      if (message.type === "cache.clear") {
        await resultCache.clear();
        return true;
      }
      if (message.type === "usage.list")
        return listUsage(message.filter, message.before);
      if (message.type === "usage.overview")
        return usageOverview(message.filter);
      if (message.type === "usage.details") return getUsageDetails(message.id);
      if (message.type === "usage.clear") {
        await clearUsage();
        return true;
      }
      if (message.type === "settings.save") {
        if (message.patch?.actions) {
          for (const action of message.patch.actions) {
            validateTranslationEngine(action);
            validateTranslationScope(action);
            if (requiresInstructions(action) && !action.instruction.trim())
              throw new ModelError("invalidAction");
            if (hasOutputLanguage(action))
              validateOutputLanguage(action.outputLanguage, true);
            if (action.kind === "qa") validateOutputLength(action.outputLength);
          }
        }
        await mutate((data) => {
          const actions = message.patch.actions;
          if (actions) {
            const limit = actionLimitError(
              actions,
              data.settings.actions.length,
            );
            if (limit) throw new ModelError(limit);
          }
          if (
            actions &&
            data.settings.actions.some(
              (action) =>
                isPresetAction(action) &&
                !actions.some((next) => next.id === action.id),
            )
          )
            throw new ModelError("presetActionProtected");
          for (const [key, value] of Object.entries(message.patch || {})) {
            if (
              ![
                "actions",
                "appearance",
                "customColors",
                "preferences",
                "defaultConnection",
                "defaultDecisionConnection",
              ].includes(key)
            )
              throw new ModelError("notAllowed");
            if (
              (key === "defaultConnection" ||
                key === "defaultDecisionConnection") &&
              value !== null &&
              !data.settings.connections.some(
                (c) =>
                  c.id === value &&
                  c.connected &&
                  defaultConnectionKey(c) === key,
              )
            )
              throw new ModelError("invalidConnection");
            Object.assign(data.settings, { [key]: value });
          }
          return true;
        });
        if (message.patch.actions || message.patch.preferences)
          await syncSelectionMenu();
        await broadcastSettings((await readStore()).settings);
        return true;
      }
      if (message.type === "collection.remove")
        return mutate((data) => {
          data.collection = data.collection.filter((c) => c.id !== message.id);
          return true;
        });
      if (message.type === "daily.save")
        return mutate(async (data) => {
          validateOutputLanguage(message.daily.outputLanguage);
          if (!message.daily.prompt.trim())
            throw new ModelError("invalidInput");
          const model = message.daily.model || "default";
          if (model !== "default") await connectionFor(data.settings, model);
          data.daily = {
            model,
            prompt: message.daily.prompt,
            outputLanguage: message.daily.outputLanguage || "interface",
            useCollection: Boolean(message.daily.useCollection),
            result: message.daily.result || null,
            date: message.daily.date || null,
          };
          return data.daily;
        });
      if (message.type === "connection.save") {
        if (!connectionAvailable(message.connection))
          throw new ModelError("notAllowed");
        const saved = await mutate((data) => {
          const draft = message.connection;
          endpoint(draft);
          reasoningBody(draft);
          if (
            !Number.isSafeInteger(draft.maxTokens) ||
            draft.maxTokens <= 0 ||
            (draft.openaiCache &&
              !["auto", "explicit"].includes(draft.openaiCache))
          )
            throw new ModelError("invalidConnection");
          if (!draft.name?.trim() || !draft.model?.trim())
            throw new ModelError("invalidConnection");
          if (
            !Array.isArray(draft.models) ||
            !draft.models.some((model) => model.id === draft.model)
          )
            throw new ModelError("modelRequired");
          const next: Connection & { id: string } = {
            id: draft.id || crypto.randomUUID(),
            name: draft.name.trim(),
            url: draft.url.trim(),
            model: draft.model.trim(),
            models: draft.models.map(
              ({ id, name, reasoningEfforts, adaptiveThinking }) => ({
                id,
                name,
                ...(reasoningEfforts !== undefined ? { reasoningEfforts } : {}),
                ...(adaptiveThinking !== undefined ? { adaptiveThinking } : {}),
              }),
            ),
            protocol: draft.protocol,
            maxTokens: Number(draft.maxTokens),
            reasoningEffort: draft.reasoningEffort,
            openaiCache: draft.openaiCache,
            processing: processingPolicy(draft.processing),
            connected: true,
          };
          const index = data.settings.connections.findIndex(
              (c) => c.id === next.id,
            ),
            previousUrl =
              index >= 0 ? data.settings.connections[index].url : next.url;
          if (index < 0) data.settings.connections.push(next);
          else data.settings.connections[index] = next;
          if (typeof message.key === "string")
            data.credentials[next.id] = message.key.trim();
          else if (
            index >= 0 &&
            new URL(draft.url).origin !== new URL(previousUrl).origin
          )
            data.credentials[next.id] = "";
          const defaultKey = defaultConnectionKey(next);
          for (const other of [
            "defaultConnection",
            "defaultDecisionConnection",
          ] as const) {
            if (other !== defaultKey && data.settings[other] === next.id)
              data.settings[other] =
                data.settings.connections.find(
                  (c) => defaultConnectionKey(c) === other,
                )?.id || null;
          }
          if (defaultKey === "defaultDecisionConnection")
            for (const action of data.settings.actions)
              if (action.model === next.id) action.model = "default";
          if (!data.settings[defaultKey]) data.settings[defaultKey] = next.id;
          return next;
        });
        await broadcastSettings((await readStore()).settings);
        return saved;
      }
      if (message.type === "connection.remove") {
        await mutate((data) => {
          data.settings.connections = data.settings.connections.filter(
            (c) => c.id !== message.id,
          );
          delete data.credentials[message.id];
          for (const key of [
            "defaultConnection",
            "defaultDecisionConnection",
          ] as const)
            if (data.settings[key] === message.id)
              data.settings[key] =
                data.settings.connections.find(
                  (c) => defaultConnectionKey(c) === key,
                )?.id || null;
          for (const a of data.settings.actions)
            if (a.model === message.id) a.model = "default";
          return true;
        });
        await broadcastSettings((await readStore()).settings);
        return true;
      }
      if (message.type === "connection.test") {
        const connection = message.connection;
        if (!connectionAvailable(connection))
          throw new ModelError("notAllowed");
        const origin = hostPermissionPattern(modelsEndpoint(connection));
        if (!(await chrome.permissions.contains({ origins: [origin] })))
          throw new ModelError("permissionRequired");
        const data = await readStore();
        const stored = data.settings.connections.find(
          (c) => c.id === connection.id,
        );
        const key =
          message.key === undefined &&
          stored &&
          new URL(stored.url).origin === new URL(connection.url).origin
            ? data.credentials[connection.id!]
            : message.key;
        return withKeepAlive(() =>
          listModels(
            connection,
            (key || "").trim(),
            Object.values(data.credentials),
          ),
        );
      }
      if (message.type === "tab.enable") {
        await inject(message.tabId);
        return chrome.tabs.sendMessage(message.tabId, { type: "ui.show" });
      }
      if (message.type === "tab.run") {
        const settings = (await readStore()).settings;
        const action = settings.actions.find((a) => a.id === message.actionId);
        if (
          hasSameLanguages(
            {
              ...action,
              ...(action?.kind === "translate" ? message.translation : {}),
            },
            localeOf(settings),
          )
        )
          throw new ModelError("sameLanguages");
        await inject(message.tabId);
        return chrome.tabs.sendMessage(message.tabId, {
          type: "page.run",
          actionId: message.actionId,
          scope: message.scope,
          panel: message.panel,
          translation: message.translation,
        });
      }
      if (message.type === "tab.restore")
        return chrome.tabs.sendMessage(message.tabId, { type: "page.restore" });
      throw new ModelError("notAllowed");
    })();
    requests.add(request);
    request
      .then(
        (value) => respond({ ok: true, value }),
        (error) => respond(failure(error)),
      )
      .finally(() => requests.delete(request));
    return true;
  },
);
async function withKeepAlive<T>(fn: () => Promise<T>) {
  const timer = setInterval(() => chrome.runtime.getPlatformInfo(), 20000);
  try {
    return await fn();
  } finally {
    clearInterval(timer);
  }
}
async function trackedModel(
  context: { source: UsageSource; actionName?: string },
  ...args: Parameters<ModelCall>
) {
  const [
    connection,
    key,
    instructions,
    input,
    signal,
    onDelta,
    ,
    secrets = [],
  ] = args;
  const details: UsageDetails = { instructions, input, output: "" };
  return trackedCall(
    connection,
    context,
    details,
    (onUsage) =>
      callModel(
        connection,
        key,
        instructions,
        input,
        signal,
        (text) => {
          details.output += text;
          onDelta?.(text);
        },
        onUsage,
        secrets,
      ),
    [key, ...secrets],
  );
}
async function trackedCall<T>(
  connection: Parameters<ModelCall>[0],
  context: { source: UsageSource; actionName?: string },
  details: UsageDetails,
  run: (onUsage: (usage: UsageUpdate) => void) => Promise<T>,
  secrets: readonly string[],
): Promise<T> {
  const generation = resetGeneration;
  const redact = createSecretRedactor(secrets);
  const origin = hostPermissionPattern(endpoint(connection));
  if (!(await chrome.permissions.contains({ origins: [origin] })))
    throw new ModelError("permissionRequired");
  const startedAt = Date.now();
  let tokens: Tokens | null = null,
    usageFinal = false,
    status: UsageRecord["status"] = "success",
    errorCode: string | null = null;
  try {
    return await run((usage) => {
      tokens = usage.tokens;
      usageFinal = usage.final;
    });
  } catch (caught) {
    const error = modelError(caught);
    status = error.code === "cancelled" ? "cancelled" : "error";
    errorCode = error.code || "serviceError";
    throw error;
  } finally {
    try {
      if (generation === resetGeneration)
        await addUsage(
          {
            id: crypto.randomUUID(),
            startedAt,
            durationMs: Date.now() - startedAt,
            connectionId: connection.id || null,
            connectionName: redact.text(connection.name || ""),
            model: redact.text(connection.model),
            protocol: connection.protocol,
            source: context.source,
            actionName: redact.text(context.actionName || ""),
            status,
            errorCode,
            tokens,
            usageFinal,
          },
          {
            instructions: redact.content(details.instructions),
            input: redact.content(details.input),
            output: redact.content(details.output),
          },
        );
    } catch (error) {
      console.warn(
        "Aside could not save call history:",
        redact.text(modelError(error).message),
      );
    }
  }
}
const resetNativePacks = registerNativePackTracking();
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "process" || port.sender?.id !== chrome.runtime.id) return;
  if (resetting) {
    port.disconnect();
    return;
  }
  const controller = new AbortController();
  let started = false;
  const job = { controller, done: Promise.resolve() };
  processJobs.set(port, job);
  port.onDisconnect.addListener(() => {
    controller.abort();
    if (!started) processJobs.delete(port);
  });
  port.onMessage.addListener((payload: ProcessPayload) => {
    if (started) return;
    started = true;
    job.done = (async () => {
      try {
        const result = await withKeepAlive(async () => {
          await initialize();
          const data = await readStore(),
            settings = data.settings;
          let action =
            trusted(port.sender) && payload.action
              ? payload.action
              : resolveAction(
                  settings.actions.find((a) => a.id === payload.actionId),
                  settings,
                );
          let blocks = payload.blocks;
          if (payload.daily) {
            if (!trusted(port.sender)) throw new ModelError("notAllowed");
            const config = payload.daily,
              entries = config.useCollection ? data.collection.slice(0, 5) : [];
            if (!config.prompt.trim()) throw new ModelError("invalidInput");
            action = {
              kind: "custom",
              mode: "whole",
              model: config.model || "default",
              instruction: [
                config.prompt,
                "Display context: You are writing the finished text of a compact daily card on a reading homepage. The card is read on its own, with no source excerpts alongside it and no reply field. Write a reflection on reading and thinking. Use any saved passages as thematic inspiration. Keep the text self-contained, natural and brief: one or two short sentences. Do not invent an attribution.",
                "Output format: Return plain text only. Do not use Markdown formatting.",
              ].join("\n\n"),
              outputLanguage: config.outputLanguage || "interface",
            };
            blocks = [
              {
                id: "daily",
                text: JSON.stringify({
                  date: new Date().toLocaleDateString("en-CA"),
                  collection: entries.map((c) => ({
                    title: c.title,
                    text: c.text.slice(0, 2000),
                  })),
                }),
              },
            ];
          }
          if (
            !action ||
            typeof action.instruction !== "string" ||
            (requiresInstructions(action) && !action.instruction.trim()) ||
            !blocks
          )
            throw new ModelError("invalidInput");
          if (action.kind === "translate" && payload.translation)
            action = {
              ...action,
              sourceLanguage: payload.translation.sourceLanguage,
              targetLanguage: payload.translation.targetLanguage,
            };
          if (action.kind === "translate")
            action = {
              ...action,
              targetLanguage: resolveOutputLanguage(
                action.targetLanguage,
                localeOf(settings),
              ),
            };
          if (hasOutputLanguage(action) || payload.daily) {
            validateOutputLanguage(
              action.outputLanguage,
              hasOutputLanguage(action),
            );
            action = {
              ...action,
              outputLanguage: resolveOutputLanguage(
                action.outputLanguage,
                localeOf(settings),
              ),
            };
          }
          if (requiresInstructions(action) && !action.instruction.trim())
            throw new ModelError("invalidAction");
          if (hasSameLanguages(action)) throw new ModelError("sameLanguages");
          validateTranslationEngine(action);
          validateTranslationScope(action);
          const engine = translationEngine(action);
          if (!translationEngineSupported(action))
            throw new ModelError("translationUnavailable");
          const connection =
            engine === "ai"
              ? await connectionFor(settings, action.model)
              : undefined;
          const key = connection ? data.credentials[connection.id!] || "" : "";
          const translation =
            engine === "ai"
              ? undefined
              : {
                  identity: JSON.stringify([
                    engine,
                    action.sourceLanguage,
                    action.targetLanguage,
                  ]),
                  translate: (texts: string[], signal: AbortSignal) =>
                    engine === "microsoft"
                      ? microsoftTranslate(
                          texts,
                          action.sourceLanguage || "auto",
                          action.targetLanguage!,
                          signal,
                        )
                      : nativeTranslationPort(port)(
                          texts,
                          action.sourceLanguage || "auto",
                          action.targetLanguage!,
                          signal,
                        ),
                };
          const source: UsageSource = payload.daily
            ? "daily"
            : ["page", "selection", "text", "trial"].includes(
                  payload.source || "",
                )
              ? payload.source!
              : "processing";
          // Native jobs belong to their document; never share their in-flight work across ports.
          const processor =
            engine === "browser"
              ? createProcessor(resultCache)
              : processContent;
          const output = await processor({
            translation,
            // Selected or typed text is one passage, even when full pages are divided.
            action:
              source === "selection" || source === "text"
                ? { ...action, mode: "whole" }
                : action,
            blocks,
            connection,
            key,
            secrets: Object.values(data.credentials),
            signal: controller.signal,
            refresh: Boolean(payload.refresh || payload.daily),
            invoke: (...args) =>
              trackedModel({ source, actionName: action.name }, ...args),
            onProgress: (parts, stats) => {
              if (!controller.signal.aborted)
                port.postMessage({ type: "progress", parts, stats });
            },
            onDelta: payload.stream
              ? (id, text) => {
                  if (!controller.signal.aborted)
                    port.postMessage({ type: "delta", id, text });
                }
              : undefined,
          });
          if (payload.daily && payload.saveDaily && !controller.signal.aborted)
            await mutate((data) => {
              data.daily = {
                ...payload.daily!,
                result: output.parts[0].text,
                date: new Date().toLocaleDateString("en-CA"),
              };
              return true;
            });
          return output;
        });
        if (!controller.signal.aborted)
          port.postMessage({ type: "done", result });
      } catch (caught) {
        const error = modelError(caught);
        if (!controller.signal.aborted)
          port.postMessage({
            type: "error",
            error: error.code || "serviceError",
            detail:
              error.code && error.message !== error.code ? error.message : "",
          });
      }
    })().finally(() => processJobs.delete(port));
    return job.done;
  });
});
async function resetExtension(): Promise<boolean> {
  resetGeneration++;
  const jobs = [...processJobs.entries()];
  for (const [port, job] of jobs) {
    job.controller.abort();
    port.disconnect();
  }
  for (const job of enhancementJobs.values()) job.abort();
  await Promise.all(
    (await chrome.tabs.query({}))
      .filter((tab) => tab.id !== undefined)
      .map((tab) =>
        chrome.tabs
          .sendMessage(tab.id!, { type: "settings.resetting" })
          .catch(() => {}),
      ),
  );
  await Promise.allSettled([...requests, ...jobs.map(([, job]) => job.done)]);
  // Stop this device before removing configuration; never publish reset defaults or delete cloud data.
  await configurationSync?.stop();
  await resetNativePacks();
  await resultCache.clear();
  await clearUsage();
  await resetStore();
  await syncSelectionMenu();
  await broadcastSettings(
    (await readStore()).settings,
    undefined,
    undefined,
    true,
  );
  await chrome.runtime
    .sendMessage({ type: "settings.reset-complete" })
    .catch(() => {});
  return true;
}
const enhancementJobs = new Map<string, AbortController>();
const enhancementScheduler = new RequestScheduler();
async function lightsDecisionContext(
  candidates: LightCandidate[],
  sender: chrome.runtime.MessageSender,
) {
  const top = lightsWebsite(sender);
  validateCandidates(candidates);
  const { settings, credentials } = await readStore();
  const features = resolveWebsite(settings.website, websiteHostname(top));
  if (!features.enhance || features.lights === "off")
    throw new ModelError("notAllowed");
  const connection = settings.connections.find(
    (c) =>
      c.id === settings.defaultDecisionConnection &&
      c.connected &&
      connectionPurpose(c) === "decision",
  );
  if (!connection?.id) throw new ModelError("noDecisionConnection");
  return { connection, credentials };
}
async function cachedLights(
  candidates: LightCandidate[],
  sender: chrome.runtime.MessageSender,
): Promise<LightDecision[]> {
  const { connection } = await lightsDecisionContext(candidates, sender);
  const keys = await Promise.all(
    candidates.map((c) => lightsCacheKey(connection, c)),
  );
  const cached = await resultCache.getMany(keys);
  // This read-only path never starts/cancels jobs or fills a miss with inference.
  return candidates.flatMap((candidate, index) => {
    const effect = cached.get(keys[index]);
    return effect === undefined
      ? []
      : [{ id: candidate.id, effect: effect as LightDecision["effect"] }];
  });
}
async function enhanceLights(
  candidates: LightCandidate[],
  sender: chrome.runtime.MessageSender,
): Promise<LightDecision[]> {
  const { connection, credentials } = await lightsDecisionContext(
    candidates,
    sender,
  );
  const jobKey = `${sender.tab!.id}:${sender.frameId || 0}`;
  enhancementJobs.get(jobKey)?.abort();
  const controller = new AbortController();
  enhancementJobs.set(jobKey, controller);
  const generation = resultCache.generation;
  try {
    const keys = await Promise.all(
      candidates.map((c) => lightsCacheKey(connection, c)),
    );
    const cached = await resultCache.getMany(keys);
    const missing = candidates.filter((_, i) => !cached.has(keys[i]));
    let answers: Awaited<ReturnType<typeof callDecision>> = {};
    if (missing.length)
      await enhancementScheduler.schedule(
        JSON.stringify([connection.id, endpoint(connection)]),
        processingPolicy(connection.processing).concurrency,
        0,
        controller.signal,
        async () => {
          const input = lightsDecisionInput(missing);
          const details: UsageDetails = {
            instructions: "",
            input: JSON.stringify(input, null, 2),
            output: "",
          };
          answers = await trackedCall(
            connection,
            { source: "lightsEnhance" },
            details,
            (usage) =>
              callDecision(
                connection,
                credentials[connection.id!] || "",
                input,
                controller.signal,
                usage,
                (text) => {
                  details.output = text;
                },
                Object.values(credentials),
              ),
            Object.values(credentials),
          );
        },
      );
    if (controller.signal.aborted) throw new ModelError("cancelled");
    let index = 0;
    const additions: { key: string; text: string }[] = [];
    const decisions = candidates.map((candidate, i) => {
      const saved = cached.get(keys[i]);
      const effect =
        saved === undefined
          ? lightsEffect(candidate, answers[`element_${index++}`])
          : (saved as LightDecision["effect"]);
      if (saved === undefined) additions.push({ key: keys[i], text: effect });
      return { id: candidate.id, effect };
    });
    await resultCache.touch([...cached.keys()]);
    await resultCache.putMany(additions, generation);
    return decisions;
  } finally {
    if (enhancementJobs.get(jobKey) === controller)
      enhancementJobs.delete(jobKey);
  }
}
