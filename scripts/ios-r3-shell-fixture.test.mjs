import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { buildR3Seed } from "./ios-r3-seed.mjs";

const port = 29460;
const base = "http://127.0.0.1:" + port;
const same = (a, b, label) => assert.ok(isDeepStrictEqual(a, b), label);
const expanded = ({ sessions, sharedFacts }) =>
  sessions.map(({ sharedFacts: refs, ...row }) =>
    Object.assign({}, ...(refs ?? []).map((ref) => sharedFacts[ref]), row),
  );

async function openFixture(t) {
  // The production temporal row stamp is a function of Date.now(), not the seed.
  // Freeze only the wall-clock read in this test child; stream timers and normal service remain live.
  const clock = [];
  if (process.env.OPENCLAW_R3_REFERENCE_AT) {
    const at = Number(process.env.OPENCLAW_R3_REFERENCE_AT);
    assert.ok(Number.isSafeInteger(at) && at > 0, "expected real page snapshot instant");
    clock.push("--import", "data:text/javascript,Date.now%3D()%3D%3E" + at);
  }
  const child = spawn(
    process.execPath,
    [...clock, "scripts/test-ios-shell-gateway.mjs", "--r3", "--port=" + port],
    {
      stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: process.env.PATH },
    },
  );
  const closed = once(child, "close");
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) child.kill();
    await closed;
  });
  let logs = "";
  let diagnostics = "";
  child.stderr.on("data", (chunk) => {
    diagnostics = (diagnostics + chunk).slice(-8000);
  });
  await new Promise((resolve, reject) => {
    child.stdout.on("data", (chunk) => {
      logs += chunk;
      if (logs.includes("Synthetic Gateway listening on loopback:" + port)) resolve();
    });
    child.once("exit", (code) =>
      reject(new Error("Fixture startup exited: " + code + "; " + diagnostics.slice(-1400))),
    );
    child.once("error", reject);
  });
  const ws = new WebSocket(base.replace("http:", "ws:"));
  t.after(() => ws.close());
  let nextId = 0;
  const pending = new Map();
  const events = new Map();
  ws.addEventListener("message", ({ data }) => {
    const frame = JSON.parse(data);
    if (frame.type === "res") {
      pending.get(frame.id)?.(frame);
      pending.delete(frame.id);
    }
    if (frame.event === "chat") events.get(frame.payload.runId)?.(frame.payload);
  });
  await once(ws, "open");
  const rpc = (method, params = {}) =>
    new Promise((resolve) => {
      const id = String(++nextId);
      pending.set(id, resolve);
      ws.send(JSON.stringify({ id, type: "req", method, params }));
    });
  const ok = async (method, params) => {
    const result = await rpc(method, params);
    assert.ok(result.ok, method + ": " + result.error?.code);
    return result.payload;
  };
  await ok("connect", {
    role: "operator",
    scopes: ["operator.read"],
    auth: { token: "SYNTHETIC_PRIVACY_CANARY" },
  });
  const status = async () => (await fetch(base + "/r3/status")).json();
  const control = async (cmd) => {
    const res = await fetch(base + "/r3/" + cmd, { method: "POST" });
    assert.equal(res.status, 200);
    return res.json();
  };
  return { rpc, ok, control, status, events, logs: () => logs + diagnostics };
}

test(
  "R3 loopback wire fixture: independent uncompressed page, deltas, recovery, old fields, gates, streaming",
  { timeout: 300_000 },
  async (t) => {
    const fx = await openFixture(t);
    const { sessions, histories } = buildR3Seed();
    const [short, long] = histories.keys();
    for (const size of [1, 2, 200]) {
      const opts = {
        limit: size,
        includeGlobal: true,
        includeUnknown: false,
        includeDerivedTitles: true,
      };
      const full = await fx.ok("sessions.list", opts);
      const packed = await fx.ok("sessions.list", { ...opts, ifRowsRevision: "" });
      assert.equal(full.count, size);
      assert.ok(packed.rowsRevision);
      same(
        full.sessions.map((r) => r.key),
        sessions
          .filter((r) => !r.archivedAt)
          .slice(0, size)
          .map((r) => r.key),
        "seed order",
      );
      same(expanded(packed), full.sessions, "all expanded page fields match independent full RPC");
      assert.equal(packed.sharedFacts.length > 0, size > 1);
      const unchanged = await fx.ok("sessions.list", {
        ...opts,
        ifRowsRevision: packed.rowsRevision,
      });
      assert.ok(unchanged.rowsUnchanged);
      assert.equal(unchanged.sessions.length, 0);
      if (size < 200) continue;
      const fingerprint = JSON.parse(
        execFileSync(process.execPath, ["scripts/bench/ios-r3-list-fingerprint.mjs"], {
          input: JSON.stringify(packed),
          encoding: "utf8",
        }),
      );
      t.diagnostic("fake-page " + JSON.stringify(fingerprint));
      if (process.env.OPENCLAW_R3_REAL_RECEIPT) {
        const real = JSON.parse(await readFile(process.env.OPENCLAW_R3_REAL_RECEIPT, "utf8"));
        same(fingerprint, real, "real benchmark packed rows, references and shared facts");
      }
      let prior = full.sessions;
      let revision = packed.rowsRevision;
      for (const changed of [1, 2]) {
        await fx.control("change/" + changed);
        const delta = await fx.ok("sessions.list", {
          ...opts,
          ifRowsRevision: "delta:" + revision,
        });
        assert.equal(delta.rowsDelta?.baseRevision, revision);
        assert.equal(delta.sessions.length, changed);
        const pool = [...prior, ...expanded(delta)];
        prior = (await fx.ok("sessions.list", opts)).sessions;
        same(
          delta.rowsDelta.order.map((i) => pool[i]),
          prior,
          "delta reconstructs independent full RPC",
        );
        revision = delta.rowsRevision;
      }
      const lost = await fx.ok("sessions.list", { ...opts, ifRowsRevision: "delta:unknown" });
      assert.equal(lost.rowsDelta, undefined);
      same(expanded(lost), prior, "lost base returns full page");
    }
    const empty = await fx.ok("sessions.list", { offset: 9999, limit: 200, ifRowsRevision: "" });
    assert.equal(empty.sessions.length, 0);
    assert.equal(empty.sharedFacts.length, 0);
    const standalone = await fx.ok("chat.history", { sessionKey: long, limit: 5 });
    same(standalone.messages, histories.get(long).slice(-5), "exact seeded tail");
    const older = await fx.ok("chat.history", {
      sessionKey: long,
      limit: 5,
      offset: standalone.nextOffset,
    });
    same(older.messages, histories.get(long).slice(-10, -5), "older page");
    const sub = await fx.ok("sessions.messages.subscribe", {
      key: long,
      initialHistory: { cursor: standalone.deltaCursor },
    });
    assert.equal(sub.initialHistory?.payload?.kind, "delta");
    assert.equal(sub.initialHistory.payload.messages.length, 0);
    const reset = await fx.ok("chat.history", {
      sessionKey: short,
      cursor: standalone.deltaCursor,
    });
    same(reset, { kind: "reset" }, "cursor scope");
    await fx.control("hold/history");
    const stalled = fx.ok("chat.history", { sessionKey: short, limit: 1 });
    const deadline = Date.now() + 5000;
    while ((await fx.status()).pending === 0)
      assert.ok(Date.now() < deadline, "held response observed");
    assert.equal((await fx.ok("chat.metadata", {})).swarmEnabled, false);
    await fx.control("release/history");
    assert.equal((await stalled).messages.length, 1);
    for (const [method, field, params, value] of [
      ["sessions.list", "ifRowsRevision", { limit: 1 }, ""],
      ["sessions.messages.subscribe", "initialHistory", { key: short }, { limit: 1 }],
      ["sessions.messages.subscribe", "includeApprovals", { key: short }, true],
      ["chat.metadata", "ifRevision", {}, "fixture-full"],
      ["chat.metadata", "includeModels", {}, false],
      ["chat.history", "cursor", { sessionKey: long, limit: 1 }, standalone.deltaCursor],
    ]) {
      await fx.control("reject/" + field);
      const failed = await fx.rpc(method, { ...params, [field]: value });
      assert.equal(failed.error?.code, "INVALID_REQUEST");
      assert.ok(failed.error.message.includes(field));
      await fx.ok(method, params);
      await fx.control("accept/" + field);
    }
    for (const kib of [2, 200]) {
      await fx.control("stream/" + kib);
      const runId = "fixture-" + kib;
      const sizes = [];
      let firstDeltaAt;
      const final = new Promise((resolve) =>
        fx.events.set(runId, (evt) => {
          if (evt.state === "delta") {
            firstDeltaAt ??= performance.now();
            sizes.push(Buffer.byteLength(evt.message.content[0].text));
          }
          if (evt.state === "final") resolve(Buffer.byteLength(evt.message.content[0].text));
        }),
      );
      await fx.ok("chat.send", {
        sessionKey: long,
        idempotencyKey: runId,
        message: "SYNTHETIC_PRIVACY_CANARY",
      });
      assert.equal(await final, kib * 1024);
      assert.equal(sizes.length, 16);
      assert.ok(
        performance.now() - firstDeltaAt >= 1050,
        "fixture did not burst all 16 deltas without cadence",
      );
      assert.ok(sizes.every((size, i) => i === 0 || size > sizes[i - 1]));
    }
    const added = await fx.ok("chat.history", { sessionKey: long, cursor: standalone.deltaCursor });
    assert.equal(added.kind, "delta");
    assert.equal(added.messages.length, 2);
    assert.equal(added.messages[1].messageSeq, 2002);
    const status = await fx.status();
    assert.equal(status.streamPeriodMs, 75);
    assert.equal((await fetch(base + "/")).status, 404);
    assert.equal(
      (await fetch(base + "/r3/status", { headers: { origin: "http://unrelated.invalid" } }))
        .status,
      403,
    );
    assert.ok(
      !JSON.stringify(status).includes("SYNTHETIC_PRIVACY_CANARY") &&
        !fx.logs().includes("SYNTHETIC_PRIVACY_CANARY"),
    );
  },
);
