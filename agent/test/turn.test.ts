import { SELF, env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  COST_PER_TURN,
  FAILLOOP_REPLY,
  INVENTED_TOOL,
  LEAK_PREFIX,
  LEAKED_DSML,
  MCP_MEDIA_TOOL,
  MCP_INSTRUCTIONS,
  MCP_TOOLS,
  MCP_UPLOAD_TOOL,
  MOCK_XLSX_TEXT,
  PDF_PARSED_TEXT,
  TOOLLOOP_REPLY,
  replyTo,
} from "./openrouter-mock";
import { GUIDE, guidePage } from "../src/guide";
import { EMPTY_MCP_SERVER, agentIdOf } from "../src/registry";
import {
  chatReply,
  NO_ANSWER,
  OUT_OF_ROUNDS,
  stripToolMarkup,
  toolMarkupFilter,
} from "../src/session/format";
import { codeHash } from "../src/session/orders";
import type { SessionHost } from "../src/session/types";
import { signedIn } from "./clerk";
import { SHIPPED } from "./shipped";

/**
 * A whole turn, end to end.
 *
 * This is the suite the rest of the tests could not reach: the real `SessionAgent`,
 * the real Think integration, the real AI SDK client, the real transcript and usage
 * writes — with only OpenRouter replaced, by `outboundService` in vitest.config.ts.
 * Nothing in `src/` knows a test is running.
 *
 * What it buys: "the agent answers" stops being something only a human clicking
 * around can confirm. A refactor that breaks the turn loop, loses the transcript,
 * stops banking spend, or swallows a provider error now fails here rather than in
 * production.
 */

const BASE = "https://worker.test";

const someone = (label = "user") => `${label}-${crypto.randomUUID().slice(0, 8)}@x.com`;

function as(email: string, init: RequestInit = {}) {
  return {
    ...init,
    headers: {
      "content-type": "application/json",
      ...signedIn(email),
      ...(init.headers as Record<string, string> | undefined),
    },
  };
}

/** An agent with a session, ready to be talked to. */
async function chatFixture(key = "sk-fake-but-valid") {
  const email = someone("member");
  const agent = (await (
    await SELF.fetch(
      `${BASE}/api/agents`,
      as(email, {
        method: "POST",
        body: JSON.stringify({
          name: "Test Agent",
          allowed_emails: email,
          openrouter_api_key: key,
        }),
      })
    )
  ).json()) as { id: string };

  const session = (await (
    await SELF.fetch(
      `${BASE}/api/agents/${agent.id}/sessions`,
      as(email, { method: "POST", body: JSON.stringify({ title: "Chat" }) })
    )
  ).json()) as { id: string };

  return { email, agentId: agent.id, sessionId: session.id };
}

function say(sessionId: string, email: string, message: string) {
  return SELF.fetch(
    `${BASE}/agents/session-agent/${sessionId}/chat`,
    as(email, { method: "POST", body: JSON.stringify({ message }) })
  );
}

function transcript(sessionId: string, email: string) {
  return SELF.fetch(`${BASE}/agents/session-agent/${sessionId}/messages`, as(email));
}

/** The agent's own registry object, for the state a turn is supposed to have moved. */
const registryFor = (agentId: string) =>
  env.SessionRegistry.get(env.SessionRegistry.idFromName(agentId));

describe("a turn", () => {
  it("answers", async () => {
    const { sessionId, email } = await chatFixture();
    const res = await say(sessionId, email, "hello");
    expect(res.status).toBe(200);
    expect(((await res.json()) as { reply: string }).reply).toBe(replyTo("hello"));
  });

  it("writes both sides into the transcript", async () => {
    const { sessionId, email } = await chatFixture();
    await say(sessionId, email, "hello");
    const body = (await (await transcript(sessionId, email)).json()) as {
      messages: { role: string; content: string }[];
    };
    expect(body.messages.map((m) => [m.role, m.content])).toEqual([
      ["user", "hello"],
      ["assistant", replyTo("hello")],
    ]);
  });

  it("keeps the transcript across turns, in order", async () => {
    const { sessionId, email } = await chatFixture();
    await say(sessionId, email, "first");
    await say(sessionId, email, "second");
    const body = (await (await transcript(sessionId, email)).json()) as {
      messages: { role: string; content: string }[];
    };
    expect(body.messages.map((m) => m.content)).toEqual([
      "first",
      replyTo("first"),
      "second",
      replyTo("second"),
    ]);
  });

  it("reports what the turn cost", async () => {
    const { sessionId, email } = await chatFixture();
    const body = (await (await say(sessionId, email, "hello")).json()) as {
      _meta: { request: { cost_usd: number } };
    };
    expect(body._meta.request.cost_usd).toBeCloseTo(COST_PER_TURN);
  });

  it("records token usage against the reply", async () => {
    const { sessionId, email } = await chatFixture();
    await say(sessionId, email, "hello");
    const body = (await (await transcript(sessionId, email)).json()) as {
      messages: { role: string; prompt_tokens: number; completion_tokens: number }[];
    };
    const reply = body.messages.find((m) => m.role === "assistant")!;
    expect(reply.prompt_tokens).toBeGreaterThan(0);
    expect(reply.completion_tokens).toBeGreaterThan(0);
  });

  it("banks the cost against the agent's month", async () => {
    const { sessionId, email, agentId } = await chatFixture();
    await say(sessionId, email, "hello");
    // The session spent it; the registry is where "what has this agent spent" lives,
    // and the gate in front of every turn reads it from there.
    expect(await registryFor(agentId).spendThisMonth()).toBeCloseTo(COST_PER_TURN);
  });

  it("accumulates spend across turns", async () => {
    const { sessionId, email, agentId } = await chatFixture();
    await say(sessionId, email, "one");
    await say(sessionId, email, "two");
    expect(await registryFor(agentId).spendThisMonth()).toBeCloseTo(COST_PER_TURN * 2);
  });

  it("keeps two agents' spend apart", async () => {
    const first = await chatFixture();
    const second = await chatFixture();
    await say(first.sessionId, first.email, "hello");
    expect(await registryFor(first.agentId).spendThisMonth()).toBeCloseTo(COST_PER_TURN);
    expect(await registryFor(second.agentId).spendThisMonth()).toBe(0);
  });

  it("names the session from the first exchange", async () => {
    const { sessionId, email, agentId } = await chatFixture();
    await say(sessionId, email, "hello");
    // The title is a second, non-streamed model call; that it happens at all is the
    // thing worth pinning, since nothing else would notice if it stopped.
    const session = await registryFor(agentId).get(sessionId);
    expect(session?.title).toBeTruthy();
  });
});

describe("tools inside a turn", () => {
  it("runs a tool the model calls and answers with its result", async () => {
    const { sessionId, email } = await chatFixture();
    const res = await say(sessionId, email, "!!toolcall please list the workspace");
    expect(res.status).toBe(200);
    // Two legs: the model asks for `list`, the agent runs it, the model answers. A
    // break anywhere in that chain shows up as the wrong reply here.
    expect(((await res.json()) as { reply: string }).reply).toBe("I listed the workspace.");
  });

  it("records the tool step on the reply", async () => {
    const { sessionId, email } = await chatFixture();
    await say(sessionId, email, "!!toolcall list it");
    const body = (await (await transcript(sessionId, email)).json()) as {
      messages: { role: string; steps: string }[];
    };
    const reply = body.messages.find((m) => m.role === "assistant")!;
    expect(reply.steps).toContain("list");
  });

  it("records a tool that returned a failure as failed", async () => {
    const { sessionId, email, agentId } = await chatFixture();
    await SELF.fetch(
      `${BASE}/api/agents/${agentId}/config`,
      as(email, { method: "PATCH", body: JSON.stringify({ cap_scheduled_tasks: 1 }) })
    );
    await say(sessionId, email, "!!failloop schedule_task");
    const body = (await (await transcript(sessionId, email)).json()) as {
      messages: { role: string; steps: string }[];
    };
    const reply = body.messages.find((m) => m.role === "assistant")!;
    const tools = (
      JSON.parse(reply.steps) as { kind: string; tools?: { ok: boolean }[] }[]
    ).flatMap((s) => s.tools ?? []);
    expect(tools.length).toBeGreaterThan(0);
    expect(tools.every((t) => !t.ok)).toBe(true);
  });
});

describe("a reply as a chat gets it", () => {
  it("cuts tool calls a model wrote out as text", () => {
    const leaked =
      "Here it is.<tool_call>mcp_analyst_breakdown<arg_key>cell</arg_key><arg_value>C93</arg_value></tool_call>";
    expect(chatReply(leaked, false)).toBe("Here it is.");
    expect(chatReply("<tool_call>mcp_analyst_breakdown<arg_key>cell</arg_key><arg_va", false)).toBe(
      NO_ANSWER
    );
  });

  it("cuts DeepSeek's DSML tool calls", () => {
    expect(chatReply(`${LEAK_PREFIX}\n\n${LEAKED_DSML}`, false)).toBe(LEAK_PREFIX);
    expect(chatReply(LEAKED_DSML, false)).toBe(NO_ANSWER);
    expect(chatReply("", false)).toBe("");
  });

  it("cuts markup that arrives a character at a time", () => {
    // Streamed deltas can split an opener anywhere; none of it may reach the browser.
    const text = `Before. ${LEAKED_DSML} After.`;
    const filter = toolMarkupFilter();
    const out = [...text].map((ch) => filter.push(ch)).join("") + filter.flush();
    expect(out).toBe("Before.  After.");
    expect(filter.dropped).toBe(true);
  });

  it("leaves text that only looks like the start of markup", () => {
    expect(stripToolMarkup("a < b and <tool")).toBe("a < b and <tool");
    expect(stripToolMarkup("x <｜tool▁calls▁begin｜>y<｜tool▁calls▁end｜> z")).toBe("x  z");
  });

  it("says how to go on when the turn ran out of rounds", () => {
    expect(chatReply("Let me look at the sheet.", true)).toBe(
      `Let me look at the sheet.\n\n${OUT_OF_ROUNDS}`
    );
    expect(chatReply("<tool_call>breakdown", true)).toBe(OUT_OF_ROUNDS);
    expect(chatReply('Two sections left. Say "continue" to carry on.', true)).toBe(
      'Two sections left. Say "continue" to carry on.'
    );
    expect(chatReply("Done.", false)).toBe("Done.");
  });
});

describe("tool results in later turns", () => {
  /** The history the model was sent with the message carrying `token`, by role, as text. */
  async function historyFor(token: string, role = "assistant") {
    const [request] = (await (
      await fetch(`https://openrouter.ai/__requests?contains=${token}`)
    ).json()) as { messages: { role: string; content?: unknown }[] }[];
    return request.messages
      .filter((m) => m.role === role)
      .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)));
  }

  it("carries what an earlier reply's tools were given and returned", async () => {
    const { sessionId, email } = await chatFixture();
    await say(sessionId, email, "!!toolcall list it");
    const token = `next-${crypto.randomUUID().slice(0, 8)}`;
    await say(sessionId, email, token);
    const next = (await historyFor(token, "user")).find((m) => m.includes(token))!;
    expect(next).toContain("[Record of the tools your previous reply called");
    expect(next).toContain('- list({\\"path\\":\\"/\\"}) →');
  });

  it("keeps the record out of the reply, so a model never copies it as text", async () => {
    const { sessionId, email } = await chatFixture();
    await say(sessionId, email, "!!toolcall list it");
    const token = `next-${crypto.randomUUID().slice(0, 8)}`;
    await say(sessionId, email, token);
    const [earlier] = await historyFor(token);
    expect(earlier).toBe("I listed the workspace.");
  });

  it("leaves failed calls out", async () => {
    const { sessionId, email, agentId } = await chatFixture();
    await SELF.fetch(
      `${BASE}/api/agents/${agentId}/config`,
      as(email, { method: "PATCH", body: JSON.stringify({ cap_scheduled_tasks: 1 }) })
    );
    await say(sessionId, email, "!!failloop schedule_task");
    const token = `next-${crypto.randomUUID().slice(0, 8)}`;
    await say(sessionId, email, token);
    const [earlier] = await historyFor(token);
    expect(earlier).toBe(FAILLOOP_REPLY);
  });
});

describe("tools that keep failing", () => {
  /** The streamed legs of a `!!failloop` turn, by the token its message carried. */
  async function legs(token: string) {
    const requests = (await (
      await fetch(`https://openrouter.ai/__requests?contains=${token}`)
    ).json()) as {
      stream?: boolean;
      tool_choice?: unknown;
      tools?: unknown[];
      messages: { role: string; content?: unknown }[];
    }[];
    return requests.filter((r) => r.stream);
  }

  it.each([
    ["a tool that returns its failure", "schedule_task", "Tool schedule_task failed"],
    ["a tool the turn does not have", INVENTED_TOOL, "unavailable tool"],
  ])("stops after three failures in a row and says so: %s", async (_, tool, error) => {
    const { sessionId, email, agentId } = await chatFixture();
    const enabled = await SELF.fetch(
      `${BASE}/api/agents/${agentId}/config`,
      as(email, { method: "PATCH", body: JSON.stringify({ cap_scheduled_tasks: 1 }) })
    );
    expect(enabled.ok).toBe(true);
    const token = `failloop-${crypto.randomUUID().slice(0, 8)}`;
    const res = await say(sessionId, email, `!!failloop ${tool} ${token}`);
    expect(((await res.json()) as { reply: string }).reply).toBe(FAILLOOP_REPLY);

    const sent = await legs(token);
    // Three failing calls, then one step that may not call tools.
    expect(sent).toHaveLength(4);
    expect(sent.slice(0, 3).every((r) => r.tool_choice !== "none" && r.tools?.length)).toBe(true);
    // Sent no tools at all: a model that still sees them writes the call out as text.
    expect(sent[3].tools ?? []).toEqual([]);
    const results = sent[3].messages.filter((m) => m.role === "tool");
    expect(results).toHaveLength(3);
    expect(JSON.stringify(results)).toContain(error);
    expect(JSON.stringify(sent[3])).toContain("3 tool calls in a row have failed");
  });
  it("keeps an Anthropic model's tools on the step that must answer", async () => {
    // Anthropic refuses a request whose history holds tool calls but defines no tools.
    const { sessionId, email, agentId } = await chatFixture();
    const patched = await SELF.fetch(
      `${BASE}/api/agents/${agentId}/config`,
      as(email, {
        method: "PATCH",
        body: JSON.stringify({ cap_scheduled_tasks: 1, model: "anthropic/claude-sonnet-4.5" }),
      })
    );
    expect(patched.ok).toBe(true);
    const token = `failloop-${crypto.randomUUID().slice(0, 8)}`;
    await say(sessionId, email, `!!failloop schedule_task ${token}`);
    const sent = await legs(token);
    expect(sent).toHaveLength(4);
    expect(sent[3].tool_choice).toBe("none");
    expect(sent[3].tools?.length).toBeGreaterThan(0);
  });
});

describe("running out of tool rounds", () => {
  it("answers on the last round instead of ending the turn on a tool call", async () => {
    const { sessionId, email } = await chatFixture();
    const token = `toolloop-${crypto.randomUUID().slice(0, 8)}`;
    const res = await say(sessionId, email, `!!toolloop ${token}`);
    expect(((await res.json()) as { reply: string }).reply).toBe(TOOLLOOP_REPLY);

    const requests = (await (
      await fetch(`https://openrouter.ai/__requests?contains=${token}`)
    ).json()) as { stream?: boolean; tool_choice?: unknown; tools?: unknown[] }[];
    const sent = requests.filter((r) => r.stream);
    // Every round but the last may call tools; the last must answer, and is sent none.
    expect(sent).toHaveLength(SHIPPED.max_tool_rounds);
    expect(sent.slice(0, -1).every((r) => r.tool_choice !== "none" && r.tools?.length)).toBe(true);
    expect(sent.at(-1)?.tools ?? []).toEqual([]);
    expect(JSON.stringify(sent.at(-1))).toContain("This is the last step of this turn");
  });
});

describe("when the provider fails", () => {
  it("does not crash the request on a 500", async () => {
    const { sessionId, email } = await chatFixture();
    const res = await say(sessionId, email, "!!fail500 hello");
    // The turn failed; the request must not. A 500 from here would take the chat page
    // down rather than showing the person what happened.
    expect(res.status).toBe(200);
  });

  it("does not bank spend for a turn that failed", async () => {
    const { sessionId, email, agentId } = await chatFixture();
    await say(sessionId, email, "!!fail500 hello");
    expect(await registryFor(agentId).spendThisMonth()).toBe(0);
  });

  it("does not crash the request on a rejected key", async () => {
    const { sessionId, email } = await chatFixture();
    const res = await say(sessionId, email, "!!fail401 hello");
    expect(res.status).toBe(200);
  });

  it("still answers after a failed turn", async () => {
    const { sessionId, email } = await chatFixture();
    await say(sessionId, email, "!!fail500 hello");
    // The session must not be wedged by one bad turn.
    const res = await say(sessionId, email, "hello");
    expect(((await res.json()) as { reply: string }).reply).toBe(replyTo("hello"));
  });
});

describe("the spending limit", () => {
  it("answers normally when there is no limit", async () => {
    const { sessionId, email } = await chatFixture();
    expect(((await (await say(sessionId, email, "hi")).json()) as { reply: string }).reply).toBe(
      replyTo("hi")
    );
  });

  it("refuses a turn once the month's limit is reached", async () => {
    const { sessionId, email, agentId } = await chatFixture();
    const registry = registryFor(agentId);
    await registry.setMeta({ ...(await registry.meta()), monthly_spend_limit: 0.001 });
    await registry.addSpend(0.002);

    const reply = ((await (await say(sessionId, email, "hello")).json()) as { reply: string })
      .reply;
    // Said in words the person can act on, rather than a silent failure or a 402.
    expect(reply).toContain("spending limit");
    // Not a fleet agent: no fleet limit for an own key to lift.
    expect(reply).not.toContain("OpenRouter API key");
  });

  it("does not call the provider once the limit is reached", async () => {
    const { sessionId, email, agentId } = await chatFixture();
    const registry = registryFor(agentId);
    await registry.setMeta({ ...(await registry.meta()), monthly_spend_limit: 0.001 });
    await registry.addSpend(0.002);
    await say(sessionId, email, "hello");
    // The gate is in front of the call, so the total is untouched by the refused turn.
    expect(await registry.spendThisMonth()).toBeCloseTo(0.002);
  });

  it("refuses a turn once the day's limit is reached, under the month's", async () => {
    const { sessionId, email, agentId } = await chatFixture();
    const registry = registryFor(agentId);
    await registry.setMeta({
      ...(await registry.meta()),
      monthly_spend_limit: 10,
      daily_spend_limit: 0.001,
    });
    await registry.addSpend(0.002);

    const reply = ((await (await say(sessionId, email, "hello")).json()) as { reply: string })
      .reply;
    expect(reply).toContain("spending limit for today");
    expect(await registry.spendToday()).toBeCloseTo(0.002);
  });

  /** A one-agent fleet on the admin's wallet key, already over a limit. */
  async function fleetOverLimit() {
    const admin = someone("fleet-admin");
    const email = someone("member");
    const dir = env.AgentDirectory.get(env.AgentDirectory.idFromName("root"));
    const key = await dir.addWalletKey(admin, { kind: "own", secret: "sk-fleet-key" }, 20);
    if ("error" in key) throw new Error(key.error);
    const [agent] = (
      (await (
        await SELF.fetch(
          `${BASE}/api/agents`,
          as(admin, {
            method: "POST",
            body: JSON.stringify({
              name: "Fleet Agent",
              fleet_name: "Team",
              allowed_emails: email,
              meta: { monthly_spend_limit: 0.01, defaults: { openrouter_key_id: key.id } },
            }),
          })
        )
      ).json()) as { agents: { id: string }[] }
    ).agents;
    const session = (await (
      await SELF.fetch(
        `${BASE}/api/agents/${agent.id}/sessions`,
        as(email, { method: "POST", body: JSON.stringify({ title: "Chat" }) })
      )
    ).json()) as { id: string };
    await registryFor(agent.id).addSpend(0.02);
    return { email, agentId: agent.id, sessionId: session.id };
  }

  it("refuses a fleet agent on the fleet's default key, and points to a key of its own", async () => {
    const { sessionId, email } = await fleetOverLimit();
    const reply = ((await (await say(sessionId, email, "hello")).json()) as { reply: string })
      .reply;
    expect(reply).toContain("spending limit");
    // The fleet's limit lifts on the user's own key, so the refusal says where to add one.
    expect(reply).toContain("add your own OpenRouter API key");
  });

  it("lets a fleet agent on its user's own key past the limit", async () => {
    const { sessionId, email, agentId } = await fleetOverLimit();
    await SELF.fetch(
      `${BASE}/api/agents/${agentId}/config`,
      as(email, { method: "PATCH", body: JSON.stringify({ openrouter_api_key: "sk-own-key" }) })
    );
    const reply = ((await (await say(sessionId, email, "hello")).json()) as { reply: string })
      .reply;
    // The user pays for their own key, so the admin's ceiling is not theirs to hit.
    expect(reply).toBe(replyTo("hello"));
  });
});

describe("bang commands over chat", () => {
  it("starts a new session with !new", async () => {
    const { sessionId, email } = await chatFixture();
    await say(sessionId, email, "hello");
    const res = await say(sessionId, email, "!new");
    expect(res.status).toBe(200);
    // The command is handled before a turn is ever started, so it costs nothing.
    expect(
      ((await res.json()) as { _meta: { request: { cost_usd: number } } })._meta.request.cost_usd
    ).toBe(0);
  });

  it("does not spend on a command", async () => {
    const { sessionId, email, agentId } = await chatFixture();
    await say(sessionId, email, "!unstick");
    expect(await registryFor(agentId).spendThisMonth()).toBe(0);
  });

  it("explains sessions and lists every command with !help", async () => {
    const { sessionId, email } = await chatFixture();
    const help = ((await (await say(sessionId, email, "!help")).json()) as { reply: string }).reply;
    expect(help).toContain("session");
    for (const command of ["!new", "!clear", "!model", "!mcp", "!settings", "!docs"]) {
      expect(help).toContain(command);
    }
  });

  it("links the guide and the agent's settings", async () => {
    const { sessionId, email, agentId } = await chatFixture();
    const reply = async (message: string) =>
      ((await (await say(sessionId, email, message)).json()) as { reply: string }).reply;
    expect(await reply("!docs")).toContain("The user guide: https://app.salts.dev/guide");
    expect(await reply("!settings")).toBe(
      `This agent's settings: https://app.salts.dev/a/${agentId}/settings`
    );
  });

  it("lists every guide page with !docs, and shows one with !docs <page>", async () => {
    const { sessionId, email } = await chatFixture();
    const reply = async (message: string) =>
      ((await (await say(sessionId, email, message)).json()) as { reply: string }).reply;
    const index = await reply("!docs");
    for (const page of GUIDE) expect(index).toContain(`\`${page.slug}\``);

    const page = await reply("!docs OpenRouter");
    expect(page).toContain(`# ${guidePage("openrouter")?.title}`);
    // The guide's own links open from a chat.
    expect(page).not.toMatch(/\]\(\/guide\//);

    // A web page's browser widgets have nothing to draw in a chat.
    expect(guidePage("whatsapp")?.body).toContain("{{verify-token}}");
    const whatsapp = await reply("!docs whatsapp");
    expect(whatsapp).toContain("**Verify token**");
    expect(whatsapp).not.toContain("{{");

    expect(await reply("!docs nope")).toContain('No guide page named "nope"');
  });

  it("treats a sentence mentioning a command as an ordinary message", async () => {
    const { sessionId, email } = await chatFixture();
    const res = await say(sessionId, email, "what does !new do?");
    expect(((await res.json()) as { reply: string }).reply).toBe(replyTo("what does !new do?"));
  });
});

describe("!mcp", () => {
  async function withServer(patch: Record<string, unknown> = {}) {
    const fixture = await chatFixture();
    await registryFor(fixture.agentId).addMcpServer({
      ...EMPTY_MCP_SERVER,
      id: crypto.randomUUID(),
      name: "Docs",
      url: "https://mcp.test/",
      enabled: 0,
      disabled_tools: '["read_page"]',
      created_at: Date.now(),
      ...patch,
    });
    return fixture;
  }
  const reply = async (res: Response) => ((await res.json()) as { reply: string }).reply;
  const row = async (agentId: string) => (await registryFor(agentId).mcpServers())[0];

  it("switches an off server on with every tool and says how many", async () => {
    const { sessionId, email, agentId } = await withServer();
    const text = await reply(await say(sessionId, email, "!mcp docs"));
    expect(text).toContain(`Docs is now on, with all ${MCP_TOOLS.length} tools`);
    const server = await row(agentId);
    expect(server.enabled).toBe(1);
    expect(JSON.parse(server.disabled_tools)).toEqual([]);
  });

  it("refuses a tool call repeated with the same arguments, without running it", async () => {
    const { sessionId, email } = await withServer({ disabled_tools: "[]" });
    await say(sessionId, email, "!mcp docs");
    const callsBefore = ((await (await fetch("https://mcp.test/__calls")).json()) as unknown[])
      .length;
    const token = crypto.randomUUID().slice(0, 8);
    await say(sessionId, email, `!!repeat mcp_docs_search_pages ${token}`);

    const calls = ((await (await fetch("https://mcp.test/__calls")).json()) as unknown[]).slice(
      callsBefore
    );
    expect(calls).toHaveLength(1);
    const requests = (await (
      await fetch(`https://openrouter.ai/__requests?contains=${token}`)
    ).json()) as { messages: { role: string; content?: unknown }[] }[];
    // The fullest request is the turn's last leg (a naming call may come after it).
    const results = requests
      .map((r) => r.messages.filter((m) => m.role === "tool"))
      .reduce((a, b) => (b.length > a.length ? b : a));
    expect(results).toHaveLength(2);
    expect(JSON.stringify(results.at(-1))).toContain("already called with exactly these arguments");
  });

  it("keeps the server's instructions, and puts them in the model's prompt", async () => {
    const { sessionId, email, agentId } = await withServer();
    await say(sessionId, email, "!mcp docs");
    expect((await row(agentId)).instructions).toBe(MCP_INSTRUCTIONS);

    const token = crypto.randomUUID().slice(0, 8);
    await say(sessionId, email, `hello ${token}`);
    const [request] = (await (
      await fetch(`https://openrouter.ai/__requests?contains=${token}`)
    ).json()) as { messages: { role: string; content?: unknown }[] }[];
    const system = JSON.stringify(request.messages.filter((m) => m.role === "system"));
    expect(system).toContain(
      `How to use the Docs tools, from that server:\\n\\n${MCP_INSTRUCTIONS}`
    );
  });

  it("switches an on server off, keeps its tool selection, and says how to undo it", async () => {
    const { sessionId, email, agentId } = await withServer({ enabled: 1 });
    const text = await reply(await say(sessionId, email, "!mcp Docs"));
    expect(text).toBe("Docs is now off. Send `!mcp Docs` to turn it back on.");
    const server = await row(agentId);
    expect(server.enabled).toBe(0);
    expect(server.disabled_tools).toBe('["read_page"]');
  });

  it("reports a server it cannot find", async () => {
    const { sessionId, email } = await withServer();
    expect(await reply(await say(sessionId, email, "!mcp nope"))).toBe(
      'No MCP server named "nope". Send `!mcp` to list them.'
    );
  });

  it("reports a server that is not connected", async () => {
    const { sessionId, email } = await withServer({ auth: "oauth" });
    expect(await reply(await say(sessionId, email, "!mcp docs"))).toBe(
      "Docs is now on, but it is not connected. Connect it from the web UI."
    );
  });

  it("lists servers with the command that flips each", async () => {
    const off = await withServer();
    expect(await reply(await say(off.sessionId, off.email, "!mcp"))).toContain(
      "- Docs — off. Send `!mcp Docs` to turn it on."
    );
    const on = await withServer({ enabled: 1 });
    expect(await reply(await say(on.sessionId, on.email, "!mcp"))).toContain(
      "- Docs — on. Send `!mcp Docs` to turn it off."
    );
    const noGroups = await withServer({ enabled: 1, in_groups: 0 });
    expect(await reply(await say(noGroups.sessionId, noGroups.email, "!mcp"))).toContain(
      "- Docs — on. Send `!mcp Docs` to turn it off. Not offered in Telegram groups."
    );
    const unconnected = await withServer({ enabled: 1, auth: "oauth" });
    expect(await reply(await say(unconnected.sessionId, unconnected.email, "!mcp"))).toContain(
      `- Docs — not connected; connect it at https://app.salts.dev/a/${unconnected.agentId}/capabilities.`
    );
  });

  it("says when there are no servers", async () => {
    const { sessionId, email } = await chatFixture();
    expect(await reply(await say(sessionId, email, "!mcp"))).toMatch(/^No MCP servers/);
  });

  it("reports a server it cannot reach", async () => {
    const { sessionId, email, agentId } = await withServer({ url: "https://unreachable.test/" });
    expect(await reply(await say(sessionId, email, "!mcp docs"))).toMatch(
      /^Docs is now on, but it could not be reached:/
    );
    expect((await row(agentId)).last_error).not.toBe("");
  });
});

describe("!model", () => {
  const reply = async (res: Response) => ((await res.json()) as { reply: string }).reply;
  const model = async (agentId: string, email: string) =>
    (
      (await (await SELF.fetch(`${BASE}/api/agents/${agentId}/config`, as(email))).json()) as {
        config: { model: string };
      }
    ).config.model;

  /** An agent offering a named custom model and a catalogue one ("DeepSeek V4 Flash (ds)"). */
  async function withModels(locked: string[] = []) {
    const fixture = await chatFixture();
    const reg = registryFor(fixture.agentId);
    await reg.setMeta({
      ...(await reg.meta()),
      models: [
        { id: "openai/gpt-5-mini", vision: true, label: "Mini (cheap)" },
        { id: "deepseek/deepseek-v4-flash", vision: false },
      ],
      locked,
    });
    return fixture;
  }

  it("switches the agent to the model carrying the nickname", async () => {
    const { sessionId, email, agentId } = await withModels();
    expect(await reply(await say(sessionId, email, "!model CHEAP"))).toBe(
      "Switched to Mini (cheap)."
    );
    expect(await model(agentId, email)).toBe("openai/gpt-5-mini");
    expect(await reply(await say(sessionId, email, "!model ds"))).toBe(
      "Switched to DeepSeek V4 Flash (ds)."
    );
    expect(await model(agentId, email)).toBe("deepseek/deepseek-v4-flash");
  });

  it("lists the nicknames when none matches, and changes nothing", async () => {
    const { sessionId, email, agentId } = await withModels();
    const before = await model(agentId, email);
    expect(await reply(await say(sessionId, email, "!model gpt"))).toBe(
      'No model has the nickname "gpt". Try one of: cheap, ds.'
    );
    expect(await model(agentId, email)).toBe(before);
  });

  it("lists the nicknames with the current model marked", async () => {
    const { sessionId, email } = await withModels();
    await say(sessionId, email, "!model ds");
    const text = await reply(await say(sessionId, email, "!model"));
    expect(text).toMatch(/^Current model: DeepSeek V4 Flash \(ds\)\n/);
    expect(text).toContain("- `cheap` — Mini (cheap)\n");
    expect(text).toContain("- `ds` — DeepSeek V4 Flash (ds) (current)");
    expect(text).toContain("Send `!model <nickname>` to switch.");
  });

  it("names the current model even when it has no nickname", async () => {
    const { sessionId, email, agentId } = await withModels();
    const current = await model(agentId, email);
    const text = await reply(await say(sessionId, email, "!model"));
    expect(text.split("\n")[0]).toMatch(/^Current model: /);
    expect(text.split("\n")[0]).not.toBe("Current model: ");
    expect(current).toBeTruthy();
  });

  it("refuses when the model is locked", async () => {
    const { sessionId, email, agentId } = await withModels(["model"]);
    const before = await model(agentId, email);
    expect(await reply(await say(sessionId, email, "!model cheap"))).toBe(
      "The model is locked for this agent."
    );
    expect(await model(agentId, email)).toBe(before);
  });
});

describe("access control on a turn", () => {
  it("refuses a stranger", async () => {
    const { sessionId } = await chatFixture();
    const res = await say(sessionId, someone("stranger"), "let me in");
    expect(res.status).toBe(404);
  });

  it("refuses an anonymous caller", async () => {
    const { sessionId } = await chatFixture();
    const res = await SELF.fetch(`${BASE}/agents/session-agent/${sessionId}/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "let me in" }),
    });
    expect([401, 404]).toContain(res.status);
  });

  it("hides the transcript from a stranger", async () => {
    const { sessionId, email } = await chatFixture();
    await say(sessionId, email, "something private");
    const res = await transcript(sessionId, someone("stranger"));
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain("something private");
  });

  it("keeps a session bound to the agent named in its id", async () => {
    const { sessionId } = await chatFixture();
    const other = await chatFixture();
    // The owner is encoded in the session id, and the access check reads it from
    // there. A member of a different agent must not reach this session.
    expect(agentIdOf(sessionId)).not.toBe(other.agentId);
    const res = await say(sessionId, other.email, "hello");
    expect(res.status).toBe(404);
  });
});

describe("streaming a turn", () => {
  it("streams a reply as server-sent events", async () => {
    const { sessionId, email } = await chatFixture();
    const res = await SELF.fetch(
      `${BASE}/agents/session-agent/${sessionId}/stream`,
      as(email, { method: "POST", body: JSON.stringify({ message: "hello" }) })
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const body = await res.text();
    expect(body).toContain("data:");
    // The reply arrives as many small deltas, so it is reassembled rather than
    // matched whole — which is also a check that the delta events carry the text.
    const streamed = [...body.matchAll(/^data: (.*)$/gm)]
      .map(([, payload]) => {
        try {
          return JSON.parse(payload) as { type?: string; text?: string };
        } catch {
          return {};
        }
      })
      .filter((event) => event.type === "delta")
      .map((event) => event.text ?? "")
      .join("");
    expect(streamed).toBe(replyTo("hello"));
  });

  it("persists a streamed turn to the transcript", async () => {
    const { sessionId, email } = await chatFixture();
    await SELF.fetch(
      `${BASE}/agents/session-agent/${sessionId}/stream`,
      as(email, { method: "POST", body: JSON.stringify({ message: "streamed" }) })
    ).then((r) => r.text());
    const body = (await (await transcript(sessionId, email)).json()) as {
      messages: { role: string; content: string }[];
    };
    // The stream is what the browser reads, but the transcript is what survives a
    // reload — a turn that streamed and stored nothing would look fine until then.
    expect(body.messages.map((m) => m.content)).toContain("streamed");
  });

  it.each([
    ["after some words", "!!leak", LEAK_PREFIX],
    ["on its own", "!!leakonly", NO_ANSWER],
  ])("never shows or stores a tool call written out as text: %s", async (_, message, expected) => {
    const { sessionId, email } = await chatFixture();
    const body = await SELF.fetch(
      `${BASE}/agents/session-agent/${sessionId}/stream`,
      as(email, { method: "POST", body: JSON.stringify({ message }) })
    ).then((r) => r.text());
    const streamed = [...body.matchAll(/^data: (.*)$/gm)]
      .map(([, payload]) => {
        try {
          return JSON.parse(payload) as { type?: string; text?: string };
        } catch {
          return {};
        }
      })
      .filter((event) => event.type === "delta")
      .map((event) => event.text ?? "")
      .join("");
    expect(streamed.trim()).toBe(expected);
    // The stored reply is what a reload and the next turn's history read.
    const stored = (await (await transcript(sessionId, email)).json()) as {
      messages: { role: string; content: string }[];
    };
    const reply = stored.messages.find((m) => m.role === "assistant")!;
    expect(reply.content.trim()).toBe(expected);
    expect(JSON.stringify(stored)).not.toContain("DSML");
  });

  it("answers the chat API without the markup", async () => {
    const { sessionId, email } = await chatFixture();
    const res = await say(sessionId, email, "!!leakonly");
    expect(((await res.json()) as { reply: string }).reply).toBe(NO_ANSWER);
  });

  it("rejects a stream request with no message", async () => {
    const { sessionId, email } = await chatFixture();
    const res = await SELF.fetch(
      `${BASE}/agents/session-agent/${sessionId}/stream`,
      as(email, { method: "POST", body: JSON.stringify({}) })
    );
    expect(res.status).toBe(400);
  });
});

describe("the OpenRouter key", () => {
  it("refuses to create an agent with a key the provider rejects", async () => {
    const email = someone("member");
    const res = await SELF.fetch(
      `${BASE}/api/agents`,
      as(email, {
        method: "POST",
        body: JSON.stringify({
          name: "Bad key",
          allowed_emails: email,
          openrouter_api_key: "sk-invalid",
        }),
      })
    );
    // Checked before the agent exists, so a typo does not leave a half-built agent
    // that answers nothing.
    expect(res.status).toBe(400);
  });

  it("says so plainly when an agent has no key at all", async () => {
    const email = someone("member");
    const agent = (await (
      await SELF.fetch(
        `${BASE}/api/agents`,
        as(email, {
          method: "POST",
          body: JSON.stringify({ name: "No key", allowed_emails: email }),
        })
      )
    ).json()) as { id: string };
    const session = (await (
      await SELF.fetch(
        `${BASE}/api/agents/${agent.id}/sessions`,
        as(email, { method: "POST", body: JSON.stringify({ title: "Chat" }) })
      )
    ).json()) as { id: string };

    const res = await say(session.id, email, "hello");
    const text = await res.text();
    // Not a bare 401 from the provider reaching the chat as "Provider returned error".
    expect(text).toContain("OpenRouter API key");
  });
});

describe("the suite's own network seal", () => {
  it("blocks any outbound request that is not OpenRouter", async () => {
    // Proves the mock is a seal, not just a convenience: a test can never quietly
    // depend on a real service, and a webhook sync can never fire at a real bot.
    const res = await fetch("https://api.telegram.org/bot123/setWebhook");
    expect(res.status).toBe(503);
  });
});

/**
 * What the turn actually tells the model about itself.
 *
 * Asserted on the request that went out rather than on the string the prompt builder
 * returns, because the bug being guarded against was never in the wording — it was in
 * which list the wording was built from. With WhatsApp among the capabilities the
 * agent offered to message a phone number it was given, asked for the number, and ran
 * bash when no tool appeared.
 */
describe("a parsed PDF", () => {
  it("is named as searchable, and its text stays out of the conversation", async () => {
    const { sessionId, email, agentId } = await chatFixture();
    await SELF.fetch(
      `${BASE}/api/agents/${agentId}/config`,
      as(email, { method: "PATCH", body: JSON.stringify({ cap_file_ingest: 1 }) })
    );
    const form = new FormData();
    form.set("file", new File(["%PDF-1.4 a lease"], "lease.pdf", { type: "application/pdf" }));
    const upload = await SELF.fetch(`${BASE}/agents/session-agent/${sessionId}/files`, {
      method: "POST",
      headers: signedIn(email),
      body: form,
    });
    expect(upload.ok).toBe(true);

    const token = crypto.randomUUID().slice(0, 8);
    await say(sessionId, email, `what does it say ${token}`);
    const all = (await (
      await fetch(`https://openrouter.ai/__requests?contains=${token}`)
    ).json()) as {
      stream?: boolean;
      messages?: unknown[];
      tools?: { function?: { name?: string } }[];
    }[];
    const turn = all.filter((b) => b.stream).at(-1)!;
    const sent = JSON.stringify(turn.messages);
    expect(sent).toContain("lease.pdf has been read and is searchable");
    expect(sent).not.toContain(PDF_PARSED_TEXT);
    // Not sent as a file either: the parse stands in for it.
    expect(sent).not.toContain("data:application/pdf");
    expect(turn.tools?.map((t) => t.function?.name)).toContain("search_files");
  });
});

describe("the chat's files", () => {
  it("lists every sent file with scope=chat, keeps the default to pending, and counts them", async () => {
    const { sessionId, email, agentId } = await chatFixture();
    await SELF.fetch(
      `${BASE}/api/agents/${agentId}/config`,
      as(email, { method: "PATCH", body: JSON.stringify({ cap_file_ingest: 1 }) })
    );
    const form = new FormData();
    form.set("file", new File(["# notes"], "notes.md", { type: "text/markdown" }));
    await SELF.fetch(`${BASE}/agents/session-agent/${sessionId}/files`, {
      method: "POST",
      headers: signedIn(email),
      body: form,
    });
    const list = async (query = "") =>
      (
        (await (
          await SELF.fetch(`${BASE}/agents/session-agent/${sessionId}/files${query}`, as(email))
        ).json()) as { attachments: { name: string }[] }
      ).attachments.map((a) => a.name);
    const files = async () =>
      (
        (await (
          await SELF.fetch(`${BASE}/agents/session-agent/${sessionId}/summary`, as(email))
        ).json()) as { files: number }
      ).files;

    // Uploaded, not sent: pending, and not yet the chat's.
    expect(await list()).toEqual(["notes.md"]);
    expect(await list("?scope=chat")).toEqual([]);
    expect(await files()).toBe(0);

    await say(sessionId, email, "read this");
    expect(await list()).toEqual([]);
    expect(await list("?scope=chat")).toEqual(["notes.md"]);
    expect(await files()).toBe(1);
  });
});

describe("editing an image in the chat", () => {
  async function drawingFixture() {
    const fixture = await chatFixture();
    await SELF.fetch(
      `${BASE}/api/agents/${fixture.agentId}/config`,
      as(fixture.email, { method: "PATCH", body: JSON.stringify({ cap_image_generation: 1 }) })
    );
    return fixture;
  }

  it("hands the image model the picture to change, found by its id", async () => {
    const { sessionId, email } = await drawingFixture();
    await (await say(sessionId, email, "!!draw a screenshot")).text();
    const { messages } = (await (
      await SELF.fetch(`${BASE}/agents/session-agent/${sessionId}/messages`, as(email))
    ).json()) as { messages: { role: string; attachments: { id: string; kind: string }[] }[] };
    const drawn = messages
      .filter((m) => m.role === "assistant")
      .at(-1)!
      .attachments.find((a) => a.kind === "image")!;
    expect(drawn).toBeTruthy();

    const res = await say(sessionId, email, `!!edit ${drawn.id}`);
    expect(await res.text()).toContain("Edited it.");
    const all = (await (
      await fetch(`https://openrouter.ai/__requests?contains=add%20a%20sad%20cat`)
    ).json()) as { modalities?: string[]; messages?: { content: unknown }[] }[];
    const edit = all.filter((b) => b.modalities?.includes("image")).at(-1)!;
    const content = edit.messages?.[0]?.content as { type: string; image_url?: { url: string } }[];
    expect(content[0]).toEqual({ type: "text", text: "add a sad cat" });
    expect(content[1].image_url?.url).toMatch(/^data:image\/png;base64,iVBORw0KGgo/);
  });

  it("tells the model when no image has that id", async () => {
    const { sessionId, email } = await drawingFixture();
    const token = crypto.randomUUID().slice(0, 8);
    await (await say(sessionId, email, `!!edit nosuchimage ${token}`)).text();
    const all = (await (
      await fetch(`https://openrouter.ai/__requests?contains=${token}`)
    ).json()) as { stream?: boolean; messages?: unknown[] }[];
    const sent = JSON.stringify(all.filter((b) => b.stream).at(-1)?.messages ?? []);
    expect(sent).toContain('there is no image with id \\"nosuchimage\\" in this chat');
  });
});

describe("deleting a session", () => {
  it("removes its files from R2 and from the session, and gives the storage back", async () => {
    const { sessionId, email, agentId } = await chatFixture();
    await SELF.fetch(
      `${BASE}/api/agents/${agentId}/config`,
      as(email, { method: "PATCH", body: JSON.stringify({ cap_file_ingest: 1 }) })
    );
    // Past the workspace's inline threshold (1.5 MB), so the bytes go to R2.
    const bytes = new Uint8Array(2_000_000).fill(32);
    bytes.set(new TextEncoder().encode("%PDF-1.4"));
    const form = new FormData();
    form.set("file", new File([bytes], "big.pdf", { type: "application/pdf" }));
    const upload = await SELF.fetch(`${BASE}/agents/session-agent/${sessionId}/files`, {
      method: "POST",
      headers: signedIn(email),
      body: form,
    });
    expect(upload.ok).toBe(true);
    await say(sessionId, email, "keep this");

    const inR2 = async () => (await env.FILES.list({ prefix: `${sessionId}/` })).objects.length;
    const held = async () =>
      (await registryFor(agentId).storageState(Number.MAX_SAFE_INTEGER)).bytes;
    expect(await inR2()).toBeGreaterThan(0);
    expect(await held()).toBeGreaterThanOrEqual(2_000_000);

    const deleted = await SELF.fetch(
      `${BASE}/api/sessions/${sessionId}`,
      as(email, { method: "DELETE" })
    );
    expect(deleted.ok).toBe(true);

    expect(await inR2()).toBe(0);
    expect(await held()).toBe(0);
    // The session is gone for its owner, files and all.
    const files = await SELF.fetch(
      `${BASE}/agents/session-agent/${sessionId}/files?scope=chat`,
      as(email)
    );
    expect(files.ok).toBe(false);
  });
});

describe("a PDF sent to an MCP server that takes uploads", () => {
  /** A session on an agent that reads PDFs, with one MCP server connected. */
  async function withServer(url: string, tools: unknown[]) {
    const fixture = await chatFixture();
    await SELF.fetch(
      `${BASE}/api/agents/${fixture.agentId}/config`,
      as(fixture.email, { method: "PATCH", body: JSON.stringify({ cap_file_ingest: 1 }) })
    );
    await registryFor(fixture.agentId).addMcpServer({
      ...EMPTY_MCP_SERVER,
      id: crypto.randomUUID(),
      name: "Recruiter",
      url,
      auth: "headers",
      headers: JSON.stringify({ Authorization: "Bearer mcp-token" }),
      tools_json: JSON.stringify(tools),
      created_at: Date.now(),
    });
    return fixture;
  }

  async function attachPdf(sessionId: string, email: string) {
    const form = new FormData();
    form.set("file", new File(["%PDF-1.4 a resume"], "resume.pdf", { type: "application/pdf" }));
    const res = await SELF.fetch(`${BASE}/agents/session-agent/${sessionId}/files`, {
      method: "POST",
      headers: signedIn(email),
      body: form,
    });
    expect(res.ok).toBe(true);
  }

  type Upload = { upload_id: string; mime: string; bytes: number; authorization: string };
  const uploads = async () =>
    (await (await fetch("https://mcp.test/__uploads")).json()) as Upload[];

  /** The user messages on the turn that carried this token, as the model received them. */
  async function turnFor(token: string): Promise<string> {
    const all = (await (
      await fetch(`https://openrouter.ai/__requests?contains=${token}`)
    ).json()) as { stream?: boolean; messages?: unknown[] }[];
    return JSON.stringify(all.filter((b) => b.stream).at(-1)?.messages ?? []);
  }

  type Call = { path: string; name: string; arguments: Record<string, unknown> };
  const calls = async () => (await (await fetch("https://mcp.test/__calls")).json()) as Call[];

  it("sends nothing on a turn, and tells the model how to name the file", async () => {
    const { sessionId, email } = await withServer("https://mcp.test/files/mcp", [
      ...MCP_TOOLS,
      MCP_UPLOAD_TOOL,
    ]);
    const before = (await uploads()).length;
    await attachPdf(sessionId, email);
    const token = crypto.randomUUID().slice(0, 8);
    await say(sessionId, email, `read this ${token}`);

    expect((await uploads()).length).toBe(before);
    expect(await turnFor(token)).toMatch(
      /\[Attachment resume\.pdf: to give this file to a tool that takes upload_id, pass upload_id=\\"attachment:[\w-]+\\"\]/
    );
  });

  it("uploads the bytes when a tool is handed the file, and passes the server's id", async () => {
    const { sessionId, email } = await withServer("https://mcp.test/files/mcp", [MCP_UPLOAD_TOOL]);
    const before = (await uploads()).length;
    const callsBefore = (await calls()).length;
    await attachPdf(sessionId, email);
    await (await say(sessionId, email, "!!ingest mcp_recruiter_ingest_resume")).text();

    const sent = (await uploads()).slice(before);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      mime: "application/pdf",
      bytes: 17,
      authorization: "Bearer mcp-token",
    });
    const made = (await calls()).slice(callsBefore);
    expect(made).toHaveLength(1);
    expect(made[0].arguments.upload_id).toBe(sent[0].upload_id);
  });

  it("fails the tool call, without calling the tool, when the server refuses the upload", async () => {
    const { sessionId, email } = await withServer("https://mcp.test/refuses/mcp", [
      MCP_UPLOAD_TOOL,
    ]);
    const callsBefore = (await calls()).length;
    await attachPdf(sessionId, email);
    const token = crypto.randomUUID().slice(0, 8);
    await (await say(sessionId, email, `!!ingest mcp_recruiter_ingest_resume ${token}`)).text();

    expect((await calls()).slice(callsBefore)).toHaveLength(0);
    expect(await turnFor(token)).toContain("upload 401");
  });

  it("makes a call that needed a file again with the one file the message carried", async () => {
    const { sessionId, email } = await withServer("https://mcp.test/files/mcp", [MCP_UPLOAD_TOOL]);
    const before = (await uploads()).length;
    const callsBefore = (await calls()).length;
    await attachPdf(sessionId, email);
    const token = crypto.randomUUID().slice(0, 8);
    await (await say(sessionId, email, `!!ingestbare mcp_recruiter_ingest_resume ${token}`)).text();

    const sent = (await uploads()).slice(before);
    expect(sent).toHaveLength(1);
    const made = (await calls()).slice(callsBefore);
    expect(made.map((c) => c.arguments.upload_id)).toEqual([undefined, sent[0].upload_id]);
    expect(await turnFor(token)).not.toContain("pass exactly one of upload_id");
  });

  it("hands the model the exact upload_id when it cannot tell which file was meant", async () => {
    const { sessionId, email } = await withServer("https://mcp.test/files/mcp", [MCP_UPLOAD_TOOL]);
    await attachPdf(sessionId, email);
    await attachPdf(sessionId, email);
    const token = crypto.randomUUID().slice(0, 8);
    await (await say(sessionId, email, `!!ingestbare mcp_recruiter_ingest_resume ${token}`)).text();

    expect(await turnFor(token)).toMatch(
      /pass exactly one of upload_id or inbox_file\\nNo file was passed\. To give this tool a file from this chat, pass upload_id=\\"attachment:[\w-]+\\" for resume\.pdf; upload_id=/
    );
  });

  it("tells the model nothing about uploads when no server takes them", async () => {
    const { sessionId, email } = await withServer("https://mcp.test/", MCP_TOOLS);
    await attachPdf(sessionId, email);
    const token = crypto.randomUUID().slice(0, 8);
    await say(sessionId, email, `read this ${token}`);

    expect(await turnFor(token)).not.toContain("upload_id");
  });

  const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

  async function attachSheet(sessionId: string, email: string, name = "model.xlsx") {
    const form = new FormData();
    form.set("file", new File(["PK a workbook"], name, { type: XLSX }));
    return SELF.fetch(`${BASE}/agents/session-agent/${sessionId}/files`, {
      method: "POST",
      headers: signedIn(email),
      body: form,
    });
  }

  it("takes an Excel workbook only when a server can read it, and forwards it as a sheet", async () => {
    const plain = await withServer("https://mcp.test/", MCP_TOOLS);
    const refused = await attachSheet(plain.sessionId, plain.email);
    expect(refused.status).toBe(415);
    expect(((await refused.json()) as { error: string }).error).toContain("MCP server");

    const { sessionId, email } = await withServer("https://mcp.test/files/mcp", [MCP_UPLOAD_TOOL]);
    const res = await attachSheet(sessionId, email);
    expect(res.status).toBe(200);
    const { attachment } = (await res.json()) as { attachment: { kind: string } };
    expect(attachment.kind).toBe("sheet");

    const token = crypto.randomUUID().slice(0, 8);
    const before = (await uploads()).length;
    await (await say(sessionId, email, `!!ingest mcp_recruiter_ingest_resume ${token}`)).text();
    expect(await turnFor(token)).toMatch(/\[Attachment model\.xlsx: to give this file to a tool/);
    const sent = (await uploads()).slice(before);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ mime: XLSX, bytes: 13 });
  });

  it("keeps the pictures and files a tool makes, and hands the model links to them", async () => {
    const { sessionId, email } = await withServer("https://mcp.test/media/mcp", [MCP_MEDIA_TOOL]);
    const token = crypto.randomUUID().slice(0, 8);
    await (await say(sessionId, email, `!!ingest mcp_recruiter_build_report ${token}`)).text();

    const sentBack = await turnFor(token);
    expect(sentBack).toContain("Report built.");
    expect(sentBack).not.toContain("iVBORw0KGgo"); // the bytes never reach the model
    const image = sentBack.match(/!\[Image 1\]\((\/agents\/session-agent\/[^)]+)\)/)?.[1];
    const file = sentBack.match(/\[Client report\.xlsx\]\((\/agents\/session-agent\/[^)]+)\)/)?.[1];
    expect(image).toBeTruthy();
    expect(file).toBeTruthy();

    const png = await SELF.fetch(`${BASE}${image}`, { headers: signedIn(email) });
    expect(png.headers.get("content-type")).toBe("image/png");
    await png.arrayBuffer();
    const xlsx = await SELF.fetch(`${BASE}${file}`, { headers: signedIn(email) });
    expect(xlsx.headers.get("content-type")).toBe(XLSX);
    expect(xlsx.headers.get("content-disposition")).toBe(
      "attachment; filename*=UTF-8''Client%20report.xlsx"
    );
    expect(new TextDecoder().decode(await xlsx.arrayBuffer())).toBe(MOCK_XLSX_TEXT);
  });

  it("hangs what a tool made on the reply when the reply does not show it", async () => {
    // The mock answers "Stored it." without the links, as a turn cut off at its tool-round
    // limit (or a model that forgot them) would.
    const { sessionId, email } = await withServer("https://mcp.test/media/mcp", [MCP_MEDIA_TOOL]);
    await (await say(sessionId, email, "!!ingest mcp_recruiter_build_report")).text();

    const { messages } = (await (
      await SELF.fetch(`${BASE}/agents/session-agent/${sessionId}/messages`, as(email))
    ).json()) as {
      messages: { role: string; content: string; attachments: { kind: string; name: string }[] }[];
    };
    const reply = messages.filter((m) => m.role === "assistant").at(-1)!;
    expect(reply.content).toBe("Stored it.");
    expect(reply.attachments.map((a) => a.kind).sort()).toEqual(["image", "sheet"]);
    expect(reply.attachments.find((a) => a.kind === "sheet")?.name).toBe("Client report.xlsx");
  });
});

describe("what the agent is told it can reach", () => {
  /** An agent with WhatsApp switched on and every credential it asks for. */
  async function whatsappFixture() {
    const email = someone("member");
    const agent = (await (
      await SELF.fetch(
        `${BASE}/api/agents`,
        as(email, {
          method: "POST",
          body: JSON.stringify({
            name: "Test Agent",
            allowed_emails: email,
            openrouter_api_key: "sk-fake-but-valid",
          }),
        })
      )
    ).json()) as { id: string };

    await SELF.fetch(
      `${BASE}/api/agents/${agent.id}/config`,
      as(email, {
        method: "PATCH",
        body: JSON.stringify({
          cap_whatsapp: 1,
          whatsapp_number: "919876543210",
          whatsapp_phone_number_id: "123456789012345",
          whatsapp_waba_id: "123456789012345",
          whatsapp_access_token: "EAAtoken",
          whatsapp_app_secret: "0".repeat(32),
          whatsapp_verify_token: "a phrase only I know",
        }),
      })
    );

    const session = (await (
      await SELF.fetch(
        `${BASE}/api/agents/${agent.id}/sessions`,
        as(email, { method: "POST", body: JSON.stringify({ title: "Chat" }) })
      )
    ).json()) as { id: string };

    return { email, sessionId: session.id };
  }

  /** The system prompt on the turn's own request, found by the token the message carried. */
  async function systemPromptFor(token: string): Promise<string> {
    const all = (await (
      await fetch(`https://openrouter.ai/__requests?contains=${token}`)
    ).json()) as { stream?: boolean; messages?: { role: string; content?: unknown }[] }[];
    const turn = all.find((b) => b.stream);
    return String(turn?.messages?.find((m) => m.role === "system")?.content ?? "");
  }

  it("stamps each user message with when it was sent, not the system prompt", async () => {
    const { sessionId, email } = await chatFixture();
    const token = crypto.randomUUID().slice(0, 8);
    await say(sessionId, email, `hello ${token}`);

    const all = (await (
      await fetch(`https://openrouter.ai/__requests?contains=${token}`)
    ).json()) as { stream?: boolean; messages?: { role: string; content?: unknown }[] }[];
    const user = all.find((b) => b.stream)?.messages?.find((m) => m.role === "user");
    expect(String(user?.content)).toMatch(
      new RegExp(`^\\[Sent \\w{3} \\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2} UTC\\]\\nhello ${token}$`)
    );
    const prompt = await systemPromptFor(token);
    expect(prompt).toContain("Each user message starts with when it was sent");
    expect(prompt).not.toContain("Durable Object");
  });

  it("stamps messages in the agent's time zone once one is set", async () => {
    const { sessionId, email, agentId } = await chatFixture();
    const patch = (time_zone: string) =>
      SELF.fetch(
        `${BASE}/api/agents/${agentId}/config`,
        as(email, { method: "PATCH", body: JSON.stringify({ time_zone }) })
      );
    expect((await patch("Mars/Olympus")).status).toBe(400);
    expect((await patch("Asia/Kolkata")).ok).toBe(true);

    const token = crypto.randomUUID().slice(0, 8);
    const before = Date.now();
    await say(sessionId, email, `hello ${token}`);
    const all = (await (
      await fetch(`https://openrouter.ai/__requests?contains=${token}`)
    ).json()) as { stream?: boolean; messages?: { role: string; content?: unknown }[] }[];
    const user = String(
      all.find((b) => b.stream)?.messages?.find((m) => m.role === "user")?.content
    );
    // India is UTC+05:30 all year, so the local date is the UTC moment plus 5½ hours.
    const local = new Date(before + 5.5 * 3600_000).toISOString().slice(0, 10);
    expect(user).toMatch(
      new RegExp(
        `^\\[Sent \\w{3} ${local} \\d{2}:\\d{2} Asia/Kolkata, UTC\\+05:30\\]\\nhello ${token}$`
      )
    );
  });

  it("adopts the time zone a chat sends while the agent has none, and keeps its own after", async () => {
    const { sessionId, email, agentId } = await chatFixture();
    const sayFrom = (zone: string, message: string) =>
      SELF.fetch(
        `${BASE}/agents/session-agent/${sessionId}/chat`,
        as(email, {
          method: "POST",
          headers: { "x-time-zone": zone },
          body: JSON.stringify({ message }),
        })
      );
    const zone = async () =>
      (
        (await (await SELF.fetch(`${BASE}/api/agents/${agentId}/config`, as(email))).json()) as {
          config: { time_zone: string };
        }
      ).config.time_zone;

    await sayFrom("Mars/Olympus", "hello");
    expect(await zone()).toBe("");

    const token = crypto.randomUUID().slice(0, 8);
    await sayFrom("Asia/Kolkata", `hello ${token}`);
    expect(await zone()).toBe("Asia/Kolkata");
    // The very message that brought the zone is stamped in it.
    const all = (await (
      await fetch(`https://openrouter.ai/__requests?contains=${token}`)
    ).json()) as { stream?: boolean; messages?: { role: string; content?: unknown }[] }[];
    expect(
      String(all.find((b) => b.stream)?.messages?.find((m) => m.role === "user")?.content)
    ).toContain("Asia/Kolkata, UTC+05:30]");

    await sayFrom("America/New_York", "hello again");
    expect(await zone()).toBe("Asia/Kolkata");
  });

  it("names a configured channel as reach, not as a capability", async () => {
    const { sessionId, email } = await whatsappFixture();
    const token = crypto.randomUUID().slice(0, 8);
    await say(sessionId, email, `hello ${token}`);

    const prompt = await systemPromptFor(token);
    expect(prompt).toContain("You are reachable on WhatsApp");
    expect(prompt).toContain("cannot message any other number");
    // The line that caused it: WhatsApp among the things the model can do.
    const capabilities = prompt.match(/Capabilities available to you: .*/)?.[0] ?? "";
    expect(capabilities).not.toContain("WhatsApp");
  });

  it("tells the model to summarize a YouTube screenshot unasked, only while the capability is on", async () => {
    const { sessionId, email, agentId } = await chatFixture();
    const off = crypto.randomUUID().slice(0, 8);
    await say(sessionId, email, `hello ${off}`);
    expect(await systemPromptFor(off)).not.toContain("summarize that video right away");

    await SELF.fetch(
      `${BASE}/api/agents/${agentId}/config`,
      as(email, { method: "PATCH", body: JSON.stringify({ cap_youtube: 1 }) })
    );
    const on = crypto.randomUUID().slice(0, 8);
    await say(sessionId, email, `hello ${on}`);
    expect(await systemPromptFor(on)).toContain("summarize that video right away");
  });

  it("loads the owner's account-wide lists only while User lists is on", async () => {
    const { sessionId, email, agentId } = await chatFixture();
    await env.UserLists.get(env.UserLists.idFromName(email)).create("Groceries", "Food to buy", {
      lists: 5,
      items: 5,
      chars: 100,
    });
    const lists = () =>
      SELF.fetch(`${BASE}/agents/session-agent/${sessionId}/lists`, as(email)).then(
        (r) => r.json() as Promise<{ enabled: boolean; lists: { name: string }[] }>
      );

    const off = crypto.randomUUID().slice(0, 8);
    await say(sessionId, email, `hello ${off}`);
    expect(await systemPromptFor(off)).not.toContain("Groceries");
    expect(await lists()).toMatchObject({ enabled: false, lists: [] });

    await SELF.fetch(
      `${BASE}/api/agents/${agentId}/config`,
      as(email, { method: "PATCH", body: JSON.stringify({ cap_user_lists: 1 }) })
    );
    const on = crypto.randomUUID().slice(0, 8);
    await say(sessionId, email, `hello ${on}`);
    const prompt = await systemPromptFor(on);
    expect(prompt).toContain("- Groceries (0 entries): Food to buy");
    expect(prompt).toContain("You keep lists for the user");
    expect(await lists()).toMatchObject({ enabled: true, lists: [{ name: "Groceries" }] });
  });

  it("lets the user edit a sheet's rows, only while User lists is on", async () => {
    const { sessionId, email, agentId } = await chatFixture();
    const lists = env.UserLists.get(env.UserLists.idFromName(email));
    await lists.create(
      "Sales",
      "",
      { lists: 5, items: 5, chars: 100 },
      "sheet",
      [
        { name: "qty", type: "number" },
        { name: "price", type: "number" },
        { name: "total", type: "number", formula: "qty * price" },
      ],
      { columns: 10, rows: 10, summaries: 3, formula_chars: 100, cell_chars: 50, page_rows: 10 }
    );
    const id = (await lists.index())[0].id;
    const edit = (body: unknown) =>
      SELF.fetch(
        `${BASE}/agents/session-agent/${sessionId}/lists/${id}/rows`,
        as(email, { method: "POST", body: JSON.stringify(body) })
      );

    expect((await edit({ add: [{ qty: 2, price: 5 }] })).status).toBe(404);

    await SELF.fetch(
      `${BASE}/api/agents/${agentId}/config`,
      as(email, { method: "PATCH", body: JSON.stringify({ cap_user_lists: 1 }) })
    );
    const ok = await edit({ add: [{ qty: 2, price: 5 }] });
    expect(ok.status).toBe(200);
    const { list } = (await ok.json()) as {
      list: { sheet: { rows: { values: Record<string, unknown> }[] } };
    };
    expect(list.sheet.rows[0].values).toEqual({ qty: 2, price: 5, total: 10 });

    const bad = await edit({ add: [{ qty: "lots" }] });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toContain("qty must be a plain number");
  });

  it("says nothing about reach when no channel is configured", async () => {
    const { sessionId, email } = await chatFixture();
    const token = crypto.randomUUID().slice(0, 8);
    await say(sessionId, email, `hello ${token}`);

    expect(await systemPromptFor(token)).not.toContain("You are reachable on");
  });
});

describe("the run_command tool", () => {
  const reply = async (sessionId: string, email: string, message: string) =>
    ((await (await say(sessionId, email, message)).json()) as { reply: string }).reply;

  it("reads a guide page for the model", async () => {
    const { sessionId, email } = await chatFixture();
    const said = await reply(sessionId, email, "!!command docs openrouter");
    expect(said).toContain(`Command said: # ${guidePage("openrouter")?.title}`);
  });

  it("lists the guide when no page is named", async () => {
    const { sessionId, email } = await chatFixture();
    expect(await reply(sessionId, email, "!!command docs")).toContain("`salts-tools`");
  });

  it("tells the model the agent's model and MCP servers for settings", async () => {
    const { sessionId, email } = await chatFixture();
    const said = await reply(sessionId, email, "!!command settings");
    expect(said).toContain("This agent's settings:");
    expect(said).toContain("Current model:");
    expect(said).toContain("MCP server");
  });

  it("switches an MCP server on and off for the model with mcp <name>", async () => {
    const { sessionId, email, agentId } = await chatFixture();
    await registryFor(agentId).addMcpServer({
      ...EMPTY_MCP_SERVER,
      id: crypto.randomUUID(),
      name: "Docs",
      url: "https://mcp.test/",
      created_at: Date.now(),
    });
    expect(await reply(sessionId, email, "!!command mcp Docs")).toContain(
      "Command said: Docs is now off."
    );
    expect(await reply(sessionId, email, "!!command mcp Docs")).toContain(
      "Command said: Docs is now on, with all"
    );
  });

  it("refuses !new for a browser session, which has no chat to hand over", async () => {
    const { sessionId, email } = await chatFixture();
    expect(await reply(sessionId, email, "!!command new")).toContain("Not available here");
  });

  it("compacts after the reply, not during it", async () => {
    const { sessionId, email } = await chatFixture();
    await say(sessionId, email, "hello");
    const said = await reply(sessionId, email, "!!command compact");
    // The reply that announced it, then what the command did once the turn was over.
    expect(said).toMatch(/^Command said: Queued[\s\S]*\n\n(Compacted|Nothing to compact)/);
    expect(said).not.toContain("A reply is still being written");
  });
});

describe("an emailed order code", () => {
  /** Holds an order in the chat's session object, as `holdOrder` would, under `code`. */
  async function holdOrderUnder(sessionId: string, code: string) {
    const stub = env.SessionAgent.get(env.SessionAgent.idFromName(sessionId));
    await runInDurableObject(stub, async (instance) => {
      const host = (instance as unknown as { host: SessionHost }).host;
      host.ensureSchema();
      host.exec(
        `INSERT OR REPLACE INTO order_codes
           (id, key, server_id, tool, args, code_hash, expires_at, attempts, ts)
         VALUES (1, 'k', 'gone', 'checkout', '{}', ?, ?, 0, 0)`,
        await codeHash(code, "k"),
        Date.now() + 60_000
      );
    });
  }

  it("is answered by Salts before any turn: the model never sees it", async () => {
    const { sessionId, email } = await chatFixture();
    await holdOrderUnder(sessionId, "424242");

    const wrong = (await (await say(sessionId, email, "111111")).json()) as { reply: string };
    expect(wrong.reply).toContain("not right");
    // The right code, for an app that is not connected: still Salts answering, no turn.
    const right = (await (await say(sessionId, email, "424242")).json()) as { reply: string };
    expect(right.reply).toContain("no longer connected");

    const body = (await (await transcript(sessionId, email)).json()) as { messages: unknown[] };
    expect(body.messages).toEqual([]);
  });
});
