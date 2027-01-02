import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Task Scheduler cannot tell that the router is dead while its launcher tree
// (wscript.exe -> cmd.exe) is still alive: the task instance stays Running,
// and `MultipleInstances IgnoreNew` drops the minute heartbeat that would
// relaunch it. The Windows wrapper therefore starts this watchdog beside the
// router. When the router port stays closed past a startup grace period, it
// kills the launcher tree (the wrapper's cmd.exe, which is this process's
// parent). The task instance then ends and the next heartbeat starts a fresh
// router.

export const WATCHDOG_INTERVAL_MS = 20_000;
export const WATCHDOG_GRACE_MS = 180_000;
export const WATCHDOG_FAILURE_LIMIT = 3;
export const WATCHDOG_PROBE_TIMEOUT_MS = 3_000;

// Pure decision step so the policy is testable without sockets or timers.
// `up` is the latest probe result; `failures` counts consecutive failed probes
// made after the grace period; returns the next count and whether to recycle.
export function nextWatchdogState({ failures, up, elapsedMs, graceMs = WATCHDOG_GRACE_MS, limit = WATCHDOG_FAILURE_LIMIT }) {
  if (up) return { failures: 0, recycle: false };
  // A router that is still starting (LiteLLM warm-up) has not opened its port.
  if (elapsedMs < graceMs) return { failures: 0, recycle: false };
  const next = failures + 1;
  return { failures: next, recycle: next >= limit };
}

export function probePort(port, { host = "127.0.0.1", timeoutMs = WATCHDOG_PROBE_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    const finish = (result) => {
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

// The watchdog must never hold the router's log open. `cmd.exe` refuses a
// second `>> file` redirect while another process started with one still has
// the file open, so a watchdog launched with `>> router.log` made the router's
// own redirect in the same wrapper fail ("being used by another process") and
// the router never started. It therefore logs to a file of its own, opened and
// closed per line, and the wrapper points its stdio at NUL.
export function watchdogLogPath(env = process.env) {
  const directory = env.CODEX_ROUTER_STATE_DIR || env.MODEL_ROUTER_STATE_DIR;
  return directory ? path.join(directory, "service-watchdog.log") : undefined;
}

function log(message) {
  const line = `[codex-router-watchdog] ${new Date().toISOString()} ${message}\n`;
  const target = watchdogLogPath();
  try {
    if (target) appendFileSync(target, line);
    else process.stderr.write(line);
  } catch {
    // Diagnostics must never take the watchdog down.
  }
}

// `kill(pid, 0)` probes without signalling. EPERM still means the process
// exists; only ESRCH means it is gone.
export function processAlive(pid, kill = process.kill.bind(process)) {
  try {
    kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

export async function runWatchdog({
  port,
  launcherPid,
  intervalMs = WATCHDOG_INTERVAL_MS,
  probe = probePort,
  kill = (pid) => execFileSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }),
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  alive = processAlive,
  maxTicks = Infinity,
} = {}) {
  const startedAt = now();
  let failures = 0;
  for (let tick = 0; tick < maxTicks; tick += 1) {
    await sleep(intervalMs);
    // The launcher is gone (the router exited, or the task was stopped). There
    // is nothing left to recycle and the heartbeat will relaunch the wrapper,
    // which starts a fresh watchdog, so this one must not linger.
    if (!alive(launcherPid)) {
      log(`launcher ${launcherPid} is gone; the watchdog is exiting`);
      return "orphaned";
    }
    const up = await probe(port);
    const step = nextWatchdogState({ failures, up, elapsedMs: now() - startedAt });
    failures = step.failures;
    if (!step.recycle) continue;
    log(`router port ${port} has been closed for ${failures} probes; ending launcher ${launcherPid} so the heartbeat can relaunch it`);
    try {
      kill(launcherPid);
    } catch (error) {
      log(`could not end launcher ${launcherPid}: ${error.message}`);
    }
    return "recycled";
  }
  return "stopped";
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const port = Number(process.env.CODEX_ROUTER_PORT);
  // The wrapper's cmd.exe starts this process, so its parent is the launcher
  // whose death lets Task Scheduler see the instance end.
  const launcherPid = process.ppid;
  if (!Number.isSafeInteger(port) || port <= 0 || !launcherPid) {
    log("CODEX_ROUTER_PORT is not set; the watchdog has nothing to watch");
    process.exit(2);
  }
  await runWatchdog({ port, launcherPid });
}
