import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { resolveOpenClawCliRespawn } from "../../cli-invocation.mjs";
import { runRespawnedChild } from "../../node-runtime-recovery.mjs";

const self = fileURLToPath(import.meta.url);
const preload = fileURLToPath(new URL("./ios-r3-gateway-timing.mjs", import.meta.url));
const rpc = "openclaw.gateway.rpc";
const list = "openclaw.session.list";
const sentinel = "SYNTHETIC_UNENUMERATED_VALUE";
const enabled = () => [rpc, list].map((name) => channel(name).hasSubscribers);

function publishFixture() {
  const send = (fields) =>
    channel(rpc).publish({
      type: "gateway.rpc",
      method: "sessions.list",
      payload: { token: sentinel },
      requestId: sentinel,
      ...fields,
    });
  send({ phase: "received", clientKind: "ios" });
  send({ phase: "handler", durationMs: 4.5, admissionMs: 1.25, outcome: "returned" });
  send({ phase: "dispatch", durationMs: 10, queueWaitMs: 0, outcome: "returned" });
  for (const reason of ["unknown-base", "all-rows-changed", sentinel]) {
    send({
      phase: "response",
      outcome: "ok",
      durationMs: 9,
      firstResponse: true,
      responseBytes: 123,
      sessionsList: {
        rowsOutcome: "full-with-base",
        baseMissReason: reason,
        clientKind: "openclaw-ios",
        source: "wire",
        sessionId: sentinel,
      },
    });
  }
  send({
    phase: "response",
    method: sentinel,
    outcome: sentinel,
    durationMs: sentinel,
    responseBytes: -1,
  });
  send({ phase: sentinel, method: sentinel });
  channel(list).publish({
    operation: "sessions.subscribe",
    handlerElapsedMs: 10,
    phaseDurationsMs: {
      setup: 2,
      materialize: 4.5,
      response: 0,
      sharing: sentinel,
      storeLoad: Infinity,
      [sentinel]: 99,
    },
    responseOutcome: "ok",
    handlerOutcome: "returned",
    rowSyncMs: 3,
    reusedRowCount: 2,
    dirtyRowCount: 0.5,
    selectedRowCount: sentinel,
    payload: sentinel,
    rows: [sentinel],
    views: 100,
    refs: 100,
    estimatedBytes: 100,
    baseMissReason: sentinel,
  });
  channel(list).publish({ operation: sentinel });
  channel("openclaw.gateway.ws").publish({ operation: "sessions.list", method: sentinel });
  assert.equal(channel("openclaw.gateway.ws").hasSubscribers, false);
  assert.equal(channel("sessions.list.retention").hasSubscribers, false);
}

if (process.env.R3_FIXTURE_ROLE === "launcher") {
  // Use the actual launcher child planner and IPC runner. Only the child publishes.
  await runRespawnedChild(
    resolveOpenClawCliRespawn({ env: { ...process.env, R3_FIXTURE_ROLE: "publish" } }),
  );
} else if (process.env.R3_FIXTURE_ROLE === "publish") {
  publishFixture();
  process.stdout.write(JSON.stringify(enabled()));
} else if (process.env.R3_FIXTURE_ROLE === "real-handler") {
  // The invalid-params branch reaches the real list handler without any database or listener.
  const { sessionReadHandlers } = await import("../../src/gateway/server-methods/sessions-read.ts");
  const { createGatewayRpcDiagnostics, GatewayRpcDiagnostics } =
    await import("../../src/gateway/server/ws-connection/request-diagnostics.ts");
  const method = "sessions.list";
  const params = { limit: -1 };
  const owner = createGatewayRpcDiagnostics(
    method,
    undefined,
    {},
    { clientKind: "openclaw-ios", source: "wire", params },
  );
  assert.ok(owner);
  owner.startQueue();
  owner.finishQueue();
  let replies = 0;
  await GatewayRpcDiagnostics.runHandler(
    method,
    () =>
      sessionReadHandlers[method]({
        req: { type: "req", id: sentinel, method },
        params,
        context: {},
        client: null,
        isWebchatConnect: () => false,
        respond(ok) {
          assert.equal(ok, false);
          replies++;
          owner.response("error");
        },
      }),
    owner,
  );
  owner.finish("returned");
  assert.equal(replies, 1);
  const { shareSidebarSessionRows } = await import("../../src/gateway/session-row-presentation.ts");
  const { captureSessionRowGeneration } = await import("../../src/gateway/session-row-identity.ts");
  const { SessionListViewCache } = await import("../../src/gateway/session-list-view-cache.ts");
  const { onInternalDiagnosticEvent, waitForDiagnosticEventsDrained } =
    await import("../../src/infra/diagnostic-events.ts");
  const { observeListRetention } = await import("./ios-r3-gateway-timing.mjs");
  const { setImmediate } = await import("node:timers/promises");
  const previous = [{ key: sentinel, kind: "direct", updatedAt: 1 }];
  const changed = [{ ...previous[0], updatedAt: 2 }];
  const revision = shareSidebarSessionRows(previous).rowsRevision;
  for (const ifRowsRevision of ["delta:" + sentinel, "delta:" + revision]) {
    const params = { ifRowsRevision, rowMode: "sidebar" };
    const diag = createGatewayRpcDiagnostics(
      method,
      undefined,
      {},
      { clientKind: "openclaw-ios", source: "wire", params },
    );
    const payload = shareSidebarSessionRows(changed, ifRowsRevision, [
      captureSessionRowGeneration(previous),
    ]);
    assert.equal(payload.sessions.length, 1);
    assert.equal(Object.hasOwn(payload, "baseMissReason"), false);
    diag.response("ok", undefined, { params, payload });
  }
  const events = [];
  const stop = observeListRetention(onInternalDiagnosticEvent, (event) => events.push(event));
  const flush = async () => {
    await setImmediate();
    await waitForDiagnosticEventsDrained();
  };
  const cache = new SessionListViewCache();
  try {
    const first = cache.get("fixture");
    for (let i = 0; i < 34; i++) cache.setRows(first, [{ ...previous[0], updatedAt: i }], true);
    // 33 generations retired, only 32 can stay. The 513th view displaces the first.
    for (let i = 0; i < 512; i++) cache.get(String(i));
    await flush();
    assert.deepEqual(
      events.filter((e) => e.cause),
      [
        { type: "sessions.list.baseline.retired", cause: "history-evicted", count: 1 },
        { type: "sessions.list.baseline.retired", cause: "view-evicted", count: 1 },
      ],
    );
    assert.equal(events.at(-1).views, 512);
    assert.equal(events.at(-1).refs, 0);
    assert.ok(events.at(-1).estimatedBytes > 0);
    cache.clear();
    await flush();
    assert.deepEqual(events.at(-1), {
      type: "sessions.list.retention",
      views: 0,
      refs: 0,
      estimatedBytes: 0,
    });
  } finally {
    stop();
  }
} else {
  function setup(t) {
    const dir = mkdtempSync(join(tmpdir(), "ios-r3-bench-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "timings.jsonl");
    const run = (role, args, output = file) =>
      spawnSync(process.execPath, args, {
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          OPENCLAW_STATE_DIR: join(dir, "state"),
          OPENCLAW_CONFIG_PATH: join(dir, "state", "openclaw.json"),
          OPENCLAW_IOS_R3_TIMING_FILE: output,
          R3_FIXTURE_ROLE: role,
        },
        encoding: "utf8",
        timeout: 60000,
      });
    const records = () => {
      const raw = readFileSync(file, "utf8");
      assert.equal(raw.includes(sentinel), false);
      return raw
        .trim()
        .split("\n")
        .map((line) => {
          const { atMs, ...row } = JSON.parse(line);
          assert.ok(Number.isFinite(atMs) && atMs > 0);
          return row;
        });
    };
    return { dir, file, run, records };
  }
  const flags = ["--import", preload];
  const foreground = [self, "gateway", "run"];

  test("opt-in requires the preload, a timing target and a foreground Gateway role", (t) => {
    const { file, run } = setup(t);
    for (const [args, output] of [
      [foreground, file],
      [[...flags, ...foreground], ""],
      [[...flags, self, "gateway", "status"], file],
    ]) {
      const result = run("publish", args, output);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), [false, false]);
      assert.equal(existsSync(file), false);
    }
  });

  test("CLI respawn child emits only enumerated RPC and list schema facts", (t) => {
    const { run, records } = setup(t);
    const result = run("launcher", [...flags, ...foreground]);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), [true, true]);
    const base = { channel: rpc, method: "sessions.list" };
    const response = {
      ...base,
      phase: "response",
      outcome: "ok",
      durationMs: 9,
      firstResponse: true,
      responseBytes: 123,
      rowsOutcome: "full-with-base",
      clientKind: "openclaw-ios",
      source: "wire",
    };
    assert.deepEqual(records(), [
      { ...base, phase: "received", clientKind: "ios" },
      { ...base, phase: "handler", durationMs: 4.5, admissionMs: 1.25, outcome: "returned" },
      { ...base, phase: "dispatch", durationMs: 10, queueWaitMs: 0, outcome: "returned" },
      { ...response, baseMissReason: "unknown-base" },
      { ...response, baseMissReason: "all-rows-changed" },
      response,
      { channel: rpc, method: "other", phase: "response" },
      {
        channel: list,
        method: "sessions.subscribe",
        handlerElapsedMs: 10,
        phaseDurationsMs: { setup: 2, materialize: 4.5, response: 0 },
        handlerOutcome: "returned",
        responseOutcome: "ok",
        rowSyncMs: 3,
        reusedRowCount: 2,
      },
    ]);
  });

  test("E0 profile writes occupancy and actual eviction events only, via the serving SDK", (t) => {
    const { dir, run } = setup(t);
    // Model the separate built serving checkout; no plugin, third Node channel, or env override.
    const sdk = join(dir, "runtime.mjs");
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({
        name: "openclaw",
        type: "module",
        exports: { "./plugin-sdk/diagnostic-runtime": "./runtime.mjs" },
      }),
    );
    writeFileSync(
      sdk,
      [
        'import assert from "node:assert/strict";',
        "export function onInternalDiagnosticEvent(cb, filter) {",
        '  const types = ["sessions.list.retention", "sessions.list.baseline.retired"];',
        "  assert.deepEqual(filter, { include: types, includeTrusted: types });",
        "  const send = (evt, trusted = true) => cb(evt, { trusted });",
        "  const gauge = { type: types[0], views: 2, refs: 30, estimatedBytes: 256 };",
        '  send(gauge, false); send({ ...gauge, views: "private" }); send(gauge);',
        '  for (const cause of ["config", "private", "view-evicted", "history-evicted", "history-evicted"]) send({ type: types[1], cause, count: 999, user: "private" });',
        '  send({type: "unrelated", views: 700});',
        "}",
      ].join("\n"),
    );
    mkdirSync(join(dir, "state"));
    const entry = join(dir, "openclaw.mjs");
    writeFileSync(
      entry,
      'import { channel } from "node:diagnostics_channel"; process.stdout.write(JSON.stringify([channel("openclaw.gateway.rpc").hasSubscribers,channel("openclaw.session.list").hasSubscribers]));',
    );
    const result = run(
      "e0",
      [...flags, entry, "--profile", "ios-r3", "gateway", "--port", "29400", "--bind", "loopback"],
      "",
    );
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), [true, true]);
    const raw = readFileSync(join(dir, "state", "ios-r3-gateway-timing.jsonl"), "utf8");
    assert.deepEqual(
      raw
        .trim()
        .split("\n")
        .map((line) => {
          const { atMs, ...row } = JSON.parse(line);
          assert.ok(atMs > 0);
          return row;
        }),
      [
        { type: "sessions.list.retention", views: 2, refs: 30, estimatedBytes: 256 },
        { type: "sessions.list.baseline.retired", cause: "view-evicted", count: 1 },
        { type: "sessions.list.baseline.retired", cause: "history-evicted", count: 1 },
        { type: "sessions.list.baseline.retired", cause: "history-evicted", count: 1 },
      ],
    );
  });

  test(
    "real sessions.list handler preserves a single rejected response and emits both channels",
    { skip: !process.env.R3_BENCH_REAL_HANDLER },
    (t) => {
      const { run, records } = setup(t);
      const result = run("real-handler", [
        "--import",
        "./scripts/tsx.mjs",
        ...flags,
        ...foreground,
      ]);
      assert.equal(result.status, 0, result.stderr);
      const rows = records();
      assert.deepEqual(
        rows.filter((row) => row.channel === rpc).map((row) => row.phase),
        [
          "received",
          "response",
          "handler",
          "dispatch",
          "received",
          "response",
          "received",
          "response",
        ],
      );
      assert.equal(rows.find((row) => row.phase === "response").outcome, "error");
      assert.deepEqual(
        rows.filter((row) => row.rowsOutcome === "full-with-base").map((row) => row.baseMissReason),
        ["unknown-base", "all-rows-changed"],
      );
      const lists = rows.filter((row) => row.channel === list);
      assert.equal(lists.length, 1);
      assert.equal(lists[0].responseOutcome, "error");
      assert.ok(lists[0].phaseDurationsMs.response >= 0);
      assert.ok(lists[0].phaseDurationsMs.setup >= 0);
    },
  );
}
