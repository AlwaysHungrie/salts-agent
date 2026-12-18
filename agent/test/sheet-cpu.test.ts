import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { SHIPPED } from "./shipped";

/**
 * A sheet is evaluated from its stored rows on every read, so the largest one the
 * settings allow has to evaluate well inside the 30 s CPU a Durable Object request
 * gets. Measured at about 1.2 s on a laptop for 5,000 rows × 30 columns, 6 of them
 * computed, with 20 summaries. The bound is a third of the limit: generous enough not
 * to flake, tight enough to catch an evaluation that has gone quadratic.
 */
describe("a sheet at the shipped limits", () => {
  it("evaluates well inside the CPU limit", async () => {
    const lists = env.UserLists.get(env.UserLists.idFromName(crypto.randomUUID()));
    const limits = {
      columns: SHIPPED.max_sheet_columns,
      rows: SHIPPED.max_sheet_rows,
      summaries: SHIPPED.max_sheet_summaries,
      formula_chars: SHIPPED.max_formula_chars,
      cell_chars: SHIPPED.max_sheet_cell_chars,
      page_rows: SHIPPED.sheet_read_page_rows,
    };
    const inputs = Array.from({ length: 24 }, (_, i) => ({
      name: `n${i}x`,
      type: "number" as const,
    }));
    const computed = Array.from({ length: 6 }, (_, i) => ({
      name: `c${i}x`,
      type: "number" as const,
      formula: `IF(n${i}x > 3, n${i}x * n${i + 1}x - n${i + 2}x, ROUND(n${i}x / (n${i + 3}x + 1), 2))`,
    }));
    await lists.create(
      "Big",
      "",
      { lists: 5, items: 5, chars: 100 },
      "sheet",
      [...inputs, ...computed],
      limits
    );
    const row = (r: number) => Object.fromEntries(inputs.map((c, i) => [c.name, (r * 7 + i) % 13]));
    for (let b = 0; b < limits.rows / 1000; b++) {
      await lists.addRows(
        "Big",
        Array.from({ length: 1000 }, (_, r) => row(b * 1000 + r)),
        limits
      );
    }
    await lists.setSummaries(
      "Big",
      Array.from({ length: limits.summaries }, (_, i) => ({
        name: `s${i}x`,
        formula: i % 2 ? `SUM(c${i % 6}x)` : `COUNTIF(c${i % 6}x, ">5")`,
      })),
      [],
      limits
    );
    const t = performance.now();
    const page = await lists.readSheet("Big", {}, limits);
    expect(performance.now() - t).toBeLessThan(10_000);
    expect(page.total).toBe(limits.rows);
    expect(page.summaries.every((s) => typeof s.value === "number")).toBe(true);
  });
});
