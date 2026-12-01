import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDownZA,
  ArrowLeftToLine,
  ArrowRightToLine,
  ArrowUpAZ,
  ChevronDown,
  Copy,
  Eraser,
  Funnel,
  Pencil,
  Plus,
  SquareFunction,
  Trash2,
} from "lucide-react";
import type { SheetAggregate, SheetCell, SheetPivot, SheetPivotDef, UserList } from "@/lib/agent";
import {
  displayText,
  formatChoices,
  inverseEdit,
  isComputed,
  isEmptyEdit,
  isError,
  isFormulaText,
  letters,
  parseInput,
  parseTsv,
  rawText,
  sameFormat,
  toTsv,
  type Column,
  type ColumnType,
  type NumberFormat,
  inverseStructure,
  type SheetEdit,
  type Step,
  type StructureEdit,
} from "@/lib/sheet-grid";

const ROW_H = 26;
const GUTTER = 52;
/** Empty rows drawn below the last one, to type new rows into. */
const BLANK_ROWS = 20;
const OVERSCAN = 12;
/**
 * A picked row or column header: the accent tint mixed into the header grey, opaque, so
 * cells scrolled under the sticky headers stay hidden.
 */
const HEADER_PICKED =
  "bg-[color-mix(in_srgb,var(--color-accent)_15%,var(--color-canvas-soft))]";
/** The narrow column after the last one, holding the button that adds a column. */
const ADD_W = 36;
/** The types a column can be given from the grid; a choice column's options come from the agent. */
const GRID_TYPES: ColumnType[] = ["text", "number", "date", "bool"];
/** The currency a new currency format starts in. */
const DEFAULT_CURRENCY = "INR";

type Pos = { r: number; c: number };
/** `typed`: begun by typing over the cell, where the arrow keys move on as in Excel. */
type Editing = Pos & { text: string; typed: boolean; from: "cell" | "bar" };
type Menu =
  | { kind: "column"; c: number; x: number; y: number }
  | { kind: "add"; x: number; y: number }
  | { kind: "pivot"; name: string | null; x: number; y: number }
  | { kind: "cell"; x: number; y: number };

const defaultWidth = (c: Column) =>
  c.type === "bool" ? 84 : c.type === "number" ? 116 : c.type === "date" ? 120 : 180;

const widthsKey = (id: number) => `sheet-widths:${id}`;

/** Column widths the user dragged, kept per sheet in this browser. */
function loadWidths(id: number): Record<string, number> {
  try {
    const saved = JSON.parse(localStorage.getItem(widthsKey(id)) ?? "{}");
    return typeof saved === "object" && saved ? saved : {};
  } catch {
    return {};
  }
}

/** Day-first or month-first, for dates typed as 3/4/2026: whatever this browser writes. */
const monthFirst = () =>
  typeof navigator !== "undefined" &&
  new Intl.DateTimeFormat(navigator.language).formatToParts(new Date(2026, 2, 4))[0]?.type ===
    "month";

/**
 * A sheet as a spreadsheet: lettered columns and numbered rows, a cell cursor moved by
 * mouse and keyboard, a name box and formula bar, typing straight into cells, copy and
 * paste with Excel and Sheets, undo, sort and filter on each column, and the sum,
 * average and count of the selection along the bottom. Row 1 holds the column names, so
 * a cell's address reads as it would in Excel.
 *
 * Computed columns are the sheet's formulas: typing "=..." into any cell of a column sets
 * the formula for every row, as an Excel table does, and a computed cell cannot be typed
 * over with a value. Columns are added, renamed, retyped, formatted and deleted from the
 * column menu, and summaries are added and edited from the strip below the grid. A row
 * typed into the blank rows below is saved once its required cells are filled. Saved
 * pivots sit in tabs under the grid, as Excel's sheet tabs do. Every change is saved
 * straight away, all or none, and the sheet comes back evaluated.
 */
export function SheetGrid({
  sessionId,
  list,
  onSaved,
}: {
  sessionId: string;
  list: UserList;
  onSaved: (list: UserList) => void;
}) {
  const sheet = list.sheet!;
  const cols = sheet.columns;
  const C = cols.length;

  // ---------------------------------------------------------------- view: sort and filter
  const [widths, setWidths] = useState<Record<string, number>>(() => loadWidths(list.id));
  const width = (c: number) => widths[cols[c].name] ?? defaultWidth(cols[c]);
  // Sorting fixes an order of row ids, as Excel does: a value changed afterwards does not
  // send its row elsewhere, and new rows land at the bottom.
  const [order, setOrder] = useState<number[] | null>(null);
  const [sortBy, setSortBy] = useState<{ c: number; dir: 1 | -1 } | null>(null);
  const [hidden, setHidden] = useState<Record<string, string[]>>({});

  const view = useMemo(() => {
    let rows = sheet.rows;
    if (order) {
      const at = new Map(order.map((id, i) => [id, i]));
      rows = [...rows].sort(
        (a, b) => (at.get(a.id) ?? Infinity) - (at.get(b.id) ?? Infinity) || a.id - b.id
      );
    }
    const filtered = Object.entries(hidden).filter(([, v]) => v.length);
    if (filtered.length) {
      rows = rows.filter((r) =>
        filtered.every(([name, out]) => !out.includes(rawText(r.values[name] ?? null)))
      );
    }
    return rows;
  }, [sheet.rows, order, hidden]);
  const n = view.length;
  const T = n + BLANK_ROWS;

  const sortColumn = (c: number, dir: 1 | -1) => {
    const name = cols[c].name;
    const rank = (v: SheetCell) => (v === null ? 2 : isError(v) ? 1 : 0);
    const sorted = [...sheet.rows].sort((a, b) => {
      const x = a.values[name] ?? null;
      const y = b.values[name] ?? null;
      // Blanks and errors stay at the bottom whichever way, as in Excel.
      if (rank(x) || rank(y)) return rank(x) - rank(y);
      if (typeof x === "number" && typeof y === "number") return (x - y) * dir;
      if (typeof x === "boolean" && typeof y === "boolean") return (Number(x) - Number(y)) * dir;
      return String(x).localeCompare(String(y), undefined, { numeric: true }) * dir;
    });
    setOrder(sorted.map((r) => r.id));
    setSortBy({ c, dir });
  };

  // ---------------------------------------------------------------- selection
  const [anchor, setAnchor] = useState<Pos>({ r: 0, c: 0 });
  const [focus, setFocus] = useState<Pos>({ r: 0, c: 0 });
  const [summary, setSummary] = useState<string | null>(null);
  // The pivot shown in place of the grid, by name; null shows the sheet itself.
  const [tab, setTab] = useState<string | null>(null);
  // A Worker from before pivots sends none.
  const pivots = sheet.pivots ?? [];
  const shownPivot = tab ? pivots.find((p) => p.name === tab) : undefined;
  const top = Math.min(anchor.r, focus.r);
  const bottom = Math.max(anchor.r, focus.r);
  const left = Math.min(anchor.c, focus.c);
  const right = Math.max(anchor.c, focus.c);
  const inSel = (r: number, c: number) => r >= top && r <= bottom && c >= left && c <= right;

  const select = (to: Pos, extend = false) => {
    const p = { r: Math.max(0, Math.min(T - 1, to.r)), c: Math.max(0, Math.min(C - 1, to.c)) };
    setFocus(p);
    if (!extend) setAnchor(p);
    setSummary(null);
  };

  // ---------------------------------------------------------------- drafts and saving
  // Cells typed into the blank rows, by blank-row index, until the row can be saved.
  const [drafts, setDrafts] = useState<Record<number, Record<string, unknown>>>({});
  const sending = useRef(new Set<number>());
  // Values typed but not yet confirmed, drawn in place: `${rowId}:${column}`.
  const [pending, setPending] = useState<Record<string, unknown>>({});
  const [saving, setSaving] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const latest = useRef(list);
  useEffect(() => {
    latest.current = list;
  }, [list]);
  const queue = useRef<Promise<void>>(Promise.resolve());
  // Each entry undoes (or redoes) one change: the steps that take the sheet back,
  // whether the change was to rows or to columns, summaries and pivots. Entries are
  // replayed newest first, so a row edit is undone against the columns it was made with.
  const undoStack = useRef<Step[][]>([]);
  const redoStack = useRef<Step[][]>([]);

  const valueAt = (r: number, c: number): SheetCell => {
    const name = cols[c].name;
    if (r < n) {
      const key = `${view[r].id}:${name}`;
      if (key in pending) return pending[key] as SheetCell;
      return view[r].values[name] ?? null;
    }
    return (drafts[r - n]?.[name] as SheetCell | undefined) ?? null;
  };

  /** The server's sentence, with row ids made into the row numbers on screen. */
  const explain = useCallback(
    (message: string) => {
      const shown = message
        .replace(/^nothing was (changed|added):\n/, "")
        .replace(/^change \d+ \(\w+\): /, "")
        .replace(/row #(\d+)/g, (_, id) => {
          const i = view.findIndex((r) => r.id === Number(id));
          return i >= 0 ? `row ${i + 2}` : "a row";
        });
      return `Not saved. ${shown}`;
    },
    [view]
  );

  /** Save one step; answers with the sheet as it now is. */
  const post = async (step: Step): Promise<UserList> => {
    const [path, body] = "rows" in step ? ["rows", step.rows] : ["structure", step.structure];
    const res = await fetch(
      `/api/sessions/${encodeURIComponent(sessionId)}/lists/${list.id}/${path}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }
    ).catch(() => null);
    const json = (await res?.json().catch(() => null)) as
      | { list?: UserList; error?: string }
      | null;
    if (!res?.ok || !json?.list) {
      throw new Error(
        json?.error ? explain(json.error) : "Not saved: the sheet could not be reached."
      );
    }
    return json.list;
  };

  /**
   * Save steps in order, after any still being saved, and record the steps that take
   * them back: on the undo stack for a new change or a redo, on the redo stack for an
   * undo. A step that fails stops the rest; what was saved before it is still recorded.
   */
  const run = (
    steps: Step[],
    record: "new" | "undo" | "redo",
    keys: string[] = [],
    done?: () => void
  ) => {
    if (steps.length === 0) return;
    setSaving((s) => s + 1);
    queue.current = queue.current.then(async () => {
      const back: Step[] = [];
      try {
        for (const step of steps) {
          const before = latest.current;
          const after = await post(step);
          latest.current = after;
          back.unshift(
            ...("rows" in step
              ? [{ rows: inverseEdit(before.sheet!, after.sheet!, step.rows) }]
              : inverseStructure(before.sheet!, step.structure))
          );
          onSaved(after);
        }
        setError(null);
        done?.();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        const taken = back.filter((s) => !("rows" in s) || !isEmptyEdit(s.rows));
        if (taken.length) {
          if (record === "undo") redoStack.current.push(taken);
          else {
            undoStack.current.push(taken);
            if (record === "new") redoStack.current = [];
          }
        }
        if (keys.length) {
          setPending((p) => {
            const next = { ...p };
            for (const k of keys) delete next[k];
            return next;
          });
        }
        setSaving((s) => s - 1);
      }
    });
  };

  const send = (edit: SheetEdit, keys: string[] = [], done?: () => void) => {
    if (!isEmptyEdit(edit)) run([{ rows: edit }], "new", keys, done);
  };

  const undo = () => {
    const steps = undoStack.current.pop();
    if (steps) run(steps, "undo");
  };
  const redo = () => {
    const steps = redoStack.current.pop();
    if (steps) run(steps, "redo");
  };

  /** Save a change to the columns, summaries or pivots; Ctrl+Z takes it back. */
  const sendStructure = (edit: StructureEdit, done?: () => void) =>
    run([{ structure: edit }], "new", [], done);

  const changeColumns = (columns: StructureEdit["columns"], done?: () => void) =>
    sendStructure({ columns }, done);

  const renameColumn = (c: number, to: string) => {
    const from = cols[c].name;
    const name = to.trim().replace(/\s+/g, "_");
    if (!name || name === from) return;
    changeColumns([{ op: "rename", column: from, to: name }], () => {
      // The dragged width follows the column to its new name.
      setWidths((ws) => {
        if (!(from in ws)) return ws;
        const { [from]: w, ...rest } = ws;
        const next = { ...rest, [name]: w };
        localStorage.setItem(widthsKey(list.id), JSON.stringify(next));
        return next;
      });
    });
  };

  const insertColumn = (
    spec: { name: string; type: ColumnType; formula?: string },
    before?: string
  ) =>
    changeColumns([
      {
        op: "add",
        name: spec.name.trim().replace(/\s+/g, "_"),
        type: spec.type,
        ...(spec.formula ? { formula: spec.formula.trim().replace(/^=\s*/, "") } : {}),
        ...(before ? { before } : {}),
      },
    ]);

  // Deleting asks nothing, as in Excel: Ctrl+Z brings the column back with its values.
  const deleteColumn = (c: number) => {
    const name = cols[c].name;
    changeColumns([{ op: "remove", column: name }], () =>
      setNotice(`Deleted column ${name}. Press Ctrl+Z (⌘Z) to bring it back.`)
    );
    select({ r: focus.r, c: Math.max(0, Math.min(focus.c, C - 2)) });
  };

  const setColumnFormula = (c: number, formula: string) => {
    const f = formula.trim().replace(/^=\s*/, "");
    if (f && f !== cols[c].formula) {
      changeColumns([{ op: "set_formula", column: cols[c].name, formula: f }]);
    }
  };

  const saveSummary = (name: string, formula: string, done?: () => void) => {
    const f = formula.trim().replace(/^=\s*/, "");
    const n = name.trim().replace(/\s+/g, "_");
    if (!f || !n) return;
    sendStructure({ summaries: { set: [{ name: n, formula: f }] } }, done);
  };

  const requiredInputs = cols.filter((c) => c.required && !isComputed(c));
  const filled = (v: unknown) => v !== null && v !== undefined && v !== "";

  /** Write values into cells: changes to rows, and new rows once their required cells are in. */
  const writeCells = (cells: (Pos & { v: unknown })[]) => {
    const updates = new Map<number, Record<string, unknown>>();
    const optimistic: Record<string, unknown> = {};
    const nextDrafts = { ...drafts };
    const touched = new Set<number>();
    let skipped = 0;
    for (const { r, c, v } of cells) {
      const col = cols[c];
      if (isComputed(col)) {
        skipped++;
        continue;
      }
      if (r < n) {
        const id = view[r].id;
        updates.set(id, { ...(updates.get(id) ?? {}), [col.name]: v });
        optimistic[`${id}:${col.name}`] = v;
      } else {
        const b = r - n;
        nextDrafts[b] = { ...(nextDrafts[b] ?? {}), [col.name]: v };
        touched.add(b);
      }
    }
    const ready: number[] = [];
    const waiting: string[] = [];
    for (const b of Object.keys(nextDrafts).map(Number).sort((x, y) => x - y)) {
      const d = nextDrafts[b];
      if (!Object.values(d).some(filled)) {
        delete nextDrafts[b];
        continue;
      }
      if (sending.current.has(b)) continue;
      const missing = requiredInputs.filter((c) => !filled(d[c.name])).map((c) => c.name);
      if (missing.length === 0) ready.push(b);
      else if (touched.has(b))
        waiting.push(`Row ${n + b + 2} is saved once ${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} filled in.`);
    }
    setDrafts(nextDrafts);
    setNotice(
      [
        ...waiting.slice(0, 1),
        skipped
          ? `${skipped === 1 ? "A computed cell was" : `${skipped} computed cells were`} left as they are: they are worked out by their formulas.`
          : "",
      ]
        .filter(Boolean)
        .join(" ") || null
    );
    if (Object.keys(optimistic).length) setPending((p) => ({ ...p, ...optimistic }));
    for (const b of ready) sending.current.add(b);
    send(
      {
        update: [...updates].map(([id, values]) => ({ id, values })),
        add: ready.map((b) => nextDrafts[b]),
      },
      Object.keys(optimistic),
      ready.length
        ? () =>
            // The saved drafts are rows now; the drafts after them close up, so each
            // stays on the line it was typed on.
            setDrafts((ds) => {
              const out: Record<number, Record<string, unknown>> = {};
              for (const [k, d] of Object.entries(ds)) {
                const b = Number(k);
                if (ready.includes(b)) continue;
                out[b - ready.filter((x) => x < b).length] = d;
              }
              return out;
            })
        : undefined
    );
    // A refused add leaves its draft to be fixed; it may be sent again.
    queue.current = queue.current.then(() => {
      for (const b of ready) sending.current.delete(b);
    });
  };

  const clearSelection = () => {
    const cells: (Pos & { v: unknown })[] = [];
    for (let r = top; r <= bottom; r++)
      for (let c = left; c <= right; c++) if (!isComputed(cols[c])) cells.push({ r, c, v: null });
    if (cells.length) writeCells(cells);
  };

  const deleteRows = () => {
    const ids = view.slice(top, Math.min(bottom + 1, n)).map((r) => r.id);
    setDrafts((ds) => {
      const out: Record<number, Record<string, unknown>> = {};
      for (const [k, d] of Object.entries(ds)) {
        const b = Number(k);
        if (n + b < top || n + b > bottom) out[b] = d;
      }
      return out;
    });
    if (ids.length) send({ remove: ids });
    select({ r: top, c: focus.c });
  };

  // ---------------------------------------------------------------- editing
  const [editing, setEditingState] = useState<Editing | null>(null);
  const editingRef = useRef<Editing | null>(null);
  const setEditing = (e: Editing | null) => {
    editingRef.current = e;
    setEditingState(e);
  };
  const gridRef = useRef<HTMLDivElement>(null);
  const barRef = useRef<HTMLInputElement>(null);

  const startEdit = (at: Pos, text: string | null, from: "cell" | "bar" = "cell") => {
    const col = cols[at.c];
    setNotice(
      isComputed(col)
        ? `${col.name} is worked out by its formula: a new formula starting with = changes it for every row.`
        : null
    );
    setEditing({
      ...at,
      text: text ?? (isComputed(col) ? `=${col.formula}` : rawText(valueAt(at.r, at.c), col)),
      typed: text !== null,
      from,
    });
    return true;
  };

  const commit = (move?: Pos) => {
    const e = editingRef.current;
    if (!e) return;
    setEditing(null);
    const col = cols[e.c];
    if (isFormulaText(e.text)) {
      // A formula typed into a column is that column's formula, for every row.
      setColumnFormula(e.c, e.text);
    } else if (isComputed(col)) {
      if (e.text.trim() !== `=${col.formula}`) {
        setNotice(
          `${col.name} is worked out by its formula, so it holds no typed values. Start with = to change the formula.`
        );
      }
    } else if (e.text !== rawText(valueAt(e.r, e.c), col)) {
      writeCells([
        { r: e.r, c: e.c, v: parseInput(col.type, e.text, monthFirst(), col.format) },
      ]);
    }
    if (move) select({ r: e.r + move.r, c: e.c + move.c });
    gridRef.current?.focus({ preventScroll: true });
  };

  const cancel = () => {
    setEditing(null);
    gridRef.current?.focus({ preventScroll: true });
  };

  const toggleBool = (r: number, c: number) => {
    const col = cols[c];
    if (col.type !== "bool" || isComputed(col)) return;
    writeCells([{ r, c, v: !(valueAt(r, c) === true) }]);
  };

  // ---------------------------------------------------------------- clipboard
  const selectionTsv = () => {
    const rows: string[][] = [];
    for (let r = top; r <= Math.min(bottom, T - 1); r++) {
      const line: string[] = [];
      for (let c = left; c <= right; c++) line.push(rawText(valueAt(r, c), cols[c]));
      rows.push(line);
    }
    return toTsv(rows);
  };

  const onCopy = (e: React.ClipboardEvent) => {
    if (editingRef.current) return;
    e.preventDefault();
    e.clipboardData.setData("text/plain", selectionTsv());
  };

  const onCut = (e: React.ClipboardEvent) => {
    if (editingRef.current) return;
    onCopy(e);
    clearSelection();
  };

  const onPaste = (e: React.ClipboardEvent) => {
    if (editingRef.current) return;
    e.preventDefault();
    const grid = parseTsv(e.clipboardData.getData("text/plain"));
    if (grid.length === 0) return;
    const cells: (Pos & { v: unknown })[] = [];
    const one = grid.length === 1 && grid[0].length === 1;
    // One value fills the whole selection; a block lands from the selection's corner.
    const rows = one ? bottom - top + 1 : grid.length;
    const width = one ? right - left + 1 : Math.max(...grid.map((g) => g.length));
    for (let i = 0; i < rows; i++) {
      for (let j = 0; j < width; j++) {
        const r = top + i;
        const c = left + j;
        if (c >= C || r >= T) continue;
        const text = one ? grid[0][0] : (grid[i][j] ?? "");
        cells.push({ r, c, v: parseInput(cols[c].type, text, monthFirst(), cols[c].format) });
      }
    }
    writeCells(cells);
    setAnchor({ r: top, c: left });
    setFocus({ r: Math.min(T - 1, top + rows - 1), c: Math.min(C - 1, left + width - 1) });
  };

  const copyToClipboard = () => void navigator.clipboard?.writeText(selectionTsv());

  // ---------------------------------------------------------------- keyboard
  const pageRows = () => Math.max(1, Math.floor((viewport.h - 2 * ROW_H) / ROW_H) - 1);

  /** Ctrl+arrow: to the edge of the block of filled cells, as in Excel. */
  const jump = (from: Pos, dr: number, dc: number): Pos => {
    const lastR = Math.max(n - 1, 0);
    const has = (p: Pos) => valueAt(p.r, p.c) !== null;
    let p = { ...from };
    const step = (q: Pos) => ({ r: q.r + dr, c: q.c + dc });
    const inside = (q: Pos) => q.r >= 0 && q.r <= lastR && q.c >= 0 && q.c < C;
    if (!inside(step(p))) return dr > 0 && p.r < lastR ? { ...p, r: lastR } : p;
    if (has(p) && has(step(p))) {
      while (inside(step(p)) && has(step(p))) p = step(p);
      return p;
    }
    p = step(p);
    while (inside(step(p)) && !has(p)) p = step(p);
    return p;
  };

  // After a menu or a button, focus is on the page rather than the grid; undo and redo
  // still work there, as long as nothing else holds the keyboard.
  const undoRef = useRef({ undo, redo });
  undoRef.current = { undo, redo };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const idle = !document.activeElement || document.activeElement === document.body;
      if (!idle || !(e.metaKey || e.ctrlKey) || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k !== "z" && k !== "y") return;
      e.preventDefault();
      if (k === "y" || e.shiftKey) undoRef.current.redo();
      else undoRef.current.undo();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (editingRef.current || menu) return;
    const mod = e.metaKey || e.ctrlKey;
    const k = e.key;
    const move = (dr: number, dc: number) => {
      e.preventDefault();
      const to = mod ? jump(focus, dr, dc) : { r: focus.r + dr, c: focus.c + dc };
      select(to, e.shiftKey);
    };
    if (mod && k.toLowerCase() === "z") {
      e.preventDefault();
      if (e.shiftKey) redo();
      else undo();
    } else if (mod && k.toLowerCase() === "y") {
      e.preventDefault();
      redo();
    } else if (mod && k.toLowerCase() === "a") {
      e.preventDefault();
      setAnchor({ r: 0, c: 0 });
      setFocus({ r: Math.max(n - 1, 0), c: C - 1 });
    } else if (mod && k === "-") {
      e.preventDefault();
      deleteRows();
    } else if (k === "ArrowUp") move(-1, 0);
    else if (k === "ArrowDown") move(1, 0);
    else if (k === "ArrowLeft") move(0, -1);
    else if (k === "ArrowRight") move(0, 1);
    else if (k === "Tab") {
      e.preventDefault();
      select({ r: focus.r, c: focus.c + (e.shiftKey ? -1 : 1) });
    } else if (k === "Enter") {
      e.preventDefault();
      select({ r: focus.r + (e.shiftKey ? -1 : 1), c: focus.c });
    } else if (k === "PageDown") {
      e.preventDefault();
      select({ r: focus.r + pageRows(), c: focus.c }, e.shiftKey);
    } else if (k === "PageUp") {
      e.preventDefault();
      select({ r: focus.r - pageRows(), c: focus.c }, e.shiftKey);
    } else if (k === "Home") {
      e.preventDefault();
      select({ r: mod ? 0 : focus.r, c: 0 }, e.shiftKey);
    } else if (k === "End" && mod) {
      e.preventDefault();
      select({ r: Math.max(n - 1, 0), c: C - 1 }, e.shiftKey);
    } else if (k === "F2") {
      e.preventDefault();
      startEdit(focus, null);
    } else if (k === "Delete" || k === "Backspace") {
      e.preventDefault();
      clearSelection();
    } else if (k === " " && cols[focus.c].type === "bool" && !mod) {
      e.preventDefault();
      toggleBool(focus.r, focus.c);
    } else if (k.length === 1 && !mod && !e.altKey) {
      e.preventDefault();
      if (startEdit(focus, k)) setAnchor(focus);
    }
  };

  // ---------------------------------------------------------------- scrolling
  const [viewport, setViewport] = useState({ top: 0, h: 600 });
  useLayoutEffect(() => {
    const el = gridRef.current;
    if (!el) return;
    const measure = () => setViewport((v) => ({ ...v, h: el.clientHeight }));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Keep the cursor cell in sight as it moves.
  useEffect(() => {
    const el = gridRef.current;
    if (!el) return;
    const head = 2 * ROW_H;
    const y = focus.r * ROW_H;
    if (y < el.scrollTop) el.scrollTop = y;
    else if (y + ROW_H > el.scrollTop + el.clientHeight - head)
      el.scrollTop = y + ROW_H - el.clientHeight + head;
    let x = 0;
    for (let c = 0; c < focus.c; c++) x += width(c);
    const w = width(focus.c);
    if (x < el.scrollLeft) el.scrollLeft = x;
    else if (x + w > el.scrollLeft + el.clientWidth - GUTTER)
      el.scrollLeft = x + w - el.clientWidth + GUTTER;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus]);

  const first = Math.max(0, Math.floor(viewport.top / ROW_H) - OVERSCAN);
  const last = Math.min(T, Math.ceil((viewport.top + viewport.h) / ROW_H) + OVERSCAN);

  // ---------------------------------------------------------------- mouse
  const dragging = useRef(false);
  useEffect(() => {
    const up = () => {
      dragging.current = false;
    };
    window.addEventListener("mouseup", up);
    return () => window.removeEventListener("mouseup", up);
  }, []);

  const [menu, setMenu] = useState<Menu | null>(null);

  const cellDown = (e: React.MouseEvent, r: number, c: number) => {
    if (e.button !== 0) return;
    e.preventDefault();
    if (editingRef.current) commit();
    select({ r, c }, e.shiftKey);
    dragging.current = true;
    gridRef.current?.focus({ preventScroll: true });
  };

  const rowDown = (e: React.MouseEvent, r: number) => {
    if (e.button !== 0) return;
    e.preventDefault();
    if (editingRef.current) commit();
    if (e.shiftKey) setFocus({ r, c: C - 1 });
    else {
      setAnchor({ r, c: 0 });
      setFocus({ r, c: C - 1 });
    }
    gridRef.current?.focus({ preventScroll: true });
  };

  const columnDown = (e: React.MouseEvent, c: number) => {
    if (e.button !== 0) return;
    e.preventDefault();
    if (editingRef.current) commit();
    const lastRow = Math.max(n - 1, 0);
    if (e.shiftKey) setFocus({ r: lastRow, c });
    else {
      setAnchor({ r: 0, c });
      setFocus({ r: lastRow, c });
    }
    gridRef.current?.focus({ preventScroll: true });
  };

  const resizing = useRef<{ c: number; x: number; w: number } | null>(null);
  const startResize = (e: React.MouseEvent, c: number) => {
    e.preventDefault();
    e.stopPropagation();
    resizing.current = { c, x: e.clientX, w: width(c) };
    const moveTo = (ev: MouseEvent) => {
      const r = resizing.current;
      if (!r) return;
      const w = Math.max(48, Math.round(r.w + ev.clientX - r.x));
      setWidths((ws) => ({ ...ws, [cols[r.c].name]: w }));
    };
    const stop = () => {
      resizing.current = null;
      window.removeEventListener("mousemove", moveTo);
      window.removeEventListener("mouseup", stop);
      setWidths((ws) => {
        localStorage.setItem(widthsKey(list.id), JSON.stringify(ws));
        return ws;
      });
    };
    window.addEventListener("mousemove", moveTo);
    window.addEventListener("mouseup", stop);
  };

  // ---------------------------------------------------------------- status bar
  const stats = useMemo(() => {
    if (top === bottom && left === right) return null;
    let count = 0;
    let numbers = 0;
    let sum = 0;
    for (let r = top; r <= Math.min(bottom, T - 1); r++) {
      for (let c = left; c <= right; c++) {
        const v = valueAt(r, c);
        if (v === null || v === "") continue;
        count++;
        if (typeof v === "number") {
          numbers++;
          sum += v;
        }
      }
    }
    if (count === 0) return null;
    return { count, numbers, sum: Number(sum.toPrecision(12)) };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [top, bottom, left, right, view, drafts, pending]);

  // ---------------------------------------------------------------- formula bar
  const active = cols[focus.c];
  const picked = summary ? sheet.summaries.find((s) => s.name === summary) : undefined;
  // A picked summary's formula as it is being changed in the formula bar.
  const [summaryDraft, setSummaryDraft] = useState<string | null>(null);
  useEffect(() => setSummaryDraft(null), [summary]);
  const nameBox = picked ? picked.name : `${letters(focus.c)}${focus.r + 2}`;
  const barText = picked
    ? (summaryDraft ?? `=${picked.formula}`)
    : editing
      ? editing.text
      : isComputed(active)
        ? `=${active.formula}`
        : rawText(valueAt(focus.r, focus.c), active);

  const commitSummary = () => {
    if (picked && summaryDraft !== null && summaryDraft.trim() !== `=${picked.formula}`) {
      saveSummary(picked.name, summaryDraft);
    }
    setSummaryDraft(null);
  };

  const summaryKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    e.stopPropagation();
    if (e.key === "Enter") {
      e.preventDefault();
      commitSummary();
      gridRef.current?.focus({ preventScroll: true });
    } else if (e.key === "Escape") {
      e.preventDefault();
      setSummaryDraft(null);
      gridRef.current?.focus({ preventScroll: true });
    }
  };

  const editorKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    const ed = editingRef.current;
    if (!ed) return;
    e.stopPropagation();
    if (e.key === "Escape") {
      e.preventDefault();
      cancel();
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (choiceList && choiceHit !== null) {
        setEditing({ ...ed, text: choiceList[choiceHit] });
        editingRef.current = { ...ed, text: choiceList[choiceHit] };
      }
      commit({ r: e.shiftKey ? -1 : 1, c: 0 });
    } else if (e.key === "Tab") {
      e.preventDefault();
      commit({ r: 0, c: e.shiftKey ? -1 : 1 });
    } else if (choiceList && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
      e.preventDefault();
      const d = e.key === "ArrowDown" ? 1 : -1;
      setChoiceHit((h) =>
        choiceList.length ? ((h ?? -1) + d + choiceList.length) % choiceList.length : null
      );
    } else if (ed.typed && ed.from === "cell" && e.key.startsWith("Arrow")) {
      e.preventDefault();
      const d = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] }[
        e.key
      ]!;
      commit({ r: d[0], c: d[1] });
    }
  };

  // A choice column's editor lists its options, narrowed by what is typed.
  const editCol = editing ? cols[editing.c] : null;
  const choiceList =
    editing && editCol?.type === "choice"
      ? (editCol.options ?? []).filter(
          (o) => !editing.typed || o.toLowerCase().includes(editing.text.trim().toLowerCase())
        )
      : null;
  const [choiceHit, setChoiceHit] = useState<number | null>(null);
  useEffect(() => {
    setChoiceHit(null);
  }, [editing?.r, editing?.c, editing?.text]);

  // ---------------------------------------------------------------- render
  const totalWidth = GUTTER + cols.reduce((s, _, c) => s + width(c), 0) + ADD_W;
  const status = error
    ? error
    : saving
      ? "Saving…"
      : notice
        ? notice
        : `${sheet.rows.length} ${sheet.rows.length === 1 ? "row" : "rows"}${n !== sheet.rows.length ? ` · ${n} shown` : ""}`;

  return (
    <div className="flex h-full min-h-0 flex-col text-[13px]">
      {/* Name box and formula bar. */}
      <div
        className={`border-hairline-soft flex items-center gap-2 border-b px-3 py-1.5 ${shownPivot ? "hidden" : ""}`}
      >
        <div
          className="border-hairline text-ink tnum w-24 shrink-0 truncate rounded-md border px-2 py-1 font-mono text-xs"
          title="Cell"
        >
          {nameBox}
        </div>
        <span className="text-muted font-serif text-sm italic select-none" aria-hidden>
          fx
        </span>
        <input
          ref={barRef}
          aria-label="Formula bar"
          value={barText}
          onFocus={() => {
            if (!editingRef.current && !picked) startEdit(focus, null, "bar");
          }}
          onChange={(e) => {
            if (picked) {
              setSummaryDraft(e.target.value);
              return;
            }
            const ed = editingRef.current;
            if (ed) setEditing({ ...ed, text: e.target.value, typed: false });
          }}
          onKeyDown={picked ? summaryKeyDown : editorKeyDown}
          onBlur={() => {
            if (picked) commitSummary();
            else if (editingRef.current?.from === "bar") commit();
          }}
          className={`border-hairline text-ink min-w-0 flex-1 rounded-md border px-2 py-1 font-mono text-xs outline-none focus:border-accent ${
            picked || isComputed(active) ? "bg-canvas-soft" : ""
          }`}
        />
      </div>

      {/* The grid. */}
      <div
        ref={gridRef}
        tabIndex={0}
        role="grid"
        aria-label={list.name}
        aria-rowcount={T + 1}
        aria-colcount={C}
        onKeyDown={onKeyDown}
        onCopy={onCopy}
        onCut={onCut}
        onPaste={onPaste}
        onScroll={(e) => {
          const t = e.currentTarget.scrollTop;
          setViewport((v) => (Math.abs(v.top - t) < ROW_H ? v : { ...v, top: t }));
          setMenu(null);
        }}
        className={`relative min-h-0 flex-1 overflow-auto outline-none select-none ${shownPivot ? "hidden" : ""}`}
      >
        <table
          className="border-separate border-spacing-0"
          style={{ width: totalWidth, tableLayout: "fixed" }}
        >
          <colgroup>
            <col style={{ width: GUTTER }} />
            {cols.map((c, i) => (
              <col key={c.name} style={{ width: width(i) }} />
            ))}
            <col style={{ width: ADD_W }} />
          </colgroup>
          <thead>
            {/* Column letters. */}
            <tr style={{ height: ROW_H }}>
              <th
                onMouseDown={(e) => {
                  e.preventDefault();
                  setAnchor({ r: 0, c: 0 });
                  setFocus({ r: Math.max(n - 1, 0), c: C - 1 });
                  gridRef.current?.focus({ preventScroll: true });
                }}
                aria-label="Select all"
                className="border-hairline bg-canvas-soft sticky top-0 left-0 z-30 border-r border-b"
              />
              {cols.map((c, i) => (
                <th
                  key={c.name}
                  onMouseDown={(e) => columnDown(e, i)}
                  className={`border-hairline text-muted relative sticky top-0 z-20 cursor-default border-r border-b text-center text-[11px] font-normal ${
                    i >= left && i <= right ? `${HEADER_PICKED} text-ink` : "bg-canvas-soft"
                  }`}
                >
                  {letters(i)}
                  <span
                    onMouseDown={(e) => startResize(e, i)}
                    className="absolute top-0 right-0 h-full w-1.5 cursor-col-resize hover:bg-accent/40"
                    aria-hidden
                  />
                </th>
              ))}
              <th
                aria-hidden
                className="border-hairline bg-canvas-soft sticky top-0 z-20 border-b"
              />
            </tr>
            {/* Row 1: the column names. */}
            <tr style={{ height: ROW_H }}>
              <th className="border-hairline bg-canvas-soft text-muted sticky left-0 z-30 border-r border-b text-[11px] font-normal" style={{ top: ROW_H }}>
                1
              </th>
              {cols.map((c, i) => {
                const filtered = (hidden[c.name]?.length ?? 0) > 0;
                const sorted = sortBy?.c === i;
                return (
                  <th
                    key={c.name}
                    scope="col"
                    title={
                      isComputed(c)
                        ? `${c.name} = ${c.formula}`
                        : `${c.name} · ${c.type}${c.required ? " · required" : ""}${c.options ? ` (${c.options.join(", ")})` : ""}`
                    }
                    style={{ top: ROW_H }}
                    className={`border-hairline text-ink sticky z-20 border-r border-b px-2 text-left font-semibold ${
                      isComputed(c) ? "bg-canvas-soft" : "bg-canvas"
                    }`}
                  >
                    <div className="flex items-center gap-1">
                      {isComputed(c) && (
                        <span className="text-muted font-serif font-normal italic" aria-label="computed">
                          ƒ
                        </span>
                      )}
                      <span className="min-w-0 flex-1 truncate">
                        {c.name}
                        {c.required && <span className="text-muted font-normal">*</span>}
                      </span>
                      <button
                        type="button"
                        aria-label={`Sort and filter ${c.name}`}
                        onMouseDown={(e) => e.stopPropagation()}
                        onClick={(e) => {
                          const r = e.currentTarget.getBoundingClientRect();
                          setMenu({ kind: "column", c: i, x: r.right, y: r.bottom + 2 });
                        }}
                        className={`border-hairline flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded border ${
                          filtered || sorted ? "text-accent bg-accent/10" : "text-muted hover:bg-canvas-soft"
                        }`}
                      >
                        {filtered ? (
                          <Funnel size={10} strokeWidth={2} />
                        ) : sorted ? (
                          sortBy.dir === 1 ? (
                            <ArrowUpAZ size={11} strokeWidth={2} />
                          ) : (
                            <ArrowDownZA size={11} strokeWidth={2} />
                          )
                        ) : (
                          <ChevronDown size={11} strokeWidth={2} />
                        )}
                      </button>
                    </div>
                  </th>
                );
              })}
              <th
                style={{ top: ROW_H }}
                className="border-hairline bg-canvas sticky z-20 border-b text-center"
              >
                <button
                  type="button"
                  aria-label="Add a column"
                  title="Add a column"
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    const r = e.currentTarget.getBoundingClientRect();
                    setMenu({ kind: "add", x: r.right, y: r.bottom + 2 });
                  }}
                  className="text-muted hover:bg-canvas-soft hover:text-ink mx-auto flex h-[18px] w-[18px] items-center justify-center rounded"
                >
                  <Plus size={12} strokeWidth={2} />
                </button>
              </th>
            </tr>
          </thead>
          <tbody>
            {first > 0 && <tr style={{ height: first * ROW_H }} aria-hidden />}
            {Array.from({ length: last - first }, (_, k) => {
              const r = first + k;
              const draft = r >= n && drafts[r - n] !== undefined;
              const rowSelected = r >= top && r <= bottom;
              return (
                <tr key={r < n ? `row-${view[r].id}` : `blank-${r - n}`} style={{ height: ROW_H }}>
                  <th
                    scope="row"
                    onMouseDown={(e) => rowDown(e, r)}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      if (!rowSelected) {
                        setAnchor({ r, c: 0 });
                        setFocus({ r, c: C - 1 });
                      }
                      setMenu({ kind: "cell", x: e.clientX, y: e.clientY });
                    }}
                    title={draft ? "Not saved yet: fill in the required cells" : undefined}
                    className={`border-hairline tnum sticky left-0 z-10 cursor-default border-r border-b text-center text-[11px] font-normal ${
                      rowSelected ? `${HEADER_PICKED} text-ink` : "bg-canvas-soft text-muted"
                    }`}
                  >
                    {draft ? `${r + 2}•` : r + 2}
                  </th>
                  {cols.map((c, i) => {
                    const v = valueAt(r, i);
                    const isActive = focus.r === r && focus.c === i;
                    const isEditing = editing?.r === r && editing?.c === i && editing.from === "cell";
                    const selected = inSel(r, i) && !(top === bottom && left === right);
                    const err = isError(v);
                    const num = typeof v === "number";
                    return (
                      <td
                        key={c.name}
                        role="gridcell"
                        aria-selected={inSel(r, i)}
                        onMouseDown={(e) => cellDown(e, r, i)}
                        onMouseEnter={() => {
                          if (dragging.current) select({ r, c: i }, true);
                        }}
                        onDoubleClick={() => startEdit({ r, c: i }, null)}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          if (!inSel(r, i)) select({ r, c: i });
                          setMenu({ kind: "cell", x: e.clientX, y: e.clientY });
                        }}
                        className={`border-hairline-soft relative overflow-hidden border-r border-b px-2 whitespace-nowrap ${
                          isComputed(c) ? "bg-canvas-soft/70 text-ink-soft" : "text-ink"
                        } ${num || c.type === "date" ? "tnum" : ""} ${num ? "text-right" : ""} ${
                          c.type === "bool" ? "text-center" : ""
                        } ${err ? "text-red-600" : ""} ${draft ? "italic" : ""}`}
                        style={
                          selected ? { backgroundColor: "rgb(0 102 255 / 0.09)" } : undefined
                        }
                      >
                        {isEditing ? (
                          <CellEditor
                            text={editing.text}
                            numeric={c.type === "number"}
                            onText={(text) => setEditing({ ...editing, text })}
                            onKeyDown={editorKeyDown}
                            onBlur={(e) => {
                              if (e.relatedTarget === barRef.current) {
                                setEditing({ ...editing, from: "bar" });
                                return;
                              }
                              commit();
                            }}
                          />
                        ) : c.type === "bool" && v !== null && !err ? (
                          <input
                            type="checkbox"
                            tabIndex={-1}
                            checked={v === true}
                            disabled={isComputed(c)}
                            onMouseDown={(e) => e.stopPropagation()}
                            onChange={() => {
                              select({ r, c: i });
                              toggleBool(r, i);
                            }}
                            className="accent-accent align-middle"
                            aria-label={`${c.name}, row ${r + 2}`}
                          />
                        ) : (
                          <span className="block truncate">{displayText(v, c)}</span>
                        )}
                        {isActive && (
                          <span
                            aria-hidden
                            className="border-accent pointer-events-none absolute inset-0 border-2"
                          />
                        )}
                        {isEditing && choiceList && (
                          <ul
                            role="listbox"
                            className="border-hairline bg-canvas absolute top-full left-0 z-40 mt-0.5 max-h-52 min-w-full overflow-auto rounded-md border py-1 text-left not-italic shadow-lg"
                          >
                            {choiceList.length === 0 ? (
                              <li className="text-muted px-2 py-1">No matching option</li>
                            ) : (
                              choiceList.map((o, j) => (
                                <li
                                  key={o}
                                  role="option"
                                  aria-selected={choiceHit === j}
                                  onMouseDown={(e) => {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    editingRef.current = { ...editing, text: o };
                                    commit();
                                  }}
                                  className={`cursor-default px-2 py-1 ${
                                    choiceHit === j ? "bg-accent text-on-primary" : "hover:bg-canvas-soft"
                                  }`}
                                >
                                  {o}
                                </li>
                              ))
                            )}
                          </ul>
                        )}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
            {last < T && <tr style={{ height: (T - last) * ROW_H }} aria-hidden />}
          </tbody>
        </table>
      </div>

      {shownPivot && <PivotTable pivot={shownPivot} columns={cols} />}

      {/* Summaries: the sheet's named totals and constants. */}
      <div className="border-hairline-soft flex items-center gap-1.5 overflow-x-auto border-t px-3 py-1.5">
        <span className="text-muted shrink-0 text-xs">Summaries</span>
        {sheet.summaries.map((s) => (
          <button
            key={s.name}
            type="button"
            onClick={() => setSummary(summary === s.name ? null : s.name)}
            title={`= ${s.formula} · click to change it in the formula bar`}
            className={`border-hairline flex shrink-0 items-baseline gap-1.5 rounded-md border px-2 py-0.5 text-xs ${
              summary === s.name ? "border-accent bg-accent/10" : "hover:bg-canvas-soft"
            }`}
          >
            <span className="text-muted">{s.name}</span>
            <span className={`tnum font-semibold ${isError(s.value) ? "text-red-600" : "text-ink"}`}>
              {displayText(s.value)}
            </span>
          </button>
        ))}
        {picked && (
          <button
            type="button"
            aria-label={`Delete summary ${picked.name}`}
            title={`Delete summary ${picked.name}`}
            onClick={() => {
              const name = picked.name;
              sendStructure({ summaries: { remove: [name] } }, () => setSummary(null));
            }}
            className="text-muted hover:text-ink hover:bg-canvas-soft flex h-6 w-6 shrink-0 items-center justify-center rounded"
          >
            <Trash2 size={13} />
          </button>
        )}
        <SummaryAdder onAdd={saveSummary} />
      </div>

      {/* Tabs: the sheet, then each saved pivot. */}
      <div className="border-hairline-soft flex items-center gap-1 overflow-x-auto border-t px-2 py-1 text-xs">
        <button
          type="button"
          onClick={() => setTab(null)}
          className={`shrink-0 rounded-md px-2.5 py-1 ${!shownPivot ? "bg-canvas-soft text-ink font-semibold" : "text-muted hover:text-ink"}`}
        >
          Sheet
        </button>
        {pivots.map((p) => (
          <button
            key={p.name}
            type="button"
            onClick={() => setTab(p.name)}
            onDoubleClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              setMenu({ kind: "pivot", name: p.name, x: r.left, y: r.top - 8 });
            }}
            title="Double-click to change this pivot"
            className={`shrink-0 rounded-md px-2.5 py-1 ${shownPivot?.name === p.name ? "bg-canvas-soft text-ink font-semibold" : "text-muted hover:text-ink"}`}
          >
            {p.name}
          </button>
        ))}
        {shownPivot && (
          <button
            type="button"
            aria-label={`Change pivot ${shownPivot.name}`}
            title="Change this pivot"
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              setMenu({ kind: "pivot", name: shownPivot.name, x: r.left, y: r.top - 8 });
            }}
            className="text-muted hover:text-ink hover:bg-canvas-soft flex h-6 w-6 shrink-0 items-center justify-center rounded"
          >
            <Pencil size={12} />
          </button>
        )}
        <button
          type="button"
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            setMenu({ kind: "pivot", name: null, x: r.left, y: r.top - 8 });
          }}
          className="text-muted hover:text-ink hover:bg-canvas-soft flex shrink-0 items-center gap-1 rounded-md px-1.5 py-1"
        >
          <Plus size={12} /> Pivot
        </button>
      </div>

      {/* Status bar. */}
      <div className="border-hairline-soft bg-canvas-soft flex items-center gap-4 border-t px-3 py-1 text-xs">
        <span
          role="status"
          className={`min-w-0 flex-1 truncate ${error ? "text-red-600" : "text-muted"}`}
          title={status}
        >
          {status}
        </span>
        {error && (
          <button type="button" onClick={() => setError(null)} className="text-muted hover:text-ink">
            Dismiss
          </button>
        )}
        {stats && (
          <span className="text-ink-soft tnum flex shrink-0 gap-4">
            {stats.numbers > 0 && <span>Average: {displayText(Number((stats.sum / stats.numbers).toPrecision(12)))}</span>}
            <span>Count: {stats.count}</span>
            {stats.numbers > 0 && <span>Sum: {displayText(stats.sum)}</span>}
          </span>
        )}
      </div>

      {menu && (
        <MenuLayer onClose={() => setMenu(null)} x={menu.x} y={menu.y} alignRight={menu.kind !== "cell"}>
          {menu.kind === "pivot" ? (
            <PivotForm
              columns={cols}
              pivot={menu.name ? pivots.find((p) => p.name === menu.name) : undefined}
              onSave={(def) => {
                const was = menu.name;
                sendStructure(
                  {
                    pivots: {
                      set: [def],
                      remove: was && was.toLowerCase() !== def.name.trim().toLowerCase() ? [was] : [],
                    },
                  },
                  () => setTab(def.name.trim())
                );
                setMenu(null);
              }}
              onDelete={
                menu.name
                  ? () => {
                      sendStructure({ pivots: { remove: [menu.name!] } }, () => setTab(null));
                      setMenu(null);
                    }
                  : undefined
              }
            />
          ) : menu.kind === "add" ? (
            <ColumnForm
              title="Add a column"
              onSubmit={(spec) => {
                insertColumn(spec);
                setMenu(null);
              }}
            />
          ) : menu.kind === "cell" ? (
            <>
              <MenuItem icon={<Copy size={14} />} label="Copy" hint="⌘C" onClick={() => { copyToClipboard(); setMenu(null); }} />
              <MenuItem icon={<Eraser size={14} />} label="Clear contents" hint="Del" onClick={() => { clearSelection(); setMenu(null); }} />
              <MenuItem
                icon={<Trash2 size={14} />}
                label={bottom > top ? `Delete rows ${top + 2}–${bottom + 2}` : `Delete row ${top + 2}`}
                hint="⌘−"
                onClick={() => {
                  deleteRows();
                  setMenu(null);
                }}
              />
            </>
          ) : (
            <ColumnMenu
              column={cols[menu.c]}
              values={sheet.rows.map((r) => rawText(r.values[cols[menu.c].name] ?? null))}
              hidden={hidden[cols[menu.c].name] ?? []}
              onSort={(dir) => {
                sortColumn(menu.c, dir);
                setMenu(null);
              }}
              onClearSort={
                order
                  ? () => {
                      setOrder(null);
                      setSortBy(null);
                      setMenu(null);
                    }
                  : undefined
              }
              onHidden={(out) => setHidden((h) => ({ ...h, [cols[menu.c].name]: out }))}
              onRename={(to) => {
                renameColumn(menu.c, to);
                setMenu(null);
              }}
              onInsert={(spec, side) => {
                insertColumn(spec, side === "left" ? cols[menu.c].name : cols[menu.c + 1]?.name);
                setMenu(null);
              }}
              onRetype={(type) => {
                changeColumns([{ op: "retype", column: cols[menu.c].name, type }]);
                setMenu(null);
              }}
              onFormat={(format) => {
                changeColumns([{ op: "format", column: cols[menu.c].name, format }]);
                setMenu(null);
              }}
              onEditFormula={() => {
                const c = menu.c;
                setMenu(null);
                select({ r: focus.r, c });
                startEdit({ r: focus.r, c }, null, "bar");
                requestAnimationFrame(() => barRef.current?.focus());
              }}
              onDelete={() => {
                deleteColumn(menu.c);
                setMenu(null);
              }}
            />
          )}
        </MenuLayer>
      )}
    </div>
  );
}

function CellEditor({
  text,
  numeric,
  onText,
  onKeyDown,
  onBlur,
}: {
  text: string;
  numeric: boolean;
  onText: (text: string) => void;
  onKeyDown: (e: React.KeyboardEvent<HTMLInputElement>) => void;
  onBlur: (e: React.FocusEvent<HTMLInputElement>) => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);
  return (
    <input
      ref={ref}
      value={text}
      onChange={(e) => onText(e.target.value)}
      onKeyDown={onKeyDown}
      onBlur={onBlur}
      onMouseDown={(e) => e.stopPropagation()}
      spellCheck={false}
      className={`bg-canvas text-ink absolute inset-0 z-10 h-full w-full px-2 not-italic outline-none ${
        numeric ? "text-right" : "text-left"
      }`}
    />
  );
}

function MenuLayer({
  x,
  y,
  alignRight,
  onClose,
  children,
}: {
  x: number;
  y: number;
  alignRight: boolean;
  onClose: () => void;
  children: React.ReactNode;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);
  return (
    <>
      <div className="fixed inset-0 z-[60]" onMouseDown={onClose} onContextMenu={(e) => { e.preventDefault(); onClose(); }} />
      <div
        role="menu"
        className="border-hairline bg-canvas fixed z-[61] max-h-[calc(100vh-16px)] w-60 overflow-auto rounded-lg border py-1 text-[13px] shadow-xl"
        style={{
          top: Math.max(8, Math.min(y, window.innerHeight - 420)),
          left: Math.max(8, Math.min(alignRight ? x - 240 : x, window.innerWidth - 248)),
        }}
      >
        {children}
      </div>
    </>
  );
}

function MenuItem({
  icon,
  label,
  hint,
  onClick,
}: {
  icon: React.ReactNode;
  label: string;
  hint?: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      onClick={onClick}
      className="text-ink hover:bg-canvas-soft flex w-full items-center gap-2.5 px-3 py-1.5 text-left"
    >
      <span className="text-muted">{icon}</span>
      <span className="flex-1">{label}</span>
      {hint && <span className="text-faint text-xs">{hint}</span>}
    </button>
  );
}

type ColumnSpec = { name: string; type: ColumnType; formula?: string };

const AGG_FNS: SheetAggregate["fn"][] = ["sum", "count", "avg", "min", "max"];
const PERIODS = ["day", "week", "month", "year"] as const;

/** A saved pivot as a table: one line per group, then the total. */
function PivotTable({ pivot, columns }: { pivot: SheetPivot; columns: Column[] }) {
  const { result } = pivot;
  const colOf = (a: SheetAggregate) =>
    a.fn === "count" ? undefined : columns.find((c) => c.name === a.column);
  const cell = (v: SheetCell, i: number) => (
    <td
      key={i}
      className={`border-hairline-soft tnum border-b px-3 py-1.5 text-right ${isError(v) ? "text-red-600" : ""}`}
    >
      {displayText(v, colOf(pivot.aggregates[i]))}
    </td>
  );
  return (
    <div className="min-h-0 flex-1 overflow-auto">
      <table className="min-w-full border-separate border-spacing-0 text-[13px]">
        <thead>
          <tr>
            {[result.group_by ?? pivot.group_by, "rows", ...result.aggregates].map((h, i) => (
              <th
                key={h + i}
                className={`border-hairline bg-canvas-soft text-ink sticky top-0 border-b px-3 py-1.5 font-semibold ${i ? "text-right" : "text-left"}`}
              >
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {result.groups.map((g) => (
            <tr key={g.key}>
              <td className="border-hairline-soft border-b px-3 py-1.5">{g.key}</td>
              <td className="border-hairline-soft tnum text-muted border-b px-3 py-1.5 text-right">
                {g.rows}
              </td>
              {g.values.map(cell)}
            </tr>
          ))}
          <tr className="font-semibold">
            <td className="border-hairline-soft border-b px-3 py-1.5">Total</td>
            <td className="border-hairline-soft tnum border-b px-3 py-1.5 text-right">
              {result.total.rows}
            </td>
            {result.total.values.map(cell)}
          </tr>
        </tbody>
      </table>
      {result.groups.length === 0 && (
        <p className="text-muted px-3 py-4 text-xs">No rows to group yet.</p>
      )}
    </div>
  );
}

/** A new pivot, or a change to one: what to group by and what to total. */
function PivotForm({
  columns,
  pivot,
  onSave,
  onDelete,
}: {
  columns: Column[];
  pivot?: SheetPivotDef;
  onSave: (def: SheetPivotDef) => void;
  onDelete?: () => void;
}) {
  const numeric = columns.filter((c) => c.type === "number" || c.type === "bool");
  const [name, setName] = useState(pivot?.name ?? "");
  const [groupBy, setGroupBy] = useState(pivot?.group_by ?? columns[0]?.name ?? "");
  const [period, setPeriod] = useState<SheetPivotDef["period"] | "">(pivot?.period ?? "");
  const [aggs, setAggs] = useState<SheetAggregate[]>(
    pivot?.aggregates ?? [numeric[0] ? { fn: "sum", column: numeric[0].name } : { fn: "count" }]
  );
  const isDate = columns.find((c) => c.name === groupBy)?.type === "date";
  const setAgg = (i: number, a: SheetAggregate) =>
    setAggs((xs) => xs.map((x, j) => (j === i ? a : x)));
  return (
    <form
      className="flex flex-col gap-2 px-3 py-2"
      onKeyDown={(e) => e.stopPropagation()}
      onSubmit={(e) => {
        e.preventDefault();
        if (!name.trim() || !groupBy || aggs.length === 0) return;
        onSave({
          name: name.trim(),
          group_by: groupBy,
          ...(isDate && period ? { period } : {}),
          aggregates: aggs.map((a) => (a.fn === "count" ? { fn: "count" } : a)),
        });
      }}
    >
      <div className="text-ink text-xs font-semibold">{pivot ? "Change pivot" : "New pivot"}</div>
      <input
        autoFocus
        value={name}
        onChange={(e) => setName(e.target.value)}
        placeholder="Name, e.g. Profit by product"
        maxLength={40}
        className={inputClass}
      />
      <label className="flex items-center gap-2">
        <span className="text-muted w-16 shrink-0 text-xs">Group by</span>
        <select value={groupBy} onChange={(e) => setGroupBy(e.target.value)} className={inputClass}>
          {columns.map((c) => (
            <option key={c.name} value={c.name}>
              {c.name}
            </option>
          ))}
        </select>
      </label>
      {isDate && (
        <label className="flex items-center gap-2">
          <span className="text-muted w-16 shrink-0 text-xs">Per</span>
          <select
            value={period ?? ""}
            onChange={(e) => setPeriod(e.target.value as SheetPivotDef["period"] | "")}
            className={inputClass}
          >
            <option value="">each date</option>
            {PERIODS.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </select>
        </label>
      )}
      <div className="text-muted text-xs">Totals</div>
      {aggs.map((a, i) => (
        <div key={i} className="flex items-center gap-1.5">
          <select
            value={a.fn}
            onChange={(e) => {
              const fn = e.target.value as SheetAggregate["fn"];
              setAgg(i, fn === "count" ? { fn } : { fn, column: a.column ?? numeric[0]?.name });
            }}
            className={`${inputClass} w-20`}
            aria-label="Total"
          >
            {AGG_FNS.map((f) => (
              <option key={f} value={f}>
                {f}
              </option>
            ))}
          </select>
          {a.fn === "count" ? (
            <span className="text-muted flex-1 text-xs">rows</span>
          ) : (
            <select
              value={a.column ?? ""}
              onChange={(e) => setAgg(i, { fn: a.fn, column: e.target.value })}
              className={inputClass}
              aria-label="Column"
            >
              {numeric.map((c) => (
                <option key={c.name} value={c.name}>
                  {c.name}
                </option>
              ))}
            </select>
          )}
          <button
            type="button"
            aria-label="Remove this total"
            disabled={aggs.length === 1}
            onClick={() => setAggs((xs) => xs.filter((_, j) => j !== i))}
            className="text-muted hover:text-ink disabled:opacity-30"
          >
            <Trash2 size={12} />
          </button>
        </div>
      ))}
      <button
        type="button"
        onClick={() =>
          setAggs((xs) => [...xs, numeric[0] ? { fn: "sum", column: numeric[0].name } : { fn: "count" }])
        }
        className="text-muted hover:text-ink flex items-center gap-1 self-start text-xs"
      >
        <Plus size={12} /> Add a total
      </button>
      <div className="flex items-center justify-end gap-2">
        {onDelete && (
          <button type="button" onClick={onDelete} className="mr-auto text-xs text-red-600">
            Delete pivot
          </button>
        )}
        <button
          type="submit"
          disabled={!name.trim()}
          className="bg-accent text-on-primary rounded-md px-2.5 py-1 text-xs disabled:opacity-40"
        >
          Save
        </button>
      </div>
    </form>
  );
}

const inputClass =
  "border-hairline w-full rounded-md border px-2 py-1 text-xs outline-none focus:border-accent";

/** A new column's name and type, or its formula, which makes it computed. */
function ColumnForm({
  title,
  onSubmit,
  onBack,
}: {
  title: string;
  onSubmit: (spec: ColumnSpec) => void;
  onBack?: () => void;
}) {
  const [name, setName] = useState("");
  // Unpicked, a column with a formula is a number and one without is text.
  const [picked, setType] = useState<ColumnType | null>(null);
  const [formula, setFormula] = useState("");
  const type = picked ?? (formula.trim() ? "number" : "text");
  return (
    <form
      className="flex flex-col gap-2 px-3 py-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (name.trim()) onSubmit({ name, type, formula });
      }}
    >
      <div className="text-ink text-xs font-semibold">{title}</div>
      <input
        autoFocus
        value={name}
        onChange={(e) => setName(e.target.value)}
        placeholder="Name, e.g. unit_price"
        className={inputClass}
      />
      <select
        value={type}
        onChange={(e) => setType(e.target.value as ColumnType)}
        className={inputClass}
        aria-label="Type"
      >
        {GRID_TYPES.map((t) => (
          <option key={t} value={t}>
            {t}
          </option>
        ))}
      </select>
      <input
        value={formula}
        onChange={(e) => setFormula(e.target.value)}
        placeholder="Formula (optional), e.g. =qty * price"
        className={`${inputClass} font-mono`}
      />
      <div className="flex justify-end gap-2">
        {onBack && (
          <button type="button" onClick={onBack} className="text-muted hover:text-ink text-xs">
            Back
          </button>
        )}
        <button
          type="submit"
          disabled={!name.trim()}
          className="bg-accent text-on-primary rounded-md px-2.5 py-1 text-xs disabled:opacity-40"
        >
          Add column
        </button>
      </div>
    </form>
  );
}

/** A button that opens a small form for a new summary: a name and its formula. */
function SummaryAdder({ onAdd }: { onAdd: (name: string, formula: string, done: () => void) => void }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [formula, setFormula] = useState("");
  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="text-muted hover:text-ink hover:bg-canvas-soft flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-xs"
      >
        <Plus size={12} /> Add
      </button>
    );
  }
  const close = () => {
    setOpen(false);
    setName("");
    setFormula("");
  };
  return (
    <form
      className="flex shrink-0 items-center gap-1.5"
      onSubmit={(e) => {
        e.preventDefault();
        onAdd(name, formula, close);
      }}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Escape") close();
      }}
    >
      <input
        autoFocus
        value={name}
        onChange={(e) => setName(e.target.value)}
        placeholder="total_profit"
        aria-label="Summary name"
        className="border-hairline w-28 rounded-md border px-1.5 py-0.5 text-xs outline-none focus:border-accent"
      />
      <span className="text-muted text-xs">=</span>
      <input
        value={formula}
        onChange={(e) => setFormula(e.target.value)}
        placeholder="SUM(profit) or 0.18"
        aria-label="Summary formula"
        className="border-hairline w-40 rounded-md border px-1.5 py-0.5 font-mono text-xs outline-none focus:border-accent"
      />
      <button
        type="submit"
        disabled={!name.trim() || !formula.trim()}
        className="bg-accent text-on-primary rounded-md px-2 py-0.5 text-xs disabled:opacity-40"
      >
        Save
      </button>
      <button type="button" onClick={close} className="text-muted hover:text-ink text-xs">
        Cancel
      </button>
    </form>
  );
}

/**
 * A column's menu: sort and filter it as Excel's filter does, and change the column
 * itself: rename, insert beside it, retype, format, edit its formula, delete.
 */
function ColumnMenu({
  column,
  values,
  hidden,
  onSort,
  onClearSort,
  onHidden,
  onRename,
  onInsert,
  onRetype,
  onFormat,
  onEditFormula,
  onDelete,
}: {
  column: Column;
  values: string[];
  hidden: string[];
  onSort: (dir: 1 | -1) => void;
  onClearSort?: () => void;
  onHidden: (out: string[]) => void;
  onRename: (to: string) => void;
  onInsert: (spec: ColumnSpec, side: "left" | "right") => void;
  onRetype: (type: ColumnType) => void;
  onFormat: (format: NumberFormat | null) => void;
  onEditFormula: () => void;
  onDelete: () => void;
}) {
  const [mode, setMode] = useState<"main" | "rename" | "left" | "right">("main");
  const [rename, setRename] = useState(column.name);
  const [currency, setCurrency] = useState(column.format?.currency ?? DEFAULT_CURRENCY);
  const [search, setSearch] = useState("");
  const distinct = useMemo(
    () =>
      [...new Set(values)].sort((a, b) =>
        a === "" ? 1 : b === "" ? -1 : a.localeCompare(b, undefined, { numeric: true })
      ),
    [values]
  );
  const shown = distinct
    .filter((v) => v.toLowerCase().includes(search.trim().toLowerCase()))
    .slice(0, 500);
  const numeric = column.type === "number" || column.type === "date";
  if (mode === "left" || mode === "right") {
    return (
      <ColumnForm
        title={`Insert a column ${mode === "left" ? "before" : "after"} ${column.name}`}
        onSubmit={(spec) => onInsert(spec, mode)}
        onBack={() => setMode("main")}
      />
    );
  }
  if (mode === "rename") {
    return (
      <form
        className="flex flex-col gap-2 px-3 py-2"
        onSubmit={(e) => {
          e.preventDefault();
          onRename(rename);
        }}
      >
        <div className="text-ink text-xs font-semibold">Rename {column.name}</div>
        <input
          autoFocus
          value={rename}
          onChange={(e) => setRename(e.target.value)}
          className={inputClass}
          aria-label="New name"
        />
        <div className="text-muted text-[11px]">Formulas that use it follow the new name.</div>
        <div className="flex justify-end gap-2">
          <button type="button" onClick={() => setMode("main")} className="text-muted hover:text-ink text-xs">
            Back
          </button>
          <button type="submit" className="bg-accent text-on-primary rounded-md px-2.5 py-1 text-xs">
            Rename
          </button>
        </div>
      </form>
    );
  }
  const computed = column.formula !== undefined;
  return (
    <>
      <div className="text-muted px-3 pt-1 pb-1.5 text-xs">
        {computed ? `= ${column.formula}` : `${column.type}${column.required ? ", required" : ""}`}
      </div>
      {computed && (
        <MenuItem icon={<SquareFunction size={14} />} label="Edit formula" onClick={onEditFormula} />
      )}
      <MenuItem icon={<Pencil size={14} />} label="Rename column" onClick={() => setMode("rename")} />
      <MenuItem
        icon={<ArrowLeftToLine size={14} />}
        label="Insert column left"
        onClick={() => setMode("left")}
      />
      <MenuItem
        icon={<ArrowRightToLine size={14} />}
        label="Insert column right"
        onClick={() => setMode("right")}
      />
      <MenuItem icon={<Trash2 size={14} />} label="Delete column" onClick={onDelete} />
      {!computed && column.type !== "choice" && (
        <label className="text-ink flex items-center gap-2.5 px-3 py-1.5">
          <span className="text-muted w-14 text-xs">Type</span>
          <select
            value={column.type}
            onChange={(e) => onRetype(e.target.value as ColumnType)}
            className={inputClass}
          >
            {GRID_TYPES.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </label>
      )}
      {column.type === "number" && (
        <div className="flex flex-col gap-1.5 px-3 py-1.5">
          <label className="flex items-center gap-2.5">
            <span className="text-muted w-14 shrink-0 text-xs">Format</span>
            <select
              value={formatChoices(currency).findIndex((f) => sameFormat(f.format, column.format))}
              onChange={(e) => onFormat(formatChoices(currency)[Number(e.target.value)].format)}
              className={inputClass}
            >
              {column.format && formatChoices(currency).every((f) => !sameFormat(f.format, column.format)) && (
                <option value={-1}>Custom</option>
              )}
              {formatChoices(currency).map((f, i) => (
                <option key={f.label} value={i}>
                  {f.label}
                </option>
              ))}
            </select>
          </label>
          <label className="flex items-center gap-2.5">
            <span className="text-muted w-14 shrink-0 text-xs">Currency</span>
            <input
              value={currency}
              maxLength={3}
              onChange={(e) => setCurrency(e.target.value.toUpperCase())}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === "Enter" && /^[A-Z]{3}$/.test(currency)) {
                  onFormat({ style: "currency", currency, ...(column.format?.decimals !== undefined ? { decimals: column.format.decimals } : {}) });
                }
              }}
              className={`${inputClass} uppercase`}
              aria-label="Currency code"
            />
          </label>
        </div>
      )}
      <div className="border-hairline-soft my-1 border-t" />
      <MenuItem
        icon={<ArrowUpAZ size={14} />}
        label={numeric ? "Sort smallest to largest" : "Sort A to Z"}
        onClick={() => onSort(1)}
      />
      <MenuItem
        icon={<ArrowDownZA size={14} />}
        label={numeric ? "Sort largest to smallest" : "Sort Z to A"}
        onClick={() => onSort(-1)}
      />
      {onClearSort && <MenuItem icon={<Eraser size={14} />} label="Clear sort" onClick={onClearSort} />}
      <div className="border-hairline-soft my-1 border-t" />
      <div className="px-3 py-1">
        <input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search values"
          className="border-hairline w-full rounded-md border px-2 py-1 text-xs outline-none focus:border-accent"
        />
      </div>
      <div className="max-h-48 overflow-auto px-1.5 py-1">
        <label className="hover:bg-canvas-soft flex items-center gap-2 rounded px-1.5 py-1">
          <input
            type="checkbox"
            className="accent-accent"
            checked={hidden.length === 0}
            onChange={() => onHidden(hidden.length === 0 ? distinct : [])}
          />
          <span className="font-medium">(Select all)</span>
        </label>
        {shown.map((v) => (
          <label key={v} className="hover:bg-canvas-soft flex items-center gap-2 rounded px-1.5 py-1">
            <input
              type="checkbox"
              className="accent-accent"
              checked={!hidden.includes(v)}
              onChange={() =>
                onHidden(hidden.includes(v) ? hidden.filter((h) => h !== v) : [...hidden, v])
              }
            />
            <span className="truncate">{v === "" ? "(Blanks)" : v}</span>
          </label>
        ))}
      </div>
      {hidden.length > 0 && (
        <MenuItem icon={<Funnel size={14} />} label="Clear filter" onClick={() => onHidden([])} />
      )}
    </>
  );
}
