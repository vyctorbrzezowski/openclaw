// Shared synthetic fixture for the iOS R3 shell Gateway and the offline bench Gateway.
import { createHash } from "node:crypto";
import { mkdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

export function buildR3Seed(seed = "ios-r3-e0-v1") {
  if (typeof seed !== "string" || !seed.length) throw new Error("Expected a nonempty seed string");
  const digest = (domain, index) =>
    createHash("sha256")
      .update(JSON.stringify([seed, domain, index]))
      .digest("hex");
  const sessions = [];
  const histories = new Map();
  const epoch = Date.UTC(2026, 11, 6, 0, 0, 0);
  for (let index = 0; index < 2_000; index++) {
    const id = digest("session", index);
    const key = "agent:main:" + id.slice(0, 32);
    // Deterministic, unsorted, with timestamp ties to exercise the stable-key tie breaker.
    const updatedAt = epoch - (Number.parseInt(id.slice(32, 40), 16) % 10_080) * 60_000;
    const archivedAt = index > 1 && index % 11 === 0 ? updatedAt : undefined;
    const pinnedAt = !archivedAt && index % 97 === 0 ? updatedAt : undefined;
    const createdAt = updatedAt - 2 * 86_400_000;
    const title = "R3 fixture " + String(index + 1).padStart(4, "0");
    sessions.push({
      key,
      sessionId: id.slice(32),
      updatedAt,
      createdAt,
      sessionStartedAt: createdAt, // Avoid falling back to the storage header creation clock.
      ...(index % 5 === 0 ? { autoLabel: title } : { label: title }),
      ...(index % 7 !== 0 ? { category: "Group " + (1 + (index % 8)) } : {}),
      ...(archivedAt ? { archivedAt } : {}),
      ...(pinnedAt ? { pinnedAt } : {}),
    });
    if (index < 2) {
      const length = index === 0 ? 500 : 2_000;
      histories.set(
        key,
        Array.from({ length }, (_, n) => ({
          role: n % 2 === 0 ? "user" : "assistant",
          timestamp: updatedAt - (length - 1 - n) * 1_000,
          content: [{ type: "text", text: "Fixture turn " + (n + 1) + "." }],
          __openclaw: { id: digest(key, n).slice(0, 32), seq: n + 1 },
        })),
      );
    }
  }
  sessions.sort(
    (a, b) =>
      (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0) ||
      b.updatedAt - a.updatedAt ||
      (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
  );
  return { sessions, histories };
}

function summary({ sessions, histories }) {
  const identityOrder = [
    sessions.map(({ key, sessionId }) => [key, sessionId]),
    [...histories].map(([key, messages]) => [key, messages.map((m) => m.__openclaw.id)]),
  ];
  return {
    sessions: sessions.length,
    archived: sessions.filter((row) => row.archivedAt).length,
    pinned: sessions.filter((row) => row.pinnedAt).length,
    historyLengths: [...histories.values()].map((messages) => messages.length),
    orderedIdsSha256: createHash("sha256").update(JSON.stringify(identityOrder)).digest("hex"),
  };
}

// CLI-only: the caller grants a NEW offline state directory, never a running Gateway's state.
async function ingestNewState(stateDir, { sessions, histories }) {
  if (
    !path.isAbsolute(stateDir) ||
    path.resolve(stateDir) !== stateDir ||
    realpathSync(path.dirname(stateDir)) !== path.dirname(stateDir)
  ) {
    throw new Error("--state-dir must name a new absolute path under an existing canonical parent");
  }
  mkdirSync(stateDir, { mode: 0o700 }); // exclusive, including against a pre-existing symlink
  // Owners consult process.env (including in workers). In this dedicated CLI process only, drop
  // inherited config, routing, database, credentials and user HOME before importing any owner.
  const toolPath = process.env.PATH;
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, {
    HOME: stateDir,
    OPENCLAW_HOME: stateDir,
    OPENCLAW_STATE_DIR: stateDir,
    OPENCLAW_CONFIG_PATH: path.join(stateDir, "openclaw.json"),
    ...(toolPath ? { PATH: toolPath } : {}),
  });
  const { resolveOpenClawAgentSqlitePath } =
    await import("../src/state/openclaw-agent-db.paths.ts");
  const { replaceSessionEntrySync } =
    await import("../src/config/sessions/session-accessor.sqlite-entry-replace.ts");
  const { appendTranscriptMessageSync } =
    await import("../src/config/sessions/session-accessor.sqlite-transcript-write.kernel.ts");
  const { closeOpenClawAgentDatabasesAsync } = await import("../src/state/openclaw-agent-db.ts");
  const agentId = "main";
  const storePath = resolveOpenClawAgentSqlitePath({ agentId });
  if (!storePath.startsWith(stateDir + path.sep)) throw new Error("Refusing non-fixture store");
  try {
    for (const { key: sessionKey, ...entry } of sessions) {
      const scope = { storePath, agentId, sessionKey, sessionId: entry.sessionId };
      replaceSessionEntrySync(scope, entry);
      for (const { __openclaw, ...message } of histories.get(sessionKey) ?? []) {
        const result = appendTranscriptMessageSync(scope, {
          message,
          eventId: __openclaw.id,
          now: message.timestamp,
          cwd: path.join(stateDir, "workspace"),
        });
        if (!result.ok || !result.value?.appended || result.value.messageId !== __openclaw.id) {
          throw new Error("Synthetic transcript append was not committed");
        }
      }
    }
  } finally {
    await closeOpenClawAgentDatabasesAsync();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const { values } = parseArgs({
    options: { "state-dir": { type: "string" }, seed: { type: "string" } },
  });
  const data = buildR3Seed(values.seed);
  if (values["state-dir"] !== undefined) await ingestNewState(values["state-dir"], data);
  console.log(JSON.stringify(summary(data)));
}
