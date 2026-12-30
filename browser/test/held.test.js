const assert = require("node:assert/strict");
const { test } = require("node:test");

const { heldBy } = require("../dist/session/held.js");

const asking = (process, tab = 1) => ({ browser: "7-1", tab, type: "confirm", message: "stay?", process });
const page = (overrides = {}) => ({ process: 20, loading: false, answers: async () => {}, ...overrides });
const never = () => new Promise(() => {});

test("a page is held by a question in its own process", async () => {
  const held = await heldBy(page(), [asking(10), asking(20, 2)]);
  assert.deepEqual([held.tab, held.sure], [2, true]);
});

test("a question in another process holds nothing, and a loaded page is not even asked", async () => {
  const answers = () => assert.fail("asked a loaded page");
  assert.equal(await heldBy(page({ answers }), [asking(10)]), null);
  assert.equal(await heldBy(page({ process: null, answers }), [asking(null)]), null);
  assert.equal(await heldBy(page({ loading: true, answers }), []), null);
});

test("a loading page may be held when it does not answer", async () => {
  const held = await heldBy(page({ loading: true, answers: never }), [asking(10)], 20);
  assert.deepEqual([held.tab, held.sure], [1, false]);
  assert.equal(await heldBy(page({ loading: true }), [asking(10)], 20), null);
  assert.equal(await heldBy(page({ loading: true, answers: () => Promise.reject(new Error("gone")) }), [asking(10)], 20), null);
});
