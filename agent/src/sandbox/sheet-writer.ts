/**
 * A project's Google Sheet, written from the Worker with the user's token: the sandbox
 * has no internet, so its outputs come back here and go to Google from here. Only tabs
 * whose data changed since the last push are rewritten, in at most four calls whatever the count.
 */

import { dashboardRequests, type ChartSources, type Widget } from "./dashboard";
import { GREY, MUTED, RULE, columnWidths, isNumeric, numberFormatOf, type Json } from "./formats";

export { numberFormatOf, columnWidths, shown, isNumeric } from "./formats";
export {
  chartRequest,
  chartTop,
  type ChartKind,
  type ChartSources,
  type Widget,
} from "./dashboard";

export const SHEETS_API = "https://sheets.googleapis.com/v4/spreadsheets";

/** Google refused the token: refresh it and try once more. */
export class SheetsUnauthorized extends Error {}

/**
 * What a tab is: a page of text (About, Info), the Dashboard, an uploaded file's data as
 * given, or the pipeline's work.
 */
export type TabKind = "about" | "dashboard" | "data" | "output";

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
  /** The Dashboard's tiles and charts, in order; its cells hold the tiles' text. */
  widgets?: Widget[];
};

/** The About tab's columns, in pixels: labels never wrap, long text wraps in the second. */
const ABOUT_LABEL_WIDTH = 180;
const ABOUT_TEXT_WIDTH = 640;
/**
 * Bump when the formatting this file applies changes: it is part of every tab's hash, so
 * tabs whose data did not change are still rewritten with the new look on their next run.
 */
export const FORMAT_VERSION = 2;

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
function formatRequests(
  t: OutputTab,
  sheetId: number,
  sources: ChartSources,
  oldCharts: number[]
): Json[] {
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
  if (t.kind === "dashboard")
    return [...requests, ...dashboardRequests(t, sheetId, sources, oldCharts)];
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
        tab.widgets ?? null,
      ])
    )
  );
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The sheet's tabs (id, title, order) and the ids of the charts on each, by tab title. */
async function sheetMeta(token: string, spreadsheetId: string) {
  const meta = await sheetsFetch<{
    sheets?: {
      properties: { sheetId: number; title: string; index: number };
      charts?: { chartId: number }[];
    }[];
  }>(
    token,
    `${SHEETS_API}/${spreadsheetId}?fields=sheets(properties(sheetId,title,index),charts.chartId)`
  );
  const sheets = meta.sheets ?? [];
  return {
    current: sheets.map((s) => s.properties),
    chartsOf: new Map(
      sheets.map((s) => [s.properties.title, (s.charts ?? []).map((c) => c.chartId)])
    ),
  };
}

/**
 * Tabs rewritten whatever their hash: one missing from the sheet (someone deleted it), and
 * the Dashboard when a tab its charts point at is rewritten.
 */
function alsoRewritten(
  tabs: OutputTab[],
  changed: OutputTab[],
  existing: Map<string, number>
): OutputTab[] {
  const forced: OutputTab[] = [];
  for (const tab of tabs) {
    if (changed.includes(tab)) continue;
    if (!existing.has(tab.title)) {
      forced.push(tab);
      continue;
    }
    if (tab.kind !== "dashboard") continue;
    const drawn = new Set((tab.widgets ?? []).flatMap((w) => (w.type === "chart" ? [w.tab] : [])));
    if ([...changed, ...forced].some((c) => drawn.has(c.title))) forced.push(tab);
  }
  return forced;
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

  const { current, chartsOf } = await sheetMeta(token, spreadsheetId);
  const existing = new Map(current.map((p) => [p.title, p.sheetId]));
  const wanted = new Set(tabs.map((t) => t.title));
  const removed = [...existing.keys()].filter((t) => !wanted.has(t));
  for (const tab of alsoRewritten(tabs, changed, existing)) {
    changed.push(tab);
    values.set(
      tab.title,
      tab.cells.map((row) => row.map(cellValue))
    );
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
    frozenRowCount: t.kind === "about" || t.kind === "dashboard" ? 0 : 1,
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
  const sources: ChartSources = { tabs: new Map(tabs.map((t) => [t.title, t])), ids };
  for (const t of changed)
    requests.push(...formatRequests(t, ids.get(t.title)!, sources, chartsOf.get(t.title) ?? []));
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
