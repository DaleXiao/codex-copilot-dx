import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

function existingMode(filePath, fallback) {
  try {
    return fs.statSync(filePath).mode & 0o777;
  } catch (e) {
    if (e?.code === "ENOENT") return fallback;
    throw e;
  }
}

function syncDirectory(directory) {
  if (process.platform === "win32") return;
  let fd;
  try {
    fd = fs.openSync(directory, "r");
    fs.fsyncSync(fd);
  } catch (e) {
    if (!["EINVAL", "ENOTSUP", "EBADF"].includes(e?.code)) throw e;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function durableUnlinkSync(filePath) {
  fs.unlinkSync(filePath);
  syncDirectory(path.dirname(filePath));
}

function markCommitted(error, committed) {
  if (error && typeof error === "object") {
    try {
      error.committed = committed;
      if (error.committed === committed) return error;
    } catch { /* Fall through to wrap non-extensible errors. */ }
    return Object.assign(new Error(error.message || String(error), { cause: error }), {
      code: error.code,
      committed,
    });
  }
  return Object.assign(new Error(String(error), { cause: error }), { committed });
}

export function atomicWriteFileSync(filePath, data, {
  mode = 0o600,
  preserveMode = true,
  beforeCommit,
} = {}) {
  const directory = path.dirname(filePath);
  const tempPath = path.join(directory, `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`);

  let fd, tempCreated = false, renamed = false, failed = false;
  try {
    const finalMode = preserveMode ? existingMode(filePath, mode) : mode;
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    fd = fs.openSync(tempPath, "wx", finalMode);
    tempCreated = true;
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    if (typeof beforeCommit === "function" && !beforeCommit()) return false;
    fs.chmodSync(tempPath, finalMode);
    fs.renameSync(tempPath, filePath);
    renamed = true;
    syncDirectory(directory);
    return true;
  } catch (error) {
    failed = true;
    throw markCommitted(error, renamed);
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (error) { if (!failed) throw error; }
    }
    if (tempCreated && !renamed) {
      try {
        fs.unlinkSync(tempPath);
      } catch (e) {
        if (e?.code !== "ENOENT" && !failed) throw e;
      }
    }
  }
}

function fileSnapshot(filePath) {
  try {
    return {
      exists: true,
      data: fs.readFileSync(filePath),
      mode: fs.statSync(filePath).mode & 0o777,
    };
  } catch (error) {
    if (error?.code === "ENOENT") return { exists: false, data: null, mode: 0o600 };
    throw error;
  }
}

function removeFile(filePath, unlinkFile) {
  try {
    unlinkFile(filePath);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

function writeExactMode(filePath, data, mode, writeFile) {
  writeFile(filePath, data, { mode, preserveMode: false });
  fs.chmodSync(filePath, mode);
}

function restoreFile(filePath, snapshot, { writeFile, unlinkFile }) {
  if (snapshot.exists) {
    writeExactMode(filePath, snapshot.data, snapshot.mode, writeFile);
    return;
  }
  removeFile(filePath, unlinkFile);
}

// Commit a primary file first and its metadata/activation marker last. A null
// secondary value removes stale metadata as the final transaction step.
export function atomicWriteFilePairSync(
  primaryPath,
  primaryData,
  secondaryPath,
  secondaryData,
  {
    mode = 0o600,
    writeFile = atomicWriteFileSync,
    unlinkFile = fs.unlinkSync,
  } = {},
) {
  const primarySnapshot = fileSnapshot(primaryPath);
  const secondarySnapshot = fileSnapshot(secondaryPath);

  try {
    writeExactMode(primaryPath, primaryData, mode, writeFile);
    if (secondaryData === null) removeFile(secondaryPath, unlinkFile);
    else writeExactMode(secondaryPath, secondaryData, mode, writeFile);
  } catch (error) {
    let rollbackError;
    try {
      restoreFile(primaryPath, primarySnapshot, { writeFile, unlinkFile });
    } catch (cause) {
      rollbackError = cause;
    }
    try {
      restoreFile(secondaryPath, secondarySnapshot, { writeFile, unlinkFile });
    } catch (cause) {
      rollbackError ||= cause;
    }
    if (rollbackError) error.rollbackError = rollbackError;
    throw error;
  }
}

export function atomicWriteFileIfChangedSync(filePath, data, options = {}) {
  try {
    const current = fs.readFileSync(filePath);
    const next = Buffer.isBuffer(data) ? data : Buffer.from(data);
    if (current.equals(next)) return false;
  } catch (e) {
    if (e?.code !== "ENOENT") throw e;
  }
  atomicWriteFileSync(filePath, data, options);
  return true;
}

export async function syncDirectoryAsync(directory) {
  if (process.platform === "win32") return;
  let dir;
  try {
    dir = await fs.promises.open(directory, "r");
    await dir.sync();
  } catch (error) {
    if (!["EINVAL", "ENOTSUP", "EBADF"].includes(error?.code)) throw error;
  } finally {
    await dir?.close();
  }
}

export async function atomicWriteFile(filePath, data, { mode = 0o600, preserveMode = true, syncDirectory = syncDirectoryAsync } = {}) {
  const io = fs.promises, directory = path.dirname(filePath);
  const tempPath = path.join(directory, `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`);
  let file, tempCreated = false, renamed = false, failed = false;
  try {
    let finalMode = mode;
    if (preserveMode) { try { finalMode = (await io.stat(filePath)).mode & 0o777; } catch (error) { if (error.code !== "ENOENT") throw error; } }
    await io.mkdir(directory, { recursive: true, mode: 0o700 });
    file = await io.open(tempPath, "wx", finalMode);
    tempCreated = true;
    await file.writeFile(data);await file.sync();await file.close();file = null;
    await io.chmod(tempPath, finalMode);
    await io.rename(tempPath, filePath);
    renamed = true;
    await syncDirectory(directory);
  } catch (error) {
    failed = true;
    throw markCommitted(error, renamed);
  } finally {
    try { await file?.close(); } catch (error) { if (!failed) throw error; }
    if (tempCreated && !renamed) {
      try { await io.unlink(tempPath); } catch (error) { if (error.code !== "ENOENT" && !failed) throw error; }
    }
  }
}

export async function atomicWriteFilePair(primaryPath, primaryData, secondaryPath, secondaryData, { mode = 0o600, writeFile = atomicWriteFile, unlinkFile = file => fs.promises.unlink(file) } = {}) {
  const snapshot = async file => {
    try { return { data: await fs.promises.readFile(file), mode: (await fs.promises.stat(file)).mode & 0o777 }; }
    catch (error) { if (error.code === "ENOENT") return null;throw error; }
  };
  const remove = async file => { try { await unlinkFile(file); } catch (error) { if (error.code !== "ENOENT") throw error; } };
  const write = (file, data, mode) => writeFile(file, data, { mode, preserveMode: false });
  const before = [await snapshot(primaryPath), await snapshot(secondaryPath)];
  try {
    await write(primaryPath, primaryData, mode);
    if (secondaryData === null) await remove(secondaryPath);else await write(secondaryPath, secondaryData, mode);
  } catch (error) {
    for (const [file, saved] of [[primaryPath, before[0]], [secondaryPath, before[1]]]) {
      try { if (saved) await write(file, saved.data, saved.mode);else await remove(file); }
      catch (cause) { error.rollbackError ||= cause; }
    }
    throw error;
  }
}
