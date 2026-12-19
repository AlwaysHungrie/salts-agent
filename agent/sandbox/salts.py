"""Helpers for a project's pipeline.py: sheets that show their working.

Every sheet of every file in data/ becomes a data tab, "<name> (data)", written as it was
uploaded. Summaries over a data tab are Google Sheets formulas (SUMIFS and friends) that
point at it, so anyone can click a number and trace it; each formula also carries the
answer pandas computed, and the Worker checks Google's answer against it after a run.

    from salts import raw, summary, derive, Tab

    orders = raw("superstore.xlsx", "Orders")
    by_region = summary(orders, by="Region", values={
        "Sales": ("Sales", "sum"),
        "Orders": ("Order ID", "nunique"),
    }, total=True)
    by_region = derive(by_region, "Sales per Order", "{Sales} / {Orders}")
    outputs = {"Region Summary": Tab(by_region, about="Sales and orders per region",
                                     formats={"Sales": "currency", "Sales per Order": "currency"})}
"""

import functools
import re
from pathlib import Path

import pandas as pd

FORMATS = ("currency", "percent", "integer", "number", "date", "text")
DATA_SUFFIX = " (data)"

# Data tabs by title: their frame as written, and where it came from.
_DATA: dict = {}


@functools.total_ordering
class Formula:
    """A cell holding a formula and the value pandas expects it to show.

    The text may use {@Column} for this row's cell in Column, {^} for this column's header
    cell, and {above} for the cells above in this column: they are filled in once the
    table's final rows and columns are known, so sorting a table keeps its formulas right.
    A total's row always goes last, under the rows it adds up.
    """

    def __init__(self, text, expect=None, total=False):
        self.text = text
        self.expect = _plain(expect)
        self.total = total

    def _key(self):
        e = self.expect
        return (0, e) if isinstance(e, (int, float)) else (1, str(e))

    def __eq__(self, other):
        return isinstance(other, Formula) and self._key() == other._key()

    def __lt__(self, other):
        return self._key() < (other._key() if isinstance(other, Formula) else (0, other))

    def __hash__(self):
        return hash(self._key())

    def __repr__(self):
        return f"{self.expect!r}"


class Tab:
    """An output tab: its table, one line on what it shows, and column formats."""

    def __init__(self, df, about="", formats=None):
        if isinstance(df, pd.Series):
            df = df.to_frame()
        if not isinstance(df, pd.DataFrame):
            raise TypeError(f"Tab takes a pandas DataFrame, not a {type(df).__name__}.")
        formats = dict(formats or {})
        for col, kind in formats.items():
            if kind not in FORMATS:
                raise ValueError(f"Format {kind!r} for {col!r} is not one of {', '.join(FORMATS)}.")
        self.df, self.about, self.formats = df, str(about), formats


def _plain(v):
    """A value as JSON can hold it: numpy scalars to Python ones, missing to None."""
    if v is None or (not isinstance(v, (str, bytes, list, dict, tuple)) and pd.isna(v)):
        return None
    if hasattr(v, "item"):
        v = v.item()
    if isinstance(v, float) and v != v:
        return None
    if isinstance(v, pd.Timestamp):
        return v.strftime("%Y-%m-%d %H:%M:%S").replace(" 00:00:00", "")
    return v


def load_file(path):
    """Every table in one data file, by sheet name (the file's stem for a CSV)."""
    path = Path(path)
    suffix = path.suffix.lower()
    if suffix in (".csv", ".tsv"):
        return {path.stem: pd.read_csv(path, sep="\t" if suffix == ".tsv" else ",")}
    if suffix in (".xlsx", ".xlsm", ".xls"):
        sheets = pd.read_excel(path, sheet_name=None)
        if len(sheets) == 1:
            return {path.stem: next(iter(sheets.values()))}
        return dict(sheets)
    return {}


def data_tabs():
    """Every data file's tables as data tabs: title -> (frame, source file, sheet)."""
    tabs = {}
    for path in sorted(Path("data").glob("*")):
        for sheet, df in load_file(path).items():
            title = f"{str(sheet).strip()[:90]}{DATA_SUFFIX}"
            if title in tabs:
                title = f"{path.stem[:40]} {str(sheet).strip()[:40]}{DATA_SUFFIX}"
            tabs[title] = (df, path.name, str(sheet))
    return tabs


def _register_files():
    if not any(src for _, src, _ in _DATA.values()):
        for title, entry in data_tabs().items():
            _DATA.setdefault(title, entry)


def raw(file, sheet=None):
    """A data file's table exactly as its data tab shows it, ready for summary()."""
    _register_files()
    for title, (df, src, name) in _DATA.items():
        if src == file and (sheet is None or name == sheet):
            out = df.copy()
            out.attrs["salts_tab"] = title
            return out
    found = ", ".join(f"{src} / {name}" for _, src, name in _DATA.values() if src) or "none"
    raise KeyError(f"No sheet {sheet!r} in data/{file}. Data files and sheets: {found}.")


def data(title, df):
    """Add a data tab of your own (cleaned or joined data) for formulas to point at."""
    _register_files()
    title = f"{str(title).strip()[:90]}{DATA_SUFFIX}"
    if title in _DATA and _DATA[title][1]:
        raise ValueError(f"{title} is already the data tab of an uploaded file.")
    frame = df.reset_index(drop=True).copy()
    _DATA[title] = (frame, "", "")
    out = frame.copy()
    out.attrs["salts_tab"] = title
    return out


def _letter(i):
    s = ""
    i += 1
    while i:
        i, r = divmod(i - 1, 26)
        s = chr(65 + r) + s
    return s


def _quote(title):
    return "'" + title.replace("'", "''") + "'"


def _source(df):
    title = df.attrs.get("salts_tab")
    if title not in _DATA:
        raise ValueError("summary() works on a table from raw() or data(), whose data tab formulas can point at.")
    return title, _DATA[title][0]


def _range(title, frame, column):
    if column not in frame.columns:
        cols = ", ".join(map(str, frame.columns))
        raise KeyError(
            f"{column!r} is not a column of the {title} tab, so no formula can point at it. "
            f"Its columns: {cols}. For a computed column, add it to a table and pass that to data()."
        )
    c = _letter(list(frame.columns).index(column))
    return f"{_quote(title)}!${c}$2:${c}${len(frame) + 1}"


AGGS = {
    "sum": ("SUMIFS", "SUM", "sum"),
    "count": ("COUNTIFS", "COUNTA", "count"),
    "mean": ("AVERAGEIFS", "AVERAGE", "mean"),
    "min": ("MINIFS", "MIN", "min"),
    "max": ("MAXIFS", "MAX", "max"),
    "nunique": ("COUNTUNIQUEIFS", "COUNTUNIQUE", "nunique"),
}


def _cell(fn, rng, criteria, expect):
    if fn == "COUNTIFS":
        # COUNTIFS counts rows meeting every criterion; it has no value range.
        parts = [p for pair in criteria for p in pair]
        text = f"=COUNTIFS({', '.join(parts)})"
    else:
        parts = [rng] + [p for pair in criteria for p in pair]
        text = f"={fn}({', '.join(parts)})"
    if fn == "AVERAGEIFS":
        text = f"=IFERROR({text[1:]}, \"\")"
        if expect is None:
            expect = ""
    return Formula(text, 0 if expect is None and fn != "AVERAGEIFS" else expect)


def summary(df, by, values=None, columns=None, total=False):
    """A table of formulas over a data tab, grouped by `by` (one column or a list).

    values: {"Output column": ("data column", "sum"|"count"|"mean"|"min"|"max"|"nunique")}.
    columns: a data column to spread across, as a pivot; then give exactly one value.
    total: add a Total row (and, in a pivot, a Total column).
    """
    title, frame = _source(df)
    keys = [by] if isinstance(by, str) else list(by)
    values = dict(values or {})
    if not values:
        raise ValueError("summary() needs values, such as {'Sales': ('Sales', 'sum')}.")
    for name, spec in values.items():
        if not (isinstance(spec, tuple) and len(spec) == 2 and spec[1] in AGGS):
            raise ValueError(f"values[{name!r}] must be (column, one of {', '.join(AGGS)}).")
    key_ranges = [_range(title, frame, k) for k in keys]
    groups = frame.groupby(keys, dropna=True)

    if columns is not None:
        if len(values) != 1:
            raise ValueError("A pivot (columns=...) takes exactly one value.")
        (_, (col, agg)), = values.items()
        fn, total_fn, pd_agg = AGGS[agg]
        if total and agg not in ("sum", "count"):
            raise ValueError("A pivot's totals only add up sum or count.")
        rng = _range(title, frame, col)
        col_range = _range(title, frame, columns)
        grouped = frame.groupby(keys + [columns])[col]
        expected = grouped.size() if agg == "count" else grouped.agg(pd_agg)
        heads = sorted(frame[columns].dropna().unique(), key=lambda v: (str(type(v)), v))
        rows = []
        for key in groups.groups.keys():
            key = key if isinstance(key, tuple) else (key,)
            row = {k: _plain(v) for k, v in zip(keys, key)}
            for h in heads:
                crit = [(r, f"{{@{k}}}") for r, k in zip(key_ranges, keys)] + [(col_range, "{^}")]
                row[_plain(h)] = _cell(fn, rng, crit, expected.get(key + (h,)))
            if total:
                row["Total"] = Formula(
                    "=SUM(" + ", ".join(f"{{@{_plain(h)}}}" for h in heads) + ")",
                    sum((row[_plain(h)].expect or 0) for h in heads),
                )
            rows.append(row)
        out = pd.DataFrame(rows)
        if total:
            last = {k: "" for k in keys}
            last[keys[0]] = "Total"
            for h in [_plain(h) for h in heads] + ["Total"]:
                last[h] = Formula("=SUM({above})", sum((r[h].expect or 0) for r in rows), total=True)
            out = pd.concat([out, pd.DataFrame([last])], ignore_index=True)
        return out

    rows = []
    for key, part in groups:
        key = key if isinstance(key, tuple) else (key,)
        row = {k: _plain(v) for k, v in zip(keys, key)}
        crit = [(r, f"{{@{k}}}") for r, k in zip(key_ranges, keys)]
        for name, (col, agg) in values.items():
            fn, _, pd_agg = AGGS[agg]
            # COUNTIFS counts the rows in the group, whatever the column holds.
            expect = len(part) if agg == "count" else part[col].agg(pd_agg)
            row[name] = _cell(fn, _range(title, frame, col), crit, expect)
        rows.append(row)
    out = pd.DataFrame(rows)
    if total:
        last = {k: "" for k in keys}
        last[keys[0]] = "Total"
        for name, (col, agg) in values.items():
            fn, total_fn, pd_agg = AGGS[agg]
            if agg in ("sum", "count"):
                last[name] = Formula("=SUM({above})", sum((r[name].expect or 0) for r in rows), total=True)
            else:
                last[name] = Formula(
                    f"={total_fn}({_range(title, frame, col)})", _plain(frame[col].agg(pd_agg)), total=True
                )
        out = pd.concat([out, pd.DataFrame([last])], ignore_index=True)
    return out


_TEMPLATE = re.compile(r"\{([^{}]+)\}")


def derive(df, name, template):
    """Add a column of per-row formulas: template like "{Profit} / {Sales}"; arithmetic only."""
    if re.sub(_TEMPLATE, "", template).strip(" +-*/().0123456789") != "":
        raise ValueError("A derived column's template may hold only {Column}, numbers and + - * / ( ).")
    names = _TEMPLATE.findall(template)
    for n in names:
        if n not in df.columns:
            raise KeyError(f"No column {n!r} in this table. Its columns: {', '.join(map(str, df.columns))}.")
    out = df.copy()
    cells = []
    for _, row in out.iterrows():
        vals = {}
        total = any(isinstance(v, Formula) and v.total for v in row.tolist())
        for n in names:
            v = row[n]
            v = v.expect if isinstance(v, Formula) else _plain(v)
            vals[n] = v
        try:
            expr = _TEMPLATE.sub(lambda m: repr(float(vals[m.group(1)])), template)
            expect = eval(expr, {"__builtins__": {}}, {})  # numbers and operators only, checked above
        except (TypeError, ValueError, ZeroDivisionError):
            expect = ""
        text = "=IFERROR(" + _TEMPLATE.sub(lambda m: f"{{@{m.group(1)}}}", template) + ', "")'
        cells.append(Formula(text, expect, total))
    out[name] = cells
    return out


def resolve(df):
    """The table as a grid: header row first, formulas with their tokens filled in."""
    cols = [str(c) for c in df.columns]
    letters = {c: _letter(i) for i, c in enumerate(cols)}
    grid = [cols]
    values = df.astype(object).values.tolist()
    is_total = [any(isinstance(v, Formula) and v.total for v in row) for row in values]
    order = [i for i, t in enumerate(is_total) if not t] + [i for i, t in enumerate(is_total) if t]
    body_end = 1 + is_total.count(False)  # last row of the rows totals add up
    for r, row in enumerate((values[i] for i in order), start=2):
        out = []
        for i, c in enumerate(cols):
            v = row[i]
            if isinstance(v, Formula):
                def token(m, i=i, r=r):
                    t = m.group(1)
                    if t == "^":
                        return f"{_letter(i)}$1"
                    if t == "above":
                        return f"{_letter(i)}2:{_letter(i)}{max(body_end, 2)}"
                    if t.startswith("@"):
                        if t[1:] not in letters:
                            raise KeyError(f"A formula points at column {t[1:]!r}, which is no longer in the table.")
                        return f"${letters[t[1:]]}{r}"
                    return m.group(0)
                out.append({"f": _TEMPLATE.sub(token, v.text), "e": v.expect})
            else:
                out.append(_plain(v))
        grid.append(out)
    return grid
