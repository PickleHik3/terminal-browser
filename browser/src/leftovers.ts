import fs from "node:fs";
import path from "node:path";

const FRAME_FILE = /^(?:terminal-browser|tty-graphics-protocol-px)-(\d+)-.*\.rgba$/;

/** A browser that was killed leaves the files behind through which it drew, several megabytes each. */
export function removeLeftoverFrames(dir: string, alive: (pid: number) => boolean) {
  try {
    for (const name of fs.readdirSync(dir)) {
      const pid = Number(FRAME_FILE.exec(name)?.[1]);
      if (pid && !alive(pid)) fs.rmSync(path.join(dir, name), { force: true });
    }
  } catch {}
}
