// Single source of truth for CCUI v2 components, primitives, and model prompt signatures.
// High-level JSX components compile into 14 atomic host primitives + declarative composites.

export const CCUI_PRIMITIVES = Object.freeze([
  "box", "text", "divider", "field", "button", "disclosure", "switcher",
  "metric", "chart", "table", "diagram", "markdown", "code", "media",
]);

export const CCUI_CHART_KINDS = Object.freeze([
  "line", "area", "bar", "stackedBar", "horizontalBar", "pie", "donut", "scatter", "radar", "heatmap", "gauge",
]);

// High-level component registry: maps each public JSX tag to its layer ("primitive" | "composite")
// so server validation, .d.ts prompt generation, and client runtime never drift.
export const CCUI_COMPONENTS = Object.freeze({
  // Layout (10)
  Stack: "composite", Row: "composite", Grid: "composite", Card: "composite", Section: "composite",
  SplitPane: "composite", ScrollArea: "composite", Center: "composite", Spacer: "composite", Divider: "primitive",
  // Typography & Feedback (10)
  Heading: "composite", Text: "primitive", Badge: "composite", Tag: "composite", Kbd: "composite",
  Callout: "composite", Alert: "composite", EmptyState: "composite", KeyValue: "composite", Markdown: "primitive",
  // Form Controls (16)
  Slider: "composite", RangeSlider: "composite", Input: "composite", NumberInput: "composite",
  Textarea: "composite", Checkbox: "composite", Switch: "composite", Select: "composite",
  RadioGroup: "composite", SegmentedControl: "composite", DatePicker: "composite", TimePicker: "composite",
  ColorPicker: "composite", Combobox: "composite", MultiSelect: "composite", TagInput: "composite",
  // Actions (5)
  Button: "primitive", IconButton: "composite", CopyButton: "composite", ToggleButton: "composite", ConfirmBar: "composite",
  // Navigation & Overlays (10)
  Tabs: "composite", TabPanel: "composite", Accordion: "composite", Collapsible: "composite",
  Stepper: "composite", Carousel: "composite", Modal: "composite", Drawer: "composite",
  Popover: "composite", Tooltip: "composite",
  // Data Viz, Developer & Media (16)
  Metric: "primitive", StatCard: "composite", Progress: "composite", RingProgress: "composite",
  Sparkline: "composite", Chart: "primitive", DataTable: "primitive", ComparisonMatrix: "composite",
  Diagram: "primitive", CodeBlock: "composite", DiffViewer: "composite", TreeView: "composite",
  Timeline: "composite", EditableList: "composite", Image: "composite", HtmlSandbox: "composite",
});

export const CCUI_COMPONENT_NAMES = Object.freeze(Object.keys(CCUI_COMPONENTS));
const COMPONENT_SET = new Set(CCUI_COMPONENT_NAMES);

export function isCcuiComponent(name) {
  return typeof name === "string" && COMPONENT_SET.has(name);
}

// Compact .d.ts-style reference returned by open_panel. Gives frontier models exact
// prop names in ~500 tokens without wasting schema space.
export function ccuiJsxPromptGuide({ allowHtmlSandbox = false } = {}) {
  const lines = [
    "JSX interactive mode (recommended for rich or linked UIs): open a multi-line fence:",
    "```ccui-jsx <job>",
    "Hooks: useValue(key, init) -> [val, setVal] (shared panel state), useState(init), useMemo(fn, deps), useInterval(fn, ms>=100).",
    "Host actions (only inside onClick): actions.share() | actions.message(text).",
    "Layout: <Stack|Row|Grid columns={2} gap={12}> <Card title subtitle> <Section title> <SplitPane> <ScrollArea maxHeight={260}> <Center> <Spacer size={8}/> <Divider label/>",
    "Text: <Heading level={1..3}> <Text tone='muted|good|warn|bad|info'> <Badge|Tag tone> <Kbd> <Callout|Alert title tone> <EmptyState title description/> <KeyValue items={[{label,value}]}/> <Markdown text={...}/>",
    "Controls: <Slider label min max step unit value onChange/> <RangeSlider label min max step value={[a,b]} onChange/> <Input|NumberInput|Textarea|DatePicker|TimePicker|ColorPicker label value onChange/> <Checkbox|Switch label checked onChange/> <Select|RadioGroup|SegmentedControl|Combobox label options={[{label,value}]} value onChange/> <MultiSelect|TagInput label options value={[]} onChange/>",
    "Actions: <Button|IconButton|ToggleButton label variant='primary|secondary|ghost|danger' onClick/> <CopyButton label text/> <ConfirmBar message confirmLabel onConfirm onCancel/>",
    "Nav/Overlays: <Tabs value onChange items={[{value,label}]}><TabPanel value='...'>...</TabPanel></Tabs> <Accordion|Collapsible title defaultOpen> <Stepper steps active onChange/> <Carousel items/> <Modal|Drawer|Popover|Tooltip triggerLabel title>",
    "Data/Dev: <Metric|StatCard label value delta unit tone/> <Progress|RingProgress label value max tone/> <Sparkline values={[]}/> <Chart kind='line|area|bar|stackedBar|horizontalBar|pie|donut|scatter|radar|heatmap|gauge' label labels series={[{label,values}]} data={[{label,value}]} height unit onSelect/> <DataTable label columns={[{key,label,format?}]} rows searchable sortable pageSize onSelect/> <ComparisonMatrix columns rows/> <Diagram label direction='LR|TB' nodes={[{id,label,group?,tone?}]} edges={[{from,to,label?,dashed?}]} onSelect/> <CodeBlock code language title/> <DiffViewer before after title/> <TreeView data/> <Timeline items={[{title,time,detail,tone}]}/> <EditableList items onChange placeholder/>",
    "Media: <Image asset={savedPathFromImagegen} alt/> (reuse native ccdx_images.imagegen savedPath; do not invent base64).",
    ...(allowHtmlSandbox ? ["Fallback escape hatch (only when native Visualize is unavailable and primitives cannot draw Canvas/3D/custom SVG): <HtmlSandbox html={...} height={320}/>."] : []),
    "Keep code concise and pure; close fence with ``` on its own line. Partial JSX streams render progressively.",
  ];
  return lines.join("\n");
}
