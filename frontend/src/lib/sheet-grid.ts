import type { SheetCell, SheetPivotDef, SheetView } from "./agent";

/**
 * The pure half of the sheet grid: cell addresses, what typed text becomes, clipboard
 * and CSV text, and the edit that undoes another.
 */

export type ColumnType = SheetView["columns"][number]["type"];
export type Column = SheetView["columns"][number];

/** What the server takes to change a sheet's rows, all or none. */
export type SheetEdit = {
  add?: Record<string, unknown>[];
  update?: { id: number; values: Record<string, unknown> }[];
  remove?: number[];
};

export type NumberFormat = NonNullable<Column["format"]>;

/** One change to a sheet's columns, as the server takes it. */
export type ColumnChange =
  | {
      op: "add";
      name: string;
      type: ColumnType;
      before?: string;
      formula?: string;
      options?: string[];
      format?: NumberFormat;
    }
  | { op: "rename"; column: string; to: string }
  | { op: "retype"; column: string; type: ColumnType; required?: boolean; options?: string[] }
  | { op: "remove"; column: string }
  | { op: "move"; column: string; before?: string }
  | { op: "format"; column: string; format: NumberFormat | null }
  | { op: "set_formula"; column: string; formula: string }
  | { op: "clear_formula"; column: string };

/** What the server takes to change a sheet's columns and summaries. */
export type StructureEdit = {
  columns?: ColumnChange[];
  summaries?: { set?: { name: string; formula: string }[]; remove?: string[] };
  pivots?: { set?: SheetPivotDef[]; remove?: string[] };
};

/** Spreadsheet column letters for a 0-based index: 0 → A, 26 → AA. */
export function letters(i: number): string {
  let s = "";
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) {
    s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  }
  return s;
}

export const isComputed = (c: Column) => c.formula !== undefined;

/** True for an evaluation error such as "#DIV/0!". */
export const isError = (v: SheetCell) =>
  typeof v === "string" && /^#[A-Z0-9/]+[!?]?$/.test(v) && v !== "#";

/**
 * A cell as text to edit or copy: TRUE/FALSE for booleans, numbers unformatted, except
 * that a percent column's 0.18 reads 18%, as in Excel's formula bar.
 */
export function rawText(v: SheetCell, column?: Column): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
  if (typeof v === "number" && column?.format?.style === "percent") {
    return `${Number((v * 100).toPrecision(12))}%`;
  }
  return String(v);
}

const plainNumber = new Intl.NumberFormat(undefined, { maximumFractionDigits: 10 });
const formatters = new Map<string, Intl.NumberFormat>();

/** The Intl formatter for a column's number format, made once per format. */
function formatterFor(f: NumberFormat): Intl.NumberFormat {
  const key = JSON.stringify(f);
  let out = formatters.get(key);
  if (!out) {
    const digits =
      f.decimals !== undefined
        ? { minimumFractionDigits: f.decimals, maximumFractionDigits: f.decimals }
        : f.style === "currency"
          ? {}
          : { maximumFractionDigits: 10 };
    try {
      out = new Intl.NumberFormat(undefined, {
        style: f.style === "number" ? "decimal" : f.style,
        ...(f.style === "currency" ? { currency: f.currency } : {}),
        ...digits,
      });
    } catch {
      out = plainNumber;
    }
    formatters.set(key, out);
  }
  return out;
}

/** A cell as the grid draws it: numbers in their column's format. */
export function displayText(v: SheetCell, column?: Column): string {
  if (typeof v === "number") {
    return (column?.format ? formatterFor(column.format) : plainNumber).format(v);
  }
  return rawText(v);
}

/** Formats offered for a number column, with how 1234.5 would look in each. */
export function formatChoices(currency: string): { label: string; format: NumberFormat | null }[] {
  return [
    { label: "Plain", format: null },
    { label: "Whole number", format: { style: "number", decimals: 0 } },
    { label: "2 decimals", format: { style: "number", decimals: 2 } },
    { label: `Currency (${currency})`, format: { style: "currency", currency } },
    { label: "Percent", format: { style: "percent" } },
  ];
}

/** Two formats are the same choice. */
export const sameFormat = (a?: NumberFormat | null, b?: NumberFormat | null) =>
  JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

function ymd(y: number, m: number, d: number): string | null {
  const t = new Date(Date.UTC(y, m - 1, d));
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== m - 1 || t.getUTCDate() !== d) return null;
  return t.toISOString().slice(0, 10);
}

/**
 * True when typed text is a formula: it starts with "=" and has more after it. Typed
 * into a column, it becomes that column's formula, as an Excel table does.
 */
export const isFormulaText = (text: string) => /^=\s*\S/.test(text.trim());

/** A typed date as yyyy-mm-dd, or null when it does not read as one. */
export function parseDate(text: string, monthFirst: boolean): string | null {
  const t = text.trim();
  const iso = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(t);
  if (iso) return ymd(+iso[1], +iso[2], +iso[3]);
  const short = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})$/.exec(t);
  if (short) {
    const y = short[3].length === 2 ? 2000 + +short[3] : +short[3];
    const [m, d] = monthFirst ? [+short[1], +short[2]] : [+short[2], +short[1]];
    return ymd(y, m, d);
  }
  if (/^today$/i.test(t)) {
    const now = new Date();
    return ymd(now.getFullYear(), now.getMonth() + 1, now.getDate());
  }
  // "28 Nov 2026", "November 28, 2026": a month written out, with its year.
  if (/[a-z]/i.test(t) && /\d{4}/.test(t)) {
    const ms = Date.parse(t);
    if (!Number.isNaN(ms)) {
      const d = new Date(ms);
      return ymd(d.getFullYear(), d.getMonth() + 1, d.getDate());
    }
  }
  return null;
}

/**
 * What typed text is sent as for a column of `type`. Text that does not read as the
 * type is sent as it is, and the server says what it wants instead.
 */
export function parseInput(
  type: ColumnType,
  text: string,
  monthFirst = false,
  format?: NumberFormat
): unknown {
  const t = text.trim();
  if (t === "") return null;
  if (type === "number") {
    const s0 = t.replace(/[₹$€£,\s]/g, "");
    // In a percent column a bare 18 means 18%, as in Excel.
    const s = format?.style === "percent" && !s0.endsWith("%") && s0 !== "" ? `${s0}%` : s0;
    const pct = s.endsWith("%");
    const core = pct ? s.slice(0, -1) : s;
    if (/^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(core)) {
      const n = Number(core);
      return pct ? Number((n / 100).toPrecision(12)) : n;
    }
    return t;
  }
  if (type === "bool") {
    const l = t.toLowerCase();
    if (["true", "yes", "y", "1", "x", "✓"].includes(l)) return true;
    if (["false", "no", "n", "0"].includes(l)) return false;
    return t;
  }
  if (type === "date") return parseDate(t, monthFirst) ?? t;
  return t;
}

/** Clipboard text from spreadsheets: tab-separated, quoted where a cell holds a tab or line. */
export function parseTsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  let i = 0;
  const body = text.replace(/\r\n?/g, "\n");
  while (i < body.length) {
    const ch = body[i];
    if (quoted) {
      if (ch === '"' && body[i + 1] === '"') {
        cell += '"';
        i += 2;
        continue;
      }
      if (ch === '"') quoted = false;
      else cell += ch;
      i++;
      continue;
    }
    if (ch === '"' && cell === "") quoted = true;
    else if (ch === "\t") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
    i++;
  }
  if (cell !== "" || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

const tsvCell = (s: string) => (/[\t\n"]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
export const toTsv = (rows: string[][]) =>
  rows.map((r) => r.map(tsvCell).join("\t")).join("\n");

const csvCell = (s: string) => (/[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);

/** The whole sheet as CSV: a header of column names, then every row. */
export function sheetCsv(sheet: SheetView): string {
  // Plain values, so another spreadsheet reads 0.18 and not "18%".
  const lines = [sheet.columns.map((c) => csvCell(c.name)).join(",")];
  for (const r of sheet.rows) {
    lines.push(sheet.columns.map((c) => csvCell(rawText(r.values[c.name] ?? null))).join(","));
  }
  return `${lines.join("\r\n")}\r\n`;
}

/** A row's typed-in values: what re-adding it takes. */
function inputsOf(sheet: SheetView, values: Record<string, SheetCell>): Record<string, unknown> {
  return Object.fromEntries(
    sheet.columns.filter((c) => !isComputed(c)).map((c) => [c.name, values[c.name] ?? null])
  );
}

/**
 * The edit that takes the sheet from `after` back to `before`, where `edit` took it
 * forward: removed rows added again, added rows removed, changed cells set back.
 */
export function inverseEdit(before: SheetView, after: SheetView, edit: SheetEdit): SheetEdit {
  const was = new Map(before.rows.map((r) => [r.id, r]));
  const now = new Set(after.rows.map((r) => r.id));
  const add = before.rows.filter((r) => !now.has(r.id)).map((r) => inputsOf(before, r.values));
  const remove = after.rows.filter((r) => !was.has(r.id)).map((r) => r.id);
  const update = (edit.update ?? [])
    .filter((u) => was.has(u.id) && now.has(u.id))
    .map((u) => ({
      id: u.id,
      values: Object.fromEntries(
        Object.keys(u.values).map((k) => [k, was.get(u.id)!.values[k] ?? null])
      ),
    }));
  return { add, update, remove };
}

/** One step of an undo or redo: a change to rows, or to columns, summaries and pivots. */
export type Step = { rows: SheetEdit } | { structure: StructureEdit };

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** A column's values back as they were in `before`, for the rows that had one. */
function restoreValues(before: SheetView, name: string): Step[] {
  const update = before.rows
    .filter((r) => (r.values[name] ?? null) !== null)
    .map((r) => ({ id: r.id, values: { [name]: r.values[name] } }));
  return update.length ? [{ rows: { update } }] : [];
}

/** The steps that undo one column change, worked out from the sheet before it. */
function undoColumn(before: SheetView, change: ColumnChange): Step[] {
  const cols = before.columns;
  const at = (name: string) => cols.findIndex((c) => same(c.name, name));
  const col = "column" in change ? cols[at(change.column)] : undefined;
  const columns = (...changes: ColumnChange[]): Step => ({ structure: { columns: changes } });
  switch (change.op) {
    case "add":
      return [columns({ op: "remove", column: change.name })];
    case "rename":
      return [columns({ op: "rename", column: change.to, to: col!.name })];
    case "move": {
      const next = cols[at(change.column) + 1]?.name;
      return [columns({ op: "move", column: col!.name, ...(next ? { before: next } : {}) })];
    }
    case "format":
      return [columns({ op: "format", column: col!.name, format: col!.format ?? null })];
    case "set_formula":
      return [
        columns(
          isComputed(col!)
            ? { op: "set_formula", column: col!.name, formula: col!.formula! }
            : { op: "clear_formula", column: col!.name }
        ),
      ];
    case "clear_formula":
      return [columns({ op: "set_formula", column: col!.name, formula: col!.formula! })];
    case "retype":
      return [
        columns({
          op: "retype",
          column: col!.name,
          type: col!.type,
          required: col!.required,
          ...(col!.options ? { options: col!.options } : {}),
        }),
        ...(isComputed(col!) ? [] : restoreValues(before, col!.name)),
      ];
    case "remove": {
      const c = col!;
      const next = cols[at(c.name) + 1]?.name;
      // Added back without "required", its values put back, and only then required, as
      // a required column cannot be added to rows that have no value for it yet.
      return [
        columns({
          op: "add",
          name: c.name,
          type: c.type,
          ...(next ? { before: next } : {}),
          ...(c.formula !== undefined ? { formula: c.formula } : {}),
          ...(c.options ? { options: c.options } : {}),
          ...(c.format ? { format: c.format } : {}),
        }),
        ...(isComputed(c) ? [] : restoreValues(before, c.name)),
        ...(c.required ? [columns({ op: "retype", column: c.name, type: c.type, required: true })] : []),
      ];
    }
  }
}

/**
 * Named things (summaries or pivots) back as they were: each one set is removed if it
 * is new or set back if it was there, and each one removed is set back.
 */
function undoNamed<T extends { name: string }>(
  was: T[],
  change: { set?: { name: string }[]; remove?: string[] } | undefined
): { set: T[]; remove: string[] } | null {
  if (!change) return null;
  const find = (name: string) => was.find((x) => same(x.name, name));
  const set: T[] = [];
  const remove: string[] = [];
  for (const s of change.set ?? []) {
    const old = find(s.name);
    if (old) set.push(old);
    else remove.push(s.name.trim());
  }
  for (const name of change.remove ?? []) {
    const old = find(name);
    if (old) set.push(old);
  }
  return { set, remove };
}

/**
 * The steps that take a sheet back from a structure change to `before`: column changes
 * undone last to first, then the summaries and pivots set back.
 */
export function inverseStructure(before: SheetView, edit: StructureEdit): Step[] {
  const steps: Step[] = [];
  const summaries = undoNamed(
    before.summaries.map(({ name, formula }) => ({ name, formula })),
    edit.summaries
  );
  const pivots = undoNamed(
    (before.pivots ?? []).map(({ result: _r, ...def }) => def),
    edit.pivots
  );
  if (summaries || pivots) {
    steps.push({
      structure: {
        ...(summaries ? { summaries } : {}),
        ...(pivots ? { pivots } : {}),
      },
    });
  }
  // With more than one column change, each is undone against the sheet before the batch:
  // exact for the single changes the grid sends.
  for (const change of [...(edit.columns ?? [])].reverse()) {
    steps.push(...undoColumn(before, change));
  }
  return steps;
}

export const isEmptyEdit = (e: SheetEdit) =>
  !e.add?.length && !e.update?.length && !e.remove?.length;
