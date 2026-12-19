import { thisMonth } from "./usage";

/**
 * Each account's Analyst Sandbox time, per calendar month (UTC): one pool every agent the
 * account owns draws from, so an account with many agents gets no more container time.
 */

const norm = (email: string) => email.trim().toLowerCase();

/** Milliseconds of sandbox time the account has used in `month` (`YYYY-MM`). */
export function sandboxUsedMs(
  storage: DurableObjectStorage,
  email: string,
  month = thisMonth()
): number {
  const row = storage.sql
    .exec(`SELECT ms FROM sandbox_usage WHERE email = ? AND month = ?`, norm(email), month)
    .toArray()[0] as { ms: number } | undefined;
  return row?.ms ?? 0;
}

/** Add one stretch of awake time to the account's month, returning the new total. */
export function addSandboxUsage(
  storage: DurableObjectStorage,
  email: string,
  ms: number,
  month = thisMonth()
): number {
  const add = Math.max(0, Math.round(ms));
  storage.sql.exec(
    `INSERT INTO sandbox_usage (email, month, ms) VALUES (?, ?, ?)
     ON CONFLICT (email, month) DO UPDATE SET ms = ms + excluded.ms`,
    norm(email),
    month,
    add
  );
  return sandboxUsedMs(storage, email, month);
}
