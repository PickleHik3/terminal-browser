import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { urlHost } from "../url";

// Android has a /tmp that apps can't write to; Termux's own is in TMPDIR.
export function tempRoot(): string {
  try {
    fs.accessSync("/tmp", fs.constants.W_OK | fs.constants.X_OK);
    return "/tmp";
  } catch {
    return os.tmpdir();
  }
}

export function stampedName(pageUrl: string): string {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const slug = urlHost(pageUrl).replace(/[^a-z0-9.-]/gi, "").slice(0, 40) || "page";
  return `${slug}-${time}`;
}

export function newRecordingDir(pageUrl: string): string {
  const base = path.join(tempRoot(), "recordings", stampedName(pageUrl));
  for (let i = 0; ; i++) {
    const dir = i === 0 ? base : `${base}-${i + 1}`;
    if (!fs.existsSync(dir)) return dir;
  }
}
