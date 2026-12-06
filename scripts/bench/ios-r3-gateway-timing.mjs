// Bench only. Never install with NODE_OPTIONS or redirect Gateway logs here.
import { channel } from "node:diagnostics_channel";
import { createWriteStream } from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute, join } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { isMainThread } from "node:worker_threads";
import { isForegroundGatewayRunArgv } from "../../gateway-run-argv.mjs";

const rpcChannel = "openclaw.gateway.rpc";
const listChannel = "openclaw.session.list";
// Methods in R3 flows. Other registered/plugin names count as 'other', never as input text.
const methods = new Set([
  "agent.identity.get",
  "agent.wait",
  "agents.list",
  "chat.abort",
  "chat.history",
  "chat.message.get",
  "chat.metadata",
  "chat.send",
  "chat.startup",
  "commands.list",
  "config.get",
  "connect",
  "controlUi.sessionPullRequests.subscribe",
  "cron.list",
  "gateway.identity.get",
  "health",
  "models.list",
  "session.typing",
  "sessions.create",
  "sessions.describe",
  "sessions.groups.list",
  "sessions.list",
  "sessions.messages.subscribe",
  "sessions.messages.unsubscribe",
  "sessions.observer.visibility",
  "sessions.patch",
  "sessions.resolve",
  "sessions.search",
  "sessions.subscribe",
  "sessions.usage",
  "skills.status",
  "system-presence",
  "usage.status",
  "users.prefs.get",
  "users.self",
]);
function enumeration(value, allowed) {
  return allowed.includes(value) ? value : undefined;
}
function milliseconds(value) {
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}
function count(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function rpc(event) {
  if (event?.type !== "gateway.rpc" || typeof event.method !== "string") return;
  const phase = enumeration(event.phase, ["received", "response", "handler", "dispatch"]);
  if (!phase) return;
  const method = methods.has(event.method) ? event.method : "other";
  const row = { channel: rpcChannel, method, phase };
  if (phase === "received") {
    row.clientKind = enumeration(event.clientKind, [
      "ios",
      "control-ui",
      "macos",
      "android",
      "node",
      "plugin",
      "cli",
      "other",
    ]);
    return row;
  }
  row.durationMs = milliseconds(event.durationMs);
  if (phase === "handler") {
    row.admissionMs = milliseconds(event.admissionMs);
    row.outcome = enumeration(event.outcome, ["returned", "threw"]);
  } else if (phase === "dispatch") {
    row.queueWaitMs = milliseconds(event.queueWaitMs);
    row.outcome = enumeration(event.outcome, ["returned", "threw", "rejected", "cancelled"]);
  } else {
    row.outcome = enumeration(event.outcome, ["ok", "error", "suppressed", "unavailable"]);
    row.responseBytes = count(event.responseBytes);
    if (typeof event.firstResponse === "boolean") row.firstResponse = event.firstResponse;
    if (method === "sessions.list" && row.outcome === "ok") {
      const list = event.sessionsList;
      row.clientKind = enumeration(list?.clientKind, [
        "openclaw-ios",
        "openclaw-control-ui",
        "cli",
      ]);
      row.source = enumeration(list?.source, ["wire", "internal"]);
      row.rowsOutcome = enumeration(list?.rowsOutcome, [
        "unchanged",
        "delta",
        "full-no-base",
        "full-with-base",
        "not-sidebar",
      ]);
      if (row.rowsOutcome === "full-with-base") {
        row.baseMissReason = enumeration(list?.baseMissReason, [
          "unknown-base",
          "all-rows-changed",
        ]);
      }
    }
  }
  return row;
}

function listTiming(event) {
  const method = enumeration(event?.operation, ["sessions.list", "sessions.subscribe"]);
  if (!method) return;
  const phaseDurationsMs = {};
  for (const stage of [
    "setup",
    "materialize",
    "storeLoad",
    "filterSetup",
    "rows",
    "sharing",
    "decoration",
    "visibilityRepair",
    "response",
    "handlerExit",
  ]) {
    const value = milliseconds(event.phaseDurationsMs?.[stage]);
    if (value !== undefined) phaseDurationsMs[stage] = value;
  }
  const row = {
    channel: listChannel,
    method,
    handlerElapsedMs: milliseconds(event.handlerElapsedMs),
    phaseDurationsMs,
    handlerOutcome: enumeration(event.handlerOutcome, ["returned", "threw"]),
    responseOutcome: enumeration(event.responseOutcome, ["none", "ok", "error", "threw"]),
  };
  for (const key of [
    "prepareSyncMs",
    "rowSyncMs",
    "yieldWaitMs",
    "prepareThreadCpuMs",
    "rowThreadCpuMs",
    "responseThreadCpuMs",
  ]) {
    row[key] = milliseconds(event[key]);
  }
  for (const key of [
    "yieldCount",
    "selectedRowCount",
    "dirtyRowCount",
    "materializedRowCount",
    "reusedRowCount",
    "limit",
    "offset",
  ]) {
    row[key] = count(event[key]);
  }
  return row;
}

// Separate Gateway metadata API, not a third diagnostics_channel subscription. It does
// not supply privateData. A miss is NOT an eviction; each retired event counts once.
export function observeListRetention(subscribe, write) {
  const types = ["sessions.list.retention", "sessions.list.baseline.retired"];
  return subscribe(
    (event, metadata) => {
      if (!metadata.trusted) return;
      if (event.type === "sessions.list.retention") {
        const views = count(event.views),
          refs = count(event.refs),
          estimatedBytes = count(event.estimatedBytes);
        if (views !== undefined && refs !== undefined && estimatedBytes !== undefined) {
          write({ type: "sessions.list.retention", views, refs, estimatedBytes });
        }
      } else if (event.type === "sessions.list.baseline.retired") {
        const cause = enumeration(event.cause, ["view-evicted", "history-evicted"]);
        if (cause) write({ type: "sessions.list.baseline.retired", cause, count: 1 });
      }
    },
    { include: types, includeTrusted: types },
  );
}

// E0 already invokes --profile ios-r3 in an env-i sandbox with its own state dir.
// No file or subscriptions in ordinary CLI commands, workers or unprofiled Gateways
// unless the fixture explicitly names a destination; never fall back to the user's state.
const profileIndex = process.argv.indexOf("--profile");
const benchProfile = profileIndex >= 2 && process.argv[profileIndex + 1] === "ios-r3";
const benchState = process.env.OPENCLAW_STATE_DIR;
const target =
  process.env.OPENCLAW_IOS_R3_TIMING_FILE ||
  (benchProfile &&
    benchState &&
    isAbsolute(benchState) &&
    join(benchState, "ios-r3-gateway-timing.jsonl"));
if (isMainThread && target && isForegroundGatewayRunArgv(process.argv)) {
  if (!isAbsolute(target)) throw new Error("An absolute bench timing path is required");
  const out = createWriteStream(target, { flags: "a", mode: 0o600 });
  out.on("error", () => {
    throw new Error("Bench timing output unavailable");
  });
  const write = (row) =>
    out.write(JSON.stringify({ atMs: performance.timeOrigin + performance.now(), ...row }) + "\n");
  for (const [name, reduce] of [
    [rpcChannel, rpc],
    [listChannel, listTiming],
  ]) {
    channel(name).subscribe((event) => {
      const row = reduce(event);
      if (row) write(row);
    });
  }
  if (benchProfile) {
    // Resolve from the serving checkout, not the E1 worktree that contains this preload.
    const sdk = createRequire(process.argv[1]).resolve("openclaw/plugin-sdk/diagnostic-runtime");
    const { onInternalDiagnosticEvent } = await import(pathToFileURL(sdk).href);
    observeListRetention(onInternalDiagnosticEvent, write);
  }
}
