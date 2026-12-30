const { test } = require("node:test");
const assert = require("node:assert/strict");

const { cssSize, frameSize } = require("../dist/web/types.js");
const { presentBitmap } = require("../dist/web/paint.js");

test("a view's slot is the size Chromium paints: whole CSS pixels times the scale, rounded down", () => {
  assert.deepEqual(frameSize(992, 498, 2.4466018676757812), { width: 990, height: 496 });
  assert.deepEqual(frameSize(1008, 560, 2), { width: 1008, height: 560 });
  assert.deepEqual(frameSize(507, 254, 1.25), { width: 507, height: 253 });
});

test("a slot fits its area, and measuring the slot again changes nothing", () => {
  for (const scale of [1, 414 / 412, 1.1, 1.25, 1.7333, 2, 2.4466018676757812, 2.625, 3]) {
    for (let length = 40; length < 2600; length++) {
      const slot = frameSize(length, length, scale).width;
      assert.ok(slot <= length && length - slot < scale + 1, `${length} at ${scale} gave ${slot}`);
      assert.equal(frameSize(slot, slot, scale).width, slot);
      assert.deepEqual(cssSize(slot, slot, scale), cssSize(length, length, scale));
    }
  }
});

function image(width, height) {
  return {
    getSize: () => ({ width, height }),
    toBitmap: () => Buffer.alloc(width * height * 4),
    crop: (area) => image(area.width, area.height),
  };
}

function surface(acceptsAreas) {
  const calls = [];
  return {
    calls,
    present: (frame) => calls.push(["whole", frame.bgra.length, frame.damage]),
    presentArea: (bgra, area) => {
      calls.push(["area", bgra.length, area]);
      return acceptsAreas;
    },
  };
}

test("a small change copies only its own pixels", () => {
  const target = surface(true);
  const area = { x: 10, y: 20, width: 5, height: 4 };
  assert.equal(presentBitmap(target, image(100, 100), area, false), true);
  assert.deepEqual(target.calls, [["area", 5 * 4 * 4, area]]);
});

test("a change running past the page is cut to it", () => {
  const target = surface(true);
  presentBitmap(target, image(100, 100), { x: 98, y: -2, width: 10, height: 5 }, false);
  assert.deepEqual(target.calls, [["area", 2 * 3 * 4, { x: 98, y: 0, width: 2, height: 3 }]]);
});

test("the whole page goes when the engine needs it, was asked for, or nothing says what changed", () => {
  const area = { x: 0, y: 0, width: 1, height: 1 };
  const refusing = surface(false);
  presentBitmap(refusing, image(10, 10), area, false);
  assert.deepEqual(refusing.calls.at(-1), ["whole", 400, area]);
  const asked = surface(true);
  presentBitmap(asked, image(10, 10), area, true);
  presentBitmap(asked, image(10, 10), { x: 0, y: 0, width: 0, height: 0 }, false);
  assert.deepEqual(asked.calls, [["whole", 400, undefined], ["whole", 400, undefined]]);
});
