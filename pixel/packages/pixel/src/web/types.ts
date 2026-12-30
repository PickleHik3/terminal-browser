import type { TextureInfo } from "electron";

export type DevtoolsDock = "bottom" | "right";

export type ColorScheme = "dark" | "light";

export function colorSchemeFor(background: string): ColorScheme {
  const n = parseInt(background.slice(1), 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b < 128 ? "dark" : "light";
}

export interface WebViewState {
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  findMatches: { active: number; total: number } | null;
  zoom: number;
  favicon: string | null;
  audible: boolean;
  muted: boolean;
  capturing: MediaCapture;
}

export interface MediaCapture {
  video: boolean;
  audio: boolean;
  display: boolean;
}

export function initialWebViewState(url: string): WebViewState {
  return {
    url,
    title: "",
    loading: true,
    canGoBack: false,
    canGoForward: false,
    findMatches: null,
    zoom: 1,
    favicon: null,
    audible: false,
    muted: false,
    capturing: { video: false, audio: false, display: false },
  };
}

export interface SurfaceLayout {
  x: number;
  y: number;
  width: number;
  height: number;
  scale: number;
}

export interface ScreenSize {
  width: number;
  height: number;
}

export function cssSize(width: number, height: number, scale: number) {
  return { width: cssLength(width, scale), height: cssLength(height, scale) };
}

// Chromium paints whole CSS pixels times the scale in single precision, rounded down.
export function paintedLength(css: number, scale: number) {
  return Math.floor(Math.fround(css * Math.fround(scale)));
}

// The most CSS pixels whose painted length fits, so a painted length gives its own CSS length back.
function cssLength(pixels: number, scale: number) {
  let css = Math.max(1, Math.ceil((pixels + 1) / scale));
  while (css > 1 && paintedLength(css, scale) > pixels) css--;
  return css;
}

// The size in device pixels that Chromium paints a page of this many CSS pixels at.
export function deviceSize(cssWidth: number, cssHeight: number, scale: number) {
  return { width: paintedLength(cssWidth, scale), height: paintedLength(cssHeight, scale) };
}

// The size Chromium paints a view that fits this area. Shown at any other size, a view is
// rescaled whole on every frame.
export function frameSize(width: number, height: number, scale: number) {
  const css = cssSize(width, height, scale);
  return deviceSize(css.width, css.height, scale);
}

export function damageOf(info: TextureInfo) {
  const rect = info.metadata?.captureUpdateRect;
  if (!rect || rect.width <= 0 || rect.height <= 0) return undefined;
  return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
}

export function paintedNothing(info: TextureInfo) {
  const rect = info.metadata?.captureUpdateRect;
  return !!rect && (rect.width <= 0 || rect.height <= 0);
}
