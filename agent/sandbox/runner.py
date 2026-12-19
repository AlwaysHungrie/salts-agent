"""Run one project's pipeline: python /opt/salts/runner.py <project> <max_cells>.

The project's pipeline.py (in /workspace/<project>) ends with
    outputs = {"Tab name": DataFrame, ...}
Each output is written as a JSON grid (header row first) to /tmp/salts-out/<project>/,
with a manifest, for the Worker to push to the project's Google Sheet. Outputs go to
/tmp, not /workspace, so they are never saved with the workspace.
"""

import json
import os
import runpy
import shutil
import sys

import pandas as pd

project, max_cells = sys.argv[1], int(sys.argv[2])
home = f"/workspace/{project}"
out = f"/tmp/salts-out/{project}"
os.chdir(home)
sys.path.insert(0, home)

ns = runpy.run_path("pipeline.py", run_name="__main__")
outputs = ns.get("outputs")
if not isinstance(outputs, dict) or not outputs:
    sys.exit("pipeline.py must end with outputs = {\"Tab name\": DataFrame, ...}, at least one.")

frames = {}
for title, value in outputs.items():
    if isinstance(value, pd.Series):
        value = value.to_frame()
    if not isinstance(value, pd.DataFrame):
        sys.exit(f"outputs[{title!r}] is a {type(value).__name__}, not a pandas DataFrame.")
    name = str(title).strip()[:100]
    if not name:
        sys.exit("Every output needs a tab name.")
    frames[name] = value

cells = sum((len(df) + 1) * max(1, len(df.columns)) for df in frames.values())
if cells > max_cells:
    sys.exit(f"The outputs come to {cells:,} cells, past this deployment's {max_cells:,}. Output fewer rows, such as a summary.")

shutil.rmtree(out, ignore_errors=True)
os.makedirs(out)
manifest = []
for i, (title, df) in enumerate(frames.items()):
    # An index that only numbers the rows (as after sorting or filtering) is no data; a named
    # one, or one of labels, is: a pivot's rows.
    numbering = all(n is None for n in df.index.names) and pd.api.types.is_integer_dtype(df.index)
    df = df.reset_index(drop=numbering)
    for col in df.columns:
        if pd.api.types.is_datetime64_any_dtype(df[col]):
            df[col] = df[col].dt.strftime("%Y-%m-%d %H:%M:%S").str.replace(" 00:00:00", "", regex=False)
    df = df.astype(object).where(df.notna(), None)
    grid = [[str(c) for c in df.columns]] + df.values.tolist()
    with open(f"{out}/{i}.json", "w") as f:
        json.dump(grid, f, default=str, separators=(",", ":"))
    manifest.append({"title": title, "file": f"{i}.json", "rows": len(grid), "cols": len(grid[0])})
with open(f"{out}/manifest.json", "w") as f:
    json.dump(manifest, f)
print(json.dumps({"tabs": [{"title": m["title"], "rows": m["rows"] - 1, "cols": m["cols"]} for m in manifest]}))
