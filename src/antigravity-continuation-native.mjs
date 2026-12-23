import {
  CONTINUATION_WORKER_INSTANCE,
  dispatchIsAlive,
  headerBusy,
  headerTimeout,
  historyUnverified,
  replay,
  sourceRejection,
  stillRunning,
  turnChanged,
  undeliveredReply,
  unresolved,
  withPriorRequest,
} from "./antigravity-continuation-errors.mjs";
import {
  checkpointTail,
  nativeHistoryDigest,
  nativeRecoveryMatches,
} from "./antigravity-continuation-digest.mjs";

export function createNativeContinuationPreparer({ store, active, ticket, acknowledgeRefusal, now = Date.now }) {
  return function prepareNative(scope, owner, request, aliases, requestId, dispatchIdentity) {
    if (!Array.isArray(request.contents)) return null;
    const turn = { count: request.contents.length, digest: nativeHistoryDigest(request.contents), native: true };
    const id = ticket(scope, "native\0" + turn.digest);
    const state = db => ({
      existing: db.get("attempt", id),
      waiting: db.list("attempt", ["sent", "unknown", "recovery"]).at(-1),
    });
    const read = ({ existing, waiting }) => {
      const refused = sourceRejection(existing, "Gemini", dispatchIdentity);
      if (refused) throw refused;
      if (existing && existing.state !== "rejected") {
        const error = active.has(id) || dispatchIsAlive(existing, { now }) === true ? headerBusy()
          : existing.state === "complete" ? replay()
          : existing.value.replyNotDelivered ? undeliveredReply()
          : existing.value.awaitingHeaders ? headerTimeout(existing.value.preHeaderFailure)
          : unresolved(existing.id);
        error.reconnectRequestId = existing.value.requestId;
        throw error;
      }
      if (waiting) {
        if (active.has(waiting.id) || dispatchIsAlive(waiting, { now }) === true) throw withPriorRequest(stillRunning(), waiting);
        if (!nativeRecoveryMatches(request, waiting)) {
          if (waiting.state === "recovery") throw withPriorRequest(historyUnverified(), waiting);
          throw withPriorRequest(unresolved(waiting.id), waiting);
        }
      }
      return waiting;
    };

    let waiting;
    try {
      waiting = store.view(scope, owner, db => read(state(db)));
    } catch (error) {
      if (error.code === "ccdx_antigravity_continuation_source_refused") {
        acknowledgeRefusal(scope, owner, id, dispatchIdentity);
      }
      throw error;
    }

    let begun = false, settled = false, pendingRefusal = false;
    const update = (kind, fields) => {
      if (!begun || settled) return;
      store.change(scope, owner, db => {
        const row = db.get("attempt", id);
        if (row?.state !== "sent") throw turnChanged();
        if (kind === "rejected" && waiting) db.put("attempt", waiting.id, waiting.state, waiting.value);
        db.put("attempt", id, kind, { ...row.value, ...fields });
      });
      settled = kind !== "sent";
    };

    return {
      turn,
      recovering: Boolean(waiting),
      begin() {
        if (begun) return;
        store.change(scope, owner, db => {
          const current = read(state(db));
          if (current?.id !== waiting?.id || current?.state !== waiting?.state) throw turnChanged();
          if (current) db.put("attempt", current.id, "abandoned", current.value);
          db.put("attempt", id, "sent", {
            turn: { ...turn, tail: checkpointTail(request.contents, nativeHistoryDigest) },
            requestId,
            dispatchIdentity,
            at: now(),
            workerPid: process.pid,
            workerInstance: CONTINUATION_WORKER_INSTANCE,
            awaitingHeaders: true,
          });
          db.bindAliases(aliases);
        });
        begun = true;
        active.add(id);
      },
      headersReceived(fields) { update("sent", { awaitingHeaders: false, ...fields }); },
      rejected(status, retryAt) {
        pendingRefusal = status !== 429 && Boolean(dispatchIdentity);
        update("rejected", { retryAt, ...(pendingRefusal ? { pendingRefusal: status } : {}), awaitingHeaders: false });
      },
      rejectionDelivered() { if (pendingRefusal) acknowledgeRefusal(scope, owner, id, dispatchIdentity); },
      notSent() { update("rejected", { awaitingHeaders: false }); },
      finish() { update("complete", { awaitingHeaders: false }); },
      recoveryCode() { return begun && !settled ? id.slice(0, 8) : null; },
      end({ preHeaderFailure } = {}) {
        try {
          if (!begun || settled) return;
          store.change(scope, owner, db => {
            const row = db.get("attempt", id);
            if (row?.state !== "sent") throw turnChanged();
            db.put("attempt", id, "unknown", {
              ...row.value,
              ...(row.value.awaitingHeaders && preHeaderFailure ? { preHeaderFailure } : {}),
            });
          });
          settled = true;
        } finally { active.delete(id); }
      },
    };
  };
}
