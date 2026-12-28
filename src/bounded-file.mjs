import fs from "node:fs";

const MAX_SETTINGS_FILE_BYTES = 1024 * 1024;
export const MAX_TOKEN_FILE_BYTES = 64 * 1024;
export const MAX_MODEL_CACHE_FILE_BYTES = 9 * 1024 * 1024;

export function stripUtf8Bom(text) {
  return typeof text === "string" && text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text;
}

export function parseUtf8Json(text, reviver) {
  const source = Buffer.isBuffer(text) ? text.toString("utf8") : text;
  return reviver === undefined ? JSON.parse(stripUtf8Bom(source)) : JSON.parse(stripUtf8Bom(source), reviver);
}

// Read one regular-file snapshot. Symlinks retain existing configuration
// semantics; this is a byte boundary, not an ownership or path-policy change.
export function readBoundedFileSync(filePath, { maxBytes = MAX_SETTINGS_FILE_BYTES, encoding } = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new RangeError("Invalid local file byte limit");
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) {
      const error = new Error("Local configuration file exceeds its read limit or is not a regular file");
      error.code = "ccdx_local_file_limit";throw error;
    }
    const buffer = Buffer.alloc(stat.size + 1);
    let size = 0, count;
    while (size < buffer.length && (count = fs.readSync(fd, buffer, size, buffer.length - size, size)) > 0) size += count;
    if (size > stat.size) {
      const error = new Error("Local configuration file grew during reading; retry after the write finishes");
      error.code = "ccdx_local_file_changed";throw error;
    }
    const value = buffer.subarray(0, size);
    return encoding ? value.toString(encoding) : value;
  } finally { fs.closeSync(fd); }
}

export async function readBoundedFile(filePath, { maxBytes = MAX_SETTINGS_FILE_BYTES, encoding, noFollow = false } = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new RangeError("Invalid local file byte limit");
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0) | (noFollow ? (fs.constants.O_NOFOLLOW || 0) : 0);
  const file = await fs.promises.open(filePath, flags);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > maxBytes) throw Object.assign(new Error("Local configuration file exceeds its read limit or is not a regular file"), { code: "ccdx_local_file_limit" });
    const buffer = Buffer.alloc(stat.size + 1);let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await file.read(buffer, size, buffer.length - size, size);
      if (!bytesRead) break;size += bytesRead;
    }
    if (size > stat.size) throw Object.assign(new Error("Local configuration file grew during reading; retry after the write finishes"), { code: "ccdx_local_file_changed" });
    const value = buffer.subarray(0, size);return encoding ? value.toString(encoding) : value;
  } finally { await file.close(); }
}
