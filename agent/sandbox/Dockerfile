# The Analyst Sandbox: one container per agent, started on demand (src/sandbox).
# `sandbox-shim` comes from the SDK's donor image; keep its tag equal to the installed
# @cloudflare/sandbox version, or Files and DirectoryBackup stop talking to it.
FROM docker.io/cloudflare/sandbox:1.0.3 AS sandbox-tools

FROM python:3.12-slim
COPY --from=sandbox-tools /usr/local/bin/sandbox-shim /usr/local/bin/sandbox-shim
# Exact versions: a rebuild must not change what pipelines run on. pandas stays on 2.x, the
# version models write for (pandas 3 warns on much of that code); upgrade on purpose.
RUN pip install --no-cache-dir \
      "pandas==2.3.3" "numpy==2.5.5" "openpyxl==3.1.5" "xlrd==2.0.2" \
      "gspread==6.2.1" "gspread-dataframe==4.0.0" "google-auth==2.63.7"
COPY runner.py salts.py /opt/salts/
# No /workspace here: the sandbox makes it at start. A restore swaps a directory into its
# place by rename, and overlayfs refuses to rename one from an image layer (EXDEV).
CMD ["sleep", "infinity"]
