import type { Env } from "./env";
import { GOOGLE_AUTHORIZE_URL, GOOGLE_REVOKE_URL } from "./google-calendar";

/**
 * Google Sheets: each agent connects its user's own Google account, and the sheets it
 * makes live in that user's Drive. `drive.file` only reaches files this app created or
 * the user opened with it, so a token never opens the rest of their Drive.
 *
 * Its own OAuth client (`GOOGLE_SHEETS_CLIENT_*`), so adding Drive never touches the
 * consent screen the Calendar capability is verified under.
 */
export const GOOGLE_SHEETS_SCOPES = ["https://www.googleapis.com/auth/drive.file"];

export const DRIVE_ABOUT_URL =
  "https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)";

export const googleSheetsRedirectUri = (origin: string) =>
  `${origin}/api/google/sheets/oauth/callback`;

/** The deployment's Google Sheets OAuth client, or undefined when none is configured. */
export function googleSheetsClient(env: Env): { id: string; secret: string } | undefined {
  return env.GOOGLE_SHEETS_CLIENT_ID && env.GOOGLE_SHEETS_CLIENT_SECRET
    ? { id: env.GOOGLE_SHEETS_CLIENT_ID, secret: env.GOOGLE_SHEETS_CLIENT_SECRET }
    : undefined;
}

/** Google's consent screen for `drive.file`, with PKCE and a refresh token. */
export function googleSheetsAuthorizeUrl(p: {
  clientId: string;
  redirectUri: string;
  state: string;
  challenge: string;
}): string {
  const url = new URL(GOOGLE_AUTHORIZE_URL);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", p.clientId);
  url.searchParams.set("redirect_uri", p.redirectUri);
  url.searchParams.set("scope", GOOGLE_SHEETS_SCOPES.join(" "));
  url.searchParams.set("state", p.state);
  url.searchParams.set("code_challenge", p.challenge);
  url.searchParams.set("code_challenge_method", "S256");
  // A refresh token, every time: without it the connection dies after an hour.
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");
  return url.toString();
}

/** Whether a granted scope string covers what the sheets tools need. */
export function grantsSheets(scope: string): boolean {
  const granted = new Set(scope.split(/\s+/));
  return GOOGLE_SHEETS_SCOPES.every((s) => granted.has(s));
}

/** The connected account's address, read from Drive (no extra scope needed). */
export async function driveAccountEmail(token: string): Promise<string> {
  const res = await fetch(DRIVE_ABOUT_URL, { headers: { authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`Google Drive answered ${res.status} when asked who connected.`);
  const body = (await res.json()) as { user?: { emailAddress?: string } };
  return body.user?.emailAddress ?? "";
}

/** Forget the agent's tokens, then revoke them at Google, best effort. */
export async function forgetGoogleSheets(reg: {
  disconnectGoogleSheets(): Promise<string> | string;
}): Promise<void> {
  const token = await reg.disconnectGoogleSheets();
  if (!token) return;
  await fetch(GOOGLE_REVOKE_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token }).toString(),
  }).catch(() => undefined);
}
