import { request } from "./client.js";
import { isSafari, websiteResourcePermissions } from "./browser.js";
import { messages } from "./copy.js";
import { resolveLocale } from "./locale.js";
import { MICROSOFT_ORIGIN } from "./translation-engine.js";

const popup = location.hash
  ? chrome.runtime.connect({ name: location.hash })
  : null;
const { preferences, strings: S } = await request("settings.public");
const T = S.translation;
const locale = resolveLocale(preferences.locale);
const query = new URLSearchParams(location.search);
const lights = query.get("feature") === "lights";
const title = lights ? messages[locale].about.darkReader : T.engines.microsoft;
const notice = lights ? S.lightsPermissionNotice : T.microsoftNotice;
const allow = lights ? messages[locale].sync.allowAccess : T.microsoftAuthorize;
document.documentElement.lang = locale;
document.title = `${title} · Aside`;
const dialog = document.querySelector("dialog")!;
dialog.querySelector("#permission-title")!.textContent = title;
dialog.querySelector("#permission-notice")!.textContent = notice;
const authorize = dialog.querySelector<HTMLButtonElement>(
  "[data-op=authorize]",
)!;
authorize.textContent = allow;
const cancel = dialog.querySelector<HTMLButtonElement>("[data-op=cancel]")!;
cancel.textContent = S.cancel;
const status = dialog.querySelector("#permission-status")!;
function sendPopupState(
  message: "requesting" | "idle" | "keep-alive" | boolean,
): boolean {
  try {
    popup?.postMessage(message);
    return true;
  } catch {
    return false;
  }
}
async function close(granted = false) {
  if (popup) {
    sendPopupState(granted);
    window.close();
    return;
  }
  const tab = await chrome.tabs.getCurrent();
  if (tab?.id !== undefined) await chrome.tabs.remove(tab.id);
}
cancel.addEventListener("click", () => void close());
dialog.addEventListener("cancel", (event) => {
  event.preventDefault();
  void close();
});
authorize.addEventListener("click", async () => {
  if (!sendPopupState("requesting")) {
    status.textContent = S.errors.extensionDisconnected;
    return;
  }
  authorize.disabled = true;
  status.textContent = S.waitingForPermission;
  let granted: boolean;
  try {
    granted = await chrome.permissions.request(
      lights
        ? websiteResourcePermissions(query.get("site") ?? "")
        : { origins: [MICROSOFT_ORIGIN] },
    );
  } catch {
    status.textContent = sendPopupState("idle")
      ? S.failed
      : S.errors.extensionDisconnected;
    authorize.disabled = false;
    return;
  }
  await close(granted);
});
if (popup) {
  function disconnected() {
    clearInterval(keepAlive);
    if (!authorize.disabled)
      status.textContent = S.errors.extensionDisconnected;
  }
  // The visible popup can send messages even when Safari throttles background timers.
  const keepAlive = isSafari
    ? setInterval(() => {
        if (!sendPopupState("keep-alive")) disconnected();
      }, 10000)
    : undefined;
  popup.onDisconnect.addListener(disconnected);
  document.documentElement.dataset.permissionPopup = "";
  dialog.show();
  authorize.focus();
} else dialog.showModal();
