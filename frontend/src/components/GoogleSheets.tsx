"use client";

import { useEffect, useState } from "react";

type Connection = {
  connected: boolean;
  email: string;
  last_error: string;
  connected_at: number;
};

type Sandbox = {
  state: "running" | "sleeping";
  used_minutes: number;
  quota_minutes: number;
  resets_at: string;
};

type Status = { connection: Connection; available: boolean; sandbox: Sandbox };

const actionButton =
  "bg-canvas border-hairline text-ink hover:bg-canvas-soft shrink-0 rounded-xl border px-2 py-1 text-[13px] font-semibold transition disabled:opacity-40";

/** The result Google's redirect left in the query string, read once on load. */
function returned(): { connected: string | null; failed: string | null } {
  if (typeof window === "undefined") return { connected: null, failed: null };
  const params = new URLSearchParams(window.location.search);
  return {
    connected: params.get("gsheets_connected"),
    failed: params.get("gsheets_error"),
  };
}

/** Minutes as "7h 42m", "10h" or "45m". */
export function hoursAndMinutes(minutes: number): string {
  const total = Math.max(0, Math.floor(minutes));
  const h = Math.floor(total / 60);
  const m = total % 60;
  if (!h) return `${m}m`;
  return m ? `${h}h ${m}m` : `${h}h`;
}

/**
 * The Google Sheets capability: the user's own Google account (sheets land in their
 * Drive), then the agent's Analyst Sandbox and how much of the account's monthly
 * sandbox time is left. Tokens stay in the Worker; the browser only learns which
 * account is connected.
 */
export function GoogleSheets({ agentId }: { agentId: string }) {
  const base = `/api/agents/${encodeURIComponent(agentId)}/google-sheets`;
  const [status, setStatus] = useState<Status | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(() => returned().failed);

  useEffect(() => {
    let live = true;
    void (async () => {
      const res = await fetch(base).catch(() => null);
      const body = (await res?.json().catch(() => null)) as
        (Status & { error?: string }) | null;
      if (!live) return;
      if (!res?.ok || !body) {
        setError(
          body?.error ??
            "Couldn't load the connection. Refresh the page to try again.",
        );
        return;
      }
      setStatus(body);
    })();
    return () => {
      live = false;
    };
  }, [base]);

  // Tidy the URL once the result has been read, so a refresh does not replay it.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (!params.has("gsheets_connected") && !params.has("gsheets_error"))
      return;
    params.delete("gsheets_connected");
    params.delete("gsheets_error");
    const query = params.toString();
    window.history.replaceState(
      null,
      "",
      `${window.location.pathname}${query ? `?${query}` : ""}`,
    );
  }, []);

  const act = async (action: "connect" | "disconnect") => {
    setBusy(true);
    const res = await fetch(`${base}/${action}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(
        action === "connect" ? { return_to: window.location.href } : {},
      ),
    }).catch(() => null);
    const body = (await res?.json().catch(() => null)) as {
      authorize_url?: string;
      connection?: Connection;
      error?: string;
    } | null;
    if (!res?.ok || !body) {
      setBusy(false);
      setError(body?.error ?? "The agent isn't responding. Try again.");
      return;
    }
    setError(null);
    if (body.authorize_url) {
      window.location.href = body.authorize_url;
      return;
    }
    setBusy(false);
    if (body.connection && status)
      setStatus({ ...status, connection: body.connection });
  };

  if (!status)
    return (
      <p className="text-muted text-xs leading-[1.33]">{error ?? "Loading…"}</p>
    );

  const { connection, available, sandbox } = status;
  return (
    <div className="flex flex-col gap-4">
      <div className="border-hairline rounded-3xl border px-5 py-4">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <span className="block text-sm font-semibold leading-[1.43]">
              {connection.connected ? "Connected" : "Not connected"}
            </span>
            <span className="text-muted block truncate text-xs font-light leading-[1.33]">
              {connection.connected
                ? connection.email
                : available
                  ? "Sign in with Google so the agent can make sheets in your Drive."
                  : "Google Sheets isn't set up on this deployment yet."}
            </span>
          </div>
          {connection.connected ? (
            <button
              onClick={() => void act("disconnect")}
              disabled={busy}
              className={actionButton}
            >
              Disconnect
            </button>
          ) : (
            <button
              onClick={() => void act("connect")}
              disabled={busy || !available}
              className="bg-ink text-canvas shrink-0 rounded-xl border px-2 py-1 text-[13px] font-semibold transition disabled:opacity-40"
            >
              Connect
            </button>
          )}
        </div>
        {(error || connection.last_error) && (
          <p className="bg-canvas-soft mt-3 rounded-[14px] px-4 py-3 text-xs leading-[1.33]">
            {error ?? connection.last_error}
          </p>
        )}
      </div>
      <SandboxTime sandbox={sandbox} />
    </div>
  );
}

/** The Analyst Sandbox's state, and the account's sandbox time left this month. */
function SandboxTime({ sandbox }: { sandbox: Sandbox }) {
  const running = sandbox.state === "running";
  const quota = sandbox.quota_minutes;
  const left = Math.max(0, quota - sandbox.used_minutes);
  const percent = quota > 0 ? Math.round((left / quota) * 100) : 0;
  const resets = new Date(sandbox.resets_at).toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
    timeZone: "UTC",
  });

  return (
    <div className="px-1">
      <div className="flex items-center justify-between gap-3">
        <span className="text-sm font-semibold leading-[1.43]">
          Analyst Sandbox
        </span>
        <span className="text-muted flex items-center gap-1.5 text-xs leading-[1.33]">
          <span
            aria-hidden
            className={`inline-block h-2 w-2 rounded-full ${running ? "bg-emerald-500" : "bg-hairline"}`}
          />
          {running ? "Running" : "Sleeping"}
        </span>
      </div>
      {quota > 0 ? (
        <>
          <span className="text-muted mt-3 block text-xs leading-[1.33]">
            Time left this month
          </span>
          <div className="mt-1.5 flex items-center gap-3">
            <div
              role="progressbar"
              aria-label="Analyst Sandbox time left this month"
              aria-valuemin={0}
              aria-valuemax={quota}
              aria-valuenow={Math.floor(left)}
              aria-valuetext={`${hoursAndMinutes(left)} of ${hoursAndMinutes(quota)} left`}
              className="bg-canvas-soft h-2 flex-1 overflow-hidden rounded-full"
            >
              <div
                className="bg-ink h-full rounded-full transition-[width]"
                style={{ width: `${percent}%` }}
              />
            </div>
            <span className="shrink-0 text-xs font-semibold tabular-nums leading-[1.33]">
              {hoursAndMinutes(left)} of {hoursAndMinutes(quota)}
            </span>
          </div>
          <span className="text-muted mt-1 block text-xs font-light leading-[1.33]">
            {left > 0
              ? `Resets ${resets}`
              : `Used up this month. Resets ${resets}.`}
          </span>
        </>
      ) : (
        <span className="text-muted mt-1 block text-xs font-light leading-[1.33]">
          The Analyst Sandbox is off on this deployment.
        </span>
      )}
    </div>
  );
}
