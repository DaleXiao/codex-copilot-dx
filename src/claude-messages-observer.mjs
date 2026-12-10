// Bounded SSE frame observer for Anthropic Messages streams.
// Alias clients rewrite only message_start.model; other frames retain their wire text.

export function createMessagesObserver(onEvent, maxBytes = 8 * 1024 * 1024, clientModel = null) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let fragments = [], lineBytes = 0, data = [], frameBytes = 0, wire = [], wireBytes = 0, output = [];
  let pendingCR = false, bareCR = false, optionalLF = false;
  const frame = () => {
    let value;
    if (data.length) {
      const payload = data.length === 1 ? data[0] : data.join("\n");
      try { value = JSON.parse(payload); } catch { throw new Error("Invalid Claude stream event"); }
      onEvent(value);
    }
    if (wire.length) {
      if (clientModel && value?.type === "message_start" && value.message && typeof value.message === "object" && !Array.isArray(value.message)) {
        const replacement = JSON.stringify({ ...value, message: { ...value.message, model: clientModel } });
        let replaced = false;
        wire = wire.map(entry => {
          if (!entry.startsWith("data:")) return entry;
          if (replaced) return "";
          replaced = true;
          return `data: ${replacement}${entry.endsWith("\r\n") ? "\r\n" : entry.endsWith("\n") ? "\n" : entry.endsWith("\r") ? "\r" : ""}`;
        });
      }
      output.push(Buffer.from(wire.length === 1 ? wire[0] : wire.join("")));
      wire.length = 0;
      wireBytes = 0;
    }
    data.length = 0;
    frameBytes = 0;
  };
  const line = (value, newline = true, bytes) => {
    const rawBytes = bytes ?? Buffer.byteLength(value);
    wireBytes += rawBytes + (newline ? 1 : 0);
    if (wireBytes > maxBytes) throw new Error("Claude stream event exceeds its limit");
    wire.push(newline ? value + "\n" : value);
    let strippedBytes = rawBytes;
    if (value.endsWith("\r")) {
      value = value.slice(0, -1);
      strippedBytes -= 1;
    }
    if (!value) frame();
    else if (value.charCodeAt(0) === 123 /* { */) {
      let error; try { error = JSON.parse(value); } catch {}
      if (error?.type === "error" || error?.error && typeof error.error === "object") {
        onEvent({ ...error, type: "error" });
        throw new Error("Upstream returned a JSON error outside an SSE data frame");
      }
    } else if (value.startsWith("data:")) {
      const stripOffset = value.length > 5 && value.charCodeAt(5) === 32 ? 6 : 5;
      const part = value.slice(stripOffset);
      frameBytes += strippedBytes - stripOffset;
      if (frameBytes > maxBytes) throw new Error("Claude stream event exceeds its limit");
      data.push(part);
    }
  };
  const completeLine = ending => {
    const joined = fragments.length === 1 ? fragments[0] : fragments.join("");
    const hasCR = ending.startsWith("\r");
    line(hasCR ? joined + "\r" : joined, ending.endsWith("\n"), lineBytes + (hasCR ? 1 : 0));
    fragments.length = 0;
    lineBytes = 0;
  };
  function consume(text) {
    let start = 0;
    if (!bareCR && text.length) {
      const tailCR = fragments.length > 0 && fragments[fragments.length - 1].endsWith("\r");
      if (tailCR && text.charCodeAt(0) !== 10) {
        bareCR = true;
        fragments[fragments.length - 1] = fragments[fragments.length - 1].slice(0, -1);
        lineBytes--;
        completeLine("\r");
      }
    }
    if (!bareCR) {
      let nextCR = text.indexOf("\r", start);
      while (start < text.length) {
        const newline = text.indexOf("\n", start);
        const end = newline < 0 ? text.length : newline;
        const part = text.slice(start, end);
        if (nextCR >= 0 && nextCR < end - 1) { bareCR = true; break; }
        const partBytes = Buffer.byteLength(part);
        if (fragments.length === 0 && newline >= 0) {
          if (partBytes > maxBytes || wireBytes + partBytes > maxBytes) throw new Error("Claude stream line exceeds its limit");
          line(part, true, partBytes);
          start = newline + 1;
          if (nextCR >= 0 && nextCR === end - 1) nextCR = text.indexOf("\r", start);
          continue;
        }
        lineBytes += partBytes;
        if (lineBytes > maxBytes || wireBytes + lineBytes > maxBytes) throw new Error("Claude stream line exceeds its limit");
        fragments.push(part);
        if (newline < 0) break;
        line(fragments.length === 1 ? fragments[0] : fragments.join(""), true, lineBytes);
        fragments.length = 0;
        lineBytes = 0;
        start = newline + 1;
        if (nextCR >= 0 && nextCR === end - 1) nextCR = text.indexOf("\r", start);
      }
      if (!bareCR) return;
    }
    if (optionalLF) {
      optionalLF = false;
      if (text.startsWith("\n")) { output.push(Buffer.from("\n")); start = 1; }
    }
    if (pendingCR && start < text.length) {
      pendingCR = false;
      if (text.charCodeAt(start) === 10) { completeLine("\r\n"); start++; }
      else { bareCR = true; completeLine("\r"); }
    }
    while (start < text.length) {
      const lf = text.indexOf("\n", start), cr = text.indexOf("\r", start);
      const end = lf < 0 ? (cr < 0 ? text.length : cr) : cr < 0 ? lf : Math.min(lf, cr);
      const part = text.slice(start, end);
      lineBytes += Buffer.byteLength(part);
      if (lineBytes > maxBytes || wireBytes + lineBytes > maxBytes) throw new Error("Claude stream line exceeds its limit");
      fragments.push(part);
      if (end === text.length) break;
      if (text.charCodeAt(end) === 10) { completeLine("\n"); start = end + 1; continue; }
      if (end + 1 === text.length) {
        if (bareCR && lineBytes === 0) { completeLine("\r"); optionalLF = true; }
        else pendingCR = true;
        break;
      }
      if (text.charCodeAt(end + 1) === 10) { completeLine("\r\n"); start = end + 2; }
      else { bareCR = true; completeLine("\r"); start = end + 1; }
    }
  }
  return {
    write(chunk) { output = []; consume(decoder.decode(chunk, { stream: true })); return output; },
    finish() {
      output = [];
      consume(decoder.decode());
      if (pendingCR) { pendingCR = false; completeLine("\r"); }
      if (!bareCR && fragments.length > 0 && fragments[fragments.length - 1].endsWith("\r")) {
        fragments[fragments.length - 1] = fragments[fragments.length - 1].slice(0, -1);
        lineBytes--;
        completeLine("\r");
      }
      if (fragments.length) completeLine("");
      if (wire.length) wire.push("\n\n");
      frame();
      return output;
    },
  };
}

// Only schema-recovery responses need this extra frame pass. Keep the ordinary
// Messages parser unchanged so normal streams do not pay for tool validation.
export function createGuardedMessagesObserver(onEvent, maxBytes, clientModel, guard, restore) {
  const pending = [], observer = createMessagesObserver(event => pending.push(event), maxBytes, clientModel);
  const filter = frames => {
    const output = [];
    for (const chunk of frames) {
      const parts = chunk.toString("utf8").split(/\r\n|\r|\n/).filter(line => line.startsWith("data:"))
        .map(line => line.slice(5).replace(/^ /, ""));
      if (parts.length && !pending.length) throw new Error("Missing Claude stream event");
      const event = parts.length ? pending.shift() : undefined;
      for (const result of guard.frame(event, chunk, parts.join("\n"), restore)) {
        if (result.event !== undefined) onEvent(result.event);
        output.push(result.chunk);
      }
    }
    if (pending.length) throw new Error("Missing Claude stream frame");
    return output;
  };
  const run = (method, chunk) => {
    try { return filter(method === "write" ? observer.write(chunk) : observer.finish()); }
    catch (error) {
      for (const event of pending.splice(0)) if (event?.type === "error") onEvent(event);
      throw error;
    }
  };
  return { write: chunk => run("write", chunk), finish: () => run("finish") };
}
