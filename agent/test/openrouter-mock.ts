/**
 * A stand-in for OpenRouter, wired in as miniflare's `outboundService`.
 *
 * Every `fetch` the Worker or any of its Durable Objects makes goes through here, so
 * the turn loop can be driven end to end — the real `SessionAgent`, the real Think
 * integration, the real AI SDK client, the real transcript and usage writes — with
 * nothing but the provider replaced. No production code knows this exists.
 *
 * Anything that is not OpenRouter is refused with a 503 rather than allowed out. A
 * test suite that can reach the network is a test suite that fails when someone else's
 * service is down, and a Telegram webhook sync firing at a real bot token during a
 * test run is worse than a failure.
 *
 * ## Driving it from a test
 *
 * The mock is a pure function of the request, so tests steer it by what they send
 * rather than by shared mutable state — which cannot work anyway, since the mock runs
 * in Node and the tests run inside workerd. A message beginning with one of these
 * triggers changes the reply:
 *
 * - `!!fail500` — the provider answers 500.
 * - `!!fail401` — the provider rejects the key.
 * - `!!toolcall` — the model calls the `list` tool, then answers using its result.
 * - `!!command <command> [argument]` — the model calls `run_command`, then answers
 *   `Command said: <its result>`.
 * - `!!toolloop` — the model calls `list` again and again until it may no longer call tools.
 * - `!!leak` / `!!leakonly` — the model writes a tool call out as DeepSeek DSML text, after
 *   `LEAK_PREFIX` or on its own, as a model sent no tools may.
 *   The second leg is recognised by the tool message the SDK sends back, so the whole
 *   two-step exchange stays deterministic.
 * - `!!schedule` — the model schedules a task a second out, then confirms it. The task
 *   itself comes back through here as an ordinary message, prefixed `[scheduled task]`.
 * - `!!voice` — the model sends a voice note, then confirms it. The speaking call is
 *   answered here too, with a quarter-second of raw PCM.
 * - `!!draw` — the model draws an image, then confirms it. The drawing call is
 *   answered here too, with a one-pixel PNG.
 * - `!!edit <id>` — the model edits the chat's image with that id, then confirms it.
 * - `!!export <tool>` — the model calls that tool, then answers with a link to the
 *   workbook its result carried, as a model handing over an export does.
 * - `!!exportnamed <tool>` — the same, but the answer only names the workbook in bold,
 *   with no link: a model that forgets to link what it made.
 * - anything else — the model replies `You said: <message>`.
 *
 * A compaction's summary call is recognised by Think's summary prompt and answered
 * with `FIRST_SUMMARY`, or `UPDATED_SUMMARY` when it folds in an earlier one.
 *
 * Every successful turn reports `COST_PER_TURN` in its usage, so spend accounting is
 * exercised rather than assumed.
 */

import { TEST_CLERK_JWKS } from "./clerk-key";
import shipped from "../../admin-cli/defaults.json";

/* ---------------------------------------------------------------- telegram -- */

/**
 * What the Telegram stand-in was asked to send, oldest first.
 *
 * Read over the wire by a test, the same way the Graph log is: `GET
 * https://telegram.test/__sent`. The host is a stand-in rather than `api.telegram.org`
 * so that the suite's seal on the real host — and the test that proves it — stays
 * exactly as it was. The Worker is pointed here by `TELEGRAM_API_BASE`, which is what
 * production uses to reach a local Bot API server.
 */
const tgSent: {
  chatId: string;
  text: string;
  /** How Telegram was told to read `text`: "HTML", or unset for plain text. */
  parseMode?: string;
  replyTo?: number;
  threadId?: number;
  /** Set on a photo: the file's name. */
  photo?: string;
  /** Set on a voice note: how many bytes were uploaded. */
  voice?: number;
  /** Set on a document: the file's name and type. */
  document?: string;
  mime?: string;
  caption?: string;
}[] = [];

/** The Bot API, enough of it to answer a message and to be told about a webhook. */
async function telegramMock(request: Request, url: URL): Promise<Response> {
  if (url.pathname === "/__sent") {
    const chatId = url.searchParams.get("chat");
    return json(chatId ? tgSent.filter((s) => s.chatId === chatId) : tgSent);
  }
  const method = url.pathname.split("/").at(-1) ?? "";

  // The webhook is registered whenever an agent's settings are saved. Nothing leaves
  // the process, so the seal the suite keeps on api.telegram.org is untouched.
  if (method === "setWebhook" || method === "deleteWebhook")
    return json({ ok: true, result: true });
  if (method === "getMe") return json({ ok: true, result: { id: 1, username: "mock_bot" } });
  if (method === "getWebhookInfo") {
    return json({ ok: true, result: { url: "https://worker.test/hook", pending_update_count: 0 } });
  }
  // The indicator, which nothing depends on.
  if (method === "sendChatAction") return json({ ok: true, result: true });

  // A file the user attached: one call to resolve it, one to fetch the bytes.
  if (method === "getFile") {
    const body = (await request.json().catch(() => ({}))) as { file_id?: string };
    // A file id a test uses to make the step before the turn fail the way the platform
    // fails it — see RESET_FILE_ID.
    if (body.file_id === RESET_FILE_ID)
      return json({ ok: false, description: PLATFORM_RESET }, 500);
    return json({ ok: true, result: { file_path: `files/${body.file_id ?? "unknown"}` } });
  }
  if (url.pathname.includes("/file/bot")) {
    return new Response(TELEGRAM_FILE_BODY, { headers: { "content-type": "text/plain" } });
  }

  if (method === "sendPhoto" || method === "sendVoice") {
    const form = await request.formData();
    const file = form.get(method === "sendPhoto" ? "photo" : "voice");
    tgSent.push({
      chatId: String(form.get("chat_id") ?? ""),
      text: "",
      threadId: Number(form.get("message_thread_id")) || undefined,
      caption: String(form.get("caption") ?? "") || undefined,
      ...(method === "sendPhoto"
        ? { photo: file instanceof File ? file.name : "" }
        : { voice: file instanceof File ? file.size : 0 }),
    });
    return json({ ok: true, result: { message_id: tgSent.length } });
  }

  if (method === "sendDocument") {
    const form = await request.formData();
    const file = form.get("document");
    tgSent.push({
      chatId: String(form.get("chat_id") ?? ""),
      text: "",
      threadId: Number(form.get("message_thread_id")) || undefined,
      document: file instanceof File ? file.name : "",
      mime: file instanceof File ? file.type : "",
    });
    return json({ ok: true, result: { message_id: tgSent.length } });
  }

  if (method !== "sendMessage") {
    return json({ ok: false, description: `unmocked telegram method ${method}` }, 404);
  }
  const body = (await request.json().catch(() => ({}))) as {
    chat_id?: string;
    text?: string;
    parse_mode?: string;
    message_thread_id?: number;
    reply_parameters?: { message_id?: number };
  };
  // A message Telegram cannot read as HTML, the way an unclosed tag would be.
  if (body.parse_mode === "HTML" && body.text?.includes(TELEGRAM_UNPARSABLE)) {
    return json({ ok: false, description: "Bad Request: can't parse entities: unclosed tag" }, 400);
  }
  tgSent.push({
    chatId: String(body.chat_id ?? ""),
    text: body.text ?? "",
    parseMode: body.parse_mode,
    replyTo: body.reply_parameters?.message_id,
    threadId: body.message_thread_id,
  });
  return json({ ok: true, result: { message_id: tgSent.length } });
}

/** Text the Telegram stand-in refuses to parse as HTML, to reach the plain-text resend. */
export const TELEGRAM_UNPARSABLE = "UNPARSABLE-HTML";

/** What the Telegram stand-in serves for any file a message attached. */
export const TELEGRAM_FILE_BODY = "a document the agent was sent";

/**
 * What Cloudflare says when a Durable Object is restarted under a running request —
 * a deploy, most often. It names a SQL statement and an isolate reset, neither of
 * which is an answer to the person whose message was in flight.
 */
export const PLATFORM_RESET =
  "SQL query failed. Durable object reset because its code was updated.";

/**
 * A file id `getFile` refuses with `PLATFORM_RESET`, so a test can make the ingest
 * step — which runs inside the channel turn but outside the model loop — throw a real
 * platform error rather than a tidy one.
 */
export const RESET_FILE_ID = "file-platform-reset";

/* ------------------------------------------------------------------- graph -- */

/**
 * What the Graph stand-in has been asked to send, oldest first.
 *
 * It lives in Node, beside the mock, and the tests run inside workerd — so a test
 * cannot read this array directly. It reads it over the wire instead: a `fetch` from
 * a test goes through this same `outboundService`, so `GET
 * https://graph.facebook.com/__sent` is answered here rather than by Meta. That is
 * also why each test uses a recipient number of its own: the log is shared.
 */
const graphSent: {
  to: string;
  body: string;
  replyTo?: string;
  /** The media id a voice note named. */
  audio?: string;
  /** The media id a picture named, and what was written under it. */
  image?: string;
  caption?: string;
  /** The media id a document named, and the name it was sent under. */
  document?: string;
  filename?: string;
}[] = [];

/** What the Worker has uploaded to Graph's media store, oldest first. */
const graphUploads: { id: string; mime: string; bytes: number; name: string }[] = [];

/** Which inbound media ids the Worker has fetched the bytes of, oldest first. */
const graphDownloads: string[] = [];

/** What the Graph stand-in serves for any file a message attached. */
export const WHATSAPP_FILE_BODY = "a note the agent was sent";

/**
 * A recipient whose sends are refused with 131047, so the closed-window path can be
 * exercised without waiting a day.
 */
export const WINDOW_CLOSED_WA_ID = "10000000001";

/** Which WhatsApp Business Accounts the Worker asked to subscribe, oldest first. */
const graphSubscribed: string[] = [];

/** A WABA id Graph refuses to subscribe, so the reported failure can be tested. */
export const UNSUBSCRIBABLE_WABA_ID = "999999999999999";

/**
 * Meta's Graph API, enough of it to answer a message: send text, mark read, and tell
 * a test what it was asked to send.
 */
async function graphMock(request: Request, url: URL): Promise<Response> {
  if (url.pathname === "/__sent") {
    const to = url.searchParams.get("to");
    return json(to ? graphSent.filter((s) => s.to === to) : graphSent);
  }

  if (url.pathname === "/__subscribed") {
    return json(graphSubscribed);
  }

  if (url.pathname === "/__media") {
    return json(graphUploads);
  }

  // Inbound media: an id resolves to a URL, and the URL serves the bytes. Meta puts
  // that URL on its own CDN; here it is one more path on the stand-in, because the
  // Worker fetches whatever it is given.
  if (url.pathname.startsWith("/__inbound/")) {
    graphDownloads.push(url.pathname.slice("/__inbound/".length));
    return new Response(WHATSAPP_FILE_BODY, { headers: { "content-type": "text/plain" } });
  }
  if (url.pathname === "/__downloaded") {
    return json(graphDownloads);
  }
  if (/^\/v\d+\.\d+\/media-[\w-]+$/.test(url.pathname)) {
    const id = url.pathname.split("/").at(-1) ?? "";
    return json({
      id,
      url: `https://graph.facebook.com/__inbound/${id}`,
      file_size: WHATSAPP_FILE_BODY.length,
    });
  }

  // The media store. A voice note is uploaded here first and named by id on the send,
  // so a test can check the bytes that went out as well as the message that named them.
  if (url.pathname.endsWith("/media")) {
    const form = await request.formData();
    const file = form.get("file");
    const id = `media-mock${graphUploads.length + 1}`;
    graphUploads.push({
      id,
      mime: String(form.get("type") ?? ""),
      bytes: file instanceof File ? file.size : 0,
      name: file instanceof File ? file.name : "",
    });
    return json({ id });
  }

  // The account-level subscription, which is what makes Meta deliver anything.
  if (url.pathname.endsWith("/subscribed_apps")) {
    const waba = url.pathname.split("/").at(-2) ?? "";
    if (waba === UNSUBSCRIBABLE_WABA_ID) {
      return json(
        { error: { message: "Unsupported post request on this account", code: 100 } },
        400
      );
    }
    graphSubscribed.push(waba);
    return json({ success: true });
  }

  if (!url.pathname.endsWith("/messages")) {
    return json({ error: { message: `unmocked graph path ${url.pathname}`, code: 100 } }, 404);
  }

  const body = (await request.json().catch(() => ({}))) as {
    to?: string;
    status?: string;
    text?: { body?: string };
    audio?: { id?: string };
    image?: { id?: string; caption?: string };
    document?: { id?: string; filename?: string };
    context?: { message_id?: string };
  };
  // A read receipt names no recipient and sends nothing.
  if (body.status === "read") return json({ success: true });

  if (body.to === WINDOW_CLOSED_WA_ID) {
    return json(
      {
        error: {
          message: "Message failed to send because more than 24 hours have passed",
          code: 131047,
        },
      },
      400
    );
  }

  graphSent.push({
    to: body.to ?? "",
    body: body.text?.body ?? "",
    replyTo: body.context?.message_id,
    audio: body.audio?.id,
    image: body.image?.id,
    caption: body.image?.caption,
    document: body.document?.id,
    filename: body.document?.filename,
  });
  return json({
    messaging_product: "whatsapp",
    contacts: [{ input: body.to, wa_id: body.to }],
    messages: [{ id: `wamid.mock${graphSent.length}` }],
  });
}

/** What a mocked turn reports spending, in US dollars. */
/** What every PDF parses to: OpenRouter's file parser, answered by name. */
export const PDF_PARSED_TEXT = "PARSED-PDF-BODY the tenant may cancel with ninety days notice";

/** The PDF parse call: a one-token reply whose annotations carry each file's text. */
function parsed(body: ChatBody) {
  const files = (body.messages ?? []).flatMap((m) =>
    Array.isArray(m.content)
      ? (m.content as { type?: string; file?: { filename?: string } }[]).filter(
          (p) => p.type === "file"
        )
      : []
  );
  return json({
    id: "chatcmpl-mock",
    object: "chat.completion",
    created: 1,
    model: "mock/model",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: ".",
          annotations: files.map((f) => ({
            type: "file",
            file: { name: f.file?.filename, content: [{ type: "text", text: PDF_PARSED_TEXT }] },
          })),
        },
        finish_reason: "stop",
      },
    ],
    usage: usage(),
  });
}

/** What one embeddings call costs in the mock. */
export const EMBEDDING_COST = 0.00001;
/**
 * Embeddings that put texts sharing a "topic" close together: each vector counts the
 * text's words against a few topic lists, so "price" and "cost" land side by side the
 * way a real model would put them. An input starting "!!embedfail" fails the call.
 */
async function embedded(request: Request): Promise<Response> {
  const body = (await request.json().catch(() => ({}))) as { input?: string[] };
  const inputs = body.input ?? [];
  if (inputs.some((t) => t.startsWith("!!embedfail"))) {
    return json({ error: { message: "embedding provider down" } }, 502);
  }
  const topics = [
    ["cost", "price", "pricing", "dollars", "fee", "cheap"],
    ["weather", "sunny", "rain", "beach"],
    ["cancel", "notice", "lease", "terminate"],
  ];
  const vector = (text: string) => {
    const w = text.toLowerCase().match(/[a-z]+/g) ?? [];
    return [...topics.map((t) => w.filter((x) => t.includes(x)).length), 0.01];
  };
  return json({
    data: inputs.map((t, index) => ({ object: "embedding", index, embedding: vector(t) })),
    usage: { prompt_tokens: inputs.length, total_tokens: inputs.length, cost: EMBEDDING_COST },
  });
}

export const COST_PER_TURN = 0.0025;

/** Tokens a mocked turn reports, so usage rows have something to hold. */
export const PROMPT_TOKENS = 11;
export const COMPLETION_TOKENS = 7;

/** What the mock replies with, absent a trigger. */
export const replyTo = (message: string) => `You said: ${message}`;

/** What a first compaction summarises a conversation to. */
export const FIRST_SUMMARY = "MOCK-SUMMARY-FIRST";

/** What a compaction that folds in an earlier summary answers with. */
export const UPDATED_SUMMARY = "MOCK-SUMMARY-UPDATED";

/** What `!!schedule` asks the agent to run later. */
export const SCHEDULED_PROMPT = "the standup digest";

/** What `!!voice` asks to have spoken. */
export const SPOKEN_TEXT = "Here is the answer, out loud.";

/**
 * How many samples a mocked voice note is spoken in: a quarter-second at 24 kHz, the rate
 * the real model answers at.
 */
const SPOKEN_SAMPLES = 6000;

/**
 * The samples the speaking model returns: a quiet tone, because an Opus encoder has to
 * be handed something and silence encodes to nothing recognisable. Not words — nothing
 * in a test listens — but the right rate, the right depth, and the right container once
 * the agent has packed it.
 */
function spokenPcm(offset: number, samples: number): string {
  const pcm = new Int16Array(samples);
  for (let i = 0; i < samples; i++) {
    pcm[i] = Math.round(8000 * Math.sin((2 * Math.PI * 220 * (offset + i)) / 24000));
  }
  const bytes = new Uint8Array(pcm.buffer);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

type ChatBody = {
  model?: string;
  stream?: boolean;
  modalities?: string[];
  messages?: { role: string; content?: unknown }[];
  tool_choice?: unknown;
  tools?: unknown[];
  plugins?: { id?: string }[];
};

/**
 * Every chat request the Worker has made, oldest first — read by a test the same way
 * the Telegram and Graph logs are, over the wire at `GET
 * https://openrouter.ai/__requests`. It is what lets a test assert on the body the AI
 * SDK actually produced rather than on a body assembled beside it: whether the system
 * prompt carries a cache breakpoint is a fact about the real request or it is nothing.
 *
 * The log is shared by the whole file, so a test finds its own request by a token it
 * put in the message it sent: `?contains=<token>`.
 */
const chatRequests: ChatBody[] = [];
/** The key each of those requests was sent with, beside its body: `GET /__chat-keys?contains=`. */
const chatKeys: { key: string; body: string }[] = [];

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });

/** The last thing the user actually typed, which is where the triggers live. */
function lastUserMessage(body: ChatBody): string {
  // The time a message was sent leads it (see `sentAt`); it is not something typed.
  return lastUserContent(body).replace(/^\[Sent [^\]]*\]\n/, "");
}

function lastUserContent(body: ChatBody): string {
  const messages = body.messages ?? [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role !== "user") continue;
    const content = message.content;
    if (typeof content === "string") return content;
    // The SDK sends an array of parts once a turn carries files.
    if (Array.isArray(content)) {
      const text = content.find(
        (part): part is { type: string; text: string } =>
          typeof part === "object" && part !== null && (part as { type?: string }).type === "text"
      );
      if (text) return text.text;
    }
  }
  return "";
}

/** Whether this request is the second leg of a tool call — the SDK sending the result back. */
const carriesToolResult = (body: ChatBody) => (body.messages ?? []).some((m) => m.role === "tool");

const usage = () => ({
  prompt_tokens: PROMPT_TOKENS,
  completion_tokens: COMPLETION_TOKENS,
  total_tokens: PROMPT_TOKENS + COMPLETION_TOKENS,
  cost: COST_PER_TURN,
});

/** A non-streamed completion, which is what the title call asks for. */
function completion(content: string) {
  return json({
    id: "chatcmpl-mock",
    object: "chat.completion",
    created: 1,
    model: "mock/model",
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: usage(),
  });
}

/** A one-pixel PNG, as a data URL: what the drawing model answers with. */
const PIXEL_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

/** A completion carrying a drawn image, which is how an image model answers. */
function drawn() {
  return json({
    id: "chatcmpl-mock",
    object: "chat.completion",
    created: 1,
    model: "mock/image",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: "", images: [{ image_url: { url: PIXEL_PNG } }] },
        finish_reason: "stop",
      },
    ],
    usage: usage(),
  });
}

/** What a text-to-speech call sends to `/audio/speech`. */
type SpeechBody = { model?: string; input?: string; voice?: string; response_format?: string };

/** Every speech request the Worker has made, oldest first; read at `GET /__speech`. */
const speechRequests: SpeechBody[] = [];

/**
 * How a text-to-speech model answers: raw PCM, its rate in the content type, as Gemini's
 * do on OpenRouter. The two refusals are the real ones, quoted from OpenRouter: Gemini
 * offers no container but `pcm` and `wav`, and some providers need a named voice.
 */
async function spoken(request: Request): Promise<Response> {
  const body = (await request.json().catch(() => ({}))) as SpeechBody;
  speechRequests.push(body);
  if (body.response_format !== "pcm" && body.response_format !== "wav") {
    return json(
      {
        error: {
          message: `response_format "${body.response_format}" is not supported by this provider. Supported: pcm, wav.`,
          code: 400,
        },
      },
      400
    );
  }
  if (!body.voice) {
    return json(
      { error: { message: "An explicit voice is required for this TTS provider.", code: 400 } },
      400
    );
  }
  const pcm = Uint8Array.from(atob(spokenPcm(0, SPOKEN_SAMPLES)), (c) => c.charCodeAt(0));
  return new Response(pcm, {
    headers: { "content-type": "audio/pcm;rate=24000;channels=1" },
  });
}

/**
 * Model ids OpenRouter's Zero Data Retention list carries here: every id the shipped
 * settings name, and the ones tests make up. Anything else — `vendor/no-zdr` is the one
 * tests use — has no such endpoint and is refused when saved.
 */
export const ZDR_TEST_MODELS = [
  ...shipped.models.map((m) => m.id),
  shipped.default_model,
  shipped.embedding_model,
  ...Object.values(shipped.field_options).flatMap((menu) => menu.map((o) => o.id)),
  "vendor/default",
  "vendor/model",
  "vendor/x",
  "vendor/first",
  "vendor/second",
  "owner/model",
  "mock/model",
  "a/b",
  "openai/gpt-5-mini",
  "z-ai/glm-5.3",
  "anthropic/claude-haiku-4.5",
  "anthropic/claude-sonnet-4.5",
];

/** OpenRouter's `GET /api/v1/endpoints/zdr`: one endpoint per model, in its real shape. */
function zdrEndpoints(): Response {
  return json({
    data: ZDR_TEST_MODELS.map((id) => ({
      name: `Mock | ${id}`,
      model_id: id,
      provider_name: "Mock",
      tag: "mock",
    })),
  });
}

/**
 * An SSE stream in the shape the AI SDK reads: deltas, then a final chunk carrying
 * `finish_reason` and the usage the turn is billed on.
 */
function stream(chunks: Record<string, unknown>[]) {
  const body = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(body, {
    headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
  });
}

const chunk = (delta: Record<string, unknown>, finish: string | null = null) => ({
  id: "chatcmpl-mock",
  object: "chat.completion.chunk",
  created: 1,
  model: "mock/model",
  choices: [{ index: 0, delta, finish_reason: finish }],
});

const finalChunk = () => ({
  id: "chatcmpl-mock",
  object: "chat.completion.chunk",
  created: 1,
  model: "mock/model",
  choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
  usage: usage(),
});

/** How long a `!!slow` reply keeps the turn waiting before a word of it arrives. */
export const SLOW_REPLY_MS = 700;

/** The text reply, streamed one word at a time so the SSE path is genuinely exercised. */
function streamedText(text: string) {
  const words = text.split(" ");
  return stream([
    chunk({ role: "assistant", content: "" }),
    ...words.map((word, i) => chunk({ content: i === 0 ? word : ` ${word}` })),
    finalChunk(),
  ]);
}

/** What a `!!failloop` model says once it may no longer call tools. */
export const FAILLOOP_REPLY = "The tool kept failing, so I stopped.";

/** What a `!!leak` model says before the tool call it writes out as text. */
export const LEAK_PREFIX = "Let me look deeper.";

/** A DeepSeek tool call written out as text, as a `!!leak` model sends it. */
export const LEAKED_DSML =
  '<｜DSML｜tool_calls> <｜DSML｜invoke name="mcp_docs_search"> <｜DSML｜parameter name="query" string="true">lane</｜DSML｜parameter> </｜DSML｜invoke> </｜DSML｜tool_calls>';

/** Whether a request leaves the model no tool to call: banned, or none sent at all. */
const mayNotCallTools = (body: ChatBody) => body.tool_choice === "none" || !body.tools?.length;

/** What a `!!toolloop` model says once it may no longer call tools. */
export const TOOLLOOP_REPLY = "Here is what I found so far.";

/** A streamed tool call, which is how a turn that uses a tool begins. */
function streamedToolCall(name: string, args: Record<string, unknown>) {
  return stream([
    chunk({ role: "assistant", content: "" }),
    chunk({
      tool_calls: [
        {
          index: 0,
          id: "call_mock_1",
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        },
      ],
    }),
    {
      id: "chatcmpl-mock",
      object: "chat.completion.chunk",
      created: 1,
      model: "mock/model",
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
      usage: usage(),
    },
  ]);
}

/* ------------------------------------------------------------- mcp server -- */

/**
 * The tools the MCP stand-in advertises.
 *
 * Shaped like a real server's list and not like a convenient one: a handful that do
 * the work, and two whose names say `admin`, which is what the recommendation is meant
 * to leave behind. Exported so a test asserts against the same names the Worker saw.
 */
export const MCP_TOOLS = [
  { name: "search_pages", description: "Search every page in the workspace by text." },
  { name: "read_page", description: "Read one page's blocks and properties." },
  { name: "create_page", description: "Create a page in a database." },
  { name: "update_page", description: "Change a page's properties." },
  { name: "admin_list_users", description: "List every user in the workspace." },
  { name: "admin_audit_log", description: "Read the workspace audit log." },
].map((tool) => ({ ...tool, inputSchema: { type: "object", properties: {} } }));

/** The names the recommendation is expected to keep, once `admin_*` is dropped. */
export const MCP_KEPT = MCP_TOOLS.filter((t) => !t.name.includes("admin")).map((t) => t.name);

/**
 * A tool that takes a file's bytes by id, which is what marks a server as one the
 * agent posts attachments to. Advertised by the server at `/files/mcp`.
 */
export const MCP_UPLOAD_TOOL = {
  name: "ingest_resume",
  description: "Store a resume.",
  inputSchema: {
    type: "object",
    properties: { text: { type: "string" }, upload_id: { type: "string" } },
  },
};

/**
 * A tool whose answer carries a picture and a workbook besides its words, the way a
 * spreadsheet server answers. Served at `/media/mcp`, which also takes uploads.
 */
export const MCP_MEDIA_TOOL = {
  name: "build_report",
  description: "Build a report.",
  inputSchema: { type: "object", properties: { upload_id: { type: "string" } } },
};

/** What the server at `/` says, on `initialize`, about using its tools. */
export const MCP_INSTRUCTIONS = "Search before reading a page.";

/** A 1x1 PNG, and the bytes of the workbook `build_report` returns. */
export const MOCK_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
export const MOCK_XLSX_TEXT = "PK workbook bytes";

/** What was posted to `/files/uploads`, oldest first. Read at `https://mcp.test/__uploads`. */
const mcpUploads: { upload_id: string; mime: string; bytes: number; authorization: string }[] = [];

/** The arguments of every `tools/call`, oldest first. Read at `https://mcp.test/__calls`. */
const mcpCalls: { path: string; name: string; arguments: Record<string, unknown> }[] = [];

/**
 * An MCP server, enough of one to be connected to and asked what it can do.
 *
 * Plain JSON-RPC over one POST, which is the half of Streamable HTTP this Worker uses.
 * A server at `/empty` lists nothing, which is how a test reaches the route's "refresh
 * it first" answer without deleting a row's tools behind its back.
 */
async function mcpMock(request: Request, url: URL): Promise<Response> {
  if (url.pathname === "/__uploads") return json(mcpUploads);
  if (url.pathname === "/__calls") return json(mcpCalls);
  // A server that advertises an upload tool but turns uploads away.
  if (url.pathname === "/refuses/uploads") return json({ error: "unauthorized" }, 401);
  if (url.pathname === "/files/uploads" || url.pathname === "/media/uploads") {
    const upload_id = `up-${mcpUploads.length + 1}`;
    mcpUploads.push({
      upload_id,
      mime: request.headers.get("content-type") ?? "",
      bytes: (await request.arrayBuffer()).byteLength,
      authorization: request.headers.get("authorization") ?? "",
    });
    return json({ upload_id });
  }
  const body = (await request.json().catch(() => ({}))) as {
    id?: number;
    method?: string;
    params?: { name?: string; arguments?: Record<string, unknown> };
  };
  const reply = (result: unknown) => json({ jsonrpc: "2.0", id: body.id ?? 1, result }, 200);

  if (body.method === "initialize") {
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: body.id ?? 1,
        result: {
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "mock-mcp", version: "1.0" },
          ...(url.pathname === "/" ? { instructions: MCP_INSTRUCTIONS } : {}),
        },
      }),
      { headers: { "content-type": "application/json", "mcp-session-id": "mock-session" } }
    );
  }
  if (body.method === "tools/list") {
    if (url.pathname === "/files/mcp" || url.pathname === "/refuses/mcp")
      return reply({ tools: [...MCP_TOOLS, MCP_UPLOAD_TOOL] });
    if (url.pathname === "/media/mcp") return reply({ tools: [MCP_MEDIA_TOOL] });
    return reply({ tools: url.pathname === "/empty" ? [] : MCP_TOOLS });
  }
  if (body.method === "tools/call") {
    mcpCalls.push({
      path: url.pathname,
      name: body.params?.name ?? "",
      arguments: body.params?.arguments ?? {},
    });
    if (url.pathname === "/media/mcp") {
      return reply({
        content: [
          { type: "text", text: "Report built." },
          { type: "image", data: MOCK_PNG, mimeType: "image/png" },
          {
            type: "resource",
            resource: {
              uri: "file:///Client%20report.xlsx",
              mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
              blob: btoa(MOCK_XLSX_TEXT),
            },
          },
        ],
      });
    }
    // Like analyst-mcp: a tool that needs a file refuses a call that passed none.
    if (body.params?.name === MCP_UPLOAD_TOOL.name && !body.params.arguments?.upload_id) {
      return reply({
        content: [{ type: "text", text: "pass exactly one of upload_id or inbox_file" }],
        isError: true,
      });
    }
    return reply({ content: [{ type: "text", text: "done" }] });
  }
  // A notification, which carries no id and expects no envelope.
  return json({ jsonrpc: "2.0", result: {} });
}

/* ------------------------------------------------------------ openrouter -- */

/** A tool name the server never advertised, which the Worker is expected to drop. */
export const INVENTED_TOOL = "mock_tool_that_does_not_exist";

/**
 * Whether this is the "which of these tools should the agent keep" call rather than a
 * turn. Recognised by its own system prompt, so a test never has to know the route.
 */
function isToolChoice(body: ChatBody): boolean {
  return (body.messages ?? []).some(
    (m) =>
      m.role === "system" &&
      typeof m.content === "string" &&
      m.content.includes("which of an MCP server's tools")
  );
}

/**
 * The choice, made from the catalog the Worker sent rather than from a fixed list — so
 * a test asserts on real filtering of its own server's tools.
 *
 * Keeps everything whose name does not say `admin`, and adds one tool the server never
 * offered: the Worker is supposed to drop a name it cannot match, and a mock that only
 * ever answers truthfully never proves that. A server named `nonsense` gets prose
 * instead of JSON, which is the unparseable case.
 */
function chosenTools(catalog: string): Response {
  if (/The server "[^"]*nonsense/.test(catalog)) {
    return completion("I would keep the useful ones, I think.");
  }
  const names = [...catalog.matchAll(/^- ([^:\n]+):/gm)].map((m) => m[1]);
  const keep = names.filter((name) => !name.includes("admin"));
  return completion(JSON.stringify({ keep: [...keep, INVENTED_TOOL] }));
}

/**
 * Handle one outbound request. Returns a 503 for any host that is not OpenRouter, so
 * a test that reaches for the network fails loudly instead of going out to it.
 */
/* --------------------------------------------------------------------- rpc -- */

/**
 * Transactions the payment tests put on the chain, by hash (EVM) or signature (Solana).
 * A test loads one with `POST https://rpc.test/__tx { hash, ...answers }`; the Worker then
 * reads it back through the ordinary JSON-RPC calls, at `https://rpc.test/<network>`.
 */
const chainTxs = new Map<string, Record<string, unknown>>();

/** Mainnet's ETH/USD answer, $2,000 with Chainlink's 8 decimals. */
export const MOCK_ETH_USD = 2000;
/** Every EVM chain stands at this block. */
export const MOCK_BLOCK = 100;

async function rpcMock(request: Request, url: URL): Promise<Response> {
  if (url.pathname === "/__tx") {
    const body = (await request.json()) as { hash: string };
    chainTxs.set(body.hash, body);
    return json({ ok: true });
  }
  // A public endpoint that turns the Worker away, as Solana's does Cloudflare.
  if (url.pathname.includes("refuses")) return new Response("forbidden", { status: 403 });
  const { id, method, params } = (await request.json()) as {
    id: number;
    method: string;
    params: unknown[];
  };
  const word = (n: bigint) => n.toString(16).padStart(64, "0");
  const known = chainTxs.get(String(params?.[0] ?? ""));
  const result = (() => {
    switch (method) {
      case "eth_call":
        return `0x${word(1n)}${word(BigInt(MOCK_ETH_USD) * 100_000_000n)}${word(0n)}${word(0n)}${word(1n)}`;
      case "eth_blockNumber":
        return `0x${MOCK_BLOCK.toString(16)}`;
      case "eth_getTransactionReceipt":
        return known?.receipt ?? null;
      case "eth_getTransactionByHash":
        return known?.tx ?? null;
      case "eth_getBlockByNumber":
        return { timestamp: `0x${Math.floor(Date.now() / 1000).toString(16)}` };
      case "getTransaction":
        return known?.solana ?? null;
      default:
        return undefined;
    }
  })();
  if (result === undefined)
    return json({ jsonrpc: "2.0", id, error: { message: `unmocked ${method}` } });
  return json({ jsonrpc: "2.0", id, result });
}

/* --------------------------------------------------------- provisioned keys -- */

/**
 * Keys made with a provisioning key, by hash. A provisioning key is any bearer starting
 * `sk-or-prov`; one containing `down` is refused, as an OpenRouter outage. Tests read the
 * keys back at `GET https://openrouter.ai/__keys`.
 */
const madeKeys = new Map<string, { name: string; limit: number; key: string }>();

export const PROVISIONING_KEY = "sk-or-prov-test";

async function provisionedKeysMock(request: Request, url: URL): Promise<Response> {
  if (url.pathname === "/__keys") return json(Object.fromEntries(madeKeys));
  const auth = request.headers.get("authorization") ?? "";
  if (!auth.startsWith("Bearer sk-or-prov")) return json({ error: "not a provisioning key" }, 401);
  if (auth.includes("down")) return json({ error: "down" }, 503);
  const hash = decodeURIComponent(url.pathname.slice("/api/v1/keys/".length));
  if (request.method === "GET")
    return json({ data: [...madeKeys.keys()].map((h) => ({ hash: h })) });
  if (request.method === "POST") {
    const body = (await request.json()) as { name: string; limit: number };
    const made = { hash: crypto.randomUUID(), key: `sk-or-v1-${crypto.randomUUID()}` };
    madeKeys.set(made.hash, { name: body.name, limit: body.limit, key: made.key });
    return json({ data: { hash: made.hash, name: body.name, limit: body.limit }, key: made.key });
  }
  const known = madeKeys.get(hash);
  if (!known) return json({ error: "no such key" }, 404);
  if (request.method === "DELETE") {
    madeKeys.delete(hash);
    return json({ deleted: true });
  }
  return json({ error: "unmocked" }, 405);
}

/** The rupees per dollar the stand-in rate source answers with. */
export const INR_PER_USD = 93.93;

/** The Razorpay key secret the stand-in accepts; any other is refused. */
export const RAZORPAY_SECRET = "rzp-secret-ok";

const razorpayOrders = new Map<string, { amount: number; currency: string }>();
const razorpayPayments = new Map<
  string,
  { id: string; order_id: string; amount: number; currency: string; status: string }
>();

/**
 * A stand-in for Razorpay's API. A test pays an order with `POST
 * https://api.razorpay.com/__pay { order_id, status?, amount?, currency? }`, as the checkout would,
 * and gets the payment's id back; the Worker then reads it through the ordinary API.
 */
async function razorpayMock(request: Request, url: URL): Promise<Response> {
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const rid = (prefix: string) => `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 14)}`;
  if (url.pathname === "/__pay") {
    const body = (await request.json()) as {
      order_id: string;
      status?: string;
      amount?: number;
      currency?: string;
    };
    const order = razorpayOrders.get(body.order_id);
    const payment = {
      id: rid("pay"),
      order_id: body.order_id,
      amount: body.amount ?? order?.amount ?? 0,
      currency: body.currency ?? order?.currency ?? "INR",
      status: body.status ?? "captured",
    };
    razorpayPayments.set(payment.id, payment);
    return json(payment);
  }
  const auth = request.headers.get("authorization") ?? "";
  const secret = atob(auth.replace(/^Basic\s+/i, "")).split(":")[1];
  if (secret !== RAZORPAY_SECRET) {
    return json({ error: { description: "Authentication failed" } }, 401);
  }
  if (url.pathname === "/v1/orders" && request.method === "GET") return json({ items: [] });
  if (url.pathname === "/v1/orders" && request.method === "POST") {
    const body = (await request.json()) as { amount: number; currency: string };
    const id = rid("order");
    razorpayOrders.set(id, body);
    return json({ id, ...body, status: "created" });
  }
  const paid = url.pathname.match(/^\/v1\/payments\/([^/]+)(\/capture)?$/);
  const payment = paid && razorpayPayments.get(paid[1]);
  if (!payment) return json({ error: { description: "The id provided does not exist" } }, 400);
  if (paid[2] && request.method === "POST") payment.status = "captured";
  return json(payment);
}

/** The Twilio API key secret the stand-in accepts; any other is refused. */
export const TWILIO_SECRET = "twilio-secret-ok";

/** Numbers the Twilio stand-in holds, by SID; a released one is removed. */
const twilioNumbers = new Map<string, { number: string; account: string; sms_url: string }>();
const twilioReleased: string[] = [];
/** Subaccounts the stand-in opened, by SID, with their auth tokens. */
const twilioSubaccounts = new Map<string, string>();
/** WhatsApp senders, by SID. */
const twilioSenders = new Map<string, { account: string; body: unknown; status: string }>();

/**
 * A stand-in for Twilio's REST API: buying, moving and releasing numbers, subaccounts,
 * and WhatsApp senders. Tests read its state at `https://api.twilio.com/__released`,
 * `/__numbers/{sid}` and `/__senders/{sid}`, and set a sender's status with a POST to
 * `/__senders/{sid}` (`{ status }`).
 */
async function twilioMock(request: Request, url: URL): Promise<Response> {
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  if (url.pathname === "/__released") return json(twilioReleased);
  const peek = url.pathname.match(/^\/__(numbers|senders)\/([^/]+)$/);
  if (peek) {
    const map = peek[1] === "numbers" ? twilioNumbers : twilioSenders;
    if (peek[1] === "senders" && request.method === "POST") {
      const s = twilioSenders.get(peek[2]);
      if (s) s.status = ((await request.json()) as { status: string }).status;
    }
    return json(map.get(peek[2]) ?? null);
  }
  const [user, secret] = atob(
    (request.headers.get("authorization") ?? "").replace(/^Basic\s+/i, "")
  ).split(":");
  // The deployment's own credentials, or one subaccount's SID and auth token.
  const sub = twilioSubaccounts.get(user);
  const caller =
    sub !== undefined ? (secret === sub ? user : "") : secret === TWILIO_SECRET ? "parent" : "";
  if (!caller) return json({ message: "Authenticate" }, 401);

  if (url.hostname === "messaging.twilio.com") {
    if (caller === "parent") return json({ message: "Use the subaccount" }, 403);
    if (url.pathname === "/v2/Channels/Senders" && request.method === "POST") {
      const body = (await request.json()) as { sender_id?: string };
      const sid = `XE${crypto.randomUUID().replace(/-/g, "")}`;
      twilioSenders.set(sid, { account: caller, body, status: "CREATING" });
      return json({ sid, status: "CREATING", sender_id: body.sender_id }, 201);
    }
    const one = url.pathname.match(/^\/v2\/Channels\/Senders\/([^/]+)$/);
    const s = one && twilioSenders.get(one[1]);
    if (s && s.account === caller) return json({ sid: one![1], status: s.status });
    return json({ message: "not found" }, 404);
  }

  if (url.pathname === "/2010-04-01/Accounts.json" && request.method === "POST") {
    if (caller !== "parent") return json({ message: "Forbidden" }, 403);
    const sid = `AC${crypto.randomUUID().replace(/-/g, "")}`;
    const token = crypto.randomUUID().replace(/-/g, "");
    twilioSubaccounts.set(sid, token);
    return json({ sid, auth_token: token }, 201);
  }
  const account = url.pathname.match(/^\/2010-04-01\/Accounts\/([^/.]+)/)?.[1] ?? "";
  // A subaccount acts only on itself; the stand-in's parent account is any other SID.
  const acting = twilioSubaccounts.has(account) ? account : "parent";
  if (caller !== "parent" && caller !== acting) return json({ message: "Forbidden" }, 403);
  const path = url.pathname.replace(/^\/2010-04-01\/Accounts\/[^/.]+/, "");
  if (path === ".json") return json({ status: "active" });
  if (path === "/AvailablePhoneNumbers/US/Local.json") {
    const digits = String(Math.floor(Math.random() * 1e9)).padStart(9, "0");
    return json({
      available_phone_numbers: [{ phone_number: `+1${digits.slice(0, 3)}5${digits.slice(3)}` }],
    });
  }
  if (path === "/IncomingPhoneNumbers.json" && request.method === "POST") {
    const number = new URLSearchParams(await request.text()).get("PhoneNumber") ?? "";
    const sid = `PN${crypto.randomUUID().replace(/-/g, "")}`;
    twilioNumbers.set(sid, { number, account: acting, sms_url: "" });
    return json({ sid, phone_number: number }, 201);
  }
  const owned = path.match(/^\/IncomingPhoneNumbers\/([^/]+)\.json$/);
  const held = owned && twilioNumbers.get(owned[1]);
  if (!owned || !held || held.account !== acting) return json({ message: "not found" }, 404);
  if (request.method === "DELETE") {
    twilioNumbers.delete(owned[1]);
    twilioReleased.push(owned[1]);
    return new Response(null, { status: 204 });
  }
  if (request.method === "POST") {
    const form = new URLSearchParams(await request.text());
    const to = form.get("AccountSid");
    if (to) {
      if (!twilioSubaccounts.has(to)) return json({ message: "No such account" }, 400);
      held.account = to;
    }
    if (form.has("SmsUrl")) held.sms_url = form.get("SmsUrl") ?? "";
    return json({ sid: owned[1], phone_number: held.number, account_sid: held.account });
  }
  return json({ message: "not found" }, 404);
}

export async function openrouterMock(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (url.hostname === "rpc.test") return rpcMock(request, url);
  if (url.hostname === "graph.facebook.com") return graphMock(request, url);
  if (url.hostname === "telegram.test") return telegramMock(request, url);
  if (url.hostname === "mcp.test") return mcpMock(request, url);
  // The test issuer's public keys, so tokens from test/clerk.ts verify for real.
  if (url.hostname === "clerk.test" && url.pathname === "/.well-known/jwks.json")
    return json(TEST_CLERK_JWKS);
  // Userinfo for a test access token: the address is its `sub` (test/clerk.ts), and a
  // `test_unverified` claim makes it unverified. The signature was checked by the Worker.
  if (url.hostname === "clerk.test" && url.pathname === "/oauth/userinfo") {
    const token = (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
    try {
      const claims = JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
      return json({ sub: claims.sub, email: claims.sub, email_verified: !claims.test_unverified });
    } catch {
      return json({ error: "invalid_token" }, 401);
    }
  }
  if (url.hostname === "api.razorpay.com") return razorpayMock(request, url);
  if (url.hostname === "api.twilio.com" || url.hostname === "messaging.twilio.com") {
    return twilioMock(request, url);
  }
  // Frankfurter's daily rupee rate.
  if (url.hostname === "api.frankfurter.dev") {
    return new Response(JSON.stringify({ base: "USD", rates: { INR: INR_PER_USD } }), {
      headers: { "content-type": "application/json" },
    });
  }
  if (url.hostname !== "openrouter.ai") {
    return new Response(`blocked outbound request to ${url.hostname}`, { status: 503 });
  }

  // The key check the create-agent route makes before an agent is written.
  if (url.pathname === "/api/v1/key") {
    const auth = request.headers.get("authorization") ?? "";
    if (auth.includes("sk-invalid")) return json({ error: "invalid" }, 401);
    return json({ data: { label: "mock key", limit: auth.includes("unlimited") ? null : 10 } });
  }

  if (url.pathname.startsWith("/api/v1/keys") || url.pathname === "/__keys") {
    return provisionedKeysMock(request, url);
  }

  if (url.pathname === "/__requests") {
    const contains = url.searchParams.get("contains");
    return json(
      contains ? chatRequests.filter((b) => JSON.stringify(b).includes(contains)) : chatRequests
    );
  }

  if (url.pathname === "/__chat-keys") {
    const contains = url.searchParams.get("contains") ?? "";
    return json(chatKeys.filter((k) => k.body.includes(contains)).map((k) => k.key));
  }

  if (url.pathname === "/api/v1/embeddings") return embedded(request);
  if (url.pathname === "/api/v1/endpoints/zdr") return zdrEndpoints();
  if (url.pathname === "/api/v1/audio/speech") return spoken(request);
  if (url.pathname === "/__speech") return json(speechRequests);
  if (url.pathname !== "/api/v1/chat/completions") {
    return json({ error: `unmocked OpenRouter path ${url.pathname}` }, 404);
  }

  const body = (await request.json().catch(() => ({}))) as ChatBody;
  chatRequests.push(body);
  chatKeys.push({
    key: (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, ""),
    body: JSON.stringify(body),
  });
  const message = lastUserMessage(body);

  if (message.startsWith("!!fail500")) {
    return json({ error: { message: "Provider returned error" } }, 500);
  }
  if (message.startsWith("!!fail401")) {
    return json({ error: { message: "No auth credentials found" } }, 401);
  }

  if (body.modalities?.includes("image")) return drawn();

  // Choosing which of a server's tools to keep. Not streamed either, so it has to be
  // answered before the title call below, which would hand it the words "Mock Title".
  if (isToolChoice(body)) return chosenTools(message);

  // A compaction: Think's summary prompt, not streamed. Answered before the title
  // call, which would hand the summary the words "Mock Title".
  if (!body.stream && message.includes("NEW TURNS TO INCORPORATE"))
    return completion(UPDATED_SUMMARY);
  if (!body.stream && message.includes("CONVERSATION TO SUMMARIZE"))
    return completion(FIRST_SUMMARY);

  // A PDF parse: not streamed, so answered before the title call.
  if (body.plugins?.some((p) => p.id === "file-parser")) return parsed(body);

  // The title call: no streaming, and a system prompt asking for a name.
  if (!body.stream) return completion("Mock Title");

  if (message.startsWith("!!schedule")) {
    if (carriesToolResult(body)) return streamedText("Scheduled it.");
    // A second out, so the alarm lands inside a test's patience.
    return streamedToolCall("schedule_task", { when: "1", prompt: SCHEDULED_PROMPT });
  }

  if (message.startsWith("!!voice")) {
    if (carriesToolResult(body)) return streamedText("Sent it.");
    return streamedToolCall("send_voice_note", { text: SPOKEN_TEXT });
  }

  if (message.startsWith("!!draw")) {
    if (carriesToolResult(body)) return streamedText("Drew it.");
    return streamedToolCall("generate_image", { prompt: "a mock drawing" });
  }

  // `!!edit <id>`: change the image with that id, as a model asked to edit a picture does.
  if (message.startsWith("!!edit")) {
    if (carriesToolResult(body)) return streamedText("Edited it.");
    return streamedToolCall("generate_image", {
      prompt: "add a sad cat",
      image_ids: [message.split(/\s+/)[1]],
    });
  }

  // `!!repeat <tool>`: call that tool with the same arguments again, as a looping model does.
  if (message.startsWith("!!repeat")) {
    const results = (body.messages ?? []).filter((m) => m.role === "tool").length;
    if (results >= 2) return streamedText("Done.");
    return streamedToolCall(message.split(/\s+/)[1], { query: "same" });
  }

  // `!!ingestbare <tool>`: call that tool without the attachment, as a weaker model does.
  if (message.startsWith("!!ingestbare")) {
    if (carriesToolResult(body)) return streamedText("Couldn't store it.");
    return streamedToolCall(message.split(/\s+/)[1], { text: "a resume" });
  }

  // `!!ingest <tool>`: hand the attachment the turn names to that tool, as a model would.
  if (message.startsWith("!!ingest")) {
    if (carriesToolResult(body)) return streamedText("Stored it.");
    const ref = JSON.stringify(body.messages).match(/attachment:[\w-]+/)?.[0] ?? "";
    return streamedToolCall(message.split(/\s+/)[1], { text: "a resume", upload_id: ref });
  }

  // `!!exportnamed <tool>`: call that tool, then name the workbook without linking it.
  if (message.startsWith("!!exportnamed")) {
    if (carriesToolResult(body)) return streamedText("I exported **Client report.xlsx** for you.");
    return streamedToolCall(message.split(/\s+/)[1], {});
  }

  // `!!export <tool>`: call that tool, then link the workbook its result carried.
  if (message.startsWith("!!export")) {
    if (carriesToolResult(body)) {
      const link = JSON.stringify(body.messages).match(/\[[^\]]+\.xlsx\]\([^)]+\)/)?.[0];
      return streamedText(`Your dashboard is ready: ${link ?? "(no link)"}`);
    }
    return streamedToolCall(message.split(/\s+/)[1], {});
  }

  // `!!failloop <tool>`: a model that repeats one failing call for as long as it is let.
  // An empty prompt makes `schedule_task` fail; a tool the turn lacks fails in the SDK.
  if (message.startsWith("!!failloop")) {
    if (mayNotCallTools(body)) return streamedText(FAILLOOP_REPLY);
    return streamedToolCall(message.split(/\s+/)[1], { prompt: "", when: "1" });
  }

  // `!!leak` / `!!leakonly`: a model that writes its tool call out as text.
  if (message.startsWith("!!leakonly")) return streamedText(LEAKED_DSML);
  if (message.startsWith("!!leak")) return streamedText(`${LEAK_PREFIX}\n\n${LEAKED_DSML}`);

  // `!!toolloop`: a model that keeps calling a tool that works, for as long as it is let.
  if (message.startsWith("!!toolloop")) {
    if (mayNotCallTools(body)) return streamedText(TOOLLOOP_REPLY);
    return streamedToolCall("list", { path: "/" });
  }

  // `!!command <command> [argument]`: call `run_command`, then repeat what it said.
  if (message.startsWith("!!command")) {
    if (carriesToolResult(body)) {
      const result = (body.messages ?? []).filter((m) => m.role === "tool").at(-1)?.content;
      return streamedText(
        `Command said: ${typeof result === "string" ? result : JSON.stringify(result)}`
      );
    }
    const [, command, ...rest] = message.split(/\s+/);
    return streamedToolCall(
      "run_command",
      rest.length ? { command, argument: rest.join(" ") } : { command }
    );
  }

  if (message.startsWith("!!toolcall")) {
    // Second leg: the SDK has sent the tool's result back, so answer for real.
    if (carriesToolResult(body)) return streamedText("I listed the workspace.");
    return streamedToolCall("list", { path: "/" });
  }

  // A reply that takes its time. Every other trigger answers in one go, which leaves
  // no moment in which a turn is still running — and a command that interrupts one
  // has nothing to interrupt.
  if (message.startsWith("!!slow")) {
    await scheduler.wait(SLOW_REPLY_MS);
    return streamedText(replyTo(message));
  }

  return streamedText(replyTo(message));
}
