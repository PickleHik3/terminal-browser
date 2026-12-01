const assert = require("node:assert/strict");
const { test } = require("node:test");

const { ViewRegistry } = require("../dist/registry.js");

function fixture() {
  const log = [];
  const root = { info: { colors: {} } };
  const registry = new ViewRegistry(root, 1, false, { quit() {} });
  const entry = (name) => {
    const host = {
      devtoolsFocused: false,
      focusContent: () => log.push(`${name}:focus`),
      focusDevtools: () => log.push(`${name}:devtools`),
      setActive: (active) => log.push(`${name}:active=${active}`),
    };
    const view = { host };
    registry.register(view);
    return view;
  };
  return { registry, entry, log };
}

test("focus-in gives the page its focus back after a focus-out", () => {
  const { registry, entry, log } = fixture();
  const view = entry("a");
  registry.focus(view);
  log.length = 0;
  registry.handleTerminalFocus(false);
  registry.handleTerminalFocus(true);
  assert.deepEqual(log, ["a:active=false", "a:active=true"]);
  assert.equal(registry.focused, view);
});

test("focus-in does not take focus for a view that was blurred meanwhile", () => {
  const { registry, entry, log } = fixture();
  const view = entry("a");
  registry.focus(view);
  registry.handleTerminalFocus(false);
  registry.blur(view);
  log.length = 0;
  registry.handleTerminalFocus(true);
  assert.deepEqual(log, []);
  assert.equal(registry.focused, null);
});

test("focus-in restores the view that took focus meanwhile, not the earlier one", () => {
  const { registry, entry, log } = fixture();
  const a = entry("a");
  const b = entry("b");
  registry.focus(a);
  registry.handleTerminalFocus(false);
  registry.focus(b);
  log.length = 0;
  registry.handleTerminalFocus(true);
  assert.deepEqual(log, ["b:active=true"]);
});

test("hide then show while the pane is focused focuses the page", () => {
  const { registry, entry, log } = fixture();
  const view = entry("a");
  registry.focus(view);
  registry.blur(view);
  log.length = 0;
  registry.restore(view);
  assert.deepEqual(log, ["a:focus"]);
  assert.equal(registry.focused, view);
});

test("focus-out, hide, show does not focus the page, and focus-in then does", () => {
  const { registry, entry, log } = fixture();
  const view = entry("a");
  registry.focus(view);
  registry.handleTerminalFocus(false);
  registry.blur(view);
  log.length = 0;
  registry.restore(view);
  assert.deepEqual(log, []);
  registry.handleTerminalFocus(true);
  assert.deepEqual(log, ["a:active=true"]);
});

test("show does not take focus from a view that has it", () => {
  const { registry, entry, log } = fixture();
  const a = entry("a");
  const b = entry("b");
  registry.focus(a);
  registry.blur(a);
  registry.focus(b);
  log.length = 0;
  registry.restore(a);
  assert.deepEqual(log, []);
  assert.equal(registry.focused, b);
});
