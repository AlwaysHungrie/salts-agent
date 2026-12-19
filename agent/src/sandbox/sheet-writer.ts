/**
 * A project's Google Sheet, written from the Worker with the user's token: the sandbox
 * has no internet, so its outputs come back here and go to Google from here. Only tabs
 * whose data changed since the last push are rewritten, in at most five calls whatever the count.
 */

export const SHEETS_API = "https://sheets.googleapis.com/v4/spreadsheets";

/** Google refused the token: refresh it and try once more. */
export class SheetsUnauthorized extends Error {}

/** What a tab is: the About tab, an uploaded file's data as given, or the pipeline's work. */
export type TabKind = "about" | "data" | "output";

/** How a column's numbers show. */
export type ColumnFormat = "currency" | "percent" | "integer" | "number" | "date" | "text";

/**
 * One tab: its name and its grid, header row first. A cell `{ f, e }` is a formula the
 * pipeline made, with the value pandas computed for it; every other cell is data.
 */
export type OutputTab = {
  title: string;
  cells: unknown[][];
  kind?: TabKind;
  formats?: (ColumnFormat | null)[];
};

/** A formula cell as the runner writes it. */
export type FormulaCell = { f: string; e: unknown };

export const isFormula = (v: unknown): v is FormulaCell =>
  typeof v === "object" && v !== null && typeof (v as FormulaCell).f === "string";

/**
 * The functions a sheet's formulas may call: arithmetic over this sheet's own cells. Others,
 * such as IMPORTXML or IMAGE, could send the sheet's data somewhere when it is opened.
 */
const FORMULA_FUNCTIONS = new Set([
  "SUM",
  "SUMIF",
  "SUMIFS",
  "SUMPRODUCT",
  "COUNT",
  "COUNTA",
  "COUNTBLANK",
  "COUNTIF",
  "COUNTIFS",
  "COUNTUNIQUE",
  "COUNTUNIQUEIFS",
  "AVERAGE",
  "AVERAGEIF",
  "AVERAGEIFS",
  "MIN",
  "MAX",
  "MINIFS",
  "MAXIFS",
  "MEDIAN",
  "ROUND",
  "ROUNDUP",
  "ROUNDDOWN",
  "ABS",
  "IF",
  "IFS",
  "IFERROR",
  "IFNA",
  "AND",
  "OR",
  "NOT",
]);

/** Why a formula may not be written, or undefined when it may. */
export function formulaRefusal(text: string): string | undefined {
  if (!text.startsWith("=")) return "a formula must start with =";
  if (text.length > 2000) return "the formula is longer than 2000 characters";
  // Text in quotes and tab names are not calls: "a(b)" and 'Orders (data)' say nothing.
  const bare = text.replace(/"(?:[^"]|"")*"/g, '""').replace(/'(?:[^']|'')*'/g, "''");
  for (const [, name] of bare.matchAll(/([A-Za-z_][A-Za-z0-9._]*)\s*\(/g)) {
    if (!FORMULA_FUNCTIONS.has(name.toUpperCase()))
      return `${name} is not a function a sheet may use`;
  }
  return undefined;
}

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
  if (isFormula(v)) {
    const why = formulaRefusal(v.f);
    if (why) throw new Error(`A formula was refused (${why}): ${v.f.slice(0, 200)}`);
    return v.f;
  }
  if (typeof v === "string" && v.startsWith("=")) return `'${v}`;
  if (typeof v === "object") return JSON.stringify(v);
  return v;
}

const NUMBER_FORMATS: Record<ColumnFormat, Json> = {
  // No pattern: the spreadsheet's own locale picks the currency.
  currency: { type: "CURRENCY" },
  percent: { type: "PERCENT", pattern: "0.0%" },
  integer: { type: "NUMBER", pattern: "#,##0" },
  number: { type: "NUMBER", pattern: "#,##0.00" },
  date: { type: "DATE", pattern: "yyyy-mm-dd" },
  text: { type: "TEXT" },
};

/** The column letters of a 0-based column index: 0 → A, 26 → AA. */
export function columnLetter(index: number): string {
  let s = "";
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) {
    s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  }
  return s;
}

/** Formatting for a freshly written tab: header row, column formats, About's labels. */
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
  if (t.kind === "about") {
    requests.push(bold({ startColumnIndex: 0, endColumnIndex: 1 }));
    return requests;
  }
  requests.push({
    repeatCell: {
      range: { sheetId, startRowIndex: 0, endRowIndex: 1 },
      cell: {
        userEnteredFormat: {
          textFormat: { bold: true },
          backgroundColor: { red: 0.95, green: 0.95, blue: 0.95 },
        },
      },
      fields: "userEnteredFormat(textFormat.bold,backgroundColor)",
    },
  });
  (t.formats ?? []).forEach((format, col) => {
    if (!format || col >= cols || !NUMBER_FORMATS[format]) return;
    requests.push({
      repeatCell: {
        range: {
          sheetId,
          startRowIndex: 1,
          endRowIndex: Math.max(rows, 2),
          startColumnIndex: col,
          endColumnIndex: col + 1,
        },
        cell: { userEnteredFormat: { numberFormat: NUMBER_FORMATS[format] } },
        fields: "userEnteredFormat.numberFormat",
      },
    });
  });
  // A total row, last and labelled "Total", reads as one.
  if (rows > 2 && t.cells[rows - 1]?.[0] === "Total")
    requests.push(bold({ startRowIndex: rows - 1, endRowIndex: rows }));
  return requests;
}

async function hashOf(tab: OutputTab): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify([tab.cells, tab.formats ?? null, tab.kind ?? null]))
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
  // Every value is checked before anything is sent: a refused formula changes nothing.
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
  });
  const requests: Json[] = changed.map((t) =>
    existing.has(t.title)
      ? {
          updateSheetProperties: {
            properties: { sheetId: ids.get(t.title), gridProperties: grid(t) },
            fields: "gridProperties(rowCount,columnCount,frozenRowCount)",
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
    // Widths fit what was written, so they come after it.
    await sheetsFetch(token, `${SHEETS_API}/${spreadsheetId}:batchUpdate`, {
      method: "POST",
      body: {
        requests: changed.map((t) => ({
          autoResizeDimensions: {
            dimensions: {
              sheetId: ids.get(t.title),
              dimension: "COLUMNS",
              startIndex: 0,
              endIndex: Math.max(t.cells[0]?.length ?? 1, 1),
            },
          },
        })),
      },
    });
  }
  return { hashes, written: changed.map((t) => t.title), removed };
}

/** A formula whose value in the sheet is not what pandas computed. */
export type FormulaMismatch = {
  tab: string;
  cell: string;
  got: string | number | boolean;
  expected: string | number | boolean;
};

const plain = (v: unknown): string | number | boolean =>
  typeof v === "number" || typeof v === "boolean" ? v : String(v ?? "");

/** Whether Google's value for a formula is pandas' value for it. */
export function sameValue(got: unknown, expected: unknown): boolean {
  if (expected === null || expected === undefined) return true;
  if (typeof expected === "number") {
    return (
      typeof got === "number" && Math.abs(got - expected) <= 1e-6 * Math.max(1, Math.abs(expected))
    );
  }
  if (expected === "") return got === undefined || got === "";
  return String(got ?? "") === String(expected);
}

/**
 * Read back every formula in `tabs` as Google computed it and compare it with what pandas
 * computed: the check that the sheet's working and the pipeline agree.
 */
export async function checkFormulas(
  token: string,
  spreadsheetId: string,
  tabs: OutputTab[]
): Promise<{ checked: number; mismatches: FormulaMismatch[] }> {
  const withFormulas = tabs.filter((t) => t.cells.some((row) => row.some(isFormula)));
  if (!withFormulas.length) return { checked: 0, mismatches: [] };
  const ranges = withFormulas
    .map((t) => {
      const last = columnLetter(Math.max(t.cells[0]?.length ?? 1, 1) - 1);
      return `ranges=${encodeURIComponent(`${quoteTab(t.title)}!A1:${last}${t.cells.length}`)}`;
    })
    .join("&");
  const got = await sheetsFetch<{ valueRanges?: { values?: unknown[][] }[] }>(
    token,
    `${SHEETS_API}/${spreadsheetId}/values:batchGet?${ranges}&valueRenderOption=UNFORMATTED_VALUE`
  );
  let checked = 0;
  const mismatches: FormulaMismatch[] = [];
  withFormulas.forEach((t, i) => {
    const sheet = got.valueRanges?.[i]?.values ?? [];
    t.cells.forEach((row, r) =>
      row.forEach((cell, c) => {
        if (!isFormula(cell)) return;
        checked++;
        const value = sheet[r]?.[c];
        if (!sameValue(value, cell.e)) {
          mismatches.push({
            tab: t.title,
            cell: `${columnLetter(c)}${r + 1}`,
            got: plain(value),
            expected: plain(cell.e),
          });
        }
      })
    );
  });
  return { checked, mismatches };
}

/** Write one cell, typed as if entered by hand. */
export async function writeCell(
  token: string,
  spreadsheetId: string,
  range: string,
  value: unknown
) {
  await sheetsFetch(
    token,
    `${SHEETS_API}/${spreadsheetId}/values/${encodeURIComponent(range)}?valueInputOption=USER_ENTERED`,
    { method: "PUT", body: { range, values: [[cellValue(value)]] } }
  );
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
