import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, realpathSync, symlinkSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { afterEach, expect, it } from "vitest";
import { testing as concurrency } from "../../scripts/bench-gateway-concurrency.js";
import { buildR3Seed } from "../../scripts/ios-r3-seed.mjs";
import { listSessionEntriesReadOnly } from "../../src/config/sessions/session-accessor.sqlite-entry-list.read.js";
import { loadTranscriptReadSnapshotSync } from "../../src/config/sessions/session-accessor.sqlite-read.js";
import { sortAndLimitSessionEntries } from "../../src/gateway/session-list-order.js";
import { resolveOpenClawAgentSqlitePath } from "../../src/state/openclaw-agent-db.paths.js";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const temp = useAutoCleanupTempDirTracker(afterEach);
const cli = (args: string[], home: string, preload = false) =>
  spawnSync(
    resolveTestNodeExecPath(),
    [...(preload ? ["--import", "./scripts/tsx.mjs"] : []), "scripts/ios-r3-seed.mjs", ...args],
    {
      encoding: "utf8",
      timeout: 180_000,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        OPENCLAW_STATE_DIR: home,
        OPENCLAW_CONFIG_PATH: path.join(home, "absent.json"),
      },
    },
  );

it("repeats the ordered identities across independent processes and changes them with the seed", () => {
  const home = temp.make("r3-seed-default-");
  const once = cli([], home);
  const twice = cli(["--seed", "ios-r3-e0-v1"], home);
  const other = cli(["--seed", "r3-control"], home);
  expect([once.status, twice.status, other.status]).toEqual([0, 0, 0]);
  expect(once.stdout).toBe(twice.stdout);
  expect(JSON.parse(once.stdout)).toMatchObject({
    sessions: 2000,
    historyLengths: [500, 2000],
    pinned: 20,
    archived: 181,
  });
  expect(JSON.parse(other.stdout).orderedIdsSha256).not.toBe(
    JSON.parse(once.stdout).orderedIdsSha256,
  );
  expect(readdirSync(home)).toEqual([]);
});

it("rejects occupied, relative, and symlink-parent target paths before any state write", () => {
  const root = realpathSync(temp.make("r3-seed-guards-"));
  const occupied = path.join(root, "occupied");
  const alias = path.join(root, "alias");
  mkdirSync(occupied);
  symlinkSync(occupied, alias, "dir");
  for (const target of [occupied, alias, path.join(alias, "new"), "relative"]) {
    expect(cli(["--state-dir", target], occupied).status).toBe(1);
  }
  expect(readdirSync(occupied)).toEqual([]);
});

it("reopens every seeded row and both ordered transcripts through Gateway storage owners", () => {
  const root = realpathSync(temp.make("r3-seed-ingest-"));
  const stateDir = path.join(root, "state");
  const ambient = path.join(root, "ambient");
  mkdirSync(ambient);
  const result = cli(["--state-dir", stateDir], ambient, true);
  expect(result.status, result.error?.message ?? result.stderr).toBe(0);
  expect(readdirSync(ambient)).toEqual([]);
  const { sessions, histories } = buildR3Seed();
  const agentId = "main";
  const storePath = resolveOpenClawAgentSqlitePath({
    agentId,
    env: { OPENCLAW_STATE_DIR: stateDir },
  });
  const rows = listSessionEntriesReadOnly({ agentId, storePath });
  const ordered = sortAndLimitSessionEntries(
    rows.map(({ sessionKey, entry }) => [sessionKey, entry]),
    undefined,
  );
  expect(ordered.length).toBe(sessions.length);
  const fields = [
    "key",
    "sessionId",
    "updatedAt",
    "createdAt",
    "sessionStartedAt",
    "category",
    "archivedAt",
    "pinnedAt",
    "label",
    "autoLabel",
  ] as const;
  for (const [index, [key, entry]] of ordered.entries()) {
    const stored = { ...entry, key };
    expect(
      fields.every((f) => stored[f] === sessions[index]?.[f]),
      "session fields/order at " + index,
    ).toBe(true);
  }
  for (const [sessionKey, messages] of histories) {
    const sessionId = sessions.find((s) => s.key === sessionKey)!.sessionId;
    const { events } = loadTranscriptReadSnapshotSync(
      { agentId, sessionKey, sessionId, storePath },
      { readOnly: true },
    );
    const [header, ...transcript] = events;
    expect(header).toMatchObject({
      type: "session",
      id: sessionId,
      cwd: path.join(stateDir, "workspace"),
    });
    expect(transcript.length).toBe(messages.length);
    for (const [n, event] of transcript.entries()) {
      const { __openclaw, ...message } = messages[n]!;
      const expectedParent = n === 0 ? null : messages[n - 1]!.__openclaw.id;
      expect(event).toMatchObject({ id: __openclaw.id, parentId: expectedParent });
      expect(
        event &&
          typeof event === "object" &&
          "message" in event &&
          isDeepStrictEqual(event.message, message),
        "message at " + n,
      ).toBe(true);
    }
  }
}, 190_000);

it("admits a deep chat and 3–5 background readers without relaxing aggregate bounds or starting a run", () => {
  for (const count of [3, 4, 5]) {
    const options = concurrency.parseOptions([
      "--history-messages",
      "2000",
      "--concurrency",
      "1",
      "--history-clients",
      String(count),
      "--history-burst",
      "1",
    ]);
    expect([options.historyMessages, options.historyClients]).toEqual([2000, count]);
  }
  expect(() => concurrency.parseOptions(["--history-messages", "2001"])).toThrow();
  expect(() =>
    concurrency.parseOptions(["--session-count", "2000", "--history-messages", "2000"]),
  ).toThrow("synthetic history");
});
