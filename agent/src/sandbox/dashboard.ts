/**
 * The Dashboard tab: KPI tiles (label, number, change) one per column across the top, and
 * native Sheets charts drawn from the output tabs, anchored in a two-column grid below.
 */

import { MUTED, numberFormatOf, type Json } from "./formats";
import type { OutputTab } from "./sheet-writer";

export type ChartKind = "line" | "column" | "bar" | "pie" | "area" | "scatter";

/** One thing on the Dashboard: a number with its label and change, or a chart of a tab. */
export type Widget =
  | {
      type: "kpi";
      label: string;
      value: number | string;
      /** Against the period before, as a fraction (0.21 for +21%); null when there is none. */
      change: number | null;
      format: string | null;
    }
  | { type: "chart"; kind: ChartKind; tab: string; x: string; y: string[]; title: string };

const UP = { red: 0.1, green: 0.5, blue: 0.2 };
const DOWN = { red: 0.75, green: 0.15, blue: 0.15 };

/** The Dashboard: KPI tiles one per column across the top, charts in two columns below. */
export const KPI_COLUMN_WIDTH = 200;
export const KPI_ROWS = 3;
const KPI_VALUE_HEIGHT = 40;
export const CHART_WIDTH = 580;
export const CHART_HEIGHT = 340;
/** Columns and rows a chart covers at the widths above, with a gap. */
export const CHART_COLUMNS = 3;
export const CHART_ROWS = 18;

/** What the Dashboard draws charts from: every tab by title, and the sheet id of each. */
export type ChartSources = { tabs: Map<string, OutputTab>; ids: Map<string, number> };

/** The first row a chart may sit on: under the KPI tiles when there are any. */
export function chartTop(widgets: Widget[]): number {
  return widgets.some((w) => w.type === "kpi") ? KPI_ROWS + 1 : 0;
}

/** An addChart request for one chart, or undefined when its tab or columns are not there. */
export function chartRequest(
  chart: Extract<Widget, { type: "chart" }>,
  sheetId: number,
  index: number,
  top: number,
  sources: ChartSources
): Json | undefined {
  const source = sources.tabs.get(chart.tab);
  const sourceId = sources.ids.get(chart.tab);
  if (!source || sourceId === undefined) return undefined;
  const header = (source.cells[0] ?? []).map(String);
  const column = (name: string) => header.indexOf(name);
  const columns = [chart.x, ...chart.y].map(column);
  if (columns.some((c) => c < 0)) return undefined;
  const range = (c: number) => ({
    sheetId: sourceId,
    startRowIndex: 0,
    endRowIndex: Math.max(source.cells.length, 2),
    startColumnIndex: c,
    endColumnIndex: c + 1,
  });
  const [x, ...ys] = columns;
  const spec: Json =
    chart.kind === "pie"
      ? {
          title: chart.title,
          pieChart: {
            legendPosition: "RIGHT_LEGEND",
            domain: { sourceRange: { sources: [range(x)] } },
            series: { sourceRange: { sources: [range(ys[0])] } },
          },
        }
      : {
          title: chart.title,
          basicChart: {
            chartType: chart.kind.toUpperCase(),
            legendPosition: ys.length > 1 ? "BOTTOM_LEGEND" : "NO_LEGEND",
            axis: [{ position: "BOTTOM_AXIS", title: chart.x }],
            domains: [{ domain: { sourceRange: { sources: [range(x)] } } }],
            series: ys.map((c) => ({
              series: { sourceRange: { sources: [range(c)] } },
              targetAxis: "LEFT_AXIS",
            })),
            headerCount: 1,
          },
        };
  return {
    addChart: {
      chart: {
        spec,
        position: {
          overlayPosition: {
            anchorCell: {
              sheetId,
              rowIndex: top + Math.floor(index / 2) * CHART_ROWS,
              columnIndex: (index % 2) * CHART_COLUMNS,
            },
            widthPixels: CHART_WIDTH,
            heightPixels: CHART_HEIGHT,
          },
        },
      },
    },
  };
}

/**
 * The Dashboard: its old charts removed, KPI tiles (label in grey, the number large, the
 * change in green or red) one per column, and its charts anchored in a two-column grid.
 */
export function dashboardRequests(
  t: OutputTab,
  sheetId: number,
  sources: ChartSources,
  oldCharts: number[]
): Json[] {
  const widgets = t.widgets ?? [];
  const kpis = widgets.filter((w) => w.type === "kpi");
  const charts = widgets.filter((w) => w.type === "chart");
  const requests: Json[] = oldCharts.map((objectId) => ({ deleteEmbeddedObject: { objectId } }));
  const cell = (row: number, col: number, userEnteredFormat: Json, fields: string) => ({
    repeatCell: {
      range: {
        sheetId,
        startRowIndex: row,
        endRowIndex: row + 1,
        startColumnIndex: col,
        endColumnIndex: col + 1,
      },
      cell: { userEnteredFormat },
      fields,
    },
  });
  const columns = Math.max(kpis.length, CHART_COLUMNS * 2);
  requests.push({
    updateDimensionProperties: {
      range: { sheetId, dimension: "COLUMNS", startIndex: 0, endIndex: columns },
      properties: { pixelSize: KPI_COLUMN_WIDTH },
      fields: "pixelSize",
    },
  });
  if (kpis.length) {
    requests.push({
      updateDimensionProperties: {
        range: { sheetId, dimension: "ROWS", startIndex: 1, endIndex: 2 },
        properties: { pixelSize: KPI_VALUE_HEIGHT },
        fields: "pixelSize",
      },
    });
  }
  kpis.forEach((k, col) => {
    requests.push(
      cell(
        0,
        col,
        { textFormat: { foregroundColor: MUTED, fontSize: 10 } },
        "userEnteredFormat.textFormat(foregroundColor,fontSize)"
      )
    );
    const numberFormat = k.format ? numberFormatOf(k.format) : undefined;
    requests.push(
      cell(
        1,
        col,
        {
          textFormat: { bold: true, fontSize: 22 },
          verticalAlignment: "MIDDLE",
          horizontalAlignment: "LEFT",
          ...(numberFormat ? { numberFormat } : {}),
        },
        `userEnteredFormat(textFormat.bold,textFormat.fontSize,verticalAlignment,horizontalAlignment${numberFormat ? ",numberFormat" : ""})`
      )
    );
    if (k.change !== null) {
      requests.push(
        cell(
          2,
          col,
          {
            textFormat: { foregroundColor: k.change < 0 ? DOWN : UP, fontSize: 10 },
            numberFormat: { type: "PERCENT", pattern: '+0.0% "vs previous";-0.0% "vs previous"' },
            horizontalAlignment: "LEFT",
          },
          "userEnteredFormat(textFormat.foregroundColor,textFormat.fontSize,numberFormat,horizontalAlignment)"
        )
      );
    }
  });
  const top = chartTop(widgets);
  charts.forEach((c, i) => {
    const request = chartRequest(c, sheetId, i, top, sources);
    if (request) requests.push(request);
  });
  return requests;
}
