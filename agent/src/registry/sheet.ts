import {
  DetailedCellError,
  HyperFormula,
  type ConfigParams,
  type RawCellContent,
} from "hyperformula";

/**
 * Sheets: lists of kind "sheet", a small spreadsheet of typed columns. Rows hold input
 * values only; computed columns and named summaries are formulas, evaluated by
 * HyperFormula on every read from the stored rows. No engine outlives a call.
 *
 * The model names columns and never writes cell addresses. A computed column is a
 * row-level expression (`qty * price - courier`); a summary is a whole-sheet value
 * (`SUM(profit)`), in which a column name stands for the whole column. A computed column
 * may also use a summary by name, which makes a summary such as `tax_rate = 0.18` a
 * named constant the whole sheet shares. Both are translated here to cell references on
 * a scratch workbook: one "Data" sheet with a column per sheet column and a row per row,
 * and one "Summary" sheet with a cell per summary.
 */

export type ColumnType = "text" | "number" | "date" | "bool" | "choice";
export const COLUMN_TYPES: readonly ColumnType[] = ["text", "number", "date", "bool", "choice"];

/**
 * How a number column is shown: plain with a fixed number of decimals, as money in a
 * currency (ISO 4217 code), or as a percentage (0.18 shows as 18%). Display only: the
 * stored value and every formula see the plain number.
 */
export type NumberFormat = {
  style: "number" | "currency" | "percent";
  decimals?: number;
  currency?: string;
};
export const FORMAT_STYLES: readonly NumberFormat["style"][] = ["number", "currency", "percent"];

/** A column as stored. `id` keys the row data, so a rename leaves rows untouched. */
export type SheetColumn = {
  id: number;
  name: string;
  type: ColumnType;
  required: boolean;
  options?: string[];
  formula?: string;
  format?: NumberFormat;
};

/** A column as the model and the web view see it. */
export type SheetColumnView = Omit<SheetColumn, "id">;

export type SheetSummaryDef = { name: string; formula: string };

/** A cell's value. Evaluation errors are their spreadsheet strings: "#DIV/0!", "#VALUE!". */
export type Cell = string | number | boolean | null;

/** A row as stored: input values by column id. */
export type StoredRow = { id: number; data: Record<string, Cell> };

/** A row as read: every column's value by column name, computed ones evaluated. */
export type SheetRow = { id: number; values: Record<string, Cell> };

/** A sheet with its rows evaluated: what the web view shows. */
export type SheetView = {
  columns: SheetColumnView[];
  summaries: { name: string; formula: string; value: Cell }[];
  rows: SheetRow[];
  /** Saved pivots, each grouped and totalled over every row as the sheet now stands. */
  pivots: SheetPivotView[];
};

/**
 * A saved pivot: the sheet's rows grouped by one column (a date column by day, week,
 * month or year) with aggregates over others, kept on the sheet so it stays current.
 * Worked out in code from the evaluated rows, as query_sheet is.
 */
export type SheetPivot = {
  name: string;
  group_by: string;
  period?: Period;
  aggregates: Aggregate[];
};

/** A pivot with its table as the sheet now stands. */
export type SheetPivotView = SheetPivot & { result: QueryResult };

/** The ceilings a sheet write is checked against, from the deployment settings. */
export type SheetLimits = {
  columns: number;
  rows: number;
  summaries: number;
  formula_chars: number;
  cell_chars: number;
  page_rows: number;
};

export type FilterOp = "=" | "!=" | "<" | "<=" | ">" | ">=" | "contains";
export const FILTER_OPS: readonly FilterOp[] = ["=", "!=", "<", "<=", ">", ">=", "contains"];
export type RowFilter = { column: string; op: FilterOp; value: string | number | boolean };
export type DateRange = { column?: string; from?: string; to?: string };

export type AggregateFn = "sum" | "count" | "avg" | "min" | "max";
export const AGGREGATE_FNS: readonly AggregateFn[] = ["sum", "count", "avg", "min", "max"];
export type Aggregate = { fn: AggregateFn; column?: string };
export type Period = "day" | "week" | "month" | "year";
export const PERIODS: readonly Period[] = ["day", "week", "month", "year"];

/**
 * The functions a formula may call: the ones people reach for in Excel, minus those
 * that spill into many cells (UNIQUE, FILTER, SORT), which a column or summary cannot hold.
 */
export const FORMULA_FUNCTIONS: readonly string[] = [
  // Aggregates and conditional aggregates.
  "SUM",
  "SUMIF",
  "SUMIFS",
  "SUMPRODUCT",
  "PRODUCT",
  "AVERAGE",
  "AVERAGEIF",
  "MEDIAN",
  "MIN",
  "MAX",
  "MINIFS",
  "MAXIFS",
  "LARGE",
  "SMALL",
  "STDEV",
  "COUNT",
  "COUNTA",
  "COUNTBLANK",
  "COUNTIF",
  "COUNTIFS",
  // Conditions and checks.
  "IF",
  "IFS",
  "IFERROR",
  "SWITCH",
  "CHOOSE",
  "AND",
  "OR",
  "NOT",
  "XOR",
  "ISBLANK",
  "ISNUMBER",
  "ISTEXT",
  "ISERROR",
  // Lookups, over whole columns in a summary.
  "XLOOKUP",
  "VLOOKUP",
  "INDEX",
  "MATCH",
  // Arithmetic and rounding.
  "ROUND",
  "ROUNDUP",
  "ROUNDDOWN",
  "MROUND",
  "CEILING",
  "FLOOR",
  "ABS",
  "INT",
  "MOD",
  "POWER",
  "SQRT",
  // Text.
  "CONCATENATE",
  "TEXTJOIN",
  "LEFT",
  "RIGHT",
  "MID",
  "LEN",
  "UPPER",
  "LOWER",
  "PROPER",
  "TRIM",
  "SUBSTITUTE",
  "FIND",
  "SEARCH",
  "EXACT",
  "TEXT",
  "VALUE",
  // Dates.
  "DATE",
  "TODAY",
  "YEAR",
  "MONTH",
  "DAY",
  "WEEKDAY",
  "WEEKNUM",
  "ISOWEEKNUM",
  "EOMONTH",
  "EDATE",
  "DAYS",
  "DATEDIF",
  "NETWORKDAYS",
  "WORKDAY",
  // Money.
  "PMT",
  "FV",
  "PV",
  "NPV",
  "RATE",
];
const ALLOWED = new Set(FORMULA_FUNCTIONS);

const HF_CONFIG: Partial<ConfigParams> = {
  licenseKey: "gpl-v3",
  // Lets a summary do row-wise maths over whole columns: SUM(qty * price).
  useArrayArithmetic: true,
  // Dates in criteria strings ("<2026-11-01") read the way the model writes them.
  dateFormats: ["YYYY-MM-DD"],
};

/** Day 0 of HyperFormula's date serials (its default `nullDate`). */
const EPOCH = Date.UTC(1899, 11, 30);
const DAY_MS = 86_400_000;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** An ISO yyyy-mm-dd date, or null when the text is not a real calendar date. */
export function isoDate(text: string): string | null {
  const m = ISO_DATE.exec(text.trim());
  if (!m) return null;
  const t = Date.UTC(+m[1], +m[2] - 1, +m[3]);
  return new Date(t).toISOString().slice(0, 10) === `${m[1]}-${m[2]}-${m[3]}`
    ? `${m[1]}-${m[2]}-${m[3]}`
    : null;
}
const toSerial = (iso: string) => {
  const m = ISO_DATE.exec(iso)!;
  return (Date.UTC(+m[1], +m[2] - 1, +m[3]) - EPOCH) / DAY_MS;
};
const fromSerial = (n: number) =>
  new Date(EPOCH + Math.floor(n) * DAY_MS).toISOString().slice(0, 10);

/** A number as the model reads it: float noise from sums dropped (0.1 + 0.2 = 0.3). */
export const tidy = (n: number) => (Number.isFinite(n) ? Number(n.toPrecision(12)) : n);

const lower = (s: string) => s.toLowerCase();

/** Spreadsheet column letters for a 0-based index: 0 → A, 26 → AA. */
function letters(i: number): string {
  let s = "";
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) {
    s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  }
  return s;
}

/** Throw a list of problems as one message the model can act on. */
function fail(problems: string[]): never {
  const shown = problems.slice(0, 8);
  const more =
    problems.length > shown.length ? `\n…and ${problems.length - shown.length} more` : "";
  throw new Error(`${shown.join("\n")}${more}`);
}

// ---------------------------------------------------------------- formulas

type Token = { kind: "string" | "number" | "name" | "function" | "other"; text: string };

/**
 * Split a formula into the pieces this module rewrites: names (columns, summaries) and
 * function calls. HyperFormula parses and validates the formula itself; this only finds
 * the words, skipping string literals, so a column name can be swapped for its cells.
 */
function tokens(formula: string): Token[] {
  const out: Token[] = [];
  const re =
    /"(?:[^"]|"")*"|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?|[A-Za-z_][A-Za-z0-9_.]*|\s+|[\s\S]/g;
  for (const [text] of formula.matchAll(re)) {
    if (text.startsWith('"')) out.push({ kind: "string", text });
    else if (/^[\d.]/.test(text) && text !== ".") out.push({ kind: "number", text });
    else if (/^[A-Za-z_]/.test(text)) out.push({ kind: "name", text });
    else out.push({ kind: "other", text });
  }
  // A name followed by "(" is a function call.
  for (let i = 0; i < out.length; i++) {
    if (out[i].kind !== "name") continue;
    let j = i + 1;
    while (j < out.length && out[j].kind === "other" && /^\s+$/.test(out[j].text)) j++;
    if (out[j]?.text === "(") out[i].kind = "function";
  }
  return out;
}

const isLiteralName = (t: string) => /^(true|false)$/i.test(t);

/** A formula as stored: trimmed, without a leading "=". */
export function cleanFormula(formula: string): string {
  return formula.trim().replace(/^=\s*/, "");
}

/**
 * Check one formula's shape and return the names it refers to (lower case). `known` maps
 * every name it may use to what it is.
 */
function checkFormula(
  owner: string,
  formula: string,
  known: Map<string, string>,
  limits: SheetLimits,
  hf: HyperFormula
): string[] {
  const where = `the formula for ${owner}`;
  if (!formula) fail([`${where} is empty`]);
  if (formula.length > limits.formula_chars) {
    fail([`${where} is ${formula.length} characters; the limit is ${limits.formula_chars}`]);
  }
  const problems: string[] = [];
  const refs: string[] = [];
  for (const t of tokens(formula)) {
    if (t.kind === "function") {
      if (!ALLOWED.has(t.text.toUpperCase())) {
        problems.push(
          `${where} calls ${t.text}(), which is not allowed. Allowed functions: ${FORMULA_FUNCTIONS.join(", ")}`
        );
      }
    } else if (t.kind === "name") {
      if (isLiteralName(t.text)) continue;
      if (!known.has(lower(t.text))) {
        problems.push(
          `${where} uses "${t.text}", which is not a column or summary${known.size ? `; it may use: ${[...new Set(known.values())].join(", ")}` : ""}`
        );
      } else refs.push(lower(t.text));
    } else if (t.kind === "other" && /[$!:{}[\]#@';\\]/.test(t.text)) {
      problems.push(
        `${where} contains "${t.text}". Formulas name columns and summaries (qty * price) and never use cell references, sheet names or array literals`
      );
    }
  }
  if (problems.length) fail([...new Set(problems)]);
  if (!hf.validateFormula(`=${formula}`)) {
    fail([`${where} is not a valid formula: check its brackets, commas and quotes`]);
  }
  return refs;
}

/** The first cycle among `deps` (name → names it uses), as a path, or null. */
function findCycle(deps: Map<string, string[]>): string[] | null {
  const state = new Map<string, "open" | "done">();
  const path: string[] = [];
  const visit = (n: string): string[] | null => {
    if (state.get(n) === "done") return null;
    if (state.get(n) === "open") return [...path.slice(path.indexOf(n)), n];
    state.set(n, "open");
    path.push(n);
    for (const d of deps.get(n) ?? []) {
      if (!deps.has(d)) continue;
      const found = visit(d);
      if (found) return found;
    }
    path.pop();
    state.set(n, "done");
    return null;
  };
  for (const n of deps.keys()) {
    const found = visit(n);
    if (found) return found;
  }
  return null;
}

/** A column or summary name: a plain identifier that cannot be read as a cell address. */
function checkName(name: string, what: string, hf: HyperFormula): string | null {
  if (!/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(name)) {
    return `${what} name "${name}" is not allowed: use letters, digits and underscores, starting with a letter, at most 40 characters (e.g. unit_price)`;
  }
  if (isLiteralName(name) || !hf.isItPossibleToAddNamedExpression(name, "=1")) {
    return `${what} name "${name}" reads as a cell address or a constant; choose another (e.g. ${name}_n or item_${name})`;
  }
  return null;
}

/**
 * Check a sheet's whole definition: names, types, options and formulas, cycles
 * included. Throws every problem at once.
 */
export function checkDefinition(
  columns: SheetColumn[],
  summaries: SheetSummaryDef[],
  limits: SheetLimits
): void {
  const problems: string[] = [];
  if (columns.length === 0) problems.push("a sheet needs at least one column");
  if (columns.length > limits.columns) {
    problems.push(
      `a sheet may have at most ${limits.columns} columns (this would have ${columns.length})`
    );
  }
  if (summaries.length > limits.summaries) {
    problems.push(
      `a sheet may have at most ${limits.summaries} summaries (this would have ${summaries.length})`
    );
  }
  const hf = HyperFormula.buildEmpty(HF_CONFIG);
  try {
    const seen = new Set<string>();
    for (const [what, name] of [
      ...columns.map((c) => ["column", c.name] as const),
      ...summaries.map((s) => ["summary", s.name] as const),
    ]) {
      const bad = checkName(name, what, hf);
      if (bad) problems.push(bad);
      if (seen.has(lower(name)))
        problems.push(`the name "${name}" is used twice; names are unique, whatever their case`);
      seen.add(lower(name));
    }
    for (const c of columns) {
      if (!COLUMN_TYPES.includes(c.type)) {
        problems.push(
          `column ${c.name} has type "${c.type}"; types are ${COLUMN_TYPES.join(", ")}`
        );
      }
      if (c.type === "choice") {
        const opts = c.options ?? [];
        if (opts.length === 0) problems.push(`choice column ${c.name} needs its options`);
        if (new Set(opts.map(lower)).size !== opts.length)
          problems.push(`column ${c.name} lists an option twice`);
        if (opts.some((o) => !o.trim() || o.length > limits.cell_chars)) {
          problems.push(
            `column ${c.name}'s options must be non-empty and at most ${limits.cell_chars} characters`
          );
        }
      } else if (c.options?.length) {
        problems.push(`column ${c.name} is ${c.type}; only a choice column has options`);
      }
      if (c.format !== undefined) {
        const bad = formatProblem(c.format);
        if (c.type !== "number")
          problems.push(`column ${c.name} is ${c.type}; only a number column has a format`);
        else if (bad) problems.push(`column ${c.name}'s format: ${bad}`);
      }
      if (c.formula !== undefined) {
        if (c.type === "choice")
          problems.push(`computed column ${c.name} cannot be a choice; use text`);
        if (c.required)
          problems.push(
            `computed column ${c.name} cannot be required; it is always filled by its formula`
          );
      }
    }
    if (problems.length) fail(problems);

    // Computed columns see the row's columns and the summaries; summaries see the
    // columns whole and the other summaries.
    const allNames = new Map([
      ...columns.map((c) => [lower(c.name), c.name] as const),
      ...summaries.map((s) => [lower(s.name), s.name] as const),
    ]);
    const deps = new Map<string, string[]>();
    for (const c of columns) {
      if (c.formula === undefined) continue;
      deps.set(lower(c.name), checkFormula(`column ${c.name}`, c.formula, allNames, limits, hf));
    }
    for (const s of summaries) {
      deps.set(lower(s.name), checkFormula(`summary ${s.name}`, s.formula, allNames, limits, hf));
    }
    const cycle = findCycle(deps);
    if (cycle) {
      const named = cycle.map((n) => allNames.get(n) ?? n);
      fail([
        named.length === 2
          ? `${named[0]} refers to itself`
          : `these formulas refer to each other in a circle: ${named.join(" → ")}`,
      ]);
    }
  } finally {
    hf.destroy();
  }
}

/** What is wrong with a number format, or null when it is fine. */
function formatProblem(f: NumberFormat): string | null {
  if (typeof f !== "object" || f === null) return "give {style, decimals?, currency?}";
  if (!FORMAT_STYLES.includes(f.style)) return `style is one of ${FORMAT_STYLES.join(", ")}`;
  if (
    f.decimals !== undefined &&
    !(Number.isInteger(f.decimals) && f.decimals >= 0 && f.decimals <= 6)
  ) {
    return "decimals is a whole number from 0 to 6";
  }
  if (f.style === "currency" && !/^[A-Z]{3}$/.test(f.currency ?? "")) {
    return "a currency format needs its three-letter code, e.g. INR or USD";
  }
  if (f.style !== "currency" && f.currency !== undefined) {
    return "only a currency format has a currency";
  }
  return null;
}

/**
 * A formula with one name swapped for another wherever it is used as a name: what a
 * rename does to every formula on the sheet, as in Excel.
 */
export function renameInFormula(formula: string, from: string, to: string): string {
  return tokens(formula)
    .map((t) => (t.kind === "name" && lower(t.text) === lower(from) ? to : t.text))
    .join("");
}

/** True when a formula uses `name` (any case). */
export function formulaUses(formula: string, name: string): boolean {
  return tokens(formula).some((t) => t.kind === "name" && lower(t.text) === lower(name));
}

// ---------------------------------------------------------------- values

/**
 * One input value made into what is stored for `column`, or a message saying what was
 * wrong and what is allowed. Empty values become null.
 */
export function coerce(
  column: SheetColumn,
  raw: unknown,
  cellChars: number
): { value: Cell } | { error: string } {
  if (raw === null || raw === undefined || (typeof raw === "string" && raw.trim() === "")) {
    return column.required ? { error: `${column.name} is required` } : { value: null };
  }
  const shown = JSON.stringify(raw);
  switch (column.type) {
    case "number": {
      if (typeof raw === "number" && Number.isFinite(raw)) return { value: raw };
      if (typeof raw === "string" && /^-?(\d+(\.\d+)?|\.\d+)$/.test(raw.trim()))
        return { value: Number(raw) };
      return {
        error: `${column.name} must be a plain number such as 150 or 12.5 (no currency signs, units or commas), got ${shown}`,
      };
    }
    case "date": {
      const iso = typeof raw === "string" ? isoDate(raw) : null;
      return iso
        ? { value: iso }
        : {
            error: `${column.name} must be a date written yyyy-mm-dd, such as 2026-11-28, got ${shown}`,
          };
    }
    case "bool": {
      if (typeof raw === "boolean") return { value: raw };
      if (raw === 1 || raw === 0) return { value: raw === 1 };
      const t = typeof raw === "string" ? lower(raw.trim()) : "";
      if (t === "true" || t === "yes") return { value: true };
      if (t === "false" || t === "no") return { value: false };
      return { error: `${column.name} must be true or false, got ${shown}` };
    }
    case "choice": {
      const t = typeof raw === "string" || typeof raw === "number" ? String(raw).trim() : "";
      const hit = (column.options ?? []).find((o) => lower(o) === lower(t));
      return hit !== undefined
        ? { value: hit }
        : {
            error: `${column.name} must be one of: ${(column.options ?? []).join(", ")}; got ${shown}`,
          };
    }
    default: {
      if (typeof raw === "object") return { error: `${column.name} must be text, got ${shown}` };
      const t = String(raw).trim();
      return t.length > cellChars
        ? { error: `${column.name} may be at most ${cellChars} characters (got ${t.length})` }
        : { value: t };
    }
  }
}

/** What HyperFormula is handed for a stored input value. Text is quoted so "=x" stays text. */
function engineValue(column: SheetColumn, value: Cell): RawCellContent {
  if (value === null) return null;
  if (column.type === "date" && typeof value === "string" && isoDate(value)) return toSerial(value);
  if (column.type === "text" || column.type === "choice") return `'${String(value)}`;
  return value;
}

/** A computed cell as read: errors as their strings, dates of a date column as yyyy-mm-dd. */
function readValue(column: SheetColumn | null, value: unknown): Cell {
  if (value instanceof DetailedCellError) return value.value;
  if (value === undefined || value === null) return null;
  if (typeof value === "number") {
    if (column?.type === "date") return fromSerial(value);
    if (column?.type === "bool") return value !== 0;
    return tidy(value);
  }
  return value as Cell;
}

/** Rewrite a formula's names: `resolve` gives each name's cell reference. */
function translate(formula: string, resolve: (name: string) => string): string {
  return tokens(formula)
    .map((t) => (t.kind === "name" && !isLiteralName(t.text) ? resolve(lower(t.text)) : t.text))
    .join("");
}

/**
 * Evaluate a sheet: every row with its computed columns, and every summary. Built from
 * the stored rows on each call and thrown away after.
 */
export function evaluate(
  columns: SheetColumn[],
  summaries: SheetSummaryDef[],
  rows: StoredRow[]
): { rows: SheetRow[]; summaries: Record<string, Cell> } {
  const n = Math.max(rows.length, 1);
  const index = new Map(columns.map((c, i) => [lower(c.name), i]));
  const summaryIndex = new Map(summaries.map((s, i) => [lower(s.name), i]));
  const summaryCell = (name: string) => `Summary!$${letters(summaryIndex.get(name)!)}$1`;
  const data: RawCellContent[][] = rows.map((row, r) =>
    columns.map((c) =>
      c.formula !== undefined
        ? `=${translate(c.formula, (name) =>
            index.has(name) ? `${letters(index.get(name)!)}${r + 1}` : summaryCell(name)
          )}`
        : engineValue(c, row.data[String(c.id)] ?? null)
    )
  );
  // An empty sheet still has its column ranges, one blank row long, so SUM(qty) is 0.
  if (data.length === 0) data.push(columns.map(() => null));
  const summaryRow = summaries.map(
    (s) =>
      `=${translate(s.formula, (name) =>
        index.has(name)
          ? `Data!$${letters(index.get(name)!)}$1:$${letters(index.get(name)!)}$${n}`
          : summaryCell(name)
      )}`
  );
  const hf = HyperFormula.buildFromSheets(
    { Data: data, Summary: summaryRow.length ? [summaryRow] : [] },
    HF_CONFIG
  );
  try {
    const values = hf.getSheetValues(0);
    const evaluated = rows.map((row, r) => ({
      id: row.id,
      values: Object.fromEntries(
        columns.map((c, i) => [
          c.name,
          c.formula !== undefined ? readValue(c, values[r]?.[i]) : (row.data[String(c.id)] ?? null),
        ])
      ),
    }));
    const summaryValues = Object.fromEntries(
      summaries.map((s, i) => {
        const at = { sheet: 1, row: 0, col: i };
        // A summary that comes to a whole column rather than one value.
        if (hf.isCellPartOfArray(at) && rows.length > 1) return [s.name, "#VALUE!"];
        return [s.name, readValue(null, hf.getCellValue(at))];
      })
    );
    return { rows: evaluated, summaries: summaryValues };
  } finally {
    hf.destroy();
  }
}

/** True for an evaluation error string such as "#DIV/0!". */
export const isError = (v: Cell): boolean =>
  typeof v === "string" && /^#[A-Z0-9/]+[!?]?$/.test(v) && v !== "#";

// ---------------------------------------------------------------- reading

/** The column `name` refers to (any case), or a message naming the columns there are. */
export function columnNamed(columns: SheetColumn[], name: string): SheetColumn {
  const hit = columns.find((c) => lower(c.name) === lower(name.trim()));
  if (!hit)
    fail([
      `there is no column "${name}"; the columns are: ${columns.map((c) => c.name).join(", ")}`,
    ]);
  return hit;
}

/** How a column's values compare: as numbers, as yyyy-mm-dd text, as booleans or as text. */
function compareAs(c: SheetColumn): "number" | "date" | "bool" | "text" {
  return c.type === "number"
    ? "number"
    : c.type === "date"
      ? "date"
      : c.type === "bool"
        ? "bool"
        : "text";
}

/** Keep the rows matching `filter` and inside `range`. */
export function filterRows(
  columns: SheetColumn[],
  rows: SheetRow[],
  filter?: RowFilter,
  range?: DateRange
): SheetRow[] {
  let out = rows;
  if (filter) {
    const c = columnNamed(columns, filter.column);
    if (!FILTER_OPS.includes(filter.op))
      fail([`filter op "${filter.op}" is not one of ${FILTER_OPS.join(" ")}`]);
    const kind = compareAs(c);
    let want: string | number | boolean = filter.value;
    if (filter.op !== "contains") {
      if (kind === "number") {
        want = Number(filter.value);
        if (!Number.isFinite(want)) fail([`${c.name} is a number column; filter it with a number`]);
      } else if (kind === "date") {
        const iso = isoDate(String(filter.value));
        if (!iso) fail([`${c.name} is a date column; filter it with a yyyy-mm-dd date`]);
        want = iso;
      } else if (kind === "bool") {
        const t = lower(String(filter.value));
        if (!["true", "false", "yes", "no"].includes(t))
          fail([`${c.name} is true/false; filter it with true or false`]);
        want = t === "true" || t === "yes";
      } else want = lower(String(filter.value));
    }
    out = out.filter((row) => matches(row.values[c.name] ?? null, filter.op, want, kind));
  }
  if (range && (range.from || range.to)) {
    const dated = columns.filter((c) => c.type === "date");
    const c = range.column ? columnNamed(columns, range.column) : dated[0];
    if (!c || c.type !== "date") {
      fail([
        dated.length
          ? `a date range needs a date column: ${dated.map((d) => d.name).join(", ")}`
          : "this sheet has no date column to take a range over",
      ]);
    }
    const from = range.from ? isoDate(range.from) : null;
    const to = range.to ? isoDate(range.to) : null;
    if ((range.from && !from) || (range.to && !to))
      fail(["date range bounds are yyyy-mm-dd dates"]);
    out = out.filter((row) => {
      const v = row.values[c.name];
      if (typeof v !== "string" || isError(v)) return false;
      return (!from || v >= from) && (!to || v <= to);
    });
  }
  return out;
}

function matches(v: Cell, op: FilterOp, want: string | number | boolean, kind: string): boolean {
  if (op === "contains") return v !== null && lower(String(v)).includes(lower(String(want)));
  if (v === null) return op === "!=" ? true : op === "=" && want === "";
  if (isError(v) && kind !== "text") return op === "!=";
  const a = kind === "text" ? lower(String(v)) : v;
  switch (op) {
    case "=":
      return a === want;
    case "!=":
      return a !== want;
    case "<":
      return a < want;
    case "<=":
      return a <= want;
    case ">":
      return a > want;
    case ">=":
      return a >= want;
  }
}

/** The Monday of a yyyy-mm-dd date's week. */
function weekOf(iso: string): string {
  const t = Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10));
  const dow = (new Date(t).getUTCDay() + 6) % 7;
  return new Date(t - dow * DAY_MS).toISOString().slice(0, 10);
}

/** A group's key for a value: dates bucketed by `period` when one is given. */
function groupKey(v: Cell, period?: Period): string {
  if (v === null) return "(blank)";
  if (period && typeof v === "string" && isoDate(v)) {
    if (period === "week") return `week of ${weekOf(v)}`;
    if (period === "month") return v.slice(0, 7);
    if (period === "year") return v.slice(0, 4);
  }
  return String(v);
}

/** One aggregate over a set of rows. An error cell makes the result that error, never 0. */
function aggregate(rows: SheetRow[], agg: Aggregate): Cell {
  if (agg.fn === "count") {
    return agg.column
      ? rows.filter((r) => r.values[agg.column!] !== null && r.values[agg.column!] !== undefined)
          .length
      : rows.length;
  }
  const nums: number[] = [];
  for (const r of rows) {
    const v = r.values[agg.column!];
    if (v === null || v === undefined) continue;
    if (isError(v)) return v;
    if (typeof v === "number") nums.push(v);
    else if (typeof v === "boolean") nums.push(v ? 1 : 0);
    else return "#VALUE!";
  }
  if (agg.fn === "sum") return tidy(nums.reduce((a, b) => a + b, 0));
  if (nums.length === 0) return agg.fn === "avg" ? "#DIV/0!" : null;
  if (agg.fn === "avg") return tidy(nums.reduce((a, b) => a + b, 0) / nums.length);
  return tidy(agg.fn === "min" ? Math.min(...nums) : Math.max(...nums));
}

/**
 * Check pivots against the columns: names unique and short, every column there, every
 * aggregate one the column takes. Returns them with column names as the sheet spells them.
 */
export function checkPivots(
  columns: SheetColumn[],
  pivots: SheetPivot[],
  limits: SheetLimits
): SheetPivot[] {
  const problems: string[] = [];
  if (pivots.length > limits.summaries) {
    problems.push(
      `a sheet may have at most ${limits.summaries} pivots (this would have ${pivots.length})`
    );
  }
  const seen = new Set<string>();
  const clean = pivots.map((p) => {
    const name = String(p?.name ?? "").trim();
    const label = `pivot "${name}"`;
    if (!name || name.length > 40) problems.push(`a pivot's name is 1 to 40 characters`);
    if (seen.has(lower(name))) problems.push(`the pivot name "${name}" is used twice`);
    seen.add(lower(name));
    if (!p?.group_by) {
      problems.push(`${label} needs a column to group by`);
      return p;
    }
    try {
      const aggregates = Array.isArray(p.aggregates) ? p.aggregates : [];
      // Grouping no rows checks every column, aggregate and period without the cost.
      groupRows(columns, [], p.group_by, aggregates, p.period);
      const out: SheetPivot = {
        name,
        group_by: columnNamed(columns, p.group_by).name,
        aggregates: aggregates.map((a) =>
          a.column ? { fn: a.fn, column: columnNamed(columns, a.column).name } : { fn: a.fn }
        ),
      };
      if (p.period) out.period = p.period;
      return out;
    } catch (err) {
      problems.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
      return p;
    }
  });
  if (problems.length) fail([...new Set(problems)]);
  return clean;
}

/** A pivot with a column renamed, wherever it names that column. */
export function renameInPivot(p: SheetPivot, from: string, to: string): SheetPivot {
  const swap = (c: string) => (lower(c) === lower(from) ? to : c);
  return {
    ...p,
    group_by: swap(p.group_by),
    aggregates: p.aggregates.map((a) => (a.column ? { ...a, column: swap(a.column) } : a)),
  };
}

/** A pivot as the model reads it: `by_product: sum(profit), count(rows) by product`. */
export function describePivot(p: SheetPivot): string {
  const aggs = p.aggregates.map((a) => (a.column ? `${a.fn}(${a.column})` : "count(rows)"));
  return `${p.name}: ${aggs.join(", ")} by ${p.group_by}${p.period ? ` per ${p.period}` : ""}`;
}

export type QueryResult = {
  group_by: string | null;
  aggregates: string[];
  groups: { key: string; rows: number; values: Cell[] }[];
  total: { rows: number; values: Cell[] };
};

/** Group rows by one column and aggregate others: the exact answer to "profit by week". */
export function groupRows(
  columns: SheetColumn[],
  rows: SheetRow[],
  groupBy: string | undefined,
  aggregates: Aggregate[],
  period?: Period
): QueryResult {
  if (aggregates.length === 0)
    fail(['give at least one aggregate, e.g. {fn: "sum", column: "profit"}']);
  const problems: string[] = [];
  const named = aggregates.map((a) => {
    if (!AGGREGATE_FNS.includes(a.fn))
      problems.push(`aggregate "${a.fn}" is not one of ${AGGREGATE_FNS.join(", ")}`);
    if (!a.column) {
      if (a.fn !== "count") problems.push(`${a.fn} needs a column`);
      return { fn: a.fn };
    }
    const c = columnNamed(columns, a.column);
    if (a.fn !== "count" && c.type !== "number" && c.type !== "bool") {
      problems.push(`${a.fn} needs a number column; ${c.name} is ${c.type}`);
    }
    return { fn: a.fn, column: c.name };
  });
  const by = groupBy ? columnNamed(columns, groupBy) : null;
  if (period && (!by || by.type !== "date"))
    problems.push("period applies only when grouping by a date column");
  if (period && !PERIODS.includes(period)) problems.push(`period is one of ${PERIODS.join(", ")}`);
  if (problems.length) fail(problems);

  const groups = new Map<string, SheetRow[]>();
  if (by) {
    for (const r of rows) {
      const key = groupKey(r.values[by.name] ?? null, period);
      groups.set(key, [...(groups.get(key) ?? []), r]);
    }
  }
  return {
    group_by: by ? `${by.name}${period ? ` by ${period}` : ""}` : null,
    aggregates: named.map((a) => (a.column ? `${a.fn}(${a.column})` : `count(rows)`)),
    groups: [...groups.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, rs]) => ({ key, rows: rs.length, values: named.map((a) => aggregate(rs, a)) })),
    total: { rows: rows.length, values: named.map((a) => aggregate(rows, a)) },
  };
}

// ---------------------------------------------------------------- text for the model

export const showCell = (v: Cell) => (v === null ? "" : typeof v === "string" ? v : String(v));

/** A column as the model reads it: `name:type`, flags and formula after. */
export function describeColumn(c: SheetColumnView): string {
  let s = `${c.name}:${c.type}`;
  if (c.type === "choice") s += `(${(c.options ?? []).join("|")})`;
  if (c.required) s += " required";
  if (c.format) {
    const { style, decimals, currency } = c.format;
    s += ` [${style === "currency" ? currency : style}${decimals !== undefined ? ` ${decimals}dp` : ""}]`;
  }
  if (c.formula !== undefined) s += ` = ${c.formula}`;
  return s;
}

/** A row on one line: `#12 date=2026-11-28, qty=3, profit=330`. Empty cells left out. */
export function describeRow(row: SheetRow): string {
  const cells = Object.entries(row.values)
    .filter(([, v]) => v !== null)
    .map(([k, v]) => `${k}=${showCell(v)}`);
  return `#${row.id} ${cells.join(", ")}`;
}
