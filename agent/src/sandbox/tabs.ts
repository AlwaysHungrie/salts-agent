/**
 * The tabs a project's sheet has besides its data and outputs: About (the index), Info (the
 * brief and findings) and the Dashboard; and what a new project's files say to begin with.
 */

import type { OutputTab, RowStyle, Widget } from "./sheet-writer";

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
 * The sheet's first tab, an index: what the project is and when it last ran, then each
 * tab (Dashboard and Info first) with what it shows and the steps that make it.
 */
export function aboutTab(
  name: string,
  ranAt: number,
  timeZone: string,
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

/**
 * The Info tab: the project brief (Markdown the agent keeps: `## ` headings become
 * sections, `- ` lines bullets, lines in parentheses are the template's hints and are left
 * out), then what the last run found.
 */
export function infoTab(markdown: string, findings: string[]): OutputTab {
  const cells: unknown[][] = [];
  const styles: (RowStyle | null)[] = [];
  const add = (row: unknown[], style: RowStyle | null = null) => {
    cells.push(row);
    styles.push(style);
  };
  add([INFO, ""], "title");
  for (const raw of markdown.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("# ") || (line.startsWith("(") && line.endsWith(")"))) continue;
    if (line.startsWith("## ")) {
      add(["", ""]);
      add([line.slice(3).trim(), ""], "section");
    } else if (/^[-*] /.test(line)) add(["", `• ${line.slice(2).trim()}`]);
    else add(["", line]);
  }
  if (findings.length) {
    add(["", ""]);
    add(["What we found", "From the last run."], "section");
    findings.forEach((f, i) => add(["", `${i + 1}. ${f}`]));
  }
  return { title: INFO, cells, kind: "about", formats: [null, null], styles };
}

/** The Dashboard tab: its tiles' text in the grid (label, value, change), its charts drawn by the writer. */
export function dashboardTab(widgets: Widget[]): OutputTab {
  const kpis = widgets.flatMap((w) => (w.type === "kpi" ? [w] : []));
  const cells: unknown[][] = kpis.length
    ? [kpis.map((k) => k.label), kpis.map((k) => k.value), kpis.map((k) => k.change ?? "")]
    : [[""]];
  return { title: DASHBOARD, cells, kind: "dashboard", widgets };
}

export const INFO = "Info";
export const DASHBOARD = "Dashboard";

/** What a new project's Info says until the agent fills it in. */
export function starterInfo(name: string): string {
  return `# ${name}

## What this is
(The business or team, what the files are and where they come from, how often they change.)

## What matters
(What the user wants to keep an eye on, in their words.)

## Definitions
(How things are counted: what counts as a return, which currency, when the year starts.)
`;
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
