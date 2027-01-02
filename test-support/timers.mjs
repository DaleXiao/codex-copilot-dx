import assert from "node:assert/strict";

export function raceTimeout(promise, ms, messageOrError = `Timed out after ${ms}ms`, { fail = false } = {}) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      if (typeof messageOrError === "function") {
        try {
          const result = messageOrError();
          reject(result instanceof Error ? result : new Error(String(result)));
        } catch (error) {
          reject(error);
        }
        return;
      }
      if (messageOrError instanceof Error) {
        reject(messageOrError);
        return;
      }
      if (fail) {
        try {
          assert.fail(messageOrError);
        } catch (error) {
          reject(error);
        }
        return;
      }
      reject(new Error(String(messageOrError)));
    }, ms);
    timer.unref?.();
  });

  return Promise.race([promise, timeout]).finally(() => {
    clearTimeout(timer);
  });
}
