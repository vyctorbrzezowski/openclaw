// R3-only; no channel, inference provider, device, transcript import, or production config.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { buildR3Seed } from "./ios-r3-seed.mjs";

const scopeByMethod = new Map(
  Object.entries({
    "sessions.list": "list",
    "chat.history": "history",
    "chat.startup": "startup",
    "sessions.messages.subscribe": "subscribe",
    "sessions.messages.unsubscribe": "unsubscribe",
    "chat.metadata": "metadata",
    "chat.send": "send",
  }),
);
const oldFields = {
  list: ["ifRowsRevision"],
  history: ["cursor"],
  startup: ["cursor"],
  metadata: ["ifRevision", "includeModels"],
  subscribe: ["initialHistory", "includeApprovals"],
};
const streamPeriodMs = 75;
const markdownBlock = "## Fixture\n\n- Synthetic **stream** with a [reference](#fixture).\n\n";

export async function createR3ShellFixture(args) {
  const { values } = parseArgs({
    args,
    options: {
      r3: { type: "boolean" },
      port: { type: "string" },
      seed: { type: "string" },
      "r3-old": { type: "boolean" },
      "r3-proxy-port": { type: "string", multiple: true },
    },
  });
  const proxyHosts = new Set(
    (values["r3-proxy-port"] ?? []).map((value) => {
      const port = Number(value);
      if (!Number.isInteger(port) || port < 1024 || port > 65535)
        throw new Error("Expected unprivileged proxy port");
      return "127.0.0.1:" + port;
    }),
  );
  const { histories, sessions } = buildR3Seed(values.seed);
  const byKey = new Map(sessions.map((row) => [row.key, row]));
  const root = mkdtempSync(path.join(realpathSync(tmpdir()), "openclaw-ios-r3-fake-"));
  const state = path.join(root, "state");
  process.once("exit", () => rmSync(root, { recursive: true, force: true }));
  const toolPath = process.env.PATH;
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, {
    HOME: root,
    OPENCLAW_HOME: root,
    OPENCLAW_STATE_DIR: state,
    OPENCLAW_CONFIG_PATH: path.join(root, "config.json"),
    OPENCLAW_SKIP_CHANNELS: "1",
    OPENCLAW_SKIP_CRON: "1",
    OPENCLAW_NO_AUTO_UPDATE: "1",
    OPENCLAW_DISABLE_BONJOUR: "1",
    ...(toolPath ? { PATH: toolPath } : {}),
  });
  const cfg = {
    agents: {
      list: [{ id: "main", default: true }],
      defaults: { workspace: path.join(root, "workspace") },
    },
    gateway: { mode: "local", tailscale: { mode: "off" }, openclawId: { enabled: false } },
    plugins: { enabled: false },
    hooks: { enabled: false, internal: { enabled: false } },
    cron: { enabled: false },
    acp: { enabled: false },
    discovery: { mdns: { mode: "off" } },
    update: { checkOnStart: false, auto: { enabled: false } },
    models: { catalogRefresh: { enabled: false } },
    telemetry: { enabled: false },
    diagnostics: { otel: { enabled: false } },
  };
  writeFileSync(process.env.OPENCLAW_CONFIG_PATH, JSON.stringify(cfg), { mode: 0o600 });
  const tool = (name) => fileURLToPath(new URL(name, import.meta.url));
  execFileSync(
    process.execPath,
    [
      "--import",
      tool("./tsx.mjs"),
      tool("./ios-r3-seed.mjs"),
      "--state-dir",
      state,
      ...(values.seed ? ["--seed", values.seed] : []),
    ],
    { stdio: ["ignore", "ignore", "inherit"] },
  );
  await import("./tsx.mjs");
  const { createSessionRowProjection } = await import("../src/gateway/session-row-projection.ts");
  const { listProjectedSessions } = await import("../src/gateway/session-utils-list.ts");
  const { replaceSessionEntrySync } =
    await import("../src/config/sessions/session-accessor.sqlite-entry-replace.ts");
  const { resolveOpenClawAgentSqlitePath } =
    await import("../src/state/openclaw-agent-db.paths.ts");
  const storePath = resolveOpenClawAgentSqlitePath({ agentId: "main" });
  if (!storePath.startsWith(state + path.sep)) throw new Error("Fixture store escaped fresh state");
  const { closeOpenClawAgentDatabasesAsync } = await import("../src/state/openclaw-agent-db.ts");
  const { closeOpenClawStateDatabaseAsync } = await import("../src/state/openclaw-state-db.ts");
  const projection = await createSessionRowProjection({ cfg, modelCatalog: [] });
  const { GATEWAY_OWNER_PROFILE_ID } =
    await import("../packages/gateway-protocol/src/schema/user-profile-constants.ts");
  const owner = { profileId: GATEWAY_OWNER_PROFILE_ID };
  const fixtureContext = { getCommittedRuntimeConfig: () => cfg };
  const cursors = new Map();
  const tails = new Map();
  const holds = new Set();
  const pending = new Set();
  const scopes = new Set([...scopeByMethod.values(), "later-pages"]);
  const refused = new Set(values["r3-old"] ? Object.values(oldFields).flat() : []);
  const calls = Object.fromEntries([...scopeByMethod.values()].map((key) => [key, 0]));
  let streamBytes = 2048;
  let deltas = 0;
  let edits = 0;
  const metadata = (params) => {
    const revision = params.includeModels === false ? "fixture-thin" : "fixture-full";
    return params.ifRevision === revision
      ? { revision, unchanged: true, swarmEnabled: false }
      : {
          revision,
          swarmEnabled: false,
          commands: [],
          ...(params.includeModels === false ? {} : { models: [] }),
        };
  };
  const history = (key, params) => {
    const session = byKey.get(key);
    if (!session) throw new Error("Unknown seed session");
    const messages = histories.get(key) ?? [];
    const count = messages.length;
    const budget = params.maxBytes ?? Infinity;
    let tail = tails.get(key);
    if (tail?.count !== count) {
      tail = { cursor: randomUUID(), count, key };
      tails.set(key, tail);
      cursors.set(tail.cursor, tail);
    }
    if (params.cursor !== undefined) {
      const prior = cursors.get(params.cursor);
      if (prior?.key !== key || count - prior.count > 200) return { kind: "reset" };
      const added = messages
        .slice(prior.count)
        .map((message) => ({
          sessionKey: key,
          sessionId: session.sessionId,
          messageId: message.__openclaw.id,
          messageSeq: message.__openclaw.seq,
          message,
        }));
      return Buffer.byteLength(JSON.stringify(added)) > budget
        ? { kind: "reset" }
        : { kind: "delta", deltaCursor: tail.cursor, messages: added };
    }
    const offset = Math.min(count, Math.max(0, params.offset ?? 0));
    const end = count - offset;
    let start = end;
    let bytes = 2;
    while (start > Math.max(0, end - (params.limit ?? 200))) {
      const size = Buffer.byteLength(JSON.stringify(messages[start - 1])) + (end > start ? 1 : 0);
      if (size + bytes > budget) break;
      bytes += size;
      start--;
    }
    return {
      sessionKey: key,
      sessionId: session.sessionId,
      messages: messages.slice(start, end),
      totalMessages: count,
      hasMore: start > 0,
      ...(start > 0 && end !== start ? { nextOffset: count - start } : {}),
      ...(offset === 0 ? { deltaCursor: tail.cursor } : {}),
    };
  };
  function startStream(ws, key, runId, reply) {
    const size = streamBytes;
    const entire = markdownBlock.repeat(Math.ceil(size / markdownBlock.length)).slice(0, size);
    const seq = (histories.get(key)?.length ?? 0) + 1;
    const message = {
      role: "assistant",
      timestamp: Date.now(),
      __openclaw: { id: randomUUID(), seq },
    };
    let index = 0;
    reply({ runId, status: "started" });
    const cancel = () => clearInterval(timer);
    // Same number of publications at both sizes, with cumulative text like server-chat.
    const timer = setInterval(() => {
      const final = ++index > 16;
      const row = {
        ...message,
        content: [{ type: "text", text: entire.slice(0, (Math.min(index, 16) * size) / 16) }],
      };
      if (final) {
        cancel();
        ws.off("close", cancel);
        if (!histories.has(key)) histories.set(key, []);
        row.__openclaw = { ...row.__openclaw, seq: histories.get(key).length + 1 };
        histories.get(key).push(row);
      } else deltas++;
      ws.send(
        JSON.stringify({
          type: "event",
          event: "chat",
          payload: {
            runId,
            sessionKey: key,
            seq: index,
            state: final ? "final" : "delta",
            message: row,
          },
        }),
      );
    }, streamPeriodMs);
    ws.once("close", cancel);
  }
  const status = () => ({
    mode: "r3",
    sessions: sessions.length,
    historyLengths: [...histories.values()].map((x) => x.length),
    calls,
    holds: [...holds],
    pending: pending.size,
    refused: [...refused],
    streamBytes,
    streamPeriodMs,
    deltas,
    edits,
  });
  const isLocal = (req, port, websocket = false) =>
    req.socket.remoteAddress === "127.0.0.1" &&
    !req.headers.origin &&
    (req.headers.host === "127.0.0.1:" + port || (websocket && proxyHosts.has(req.headers.host)));
  return {
    sessionCount: sessions.length,
    isLocal,
    async dispose() {
      projection.dispose();
      await closeOpenClawAgentDatabasesAsync();
      await closeOpenClawStateDatabaseAsync();
    },
    control(req, res, port) {
      const done = (code) => {
        res.statusCode = code;
        res.end(JSON.stringify(code === 200 ? status() : { ok: false }));
      };
      if (!isLocal(req, port)) return done(403);
      if (req.method === "GET" && req.url === "/r3/status") return done(200);
      if (
        req.method !== "POST" ||
        req.headers["transfer-encoding"] ||
        Number(req.headers["content-length"] ?? 0) !== 0
      )
        return done(404);
      const [, rootPath, action, target, ...extra] = req.url.split("/");
      if (rootPath !== "r3" || extra.length || !target) return done(404);
      if (action === "hold" && scopes.has(target)) holds.add(target);
      else if (action === "release" && scopes.has(target)) {
        holds.delete(target);
        for (const item of pending)
          if (item.groups.every((group) => !holds.has(group))) item.deliver();
      } else if (
        ["reject", "accept"].includes(action) &&
        Object.values(oldFields).flat().includes(target)
      ) {
        if (action === "reject") refused.add(target);
        else refused.delete(target);
      } else if (action === "stream" && ["2", "200"].includes(target))
        streamBytes = Number(target) * 1024;
      else if (action === "change" && ["1", "2"].includes(target)) {
        edits++;
        for (const row of sessions.slice(0, Number(target))) {
          const { key, ...entry } = row;
          replaceSessionEntrySync(
            { storePath, agentId: "main", sessionKey: key, sessionId: entry.sessionId },
            { ...entry, label: "R3 change " + edits },
          );
        }
      } else return done(404);
      done(200);
    },
    dispatch(method, params, ws, reply, fail) {
      const scope = scopeByMethod.get(method);
      if (!scope) return false;
      calls[scope]++;
      if (!ws.proofConnected || ws.proofRole !== "operator") {
        fail("Fixture requires the operator socket");
        return true;
      }
      const key = params.sessionKey ?? params.key;
      const groups = scope === "list" && params.offset > 0 ? [scope, "later-pages"] : [scope];
      const deliver = (send) => {
        if (ws.readyState !== ws.OPEN) return;
        if (!groups.some((group) => holds.has(group))) {
          send();
          return;
        }
        const abandon = () => pending.delete(item);
        const item = {
          groups,
          deliver() {
            abandon();
            ws.off("close", abandon);
            if (ws.readyState === ws.OPEN) send();
          },
        };
        pending.add(item);
        ws.once("close", abandon);
      };
      void (async () => {
        const field = oldFields[scope]?.find((f) => refused.has(f) && Object.hasOwn(params, f));
        if (field) {
          deliver(() => fail("Unexpected property '" + field + "'"));
          return;
        }
        let payload;
        switch (scope) {
          case "list": {
            // A solo owner's read-only CLI and admin iOS connection see different viewer facts.
            const client = {
              connId: "fixture",
              authenticatedUserProfile: owner,
              connect: {
                role: "operator",
                scopes: ws.proofScopes,
                caps: [],
                client: { id: "openclaw-ios", mode: "ui", platform: "ios", version: "synthetic" },
              },
            };
            payload = await listProjectedSessions({
              projection,
              opts: params,
              client,
              context: fixtureContext,
              acceptsSerializedJson: true,
            });
            break;
          }
          case "metadata":
            payload = metadata(params);
            break;
          case "history":
          case "startup":
            payload = history(key, params);
            if (scope === "startup" && payload.kind !== "reset") payload.metadata = metadata({});
            break;
          case "subscribe":
          case "unsubscribe": {
            payload = { subscribed: scope === "subscribe", key, agentId: "main" };
            if (params.initialHistory) {
              try {
                const snapshot = history(key, params.initialHistory);
                if (snapshot.kind !== "reset") snapshot.metadata = metadata({});
                payload.initialHistory = { ok: true, payload: snapshot };
              } catch {
                payload.initialHistory = {
                  ok: false,
                  error: { code: "UNAVAILABLE", message: "Synthetic history unavailable" },
                };
              }
            }
            if (params.includeApprovals) payload.approvalReplay = { approvals: [] };
            break;
          }
          case "send":
            if (!byKey.has(key) || typeof params.idempotencyKey !== "string")
              throw new Error("Unknown seed session or run");
            deliver(() => startStream(ws, key, params.idempotencyKey, reply));
            return;
        }
        deliver(() => reply(payload));
      })().catch(() => deliver(() => fail("Synthetic request could not be satisfied")));
      return true;
    },
  };
}
