"""Helpers for a project's pipeline.py.

Every sheet of every file in data/ becomes a data tab, "<name> (data)", written as it was
uploaded. The pipeline's own tables are computed in pandas and written as values:

    from salts import raw, Tab

    orders = raw("superstore.xlsx", "Orders")
    by_region = orders.groupby("Region", as_index=False)[["Sales", "Profit"]].sum()
    by_region["Margin"] = by_region["Profit"] / by_region["Sales"]
    outputs = {"Region Summary": Tab(by_region, about="Sales and profit per region",
                                     steps=["Take every order in Orders (data).",
                                            "Add up Sales and Profit for each Region."],
                                     notes={"Margin": "Profit divided by Sales."},
                                     formats={"Sales": "currency:USD"})}
    top = by_region.sort_values("Sales").iloc[-1]
    findings = [f"{top['Region']} sells the most: {top['Sales']:,.0f} (Region Summary)."]

The About tab lists the findings first, then each tab with its steps; notes go on the
column headers.

Every column is formatted from its name and values (see infer_format): years and ids
plain, shares and rates as percentages, money as currency, dates as dates. formats= only
corrects a guess, or names the currency ("currency:INR") when the data's is known.
"""

import re
from pathlib import Path

import pandas as pd

FORMATS = ("currency", "percent", "integer", "plain", "number", "date", "text")
CURRENCY = re.compile(r"^currency:[A-Z]{3}$")
DATA_SUFFIX = " (data)"


def texts(value, what):
    """A list of plain-text lines, or a ValueError saying what was wrong."""
    if value is None:
        return []
    if not isinstance(value, (list, tuple)) or not all(isinstance(v, str) for v in value):
        raise ValueError(f"{what} must be a list of strings.")
    return [v.strip() for v in value if v.strip()]


class Tab:
    """An output tab: its table, what it shows, how it is worked out, and column formats.

    steps: numbered plain-word steps from the data to this table, shown in the About tab.
    notes: per column, how it is worked out, shown as a note on its header cell.
    """

    def __init__(self, df, about="", formats=None, steps=None, notes=None):
        if isinstance(df, pd.Series):
            df = df.to_frame()
        if not isinstance(df, pd.DataFrame):
            raise TypeError(f"Tab takes a pandas DataFrame, not a {type(df).__name__}.")
        formats = dict(formats or {})
        for col, kind in formats.items():
            if kind not in FORMATS and not (isinstance(kind, str) and CURRENCY.match(kind)):
                raise ValueError(
                    f"Format {kind!r} for {col!r} is not one of {', '.join(FORMATS)} or currency:<ISO code> such as currency:USD."
                )
        notes = dict(notes or {})
        for col, note in notes.items():
            if not isinstance(note, str):
                raise ValueError(f"The note for {col!r} must be a string.")
        self.df, self.about, self.formats = df, str(about), formats
        self.steps = texts(steps, "steps")
        self.notes = {c: n.strip() for c, n in notes.items() if n.strip()}


def plain(v):
    """A value as JSON can hold it: numpy scalars to Python ones, missing to None."""
    if v is None or (not isinstance(v, (str, bytes, list, dict, tuple)) and pd.isna(v)):
        return None
    if hasattr(v, "item"):
        v = v.item()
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


def raw(file, sheet=None):
    """A data file's table exactly as its data tab shows it."""
    tabs = data_tabs()
    for df, src, name in tabs.values():
        if src == file and (sheet is None or name == sheet):
            return df.copy()
    found = ", ".join(f"{src} / {name}" for _, src, name in tabs.values()) or "none"
    raise KeyError(f"No sheet {sheet!r} in data/{file}. Data files and sheets: {found}.")


def grid(df):
    """The table as a grid of plain values, header row first."""
    rows = df.astype(object).values.tolist()
    return [[str(c) for c in df.columns]] + [[plain(v) for v in row] for row in rows]


def _words(name):
    """A column name as lowercase words: "Returned_Orders%" -> ["returned", "orders", "%"]."""
    name = re.sub(r"([a-z])([A-Z])", r"\1 \2", str(name))
    return re.findall(r"[a-z]+|%|#", name.lower())


# Column-name words that say what a number is. Checked in this order, first hit wins.
PLAIN_WORDS = {"year", "yr", "fy", "id", "ids", "code", "codes", "zip", "zipcode", "postal", "postcode", "pin", "pincode", "phone", "mobile", "sku", "isbn", "ean", "upc", "row", "no", "num", "ref", "reference"}
COUNT_WORDS = {"count", "counts", "orders", "qty", "quantity", "units", "items", "customers", "users", "visits", "sessions", "clicks", "views", "days", "months", "weeks", "hours", "people", "employees", "rows", "lines", "transactions"}
PERCENT_WORDS = {"%", "pct", "percent", "percentage", "share", "rate", "rates", "margin", "ratio", "growth", "change", "vs", "yoy", "mom", "qoq", "conversion", "discount", "fraction", "proportion", "mix", "penetration"}
CURRENCY_WORDS = {"sales", "revenue", "revenues", "profit", "profits", "price", "prices", "cost", "costs", "amount", "amounts", "spend", "spent", "fee", "fees", "income", "expense", "expenses", "salary", "salaries", "budget", "gmv", "aov", "arpu", "mrr", "arr", "cash", "payment", "payments", "paid", "invoice", "refund", "refunds", "gross", "net", "loss", "losses", "earnings", "wage", "wages", "turnover", "value", "balance", "credit", "debit", "tax", "usd", "inr", "eur", "gbp", "dollars", "rupees", "euros", "pounds"}


def infer_format(series, name):
    """A column's format from its name and values, or None when it is not numbers.

    Dates by dtype. Then by the words of the name: counts as integers, years and identifiers
    plain (no thousands separator), shares and rates as percentages when the values are
    fractions (all within -10..10), money as currency. Otherwise integers as integers and
    other numbers to 2 decimal places.
    """
    if pd.api.types.is_datetime64_any_dtype(series):
        return "date"
    if pd.api.types.is_bool_dtype(series):
        return None
    vals = [v for v in series.tolist() if v is not None and v == v and v != ""]
    nums = [v for v in vals if isinstance(v, (int, float)) and not isinstance(v, bool)]
    if not nums or len(nums) != len(vals):
        return None
    words = _words(name)
    tokens = set(words)
    integers = all(float(v).is_integer() for v in nums)
    if words and words[-1] in COUNT_WORDS and integers:
        return "integer"
    if tokens & PLAIN_WORDS and integers:
        return "plain"
    if tokens & PERCENT_WORDS:
        return "percent" if all(abs(v) <= 10 for v in nums) else "number"
    if tokens & CURRENCY_WORDS:
        return "currency"
    if integers:
        return "integer"
    return "number"


def column_format(asked, series, name):
    """The format a column is written with: what the pipeline asked, else the inference.

    One exception: "integer" asked for a column the name says is a year or an id becomes
    "plain", since a thousands separator in 2,024 or order 10,432 is never meant.
    """
    guess = infer_format(series, name)
    if asked == "integer" and guess == "plain":
        return "plain"
    return asked or guess


CHART_KINDS = ("line", "column", "bar", "pie", "area", "scatter")


class KPI:
    """One number on the Dashboard: its label, value, and the change against the period before.

    change is a fraction (0.21 for +21%) or None. format is one of FORMATS or currency:<code>;
    when None it is inferred from the label and value, as a column's would be.
    """

    def __init__(self, label, value, change=None, format=None):
        if not isinstance(label, str) or not label.strip():
            raise ValueError("A KPI needs a label.")
        value = plain(value)
        if not isinstance(value, (int, float, str)) or isinstance(value, bool):
            raise ValueError(f"KPI {label!r}: the value must be a number or text, not {type(value).__name__}.")
        change = plain(change)
        if change is not None and (not isinstance(change, (int, float)) or isinstance(change, bool)):
            raise ValueError(f"KPI {label!r}: change must be a number (a fraction such as 0.21) or None.")
        if format is not None and format not in FORMATS and not (isinstance(format, str) and CURRENCY.match(format)):
            raise ValueError(f"KPI {label!r}: format {format!r} is not one of {', '.join(FORMATS)} or currency:<ISO code>.")
        if format is None and isinstance(value, (int, float)):
            format = infer_format(pd.Series([value]), label)
        self.label, self.value, self.change, self.format = label.strip(), value, change, format

    def item(self):
        return {"type": "kpi", "label": self.label, "value": self.value, "change": self.change, "format": self.format}


class Chart:
    """One native Sheets chart on the Dashboard, drawn from an output tab's columns.

    kind: line, column, bar, pie, area or scatter. tab: an output's name. x: the column of
    labels (or the x axis); y: one column name, or a list for several series (pie takes one).
    """

    def __init__(self, kind, tab, x, y, title=None):
        if kind not in CHART_KINDS:
            raise ValueError(f"Chart kind {kind!r} is not one of {', '.join(CHART_KINDS)}.")
        if not isinstance(tab, str) or not tab.strip():
            raise ValueError("A Chart needs the name of the output tab it draws from.")
        ys = [y] if isinstance(y, str) else list(y or [])
        if not isinstance(x, str) or not ys or not all(isinstance(c, str) for c in ys):
            raise ValueError(f"Chart on {tab!r}: x must be a column name and y a column name or a list of them.")
        if kind == "pie" and len(ys) != 1:
            raise ValueError(f"Chart on {tab!r}: a pie chart takes one y column.")
        self.kind, self.tab, self.x, self.y = kind, tab.strip(), x, ys
        self.title = str(title).strip() if title else f"{', '.join(ys)} by {x}"

    def item(self):
        return {"type": "chart", "kind": self.kind, "tab": self.tab, "x": self.x, "y": self.y, "title": self.title}


def dashboard_items(value, columns, max_widgets):
    """The dashboard as JSON can hold it, checked against the output tabs' columns.

    value: the pipeline's `dashboard` (a list of KPI and Chart, or None). columns: each
    output tab's header, by tab name. Raises ValueError saying what is wrong.
    """
    if value is None:
        return []
    if not isinstance(value, (list, tuple)):
        raise ValueError("dashboard must be a list of KPI(...) and Chart(...).")
    if len(value) > max_widgets:
        raise ValueError(f"dashboard has {len(value)} widgets; this deployment allows {max_widgets}.")
    items = []
    for w in value:
        if isinstance(w, Chart):
            if w.tab not in columns:
                raise ValueError(f"Chart {w.title!r} draws from {w.tab!r}, which is not an output tab. Outputs: {', '.join(columns) or 'none'}.")
            missing = [c for c in [w.x, *w.y] if c not in columns[w.tab]]
            if missing:
                raise ValueError(f"Chart {w.title!r}: {', '.join(map(repr, missing))} not in {w.tab!r}, whose columns are {', '.join(columns[w.tab])}.")
            items.append(w.item())
        elif isinstance(w, KPI):
            items.append(w.item())
        else:
            raise ValueError(f"dashboard holds a {type(w).__name__}; only KPI(...) and Chart(...) belong there.")
    return items
