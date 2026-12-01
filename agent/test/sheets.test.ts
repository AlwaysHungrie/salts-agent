import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { HyperFormula } from "hyperformula";
import { LISTS_INSTRUCTIONS, runTool, toolsFor, type ToolContext } from "../src/capabilities";
import { DEFAULT_CONFIG, type Config, type ListSummary, type UserLists } from "../src/registry";
import { FORMULA_FUNCTIONS } from "../src/registry/sheet";
import { USER_LISTS_MIGRATIONS } from "../src/registry/user-lists";
import { applyMigrations } from "../src/schema";
import { listsIndex } from "../src/session/context";
import { SHIPPED } from "./shipped";
import { inverseStructure } from "../../frontend/src/lib/sheet-grid";
import type { StructureEdit } from "../src/registry";

/**
 * Sheets: lists of kind "sheet", with typed columns, computed columns and summaries,
 * evaluated by HyperFormula from the stored rows on every read. These pin the checks
 * every write passes (all or none, with errors the model can act on), the evaluated
 * numbers, and that docs behave as they always have.
 */

const LIMITS = { lists: 5, items: 5, chars: 100 };
const SHEET = {
  columns: 10,
  rows: 6,
  summaries: 3,
  formula_chars: 120,
  cell_chars: 20,
  page_rows: 4,
};

const listsOf = (owner = crypto.randomUUID()) => env.UserLists.get(env.UserLists.idFromName(owner));
type Stub = ReturnType<typeof listsOf>;

/** Assert the object refuses a call, inside the object (see user-lists.test.ts). */
async function refused(lists: Stub, call: (o: UserLists) => unknown, message: string | RegExp) {
  await runInDurableObject(lists, (o: UserLists) => {
    expect(() => call(o)).toThrow(message);
  });
}

const SALES = [
  { name: "date", type: "date" as const, required: true },
  { name: "product", type: "text" as const, required: true },
  { name: "qty", type: "number" as const, required: true },
  { name: "price", type: "number" as const, required: true },
  { name: "courier", type: "number" as const },
  { name: "commission", type: "number" as const },
  { name: "returned", type: "bool" as const },
  {
    name: "profit",
    type: "number" as const,
    formula: "IF(returned, -courier, qty*price - courier - commission)",
  },
];

async function salesSheet(lists: Stub, limits = SHEET) {
  await lists.create("Sales", "Diary sales, in ₹", LIMITS, "sheet", SALES, limits);
}

describe("a sheet, end to end", () => {
  it("works out profit and total_profit exactly", async () => {
    const lists = listsOf();
    await salesSheet(lists);
    const { rows: added } = await lists.addRows(
      "sales",
      [
        { date: "2026-11-23", product: "diary", qty: 3, price: 150, courier: 60, commission: 15 },
        { date: "2026-11-24", product: "pen", qty: 10, price: 20, courier: 40, commission: 0 },
        { date: "2026-11-25", product: "diary", qty: 1, price: 150, courier: 60, returned: true },
        { date: "2026-11-30", product: "pen", qty: 2, price: 20, courier: 50, commission: 5 },
      ],
      SHEET
    );
    // 3*150-60-15 = 375; 10*20-40-0 = 160; returned → -60; 2*20-50-5 = -15
    expect(added.map((r) => r.values.profit)).toEqual([375, 160, -60, -15]);

    const summaries = await lists.setSummaries(
      "Sales",
      [
        { name: "total_profit", formula: "SUM(profit)" },
        { name: "loss_rows", formula: 'COUNTIF(profit, "<0")' },
        { name: "revenue", formula: "=SUM(qty * price)" },
      ],
      [],
      SHEET
    );
    expect(summaries).toEqual([
      { name: "total_profit", formula: "SUM(profit)", value: 460 },
      { name: "loss_rows", formula: 'COUNTIF(profit, "<0")', value: 2 },
      { name: "revenue", formula: "SUM(qty * price)", value: 450 + 200 + 150 + 40 },
    ]);

    const byProduct = await lists.querySheet("Sales", {
      group_by: "product",
      aggregates: [{ fn: "sum", column: "profit" }, { fn: "count" }],
    });
    expect(byProduct.groups).toEqual([
      { key: "diary", rows: 2, values: [315, 2] },
      { key: "pen", rows: 2, values: [145, 2] },
    ]);
    expect(byProduct.total).toEqual({ rows: 4, values: [460, 4] });

    const byWeek = await lists.querySheet("Sales", {
      group_by: "date",
      period: "week",
      aggregates: [{ fn: "sum", column: "profit" }],
    });
    expect(byWeek.groups.map((g) => [g.key, g.values[0]])).toEqual([
      ["week of 2026-11-23", 475],
      ["week of 2026-11-30", -15],
    ]);
  });

  it("runs through the tools, which quote the numbers", async () => {
    const owner = crypto.randomUUID();
    const ctx = {
      config: { ...SHIPPED.config_defaults, ...DEFAULT_CONFIG, cap_user_lists: 1 } as Config,
      settings: { ...SHIPPED },
      lists: async () => listsOf(owner),
    } as unknown as ToolContext;
    const run = async (name: string, args: Record<string, unknown>) =>
      (await runTool(name, args, ctx)).content;

    expect(await run("create_list", { name: "Sales", kind: "sheet", columns: SALES })).toContain(
      'Created the sheet "Sales" with columns: date:date required'
    );
    expect(
      await run("add_rows", {
        name: "Sales",
        rows: [{ date: "2026-11-23", product: "diary", qty: 3, price: 150, courier: 60 }],
      })
    ).toMatch(/#\d+ date=2026-11-23, product=diary, qty=3, price=150, courier=60, profit=390/);
    expect(
      await run("set_summaries", {
        name: "Sales",
        set: [{ name: "total", formula: "SUM(profit)" }],
      })
    ).toContain("total = SUM(profit) → 390");
    // Every row write ends with the summaries as they now stand, for the model to quote
    // instead of adding up a running total itself.
    const returned = await run("add_rows", {
      name: "Sales",
      rows: [
        { date: "2026-11-24", product: "diary", qty: 1, price: 150, courier: 60, returned: true },
      ],
    });
    expect(returned).toMatch(/profit=-60\nSummaries now: total = 330$/);
    const returnId = Number(returned.match(/#(\d+) /)![1]);
    expect(
      await run("update_rows", { name: "Sales", rows: [{ id: returnId, values: { courier: 50 } }] })
    ).toMatch(/profit=-50\nSummaries now: total = 340$/);
    expect(await run("remove_rows", { name: "Sales", ids: [returnId] })).toBe(
      "Removed 1 row.\nSummaries now: total = 390"
    );
    expect(
      await run("query_sheet", { name: "Sales", aggregates: [{ fn: "sum", column: "profit" }] })
    ).toBe("Over 1 rows: sum(profit) = 390");
    const read = await run("read_sheet", { name: "Sales" });
    expect(read).toContain("Summaries: total = SUM(profit) → 390");
    expect(read).toContain("Rows 1–1 of 1:");
    expect(await run("add_rows", { name: "Sales", rows: [{ qty: "lots" }] })).toContain(
      "qty must be a plain number"
    );
  });
});

describe("what a sheet refuses", () => {
  it("rows with an unknown column, a wrong type, a missing value or a bad choice, all or none", async () => {
    const lists = listsOf();
    await lists.create(
      "Stock",
      "",
      LIMITS,
      "sheet",
      [
        { name: "item", type: "text", required: true },
        { name: "count", type: "number" },
        { name: "seen", type: "date" },
        { name: "ok", type: "bool" },
        { name: "size", type: "choice", options: ["S", "M", "L"] },
        { name: "double", type: "number", formula: "count * 2" },
      ],
      SHEET
    );
    const bad = (row: Record<string, unknown>, message: string | RegExp) =>
      refused(lists, (o) => o.addRows("Stock", [{ item: "ok" }, row], SHEET), message);
    await bad(
      { item: "x", colour: "red" },
      /row 2: there is no column "colour"; the columns you can set are: item, count, seen, ok, size/
    );
    await bad(
      { item: "x", count: "₹12" },
      'count must be a plain number such as 150 or 12.5 (no currency signs, units or commas), got "₹12"'
    );
    await bad({ item: "x", seen: "28/11/2026" }, "seen must be a date written yyyy-mm-dd");
    await bad({ item: "x", seen: "2026-02-30" }, "seen must be a date written yyyy-mm-dd");
    await bad({ item: "x", ok: "maybe" }, "ok must be true or false");
    await bad({ count: 1 }, "row 2: item is required");
    await bad({ item: "x", size: "XL" }, "size must be one of: S, M, L");
    await bad({ item: "x", double: 4 }, "double is computed (= count * 2) and cannot be set");
    await bad({ item: "x".repeat(21) }, "item may be at most 20 characters");
    // Nothing from any of those batches landed, not even the good first row.
    expect((await lists.readSheet("Stock", {}, SHEET)).total).toBe(0);

    // Accepted spellings are stored in their one form.
    const {
      rows: [row],
    } = await lists.addRows(
      "Stock",
      [{ ITEM: " pen ", count: "12", ok: "yes", size: "m", seen: "2026-11-28" }],
      SHEET
    );
    expect(row.values).toEqual({
      item: "pen",
      count: 12,
      seen: "2026-11-28",
      ok: true,
      size: "M",
      double: 24,
    });
  });

  it("formulas with unknown names, cell references, banned functions, bad syntax or too many characters", async () => {
    const lists = listsOf();
    await lists.create("T", "", LIMITS, "sheet", [{ name: "a", type: "number" }], SHEET);
    const add = (formula: string) =>
      refused(
        lists,
        (o) => o.defineColumns("T", [{ op: "add", name: "b", type: "number", formula }], SHEET),
        new RegExp(formula.length > 120 ? "the limit is 120" : ".")
      );
    await refused(
      lists,
      (o) =>
        o.defineColumns("T", [{ op: "add", name: "b", type: "number", formula: "a * qty" }], SHEET),
      'the formula for column b uses "qty", which is not a column or summary; it may use: a, b'
    );
    await refused(
      lists,
      (o) =>
        o.defineColumns("T", [{ op: "add", name: "b", type: "number", formula: "a * A1" }], SHEET),
      'uses "A1", which is not a column'
    );
    await refused(
      lists,
      (o) =>
        o.defineColumns(
          "T",
          [{ op: "add", name: "b", type: "number", formula: "$A$1 * 2" }],
          SHEET
        ),
      "never use cell references"
    );
    await refused(
      lists,
      (o) =>
        o.defineColumns(
          "T",
          [{ op: "add", name: "b", type: "number", formula: 'INDIRECT("x")' }],
          SHEET
        ),
      "calls INDIRECT(), which is not allowed"
    );
    await refused(
      lists,
      (o) =>
        o.defineColumns("T", [{ op: "add", name: "b", type: "number", formula: "SUM(a" }], SHEET),
      "is not a valid formula"
    );
    await add("a+".repeat(70) + "1");
    // Text inside quotes is never a name.
    await lists.defineColumns(
      "T",
      [{ op: "add", name: "b", type: "text", formula: 'IF(a > 1, "big qty", "small")' }],
      SHEET
    );
  });

  it("formulas that refer to themselves or to each other in a circle", async () => {
    const lists = listsOf();
    await lists.create("C", "", LIMITS, "sheet", [{ name: "a", type: "number" }], SHEET);
    await refused(
      lists,
      (o) =>
        o.defineColumns("C", [{ op: "add", name: "b", type: "number", formula: "b + a" }], SHEET),
      "b refers to itself"
    );
    await refused(
      lists,
      (o) =>
        o.defineColumns(
          "C",
          [
            { op: "add", name: "b", type: "number", formula: "c + 1" },
            { op: "add", name: "c", type: "number", formula: "b + 1" },
          ],
          SHEET
        ),
      "refer to each other in a circle: b → c → b"
    );
    await refused(
      lists,
      (o) =>
        o.setSummaries(
          "C",
          [
            { name: "x", formula: "y + SUM(a)" },
            { name: "y", formula: "x" },
          ],
          [],
          SHEET
        ),
      "x → y → x"
    );
  });

  it("names that read as cell addresses, clash, or break the rules", async () => {
    const lists = listsOf();
    const create = (name: string, columns: { name: string; type: "number" }[]) =>
      refused(lists, (o) => o.create(name, "", LIMITS, "sheet", columns, SHEET), /./);
    await refused(
      lists,
      (o) => o.create("X", "", LIMITS, "sheet", [{ name: "qty1", type: "number" }], SHEET),
      "reads as a cell address"
    );
    await refused(
      lists,
      (o) => o.create("X", "", LIMITS, "sheet", [{ name: "unit price", type: "number" }], SHEET),
      "use letters, digits and underscores"
    );
    await refused(
      lists,
      (o) =>
        o.create(
          "X",
          "",
          LIMITS,
          "sheet",
          [
            { name: "Qty", type: "number" },
            { name: "qty", type: "number" },
          ],
          SHEET
        ),
      'the name "qty" is used twice'
    );
    await create("X", []);
    await refused(
      lists,
      (o) => o.create("X", "", LIMITS, "sheet", [{ name: "a", type: "colour" as "number" }], SHEET),
      'has type "colour"'
    );
    expect(await lists.index()).toEqual([]);
  });

  it("a retype or a new required column that existing rows do not fit", async () => {
    const lists = listsOf();
    await lists.create("R", "", LIMITS, "sheet", [{ name: "note", type: "text" }], SHEET);
    await lists.addRows("R", [{ note: "12" }, { note: "twelve" }, {}], SHEET);
    await refused(
      lists,
      (o) => o.defineColumns("R", [{ op: "retype", column: "note", type: "number" }], SHEET),
      /existing rows do not fit[\s\S]*note must be a plain number[\s\S]*"twelve"/
    );
    await refused(
      lists,
      (o) =>
        o.defineColumns("R", [{ op: "add", name: "who", type: "text", required: true }], SHEET),
      /who is required/
    );
    // Untouched by the refusals; then a retype the rows fit converts them.
    const [first] = (await lists.readSheet("R", {}, SHEET)).rows;
    expect(first.values.note).toBe("12");
    await lists.removeRows("R", [first.id + 1]);
    await lists.defineColumns("R", [{ op: "retype", column: "note", type: "number" }], SHEET);
    expect((await lists.readSheet("R", {}, SHEET)).rows.map((r) => r.values.note)).toEqual([
      12,
      null,
    ]);
  });

  it("setting an input column's formula while it holds values", async () => {
    const lists = listsOf();
    await lists.create(
      "F",
      "",
      LIMITS,
      "sheet",
      [
        { name: "a", type: "number" },
        { name: "b", type: "number" },
      ],
      SHEET
    );
    await lists.addRows("F", [{ a: 1, b: 2 }], SHEET);
    await refused(
      lists,
      (o) => o.defineColumns("F", [{ op: "set_formula", column: "b", formula: "a * 2" }], SHEET),
      "b holds values in 1 rows; add a new computed column instead"
    );
  });

  it("past the column, row and summary limits from the settings", async () => {
    const lists = listsOf();
    const small = { ...SHEET, columns: 2, rows: 2, summaries: 1 };
    await refused(
      lists,
      (o) =>
        o.create(
          "L",
          "",
          LIMITS,
          "sheet",
          [
            { name: "a", type: "number" },
            { name: "b", type: "number" },
            { name: "c", type: "number" },
          ],
          small
        ),
      "at most 2 columns"
    );
    await lists.create("L", "", LIMITS, "sheet", [{ name: "a", type: "number" }], small);
    await lists.addRows("L", [{ a: 1 }], small);
    await refused(
      lists,
      (o) => o.addRows("L", [{ a: 2 }, { a: 3 }], small),
      "would pass the 2 row limit (it holds 1)"
    );
    await refused(
      lists,
      (o) =>
        o.setSummaries(
          "L",
          [
            { name: "s", formula: "SUM(a)" },
            { name: "t", formula: "MAX(a)" },
          ],
          [],
          small
        ),
      "at most 1 summaries"
    );
    // Docs and sheets count together against max_user_lists.
    const two = { ...LIMITS, lists: 2 };
    await lists.create("Doc", "", two);
    await refused(
      lists,
      (o) => o.create("Another", "", two, "sheet", [{ name: "a", type: "number" }], small),
      "the 2 list limit"
    );
  });
});

describe("evaluated values", () => {
  it("returns an error cell as its error, never as 0, and carries it into totals", async () => {
    const lists = listsOf();
    await lists.create(
      "E",
      "",
      LIMITS,
      "sheet",
      [
        { name: "total", type: "number" },
        { name: "count", type: "number" },
        { name: "each", type: "number", formula: "total / count" },
      ],
      SHEET
    );
    const { rows } = await lists.addRows(
      "E",
      [
        { total: 10, count: 4 },
        { total: 5, count: 0 },
      ],
      SHEET
    );
    expect(rows.map((r) => r.values.each)).toEqual([2.5, "#DIV/0!"]);
    const [s] = await lists.setSummaries(
      "E",
      [{ name: "sum_each", formula: "SUM(each)" }],
      [],
      SHEET
    );
    expect(s.value).toBe("#DIV/0!");
    const q = await lists.querySheet("E", { aggregates: [{ fn: "sum", column: "each" }] });
    expect(q.total.values).toEqual(["#DIV/0!"]);
    const define = await lists.defineColumns(
      "E",
      [{ op: "add", name: "half", type: "number", formula: "each / 2" }],
      SHEET
    );
    expect(define.errors).toMatchObject({ each: 1, half: 1 });
  });

  it("keeps text that looks like a formula or a number as text, and computes dates", async () => {
    const lists = listsOf();
    await lists.create(
      "D",
      "",
      LIMITS,
      "sheet",
      [
        { name: "note", type: "text" },
        { name: "day", type: "date" },
        { name: "due", type: "date", formula: "day + 7" },
        { name: "month_n", type: "number", formula: "MONTH(day)" },
      ],
      SHEET
    );
    const {
      rows: [row],
    } = await lists.addRows("D", [{ note: "=1+1", day: "2026-11-28" }], SHEET);
    expect(row.values).toEqual({ note: "=1+1", day: "2026-11-28", due: "2026-12-05", month_n: 11 });
    const [s] = await lists.setSummaries(
      "D",
      [{ name: "late", formula: 'COUNTIF(day, ">=2026-11-01")' }],
      [],
      SHEET
    );
    expect(s.value).toBe(1);
  });

  it("refuses a summary that comes to a whole column", async () => {
    const lists = listsOf();
    await lists.create("A", "", LIMITS, "sheet", [{ name: "a", type: "number" }], SHEET);
    await lists.addRows("A", [{ a: 1 }, { a: 2 }], SHEET);
    const [s] = await lists.setSummaries("A", [{ name: "all_a", formula: "a" }], [], SHEET);
    expect(s.value).toBe("#VALUE!");
  });

  it("allows only functions HyperFormula has", () => {
    const known = new Set(HyperFormula.getRegisteredFunctionNames("enGB"));
    expect(FORMULA_FUNCTIONS.filter((f) => !known.has(f))).toEqual([]);
  });
});

describe("reading a sheet", () => {
  it("pages, filters and takes a date range", async () => {
    const lists = listsOf();
    await salesSheet(lists);
    await lists.addRows(
      "Sales",
      [
        { date: "2026-11-01", product: "Diary", qty: 1, price: 100 },
        { date: "2026-11-10", product: "pen", qty: 5, price: 10 },
        { date: "2026-11-20", product: "diary", qty: 2, price: 100 },
        { date: "2026-12-01", product: "Big diary", qty: 1, price: 300 },
        { date: "2026-12-02", product: "pen", qty: 1, price: 10 },
      ],
      SHEET
    );
    const page = await lists.readSheet("Sales", {}, SHEET);
    expect(page).toMatchObject({ total: 5, matched: 5, offset: 0 });
    expect(page.rows).toHaveLength(4); // sheet_read_page_rows
    expect((await lists.readSheet("Sales", { offset: 4 }, SHEET)).rows).toHaveLength(1);
    expect((await lists.readSheet("Sales", { limit: 99 }, SHEET)).rows).toHaveLength(4);

    const products = async (filter?: object, range?: object) =>
      (
        await lists.readSheet("Sales", { filter: filter as never, range: range as never }, SHEET)
      ).rows.map((r) => r.values.product);
    expect(await products({ column: "product", op: "=", value: "DIARY" })).toEqual([
      "Diary",
      "diary",
    ]);
    expect(await products({ column: "product", op: "contains", value: "diary" })).toEqual([
      "Diary",
      "diary",
      "Big diary",
    ]);
    expect(await products({ column: "profit", op: ">=", value: 200 })).toEqual([
      "diary",
      "Big diary",
    ]);
    expect(await products({ column: "qty", op: "!=", value: "1" })).toEqual(["pen", "diary"]);
    expect(await products(undefined, { from: "2026-11-10", to: "2026-11-30" })).toEqual([
      "pen",
      "diary",
    ]);
    expect(
      await products({ column: "product", op: "=", value: "pen" }, { from: "2026-12-01" })
    ).toEqual(["pen"]);
    await refused(
      lists,
      (o) => o.readSheet("Sales", { filter: { column: "qty", op: ">", value: "many" } }, SHEET),
      "filter it with a number"
    );
    await refused(
      lists,
      (o) => o.readSheet("Sales", { filter: { column: "nope", op: "=", value: 1 } }, SHEET),
      'there is no column "nope"'
    );

    const month = await lists.querySheet("Sales", {
      group_by: "date",
      period: "month",
      aggregates: [
        { fn: "sum", column: "profit" },
        { fn: "avg", column: "price" },
        { fn: "max", column: "qty" },
      ],
      filter: { column: "product", op: "contains", value: "diary" },
    });
    expect(month.groups).toEqual([
      { key: "2026-11", rows: 2, values: [300, 100, 2] },
      { key: "2026-12", rows: 1, values: [300, 300, 1] },
    ]);
    await refused(
      lists,
      (o) => o.querySheet("Sales", { aggregates: [{ fn: "sum", column: "product" }] }),
      "sum needs a number column; product is text"
    );
  });
});

describe("docs and sheets side by side", () => {
  it("keeps doc and sheet tools to their own kind", async () => {
    const lists = listsOf();
    await lists.create("Shopping", "", LIMITS);
    await salesSheet(lists);
    await refused(
      lists,
      (o) => o.add("Sales", ["milk"], LIMITS),
      '"Sales" is a sheet, not a list of entries; use read_sheet'
    );
    await refused(lists, (o) => o.read("Sales"), "is a sheet");
    await refused(
      lists,
      (o) => o.addRows("Shopping", [{}], SHEET),
      '"Shopping" is a list of entries, not a sheet; use read_list'
    );
    expect(await lists.drop("sales")).toBe("Sales");
    expect((await lists.index()).map((l) => l.name)).toEqual(["Shopping"]);
  });

  it("makes every list from before sheets a doc, with its entries", async () => {
    const lists = listsOf();
    await runInDurableObject(lists, (o: UserLists, state) => {
      // The object as it was before this change: the baseline only, with a list in it.
      applyMigrations(state as never, USER_LISTS_MIGRATIONS.slice(0, 1));
      state.storage.sql.exec(
        `INSERT INTO lists (name, description, created_at, updated_at) VALUES ('Old', 'kept', 1, 1)`
      );
      state.storage.sql.exec(
        `INSERT INTO list_items (list_id, text, created_at) VALUES (1, 'milk', 1)`
      );
      expect(o.index()).toEqual([
        { id: 1, name: "Old", description: "kept", kind: "doc", items: 1, updated_at: 1 },
      ]);
      expect(o.read("old").items).toEqual([{ id: 1, text: "milk" }]);
    });
  });
});

describe("the per-turn index", () => {
  it("shows a sheet's columns, summaries and latest rows, and stays within lists_context_chars", async () => {
    const lists = listsOf();
    await lists.create("Groceries", "Food to buy", LIMITS);
    await salesSheet(lists);
    await lists.addRows(
      "Sales",
      [1, 2, 3, 4].map((qty) => ({ date: "2026-11-28", product: "diary", qty, price: 100 })),
      SHEET
    );
    await lists.setSummaries(
      "Sales",
      [{ name: "total_profit", formula: "SUM(profit)" }],
      [],
      SHEET
    );

    const full = listsIndex(await lists.index(4000), 4000);
    expect(full).toContain("- Sales (sheet, 4 rows): Diary sales, in ₹");
    expect(full).toContain(
      "columns: date:date required, product:text required, qty:number required"
    );
    expect(full).toContain(
      "profit:number = IF(returned, -courier, qty*price - courier - commission)"
    );
    expect(full).toContain("summaries: total_profit = SUM(profit) → 1000");
    expect(full).toMatch(
      /latest rows: #\d+ date=2026-11-28, product=diary, qty=2,[^|]*\| #\d+ [^|]*qty=3[^|]*\| #\d+ [^|]*qty=4/
    );
    expect(full).not.toMatch(/qty=1,/);
    expect(full).toContain("- Groceries (0 entries): Food to buy");

    for (const budget of [400, 200, 120]) {
      const block = listsIndex(await lists.index(budget), budget);
      expect(block.length).toBeLessThanOrEqual(budget);
    }
    expect(listsIndex(await lists.index(200), 200)).toContain(
      "- Sales (sheet, 4 rows): Diary sales, in ₹ — use read_sheet"
    );
    const many: ListSummary[] = Array.from({ length: 50 }, (_, i) => ({
      id: i,
      name: `List ${i}`,
      description: "",
      kind: "doc",
      items: 1,
      updated_at: 0,
    }));
    const capped = listsIndex(many, 300);
    expect(capped.length).toBeLessThanOrEqual(300);
    expect(capped).toMatch(/…and \d+ more; ask read_list or read_sheet by name\.$/);
  });
});

describe("the sheet tools", () => {
  it("are offered with the other list tools", () => {
    const names = toolsFor({
      ...SHIPPED.config_defaults,
      ...DEFAULT_CONFIG,
      cap_user_lists: 1,
    } as Config).map((t) => t.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "define_columns",
        "set_summaries",
        "add_rows",
        "update_rows",
        "remove_rows",
        "read_sheet",
        "query_sheet",
      ])
    );
  });

  it("tell the model a return is a new row and never to add up figures itself", () => {
    expect(LISTS_INSTRUCTIONS).toContain(
      "A return, refund or anything else that happens later is a new row"
    );
    expect(LISTS_INSTRUCTIONS).toContain("never add a running total");
    const update = toolsFor({
      ...SHIPPED.config_defaults,
      ...DEFAULT_CONFIG,
      cap_user_lists: 1,
    } as Config).find((t) => t.name === "update_rows")!;
    expect(update.description).toContain(
      "a return, refund or later payment is a new row with add_rows"
    );
  });

  it("update and remove rows by id, all or none", async () => {
    const lists = listsOf();
    await salesSheet(lists);
    const {
      rows: [a, b],
    } = await lists.addRows(
      "Sales",
      [
        { date: "2026-11-01", product: "pen", qty: 1, price: 10 },
        { date: "2026-11-02", product: "pen", qty: 2, price: 10 },
      ],
      SHEET
    );
    const {
      rows: [changed],
      summaries,
    } = await lists.updateRows("Sales", [{ id: a.id, values: { qty: 4, courier: 5 } }], SHEET);
    expect(changed.values).toMatchObject({ product: "pen", qty: 4, courier: 5, profit: 35 });
    await refused(
      lists,
      (o) =>
        o.updateRows(
          "Sales",
          [
            { id: a.id, values: { qty: 9 } },
            { id: 999_999, values: {} },
          ],
          SHEET
        ),
      "has no row #999999"
    );
    await refused(
      lists,
      (o) => o.updateRows("Sales", [{ id: a.id, values: { product: null } }], SHEET),
      "product is required"
    );
    await refused(
      lists,
      (o) => o.updateRows("Sales", [{ id: a.id, values: { profit: 1 } }], SHEET),
      "profit is computed"
    );
    expect((await lists.readSheet("Sales", {}, SHEET)).rows[0].values.qty).toBe(4);
    expect(summaries).toEqual([]);
    expect(await lists.removeRows("Sales", [b.id, 999_999])).toEqual({ removed: 1, summaries: [] });
  });

  it("renames, removes and rewrites formulas in one checked batch", async () => {
    const lists = listsOf();
    await lists.create(
      "B",
      "",
      LIMITS,
      "sheet",
      [
        { name: "qty", type: "number" },
        { name: "price", type: "number" },
        { name: "total", type: "number", formula: "qty * price" },
      ],
      SHEET
    );
    await lists.addRows("B", [{ qty: 2, price: 5 }], SHEET);
    await lists.setSummaries("B", [{ name: "units_sold", formula: "SUM(qty)" }], [], SHEET);
    // A rename carries into every formula and summary that uses the old name.
    const renamed = await lists.defineColumns(
      "B",
      [{ op: "rename", column: "QTY", to: "units" }],
      SHEET
    );
    expect(renamed.columns.find((c) => c.name === "total")?.formula).toBe("units * price");
    const after = await lists.readSheet("B", {}, SHEET);
    expect(after.summaries).toEqual([{ name: "units_sold", formula: "SUM(units)", value: 2 }]);
    const result = await lists.defineColumns(
      "B",
      [{ op: "set_formula", column: "total", formula: "units * price + 1" }],
      SHEET
    );
    expect(result.samples).toEqual({ total: 11 });
    expect((await lists.readSheet("B", {}, SHEET)).rows[0].values).toEqual({
      units: 2,
      price: 5,
      total: 11,
    });
    await lists.defineColumns("B", [{ op: "remove", column: "total" }], SHEET);
    await lists.setSummaries("B", [], ["units_sold"], SHEET);
    await refused(
      lists,
      (o) =>
        o.defineColumns(
          "B",
          [
            { op: "remove", column: "units" },
            { op: "remove", column: "price" },
          ],
          SHEET
        ),
      "a sheet needs at least one column"
    );
  });
});

describe("what makes a sheet more than a table", () => {
  it("lets a computed column use a summary as a named constant, and refuses a circle through one", async () => {
    const lists = listsOf();
    await lists.create(
      "Bills",
      "",
      LIMITS,
      "sheet",
      [
        { name: "item", type: "text" },
        { name: "amount", type: "number" },
      ],
      SHEET
    );
    await lists.addRows(
      "Bills",
      [
        { item: "a", amount: 100 },
        { item: "b", amount: 50 },
      ],
      SHEET
    );
    await lists.setSummaries("Bills", [{ name: "tax_rate", formula: "0.18" }], [], SHEET);
    const { samples } = await lists.defineColumns(
      "Bills",
      [{ op: "add", name: "tax", type: "number", formula: "amount * tax_rate" }],
      SHEET
    );
    expect(samples).toEqual({ tax: 9 });
    // Changing the constant changes every row.
    await lists.setSummaries("Bills", [{ name: "tax_rate", formula: "0.05" }], [], SHEET);
    const page = await lists.readSheet("Bills", {}, SHEET);
    expect(page.rows.map((r) => r.values.tax)).toEqual([5, 2.5]);
    // A summary over a column whose formula uses that summary is a circle.
    await refused(
      lists,
      (o) =>
        o.defineColumns(
          "Bills",
          [{ op: "add", name: "share", type: "number", formula: "amount / all_tax" }],
          SHEET
        ),
      'uses "all_tax", which is not a column or summary'
    );
    await refused(
      lists,
      (o) => o.setSummaries("Bills", [{ name: "tax_rate", formula: "SUM(tax)" }], [], SHEET),
      /in a circle: (tax_rate → tax → tax_rate|tax → tax_rate → tax)/
    );
  });

  it("evaluates lookups, text, conditional and money functions", async () => {
    const lists = listsOf();
    await salesSheet(lists);
    await lists.addRows(
      "Sales",
      [
        { date: "2026-11-23", product: "diary", qty: 3, price: 150, courier: 60 },
        { date: "2026-11-24", product: "pen", qty: 10, price: 20, courier: 40 },
      ],
      SHEET
    );
    await lists.defineColumns(
      "Sales",
      [{ op: "add", name: "code", type: "text", formula: 'UPPER(LEFT(product, 3)) & "-" & qty' }],
      SHEET
    );
    const summaries = await lists.setSummaries(
      "Sales",
      [
        { name: "best", formula: "INDEX(product, MATCH(MAX(profit), profit, 0))" },
        { name: "pen_price", formula: 'XLOOKUP("pen", product, price)' },
        { name: "biggest_pen_qty", formula: 'MAXIFS(qty, product, "pen")' },
      ],
      [],
      SHEET
    );
    expect(Object.fromEntries(summaries.map((s) => [s.name, s.value]))).toEqual({
      best: "diary",
      pen_price: 20,
      biggest_pen_qty: 10,
    });
    const page = await lists.readSheet("Sales", {}, SHEET);
    expect(page.rows.map((r) => r.values.code)).toEqual(["DIA-3", "PEN-10"]);
  });

  it("places, moves and formats columns, and checks the format", async () => {
    const lists = listsOf();
    await lists.create(
      "C",
      "",
      LIMITS,
      "sheet",
      [
        { name: "a", type: "number" },
        { name: "b", type: "text" },
      ],
      SHEET
    );
    const { columns } = await lists.defineColumns(
      "C",
      [
        { op: "add", name: "first", type: "number", before: "a" },
        { op: "move", column: "b", before: "first" },
        { op: "format", column: "a", format: { style: "currency", currency: "inr", decimals: 2 } },
        { op: "add", name: "rate", type: "number", format: { style: "percent" } },
      ],
      SHEET
    );
    expect(columns.map((c) => c.name)).toEqual(["b", "first", "a", "rate"]);
    expect(columns.find((c) => c.name === "a")?.format).toEqual({
      style: "currency",
      currency: "INR",
      decimals: 2,
    });
    const page = await lists.readSheet("C", {}, SHEET);
    expect(page.columns.find((c) => c.name === "rate")?.format).toEqual({ style: "percent" });
    await lists.defineColumns("C", [{ op: "format", column: "a", format: null }], SHEET);
    expect((await lists.readSheet("C", {}, SHEET)).columns[2].format).toBeUndefined();

    await refused(
      lists,
      (o) =>
        o.defineColumns("C", [{ op: "format", column: "b", format: { style: "number" } }], SHEET),
      "only a number column has a format"
    );
    await refused(
      lists,
      (o) =>
        o.defineColumns("C", [{ op: "format", column: "a", format: { style: "currency" } }], SHEET),
      "needs its three-letter code"
    );
    await refused(
      lists,
      (o) =>
        o.defineColumns(
          "C",
          [{ op: "format", column: "a", format: { style: "number", decimals: 9 } }],
          SHEET
        ),
      "decimals is a whole number from 0 to 6"
    );
    await refused(
      lists,
      (o) => o.defineColumns("C", [{ op: "move", column: "a", before: "zzz" }], SHEET),
      'there is no column "zzz"'
    );
  });
});

describe("saved pivots", () => {
  const ROWS = [
    { date: "2026-11-23", product: "diary", qty: 3, price: 150, courier: 60 },
    { date: "2026-11-24", product: "pen", qty: 10, price: 20, courier: 40 },
    { date: "2026-12-01", product: "diary", qty: 1, price: 150, courier: 60, returned: true },
  ];

  it("groups and totals, and stays current as rows change", async () => {
    const lists = listsOf();
    await salesSheet(lists);
    await lists.addRows("Sales", ROWS, SHEET);
    const pivots = await lists.setPivots(
      "Sales",
      [
        {
          name: "By product",
          group_by: "PRODUCT",
          aggregates: [{ fn: "sum", column: "profit" }, { fn: "count" }],
        },
        {
          name: "By month",
          group_by: "date",
          period: "month",
          aggregates: [{ fn: "sum", column: "qty" }],
        },
      ],
      [],
      SHEET
    );
    // diary: 3*150-60 = 390, returned → -60; pen: 10*20-40 = 160
    expect(pivots[0]).toMatchObject({ name: "By product", group_by: "product" });
    expect(pivots[0].result.groups).toEqual([
      { key: "diary", rows: 2, values: [330, 2] },
      { key: "pen", rows: 1, values: [160, 1] },
    ]);
    expect(pivots[0].result.total).toEqual({ rows: 3, values: [490, 3] });
    expect(pivots[1].result.groups.map((g) => [g.key, g.values[0]])).toEqual([
      ["2026-11", 13],
      ["2026-12", 1],
    ]);

    await lists.addRows("Sales", [{ ...ROWS[1], qty: 1, courier: 0 }], SHEET);
    const id = (await lists.index())[0].id;
    const [list] = (await lists.all()).filter((l) => l.id === id);
    expect(list.sheet!.pivots[0].result.groups[1]).toEqual({
      key: "pen",
      rows: 2,
      values: [180, 2],
    });
    const page = await lists.readSheet("Sales", {}, SHEET);
    expect(page.pivots.map((p) => p.name)).toEqual(["By product", "By month"]);
    // The per-turn index names them, without figures.
    expect((await lists.index(10_000))[0].detail).toContain(
      "pivots: By product: sum(profit), count(rows) by product; By month: sum(qty) by date per month"
    );
  });

  it("follows a renamed column, and refuses removing a column a pivot uses", async () => {
    const lists = listsOf();
    await salesSheet(lists);
    await lists.setPivots(
      "Sales",
      [{ name: "p", group_by: "product", aggregates: [{ fn: "sum", column: "qty" }] }],
      [],
      SHEET
    );
    await lists.defineColumns("Sales", [{ op: "rename", column: "product", to: "item" }], SHEET);
    expect((await lists.readSheet("Sales", {}, SHEET)).pivots).toEqual([
      { name: "p", group_by: "item", aggregates: [{ fn: "sum", column: "qty" }] },
    ]);
    await refused(
      lists,
      (o) => o.defineColumns("Sales", [{ op: "remove", column: "item" }], SHEET),
      /pivot "p": there is no column "item"/
    );
  });

  it("refuses bad pivots, all or none, and keeps to the limit", async () => {
    const lists = listsOf();
    await salesSheet(lists);
    const bad = (pivot: object, message: string | RegExp) =>
      refused(lists, (o) => o.setPivots("Sales", [pivot as never], [], SHEET), message);
    await bad(
      { name: "x", aggregates: [{ fn: "sum", column: "qty" }] },
      "needs a column to group by"
    );
    await bad(
      { name: "x", group_by: "nope", aggregates: [{ fn: "sum", column: "qty" }] },
      'there is no column "nope"'
    );
    await bad(
      { name: "x", group_by: "product", aggregates: [{ fn: "sum", column: "product" }] },
      "sum needs a number column; product is text"
    );
    await bad(
      { name: "x", group_by: "product", period: "month", aggregates: [{ fn: "count" }] },
      "period applies only when grouping by a date column"
    );
    await bad({ name: "x", group_by: "product", aggregates: [] }, "give at least one aggregate");
    const one = (name: string) => ({ name, group_by: "product", aggregates: [{ fn: "count" }] });
    await refused(
      lists,
      (o) => o.setPivots("Sales", [one("a"), one("b"), one("c"), one("d")] as never, [], SHEET),
      "at most 3 pivots"
    );
    expect((await lists.readSheet("Sales", {}, SHEET)).pivots).toEqual([]);
    await lists.setPivots("Sales", [one("a")] as never, [], SHEET);
    expect(await lists.setPivots("Sales", [], ["A"], SHEET)).toEqual([]);
    await refused(lists, (o) => o.setPivots("Sales", [], ["a"], SHEET), 'there is no pivot "a"');
  });

  it("runs through the tool, which quotes the figures", async () => {
    const owner = crypto.randomUUID();
    const lists = listsOf(owner);
    await salesSheet(lists);
    await lists.addRows("Sales", ROWS, SHEET);
    const ctx = {
      config: { ...SHIPPED.config_defaults, ...DEFAULT_CONFIG, cap_user_lists: 1 } as Config,
      settings: { ...SHIPPED },
      lists: async () => listsOf(owner),
    } as unknown as ToolContext;
    const { content: out } = await runTool(
      "set_pivots",
      {
        name: "Sales",
        set: [
          {
            name: "By product",
            group_by: "product",
            aggregates: [{ fn: "sum", column: "profit" }],
          },
        ],
      },
      ctx
    );
    expect(out).toBe(
      [
        "Pivot By product: sum(profit) by product",
        "  diary (2 rows): sum(profit) = 330",
        "  pen (1 rows): sum(profit) = 160",
        "  All 3 rows: sum(profit) = 490",
      ].join("\n")
    );
  });
});

describe("the user's own edits from the sheet grid", () => {
  const ROW = { date: "2026-11-23", product: "diary", qty: 3, price: 150, courier: 60 };

  it("removes, changes and adds in one go, and answers with the sheet evaluated", async () => {
    const lists = listsOf();
    await salesSheet(lists);
    const { rows } = await lists.addRows("Sales", [ROW, { ...ROW, product: "pen" }], SHEET);
    const id = (await lists.index())[0].id;

    const list = await lists.editSheet(
      id,
      {
        remove: [rows[1].id],
        update: [{ id: rows[0].id, values: { qty: 4 } }],
        add: [{ ...ROW, date: "2026-11-24", qty: 1 }],
      },
      SHEET
    );
    expect(list.kind).toBe("sheet");
    expect(list.sheet!.rows.map((r) => [r.values.qty, r.values.profit])).toEqual([
      [4, 4 * 150 - 60],
      [1, 150 - 60],
    ]);
    // An update leaves the columns it does not name as they were.
    expect(list.sheet!.rows[0].values.product).toBe("diary");
  });

  it("is all or none, naming every problem", async () => {
    const lists = listsOf();
    await salesSheet(lists);
    const { rows } = await lists.addRows("Sales", [ROW], SHEET);
    const id = (await lists.index())[0].id;
    await refused(
      lists,
      (o) =>
        o.editSheet(
          id,
          {
            remove: [rows[0].id],
            add: [{ date: "2026-11-24", product: "pen", qty: "two", price: 20 }],
          },
          SHEET
        ),
      /nothing was changed:\nnew row 1: qty must be a plain number/
    );
    await refused(
      lists,
      (o) => o.editSheet(id, { update: [{ id: rows[0].id, values: { profit: 1 } }] }, SHEET),
      /profit is computed/
    );
    await refused(
      lists,
      (o) =>
        o.editSheet(
          id,
          { remove: [rows[0].id], update: [{ id: rows[0].id, values: { qty: 1 } }] },
          SHEET
        ),
      /no longer on the sheet/
    );
    // Nothing above landed: the row is still there, as it was.
    const page = await lists.readSheet("Sales", {}, SHEET);
    expect(page.rows.map((r) => r.values.qty)).toEqual([3]);
  });

  it("keeps to the row limit and refuses a doc or a missing list", async () => {
    const lists = listsOf();
    await salesSheet(lists);
    await lists.create("Groceries", "", LIMITS);
    const [groceries, sales] = [...(await lists.index())].sort((a, b) =>
      a.name.localeCompare(b.name)
    );
    await refused(
      lists,
      (o) => o.editSheet(sales.id, { add: Array(SHEET.rows + 1).fill(ROW) }, SHEET),
      /row limit/
    );
    await refused(lists, (o) => o.editSheet(groceries.id, { add: [ROW] }, SHEET), /not a sheet/);
    await refused(lists, (o) => o.editSheet(99_999, { add: [ROW] }, SHEET), /no longer exists/);
  });

  it("changes columns and summaries, and answers with the sheet evaluated", async () => {
    const lists = listsOf();
    await salesSheet(lists);
    await lists.addRows("Sales", [ROW], SHEET);
    const id = (await lists.index())[0].id;
    const list = await lists.editStructure(
      id,
      {
        columns: [
          { op: "rename", column: "courier", to: "shipping" },
          { op: "add", name: "margin", type: "number", formula: "profit / (qty * price)" },
          { op: "format", column: "margin", format: { style: "percent", decimals: 1 } },
        ],
        summaries: { set: [{ name: "total_profit", formula: "SUM(profit)" }] },
      },
      SHEET
    );
    const sheet = list.sheet!;
    expect(sheet.columns.find((c) => c.name === "profit")?.formula).toBe(
      "IF(returned, -shipping, qty*price - shipping - commission)"
    );
    expect(sheet.rows[0].values.margin).toBeCloseTo(390 / 450, 9);
    expect(sheet.summaries).toEqual([{ name: "total_profit", formula: "SUM(profit)", value: 390 }]);
    await refused(lists, (o) => o.editStructure(id, {}, SHEET), "no changes given");
    await refused(
      lists,
      (o) => o.editStructure(id, { summaries: { remove: ["nope"] } }, SHEET),
      'there is no summary "nope"'
    );
  });
});

describe("undoing the grid's own structure changes", () => {
  // The grid works out what takes a change back (frontend/src/lib/sheet-grid.ts); these
  // replay each change and its undo against the real object, and expect the sheet back.
  const ROWS = [
    { date: "2026-11-23", product: "diary", qty: 3, price: 150, courier: 60 },
    { date: "2026-11-24", product: "pen", qty: 10, price: 20, courier: 40, returned: true },
  ];

  async function roundTrip(edit: StructureEdit, setup?: (lists: Stub) => Promise<unknown>) {
    const lists = listsOf();
    await salesSheet(lists);
    await lists.addRows("Sales", ROWS, SHEET);
    await setup?.(lists);
    const id = (await lists.index())[0].id;
    const view = async () => (await lists.all()).find((l) => l.id === id)!.sheet!;
    const before = await view();
    await lists.editStructure(id, edit, SHEET);
    expect(await view()).not.toEqual(before);
    for (const step of inverseStructure(before as never, edit as never)) {
      if ("rows" in step) await lists.editSheet(id, step.rows, SHEET);
      else await lists.editStructure(id, step.structure as StructureEdit, SHEET);
    }
    expect(await view()).toEqual(before);
  }

  it("takes back each kind of column change", async () => {
    await roundTrip({ columns: [{ op: "rename", column: "qty", to: "units" }] });
    await roundTrip({ columns: [{ op: "add", name: "note", type: "text", before: "qty" }] });
    await roundTrip({ columns: [{ op: "move", column: "date", before: "profit" }] });
    await roundTrip({ columns: [{ op: "move", column: "profit", before: "date" }] });
    await roundTrip({
      columns: [{ op: "format", column: "price", format: { style: "currency", currency: "INR" } }],
    });
    await roundTrip({
      columns: [{ op: "set_formula", column: "profit", formula: "qty * price" }],
    });
    await roundTrip({ columns: [{ op: "retype", column: "qty", type: "text" }] });
  });

  it("brings back a removed column with its place, values, formula and required", async () => {
    // date is required and holds values in every row.
    await roundTrip({ columns: [{ op: "remove", column: "date" }] });
    await roundTrip({ columns: [{ op: "remove", column: "profit" }] });
    await roundTrip({ columns: [{ op: "remove", column: "discount" }] }, async (lists) => {
      await lists.defineColumns(
        "Sales",
        [
          {
            op: "add",
            name: "discount",
            type: "number",
            format: { style: "number", decimals: 2 },
            before: "returned",
          },
        ],
        SHEET
      );
      const { rows } = await lists.readSheet("Sales", {}, SHEET);
      await lists.updateRows("Sales", [{ id: rows[1].id, values: { discount: 2.5 } }], SHEET);
    });
  });

  it("takes back summary and pivot changes, a renamed pivot included", async () => {
    const withBoth = (lists: Stub) =>
      Promise.all([
        lists.setSummaries("Sales", [{ name: "total", formula: "SUM(profit)" }], [], SHEET),
        lists.setPivots(
          "Sales",
          [{ name: "By product", group_by: "product", aggregates: [{ fn: "count" }] }],
          [],
          SHEET
        ),
      ]);
    await roundTrip({ summaries: { set: [{ name: "rate", formula: "0.18" }] } }, withBoth);
    await roundTrip({ summaries: { set: [{ name: "total", formula: "MAX(profit)" }] } }, withBoth);
    await roundTrip({ summaries: { remove: ["total"] } }, withBoth);
    await roundTrip(
      {
        pivots: {
          set: [{ name: "Units", group_by: "product", aggregates: [{ fn: "sum", column: "qty" }] }],
          remove: ["By product"],
        },
      },
      withBoth
    );
  });
});
