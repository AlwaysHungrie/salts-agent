"""Run one project's pipeline: python /opt/salts/runner.py <project> <max_cells>.

The project's pipeline.py (in /workspace/<project>) may end with
    outputs = {"Tab name": Tab(DataFrame, about=..., formats=...) or DataFrame, ...}
Every sheet of every file in data/ is written as a data tab whatever the pipeline does, then
each output. Each tab is a JSON grid of values (header row first) in
/tmp/salts-out/<project>/, with a manifest, for the Worker to push to the project's Google
Sheet. Outputs go to /tmp, not /workspace, so they are never saved with the workspace.
"""

import json
import os
import runpy
import shutil
import sys
import warnings

sys.path.insert(0, "/opt/salts")
import pandas as pd  # noqa: E402

import salts  # noqa: E402

project, max_cells = sys.argv[1], int(sys.argv[2])
home = f"/workspace/{project}"
out = f"/tmp/salts-out/{project}"
os.chdir(home)
sys.path.insert(0, home)

# Each warning once: one raised per row of a loop would bury the error that matters.
warnings.simplefilter("once")
ns = runpy.run_path("pipeline.py", run_name="__main__")
outputs = ns.get("outputs", {})
if not isinstance(outputs, dict):
    sys.exit('pipeline.py must end with outputs = {"Tab name": Tab(DataFrame, ...), ...}.')

tabs = []  # (title, frame, kind, about, formats, source)
for title, (df, src, sheet) in salts.data_tabs().items():
    named = f", sheet {sheet}" if sheet != os.path.splitext(src)[0] else ""
    tabs.append((title, df, "data", f"Raw data from {src}{named}, as uploaded.", {}, {"file": src, "sheet": sheet}))

for title, value in outputs.items():
    tab = value if isinstance(value, salts.Tab) else None
    if tab is None:
        try:
            tab = salts.Tab(value)
        except TypeError:
            sys.exit(f"outputs[{title!r}] is a {type(value).__name__}, not a pandas DataFrame or Tab.")
    name = str(title).strip()[:100]
    if not name:
        sys.exit("Every output needs a tab name.")
    # Only a real clash is refused: the About tab, or the data tab of an uploaded file.
    if name == "About" or any(name == t[0] for t in tabs):
        sys.exit(f"{name!r} is already a tab (the About tab or an uploaded file's data tab); name the output something else.")
    df = tab.df
    # An index that only numbers the rows (as after sorting or filtering) is no data; a named
    # one, or one of labels, is: a pivot's rows.
    numbering = all(n is None for n in df.index.names) and pd.api.types.is_integer_dtype(df.index)
    tabs.append((name, df.reset_index(drop=numbering), "output", tab.about, tab.formats, None))

if not tabs:
    sys.exit("This project has no data files and pipeline.py has no outputs: add a file first.")
cells = sum((len(df) + 1) * max(1, len(df.columns)) for _, df, *_ in tabs)
if cells > max_cells:
    sys.exit(f"The tabs come to {cells:,} cells, past this deployment's {max_cells:,}. Output fewer rows, such as a summary.")


def inferred(df, col):
    """A column's format when the pipeline named none: dates as dates, fractions to 2 places."""
    if pd.api.types.is_datetime64_any_dtype(df[col]):
        return "date"
    vals = df[col].tolist()
    nums = [v for v in vals if isinstance(v, (int, float)) and not isinstance(v, bool) and v == v]
    if nums and len(nums) == len([v for v in vals if v not in (None, "")]):
        if any(isinstance(v, float) and not float(v).is_integer() for v in nums):
            return "number"
    return None


shutil.rmtree(out, ignore_errors=True)
os.makedirs(out)
manifest = []
for i, (title, df, kind, about, formats, source) in enumerate(tabs):
    grid = salts.grid(df)
    header = grid[0]
    fmt = [formats.get(c, formats.get(orig)) or inferred(df, orig) for c, orig in zip(header, df.columns)]
    with open(f"{out}/{i}.json", "w") as f:
        json.dump(grid, f, default=str, separators=(",", ":"))
    manifest.append({
        "title": title,
        "file": f"{i}.json",
        "rows": len(grid),
        "cols": len(header),
        "kind": kind,
        "about": about,
        "formats": fmt,
        "source": source,
    })
with open(f"{out}/manifest.json", "w") as f:
    json.dump(manifest, f)
print(json.dumps({"tabs": [{"title": m["title"], "rows": m["rows"] - 1, "cols": m["cols"]} for m in manifest]}))
