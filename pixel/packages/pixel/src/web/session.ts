import fs from "node:fs";
import path from "node:path";

import { app, ipcMain } from "electron";
import type { IpcMainEvent, Session } from "electron";

import { configureBrowserSession } from "./browser-session";
import { enablePagePrompts } from "./dialogs";
import type { PageHost } from "./host";

export interface TerminalTheme {
  background: number[];
  foreground: number[];
  ansi: (number[] | null)[];
}

export const THEME_CHANNEL = "pixel:theme";
export const THEME_REQUEST_CHANNEL = "pixel:theme-request";
export const QUIT_CHANNEL = "pixel:quit";
export const TEXT_FIELD_CHANNEL = "pixel:text-field";

// library into an app keeps working.
const API_PRELOAD_SOURCE = `{
  const { ipcRenderer } = require("electron");
  const TEXT_TYPES = new Set(["", "text", "search", "url", "tel", "email", "password", "number"]);
  const focusedElement = () => {
    let element = document.activeElement;
    while (element && element.shadowRoot && element.shadowRoot.activeElement) element = element.shadowRoot.activeElement;
    return element;
  };
  const takesText = (element) => {
    if (!element) return false;
    if (element instanceof HTMLTextAreaElement) return !element.readOnly && !element.disabled;
    if (element instanceof HTMLInputElement) return TEXT_TYPES.has(element.type) && !element.readOnly && !element.disabled;
    return element.isContentEditable === true;
  };
  let reported = false;
  let pending = false;
  const report = (value) => {
    if (value === reported) return;
    reported = value;
    ipcRenderer.send("pixel:text-field", value);
  };
  const check = () => {
    if (pending) return;
    pending = true;
    setTimeout(() => {
      pending = false;
      report(takesText(focusedElement()));
    }, 0);
  };
  window.addEventListener("focusin", check, true);
  window.addEventListener("focusout", check, true);
  window.addEventListener("pagehide", () => report(false), true);
}
if (process.isMainFrame) {
  const { ipcRenderer } = require("electron");
  let current = null;
  const subscribers = new Set();
  ipcRenderer.on("pixel:theme", (_event, theme) => {
    current = theme;
    for (const subscriber of subscribers) {
      try { subscriber(theme); } catch {}
    }
  });
  ipcRenderer.send("pixel:theme-request");
  globalThis.pixel = {
    theme: () => current,
    onTheme(subscriber) {
      subscribers.add(subscriber);
      if (current) { try { subscriber(current); } catch {} }
      return () => subscribers.delete(subscriber);
    },
    quit: () => ipcRenderer.send("pixel:quit"),
  };
}
`;

let apiPreloadFile: string | null = null;
function apiPreloadPath(): string {
  if (!apiPreloadFile) {
    apiPreloadFile = path.join(app.getPath("userData"), "pixel-api-preload.js");
    fs.writeFileSync(apiPreloadFile, API_PRELOAD_SOURCE);
  }
  return apiPreloadFile;
}

const prepared = new Set<Session>();

export function prepareSession(ses: Session): void {
  if (prepared.has(ses)) return;
  prepared.add(ses);
  configureBrowserSession(ses);
  enablePagePrompts(ses);
  ses.registerPreloadScript({ type: "frame", filePath: apiPreloadPath() });
}

export function flushSessions(): void {
  for (const ses of prepared) {
    try {
      ses.flushStorageData();
    } catch {}
  }
}

export interface EmbedderHost {
  hosts(): Iterable<PageHost>;
  theme(): TerminalTheme | null;
  quit(host: PageHost): void;
}


const embedders = new Set<EmbedderHost>();

function ownerOf(event: IpcMainEvent): { embedder: EmbedderHost; host: PageHost } | null {
  if (event.senderFrame !== event.sender.mainFrame) return null;
  for (const embedder of embedders) {
    for (const host of embedder.hosts()) {
      if (host.hasContents(event.sender.id)) return { embedder, host };
    }
  }
  return null;
}

function onThemeRequest(event: IpcMainEvent) {
  const owner = ownerOf(event);
  if (!owner) return;
  const payload = owner.embedder.theme();
  if (payload) event.sender.send(THEME_CHANNEL, payload);
}

function onTextField(event: IpcMainEvent, editable: unknown) {
  for (const embedder of embedders) {
    for (const host of embedder.hosts()) {
      if (!host.hasContents(event.sender.id)) continue;
      host.setFrameEditable(`${event.processId}:${event.frameId}`, editable === true);
      return;
    }
  }
}

function onQuitRequest(event: IpcMainEvent) {
  const owner = ownerOf(event);
  if (owner) owner.embedder.quit(owner.host);
}

export function installEmbedderApi(target: EmbedderHost): void {
  if (embedders.size === 0) {
    ipcMain.on(THEME_REQUEST_CHANNEL, onThemeRequest);
    ipcMain.on(QUIT_CHANNEL, onQuitRequest);
    ipcMain.on(TEXT_FIELD_CHANNEL, onTextField);
  }
  embedders.add(target);
}

export function uninstallEmbedderApi(target: EmbedderHost): void {
  embedders.delete(target);
  if (embedders.size === 0) {
    ipcMain.removeListener(THEME_REQUEST_CHANNEL, onThemeRequest);
    ipcMain.removeListener(QUIT_CHANNEL, onQuitRequest);
    ipcMain.removeListener(TEXT_FIELD_CHANNEL, onTextField);
  }
}

export function broadcastTheme(target: EmbedderHost, theme: TerminalTheme | null): void {
  if (!theme) return;
  for (const host of target.hosts()) host.sendToPage(THEME_CHANNEL, theme);
}
