const count = value => Number.isFinite(value) && value >= 0 ? value : undefined;
const compact = value => Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined));

export function normalizeResponsesUsage(raw) {
  if (!raw || typeof raw !== "object") return undefined;
  const usage = compact({
    input_tokens: count(raw.input_tokens),
    cached_input_tokens: count(raw.cached_input_tokens ?? raw.input_tokens_details?.cached_tokens),
    cache_write_input_tokens: count(raw.cache_write_input_tokens),
    output_tokens: count(raw.output_tokens),
    reasoning_output_tokens: count(raw.reasoning_output_tokens ?? raw.output_tokens_details?.reasoning_tokens),
    total_tokens: count(raw.total_tokens),
  });
  if (usage.total_tokens === undefined && usage.input_tokens !== undefined && usage.output_tokens !== undefined) {
    usage.total_tokens = usage.input_tokens + usage.output_tokens;
  }
  return Object.keys(usage).length ? usage : undefined;
}

export function isZeroTotalChatUsage(raw) {
  if (!raw || typeof raw !== "object") return false;
  const prompt = count(raw.prompt_tokens);
  const completion = count(raw.completion_tokens);
  const total = count(raw.total_tokens);
  return prompt === 0 && completion === 0 && (total === 0 || total === undefined);
}

export function normalizeChatUsage(raw, { cacheIncluded = false } = {}) {
  if (!raw || typeof raw !== "object") return undefined;
  const prompt = count(raw.prompt_tokens), output = count(raw.completion_tokens);
  const cached = count(raw.prompt_tokens_details?.cached_tokens ?? raw.cached_input_tokens);
  const total = count(raw.total_tokens);
  // Some relays exclude cache reads from prompt_tokens. Only change the
  // measurement when the reported total accounts for those exact tokens.
  const exclusive = !cacheIncluded && cached > 0 && prompt !== undefined && output !== undefined && total === prompt + cached + output;
  const reasoning = count(raw.completion_tokens_details?.reasoning_tokens ?? raw.reasoning_tokens);
  return normalizeResponsesUsage({
    input_tokens: exclusive ? prompt + cached : prompt,
    cached_input_tokens: cached, output_tokens: output, total_tokens: total,
    reasoning_output_tokens: output === undefined || reasoning <= output ? reasoning : undefined,
  });
}

export function normalizeMessagesUsage(raw) {
  if (!raw || typeof raw !== "object") return null;
  const uncached = count(raw.input_tokens), read = count(raw.cache_read_input_tokens);
  const written = count(raw.cache_creation_input_tokens), output = count(raw.output_tokens);
  const input = uncached === undefined ? undefined : uncached + (read || 0) + (written || 0);
  if (input === undefined && output === undefined) return null;
  return {
    usage: normalizeResponsesUsage({ input_tokens: input, output_tokens: output, cached_input_tokens: read,
      cache_write_input_tokens: written, reasoning_output_tokens: raw.output_tokens_details?.thinking_tokens }),
    anthropic_usage: compact({ input_tokens: uncached, cache_read_input_tokens: read,
      cache_creation_input_tokens: written, output_tokens: output }),
  };
}

export function chatUsageForResponses(raw) {
  const usage = normalizeChatUsage(raw);
  if (!usage) return undefined;
  const { cached_input_tokens, reasoning_output_tokens, ...counts } = usage;
  return { ...counts,
    ...(cached_input_tokens === undefined ? {} : { input_tokens_details: { cached_tokens: cached_input_tokens } }),
    ...(reasoning_output_tokens === undefined ? {} : { output_tokens_details: { reasoning_tokens: reasoning_output_tokens } }),
  };
}
