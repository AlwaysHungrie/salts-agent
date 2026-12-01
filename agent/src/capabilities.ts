import type {
  Aggregate,
  Cell,
  ColumnChange,
  ColumnSpec,
  Config,
  DateRange,
  ListKind,
  ListLimits,
  Memory,
  Period,
  RowFilter,
  SessionRegistry,
  SheetLimits,
  SheetPage,
  SheetPivot,
  SheetWrite,
  SummaryValue,
  UserList,
  UserLists,
} from "./registry";
import {
  AGGREGATE_FNS,
  COLUMN_TYPES,
  FILTER_OPS,
  FORMAT_STYLES,
  FORMULA_FUNCTIONS,
  PERIODS,
  describeColumn,
  describePivot,
  describeRow,
  showCell,
} from "./registry/sheet";
import { listName } from "./registry";
import type { DeploymentSettings } from "./settings";
import {
  McpClient,
  McpUnauthorized,
  parseHeaders,
  parseNames,
  parseTools,
  qualifiedName,
  type McpServerRow,
  type McpToolResult,
} from "./mcp";
import { GOOGLE_CALENDAR_INSTRUCTIONS, GOOGLE_CALENDAR_TOOLS } from "./google-calendar";
import { VOICE_SAMPLE_RATE, pcm16ToOggOpus } from "./opus";
import { base64ToBytes } from "./util/bytes";
import type { Hex } from "viem";
import { balances, describeNetworks, findNetwork, type ChainNetwork } from "./chain-networks";
import { sendTransaction, transfer } from "./chain-send";
import {
  partCounts,
  passageOf,
  searchHybrid,
  type Passage,
  type SearchDocument,
} from "./session/search";
import {
  signEvmTransaction,
  signEvmTypedData,
  signSolanaTransaction,
  walletAddresses,
} from "./chain-wallet";
import { NO_TRAIN } from "./openrouter";

/**
 * Something the agent can do beyond writing. Tool capabilities give the model functions;
 * input capabilities change what a turn may carry (files, images, audio). Sent to the UI as-is.
 */
export type CapabilityId =
  | "web_search"
  | "url_fetch"
  | "file_ingest"
  | "vision"
  | "image_generation"
  | "audio_input"
  | "voice_output"
  | "scheduled_tasks"
  | "memory"
  | "telegram"
  | "whatsapp"
  | "whatsapp_business"
  | "mcp"
  | "wallet"
  | "youtube"
  | "user_lists"
  | "google_calendar";

/** A credential or endpoint the user fills in on the capabilities page. */
export type CapabilityField = {
  key: keyof Config;
  label: string;
  hint?: string;
  /** Secrets are write-only over the API: reads return a mask, not the value. */
  secret: boolean;
  /**
   * A fixed choice rather than free text, since most OpenRouter ids would not work. Empty
   * here: `capabilitiesFor` fills it from the deployment's `field_options`.
   */
  options?: { value: string; label: string }[];
  /**
   * A first choice on the menu that saves an empty value, for an optional menu where
   * picking nothing is a real answer. Its label is what the menu shows.
   */
  none?: string;
  /**
   * The field holds a list, one entry per line, edited as a set of chips rather than
   * as free text.
   */
  list?: boolean;
  /** A capability with an empty required field is enabled but cannot run. */
  required: boolean;
  placeholder?: string;
};

export type Capability = {
  id: CapabilityId;
  /**
   * The capability is always on and has no switch. Its own configuration decides
   * whether it does anything — MCP does nothing until a server is connected.
   */
  alwaysOn?: boolean;
  /** The config column that switches it on. */
  flag: keyof Config;
  /**
   * Where the conversation arrived from, not an action: no tools, and replies go back on
   * the same channel. Listed as a capability, the model offered to message arbitrary numbers.
   */
  channel?: true;
  /**
   * The switch is saved but nothing behind it is built yet, so it is never named to the
   * model: it would claim a channel or an ability the agent does not have.
   */
  preview?: true;
  label: string;
  summary: string;
  /** What it costs or risks, shown under the toggle. */
  note?: string;
  /**
   * A standing instruction for the model while this capability is ready: when to act
   * without being asked, which a tool description alone does not get a model to do.
   */
  instructions?: string;
  /** Setup guide for this capability's credentials, opened in a new tab. */
  guide?: { label: string; href: string };
  tools: string[];
  fields: CapabilityField[];
};

/**
 * Whitelist placeholders that match nothing, seeded on first enable: an empty list
 * would open the bot to all of Telegram.
 */
export const TELEGRAM_WHITELIST_DEFAULTS = {
  telegram_user_whitelist: "@no-user",
  telegram_group_whitelist: "-1000000000000",
} as const;

/** How the model is to use its user's lists; see `systemPrompt` for the index it is shown. */
export const LISTS_INSTRUCTIONS = [
  'You keep lists for the user: named lists of short entries, such as shopping, to-dos, books to read, places to visit, people to call or ideas. The same lists are shared by every one of the user\'s agents and conversations, so what you add here is there in their next chat. The lists that exist are named in this prompt with how many entries each holds; read_list shows a list\'s entries with their ids. Use the lists whenever the user wants something noted, tracked, ticked off or reviewed that belongs on one, even when they do not say "list": "we\'re out of milk" adds milk to the shopping list, "what do I still need to buy?" reads it. Before creating a list, check whether one already fits and use that; create a new one only for a new kind of thing, with a short plain name and a one-line description of what belongs on it. Read a list before editing or removing entries so you act on its current ids. Remove an entry once it is done or bought, unless the user wants it kept. Delete a whole list only when the user asks. Keep each entry to one item, written so it makes sense on its own. Do not use lists for one-off answers.',
  'A list is either a doc (entries of text, as above) or a sheet: a small spreadsheet with typed columns (text, number, date as yyyy-mm-dd, bool, choice). Use a sheet for anything with amounts to total or compare, such as sales, expenses, stock or hours; use a doc for everything else. Before creating a sheet, propose its columns to the user and wait for them to confirm. Log each fact as one row with add_rows, e.g. "sold 3 diaries at 150 each, courier 60" is one row. A return, refund or anything else that happens later is a new row of its own, even when it concerns an earlier sale: never change the earlier row for it. Use update_rows only to correct a mistake in what was entered, and if you are not sure which it is, ask. Anything worked out from other values is a computed column (a row-level formula over the same row\'s columns, by name: profit = qty * price - courier) or a summary (a whole-sheet value: total_profit = SUM(profit)); never type a worked-out value into a row. Money is a plain number: put the currency in the sheet\'s description and give money columns a currency format (define_columns op format). A rate or other fixed value every row uses, such as tax_rate = 0.18, is a summary that computed columns use by name, so changing it changes every row. A breakdown the user wants to keep (profit by product, sales by month) is a pivot (set_pivots), which stays current; a one-off question is query_sheet. The user can also change columns, formulas and summaries in the sheet themselves; read the sheet again before relying on its columns. Answer every question about the numbers with read_sheet or query_sheet and quote the figures the tool returns: never do arithmetic yourself, not even a sum of two numbers. That includes your replies after a write: say what was recorded using the values the tool returned (the row\'s computed columns, the summaries after the change), and never add a running total, a "so far" figure or a worked sum such as "3 × 150 − 60" of your own. If the user wants a figure the tool did not give, call query_sheet. Call the tool first and report only what it returned: never state a row, a profit or a total before the tool has given it to you. The sheets in this prompt show their columns, summaries with current values and latest rows; read_sheet shows the rest.',
  'Example: a seller says "track my diary sales". You propose: date (date), product (text), qty (number), price (number), courier (number), returned (bool), and profit = IF(returned, -courier, qty * price - courier). They agree, so create_list with kind "sheet" and those columns, then set_summaries total_profit = SUM(profit). "Sold 3 diaries at 150, courier 60" → add_rows [{date: today, product: "diary", qty: 3, price: 150, courier: 60}]. "1 of those diaries came back, courier 60" → add_rows [{date: today, product: "diary", qty: 1, price: 150, courier: 60, returned: true}], a new row, leaving the sale as it was. "Profit this week?" → query_sheet with aggregates [{fn: "sum", column: "profit"}] and a date range from this week\'s Monday; reply with the number it returns. "Which product loses money?" → query_sheet grouped by product.',
].join("\n\n");

export const CAPABILITIES: Capability[] = [
  {
    id: "web_search",
    flag: "cap_web_search",
    label: "Web search",
    summary: "Get answers from the live web, with links.",
    tools: ["web_search"],
    fields: [
      {
        key: "brave_api_key",
        label: "Brave Search API key",
        secret: true,
        required: false,
        placeholder: "BSA…",
      },
      {
        key: "searxng_url",
        label: "SearXNG URL",
        hint: "Self-hosted web search fallback, used when no Brave API key is set. You can run it locally or host it on a server yourself. (Agent will need a publicly accessible URL; use a tunnel like cloudflared).",
        secret: false,
        required: false,
        placeholder: "https://local-searxng-project.trycloudflare.com",
      },
      {
        key: "searxng_token",
        label: "SearXNG token",
        hint: "API token generated by SearXNG on first run.",
        secret: true,
        required: false,
        placeholder: "",
      },
    ],
  },
  {
    id: "url_fetch",
    flag: "cap_url_fetch",
    label: "Read a URL",
    summary: "Open a link you share and read the page.",
    tools: ["fetch_url"],
    fields: [],
  },
  {
    id: "youtube",
    flag: "cap_youtube",
    label: "YouTube summaries",
    summary: "Share a YouTube link or screenshot, or name a video, and get a summary of it.",
    instructions:
      "When the user sends a YouTube link, or an image that shows a YouTube video (a screenshot of the watch page, the player or a thumbnail), summarize that video right away, even if the message says nothing else. Do not ask what they want first. Take the link from the address bar when it is readable; otherwise search by the title and channel shown, then summarize the result that matches. For a follow-up question about a video already summarized in this chat, use search_files on its kept transcript instead of summarizing it again.",
    tools: ["youtube_summary", "youtube_search", "search_files"],
    fields: [
      {
        key: "youtube_model",
        label: "Fallback (Gemini only)",
        hint: "If captions are unavailable, a Gemini model can watch the video and summarize it. Works only for videos up to about an hour long. Costs approx. $0.04 per 20 minutes on the cheapest Gemini model.",
        secret: false,
        required: false,
        none: "None",
        // Filled from the deployment's `field_options`: the code ships no menu.
        options: [],
      },
    ],
  },
  {
    id: "file_ingest",
    flag: "cap_file_ingest",
    label: "File ingest",
    summary: "Ask questions about files you attach.",
    note: "Markdown, CSV, JSON and code up to 1 MB; PDFs up to 8 MB.",
    tools: ["search_files"],
    fields: [],
  },
  {
    id: "vision",
    flag: "cap_vision",
    label: "Image input",
    summary: "Ask questions about images you attach.",
    tools: [],
    fields: [],
  },
  {
    id: "image_generation",
    flag: "cap_image_generation",
    label: "Image generation",
    summary: "Agent will be able to generate images when requested.",
    tools: ["generate_image"],
    fields: [
      {
        key: "image_model",
        label: "Image model",
        secret: false,
        required: true,
        // Filled from the deployment's `field_options`: the code ships no menu.
        options: [],
      },
    ],
  },
  {
    id: "audio_input",
    flag: "cap_audio_input",
    label: "Audio input",
    summary: "Agent will be able to listen to voice notes and audio files.",
    tools: ["transcribe_audio"],
    fields: [
      {
        key: "transcription_model",
        label: "Transcription model",
        secret: false,
        required: true,
        // Filled from the deployment's `field_options`: the code ships no menu.
        options: [],
      },
    ],
  },
  {
    id: "voice_output",
    flag: "cap_voice_output",
    label: "Voice notes",
    summary: "Agent will be able to answer with a voice note on WhatsApp and Telegram.",
    note: "Chat channels only. The reply is still sent as text; the note goes with it.",
    tools: ["send_voice_note"],
    fields: [
      {
        key: "voice_model",
        label: "Voice model",
        secret: false,
        required: true,
        // Filled from the deployment's `field_options`: the code ships no menu.
        options: [],
      },
    ],
  },
  {
    id: "scheduled_tasks",
    flag: "cap_scheduled_tasks",
    label: "Schedule tasks",
    summary: "Allow the agent to run a task at a specified time or on a recurring schedule.",
    tools: ["schedule_task", "list_scheduled_tasks", "cancel_scheduled_task"],
    fields: [],
  },
  {
    id: "telegram",
    flag: "cap_telegram",
    channel: true,
    label: "Telegram",
    summary: "Talk to the agent on Telegram, in a DM or in a group.",
    tools: [],
    fields: [
      {
        key: "telegram_bot_token",
        label: "Bot token",
        hint: 'Get a bot token by sending this message "/newbot" to @BotFather in Telegram.',
        secret: true,
        required: true,
        placeholder: "123456:ABC…",
      },
      {
        key: "telegram_user_whitelist",
        label: "DM whitelist",
        hint: "Usernames allowed to DM the bot. Empty list allows every user. (Wrap an entry in slashes for a regex, e.g. /^team_/)",
        secret: false,
        list: true,
        required: false,
        placeholder: "@alice",
      },
      {
        key: "telegram_group_whitelist",
        label: "Groups whitelist",
        hint: "Groups and Topics the bot can reply in. Enter group_id or group_id:topic_id (regex supported). Empty list allows every group and forum. (You can find group id and topic id by messaging @userinfobot)",
        secret: false,
        list: true,
        required: false,
        placeholder: "-1001234567890 or -1001234567890:42",
      },
    ],
  },
  {
    id: "whatsapp_business",
    flag: "cap_whatsapp_business",
    channel: true,
    preview: true,
    label: "WhatsApp for Business",
    summary:
      "Let your agent run your business on WhatsApp. Requires a registered business, subject to Meta's terms and conditions.",
    tools: [],
    fields: [],
  },
  {
    id: "whatsapp",
    flag: "cap_whatsapp",
    channel: true,
    label: "WhatsApp",
    summary: "Talk to the agent on WhatsApp. Follow the setup guide below.",
    note: "Meta will only provide one additional test phone number per user pending business verification",
    guide: { label: "WhatsApp setup guide", href: "/guides/whatsapp" },
    tools: [],
    fields: [
      {
        key: "whatsapp_number",
        label: "Your WhatsApp number",
        hint: "Enter your full number including the country code without any spaces or symbols except digits.",
        secret: false,
        required: true,
        placeholder: "919876543210",
      },
      {
        key: "whatsapp_phone_number_id",
        label: "Phone number ID",
        secret: false,
        required: true,
        placeholder: "123456789012345",
      },
      {
        key: "whatsapp_waba_id",
        label: "WhatsApp Business account ID",
        secret: false,
        required: true,
        placeholder: "123456789012345",
      },
      {
        key: "whatsapp_access_token",
        label: "Access token",
        secret: true,
        required: true,
        placeholder: "EAA…",
      },
      {
        key: "whatsapp_app_secret",
        label: "App secret",
        secret: true,
        required: true,
        placeholder: "32 hex characters",
      },
      {
        key: "whatsapp_verify_token",
        label: "Verify token",
        secret: false,
        required: true,
        placeholder: "a phrase only you know",
      },
    ],
  },
  {
    id: "mcp",
    flag: "cap_mcp",
    alwaysOn: true,
    label: "MCP servers",
    summary:
      "Connect to any external MCP server or select an MCP server template from the list below.",
    // The servers are rows, not settings, so this capability's editor is its own
    // component rather than a list of fields.
    tools: [],
    fields: [],
  },
  {
    id: "memory",
    flag: "cap_memory",
    label: "Private Memory",
    summary:
      "Let the agent remember facts from conversations. These facts are not shared with other agents.",
    tools: ["remember", "recall"],
    fields: [],
  },
  {
    id: "user_lists",
    flag: "cap_user_lists",
    label: "User lists",
    summary:
      "Let the agent keep lists for you, such as groceries, books to read or people to call. Your lists are shared by all of your agents and conversations.",
    note: "Anyone who can chat with this agent can read and change your lists.",
    instructions: LISTS_INSTRUCTIONS,
    tools: [
      "create_list",
      "read_list",
      "add_to_list",
      "edit_list_item",
      "remove_from_list",
      "delete_list",
      "define_columns",
      "set_summaries",
      "set_pivots",
      "add_rows",
      "update_rows",
      "remove_rows",
      "read_sheet",
      "query_sheet",
    ],
    fields: [],
  },
  {
    id: "google_calendar",
    flag: "cap_google_calendar",
    label: "Google Calendar",
    summary:
      "Connect your Google Calendar so the agent can see your schedule and add, move or cancel events for you.",
    note: "Anyone who can chat with this agent can read and change the connected calendar.",
    instructions: GOOGLE_CALENDAR_INSTRUCTIONS,
    tools: [
      "list_calendars",
      "list_calendar_events",
      "create_calendar_event",
      "update_calendar_event",
      "delete_calendar_event",
    ],
    fields: [],
  },
  {
    id: "wallet",
    flag: "cap_wallet",
    label: "Wallet",
    summary:
      "Give the agent its own EVM and Solana wallet. It can sign any transaction, for an MCP server to send.",
    note: "Anyone who can chat with this agent can ask it to sign. Never allow public access to agents with wallets.",
    tools: [
      "wallet_address",
      "wallet_balance",
      "wallet_transfer",
      "send_transaction",
      "sign_evm_transaction",
      "sign_evm_typed_data",
      "sign_solana_transaction",
    ],
    fields: [],
  },
];

/** What a secret reads back as, so a key shows as set without being handed out. */
export const SECRET_MASK = "••••••••";

export const CAPABILITY_BY_ID = new Map(CAPABILITIES.map((c) => [c.id, c]));

/** Whether a capability is switched on *and* has everything it needs to run. */
export function capabilityReady(capability: Capability, config: Config): boolean {
  // A capability with no switch is on regardless of what an older config row says.
  if (!capability.alwaysOn && !config[capability.flag]) return false;
  return capability.fields.every((f) => !f.required || String(config[f.key] ?? "").trim() !== "");
}

/** The ready capabilities to name to the model. Channels are excluded: they are not abilities. */
export function capabilityLabels(config: Config): string[] {
  return CAPABILITIES.filter((c) => !c.channel && !c.preview && capabilityReady(c, config)).map(
    (c) => c.label
  );
}

/** The standing instructions of the ready capabilities, in catalogue order. */
export function capabilityInstructions(config: Config): string[] {
  return CAPABILITIES.filter((c) => c.instructions && !c.preview && capabilityReady(c, config)).map(
    (c) => c.instructions!
  );
}

/** Where the agent can be reached, which is a different claim from what it can do. */
export function channelLabels(config: Config): string[] {
  return CAPABILITIES.filter((c) => c.channel && !c.preview && capabilityReady(c, config)).map(
    (c) => c.label
  );
}

export function enabled(config: Config, id: CapabilityId): boolean {
  const capability = CAPABILITY_BY_ID.get(id);
  return capability ? capabilityReady(capability, config) : false;
}

/* ------------------------------------------------------------------ tools -- */

export type ScheduledTask = { id: string; prompt: string; when: string };

/**
 * What a tool may touch. Tools are pure functions of their arguments plus this, which
 * keeps them testable and the Durable Object's internals out of them.
 */
export type ToolContext = {
  config: Config;
  /** The deployment's ceilings, for the tools that enforce one. */
  settings: DeploymentSettings;
  sessionId: string;
  /** The Worker's OpenRouter key, for tools that call a model of their own. */
  openrouterKey: string;
  /** The agent's registry, which also holds its Google Calendar connection. */
  registry: DurableObjectStub<SessionRegistry>;
  /** Stores an image and returns a URL this session can serve it from. */
  saveImage: (dataUrl: string, prompt: string) => Promise<string>;
  /** A data URL of an image in this chat (sent or drawn) by id, or null when there is none. */
  readImage: (id: string) => Promise<string | null>;
  /**
   * Stores a file a tool made for the user (a workbook, a PDF, a CSV) and returns the
   * URL it downloads from. Throws a reason the model can pass on when it cannot be kept.
   */
  saveFile: (bytes: ArrayBuffer, name: string, mime: string) => Promise<string>;
  /**
   * The lists of the account that owns this agent, shared by all of its agents. Throws a
   * reason the model can pass on when the agent has no owner account.
   */
  lists: () => Promise<DurableObjectStub<UserLists>>;
  /** Transcribes a stored audio attachment by id, caching the words on its row. */
  transcribeAttachment: (id: string) => Promise<string>;
  /** Uploads a stored PDF, workbook or CSV attachment to an MCP server; returns its upload id. */
  uploadAttachment: (server: McpServerRow, id: string) => Promise<string>;
  /** The PDFs, workbooks and CSVs this chat's messages carried, newest first. */
  sharedFiles: () => { id: string; name: string }[];
  /** Every readable document in this chat (text files, transcripts, parsed PDFs). */
  documents: () => Promise<SearchDocument[]>;
  /**
   * How close in meaning each text is to the query (embeddings), or null when that
   * cannot be worked out; search then ranks by words alone.
   */
  similarities: (query: string, texts: string[]) => Promise<number[] | null>;
  /** The PDFs, workbooks and CSVs of the latest message that carried any file. */
  latestFiles: () => { id: string; name: string }[];
  /**
   * Hold an order call instead of making it: Salts emails the owner a code and places the
   * order itself when the code is typed in the chat. Returns what the model is told.
   */
  holdOrder: (server: McpServerRow, tool: string, args: Record<string, unknown>) => Promise<string>;
  /**
   * Send an Ogg Opus voice note to this session's chat. Throws a reason the model can act
   * on when the channel cannot carry one.
   */
  sendVoiceNote: (bytes: Uint8Array) => Promise<string>;
  schedule: (when: string, prompt: string) => Promise<ScheduledTask>;
  listTasks: () => ScheduledTask[];
  cancelTask: (id: string) => Promise<boolean>;
};

export type ToolSpec = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  run: (args: Record<string, unknown>, ctx: ToolContext) => Promise<string>;
};

/** A sheet column as the tools take it. */
const COLUMN_SCHEMA = {
  type: "object",
  properties: {
    name: {
      type: "string",
      description: "Letters, digits and underscores, starting with a letter: unit_price.",
    },
    type: { type: "string", enum: [...COLUMN_TYPES] },
    required: { type: "boolean" },
    options: {
      type: "array",
      items: { type: "string" },
      description: "A choice column's options.",
    },
    formula: {
      type: "string",
      description:
        "Makes it a computed column: an expression over the row's columns and the sheet's summaries, by name.",
    },
    format: {
      type: "object",
      description:
        'How a number column is shown, e.g. {style: "currency", currency: "INR", decimals: 2} or {style: "percent"} (0.18 shows as 18%). Display only.',
      properties: {
        style: { type: "string", enum: [...FORMAT_STYLES] },
        decimals: { type: "integer", minimum: 0, maximum: 6 },
        currency: { type: "string", description: "Three-letter code: INR, USD." },
      },
      required: ["style"],
    },
  },
  required: ["name", "type"],
};

/** The row filter and date range read_sheet and query_sheet both take. */
const FILTER_PARAMS = {
  filter: {
    type: "object",
    description: "Only rows where column op value.",
    properties: {
      column: { type: "string" },
      op: { type: "string", enum: [...FILTER_OPS] },
      value: { type: ["string", "number", "boolean"] },
    },
    required: ["column", "op", "value"],
  },
  date_column: {
    type: "string",
    description: "The date column from/to apply to; defaults to the first date column.",
  },
  from: { type: "string", description: "Earliest date, yyyy-mm-dd, inclusive." },
  to: { type: "string", description: "Latest date, yyyy-mm-dd, inclusive." },
};

const str = (v: unknown, fallback = "") => (typeof v === "string" ? v : fallback);

/** What the speaking model is told, so it reads the words instead of replying to them. */
const SPEAK_PROMPT =
  "You are a text-to-speech voice. Read the user's message aloud exactly as written, in its own language. Do not answer it, introduce it, or add a word of your own.";

/**
 * Collect a streamed spoken answer: base64 16-bit little-endian PCM chunks, complete only
 * at stream end. A mid-stream error is thrown so the model can explain the missing note.
 */
async function spokenSamples(res: Response): Promise<Int16Array> {
  const body = res.body;
  if (!body) throw new Error("the voice model sent no stream");
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const chunks: Uint8Array[] = [];
  let buffered = "";
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    buffered += done ? "" : decoder.decode(value, { stream: true });
    // Only whole lines can be parsed; whatever follows the last newline is the start
    // of one and waits for the rest of it.
    const lines = buffered.split("\n");
    buffered = done ? "" : (lines.pop() ?? "");
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      const payload = trimmed.slice(5).trim();
      if (payload === "" || payload === "[DONE]") continue;
      let event: {
        error?: { message?: string };
        choices?: { delta?: { audio?: { data?: string } } }[];
      };
      try {
        event = JSON.parse(payload);
      } catch {
        // OpenRouter sends keep-alive comments and the odd non-JSON line; neither is
        // audio and neither is a failure.
        continue;
      }
      if (event.error) throw new Error(event.error.message ?? "the voice model failed mid-stream");
      const data = event.choices?.[0]?.delta?.audio?.data;
      if (!data) continue;
      const decoded = base64Bytes(data);
      bytes += decoded.length;
      chunks.push(decoded);
    }
    if (done) break;
  }
  const pcm = new Uint8Array(bytes);
  let at = 0;
  for (const chunk of chunks) {
    pcm.set(chunk, at);
    at += chunk.length;
  }
  // An odd trailing byte is half a sample and belongs to nothing; `Int16Array` cannot
  // hold it either.
  return new Int16Array(pcm.buffer, 0, Math.floor(bytes / 2));
}

function base64Bytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Rough HTML-to-text: enough for a model to read a page, cheap enough for a Worker. */
function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ")
    .trim();
}

type SearchResult = { title: string; url: string; description?: string };

/** A self-hosted SearXNG instance. The fallback for agents with no Brave API key. Needs `formats: [json]` in its settings.yml. */
async function searxngSearch(
  base: string,
  token: string,
  query: string,
  count: number
): Promise<SearchResult[]> {
  if (!base) throw new Error("no Brave API key and no SearXNG URL is set");
  const url = `${base}/search?q=${encodeURIComponent(query)}&format=json`;
  const headers: Record<string, string> = { Accept: "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(`SearXNG returned ${res.status} ${await res.text()}`);
  const json = (await res.json()) as {
    results?: { title?: string; url?: string; content?: string }[];
  };
  return (json.results ?? [])
    .filter((r) => r.url)
    .slice(0, count)
    .map((r) => ({ title: r.title ?? r.url!, url: r.url!, description: r.content }));
}

/** Brave's hosted API. The default when a key is set. */
async function braveSearch(key: string, query: string, count: number): Promise<SearchResult[]> {
  const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${count}`;
  const res = await fetch(url, {
    headers: { Accept: "application/json", "X-Subscription-Token": key },
  });
  if (!res.ok) throw new Error(`Brave returned ${res.status} ${await res.text()}`);
  const json = (await res.json()) as { web?: { results?: SearchResult[] } };
  return json.web?.results ?? [];
}

/** The 11-character video id in any YouTube link (watch, youtu.be, shorts, live, embed), or a bare id. */
export function youtubeVideoId(raw: string): string | null {
  const text = raw.trim();
  const valid = (id: string | null | undefined) => (id && /^[\w-]{11}$/.test(id) ? id : null);
  if (valid(text)) return text;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  const host = url.hostname.replace(/^(www|m|music)\./, "");
  if (host === "youtu.be") return valid(url.pathname.split("/")[1]);
  if (host !== "youtube.com" && host !== "youtube-nocookie.com") return null;
  return valid(
    url.searchParams.get("v") ?? url.pathname.match(/^\/(?:shorts|live|embed|v)\/([\w-]{11})/)?.[1]
  );
}

type YoutubeDetails = { title: string; channel: string; seconds: number };

type YoutubePlayer = {
  playabilityStatus?: { status?: string; reason?: string };
  videoDetails?: { title?: string; author?: string; lengthSeconds?: string };
  captions?: {
    playerCaptionsTracklistRenderer?: {
      captionTracks?: { baseUrl: string; languageCode: string; kind?: string }[];
    };
  };
};

/**
 * YouTube's player API, asked as the Android app: the watch page answers Cloudflare's
 * addresses with a captcha, this endpoint mostly does not. Not a public API, so it can
 * change under us; the caller falls back to the model watching the video.
 */
async function youtubePlayer(id: string): Promise<YoutubePlayer> {
  const res = await fetch("https://www.youtube.com/youtubei/v1/player?prettyPrint=false", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      context: { client: { clientName: "ANDROID", clientVersion: "20.10.38" } },
      videoId: id,
    }),
  });
  if (!res.ok) return {};
  return (await res.json()) as YoutubePlayer;
}

/** Caption XML to plain text: the words of every cue, entities decoded. */
export function captionText(xml: string): string {
  return [...xml.matchAll(/<(text|p)\b[^>]*>([\s\S]*?)<\/\1>/g)]
    .map((m) => m[2].replace(/<[^>]+>/g, ""))
    .join(" ")
    .replace(/&amp;/g, "&")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The video's details and caption text. Either may be missing: YouTube sometimes
 * bot-checks a Worker's address (one retry), and some videos have no captions.
 */
async function youtubeTranscript(
  id: string
): Promise<{ details: YoutubeDetails | null; transcript: string }> {
  let player = await youtubePlayer(id);
  if (player.playabilityStatus?.status !== "OK") player = await youtubePlayer(id);
  if (player.playabilityStatus?.status !== "OK") return { details: null, transcript: "" };
  const v = player.videoDetails ?? {};
  const details = {
    title: v.title ?? "",
    channel: v.author ?? "",
    seconds: Number(v.lengthSeconds) || 0,
  };
  const tracks = player.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? [];
  const english = tracks.filter((t) => t.languageCode.startsWith("en"));
  // Uploaded captions over automatic ones; English over the rest.
  const track =
    english.find((t) => t.kind !== "asr") ??
    english[0] ??
    tracks.find((t) => t.kind !== "asr") ??
    tracks[0];
  if (!track) return { details, transcript: "" };
  const res = await fetch(track.baseUrl.replace("&fmt=srv3", ""));
  if (!res.ok) return { details, transcript: "" };
  return { details, transcript: captionText(await res.text()) };
}

type YoutubeSearchItem = {
  videoRenderer?: {
    videoId?: string;
    title?: { runs?: { text?: string }[] };
    ownerText?: { runs?: { text?: string }[] };
    lengthText?: { simpleText?: string };
    viewCountText?: { simpleText?: string };
    publishedTimeText?: { simpleText?: string };
  };
};

/**
 * YouTube's own search, videos only. Unofficial like the player API, and needs no key;
 * unlike the watch page it answers Cloudflare's addresses.
 */
async function youtubeSearch(query: string, count: number): Promise<string[]> {
  const res = await fetch("https://www.youtube.com/youtubei/v1/search?prettyPrint=false", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      context: {
        client: { clientName: "WEB", clientVersion: "2.20251120.01.00", hl: "en", gl: "US" },
      },
      query,
      // The "Videos" filter: channels, playlists and shelves stay out.
      params: "EgIQAQ==",
    }),
  });
  if (!res.ok) throw new Error(`YouTube search returned ${res.status}`);
  const json = (await res.json()) as {
    contents?: {
      twoColumnSearchResultsRenderer?: {
        primaryContents?: {
          sectionListRenderer?: {
            contents?: { itemSectionRenderer?: { contents?: YoutubeSearchItem[] } }[];
          };
        };
      };
    };
  };
  const sections =
    json.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents ??
    [];
  return sections
    .flatMap((s) => s.itemSectionRenderer?.contents ?? [])
    .flatMap((i) => (i.videoRenderer?.videoId ? [i.videoRenderer] : []))
    .slice(0, count)
    .map((v) => {
      const facts = [
        v.ownerText?.runs?.[0]?.text,
        v.lengthText?.simpleText,
        v.viewCountText?.simpleText,
        v.publishedTimeText?.simpleText,
      ].filter(Boolean);
      return `${v.title?.runs?.map((r) => r.text).join("") ?? ""}\n${facts.join(" · ")}\nhttps://www.youtube.com/watch?v=${v.videoId}`;
    });
}

const YOUTUBE_SUMMARY_PROMPT =
  "Summarize this YouTube video: one line on what it is about, then its key points as short bullets. Use only what the video says.";

/** The name of this video's transcript if the chat already keeps one, found by its link line. */
async function keptTranscript(ctx: ToolContext, link: string): Promise<string | null> {
  const line = `\nLink: ${link}\n`;
  return (await ctx.documents()).find((d) => d.text.includes(line))?.name ?? null;
}

/** The file a video's transcript is kept under in the chat. */
function transcriptName(details: YoutubeDetails | null, link: string): string {
  const title = (details?.title || link).replace(/[\\/:*?"<>|]+/g, " ").trim();
  return `${title.slice(0, 80)} (transcript).txt`;
}

/**
 * Keep a video's transcript in the chat as a text file, so follow-up questions can be
 * answered with search_files instead of the transcript entering the conversation. A
 * video already kept is not kept twice; a file that cannot be kept costs only the note.
 */
async function keepTranscript(
  ctx: ToolContext,
  details: YoutubeDetails | null,
  link: string,
  transcript: string
): Promise<string> {
  const name = transcriptName(details, link);
  const follow = `The full transcript is kept in this chat as "${name}": for follow-up questions about the video, use search_files.`;
  const body = `Title: ${details?.title ?? ""}\nChannel: ${details?.channel ?? ""}\nLink: ${link}\n\n${transcript}`;
  try {
    await ctx.saveFile(new TextEncoder().encode(body).buffer as ArrayBuffer, name, "text/plain");
    return follow;
  } catch (err) {
    return `The transcript could not be kept in this chat (${err instanceof Error ? err.message : err}), so follow-up questions need youtube_summary again.`;
  }
}

/** A passage as the model reads it: where it comes from, then its words. */
function passageText(p: Passage): string {
  return `[${p.name}, part ${p.part} of ${p.parts}]\n${p.text}`;
}

/** `h:mm:ss` or `m:ss`. */
function clock(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = String(seconds % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

export const TOOLS: ToolSpec[] = [
  {
    name: "web_search",
    description:
      "Search the web. Use for anything current, or any fact you are not certain of. Returns titles, URLs and snippets.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "The search query." },
        count: { type: "integer", description: "How many results, 1-10. Default 5." },
      },
      required: ["query"],
    },
    async run(args, ctx) {
      const query = str(args.query).trim();
      if (!query) throw new Error("query was empty");
      const count = Math.min(10, Math.max(1, Number(args.count) || 5));
      const brave = str(ctx.config.brave_api_key).trim();
      const results = brave
        ? await braveSearch(brave, query, count)
        : await searxngSearch(
            str(ctx.config.searxng_url).trim().replace(/\/+$/, ""),
            str(ctx.config.searxng_token).trim(),
            query,
            count
          );
      if (results.length === 0) return `No results for "${query}".`;
      return results
        .map((r, i) => `${i + 1}. ${r.title}\n${r.url}\n${htmlToText(r.description ?? "")}`)
        .join("\n\n");
    },
  },
  {
    name: "fetch_url",
    description:
      "Fetch a web page and return its readable text. Use after web_search when a snippet is not enough, or when the user pastes a link.",
    parameters: {
      type: "object",
      properties: { url: { type: "string", description: "An absolute http(s) URL." } },
      required: ["url"],
    },
    async run(args) {
      const raw = str(args.url).trim();
      let target: URL;
      try {
        target = new URL(raw);
      } catch {
        throw new Error(`"${raw}" is not a valid URL`);
      }
      if (target.protocol !== "http:" && target.protocol !== "https:") {
        throw new Error("only http and https URLs can be fetched");
      }
      const res = await fetch(target, {
        headers: { accept: "text/html,text/plain", "user-agent": "salts-agent/1.0" },
        redirect: "follow",
      });
      if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
      const type = res.headers.get("content-type") ?? "";
      const body = await res.text();
      const text = type.includes("html") ? htmlToText(body) : body;
      // A tool result this long already dominates the prompt; more would just cost.
      return text.length > 12000 ? `${text.slice(0, 12000)}\n\n[truncated]` : text;
    },
  },
  {
    name: "youtube_summary",
    description:
      "Summarize a YouTube video from its link (watch, youtu.be or shorts). Use whenever the user shares a YouTube link, or a screenshot where the link is readable in the address bar. Returns the title, channel, length, link and a summary.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "The YouTube link, as the user sent it." },
      },
      required: ["url"],
    },
    async run(args, ctx) {
      const id = youtubeVideoId(str(args.url));
      if (!id) throw new Error(`"${str(args.url)}" is not a YouTube video link`);
      const link = `https://www.youtube.com/watch?v=${id}`;
      // Summarized before in this chat: a follow-up question is answered from the kept
      // transcript, which a second summary would not do. Found by link, not by name: a
      // video's title can change between two looks at it.
      const kept = await keptTranscript(ctx, link);
      if (kept) {
        return `This video was already summarized in this chat, and its full transcript is kept as "${kept}". Do not summarize it again: to answer the user's question about it, call search_files with words from the question (file: "${kept}").`;
      }
      const { details, transcript } = await youtubeTranscript(id);
      if (!transcript && !ctx.config.youtube_model.trim()) {
        throw new Error(
          "this video has no captions that could be read, and no fallback model is set to watch it"
        );
      }
      const header = [
        details?.title && `Title: ${details.title}`,
        details?.channel && `Channel: ${details.channel}`,
        details?.seconds && `Length: ${clock(details.seconds)}`,
        `Link: ${link}`,
      ];
      // Captions are summarized by the agent's own model in a call of their own, so only
      // the summary reaches the conversation. With nothing to read, the fallback model
      // watches the video: hundreds of thousands of tokens, so never the first try.
      const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ctx.openrouterKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          provider: NO_TRAIN,
          model: transcript ? ctx.config.model : ctx.config.youtube_model,
          messages: [
            {
              role: "user",
              content: transcript
                ? `${YOUTUBE_SUMMARY_PROMPT}\n\n${header.filter(Boolean).join("\n")}\n\nTranscript:\n${transcript}`
                : [
                    { type: "text", text: YOUTUBE_SUMMARY_PROMPT },
                    { type: "video_url", video_url: { url: link } },
                  ],
            },
          ],
        }),
      });
      if (!res.ok) throw new Error(`the summary model failed: ${res.status} ${await res.text()}`);
      const json = (await res.json()) as { choices?: { message?: { content?: string } }[] };
      const summary = json.choices?.[0]?.message?.content?.trim();
      if (!summary) throw new Error("the summary model returned nothing");
      const source = transcript ? "from the captions" : "no captions, made by watching the video";
      const keptNote = transcript ? await keepTranscript(ctx, details, link, transcript) : "";
      return [...header, `Summary (${source}):\n${summary}`, keptNote].filter(Boolean).join("\n");
    },
  },
  {
    name: "youtube_search",
    description:
      "Find YouTube videos by title or topic. Use when the user names a video without a link, or sends a screenshot of a YouTube video whose link is not readable: search for the title and channel shown in the image. Pick the result whose title and channel match, then call youtube_summary with its link. Returns titles, channels, lengths, views, age and links.",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "The video's title, with the channel name when known.",
        },
        count: { type: "integer", description: "How many results, 1-10. Default 5." },
      },
      required: ["query"],
    },
    async run(args) {
      const query = str(args.query).trim();
      if (!query) throw new Error("query was empty");
      const count = Math.min(10, Math.max(1, Number(args.count) || 5));
      const results = await youtubeSearch(query, count);
      if (results.length === 0) return `No YouTube videos found for "${query}".`;
      return results.map((r, i) => `${i + 1}. ${r}`).join("\n\n");
    },
  },
  {
    name: "search_files",
    description:
      "Search the documents in this chat (attached text files and PDFs, and transcripts of videos you summarized) and return the passages that best match. Use it to answer questions about those documents: their full text is not in the conversation. Search with the words the answer is likely to contain; close spellings match too (video captions often misspell names). If a search misses, try other words or read the document part by part rather than telling the user it is not there. To read a document in order (for a full summary, say), pass `file` and `part` instead of `query`, starting at part 1.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Words to look for." },
        file: {
          type: "string",
          description: "Only this document, by its name as shown in the chat.",
        },
        part: {
          type: "integer",
          description: "With `file`: return this part of it (from 1) instead of searching.",
        },
        count: { type: "integer", description: "How many passages, 1-10. Default 5." },
      },
    },
    async run(args, ctx) {
      const all = await ctx.documents();
      if (all.length === 0) return "There are no documents in this chat yet.";
      const file = str(args.file).trim();
      const documents = file ? all.filter((d) => d.name === file) : all;
      if (file && documents.length === 0) {
        throw new Error(
          `no document named "${file}"; the documents are: ${all.map((d) => d.name).join(", ")}`
        );
      }
      if (file && args.part !== undefined) {
        const part = Math.floor(Number(args.part));
        const passage = passageOf(documents[documents.length - 1], part);
        if (!passage) throw new Error(`"${file}" has no part ${args.part}`);
        return passageText(passage);
      }
      const query = str(args.query).trim();
      if (!query) throw new Error("pass a query, or a file and a part");
      const count = Math.min(10, Math.max(1, Number(args.count) || 5));
      const found = await searchHybrid(documents, query, count, ctx.similarities);
      if (found.length === 0) {
        // Not a dead end: the documents are short enough to read, and a miss is often a
        // spelling the text does not use.
        const list = partCounts(documents)
          .map((d) => `"${d.name}" (${d.parts} ${d.parts === 1 ? "part" : "parts"})`)
          .join(", ");
        return `Nothing in ${file ? `"${file}"` : "this chat's documents"} matches "${query}". Try other words, or read the documents part by part with file and part: ${list}.`;
      }
      return found.map(passageText).join("\n\n");
    },
  },
  {
    name: "generate_image",
    description:
      "Draw an image from a description, or change images already in the chat (ones the user sent or you drew), and show it to the user. To edit, pass their ids in image_ids and say in the prompt what to change. Returns Markdown that already renders in the chat, so repeat it in your reply rather than describing the image.",
    parameters: {
      type: "object",
      properties: {
        prompt: {
          type: "string",
          description: "What to draw, or what to change in the given images, in detail.",
        },
        image_ids: {
          type: "array",
          items: { type: "string" },
          description:
            "Ids of images in this chat to edit or work from, as given in the message or by an earlier drawing. Leave out to draw from scratch.",
        },
      },
      required: ["prompt"],
    },
    async run(args, ctx) {
      const prompt = str(args.prompt).trim();
      if (!prompt) throw new Error("prompt was empty");
      const ids = Array.isArray(args.image_ids)
        ? args.image_ids.map((id) => str(id).trim()).filter(Boolean)
        : [];
      const inputs: string[] = [];
      for (const id of ids) {
        const dataUrl = await ctx.readImage(id);
        if (!dataUrl) throw new Error(`there is no image with id "${id}" in this chat`);
        inputs.push(dataUrl);
      }
      const content =
        inputs.length === 0
          ? prompt
          : [
              { type: "text", text: prompt },
              ...inputs.map((url) => ({ type: "image_url", image_url: { url } })),
            ];
      const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ctx.openrouterKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          provider: NO_TRAIN,
          model: ctx.config.image_model,
          modalities: ["image", "text"],
          messages: [{ role: "user", content }],
        }),
      });
      if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
      const json = (await res.json()) as {
        choices?: { message?: { images?: { image_url?: { url?: string } }[] } }[];
      };
      const dataUrl = json.choices?.[0]?.message?.images?.[0]?.image_url?.url;
      if (!dataUrl) return "Image generation returned no image. Try a different image model.";
      const url = await ctx.saveImage(dataUrl, prompt);
      const id = url.split("/").pop();
      return `Image ready (id ${id}). Include exactly this in your reply: ![${prompt.slice(0, 60)}](${url})`;
    },
  },
  {
    name: "transcribe_audio",
    description:
      "Transcribe an audio attachment the user sent. The message names each clip with its id. Call this when the words matter; the transcript is cached, so calling it twice on the same clip is free.",
    parameters: {
      type: "object",
      properties: {
        attachment_id: {
          type: "string",
          description: "The id of the audio attachment, as given in the message.",
        },
      },
      required: ["attachment_id"],
    },
    async run(args, ctx) {
      const id = str(args.attachment_id).trim();
      if (!id) throw new Error("attachment_id is required");
      const transcript = await ctx.transcribeAttachment(id);
      return transcript.trim() === "" ? "The clip transcribed to nothing." : transcript;
    },
  },
  {
    name: "send_voice_note",
    description:
      "Say something out loud and send it to the user as a voice note. Use it when they ask to be sent a voice note or voice message, or when hearing it beats reading it. The words are spoken and not shown, so write them the way you would say them, and keep your written reply as well.",
    parameters: {
      type: "object",
      properties: {
        text: {
          type: "string",
          description:
            "What to say, in the language the user is writing in. A few sentences: a voice note is listened to, not skimmed.",
        },
      },
      required: ["text"],
    },
    async run(args, ctx) {
      const text = str(args.text).trim();
      if (!text) throw new Error("text was empty");
      const spokenLimit = ctx.settings.voice_note_limit;
      if (text.length > spokenLimit) {
        throw new Error(
          `that is ${text.length} characters to say aloud; keep a voice note under ${spokenLimit}`
        );
      }
      const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ctx.openrouterKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          provider: NO_TRAIN,
          model: ctx.config.voice_model,
          // OpenRouter's rules: audio output requires `stream`, and streams only offer `pcm16`,
          // which `pcm16ToOggOpus` packs into the Ogg Opus chat apps play.
          stream: true,
          modalities: ["text", "audio"],
          audio: { voice: "alloy", format: "pcm16" },
          // These models answer rather than read, so this keeps the note from being a reply to its text.
          messages: [
            { role: "system", content: SPEAK_PROMPT },
            { role: "user", content: text },
          ],
        }),
      });
      if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
      const pcm = await spokenSamples(res);
      if (pcm.length === 0)
        return "The voice model returned no audio. Try a different voice model.";
      return await ctx.sendVoiceNote(pcm16ToOggOpus(pcm, VOICE_SAMPLE_RATE));
    },
  },
  {
    name: "schedule_task",
    description:
      "Run a prompt later, once or repeatedly. The answer is posted into this session when it runs.",
    parameters: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "What to ask yourself when it runs." },
        when: {
          type: "string",
          description:
            "Either a delay in seconds ('900'), an ISO 8601 timestamp with its UTC offset ('2026-12-01T09:00:00+05:30'), or a 5-field cron expression ('0 9 * * *') for a repeating task. Cron runs in UTC: convert the user's local time with the offset in their message stamps.",
        },
      },
      required: ["prompt", "when"],
    },
    async run(args, ctx) {
      const prompt = str(args.prompt).trim();
      const when = str(args.when).trim();
      if (!prompt || !when) throw new Error("both prompt and when are required");
      const task = await ctx.schedule(when, prompt);
      return `Scheduled task ${task.id} for ${task.when}.`;
    },
  },
  {
    name: "list_scheduled_tasks",
    description: "List the tasks scheduled in this session.",
    parameters: { type: "object", properties: {} },
    async run(_args, ctx) {
      const tasks = ctx.listTasks();
      if (tasks.length === 0) return "No scheduled tasks.";
      return tasks.map((t) => `${t.id} — ${t.when} — ${t.prompt}`).join("\n");
    },
  },
  {
    name: "cancel_scheduled_task",
    description: "Cancel a scheduled task by its id.",
    parameters: {
      type: "object",
      properties: { id: { type: "string", description: "The task id." } },
      required: ["id"],
    },
    async run(args, ctx) {
      const id = str(args.id).trim();
      return (await ctx.cancelTask(id)) ? `Cancelled ${id}.` : `No task with id ${id}.`;
    },
  },
  {
    name: "remember",
    description:
      "Store a fact worth carrying into later sessions: a preference, a name, a decision. One fact per call, written so it still makes sense on its own.",
    parameters: {
      type: "object",
      properties: { text: { type: "string", description: "The fact, in one sentence." } },
      required: ["text"],
    },
    async run(args, ctx) {
      const text = str(args.text).trim();
      if (!text) throw new Error("nothing to remember");
      const memory = (await ctx.registry.remember(text.slice(0, 500), ctx.sessionId)) as Memory;
      return `Remembered (#${memory.id}): ${memory.text}`;
    },
  },
  {
    name: "recall",
    description:
      "Look up what you have remembered. Pass a word to search for, or leave the query empty for the most recent memories.",
    parameters: {
      type: "object",
      properties: { query: { type: "string", description: "A word or phrase to match." } },
    },
    async run(args, ctx) {
      const memories = (await ctx.registry.recall(str(args.query).trim(), 20)) as Memory[];
      if (memories.length === 0) return "Nothing remembered yet.";
      return memories.map((m) => `#${m.id} ${m.text}`).join("\n");
    },
  },
  {
    name: "create_list",
    description:
      'Create a new, empty list for the user. Check the lists you were shown first: use one that already fits instead of making a second. kind "doc" (the default) holds entries of text; kind "sheet" is a small spreadsheet, created with its columns after the user has confirmed them.',
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "A short plain name, e.g. Shopping." },
        description: {
          type: "string",
          description:
            "One line on what belongs on this list. For a sheet with money, name the currency.",
        },
        kind: { type: "string", enum: ["doc", "sheet"], description: 'Default "doc".' },
        columns: {
          type: "array",
          description: "A sheet's columns, in order. Not used for a doc.",
          items: COLUMN_SCHEMA,
        },
      },
      required: ["name"],
    },
    async run(args, ctx) {
      const kind = (str(args.kind) || "doc") as ListKind;
      const columns = Array.isArray(args.columns) ? (args.columns as ColumnSpec[]) : [];
      const list = await (
        await ctx.lists()
      ).create(
        str(args.name),
        str(args.description),
        listLimits(ctx),
        kind,
        columns,
        sheetLimits(ctx)
      );
      if (kind !== "sheet") return `Created the list "${list.name}".`;
      const sheet = (await (
        await ctx.lists()
      ).readSheet(list.name, {}, sheetLimits(ctx))) as SheetPage;
      return `Created the sheet "${list.name}" with columns: ${sheet.columns.map(describeColumn).join(", ")}.`;
    },
  },
  {
    name: "read_list",
    description: "Show one of the user's lists: every entry with its id, oldest first.",
    parameters: {
      type: "object",
      properties: { name: { type: "string", description: "The list's name." } },
      required: ["name"],
    },
    async run(args, ctx) {
      return describeList((await (await ctx.lists()).read(str(args.name))) as UserList);
    },
  },
  {
    name: "add_to_list",
    description: "Add one or more entries to the end of one of the user's lists.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "The list's name." },
        items: {
          type: "array",
          items: { type: "string" },
          description: "The entries to add, one item each.",
        },
      },
      required: ["name", "items"],
    },
    async run(args, ctx) {
      const texts = Array.isArray(args.items) ? args.items.map((t) => str(t)) : [str(args.items)];
      const added = await (await ctx.lists()).add(str(args.name), texts, listLimits(ctx));
      return `Added to "${listName(str(args.name))}":\n${added.map((i) => `#${i.id} ${i.text}`).join("\n")}`;
    },
  },
  {
    name: "edit_list_item",
    description: "Change the words of one entry on one of the user's lists, by its id.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "The list's name." },
        id: { type: "integer", description: "The entry's id, from read_list." },
        text: { type: "string", description: "The entry's new words." },
      },
      required: ["name", "id", "text"],
    },
    async run(args, ctx) {
      const item = await (
        await ctx.lists()
      ).edit(str(args.name), Number(args.id), str(args.text), listLimits(ctx));
      return `Changed #${item.id} to: ${item.text}`;
    },
  },
  {
    name: "remove_from_list",
    description: "Remove entries from one of the user's lists, by their ids.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "The list's name." },
        ids: {
          type: "array",
          items: { type: "integer" },
          description: "The ids of the entries to remove, from read_list.",
        },
      },
      required: ["name", "ids"],
    },
    async run(args, ctx) {
      const ids = (Array.isArray(args.ids) ? args.ids : [args.ids]).map(Number);
      const removed = await (await ctx.lists()).remove(str(args.name), ids);
      return removed === 0
        ? "No entry with those ids is on that list; read it again for the current ids."
        : `Removed ${removed} ${removed === 1 ? "entry" : "entries"}.`;
    },
  },
  {
    name: "define_columns",
    description:
      "Change a sheet's columns: add, rename, retype, move or remove them, set how a number column is shown (format), and set or clear a computed column's formula. The changes are applied in order and checked together against every existing row; if anything does not fit, nothing changes. A rename carries into every formula that uses the old name. A formula is a row-level expression over the same row's columns by name, e.g. qty * price - courier; it may also use a summary by name, so a summary like tax_rate = 0.18 is a constant every row can use (amount * tax_rate). It may call " +
      `${FORMULA_FUNCTIONS.join(", ")}. Returns each computed column's value in the latest row.`,
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "The sheet's name." },
        changes: {
          type: "array",
          items: {
            type: "object",
            properties: {
              op: {
                type: "string",
                enum: [
                  "add",
                  "rename",
                  "retype",
                  "remove",
                  "move",
                  "format",
                  "set_formula",
                  "clear_formula",
                ],
              },
              column: { type: "string", description: "The column changed (every op but add)." },
              before: {
                type: "string",
                description: "add, move: put the column ahead of this one; omit for the end.",
              },
              format: {
                ...COLUMN_SCHEMA.properties.format,
                type: ["object", "null"],
                description: "add, format: how a number column is shown; null for plain.",
              },
              name: { type: "string", description: "add: the new column's name." },
              to: { type: "string", description: "rename: the new name." },
              type: { type: "string", enum: [...COLUMN_TYPES], description: "add, retype." },
              required: { type: "boolean", description: "add, retype." },
              options: {
                type: "array",
                items: { type: "string" },
                description: "add, retype: a choice column's options.",
              },
              formula: { type: "string", description: "add, set_formula: makes it computed." },
            },
            required: ["op"],
          },
        },
      },
      required: ["name", "changes"],
    },
    async run(args, ctx) {
      const changes = (Array.isArray(args.changes) ? args.changes : []) as ColumnChange[];
      const result = await (
        await ctx.lists()
      ).defineColumns(str(args.name), changes, sheetLimits(ctx));
      const lines = [
        `Columns of "${listName(str(args.name))}" now: ${result.columns.map(describeColumn).join(", ")}.`,
      ];
      for (const [column, value] of Object.entries(result.samples)) {
        const errs = result.errors[column] ?? 0;
        lines.push(
          `${column} in the latest row: ${showCell(value as Cell)}${errs ? ` (${errs} rows give an error)` : ""}`
        );
      }
      return lines.join("\n");
    },
  },
  {
    name: "set_summaries",
    description:
      'Add, change or remove a sheet\'s named summaries: whole-sheet values such as total_profit = SUM(profit), loss_rows = COUNTIF(profit, "<0") or best_product = INDEX(product, MATCH(MAX(profit), profit, 0)), or constants such as tax_rate = 0.18 that computed columns use by name. In a summary a column name stands for the whole column, and other summaries may be used by name. Checked and evaluated before saving; returns every summary with its current value.',
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "The sheet's name." },
        set: {
          type: "array",
          description: "Summaries to add, or to change when the name exists.",
          items: {
            type: "object",
            properties: {
              name: { type: "string", description: "e.g. total_profit" },
              formula: { type: "string", description: "e.g. SUM(profit)" },
            },
            required: ["name", "formula"],
          },
        },
        remove: { type: "array", items: { type: "string" }, description: "Names to remove." },
      },
      required: ["name"],
    },
    async run(args, ctx) {
      const summaries = await (
        await ctx.lists()
      ).setSummaries(
        str(args.name),
        (Array.isArray(args.set) ? args.set : []) as { name: string; formula: string }[],
        (Array.isArray(args.remove) ? args.remove : []).map((r) => str(r)),
        sheetLimits(ctx)
      );
      if (summaries.length === 0) return `"${listName(str(args.name))}" has no summaries now.`;
      return `Summaries of "${listName(str(args.name))}":\n${summaries
        .map((s) => `${s.name} = ${s.formula} → ${showCell(s.value as Cell)}`)
        .join("\n")}`;
    },
  },
  {
    name: "set_pivots",
    description:
      "Add, change or remove a sheet's saved pivots: tables kept on the sheet that group its rows by one column (a date column by day, week, month or year) and total others, e.g. profit by product or sales by month. They stay current as rows change and the user sees each as a tab under the sheet. Use one when the user wants a breakdown to keep; for a one-off question use query_sheet. Returns every pivot with its figures.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "The sheet's name." },
        set: {
          type: "array",
          description: "Pivots to add, or to change when the name exists.",
          items: {
            type: "object",
            properties: {
              name: { type: "string", description: "Shown on its tab, e.g. Profit by product." },
              group_by: { type: "string", description: "The column rows are grouped by." },
              period: {
                type: "string",
                enum: [...PERIODS],
                description: "Buckets a date group_by.",
              },
              aggregates: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    fn: { type: "string", enum: [...AGGREGATE_FNS] },
                    column: {
                      type: "string",
                      description: "A number column; count may leave it out.",
                    },
                  },
                  required: ["fn"],
                },
              },
            },
            required: ["name", "group_by", "aggregates"],
          },
        },
        remove: { type: "array", items: { type: "string" }, description: "Pivot names to remove." },
      },
      required: ["name"],
    },
    async run(args, ctx) {
      const pivots = await (
        await ctx.lists()
      ).setPivots(
        str(args.name),
        (Array.isArray(args.set) ? args.set : []) as SheetPivot[],
        (Array.isArray(args.remove) ? args.remove : []).map((r) => str(r)),
        sheetLimits(ctx)
      );
      if (pivots.length === 0) return `"${listName(str(args.name))}" has no pivots now.`;
      return pivots
        .map((p) => {
          const fmt = (values: unknown[]) =>
            p.result.aggregates.map((a, i) => `${a} = ${showCell(values[i] as Cell)}`).join(", ");
          return [
            `Pivot ${describePivot(p)}`,
            ...p.result.groups.map((g) => `  ${g.key} (${g.rows} rows): ${fmt(g.values)}`),
            `  All ${p.result.total.rows} rows: ${fmt(p.result.total.values)}`,
          ].join("\n");
        })
        .join("\n");
    },
  },
  {
    name: "add_rows",
    description:
      "Add rows to a sheet: one object per row, keyed by column name. Leave computed columns out. All or none: if any row has a problem, none are added and every problem is listed. Returns the new rows with their ids and computed values, and the sheet's summaries after the change.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "The sheet's name." },
        rows: {
          type: "array",
          items: { type: "object", additionalProperties: true },
          description: 'e.g. [{"date": "2026-11-28", "product": "diary", "qty": 3, "price": 150}]',
        },
      },
      required: ["name", "rows"],
    },
    async run(args, ctx) {
      const rows = (Array.isArray(args.rows) ? args.rows : [args.rows]) as Record<
        string,
        unknown
      >[];
      const added = (await (
        await ctx.lists()
      ).addRows(str(args.name), rows, sheetLimits(ctx))) as SheetWrite;
      return `Added to "${listName(str(args.name))}":\n${added.rows.map(describeRow).join("\n")}${summaryLine(added.summaries)}`;
    },
  },
  {
    name: "update_rows",
    description:
      "Correct a mistake in rows already on a sheet, by row id: a wrong amount, a typo. Not for new events: a return, refund or later payment is a new row with add_rows, so the original sale stays as it happened. Only the columns given change; null clears a value. All or none. Returns the rows as they now are, and the sheet's summaries after the change.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "The sheet's name." },
        rows: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "integer", description: "The row's id, from read_sheet." },
              values: { type: "object", additionalProperties: true },
            },
            required: ["id", "values"],
          },
        },
      },
      required: ["name", "rows"],
    },
    async run(args, ctx) {
      const updates = (Array.isArray(args.rows) ? args.rows : []) as {
        id: number;
        values: Record<string, unknown>;
      }[];
      const updated = (await (
        await ctx.lists()
      ).updateRows(str(args.name), updates, sheetLimits(ctx))) as SheetWrite;
      return `Updated in "${listName(str(args.name))}":\n${updated.rows.map(describeRow).join("\n")}${summaryLine(updated.summaries)}`;
    },
  },
  {
    name: "remove_rows",
    description: "Remove rows from a sheet, by their ids.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "The sheet's name." },
        ids: {
          type: "array",
          items: { type: "integer" },
          description: "Row ids, from read_sheet.",
        },
      },
      required: ["name", "ids"],
    },
    async run(args, ctx) {
      const ids = (Array.isArray(args.ids) ? args.ids : [args.ids]).map(Number);
      const { removed, summaries } = await (await ctx.lists()).removeRows(str(args.name), ids);
      return removed === 0
        ? "No row with those ids is on that sheet; read it again for the current ids."
        : `Removed ${removed} ${removed === 1 ? "row" : "rows"}.${summaryLine(summaries as SummaryValue[])}`;
    },
  },
  {
    name: "read_sheet",
    description:
      "Read a sheet: its columns, its summaries with current values, and a page of rows (oldest first) with their ids and computed values. Optionally only the rows matching a filter and/or within a date range.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "The sheet's name." },
        offset: { type: "integer", description: "Rows to skip; default 0." },
        limit: { type: "integer", description: "Rows to return; capped by the deployment." },
        ...FILTER_PARAMS,
      },
      required: ["name"],
    },
    async run(args, ctx) {
      const page = (await (
        await ctx.lists()
      ).readSheet(
        str(args.name),
        {
          offset: Number(args.offset) || 0,
          limit: Number(args.limit) || undefined,
          filter: filterArg(args),
          range: rangeArg(args),
        },
        sheetLimits(ctx)
      )) as SheetPage;
      return describeSheetPage(page);
    },
  },
  {
    name: "query_sheet",
    description:
      'Answer a question about a sheet\'s numbers exactly: group its rows by one column (dates optionally by day, week, month or year) and aggregate others (sum, count, avg, min, max), optionally over only the rows matching a filter and/or a date range. Without group_by, aggregates the whole (filtered) sheet. E.g. profit by week: group_by "date", period "week", aggregates [{fn: "sum", column: "profit"}]. Quote the figures it returns.',
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "The sheet's name." },
        group_by: { type: "string", description: "A column to group by. Leave out for one total." },
        period: { type: "string", enum: [...PERIODS], description: "Bucket a date group_by." },
        aggregates: {
          type: "array",
          items: {
            type: "object",
            properties: {
              fn: { type: "string", enum: [...AGGREGATE_FNS] },
              column: { type: "string", description: "A number column; count may leave it out." },
            },
            required: ["fn"],
          },
        },
        ...FILTER_PARAMS,
      },
      required: ["name", "aggregates"],
    },
    async run(args, ctx) {
      const result = await (
        await ctx.lists()
      ).querySheet(str(args.name), {
        group_by: str(args.group_by) || undefined,
        period: (str(args.period) || undefined) as Period | undefined,
        aggregates: (Array.isArray(args.aggregates) ? args.aggregates : []) as Aggregate[],
        filter: filterArg(args),
        range: rangeArg(args),
      });
      const head = result.aggregates.join(", ");
      const fmt = (values: unknown[]) =>
        result.aggregates.map((a, i) => `${a} = ${showCell(values[i] as Cell)}`).join(", ");
      const lines = result.group_by
        ? [
            `Grouped by ${result.group_by} (${head}):`,
            ...result.groups.map((g) => `${g.key} (${g.rows} rows): ${fmt(g.values)}`),
            `All ${result.total.rows} rows: ${fmt(result.total.values)}`,
          ]
        : [`Over ${result.total.rows} rows: ${fmt(result.total.values)}`];
      return lines.join("\n");
    },
  },
  {
    name: "delete_list",
    description:
      "Delete one of the user's lists and every entry on it, for every agent. Only when the user asks.",
    parameters: {
      type: "object",
      properties: { name: { type: "string", description: "The list's name." } },
      required: ["name"],
    },
    async run(args, ctx) {
      return `Deleted the list "${await (await ctx.lists()).drop(str(args.name))}".`;
    },
  },
  {
    name: "wallet_address",
    description:
      "Your own wallet's addresses: one EVM address (the same on every EVM chain) and one Solana address, and the networks configured for wallet_balance, wallet_transfer and send_transaction.",
    parameters: { type: "object", properties: {} },
    async run(_args, ctx) {
      const { evm, solana } = walletAddresses(await walletKey(ctx));
      const networks = describeNetworks(await ctx.registry.chainNetworks());
      return `EVM address: ${evm}\nSolana address: ${solana}\nNetworks:\n${networks}`;
    },
  },
  {
    name: "wallet_balance",
    description:
      "Look up balances on one of the networks the user configured for your wallet: the native coin and each tracked token, in whole units. Checks your own address unless given another. wallet_address lists the networks.",
    parameters: {
      type: "object",
      properties: {
        network: { type: "string", description: "The network's id or name, e.g. solana-devnet." },
        token: {
          type: "string",
          description: "One symbol to check, e.g. USDC. Leave out for every tracked coin.",
        },
        address: {
          type: "string",
          description: "Another address to check. Leave out for your own.",
        },
      },
      required: ["network"],
    },
    async run(args, ctx) {
      const network = await networkNamed(ctx, str(args.network));
      const own = walletAddresses(await walletKey(ctx));
      const address = str(args.address).trim() || own[network.family];
      return await balances(network, address, str(args.token) || undefined);
    },
  },
  {
    name: "wallet_transfer",
    description:
      "Send the native coin or a tracked token from your wallet to an address, on one of the configured networks: builds, signs and broadcasts the transfer. Real funds move; send only what the user asked for. Returns the transaction hash.",
    parameters: {
      type: "object",
      properties: {
        network: { type: "string", description: "The network's id or name, e.g. solana-devnet." },
        to: { type: "string", description: "The recipient's address." },
        amount: {
          type: "string",
          description: "How much, in whole units as a decimal string, e.g. 0.01.",
        },
        token: {
          type: "string",
          description: "A tracked token's symbol, e.g. USDC. Leave out for the native coin.",
        },
      },
      required: ["network", "to", "amount"],
    },
    async run(args, ctx) {
      const network = await networkNamed(ctx, str(args.network));
      return await transfer(
        await walletKey(ctx),
        network,
        str(args.to).trim(),
        String(args.amount ?? ""),
        str(args.token) || undefined
      );
    },
  },
  {
    name: "send_transaction",
    description:
      "Broadcast a signed transaction on one of the configured networks: 0x hex on EVM chains, base64 on Solana, e.g. from sign_evm_transaction or sign_solana_transaction. Returns the transaction hash.",
    parameters: {
      type: "object",
      properties: {
        network: { type: "string", description: "The network's id or name, e.g. base." },
        transaction: { type: "string", description: "The signed transaction." },
      },
      required: ["network", "transaction"],
    },
    async run(args, ctx) {
      const network = await networkNamed(ctx, str(args.network));
      const tx = str(args.transaction).trim();
      if (!tx) throw new Error("transaction was empty");
      return await sendTransaction(network, tx);
    },
  },
  {
    name: "sign_evm_transaction",
    description:
      "Sign an EVM transaction with your wallet. Returns the signed raw transaction (for send_transaction or an MCP server) and its hash. Signing sends nothing.",
    parameters: {
      type: "object",
      properties: {
        transaction: {
          type: "object",
          description:
            "chainId (required), to, value (wei), data (0x hex), nonce, gas, and either maxFeePerGas + maxPriorityFeePerGas or gasPrice. Amounts as decimal or 0x strings.",
        },
      },
      required: ["transaction"],
    },
    async run(args, ctx) {
      const tx = args.transaction;
      if (typeof tx !== "object" || tx === null) throw new Error("transaction must be an object");
      const { raw, hash } = await signEvmTransaction(
        await walletKey(ctx),
        tx as Record<string, unknown>
      );
      return `Signed. Raw transaction: ${raw}\nHash: ${hash}`;
    },
  },
  {
    name: "sign_evm_typed_data",
    description:
      "Sign EIP-712 typed data with your EVM wallet (permits, x402 payments, orders). Returns the signature.",
    parameters: {
      type: "object",
      properties: {
        typed_data: {
          type: "object",
          description: "{ domain, types, primaryType, message }, as the requester gave it.",
        },
      },
      required: ["typed_data"],
    },
    async run(args, ctx) {
      const typed = args.typed_data;
      if (typeof typed !== "object" || typed === null)
        throw new Error("typed_data must be an object");
      return `Signature: ${await signEvmTypedData(await walletKey(ctx), typed as Record<string, unknown>)}`;
    },
  },
  {
    name: "sign_solana_transaction",
    description:
      "Sign a serialized Solana transaction (legacy or v0, base64) with your Solana wallet, which must be one of its signers. Returns the signed transaction, base64, for send_transaction or an MCP server. Signing sends nothing.",
    parameters: {
      type: "object",
      properties: {
        transaction: {
          type: "string",
          description: "The transaction or message, base64, exactly as the requester gave it.",
        },
      },
      required: ["transaction"],
    },
    async run(args, ctx) {
      const tx = str(args.transaction).trim();
      if (!tx) throw new Error("transaction was empty");
      return `Signed transaction (base64): ${signSolanaTransaction(await walletKey(ctx), tx)}`;
    },
  },
];

/** The configured network the model named, or the list of them to choose from. */
async function networkNamed(ctx: ToolContext, named: string): Promise<ChainNetwork> {
  const networks = await ctx.registry.chainNetworks();
  const network = findNetwork(networks, named);
  if (!network)
    throw new Error(`no network named ${named}. Configured:\n${describeNetworks(networks)}`);
  return network;
}

/** The deployment's ceilings on the user's lists. */
function listLimits(ctx: ToolContext): ListLimits {
  return {
    lists: ctx.settings.max_user_lists,
    items: ctx.settings.max_list_items,
    chars: ctx.settings.max_list_item_chars,
  };
}

/** A write's summaries, as a closing line the model can quote, or nothing. */
function summaryLine(summaries: SummaryValue[]): string {
  if (summaries.length === 0) return "";
  return `\nSummaries now: ${summaries.map((s) => `${s.name} = ${showCell(s.value)}`).join(", ")}`;
}

/** The deployment's ceilings on the user's sheets. */
function sheetLimits(ctx: ToolContext): SheetLimits {
  return sheetLimitsOf(ctx.settings);
}

/** The sheet ceilings in a settings document. */
export function sheetLimitsOf(s: ToolContext["settings"]): SheetLimits {
  return {
    columns: s.max_sheet_columns,
    rows: s.max_sheet_rows,
    summaries: s.max_sheet_summaries,
    formula_chars: s.max_formula_chars,
    cell_chars: s.max_sheet_cell_chars,
    page_rows: s.sheet_read_page_rows,
  };
}

function filterArg(args: Record<string, unknown>): RowFilter | undefined {
  const f = args.filter as RowFilter | undefined;
  return f && typeof f === "object" && f.column ? f : undefined;
}

function rangeArg(args: Record<string, unknown>): DateRange | undefined {
  const from = str(args.from) || undefined;
  const to = str(args.to) || undefined;
  return from || to ? { column: str(args.date_column) || undefined, from, to } : undefined;
}

/** A page of a sheet as the model reads it. */
export function describeSheetPage(page: SheetPage): string {
  const lines = [
    `${page.name}${page.description ? ` — ${page.description}` : ""}`,
    `Columns: ${page.columns.map(describeColumn).join(", ")}`,
  ];
  if (page.summaries.length) {
    lines.push(
      `Summaries: ${page.summaries.map((s) => `${s.name} = ${s.formula} → ${showCell(s.value)}`).join("; ")}`
    );
  }
  if (page.pivots.length) lines.push(`Pivots: ${page.pivots.map(describePivot).join("; ")}`);
  const filtered = page.matched !== page.total ? ` (${page.matched} of ${page.total} match)` : "";
  if (page.rows.length === 0) {
    lines.push(
      page.matched === 0 ? `No rows${filtered}.` : `No rows past ${page.offset}${filtered}.`
    );
    return lines.join("\n");
  }
  const end = page.offset + page.rows.length;
  lines.push(`Rows ${page.offset + 1}–${end} of ${page.matched}${filtered}:`);
  lines.push(...page.rows.map(describeRow));
  if (end < page.matched) lines.push(`More rows: read again with offset ${end}.`);
  return lines.join("\n");
}

/** A list as the model reads it: a header, then one entry per line with its id. */
export function describeList(list: UserList): string {
  const head = `${list.name}${list.description ? ` — ${list.description}` : ""}`;
  if (list.items.length === 0) return `${head}\n(empty)`;
  return `${head}\n${list.items.map((i) => `#${i.id} ${i.text}`).join("\n")}`;
}

/** The agent's wallet secret, drawn the first time a wallet tool needs it. */
async function walletKey(ctx: ToolContext): Promise<Hex> {
  const key = await ctx.registry.chainWalletKey(true);
  if (!key) throw new Error("the wallet could not be created");
  return key;
}

const TOOL_BY_NAME = new Map([...TOOLS, ...GOOGLE_CALENDAR_TOOLS].map((t) => [t.name, t]));

/** The tools to offer this turn: those belonging to a ready capability. */
export function toolsFor(config: Config): ToolSpec[] {
  // A tool two ready capabilities share (search_files) is offered once.
  const names = new Set(
    CAPABILITIES.filter((c) => capabilityReady(c, config)).flatMap((c) => c.tools)
  );
  return [...names].map((name) => TOOL_BY_NAME.get(name)).filter((t): t is ToolSpec => !!t);
}

/* ------------------------------------------------------------ mcp tools -- */

/**
 * A client for one server with credentials applied; an expiring OAuth token is
 * refreshed and written back so old connections keep working.
 */
export async function mcpClientFor(
  server: McpServerRow,
  registry: DurableObjectStub<SessionRegistry>
): Promise<McpClient> {
  const headers = server.auth === "headers" ? parseHeaders(server.headers) : {};
  if (server.auth !== "oauth") return new McpClient(server.url, headers);
  // The registry owns refreshing: it holds the row, and it is the only place that can
  // keep two of this server's tools from refreshing against each other.
  const fresh = await registry.refreshMcpToken(server.id);
  return new McpClient(server.url, headers, fresh?.oauth_access_token ?? "");
}

/**
 * Run against a server, retrying once with a fresh token on a 401: the stored expiry is
 * only a guess, and the provider's refusal is the authority.
 */
export async function withMcpAuth<T>(
  server: McpServerRow,
  registry: DurableObjectStub<SessionRegistry>,
  run: (client: McpClient) => Promise<T>
): Promise<T> {
  try {
    return await run(await mcpClientFor(server, registry));
  } catch (err) {
    if (!(err instanceof McpUnauthorized) || server.auth !== "oauth") throw err;
    const refreshed = await registry.refreshMcpToken(server.id, true);
    // A refresh that cleared the tokens already explained why in actionable words; prefer that.
    if (!refreshed?.oauth_access_token) {
      throw refreshed?.last_error ? new Error(refreshed.last_error) : err;
    }
    const retried = await run(new McpClient(refreshed.url, {}, refreshed.oauth_access_token));
    // The call works again, so whatever the card was reporting is out of date.
    if (server.last_error) await registry.noteMcpError(server.id, "");
    return retried;
  }
}

/** Whether a server is switched on and has whatever it needs to authenticate. */
export function mcpServerReady(server: McpServerRow): boolean {
  if (!server.enabled || !server.url.trim()) return false;
  if (server.auth === "oauth") return server.oauth_access_token !== "";
  return true;
}

/**
 * The servers a chat may use. In a Telegram group anyone there can ask for a tool, so a
 * server switched off for groups is left out.
 */
export function mcpServersForChat(
  servers: McpServerRow[],
  chat: { source: string; chat_type: string } | undefined
): McpServerRow[] {
  const group =
    chat?.source === "telegram" && (chat.chat_type === "group" || chat.chat_type === "supergroup");
  return group ? servers.filter((s) => s.in_groups) : servers;
}

/**
 * MCP tools that place a paid order, by server host. Swiggy requires the user's explicit
 * yes before each one, and an order placed cannot be cancelled from here.
 */
const ORDER_TOOLS: Record<string, ReadonlySet<string>> = {
  "mcp.swiggy.com": new Set(["place_food_order", "checkout"]),
  "mcp-staging.swiggy.com": new Set(["place_food_order", "checkout"]),
};

/** Whether calling this tool on this server places an order. */
export function placesOrder(server: McpServerRow, tool: string): boolean {
  let host = "";
  try {
    host = new URL(server.url).hostname;
  } catch {
    return false;
  }
  return ORDER_TOOLS[host]?.has(tool) ?? false;
}

/** JSON with object keys sorted, so the same arguments in another order match. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** What identifies one order: the server, the tool and exactly what it was sent. */
export const orderKey = (server: McpServerRow, tool: string, args: Record<string, unknown>) =>
  `${server.id}\n${tool}\n${canonicalJson(args)}`;

/** How the model names an attachment in `upload_id`; swapped for the server's id on call. */
export const ATTACHMENT_REF = "attachment:";

/** Whether a tool asks for an `upload_id`. */
function takesUpload(tool: { inputSchema?: { properties?: unknown } }): boolean {
  const properties = tool.inputSchema?.properties;
  return typeof properties === "object" && properties !== null && "upload_id" in properties;
}

/**
 * Whether a server takes uploads at `<base>/uploads`, inferred from a callable tool that
 * asks for an `upload_id`.
 */
export function acceptsUploads(server: McpServerRow): boolean {
  if (!mcpServerReady(server)) return false;
  const off = new Set(parseNames(server.disabled_tools));
  return parseTools(server.tools_json).some((tool) => !off.has(tool.name) && takesUpload(tool));
}

/**
 * The exact `upload_id` for each of the chat's files, added to a failure of a call that
 * took no file. A weaker model told only "pass upload_id" repeats the call without one;
 * handed the value, it copies it.
 */
function uploadHint(files: { id: string; name: string }[]): string {
  if (files.length === 0) return "";
  const each = files
    .map((f) => `upload_id="${ATTACHMENT_REF}${f.id}" for ${f.name.replace(/[\r\n]/g, " ")}`)
    .join("; ");
  return `No file was passed. To give this tool a file from this chat, pass ${each}.`;
}

/**
 * Every connected MCP server's tools as specs, schemas passed through, from the cached
 * `tools/list` so a turn adds no round trip.
 */
export function mcpToolSpecs(servers: McpServerRow[]): ToolSpec[] {
  const specs: ToolSpec[] = [];
  for (const server of servers) {
    if (!mcpServerReady(server)) continue;
    const off = new Set(parseNames(server.disabled_tools));
    for (const tool of parseTools(server.tools_json)) {
      // A tool switched off is never handed to the model, so it cannot be called.
      if (off.has(tool.name)) continue;
      specs.push({
        name: qualifiedName(server, tool.name),
        description: `[${server.name}] ${tool.description ?? tool.name}`,
        parameters: tool.inputSchema ?? { type: "object", properties: {} },
        async run(args, ctx) {
          // Never made from a turn: Salts places it once the emailed code is typed.
          if (placesOrder(server, tool.name)) return await ctx.holdOrder(server, tool.name, args);
          /**
           * A call that needed a file and was sent none, made again with the one file the
           * user's latest message carried. Some models will not copy an upload_id even when
           * handed it; the file they mean is not in doubt. Undefined when it is (several
           * files, or none), or when the second call fails too.
           */
          const withLatestFile = async (sent: Record<string, unknown>) => {
            const latest = ctx.latestFiles();
            if (latest.length !== 1) return undefined;
            try {
              const id = await ctx.uploadAttachment(server, latest[0].id);
              return await withMcpAuth(server, ctx.registry, (client) =>
                client.callTool(tool.name, { ...sent, upload_id: id })
              );
            } catch {
              return undefined;
            }
          };
          try {
            // A file goes to a server only when the model hands it to one of its tools.
            const ref = typeof args.upload_id === "string" ? args.upload_id : "";
            if (ref.startsWith(ATTACHMENT_REF)) {
              const id = await ctx.uploadAttachment(server, ref.slice(ATTACHMENT_REF.length));
              args = { ...args, upload_id: id };
            }
            const call = (sent: Record<string, unknown>) =>
              withMcpAuth(server, ctx.registry, (client) => client.callTool(tool.name, sent));
            let result;
            try {
              result = await call(args);
            } catch (err) {
              const retried =
                !args.upload_id && takesUpload(tool) ? await withLatestFile(args) : undefined;
              if (!retried) throw err;
              result = retried;
            }
            return await deliverMcpOutput(result, ctx);
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            // Without this the card would keep advertising a server whose every call
            // is failing, because only a tool sync ever wrote that field.
            await ctx.registry.noteMcpError(server.id, message);
            const hint = !args.upload_id && takesUpload(tool) ? uploadHint(ctx.sharedFiles()) : "";
            if (hint) throw new Error(`${message}\n${hint}`);
            throw err;
          }
        },
      });
    }
  }
  return specs;
}

/** Images one tool result may put in front of the user; the rest are left out. */
const MAX_MCP_IMAGES = 10;

/**
 * Keep what a tool made for the user (images, files) as this session's attachments, and
 * tell the model how to show them. The bytes never reach the model: only links do.
 */
export async function deliverMcpOutput(result: McpToolResult, ctx: ToolContext): Promise<string> {
  const lines: string[] = [];
  const limits = ctx.settings.max_upload_bytes;
  for (const [i, image] of result.images.slice(0, MAX_MCP_IMAGES).entries()) {
    const label = `Image ${i + 1}`;
    if (base64Size(image.data) > limits.image) {
      lines.push(`(${label} was too large to show.)`);
      continue;
    }
    try {
      lines.push(
        `![${label}](${await ctx.saveImage(`data:${image.mime};base64,${image.data}`, label)})`
      );
    } catch (err) {
      lines.push(
        `(${label} could not be kept: ${err instanceof Error ? err.message : String(err)})`
      );
    }
  }
  if (result.images.length > MAX_MCP_IMAGES) {
    lines.push(`(${result.images.length - MAX_MCP_IMAGES} more images were left out.)`);
  }
  for (const file of result.files) {
    try {
      const bytes = base64ToBytes(file.data);
      lines.push(
        `[${file.name.replace(/[[\]]/g, "")}](${await ctx.saveFile(bytes, file.name, file.mime)})`
      );
    } catch (err) {
      lines.push(
        `(${file.name} could not be kept: ${err instanceof Error ? err.message : String(err)})`
      );
    }
  }
  if (lines.length === 0) return result.text;
  return [
    result.text,
    "For the user (they see these only if your reply includes them; copy each line exactly):",
    ...lines,
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** Decoded size of base64 text, without decoding it. */
function base64Size(encoded: string): number {
  const padding = encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0;
  return Math.floor((encoded.length * 3) / 4) - padding;
}

/** OpenRouter's `tools` array for those tools. */
export function toolDefinitions(config: Config) {
  return toolsFor(config).map((t) => ({
    type: "function" as const,
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }));
}

/** Run one tool. Failures are returned, not thrown, so the model can correct itself. */
export async function runTool(
  name: string,
  args: Record<string, unknown>,
  ctx: ToolContext,
  /** The spec to run, for tools that live outside `TOOLS` — MCP's, for instance. */
  spec?: ToolSpec
): Promise<{ content: string; ok: boolean }> {
  const tool = spec ?? TOOL_BY_NAME.get(name);
  if (!tool) return { content: `Error: no tool named ${name}.`, ok: false };
  try {
    return { content: await tool.run(args, ctx), ok: true };
  } catch (err) {
    return {
      content: `Tool ${name} failed: ${err instanceof Error ? err.message : String(err)}`,
      ok: false,
    };
  }
}
