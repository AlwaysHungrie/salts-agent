# agent

A Cloudflare Agent built on the [Agents SDK](https://developers.cloudflare.com/agents/).
**One Durable Object instance = one agent session.** The session id is the instance name
in the URL, so `/agents/session-agent/alice` and `/agents/session-agent/bob` are two
isolated DOs with their own SQLite database and message history.

Models are served through OpenRouter. Which model a new agent starts on, and which
models an agent may be switched *between*, are the `default_model` and `models`
deployment settings below — a JSON array of `{ "id", "label", "vision" }`. Text in
brackets in a `label` is a nickname: `"DeepSeek V4 Flash (ds)"` is switched to with
`!model ds`. `vision` is
false for a model that cannot be sent an image, and leaving it out means it can; it is
the one thing that cannot be looked up, and getting it wrong means a photo fails at the
provider instead of at the upload.

Meta settings may go further and name any OpenRouter id with a Zero Data Retention
endpoint, with its own answer to the same question and an optional `label` (which carries
nicknames the same way) — see the model list in that dialog.

### Zero Data Retention only

Every OpenRouter call carries `provider: { data_collection: "deny", zdr: true }`
(`NO_TRAIN` in `src/openrouter.ts`), so OpenRouter routes only to endpoints that keep no
prompt and train on none, whichever key pays. A model with no such endpoint is refused
when it is saved — in a config or meta patch, at agent or fleet creation, and in the
deployment settings — against OpenRouter's public list
(`GET https://openrouter.ai/api/v1/endpoints/zdr`, cached an hour per isolate; see
`src/zdr.ts`). A save naming a model while that list cannot be read answers 503. A model
saved before the rule fails at the call, and the chat says to pick another.

## Deployment settings

Every ceiling this Worker enforces and every value an agent starts out holding lives in
one document the owner edits at runtime — no deploy, no release. Sessions per agent,
file storage per agent, addresses per access list, agents per account, the per-kind
upload ceilings, tool rounds per turn, page sizes, the voice-note length; and on the
soft side the model catalogue, the model a new agent is seeded with, the line every
agent is told first, the starting value of each tuning and capability column, the model
menus the image, transcription and voice fields offer, and which MCP providers the
capabilities page shows.

Three of them are enforced in the browser rather than here — files per message, the size
an image is re-encoded to, how long a take may run — so `/api/agents/:id/config` hands
them to the composer instead of the page holding its own copy. A browser that refuses at
its own number and a Worker that refuses at the deployment's are two limits that drift,
and the browser's is the one the user meets first.

It lives in `AgentDirectory`, is defined in `src/settings.ts`, and is reached over
`/api/admin/settings` — or, in practice, from the `admin-cli` dashboard's **Defaults**
and **Limits** tabs (`enter` to edit a row, `d` to set it to the shipped value).

Every field is required. The Worker has no values of its own to fall back on: until the
stored document is complete it answers every request except `/api/admin/settings` and
`/api/admin/stats` with a 503 saying `Deployment is missing default settings` (the UI
shows it as is; the unset fields are listed by `admin-cli check`), and `npm run deploy`
refuses while the live deployment is in that state. The values a deployment starts from
ship with the admin CLI, in `admin-cli/defaults.json`:

```bash
cd admin-cli
npm run init      # write the shipped default for every field not yet set
npm run check     # exit 1, naming them, if any field is unset (what the deploy runs)
```

Both take `-- --staging` / `-- --dev`. `npm run deploy` runs `init` right after
`wrangler deploy`, which covers the two cases a pre-deploy check cannot: a release that
adds a setting (the live Worker refuses unknown keys, so it cannot be set beforehand),
and the first deploy onto a Worker that predates settings altogether — `check` exits 2
for that one and the preflight lets it through.

## Run locally

```bash
cp .dev.vars.example .dev.vars   # optional: holds API_SECRET, the admin key
npm install
npm run dev                       # wrangler dev on http://localhost:8788
```

A fresh local database has no deployment settings, so every request returns 503 until
they are written. With `npm run dev` running:

```bash
cd ../admin-cli && npm run init -- --dev
```

Every agent needs an OpenRouter key of its own, picked under **Settings**, and there is
no deployment-wide fallback to stand in for it. One agent's spend and rate limits are
its own, and an agent with no key says so instead of answering. That is deliberate: a
fallback would mean any agent anyone creates here spends the deployment's own credit.

Keys live in each account's wallet, shown as AI credits (`wallet_keys` in `AgentDirectory`), and
agents are given one by its id, `openrouter_key_id`. The Worker copies the key into the
agent's `openrouter_api_key`, so turns never look the wallet up, and records which agents
hold which key (`wallet_key_uses`) so removing a key clears it from every one of them. A
pasted key is shown to its owner; a provisioned one (bought here) never leaves the Worker.
Only the caller's own keys can be picked, and meta defaults are resolved from the admin's
wallet. The one exception is the admin's default key itself: the settings view returns it
as `default_key_id` (while it is still in the admin's wallet), and anyone using the agent
may pick it again.

Keys are bought with crypto and no processor in between. The buyer asks for a quote
(`wallet_purchases`): exactly `units` of USDC (or ETH, priced from Chainlink's on-chain
ETH/USD feed) to the deployment's address, for the credit plus the `wallet_fee_bps` service
fee (rounded up to the cent; the quote returns `amount_usd`, `fee_usd`, `total_usd`), with a little dust so no two open quotes ask for
the same amount. Their wallet sends it, and the Worker reads the transaction back over
JSON-RPC: right sender, recipient, token and exactly the quoted amount, enough
confirmations (Solana: finalized), landed inside the quote's 30 minutes (not before the
quote was made), and never counted before. The exact amount is what makes a payment
unclaimable by anyone else: no two quotes that could claim the same payment share one (an
expired, unpaid quote's amount stays reserved for the 2-minute clock slack), and a quote
made after a payment lands cannot claim it, so a stranger who copies a transaction id from the chain and quotes
as its sender is refused. Where payments go is one
EVM address (every EVM network) and one Solana address, set from the admin CLI's Payments
tab with Reown's project id, which the browser's wallet modal is opened with (`GET|PATCH
/api/admin/payments`, stored in `AgentDirectory`; `GET /api/wallet` hands the id to the
page). A blank address switches that family off; without a Reown project id the wallet
lists no networks. Which RPC each network is read from is `PAYMENT_RPC` in
`wrangler.jsonc`; an RPC URL set for a network in the Payments tab replaces it (`rpc` on
`/api/admin/payments`). The free public endpoints answer Cloudflare with 403, so a
deployment needs keyed ones (Alchemy, Helius, QuickNode); a keyed URL stays out of the
repository and only its host is ever shown. Base Sepolia (`base-sepolia`) is a testnet for
trying a purchase with faucet coins; it has an RPC on staging only, never production. Purchases are capped at
`max_wallet_purchase_usd`.

A counted payment is delivered with the deployment's OpenRouter provisioning key, set from
the admin CLI's Payments tab (`GET|PUT|DELETE /api/admin/provisioning-key`; stored in
`AgentDirectory`, write-only: GET returns only whether it is set and its last four
characters). Each purchase makes a new OpenRouter key whose limit is the credit bought
(not the fee), named `Salts <buyer email> <purchase id>` so the OpenRouter dashboard says
whose each key is. Keys are not topped up: more credit is a new key. Delivery is held by one confirm at a time (`claimed_at`), so concurrent confirms make one
key; if OpenRouter fails, the purchase stays paid and the confirm answers 202, and the
next confirm with the same transaction delivers it. While no provisioning key is set the
wallet lists no networks and quotes answer 503. Removing a bought key deletes it at
OpenRouter too. The keys spend the deployment's OpenRouter credit, so that balance has to
be kept funded.

Keys can also be bought by card, UPI or netbanking through Razorpay. The buyer picks the
credit in whole rupees, from `card_min_inr` to `card_max_inr`, with `card_presets_inr` as
the quick picks and `card_default_inr` selected to start; this is the Indian (rupee) range.
Buyers outside India pay in US dollars instead (`{ amount_usd }`), which Razorpay's checkout
offers through PayPal: whole dollars from `card_min_usd` to `card_max_usd`, quick picks
`card_presets_usd`, starting on `card_default_usd`. The key gets the dollars chosen, with no
rate involved. The frontend picks the currency: its `/api/wallet` route adds
`card_currency: "INR"` when Vercel's `x-vercel-ip-country` is `IN`, and `"USD"` otherwise
(including when the header is missing). The Worker takes either currency from anyone. The fee is added in paise or cents, rounded up, and a rupee key gets the credit's dollar
worth at today's rate, rounded down to the cent. The rate is read at runtime from
Frankfurter (the ECB's daily reference rates; `src/fx.ts`), cached for an hour, with the
last rate standing in for up to three days if Frankfurter is down; past that, card checkout
closes (`razorpay_key_id: ""`) and orders answer 503. Each order locks its rate in.
`POST /api/wallet/card-orders { amount_inr }` (or `{ amount_usd }`) makes a Razorpay order (returning the buyer's email, which checkout pre-fills so Razorpay's
receipt reaches them) and a `wallet_purchases`
row with `network: "razorpay"`, `asset: "inr"` or `"usd"`, the order id in `to_address` and paise or
cents in `units`. Razorpay's checkout pays it in the browser, which then sends the payment id to
`POST /api/wallet/card-orders/:id/confirm`. The Worker fetches that payment from Razorpay
with its own key, checks that it pays exactly this order in full and in its currency, captures it if it was only
authorized, and counts it once (`tx` is the payment id). Delivery is the same as for crypto.
`POST /razorpay/webhook` (`payment.captured`, `order.paid`; signed with the webhook
secret) does the same for a page that closed first, and answers 503 while the key can't be
delivered so Razorpay retries. The key id, key secret and webhook secret are set from the
admin CLI's Payments tab (`GET|PATCH /api/admin/razorpay`; stored in `AgentDirectory`,
secrets write-only; a key pair is checked with Razorpay before it is kept). Until a key id,
key secret and provisioning key are all set, `GET /api/wallet` returns `razorpay_key_id: ""`
and orders answer 503.

Every account is given one starter key, once: `POST /api/wallet/starter` (the new-agent
dialog calls it, and picks the key it returns when it is the wallet's only key) makes a
provisioned key held to `starter_key_cents`, nicknamed "Starter key" in the wallet and named
`Salts <email> starter` at OpenRouter. Fleet members, admins and anyone already holding keys
get one too; what limits it is `starter_grants` in `AgentDirectory`, one row per address,
kept after the key is removed. The check and the record are one step in the Durable Object,
so concurrent asks make one key. A failure at OpenRouter (503) or a full wallet (400)
releases the claim, and the key made for a full wallet is deleted. 409 once the key has been
given; 404 while `starter_key_cents` is 0 or no provisioning key is set.

A payment the page lost track of (a refresh, a closed tab, an RPC that was down) is
recovered with `POST /api/wallet/purchases/recover { network, tx }`: the transaction is
checked, exactly as a confirm checks it, against the caller's own unpaid purchases on that
network from the last 30 days, newest first, and delivers the one it pays for. The page
keeps each sent payment in the browser until a key comes of it and checks it again when
the wallet opens; the wallet also takes a pasted transaction id ("Paid but didn't get a
key?").

### WhatsApp for Business: connecting a number

Each business gets its own WhatsApp Business account (WABA), made through Meta's Embedded
Signup with Salts as a Meta Tech Provider and Twilio as the BSP. Twilio maps one WABA to one
Twilio account, so each number's business gets a Twilio subaccount. Steps, from the
agent's settings card (all `may.member`, and only the number's owner may run them):

1. `POST /api/agents/:id/whatsapp-business/prepare` opens the subaccount
   (`POST /2010-04-01/Accounts.json`; needs the deployment's account SID and auth token,
   not an API key). A bought number is then moved into it and its `SmsUrl` set to
   `POST /twilio/sms/:numberId`, which checks `X-Twilio-Signature` against the
   subaccount's auth token and keeps the code in the text. Safe to repeat.
2. The card opens Embedded Signup (`FB.login` with the configuration id and
   `extras.setup.solutionID`). The user makes or picks the WABA there and verifies the
   number. For a bought number, the card polls `GET /api/agents/:id/whatsapp-business`
   and shows the code Meta texted to it.
3. `POST /api/agents/:id/whatsapp-business/connect { waba_id, display_name }` creates the
   WhatsApp sender in the subaccount (`POST messaging.twilio.com/v2/Channels/Senders`).
   `GET` refreshes its status from Twilio until it is `ONLINE` or `OFFLINE`.

Setup state is stored on the number's `phone_numbers` row (`wa_*`, `waba_id`). A moved
number is released from its subaccount. The Meta app id, Embedded Signup configuration id
and Twilio Partner Solution id are set from the admin CLI's Payments tab
(`GET|PATCH /api/admin/whatsapp-signup`). The card stays closed until all three are set.

Attachment bytes (images, voice-note clips) live in R2, not in the session's SQLite.
Create the bucket once before deploying — `wrangler dev` simulates it locally:

```bash
wrangler r2 bucket create salt-agent-files
```

Objects are keyed `<session-id>/<attachment-id>`, and a session reset or delete drops
them. Rows written before the move still carry an inline data URL and are served from
there.

## Send a message

```bash
node scripts/chat.mjs my-session "what is a durable object?"
```

Or with curl:

```bash
curl -X POST http://localhost:8788/agents/session-agent/my-session/chat \
  -H 'content-type: application/json' \
  -d '{"message":"what is a durable object?"}'
```

## Routes

| Route | What it does |
|---|---|
| `POST /agents/session-agent/:id/chat` | Send a message, get a reply. Optional `x-openrouter-key` pays for it instead of the agent's key; optional `x-mcp-servers` (comma-separated names) limits it to those MCP servers |
| `POST /agents/session-agent/:id/stream` | Send a message, get an SSE token stream. Optional `x-openrouter-key` and `x-mcp-servers` as for `chat` |
| `GET  /agents/session-agent/:id/messages` | One page of transcript, newest last, with per-message tokens and cost. `?limit` (default 30, max 200) and `?before=<message id>` walk backwards |
| `GET  /agents/session-agent/:id/summary` | Message count and total LLM spend |
| `POST /agents/session-agent/:id/reset` | Wipe the session |
| `POST /agents/session-agent/:id/unstick` | Free a session whose turns stopped completing, keeping its transcript |
| `GET  /agents/session-agent/:id/live` | Whether a reply is still in flight, for a browser that reloaded mid-stream |
| `GET\|POST /agents/session-agent/:id/files` | List pending attachments / upload one |
| `GET\|DELETE /agents/session-agent/:id/files/:fileId` | Image bytes / drop a pending attachment |
| `GET /agents/session-agent/:id/lists` | The owner's lists with their entries (User lists); `enabled: false` and none while it is off |
| `GET\|DELETE /api/account` | The signed-in user's own account (a Salts session token only, never an API key or OAuth app token). `GET` → `{ blockers }`; `DELETE` deactivates it, or 409 with the blockers: agents they administer, Tokens Wallet keys, business numbers. Clears their lists, agent limit, business requests, paired computers and message balance; keeps payment records, the starter grant and memberships on others' agents. The web app then deletes the Clerk user |
| `GET /agents/session-agent/:id/tasks` | Tasks this session scheduled |
| `DELETE /agents/session-agent/:id/tasks/:taskId` | Cancel one |
| `GET\|POST /api/agents` | List / create agents — `{ name, openrouter_api_key?, allowed_emails?, meta? }` (`meta.defaults.openrouter_key_id` picks a wallet key), and a key that OpenRouter rejects is a 400 that creates nothing. `GET` lists only what the caller may open |
| `GET\|PATCH\|DELETE /api/agents/:agentId` | Read / rename / delete an agent and everything it owns. `PATCH` takes `{ name?, allowed_emails? }` |
| `GET\|PATCH /api/agents/:agentId/config` | That agent's settings, capabilities and their metadata |
| `GET /api/agents/:agentId/chain-wallet` | The wallet capability's EVM and Solana addresses (created on first read while it is on) and its networks |
| `PUT /api/agents/:agentId/chain-wallet/networks` | `{ networks }`: replace the networks balances are read on |
| `GET\|PATCH\|POST /api/agents/:agentId/meta` | The admin's meta settings: defaults and which of them users may change. `POST` re-applies them. Admin only |
| `GET\|POST /api/agents/:agentId/mcp` | That agent's MCP servers |
| `GET /api/agents/:agentId/telegram/status` | Ask Telegram why the bot is or is not answering |
| `GET /api/agents/catalog` | The model and MCP catalogues the create dialog picks from |
| `GET\|POST /api/agents/:agentId/sessions` | List / create that agent's sessions. GET takes `?limit` (default 30, max 200) and `?cursor`, and answers `{ sessions, has_more, cursor }` |
| `PATCH\|DELETE /api/sessions/:sessionId` | Rename / delete a session |
| `POST /api/sessions/:sessionId/fork` | New session seeded with the first `count` messages of this one |
| `POST /api/sessions/:sessionId/unstick` | Same as the session route above, behind the agent's access list |
| `GET\|PATCH /api/fleets/:fleetId` | A fleet's settings, with the catalogues its dialog picks from. Fleet admin only |
| `POST /api/fleets/:fleetId/agents` | Add agents to a fleet, one per address. Fleet admin or fleet key |
| `GET /api/fleets/:fleetId/agents?email=` | The fleet's agents whose access list holds that address. Fleet admin or fleet key |
| `POST /api/fleets/:fleetId/agents/:agentId/api-keys/:role` | Issue a fleet agent's `admin` or `user` key, replacing its old one; the answer carries it once. Fleet admin or fleet key |
| `GET /api/fleets/:fleetId/api-keys` | The fleet key, like an agent's key list: `{ keys: [{ role: "fleet", hint, created_at }] }`, never the key. Fleet admin, signed in |
| `POST\|DELETE /api/fleets/:fleetId/api-keys/fleet` | A new fleet key (shown once, replaces the old), or revoke it. Fleet admin, signed in |
| `DELETE /api/agents?fleet=:fleetId` | Delete a fleet's agents, a page at a time. Fleet admin only |
| `POST /api/business-requests` | A signed-in account asks for a higher agent limit |
| `GET\|POST /api/wallet` | The caller's OpenRouter wallet / add a pasted key `{ key, connected? }`, checked with OpenRouter first and given a random nickname. A key already in the wallet is refused ("Key already imported"); `connected` (a key just made through OpenRouter's PKCE flow) also requires the key to carry a credit limit. At most `max_wallet_keys` |
| `DELETE /api/wallet/:id` | Remove a key, clearing it from every agent that holds it |
| `POST /api/wallet/starter` | The account's one starter key (`starter_key_cents` of credit); 409 once given, 404 when none is on offer |
| `POST /api/wallet/purchases` | Quote a new key: `{ amount, network, asset, payer }` → what to send, where, and the `amount_usd` + `fee_usd` = `total_usd` breakdown. `GET /api/wallet` lists the open `networks` (with each one's USDC contract) and `fee_bps` |
| `POST /api/wallet/purchases/:id/confirm` | `{ tx }`: read the payment back from the chain. 200 paid, 202 not final yet, 400 not a match, 409 already counted |
| `POST /telegram/webhook/:agentId` | One route per agent, because one bot per agent |
| `GET\|POST /whatsapp/webhook/:agentId` | WhatsApp's subscription handshake (`GET`) and deliveries (`POST`) |
| `POST /salts/pair` | A salts-tools computer starts pairing `{ name }`: returns `{ user_code, device_code, expires_in, interval }`. The user approves `user_code` in the browser |
| `POST /salts/pair/poll` | `{ device_code }`: `pending`, `gone`, or once approved `{ status: "approved", computer_id, credential }` (handed over once) |
| `PUT /salts/computer` | The computer's report, every 30 s, with its credential as bearer: `{ tunnel_url, gateway_token, tools, version }`. Every linked agent is brought in step (SearXNG URL and token, one MCP server per MCP tool, `Authorization: Bearer <gateway_token>`); answers `{ computer, agents, wanted }` |
| `DELETE /salts/computer` | The computer unpairs itself (`salts-tools disconnect`, `reset`); what it put on every agent is removed |
| `GET /api/salts/pair/:code` | Clerk. The pairing behind a code: `{ name, approved }` |
| `POST /api/salts/pair/:code` | Clerk. Approve; the computer is the caller's. `{ agent_ids }` (optional) serves those at once |
| `GET /salts/computer/agents` | Computer credential. Every agent the owner is a member of: `linked`, the tools on, and what is still to do on each (`todos`) |
| `PUT /salts/computer/agents/:agentId` | Computer credential. Serve the agent with exactly `{ tools }` on, synced at once |
| `DELETE /salts/computer/agents/:agentId` | Computer credential. Stop serving it; what the computer put there is removed |
| `POST /salts/computer/agents/:agentId/capability` | Computer credential. Switch on `{ flag }`, a capability a tool on there needs (not one the admin locked) |
| `PUT /salts/computer/agents/:agentId/headers` | Computer credential. `{ tool, headers }`: values for the header names that tool asks for, on its server there. Never sent back |
| `POST /searxng/:agentId/url` | salts-tools reports its tunnel address. Bearer token must match the agent's SearXNG token |
| `POST /searxng/:agentId/mcp` | salts-tools points the agent's MCP server `{ name }` at its tunnel `{ url }`: creates it with `Authorization: Bearer <token>`, or repoints one whose Authorization is already that token (409 otherwise). Same token proof |
| `GET /api/mcp/oauth/callback` | Where an MCP provider's OAuth sends the browser back |
| `GET /oauth/client.json` | Public. The Worker's OAuth client metadata document (CIMD); its URL is the Worker's client id at providers that support it |
| `GET /api/admin/settings` | The stored settings and what they still lack: `{ settings, missing, fields }`. Owner only, via `API_SECRET` |
| `PATCH /api/admin/settings` | Merge a patch: `{ <field>: value }`. No field can be unset. Owner only |
| `GET /api/admin/stats` | Deployment counts. Owner only |
| `GET /api/admin/users[/:email]` | Every address, paged and searchable, or one address with its limit and agents. Owner only |
| `POST /api/admin/business-account` | Set an account's agent limit: `{ email, agent_limit }`. Owner only |
| `GET /api/admin/business-requests`, `POST …/:id/approve`, `DELETE …/:id` | The queue of limit requests. Owner only |

## Agents

An agent is a bot, its settings, its tools and its conversations. Agents share nothing:
each has its own OpenRouter key, its own Telegram bot and WhatsApp number, its own MCP
servers, its own memories and its own sessions. Traffic to one never queues behind another.

That falls out of the object layout. Durable Object namespaces cannot be enumerated —
you can address an instance by name but not ask which instances exist — so there are
three layers of index:

- **`AgentDirectory`**, one well-known object, holding the list of agents. Names only.
- **`SessionRegistry`**, one per agent, holding everything that agent *is*: settings,
  credentials, MCP servers, memories, and the index of its sessions.
- **`SessionAgent`**, one per conversation, holding a transcript and its files.

`SessionAgent` is a single namespace for the whole Worker, so a session id carries the
agent that owns it: `<agentId>~<local>`. Two agents in the same Telegram chat would
otherwise both want `tg-123` and land on the same object. The prefix is also how a
session finds its agent — a Durable Object knows nothing about itself but its own name.

Every `/agents/session-agent/:sessionId/...` route therefore takes that whole prefixed
id, and needs no agent of its own in the path.

A **fleet** is a set of agents one address (the fleet admin) creates for other people,
one per address. The fleet holds a meta-settings document of its own, and each of its
agents gets a copy at creation and at every apply after that. The admin decides the
defaults and which of them users may change, but cannot open a user's agent.

## Who can open an agent

Each agent carries a list of email addresses in `AgentDirectory`. Everyone on it gets
the whole agent — its chats, its settings and its keys — so it is a list of owners, not
of guests.

At creation the list is exactly what was asked for: nothing is added to it, so an agent
created without your own address on it is one you cannot open. The create dialog puts
your address in the box for you, which makes leaving it out a deliberate act rather
than an oversight. Editing the list afterwards is different — the editor is kept on it,
because removing yourself would hand the agent to the remaining addresses and lock you
out of the page that could undo it. Either way the list may not end up empty: an agent
nobody is on is one nobody can get back into.

There is one way to be somebody here.

**A Clerk session token**, sent as `authorization: Bearer <token>`. The Worker verifies
its signature against Clerk's published keys and takes the address out of the verified
claims, so it is an address Clerk vouched for rather than one the caller typed. Only a
session token counts, meaning one that carries `sid`. Clerk signs OAuth access tokens for
third-party apps with the same keys, but those have no `sid` and sign nobody in. This is
the only identity a normal user of the app ever has, and it is the gate: everything
under `/api` and `/agents` refuses a caller it cannot identify.

**`x-api-secret`** opens the owner's admin routes (`/api/admin/*` and the other
owner-only operations). It names nobody: an `x-user-email` header is ignored, with or
without the secret, so the secret cannot be used to act as a user. Leave it unset and
the admin routes are closed.

**A fleet key** (`salt_fleet_<fleetId>_<secret>`, made by the fleet admin in the fleet's
settings) acts for the fleet admin on `/api/fleets/<fleetId>/agents…` only: finding the
fleet's agents by address, adding agents, and issuing those agents' own keys. It opens no
agent route, no other fleet, and neither the fleet's settings nor its own key. Only its
hash is stored; replacing or revoking it ends the old one at once.

An address not on an agent's access list is told the agent does not exist rather than
that it may not have it, however it was arrived at. Session routes are covered by the
same list — a session id names its agent.

`CLERK_ISSUER` is the exact `iss` your tokens carry —
`https://<subdomain>.clerk.accounts.dev` on a development instance,
`https://clerk.<your-domain>` on a production one. It is a public URL and the key set
under it is public too, so it is a plain `var` in `wrangler.jsonc` rather than a secret.
Production uses the production instance; staging and `wrangler dev` (via `.dev.vars`)
use the development one. The key set is fetched from `/.well-known/jwks.json` under it and
cached for the life of the isolate, with a 30s floor between refetches, and every
verified token is cached by hash until its own `exp`, so a stream that reconnects a
hundred times costs one signature check.

**The token has to carry the user's address, and Clerk does not put it there by
default.** This instance has a customised session token — Clerk dashboard → Sessions →
Customize session token — adding:

```json
{ "email": "{{user.primary_email_address}}" }
```

Without that claim the signature still verifies but there is no address in it, so the
caller is nobody and the call is refused. The claim is instance-wide configuration and
lives in the Clerk dashboard, not in this repo, so a new Clerk instance needs it added
by hand. The alternative is a JWT template that emits the same claim, named on the
frontend in `CLERK_JWT_TEMPLATE`; its tokens must keep the session's `sid` claim, or
the Worker refuses them.

## The Worker refuses to run unconfigured

`CLERK_ISSUER` has no unset case. A Worker without it does not serve a weaker version of
the API — it returns 503 to every request, naming what is missing, before it looks at
the method or the path. See `unconfigured()` in [src/server.ts](src/server.ts).

The reason is that it is what makes ordinary sign-in work at all. With no issuer no
signature can be checked, so no Clerk user can be identified and nobody could sign in.
Refusing to start is better than that.

`API_SECRET` is deliberately **not** required. It only opens the admin routes, and a
deployment without one simply has them closed.

Two layers, because the one that matters is the version that is already live:

- **`npm run deploy`** runs [scripts/preflight.mjs](scripts/preflight.mjs) first, which
  refuses if `CLERK_ISSUER` is missing or if it could not check at all, and says out
  whether `API_SECRET` is set, i.e. whether the admin routes are open. Secrets are listable but not readable, which is all this needs.
- **The Worker itself** refuses to serve, so a deploy made by running `wrangler deploy`
  directly still fails closed.

The same two layers apply to the [deployment settings](#deployment-settings): the
preflight runs `admin-cli check` and refuses while any setting is unset (exit 2, a live
Worker older than the settings route, is let through once), and the Worker returns 503
with `Deployment is missing default settings` until they are written. `npm run deploy` runs `admin-cli
init` after `wrangler deploy`. [docs/development.md](../docs/development.md#deployment-settings) has
the full sequence.

Set the admin key with `wrangler secret put API_SECRET`, or in `agent/.dev.vars` for
`wrangler dev`. The frontend does not hold it; `admin-cli` does.

Three routes are deliberately outside all of this:

- `POST /telegram/webhook/:agentId` — Telegram proves itself with the per-bot secret
  token it echoes back, and per-chat access is the bot's own whitelists.
- `GET /api/mcp/oauth/callback` — arrives from the provider's browser, carrying a state
  token instead of a header.
- `GET /oauth/client.json` — the client metadata document authorization servers fetch
  when the Worker connects to an MCP server with CIMD. Public, and the same for everyone.

MCP OAuth prefers CIMD (Client ID Metadata Documents): when a provider's authorization
server advertises `client_id_metadata_document_supported` and accepts public clients,
the Worker's client id is `<origin>/oauth/client.json`, and nothing is registered. Dynamic
client registration is the fallback. A client registered before the provider supported
CIMD moves over on its next connect. The scopes requested are the MCP server's own:
the `scope` in its 401 challenge, then its resource metadata's `scopes_supported`, and
the authorization server's list only when the MCP server names none.

MCP calls that get `429 Too Many Requests` are sent again after the `Retry-After` wait
(1 s when none is given), at most 5 times and within 30 s; past that the call fails
naming the wait. Swiggy's order tools (`place_food_order`, `checkout` on `mcp.swiggy.com` and
`mcp-staging.swiggy.com`) are never called from a turn (`src/session/orders.ts`). The call
is held: Salts reads the cart from Swiggy itself and emails the agent owner a 6-digit code
with the order (Cloudflare Email Service, binding `EMAIL`, sender `EMAIL_FROM`). A chat
message that is exactly that code is checked before any turn, on the web, the API and every
channel. The model never sees it. On a match Salts calls the tool with the held arguments and
the turn runs with a note saying what Swiggy replied. Only the code's hash is stored. It
works once, for 10 minutes, and 5 wrong tries cancel the order. A different order needs a
new code. The `swiggy_live_orders` setting (admin-cli Defaults, shipped as 0) decides
whether a correct code really sends the order: at 0 the whole flow runs but nothing is sent
to Swiggy, and the agent is told it was a test. `wrangler dev` only logs the email (the code is in the console). Sending needs
salts.dev onboarded under Email Service in the Cloudflare dashboard.

## Commands

A message that is nothing but a bang command is handled before a turn starts, the same
in the browser, Telegram and WhatsApp: `!new`, `!clear`, `!delete`, `!stop`, `!unstick`,
`!compact`, `!mcp <name>` (switches that server off if it is on, on if it is off, and
says which; switching on turns every tool on and re-reads the list), and `!model <nickname>`, which
sets the agent's model to the offered one whose label holds the nickname in brackets
(refused when meta locks `model`). Bare `!model` names the current model and lists the nicknames and `!mcp` lists the
agent's MCP servers with the command that flips each. `!help` explains sessions and lists
every command; `!new` and `!clear` point at it. In the web app the composer handles `!new`
and `!clear` itself (`onStartOver` in `Chat.tsx`): the same create and delete calls as the
sidebar, then the new session opens. A browser session that reaches the Worker with either
(the API) is told it has no chat to move. `!settings` links the agent's settings page
under `APP_URL` (a `var` in `wrangler.jsonc`; unset, it says there is none). `!docs` lists
the user guide's pages (and links it under `APP_URL`); `!docs <page>` sends one page's
markdown. See [`src/commands.ts`](src/commands.ts).

The guide is bundled from `frontend/content/guide/*.md` into `src/guide.json` by
`scripts/guide.mjs`, which `npm run dev|typecheck|test` run first; the JSON is generated and
not committed.

The model can run the same commands through the always-on `run_command` tool
([`src/session/command-tool.ts`](src/session/command-tool.ts)): `docs`, `help`, `settings`
(link plus model and MCP lists), `mcp` (with a name, the same toggle), `model`, and `new`,
`clear`, `compact`. Its description is the only thing the model is told about Salts itself:
it reads the guide on demand, so nothing is added to the system prompt. `new`, `clear` and
`compact` change the session the turn runs in, so they are queued on the turn and run once
the reply is out (appended to it in the browser, a separate message in a chat); a turn that
fails or is stopped drops them. `stop`, `unstick`, `delete` and `oom` are not offered.

Each user message reaches the model prefixed with when it was sent (`[Sent YYYY-MM-DD
HH:MM UTC]`, from the time its turn opened), not today's date in the system prompt: a
fixed stamp per message keeps earlier turns, and the prompt, identical and cached.

## Capabilities

Capabilities are what the agent can *do* beyond writing text. Each one is switched on
under **Capabilities** in the frontend, and starts at the value in the `config_defaults`
deployment setting. The metadata in [`src/capabilities.ts`](src/capabilities.ts) is what
that page renders, so a new capability needs no frontend change.

| Capability | Needs | Tools |
|---|---|---|
| Web search | Brave Search API key, or a SearXNG URL and token (see [salts-tools](../salts-tools/README.md)) | `web_search` |
| Read a URL | — | `fetch_url` |
| YouTube summaries | — (summarized by the agent's model; optional video-capable `youtube_model` for videos without captions) | `youtube_summary`, `youtube_search`, `search_files` |
| File ingest | — | `search_files` |
| Image input | a multimodal model | — |
| Image generation | an OpenRouter image model (one that takes image input, to edit images by id via `image_ids`) | `generate_image` |
| Audio input | a transcription model | `transcribe_audio` |
| Voice notes | a text-to-speech model (OpenRouter `/audio/speech`, `pcm` output); Telegram or WhatsApp | `send_voice_note` |
| Schedule tasks | — | `schedule_task`, `list_scheduled_tasks`, `cancel_scheduled_task` |
| Telegram | bot token (the username is read from Telegram on save), whitelists | — |
| WhatsApp | a Meta app and number ([docs/whatsapp-setup.md](../docs/whatsapp-setup.md)) | — |
| MCP servers | the server's URL, or a catalogue template | the server's own |
| Private Memory | — | `remember`, `recall` |
| User lists | — | `create_list`, `read_list`, `add_to_list`, `edit_list_item`, `remove_from_list`, `delete_list` |
| Google Calendar | the deployment's Google OAuth client; the user connects their Google account | `list_calendars`, `list_calendar_events`, `create_calendar_event`, `update_calendar_event`, `delete_calendar_event` |
| Wallet | networks (RPC URL and tokens) for balances and sends | `wallet_address`, `wallet_balance`, `wallet_transfer`, `send_transaction`, `sign_evm_transaction`, `sign_evm_typed_data`, `sign_solana_transaction` |

**User lists** are kept per account, not per agent: one `UserLists` Durable Object per owner
(the agent's `admin_email`), so every agent that account owns, in every session, reads and
writes the same lists. While the capability is on, each turn's system prompt names the lists
and how many entries each holds (entries are read with `read_list`), along with standing
instructions on when to use them; while it is off nothing is loaded and the tools are not
offered. The files view shows the lists above the chat's own files. Ceilings are the
`max_user_lists`, `max_list_items` and `max_list_item_chars` deployment settings.

Lists used to have a second kind, `sheet` (a small spreadsheet). Sheets were removed; the
`drop-sheets` migration deletes every stored sheet and its rows, and drops the columns and
table only sheets used.

**Google Calendar** connects one Google account per agent over OAuth (PKCE, offline
access) and calls the Calendar REST API with its token. Google takes neither CIMD nor
dynamic registration, so the deployment holds one OAuth client: create a **Web
application** client in Google Cloud Console with the Calendar API enabled, add
`https://<worker>/api/google/oauth/callback` as an authorized redirect URI (for
production, staging and `http://localhost:8788` as needed), and set
`wrangler secret put GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` (per environment; in
`agent/.dev.vars` for `wrangler dev`). Unset, the capabilities page shows the capability as
not set up. Scopes are `calendar.events` and `calendar.calendarlist.readonly`; both are
sensitive, so until the consent screen is verified by Google, only the project's test users
can connect. Tokens live in the registry's `google_calendar` table, never on `config`, and
are refreshed there (one refresh per agent at a time); a refused refresh ends the connection.
Routes: `GET /api/agents/:id/google-calendar` (the connected account, never a token),
`POST .../google-calendar/connect { return_to }` → `{ authorize_url }`, and
`POST .../google-calendar/disconnect`, which also revokes the token at Google. Google's
redirect lands on `GET /api/google/oauth/callback`, outside the identity gate (the state
parked on the agent is the proof), and goes back to `return_to` with `gcal_connected` or
`gcal_error`.

**Google Sheets** (`cap_google_sheets`, a preview: switchable, but its tools are not built
yet, so the model is never told of it) connects the user's own Google account per agent
with the single scope `drive.file` (non-sensitive: only files the app created). It has its
**own** OAuth client so the Calendar consent screen is never touched: a **Web application**
client with the Drive and Sheets APIs enabled, authorized redirect URI
`https://<worker>/api/google/sheets/oauth/callback` (plus `http://localhost:8788/...` for
`wrangler dev`), set as `GOOGLE_SHEETS_CLIENT_ID` and `GOOGLE_SHEETS_CLIENT_SECRET`. The
connected address is read from Drive's `about` endpoint. Tokens live in the registry's
`google_sheets` table and refresh as Calendar's do. Routes mirror Calendar's under
`/api/agents/:id/google-sheets` (`gsheets_connected` / `gsheets_error` on the way back), and
`GET` also returns the agent's **Analyst Sandbox**: `state` (`running` / `sleeping`), the
owner account's `used_minutes` this month, `quota_minutes` (`sandbox_quota_minutes`) and
`resets_at` (midnight UTC on the first of next month). Sandbox time is one pool per account,
kept in the directory's `sandbox_usage` table by account and month, so every agent an
account owns draws from the same minutes. The sandbox limits are the `sandbox_quota_minutes`,
`sandbox_idle_seconds`, `sandbox_run_seconds` and `sandbox_instance` deployment settings.

**Analyst Sandbox** (`src/sandbox/`): one `AnalystSandbox` Durable Object per agent (by agent
id), each with a Cloudflare container (`sandbox/Dockerfile`: Python 3.12, pandas 2.x, openpyxl,
gspread, all at exact versions so a rebuild never changes what pipelines run on) started on demand with `ctx.container`. The lifecycle (`lifecycle.ts`) starts the
container on the first command if the owner account has minutes left, on the
`sandbox_instance` size, with no internet and a hard timeout of the month's remaining
minutes; restores `/workspace` from R2 (`SANDBOX_WORKSPACES`, via the SDK's
`DirectoryBackup`) on every start and saves it after every write or command (a restore
that fails stops the container and refuses the call, so an empty workspace is never saved
over the backup; the image has no `/workspace`, as overlayfs will not swap a directory from
an image layer); runs each
command under `sandbox_run_seconds`; and stops the container after `sandbox_idle_seconds`
of quiet (a DO alarm), charging the awake time to the account's pool. A project run and a
delete stop it as soon as they have read what they need: measured on staging, a start with
restore takes about a second, while the idle window was about 80% of the time charged. A container the
platform stopped on its own is charged only up to its idle window plus a safety margin.
Deleting an agent wipes its sandbox and saved workspace.

**Google Sheets projects** (`src/sandbox/projects.ts`, tools in `src/google-sheets-tools.ts`):
a project is a folder `/workspace/<slug>` holding the user's files under `data/` and
`pipeline.py`, the project's source of truth, plus a Google Sheet in the user's Drive, and
a brief, its Info (Markdown kept in the project record: what the business is, what the user
wants to keep an eye on, how things are counted), which the agent fills in when a project
starts and reads before deciding what a vague ask ("are we getting more returns lately?")
needs. The agent only knows projects from the sandbox Durable Object's own records
(`project:<slug>`), never from Drive. Tools: `create_project` (folder, a starter pipeline
that loads every file in `data/` into a tab, the sheet, a template Info, then any chat files
named in `files`), `list_projects` (each project with its Info), `edit_project_info`,
`add_project_file` (a workbook or CSV shared in the chat), `edit_pipeline` (saves
`pipeline.py` and runs it), `run_project` (runs it unchanged), `delete_project` (the sheet
to the user's Drive trash first, then the folder and record, so a refused token changes
nothing; a folder left behind would hand old files to a new project of the same name) and
`read_output`. The common
ask, analysing a shared file, takes two tool rounds: `create_project`, then `edit_pipeline`,
so it fits in `max_tool_rounds`. A run runs `/opt/salts/runner.py` (baked into the image), which executes
`pipeline.py` and writes each entry of its `outputs = {"Tab": DataFrame}` as a JSON grid to
`/tmp/salts-out/<slug>/` (outside the saved workspace), refusing past
`sandbox_max_output_cells`, plus `findings.json` and `dashboard.json` (the pipeline's
`dashboard = [KPI(...), Chart(...)]`, checked against the output tabs' columns and capped at
`sandbox_max_dashboard_widgets`). The Durable Object reads them back, adds the About, Dashboard and Info tabs
(`sandbox/tabs.ts`),
stores the run in R2 (`SANDBOX_WORKSPACES`, `sheet-runs/<agent>/<slug>/<run>.json`) and puts
`{agent, project, run}` on the `SHEET_UPDATES` queue, then answers: the tool call never
waits on Google. The queue handler (`sandbox/sheet-updates.ts`) has the agent's sandbox
write the run with the user's token from the registry (refreshed once if Google refuses
it) via `sheet-writer.ts`: only tabs whose data hash changed are rewritten and formatted
(header row with a bottom rule and number headers on the right, column number formats,
widths sized to the longest value shown), in at most four calls whatever their
number; tabs no output names are dropped; text starting with `=` is written as text, never
as a formula. A run a newer one replaced is skipped, one project's writes never overlap
(a second is retried), and a failed write is retried by the queue (`max_retries` 5). The
project records where its sheet stands (updating, up to date, or the last failure), which
`list_projects` and `read_output` tell the model. Each environment needs its queue:
`wrangler queues create salt-agent-sheet-updates` (and `-staging`).

The sheet reads like one built by hand. An About tab comes first, an index laid out as a
page (a 180px label column and a 640px wrapped text column, the title at 18pt, section rows
shaded, the explanation in grey last; `aboutTab` marks each row's style and `sheet-writer.ts`
applies it): last run (in the agent's `time_zone`, UTC when unset), then each tab with what
it shows and its numbered steps. Then the Dashboard, when the pipeline has one
(`sandbox/dashboard.ts`): KPI tiles one per 200px column (label in grey, the number at 22pt
in its format, the change in green or red as "+21.4% vs previous") and native Sheets charts
(`addChart`: line, column, bar, pie, area, scatter) whose ranges point at the output tabs,
580×340px in a two-column grid under the tiles; the tab's old charts are deleted before the
new ones are added, and it is redrawn whenever a tab its charts point at is. Then the Info
tab: the brief (`## ` headings as sections, `- ` lines as bullets, the template's
parenthesised hints left out), then the pipeline's `findings` (3 to 5 plain sentences, each
naming its tab, computed in pandas so they stay true on a rerun) under "What we found". Next, a `<sheet> (data)` tab for every sheet of every file in `data/`, written
by the runner whatever the pipeline does. Then the pipeline's outputs, computed in pandas
and written as values. `sandbox/salts.py` (on the image at `/opt/salts`) gives pipelines
`raw()` (a data tab's table), `KPI(label, value, change, format)` and `Chart(kind, tab, x, y, title)`
for the Dashboard, and `Tab(df, about, formats, steps, notes)`: what a tab
answers, its column formats, the plain-word steps that make it (listed in About), and per
column how it is worked out (a note on the header cell; a note for a missing column fails
the run). Every column of every tab, data tabs included, gets a number format from its
header and values (`salts.infer_format`): dates by dtype, counts as integers, years and
ids `plain` (no thousands separator), shares and rates as percentages when the values are
fractions, money as `currency`, other integers and decimals by shape. `formats=` only
overrides a guess (`integer` on a year or id column still shows plain). `currency` alone shows no symbol (the sheet's locale would otherwise
pick one that may not be the data's); `currency:INR`, or any ISO code, shows that
currency's. The inference has its own tests:
`uv run --with pandas==2.3.3 --with pytest pytest sandbox` from `agent/`. The model is told to build one step at a time: the smallest sheet that answers
the question, no duplicate tabs, and the next step offered in its reply. An output may not take the name About or an uploaded file's data
tab name. The runner shows each warning once, so a warning raised per row never buries the
error. The token never goes with the sandbox's files or into the
container, which has
no internet. A run's report gives the model each tab's header and first
`sandbox_preview_rows` rows, so it can describe results without another call;
`read_output` reads a page (`sandbox_output_page_rows`) of a tab from the sheet for rows past
those. Each agent holds at most `sandbox_max_projects` projects.

Building and running it needs Docker: `wrangler deploy` and `wrangler dev` build the image
(wrangler ≥ 4.176 for the container `images` field). Each environment needs its workspace
bucket before its first deploy (`salt-agent-sandbox`, `salt-agent-sandbox-staging`). The
test pool's bundled wrangler predates that field, so `vitest.config.ts` hands the pool a
copy of `wrangler.jsonc` without `containers` (`vitest.wrangler.json`, generated each run,
git-ignored); in tests the Durable Object has no container, and the lifecycle is tested
against a fake one.

**Tool capabilities** hand the model functions it may call. A turn runs up to `max_tool_rounds`
tool rounds (a deployment setting) — call, run, feed the results back — before it must answer, on both the streaming
and non-streaming paths. **Input capabilities** change what a turn may carry in: images
become `image_url` parts, and audio is transcribed by the `transcribe_audio` tool when the
words matter, with the transcript cached so the model only ever sees text.

Documents stay out of the conversation. A PDF is parsed once and the message only names it;
text files sit in the workspace. `search_files` ([`src/session/search.ts`](src/session/search.ts))
cuts every document in the chat (text files, parsed PDFs, voice-note and YouTube transcripts)
into ~1,200-character passages and ranks them two ways, merged by reciprocal rank fusion:
BM25 on the words (close spellings count for less, since captions misspell names), and
cosine similarity of embeddings from the `embedding_model` deployment setting (OpenRouter,
billed to the agent's key; `baai/bge-m3` by default, which is multilingual). A passage is
embedded once and its vector kept in the session's `embeddings` table; each search embeds
only the query. If embedding fails, the word ranking stands alone. With `file` and `part`
it reads a document in order instead.
`youtube_summary` keeps each transcript it reads as a text file in the chat for this.

Memory is agent-wide rather than per session, and never shared between agents: a fact worth keeping ("I use pnpm") is worth
keeping in the next session too. Recent memories are injected into the system prompt, so
the model can use what it knows without spending a round trip to discover that it knows
it.

MCP servers are the one capability the owner normally builds out themselves, and meta
settings can take that back: `mcp.user_servers` decides whether the capabilities page
may add a server, rename one, repoint one or remove one. Off leaves the list to the meta
dialog — the owner can still switch a server off, choose which of its tools the agent
may call and approve its OAuth, because that is using what they were given rather than
changing what it is. The Worker refuses the difference on `/api/agents/:agentId/mcp`;
the meta dialog passes `?meta=1` to say the call is coming from the page that owns the
setting, the same bypass a locked config column gets on the meta route.

`in_groups` on a server (on by default; the card's **Use in Telegram groups** switch)
decides whether a Telegram group or supergroup session sees it: `loadConfig` drops the
servers switched off for groups when the session's own row says it is one, so their
tools, instructions and uploads never reach that turn. Private chats, WhatsApp and the
browser are unaffected. `!mcp` marks a server that is off for groups.

A server's `instructions` (from its `initialize` answer) are cached with its tools on
every sync and put in the system prompt, one section per connected server. Tool
descriptions say what one call does; the instructions say the order a task takes, which
weaker models get wrong without them. A server synced before this needs one refresh.

A tool that takes `upload_id`, called without one, that fails is called once more with
the one PDF, workbook or CSV the user's latest file-carrying message had: some models
will not copy an id even when handed it. With several such files, the failure instead
lists `upload_id="attachment:<id>"` for each.

Two guards for models that loop. A tool call repeated in one turn with the same
arguments as an earlier successful one is not run; it fails with "already called, use
the result above", so three in a row end the turn with an explanation. The step that must
then answer (and the last tool round) is sent no tools at all, not only `tool_choice:
"none"`: a model that still sees its tools writes the call out as text in its own markup.
Anthropic models keep theirs, since Anthropic refuses tool history with no tools defined.
Any tool call a model still writes out as text (GLM's `<tool_call>…`, DeepSeek's DSML) is
cut from the stream, the stored reply and chat replies; a reply that was nothing else
says it stopped. A turn that ran out of tool rounds ends with a line saying to send
"continue".

The wallet is one secret per agent: 32 random bytes drawn the first time the capability
is used, kept in the registry's own `chain_wallet` table (never a `config` column, so no
config read, copy or redaction path can carry it). The same bytes are the secp256k1 key
behind the EVM address and the ed25519 seed behind the Solana address
([`src/chain-wallet.ts`](src/chain-wallet.ts)). The sign tools return a signed transaction or a
signature for `send_transaction` or an MCP server to send. `GET /api/agents/:agentId/chain-wallet`
returns the two addresses and the networks for the capabilities page; nothing returns the
key. Balances need no MCP server: the owner lists networks per chain (name, RPC URL,
native symbol, optional explorer URL, tokens with address and decimals) from the gear on each address, stored as
one JSON list in the registry's `chain_networks` table and capped by the
`max_chain_networks` and `max_chain_tokens` settings ([`src/chain-networks.ts`](src/chain-networks.ts)).
`wallet_balance` calls that RPC directly; Solana tokens are read per token program and
filtered by mint, because public RPCs refuse the `mint` filter. `wallet_transfer`
builds, signs and broadcasts a transfer of the native coin or a tracked token over the
same RPC ([`src/chain-send.ts`](src/chain-send.ts)): on EVM an EIP-1559 transaction
(legacy gas price where the chain has no base fee) with an ERC-20 `transfer` for tokens;
on Solana a SystemProgram transfer, or a token `TransferChecked` after an idempotent
create of the recipient's associated token account. `send_transaction` broadcasts an
already signed transaction (0x hex on EVM, base64 on Solana). Both return once the RPC
accepts the transaction, with an explorer link when the network has one. Anyone who
can chat with the agent can ask it to send or sign, so a wallet should hold only what
the owner can afford to lose.

Scheduled tasks use the Agents SDK's own scheduling (`schedule`/`getSchedules`), so they
survive eviction. A scheduled turn writes into the transcript like any other, and bills
like any other: the object wakes up to run it.

**API keys are stored in the registry's SQLite in plain text.** They are redacted on the
way out — a saved key reads back as `••••••••`, and sending that mask back means "leave
it alone" — but anyone with access to the Durable Object can read them. Move them to
Worker secrets or an encrypted store before this handles anyone else's keys.

## Costs

Token cost is reported per message, because OpenRouter returns it in the response.

**Cloudflare's costs are deliberately not measured here.** Counting your own requests and
wall clock from inside a Durable Object gives the wrong answer and costs a row write per
request to maintain. Cloudflare's GraphQL Analytics API reports the units it actually
bills.

See [docs/cloudflare-durable-object-costs.md](../docs/cloudflare-durable-object-costs.md)
for what each charge means, the exact queries and field names, and the traps — the
key-value field names that silently return zero on SQLite-backed objects being the worst.
