import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  refreshCatalog,
  refreshCatalogCompletionMessage,
} from "../src/refresh-catalog.mjs";

const noJournal = {
  begin() {},
  clear() {},
  read() { return undefined; },
};
const noLock = (operation) => operation();
const noAccountRefresh = async () => ({ status: "unavailable" });

function recordingRunner({
  signed = true,
  signedProviderMode = signed ? "root-openai" : undefined,
  loginFree = false,
  model,
  failAt,
} = {}) {
  const calls = [];
  return {
    calls,
    run(script, args) {
      calls.push([script, args]);
      const index = calls.length;
      if (index === failAt) {
        return { status: 75, stdout: "", stderr: "forced catalog failure" };
      }
      if (script === "config-manager.mjs" && args[0] === "status") {
        return {
          status: 0,
          stdout: `${JSON.stringify({
            mode: "router",
            signed_routing: signed,
            signed_provider_mode: signedProviderMode,
            login_free: loginFree,
            model: model || null,
          })}\n`,
          stderr: "",
        };
      }
      return {
        status: 0,
        stdout: script === "catalog.mjs" ? '{"models":1}\n' : "",
        stderr: "",
      };
    },
  };
}

test("ordinary routed refresh avoids config mutation when the native cache is safe", async () => {
  const runner = recordingRunner();
  const result = await refreshCatalog({
    canRefreshInPlace: () => true,
    refreshAccountCatalog: noAccountRefresh,
    run: runner.run,
    lock: noLock,
  });
  assert.deepEqual(runner.calls, [
    ["config-manager.mjs", ["status"]],
    ["catalog.mjs", ["--refresh-native"]],
  ]);
  assert.equal(result.catalogOutput, '{"models":1}\n');
});

test("refresh orchestration carries the account refresh outcome to its completion message", async () => {
  const runner = recordingRunner();
  const result = await refreshCatalog({
    canRefreshInPlace: () => true,
    refreshAccountCatalog: async () => ({ status: "failed" }),
    run: runner.run,
    lock: noLock,
  });
  assert.equal(result.nativeAccountRefresh, "failed");
  assert.match(
    refreshCatalogCompletionMessage(result.nativeAccountRefresh),
    /live account catalog could not be refreshed/,
  );
});

test("refresh completion distinguishes live account success, fallback, and disabled discovery", () => {
  assert.match(refreshCatalogCompletionMessage("updated"), /Native account, bundled/);
  assert.match(refreshCatalogCompletionMessage("not-modified"), /Native account, bundled/);
  assert.match(refreshCatalogCompletionMessage("failed"), /live account catalog could not be refreshed/);
  assert.match(refreshCatalogCompletionMessage("unavailable"), /cached and bundled data/);
  assert.match(refreshCatalogCompletionMessage("disabled"), /^Bundled native and external/);
});

test("refresh orchestration restores signed routing and republishes the routed catalog", async () => {
  const runner = recordingRunner();
  const result = await refreshCatalog({
    canRefreshInPlace: () => false,
    refreshAccountCatalog: noAccountRefresh,
    run: runner.run,
    lock: noLock,
  });
  assert.deepEqual(runner.calls, [
    ["config-manager.mjs", ["status"]],
    ["config-manager.mjs", ["disable"]],
    ["catalog.mjs", ["--refresh-native"]],
    ["config-manager.mjs", ["enable"]],
    ["config-manager.mjs", ["signed-enable", "--preserve-root-openai"]],
    ["catalog.mjs", []],
  ]);
  assert.equal(result.catalogOutput, '{"models":1}\n');
});

test("refresh orchestration restores the active transport after catalog failure", async () => {
  const runner = recordingRunner({ failAt: 3 });
  await assert.rejects(
    refreshCatalog({
      canRefreshInPlace: () => false,
      refreshAccountCatalog: noAccountRefresh,
      run: runner.run,
      lock: noLock,
    }),
    /catalog\.mjs exited with status 75.*forced catalog failure/s,
  );
  assert.deepEqual(runner.calls, [
    ["config-manager.mjs", ["status"]],
    ["config-manager.mjs", ["disable"]],
    ["catalog.mjs", ["--refresh-native"]],
    ["config-manager.mjs", ["enable"]],
    ["config-manager.mjs", ["signed-enable", "--preserve-root-openai"]],
    ["catalog.mjs", []],
  ]);
});

test("refresh restores a provider-switch signed mode without changing its mode", async () => {
  const runner = recordingRunner({ signedProviderMode: "provider-switch" });
  await refreshCatalog({
    canRefreshInPlace: () => false,
    refreshAccountCatalog: noAccountRefresh,
    run: runner.run,
    lock: noLock,
  });
  assert.deepEqual(runner.calls, [
    ["config-manager.mjs", ["status"]],
    ["config-manager.mjs", ["disable"]],
    ["catalog.mjs", ["--refresh-native"]],
    ["config-manager.mjs", ["enable"]],
    ["config-manager.mjs", ["signed-enable"]],
    ["catalog.mjs", []],
  ]);
});

test("ordinary routed refresh also republishes external models after restore", async () => {
  const runner = recordingRunner({ signed: false });
  await refreshCatalog({
    canRefreshInPlace: () => false,
    refreshAccountCatalog: noAccountRefresh,
    run: runner.run,
    lock: noLock,
  });
  assert.deepEqual(runner.calls, [
    ["config-manager.mjs", ["status"]],
    ["config-manager.mjs", ["disable"]],
    ["catalog.mjs", ["--refresh-native"]],
    ["config-manager.mjs", ["enable"]],
    ["catalog.mjs", []],
  ]);
});

test("refresh orchestration restores identity-preserving login-free mode and its model", async () => {
  const runner = recordingRunner({
    signed: false,
    loginFree: true,
    model: "gpt-5.6-sol",
  });
  await refreshCatalog({
    canRefreshInPlace: () => true,
    refreshAccountCatalog: noAccountRefresh,
    run: runner.run,
    aliases: () => ({ "gpt-5.6-sol": "deepseek/deepseek-v4-pro" }),
    aliasFor: (slug) => slug === "deepseek/deepseek-v4-pro" ? "gpt-5.6-terra" : undefined,
    journal: noJournal,
    lock: noLock,
  });
  assert.deepEqual(runner.calls, [
    ["config-manager.mjs", ["status"]],
    [
      "config-manager.mjs",
      ["disable", "--preserve-login-free-state", "--park-login-free-refresh"],
    ],
    ["catalog.mjs", ["--refresh-native"]],
    [
      "config-manager.mjs",
      [
        "login-free-enable",
        "deepseek/deepseek-v4-pro",
        "--restore-disabled-login-free",
      ],
    ],
    ["catalog.mjs", []],
    [
      "config-manager.mjs",
      ["login-free-enable", "gpt-5.6-terra", "--complete-login-free-refresh"],
    ],
  ]);
});

test("pending refresh resumes and completes only with an alias for the same canonical route", async () => {
  const runner = recordingRunner({
    signed: false,
    loginFree: true,
    model: "old-alias",
  });
  const pending = {
    canonicalModel: "deepseek/deepseek-v4-pro",
    displayModel: "old-alias",
  };
  await refreshCatalog({
    canRefreshInPlace: () => true,
    refreshAccountCatalog: noAccountRefresh,
    run: runner.run,
    aliases: () => ({ "old-alias": pending.canonicalModel }),
    aliasFor: (slug) => slug === pending.canonicalModel ? "fresh-alias" : undefined,
    journal: {
      begin() {},
      clear() {},
      read() { return pending; },
    },
    lock: noLock,
  });
  assert.deepEqual(runner.calls, [
    ["config-manager.mjs", ["enable", "--resume-login-free-refresh"]],
    ["config-manager.mjs", ["status"]],
    [
      "config-manager.mjs",
      ["disable", "--preserve-login-free-state", "--park-login-free-refresh"],
    ],
    ["catalog.mjs", ["--refresh-native"]],
    [
      "config-manager.mjs",
      [
        "login-free-enable",
        pending.canonicalModel,
        "--restore-disabled-login-free",
      ],
    ],
    ["catalog.mjs", []],
    [
      "config-manager.mjs",
      ["login-free-enable", "fresh-alias", "--complete-login-free-refresh"],
    ],
  ]);
});

test("the CLI answers help and refuses unknown arguments without refreshing", () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "refresh-catalog-help-"));
  const script = fileURLToPath(new URL("../src/refresh-catalog.mjs", import.meta.url));
  const run = (argument) => spawnSync(process.execPath, [script, argument], {
    encoding: "utf8",
    env: { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, ".codex") },
  });
  try {
    for (const flag of ["--help", "-h"]) {
      const result = run(flag);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /^Usage: refresh-catalog/);
      assert.doesNotMatch(result.stdout, /catalogs refreshed/);
    }
    const unknown = run("--dry-run");
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /Unknown argument: --dry-run/);
    assert.deepEqual(readdirSync(home), []);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
