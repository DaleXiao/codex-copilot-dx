// Streaming JSX + local JS compiler -> zero-eval validated Program IR.
// Supports OpenAI Intelligent UI semantics: multi-line streaming, implicit JSX tag closing,
// static security denylist, and bounded AST sizes with zero external dependencies.

import { isCcuiComponent } from "./catalog.mjs";

export const CCUI_JSX_MAX_BYTES = 48 * 1024;
export const CCUI_JSX_MAX_AST_NODES = 2400;
const MAX_DEPTH = 48;

const FORBIDDEN_IDS = new Set([
  "window", "document", "globalThis", "self", "parent", "top", "frames",
  "Function", "eval", "import", "require", "process", "module", "exports",
  "fetch", "XMLHttpRequest", "WebSocket", "EventSource", "Worker", "SharedWorker",
  "postMessage", "localStorage", "sessionStorage", "indexedDB", "caches",
  "navigator", "location", "cookie", "Reflect", "Proxy", "WebAssembly",
  "__proto__", "prototype", "constructor", "importScripts", "alert", "confirm", "prompt",
]);

const FORBIDDEN_PROPS = new Set(["__proto__", "prototype", "constructor", "__defineGetter__", "__defineSetter__", "__lookupGetter__", "__lookupSetter__"]);
const HOOKS = new Set(["useValue", "useState", "useMemo", "useInterval"]);
const KEYWORDS = new Set(["const", "let", "var", "function", "return", "if", "else", "for", "of", "in", "while", "true", "false", "null", "undefined", "typeof", "new", "break", "continue"]);
const CONTROL_IDENTITY_TAGS = new Set([
  "Slider", "RangeSlider", "Input", "NumberInput", "Textarea", "Checkbox", "Switch",
  "Select", "RadioGroup", "SegmentedControl", "DatePicker", "TimePicker", "ColorPicker",
  "Combobox", "MultiSelect", "TagInput", "Button", "IconButton", "CopyButton",
  "ToggleButton", "EditableList",
]);

function readStaticNumber(expr) {
  if (!expr || typeof expr !== "object") return undefined;
  if (expr.k === "lit" && typeof expr.v === "number" && Number.isFinite(expr.v)) return expr.v;
  if (expr.k === "un" && (expr.op === "-" || expr.op === "+") && expr.arg?.k === "lit" && typeof expr.arg.v === "number" && Number.isFinite(expr.arg.v)) {
    return expr.op === "-" ? -expr.arg.v : expr.arg.v;
  }
  return undefined;
}

// --- Streaming pre-processor: strips incomplete trailing JSX/JS & closes open JSX tags ---

export function closeStreamingJsx(source, { final = false } = {}) {
  const input = String(source || "").replace(/\r\n?/g, "\n");
  if (final) return { code: input, streaming: false };
  // First try raw source as-is if already balanced; otherwise locate the latest safe cut point
  // and close open JSX tags + unclosed parens/braces so partial answers render immediately.
  const scan = scanJsxStructure(input);
  if (!scan.incomplete && !scan.tagStack.length && !scan.openParens && !scan.openBraces) {
    return { code: input, streaming: false };
  }
  let code = input.slice(0, scan.safeCut);
  // Strip dangling comma/operator/colon at cut boundary without touching valid JSX `>` / `/>` endings
  if (!code.trimEnd().endsWith(">")) {
    code = code.replace(/[\s,.;:?+\-*%&|^!=]+$/, "");
  }
  const rescan = scanJsxStructure(code);
  let suffix = "";
  for (let i = rescan.tagStack.length - 1; i >= 0; i--) {
    const tag = rescan.tagStack[i];
    suffix += tag === "" ? "</>" : `</${tag}>`;
  }
  // Close remaining open parens/braces in reverse open order
  for (let i = rescan.delims.length - 1; i >= 0; i--) {
    suffix += rescan.delims[i] === "(" ? ")" : rescan.delims[i] === "[" ? "]" : "}";
  }
  return { code: code + suffix, streaming: true };
}

function scanJsxStructure(src) {
  const tagStack = [];
  const delims = [];
  let i = 0, safeCut = 0, incomplete = false;
  const n = src.length;
  const isIdStart = ch => /[A-Za-z_$]/.test(ch);
  const isId = ch => /[A-Za-z0-9_$.]/.test(ch);

  while (i < n) {
    const ch = src[i];
    // Comments
    if (ch === "/" && src[i + 1] === "/") {
      const nl = src.indexOf("\n", i + 2);
      if (nl < 0) { incomplete = true; break; }
      i = nl + 1; safeCut = i; continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      if (end < 0) { incomplete = true; break; }
      i = end + 2; safeCut = i; continue;
    }
    // Strings
    if (ch === '"' || ch === "'" || ch === "`") {
      const q = ch; i++;
      let closed = false;
      while (i < n) {
        if (src[i] === "\\") { i += 2; continue; }
        if (q === "`" && src[i] === "$" && src[i + 1] === "{") {
          delims.push("{"); i += 2; closed = true; break;
        }
        if (src[i] === q) { i++; closed = true; break; }
        i++;
      }
      if (!closed) { incomplete = true; break; }
      safeCut = i; continue;
    }
    // Potential JSX tag: `<Component`, `<>`, `</Component>`, `</>`
    if (ch === "<") {
      const next = src[i + 1];
      if (next === ">") {
        tagStack.push(""); i += 2; safeCut = i; continue;
      }
      if (next === "/" && src[i + 2] === ">") {
        if (tagStack.length && tagStack.at(-1) === "") tagStack.pop();
        i += 3; safeCut = i; continue;
      }
      if (next === "/" && isIdStart(src[i + 2] || "")) {
        let j = i + 2;
        while (j < n && isId(src[j])) j++;
        while (j < n && /\s/.test(src[j])) j++;
        if (src[j] !== ">") { incomplete = true; break; }
        const name = src.slice(i + 2, j).trim();
        if (tagStack.length && tagStack.at(-1) === name) tagStack.pop();
        i = j + 1; safeCut = i; continue;
      }
      if (isIdStart(next || "") && isCcuiComponent(readWord(src, i + 1))) {
        let j = i + 1;
        while (j < n && isId(src[j])) j++;
        const name = src.slice(i + 1, j);
        // Scan attributes until `>` or `/>`
        let exprDepth = 0, closedTag = false, selfClose = false;
        while (j < n) {
          const c = src[j];
          if (c === '"' || c === "'" || c === "`") {
            const q = c; j++;
            while (j < n && src[j] !== q) { if (src[j] === "\\") j++; j++; }
            if (j >= n) break;
            j++; continue;
          }
          if (c === "{") { exprDepth++; j++; continue; }
          if (c === "}") { exprDepth = Math.max(0, exprDepth - 1); j++; continue; }
          if (exprDepth === 0 && c === "/" && src[j + 1] === ">") { selfClose = true; closedTag = true; j += 2; break; }
          if (exprDepth === 0 && c === ">") { closedTag = true; j++; break; }
          j++;
        }
        if (!closedTag) { incomplete = true; break; }
        if (!selfClose) tagStack.push(name);
        i = j; safeCut = i; continue;
      }
    }
    if (ch === "(" || ch === "[" || ch === "{") { delims.push(ch); i++; continue; }
    if (ch === ")" || ch === "]" || ch === "}") {
      if (delims.length) delims.pop();
      i++;
      if (!tagStack.length || ch === "}") safeCut = i;
      continue;
    }
    if (ch === ";" || ch === "\n") { i++; if (!delims.length || tagStack.length) safeCut = i; continue; }
    i++;
    if (tagStack.length && !delims.length) safeCut = i;
  }
  return {
    tagStack, delims, safeCut, incomplete,
    openParens: delims.filter(d => d === "(").length,
    openBraces: delims.filter(d => d === "{").length,
  };
}

function readWord(src, start) {
  let j = start;
  while (j < src.length && /[A-Za-z0-9_$]/.test(src[j])) j++;
  return src.slice(start, j);
}

// --- Zero-dependency tokenizer & recursive-descent parser for JS subset + JSX ---

function tokenize(src) {
  const tokens = [];
  let i = 0, n = src.length;
  const two = new Set(["===", "!==", "==", "!=", "<=", ">=", "&&", "||", "??", "=>", "**", "++", "--", "+=", "-=", "*=", "/=", "...", "?.", "</", "/>", "<>"]);
  while (i < n) {
    const ch = src[i];
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === "/" && src[i + 1] === "/") { while (i < n && src[i] !== "\n") i++; continue; }
    if (ch === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      if (end < 0) throw Error("Unterminated block comment");
      i = end + 2; continue;
    }
    // Strings
    if (ch === '"' || ch === "'") {
      const startPos = i, q = ch; i++; let val = "";
      while (i < n && src[i] !== q) {
        if (src[i] === "\\") { val += unescapeChar(src[++i]); i++; continue; }
        val += src[i++];
      }
      if (src[i] !== q) throw Error("Unterminated string");
      i++; tokens.push({ t: "str", v: val, p: startPos }); continue;
    }
    // Template literal -> tokenized as `tpl` with alternating raw string parts and expression slices
    if (ch === "`") {
      const startPos = i; i++;
      const parts = [];
      let buf = "";
      while (i < n && src[i] !== "`") {
        if (src[i] === "\\") { buf += unescapeChar(src[++i]); i++; continue; }
        if (src[i] === "$" && src[i + 1] === "{") {
          parts.push({ k: "s", v: buf }); buf = ""; i += 2;
          let depth = 1, start = i;
          while (i < n && depth > 0) {
            if (src[i] === '"' || src[i] === "'" || src[i] === "`") {
              const q = src[i++];
              while (i < n && src[i] !== q) { if (src[i] === "\\") i++; i++; }
              i++; continue;
            }
            if (src[i] === "{") depth++;
            else if (src[i] === "}") depth--;
            if (depth > 0) i++;
          }
          if (depth !== 0) throw Error("Unterminated template expression");
          parts.push({ k: "e", v: src.slice(start, i) });
          i++; continue;
        }
        buf += src[i++];
      }
      if (src[i] !== "`") throw Error("Unterminated template literal");
      parts.push({ k: "s", v: buf });
      i++; tokens.push({ t: "tpl", v: parts, p: startPos }); continue;
    }
    // Numbers
    if (/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(src[i + 1] || ""))) {
      let j = i;
      while (j < n && /[0-9._]/.test(src[j])) j++;
      if ((src[j] === "e" || src[j] === "E") && /[+-0-9]/.test(src[j + 1] || "")) {
        j++; if (src[j] === "+" || src[j] === "-") j++;
        while (j < n && /[0-9]/.test(src[j])) j++;
      }
      const num = Number(src.slice(i, j).replace(/_/g, ""));
      if (!Number.isFinite(num)) throw Error("Invalid number");
      tokens.push({ t: "num", v: num, p: i }); i = j; continue;
    }
    // Identifiers & keywords
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_$]/.test(src[j])) j++;
      const word = src.slice(i, j);
      tokens.push({ t: KEYWORDS.has(word) ? "kw" : "id", v: word, p: i });
      i = j; continue;
    }
    // Multi-char operators
    const three = src.slice(i, i + 3);
    if (three === "===" || three === "!==" || three === "..." || three === "</>") {
      tokens.push({ t: "op", v: three, p: i }); i += 3; continue;
    }
    const pair = src.slice(i, i + 2);
    if (two.has(pair)) { tokens.push({ t: "op", v: pair, p: i }); i += 2; continue; }
    tokens.push({ t: "op", v: ch, p: i }); i++;
  }
  tokens.push({ t: "eof", v: "", p: n });
  return tokens;
}

function unescapeChar(ch) {
  if (ch === "n") return "\n";
  if (ch === "r") return "\r";
  if (ch === "t") return "\t";
  return ch ?? "";
}

function createParser(src, bindings = null) {
  const tokens = tokenize(src);
  let pos = 0, nodes = 0;
  const keys = new Set(), components = new Set(), assets = new Set(), ranges = [];
  const valVarToKey = new Map(bindings?.valVarToKey || []);
  const setVarToKey = new Map(bindings?.setVarToKey || []);

  const node = (k, rest) => {
    if (++nodes > CCUI_JSX_MAX_AST_NODES) throw Error("CCUI JSX program exceeds AST limit");
    return { k, ...rest };
  };
  const peek = (off = 0) => tokens[pos + off] || tokens.at(-1);
  const eat = (t, v) => {
    const cur = peek();
    if (cur.t === t && (v === undefined || cur.v === v)) { pos++; return cur; }
    return null;
  };
  const expect = (t, v) => {
    const cur = eat(t, v);
    if (!cur) throw Error(`Unexpected token "${peek().v || peek().t}"`);
    return cur;
  };
  const checkId = name => {
    if (FORBIDDEN_IDS.has(name)) throw Error(`Disallowed identifier: ${name}`);
    return name;
  };
  const checkProp = name => {
    if (FORBIDDEN_PROPS.has(name)) throw Error(`Disallowed property: ${name}`);
    return name;
  };

  function parseProgram() {
    const body = [];
    while (peek().t !== "eof") {
      if (eat("op", ";")) continue;
      body.push(parseStmt(0));
    }
    return { body, keys, components, assets, ranges };
  }

  function parseStmt(depth) {
    if (depth > MAX_DEPTH) throw Error("Program nesting too deep");
    const cur = peek();
    if (cur.t === "kw" && (cur.v === "const" || cur.v === "let" || cur.v === "var")) {
      pos++;
      const decls = [];
      do {
        const pat = parsePattern();
        const init = eat("op", "=") ? parseAssign(depth + 1) : null;
        if (pat.p === "arr" && init?.k === "call" && init.callee?.k === "id" && init.callee.name === "useValue"
          && init.args?.[0]?.expr?.k === "lit" && typeof init.args[0].expr.v === "string") {
          const vk = init.args[0].expr.v;
          if (pat.items[0]?.p === "id") valVarToKey.set(pat.items[0].name, vk);
          if (pat.items[1]?.p === "id") setVarToKey.set(pat.items[1].name, vk);
        }
        decls.push({ pat, init });
      } while (eat("op", ","));
      eat("op", ";");
      return decls.length === 1 ? node("decl", decls[0]) : node("blk", { body: decls.map(d => node("decl", d)) });
    }
    if (cur.t === "kw" && cur.v === "function") {
      pos++;
      const name = checkId(expect("id").v);
      const params = parseParamList();
      const body = parseBlock(depth + 1);
      return node("fndecl", { name, params, body });
    }
    if (cur.t === "kw" && cur.v === "return") {
      pos++;
      const arg = (peek().t === "eof" || peek().v === ";" || peek().v === "}") ? null : parseExpr(depth + 1);
      eat("op", ";");
      return node("ret", { arg });
    }
    if (cur.t === "kw" && cur.v === "if") {
      pos++;
      expect("op", "(");
      const test = parseExpr(depth + 1);
      expect("op", ")");
      const cons = parseStmtOrBlock(depth + 1);
      const alt = eat("kw", "else") ? parseStmtOrBlock(depth + 1) : null;
      return node("if", { test, cons, alt });
    }
    if (cur.t === "kw" && cur.v === "for") {
      pos++;
      expect("op", "(");
      if (peek().t === "kw" && (peek().v === "const" || peek().v === "let" || peek().v === "var")) {
        const saved = pos;
        pos++;
        const pat = parsePattern();
        if (eat("kw", "of")) {
          const iter = parseExpr(depth + 1);
          expect("op", ")");
          return node("forof", { pat, iter, body: parseStmtOrBlock(depth + 1) });
        }
        pos = saved;
      }
      const init = peek().v === ";" ? null : parseStmt(depth + 1);
      if (init?.k !== "decl" && init?.k !== "expr") expect("op", ";");
      const test = peek().v === ";" ? null : parseExpr(depth + 1);
      expect("op", ";");
      const upd = peek().v === ")" ? null : parseExpr(depth + 1);
      expect("op", ")");
      return node("for", { init, test, upd, body: parseStmtOrBlock(depth + 1) });
    }
    if (cur.t === "kw" && cur.v === "while") {
      pos++; expect("op", "(");
      const test = parseExpr(depth + 1);
      expect("op", ")");
      return node("while", { test, body: parseStmtOrBlock(depth + 1) });
    }
    if (cur.t === "kw" && cur.v === "break") { pos++; eat("op", ";"); return node("brk", {}); }
    if (cur.t === "kw" && cur.v === "continue") { pos++; eat("op", ";"); return node("cnt", {}); }
    if (cur.v === "{") return node("blk", { body: parseBlock(depth + 1) });
    const expr = parseExpr(depth + 1);
    eat("op", ";");
    return node("expr", { expr });
  }

  function parseStmtOrBlock(depth) {
    if (peek().v === "{") return parseBlock(depth);
    return [parseStmt(depth)];
  }

  function parseBlock(depth) {
    expect("op", "{");
    const body = [];
    while (peek().t !== "eof" && peek().v !== "}") {
      if (eat("op", ";")) continue;
      body.push(parseStmt(depth + 1));
    }
    expect("op", "}");
    return body;
  }

  function parsePattern() {
    if (eat("op", "[")) {
      const items = [];
      while (peek().t !== "eof" && peek().v !== "]") {
        if (peek().v === ",") { items.push(null); pos++; continue; }
        items.push(parsePattern());
        eat("op", ",");
      }
      expect("op", "]");
      return { p: "arr", items };
    }
    if (eat("op", "{")) {
      const props = [];
      while (peek().t !== "eof" && peek().v !== "}") {
        const key = checkProp(expect("id").v);
        const bind = eat("op", ":") ? parsePattern() : { p: "id", name: checkId(key) };
        const def = eat("op", "=") ? parseAssign(1) : null;
        props.push({ key, bind, def });
        eat("op", ",");
      }
      expect("op", "}");
      return { p: "obj", props };
    }
    return { p: "id", name: checkId(expect("id").v) };
  }

  function parseParamList() {
    expect("op", "(");
    const params = [];
    while (peek().t !== "eof" && peek().v !== ")") {
      const rest = Boolean(eat("op", "..."));
      const pat = parsePattern();
      const def = !rest && eat("op", "=") ? parseAssign(1) : null;
      params.push({ pat, def, rest });
      eat("op", ",");
    }
    expect("op", ")");
    return params;
  }

  function parseExpr(depth) {
    if (depth > MAX_DEPTH) throw Error("Expression nesting too deep");
    return parseAssign(depth);
  }

  function tryArrow(depth) {
    const saved = pos;
    try {
      let params;
      if (peek().t === "id" && peek(1).v === "=>") {
        params = [{ pat: { p: "id", name: checkId(eat("id").v) }, def: null, rest: false }];
      } else if (peek().v === "(") {
        params = parseParamList();
        if (peek().v !== "=>") { pos = saved; return null; }
      } else return null;
      expect("op", "=>");
      if (peek().v === "{") return node("fn", { params, body: parseBlock(depth + 1), expr: false });
      return node("fn", { params, body: [node("ret", { arg: parseAssign(depth + 1) })], expr: true });
    } catch {
      pos = saved;
      return null;
    }
  }

  function parseAssign(depth) {
    const arrow = tryArrow(depth);
    if (arrow) return arrow;
    const left = parseCond(depth);
    const op = peek().v;
    if (op === "=" || op === "+=" || op === "-=" || op === "*=" || op === "/=") {
      pos++;
      if (left.k !== "id" && left.k !== "mem") throw Error("Invalid assignment target");
      return node("asg", { op, left, right: parseAssign(depth + 1) });
    }
    return left;
  }

  function parseCond(depth) {
    const test = parseBin(depth, 0);
    if (!eat("op", "?")) return test;
    const cons = parseAssign(depth + 1);
    expect("op", ":");
    const alt = parseAssign(depth + 1);
    return node("cond", { test, cons, alt });
  }

  const PRECEDENCE = [
    ["??"], ["||"], ["&&"], ["==", "!=", "===", "!=="],
    ["<", "<=", ">", ">="], ["+", "-"], ["*", "/", "%"], ["**"],
  ];

  function parseBin(depth, prec) {
    if (prec >= PRECEDENCE.length) return parseUnary(depth);
    let left = parseBin(depth, prec + 1);
    const ops = PRECEDENCE[prec];
    while (peek().t === "op" && ops.includes(peek().v)) {
      const op = tokens[pos++].v;
      const right = parseBin(depth, prec + 1);
      left = node("bin", { op, left, right });
    }
    return left;
  }

  function parseUnary(depth) {
    const cur = peek();
    if (cur.t === "op" && (cur.v === "!" || cur.v === "-" || cur.v === "+" || cur.v === "++" || cur.v === "--")) {
      pos++;
      return node("un", { op: cur.v, arg: parseUnary(depth + 1), prefix: true });
    }
    if (cur.t === "kw" && cur.v === "typeof") {
      pos++;
      return node("un", { op: "typeof", arg: parseUnary(depth + 1), prefix: true });
    }
    return parsePostfix(depth);
  }

  function parsePostfix(depth) {
    let expr = parsePrimary(depth);
    for (;;) {
      if (eat("op", ".") || eat("op", "?.")) {
        const optional = tokens[pos - 1].v === "?.";
        const prop = checkProp(peek().t === "id" || peek().t === "kw" ? tokens[pos++].v : expect("id").v);
        expr = node("mem", { obj: expr, prop, computed: false, optional });
        continue;
      }
      if (eat("op", "[")) {
        const prop = parseExpr(depth + 1);
        expect("op", "]");
        expr = node("mem", { obj: expr, prop, computed: true, optional: false });
        continue;
      }
      if (eat("op", "(")) {
        const args = [];
        while (peek().t !== "eof" && peek().v !== ")") {
          if (eat("op", "...")) args.push({ spread: true, expr: parseAssign(depth + 1) });
          else args.push({ spread: false, expr: parseAssign(depth + 1) });
          eat("op", ",");
        }
        expect("op", ")");
        // Track declared useValue keys for server-side budget enforcement
        if (expr.k === "id" && expr.name === "useValue" && args[0]?.expr?.k === "lit" && typeof args[0].expr.v === "string") {
          keys.add(args[0].expr.v);
        }
        expr = node("call", { callee: expr, args });
        continue;
      }
      if (peek().v === "++" || peek().v === "--") {
        const op = tokens[pos++].v;
        expr = node("un", { op, arg: expr, prefix: false });
        continue;
      }
      break;
    }
    return expr;
  }

  function parsePrimary(depth) {
    const cur = peek();
    if (cur.t === "num" || cur.t === "str") { pos++; return node("lit", { v: cur.v }); }
    if (cur.t === "kw" && cur.v === "true") { pos++; return node("lit", { v: true }); }
    if (cur.t === "kw" && cur.v === "false") { pos++; return node("lit", { v: false }); }
    if (cur.t === "kw" && cur.v === "null") { pos++; return node("lit", { v: null }); }
    if (cur.t === "kw" && cur.v === "undefined") { pos++; return node("lit", { v: undefined }); }
    if (cur.t === "tpl") {
      pos++;
      const parts = cur.v.map(part => {
        if (part.k === "s") return node("lit", { v: part.v });
        const sub = createParser(part.v, { valVarToKey, setVarToKey });
        const parsed = sub.parseSingleExpr();
        for (const k of sub.keys) keys.add(k);
        for (const c of sub.components) components.add(c);
        for (const a of sub.assets) assets.add(a);
        for (const r of sub.ranges) ranges.push(r);
        return parsed;
      });
      return node("tpl", { parts });
    }
    if (cur.t === "id") {
      pos++;
      const name = checkId(cur.v);
      return node("id", { name });
    }
    if (eat("op", "(")) {
      const expr = parseExpr(depth + 1);
      expect("op", ")");
      return expr;
    }
    if (eat("op", "[")) {
      const items = [];
      while (peek().t !== "eof" && peek().v !== "]") {
        if (eat("op", "...")) items.push({ spread: true, expr: parseAssign(depth + 1) });
        else items.push({ spread: false, expr: parseAssign(depth + 1) });
        eat("op", ",");
      }
      expect("op", "]");
      return node("arr", { items });
    }
    if (eat("op", "{")) {
      const props = [];
      while (peek().t !== "eof" && peek().v !== "}") {
        if (eat("op", "...")) {
          props.push({ spread: true, expr: parseAssign(depth + 1) });
          eat("op", ","); continue;
        }
        let key, computed = false;
        if (eat("op", "[")) { key = parseExpr(depth + 1); expect("op", "]"); computed = true; }
        else if (peek().t === "str" || peek().t === "num") { key = String(tokens[pos++].v); checkProp(key); }
        else { key = checkProp(tokens[pos++].v); }
        let val;
        if (eat("op", ":")) val = parseAssign(depth + 1);
        else if (!computed) val = node("id", { name: checkId(key) });
        else throw Error("Expected property value");
        props.push({ spread: false, key, computed, val });
        eat("op", ",");
      }
      expect("op", "}");
      return node("obj", { props });
    }
    if (cur.v === "<>" || cur.v === "<") return parseJsx(depth + 1);
    throw Error(`Unexpected token "${cur.v || cur.t}"`);
  }

  // JSX parsing directly on source slice starting from the `<` token position so JSX text stays exact.
  function parseJsx(depth) {
    if (depth > MAX_DEPTH) throw Error("JSX nesting too deep");
    const startTok = tokens[pos];
    const parsed = parseJsxAt(src, startTok.p, depth, { node, keys, components, assets, ranges, valVarToKey, setVarToKey });
    // Advance token cursor past the consumed JSX source range
    while (pos < tokens.length - 1 && tokens[pos].p < parsed.end) pos++;
    return parsed.ast;
  }

  return {
    parseProgram,
    parseSingleExpr() { const e = parseExpr(0); return e; },
    keys, components, assets, ranges,
  };
}

function finalizeJsxMeta(tag, props, ctx) {
  let sid;
  const hasSpread = props.some(pr => pr.spread);
  if (!hasSpread) {
    if (CONTROL_IDENTITY_TAGS.has(tag) && !props.some(pr => pr.name === "key")) {
      const labelProp = props.find(pr => pr.name === "label" && pr.val?.k === "lit" && typeof pr.val.v === "string" && pr.val.v.trim())
        || props.find(pr => pr.name === "ariaLabel" && pr.val?.k === "lit" && typeof pr.val.v === "string" && pr.val.v.trim());
      if (labelProp) sid = labelProp.val.v.trim().slice(0, 64);
    }
    if (tag === "Slider") {
      const byName = new Map(props.map(pr => [pr.name, pr.val]));
      let boundKey = null;
      const vk = byName.get("valueKey");
      if (vk?.k === "lit" && typeof vk.v === "string") boundKey = vk.v;
      else if (byName.get("value")?.k === "id" && ctx.valVarToKey?.has(byName.get("value").name)) boundKey = ctx.valVarToKey.get(byName.get("value").name);
      else if (byName.get("onChange")?.k === "id" && ctx.setVarToKey?.has(byName.get("onChange").name)) boundKey = ctx.setVarToKey.get(byName.get("onChange").name);
      if (boundKey) {
        const min = byName.has("min") ? readStaticNumber(byName.get("min")) : 0;
        const max = byName.has("max") ? readStaticNumber(byName.get("max")) : 100;
        const step = byName.has("step") ? readStaticNumber(byName.get("step")) : 1;
        if (min !== undefined && max !== undefined && step !== undefined && step > 0 && min < max) {
          ctx.ranges.push({ key: boundKey, min, max, step });
        }
      }
    }
  }
  return sid;
}

function parseJsxAt(src, start, depth, ctx) {
  if (depth > MAX_DEPTH) throw Error("JSX nesting too deep");
  let i = start, n = src.length;
  const skipWs = () => { while (i < n && /\s/.test(src[i])) i++; };
  if (src[i] !== "<") throw Error("Expected '<'");
  i++;
  // Fragment `<>`
  if (src[i] === ">") {
    i++;
    const children = [];
    while (i < n) {
      if (src.slice(i, i + 3) === "</>") { i += 3; return { ast: ctx.node("jsx", { tag: "", props: [], children }), end: i }; }
      const child = parseJsxChild(src, i, depth + 1, ctx);
      if (child.ast) children.push(child.ast);
      i = child.end;
    }
    throw Error("Unclosed JSX fragment");
  }
  const tagStart = i;
  while (i < n && /[A-Za-z0-9_$]/.test(src[i])) i++;
  const tag = src.slice(tagStart, i);
  if (!tag || !isCcuiComponent(tag)) throw Error(`Unsupported CCUI JSX component: ${tag || "<empty>"}`);
  ctx.components.add(tag);
  const props = [];
  for (;;) {
    skipWs();
    if (i >= n) throw Error(`Unclosed JSX start tag <${tag}>`);
    if (src[i] === "/" && src[i + 1] === ">") {
      i += 2;
      const sid = finalizeJsxMeta(tag, props, ctx);
      return { ast: ctx.node("jsx", { tag, props, children: [], ...(sid ? { sid } : {}) }), end: i };
    }
    if (src[i] === ">") { i++; break; }
    // Spread prop `{...obj}`
    if (src[i] === "{") {
      const { slice, end } = readBracedExpr(src, i);
      const trimmed = slice.trim();
      if (!trimmed.startsWith("...")) throw Error("Expected JSX spread prop");
      const sub = createParser(trimmed.slice(3), ctx);
      const expr = sub.parseSingleExpr();
      mergeCtx(ctx, sub);
      props.push({ spread: true, expr });
      i = end; continue;
    }
    const nameStart = i;
    while (i < n && /[A-Za-z0-9_$-]/.test(src[i])) i++;
    const name = src.slice(nameStart, i);
    if (!name || FORBIDDEN_PROPS.has(name)) throw Error(`Invalid JSX prop: ${name}`);
    skipWs();
    let val;
    if (src[i] === "=") {
      i++; skipWs();
      if (src[i] === '"' || src[i] === "'") {
        const q = src[i++]; let text = "";
        while (i < n && src[i] !== q) {
          if (src[i] === "\\") { text += unescapeChar(src[++i]); i++; continue; }
          text += src[i++];
        }
        if (src[i] !== q) throw Error("Unterminated JSX string prop");
        i++; val = ctx.node("lit", { v: text });
      } else if (src[i] === "{") {
        const { slice, end } = readBracedExpr(src, i);
        const sub = createParser(slice, ctx);
        val = sub.parseSingleExpr();
        mergeCtx(ctx, sub);
        i = end;
      } else {
        throw Error(`Expected quoted string or {expr} for prop ${name}`);
      }
    } else {
      val = ctx.node("lit", { v: true });
    }
    if (tag === "Image" && name === "asset" && val.k === "lit" && typeof val.v === "string") ctx.assets.add(val.v);
    if (name === "valueKey" && val.k === "lit" && typeof val.v === "string") ctx.keys.add(val.v);
    props.push({ spread: false, name, val });
  }
  const children = [];
  while (i < n) {
    if (src[i] === "<" && src[i + 1] === "/") {
      i += 2;
      const closeStart = i;
      while (i < n && /[A-Za-z0-9_$]/.test(src[i])) i++;
      const closeTag = src.slice(closeStart, i);
      skipWs();
      if (src[i] !== ">" || closeTag !== tag) throw Error(`Mismatched closing tag </${closeTag}> for <${tag}>`);
      i++;
      const sid = finalizeJsxMeta(tag, props, ctx);
      return { ast: ctx.node("jsx", { tag, props, children, ...(sid ? { sid } : {}) }), end: i };
    }
    const child = parseJsxChild(src, i, depth + 1, ctx);
    if (child.ast) children.push(child.ast);
    i = child.end;
  }
  throw Error(`Unclosed JSX tag <${tag}>`);
}

function parseJsxChild(src, start, depth, ctx) {
  let i = start, n = src.length;
  if (src[i] === "<") return parseJsxAt(src, i, depth, ctx);
  if (src[i] === "{") {
    const { slice, end } = readBracedExpr(src, i);
    const trimmed = slice.trim();
    if (!trimmed || /^\/\*[\s\S]*\*\/$/.test(trimmed)) return { ast: null, end };
    const sub = createParser(trimmed, ctx);
    const ast = sub.parseSingleExpr();
    mergeCtx(ctx, sub);
    return { ast, end };
  }
  let text = "";
  while (i < n && src[i] !== "<" && src[i] !== "{") text += src[i++];
  const collapsed = text.replace(/\r?\n\s*/g, " ");
  if (!collapsed.trim()) return { ast: null, end: i };
  return { ast: ctx.node("lit", { v: collapsed }), end: i };
}

function readBracedExpr(src, start) {
  let i = start + 1, n = src.length, depth = 1;
  while (i < n && depth > 0) {
    const ch = src[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      const q = ch; i++;
      while (i < n && src[i] !== q) {
        if (src[i] === "\\") { i += 2; continue; }
        if (q === "`" && src[i] === "$" && src[i + 1] === "{") {
          const inner = readBracedExpr(src, i + 1);
          i = inner.end; continue;
        }
        i++;
      }
      i++; continue;
    }
    if (ch === "/" && src[i + 1] === "/") { while (i < n && src[i] !== "\n") i++; continue; }
    if (ch === "/" && src[i + 1] === "*") { const end = src.indexOf("*/", i + 2); i = end < 0 ? n : end + 2; continue; }
    if (ch === "{") depth++;
    else if (ch === "}") depth--;
    if (depth > 0) i++;
  }
  if (depth !== 0) throw Error("Unclosed JSX expression brace");
  return { slice: src.slice(start + 1, i), end: i + 1 };
}

function mergeCtx(target, sub) {
  for (const k of sub.keys) target.keys.add(k);
  for (const c of sub.components) target.components.add(c);
  for (const a of sub.assets) target.assets.add(a);
  if (sub.ranges) for (const r of sub.ranges) target.ranges.push(r);
}

// Public entry point: compiles full or partial ccui-jsx source into a serializable Program IR.
export function compileCcuiJsx(source, { final = true } = {}) {
  try {
    if (typeof source !== "string") throw Error("CCUI JSX source must be text");
    if (Buffer.byteLength(source) > CCUI_JSX_MAX_BYTES) throw Object.assign(Error("CCUI JSX source exceeds size limit"), { code: "size_limit" });
    const trimmed = source.trim();
    if (!trimmed) throw Error("CCUI JSX source is empty");
    const { code, streaming } = closeStreamingJsx(trimmed, { final });
    const parser = createParser(code);
    const parsed = parser.parseProgram();
    if (parsed.keys.size > 64) throw Object.assign(Error("CCUI JSX program exceeds 64 named keys"), { code: "key_limit" });
    // If the author wrote a bare JSX expression as the final statement without `return`, promote it.
    const body = parsed.body.slice();
    if (body.length && !body.some(s => s.k === "ret")) {
      const last = body.at(-1);
      if (last.k === "expr") body[body.length - 1] = { k: "ret", arg: last.expr };
    }
    if (!body.some(s => s.k === "ret")) throw Error("CCUI JSX block must return an element");
    return {
      ok: true,
      program: {
        version: 2,
        streaming,
        body,
        keys: [...parsed.keys],
        components: [...parsed.components],
        assets: [...parsed.assets],
        ...(parsed.ranges.length ? { ranges: parsed.ranges } : {}),
      },
    };
  } catch (error) {
    return { ok: false, error: error?.message || "Invalid CCUI JSX", ...(error?.code ? { code: error.code } : {}) };
  }
}
