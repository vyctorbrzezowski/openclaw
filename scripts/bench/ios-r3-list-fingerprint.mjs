import { createHash } from "node:crypto";

// Report only counts and hashes. Per-process revision and envelope timestamp
// aren't page content. Fact-table and row order, references and values are.
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonical(value[key])]),
  );
}
const digest = (value) =>
  createHash("sha256")
    .update(JSON.stringify(canonical(value)))
    .digest("hex");
async function main() {
  const parts = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 16 * 1024 * 1024) throw new Error("Page exceeds receipt limit");
    parts.push(chunk);
  }
  const page = JSON.parse(Buffer.concat(parts).toString("utf8"));
  if (
    !Array.isArray(page.sessions) ||
    page.sessions.length !== 200 ||
    !Array.isArray(page.sharedFacts) ||
    !page.sharedFacts.length
  ) {
    throw new Error("Expected a packed 200-row page");
  }
  const refs = page.sessions.map((row) => row.sharedFacts ?? []);
  if (
    !refs.every(
      (ids) =>
        Array.isArray(ids) &&
        ids.every((x) => Number.isInteger(x) && x >= 0 && x < page.sharedFacts.length),
    )
  ) {
    throw new Error("Invalid packed row references");
  }
  console.log(
    JSON.stringify({
      rows: page.sessions.length,
      facts: page.sharedFacts.length,
      factsSha256: digest(page.sharedFacts),
      rowReferencesSha256: digest(refs),
      rowsSha256: digest(page.sessions),
    }),
  );
}
main().catch(() => {
  console.error("Synthetic page receipt invalid; no content emitted");
  process.exitCode = 1;
});
