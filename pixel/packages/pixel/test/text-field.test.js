const assert = require("node:assert/strict");
const { test } = require("node:test");

const { TextFieldReporter } = require("../dist/terminal/text-field.js");

function fixture() {
  const sent = [];
  const queue = [];
  const releases = [];
  const reporter = new TextFieldReporter({
    send: (focused) => {
      sent.push(focused);
      return new Promise((resolve) => releases.push(resolve));
    },
    schedule: (run) => queue.push(run),
  });
  const settle = async () => {
    while (queue.length || releases.length) {
      queue.splice(0).forEach((run) => run());
      releases.splice(0).forEach((release) => release());
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  return { reporter, sent, settle };
}

test("a field gaining and losing focus sends true then false", async () => {
  const { reporter, sent, settle } = fixture();
  reporter.setField(true);
  await settle();
  reporter.setField(false);
  await settle();
  assert.deepEqual(sent, [true, false]);
});

test("a blur followed at once by a focus on another field sends one true", async () => {
  const { reporter, sent, settle } = fixture();
  reporter.setField(true);
  await settle();
  reporter.setField(false);
  reporter.setField(true);
  await settle();
  assert.deepEqual(sent, [true]);
});

test("a focus and blur within one beat sends nothing", async () => {
  const { reporter, sent, settle } = fixture();
  reporter.setField(true);
  reporter.setField(false);
  await settle();
  assert.deepEqual(sent, []);
});

test("nothing is sent while the pane is unfocused", async () => {
  const { reporter, sent, settle } = fixture();
  reporter.setPaneFocused(false);
  reporter.setField(true);
  await settle();
  assert.deepEqual(sent, []);
});

test("nothing is sent while the browser is hidden", async () => {
  const { reporter, sent, settle } = fixture();
  reporter.setVisible(false);
  reporter.setField(true);
  await settle();
  assert.deepEqual(sent, []);
});

test("pane focus-out sends nothing, and focus-in sends true again if the field still has focus", async () => {
  const { reporter, sent, settle } = fixture();
  reporter.setField(true);
  await settle();
  reporter.setPaneFocused(false);
  await settle();
  assert.deepEqual(sent, [true]);
  reporter.setPaneFocused(true);
  await settle();
  assert.deepEqual(sent, [true, true]);
});

test("hiding sends nothing, and showing sends true again if the field still has focus", async () => {
  const { reporter, sent, settle } = fixture();
  reporter.setField(true);
  await settle();
  reporter.setVisible(false);
  await settle();
  reporter.setVisible(true);
  await settle();
  assert.deepEqual(sent, [true, true]);
});

test("pane focus-in with no field focused sends nothing", async () => {
  const { reporter, sent, settle } = fixture();
  reporter.setPaneFocused(false);
  reporter.setPaneFocused(true);
  await settle();
  assert.deepEqual(sent, []);
});

test("a field blurred while the pane is unfocused is not announced on focus-in", async () => {
  const { reporter, sent, settle } = fixture();
  reporter.setField(true);
  await settle();
  reporter.setPaneFocused(false);
  reporter.setField(false);
  reporter.setPaneFocused(true);
  await settle();
  assert.deepEqual(sent, [true]);
});

test("one request is in flight at a time and the latest state wins", async () => {
  const queue = [];
  const releases = [];
  const log = [];
  const slow = new TextFieldReporter({
    send: (focused) => {
      log.push(focused);
      return new Promise((resolve) => releases.push(resolve));
    },
    schedule: (run) => queue.push(run),
  });
  slow.setField(true);
  queue.splice(0).forEach((run) => run());
  slow.setField(false);
  queue.splice(0).forEach((run) => run());
  assert.deepEqual(log, [true]);
  releases.splice(0).forEach((release) => release());
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(log, [true, false]);
});

test("a failed send does not stop later states from being sent", async () => {
  const sent = [];
  const queue = [];
  const reporter = new TextFieldReporter({
    send: async (focused) => {
      sent.push(focused);
      throw new Error("down");
    },
    schedule: (run) => queue.push(run),
  });
  reporter.setField(true);
  queue.splice(0).forEach((run) => run());
  await new Promise((resolve) => setImmediate(resolve));
  reporter.setField(false);
  queue.splice(0).forEach((run) => run());
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(sent, [true, false]);
});
