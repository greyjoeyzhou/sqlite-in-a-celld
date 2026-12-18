// Small SQLite lexer: enough to classify statements, split a script into
// statements, and rewrite parameters (?NNN, :name, @name, $name) to plain `?`
// because Durable Object `sql.exec()` only binds positional parameters.

export type StmtKind =
  | "begin"
  | "commit"
  | "rollback"
  | "savepoint"
  | "release"
  | "read"
  | "write"
  | "empty";

interface Token {
  kind: "word" | "param" | "semi" | "other";
  text: string;
  start: number;
  end: number;
}

function isIdentStart(c: string): boolean {
  return /[A-Za-z_\u0080-\uffff]/.test(c);
}
function isIdentPart(c: string): boolean {
  return /[A-Za-z0-9_$\u0080-\uffff]/.test(c);
}

/** Tokenize, skipping whitespace, comments and literals (literals become "other"). */
export function tokenize(sql: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const c = sql[i];
    const start = i;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === "-" && sql[i + 1] === "-") {
      while (i < n && sql[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && sql[i + 1] === "*") {
      i += 2;
      while (i < n && !(sql[i] === "*" && sql[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      i++;
      while (i < n) {
        if (sql[i] === c) {
          if (sql[i + 1] === c) {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      out.push({ kind: "other", text: sql.slice(start, i), start, end: i });
      continue;
    }
    if (c === "[") {
      while (i < n && sql[i] !== "]") i++;
      i++;
      out.push({ kind: "other", text: sql.slice(start, i), start, end: i });
      continue;
    }
    if (c === ";") {
      i++;
      out.push({ kind: "semi", text: ";", start, end: i });
      continue;
    }
    if (c === "?") {
      i++;
      while (i < n && /[0-9]/.test(sql[i])) i++;
      out.push({ kind: "param", text: sql.slice(start, i), start, end: i });
      continue;
    }
    if ((c === ":" || c === "@" || c === "$") && i + 1 < n && isIdentPart(sql[i + 1])) {
      i++;
      while (i < n && (isIdentPart(sql[i]) || (sql[i] === ":" && sql[i + 1] === ":"))) {
        if (sql[i] === ":") i += 2;
        else i++;
      }
      out.push({ kind: "param", text: sql.slice(start, i), start, end: i });
      continue;
    }
    if (isIdentStart(c)) {
      i++;
      while (i < n && isIdentPart(sql[i])) i++;
      out.push({ kind: "word", text: sql.slice(start, i), start, end: i });
      continue;
    }
    i++;
    out.push({ kind: "other", text: c, start, end: i });
  }
  return out;
}

/** Split a script into statements (aware of CREATE TRIGGER ... BEGIN ... END bodies). */
export function splitStatements(sql: string): string[] {
  const toks = tokenize(sql);
  const stmts: string[] = [];
  let stmtStart = 0;
  let first: Token[] = [];
  let depth = 0;
  let isTrigger = false;
  for (const t of toks) {
    if (first.length < 4 && t.kind === "word") {
      first.push(t);
      const words = first.map((w) => w.text.toUpperCase());
      if (words[0] === "CREATE" && words.includes("TRIGGER")) isTrigger = true;
    }
    if (isTrigger && t.kind === "word") {
      const u = t.text.toUpperCase();
      if (u === "BEGIN" || u === "CASE") depth++;
      else if (u === "END") depth--;
    }
    if (t.kind === "semi" && depth <= 0) {
      const s = sql.slice(stmtStart, t.end).trim();
      if (s.replace(/;$/, "").trim()) stmts.push(s);
      stmtStart = t.end;
      first = [];
      depth = 0;
      isTrigger = false;
    }
  }
  const rest = sql.slice(stmtStart).trim();
  if (tokenize(rest).length > 0) stmts.push(rest);
  return stmts;
}

const READ_WORDS = new Set(["SELECT", "EXPLAIN", "VALUES"]);

/** Classify a single statement by its leading keyword(s). */
export function classify(sql: string): StmtKind {
  const words = tokenize(sql).filter((t) => t.kind === "word");
  if (words.length === 0) return "empty";
  const w0 = words[0].text.toUpperCase();
  switch (w0) {
    case "BEGIN":
      return "begin";
    case "COMMIT":
    case "END":
      return "commit";
    case "ROLLBACK":
      // ROLLBACK [TRANSACTION] TO [SAVEPOINT] name
      return words.some((w) => w.text.toUpperCase() === "TO") ? "savepoint" : "rollback";
    case "SAVEPOINT":
      return "savepoint";
    case "RELEASE":
      return "release";
  }
  if (READ_WORDS.has(w0)) return "read";
  if (w0 === "PRAGMA" && !sql.includes("=")) return "read";
  if (w0 === "WITH") {
    const kw = words.map((w) => w.text.toUpperCase());
    return kw.some((k) => k === "INSERT" || k === "UPDATE" || k === "DELETE" || k === "REPLACE")
      ? "write"
      : "read";
  }
  return "write";
}

/** Kinds of every statement in a (possibly multi-statement) SQL text. */
export function classifyAll(sql: string): StmtKind[] {
  return splitStatements(sql).map(classify).filter((k) => k !== "empty");
}

export interface ParamRef {
  /** 1-based SQLite parameter index. */
  index: number;
  /** Name including its prefix (":id"), for named parameters. */
  name?: string;
}

/**
 * Rewrite all parameters to anonymous `?` (one per occurrence, in order) and
 * return, for each occurrence, which SQLite parameter index/name it denotes,
 * following SQLite's numbering rules.
 */
export function rewriteParams(sql: string): { sql: string; refs: ParamRef[]; maxIndex: number } {
  const toks = tokenize(sql).filter((t) => t.kind === "param");
  if (toks.length === 0) return { sql, refs: [], maxIndex: 0 };
  let maxIndex = 0;
  const named = new Map<string, number>();
  const refs: ParamRef[] = [];
  let out = "";
  let pos = 0;
  for (const t of toks) {
    let ref: ParamRef;
    if (t.text === "?") {
      ref = { index: ++maxIndex };
    } else if (t.text[0] === "?") {
      const idx = Number(t.text.slice(1));
      maxIndex = Math.max(maxIndex, idx);
      ref = { index: idx };
    } else {
      let idx = named.get(t.text);
      if (idx === undefined) {
        idx = ++maxIndex;
        named.set(t.text, idx);
      }
      ref = { index: idx, name: t.text };
    }
    refs.push(ref);
    out += sql.slice(pos, t.start) + "?";
    pos = t.end;
  }
  out += sql.slice(pos);
  return { sql: out, refs, maxIndex };
}
