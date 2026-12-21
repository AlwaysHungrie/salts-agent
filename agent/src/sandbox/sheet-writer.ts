/**
 * A project's Google Sheet, written from the Worker with the user's token: the sandbox
 * has no internet, so its outputs come back here and go to Google from here. Only tabs
 * whose data changed since the last push are rewritten, in at most four calls whatever the count.
 */

export const SHEETS_API = "https://sheets.googleapis.com/v4/spreadsheets";

/** Google refused the token: refresh it and try once more. */
export class SheetsUnauthorized extends Error {}

/** What a tab is: the About tab, an uploaded file's data as given, or the pipeline's work. */
export type TabKind = "about" | "data" | "output";

/**
 * How a column's numbers show. `currency:USD` (any ISO code) puts that currency's symbol
 * on the numbers; bare `currency` shows none, since the sheet's locale would otherwise pick
 * one that may not be the data's. `plain` is an integer with no thousands separator: years, ids.
 */
export type ColumnFormat =
  "currency" | `currency:${string}` | "percent" | "integer" | "plain" | "number" | "date" | "text";

/** How a row of the About tab reads: the sheet's title, a section heading, or an aside. */
export type RowStyle = "title" | "section" | "muted";

/** One tab: its name and its grid of values, header row first. */
export type OutputTab = {
  title: string;
  cells: unknown[][];
  kind?: TabKind;
  formats?: (ColumnFormat | null)[];
  /** Per column, a note on its header cell saying how it is worked out ("" for none). */
  notes?: string[];
  /** Per row, how it reads (About tab only); null for an ordinary row. */
  styles?: (RowStyle | null)[];
};

/** The About tab's columns, in pixels: labels never wrap, long text wraps in the second. */
const ABOUT_LABEL_WIDTH = 180;
const ABOUT_TEXT_WIDTH = 640;
const GREY = { red: 0.93, green: 0.93, blue: 0.93 };
const MUTED = { red: 0.4, green: 0.4, blue: 0.4 };
const RULE = { red: 0.7, green: 0.7, blue: 0.7 };

/**
 * Bump when the formatting this file applies changes: it is part of every tab's hash, so
 * tabs whose data did not change are still rewritten with the new look on their next run.
 */
export const FORMAT_VERSION = 2;

/** Column widths, in pixels: from this to that, sized to the longest value shown. */
const MIN_COLUMN_WIDTH = 64;
const MAX_COLUMN_WIDTH = 400;
/** About how wide a character is at the sheet's 10pt default, and the room either side. */
const CHAR_WIDTH = 7;
const CELL_PADDING = 22;
/** How many rows are measured for a column's width; past them the widest so far stands. */
const WIDTH_SAMPLE_ROWS = 500;

type Json = Record<string, unknown>;

async function sheetsFetch<T>(
  token: string,
  url: string,
  init: { method?: string; body?: unknown } = {}
) {
  const res = await fetch(url, {
    method: init.method ?? "GET",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/json",
      ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  if (res.status === 401) throw new SheetsUnauthorized("Google refused the access token");
  if (!res.ok) {
    const text = await res.text();
    let message = text.slice(0, 300);
    try {
      message = (JSON.parse(text) as { error?: { message?: string } }).error?.message ?? message;
    } catch {
      // Not JSON: the raw text is the best explanation there is.
    }
    throw new Error(`Google Sheets answered ${res.status}: ${message}`);
  }
  return (await res.json()) as T;
}

/** A tab name as an A1 range prefix. */
export const quoteTab = (title: string) => `'${title.replace(/'/g, "''")}'`;

/** A new spreadsheet in the user's Drive; its id and link. */
export async function createSpreadsheet(token: string, title: string) {
  const made = await sheetsFetch<{ spreadsheetId: string; spreadsheetUrl: string }>(
    token,
    SHEETS_API,
    { method: "POST", body: { properties: { title } } }
  );
  return { id: made.spreadsheetId, url: made.spreadsheetUrl };
}

export const sheetUrl = (id: string) => `https://docs.google.com/spreadsheets/d/${id}`;

export const DRIVE_FILES_API = "https://www.googleapis.com/drive/v3/files";

/**
 * Move a spreadsheet to the user's Drive trash, where they can restore it for 30 days. One
 * already gone (the user deleted it) counts as done.
 */
export async function trashSpreadsheet(token: string, spreadsheetId: string): Promise<void> {
  const res = await fetch(`${DRIVE_FILES_API}/${encodeURIComponent(spreadsheetId)}?fields=id`, {
    method: "PATCH",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ trashed: true }),
  });
  if (res.status === 401) throw new SheetsUnauthorized("Google refused the access token");
  if (res.status === 404) return;
  if (!res.ok)
    throw new Error(`Google Drive answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
}

/**
 * A cell as Google should take it, typed as if entered by hand (so numbers and dates are
 * numbers and dates), except text that would run as a formula: data is never code.
 */
export function cellValue(v: unknown): unknown {
  if (v === null || v === undefined) return "";
  if (typeof v === "string" && v.startsWith("=")) return `'${v}`;
  if (typeof v === "object") return JSON.stringify(v);
  return v;
}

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

/** A table's header row: its notes, bold on grey with a rule under it, and the column widths. */
function headerRequests(t: OutputTab, sheetId: number, cols: number): Json[] {
  const requests: Json[] = [];
  // Every header cell's note is set, blank ones too, so a note a column lost goes away.
  requests.push({
    updateCells: {
      range: {
        sheetId,
        startRowIndex: 0,
        endRowIndex: 1,
        startColumnIndex: 0,
        endColumnIndex: cols,
      },
      rows: [{ values: Array.from({ length: cols }, (_, i) => ({ note: t.notes?.[i] ?? "" })) }],
      fields: "note",
    },
  });
  requests.push({
    repeatCell: {
      range: { sheetId, startRowIndex: 0, endRowIndex: 1 },
      cell: {
        userEnteredFormat: {
          textFormat: { bold: true },
          backgroundColor: GREY,
          verticalAlignment: "MIDDLE",
          wrapStrategy: "CLIP",
        },
      },
      fields: "userEnteredFormat(textFormat.bold,backgroundColor,verticalAlignment,wrapStrategy)",
    },
  });
  requests.push({
    updateBorders: {
      range: {
        sheetId,
        startRowIndex: 0,
        endRowIndex: 1,
        startColumnIndex: 0,
        endColumnIndex: cols,
      },
      bottom: { style: "SOLID", width: 1, color: RULE },
    },
  });
  columnWidths(t).forEach((pixelSize, col) =>
    requests.push({
      updateDimensionProperties: {
        range: { sheetId, dimension: "COLUMNS", startIndex: col, endIndex: col + 1 },
        properties: { pixelSize },
        fields: "pixelSize",
      },
    })
  );
  return requests;
}

/**
 * Formatting for a freshly written tab: header row, its notes, column formats; About's
 * labels and wrapped text.
 */
function formatRequests(t: OutputTab, sheetId: number): Json[] {
  const rows = t.cells.length;
  const cols = Math.max(t.cells[0]?.length ?? 1, 1);
  const requests: Json[] = [
    {
      repeatCell: {
        range: { sheetId },
        cell: { userEnteredFormat: {} },
        fields: "userEnteredFormat",
      },
    },
  ];
  const bold = (range: Json) => ({
    repeatCell: {
      range: { sheetId, ...range },
      cell: { userEnteredFormat: { textFormat: { bold: true } } },
      fields: "userEnteredFormat.textFormat.bold",
    },
  });
  if (t.kind === "about") return [...requests, ...aboutRequests(t, sheetId, bold)];
  requests.push(...headerRequests(t, sheetId, cols));
  (t.formats ?? []).forEach((format, col) => {
    const numberFormat = format && col < cols ? numberFormatOf(format) : undefined;
    if (!numberFormat) return;
    requests.push({
      repeatCell: {
        range: {
          sheetId,
          startRowIndex: 1,
          endRowIndex: Math.max(rows, 2),
          startColumnIndex: col,
          endColumnIndex: col + 1,
        },
        cell: { userEnteredFormat: { numberFormat } },
        fields: "userEnteredFormat.numberFormat",
      },
    });
    if (!isNumeric(format)) return;
    requests.push({
      repeatCell: {
        range: {
          sheetId,
          startRowIndex: 0,
          endRowIndex: 1,
          startColumnIndex: col,
          endColumnIndex: col + 1,
        },
        cell: { userEnteredFormat: { horizontalAlignment: "RIGHT" } },
        fields: "userEnteredFormat.horizontalAlignment",
      },
    });
  });
  // A total row, last and labelled "Total", reads as one.
  if (rows > 2 && t.cells[rows - 1]?.[0] === "Total")
    requests.push(bold({ startRowIndex: rows - 1, endRowIndex: rows }));
  return requests;
}

/**
 * The About tab as a page rather than a table: a wide label column that never wraps and a
 * fixed-width text column, the title large, section headings shaded, asides in grey.
 * Gridlines stay on, as on every tab.
 */
function aboutRequests(t: OutputTab, sheetId: number, bold: (range: Json) => Json): Json[] {
  const width = (index: number, pixelSize: number) => ({
    updateDimensionProperties: {
      range: { sheetId, dimension: "COLUMNS", startIndex: index, endIndex: index + 1 },
      properties: { pixelSize },
      fields: "pixelSize",
    },
  });
  const row = (index: number, userEnteredFormat: Json, fields: string) => ({
    repeatCell: {
      range: { sheetId, startRowIndex: index, endRowIndex: index + 1 },
      cell: { userEnteredFormat },
      fields,
    },
  });
  const requests: Json[] = [
    {
      repeatCell: {
        range: { sheetId, startColumnIndex: 0, endColumnIndex: 2 },
        cell: {
          userEnteredFormat: {
            wrapStrategy: "WRAP",
            verticalAlignment: "TOP",
            textFormat: { fontSize: 11 },
          },
        },
        fields: "userEnteredFormat(wrapStrategy,verticalAlignment,textFormat.fontSize)",
      },
    },
    bold({ startColumnIndex: 0, endColumnIndex: 1 }),
    width(0, ABOUT_LABEL_WIDTH),
    width(1, ABOUT_TEXT_WIDTH),
  ];
  (t.styles ?? []).forEach((style, i) => {
    if (style === "title")
      requests.push(
        row(
          i,
          { textFormat: { bold: true, fontSize: 18 }, wrapStrategy: "OVERFLOW_CELL" },
          "userEnteredFormat(textFormat.bold,textFormat.fontSize,wrapStrategy)"
        )
      );
    if (style === "section")
      requests.push(
        row(
          i,
          { textFormat: { bold: true }, backgroundColor: GREY },
          "userEnteredFormat(textFormat.bold,backgroundColor)"
        )
      );
    if (style === "muted")
      requests.push(
        row(
          i,
          { textFormat: { foregroundColor: MUTED, italic: true } },
          "userEnteredFormat.textFormat(foregroundColor,italic)"
        )
      );
  });
  return requests;
}

async function hashOf(tab: OutputTab): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(
      JSON.stringify([
        FORMAT_VERSION,
        tab.cells,
        tab.formats ?? null,
        tab.kind ?? null,
        tab.notes ?? null,
        tab.styles ?? null,
      ])
    )
  );
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Make the sheet's tabs match `tabs`, in their order: rewrite and format those whose data
 * changed since `previous` (tab → hash), add new ones, drop tabs no output names. Returns
 * the hashes to keep and which tabs were written.
 */
export async function pushOutputs(
  token: string,
  spreadsheetId: string,
  tabs: OutputTab[],
  previous: Record<string, string>
): Promise<{ hashes: Record<string, string>; written: string[]; removed: string[] }> {
  const hashes: Record<string, string> = {};
  const changed: OutputTab[] = [];
  for (const tab of tabs) {
    hashes[tab.title] = await hashOf(tab);
    if (previous[tab.title] !== hashes[tab.title]) changed.push(tab);
  }
  const values = new Map(changed.map((t) => [t.title, t.cells.map((row) => row.map(cellValue))]));

  const meta = await sheetsFetch<{
    sheets?: { properties: { sheetId: number; title: string; index: number } }[];
  }>(token, `${SHEETS_API}/${spreadsheetId}?fields=sheets.properties(sheetId,title,index)`);
  const current = (meta.sheets ?? []).map((s) => s.properties);
  const existing = new Map(current.map((p) => [p.title, p.sheetId]));
  const wanted = new Set(tabs.map((t) => t.title));
  const removed = [...existing.keys()].filter((t) => !wanted.has(t));
  // A tab missing from the sheet is rewritten whatever its hash (someone deleted it).
  for (const tab of tabs) {
    if (!existing.has(tab.title) && !changed.includes(tab)) {
      changed.push(tab);
      values.set(
        tab.title,
        tab.cells.map((row) => row.map(cellValue))
      );
    }
  }
  const kept = current.filter((p) => wanted.has(p.title)).sort((x, y) => x.index - y.index);
  const inOrder = kept.length === tabs.length && kept.every((p, i) => p.title === tabs[i].title);
  if (!changed.length && !removed.length && inOrder) return { hashes, written: [], removed: [] };

  // New tabs get their ids here, so one batch can add, order and format them.
  const ids = new Map(existing);
  const taken = new Set(existing.values());
  for (const t of changed) {
    if (ids.has(t.title)) continue;
    let id = 1 + Math.floor(Math.random() * 2_000_000_000);
    while (taken.has(id)) id = 1 + Math.floor(Math.random() * 2_000_000_000);
    taken.add(id);
    ids.set(t.title, id);
  }
  const grid = (t: OutputTab) => ({
    rowCount: Math.max(t.cells.length, 2),
    columnCount: Math.max(t.cells[0]?.length ?? 1, 1),
    frozenRowCount: t.kind === "about" ? 0 : 1,
    // Stated, not left alone: a tab once written without gridlines gets them back.
    hideGridlines: false,
  });
  const requests: Json[] = changed.map((t) =>
    existing.has(t.title)
      ? {
          updateSheetProperties: {
            properties: { sheetId: ids.get(t.title), gridProperties: grid(t) },
            fields: "gridProperties(rowCount,columnCount,frozenRowCount,hideGridlines)",
          },
        }
      : {
          addSheet: {
            properties: { sheetId: ids.get(t.title), title: t.title, gridProperties: grid(t) },
          },
        }
  );
  // Added before removed, in one batch, so the sheet is never left with no tab at all.
  for (const title of removed) requests.push({ deleteSheet: { sheetId: existing.get(title) } });
  tabs.forEach((t, index) =>
    requests.push({
      updateSheetProperties: { properties: { sheetId: ids.get(t.title), index }, fields: "index" },
    })
  );
  for (const t of changed) requests.push(...formatRequests(t, ids.get(t.title)!));
  await sheetsFetch(token, `${SHEETS_API}/${spreadsheetId}:batchUpdate`, {
    method: "POST",
    body: { requests },
  });

  const stale = changed.filter((t) => existing.has(t.title)).map((t) => quoteTab(t.title));
  if (stale.length) {
    await sheetsFetch(token, `${SHEETS_API}/${spreadsheetId}/values:batchClear`, {
      method: "POST",
      body: { ranges: stale },
    });
  }
  if (changed.length) {
    await sheetsFetch(token, `${SHEETS_API}/${spreadsheetId}/values:batchUpdate`, {
      method: "POST",
      body: {
        valueInputOption: "USER_ENTERED",
        data: changed.map((t) => ({
          range: `${quoteTab(t.title)}!A1`,
          values: values.get(t.title),
        })),
      },
    });
  }
  return { hashes, written: changed.map((t) => t.title), removed };
}

/** A page of one tab as the user sees it: the header row and `rows` rows from `offset`. */
export async function readTab(
  token: string,
  spreadsheetId: string,
  tab: string,
  offset: number,
  rows: number
): Promise<{ header: string[]; rows: string[][]; total: number }> {
  const meta = await sheetsFetch<{
    sheets?: { properties: { title: string; gridProperties?: { rowCount?: number } } }[];
  }>(
    token,
    `${SHEETS_API}/${spreadsheetId}?fields=sheets.properties(title,gridProperties.rowCount)`
  );
  const sheet = (meta.sheets ?? []).find((s) => s.properties.title === tab);
  if (!sheet) {
    const names = (meta.sheets ?? []).map((s) => s.properties.title).join(", ");
    throw new Error(`No tab "${tab}" in this project's sheet. Its tabs: ${names || "none"}.`);
  }
  const first = 2 + offset;
  const last = first + rows - 1;
  const ranges = [`${quoteTab(tab)}!1:1`, `${quoteTab(tab)}!${first}:${last}`]
    .map((r) => `ranges=${encodeURIComponent(r)}`)
    .join("&");
  const got = await sheetsFetch<{ valueRanges?: { values?: string[][] }[] }>(
    token,
    `${SHEETS_API}/${spreadsheetId}/values:batchGet?${ranges}&valueRenderOption=FORMATTED_VALUE`
  );
  return {
    header: got.valueRanges?.[0]?.values?.[0] ?? [],
    rows: got.valueRanges?.[1]?.values ?? [],
    total: Math.max(0, (sheet.properties.gridProperties?.rowCount ?? 1) - 1),
  };
}
