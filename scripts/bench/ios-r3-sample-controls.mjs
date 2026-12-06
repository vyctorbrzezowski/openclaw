// R3 rule 0. One normalized observation, never an app payload or a raw trace.
// Contract: ios-perf-p0/arquitetura/r3/etapas/E1-CONTROLES.md (campaign workspace).
const frameSegments = [
  "launchFrame",
  "cachedChatFrame",
  "switchFrame",
  "drawerFrame",
  "sendFrame",
  "streamFrame",
  "addFrame",
  "searchFrame",
  "resumeFrame",
];
const workSegments = ["databaseOpen", "gatewayRequest", "streamPrepare", "avatarWork"];
const oracleFields = ["session", "lastMessage", "agent"];
const thermal = ["nominal", "fair", "serious", "critical"];
const number = (n) => Number.isFinite(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER;
const integer = (n) => number(n) && Number.isSafeInteger(n);
const ordinal = (n) => integer(n) && n > 0;
const oneOf =
  (...values) =>
  (value) =>
    values.includes(value);
// Missing fields remain missing evidence. Present fields must be in the closed wire format.
function fields(value, schema) {
  return (
    value !== null &&
    typeof value === "object" &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null) &&
    Object.entries(value).every(([key, v]) => Object.hasOwn(schema, key) && schema[key](v))
  );
}
const oracleValue = oneOf("match", "mismatch", "unobserved");
const schema = {
  source: oneOf("smoke", "signpost"),
  configuration: oneOf("release", "debug"),
  platform: oneOf("simulator", "iphone"),
  segment: oneOf(...frameSegments, ...workSegments),
  network: oneOf("normal", "cellularGood", "cellularPoor"),
  oracle: (v) => fields(v, { session: oracleValue, lastMessage: oracleValue, agent: oracleValue }),
  dropped: integer,
  baselineLoad: (v) => Array.isArray(v) && v.length <= 3 && Array.from(v).every(number),
  startLoad: number,
  concurrentBuild: oneOf("none", "running"),
  thermalStart: oneOf(...thermal),
  thermalEnd: oneOf(...thermal),
  prewarm: oneOf("yes", "no"),
  activation: oneOf("backgroundToForeground", "initialForeground", "inactiveToActive"),
  startOrdinal: ordinal,
  commitOrdinal: ordinal,
  frameOrdinal: ordinal,
  endOrdinal: ordinal,
  startMs: number,
  commitMs: number,
  targetTimestampMs: number,
  endMs: number,
  // Synthetic message bytes, not character count or transport envelope size.
  expectedMassBytes: oneOf(2048, 20480, 204800),
  observedMassBytes: integer,
};
const verdict = (status, reason) => ({ status, reason });
const invalid = (reason) => verdict("invalid", reason);
const missing = (reason) => verdict("insufficient-evidence", reason);

export function validateSample(sample) {
  if (!fields(sample, schema)) return invalid("malformed-input");
  // Check all comparisons before treating unobserved content or a bad measurement as noise.
  const oracle = oracleFields.map((key) => sample.oracle?.[key]);
  if (oracle.includes("mismatch")) return verdict("product-failure", "content-mismatch");
  if (!oracle.every((result) => result === "match")) return missing("content-oracle-missing");

  const absent = (...keys) => keys.some((key) => !Object.hasOwn(sample, key));
  const present = (...keys) => keys.some((key) => Object.hasOwn(sample, key));
  if (absent("platform", "source", "segment", "configuration", "network"))
    return missing("context-missing");
  if (sample.configuration !== "release") return invalid("not-release");
  if (sample.source === "smoke") {
    if (absent("dropped")) return missing("drop-count-missing");
    if (sample.dropped !== 0) return invalid("dropped-marks");
  } else if (present("dropped")) return invalid("smoke-only-field");

  const resume = sample.segment === "resumeFrame";
  const launch = sample.segment === "launchFrame" || sample.segment === "cachedChatFrame";
  const stream = sample.segment === "streamFrame" || sample.segment === "streamPrepare";
  if (sample.platform === "simulator") {
    if (resume) return invalid("resume-requires-iphone");
    if (present("thermalStart", "thermalEnd", "prewarm")) return invalid("iphone-only-field");
    if (
      absent("baselineLoad", "startLoad", "concurrentBuild") ||
      sample.baselineLoad.length !== 3
    ) {
      return missing("studio-controls-missing");
    }
    if (sample.concurrentBuild === "running") return invalid("concurrent-build");
    const mean = (sample.baselineLoad[0] + sample.baselineLoad[1] + sample.baselineLoad[2]) / 3;
    if (sample.startLoad < mean * 0.75 || sample.startLoad > mean * 1.25)
      return invalid("studio-load");
  } else {
    if (present("baselineLoad", "startLoad", "concurrentBuild"))
      return invalid("simulator-only-field");
    if (absent("thermalStart", "thermalEnd")) return missing("thermal-missing");
    if (sample.thermalStart !== "nominal" || sample.thermalEnd !== "nominal")
      return invalid("thermal-not-nominal");
    if (launch && absent("prewarm")) return missing("prewarm-missing");
    if (!launch && present("prewarm")) return invalid("launch-only-field");
  }
  if (resume) {
    if (absent("activation")) return missing("foreground-transition-missing");
    if (sample.activation !== "backgroundToForeground") return invalid("not-a-resume");
  } else if (present("activation")) return invalid("resume-only-field");

  if (stream) {
    if (absent("expectedMassBytes", "observedMassBytes")) return missing("stream-mass-missing");
    if (sample.expectedMassBytes !== sample.observedMassBytes)
      return invalid("stream-mass-mismatch");
  } else if (present("expectedMassBytes", "observedMassBytes")) return invalid("stream-only-field");

  if (absent("startOrdinal", "startMs")) return missing("start-mark-missing");
  let endMs;
  if (frameSegments.includes(sample.segment)) {
    // A commit, callback time or unrelated display link must never close a presented-frame segment.
    if (present("endMs", "endOrdinal")) return invalid("wrong-end-marker");
    if (absent("targetTimestampMs", "frameOrdinal")) return invalid("presented-frame-missing");
    if (absent("commitMs", "commitOrdinal")) return invalid("commit-mark-missing");
    if (sample.frameOrdinal !== sample.startOrdinal || sample.commitOrdinal !== sample.startOrdinal)
      return invalid("interval-id-mismatch");
    if (sample.startMs > sample.commitMs || sample.commitMs >= sample.targetTimestampMs)
      return invalid("nonmonotonic-marks");
    endMs = sample.targetTimestampMs;
  } else {
    if (present("commitMs", "commitOrdinal", "targetTimestampMs", "frameOrdinal"))
      return invalid("frame-only-field");
    if (absent("endMs", "endOrdinal")) return invalid("end-mark-missing");
    if (sample.endOrdinal !== sample.startOrdinal) return invalid("interval-id-mismatch");
    if (sample.startMs > sample.endMs) return invalid("nonmonotonic-marks");
    endMs = sample.endMs;
  }

  return {
    status: "valid",
    reason: "controls-passed",
    stratum: {
      source: sample.source,
      platform: sample.platform,
      segment: sample.segment,
      network: sample.network,
      ...(sample.prewarm === undefined ? {} : { prewarm: sample.prewarm }),
      ...(stream ? { massBytes: sample.observedMassBytes } : {}),
    },
    durationMs: endMs - sample.startMs,
  };
}

if (import.meta.main) {
  let result = invalid("malformed-input");
  try {
    if (process.argv.length !== 2) throw new Error();
    const chunks = [];
    let length = 0;
    for await (const chunk of process.stdin) {
      length += chunk.length;
      if (length > 8192) throw new Error();
      chunks.push(chunk);
    }
    const input = Buffer.concat(chunks).toString("utf8");
    const sample = JSON.parse(input);
    // JSON.parse keeps only the last duplicate. The only legal objects are the root and oracle;
    // count key tokens before accepting a projection that might have overwritten a mismatch.
    const wireKeys = [...input.matchAll(/"(?:\\.|[^"\\])*"\s*(:?)/gs)].filter(
      (m) => m[1] === ":",
    ).length;
    if (
      sample !== null &&
      typeof sample === "object" &&
      wireKeys === Object.keys(sample).length + Object.keys(sample.oracle ?? {}).length
    ) {
      result = validateSample(sample);
    }
  } catch {
    // A parse error can contain input text. Only emit the closed verdict below.
  }
  process.stdout.write(JSON.stringify(result) + "\n");
  process.exitCode = { valid: 0, invalid: 2, "insufficient-evidence": 3, "product-failure": 4 }[
    result.status
  ];
}
