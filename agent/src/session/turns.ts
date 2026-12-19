import { type UIMessage } from "ai";
import { type Command, parseCommand } from "../commands";
import { turnCost } from "../openrouter";
import { directory } from "../worker/stores";
import { attachmentsOf, claimed } from "./attachments";
import { runQueuedCommand } from "./command-tool";
import { runCommand } from "./commands";
import { isAudioAttachment, publicAttachment } from "./files";
import {
  NO_ANSWER,
  OUT_OF_ROUNDS,
  reportable,
  textOf,
  toolMarkupFilter,
  withoutToolMarkup,
} from "./format";
import { streamSentence } from "./live";
import { orderCode } from "./orders";
import type { Attachment, SessionHost } from "./types";
import { NO_TRAIN } from "../openrouter";

/** Asked once, on the first turn, to turn the opening exchange into a sidebar title. */
export const TITLE_PROMPT =
  "Name this conversation in at most four words. Reply with the title only: no quotes, no punctuation at the end, no preamble.";

/**
 * The user's words plus a note per attached file. Bytes are not inlined; the model opens
 * files with the read tool.
 */
export function userText(host: SessionHost, message: string, attachments: Attachment[]): string {
  if (attachments.length === 0) return message;
  const notes = attachments.map((a) => {
    if (isAudioAttachment(a)) {
      return a.text.trim()
        ? `--- attached audio: ${a.name} (id ${a.id}), already transcribed ---\n${a.text}`
        : `--- attached audio: ${a.name} (id ${a.id}), not transcribed. Call transcribe_audio with attachment_id "${a.id}" if you need the words. ---`;
    }
    // Images and PDFs ride along as content parts, so naming them is enough. A text
    // file is not sent: the model opens it from the workspace when it needs to.
    if (a.kind === "image") return `--- attached image: ${a.name} (id ${a.id}) ---`;
    if (a.kind === "pdf") return `--- attached PDF: ${a.name} ---`;
    // A workbook is not readable here; a Google Sheets project or an MCP server opens it.
    // Which one is decided per turn, so its attachment note says how.
    if (a.kind === "sheet") {
      return `--- attached Excel workbook: ${a.name}. It cannot be read here; hand it to a tool as its attachment note says ---`;
    }
    return `--- attached file: ${a.name}, in the workspace at ${a.path} ---`;
  });
  return [message, ...notes].filter((part) => part.trim() !== "").join("\n\n");
}

/**
 * Open a turn and claim its files: those named in `only` (a channel's own message), else
 * the pending pool (the browser composer), or on retry the retried question's files.
 */
export async function openTurn(
  host: SessionHost,
  message: string,
  retry: boolean,
  only?: string[]
): Promise<UIMessage> {
  // Cleared here, not in `beforeTurn`, which Think re-runs on a retried abort.
  host.turn.stoppedOnPurpose = false;
  const attachments = retry ? await rewind(host) : claimed(host, only);
  const id = crypto.randomUUID();
  for (const a of attachments) {
    host.exec(`UPDATE attachments SET used = 1 WHERE id = ?`, a.id);
    host.exec(
      `INSERT OR REPLACE INTO message_files (message_id, attachment_id) VALUES (?, ?)`,
      id,
      a.id
    );
  }
  // The user row exists only for its timestamp; the reply's row carries the cost.
  host.exec(`INSERT OR REPLACE INTO usage (message_id, ts) VALUES (?, ?)`, id, Date.now());
  host.exec(`INSERT OR REPLACE INTO message_text (message_id, text) VALUES (?, ?)`, id, message);
  return {
    id,
    role: "user",
    parts: [{ type: "text", text: userText(host, message, attachments) }],
  };
}

/**
 * Undo the last exchange for a retry: delete the trailing replies and their question,
 * and return that question's files so the retry carries them.
 */
export async function rewind(host: SessionHost): Promise<Attachment[]> {
  const messages = await host.getMessages();
  let cut = messages.length;
  while (cut > 0 && messages[cut - 1].role === "assistant") cut--;
  const question = cut > 0 && messages[cut - 1].role === "user" ? messages[cut - 1] : null;
  if (question) cut--;

  // Read the links before the rows go: the question's own row is among the ones
  // about to be deleted, and its files are exactly what the retry needs back.
  const attachments = question ? attachmentsOf(host, question.id) : [];

  const dropped = messages.slice(cut);
  if (dropped.length > 0) await host.deleteMessages(dropped.map((m) => m.id));
  for (const message of dropped) {
    host.exec(`DELETE FROM usage WHERE message_id = ?`, message.id);
    host.exec(`DELETE FROM message_files WHERE message_id = ?`, message.id);
    host.exec(`DELETE FROM message_text WHERE message_id = ?`, message.id);
  }
  // They are already marked used, so `pendingAttachments` would never find them.
  for (const a of attachments) host.exec(`UPDATE attachments SET used = 0 WHERE id = ?`, a.id);
  return attachments;
}

/**
 * The refusal to send instead of a turn once the month's or the day's spend is used
 * (empty = go ahead). Checked before the turn, so a reply is never cut off midway.
 */
export async function spendBlocked(host: SessionHost): Promise<string> {
  const { usd, limit, day_usd, day_limit } = await host.registry().spendState();
  const month = limit > 0 && usd >= limit;
  const day = day_limit > 0 && day_usd >= day_limit;
  if (!month && !day) return "";
  const scope = await limitScope(host);
  if (scope === "none") return "";
  const refusal = month
    ? `This agent has reached its spending limit for this month ` +
      `($${usd.toFixed(2)} of $${limit.toFixed(2)}). ` +
      `It will answer again next month, or when its administrator raises the limit.`
    : `This agent has reached its spending limit for today ` +
      `($${day_usd.toFixed(2)} of $${day_limit.toFixed(2)}). ` +
      `It will answer again tomorrow (midnight UTC), or when its administrator raises the limit.`;
  return scope === "fleet" ? `${refusal} ${ownKeyHint(host)}` : refusal;
}

/**
 * How a fleet agent's user gets past the fleet's limit: their own OpenRouter key, picked
 * in the agent's settings on the web app, lifts it (see `limitScope`).
 */
function ownKeyHint(host: SessionHost): string {
  const base = host.env.APP_URL?.trim().replace(/\/+$/, "");
  const where = base
    ? `in this agent's settings at ${base}/a/${host.agentId()}/settings`
    : "in this agent's settings";
  return `To keep going now, on your own terms, add your own OpenRouter API key ${where}: the limit no longer applies once the agent runs on your key.`;
}

/**
 * Whose limit a refused turn hits. A fleet agent's limit guards the admin's money only:
 * it holds while the agent runs on the fleet's default key ("fleet") and lifts once its
 * user picks a key of their own ("none"). Any other agent's limit always holds ("agent").
 * Read only on the way to a refusal, so a turn under the limit pays for none of it.
 */
async function limitScope(host: SessionHost): Promise<"none" | "agent" | "fleet"> {
  const row = await directory(host.env).get(host.agentId());
  if (!row?.fleet_id) return "agent";
  const defaultKey = (await host.registry().meta()).defaults.openrouter_key_id ?? "";
  if (!defaultKey) return "none";
  await host.loadConfig();
  return host.config().openrouter_key_id === defaultKey ? "fleet" : "none";
}

/** A whole turn, without streaming. */
export async function runChat(host: SessionHost, message: string, retry = false) {
  const command = parseCommand(message);
  if (command) {
    const { text, destroy } = await runCommand(host, command);
    if (destroy) host.ctx.waitUntil(host.finishDelete());
    return { body: { reply: text }, turn: { cost_usd: 0, llm_ms: 0 } };
  }
  // An order code is checked by Salts alone, before the model sees anything.
  const code = retry ? ({ kind: "none" } as const) : await orderCode(host, message);
  if (code.kind === "reply")
    return { body: { reply: code.text }, turn: { cost_usd: 0, llm_ms: 0 } };
  const blocked = await spendBlocked(host);
  if (blocked) {
    const reply = code.kind === "placed" ? `${code.result}\n\n${blocked}` : blocked;
    return { body: { reply }, turn: { cost_usd: 0, llm_ms: 0 } };
  }
  const userMessage = await openTurn(host, code.kind === "placed" ? code.note : message, retry);
  const result = await host.runTurn({ input: [userMessage] });
  const answer = result.message as unknown as UIMessage;
  const said =
    result.status === "completed"
      ? textOf(withoutToolMarkup(answer, host.turn.outOfRounds) ?? answer)
      : "";
  // A command the model queued (`!new`, `!clear`, `!compact`) runs now and says so after it.
  const queued = await runQueuedCommand(host, result.status === "completed");
  if (queued?.destroy) host.ctx.waitUntil(host.finishDelete());
  const reply = queued ? `${said}\n\n${queued.text}` : said;
  const usage = host.exec<{ cost_usd: number; ms: number }>(
    `SELECT cost_usd, ms FROM usage WHERE message_id = ?`,
    result.message?.id ?? ""
  )[0];

  return {
    body: { reply },
    turn: { cost_usd: usage?.cost_usd ?? 0, llm_ms: usage?.ms ?? 0 },
  };
}

/**
 * Stream a reply as SSE in the chat client's `delta`/`tool`/`tool_done`/`usage` protocol.
 * A stopped reply keeps its partial text and cost.
 */
export async function streamChat(
  host: SessionHost,
  message: string,
  retry = false
): Promise<Response> {
  const command = parseCommand(message);
  if (command) return await streamCommand(host, command);
  // Said as the agent would say it, down the same stream: the chat has no other
  // way to show why nothing is coming back.
  // An order code is checked by Salts alone, before the model sees anything.
  const code = retry ? ({ kind: "none" } as const) : await orderCode(host, message);
  if (code.kind === "reply") return streamSentence(code.text);
  const blocked = await spendBlocked(host);
  if (blocked) {
    return streamSentence(code.kind === "placed" ? `${code.result}\n\n${blocked}` : blocked);
  }
  const userMessage = await openTurn(host, code.kind === "placed" ? code.note : message, retry);
  // Tool events name the call by id; the name arrives once, when it starts.
  const toolNames = new Map<string, string>();
  // A tool call the model wrote out as text never reaches the browser (see `withoutToolMarkup`).
  const markup = toolMarkupFilter();
  let shown = false;
  const show = (text: string) => {
    if (!text) return;
    if (text.trim()) shown = true;
    host.live.emit({ type: "delta", text });
  };

  // The turn runs on the object and banks every event; this response is one listener, and
  // a reloaded browser can attach another.
  host.live.start();
  const previousReply = host.live.lastReplyId;
  let destroy = false;
  let failed = false;
  const turn = (async () => {
    try {
      await host.runTurn({
        mode: "stream",
        input: [userMessage],
        callback: {
          onStart: () => {},
          onEvent: (json: string) => {
            const chunk = JSON.parse(json) as {
              type: string;
              delta?: string;
              toolCallId?: string;
              toolName?: string;
            };
            if (chunk.type === "text-delta" && chunk.delta) {
              show(markup.push(chunk.delta));
            } else if (chunk.type === "tool-input-start" && chunk.toolCallId) {
              toolNames.set(chunk.toolCallId, chunk.toolName ?? "tool");
              host.live.emit({ type: "tool", name: chunk.toolName ?? "tool" });
            } else if (chunk.type === "tool-output-available" && chunk.toolCallId) {
              host.live.emit({
                type: "tool_done",
                name: toolNames.get(chunk.toolCallId) ?? "tool",
                ok: true,
              });
            } else if (chunk.type === "tool-output-error" && chunk.toolCallId) {
              host.live.emit({
                type: "tool_done",
                name: toolNames.get(chunk.toolCallId) ?? "tool",
                ok: false,
              });
            }
          },
          onDone: () => {},
          onError: (error: string) => {
            failed = true;
            host.live.emit({ type: "error", error: reportable(error, host.name()) });
          },
        },
      });
      show(markup.flush());
      // The same words the stored reply was given in place of the markup.
      if (markup.dropped && !shown) show(host.turn.outOfRounds ? OUT_OF_ROUNDS : NO_ANSWER);

      // A command the model queued (`!new`, `!clear`, `!compact`) runs now and says so after it.
      const queued = await runQueuedCommand(host, !failed);
      if (queued) {
        host.live.emit({ type: "delta", text: `\n\n${queued.text}` });
        destroy = queued.destroy;
      }
      // Files hung on the reply at its end (see showMadeFiles), for the browser to draw now.
      const reply = host.live.lastReplyId;
      const files = reply && reply !== previousReply ? attachmentsOf(host, reply) : [];
      if (files.length > 0) {
        host.live.emit({ type: "files", attachments: files.map(publicAttachment) });
      }
      host.live.emit({
        type: "usage",
        prompt_tokens: host.usage().prompt,
        completion_tokens: host.usage().completion,
        cost_usd: turnCost(host.usage()),
        llm_ms: host.usage().started ? Date.now() - host.usage().started : 0,
      });
    } catch (err) {
      host.live.emit({ type: "error", error: reportable(err, host.name()) });
    } finally {
      host.live.emit({ type: "done" });
      host.live.end();
      if (destroy) await host.finishDelete();
    }
  })();
  // The object stays resident — and billable — until the turn is done, whether or
  // not anyone is still listening.
  host.ctx.waitUntil(turn);

  return host.live.attach();
}

/**
 * A command's answer, sent down the same stream a reply would use so the browser
 * draws it as an ordinary message. No turn runs, so there is no cost to report.
 */
export async function streamCommand(host: SessionHost, command: Command): Promise<Response> {
  const { text, destroy } = await runCommand(host, command);
  if (destroy) host.ctx.waitUntil(host.finishDelete());
  return streamSentence(text);
}

/** Ask the model for a short session title. Best effort: never fails the turn. */
export async function nameSession(host: SessionHost, userMessage: string, reply: string) {
  try {
    const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${host.openrouterKey()}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        provider: NO_TRAIN,
        model: host.model(),
        messages: [
          { role: "system", content: TITLE_PROMPT },
          { role: "user", content: `User: ${userMessage}\n\nAssistant: ${reply.slice(0, 500)}` },
        ],
      }),
    });
    if (!res.ok) return;
    const json = (await res.json()) as { choices: { message: { content: string } }[] };
    const title = (json.choices[0]?.message?.content ?? "")
      .replace(/^["'\s]+|["'\s.]+$/g, "")
      .slice(0, 60);
    if (!title) return;
    await host.registry().rename(host.sessionId(), title);
  } catch {
    // Leave the placeholder title in place.
  }
}
