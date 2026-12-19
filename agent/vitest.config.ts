import { readFileSync, writeFileSync } from "node:fs";
import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import ts from "typescript";
import { defineConfig } from "vitest/config";
import { openrouterMock } from "./test/openrouter-mock";
import { TEST_CLERK_ISSUER } from "./test/clerk-key";

/**
 * Tests run inside workerd, not Node.
 *
 * This is the only way the suite can mean anything here. Almost everything worth
 * testing in this Worker is a Durable Object holding its own SQLite: the migration
 * ladder, the access checks, the agent ceiling, the session index. Mocking that away
 * would leave tests that pass against a fake and say nothing about the thing that
 * ships. `@cloudflare/vitest-pool-workers` runs each test file in the real runtime,
 * with the real bindings from wrangler.jsonc — real DO storage, real SQL, real
 * `crypto.subtle` — so a test that passes here is a statement about production.
 *
 * Storage is not rolled back between tests in this version of the pool, so tests make
 * their own accounts and agents rather than sharing fixtures.
 */
/**
 * wrangler.jsonc without its `containers`, for the pool. The pool validates the config with
 * its own bundled wrangler, which predates the container `images` field and refuses the
 * whole file; and tests could not start a container anyway. Written beside wrangler.jsonc
 * on every run (git-ignored), so its relative paths resolve the same and it never drifts.
 * The Analyst Sandbox's Durable Object still binds; it just has no container in tests.
 */
function testWranglerConfig(): string {
  const { config, error } = ts.parseConfigFileTextToJson(
    "wrangler.jsonc",
    readFileSync("./wrangler.jsonc", "utf8")
  );
  if (error)
    throw new Error(`wrangler.jsonc: ${ts.flattenDiagnosticMessageText(error.messageText, "\n")}`);
  const strip = (c: Record<string, unknown>) => {
    delete c.containers;
    for (const env of Object.values((c.env ?? {}) as Record<string, Record<string, unknown>>)) {
      delete env.containers;
    }
    return c;
  };
  const path = "./vitest.wrangler.json";
  writeFileSync(path, JSON.stringify(strip(config), null, 2));
  return path;
}

export default defineConfig({
  test: {
    // Turn tests drive the real AI SDK client, which retries a 5xx with exponential
    // backoff before giving up. The default 5s expires mid-backoff and reports a
    // timeout rather than the refusal the test is actually about.
    //
    // Set well above what a turn needs, not close to it. This suite is the deploy
    // gate, and a gate that fails intermittently under load teaches people to re-run
    // it until it passes — which is the same as not having one. A slow test costs
    // seconds; a flaky one costs the gate its authority.
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // The Worker ships no settings of its own; every file starts from the admin CLI's.
    setupFiles: ["./test/setup.ts"],
  },
  plugins: [
    cloudflareTest({
      wrangler: { configPath: testWranglerConfig() },
      // `remote` bindings in wrangler.jsonc (the email binding) are for `wrangler dev`;
      // tests stay local and never send real email.
      remoteBindings: false,
      miniflare: {
        // The pool ships its own workerd, and it is behind the compatibility date in
        // wrangler.jsonc — workerd refuses to start on a date it does not know. This
        // pins the tests to the newest date the bundled binary supports rather than
        // dragging production back to it.
        //
        // It is a real gap: the suite runs on slightly older runtime semantics than
        // the deployment does. Raise this to match wrangler.jsonc whenever
        // `@cloudflare/vitest-pool-workers` ships a newer workerd.
        compatibilityDate: "2026-08-22",
        compatibilityFlags: ["nodejs_compat"],
        // `API_SECRET` is the owner's back door, and it is unset in wrangler.jsonc
        // because it is a secret. The owner-only routes are unreachable without one,
        // so the suite sets one — including for the tests that assert it stays shut
        // for everyone who does not present it. `CLERK_ISSUER` points at the suite's own
        // issuer (test/clerk-key.ts), whose keys the mock serves, so signed-in callers
        // go through the same token verification production does.
        //
        // `TELEGRAM_API_BASE` points the Bot API at the stand-in in the mock rather
        // than at Telegram. Production uses the same variable to reach a local Bot API
        // server, and pointing it away from `api.telegram.org` is what lets the suite
        // keep its seal — and the test that proves it — on the real host.
        bindings: {
          API_SECRET: "test-secret",
          TELEGRAM_API_BASE: "https://telegram.test",
          CLERK_ISSUER: TEST_CLERK_ISSUER,
          // A trusted app's OAuth access tokens open session routes (test/oauth-sessions.test.ts).
          OAUTH_RESOURCE: "https://worker.test",
          OAUTH_CLIENTS: "https://trusted.test/client.json",
          // The Google Calendar capability's OAuth client (test/google-calendar.test.ts).
          GOOGLE_CLIENT_ID: "google-client.apps.googleusercontent.com",
          GOOGLE_CLIENT_SECRET: "google-secret",
          // The Google Sheets capability's own OAuth client (test/google-sheets.test.ts).
          GOOGLE_SHEETS_CLIENT_ID: "sheets-client.apps.googleusercontent.com",
          GOOGLE_SHEETS_CLIENT_SECRET: "sheets-secret",
          // Every network's chain is the stand-in in the mock, which the payment tests
          // load transactions into. The tests set where payments go.
          PAYMENT_RPC: Object.fromEntries(
            ["ethereum", "base", "arbitrum", "optimism", "polygon", "solana", "base-sepolia"].map(
              (id) => [id, `https://rpc.test/${id}`]
            )
          ),
        },
        // Every outbound `fetch` from the Worker and from its Durable Objects, routed
        // to a fake OpenRouter. This is what makes the turn loop testable: the real
        // agent, the real AI SDK client and the real transcript writes all run, with
        // only the provider replaced. See test/openrouter-mock.ts.
        //
        // It also seals the suite off from the network — any other host gets a 503 —
        // so a test can never depend on someone else's service being up, and a
        // Telegram webhook sync can never fire at a real bot during a test run.
        outboundService: openrouterMock,
      },
    }),
  ],
});
