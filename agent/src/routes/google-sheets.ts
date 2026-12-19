import { createRoute, z } from "@hono/zod-openapi";
import { type ApiApp, jsonOf, refusals } from "../api/app";
import { GoogleSheetsSchema } from "../api/schemas";
import type { Env } from "../env";
import { GOOGLE_TOKEN_URL } from "../google-calendar";
import {
  driveAccountEmail,
  forgetGoogleSheets,
  googleSheetsAuthorizeUrl,
  googleSheetsClient,
  googleSheetsRedirectUri,
  grantsSheets,
} from "../google-sheets";
import { exchangeCode, pkceChallenge, randomToken } from "../mcp";
import { deploymentSettings } from "../settings";
import { ApiError, errorMessage } from "../worker/http";
import { directory, registry, sandbox } from "../worker/stores";
import { type AgentCall, AgentParams, agentRoute, may } from "./agent";

const SandboxSchema = z
  .object({
    state: z.enum(["running", "sleeping"]).openapi({
      description: "Whether this agent's Analyst Sandbox container is awake right now.",
    }),
    used_minutes: z.number().openapi({
      description:
        "Sandbox minutes the agent's owner account has used this month, across all its agents.",
    }),
    quota_minutes: z.number().openapi({ description: "The account's monthly sandbox minutes." }),
    resets_at: z.string().openapi({ description: "When the monthly minutes reset (UTC, ISO)." }),
  })
  .openapi("AnalystSandboxStatus");

const StatusSchema = z
  .object({
    connection: GoogleSheetsSchema,
    available: z.boolean().openapi({
      description: "Whether this deployment has a Google Sheets OAuth client to connect through.",
    }),
    sandbox: SandboxSchema,
  })
  .openapi("GoogleSheetsStatus");

/** Midnight UTC on the first of next month: when a month's sandbox minutes start over. */
export function monthResetsAt(at = Date.now()): string {
  const now = new Date(at);
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
}

/** The agent's sandbox, and the minutes its owner account has used this month. */
async function sandboxStatus(env: Env, agentId: string, owner: string) {
  const box = await sandbox(env, agentId).status();
  // The pool holds finished stretches; a container awake now adds its time so far.
  const used = (owner ? await directory(env).sandboxUsedMs(owner) : 0) + box.awakeMs;
  return {
    state: box.state,
    used_minutes: Math.round(used / 6000) / 10,
    quota_minutes: (await deploymentSettings(env)).sandbox_quota_minutes,
    resets_at: monthResetsAt(),
  };
}

async function status({ env, reg, agent, agentId }: AgentCall) {
  return {
    connection: await reg.googleSheets(),
    available: !!googleSheetsClient(env),
    sandbox: await sandboxStatus(env, agentId, agent.admin_email),
  };
}

/** Park a PKCE verifier and state on the agent and hand back Google's consent screen. */
async function connect({ env, url, agentId, reg }: AgentCall, returnTo: string) {
  const client = googleSheetsClient(env);
  if (!client) throw new ApiError(503, "Google Sheets is not set up on this deployment.");
  const verifier = randomToken();
  // One redirect URI for every agent, so the state carries the agent id.
  const state = `${agentId}.${randomToken(16)}`;
  await reg.beginGoogleSheets(state, verifier, returnTo);
  return {
    authorize_url: googleSheetsAuthorizeUrl({
      clientId: client.id,
      redirectUri: googleSheetsRedirectUri(url.origin),
      state,
      challenge: await pkceChallenge(verifier),
    }),
  };
}

/** Forget the tokens here, and revoke them at Google so the grant does not linger. */
async function disconnect({ reg }: AgentCall) {
  await forgetGoogleSheets(reg);
  return { connection: await reg.googleSheets() };
}

/**
 * Google's redirect after consent: exchange the code, read which account it is, store
 * the tokens and send the browser back with the outcome. Unauthenticated: the state,
 * parked on the agent when the connect began, is the proof.
 */
export async function handleGoogleSheetsOauthCallback(url: URL, env: Env): Promise<Response> {
  const state = url.searchParams.get("state") ?? "";
  const agentId = state.split(".")[0] ?? "";
  const stale = () => new Response("unknown or expired authorization state", { status: 400 });
  if (!agentId) return stale();
  const reg = registry(env, agentId);
  const pending = await reg.googleSheetsPending(state);
  if (!pending) return stale();

  const back = new URL(pending.return_to || `${url.origin}/`);
  const fail = async (message: string) => {
    await reg.finishGoogleSheets({ error: message });
    back.searchParams.set("gsheets_error", message);
    return Response.redirect(back.toString(), 302);
  };

  const error = url.searchParams.get("error");
  if (error) {
    return await fail(
      error === "access_denied" ? "Access to Google Sheets was not granted." : error
    );
  }
  const code = url.searchParams.get("code") ?? "";
  if (!code) return await fail("Google returned no authorization code.");
  const client = googleSheetsClient(env);
  if (!client) return await fail("Google Sheets is not set up on this deployment.");

  try {
    const tokens = await exchangeCode(GOOGLE_TOKEN_URL, {
      code,
      clientId: client.id,
      clientSecret: client.secret,
      redirectUri: googleSheetsRedirectUri(url.origin),
      verifier: pending.verifier,
    });
    // Google lets the user untick scopes on the consent screen; without it nothing works.
    if (tokens.scope && !grantsSheets(tokens.scope)) {
      return await fail(
        "Access to Google Drive files was not granted. Connect again and allow it."
      );
    }
    const email = await driveAccountEmail(tokens.access_token);
    await reg.finishGoogleSheets({
      email,
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token ?? "",
      expires_at: tokens.expires_in ? Date.now() + tokens.expires_in * 1000 : 0,
      scope: tokens.scope ?? "",
    });
    back.searchParams.set("gsheets_connected", email);
    return Response.redirect(back.toString(), 302);
  } catch (err) {
    return await fail(errorMessage(err));
  }
}

const tag = ["Google Sheets"];
const middleware = [agentRoute(may.member)];
const ConnectionAnswer = jsonOf(z.object({ connection: GoogleSheetsSchema }));

/**
 * `/google-sheets`: the Google Sheets capability for the capabilities page: the user's
 * Google connection, and the agent's Analyst Sandbox with the account's monthly minutes.
 */
export function googleSheetsRoutes(app: ApiApp) {
  app.openapi(
    createRoute({
      method: "get",
      path: "/api/agents/{agentId}/google-sheets",
      tags: tag,
      summary: "Read the Google Sheets connection and Analyst Sandbox",
      description:
        "Which Google account is connected, if any (tokens are never returned), whether the " +
        "Analyst Sandbox is awake, and the owner account's sandbox minutes this month.",
      middleware,
      request: { params: AgentParams },
      responses: { 200: jsonOf(StatusSchema), ...refusals(404) },
    }),
    async (c) => c.json(await status(c.var.call), 200)
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/agents/{agentId}/google-sheets/connect",
      tags: tag,
      summary: "Start connecting Google Sheets",
      description: "Open `authorize_url` in a browser; Google sends it back to `return_to`.",
      middleware,
      request: {
        params: AgentParams,
        body: {
          content: {
            "application/json": {
              schema: z.object({
                return_to: z.string().optional().openapi({ description: "Where to land after." }),
              }),
            },
          },
        },
      },
      responses: {
        200: jsonOf(z.object({ authorize_url: z.string() })),
        ...refusals(400, 404, 503),
      },
    }),
    async (c) => {
      const returnTo = c.req.valid("json").return_to ?? "";
      if (returnTo && !/^https?:\/\//.test(returnTo)) {
        throw new ApiError(400, "return_to must be an http(s) URL");
      }
      return c.json(await connect(c.var.call, returnTo), 200);
    }
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/agents/{agentId}/google-sheets/disconnect",
      tags: tag,
      summary: "Disconnect Google Sheets",
      description: "Forgets the tokens and revokes them at Google.",
      middleware,
      request: { params: AgentParams },
      responses: { 200: ConnectionAnswer, ...refusals(404) },
    }),
    async (c) => c.json(await disconnect(c.var.call), 200)
  );
}
