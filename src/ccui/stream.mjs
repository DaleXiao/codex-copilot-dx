const header = /^```ccui ([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\r?$/;
const legacyHeader = /^```ccui[ \t]*\r?$/;
const fence = /^(?: {0,3})(`{3,}|~{3,})/;
const maxMarker = 80;
const maxRecord = 2048;

function createReader(claim, publish) {
  let atStart = true;
  let prefix = "";
  let ordinaryFence = null;
  let candidate = "";
  let job = null;
  let record = "";
  let oversized = false;

  function parse(line) {
    try {
      const value = JSON.parse(line);
      return value && typeof value === "object" && !Array.isArray(value) ? value : null;
    } catch { return null; }
  }

  function finishRecord() {
    if (!oversized) {
      if (record.trimEnd() === "```") job = null;
      else if (publish) {
        const value = parse(record);
        if (value && (value.job === undefined || value.job === job)) publish(job, value);
      }
    }
    record = "";
    oversized = false;
  }

  return {
    push(text, final = false) {
      let output = "";
      for (let offset = 0; offset < text.length;) {
        const next = text.indexOf("\n", offset);
        const end = next < 0 ? text.length : next;
        const part = text.slice(offset, end);
        const lineEnded = next >= 0;
        const complete = lineEnded || final;
        offset = lineEnded ? end + 1 : end;
        if (candidate) {
          record += part;
          if (!complete && record.length <= maxRecord) continue;
          const value = complete && record.length <= maxRecord ? parse(record) : null;
          if (value?.job && claim(value.job)) {
            job = value.job;
            publish?.(job, value);
          } else {
            output += candidate + record + (lineEnded ? "\n" : "");
            ordinaryFence = record.trimEnd() === "```" ? null : "```";
          }
          candidate = "";
          record = "";
          atStart = lineEnded;
          continue;
        }
        if (job) {
          if (!oversized && record.length + part.length <= maxRecord) record += part;
          else { record = "";oversized = true; }
          if (complete) finishRecord();
          atStart = lineEnded;
          continue;
        }
        if (!atStart) {
          output += part + (lineEnded ? "\n" : "");
          atStart = lineEnded;
          continue;
        }
        const line = prefix + part;
        const trimmed = line.trimStart();
        if (!complete && line.length <= maxMarker
          && (trimmed === "" ? line.length <= 3 : /^[`~]/.test(trimmed) && line.length - trimmed.length <= 3)) {
          prefix = line;
          continue;
        }
        prefix = "";
        atStart = lineEnded;
        const token = !ordinaryFence && complete ? header.exec(line)?.[1] : null;
        if (token && claim(token)) {
          job = token;
          continue;
        }
        if (!ordinaryFence && lineEnded && legacyHeader.test(line)) {
          candidate = line + "\n";
          continue;
        }
        const marker = fence.exec(line)?.[1];
        if (!ordinaryFence) ordinaryFence = marker ?? null;
        else if (complete && marker?.startsWith(ordinaryFence)
          && line.trim().length === marker.length) ordinaryFence = null;
        output += line + (lineEnded ? "\n" : "");
      }
      if (final) {
        if (job && (record || oversized)) finishRecord();
        output += candidate + (candidate ? record : prefix);
        candidate = "";
        record = "";
        prefix = "";
      }
      return output;
    },
  };
}

export function createCcuiProjection({ claim, patch, finish }) {
  const readers = new Map();
  let sawDelta = false;
  const snapshot = (value, publish) => {
    if (typeof value !== "string" || !value.includes("```ccui")) return value;
    return createReader(claim, publish ? patch : undefined).push(value, true);
  };
  const field = (object, key, publish) => {
    const text = snapshot(object[key], publish);
    return text === object[key] ? object : { ...object, [key]: text };
  };
  const item = (entry, publish) => {
    if (entry?.type !== "message" || entry.role !== "assistant" || !Array.isArray(entry.content)) return entry;
    const content = entry.content.map(part => part?.type === "output_text" ? field(part, "text", publish) : part);
    return content.some((part, i) => part !== entry.content[i]) ? { ...entry, content } : entry;
  };
  const response = (value, publish = false) => {
    if (!Array.isArray(value?.output)) return value;
    const output = value.output.map(entry => item(entry, publish));
    const envelope = field(value, "output_text", false);
    return output.some((entry, i) => entry !== value.output[i]) ? { ...envelope, output } : envelope;
  };
  return {
    response,
    finish,
    event(type, original) {
      const key = `${original.output_index ?? original.item_id ?? 0}:${original.content_index ?? 0}`;
      if (type === "response.output_text.delta" && typeof original.delta === "string") {
        sawDelta = true;
        let reader = readers.get(key);
        if (!reader) { reader = createReader(claim, patch);readers.set(key, reader); }
        const delta = reader.push(original.delta);
        return delta === original.delta ? original : { ...original, delta };
      }
      if (type === "response.output_text.done") {
        readers.get(key)?.push("", true);
        readers.delete(key);
        return field(original, "text");
      }
      if (original.part?.type === "output_text") {
        const part = field(original.part, "text");
        return part === original.part ? original : { ...original, part };
      }
      if (original.item?.type === "message") {
        const next = item(original.item);
        return next === original.item ? original : { ...original, item: next };
      }
      if (original.response) {
        const terminal = type === "response.completed" || type === "response.incomplete";
        const next = response(original.response, terminal && !sawDelta);
        return next === original.response ? original : { ...original, response: next };
      }
      return original;
    },
  };
}
