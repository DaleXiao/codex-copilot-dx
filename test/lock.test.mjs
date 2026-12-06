import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { withFileLock, withFileLockSync } from "../src/lock.mjs";

test("a synchronous writer can recover a dead stale reclaim guard", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-lock-sync-guard-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lock = path.join(dir, "state.lock"), guard = lock + ".reclaim";
  fs.writeFileSync(guard, JSON.stringify({ pid: 2147483647, owner: "dead" }));
  fs.utimesSync(guard, new Date(0), new Date(0));
  assert.equal(withFileLockSync(lock, () => "acquired", { staleMs: 10, timeoutMs: 100 }), "acquired");
  assert.equal(fs.existsSync(guard), false);
  assert.equal(fs.existsSync(lock), false);
});

test("missing path device metadata is checked through a second descriptor for release and stale recovery", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-lock-device-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lock = path.join(dir, "state.lock"), original = fs.lstatSync;
  t.mock.method(fs, "lstatSync", (...args) => { const stat = original(...args);stat.dev = 0;return stat; });
  for (let i = 0; i < 5; i++) { withFileLockSync(lock, () => {});assert.equal(fs.existsSync(lock), false); }
  fs.writeFileSync(lock, JSON.stringify({ pid: 2147483647, owner: "dead" }));
  fs.utimesSync(lock, new Date(0), new Date(0));
  await withFileLock(lock, () => {}, { timeoutMs: 100, staleMs: 10, pollMs: 2 });
  assert.equal(fs.existsSync(lock), false);
});

test("a missing path device never permits mismatched descriptor identities", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-lock-device-mismatch-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lock = path.join(dir, "state.lock"), lstat = fs.lstatSync, fstat = fs.fstatSync;
  let reads = 0;
  t.mock.method(fs, "lstatSync", (...args) => { const stat = lstat(...args);stat.dev = 0;return stat; });
  t.mock.method(fs, "fstatSync", (...args) => { const stat = fstat(...args);if (++reads === 2) stat.dev += 1;return stat; });
  withFileLockSync(lock, () => {});
  assert.equal(fs.existsSync(lock), true, "Unverified ownership must be preserved");
});

test("sync lock repeatedly releases real file handles without retaining a live-owner marker", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-lock-sync-repeat-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lock = path.join(dir, "state.lock");
  for (let i = 0; i < 100; i++) {
    withFileLockSync(lock, () => {});
    let diagnostic = "";
    if (fs.existsSync(lock)) {
      const before = fs.lstatSync(lock), fd = fs.openSync(lock, "r");
      try {
        const opened = fs.fstatSync(fd), select = stat => ({ dev: stat.dev, ino: stat.ino, size: stat.size,
          regular: stat.isFile(), mtime: stat.mtimeMs, ctime: stat.ctimeMs });
        diagnostic = JSON.stringify({ path: select(before), descriptor: select(opened), symlink: before.isSymbolicLink() });
      } finally { fs.closeSync(fd); }
    }
    assert.equal(fs.existsSync(lock), false, `iteration ${i}: ${diagnostic}`);
  }
});

test("sync release never removes a replacement owner or a symlink", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-lock-sync-replacement-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lock = path.join(dir, "state.lock"), replacement = JSON.stringify({ pid: process.pid, owner: "replacement" });
  withFileLockSync(lock, () => { fs.unlinkSync(lock);fs.writeFileSync(lock, replacement); });
  assert.equal(fs.readFileSync(lock, "utf8"), replacement);
  if (process.platform !== "win32") {
    fs.unlinkSync(lock);
    const target = path.join(dir, "other.lock");fs.writeFileSync(target, replacement);
    withFileLockSync(lock, () => { fs.unlinkSync(lock);fs.symlinkSync(target, lock); });
    assert.equal(fs.lstatSync(lock).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(target, "utf8"), replacement);
  }
});

test("withFileLock: serializes concurrent lock holders", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-lock-"));
  const lockPath = path.join(dir, "state.lock");
  const events = [];
  let releaseFirst;
  let firstLocked;
  const firstIsLocked = new Promise((resolve) => { firstLocked = resolve; });

  const first = withFileLock(lockPath, async () => {
    events.push("first:start");
    firstLocked();
    await new Promise((resolve) => { releaseFirst = resolve; });
    events.push("first:end");
  }, { timeoutMs: 1000, pollMs: 5 });

  await firstIsLocked;
  const second = withFileLock(lockPath, async () => {
    events.push("second");
  }, { timeoutMs: 1000, pollMs: 5 });

  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(events, ["first:start"]);

  releaseFirst();
  await Promise.all([first, second]);

  assert.deepEqual(events, ["first:start", "first:end", "second"]);
  assert.equal(fs.existsSync(lockPath), false);
});

test("withFileLock: Windows transient creation denial retries without replaying the protected write", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-lock-delete-pending-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lock = path.join(dir, "state.lock");let attempts = 0, writes = 0;
  const fsImpl = new Proxy(fs, { get(target, key) {
    if (key !== "openSync") return Reflect.get(target, key);
    return (file, flags, ...args) => {
      if (file === lock && flags === "wx" && ++attempts <= 2) throw Object.assign(new Error("delete pending"), { code: "EPERM", path: lock });
      return target.openSync(file, flags, ...args);
    };
  } });
  await withFileLock(lock, () => { writes++; }, { platform: "win32", fsImpl, timeoutMs: 100, pollMs: 1 });
  assert.equal(attempts, 3);assert.equal(writes, 1);assert.equal(fs.existsSync(lock), false);
});

test("withFileLock: persistent Windows creation denial preserves its error at the original deadline", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-lock-denied-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lock = path.join(dir, "state.lock"), error = Object.assign(new Error("access denied"), { code: "EPERM", path: lock });
  let time = 0, attempts = 0, writes = 0;
  const fsImpl = new Proxy(fs, { get(target, key) {
    if (key !== "openSync") return Reflect.get(target, key);
    return (file, flags, ...args) => {
      if (file === lock && flags === "wx") { attempts++;time += 10;throw error; }
      return target.openSync(file, flags, ...args);
    };
  } });
  await assert.rejects(withFileLock(lock, () => { writes++; }, {
    platform: "win32", fsImpl, now: () => time, timeoutMs: 20, pollMs: 1,
  }), actual => actual === error);
  assert.equal(attempts, 2);assert.equal(writes, 0);assert.deepEqual(fs.readdirSync(dir), []);
});

test("withFileLock: other permission errors are immediate and never remove another owner", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-lock-permissions-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lock = path.join(dir, "state.lock"), owner = JSON.stringify({ pid: process.pid, owner: "live" });
  fs.writeFileSync(lock, owner);
  for (const [platform, code] of [["darwin", "EPERM"], ["win32", "EACCES"]]) {
    let attempts = 0;
    const fsImpl = new Proxy(fs, { get(target, key) {
      if (key !== "openSync") return Reflect.get(target, key);
      return (file, flags, ...args) => {
        if (file === lock && flags === "wx") { attempts++;throw Object.assign(new Error("permission denied"), { code }); }
        return target.openSync(file, flags, ...args);
      };
    } });
    await assert.rejects(withFileLock(lock, () => assert.fail("must not acquire"), { platform, fsImpl }), { code });
    assert.equal(attempts, 1);assert.equal(fs.readFileSync(lock, "utf8"), owner);
  }
});

test("withFileLock: does not reclaim a live owner after the stale interval", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-lock-live-"));
  const lockPath = path.join(dir, "state.lock");
  let releaseFirst;
  let firstLocked;
  const firstIsLocked = new Promise((resolve) => { firstLocked = resolve; });

  const first = withFileLock(lockPath, async () => {
    firstLocked();
    await new Promise((resolve) => { releaseFirst = resolve; });
  }, { timeoutMs: 1000, staleMs: 5, pollMs: 2 });

  await firstIsLocked;
  await new Promise((resolve) => setTimeout(resolve, 15));
  await assert.rejects(
    withFileLock(lockPath, async () => {}, { timeoutMs: 20, staleMs: 5, pollMs: 2 }),
    /Timed out waiting for lock/,
  );

  releaseFirst();
  await first;
});

test("withFileLock: an old owner does not delete a replacement lock", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-lock-owner-"));
  const lockPath = path.join(dir, "state.lock");
  const replacement = JSON.stringify({ pid: process.pid, owner: "replacement" });

  await withFileLock(lockPath, async () => {
    fs.unlinkSync(lockPath);
    fs.writeFileSync(lockPath, replacement, { mode: 0o600 });
  });

  assert.equal(fs.readFileSync(lockPath, "utf8"), replacement);
  fs.unlinkSync(lockPath);
});

test("withFileLock: reclaims a stale lock whose process is gone", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-lock-stale-"));
  const lockPath = path.join(dir, "state.lock");
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 2147483647, owner: "dead" }), { mode: 0o600 });
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(lockPath, old, old);
  let entered = false;

  await withFileLock(lockPath, async () => {
    entered = true;
  }, { timeoutMs: 100, staleMs: 10, pollMs: 2 });

  assert.equal(entered, true);
  assert.equal(fs.existsSync(lockPath), false);
});

test("withFileLock: stale reclaim restores a lock replaced before quarantine", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-lock-stale-replaced-"));
  const lockPath = path.join(dir, "state.lock");
  const replacement = JSON.stringify({ pid: process.pid, owner: "replacement" });
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 2147483647, owner: "dead" }), { mode: 0o600 });
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(lockPath, old, old);
  let injected = false;
  const fsImpl = new Proxy(fs, {
    get(target, property) {
      if (property !== "renameSync") return Reflect.get(target, property);
      return (source, destination) => {
        if (!injected && source === lockPath && destination.includes(".stale-")) {
          injected = true;
          target.writeFileSync(source, replacement, { mode: 0o600 });
        }
        return target.renameSync(source, destination);
      };
    },
  });
  let entered = false;

  await assert.rejects(withFileLock(lockPath, async () => { entered = true; }, {
    timeoutMs: 20,
    staleMs: 10,
    pollMs: 2,
    fsImpl,
  }), /Timed out waiting for lock/);

  assert.equal(injected, true);
  assert.equal(entered, false);
  assert.equal(fs.readFileSync(lockPath, "utf8"), replacement);
  assert.deepEqual(fs.readdirSync(dir), ["state.lock"]);
});

test("withFileLock: stale reclaim does not remove a new canonical lock", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-lock-stale-new-"));
  const lockPath = path.join(dir, "state.lock");
  const replacement = JSON.stringify({ pid: process.pid, owner: "replacement" });
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 2147483647, owner: "dead" }), { mode: 0o600 });
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(lockPath, old, old);
  let injected = false;
  const fsImpl = new Proxy(fs, {
    get(target, property) {
      if (property !== "renameSync") return Reflect.get(target, property);
      return (source, destination) => {
        const result = target.renameSync(source, destination);
        if (!injected && source === lockPath && destination.includes(".stale-")) {
          injected = true;
          target.writeFileSync(source, replacement, { mode: 0o600 });
        }
        return result;
      };
    },
  });
  let entered = false;

  await assert.rejects(withFileLock(lockPath, async () => { entered = true; }, {
    timeoutMs: 20,
    staleMs: 10,
    pollMs: 2,
    fsImpl,
  }), /Timed out waiting for lock/);

  assert.equal(injected, true);
  assert.equal(entered, false);
  assert.equal(fs.readFileSync(lockPath, "utf8"), replacement);
  assert.deepEqual(fs.readdirSync(dir), ["state.lock"]);
});

test("withFileLock: reclaims a malformed legacy stale regular file", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-lock-stale-malformed-"));
  const lockPath = path.join(dir, "state.lock");
  fs.writeFileSync(lockPath, "{", { mode: 0o600 });
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(lockPath, old, old);
  let entered = false;

  await withFileLock(lockPath, async () => { entered = true; }, {
    timeoutMs: 100,
    staleMs: 10,
    pollMs: 2,
  });

  assert.equal(entered, true);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("withFileLock: a cooperating acquirer cannot enter during stale quarantine", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-lock-reclaim-guard-"));
  const lockPath = path.join(dir, "state.lock");
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 2147483647, owner: "dead" }), { mode: 0o600 });
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(lockPath, old, old);
  const events = [];
  let contender;
  let releaseFirst;
  let firstEntered;
  const firstIsEntered = new Promise((resolve) => { firstEntered = resolve; });
  const fsImpl = new Proxy(fs, {
    get(target, property) {
      if (property !== "renameSync") return Reflect.get(target, property);
      return (source, destination) => {
        const result = target.renameSync(source, destination);
        if (!contender && source === lockPath && destination.includes(".stale-")) {
          contender = withFileLock(lockPath, async () => { events.push("contender"); }, {
            timeoutMs: 1000,
            staleMs: 10,
            pollMs: 2,
          });
        }
        return result;
      };
    },
  });

  const first = withFileLock(lockPath, async () => {
    events.push("first:start");
    firstEntered();
    await new Promise((resolve) => { releaseFirst = resolve; });
    events.push("first:end");
  }, { timeoutMs: 1000, staleMs: 10, pollMs: 2, fsImpl });

  await firstIsEntered;
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(events, ["first:start"]);
  releaseFirst();
  await Promise.all([first, contender]);
  assert.deepEqual(events, ["first:start", "first:end", "contender"]);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("withFileLock: retries stale reclaim after a transient quarantine unlink failure", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-lock-stale-unlink-"));
  const lockPath = path.join(dir, "state.lock");
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 2147483647, owner: "dead" }), { mode: 0o600 });
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lockPath, old, old);
  let failed = false;
  const fsImpl = new Proxy(fs, {
    get(target, property) {
      if (property !== "unlinkSync") return Reflect.get(target, property);
      return (targetPath) => {
        if (!failed && targetPath.startsWith(`${lockPath}.stale-`)) {
          failed = true;
          const error = new Error("transient unlink failure");
          error.code = "EIO";
          throw error;
        }
        return target.unlinkSync(targetPath);
      };
    },
  });
  let entered = false;

  await withFileLock(lockPath, async () => { entered = true; }, {
    timeoutMs: 100,
    staleMs: 10,
    pollMs: 2,
    fsImpl,
    processAlive: () => false,
  });

  assert.equal(failed, true);
  assert.equal(entered, true);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("withFileLock: retries abandoned guard cleanup after a transient quarantine unlink failure", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-lock-guard-unlink-"));
  const lockPath = path.join(dir, "state.lock");
  const guardPath = `${lockPath}.reclaim`;
  fs.writeFileSync(guardPath, JSON.stringify({ pid: 2147483647, owner: "dead" }), { mode: 0o600 });
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(guardPath, old, old);
  let failed = false;
  const fsImpl = new Proxy(fs, {
    get(target, property) {
      if (property !== "unlinkSync") return Reflect.get(target, property);
      return (targetPath) => {
        if (!failed && targetPath.startsWith(`${guardPath}.stale-`)) {
          failed = true;
          const error = new Error("transient unlink failure");
          error.code = "EIO";
          throw error;
        }
        return target.unlinkSync(targetPath);
      };
    },
  });

  await withFileLock(lockPath, async () => {}, {
    timeoutMs: 100,
    staleMs: 10,
    pollMs: 2,
    fsImpl,
    processAlive: () => false,
  });

  assert.equal(failed, true);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("withFileLock: a persistent quarantine unlink failure stays available without amplifying leftovers", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-lock-persistent-unlink-"));
  const lockPath = path.join(dir, "state.lock");
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 2147483647, owner: "dead" }), { mode: 0o600 });
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lockPath, old, old);
  let failures = 0;
  const fsImpl = new Proxy(fs, {
    get(target, property) {
      if (property !== "unlinkSync") return Reflect.get(target, property);
      return (targetPath) => {
        if (targetPath.startsWith(`${lockPath}.stale-`)) {
          failures += 1;
          const error = new Error("persistent unlink failure");
          error.code = "EIO";
          throw error;
        }
        return target.unlinkSync(targetPath);
      };
    },
  });
  let entered = false;

  await withFileLock(lockPath, async () => { entered = true; }, {
    timeoutMs: 100,
    staleMs: 10,
    pollMs: 2,
    fsImpl,
    processAlive: () => false,
  });

  assert.equal(entered, true);
  assert.equal(failures, 2, "one failed removal plus one best-effort recovery attempt");
  assert.equal(fs.existsSync(lockPath), false);
  assert.equal(fs.readdirSync(dir).filter((name) => name.startsWith("state.lock.stale-")).length, 1);
});

test("withFileLock: quarantine recovery never overwrites a concurrent canonical owner", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccdx-lock-stale-owner-race-"));
  const lockPath = path.join(dir, "state.lock");
  const stale = JSON.stringify({ pid: 2147483647, owner: "dead" });
  const replacement = JSON.stringify({ pid: process.pid, owner: "replacement" });
  fs.writeFileSync(lockPath, stale, { mode: 0o600 });
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lockPath, old, old);
  let injected = false;
  const fsImpl = new Proxy(fs, {
    get(target, property) {
      if (property !== "unlinkSync") return Reflect.get(target, property);
      return (targetPath) => {
        if (!injected && targetPath.startsWith(`${lockPath}.stale-`)) {
          injected = true;
          target.writeFileSync(lockPath, replacement, { mode: 0o600 });
          const error = new Error("transient unlink failure");
          error.code = "EIO";
          throw error;
        }
        return target.unlinkSync(targetPath);
      };
    },
  });
  let entered = false;

  await assert.rejects(withFileLock(lockPath, async () => { entered = true; }, {
    timeoutMs: 20,
    staleMs: 10,
    pollMs: 2,
    fsImpl,
  }), /Timed out waiting for lock/);

  assert.equal(injected, true);
  assert.equal(entered, false);
  assert.equal(fs.readFileSync(lockPath, "utf8"), replacement);
  const quarantine = fs.readdirSync(dir).filter((name) => name.startsWith("state.lock.stale-"));
  assert.equal(quarantine.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, quarantine[0]), "utf8"), stale);
});
