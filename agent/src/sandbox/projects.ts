import type { SandboxLifecycle, SandboxRefusal } from "./lifecycle";
import {
  type ColumnFormat,
  type RowStyle,
  type OutputTab,
  type TabKind,
  SheetsUnauthorized,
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
  /** The newest run: the one the sheet should end up showing. */
  latest_run?: string;
  /** Where the sheet stands against the newest run. */
  sheet?: SheetState;
};

/** The sheet is being written from a run, shows it, or the last write failed (and retries). */
export type SheetState = {
  run: string;
  state: "updating" | "done" | "failed";
  at: number;
  error?: string;
};

export type ProjectView = Omit<Project, "tabs"> & { sheet_url: string; tab_names: string[] };

/** A queued sheet write: which project, from which run. The agent is the sandbox's own. */
export type SheetUpdate = { project: string; run: string };

/** What applying a queued write came to: written, skipped as stale, or to be tried again. */
export type UpdateOutcome =
  | { ok: true; outcome: "written" | "skipped" }
  | { ok: false; retry: true; error: string }
  | Unauthorized;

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
  trash(token: string, id: string): Promise<void>;
}

/** Where a run's tabs wait for the queue: keys are `<slug>/<run>.json`. */
export interface RunStaging {
  put(key: string, body: string): Promise<void>;
  get(key: string): Promise<string | undefined>;
  delete(keys: string[]): Promise<void>;
  list(prefix: string): Promise<string[]>;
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
  /** Plain-word steps from the data to this tab. */
  steps: string[];
  /** Per column, how it is worked out ("" for none). */
  notes: string[];
};

/** When a run happened, in the agent's time zone (UTC when it has none), saying which. */
export function runTime(ranAt: number, timeZone: string): string {
  const zone = timeZone || "UTC";
  const when = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(ranAt));
  return `${when} (${zone})`;
}

/**
 * The sheet's first tab: what the project is and when it last ran, what the results show
 * (the pipeline's findings), then each tab: what it shows and the steps that make it.
 */
export function aboutTab(
  name: string,
  ranAt: number,
  timeZone: string,
  findings: string[],
  tabs: { title: string; about: string; steps?: string[] }[]
): OutputTab {
  const cells: unknown[][] = [];
  const styles: (RowStyle | null)[] = [];
  const add = (row: unknown[], style: RowStyle | null = null) => {
    cells.push(row);
    styles.push(style);
  };
  add([name, ""], "title");
  add(["Last run", runTime(ranAt, timeZone)]);
  if (findings.length) {
    add(["", ""]);
    add(["What we found", ""], "section");
    findings.forEach((f, i) => add(["", `${i + 1}. ${f}`]));
  }
  add(["", ""]);
  add(["Tab", "What it shows, and how it is worked out"], "section");
  for (const t of tabs) {
    const steps = (t.steps ?? []).map((step, i) => `${i + 1}. ${step}`);
    add([t.title, [t.about || "—", ...steps].join("\n")]);
  }
  add(["", ""]);
  add(
    [
      "How this works",
      "Your agent builds every tab from your files with a Python pipeline. To change something, ask the agent: edits made here are replaced on the next run.",
    ],
    "muted"
  );
  return { title: ABOUT, cells, kind: "about", formats: [null, null], styles };
}

export const ABOUT = "About";

export const RUNNER = "/opt/salts/runner.py";

/** What `create` writes: loads every file in data/ into a tab of its own. */
export function starterPipeline(name: string): string {
  return `"""${name.replace(/"""/g, "'''")}: this file is the project's source of truth.

Every sheet of every file in data/ is already a data tab, "<sheet> (data)". Compute tables
in pandas and end with outputs, one tab each:

    from salts import raw, Tab
    orders = raw("orders.xlsx", "Orders")
    by_region = orders.groupby("Region", as_index=False)["Sales"].sum()
    outputs = {"By region": Tab(by_region, about="Sales per region",
                                steps=["Take every order.", "Add up Sales for each Region."],
                                formats={"Sales": "currency"})}
    top = by_region.sort_values("Sales").iloc[-1]
    findings = [f"{top['Region']} sells the most (By region)."]
"""
import pandas as pd
from salts import raw, Tab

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
      staging: RunStaging;
      updates: { send(update: SheetUpdate): Promise<void> };
      limits(): Promise<ProjectLimits>;
      now(): number;
      newId(): string;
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

  /** Run a project's pipeline and read back everything it wrote, while the sandbox is up. */
  private async readRun(
    owner: string,
    slug: string,
    maxOutputCells: number
  ): Promise<
    | {
        ok: true;
        ran: { stdout: string };
        manifest: ManifestTab[];
        findings: string[];
        tabs: OutputTab[];
      }
    | SandboxRefusal
  > {
    const ran = await this.deps.life.exec(owner, ["python", RUNNER, slug, String(maxOutputCells)]);
    if (!ran.ok) return ran;
    if (ran.exitCode !== 0) {
      return {
        ok: false,
        error: `The pipeline failed (exit ${ran.exitCode}):\n${(ran.stderr || ran.stdout).trim()}`,
      };
    }
    const manifestText = await this.deps.life.readRunOutput(`${slug}/manifest.json`);
    if (!manifestText.ok) return manifestText;
    const manifest = JSON.parse(manifestText.text) as ManifestTab[];
    const findingsText = await this.deps.life.readRunOutput(`${slug}/findings.json`);
    if (!findingsText.ok) return findingsText;
    const tabs: OutputTab[] = [];
    for (const m of manifest) {
      const grid = await this.deps.life.readRunOutput(`${slug}/${m.file}`);
      if (!grid.ok) return grid;
      tabs.push({
        title: m.title,
        cells: JSON.parse(grid.text) as unknown[][],
        kind: m.kind,
        formats: m.formats,
        notes: m.notes,
      });
    }
    return { ok: true, ran, manifest, findings: JSON.parse(findingsText.text) as string[], tabs };
  }

  /**
   * Run the pipeline in the sandbox and queue its outputs for the project's sheet. The
   * answer comes back as soon as the run is read: writing to Google happens in the queue.
   */
  async run(
    owner: string,
    project: string,
    timeZone: string
  ): Promise<
    { ok: true; sheet_url: string; tabs: RunTab[]; printed: string; run: string } | SandboxRefusal
  > {
    const found = this.find(project);
    if (!found) return noProject(project);
    const { maxOutputCells, previewRows } = await this.deps.limits();
    const read = await this.readRun(owner, found.slug, maxOutputCells);
    // Everything a run needs from the sandbox is read by now, so it turns off: on Cloudflare a
    // restart with restore takes about a second, while staying up costs the idle window.
    await this.deps.life.stop();
    if (!read.ok) return read;
    const { ran, manifest, findings, tabs } = read;
    const ranAt = this.deps.now();
    const about = aboutTab(
      found.name,
      ranAt,
      timeZone,
      findings,
      manifest.map((m) => ({
        title: m.title,
        about:
          m.kind === "data" ? `${m.about} ${(m.rows - 1).toLocaleString("en-US")} rows.` : m.about,
        steps: m.steps,
      }))
    );
    const run = this.deps.newId();
    await this.deps.staging.put(`${found.slug}/${run}.json`, JSON.stringify([about, ...tabs]));
    this.deps.kv.put(KEY(found.slug), {
      ...found,
      last_run_at: ranAt,
      latest_run: run,
      sheet: { run, state: "updating", at: ranAt },
    } satisfies Project);
    await this.deps.updates.send({ project: found.slug, run });
    return {
      ok: true,
      run,
      sheet_url: sheetUrl(found.sheet_id),
      tabs: manifest.map((m, i) => ({
        title: m.title,
        kind: m.kind,
        rows: m.rows - 1,
        cols: m.cols,
        preview: tabs[i].cells.slice(0, previewRows + 1).map(shown),
      })),
      // What the pipeline printed, minus the runner's own summary line.
      printed: ran.stdout.trim().split("\n").slice(0, -1).join("\n").trim(),
    };
  }

  /**
   * Write a queued run to the project's sheet. A run a newer one has replaced is skipped,
   * and one project's writes never overlap: a second waits (retries) for the first.
   */
  async applyUpdate(update: SheetUpdate, token: string): Promise<UpdateOutcome> {
    const key = `${update.project}/${update.run}.json`;
    const found = this.deps.kv.get<Project>(KEY(update.project));
    if (!found || found.latest_run !== update.run) {
      await this.deps.staging.delete([key]);
      return { ok: true, outcome: "skipped" };
    }
    const lockKey = `pushing:${update.project}`;
    const lock = this.deps.kv.get<{ run: string; until: number }>(lockKey);
    if (lock && lock.until > this.deps.now() && lock.run !== update.run) {
      return { ok: false, retry: true, error: "Another write to this sheet is still running." };
    }
    this.deps.kv.put(lockKey, { run: update.run, until: this.deps.now() + PUSH_LOCK_MS });
    try {
      const body = await this.deps.staging.get(key);
      if (body === undefined) return { ok: true, outcome: "skipped" };
      const pushed = await this.deps.sheets.push(
        token,
        found.sheet_id,
        JSON.parse(body) as OutputTab[],
        found.tabs
      );
      // Read again: a newer run may have been queued while this one was written.
      const now = this.deps.kv.get<Project>(KEY(update.project));
      if (now) {
        this.deps.kv.put(KEY(update.project), {
          ...now,
          tabs: pushed.hashes,
          sheet:
            now.latest_run === update.run
              ? { run: update.run, state: "done", at: this.deps.now() }
              : now.sheet,
        } satisfies Project);
      }
      await this.deps.staging.delete([key]);
      return { ok: true, outcome: "written" };
    } catch (err) {
      const failed = refusal(err);
      if ("unauthorized" in failed) return failed;
      const now = this.deps.kv.get<Project>(KEY(update.project));
      if (now?.latest_run === update.run) {
        this.deps.kv.put(KEY(update.project), {
          ...now,
          sheet: { run: update.run, state: "failed", at: this.deps.now(), error: failed.error },
        } satisfies Project);
      }
      return { ok: false, retry: true, error: failed.error };
    } finally {
      this.deps.kv.delete(lockKey);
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
    await this.deps.life.stop();
    if (!removed.ok) return removed;
    if (removed.exitCode !== 0) {
      return { ok: false, error: `Could not remove the project's files: ${removed.stderr.trim()}` };
    }
    this.deps.kv.delete(KEY(found.slug));
    await this.deps.staging.delete(await this.deps.staging.list(`${found.slug}/`));
    return { ok: true, name: found.name, sheet_url: sheetUrl(found.sheet_id) };
  }

  /** A page of one output tab, read from the project's sheet. */
  async readOutput(
    project: string,
    tab: string,
    page: number,
    token: string
  ): Promise<
    | {
        ok: true;
        header: string[];
        rows: string[][];
        total: number;
        from: number;
        sheet?: SheetState;
      }
    | SandboxRefusal
    | Unauthorized
  > {
    const found = this.find(project);
    if (!found) return noProject(project);
    const { pageRows } = await this.deps.limits();
    const offset = Math.max(0, Math.floor(page) - 1) * pageRows;
    try {
      const got = await this.deps.sheets.read(token, found.sheet_id, tab, offset, pageRows);
      return { ok: true, ...got, from: offset + 1, sheet: found.sheet };
    } catch (err) {
      return refusal(err);
    }
  }
}

/** A row as the model reads it. */
function shown(row: unknown[]): string[] {
  return row.map((v) => (v === null || v === undefined ? "" : String(v)));
}

/** How long a sheet write may hold its project before another may take over. */
const PUSH_LOCK_MS = 5 * 60 * 1000;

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
