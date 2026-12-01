import { DurableObject } from "cloudflare:workers";
import { applyMigrations, type Migration } from "../schema";
import {
  checkDefinition,
  cleanFormula,
  coerce,
  columnNamed,
  describeColumn,
  describeRow,
  evaluate,
  filterRows,
  groupRows,
  checkPivots,
  describePivot,
  isError,
  renameInFormula,
  renameInPivot,
  showCell,
  type Aggregate,
  type Cell,
  type ColumnType,
  type DateRange,
  type NumberFormat,
  type Period,
  type QueryResult,
  type RowFilter,
  type SheetColumn,
  type SheetLimits,
  type SheetPivot,
  type SheetPivotView,
  type SheetRow,
  type SheetSummaryDef,
  type SheetView,
  type StoredRow,
} from "./sheet";

/**
 * One account's lists. A list is one of two kinds: a "doc", a named, ordered list of
 * short entries (groceries, books to read, people to call), or a "sheet", a small
 * spreadsheet of typed columns, computed columns and named summaries (see `./sheet`).
 * One object per account, named by the owner's email, so every agent the account owns
 * and every session of each reads and writes the same lists.
 */

export type ListItem = { id: number; text: string };
export type ListKind = "doc" | "sheet";

/** A list without its entries: what the model is shown at the start of every turn. */
export type ListSummary = {
  id: number;
  name: string;
  description: string;
  kind: ListKind;
  /** Entries on a doc, rows on a sheet. */
  items: number;
  updated_at: number;
  /**
   * A sheet's columns, summaries with their values and latest rows, as prompt lines.
   * Only while the index's character budget lasts; past it, the name and count do.
   */
  detail?: string;
};

/** A list with its contents: a doc's entries, or a sheet evaluated (its `items` empty). */
export type UserList = Omit<ListSummary, "items" | "detail"> & {
  items: ListItem[];
  sheet?: SheetView;
};

/** A column as the model defines it. */
export type ColumnSpec = {
  name: string;
  type: ColumnType;
  required?: boolean;
  options?: string[];
  formula?: string;
  format?: NumberFormat;
};

/**
 * One change to a sheet's columns, applied in order with the rest of its batch. `before`
 * places a new or moved column ahead of the column it names; without it, at the end.
 */
export type ColumnChange =
  | ({ op: "add"; before?: string } & ColumnSpec)
  | { op: "rename"; column: string; to: string }
  | { op: "retype"; column: string; type?: ColumnType; required?: boolean; options?: string[] }
  | { op: "remove"; column: string }
  | { op: "move"; column: string; before?: string }
  | { op: "format"; column: string; format: NumberFormat | null }
  | { op: "set_formula"; column: string; formula: string }
  | { op: "clear_formula"; column: string };

/** A change to the user's own sheet from the grid: its columns or its summaries. */
export type StructureEdit = {
  columns?: ColumnChange[];
  summaries?: { set?: SheetSummaryDef[]; remove?: string[] };
  pivots?: { set?: SheetPivot[]; remove?: string[] };
};

/** The user's edits to a sheet's rows, applied together: removals, changes, additions. */
export type SheetEdit = {
  add?: Record<string, unknown>[];
  update?: { id: number; values: Record<string, unknown> }[];
  remove?: number[];
};

/** A summary with its value as the sheet now stands. */
export type SummaryValue = { name: string; formula: string; value: Cell };

/** What a row write returns: the rows written, and the summaries after it. */
export type SheetWrite = { rows: SheetRow[]; summaries: SummaryValue[] };

/** A page of a sheet, as read_sheet returns it. */
export type SheetPage = {
  name: string;
  description: string;
  columns: SheetColumn[];
  summaries: { name: string; formula: string; value: Cell }[];
  pivots: SheetPivot[];
  rows: SheetRow[];
  /** Rows on the sheet, rows matching the filter, and where this page starts. */
  total: number;
  matched: number;
  offset: number;
};

/** The ceilings a write is checked against, from the deployment settings. */
export type ListLimits = { lists: number; items: number; chars: number };

export const USER_LISTS_MIGRATIONS: readonly Migration[] = [
  {
    name: "baseline",
    up: (sql) => {
      sql.exec(
        `CREATE TABLE IF NOT EXISTS lists (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           name TEXT NOT NULL UNIQUE COLLATE NOCASE,
           description TEXT NOT NULL DEFAULT '',
           created_at INTEGER NOT NULL,
           updated_at INTEGER NOT NULL
         )`
      );
      sql.exec(
        `CREATE TABLE IF NOT EXISTS list_items (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           list_id INTEGER NOT NULL,
           text TEXT NOT NULL,
           created_at INTEGER NOT NULL
         )`
      );
      sql.exec(`CREATE INDEX IF NOT EXISTS list_items_list ON list_items (list_id, id)`);
    },
  },
  {
    // Every list made before this is a doc of entries, and stays one.
    name: "sheets",
    up: (sql) => {
      sql.exec(`ALTER TABLE lists ADD COLUMN kind TEXT NOT NULL DEFAULT 'doc'`);
      sql.exec(`ALTER TABLE lists ADD COLUMN columns TEXT NOT NULL DEFAULT '[]'`);
      sql.exec(`ALTER TABLE lists ADD COLUMN summaries TEXT NOT NULL DEFAULT '[]'`);
      sql.exec(
        `CREATE TABLE IF NOT EXISTS sheet_rows (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           list_id INTEGER NOT NULL,
           data TEXT NOT NULL,
           created_at INTEGER NOT NULL
         )`
      );
      sql.exec(`CREATE INDEX IF NOT EXISTS sheet_rows_list ON sheet_rows (list_id, id)`);
    },
  },
  {
    // Saved pivots on a sheet; none on every sheet made before.
    name: "sheet-pivots",
    up: (sql) => {
      sql.exec(`ALTER TABLE lists ADD COLUMN pivots TEXT NOT NULL DEFAULT '[]'`);
    },
  },
];

type ListRow = Omit<ListSummary, "items" | "detail"> & {
  columns: string;
  summaries: string;
  pivots: string;
};

/** A sheet as loaded for one call: its definition and stored rows. */
type LoadedSheet = {
  list: ListRow;
  columns: SheetColumn[];
  summaries: SheetSummaryDef[];
  pivots: SheetPivot[];
};

const lower = (s: string) => s.toLowerCase();

/** A list name as stored: one line, trimmed. Names are matched without regard to case. */
export function listName(name: string): string {
  return name.replace(/\s+/g, " ").trim().slice(0, 100);
}

export class UserLists extends DurableObject {
  private ready = false;

  private ensureSchema() {
    if (this.ready) return;
    applyMigrations(this.ctx, USER_LISTS_MIGRATIONS);
    this.ready = true;
  }

  private rows<T>(query: string, ...bindings: unknown[]): T[] {
    return this.ctx.storage.sql.exec(query, ...(bindings as never[])).toArray() as T[];
  }

  private findAny(name: string): ListRow {
    const row = this.rows<ListRow>(
      `SELECT id, name, description, kind, updated_at, columns, summaries, pivots
       FROM lists WHERE name = ? LIMIT 1`,
      listName(name)
    )[0];
    if (!row) throw new Error(`there is no list called "${listName(name)}"`);
    return row;
  }

  /** A doc by name; a sheet of that name is refused with the tools that fit it. */
  private find(name: string): Omit<ListSummary, "items" | "detail"> {
    const { columns: _c, summaries: _s, pivots: _p, ...row } = this.findAny(name);
    if (row.kind === "sheet") {
      throw new Error(
        `"${row.name}" is a sheet, not a list of entries; use read_sheet, add_rows, update_rows or remove_rows`
      );
    }
    return row;
  }

  private findSheet(name: string): LoadedSheet {
    const list = this.findAny(name);
    if (list.kind !== "sheet") {
      throw new Error(
        `"${list.name}" is a list of entries, not a sheet; use read_list, add_to_list, edit_list_item or remove_from_list`
      );
    }
    return {
      list,
      columns: JSON.parse(list.columns) as SheetColumn[],
      summaries: JSON.parse(list.summaries) as SheetSummaryDef[],
      pivots: JSON.parse(list.pivots) as SheetPivot[],
    };
  }

  private storedRows(listId: number): StoredRow[] {
    return this.rows<{ id: number; data: string }>(
      `SELECT id, data FROM sheet_rows WHERE list_id = ? ORDER BY id`,
      listId
    ).map((r) => ({ id: r.id, data: JSON.parse(r.data) as Record<string, Cell> }));
  }

  private evaluated(sheet: LoadedSheet) {
    return evaluate(sheet.columns, sheet.summaries, this.storedRows(sheet.list.id));
  }

  /**
   * After a row write: the rows written, with their computed values, and every summary
   * as it now stands, from one evaluation. The summaries give the model a total to quote
   * instead of one it adds up itself.
   */
  private written(sheet: LoadedSheet, ids: Set<number>): SheetWrite {
    const { rows, summaries } = this.evaluated(sheet);
    return {
      rows: rows.filter((r) => ids.has(r.id)),
      summaries: sheet.summaries.map((s) => ({ ...s, value: summaries[s.name] ?? null })),
    };
  }

  /** Every summary's current value; none evaluated when the sheet has none. */
  private summaryValues(sheet: LoadedSheet): SummaryValue[] {
    if (sheet.summaries.length === 0) return [];
    const { summaries } = this.evaluated(sheet);
    return sheet.summaries.map((s) => ({ ...s, value: summaries[s.name] ?? null }));
  }

  private touch(id: number) {
    this.ctx.storage.sql.exec(`UPDATE lists SET updated_at = ? WHERE id = ?`, Date.now(), id);
  }

  private itemsOf(id: number): ListItem[] {
    return this.rows<ListItem>(`SELECT id, text FROM list_items WHERE list_id = ? ORDER BY id`, id);
  }

  /**
   * Every list with how many entries (or rows) it holds, most recently changed first.
   * Given a character budget, sheets carry their `detail` while it lasts: evaluating a
   * sheet is the cost, so the ones past the budget are not evaluated at all.
   */
  index(contextChars = 0): ListSummary[] {
    this.ensureSchema();
    const lists = this.rows<ListSummary & { columns: string; summaries: string; pivots: string }>(
      `SELECT l.id, l.name, l.description, l.kind, l.updated_at, l.columns, l.summaries, l.pivots,
              CASE l.kind
                WHEN 'sheet' THEN (SELECT COUNT(*) FROM sheet_rows r WHERE r.list_id = l.id)
                ELSE (SELECT COUNT(*) FROM list_items i WHERE i.list_id = l.id)
              END AS items
       FROM lists l ORDER BY l.updated_at DESC, l.id DESC`
    );
    let budget = contextChars;
    return lists.map(({ columns, summaries, pivots, ...list }) => {
      if (list.kind !== "sheet" || budget <= 0) return list;
      const sheet: LoadedSheet = {
        list: { ...list, columns, summaries, pivots },
        columns: JSON.parse(columns) as SheetColumn[],
        summaries: JSON.parse(summaries) as SheetSummaryDef[],
        pivots: JSON.parse(pivots) as SheetPivot[],
      };
      const detail = sheetDetail(sheet, this.evaluated(sheet));
      budget -= detail.length;
      return budget >= 0 ? { ...list, detail } : list;
    });
  }

  /** Every list with its entries, or a sheet evaluated, for the files view. */
  all(): UserList[] {
    return this.index().map(({ items: _count, detail: _d, ...list }) => {
      if (list.kind !== "sheet") return { ...list, items: this.itemsOf(list.id) };
      return this.sheetList(this.findSheet(list.name));
    });
  }

  /** A sheet as the files view shows it: evaluated, columns without their ids. */
  private sheetList(sheet: LoadedSheet): UserList {
    const { columns: _c, summaries: _s, pivots: _p, ...list } = sheet.list;
    const { rows, summaries } = this.evaluated(sheet);
    return {
      ...list,
      items: [],
      sheet: {
        columns: sheet.columns.map(({ id: _id, ...c }) => c),
        summaries: sheet.summaries.map((s) => ({ ...s, value: summaries[s.name] ?? null })),
        rows,
        pivots: pivotTables(sheet, rows),
      },
    };
  }

  read(name: string): UserList {
    this.ensureSchema();
    const list = this.find(name);
    return { ...list, items: this.itemsOf(list.id) };
  }

  /**
   * Create a list. A sheet is created with its columns, checked like any later change
   * to them; a doc ignores `columns`.
   */
  create(
    name: string,
    description: string,
    limits: ListLimits,
    kind: ListKind = "doc",
    columns: ColumnSpec[] = [],
    sheetLimits?: SheetLimits
  ): ListSummary {
    this.ensureSchema();
    if (kind !== "doc" && kind !== "sheet")
      throw new Error(`kind is "doc" or "sheet", not "${kind}"`);
    let defined: SheetColumn[] = [];
    if (kind === "sheet") {
      if (!sheetLimits) throw new Error("sheet limits are missing");
      defined = (Array.isArray(columns) ? columns : []).map((c, i) => columnFrom(c, i + 1));
      checkDefinition(defined, [], sheetLimits);
    }
    const clean = listName(name);
    if (!clean) throw new Error("a list needs a name");
    const taken = this.rows(`SELECT id FROM lists WHERE name = ? LIMIT 1`, clean)[0];
    if (taken) throw new Error(`a list called "${clean}" already exists`);
    const count = this.rows<{ n: number }>(`SELECT COUNT(*) AS n FROM lists`)[0].n;
    if (count >= limits.lists) {
      throw new Error(`the ${limits.lists} list limit is reached; delete a list first`);
    }
    const now = Date.now();
    const desc = description.trim().slice(0, limits.chars);
    const { id } = this.rows<{ id: number }>(
      `INSERT INTO lists (name, description, kind, columns, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
      clean,
      desc,
      kind,
      JSON.stringify(defined),
      now,
      now
    )[0];
    return { id, name: clean, description: desc, kind, items: 0, updated_at: now };
  }

  /** Append entries in order. All or none: a batch that would pass the limit adds nothing. */
  add(name: string, texts: string[], limits: ListLimits): ListItem[] {
    this.ensureSchema();
    const list = this.find(name);
    const clean = texts.map((t) => t.trim()).filter(Boolean);
    if (clean.length === 0) throw new Error("nothing to add");
    const long = clean.find((t) => t.length > limits.chars);
    if (long) throw new Error(`an entry may be at most ${limits.chars} characters`);
    const count = this.rows<{ n: number }>(
      `SELECT COUNT(*) AS n FROM list_items WHERE list_id = ?`,
      list.id
    )[0].n;
    if (count + clean.length > limits.items) {
      throw new Error(
        `"${list.name}" would pass the ${limits.items} entry limit (it holds ${count})`
      );
    }
    const now = Date.now();
    const added = this.ctx.storage.transactionSync(() =>
      clean.map(
        (text) =>
          this.rows<ListItem>(
            `INSERT INTO list_items (list_id, text, created_at) VALUES (?, ?, ?)
             RETURNING id, text`,
            list.id,
            text,
            now
          )[0]
      )
    );
    this.touch(list.id);
    return added;
  }

  edit(name: string, itemId: number, text: string, limits: ListLimits): ListItem {
    this.ensureSchema();
    const list = this.find(name);
    const clean = text.trim();
    if (!clean) throw new Error("an entry cannot be empty; remove it instead");
    if (clean.length > limits.chars) {
      throw new Error(`an entry may be at most ${limits.chars} characters`);
    }
    const row = this.rows<ListItem>(
      `UPDATE list_items SET text = ? WHERE id = ? AND list_id = ? RETURNING id, text`,
      clean,
      itemId,
      list.id
    )[0];
    if (!row) throw new Error(`"${list.name}" has no entry #${itemId}`);
    this.touch(list.id);
    return row;
  }

  /** Remove entries by id; returns how many went. Ids not on the list are ignored. */
  remove(name: string, itemIds: number[]): number {
    this.ensureSchema();
    const list = this.find(name);
    let removed = 0;
    this.ctx.storage.transactionSync(() => {
      for (const id of itemIds) {
        removed += this.rows(
          `DELETE FROM list_items WHERE id = ? AND list_id = ? RETURNING id`,
          id,
          list.id
        ).length;
      }
    });
    if (removed > 0) this.touch(list.id);
    return removed;
  }

  /** Delete a list and every entry or row on it; returns its name as stored. */
  drop(name: string): string {
    this.ensureSchema();
    const list = this.findAny(name);
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(`DELETE FROM list_items WHERE list_id = ?`, list.id);
      this.ctx.storage.sql.exec(`DELETE FROM sheet_rows WHERE list_id = ?`, list.id);
      this.ctx.storage.sql.exec(`DELETE FROM lists WHERE id = ?`, list.id);
    });
    return list.name;
  }

  // ------------------------------------------------------------ sheets

  /**
   * Apply a batch of column changes in order, then check the result whole: the
   * definition, every existing row against it, and every formula evaluated. All or
   * none. A rename carries into every formula that uses the old name. Returns the
   * columns and each computed column's value in the latest row.
   */
  defineColumns(
    name: string,
    changes: ColumnChange[],
    limits: SheetLimits
  ): { columns: SheetColumn[]; samples: Record<string, Cell>; errors: Record<string, number> } {
    this.ensureSchema();
    const sheet = this.findSheet(name);
    if (!Array.isArray(changes) || changes.length === 0) throw new Error("no column changes given");
    const columns = sheet.columns.map((c) => ({ ...c }));
    const summaries = sheet.summaries.map((s) => ({ ...s }));
    let pivots = sheet.pivots;
    let nextId = Math.max(0, ...columns.map((c) => c.id)) + 1;
    const stored = this.storedRows(sheet.list.id);
    const hasValues = (c: SheetColumn) =>
      stored.filter((r) => r.data[String(c.id)] !== null && r.data[String(c.id)] !== undefined)
        .length;
    const at = (column: string) => columns.indexOf(columnNamed(columns, String(column ?? "")));
    /** Put a column ahead of `before`, or at the end without it. */
    const place = (column: SheetColumn, before?: string) => {
      if (before === undefined || before === null || before === "") columns.push(column);
      else columns.splice(at(before), 0, column);
    };
    changes.forEach((change, i) => {
      const step = `change ${i + 1} (${change?.op})`;
      try {
        switch (change.op) {
          case "add":
            place(columnFrom(change, nextId++), change.before);
            break;
          case "rename": {
            const c = columns[at(change.column)];
            const to = String(change.to ?? "").trim();
            for (const other of columns) {
              if (other.formula !== undefined)
                other.formula = renameInFormula(other.formula, c.name, to);
            }
            for (const s of summaries) s.formula = renameInFormula(s.formula, c.name, to);
            pivots = pivots.map((p) => renameInPivot(p, c.name, to));
            c.name = to;
            break;
          }
          case "move": {
            const [c] = columns.splice(at(change.column), 1);
            place(c, change.before);
            break;
          }
          case "format": {
            const c = columns[at(change.column)];
            if (change.format === null || change.format === undefined) delete c.format;
            else c.format = cleanFormat(change.format);
            break;
          }
          case "retype": {
            const c = columns[at(change.column)];
            if (c.formula !== undefined && change.required)
              throw new Error("a computed column cannot be required");
            if (change.type !== undefined) c.type = change.type;
            if (change.required !== undefined) c.required = Boolean(change.required);
            if (change.options !== undefined) c.options = cleanOptions(change.options);
            if (c.type !== "choice") delete c.options;
            break;
          }
          case "remove":
            columns.splice(at(change.column), 1);
            break;
          case "set_formula": {
            const c = columns[at(change.column)];
            const filled = c.formula === undefined ? hasValues(c) : 0;
            if (filled > 0) {
              throw new Error(
                `${c.name} holds values in ${filled} rows; add a new computed column instead of replacing them`
              );
            }
            c.formula = cleanFormula(String(change.formula ?? ""));
            c.required = false;
            break;
          }
          case "clear_formula":
            delete columns[at(change.column)].formula;
            break;
          default:
            throw new Error(
              `op is one of add, rename, retype, remove, move, format, set_formula, clear_formula`
            );
        }
      } catch (err) {
        throw new Error(`${step}: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
    checkDefinition(columns, summaries, limits);
    pivots = checkPivots(columns, pivots, limits);

    // Every existing row against the new definition, before anything is written.
    const problems: string[] = [];
    const rewritten = stored.map((row) => {
      const data: Record<string, Cell> = {};
      for (const c of columns) {
        if (c.formula !== undefined) continue;
        const was = row.data[String(c.id)] ?? null;
        const got = coerce(c, was, limits.cell_chars);
        if ("error" in got) problems.push(`row #${row.id}: ${got.error}`);
        else data[String(c.id)] = got.value;
      }
      return { id: row.id, data };
    });
    if (problems.length) {
      throw new Error(
        `existing rows do not fit the new columns, so nothing was changed. Fix or remove these rows first (or make the column not required):\n${problems.slice(0, 8).join("\n")}${problems.length > 8 ? `\n…and ${problems.length - 8} more` : ""}`
      );
    }
    const result = evaluate(columns, summaries, rewritten);
    this.ctx.storage.transactionSync(() => {
      for (const row of rewritten) {
        this.ctx.storage.sql.exec(
          `UPDATE sheet_rows SET data = ? WHERE id = ?`,
          JSON.stringify(row.data),
          row.id
        );
      }
      this.ctx.storage.sql.exec(
        `UPDATE lists SET columns = ?, summaries = ?, pivots = ? WHERE id = ?`,
        JSON.stringify(columns),
        JSON.stringify(summaries),
        JSON.stringify(pivots),
        sheet.list.id
      );
    });
    this.touch(sheet.list.id);
    const last = result.rows[result.rows.length - 1];
    const samples: Record<string, Cell> = {};
    const errors: Record<string, number> = {};
    for (const c of columns.filter((c) => c.formula !== undefined)) {
      if (last) samples[c.name] = last.values[c.name] ?? null;
      errors[c.name] = result.rows.filter((r) => isError(r.values[c.name] ?? null)).length;
    }
    return { columns, samples, errors };
  }

  /**
   * Add, change or remove named summaries, checked and evaluated together. All or none.
   * Returns every summary with its current value.
   */
  setSummaries(
    name: string,
    set: SheetSummaryDef[],
    remove: string[],
    limits: SheetLimits
  ): { name: string; formula: string; value: Cell }[] {
    this.ensureSchema();
    const sheet = this.findSheet(name);
    const summaries = sheet.summaries.map((s) => ({ ...s }));
    for (const gone of remove ?? []) {
      const i = summaries.findIndex((s) => lower(s.name) === lower(String(gone).trim()));
      if (i < 0) {
        throw new Error(
          `there is no summary "${gone}"; the summaries are: ${summaries.map((s) => s.name).join(", ") || "none"}`
        );
      }
      summaries.splice(i, 1);
    }
    for (const s of set ?? []) {
      const clean = {
        name: String(s?.name ?? "").trim(),
        formula: cleanFormula(String(s?.formula ?? "")),
      };
      const i = summaries.findIndex((x) => lower(x.name) === lower(clean.name));
      if (i >= 0) summaries[i] = clean;
      else summaries.push(clean);
    }
    checkDefinition(sheet.columns, summaries, limits);
    const { summaries: values } = evaluate(
      sheet.columns,
      summaries,
      this.storedRows(sheet.list.id)
    );
    this.ctx.storage.sql.exec(
      `UPDATE lists SET summaries = ? WHERE id = ?`,
      JSON.stringify(summaries),
      sheet.list.id
    );
    this.touch(sheet.list.id);
    return summaries.map((s) => ({ ...s, value: values[s.name] ?? null }));
  }

  /**
   * Add, change or remove saved pivots, checked together against the columns. All or
   * none. Returns every pivot with its table as the sheet now stands.
   */
  setPivots(
    name: string,
    set: SheetPivot[],
    remove: string[],
    limits: SheetLimits
  ): SheetPivotView[] {
    this.ensureSchema();
    const sheet = this.findSheet(name);
    const pivots = [...sheet.pivots];
    for (const gone of remove ?? []) {
      const i = pivots.findIndex((p) => lower(p.name) === lower(String(gone).trim()));
      if (i < 0) {
        throw new Error(
          `there is no pivot "${gone}"; the pivots are: ${pivots.map((p) => p.name).join(", ") || "none"}`
        );
      }
      pivots.splice(i, 1);
    }
    for (const p of set ?? []) {
      const i = pivots.findIndex((x) => lower(x.name) === lower(String(p?.name ?? "").trim()));
      if (i >= 0) pivots[i] = p;
      else pivots.push(p);
    }
    const clean = checkPivots(sheet.columns, pivots, limits);
    this.ctx.storage.sql.exec(
      `UPDATE lists SET pivots = ? WHERE id = ?`,
      JSON.stringify(clean),
      sheet.list.id
    );
    this.touch(sheet.list.id);
    const saved = { ...sheet, pivots: clean };
    return pivotTables(saved, this.evaluated(saved).rows);
  }

  /** Check rows keyed by column name; every problem, or the data by column id. */
  private checkRows(
    columns: SheetColumn[],
    rows: { label: string; values: Record<string, unknown>; base?: Record<string, Cell> }[],
    limits: SheetLimits
  ): { problems: string[]; data: Record<string, Cell>[] } {
    const problems: string[] = [];
    const inputs = columns.filter((c) => c.formula === undefined);
    const data = rows.map(({ label, values, base }) => {
      const out: Record<string, Cell> = { ...(base ?? {}) };
      if (typeof values !== "object" || values === null || Array.isArray(values)) {
        problems.push(`${label}: give an object of column name → value`);
        return out;
      }
      const given = new Map<number, unknown>();
      for (const [key, value] of Object.entries(values)) {
        const c = columns.find((col) => lower(col.name) === lower(key.trim()));
        if (!c) {
          problems.push(
            `${label}: there is no column "${key}"; the columns you can set are: ${inputs.map((i) => i.name).join(", ")}`
          );
        } else if (c.formula !== undefined) {
          problems.push(
            `${label}: ${c.name} is computed (= ${c.formula}) and cannot be set; set the columns it is worked out from`
          );
        } else given.set(c.id, value);
      }
      for (const c of inputs) {
        if (!given.has(c.id) && base) continue; // an update leaves other columns as they are
        const got = coerce(c, given.get(c.id), limits.cell_chars);
        if ("error" in got) problems.push(`${label}: ${got.error}`);
        else out[String(c.id)] = got.value;
      }
      return out;
    });
    return { problems, data };
  }

  /** Add rows, all or none; returns them with their computed values, and the summaries after. */
  addRows(name: string, rows: Record<string, unknown>[], limits: SheetLimits): SheetWrite {
    this.ensureSchema();
    const sheet = this.findSheet(name);
    if (!Array.isArray(rows) || rows.length === 0) throw new Error("no rows given");
    const count = this.rows<{ n: number }>(
      `SELECT COUNT(*) AS n FROM sheet_rows WHERE list_id = ?`,
      sheet.list.id
    )[0].n;
    if (count + rows.length > limits.rows) {
      throw new Error(
        `"${sheet.list.name}" would pass the ${limits.rows} row limit (it holds ${count}); nothing was added`
      );
    }
    const { problems, data } = this.checkRows(
      sheet.columns,
      rows.map((values, i) => ({ label: `row ${i + 1}`, values })),
      limits
    );
    if (problems.length)
      throw new Error(
        `nothing was added:\n${problems.slice(0, 8).join("\n")}${problems.length > 8 ? `\n…and ${problems.length - 8} more` : ""}`
      );
    const now = Date.now();
    const ids = this.ctx.storage.transactionSync(() =>
      data.map(
        (d) =>
          this.rows<{ id: number }>(
            `INSERT INTO sheet_rows (list_id, data, created_at) VALUES (?, ?, ?) RETURNING id`,
            sheet.list.id,
            JSON.stringify(d),
            now
          )[0].id
      )
    );
    this.touch(sheet.list.id);
    const added = new Set(ids);
    return this.written(sheet, added);
  }

  /** Change values in rows by id, all or none; returns the rows as they now are. */
  updateRows(
    name: string,
    updates: { id: number; values: Record<string, unknown> }[],
    limits: SheetLimits
  ): SheetWrite {
    this.ensureSchema();
    const sheet = this.findSheet(name);
    if (!Array.isArray(updates) || updates.length === 0) throw new Error("no rows given");
    const stored = new Map(this.storedRows(sheet.list.id).map((r) => [r.id, r]));
    const missing = updates.filter((u) => !stored.has(Number(u?.id))).map((u) => `#${u?.id}`);
    if (missing.length) {
      throw new Error(
        `"${sheet.list.name}" has no row ${missing.join(", ")}; read it again for the current ids. Nothing was changed`
      );
    }
    const { problems, data } = this.checkRows(
      sheet.columns,
      updates.map((u) => ({
        label: `row #${u.id}`,
        values: u.values,
        base: stored.get(Number(u.id))!.data,
      })),
      limits
    );
    if (problems.length)
      throw new Error(`nothing was changed:\n${problems.slice(0, 8).join("\n")}`);
    this.ctx.storage.transactionSync(() => {
      updates.forEach((u, i) =>
        this.ctx.storage.sql.exec(
          `UPDATE sheet_rows SET data = ? WHERE id = ?`,
          JSON.stringify(data[i]),
          Number(u.id)
        )
      );
    });
    this.touch(sheet.list.id);
    const changed = new Set(updates.map((u) => Number(u.id)));
    return this.written(sheet, changed);
  }

  /** Remove rows by id; returns how many went. Ids not on the sheet are ignored. */
  removeRows(name: string, ids: number[]): { removed: number; summaries: SummaryValue[] } {
    this.ensureSchema();
    const sheet = this.findSheet(name);
    let removed = 0;
    this.ctx.storage.transactionSync(() => {
      for (const id of ids) {
        removed += this.rows(
          `DELETE FROM sheet_rows WHERE id = ? AND list_id = ? RETURNING id`,
          id,
          sheet.list.id
        ).length;
      }
    });
    if (removed > 0) this.touch(sheet.list.id);
    return { removed, summaries: this.summaryValues(sheet) };
  }

  /**
   * The user's own edits from the sheet grid: rows removed, changed and added in one
   * go, all or none. Checked like the model's writes. Returns the sheet as it now is.
   */
  editSheet(id: number, edit: SheetEdit, limits: SheetLimits): UserList {
    this.ensureSchema();
    const row = this.rows<{ name: string }>(`SELECT name FROM lists WHERE id = ?`, Number(id))[0];
    if (!row) throw new Error("this list no longer exists");
    const sheet = this.findSheet(row.name);
    const add = edit.add ?? [];
    const update = edit.update ?? [];
    const remove = new Set((edit.remove ?? []).map(Number));
    if (!Array.isArray(add) || !Array.isArray(update)) throw new Error("add and update are arrays");
    const stored = new Map(this.storedRows(sheet.list.id).map((r) => [r.id, r]));
    const missing = update
      .filter((u) => !stored.has(Number(u?.id)) || remove.has(Number(u?.id)))
      .map((u) => `#${u?.id}`);
    if (missing.length) {
      throw new Error(`row ${missing.join(", ")} is no longer on the sheet; nothing was changed`);
    }
    const removing = [...remove].filter((r) => stored.has(r)).length;
    if (stored.size - removing + add.length > limits.rows) {
      throw new Error(`the sheet would pass its ${limits.rows} row limit; nothing was added`);
    }
    const { problems, data } = this.checkRows(
      sheet.columns,
      [
        ...update.map((u) => ({
          label: `row #${u.id}`,
          values: u.values,
          base: stored.get(Number(u.id))!.data,
        })),
        ...add.map((values, i) => ({ label: `new row ${i + 1}`, values })),
      ],
      limits
    );
    if (problems.length) {
      throw new Error(
        `nothing was changed:\n${problems.slice(0, 8).join("\n")}${problems.length > 8 ? `\n…and ${problems.length - 8} more` : ""}`
      );
    }
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      for (const r of remove) {
        this.ctx.storage.sql.exec(
          `DELETE FROM sheet_rows WHERE id = ? AND list_id = ?`,
          r,
          sheet.list.id
        );
      }
      update.forEach((u, i) =>
        this.ctx.storage.sql.exec(
          `UPDATE sheet_rows SET data = ? WHERE id = ?`,
          JSON.stringify(data[i]),
          Number(u.id)
        )
      );
      for (const d of data.slice(update.length)) {
        this.ctx.storage.sql.exec(
          `INSERT INTO sheet_rows (list_id, data, created_at) VALUES (?, ?, ?)`,
          sheet.list.id,
          JSON.stringify(d),
          now
        );
      }
    });
    if (remove.size || update.length || add.length) this.touch(sheet.list.id);
    return this.sheetList(sheet);
  }

  /**
   * The user's own changes to a sheet's structure from the grid: columns added, renamed,
   * moved, retyped, formatted, given or cleared formulas, and summaries set or removed.
   * Checked like the model's own; columns first, then summaries, each all or none.
   * Returns the sheet as it now is.
   */
  editStructure(id: number, edit: StructureEdit, limits: SheetLimits): UserList {
    this.ensureSchema();
    const row = this.rows<{ name: string }>(`SELECT name FROM lists WHERE id = ?`, Number(id))[0];
    if (!row) throw new Error("this list no longer exists");
    this.findSheet(row.name);
    if (!edit?.columns?.length && !edit?.summaries && !edit?.pivots) {
      throw new Error("no changes given");
    }
    if (edit.columns?.length) this.defineColumns(row.name, edit.columns, limits);
    if (edit.summaries) {
      this.setSummaries(row.name, edit.summaries.set ?? [], edit.summaries.remove ?? [], limits);
    }
    if (edit.pivots) {
      this.setPivots(row.name, edit.pivots.set ?? [], edit.pivots.remove ?? [], limits);
    }
    return this.sheetList(this.findSheet(row.name));
  }

  /** A page of a sheet: columns, summaries with values, and the matching rows. */
  readSheet(
    name: string,
    options: { offset?: number; limit?: number; filter?: RowFilter; range?: DateRange },
    limits: SheetLimits
  ): SheetPage {
    this.ensureSchema();
    const sheet = this.findSheet(name);
    const { rows, summaries } = this.evaluated(sheet);
    const matched = filterRows(sheet.columns, rows, options.filter, options.range);
    const offset = Math.max(0, Math.floor(Number(options.offset) || 0));
    const limit = Math.min(
      limits.page_rows,
      Math.max(1, Math.floor(Number(options.limit) || limits.page_rows))
    );
    return {
      name: sheet.list.name,
      description: sheet.list.description,
      columns: sheet.columns,
      summaries: sheet.summaries.map((s) => ({ ...s, value: summaries[s.name] ?? null })),
      pivots: sheet.pivots,
      rows: matched.slice(offset, offset + limit),
      total: rows.length,
      matched: matched.length,
      offset,
    };
  }

  /** Group the (filtered) rows by one column and aggregate others. */
  querySheet(
    name: string,
    query: {
      group_by?: string;
      period?: Period;
      aggregates: Aggregate[];
      filter?: RowFilter;
      range?: DateRange;
    }
  ): QueryResult {
    this.ensureSchema();
    const sheet = this.findSheet(name);
    const { rows } = this.evaluated(sheet);
    const matched = filterRows(sheet.columns, rows, query.filter, query.range);
    return groupRows(sheet.columns, matched, query.group_by, query.aggregates ?? [], query.period);
  }

  /** Drop every list: the account was deactivated. */
  async wipe(): Promise<void> {
    await this.ctx.storage.deleteAll();
    this.ready = false;
  }
}

function cleanOptions(options: unknown): string[] {
  return Array.isArray(options) ? options.map((o) => String(o).trim()) : [];
}

/** A column spec from the model made into a stored column. */
function columnFrom(spec: ColumnSpec, id: number): SheetColumn {
  const column: SheetColumn = {
    id,
    name: String(spec?.name ?? "").trim(),
    type: spec?.type,
    required: Boolean(spec?.required),
  };
  if (spec?.type === "choice" || spec?.options !== undefined)
    column.options = cleanOptions(spec?.options);
  if (spec?.formula !== undefined && spec.formula !== null && String(spec.formula).trim() !== "") {
    column.formula = cleanFormula(String(spec.formula));
  }
  if (spec?.format !== undefined && spec.format !== null) column.format = cleanFormat(spec.format);
  return column;
}

/** A number format as stored: only its known fields, the currency code upper-cased. */
function cleanFormat(f: NumberFormat): NumberFormat {
  const out: NumberFormat = { style: f?.style };
  if (f?.decimals !== undefined && f.decimals !== null) out.decimals = Number(f.decimals);
  if (f?.currency !== undefined && f.currency !== null)
    out.currency = String(f.currency).trim().toUpperCase();
  return out;
}

/** Every saved pivot of a sheet with its table over `rows`. */
function pivotTables(sheet: LoadedSheet, rows: SheetRow[]): SheetPivotView[] {
  return sheet.pivots.map((p) => ({
    ...p,
    result: groupRows(sheet.columns, rows, p.group_by, p.aggregates, p.period),
  }));
}

/** How many of a sheet's latest rows the per-turn index shows. */
const INDEX_ROWS = 3;

/** A sheet's lines in the per-turn index: columns, summaries with values, latest rows. */
function sheetDetail(sheet: LoadedSheet, result: ReturnType<typeof evaluate>): string {
  const { list, columns, summaries } = sheet;
  const n = result.rows.length;
  const lines = [
    `- ${list.name} (sheet, ${n} ${n === 1 ? "row" : "rows"})${list.description ? `: ${list.description}` : ""}`,
    `  columns: ${columns.map(describeColumn).join(", ")}`,
  ];
  if (summaries.length) {
    lines.push(
      `  summaries: ${summaries.map((s) => `${s.name} = ${s.formula} → ${showCell(result.summaries[s.name] ?? null)}`).join("; ")}`
    );
  }
  if (sheet.pivots.length) {
    lines.push(`  pivots: ${sheet.pivots.map(describePivot).join("; ")}`);
  }
  if (n) {
    lines.push(`  latest rows: ${result.rows.slice(-INDEX_ROWS).map(describeRow).join(" | ")}`);
  }
  return lines.join("\n");
}
