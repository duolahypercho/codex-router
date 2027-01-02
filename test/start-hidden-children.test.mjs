import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// A console child spawned by a parent that has no console of its own gets a
// window unless `windowsHide` is set, and the gateway supervisor restarts the
// child when that window is closed. The failure is invisible on macOS and
// Linux and needs a Windows desktop session to reproduce, so a source
// assertion on the one spawn site is the cheap guard.
test("the supervisor spawns every service child with windowsHide", () => {
  const source = readFileSync(path.join(root, "src", "start.mjs"), "utf8");
  const start = source.indexOf("function run(command, args");
  assert.notEqual(start, -1, "start.mjs must keep its run() spawn helper");
  const spawnCall = source.slice(start, source.indexOf("childExits.set(child", start));
  assert.match(spawnCall, /\bspawn\(/);
  assert.match(spawnCall, /windowsHide:\s*true/);
  // Spread last so a spawnable.options override still wins, as before.
  assert.ok(
    spawnCall.indexOf("windowsHide: true") < spawnCall.indexOf("...spawnable.options"),
    "windowsHide must precede the spawnable.options spread",
  );
});
