import type { ToolContext, ToolSpec } from "./capabilities";

/**
 * The Google Sheets capability's tools: projects whose truth is a pandas pipeline in the
 * agent's Analyst Sandbox and whose view is a Google Sheet in the user's Drive. The sheet
 * is only ever written from here; the sandbox has no internet and never sees a token.
 */

export const GOOGLE_SHEETS_INSTRUCTIONS = [
  "You can analyse data for the user as Google Sheets projects. Each project is a folder in your sandbox holding the user's data files and a pandas pipeline, pipeline.py, which is the project's source of truth, and a Google Sheet in the user's Drive that shows its results. When the user shares a spreadsheet or CSV and wants it analysed, cleaned or summarised, or asks for a table, pivot or report from their data: create_project with the shared files, which shows their columns and first rows, then edit_pipeline, which saves pipeline.py, runs it and updates the sheet; then answer with the sheet link and what the results show. Call list_projects only when the user refers to a project from before. Delete a project only when the user asks for that project to be deleted; if it is unclear which one, ask.",
  'The sheet should read like one an analyst built by hand, so the user can follow and trust it. It always opens on an About tab, then a data tab per sheet of each file, "<sheet> (data)", as uploaded; you cannot remove them. Build every number computed from the data as a formula pointing at a data tab, with the salts module: raw(file, sheet) gives a data tab\'s table; summary(table, by=..., values={"Output": ("column", "sum"|"count"|"mean"|"min"|"max"|"nunique")}, columns=None, total=False) makes a table of SUMIFS-style formulas (columns= makes a pivot with one value); derive(table, "Name", "{Profit} / {Sales}") adds a per-row formula. Formulas can only point at data tab columns: for a computed column (a year, a flag), add it to a table and pass that to data("Name", table), which adds a data tab of its own, then summarise that. Use plain pandas values only for what no formula can show.',
  'End pipeline.py with outputs = {"Tab name": Tab(table, about="what this tab answers, in plain words", formats={"Sales": "currency", "Margin": "percent"})}. Formats: currency, percent (from fractions such as 0.12, not 12), integer, number, date, text. Use headers a person would write (Returned Orders, not Returned_Orders). Write the whole file each time. pipeline.py runs with the project folder as its working directory and reads data/.',
  "A run reports each tab's size and first rows, and checks that every formula shows the value pandas computed: describe results from that, and use read_output only for rows past them. If a check fails or a run fails, fix the pipeline and edit it again. The sandbox has pandas, numpy and openpyxl, and no internet. Project files live only in the sandbox: learn about them from these tools, not from other tools. It uses the account's monthly sandbox time, so do not run it without a reason.",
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
  const who = await owner(ctx);
  const result = await withToken(
    ctx,
    async (token) => await ctx.sandbox().runProject(who, project, token)
  );
  if (!result.ok) return refused(result);
  const lines = [`Ran. Sheet: ${result.sheet_url}`];
  for (const t of result.tabs) {
    const formulas = t.formulas ? `, ${t.formulas} formulas (values shown)` : "";
    lines.push(`\n## ${t.title}: ${t.rows} rows × ${t.cols} columns${formulas}`);
    lines.push(...t.preview.map((row) => row.join("\t")));
    if (t.rows > t.preview.length - 1) lines.push(`… ${t.rows - (t.preview.length - 1)} more rows`);
  }
  lines.push(
    "",
    result.written.length ? `Updated tabs: ${result.written.join(", ")}.` : "No tab changed."
  );
  if (result.removed.length) lines.push(`Removed tabs: ${result.removed.join(", ")}.`);
  const { checked, mismatches } = result.checks;
  if (mismatches.length) {
    lines.push(
      `Checks: ${mismatches.length} of ${checked} formulas differ from pandas — fix the pipeline so they agree:`,
      ...mismatches
        .slice(0, 10)
        .map((m) => `- ${m.tab}!${m.cell}: sheet shows ${m.got}, pandas computed ${m.expected}`)
    );
  } else if (checked) {
    lines.push(`Checks: all ${checked} formulas show the values pandas computed.`);
  }
  if (result.printed) lines.push(`Printed:\n${result.printed.slice(-4000)}`);
  return lines.join("\n");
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
      lines.push("Write its pipeline with edit_pipeline.");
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
          return `- ${p.name} | sheet: ${p.sheet_url} | tabs: ${tabs} | last run: ${ran}`;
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
    name: "edit_pipeline",
    description:
      "Replace a project's pipeline.py with the whole new file, run it, and push its outputs to the project's Google Sheet. It runs with the project folder as its working directory, reads data/, and must end with outputs = {\"Tab name\": DataFrame, ...}. Returns each tab's size and first rows, and anything printed, or the error.",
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
      "Run a project's pipeline.py again without changing it, as after adding a file, and push its outputs to the project's Google Sheet; unchanged tabs are left as they are. Returns each tab's size and first rows, and anything printed, or the error.",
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
      return [
        `Rows ${result.from}–${to} of ${result.total}:`,
        result.header.join("\t"),
        ...result.rows.map((r) => r.join("\t")),
      ].join("\n");
    },
  },
];
