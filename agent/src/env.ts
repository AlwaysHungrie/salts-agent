import { SessionAgent } from "./agent";
import { AgentDirectory, SessionRegistry, UserLists } from "./registry";
import type { AnalystSandbox } from "./sandbox/analyst-sandbox";
import type { SheetUpdateMessage } from "./sandbox/sheet-updates";

export type Env = {
  SessionAgent: DurableObjectNamespace<SessionAgent>;
  SessionRegistry: DurableObjectNamespace<SessionRegistry>;
  /** The index of which agents exist; a DO namespace cannot be enumerated. */
  AgentDirectory: DurableObjectNamespace<AgentDirectory>;
  /** One account's lists, by the owner's email: shared by every agent the account owns. */
  UserLists: DurableObjectNamespace<UserLists>;
  /** One Analyst Sandbox per agent, by agent id: a container started on demand. */
  AnalystSandbox: DurableObjectNamespace<AnalystSandbox>;
  /** Each agent's sandbox `/workspace`, saved between container runs. */
  SANDBOX_WORKSPACES: R2Bucket;
  /** Sheet writes queued by finished runs, written to Google by this Worker's queue handler. */
  SHEET_UPDATES: Queue<SheetUpdateMessage>;
  /** Object storage the workspace spills large files into: images, PDFs, clips. */
  FILES: R2Bucket;
  /**
   * The owner's key to the admin routes, sent as `x-api-secret`. It names nobody: acting
   * as a user always takes that user's Clerk token. Optional; unset disables the admin routes.
   */
  API_SECRET?: string;
  /**
   * The exact `iss` of the Clerk tokens this Worker verifies (e.g.
   * `https://<subdomain>.clerk.accounts.dev`). The only source of identity.
   */
  CLERK_ISSUER?: string;
  /**
   * This Worker's resource URL (e.g. `https://api.salts.dev`): a Clerk OAuth access token
   * opens session routes only when its `aud` holds it. Unset, no access token does.
   */
  OAUTH_RESOURCE?: string;
  /**
   * The OAuth client ids (comma or space separated) whose access tokens may open their
   * users' sessions: apps that sign people in with this Clerk instead of a Salts login.
   */
  OAUTH_CLIENTS?: string;
  /**
   * The web app's origin (e.g. `https://app.salts.dev`), for the links
   * `!docs`, `!settings` and `!mcp` send. Unset, they say there is none.
   */
  APP_URL?: string;
  /**
   * The Google Cloud OAuth client (type "Web application") the Google Calendar capability
   * connects through. Its authorized redirect URI is `<this Worker>/api/google/oauth/callback`.
   * Unset, the capability cannot be connected.
   */
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  /**
   * The Google Cloud OAuth client the Google Sheets capability connects through (scope
   * `drive.file`), apart from Calendar's so its consent screen is untouched. Its
   * authorized redirect URI is `<this Worker>/api/google/sheets/oauth/callback`.
   * Unset, the capability cannot be connected.
   */
  GOOGLE_SHEETS_CLIENT_ID?: string;
  GOOGLE_SHEETS_CLIENT_SECRET?: string;
  /** Cloudflare Email Service binding (src/email.ts). Unset, no email can be sent. */
  EMAIL?: SendEmail;
  /** The address every email is sent from; its domain is onboarded for sending. */
  EMAIL_FROM?: string;
  /** Telegram's API host. Only set to stand a local Bot API server in its place. */
  TELEGRAM_API_BASE?: string;

  /** Graph's host. Only set to point the channel at a stand-in. */
  WHATSAPP_API_BASE?: string;

  /** A JSON-RPC endpoint per payment network id (see `PAY_NETWORKS`); missing = off. */
  PAYMENT_RPC?: Record<string, string>;
};
