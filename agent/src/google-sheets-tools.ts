import type { ToolContext, ToolSpec } from "./capabilities";
import type { SheetState } from "./sandbox/projects";

/**
 * The Google Sheets capability's tools: projects whose truth is a pandas pipeline in the
 * agent's Analyst Sandbox and whose view is a Google Sheet in the user's Drive. The sheet
 * is only ever written from here; the sandbox has no internet and never sees a token.
 */

export const GOOGLE_SHEETS_INSTRUCTIONS = [
  "You can analyse data for the user as Google Sheets projects. Each project is a folder in your sandbox holding the user's data files and a pandas pipeline, pipeline.py, which is the project's source of truth, a brief (its Info) that you keep, and a Google Sheet in the user's Drive that shows its results. When the user shares a spreadsheet or CSV and wants it analysed, cleaned or summarised, or asks for a table, pivot or report from their data: create_project with the shared files, which shows their columns and first rows, then edit_pipeline, which saves pipeline.py and runs it; then answer with the sheet link and what the results show. Call list_projects only when the user refers to a project from before. Delete a project only when the user asks for that project to be deleted; if it is unclear which one, ask.",
  'Users rarely ask for a specific table. They say what they want to keep an eye on ("I want to track sales", "are we getting more returns lately?"). Read the project\'s Info (list_projects shows it) before deciding what to build: it says what the business is, what matters to the user, and how things are counted. Fill the Info with edit_project_info when a project starts, from what the user said and what the files show; if neither says what the data is or what the user wants from it, ask one question, not more. Add to the Info whenever the user tells you something new about their data or what matters to them.',
  'The sheet opens on an About tab (an index), then the Dashboard (when the pipeline has one), the Info tab, a data tab per sheet of each file, "<sheet> (data)", as uploaded, then your tables. You cannot remove About, Info or the data tabs, and an output may not take any of those names or Dashboard. Compute your tables in pandas. raw(file, sheet) from the salts module gives a data tab\'s table. End pipeline.py with outputs = {"Tab name": Tab(table, about="what this tab answers, in plain words", steps=["Take every order in Orders (data).", "Add up Sales for each Region."], notes={"Margin": "Profit divided by Sales."}, formats={"Sales": "currency:USD"})}. steps are numbered in the About tab: the plain-word steps from the data to the table, each one short. notes go on column headers: give one for every column you worked out, saying how in plain words. Every column is formatted from its header and values (years and ids plain, counts as integers, shares and rates as percentages from fractions such as 0.12, money as currency, dates as dates), so set formats only to correct a guess, with currency, percent, integer, plain, number, date or text, or to name the money\'s currency when the file or the user says which: "currency:INR", "currency:USD" (any ISO code); without a code money shows no symbol. Use headers a person would write (Returned Orders, not Returned_Orders). Write the whole file each time. pipeline.py runs with the project folder as its working directory and reads data/.',
  "The Dashboard is what the user looks at first, so the first analysis of a project builds one without being asked: set dashboard = [...] in pipeline.py with 2 to 4 KPI(label, value, change=fraction or None, format=None) tiles for the numbers that matter (the latest total, and its change against the period before) and 1 or 2 Chart(kind, tab, x=column, y=column or [columns], title=None) charts drawn from your output tabs, kind one of line, column, bar, pie, area, scatter. Compute every value from the tables so the tiles stay true when the data changes. Keep the Dashboard to what the Info says matters; add a tile or chart when the user asks about something new, and take one away only when asked.",
  "Build one step at a time: the smallest sheet that answers what the user asked, usually one tab, and never two tabs showing the same thing. Do not build what was not asked; offer the next step in your reply instead. Also set findings = [...] in pipeline.py: 3 to 5 plain sentences on what the results show, each naming the tab it comes from, such as f\"{top['Region']} sells the most: {top['Sales']:,.0f} (By region).\". Compute the numbers in them from the tables, so they stay true when the data changes. They go on the Info tab under What we found.",
  "A run reports each tab's size and first rows: describe results from that, and use read_output only for rows past them. The sheet is written after the run reports, and big tabs take up to a minute to appear: give the user the link and say so. If a run fails, fix the pipeline and edit it again. The sandbox has pandas, numpy and openpyxl, and no internet. Project files live only in the sandbox: learn about them from these tools, not from other tools. It uses the account's monthly sandbox time, so do not run it without a reason.",
].join("\n\n");

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");

/** A refusal from the sandbox: Google refused the token, or anything else. */
type Refusal = { ok: false; error: string; unauthorized?: true };

/** The user's Google token, or a throw saying why there is none. */
async function sheetsToken(ctx: ToolContext, force = false): Promise<string> {
  const result = await ctx.registry.googleSheetsToken(force);
  if ("error" in result) throw new Error(result.error);
  return result.token;
}

/** Run with the user's token, once more with a refreshed one if Google refused it. */
async function withToken<R extends { ok: boolean }>(
  ctx: ToolContext,
  run: (token: string) => Promise<R>
): Promise<R> {
  const first = await run(await sheetsToken(ctx));
  if (first.ok || !(first as unknown as Refusal).unauthorized) return first;
  return await run(await sheetsToken(ctx, true));
}

/** The account whose sandbox time this agent uses, or a throw saying there is none. */
async function owner(ctx: ToolContext): Promise<string> {
  const email = await ctx.ownerEmail();
  if (!email) throw new Error("This agent has no owner account to charge sandbox time to.");
  return email;
}

/** A refusal as the model reads it. */
const refused = (r: Refusal) => {
  throw new Error(r.error);
};

/** Copy a file shared in this chat into a project's data/ folder; says where it went. */
async function addSharedFile(ctx: ToolContext, project: string, wanted: string): Promise<string> {
  const shared = ctx.sharedFiles();
  const match =
    shared.find((f) => f.id === wanted) ??
    shared.find((f) => f.name.toLowerCase() === wanted.toLowerCase());
  if (!match) {
    const names = shared.map((f) => f.name).join(", ");
    throw new Error(
      `No shared file "${wanted}" in this chat.${names ? ` Shared files: ${names}.` : " Ask the user to attach it."}`
    );
  }
  const file = await ctx.readSharedFile(match.id);
  if (!file) throw new Error(`${match.name} is no longer stored. Ask the user to attach it again.`);
  const result = await ctx
    .sandbox()
    .addProjectFile(await owner(ctx), project, file.name, file.bytes);
  if (!result.ok) return refused(result);
  return `Added ${file.name} to the project as ${result.path}.`;
}

/** Run a project and report it as the model reads it: each tab's size and first rows. */
async function runAndReport(ctx: ToolContext, project: string): Promise<string> {
  const result = await ctx.sandbox().runProject(await owner(ctx), project, ctx.config.time_zone);
  if (!result.ok) return refused(result);
  const lines = [`Ran. The sheet is updating: ${result.sheet_url}`];
  for (const t of result.tabs) {
    lines.push(`\n## ${t.title}: ${t.rows} rows × ${t.cols} columns`);
    lines.push(...t.preview.map((row) => row.join("\t")));
    if (t.rows > t.preview.length - 1) lines.push(`… ${t.rows - (t.preview.length - 1)} more rows`);
  }
  if (result.printed) lines.push(`\nPrinted:\n${result.printed.slice(-4000)}`);
  return lines.join("\n");
}

/** Where a project's sheet stands, as list_projects and read_output say it. */
function sheetState(sheet: SheetState | undefined): string {
  if (!sheet) return "not written yet";
  if (sheet.state === "done") return "up to date";
  if (sheet.state === "updating") return "updating from the latest run";
  return `the last write failed and is being retried: ${sheet.error ?? "unknown error"}`;
}

const PROJECT = {
  type: "string",
  description: "The project's name, as list_projects gives it.",
};

export const GOOGLE_SHEETS_TOOLS: ToolSpec[] = [
  {
    name: "create_project",
    description:
      "Create a Google Sheets project: a folder in your sandbox with a starter pipeline.py that loads every file in data/ into a tab, and a new Google Sheet in the user's Drive. The files named are copied into data/ and the starter pipeline runs, so the sheet shows them and the result gives each one's columns and first rows. Returns the sheet link.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "A short name, which also titles the sheet." },
        files: {
          type: "array",
          items: { type: "string" },
          description:
            "Spreadsheets or CSVs shared in this chat to copy into data/, by name or id.",
        },
      },
      required: ["name"],
    },
    async run(args, ctx) {
      const who = await owner(ctx);
      const result = await withToken(
        ctx,
        async (token) => await ctx.sandbox().createProject(who, str(args.name), token)
      );
      if (!result.ok) return refused(result);
      const p = result.project;
      const files = Array.isArray(args.files) ? args.files.map(str).filter(Boolean) : [];
      const lines = [`Created the project "${p.name}". Its sheet: ${p.sheet_url}`];
      for (const file of files) lines.push(await addSharedFile(ctx, p.name, file));
      // A first run shows the files' columns and puts the raw data in the sheet.
      if (files.length) lines.push(await runAndReport(ctx, p.name));
      lines.push(
        "Fill its Info with edit_project_info (what this is, what matters, definitions), then write its pipeline with edit_pipeline."
      );
      return lines.join("\n");
    },
  },
  {
    name: "list_projects",
    description:
      "List the Google Sheets projects you have made for the user: names, sheet links, tabs, and when each last ran.",
    parameters: { type: "object", properties: {} },
    async run(_args, ctx) {
      const projects = await ctx.sandbox().listProjects();
      if (!projects.length) return "No projects yet.";
      return projects
        .map((p) => {
          const ran = p.last_run_at ? new Date(p.last_run_at).toISOString() : "never";
          const tabs = p.tab_names.length ? p.tab_names.join(", ") : "none yet";
          const head = `- ${p.name} | sheet: ${p.sheet_url} (${sheetState(p.sheet)}) | tabs: ${tabs} | last run: ${ran}`;
          return p.info ? `${head}\n  Info:\n${p.info.replace(/^/gm, "    ")}` : head;
        })
        .join("\n");
    },
  },
  {
    name: "add_project_file",
    description:
      "Copy a spreadsheet or CSV the user shared in this chat into a project's data/ folder, where pipeline.py reads it as data/<file name>.",
    parameters: {
      type: "object",
      properties: {
        project: PROJECT,
        file: {
          type: "string",
          description: "The shared file's name or id, as the chat shows it.",
        },
      },
      required: ["project", "file"],
    },
    async run(args, ctx) {
      return await addSharedFile(ctx, str(args.project), str(args.file));
    },
  },
  {
    name: "edit_project_info",
    description:
      "Replace a project's Info: the brief you keep about it, shown on the sheet's Info tab and read before deciding what to build. Markdown with these sections: '## What this is' (the business or team, what the files are and where they come from, how often they change), '## What matters' (what the user wants to keep an eye on, in their words), '## Definitions' (how things are counted: what a return is, which currency, when the year starts). Keep it short and plain; the user reads it too.",
    parameters: {
      type: "object",
      properties: {
        project: PROJECT,
        text: { type: "string", description: "The complete Info, as Markdown." },
      },
      required: ["project", "text"],
    },
    async run(args, ctx) {
      const text = typeof args.text === "string" ? args.text : "";
      const result = await ctx.sandbox().editProjectInfo(str(args.project), text);
      if (!result.ok) return refused(result);
      return "Saved. The Info tab shows it after the project's next run.";
    },
  },
  {
    name: "edit_pipeline",
    description:
      "Replace a project's pipeline.py with the whole new file and run it; its outputs are then written to the project's Google Sheet. It runs with the project folder as its working directory, reads data/, and ends with outputs = {\"Tab name\": Tab(table, about=..., formats=...)}, findings = [...] and dashboard = [KPI(...), Chart(...)]. Returns each tab's size and first rows, and anything printed, or the error.",
    parameters: {
      type: "object",
      properties: {
        project: PROJECT,
        code: { type: "string", description: "The complete pipeline.py." },
      },
      required: ["project", "code"],
    },
    async run(args, ctx) {
      const code = typeof args.code === "string" ? args.code : "";
      const result = await ctx.sandbox().editPipeline(await owner(ctx), str(args.project), code);
      if (!result.ok) return refused(result);
      return await runAndReport(ctx, str(args.project));
    },
  },
  {
    name: "run_project",
    description:
      "Run a project's pipeline.py again without changing it, as after adding a file. Its outputs are then written to the project's Google Sheet; unchanged tabs are left as they are. Returns each tab's size and first rows, and anything printed, or the error.",
    parameters: {
      type: "object",
      properties: { project: PROJECT },
      required: ["project"],
    },
    async run(args, ctx) {
      return await runAndReport(ctx, str(args.project));
    },
  },
  {
    name: "delete_project",
    description:
      "Delete a project the user asked you by name to delete: its Google Sheet goes to the user's Drive trash, where they can restore it for 30 days, and its files and pipeline are removed from your sandbox for good.",
    parameters: {
      type: "object",
      properties: { project: PROJECT },
      required: ["project"],
    },
    async run(args, ctx) {
      const who = await owner(ctx);
      const result = await withToken(
        ctx,
        async (token) => await ctx.sandbox().deleteProject(who, str(args.project), token)
      );
      if (!result.ok) return refused(result);
      return `Deleted the project "${result.name}". Its sheet is in the user's Google Drive trash for 30 days: ${result.sheet_url}`;
    },
  },
  {
    name: "read_output",
    description:
      "Read a page of one tab of a project's sheet, as the user sees it, for rows past those a run showed.",
    parameters: {
      type: "object",
      properties: {
        project: PROJECT,
        tab: { type: "string", description: "The tab's name." },
        page: { type: "number", description: "Which page, from 1. Default 1." },
      },
      required: ["project", "tab"],
    },
    async run(args, ctx) {
      const page = typeof args.page === "number" && args.page >= 1 ? args.page : 1;
      const result = await withToken(
        ctx,
        async (token) =>
          await ctx.sandbox().readOutput(str(args.project), str(args.tab), page, token)
      );
      if (!result.ok) return refused(result);
      if (!result.rows.length) return `${str(args.tab)} has no rows on page ${page}.`;
      const to = result.from + result.rows.length - 1;
      const pending =
        result.sheet && result.sheet.state !== "done"
          ? [`Note: the sheet is ${sheetState(result.sheet)}, so these rows may be from before.`]
          : [];
      return [
        ...pending,
        `Rows ${result.from}–${to} of ${result.total}:`,
        result.header.join("\t"),
        ...result.rows.map((r) => r.join("\t")),
      ].join("\n");
    },
  },
];
