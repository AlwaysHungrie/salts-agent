import type { SheetCell, SheetView } from "./agent";
import { isError, letters, type Column, type NumberFormat } from "./sheet-grid";

/**
 * A sheet as an Excel workbook that keeps working in Excel: computed columns and
 * summaries are written as real formulas (column names turned into cell references),
 * each with the value the server worked out, so the file shows figures before Excel
 * recalculates. Rows go on the first worksheet, summaries on "Summaries", and each saved
 * pivot on its own worksheet as the figures it had when downloaded.
 */

/** Functions Excel only reads from a file under their `_xlfn.` name; without it, #NAME?. */
const XLFN = new Set([
  "XLOOKUP",
  "IFS",
  "SWITCH",
  "MAXIFS",
  "MINIFS",
  "TEXTJOIN",
  "XOR",
  "DAYS",
  "ISOWEEKNUM",
]);

type Token = { kind: "string" | "number" | "name" | "function" | "other"; text: string };

/** The same split of a formula into names, calls and the rest as the server makes. */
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
  for (let i = 0; i < out.length; i++) {
    if (out[i].kind !== "name") continue;
    let j = i + 1;
    while (j < out.length && out[j].kind === "other" && /^\s+$/.test(out[j].text)) j++;
    if (out[j]?.text === "(") out[i].kind = "function";
  }
  return out;
}

/** A formula with each name replaced by `resolve(name)` and newer functions prefixed. */
export function excelFormula(formula: string, resolve: (lowerName: string) => string | null) {
  return tokens(formula)
    .map((t) => {
      if (t.kind === "function") {
        const f = t.text.toUpperCase();
        return XLFN.has(f) ? `_xlfn.${f}` : t.text;
      }
      if (t.kind === "name" && !/^(true|false)$/i.test(t.text)) {
        return resolve(t.text.toLowerCase()) ?? t.text;
      }
      return t.text;
    })
    .join("");
}

/** A worksheet name Excel accepts: at most 31 characters, none of []:*?/\ and unique. */
function sheetName(wanted: string, taken: Set<string>): string {
  const base = wanted.replace(/[[\]:*?/\\]/g, " ").trim().slice(0, 31) || "Sheet";
  let name = base;
  for (let i = 2; taken.has(name.toLowerCase()); i++) {
    const tail = ` (${i})`;
    name = `${base.slice(0, 31 - tail.length)}${tail}`;
  }
  taken.add(name.toLowerCase());
  return name;
}

const quoted = (sheet: string) => `'${sheet.replace(/'/g, "''")}'`;

/** Excel's number format for a column's format, or undefined for General. */
export function excelNumFmt(f: NumberFormat | undefined): string | undefined {
  if (!f) return undefined;
  const places = (d: number) => (d > 0 ? `.${"0".repeat(d)}` : "");
  if (f.style === "percent") return `0${places(f.decimals ?? 0)}%`;
  if (f.style === "number") return f.decimals === undefined ? undefined : `#,##0${places(f.decimals)}`;
  let symbol = f.currency ?? "";
  let digits = f.decimals ?? 2;
  try {
    const intl = new Intl.NumberFormat(undefined, { style: "currency", currency: f.currency });
    symbol = intl.formatToParts(0).find((p) => p.type === "currency")?.value ?? symbol;
    if (f.decimals === undefined) digits = intl.resolvedOptions().maximumFractionDigits ?? 2;
  } catch {
    // An unknown code shows as itself.
  }
  return `"${symbol.replace(/"/g, "")}"#,##0${places(digits)}`;
}

/** A yyyy-mm-dd date as the UTC midnight Excel stores it as. */
const asDate = (iso: string) => new Date(`${iso}T00:00:00Z`);

/** What a computed cell's cached result is written as. */
function cached(v: SheetCell, column?: Column) {
  if (v === null) return undefined;
  if (isError(v)) return { error: v };
  if (column?.type === "date" && typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v)) {
    return asDate(v);
  }
  return v;
}

/** The whole sheet as .xlsx bytes. */
export async function sheetXlsx(title: string, sheet: SheetView): Promise<ArrayBuffer> {
  // The package is CommonJS: bundlers hand it over as the default export or as the module.
  const mod = await import("exceljs");
  const { Workbook } = ("default" in mod ? mod.default : mod) as typeof mod.default;
  const book = new Workbook();
  const taken = new Set<string>();
  const dataName = sheetName(title, taken);
  const summaryName = sheet.summaries.length ? sheetName("Summaries", taken) : "";
  const data = book.addWorksheet(dataName, { views: [{ state: "frozen", ySplit: 1 }] });

  const cols = sheet.columns;
  const index = new Map(cols.map((c, i) => [c.name.toLowerCase(), i]));
  const summaryRow = new Map(sheet.summaries.map((s, i) => [s.name.toLowerCase(), i + 2]));
  const summaryCell = (name: string) =>
    summaryRow.has(name) ? `${quoted(summaryName)}!$B$${summaryRow.get(name)}` : null;
  const lastRow = Math.max(sheet.rows.length + 1, 2);

  data.columns = cols.map((c) => ({
    header: c.name,
    key: c.name,
    width: Math.min(40, Math.max(10, c.name.length + 4)),
    style: {
      numFmt: c.type === "date" ? "yyyy-mm-dd" : (excelNumFmt(c.format) ?? "General"),
    },
  }));
  data.getRow(1).font = { bold: true };

  sheet.rows.forEach((row, i) => {
    const r = i + 2;
    cols.forEach((c, j) => {
      const cell = data.getCell(r, j + 1);
      const v = row.values[c.name] ?? null;
      if (c.formula !== undefined) {
        const formula = excelFormula(c.formula, (name) =>
          index.has(name) ? `${letters(index.get(name)!)}${r}` : summaryCell(name)
        );
        cell.value = { formula, result: cached(v, c) } as never;
      } else if (v === null) {
        cell.value = null;
      } else if (c.type === "date" && typeof v === "string") {
        cell.value = asDate(v);
      } else {
        cell.value = v;
      }
    });
  });
  if (cols.length) {
    data.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: cols.length } };
  }

  if (sheet.summaries.length) {
    const sum = book.addWorksheet(summaryName);
    sum.columns = [
      { header: "Summary", key: "name", width: 24 },
      { header: "Value", key: "value", width: 18 },
    ];
    sum.getRow(1).font = { bold: true };
    sheet.summaries.forEach((s, i) => {
      sum.getCell(i + 2, 1).value = s.name;
      const formula = excelFormula(s.formula, (name) => {
        if (index.has(name)) {
          const L = letters(index.get(name)!);
          return `${quoted(dataName)}!$${L}$2:$${L}$${lastRow}`;
        }
        return summaryCell(name);
      });
      sum.getCell(i + 2, 2).value = { formula, result: cached(s.value) } as never;
    });
  }

  for (const p of sheet.pivots ?? []) {
    const ws = book.addWorksheet(sheetName(p.name, taken));
    const by = cols.find((c) => c.name === p.group_by);
    const heads = [p.result.group_by ?? p.group_by, "rows", ...p.result.aggregates];
    ws.addRow(heads).font = { bold: true };
    const fmts = p.aggregates.map((a) =>
      a.fn === "count" ? undefined : excelNumFmt(cols.find((c) => c.name === a.column)?.format)
    );
    const line = (key: string, rows: number, values: SheetCell[], bold = false) => {
      const row = ws.addRow([key, rows, ...values]);
      fmts.forEach((f, i) => {
        if (f) row.getCell(i + 3).numFmt = f;
      });
      if (bold) row.font = { bold: true };
    };
    for (const g of p.result.groups) line(g.key, g.rows, g.values);
    line("Total", p.result.total.rows, p.result.total.values, true);
    ws.addRow([]);
    ws.addRow([
      `Figures as of ${new Date().toISOString().slice(0, 10)}${by ? `, grouped by ${by.name}` : ""}.`,
    ]).font = { italic: true };
    ws.columns.forEach((c, i) => {
      c.width = i === 0 ? 24 : 16;
    });
  }

  return (await book.xlsx.writeBuffer()) as ArrayBuffer;
}
