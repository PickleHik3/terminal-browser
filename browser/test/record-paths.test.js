const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const { tempRoot } = require("shared");
const { newRecordingDir } = require("../dist/record/paths.js");

test("recordings go to /tmp, or to the user's own folder when /tmp is closed to it", (t) => {
  t.mock.method(fs, "accessSync", () => {});
  assert.equal(tempRoot(), "/tmp");
  assert.equal(path.dirname(newRecordingDir("http://localhost:3000/")), "/tmp/recordings");

  t.mock.method(fs, "accessSync", () => {
    throw new Error("EACCES");
  });
  assert.equal(tempRoot(), os.tmpdir());
  assert.equal(path.dirname(newRecordingDir("http://localhost:3000/")), path.join(os.tmpdir(), "recordings"));
});
