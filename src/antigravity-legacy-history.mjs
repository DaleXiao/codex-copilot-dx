const retainedStates = ["complete", "sent", "unknown", "recovery", "tool_wait", "abandoned"];
const maxAttempts = 256;
const maxAttemptBytes = 1024 * 1024;

export function legacyHistoryAttempts(db) {
  return db.listBounded("attempt", retainedStates, maxAttempts, maxAttemptBytes);
}

const originalPosition = value => value.checkpoint + (value.compactedHistoryShift ?? 0);
const matchesTail = (value, tails) => value.canonical === true && value.tail?.count === 3 && tails.has(value.tail.digest);

export function matchCompactedToolAttempt(rows, position, tails, verify) {
  let match;
  for (const row of rows) {
    const saved = row.value, original = originalPosition(saved);
    if (row.state !== "complete" || !Number.isSafeInteger(original) || original <= position || !matchesTail(saved, tails)) continue;
    const proof = verify(saved);
    if (!proof) continue;
    if (match) return null;
    match = { id: row.id, shift: original - position, proof };
  }
  return match ?? null;
}

export function compactedDispatchStatus(rows, shift, previous, current) {
  if (rows.some(({ value }) => value.canonical !== true || !Number.isSafeInteger(originalPosition(value)) ||
    !value.tail || ![1, 2, 3].includes(value.tail.count) || typeof value.tail.digest !== "string")) return "unverified";

  const at = (row, boundary) => originalPosition(row.value) === boundary.position + shift && matchesTail(row.value, boundary.tails);
  if (rows.some(row => at(row, current))) return "replay";
  const latest = rows.at(-1);
  return latest?.state === "complete" && at(latest, previous) && rows.filter(row => at(row, previous)).length === 1
    ? "new" : "unverified";
}
