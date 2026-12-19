import { SELF, env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CAPABILITY_BY_ID, capabilityInstructions, toolsFor } from "../src/capabilities";
import { GOOGLE_REVOKE_URL, GOOGLE_TOKEN_URL } from "../src/google-calendar";
import {
  DRIVE_ABOUT_URL,
  GOOGLE_SHEETS_SCOPES,
  googleSheetsRedirectUri,
} from "../src/google-sheets";
import { DEFAULT_CONFIG, type Config } from "../src/registry";
import { monthResetsAt } from "../src/routes/google-sheets";
import { directory, registry } from "../src/worker/stores";
import { signedIn } from "./clerk";
import { SHIPPED } from "./shipped";

/**
 * Google Sheets: an agent connects its user's own Google account (`drive.file`) through
 * the deployment's Sheets OAuth client, and the capabilities page shows the agent's
 * Analyst Sandbox with the owner account's monthly minutes. Google is stubbed
 * throughout; these pin the connect flow, that tokens never reach the browser, and that
 * the minutes are one pool per account.
 */

const BASE = "https://worker.test";

const config = (patch: Partial<Config> = {}): Config => ({
  model: "vendor/model",
  ...SHIPPED.config_defaults,
  ...DEFAULT_CONFIG,
  ...patch,
});

const as = (email: string, init: RequestInit = {}) => ({
  ...init,
  headers: { "content-type": "application/json", ...signedIn(email) },
});

async function agent(email = `gs-${crypto.randomUUID().slice(0, 8)}@x.com`) {
  const res = await SELF.fetch(
    `${BASE}/api/agents`,
    as(email, { method: "POST", body: JSON.stringify({ name: "S", allowed_emails: email }) })
  );
  return { email, id: ((await res.json()) as { id: string }).id };
}

type Call = { url: string; method: string; body: string };

/** Answer Google's token, revoke and Drive `about` endpoints. */
function stubGoogle(scope = GOOGLE_SHEETS_SCOPES.join(" ")) {
  const calls: Call[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    const body = init?.body ? String(init.body) : "";
    calls.push({ url, method: init?.method ?? "GET", body });
    if (url === GOOGLE_TOKEN_URL) {
      const form = new URLSearchParams(body);
      const refresh = form.get("grant_type") === "refresh_token";
      return Response.json({
        access_token: refresh ? "fresh-token" : "first-token",
        refresh_token: refresh ? undefined : "refresh-1",
        expires_in: 3600,
        scope,
      });
    }
    if (url === GOOGLE_REVOKE_URL) return new Response("");
    if (url === DRIVE_ABOUT_URL) return Response.json({ user: { emailAddress: "me@gmail.com" } });
    return new Response("unexpected", { status: 500 });
  });
  return calls;
}

afterEach(() => vi.restoreAllMocks());

/** Start a connect for the agent and return the state Google would carry back. */
async function begin(email: string, id: string) {
  const start = await SELF.fetch(
    `${BASE}/api/agents/${id}/google-sheets/connect`,
    as(email, { method: "POST", body: JSON.stringify({ return_to: "https://app.test/caps" }) })
  );
  const authorize = new URL(((await start.json()) as { authorize_url: string }).authorize_url);
  return { authorize, state: authorize.searchParams.get("state")! };
}

const callback = (query: string) =>
  SELF.fetch(`${BASE}/api/google/sheets/oauth/callback?${query}`, { redirect: "manual" });

/** Run the whole connect flow for a new agent. */
async function connected() {
  const { email, id } = await agent();
  stubGoogle();
  const { authorize, state } = await begin(email, id);
  const back = await callback(`state=${encodeURIComponent(state)}&code=c1`);
  vi.restoreAllMocks();
  return { email, id, authorize, back };
}

describe("the capability", () => {
  it("offers the project tools and their instructions only while switched on", () => {
    const sheets = CAPABILITY_BY_ID.get("google_sheets")!;
    expect(sheets.flag).toBe("cap_google_sheets");
    expect(sheets.preview).toBeUndefined();
    const tools = [
      "create_project",
      "list_projects",
      "add_project_file",
      "edit_pipeline",
      "run_project",
      "delete_project",
      "read_output",
    ];
    expect(sheets.tools).toEqual(tools);
    const names = (c: Config) => toolsFor(c).map((t) => t.name);
    expect(names(config())).not.toContain("run_project");
    expect(names(config({ cap_google_sheets: 1 }))).toEqual(expect.arrayContaining(tools));
    expect(capabilityInstructions(config({ cap_google_sheets: 1 })).join()).toContain(
      "pipeline.py"
    );
  });

  it("ships off", () => {
    expect(SHIPPED.config_defaults.cap_google_sheets).toBe(0);
  });
});

describe("connecting", () => {
  it("sends the browser to Google with its own client, PKCE, offline access and drive.file", async () => {
    const { authorize } = await connected();
    expect(authorize.origin + authorize.pathname).toBe(
      "https://accounts.google.com/o/oauth2/v2/auth"
    );
    expect(authorize.searchParams.get("client_id")).toBe(env.GOOGLE_SHEETS_CLIENT_ID);
    expect(authorize.searchParams.get("client_id")).not.toBe(env.GOOGLE_CLIENT_ID);
    expect(authorize.searchParams.get("redirect_uri")).toBe(googleSheetsRedirectUri(BASE));
    expect(authorize.searchParams.get("scope")).toBe("https://www.googleapis.com/auth/drive.file");
    expect(authorize.searchParams.get("access_type")).toBe("offline");
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
  });

  it("stores the connection and lands back with the account, never showing a token", async () => {
    const { email, id, back } = await connected();
    expect(back.status).toBe(302);
    const landed = new URL(back.headers.get("location")!);
    expect(landed.origin + landed.pathname).toBe("https://app.test/caps");
    expect(landed.searchParams.get("gsheets_connected")).toBe("me@gmail.com");

    const res = await SELF.fetch(`${BASE}/api/agents/${id}/google-sheets`, as(email));
    const text = await res.text();
    expect(JSON.parse(text)).toMatchObject({
      available: true,
      connection: { connected: true, email: "me@gmail.com", last_error: "" },
    });
    expect(text).not.toContain("first-token");
    expect(text).not.toContain("refresh-1");
    expect(await registry(env, id).googleSheetsToken()).toEqual({ token: "first-token" });
    // Calendar's connection is its own: connecting Sheets leaves it untouched.
    expect((await registry(env, id).googleCalendar()).connected).toBe(false);
  });

  it("refuses a callback whose state it did not hand out", async () => {
    const { id } = await agent();
    const res = await callback(`state=${id}.forged&code=c`);
    expect(res.status).toBe(400);
  });

  it("reports a declined consent back to the page", async () => {
    const { email, id } = await agent();
    const { state } = await begin(email, id);
    const back = await callback(`state=${encodeURIComponent(state)}&error=access_denied`);
    expect(new URL(back.headers.get("location")!).searchParams.get("gsheets_error")).toMatch(
      /not granted/
    );
    expect((await registry(env, id).googleSheets()).connected).toBe(false);
  });

  it("refuses a consent with drive.file unticked", async () => {
    const { email, id } = await agent();
    stubGoogle("openid");
    const { state } = await begin(email, id);
    const back = await callback(`state=${encodeURIComponent(state)}&code=c`);
    expect(new URL(back.headers.get("location")!).searchParams.get("gsheets_error")).toMatch(
      /not granted/
    );
    expect((await registry(env, id).googleSheets()).connected).toBe(false);
  });

  it("keeps a stranger out", async () => {
    const { id } = await agent();
    const res = await SELF.fetch(`${BASE}/api/agents/${id}/google-sheets`, as("no@x.com"));
    expect(res.status).toBe(404);
  });

  it("disconnects and revokes the token at Google", async () => {
    const { email, id } = await connected();
    const calls = stubGoogle();
    const res = await SELF.fetch(
      `${BASE}/api/agents/${id}/google-sheets/disconnect`,
      as(email, { method: "POST" })
    );
    expect(
      ((await res.json()) as { connection: { connected: boolean } }).connection.connected
    ).toBe(false);
    expect(calls.find((c) => c.url === GOOGLE_REVOKE_URL)?.body).toContain("refresh-1");
    expect(await registry(env, id).googleSheetsToken()).toEqual({
      error: expect.stringMatching(/not connected/),
    });
  });

  it("revokes the Google grant before the agent is deleted", async () => {
    const { email, id } = await connected();
    const calls = stubGoogle();
    const res = await SELF.fetch(`${BASE}/api/agents/${id}`, as(email, { method: "DELETE" }));
    expect(res.status).toBe(200);
    expect(calls.find((c) => c.url === GOOGLE_REVOKE_URL)?.body).toContain("refresh-1");
  });
});

describe("tokens", () => {
  it("refreshes a spent token, once for concurrent callers", async () => {
    const { id } = await connected();
    const reg = registry(env, id);
    await reg.finishGoogleSheets({
      email: "me@gmail.com",
      access_token: "old",
      refresh_token: "refresh-1",
      expires_at: Date.now() - 1000,
      scope: "",
    });
    const calls = stubGoogle();
    const [a, b] = await Promise.all([reg.googleSheetsToken(), reg.googleSheetsToken()]);
    expect([a, b]).toEqual([{ token: "fresh-token" }, { token: "fresh-token" }]);
    expect(calls.filter((c) => c.url === GOOGLE_TOKEN_URL)).toHaveLength(1);
  });

  it("ends the connection when Google refuses the refresh", async () => {
    const { id } = await connected();
    const reg = registry(env, id);
    await reg.finishGoogleSheets({
      email: "me@gmail.com",
      access_token: "old",
      refresh_token: "revoked",
      expires_at: Date.now() - 1000,
      scope: "",
    });
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json({ error: "invalid_grant" }, { status: 400 })
    );
    expect(await reg.googleSheetsToken()).toEqual({
      error: expect.stringMatching(/Connect it again/),
    });
    expect(await reg.googleSheets()).toMatchObject({ connected: false });
  });
});

describe("the Analyst Sandbox status", () => {
  type Sandbox = { state: string; used_minutes: number; quota_minutes: number; resets_at: string };
  const sandbox = async (email: string, id: string) =>
    (
      (await (await SELF.fetch(`${BASE}/api/agents/${id}/google-sheets`, as(email))).json()) as {
        sandbox: Sandbox;
      }
    ).sandbox;

  it("starts asleep with the whole month's minutes left", async () => {
    const { email, id } = await agent();
    expect(await sandbox(email, id)).toEqual({
      state: "sleeping",
      used_minutes: 0,
      quota_minutes: SHIPPED.sandbox_quota_minutes,
      resets_at: monthResetsAt(),
    });
  });

  it("draws every agent of one account from the same pool, and no one else's", async () => {
    const owner = `pool-${crypto.randomUUID().slice(0, 8)}@x.com`;
    const first = await agent(owner);
    const second = await agent(owner);
    const stranger = await agent();
    await directory(env).addSandboxUsage(owner, 90 * 60_000);
    await directory(env).addSandboxUsage(owner, 12 * 60_000 + 30_000);
    expect((await sandbox(owner, first.id)).used_minutes).toBe(102.5);
    expect((await sandbox(owner, second.id)).used_minutes).toBe(102.5);
    expect((await sandbox(stranger.email, stranger.id)).used_minutes).toBe(0);
  });

  it("keeps each month apart", async () => {
    const owner = `month-${crypto.randomUUID().slice(0, 8)}@x.com`;
    await directory(env).addSandboxUsage(owner, 60_000, "2020-01");
    expect(await directory(env).sandboxUsedMs(owner, "2020-01")).toBe(60_000);
    expect(await directory(env).sandboxUsedMs(owner)).toBe(0);
  });

  it("resets at midnight UTC on the first of next month, across a year end", () => {
    expect(monthResetsAt(Date.UTC(2026, 11, 19, 15))).toBe("2027-01-01T00:00:00.000Z");
    expect(monthResetsAt(Date.UTC(2026, 0, 31, 23, 59))).toBe("2026-02-01T00:00:00.000Z");
  });
});
