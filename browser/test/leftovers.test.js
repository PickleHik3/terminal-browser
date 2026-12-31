const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const { removeLeftoverFrames } = require("../dist/leftovers.js");

test("only the frame files of browsers that are gone are removed", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "leftovers-"));
  const kept = [
    "terminal-browser-20-1-0-1.rgba",
    "tty-graphics-protocol-px-20-1-7.rgba",
    "terminal-browser-10-notes.txt",
    "terminal-browser-abc.rgba",
    "photo-10-1.rgba",
  ];
  for (const name of [...kept, "terminal-browser-10-1-0-3.rgba", "tty-graphics-protocol-px-10-1-7.rgba"])
    fs.writeFileSync(path.join(dir, name), "");
  removeLeftoverFrames(dir, (pid) => pid === 20);
  assert.deepEqual(fs.readdirSync(dir).sort(), kept.sort());
  removeLeftoverFrames(path.join(dir, "missing"), () => false);
  fs.rmSync(dir, { recursive: true });
});
