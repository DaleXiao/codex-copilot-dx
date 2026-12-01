import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { httpError } from "./http-errors.mjs";

const capacity = 20;

function switchRequired(row) {
  const previous = row.from ? `This Antigravity conversation used ${row.fromLabel}. ` : "The previous model in this Antigravity conversation is unknown. ";
  const keep = row.from ? `Choose ${row.fromLabel} in the original conversation, or approve the switch ` : "Approve the requested model ";
  const error = httpError(previous + `This request selected ${row.toLabel}. `
    + keep + `in CCDX WebUI → Antigravity → Model switches (${row.id.slice(0, 8)}).`, 409);
  error.code = "ccdx_antigravity_model_switch_required";
  error.jsonBody = { error: { code: error.code, message: error.message, type: "invalid_request_error" } };
  return error;
}

export function createAntigravityModelSwitches() {
  const salt = randomBytes(32), rows = new Map();
  const keyOf = (owner, session) => createHmac("sha256", salt).update(JSON.stringify([owner, session])).digest("hex");
  const same = (a, b) => a.owner === b.owner && a.from === b.from && a.to === b.to && a.revision === b.revision;
  return {
    keep(owner, session) { rows.delete(keyOf(owner, session)); },
    check(session, choice) {
      const key = keyOf(choice.owner, session);
      let row = rows.get(key);
      if (!row || !same(row, choice)) {
        rows.delete(key);
        row = { ...choice, id: randomUUID().replaceAll("-", ""), approved: false };
        rows.set(key, row);
        if (rows.size > capacity) rows.delete(rows.keys().next().value);
      }
      if (!row.approved || row.running) throw switchRequired(row);
      // Consume only after the history and its tool evidence pass validation.
      return () => {
        if (rows.get(key) !== row || !row.approved || row.running) throw switchRequired(rows.get(key) || row);
        row.running = true;
        return completed => {
          if (rows.get(key) !== row) return;
          if (completed) rows.delete(key);
          else row.running = false;
        };
      };
    },
    approve(id, owner, revision) {
      const row = [...rows.values()].find(entry => entry.id === id && entry.owner === owner && entry.revision === revision);
      if (!row) throw httpError("This model switch is no longer current. Send a new message in the original Antigravity conversation to review the request again.", 409);
      row.approved = true;
    },
    pending(owner, revision) {
      if (!rows.size) return [];
      return [...rows.values()].filter(row => row.owner === owner && row.revision === revision)
        .map(({ id, fromLabel, toLabel, approved }) => ({ id, fromLabel, toLabel, approved }));
    },
    get size() { return rows.size; },
  };
}
