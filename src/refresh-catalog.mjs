import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { nativeCatalogCanRefreshInPlace } from "./catalog.mjs";
import { refreshNativeAccountCatalog } from "./native-account-catalog.mjs";
import { SOURCE_ROOT } from "./paths.mjs";
import {
  beginLoginFreeRefresh,
  clearLoginFreeRefreshJournal,
  readLoginFreeRefreshJournal,
} from "./login-free-refresh-journal.mjs";
import { withLoginFreeRefreshLock } from "./login-free-refresh-lock.mjs";
import { nativeAliasFor, readNativeAliases } from "./native-alias.mjs";
import { routerNodeBinary } from "./node-runtime.mjs";

function nodeRunner(script, args) {
  return spawnSync(routerNodeBinary(), [path.join(SOURCE_ROOT, "src", script), ...args], {
    cwd: SOURCE_ROOT,
    env: process.env,
    encoding: "utf8",
  });
}

function checked(run, script, args) {
  const result = run(script, args);
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `${script} exited with status ${result.status ?? "unknown"}` +
        `${result.stderr ? `: ${result.stderr.trim()}` : "."}`,
    );
  }
  return result;
}

export function refreshCatalogCompletionMessage(status) {
  if (status === "disabled") {
    return "Bundled native and external model catalogs refreshed. Fully quit and reopen Codex.\n";
  }
  if (status === "failed" || status === "unavailable" || status === "stale-client") {
    return "External models refreshed; native models were rebuilt from available cached and bundled data because the live account catalog could not be refreshed. Fully quit and reopen Codex.\n";
  }
  return "Native account, bundled, and external model catalogs refreshed. Fully quit and reopen Codex.\n";
}

function restoreTransport(
  run,
  { signed, signedProviderMode, loginFree, loginFreeModel, loginFreeDisplayModel },
  aliasFor,
) {
  if (loginFree) {
    checked(
      run,
      "config-manager.mjs",
      [
        "login-free-enable",
        ...(loginFreeModel ? [loginFreeModel] : []),
        "--restore-disabled-login-free",
      ],
    );
  } else {
    checked(run, "config-manager.mjs", ["enable"]);
    if (signed) {
      checked(run, "config-manager.mjs", [
        "signed-enable",
        ...(signedProviderMode === "root-openai" ? ["--preserve-root-openai"] : []),
      ]);
    }
  }
  try {
    checked(run, "catalog.mjs", []);
  } catch (error) {
    if (loginFree && loginFreeDisplayModel) {
      try {
        checked(run, "config-manager.mjs", [
          "login-free-enable",
          loginFreeDisplayModel,
          "--complete-login-free-refresh",
        ]);
      } catch (restoreError) {
        throw new AggregateError(
          [error, restoreError],
          "The routed catalog failed and the prior login-free model could not be restored.",
        );
      }
    }
    throw error;
  }
  if (loginFree && loginFreeModel) {
    // The refreshed native catalog can assign a different allowlisted slug to
    // the same external route. Select the fresh alias after publication so the
    // desktop picker highlights and dispatches the route the user had chosen,
    // rather than preserving a stale native slug that may now name another
    // external model.
    checked(run, "config-manager.mjs", [
      "login-free-enable",
      aliasFor(loginFreeModel) || loginFreeModel,
      "--complete-login-free-refresh",
    ]);
  }
}

async function refreshCatalogUnlocked({
  run = nodeRunner,
  canRefreshInPlace = nativeCatalogCanRefreshInPlace,
  refreshAccountCatalog = refreshNativeAccountCatalog,
  aliases = readNativeAliases,
  aliasFor = nativeAliasFor,
  journal = {
    begin: beginLoginFreeRefresh,
    clear: clearLoginFreeRefreshJournal,
    read: readLoginFreeRefreshJournal,
  },
} = {}) {
  const nativeAccountRefresh = await refreshAccountCatalog({ force: true });
  // A killed refresh can leave the exact direct provider source parked while
  // the login-free provider state is intentionally retained. Only the private
  // journal written by this operation makes that otherwise ambiguous pair
  // recoverable; config-manager keeps all no-journal cases fail-closed.
  const pendingJournal = journal.read();
  if (pendingJournal) {
    checked(run, "config-manager.mjs", ["enable", "--resume-login-free-refresh"]);
  }
  const statusResult = checked(run, "config-manager.mjs", ["status"]);
  let status;
  try {
    status = JSON.parse(statusResult.stdout);
  } catch {
    throw new Error("config-manager.mjs status returned invalid JSON.");
  }
  const routed = status.mode === "router";
  const signed = status.signed_routing === true;
  const loginFree = status.login_free === true;
  if (pendingJournal && !loginFree) {
    throw new Error("The pending login-free refresh could not restore its managed transport.");
  }
  const transport = {
    signed,
    signedProviderMode: signed ? status.signed_provider_mode : undefined,
    loginFree,
    loginFreeDisplayModel: loginFree
      ? pendingJournal?.displayModel || status.model
      : undefined,
    loginFreeModel: loginFree
      ? pendingJournal?.canonicalModel || aliases()[status.model] || status.model
      : undefined,
  };
  let restoreNeeded = false;
  let catalogResult;
  // The router refreshes a known-native account cache directly, independently
  // of model_catalog_json. Rebuild from it without rewriting config.toml; this
  // also avoids needless failures when another Windows process has the config
  // open without delete sharing. Login-free mode still requires the journaled
  // transport transition below.
  if (routed && !loginFree && canRefreshInPlace()) {
    catalogResult = checked(run, "catalog.mjs", ["--refresh-native"]);
    return {
      catalogOutput: catalogResult.stdout || "",
      nativeAccountRefresh: nativeAccountRefresh.status,
    };
  }
  try {
    if (routed) {
      if (loginFree) {
        journal.begin({
          canonicalModel: transport.loginFreeModel,
          displayModel: transport.loginFreeDisplayModel,
        });
      }
      checked(run, "config-manager.mjs", [
        "disable",
        ...(loginFree ? ["--preserve-login-free-state"] : []),
        ...(loginFree ? ["--park-login-free-refresh"] : []),
      ]);
      restoreNeeded = true;
      if (
        loginFree &&
        process.env.MODEL_ROUTER_TEST_EXIT_AFTER_LOGIN_FREE_PARK === "1"
      ) {
        process.exit(86);
      }
    }
    catalogResult = checked(run, "catalog.mjs", ["--refresh-native"]);
    if (restoreNeeded) {
      restoreTransport(run, transport, aliasFor);
      restoreNeeded = false;
      if (loginFree) journal.clear();
    }
  } catch (error) {
    if (restoreNeeded) {
      try {
        restoreTransport(run, transport, aliasFor);
        restoreNeeded = false;
        if (loginFree) journal.clear();
      } catch (restoreError) {
        throw new AggregateError(
          [error, restoreError],
          "Catalog refresh failed and the previous routing transport could not be restored.",
        );
      }
    }
    throw error;
  }
  return {
    catalogOutput: catalogResult.stdout || "",
    nativeAccountRefresh: nativeAccountRefresh.status,
  };
}

export async function refreshCatalog({
  lock = withLoginFreeRefreshLock,
  lockOptions,
  ...options
} = {}) {
  return lock(() => refreshCatalogUnlocked(options), lockOptions);
}

async function main() {
  const [argument] = process.argv.slice(2);
  if (argument === "--help" || argument === "-h") {
    process.stdout.write(`Usage: refresh-catalog

Rebuilds the merged Codex model catalog from the native account, bundled, and
external model lists. Takes no options. Fully quit and reopen Codex afterwards.
`);
    return;
  }
  if (argument !== undefined) throw new Error(`Unknown argument: ${argument}`);
  const { catalogOutput, nativeAccountRefresh } = await refreshCatalog();
  if (catalogOutput) process.stdout.write(catalogOutput);
  process.stdout.write(refreshCatalogCompletionMessage(nativeAccountRefresh));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
