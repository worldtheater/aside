// Extension origins identify Firefox and Safari in both background and page
// contexts. Edge shares Chromium's scheme; its UA is used for display only.
export const isFirefox =
  globalThis.chrome?.runtime?.getURL?.("").startsWith("moz-extension://") ??
  false;
export const isSafari =
  globalThis.chrome?.runtime
    ?.getURL?.("")
    .startsWith("safari-web-extension://") ?? false;
export const supportsConfigurationSync = !isSafari;
export const supportsNativeLanguagePacks = !isFirefox;
export const usesPrivateSettingsStore = isFirefox || isSafari;
export const requiresDirectPermissionRequest = isFirefox || isSafari;
export async function canOpenPermissionPopup(): Promise<boolean> {
  if (isSafari) return typeof chrome.action.openPopup === "function";
  if (!isFirefox) return false;
  const runtime = chrome.runtime as typeof chrome.runtime & {
    getBrowserInfo(): Promise<{ version: string }>;
  };
  // Firefox 149 allows the background to open a toolbar popup from a page click.
  return Number.parseInt((await runtime.getBrowserInfo()).version, 10) >= 149;
}
export const isEdge =
  !isFirefox &&
  !isSafari &&
  /\bEdg\//.test(globalThis.navigator?.userAgent ?? "");
export const BROWSER_NAME = isSafari
  ? "Safari"
  : isFirefox
    ? "Firefox"
    : isEdge
      ? "Edge"
      : "Chrome";
export const SYNC_ACCOUNT_NAME = isSafari
  ? "Apple"
  : isFirefox
    ? "Mozilla"
    : isEdge
      ? "Microsoft"
      : "Chrome";

const WEBSITE_RESOURCE_ORIGINS = ["http://*/*", "https://*/*"];

export function websiteResourcePermissions(address: string) {
  // Safari can allow the current site while leaving other websites set to Ask.
  return {
    origins: isSafari
      ? [hostPermissionPattern(address)]
      : WEBSITE_RESOURCE_ORIGINS,
  };
}

// Safari match patterns cover a host across ports and reject explicit ports.
// Keep the full endpoint URL (including its port) for the network request.
export function hostPermissionPattern(address: string): string {
  const url = new URL(address);
  return (isSafari ? `${url.protocol}//${url.hostname}` : url.origin) + "/*";
}

export function faviconUrl(pageUrl: string, tabIcon?: string): string | null {
  if (usesPrivateSettingsStore) {
    // Firefox and Safari have no /_favicon endpoint. Only use a favicon already provided by
    // the browser; saved items use the local page icon instead of fetching sites.
    return tabIcon && /^(https?:|data:image\/)/i.test(tabIcon) ? tabIcon : null;
  }
  const url = new URL(chrome.runtime.getURL("/_favicon/"));
  url.searchParams.set("pageUrl", pageUrl);
  url.searchParams.set("size", "32");
  return url.href;
}

export async function openShortcutSettings(): Promise<void> {
  if (isSafari)
    throw new Error("Open Safari extension settings to change shortcuts.");
  if (isFirefox) {
    // Firefox 137+ opens this privileged page through the Commands API.
    const commands = chrome.commands as typeof chrome.commands & {
      openShortcutSettings(): Promise<void>;
    };
    await commands.openShortcutSettings();
  } else {
    await chrome.tabs.create({
      url: `${isEdge ? "edge" : "chrome"}://extensions/shortcuts`,
    });
  }
}
