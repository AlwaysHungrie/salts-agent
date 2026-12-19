/**
 * A project's Google Sheet, written from the Worker with the user's token: the sandbox
 * has no internet, so its outputs come back here and go to Google from here. Only tabs
 * whose data changed since the last push are rewritten, in four calls whatever the count.
 */

export const SHEETS_API = "https://sheets.googleapis.com/v4/spreadsheets";

/** Google refused the token: refresh it and try once more. */
export class SheetsUnauthorized extends Error {}

/** One output: its tab name and its grid, header row first. */
export type OutputTab = { title: string; cells: unknown[][] };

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

/**
 * A cell as Google should take it, typed as if entered by hand (so numbers and dates are
 * numbers and dates), except text that would run as a formula: data is never code.
 */
export function cellValue(v: unknown): unknown {
  if (v === null || v === undefined) return "";
  if (typeof v === "string" && v.startsWith("=")) return `'${v}`;
  return v;
}

async function hashOf(cells: unknown[][]): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(cells))
  );
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Make the sheet's tabs match `tabs`: rewrite those whose data changed since `previous`
 * (tab → hash), add new ones, drop tabs no output names. Returns the hashes to keep and
 * which tabs were written.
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
    hashes[tab.title] = await hashOf(tab.cells);
    if (previous[tab.title] !== hashes[tab.title]) changed.push(tab);
  }
  const meta = await sheetsFetch<{ sheets?: { properties: { sheetId: number; title: string } }[] }>(
    token,
    `${SHEETS_API}/${spreadsheetId}?fields=sheets.properties(sheetId,title)`
  );
  const existing = new Map(
    (meta.sheets ?? []).map((s) => [s.properties.title, s.properties.sheetId])
  );
  const wanted = new Set(tabs.map((t) => t.title));
  const removed = [...existing.keys()].filter((t) => !wanted.has(t));
  // A tab missing from the sheet is rewritten whatever its hash (someone deleted it).
  for (const tab of tabs) {
    if (!existing.has(tab.title) && !changed.includes(tab)) changed.push(tab);
  }
  if (!changed.length && !removed.length) return { hashes, written: [], removed: [] };

  const grid = (t: OutputTab) => ({
    rowCount: Math.max(t.cells.length, 2),
    columnCount: Math.max(t.cells[0]?.length ?? 1, 1),
    frozenRowCount: 1,
  });
  const requests: Json[] = changed.map((t) => {
    const id = existing.get(t.title);
    return id === undefined
      ? { addSheet: { properties: { title: t.title, gridProperties: grid(t) } } }
      : {
          updateSheetProperties: {
            properties: { sheetId: id, gridProperties: grid(t) },
            fields: "gridProperties(rowCount,columnCount,frozenRowCount)",
          },
        };
  });
  // Added before removed, in one batch, so the sheet is never left with no tab at all.
  for (const title of removed) requests.push({ deleteSheet: { sheetId: existing.get(title) } });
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
          values: t.cells.map((row) => row.map(cellValue)),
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
