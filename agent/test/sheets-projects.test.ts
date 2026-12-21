import { afterEach, describe, expect, it, vi } from "vitest";
import type { ToolContext } from "../src/capabilities";
import { GOOGLE_SHEETS_TOOLS } from "../src/google-sheets-tools";
import type { SandboxLifecycle } from "../src/sandbox/lifecycle";
import { handleSheetUpdates, type SheetUpdateMessage } from "../src/sandbox/sheet-updates";
import type { Env } from "../src/env";
import {
  type ProjectSheets,
  ProjectService,
  RUNNER,
  dataFileName,
  aboutTab,
  dashboardTab,
  infoTab,
  slugOf,
  starterPipeline,
} from "../src/sandbox/projects";
import {
  SHEETS_API,
  SheetsUnauthorized,
  DRIVE_FILES_API,
  cellValue,
  trashSpreadsheet,
  pushOutputs,
  numberFormatOf,
  columnWidths,
  shown,
  chartRequest,
  type OutputTab,
} from "../src/sandbox/sheet-writer";

/**
 * Google Sheets projects: a pandas pipeline in the agent's sandbox is each project's
 * truth, and a Google Sheet in the user's Drive is its view. The sandbox and Google are
 * faked here; these pin what each tool asks of them, that a run's sheet write goes through
 * the queue, that only changed tabs are written, that data never runs as a formula, and
 * that a refused token is refreshed once.
 */

afterEach(() => vi.restoreAllMocks());

type Wrote = { owner: string; path: string; content: unknown };

function fakeLife(
  opts: {
    exec?: (argv: string[]) => { exitCode: number; stdout: string; stderr: string };
    outputs?: Record<string, string>;
  } = {}
) {
  const wrote: Wrote[] = [];
  const execs: string[][] = [];
  const events: string[] = [];
  const life = {
    writeFile: async (owner: string, path: string, content: unknown) => {
      wrote.push({ owner, path, content });
      return { ok: true as const };
    },
    stop: async () => void events.push("stop"),
    exec: async (_owner: string, argv: string[]) => {
      execs.push(argv);
      return {
        ok: true as const,
        ...(opts.exec?.(argv) ?? { exitCode: 0, stdout: "{}", stderr: "" }),
      };
    },
    readRunOutput: async (path: string) =>
      path in (opts.outputs ?? {})
        ? { ok: true as const, text: opts.outputs![path] }
        : { ok: false as const, error: `missing ${path}` },
  } as unknown as SandboxLifecycle<number>;
  return { life, wrote, execs, events };
}

function fakeSheets(over: Partial<ProjectSheets> = {}) {
  const pushes: { id: string; tabs: OutputTab[]; previous: Record<string, string> }[] = [];
  const trashed: string[] = [];
  const sheets: ProjectSheets = {
    create: async () => ({ id: "sheet-1" }),
    push: async (_t, id, tabs, previous) => {
      pushes.push({ id, tabs, previous });
      const hashes = Object.fromEntries(tabs.map((t) => [t.title, JSON.stringify(t.cells)]));
      return {
        hashes,
        written: tabs.filter((t) => previous[t.title] !== hashes[t.title]).map((t) => t.title),
        removed: [],
      };
    },
    read: async (_t, _id, _tab, offset, rows) => ({
      header: ["A"],
      rows: [[String(offset + 1)]].slice(0, rows),
      total: 120,
    }),
    trash: async (_t, id) => void trashed.push(id),
    ...over,
  };
  return { sheets, pushes, trashed };
}

function service(
  life = fakeLife().life,
  sheets = fakeSheets().sheets,
  limits = {
    maxProjects: 20,
    maxOutputCells: 2_000_000,
    pageRows: 50,
    previewRows: 1,
    maxDashboardWidgets: 12,
  }
) {
  const kv = new Map<string, unknown>();
  const staged = new Map<string, string>();
  const sent: { project: string; run: string }[] = [];
  let clock = 1000;
  let ids = 0;
  const svc = new ProjectService<number>({
    life,
    kv: {
      get: <T>(k: string) => kv.get(k) as T | undefined,
      put: (k, v) => void kv.set(k, v),
      list: <T>(prefix: string) =>
        [...kv.entries()].filter(([k]) => k.startsWith(prefix)).map(([, v]) => v as T),
      delete: (k) => void kv.delete(k),
    },
    sheets,
    staging: {
      put: async (k, body) => void staged.set(k, body),
      get: async (k) => staged.get(k),
      delete: async (keys) => keys.forEach((k) => staged.delete(k)),
      list: async (prefix) => [...staged.keys()].filter((k) => k.startsWith(prefix)),
    },
    updates: { send: async (u) => void sent.push(u) },
    limits: async () => limits,
    now: () => (clock += 1000),
    newId: () => `run-${++ids}`,
  });
  return { svc, kv, staged, sent };
}

const MANIFEST = JSON.stringify([
  {
    title: "Orders (data)",
    file: "0.json",
    rows: 3,
    cols: 2,
    kind: "data",
    about: "Raw data from orders.csv, as uploaded.",
    formats: [null, null],
    steps: [],
    notes: ["", ""],
  },
  {
    title: "By region",
    file: "1.json",
    rows: 2,
    cols: 2,
    kind: "output",
    about: "Sales per region",
    formats: [null, "currency"],
    steps: ["Take every order.", "Add up Sales for each Region."],
    notes: ["", "Sum of Sales."],
  },
]);
const DASHBOARD = [
  { type: "kpi", label: "Sales", value: 15, change: 0.2, format: "currency" },
  {
    type: "chart",
    kind: "column",
    tab: "By region",
    x: "Region",
    y: ["Sales"],
    title: "Sales by region",
  },
];
const OUTPUTS = {
  "sales/manifest.json": MANIFEST,
  "sales/findings.json": JSON.stringify(["West sells the most (By region)."]),
  "sales/dashboard.json": JSON.stringify(DASHBOARD),
  "sales/0.json": JSON.stringify([
    ["Region", "Sales"],
    ["West", 10],
    ["East", 5],
  ]),
  "sales/1.json": JSON.stringify([
    ["Region", "Sales"],
    ["West", 10],
  ]),
};

describe("projects", () => {
  it("creates the folder and starter pipeline first, then the sheet", async () => {
    const f = fakeLife();
    const { svc } = service(f.life);
    const made = await svc.create("me@x.com", "Sales Q3", "tok");
    expect(made).toMatchObject({
      ok: true,
      project: {
        slug: "sales-q3",
        name: "Sales Q3",
        sheet_url: "https://docs.google.com/spreadsheets/d/sheet-1",
      },
    });
    expect(f.wrote[0]).toMatchObject({ owner: "me@x.com", path: "sales-q3/pipeline.py" });
    expect(String(f.wrote[0].content)).toContain("outputs = {}");
    expect(svc.list().map((p) => p.name)).toEqual(["Sales Q3"]);
  });

  it("makes no sheet when the sandbox refuses (no time left)", async () => {
    const create = vi.fn(async () => ({ id: "x" }));
    const life = {
      writeFile: async () => ({ ok: false, error: "used all of its time" }),
    } as unknown as SandboxLifecycle<number>;
    const { svc } = service(life, fakeSheets({ create }).sheets);
    expect(await svc.create("me@x.com", "A", "tok")).toEqual({
      ok: false,
      error: "used all of its time",
    });
    expect(create).not.toHaveBeenCalled();
  });

  it("refuses a second project of the same name, and past the per-agent ceiling", async () => {
    const { svc } = service(undefined, undefined, {
      maxProjects: 2,
      maxOutputCells: 1,
      pageRows: 1,
      previewRows: 1,
      maxDashboardWidgets: 12,
    });
    await svc.create("me@x.com", "Sales", "tok");
    expect(await svc.create("me@x.com", "sales", "tok")).toMatchObject({ ok: false });
    await svc.create("me@x.com", "Costs", "tok");
    expect(await svc.create("me@x.com", "Third", "tok")).toEqual({
      ok: false,
      error: expect.stringMatching(/2 projects/),
    });
  });

  it("finds a project by name or folder, case aside", async () => {
    const { svc } = service();
    await svc.create("me@x.com", "Sales Q3", "tok");
    expect(svc.find("sales q3")?.slug).toBe("sales-q3");
    expect(svc.find("sales-q3")?.name).toBe("Sales Q3");
    expect(svc.find("nope")).toBeUndefined();
  });

  it("copies a shared file under data/, with a safe name", async () => {
    const f = fakeLife();
    const { svc } = service(f.life);
    await svc.create("me@x.com", "Sales", "tok");
    expect(
      await svc.addFile("me@x.com", "Sales", "../q3 orders (final).csv", new ArrayBuffer(2))
    ).toEqual({
      ok: true,
      path: "data/q3 orders _final_.csv",
    });
    expect(f.wrote.at(-1)?.path).toBe("sales/data/q3 orders _final_.csv");
    expect(await svc.addFile("me@x.com", "Nope", "a.csv", new ArrayBuffer(1))).toMatchObject({
      ok: false,
    });
  });

  it("replaces pipeline.py, refusing an empty one", async () => {
    const f = fakeLife();
    const { svc } = service(f.life);
    await svc.create("me@x.com", "Sales", "tok");
    expect(await svc.editPipeline("me@x.com", "Sales", "outputs = {}")).toEqual({ ok: true });
    expect(f.wrote.at(-1)).toMatchObject({ path: "sales/pipeline.py", content: "outputs = {}" });
    expect(await svc.editPipeline("me@x.com", "Sales", "  ")).toMatchObject({ ok: false });
  });
});

describe("running a project", () => {
  it("runs the pipeline, queues its tabs for the sheet, and answers without waiting on Google", async () => {
    const f = fakeLife({
      outputs: OUTPUTS,
      exec: () => ({ exitCode: 0, stdout: 'total 15\n{"tabs":[]}', stderr: "" }),
    });
    const s = fakeSheets();
    const { svc, staged, sent } = service(f.life, s.sheets);
    await svc.create("me@x.com", "Sales", "tok");
    const ran = await svc.run("me@x.com", "Sales", "");
    expect(f.execs[0]).toEqual(["python", RUNNER, "sales", "2000000", "12"]);
    expect(ran).toMatchObject({
      ok: true,
      run: "run-1",
      tabs: [
        {
          title: "Orders (data)",
          kind: "data",
          rows: 2,
          cols: 2,
          preview: [
            ["Region", "Sales"],
            ["West", "10"],
          ],
        },
        { title: "By region", kind: "output", rows: 1, cols: 2 },
      ],
      printed: "total 15",
    });
    expect(s.pushes).toEqual([]);
    expect(sent).toEqual([{ project: "sales", run: "run-1" }]);
    const tabs = JSON.parse(staged.get("sales/run-1.json")!) as OutputTab[];
    expect(tabs.map((t) => t.title)).toEqual([
      "About",
      "Dashboard",
      "Info",
      "Orders (data)",
      "By region",
    ]);
    expect(tabs[1]).toMatchObject({
      kind: "dashboard",
      cells: [["Sales"], [15], [0.2]],
      widgets: DASHBOARD,
    });
    expect(tabs[4].formats).toEqual([null, "currency"]);
    expect(svc.list()[0].sheet).toMatchObject({ run: "run-1", state: "updating" });
  });

  it("turns the sandbox off once a run is read, before queueing the sheet write", async () => {
    const f = fakeLife({ outputs: OUTPUTS });
    const { svc, sent } = service(f.life);
    await svc.create("me@x.com", "Sales", "tok");
    await svc.run("me@x.com", "Sales", "");
    expect(f.events).toEqual(["stop"]);
    expect(sent).toHaveLength(1);
  });

  it("turns the sandbox off after a failed run too", async () => {
    const f = fakeLife({ exec: () => ({ exitCode: 1, stdout: "", stderr: "boom" }) });
    const { svc, sent } = service(f.life);
    await svc.create("me@x.com", "Sales", "tok");
    expect(await svc.run("me@x.com", "Sales", "")).toMatchObject({ ok: false });
    expect(f.events).toEqual(["stop"]);
    expect(sent).toEqual([]);
  });

  it("opens the sheet on an About tab saying what each tab shows", async () => {
    const { svc, staged } = service(fakeLife({ outputs: OUTPUTS }).life);
    await svc.create("me@x.com", "Sales", "tok");
    await svc.run("me@x.com", "Sales", "");
    const about = (JSON.parse(staged.get("sales/run-1.json")!) as OutputTab[])[0];
    expect(about.kind).toBe("about");
    expect(about.cells.map((r) => r[0]).slice(3, 8)).toEqual([
      "Tab",
      "Dashboard",
      "Info",
      "Orders (data)",
      "By region",
    ]);
    expect(about.cells).toContainEqual([
      "Orders (data)",
      "Raw data from orders.csv, as uploaded. 2 rows.",
    ]);
    expect(about.cells.at(-3)).toEqual([
      "By region",
      "Sales per region\n1. Take every order.\n2. Add up Sales for each Region.",
    ]);
  });

  it("puts the brief and the pipeline's findings on the Info tab, and column notes on the tab", async () => {
    const { svc, staged } = service(fakeLife({ outputs: OUTPUTS }).life);
    await svc.create("me@x.com", "Sales", "tok");
    expect(svc.editInfo("Sales", "# Sales\n\n## What matters\n- Returns\n")).toEqual({ ok: true });
    await svc.run("me@x.com", "Sales", "");
    const tabs = JSON.parse(staged.get("sales/run-1.json")!) as OutputTab[];
    const info = tabs[2];
    expect(info.kind).toBe("about");
    const rows = info.cells.map((r) => r[0]);
    expect(rows.indexOf("What matters")).toBeLessThan(rows.indexOf("What we found"));
    expect(info.cells).toContainEqual(["", "• Returns"]);
    expect(info.cells).toContainEqual(["", "1. West sells the most (By region)."]);
    expect(tabs[0].cells.map((r) => r[0])).not.toContain("What we found");
    expect(tabs[4].notes).toEqual(["", "Sum of Sales."]);
  });

  it("starts the Info from a template whose hints are left off the tab, and bounds it", async () => {
    const { svc } = service();
    await svc.create("me@x.com", "Sales", "tok");
    expect(svc.list()[0].info).toContain("## What matters");
    const tab = infoTab(svc.list()[0].info!, []);
    expect(tab.cells.map((r) => r[0])).toEqual([
      "Info",
      "",
      "What this is",
      "",
      "What matters",
      "",
      "Definitions",
    ]);
    expect(svc.editInfo("Sales", "   ")).toMatchObject({ ok: false });
    expect(svc.editInfo("Sales", "x".repeat(9000))).toMatchObject({ ok: false });
    expect(svc.editInfo("Nope", "x")).toMatchObject({ ok: false });
  });

  it("leaves the Dashboard out when the pipeline has none", async () => {
    const outputs = { ...OUTPUTS, "sales/dashboard.json": "[]" };
    const { svc, staged } = service(fakeLife({ outputs }).life);
    await svc.create("me@x.com", "Sales", "tok");
    await svc.run("me@x.com", "Sales", "");
    const tabs = JSON.parse(staged.get("sales/run-1.json")!) as OutputTab[];
    expect(tabs.map((t) => t.title)).toEqual(["About", "Info", "Orders (data)", "By region"]);
    expect(tabs[0].cells.map((r) => r[0])).not.toContain("Dashboard");
  });

  it("writes a queued run to the sheet, keeps its hashes, and marks the sheet up to date", async () => {
    const s = fakeSheets();
    const { svc, staged } = service(fakeLife({ outputs: OUTPUTS }).life, s.sheets);
    await svc.create("me@x.com", "Sales", "tok");
    await svc.run("me@x.com", "Sales", "");
    expect(await svc.applyUpdate({ project: "sales", run: "run-1" }, "tok")).toEqual({
      ok: true,
      outcome: "written",
    });
    expect(s.pushes[0].tabs.map((t) => t.title)).toEqual([
      "About",
      "Dashboard",
      "Info",
      "Orders (data)",
      "By region",
    ]);
    expect(staged.size).toBe(0);
    expect(svc.list()[0]).toMatchObject({
      tab_names: ["About", "Dashboard", "Info", "Orders (data)", "By region"],
      sheet: { run: "run-1", state: "done" },
    });
    // The next write starts from these hashes, so unchanged tabs are not rewritten.
    await svc.run("me@x.com", "Sales", "");
    await svc.applyUpdate({ project: "sales", run: "run-2" }, "tok");
    expect(s.pushes[1].previous).toEqual(
      Object.fromEntries(s.pushes[0].tabs.map((t) => [t.title, JSON.stringify(t.cells)]))
    );
  });

  it("skips a queued run a newer one has replaced", async () => {
    const s = fakeSheets();
    const { svc, staged } = service(fakeLife({ outputs: OUTPUTS }).life, s.sheets);
    await svc.create("me@x.com", "Sales", "tok");
    await svc.run("me@x.com", "Sales", "");
    await svc.run("me@x.com", "Sales", "");
    expect(await svc.applyUpdate({ project: "sales", run: "run-1" }, "tok")).toEqual({
      ok: true,
      outcome: "skipped",
    });
    expect(s.pushes).toEqual([]);
    expect([...staged.keys()]).toEqual(["sales/run-2.json"]);
  });

  it("waits while another write holds the sheet", async () => {
    const { svc, kv } = service(fakeLife({ outputs: OUTPUTS }).life);
    await svc.create("me@x.com", "Sales", "tok");
    await svc.run("me@x.com", "Sales", "");
    kv.set("pushing:sales", { run: "run-0", until: Number.MAX_SAFE_INTEGER });
    expect(await svc.applyUpdate({ project: "sales", run: "run-1" }, "tok")).toMatchObject({
      ok: false,
      retry: true,
    });
  });

  it("records a failed write for the agent to see, and has it retried", async () => {
    const s = fakeSheets({
      push: async () => {
        throw new Error("Google Sheets answered 503: busy");
      },
    });
    const { svc, staged, kv } = service(fakeLife({ outputs: OUTPUTS }).life, s.sheets);
    await svc.create("me@x.com", "Sales", "tok");
    await svc.run("me@x.com", "Sales", "");
    expect(await svc.applyUpdate({ project: "sales", run: "run-1" }, "tok")).toEqual({
      ok: false,
      retry: true,
      error: "Google Sheets answered 503: busy",
    });
    expect(svc.list()[0].sheet).toMatchObject({
      state: "failed",
      error: "Google Sheets answered 503: busy",
    });
    expect(staged.has("sales/run-1.json")).toBe(true);
    expect(kv.has("pushing:sales")).toBe(false);
  });

  it("hands back a refused Google token, so the token can be refreshed", async () => {
    const s = fakeSheets({
      push: async () => {
        throw new SheetsUnauthorized("refused");
      },
    });
    const { svc } = service(fakeLife({ outputs: OUTPUTS }).life, s.sheets);
    await svc.create("me@x.com", "Sales", "tok");
    await svc.run("me@x.com", "Sales", "");
    expect(await svc.applyUpdate({ project: "sales", run: "run-1" }, "tok")).toEqual({
      ok: false,
      unauthorized: true,
      error: "refused",
    });
    expect(svc.list()[0].sheet?.state).toBe("updating");
  });

  it("returns the pipeline's error for the agent to fix", async () => {
    const f = fakeLife({
      exec: () => ({ exitCode: 1, stdout: "", stderr: "KeyError: 'Sales'" }),
    });
    const { svc } = service(f.life);
    await svc.create("me@x.com", "Sales", "tok");
    expect(await svc.run("me@x.com", "Sales", "")).toEqual({
      ok: false,
      error: "The pipeline failed (exit 1):\nKeyError: 'Sales'",
    });
  });

  it("deletes a project: its sheet to the Drive trash, then its folder and record", async () => {
    const f = fakeLife();
    const s = fakeSheets();
    const { svc, staged } = service(f.life, s.sheets);
    await svc.create("me@x.com", "Sales", "tok");
    staged.set("sales/run-9.json", "[]");
    expect(await svc.delete("me@x.com", "sales", "tok")).toEqual({
      ok: true,
      name: "Sales",
      sheet_url: "https://docs.google.com/spreadsheets/d/sheet-1",
    });
    expect(s.trashed).toEqual(["sheet-1"]);
    expect(f.execs).toEqual([["rm", "-rf", "/workspace/sales"]]);
    expect(f.events).toEqual(["stop"]);
    expect(svc.list()).toEqual([]);
    expect(staged.size).toBe(0);
    expect(await svc.delete("me@x.com", "Sales", "tok")).toMatchObject({ ok: false });
  });

  it("changes nothing when Google refuses the token, so the tool can refresh and retry", async () => {
    const f = fakeLife();
    const s = fakeSheets({
      trash: async () => {
        throw new SheetsUnauthorized("refused");
      },
    });
    const { svc } = service(f.life, s.sheets);
    await svc.create("me@x.com", "Sales", "tok");
    expect(await svc.delete("me@x.com", "Sales", "tok")).toEqual({
      ok: false,
      unauthorized: true,
      error: "refused",
    });
    expect(f.execs).toEqual([]);
    expect(svc.list()).toHaveLength(1);
  });

  it("reads output a page at a time", async () => {
    const { svc } = service();
    await svc.create("me@x.com", "Sales", "tok");
    expect(await svc.readOutput("Sales", "Orders", 3, "tok")).toMatchObject({
      ok: true,
      from: 101,
      rows: [["101"]],
      total: 120,
    });
  });
});

describe("helpers", () => {
  it("names folders and data files safely", () => {
    expect(slugOf("Sales  Q3 / 2026!")).toBe("sales-q3-2026");
    expect(slugOf("!!!")).toBe("project");
    expect(dataFileName("C:\\Users\\me\\orders.xlsx")).toBe("orders.xlsx");
    expect(dataFileName("..")).toBeUndefined();
  });

  it("never lets data run as a formula", () => {
    expect(cellValue('=IMPORTXML("http://evil")')).toBe('\'=IMPORTXML("http://evil")');
    expect(cellValue(12.5)).toBe(12.5);
    expect(cellValue(null)).toBe("");
    expect(cellValue("-5")).toBe("-5");
  });

  it("styles the About tab's rows: title, shaded sections, the explanation muted and last", () => {
    const tab = aboutTab("Sales", 0, "", [{ title: "T", about: "x" }]);
    const styled = tab.cells.map((r, i) => [r[0], tab.styles?.[i] ?? null]);
    expect(styled).toEqual([
      ["Sales", "title"],
      ["Last run", null],
      ["", null],
      ["Tab", "section"],
      ["T", null],
      ["", null],
      ["How this works", "muted"],
    ]);
  });

  it("lays the Dashboard's tiles out in the grid, label over value over change", () => {
    const tab = dashboardTab([
      { type: "kpi", label: "Sales", value: 15, change: 0.2, format: "currency" },
      { type: "kpi", label: "Top region", value: "West", change: null, format: null },
      { type: "chart", kind: "line", tab: "T", x: "Year", y: ["Sales"], title: "Sales" },
    ]);
    expect(tab).toMatchObject({
      title: "Dashboard",
      kind: "dashboard",
      cells: [
        ["Sales", "Top region"],
        [15, "West"],
        [0.2, ""],
      ],
    });
    expect(tab.widgets).toHaveLength(3);
  });

  it("dates the About tab's last run in the agent's time zone, UTC when it has none", () => {
    const at = Date.UTC(2026, 11, 20, 9, 5);
    const tab = aboutTab("Sales", at, "Asia/Kolkata", [{ title: "T", about: "" }]);
    expect(tab.cells[1]).toEqual(["Last run", "20 Dec 2026, 14:35 (Asia/Kolkata)"]);
    expect(tab.cells.at(-3)).toEqual(["T", "—"]);
    expect(aboutTab("Sales", at, "", [])).toMatchObject({
      cells: expect.arrayContaining([["Last run", "20 Dec 2026, 09:05 (UTC)"]]),
    });
  });

  it("titles the starter pipeline without breaking out of its docstring", () => {
    expect(starterPipeline('My """ data')).toContain("My ''' data");
  });
});

describe("pushing outputs to a sheet", () => {
  const MIN_WIDTH = 64;
  type Call = { url: string; method: string; body: Record<string, unknown> };
  function stubSheets(existing: string[], charts: Record<string, number[]> = {}) {
    const calls: Call[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      calls.push({
        url,
        method: init?.method ?? "GET",
        body: init?.body ? JSON.parse(String(init.body)) : {},
      });
      if (url.includes("?fields=sheets(properties")) {
        return Response.json({
          sheets: existing.map((title, i) => ({
            properties: { sheetId: i, title, index: i },
            charts: (charts[title] ?? []).map((chartId) => ({ chartId })),
          })),
        });
      }
      return Response.json({});
    });
    return calls;
  }
  const tabs: OutputTab[] = [
    { title: "Orders", cells: [["A"], [1]] },
    { title: "Pivot", cells: [["B"], ["=1+1"]] },
  ];

  it("maps column formats to Sheets number formats", () => {
    expect(numberFormatOf("currency")).toEqual({ type: "NUMBER", pattern: "#,##0.00" });
    expect(numberFormatOf("currency:USD")).toEqual({ type: "CURRENCY", pattern: "[$$]#,##0.00" });
    expect(numberFormatOf("currency:INR")).toEqual({ type: "CURRENCY", pattern: "[$₹]#,##0.00" });
    expect(numberFormatOf("currency:SEK")).toEqual({
      type: "CURRENCY",
      pattern: "[$SEK ]#,##0.00",
    });
    expect(numberFormatOf("currency:rupees")).toBeUndefined();
    expect(numberFormatOf("plain")).toEqual({ type: "NUMBER", pattern: "0" });
    expect(numberFormatOf("percent")).toEqual({ type: "PERCENT", pattern: "0.0%" });
    expect(numberFormatOf("money")).toBeUndefined();
  });

  it("adds the tabs in order, formatted, drops the blank first tab, then fits widths", async () => {
    const calls = stubSheets(["Sheet1"]);
    const formatted: OutputTab[] = [{ ...tabs[0], kind: "output", formats: ["currency"] }, tabs[1]];
    const pushed = await pushOutputs("tok", "S", formatted, {});
    expect(pushed.written).toEqual(["Orders", "Pivot"]);
    expect(pushed.removed).toEqual(["Sheet1"]);
    expect(calls.map((c) => `${c.method} ${c.url.replace(SHEETS_API, "")}`)).toEqual([
      "GET /S?fields=sheets(properties(sheetId,title,index),charts.chartId)",
      "POST /S:batchUpdate",
      "POST /S/values:batchUpdate",
    ]);
    const requests = calls[1].body.requests as Record<string, Record<string, unknown>>[];
    expect(requests.slice(0, 5).map((r) => Object.keys(r)[0])).toEqual([
      "addSheet",
      "addSheet",
      "deleteSheet",
      "updateSheetProperties",
      "updateSheetProperties",
    ]);
    const orders = (requests[0].addSheet.properties as { sheetId: number }).sheetId;
    expect(requests[3].updateSheetProperties).toEqual({
      properties: { sheetId: orders, index: 0 },
      fields: "index",
    });
    expect(JSON.stringify(requests)).toContain(
      '"numberFormat":{"type":"NUMBER","pattern":"#,##0.00"}'
    );
    const data = calls[2].body.data as { range: string; values: unknown[][] }[];
    expect(data[1]).toEqual({ range: "'Pivot'!A1", values: [["B"], ["'=1+1"]] });
    expect(JSON.stringify(requests)).toContain('"bottom":{"style":"SOLID"');
    expect(JSON.stringify(requests)).toContain('"horizontalAlignment":"RIGHT"');
    expect(JSON.stringify(requests)).toContain(`"pixelSize":${MIN_WIDTH}`);
  });

  it("rewrites an unchanged tab when the writer's formatting version moved", async () => {
    const calls = stubSheets(["Orders"]);
    const first = await pushOutputs("tok", "S", [tabs[0]], {});
    const stale = { Orders: first.hashes.Orders.replace(/^./, (c) => (c === "0" ? "1" : "0")) };
    expect((await pushOutputs("tok", "S", [tabs[0]], first.hashes)).written).toEqual([]);
    expect((await pushOutputs("tok", "S", [tabs[0]], stale)).written).toEqual(["Orders"]);
    expect(calls.length).toBeGreaterThan(1);
  });

  it("sizes columns to the widest value they show, header included, within limits", () => {
    const tab: OutputTab = {
      title: "T",
      cells: [
        ["Year", "Returned Orders %", "Sales", "Product Name"],
        [2023, 0.053, 494040.2121, "x".repeat(200)],
        [2024, 0.058, 1.5, "short"],
      ],
      formats: ["plain", "percent", "currency:USD", null],
    };
    const [year, pct, sales, name] = columnWidths(tab);
    expect(year).toBe(MIN_WIDTH);
    expect(pct).toBe(Math.round("Returned Orders %".length * 1.1 * 7 + 22));
    expect(sales).toBe(Math.round("$494,040.21".length * 7 + 22));
    expect(name).toBe(400);
    expect(shown(0.0533, "percent")).toBe("5.3%");
    expect(shown(2023, "plain")).toBe("2023");
    expect(shown(1234.5, "integer")).toBe("1,235");
    expect(shown(1234.5, "currency")).toBe("1,234.50");
    expect(shown(null, "currency")).toBe("");
  });

  it("draws the Dashboard: old charts gone, tiles formatted, charts anchored on their tabs", async () => {
    const calls = stubSheets(["Dashboard", "By year"], { Dashboard: [77] });
    const byYear: OutputTab = {
      title: "By year",
      kind: "output",
      cells: [
        ["Year", "Sales", "Profit"],
        [2023, 1, 2],
        [2024, 3, 4],
      ],
      formats: ["plain", "currency", "currency"],
    };
    const dashboard = dashboardTab([
      { type: "kpi", label: "Sales", value: 3, change: 2, format: "currency" },
      { type: "kpi", label: "Profit", value: 4, change: -0.5, format: "currency" },
      {
        type: "chart",
        kind: "line",
        tab: "By year",
        x: "Year",
        y: ["Sales", "Profit"],
        title: "Sales",
      },
      { type: "chart", kind: "pie", tab: "By year", x: "Year", y: ["Sales"], title: "Share" },
      { type: "chart", kind: "bar", tab: "Missing", x: "Year", y: ["Sales"], title: "Gone" },
    ]);
    await pushOutputs("tok", "S", [dashboard, byYear], {});
    const requests = calls[1].body.requests as Record<string, Record<string, unknown>>[];
    const text = JSON.stringify(requests);
    expect(text).toContain('"deleteEmbeddedObject":{"objectId":77}');
    expect(text).toContain('"fontSize":22');
    expect(text).toContain('"pixelSize":200');
    expect(text).toContain('"pattern":"+0.0% \\"vs previous\\";-0.0% \\"vs previous\\""');
    const charts = requests.filter((r) => "addChart" in r);
    expect(charts).toHaveLength(2);
    const byYearId = 1; // the stub numbers existing tabs in order: Dashboard 0, By year 1
    const line = charts[0].addChart.chart as {
      spec: { basicChart: { chartType: string; series: unknown[]; domains: unknown[] } };
      position: { overlayPosition: { anchorCell: { rowIndex: number; columnIndex: number } } };
    };
    expect(line.spec.basicChart.chartType).toBe("LINE");
    expect(line.spec.basicChart.series).toHaveLength(2);
    expect(JSON.stringify(line.spec.basicChart.domains)).toContain(
      `"sheetId":${byYearId},"startRowIndex":0,"endRowIndex":3,"startColumnIndex":0,"endColumnIndex":1`
    );
    expect(line.position.overlayPosition.anchorCell).toEqual({
      sheetId: expect.any(Number),
      rowIndex: 4,
      columnIndex: 0,
    });
    const pie = charts[1].addChart.chart as {
      spec: { pieChart: object };
      position: { overlayPosition: { anchorCell: { rowIndex: number; columnIndex: number } } };
    };
    expect(pie.spec.pieChart).toBeDefined();
    expect(pie.position.overlayPosition.anchorCell).toMatchObject({ rowIndex: 4, columnIndex: 3 });
  });

  it("redraws the Dashboard when a tab its charts point at is rewritten", async () => {
    const calls = stubSheets(["Dashboard", "T"]);
    const t: OutputTab = {
      title: "T",
      kind: "output",
      cells: [
        ["Year", "Sales"],
        [2023, 1],
      ],
    };
    const dashboard = dashboardTab([
      { type: "chart", kind: "line", tab: "T", x: "Year", y: ["Sales"], title: "Sales" },
    ]);
    const first = await pushOutputs("tok", "S", [dashboard, t], {});
    const changedT = {
      ...t,
      cells: [
        ["Year", "Sales"],
        [2023, 2],
      ],
    };
    const second = await pushOutputs("tok", "S", [dashboard, changedT], first.hashes);
    expect(second.written).toEqual(["T", "Dashboard"]);
    expect(calls.length).toBeGreaterThan(3);
    expect(
      chartRequest(dashboard.widgets![0] as never, 1, 0, 0, { tabs: new Map(), ids: new Map() })
    ).toBeUndefined();
  });

  it("notes each header cell, blank ones too, so a dropped note goes away", async () => {
    const calls = stubSheets(["Orders"]);
    const noted: OutputTab = {
      title: "Orders",
      cells: [
        ["Region", "Margin"],
        ["West", 0.1],
      ],
      kind: "output",
      notes: ["", "Profit divided by Sales."],
    };
    await pushOutputs("tok", "S", [noted], {});
    const requests = calls[1].body.requests as Record<string, Record<string, unknown>>[];
    const notes = requests.find((r) => r.updateCells)!.updateCells as {
      rows: { values: { note: string }[] }[];
      fields: string;
    };
    expect(notes.fields).toBe("note");
    expect(notes.rows[0].values).toEqual([{ note: "" }, { note: "Profit divided by Sales." }]);
  });

  it("wraps the About tab's text at a set width instead of fitting it", async () => {
    const calls = stubSheets([]);
    await pushOutputs(
      "tok",
      "S",
      [
        {
          title: "About",
          cells: [
            ["P", ""],
            ["Last run", "x"],
          ],
          kind: "about",
          styles: ["title", null],
        },
      ],
      {}
    );
    const requests = JSON.stringify(calls[1].body.requests);
    expect(requests).toContain('"fontSize":18');
    expect(requests).toContain('"wrapStrategy":"WRAP"');
    expect(requests).toContain('"pixelSize":180');
    expect(requests).toContain('"pixelSize":640');
    expect(requests).toContain('"hideGridlines":false');
    expect(requests).toContain('"wrapStrategy":"OVERFLOW_CELL"');
    expect(calls).toHaveLength(3);
  });

  it("trashes a sheet in Drive, counting one already gone as done", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      calls.push({ url: String(input), init });
      return new Response("", { status: calls.length === 1 ? 200 : 404 });
    });
    await trashSpreadsheet("tok", "S1");
    await trashSpreadsheet("tok", "S2");
    expect(calls[0].url).toBe(`${DRIVE_FILES_API}/S1?fields=id`);
    expect(calls[0].init?.method).toBe("PATCH");
    expect(calls[0].init?.body).toBe('{"trashed":true}');
  });

  it("rewrites only the tab that changed", async () => {
    const first = await (async () => {
      stubSheets(["Sheet1"]);
      return pushOutputs("tok", "S", tabs, {});
    })();
    vi.restoreAllMocks();
    const calls = stubSheets(["Orders", "Pivot"]);
    const changed = [tabs[0], { title: "Pivot", cells: [["B"], [2]] }];
    const pushed = await pushOutputs("tok", "S", changed, first.hashes);
    expect(pushed.written).toEqual(["Pivot"]);
    expect(calls.find((c) => c.url.endsWith("values:batchClear"))?.body).toEqual({
      ranges: ["'Pivot'"],
    });
  });

  it("makes one call when nothing changed", async () => {
    stubSheets(["Sheet1"]);
    const first = await pushOutputs("tok", "S", tabs, {});
    vi.restoreAllMocks();
    const calls = stubSheets(["Orders", "Pivot"]);
    expect(await pushOutputs("tok", "S", tabs, first.hashes)).toMatchObject({ written: [] });
    expect(calls).toHaveLength(1);
  });
});

describe("the tools", () => {
  const tool = (name: string) => GOOGLE_SHEETS_TOOLS.find((t) => t.name === name)!;

  it("refreshes a refused Google token once and tries again", async () => {
    const tokens: boolean[] = [];
    const reads: string[] = [];
    const ctx = {
      registry: {
        googleSheetsToken: async (force = false) => {
          tokens.push(force);
          return { token: force ? "fresh" : "stale" };
        },
      },
      sandbox: () => ({
        readOutput: async (_p: string, _t: string, _page: number, token: string) => {
          reads.push(token);
          return token === "stale"
            ? { ok: false, unauthorized: true, error: "refused" }
            : { ok: true, header: ["Region"], rows: [["West"]], total: 1, from: 1 };
        },
      }),
    } as unknown as ToolContext;
    const out = await tool("read_output").run({ project: "Sales", tab: "T" }, ctx);
    expect(tokens).toEqual([false, true]);
    expect(reads).toEqual(["stale", "fresh"]);
    expect(out).toBe("Rows 1–1 of 1:\nRegion\nWest");
  });

  it("says when the sheet is still catching up with the latest run", async () => {
    const ctx = {
      registry: { googleSheetsToken: async () => ({ token: "tok" }) },
      sandbox: () => ({
        readOutput: async () => ({
          ok: true,
          header: ["A"],
          rows: [["1"]],
          total: 1,
          from: 1,
          sheet: { run: "r", state: "updating", at: 1 },
        }),
        listProjects: async () => [
          {
            name: "Sales",
            sheet_url: "https://docs.google.com/spreadsheets/d/S",
            tab_names: [],
            last_run_at: 0,
            sheet: { run: "r", state: "failed", at: 1, error: "busy" },
          },
        ],
      }),
    } as unknown as ToolContext;
    expect(await tool("read_output").run({ project: "Sales", tab: "T" }, ctx)).toMatch(
      /^Note: the sheet is updating from the latest run/
    );
    expect(await tool("list_projects").run({}, ctx)).toContain(
      "(the last write failed and is being retried: busy)"
    );
  });

  it("creates a project with the chat's files and runs it, to show their columns", async () => {
    const added: string[] = [];
    const ctx = {
      registry: { googleSheetsToken: async () => ({ token: "tok" }) },
      sharedFiles: () => [{ id: "f1", name: "orders.xlsx" }],
      readSharedFile: async () => ({ name: "orders.xlsx", bytes: new ArrayBuffer(3) }),
      ownerEmail: async () => "me@x.com",
      config: { time_zone: "" },
      sandbox: () => ({
        createProject: async (_o: string, name: string) => ({
          ok: true,
          project: { name, sheet_url: "https://docs.google.com/spreadsheets/d/S" },
        }),
        addProjectFile: async (_o: string, project: string, name: string) => {
          added.push(`${project}/${name}`);
          return { ok: true, path: `data/${name}` };
        },
        runProject: async (_o: string, project: string) => {
          added.push(`run:${project}`);
          return {
            ok: true,
            sheet_url: "https://docs.google.com/spreadsheets/d/S",
            tabs: [
              {
                title: "orders",
                rows: 1,
                cols: 2,
                preview: [
                  ["Region", "Sales"],
                  ["West", "10"],
                ],
              },
            ],
            printed: "",
          };
        },
      }),
    } as unknown as ToolContext;
    const out = await tool("create_project").run({ name: "Sales", files: ["orders.xlsx"] }, ctx);
    expect(added).toEqual(["Sales/orders.xlsx", "run:Sales"]);
    expect(out).toContain("Added orders.xlsx to the project as data/orders.xlsx.");
    expect(out).toContain("orders: 1 rows × 2 columns\nRegion\tSales\nWest\t10");
  });

  it("runs the pipeline it saves and reports the sheet, so no separate run is needed", async () => {
    const calls: string[] = [];
    const ctx = {
      registry: { googleSheetsToken: async () => ({ token: "tok" }) },
      ownerEmail: async () => "me@x.com",
      config: { time_zone: "Asia/Kolkata" },
      sandbox: () => ({
        editPipeline: async (_o: string, _p: string, code: string) => {
          calls.push(`edit:${code}`);
          return { ok: true };
        },
        runProject: async (_o: string, _p: string, zone: string) => {
          calls.push(`run:${zone}`);
          return {
            ok: true,
            sheet_url: "https://docs.google.com/spreadsheets/d/S",
            tabs: [
              {
                title: "Pivot",
                rows: 1,
                cols: 2,
                preview: [
                  ["Region", "Sales"],
                  ["West", "10"],
                ],
              },
            ],
            printed: "",
          };
        },
      }),
    } as unknown as ToolContext;
    const out = await tool("edit_pipeline").run({ project: "Sales", code: "outputs = {}" }, ctx);
    expect(calls).toEqual(["edit:outputs = {}", "run:Asia/Kolkata"]);
    expect(out).toContain("Pivot: 1 rows × 2 columns\nRegion\tSales\nWest\t10");
    expect(out).not.toContain("more rows");
    expect(out).toContain("Ran. The sheet is updating: https://docs.google.com/spreadsheets/d/S");
  });

  it("saves a project's Info and shows it under the project in the list", async () => {
    const saved: string[] = [];
    const ctx = {
      sandbox: () => ({
        editProjectInfo: async (_p: string, text: string) => {
          saved.push(text);
          return { ok: true };
        },
        listProjects: async () => [
          {
            name: "Sales",
            sheet_url: "https://docs.google.com/spreadsheets/d/S",
            tab_names: ["About"],
            last_run_at: 0,
            info: "## What matters\n- Returns",
          },
        ],
      }),
    } as unknown as ToolContext;
    expect(await tool("edit_project_info").run({ project: "Sales", text: "## x" }, ctx)).toMatch(
      /^Saved/
    );
    expect(saved).toEqual(["## x"]);
    expect(await tool("list_projects").run({}, ctx)).toBe(
      "- Sales | sheet: https://docs.google.com/spreadsheets/d/S (not written yet) | tabs: About | last run: never\n  Info:\n    ## What matters\n    - Returns"
    );
  });

  it("copies only a file shared in this chat", async () => {
    const added: string[] = [];
    const ctx = {
      sharedFiles: () => [{ id: "f1", name: "orders.csv" }],
      readSharedFile: async () => ({ name: "orders.csv", bytes: new ArrayBuffer(3) }),
      ownerEmail: async () => "me@x.com",
      sandbox: () => ({
        addProjectFile: async (_o: string, _p: string, name: string) => {
          added.push(name);
          return { ok: true, path: `data/${name}` };
        },
      }),
    } as unknown as ToolContext;
    expect(await tool("add_project_file").run({ project: "Sales", file: "Orders.CSV" }, ctx)).toBe(
      "Added orders.csv to the project as data/orders.csv."
    );
    await expect(
      tool("add_project_file").run({ project: "Sales", file: "other.csv" }, ctx)
    ).rejects.toThrow(/Shared files: orders.csv/);
    expect(added).toEqual(["orders.csv"]);
  });

  it("asks for the connection when there is none", async () => {
    const ctx = {
      registry: { googleSheetsToken: async () => ({ error: "Google Sheets is not connected." }) },
      ownerEmail: async () => "me@x.com",
    } as unknown as ToolContext;
    await expect(tool("create_project").run({ name: "Sales" }, ctx)).rejects.toThrow(
      /not connected/
    );
  });
});

describe("the sheet queue", () => {
  function envWith(outcome: () => Promise<unknown>) {
    const asked: { agent: string; update: unknown }[] = [];
    const env = {
      AnalystSandbox: {
        idFromName: (agent: string) => agent,
        get: (agent: string) => ({
          applySheetUpdate: async (update: unknown) => {
            asked.push({ agent, update });
            return await outcome();
          },
        }),
      },
    } as unknown as Env;
    return { env, asked };
  }
  function batchOf(body: SheetUpdateMessage) {
    const message = { body, ack: vi.fn(), retry: vi.fn() };
    return {
      batch: { messages: [message] } as unknown as MessageBatch<SheetUpdateMessage>,
      message,
    };
  }

  it("hands each message to its agent's sandbox and acks what it wrote or skipped", async () => {
    const { env, asked } = envWith(async () => ({ ok: true, outcome: "written" }));
    const { batch, message } = batchOf({ agent: "a1", project: "sales", run: "r1" });
    await handleSheetUpdates(batch, env);
    expect(asked).toEqual([{ agent: "a1", update: { project: "sales", run: "r1" } }]);
    expect(message.ack).toHaveBeenCalled();
    expect(message.retry).not.toHaveBeenCalled();
  });

  it("retries a write that failed or threw", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    for (const outcome of [
      async () => ({ ok: false, retry: true, error: "busy" }),
      async () => {
        throw new Error("down");
      },
    ]) {
      const { env } = envWith(outcome);
      const { batch, message } = batchOf({ agent: "a1", project: "sales", run: "r1" });
      await handleSheetUpdates(batch, env);
      expect(message.retry).toHaveBeenCalledWith({ delaySeconds: 15 });
      expect(message.ack).not.toHaveBeenCalled();
    }
  });
});
