import assert from "node:assert/strict";
import net from "node:net";
import test from "node:test";
import { nextWatchdogState, probePort, runWatchdog } from "../src/service-watchdog.mjs";

test("a closed port during startup grace never counts as a failure", () => {
  const step = nextWatchdogState({ failures: 0, up: false, elapsedMs: 10_000, graceMs: 180_000, limit: 3 });
  assert.deepEqual(step, { failures: 0, recycle: false });
});

test("a healthy probe resets the failure count", () => {
  const step = nextWatchdogState({ failures: 2, up: true, elapsedMs: 500_000 });
  assert.deepEqual(step, { failures: 0, recycle: false });
});

test("consecutive failures after grace recycle at the limit", () => {
  let state = { failures: 0 };
  const outcomes = [];
  for (let i = 0; i < 3; i += 1) {
    state = nextWatchdogState({ failures: state.failures, up: false, elapsedMs: 300_000, limit: 3 });
    outcomes.push(state.recycle);
  }
  assert.deepEqual(outcomes, [false, false, true]);
});

test("runWatchdog ends the launcher once the router goes away", async () => {
  let clock = 0;
  const probes = [true, true, false, false, false, false];
  const killed = [];
  const result = await runWatchdog({
    port: 4202,
    launcherPid: 4321,
    intervalMs: 20_000,
    probe: async () => probes.shift(),
    kill: (pid) => killed.push(pid),
    now: () => clock,
    sleep: async (ms) => {
      clock += ms * 10; // fast-forward past the startup grace period
    },
  });
  assert.equal(result, "recycled");
  assert.deepEqual(killed, [4321]);
});

test("runWatchdog leaves a healthy router alone", async () => {
  const killed = [];
  const result = await runWatchdog({
    port: 4202,
    launcherPid: 1,
    probe: async () => true,
    kill: (pid) => killed.push(pid),
    sleep: async () => {},
    maxTicks: 10,
  });
  assert.equal(result, "stopped");
  assert.deepEqual(killed, []);
});

test("probePort tells an open port from a closed one", async () => {
  const server = net.createServer().listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const { port } = server.address();
  assert.equal(await probePort(port), true);
  await new Promise((resolve) => server.close(resolve));
  assert.equal(await probePort(port), false);
});
