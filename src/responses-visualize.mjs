const VISUALIZE_RULE = "当用户要反复改数值重算、逐项勾选记录，或切换不同方案查看结果时，如果本会话可用 Visualize，就默认直接交付可操作的内联控件；单一事实和一次性解释用文字回答。";
const VISUALIZE_ENTRY = /^[ \t]*-[ \t]+visualize[ \t]*:/im;
const VISUALIZE_SKILL_PATH = /[\\/]visualize[\\/]SKILL\.md\b/i;

function developerText(item) {
  if (item?.role !== "developer" || (item.type && item.type !== "message")) return "";
  if (typeof item.content === "string") return item.content;
  return Array.isArray(item.content)
    ? item.content.filter(part => part?.type === "input_text" && typeof part.text === "string")
      .map(part => part.text).join("\n")
    : "";
}

export function withCodexVisualizeRule(body) {
  if (!Array.isArray(body.input) || body.tool_choice === "none"
    || (body.text?.format && body.text.format.type !== "text")) return body;

  const index = body.input.findLastIndex(item => {
    const text = developerText(item);
    return VISUALIZE_ENTRY.test(text) && VISUALIZE_SKILL_PATH.test(text);
  });
  if (index < 0 || body.input.some(item => developerText(item).includes(VISUALIZE_RULE))) return body;

  const input = body.input.slice();
  const item = input[index];
  // Keep the injected guidance out of stored history and retain the original input indexes.
  const content = typeof item.content === "string" ? item.content + "\n\n" + VISUALIZE_RULE
    : [...item.content, { type: "input_text", text: VISUALIZE_RULE }];
  input[index] = { ...item, content };
  return { ...body, input };
}
