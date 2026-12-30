const VISUALIZE_RULE = "当用户要反复改数值重算、逐项勾选记录，或切换不同方案查看结果时，如果本会话可用 Visualize，就默认直接交付可操作的内联控件；单一事实和一次性解释用文字回答。";
const VISUALIZE_CCUI_ROUTE_RULE = "本会话同时可用 CCUI（open_panel + ccui-jsx）与原生 Visualize，按场景智能路由且单次回复只选其一、切勿重复输出：交互式计算器/表单/筛选对比表/11类常规数据图表/结构流程图/流式进度与状态回传优先用 CCUI；自由物理动画/Canvas/WebGL/3D/地图/定制SVG插画或UI原型优先用原生 Visualize；需要配图时直接调用本会话已有的生图工具生成后展示，单一事实仍用纯文字回答。";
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

function hasCcuiOpenPanelTool(tools) {
  if (!Array.isArray(tools)) return false;
  return tools.some(tool => {
    const name = typeof tool?.name === "string" ? tool.name : typeof tool?.function?.name === "string" ? tool.function.name : "";
    return name === "open_panel" || /(?:^|[_./:-])ccui(?:[_./:-]|$).*open_panel/i.test(name) || /open_panel$/i.test(name) && /ccui/i.test(name);
  });
}

export function withCodexVisualizeRule(body, { ccuiEnabled = false } = {}) {
  if (!Array.isArray(body.input) || body.tool_choice === "none"
    || (body.text?.format && body.text.format.type !== "text")) return body;

  const index = body.input.findLastIndex(item => {
    const text = developerText(item);
    return VISUALIZE_ENTRY.test(text) && VISUALIZE_SKILL_PATH.test(text);
  });
  if (index < 0) return body;

  const rule = ccuiEnabled && hasCcuiOpenPanelTool(body.tools) ? VISUALIZE_CCUI_ROUTE_RULE : VISUALIZE_RULE;
  if (body.input.some(item => {
    const text = developerText(item);
    return text.includes(VISUALIZE_RULE) || text.includes(VISUALIZE_CCUI_ROUTE_RULE);
  })) return body;

  const input = body.input.slice();
  const item = input[index];
  // Keep the injected guidance out of stored history and retain the original input indexes.
  const content = typeof item.content === "string" ? item.content + "\n\n" + rule
    : [...item.content, { type: "input_text", text: rule }];
  input[index] = { ...item, content };
  return { ...body, input };
}
