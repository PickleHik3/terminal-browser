import { nativeImage } from "electron";
import type { BrowserWindow } from "electron";
import type { PointerShape, Surface } from "../react";
import { currentDeviceEmulation, emulateMobile } from "./browser-session";
import { cursorShapeFor } from "./cursor";
import { PageInput } from "./input";
import { scaleZoom, stepZoom } from "./zoom";
import type { ZoomDirection } from "./zoom";

export interface PopupState {
  url: string;
  title: string;
  loading: boolean;
  width: number;
  height: number;
}

export class PopupWindow {
  readonly input: PageInput;
  cursorShape: PointerShape = "default";
  onCursorChange: (() => void) | null = null;
  private readonly window: BrowserWindow;
  private surface: Surface | null;
  private readonly onChange: () => void;
  private readonly renderScale: number;
  private readonly wanted: { width: number; height: number };
  private stateValue: PopupState;
  private visible = true;
  private terminalVisible = true;
  private focused = false;
  private cdpAttached = false;
  private destroyed = false;

  constructor(
    window: BrowserWindow,
    surface: Surface | null,
    size: { width: number; height: number },
    renderScale: number,
    scale: () => number,
    onChange: () => void,
    onClosed: () => void,
    openWindow?: (details: Electron.HandlerDetails) => Electron.WindowOpenHandlerResponse,
  ) {
    this.window = window;
    this.surface = surface;
    this.onChange = onChange;
    this.renderScale = renderScale;
    this.wanted = size;
    this.stateValue = {
      url: window.webContents.getURL(),
      title: "",
      loading: true,
      width: size.width,
      height: size.height,
    };
    this.input = new PageInput({
      contents: () => this.window.webContents,
      scale,
      focus: () => this.focus(),
      cdp: (method, params) => this.cdp(method, params),
    });
    const contents = window.webContents;
    contents.on("page-title-updated", (_event, title) => this.update({ title }));
    contents.on("did-navigate", (_event, url) => this.update({ url }));
    contents.on("did-navigate-in-page", (_event, url, mainFrame) => {
      if (mainFrame) this.update({ url });
    });
    contents.on("did-start-loading", () => this.update({ loading: true }));
    contents.on("did-stop-loading", () => this.update({ loading: false }));
    contents.on("cursor-changed", (_event, type) => {
      const shape = cursorShapeFor(type);
      if (shape === this.cursorShape) return;
      this.cursorShape = shape;
      this.onCursorChange?.();
    });
    contents.setWindowOpenHandler(
      openWindow ??
        (({ url }) => {
          void contents.loadURL(url);
          return { action: "deny" };
        }),
    );
    window.on("closed", () => {
      this.destroyed = true;
      this.surface?.clear();
      onClosed();
    });
    void this.startStreaming().catch(() => {});
    this.focus();
  }

  get webContents(): Electron.WebContents {
    return this.window.webContents;
  }

  get state(): PopupState {
    return this.stateValue;
  }

  close() {
    if (!this.destroyed) this.window.destroy();
  }

  zoom(direction: ZoomDirection): number {
    return stepZoom(this.window.webContents, direction);
  }

  scaleZoom(ratio: number): number {
    return scaleZoom(this.window.webContents, ratio);
  }

  setAudioMuted(muted: boolean) {
    if (!this.destroyed) this.window.webContents.setAudioMuted(muted);
  }

  setVisible(visible: boolean) {
    if (this.visible === visible || this.destroyed) return;
    const streamed = this.streams();
    this.visible = visible;
    this.syncScreencast(streamed);
  }

  setTerminalVisible(visible: boolean) {
    if (this.terminalVisible === visible || this.destroyed) return;
    const streamed = this.streams();
    this.terminalVisible = visible;
    this.syncScreencast(streamed);
  }

  setSurface(surface: Surface | null) {
    if (this.destroyed) return;
    const streamed = this.streams();
    this.surface = surface;
    this.syncScreencast(streamed);
  }

  private streams(): boolean {
    return this.visible && this.terminalVisible && this.surface !== null;
  }

  private syncScreencast(streamed: boolean) {
    const streams = this.streams();
    if (streams === streamed) return;
    void this.cdp(streams ? "Page.startScreencast" : "Page.stopScreencast", {
      ...(streams ? this.screencastParams() : {}),
    }).catch(() => {});
  }

  private screencastParams() {
    return {
      format: "png" as const,
      everyNthFrame: 1,
      maxWidth: Math.ceil(this.stateValue.width * this.renderScale),
      maxHeight: Math.ceil(this.stateValue.height * this.renderScale),
    };
  }

  private async startStreaming() {
    await this.attachCdp();
    this.window.webContents.debugger.on("message", (_event, method, params) => {
      if (method !== "Page.screencastFrame") return;
      const frame = params as { data: string; sessionId: number };
      void this.cdp("Page.screencastFrameAck", { sessionId: frame.sessionId }).catch(() => {});
      if (!this.streams() || this.destroyed) return;
      const image = nativeImage.createFromBuffer(Buffer.from(frame.data, "base64"));
      if (image.isEmpty()) return;
      const dims = image.getSize();
      this.surface?.present({ bgra: image.toBitmap(), width: dims.width, height: dims.height });
    });
    await this.cdp("Page.enable");
    const emulation = currentDeviceEmulation();
    if (emulation) await emulateMobile(this.window.webContents, (method, params) => this.cdp(method, params), emulation);
    await this.applySize();
  }

  /** Lays the page out again in what fits, e.g. when the keyboard takes part of the terminal. */
  fit(limit: { width: number; height: number }) {
    const width = Math.min(this.wanted.width, limit.width);
    const height = Math.min(this.wanted.height, limit.height);
    if (this.destroyed || (width === this.stateValue.width && height === this.stateValue.height)) return;
    this.update({ width, height });
    void this.applySize().catch(() => {});
  }

  private async applySize() {
    await this.cdp("Emulation.setDeviceMetricsOverride", {
      width: this.stateValue.width,
      height: this.stateValue.height,
      deviceScaleFactor: this.renderScale,
      mobile: !!currentDeviceEmulation(),
    });
    if (!this.streams()) return;
    await this.cdp("Page.stopScreencast");
    if (this.streams()) await this.cdp("Page.startScreencast", this.screencastParams());
  }

  private focus(): Promise<void> | undefined {
    if (this.focused || this.destroyed) return;
    this.focused = true;
    this.window.focus();
    this.window.webContents.focus();
    return this.cdp("Emulation.setFocusEmulationEnabled", { enabled: true }).then(
      () => undefined,
      () => undefined,
    );
  }

  private async attachCdp() {
    if (this.cdpAttached) return;
    this.window.webContents.debugger.attach("1.3");
    this.cdpAttached = true;
  }

  private async cdp(method: string, params?: Record<string, unknown>): Promise<unknown> {
    await this.attachCdp();
    return this.window.webContents.debugger.sendCommand(method, params);
  }

  private update(change: Partial<PopupState>) {
    this.stateValue = { ...this.stateValue, ...change };
    this.onChange();
  }
}
