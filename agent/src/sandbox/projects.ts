import type { SandboxLifecycle, SandboxRefusal } from "./lifecycle";
import {
  type ColumnFormat,
  type FormulaMismatch,
  type OutputTab,
  type TabKind,
  SheetsUnauthorized,
  isFormula,
  quoteTab,
  sheetUrl,
} from "./sheet-writer";

/**
 * Google Sheets projects: a folder in the agent's sandbox (`/workspace/<slug>`) holding the
 * user's data files and `pipeline.py`, the project's source of truth, and a Google Sheet in
 * the user's Drive that each run's `outputs` are pushed to, one tab per output. The agent
 * only knows the projects it made: they are listed from these records, never from Drive.
 */
export type Project = {
  slug: string;
  name: string;
  sheet_id: string;
  created_at: number;
  last_run_at: number;
  /** Each tab's data hash at the last push, so an unchanged tab is not rewritten. */
  tabs: Record<string, string>;
};

export type ProjectView = Omit<Project, "tabs"> & { sheet_url: string; tab_names: string[] };

/** Google refused the token; the caller refreshes it and tries once more. */
export type Unauthorized = { ok: false; unauthorized: true; error: string };

export interface ProjectSheets {
  create(token: string, title: string): Promise<{ id: string }>;
  push(
    token: string,
    id: string,
    tabs: OutputTab[],
    previous: Record<string, string>
  ): Promise<{ hashes: Record<string, string>; written: string[]; removed: string[] }>;
  read(
    token: string,
    id: string,
    tab: string,
    offset: number,
    rows: number
  ): Promise<{ header: string[]; rows: string[][]; total: number }>;
  check(
    token: string,
    id: string,
    tabs: OutputTab[]
  ): Promise<{ checked: number; mismatches: FormulaMismatch[] }>;
  writeCell(token: string, id: string, range: string, value: unknown): Promise<void>;
  trash(token: string, id: string): Promise<void>;
}

export interface ProjectLimits {
  maxProjects: number;
  maxOutputCells: number;
  pageRows: number;
  /** Rows of each tab, after its header, that a run's result carries. */
  previewRows: number;
}

/** One tab as a run reports it: what it is, its size, its header and first rows. */
export type RunTab = {
  title: string;
  kind: TabKind;
  rows: number;
  cols: number;
  formulas: number;
  preview: string[][];
};

/** One tab as the runner's manifest describes it. */
type ManifestTab = {
  title: string;
  file: string;
  rows: number;
  cols: number;
  kind: "data" | "output";
  about: string;
  formats: (ColumnFormat | null)[];
  formulas: number;
};

/** What the About tab says under Checks. */
export function checksText(checked: number, mismatches: FormulaMismatch[]): string {
  if (!checked) return "No tab has formulas to check.";
  if (!mismatches.length) {
    return `All ${checked.toLocaleString("en-US")} formulas show the same values the pipeline computed. ✓`;
  }
  const first = mismatches
    .slice(0, 5)
    .map((m) => `${m.tab}!${m.cell} shows ${String(m.got)}, expected ${String(m.expected)}`)
    .join("; ");
  return `${mismatches.length} of ${checked} formulas differ from what the pipeline computed: ${first}.`;
}

/**
 * The sheet's first tab: what the project is, when it last ran, what each tab shows, and
 * whether its formulas agree with the pipeline. Returns the tab and its Checks cell.
 */
export function aboutTab(
  name: string,
  ranAt: number,
  tabs: { title: string; about: string; rows: number }[],
  checks: string
): { tab: OutputTab; checksCell: string } {
  const when = new Date(ranAt).toISOString().slice(0, 16).replace("T", " ");
  const cells: unknown[][] = [
    [name, ""],
    ["Last run", `${when} UTC`],
    [
      "How this works",
      "Your agent builds every tab from your files with a Python pipeline. To change something, ask the agent: edits made here are replaced on the next run.",
    ],
    ["", ""],
    ["Tab", "What it shows"],
    ...tabs.map((t) => [t.title, t.about || "—"]),
    ["", ""],
    ["Checks", checks],
  ];
  return {
    tab: { title: ABOUT, cells, kind: "about", formats: [null, null] },
    checksCell: `${quoteTab(ABOUT)}!B${cells.length}`,
  };
}

export const ABOUT = "About";

export const RUNNER = "/opt/salts/runner.py";

/** What `create` writes: loads every file in data/ into a tab of its own. */
export function starterPipeline(name: string): string {
  return `"""${name.replace(/"""/g, "'''")}: this file is the project's source of truth.

Every sheet of every file in data/ is already a data tab, "<sheet> (data)". Build summaries
over them with salts, so each number is a formula the user can click and trace:

    from salts import raw, data, summary, derive, Tab
    orders = raw("orders.xlsx", "Orders")
    by_region = summary(orders, by="Region", values={"Sales": ("Sales", "sum")}, total=True)
    outputs = {"By region": Tab(by_region, about="Sales per region", formats={"Sales": "currency"})}
"""
import pandas as pd
from salts import raw, data, summary, derive, Tab

outputs = {}
`;
}

/** A project name as a folder name: lowercase letters, digits and hyphens. */
export function slugOf(name: string): string {
  return (
    name
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "project"
  );
}

/** A file name safe to keep under data/: its base name, with odd characters replaced. */
export function dataFileName(name: string): string | undefined {
  const base = name.split(/[\\/]/).pop() ?? "";
  const safe = base
    .replace(/[^\w.\- ]+/g, "_")
    .trim()
    .slice(0, 100);
  return safe && safe !== "." && safe !== ".." ? safe : undefined;
}

const KEY = (slug: string) => `project:${slug}`;

export class ProjectService<R> {
  constructor(
    private readonly deps: {
      life: SandboxLifecycle<R>;
      kv: {
        get<T>(key: string): T | undefined;
        put(key: string, value: unknown): void;
        list<T>(prefix: string): T[];
        delete(key: string): void;
      };
      sheets: ProjectSheets;
      limits(): Promise<ProjectLimits>;
      now(): number;
    }
  ) {}

  list(): ProjectView[] {
    return this.deps.kv
      .list<Project>("project:")
      .sort((a, b) => b.created_at - a.created_at)
      .map(view);
  }

  /** The project a name or folder names, case aside. */
  find(nameOrSlug: string): Project | undefined {
    const wanted = nameOrSlug.trim().toLowerCase();
    return (
      this.deps.kv.get<Project>(KEY(slugOf(wanted))) ??
      this.deps.kv.list<Project>("project:").find((p) => p.name.toLowerCase() === wanted)
    );
  }

  /** A new project: its folder and starter pipeline in the sandbox, then its sheet. */
  async create(
    owner: string,
    name: string,
    token: string
  ): Promise<{ ok: true; project: ProjectView } | SandboxRefusal | Unauthorized> {
    const title = name.trim().slice(0, 100);
    if (!title) return { ok: false, error: "Give the project a name." };
    const { maxProjects } = await this.deps.limits();
    const all = this.deps.kv.list<Project>("project:");
    if (all.length >= maxProjects) {
      return {
        ok: false,
        error: `This agent already has ${maxProjects} projects, the most it may hold.`,
      };
    }
    if (all.some((p) => p.name.toLowerCase() === title.toLowerCase())) {
      return { ok: false, error: `There is already a project called "${title}".` };
    }
    let slug = slugOf(title);
    for (let n = 2; this.deps.kv.get(KEY(slug)); n++) slug = `${slugOf(title).slice(0, 36)}-${n}`;

    const wrote = await this.deps.life.writeFile(
      owner,
      `${slug}/pipeline.py`,
      starterPipeline(title)
    );
    if (!wrote.ok) return wrote;
    try {
      const sheet = await this.deps.sheets.create(token, title);
      const project: Project = {
        slug,
        name: title,
        sheet_id: sheet.id,
        created_at: this.deps.now(),
        last_run_at: 0,
        tabs: {},
      };
      this.deps.kv.put(KEY(slug), project);
      return { ok: true, project: view(project) };
    } catch (err) {
      return refusal(err);
    }
  }

  /** Copy a file into the project's data/ folder. */
  async addFile(
    owner: string,
    project: string,
    name: string,
    bytes: ArrayBuffer
  ): Promise<{ ok: true; path: string } | SandboxRefusal> {
    const found = this.find(project);
    if (!found) return noProject(project);
    const file = dataFileName(name);
    if (!file) return { ok: false, error: `Not a usable file name: ${name}` };
    const path = `data/${file}`;
    const wrote = await this.deps.life.writeFile(owner, `${found.slug}/${path}`, bytes);
    return wrote.ok ? { ok: true, path } : wrote;
  }

  /** Replace the project's pipeline.py. */
  async editPipeline(
    owner: string,
    project: string,
    code: string
  ): Promise<{ ok: true } | SandboxRefusal> {
    const found = this.find(project);
    if (!found) return noProject(project);
    if (!code.trim()) return { ok: false, error: "The pipeline is empty." };
    return await this.deps.life.writeFile(owner, `${found.slug}/pipeline.py`, code);
  }

  /** Run the pipeline in the sandbox and push its outputs to the project's sheet. */
  async run(
    owner: string,
    project: string,
    token: string
  ): Promise<
    | {
        ok: true;
        sheet_url: string;
        tabs: RunTab[];
        checks: { checked: number; mismatches: FormulaMismatch[] };
        written: string[];
        removed: string[];
        printed: string;
      }
    | SandboxRefusal
    | Unauthorized
  > {
    const found = this.find(project);
    if (!found) return noProject(project);
    const { maxOutputCells, previewRows } = await this.deps.limits();
    const ran = await this.deps.life.exec(owner, [
      "python",
      RUNNER,
      found.slug,
      String(maxOutputCells),
    ]);
    if (!ran.ok) return ran;
    if (ran.exitCode !== 0) {
      return {
        ok: false,
        error: `The pipeline failed (exit ${ran.exitCode}):\n${(ran.stderr || ran.stdout).trim()}`,
      };
    }
    const manifestText = await this.deps.life.readRunOutput(`${found.slug}/manifest.json`);
    if (!manifestText.ok) return manifestText;
    const manifest = JSON.parse(manifestText.text) as ManifestTab[];
    const tabs: OutputTab[] = [];
    for (const m of manifest) {
      const grid = await this.deps.life.readRunOutput(`${found.slug}/${m.file}`);
      if (!grid.ok) return grid;
      tabs.push({
        title: m.title,
        cells: JSON.parse(grid.text) as unknown[][],
        kind: m.kind,
        formats: m.formats,
      });
    }
    const formulas = manifest.reduce((n, m) => n + (m.formulas ?? 0), 0);
    const ranAt = this.deps.now();
    const about = aboutTab(
      found.name,
      ranAt,
      manifest.map((m) => ({
        title: m.title,
        about:
          m.kind === "data" ? `${m.about} ${(m.rows - 1).toLocaleString("en-US")} rows.` : m.about,
        rows: m.rows - 1,
      })),
      formulas ? "Checking…" : checksText(0, [])
    );
    try {
      const pushed = await this.deps.sheets.push(
        token,
        found.sheet_id,
        [about.tab, ...tabs],
        found.tabs
      );
      const checks = formulas
        ? await this.deps.sheets.check(token, found.sheet_id, tabs)
        : { checked: 0, mismatches: [] };
      if (formulas) {
        await this.deps.sheets.writeCell(
          token,
          found.sheet_id,
          about.checksCell,
          checksText(checks.checked, checks.mismatches)
        );
      }
      this.deps.kv.put(KEY(found.slug), {
        ...found,
        tabs: pushed.hashes,
        last_run_at: ranAt,
      });
      return {
        ok: true,
        sheet_url: sheetUrl(found.sheet_id),
        tabs: manifest.map((m, i) => ({
          title: m.title,
          kind: m.kind,
          rows: m.rows - 1,
          cols: m.cols,
          formulas: m.formulas ?? 0,
          preview: tabs[i].cells.slice(0, previewRows + 1).map((row) => row.map(shown)),
        })),
        checks,
        written: pushed.written,
        removed: pushed.removed,
        // What the pipeline printed, minus the runner's own summary line.
        printed: ran.stdout.trim().split("\n").slice(0, -1).join("\n").trim(),
      };
    } catch (err) {
      return refusal(err);
    }
  }

  /**
   * Delete a project: its sheet to the user's Drive trash first (so a refused token can be
   * refreshed and tried again with nothing changed), then its folder and record. A folder
   * left behind would hand its old files to a new project of the same name.
   */
  async delete(
    owner: string,
    project: string,
    token: string
  ): Promise<{ ok: true; name: string; sheet_url: string } | SandboxRefusal | Unauthorized> {
    const found = this.find(project);
    if (!found) return noProject(project);
    try {
      await this.deps.sheets.trash(token, found.sheet_id);
    } catch (err) {
      return refusal(err);
    }
    const removed = await this.deps.life.exec(owner, ["rm", "-rf", `/workspace/${found.slug}`]);
    if (!removed.ok) return removed;
    if (removed.exitCode !== 0) {
      return { ok: false, error: `Could not remove the project's files: ${removed.stderr.trim()}` };
    }
    this.deps.kv.delete(KEY(found.slug));
    return { ok: true, name: found.name, sheet_url: sheetUrl(found.sheet_id) };
  }

  /** A page of one output tab, read from the project's sheet. */
  async readOutput(
    project: string,
    tab: string,
    page: number,
    token: string
  ): Promise<
    | { ok: true; header: string[]; rows: string[][]; total: number; from: number }
    | SandboxRefusal
    | Unauthorized
  > {
    const found = this.find(project);
    if (!found) return noProject(project);
    const { pageRows } = await this.deps.limits();
    const offset = Math.max(0, Math.floor(page) - 1) * pageRows;
    try {
      const got = await this.deps.sheets.read(token, found.sheet_id, tab, offset, pageRows);
      return { ok: true, ...got, from: offset + 1 };
    } catch (err) {
      return refusal(err);
    }
  }
}

/** A cell as the model reads it: a formula shows the value pandas computed for it. */
function shown(cell: unknown): string {
  const v = isFormula(cell) ? cell.e : cell;
  return v === null || v === undefined ? "" : String(v);
}

function view(p: Project): ProjectView {
  const { tabs, ...rest } = p;
  return { ...rest, sheet_url: sheetUrl(p.sheet_id), tab_names: Object.keys(tabs) };
}

function noProject(name: string): SandboxRefusal {
  return { ok: false, error: `No project called "${name}". list_projects shows them.` };
}

function refusal(err: unknown): SandboxRefusal | Unauthorized {
  if (err instanceof SheetsUnauthorized)
    return { ok: false, unauthorized: true, error: err.message };
  return { ok: false, error: err instanceof Error ? err.message : String(err) };
}
