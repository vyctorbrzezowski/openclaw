import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { validateSample } from "./ios-r3-sample-controls.mjs";

function simulator() {
  return {
    source: "smoke",
    dropped: 0,
    configuration: "release",
    platform: "simulator",
    network: "normal",
    segment: "switchFrame",
    oracle: { session: "match", lastMessage: "match", agent: "match" },
    baselineLoad: [2, 3, 7],
    startLoad: 4,
    concurrentBuild: "none",
    startOrdinal: 7,
    commitOrdinal: 7,
    frameOrdinal: 7,
    startMs: 1.25,
    commitMs: 3,
    targetTimestampMs: 15,
  };
}
function iphone(segment = "launchFrame") {
  const { baselineLoad, startLoad, concurrentBuild, ...sample } = simulator();
  return {
    ...sample,
    platform: "iphone",
    thermalStart: "nominal",
    thermalEnd: "nominal",
    segment,
    ...(segment === "launchFrame" ? { prewarm: "no" } : {}),
  };
}
function work(segment) {
  const { commitOrdinal, frameOrdinal, commitMs, targetTimestampMs, ...sample } = simulator();
  return { ...sample, segment, endOrdinal: 7, endMs: 3 };
}
function check(sample, status, reason) {
  assert.deepEqual(validateSample(sample), { status, reason });
}
function without(sample, ...keys) {
  return Object.fromEntries(Object.entries(sample).filter(([k]) => !keys.includes(k)));
}

test("a smoke frame is a same-interval target estimate, not a commit latency or a series statistic", () => {
  assert.deepEqual(validateSample(simulator()), {
    status: "valid",
    reason: "controls-passed",
    durationMs: 13.75,
    stratum: { source: "smoke", platform: "simulator", segment: "switchFrame", network: "normal" },
  });
  check(
    without(simulator(), "frameOrdinal", "targetTimestampMs"),
    "invalid",
    "presented-frame-missing",
  );
  check({ ...simulator(), endMs: 3 }, "invalid", "wrong-end-marker");
  for (const key of ["startOrdinal", "commitOrdinal", "frameOrdinal"]) {
    check({ ...simulator(), [key]: 8 }, "invalid", "interval-id-mismatch");
  }
  for (const patch of [{ startMs: 4 }, { targetTimestampMs: 2 }, { targetTimestampMs: 3 }]) {
    check({ ...simulator(), ...patch }, "invalid", "nonmonotonic-marks");
  }
  check(without(simulator(), "commitMs"), "invalid", "commit-mark-missing");
});

test("wrong visible content blocks the product even with noise, drops or another absent comparison", () => {
  for (const field of ["session", "lastMessage", "agent"]) {
    check(
      { ...iphone(), thermalEnd: "critical", dropped: 1, oracle: { [field]: "mismatch" } },
      "product-failure",
      "content-mismatch",
    );
    check(
      { ...simulator(), startLoad: 10, oracle: { [field]: "mismatch" } },
      "product-failure",
      "content-mismatch",
    );
    const oracle = without(simulator().oracle, field);
    check(
      { ...simulator(), concurrentBuild: "running", oracle },
      "insufficient-evidence",
      "content-oracle-missing",
    );
    check(
      { ...simulator(), oracle: { ...oracle, [field]: "unobserved" } },
      "insufficient-evidence",
      "content-oracle-missing",
    );
  }
  check(without(simulator(), "oracle"), "insufficient-evidence", "content-oracle-missing");
});

test("simulator uses the mean of exactly three frozen 1-minute loads, inclusive ±25%, and no build", () => {
  for (const load of [3, 5])
    assert.equal(validateSample({ ...simulator(), startLoad: load }).status, "valid");
  for (const load of [2.999, 5.001])
    check({ ...simulator(), startLoad: load }, "invalid", "studio-load");
  for (const baselineLoad of [[], [4], [4, 4]])
    check({ ...simulator(), baselineLoad }, "insufficient-evidence", "studio-controls-missing");
  check({ ...simulator(), concurrentBuild: "running" }, "invalid", "concurrent-build");
  for (const key of ["concurrentBuild", "baselineLoad", "startLoad"]) {
    check(without(simulator(), key), "insufficient-evidence", "studio-controls-missing");
  }
});

test("iPhone requires two nominal readings; prewarmed launches and degraded networks form separate valid strata", () => {
  for (const field of ["thermalStart", "thermalEnd"]) {
    for (const state of ["fair", "serious", "critical"])
      check({ ...iphone(), [field]: state }, "invalid", "thermal-not-nominal");
    check(without(iphone(), field), "insufficient-evidence", "thermal-missing");
  }
  const ordinary = validateSample(iphone());
  const prewarmed = validateSample({ ...iphone(), prewarm: "yes" });
  assert.equal(prewarmed.status, "valid");
  assert.equal(ordinary.stratum.prewarm, "no");
  assert.equal(prewarmed.stratum.prewarm, "yes");
  for (const network of ["cellularGood", "cellularPoor"]) {
    assert.equal(validateSample({ ...simulator(), network }).stratum.network, network);
  }
  check(without(iphone(), "prewarm"), "insufficient-evidence", "prewarm-missing");
  check({ ...simulator(), prewarm: "yes" }, "invalid", "iphone-only-field");
  check({ ...iphone(), startLoad: 4 }, "invalid", "simulator-only-field");
});

test("resume requires a real device and transition out of the background, not a first activation", () => {
  const sample = { ...iphone("resumeFrame"), activation: "backgroundToForeground" };
  assert.equal(validateSample(sample).status, "valid");
  check(
    { ...simulator(), segment: "resumeFrame", activation: "backgroundToForeground" },
    "invalid",
    "resume-requires-iphone",
  );
  check(without(sample, "activation"), "insufficient-evidence", "foreground-transition-missing");
  for (const activation of ["initialForeground", "inactiveToActive"])
    check({ ...sample, activation }, "invalid", "not-a-resume");
  check({ ...sample, prewarm: "no" }, "invalid", "launch-only-field");
  check({ ...iphone(), activation: "backgroundToForeground" }, "invalid", "resume-only-field");
});

test("stream mass is measured in bytes and only for stream segments; other segments need no invented mass", () => {
  for (const sample of [{ ...simulator(), segment: "streamFrame" }, work("streamPrepare")]) {
    for (const mass of [2048, 20480, 204800]) {
      const result = validateSample({
        ...sample,
        expectedMassBytes: mass,
        observedMassBytes: mass,
      });
      assert.equal(result.status, "valid");
      assert.equal(result.stratum.massBytes, mass);
    }
    check(
      { ...sample, expectedMassBytes: 2048, observedMassBytes: 2 },
      "invalid",
      "stream-mass-mismatch",
    );
    check({ ...sample, expectedMassBytes: 2048 }, "insufficient-evidence", "stream-mass-missing");
    check({ ...sample, observedMassBytes: 2048 }, "insufficient-evidence", "stream-mass-missing");
  }
  check({ ...simulator(), observedMassBytes: 0 }, "invalid", "stream-only-field");
});

test("nonvisual work ends on its own mark, not a display estimate", () => {
  const sample = work("gatewayRequest");
  assert.equal(validateSample(sample).durationMs, 1.75);
  check({ ...sample, endMs: 1 }, "invalid", "nonmonotonic-marks");
  check({ ...sample, endOrdinal: 8 }, "invalid", "interval-id-mismatch");
  check({ ...sample, targetTimestampMs: 2 }, "invalid", "frame-only-field");
  check(without(sample, "endMs"), "invalid", "end-mark-missing");
});

test("smoke overflows cannot supply proof, and signpost series do not inherit the smoke recorder", () => {
  check({ ...simulator(), dropped: 1 }, "invalid", "dropped-marks");
  check(without(simulator(), "dropped"), "insufficient-evidence", "drop-count-missing");
  check({ ...simulator(), source: "signpost" }, "invalid", "smoke-only-field");
  assert.equal(
    validateSample({ ...without(simulator(), "dropped"), source: "signpost" }).stratum.source,
    "signpost",
  );
  check({ ...simulator(), configuration: "debug" }, "invalid", "not-release");
});

test("rejects unknown content, types, numeric coercion and unsafe IDs without echoing inputs", () => {
  for (const value of [
    null,
    [],
    { ...simulator(), payload: "PRIVATE_FIXTURE" },
    { ...simulator(), oracle: { ...simulator().oracle, other: "match" } },
    { ...simulator(), baselineLoad: [1, 2, 3, 4] },
    { ...simulator(), baselineLoad: [1, "2", 3] },
    { ...simulator(), frameOrdinal: "PRIVATE_FIXTURE" },
    { ...simulator(), frameOrdinal: 1.5 },
    { ...simulator(), startMs: -1 },
    { ...simulator(), startMs: NaN },
    { ...simulator(), startMs: Infinity },
    { ...simulator(), startOrdinal: Number.MAX_SAFE_INTEGER + 1 },
    { ...simulator(), thermalStart: null },
    { ...simulator(), q_t: 0 },
    { ...simulator(), configuration: true },
  ])
    check(value, "invalid", "malformed-input");
});

test("CLI emits only safe JSON and an actionable exit code for each classification", () => {
  const path = fileURLToPath(new URL("./ios-r3-sample-controls.mjs", import.meta.url));
  for (const [input, code, status] of [
    [JSON.stringify(simulator()), 0, "valid"],
    [JSON.stringify(without(simulator(), "oracle")), 3, "insufficient-evidence"],
    [JSON.stringify({ ...simulator(), oracle: { agent: "mismatch" } }), 4, "product-failure"],
    [JSON.stringify({ ...simulator(), frameOrdinal: 9 }), 2, "invalid"],
    [JSON.stringify({ PRIVATE_FIXTURE: "PRIVATE_FIXTURE" }), 2, "invalid"],
    ["{PRIVATE_FIXTURE", 2, "invalid"],
    [
      JSON.stringify(simulator()).replace('"agent":"match"', '"agent":"mismatch","agent":"match"'),
      2,
      "invalid",
    ],
    [" ".repeat(8200) + JSON.stringify(simulator()), 2, "invalid"],
  ]) {
    const run = spawnSync(process.execPath, [path], { input, encoding: "utf8" });
    assert.equal(run.status, code);
    assert.equal(run.stderr, "");
    assert.equal(JSON.parse(run.stdout).status, status);
    assert.doesNotMatch(run.stdout, /PRIVATE_FIXTURE/);
  }
});
