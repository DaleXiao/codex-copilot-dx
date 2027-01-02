// Bounded SSE frame observer for Anthropic Messages streams.
// Alias clients rewrite only message_start.model; other frames retain their wire bytes.
import { isAscii } from "node:buffer";
import { hasDataPrefix, isFastMessagesDeltaBytes } from "./sse-json-fast.mjs";

function rewriteMessageStartWire(wireText, value, clientModel) {
  const replacement = JSON.stringify({ ...value, message: { ...value.message, model: clientModel } });
  let replaced = false;
  return Buffer.from(wireText.split(/(?<=\n)|(?<=\r)(?!\n)/).map(entry => {
    if (!entry.startsWith("data:")) return entry;
    if (replaced) return "";
    replaced = true;
    const ending = entry.endsWith("\r\n") ? "\r\n" : entry.endsWith("\n") ? "\n" : entry.endsWith("\r") ? "\r" : "";
    return `data: ${replacement}${ending}`;
  }).join(""));
}

export function createMessagesObserver(onEvent, maxBytes = 8 * 1024 * 1024, clientModel = null, options = null) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const canSkipDelta = typeof options?.canSkipDelta === "function" ? options.canSkipDelta : null;
  const shouldStop = typeof options?.shouldStop === "function" ? options.shouldStop : null;
  let pendingUtf8 = false;
  let stopped = false;
  let lineChunks = [], lineBytes = 0;
  let data = [], frameBytes = 0;
  let wireChunks = [], wireBytes = 0;
  let output = [];
  let pendingCR = false, bareCR = false, optionalLF = false;

  const validateUtf8 = slice => {
    if (!slice.length) return;
    if (pendingUtf8 || !isAscii(slice)) {
      decoder.decode(slice, { stream: true });
      pendingUtf8 = slice[slice.length - 1] >= 0x80;
    }
  };

  const checkBareJsonError = text => {
    let error;
    try { error = JSON.parse(text); } catch {}
    if (error?.type === "error" || error?.error && typeof error.error === "object") {
      onEvent({ ...error, type: "error" });
      const err = new Error("Upstream returned a JSON error outside an SSE data frame");
      err.bareJsonError = true;
      throw err;
    }
  };

  const emitContiguousFrame = (frameSlice, dataStart, dataEnd, dataParts) => {
    if (dataStart >= 0) {
      if (canSkipDelta && canSkipDelta() && isFastMessagesDeltaBytes(frameSlice, dataStart, dataEnd)) {
        output.push(frameSlice);
        return;
      }
      const payload = frameSlice.toString("utf8", dataStart, dataEnd);
      let value;
      try { value = JSON.parse(payload); } catch { throw new Error("Invalid Claude stream event"); }
      onEvent(value);
      if (clientModel && value?.type === "message_start" && value.message && typeof value.message === "object" && !Array.isArray(value.message)) {
        output.push(rewriteMessageStartWire(frameSlice.toString("utf8"), value, clientModel));
      } else {
        output.push(frameSlice);
      }
      if (shouldStop?.()) stopped = true;
      return;
    }
    if (dataParts !== null) {
      const payload = dataParts.join("\n");
      let value;
      try { value = JSON.parse(payload); } catch { throw new Error("Invalid Claude stream event"); }
      onEvent(value);
      if (clientModel && value?.type === "message_start" && value.message && typeof value.message === "object" && !Array.isArray(value.message)) {
        output.push(rewriteMessageStartWire(frameSlice.toString("utf8"), value, clientModel));
      } else {
        output.push(frameSlice);
      }
      if (shouldStop?.()) stopped = true;
      return;
    }
    output.push(frameSlice);
  };

  const flushBufferedFrame = () => {
    let value;
    let skipped = false;
    if (data.length) {
      if (data.length === 1 && canSkipDelta && canSkipDelta() && isFastMessagesDeltaBytes(data[0], 0, data[0].length)) {
        skipped = true;
      } else {
        const payload = data.length === 1 ? data[0].toString("utf8") : data.map(part => part.toString("utf8")).join("\n");
        try { value = JSON.parse(payload); } catch { throw new Error("Invalid Claude stream event"); }
        onEvent(value);
      }
    }
    if (wireChunks.length) {
      const raw = wireChunks.length === 1 ? wireChunks[0] : Buffer.concat(wireChunks, wireBytes);
      if (!skipped && clientModel && value?.type === "message_start" && value.message && typeof value.message === "object" && !Array.isArray(value.message)) {
        output.push(rewriteMessageStartWire(raw.toString("utf8"), value, clientModel));
      } else {
        output.push(raw);
      }
      wireChunks.length = 0;
      wireBytes = 0;
    }
    data.length = 0;
    frameBytes = 0;
    if (!skipped && value !== undefined && shouldStop?.()) stopped = true;
  };

  const pushBufferedLine = (lineBuf, endingBuf) => {
    const endLen = endingBuf ? endingBuf.length : 0;
    wireBytes += lineBuf.length + endLen;
    if (wireBytes > maxBytes) throw new Error("Claude stream event exceeds its limit");
    if (lineBuf.length) wireChunks.push(lineBuf);
    if (endLen) wireChunks.push(endingBuf);
    let contentEnd = lineBuf.length;
    if (contentEnd > 0 && lineBuf[contentEnd - 1] === 0x0d) contentEnd--;
    if (contentEnd === 0) {
      flushBufferedFrame();
    } else if (lineBuf[0] === 0x7b /* { */) {
      checkBareJsonError(lineBuf.toString("utf8", 0, contentEnd));
    } else if (hasDataPrefix(lineBuf, 0, contentEnd)) {
      const valStart = contentEnd > 5 && lineBuf[5] === 0x20 ? 6 : 5;
      const partLen = contentEnd - valStart;
      frameBytes += partLen;
      if (frameBytes > maxBytes) throw new Error("Claude stream event exceeds its limit");
      data.push(lineBuf.subarray(valStart, contentEnd));
    }
  };

  const LF_BUF = Buffer.from("\n");
  const CR_BUF = Buffer.from("\r");
  const CRLF_BUF = Buffer.from("\r\n");

  const completeBufferedLine = endingBuf => {
    const joined = lineChunks.length === 0 ? Buffer.alloc(0)
      : lineChunks.length === 1 ? lineChunks[0] : Buffer.concat(lineChunks, lineBytes);
    lineChunks.length = 0;
    lineBytes = 0;
    pushBufferedLine(joined, endingBuf);
  };

  function consume(buf, chunkAscii) {
    if (!buf.length) return;
    let start = 0;
    if (!bareCR) {
      const tailCR = lineChunks.length > 0 && lineChunks[lineChunks.length - 1][lineChunks[lineChunks.length - 1].length - 1] === 0x0d;
      if (tailCR && buf[0] !== 0x0a) {
        bareCR = true;
        const last = lineChunks[lineChunks.length - 1];
        if (last.length === 1) lineChunks.pop();
        else lineChunks[lineChunks.length - 1] = last.subarray(0, -1);
        lineBytes--;
        completeBufferedLine(CR_BUF);
        if (stopped) return;
      }
    }
    if (!bareCR) {
      let nextCR = buf.indexOf(0x0d, start);
      // Fast contiguous zero-copy path: no carried line/frame state and no bare CR in chunk.
      if (lineChunks.length === 0 && wireChunks.length === 0) {
        let chunkHasBareCR = false;
        for (let cr = nextCR; cr >= 0; cr = buf.indexOf(0x0d, cr + 1)) {
          if (cr + 1 < buf.length && buf[cr + 1] !== 0x0a) { chunkHasBareCR = true; break; }
        }
        if (!chunkHasBareCR) {
          let frameStart = 0, validated = 0;
          let localWireBytes = 0, localFrameBytes = 0;
          let dataStart = -1, dataEnd = -1, dataParts = null;
          let pos = 0;
          while (pos < buf.length) {
            const nl = buf.indexOf(0x0a, pos);
            if (nl < 0) break;
            const lineLen = nl - pos;
            const contentEnd = lineLen > 0 && buf[nl - 1] === 0x0d ? nl - 1 : nl;
            const contentLen = contentEnd - pos;
            localWireBytes += lineLen + 1;
            if (localWireBytes > maxBytes) throw new Error("Claude stream event exceeds its limit");
            if (contentLen === 0) {
              if (!chunkAscii) {
                validateUtf8(buf.subarray(validated, nl + 1));
                validated = nl + 1;
              }
              const slice = buf.subarray(frameStart, nl + 1);
              emitContiguousFrame(slice, dataStart >= 0 ? dataStart - frameStart : -1, dataEnd >= 0 ? dataEnd - frameStart : -1, dataParts);
              frameStart = nl + 1;
              localWireBytes = 0;
              localFrameBytes = 0;
              dataStart = -1;
              dataEnd = -1;
              dataParts = null;
              if (stopped) return;
            } else if (buf[pos] === 0x7b /* { */) {
              if (!chunkAscii) {
                validateUtf8(buf.subarray(validated, nl + 1));
                validated = nl + 1;
              }
              checkBareJsonError(buf.toString("utf8", pos, contentEnd));
            } else if (hasDataPrefix(buf, pos, contentEnd)) {
              const valStart = pos + (contentLen > 5 && buf[pos + 5] === 0x20 ? 6 : 5);
              localFrameBytes += contentEnd - valStart;
              if (localFrameBytes > maxBytes) throw new Error("Claude stream event exceeds its limit");
              if (dataStart < 0 && dataParts === null) {
                dataStart = valStart;
                dataEnd = contentEnd;
              } else {
                if (dataParts === null) {
                  dataParts = [buf.toString("utf8", dataStart, dataEnd)];
                  dataStart = -1;
                }
                dataParts.push(buf.toString("utf8", valStart, contentEnd));
              }
            }
            pos = nl + 1;
          }
          if (!chunkAscii && validated < buf.length) {
            validateUtf8(buf.subarray(validated, buf.length));
          }
          if (frameStart < pos) {
            wireChunks.push(buf.subarray(frameStart, pos));
            wireBytes = localWireBytes;
            frameBytes = localFrameBytes;
            if (dataStart >= 0) data.push(buf.subarray(dataStart, dataEnd));
            else if (dataParts !== null) for (const part of dataParts) data.push(Buffer.from(part, "utf8"));
          }
          if (pos < buf.length) {
            const remLen = buf.length - pos;
            if (remLen > maxBytes || wireBytes + remLen > maxBytes) throw new Error("Claude stream line exceeds its limit");
            lineChunks.push(buf.subarray(pos));
            lineBytes = remLen;
          }
          return;
        }
      }

      while (start < buf.length) {
        const newline = buf.indexOf(0x0a, start);
        const end = newline < 0 ? buf.length : newline;
        if (nextCR >= 0 && nextCR < end - 1) { bareCR = true; break; }
        const partLen = end - start;
        if (lineChunks.length === 0 && newline >= 0) {
          if (partLen > maxBytes || wireBytes + partLen > maxBytes) throw new Error("Claude stream line exceeds its limit");
          if (!chunkAscii) validateUtf8(buf.subarray(start, newline + 1));
          pushBufferedLine(buf.subarray(start, end), LF_BUF);
          if (stopped) return;
          start = newline + 1;
          if (nextCR >= 0 && nextCR === end - 1) nextCR = buf.indexOf(0x0d, start);
          continue;
        }
        lineBytes += partLen;
        if (lineBytes > maxBytes || wireBytes + lineBytes > maxBytes) throw new Error("Claude stream line exceeds its limit");
        if (!chunkAscii) validateUtf8(buf.subarray(start, newline < 0 ? end : newline + 1));
        if (partLen) lineChunks.push(buf.subarray(start, end));
        if (newline < 0) break;
        completeBufferedLine(LF_BUF);
        if (stopped) return;
        start = newline + 1;
        if (nextCR >= 0 && nextCR === end - 1) nextCR = buf.indexOf(0x0d, start);
      }
      if (!bareCR) return;
    }

    if (optionalLF) {
      optionalLF = false;
      if (buf[start] === 0x0a) {
        if (!chunkAscii) validateUtf8(buf.subarray(start, start + 1));
        output.push(LF_BUF);
        start++;
      }
    }
    if (pendingCR && start < buf.length) {
      pendingCR = false;
      if (buf[start] === 0x0a) {
        if (!chunkAscii) validateUtf8(buf.subarray(start, start + 1));
        completeBufferedLine(CRLF_BUF);
        if (stopped) return;
        start++;
      } else {
        bareCR = true;
        completeBufferedLine(CR_BUF);
        if (stopped) return;
      }
    }
    while (start < buf.length) {
      const lf = buf.indexOf(0x0a, start), cr = buf.indexOf(0x0d, start);
      const end = lf < 0 ? (cr < 0 ? buf.length : cr) : cr < 0 ? lf : Math.min(lf, cr);
      const partLen = end - start;
      lineBytes += partLen;
      if (lineBytes > maxBytes || wireBytes + lineBytes > maxBytes) throw new Error("Claude stream line exceeds its limit");
      if (partLen) {
        if (!chunkAscii) validateUtf8(buf.subarray(start, end));
        lineChunks.push(buf.subarray(start, end));
      }
      if (end === buf.length) break;
      if (buf[end] === 0x0a) {
        if (!chunkAscii) validateUtf8(buf.subarray(end, end + 1));
        completeBufferedLine(LF_BUF);
        if (stopped) return;
        start = end + 1;
        continue;
      }
      if (end + 1 === buf.length) {
        if (!chunkAscii) validateUtf8(buf.subarray(end, end + 1));
        if (bareCR && lineBytes === 0) {
          completeBufferedLine(CR_BUF);
          if (stopped) return;
          optionalLF = true;
        } else {
          pendingCR = true;
        }
        break;
      }
      if (buf[end + 1] === 0x0a) {
        if (!chunkAscii) validateUtf8(buf.subarray(end, end + 2));
        completeBufferedLine(CRLF_BUF);
        if (stopped) return;
        start = end + 2;
      } else {
        if (!chunkAscii) validateUtf8(buf.subarray(end, end + 1));
        bareCR = true;
        completeBufferedLine(CR_BUF);
        if (stopped) return;
        start = end + 1;
      }
    }
  }

  return {
    write(chunk) {
      output = [];
      if (stopped || shouldStop?.()) {
        stopped = true;
        return output;
      }
      try {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        if (!buf.length) return output;
        const chunkAscii = !pendingUtf8 && isAscii(buf);
        consume(buf, chunkAscii);
        return output;
      } catch (error) {
        if (output.length && error && typeof error === "object") error.partialFrames = output;
        throw error;
      }
    },
    finish() {
      output = [];
      if (stopped || shouldStop?.()) {
        stopped = true;
        return output;
      }
      try {
        if (pendingUtf8) {
          pendingUtf8 = false;
          decoder.decode();
        }
        if (pendingCR) { pendingCR = false; completeBufferedLine(CR_BUF); if (stopped) return output; }
        if (!bareCR && lineChunks.length > 0 && lineChunks[lineChunks.length - 1][lineChunks[lineChunks.length - 1].length - 1] === 0x0d) {
          const last = lineChunks[lineChunks.length - 1];
          if (last.length === 1) lineChunks.pop();
          else lineChunks[lineChunks.length - 1] = last.subarray(0, -1);
          lineBytes--;
          completeBufferedLine(CR_BUF);
          if (stopped) return output;
        }
        if (lineChunks.length) { completeBufferedLine(null); if (stopped) return output; }
        if (wireChunks.length) {
          const tail = Buffer.from("\n\n");
          wireChunks.push(tail);
          wireBytes += 2;
        }
        flushBufferedFrame();
        return output;
      } catch (error) {
        if (output.length && error && typeof error === "object") error.partialFrames = output;
        throw error;
      }
    },
  };
}

// Only schema-recovery responses need this extra frame pass. Keep the ordinary
// Messages parser unchanged so normal streams do not pay for tool validation.
export function createGuardedMessagesObserver(onEvent, maxBytes, clientModel, guard, restore, options = null) {
  const shouldStop = typeof options?.shouldStop === "function" ? options.shouldStop : null;
  let stopped = false;
  const pending = [], observer = createMessagesObserver(
    event => pending.push(event),
    maxBytes,
    clientModel,
    shouldStop ? {
      shouldStop: () => {
        if (stopped || shouldStop()) return true;
        const last = pending.at(-1);
        return last?.type === "message_stop" || last?.type === "error";
      },
    } : null,
  );
  const filter = (frames, { allowTrailingBareError = false } = {}) => {
    const output = [];
    try {
      for (const chunk of frames) {
        const parts = chunk.toString("utf8").split(/\r\n|\r|\n/).filter(line => line.startsWith("data:"))
          .map(line => line.slice(5).replace(/^ /, ""));
        if (parts.length && !pending.length) throw new Error("Missing Claude stream event");
        const event = parts.length ? pending.shift() : undefined;
        for (const result of guard.frame(event, chunk, parts.join("\n"), restore)) {
          if (result.event !== undefined) onEvent(result.event);
          output.push(result.chunk);
          if (shouldStop?.()) {
            stopped = true;
            pending.length = 0;
            return output;
          }
        }
      }
      if (pending.length && !(allowTrailingBareError && pending.length === 1 && pending[0]?.type === "error")) {
        throw new Error("Missing Claude stream frame");
      }
      return output;
    } catch (error) {
      if (output.length && error && typeof error === "object") error.partialFrames = output;
      throw error;
    }
  };
  const run = (method, chunk) => {
    if (stopped || shouldStop?.()) {
      stopped = true;
      return [];
    }
    let raw;
    try {
      raw = method === "write" ? observer.write(chunk) : observer.finish();
    } catch (error) {
      if (Array.isArray(error?.partialFrames) && error.partialFrames.length) {
        try {
          error.partialFrames = filter(error.partialFrames, { allowTrailingBareError: Boolean(error?.bareJsonError) });
        } catch (filterError) {
          for (const event of pending.splice(0)) if (event?.type === "error") onEvent(event);
          throw filterError;
        }
      }
      for (const event of pending.splice(0)) if (event?.type === "error") onEvent(event);
      throw error;
    }
    try { return filter(raw); }
    catch (error) {
      for (const event of pending.splice(0)) if (event?.type === "error") onEvent(event);
      throw error;
    }
  };
  return { write: chunk => run("write", chunk), finish: () => run("finish") };
}
