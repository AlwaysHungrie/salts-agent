import type { SheetCell, SheetView } from "./agent";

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

/** A cell as text to edit or copy: TRUE/FALSE for booleans, numbers unformatted. */
export function rawText(v: SheetCell): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
  return String(v);
}

const numberFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 10 });

/** A cell as the grid draws it. */
export function displayText(v: SheetCell): string {
  if (typeof v === "number") return numberFormat.format(v);
  return rawText(v);
}

function ymd(y: number, m: number, d: number): string | null {
  const t = new Date(Date.UTC(y, m - 1, d));
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== m - 1 || t.getUTCDate() !== d) return null;
  return t.toISOString().slice(0, 10);
}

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
export function parseInput(type: ColumnType, text: string, monthFirst = false): unknown {
  const t = text.trim();
  if (t === "") return null;
  if (type === "number") {
    const s = t.replace(/[₹$€£,\s]/g, "");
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

export const isEmptyEdit = (e: SheetEdit) =>
  !e.add?.length && !e.update?.length && !e.remove?.length;
