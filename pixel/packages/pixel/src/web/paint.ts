import type { NativeImage, OffscreenSharedTexture, OffscreenSoftwareFrame, Rectangle } from "electron";
import type { Surface } from "../react";
import { damageOf, paintedNothing } from "./types";

export function presentPaint(
  surface: Surface,
  texture: OffscreenSharedTexture | undefined,
  shmFrame: OffscreenSoftwareFrame | undefined,
  image: NativeImage,
  dirtyRect: Rectangle,
  wholeSurface: boolean,
): boolean {
  if (texture) return presentTexture(surface, texture, wholeSurface);
  if (shmFrame) return presentShmFrame(surface, shmFrame, dirtyRect, wholeSurface);
  return presentBitmap(surface, image, dirtyRect, wholeSurface);
}

function presentTexture(
  surface: Surface,
  texture: OffscreenSharedTexture,
  wholeSurface: boolean,
): boolean {
  try {
    const info = texture.textureInfo;
    if (info.widgetType !== "frame" || info.pixelFormat !== "bgra") return false;
    const { ioSurface } = info.handle;
    if (!ioSurface) return false;
    if (paintedNothing(info) && !wholeSurface) return false;
    surface.present({
      ioSurface,
      damage: wholeSurface ? undefined : damageOf(info),
      scrollTree: scrollTreeJson(info.metadata),
    });
    return true;
  } finally {
    texture.release();
  }
}

function presentShmFrame(
  surface: Surface,
  frame: OffscreenSoftwareFrame,
  dirtyRect: Rectangle,
  wholeSurface: boolean,
): boolean {
  let handedOff = false;
  try {
    const info = frame.frameInfo;
    if (info.widgetType !== "frame") return false;
    if (info.pixelFormat !== "bgra") return false;
    if (info.contentRect.x !== 0 || info.contentRect.y !== 0) return false;
    const update = info.metadata.captureUpdateRect;
    if (update && update.width <= 0 && update.height <= 0 && !wholeSurface) return false;
    const damage =
      wholeSurface || dirtyRect.width <= 0 || dirtyRect.height <= 0 ? undefined : dirtyRect;
    try {
      surface.present({
        shm: {
          fd: info.fd,
          width: info.contentRect.width,
          height: info.contentRect.height,
          stride: info.stride,
          size: info.dataSize,
        },
        damage,
        scrollTree: scrollTreeJson(info.metadata),
        released: () => frame.release(),
      });
    } catch {
      return false;
    }
    handedOff = true;
    return true;
  } finally {
    if (!handedOff) frame.release();
  }
}

interface ScrollMetadata {
  pageScaleFactor?: number;
  scrollTree?: unknown[];
  drawnLayers?: unknown[];
}

function scrollTreeJson(metadata: object): string | undefined {
  const { pageScaleFactor, scrollTree, drawnLayers } = metadata as ScrollMetadata;
  if (!scrollTree || pageScaleFactor !== 1) return undefined;
  return JSON.stringify({ scrollTree, drawnLayers: drawnLayers ?? [] });
}

// Copies only what changed: an offscreen image is the whole page, whatever part of it was painted.
export function presentBitmap(
  surface: Pick<Surface, "present" | "presentArea">,
  image: NativeImage,
  dirtyRect: Rectangle,
  wholeSurface: boolean,
): boolean {
  const { width, height } = image.getSize();
  if (width <= 0 || height <= 0) return false;
  const area = wholeSurface ? null : inside(dirtyRect, width, height);
  if (area && surface.presentArea(image.crop(area).toBitmap(), area, width, height)) return true;
  surface.present({ bgra: image.toBitmap(), width, height, damage: area ?? undefined });
  return true;
}

function inside(rect: Rectangle, width: number, height: number): Rectangle | null {
  const x = Math.max(0, rect.x);
  const y = Math.max(0, rect.y);
  const right = Math.min(width, rect.x + rect.width);
  const bottom = Math.min(height, rect.y + rect.height);
  return right > x && bottom > y ? { x, y, width: right - x, height: bottom - y } : null;
}
