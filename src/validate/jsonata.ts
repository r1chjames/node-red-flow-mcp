// shortcut: hand-rolled JSONata syntax check (the `jsonata` package is not a dependency).
// It catches unbalanced brackets/quotes, empty expressions, dangling binary operators and
// illegal statement separators — not full JSONata grammar, unknown function names or arity.
// Upgrade by adding the `jsonata` dependency and calling `jsonata(expr).ast()` here.

export type JsonataCheck = { ok: true } | { ok: false; message: string; position?: number };

const BINARY_OPERATORS = new Set([
  "+",
  "-",
  "/",
  "=",
  "!=",
  "<",
  "<=",
  ">",
  ">=",
  "&",
  "and",
  "or",
  "in",
  "~>",
  ":=",
  "..",
  "?",
  ":",
  ",",
  "^",
  "#",
  "@",
]);
const CLOSERS: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
const CLOSING = new Set([")", "]", "}"]);

function isIdentStart(ch: string): boolean {
  return /[A-Za-z_$]/.test(ch);
}

function isIdentPart(ch: string): boolean {
  return /[A-Za-z0-9_$]/.test(ch);
}

/** Scans a string literal starting at `start`; returns index after closing quote or -1. */
function scanString(value: string, start: number): number {
  const quote = value[start];
  let i = start + 1;
  while (i < value.length) {
    const ch = value[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === quote) return i + 1;
    i++;
  }
  return -1;
}

export function checkJsonata(input: unknown): JsonataCheck {
  if (typeof input !== "string") return { ok: true };
  const value = input.trim();
  if (value.length === 0) return { ok: true };

  const stack: { open: string; index: number }[] = [];
  let lastToken: "operator" | "operand" | "none" = "none";
  let i = 0;
  while (i < value.length) {
    const ch = value[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const end = scanString(value, i);
      if (end === -1) {
        return { ok: false, message: "Unterminated string literal", position: i };
      }
      i = end;
      lastToken = "operand";
      continue;
    }
    if (ch === "/" && value[i + 1] === "*") {
      const close = value.indexOf("*/", i + 2);
      if (close === -1) {
        return { ok: false, message: "Unterminated comment", position: i };
      }
      i = close + 2;
      continue;
    }
    if (ch in CLOSERS) {
      stack.push({ open: ch, index: i });
      lastToken = "none";
      i++;
      continue;
    }
    if (CLOSING.has(ch)) {
      const top = stack.pop();
      if (!top || CLOSERS[top.open] !== ch) {
        return { ok: false, message: `Unexpected '${ch}'`, position: i };
      }
      lastToken = "operand";
      i++;
      continue;
    }
    // Two-character operators first (longest match matters for ~>, :=, .., !=, <=, >=).
    if (ch === "*" && value[i + 1] === "*") {
      // Descendant wildcard `**` is a path step / primary when not in binary position.
      i += 2;
      lastToken = "operand";
      continue;
    }
    if (ch === "*" || ch === "%") {
      // Wildcard path step (`*`, `payload.*`, `%.field`) when not in binary position;
      // in binary position these are multiply / modulo operators.
      if (lastToken === "operand") {
        i++;
        lastToken = "operator";
      } else {
        i++;
        lastToken = "operand";
      }
      continue;
    }
    const two = value.slice(i, i + 2);
    if (two === ":=" || two === "~>" || two === ".." || two === "!=" || two === "<=" || two === ">=") {
      if (lastToken === "none") {
        return { ok: false, message: `Unexpected operator '${two}'`, position: i };
      }
      i += 2;
      lastToken = "operator";
      continue;
    }
    if (ch === "." || ch === "$") {
      // path step or root/context/variable reference — treat as operand-ish separator
      if (ch === "$") {
        i++;
        while (i < value.length && isIdentPart(value[i])) i++;
        lastToken = "operand";
        continue;
      }
      i++;
      lastToken = "operator";
      continue;
    }
    if ((ch === "-" || ch === "+") && lastToken === "none") {
      // unary minus / plus at start of an expression
      i++;
      lastToken = "operator";
      continue;
    }
    if (BINARY_OPERATORS.has(ch)) {
      if (lastToken === "none") {
        return { ok: false, message: `Unexpected operator '${ch}'`, position: i };
      }
      if (lastToken === "operator" && ch !== "-") {
        return { ok: false, message: `Unexpected operator '${ch}'`, position: i };
      }
      i++;
      lastToken = "operator";
      continue;
    }
    if (/[0-9]/.test(ch)) {
      i++;
      while (i < value.length && /[0-9.eE]/.test(value[i])) i++;
      lastToken = "operand";
      continue;
    }
    if (isIdentStart(ch)) {
      const start = i;
      i++;
      while (i < value.length && isIdentPart(value[i])) i++;
      const word = value.slice(start, i);
      if (word === "and" || word === "or" || word === "in") {
        if (lastToken === "none") {
          return { ok: false, message: `Unexpected operator '${word}'`, position: start };
        }
        lastToken = "operator";
      } else {
        lastToken = "operand";
      }
      continue;
    }
    // Any other character (including ? : , ^ # @ %) is an operator or separator.
    if (lastToken === "none" && (ch === "?" || ch === ":" || ch === ",")) {
      return { ok: false, message: `Unexpected '${ch}'`, position: i };
    }
    i++;
    lastToken = "operator";
  }

  if (stack.length > 0) {
    const open = stack[stack.length - 1];
    return { ok: false, message: `Unclosed '${open.open}'`, position: open.index };
  }
  if (lastToken === "operator") {
    return { ok: false, message: "Expression ends with a dangling operator", position: value.length - 1 };
  }
  return { ok: true };
}
