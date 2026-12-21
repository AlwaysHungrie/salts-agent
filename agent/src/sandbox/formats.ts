/**
 * How numbers show in a project's sheet: each column format's Sheets number format, what a
 * value looks like once formatted (to size columns), and the colours every tab shares.
 */

import type { OutputTab } from "./sheet-writer";

export type Json = Record<string, unknown>;

export const GREY = { red: 0.93, green: 0.93, blue: 0.93 };
export const MUTED = { red: 0.4, green: 0.4, blue: 0.4 };
export const RULE = { red: 0.7, green: 0.7, blue: 0.7 };

/** Column widths, in pixels: from this to that, sized to the longest value shown. */
const MIN_COLUMN_WIDTH = 64;
const MAX_COLUMN_WIDTH = 400;
/** About how wide a character is at the sheet's 10pt default, and the room either side. */
const CHAR_WIDTH = 7;
const CELL_PADDING = 22;
/** How many rows are measured for a column's width; past them the widest so far stands. */
const WIDTH_SAMPLE_ROWS = 500;

const NUMBER_FORMATS: Record<string, Json> = {
  currency: { type: "NUMBER", pattern: "#,##0.00" },
  percent: { type: "PERCENT", pattern: "0.0%" },
  integer: { type: "NUMBER", pattern: "#,##0" },
  plain: { type: "NUMBER", pattern: "0" },
  number: { type: "NUMBER", pattern: "#,##0.00" },
  date: { type: "DATE", pattern: "yyyy-mm-dd" },
  text: { type: "TEXT" },
};

/** The symbol a currency code shows as; other codes show the code itself. */
const CURRENCY_SYMBOLS: Record<string, string> = {
  USD: "$",
  EUR: "€",
  GBP: "£",
  INR: "₹",
  JPY: "¥",
  CNY: "¥",
  KRW: "₩",
  AUD: "A$",
  CAD: "C$",
  SGD: "S$",
  HKD: "HK$",
  CHF: "CHF ",
  AED: "AED ",
  BRL: "R$",
  MXN: "MX$",
  ZAR: "R ",
};

/** Whether a format shows numbers, which sit on the right of their cells. */
export const isNumeric = (format: string | null | undefined) =>
  !!format && format !== "text" && format !== "date" && numberFormatOf(format) !== undefined;

/** About what a value looks like once its format is applied: enough to size the column. */
export function shown(v: unknown, format: string | null | undefined): string {
  if (v === null || v === undefined) return "";
  if (typeof v !== "number" || !isNumeric(format)) return String(v);
  if (format === "percent") return `${(v * 100).toFixed(1)}%`;
  if (format === "plain") return String(Math.trunc(v));
  if (format === "integer") return Math.round(v).toLocaleString("en-US");
  const money = v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return format?.startsWith("currency:") ? `$${money}` : money;
}

/**
 * Each column's width in pixels: the widest of its header and the values it shows, with room
 * either side, between the limits. Measured here rather than fitted by Sheets, whose fit
 * clips bold headers and their note markers.
 */
export function columnWidths(t: OutputTab): number[] {
  const cols = Math.max(t.cells[0]?.length ?? 1, 1);
  const widths: number[] = [];
  for (let col = 0; col < cols; col++) {
    let chars = 0;
    const last = Math.min(t.cells.length, WIDTH_SAMPLE_ROWS + 1);
    for (let row = 0; row < last; row++) {
      const text = shown(t.cells[row]?.[col], t.formats?.[col]);
      const longest = Math.max(...text.split("\n").map((line) => line.length));
      // A bold header runs wider than its letter count says.
      chars = Math.max(chars, row === 0 ? longest * 1.1 : longest);
    }
    const px = Math.round(chars * CHAR_WIDTH + CELL_PADDING);
    widths.push(Math.min(MAX_COLUMN_WIDTH, Math.max(MIN_COLUMN_WIDTH, px)));
  }
  return widths;
}

/** The Sheets number format for a column format, or undefined for one this code does not know. */
export function numberFormatOf(format: string): Json | undefined {
  const code = /^currency:([A-Z]{3})$/.exec(format)?.[1];
  if (code) {
    const symbol = CURRENCY_SYMBOLS[code] ?? `${code} `;
    return { type: "CURRENCY", pattern: `[$${symbol}]#,##0.00` };
  }
  return NUMBER_FORMATS[format];
}
