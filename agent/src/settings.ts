import type { Config, McpCatalogEntry } from "./registry";
import type { Env } from "./env";
import type { ModelOption } from "./models";

/**
 * The deployment's settings: every ceiling and starting value, in one stored document
 * the owner edits without a deploy. No fallbacks (the admin CLI ships the defaults), and
 * no secrets, so there is no deployment-wide key.
 */

/** The attachment kinds a ceiling is set for. */
export const UPLOAD_KINDS = ["text", "pdf", "image", "audio", "sheet"] as const;

/** Attachment ceilings, per kind. */
export type UploadLimits = Record<(typeof UPLOAD_KINDS)[number], number>;

/**
 * Config columns a deployment may seed: tuning and capability switches only (not secrets,
 * per-agent fields, or the model, which has its own field).
 */
export const SETTABLE_CONFIG_KEYS = [
  "temperature",
  "max_tokens",
  "reasoning_effort",
  "context_messages",
  "image_model",
  "transcription_model",
  "voice_model",
  "youtube_model",
  "cap_web_search",
  "cap_url_fetch",
  "cap_file_ingest",
  "cap_vision",
  "cap_image_generation",
  "cap_audio_input",
  "cap_voice_output",
  "cap_scheduled_tasks",
  "cap_memory",
  "cap_telegram",
  "cap_whatsapp",
  "cap_whatsapp_business",
  "cap_mcp",
  "cap_wallet",
  "cap_youtube",
  "cap_user_lists",
  "cap_google_calendar",
  "cap_google_sheets",
] as const;

export type SettableConfigKey = (typeof SETTABLE_CONFIG_KEYS)[number];

/**
 * Fixed-choice config columns whose menu the deployment sets (per-agent
 * `field_options` narrows it). Listed here to avoid importing capabilities.ts.
 */
export const CHOICE_FIELD_KEYS = [
  "image_model",
  "transcription_model",
  "voice_model",
  "youtube_model",
] as const;

/** Cloudflare Containers instance types, smallest first. */
export const SANDBOX_INSTANCES = [
  "lite",
  "basic",
  "standard-1",
  "standard-2",
  "standard-3",
  "standard-4",
] as const;

export type SandboxInstance = (typeof SANDBOX_INSTANCES)[number];

/** One WhatsApp for Business message pack: `messages` agent replies for `price_usd`. */
export type MessagePack = { messages: number; price_usd: number };

/** One entry on a fixed-choice menu: an OpenRouter id, and the name it is shown under. */
export type ChoiceOption = { id: string; label: string };

export type DeploymentSettings = {
  /* ---- hard limits ---- */

  /** How many sessions one agent may hold at once. */
  max_sessions: number;
  /** How many bytes of uploaded and generated files one agent may hold, across every session. */
  max_agent_bytes: number;
  /** How many addresses one agent's access list may grow to. */
  max_members: number;
  /** How many agents an account with no `account_limits` row may administer. */
  default_agent_limit: number;
  /** How many keys one account's OpenRouter wallet may hold. */
  max_wallet_keys: number;
  /** How many numbers one account's Business Phone Numbers wallet may hold. */
  max_phone_numbers: number;
  /** What a bought US number costs for one term, in whole US dollars. */
  phone_number_price_usd: number;
  /** How long one payment keeps a bought number, in months. */
  phone_number_term_months: number;
  /**
   * The WhatsApp for Business message packs on sale: how many agent replies each adds to
   * the account's balance, and its price in whole dollars. One to six packs.
   */
  message_packs: MessagePack[];
  /** How many networks the Wallet capability may have configured, EVM and Solana together. */
  max_chain_networks: number;
  /** How many tokens one of those networks may track. */
  max_chain_tokens: number;
  /** How many lists one account may hold (the User lists capability), across its agents. */
  max_user_lists: number;
  /** How many entries one of those lists may hold. */
  max_list_items: number;
  /** How long one list entry (or a list's description) may be, in characters. */
  max_list_item_chars: number;
  /** The most characters the per-turn index of the user's lists may take in the prompt. */
  lists_context_chars: number;
  /**
   * The service fee on a credit purchase, in basis points of the credit (600 = 6%). It
   * covers OpenRouter's own charge when the Worker tops up a key, and moving the funds.
   */
  wallet_fee_bps: number;
  /** The most credit one purchase may buy, in dollars. */
  max_wallet_purchase_usd: number;
  /**
   * The credit on the key a brand-new account is given once, in cents (0 gives none):
   * enough to try an agent before buying or connecting a key of their own.
   */
  starter_key_cents: number;
  /** The least credit one Indian (rupee) card or UPI purchase may buy, in whole rupees. */
  card_min_inr: number;
  /** The most credit one Indian (rupee) card or UPI purchase may buy, in whole rupees. */
  card_max_inr: number;
  /** The rupee amounts the Indian card checkout offers with one click. */
  card_presets_inr: number[];
  /** The rupee amount the Indian card checkout starts on. */
  card_default_inr: number;
  /** The least credit one international (US dollar) card purchase may buy, in whole dollars. */
  card_min_usd: number;
  /** The most credit one international (US dollar) card purchase may buy, in whole dollars. */
  card_max_usd: number;
  /** The dollar amounts the international card checkout offers with one click. */
  card_presets_usd: number[];
  /** The dollar amount the international card checkout starts on. */
  card_default_usd: number;
  /** Attachment ceilings, per kind. */
  max_upload_bytes: UploadLimits;
  /** Past this, a first-page render is not a thumbnail. */
  max_thumbnail_bytes: number;
  /** How many times one turn may call tools before it must answer. */
  max_tool_rounds: number;
  /** Messages per transcript page when the caller does not ask for a size. */
  message_page: number;
  /** The largest transcript page any caller may ask for. */
  max_message_page: number;
  /** Sessions per page when the caller does not ask for a size. */
  session_page: number;
  /** Agents per page when the caller does not ask for a size. */
  agent_page: number;
  /** The largest agent page any caller may ask for. */
  max_agent_page: number;
  /** How much text one voice note may carry. */
  voice_note_limit: number;
  /** Attachments per message, enforced in the composer and served beside the upload limits. */
  max_files_per_message: number;
  /** The largest session page any caller may ask for. */
  max_session_page: number;
  /** The largest SVG icon an MCP template may carry, in bytes. */
  max_icon_bytes: number;
  /**
   * Prompt tokens after which older messages are summarised before the next turn (0 =
   * never automatically; `!compact` still works).
   */
  compact_after_tokens: number;
  /**
   * Minutes one account's sandbox container may be awake per calendar month, the idle
   * window after each use included (0 = no sandbox).
   */
  sandbox_quota_minutes: number;
  /** Seconds a sandbox container stays awake after its last use before it is stopped. */
  sandbox_idle_seconds: number;
  /** Seconds one command in a sandbox may run before it is stopped. */
  sandbox_run_seconds: number;
  /** The container size every sandbox starts on: one of `SANDBOX_INSTANCES`. */
  sandbox_instance: SandboxInstance;
  /** How many Google Sheets projects one agent may hold. */
  sandbox_max_projects: number;
  /** The most cells one run may push to a project's Google Sheet, all tabs together. */
  sandbox_max_output_cells: number;
  /** Rows per `read_output` page. */
  sandbox_output_page_rows: number;
  /** Rows of each tab a run shows the model, so it can describe results without reading them. */
  sandbox_preview_rows: number;
  /** The most KPI tiles and charts one project's Dashboard tab may hold. */
  sandbox_max_dashboard_widgets: number;

  /* ---- soft defaults ---- */

  /** The models the settings page offers. At least one. */
  models: ModelOption[];
  /** The model every new agent is seeded with. */
  default_model: string;
  /** The OpenRouter embedding model `search_files` ranks passages with, billed to each agent's key. */
  embedding_model: string;
  /**
   * 1 sends a Swiggy order for real once its emailed code is entered; 0 only pretends
   * (the code is checked, nothing is ordered), for testing and demos.
   */
  swiggy_live_orders: number;
  /** What every agent is told before its own `system_prompt`. Blank says nothing. */
  system_prompt: string;
  /** Starting values for the tuning and capability columns — every one of them. */
  config_defaults: Pick<Config, SettableConfigKey>;
  /**
   * MCP providers offered as templates on the capabilities page. The frontend ships
   * none of its own, so empty offers none.
   */
  mcp_catalog: McpCatalogEntry[];
  /**
   * The menu for each fixed-choice model field, by config column — every one of
   * `CHOICE_FIELD_KEYS`, at least one entry each. The Worker ships no menu of its own.
   */
  field_options: Record<(typeof CHOICE_FIELD_KEYS)[number], ChoiceOption[]>;
};

/** The stored document. Partial while being set up, but never served partial. */
export type StoredSettings = Partial<DeploymentSettings>;

/** One field as the admin CLI draws and checks it, served so the CLI needs no copy. */
export type SettingsField = {
  key: keyof DeploymentSettings;
  kind: "int" | "number" | "string" | "json";
  /** Inclusive, for the numeric kinds. */
  min?: number;
  max?: number;
  /** What the field decides, in one line. */
  doc: string;
  /** Which admin CLI tab it sits on: a hard limit, or a soft default. */
  group: "limit" | "default";
};

const INT = (
  key: keyof DeploymentSettings,
  min: number,
  max: number,
  doc: string
): SettingsField => ({ key, kind: "int", min, max, doc, group: "limit" });

export const SETTINGS_FIELDS: readonly SettingsField[] = [
  INT("max_sessions", 1, 100_000, "sessions one agent may hold at once"),
  INT("max_agent_bytes", 1, 1_000_000_000_000, "file storage one agent may hold, in bytes"),
  INT("max_members", 1, 100_000, "addresses one agent's access list may hold"),
  INT("default_agent_limit", 1, 100_000, "agents an ordinary account may administer"),
  INT("max_wallet_keys", 1, 1000, "keys one account's OpenRouter wallet may hold"),
  INT("max_phone_numbers", 1, 1000, "numbers one account's Business Phone Numbers wallet may hold"),
  INT(
    "phone_number_price_usd",
    1,
    1000,
    "price of a bought US number for one term, in whole dollars"
  ),
  INT("phone_number_term_months", 1, 60, "months one payment keeps a bought number"),
  {
    key: "message_packs",
    kind: "json",
    doc: "WhatsApp for Business message packs on sale: [{messages, price_usd}], one to six",
    group: "default",
  },
  INT("max_chain_networks", 1, 1000, "networks one agent's Wallet capability may configure"),
  INT("max_chain_tokens", 1, 1000, "tokens one configured network may track"),
  INT("max_user_lists", 1, 10_000, "lists one account may hold, across its agents"),
  INT("max_list_items", 1, 100_000, "entries one list may hold"),
  INT("max_list_item_chars", 1, 100_000, "characters one list entry may take"),
  INT(
    "lists_context_chars",
    200,
    100_000,
    "characters the per-turn index of the user's lists may take"
  ),
  INT("wallet_fee_bps", 0, 5000, "service fee on a credit purchase, in basis points (600 = 6%)"),
  INT("max_wallet_purchase_usd", 1, 10_000, "most credit one wallet purchase may buy, in dollars"),
  INT(
    "starter_key_cents",
    0,
    10_000,
    "credit on the key a new account is given once, in cents; 0 gives none"
  ),
  INT("card_min_inr", 1, 1_000_000, "least credit one Indian card/UPI purchase may buy, in rupees"),
  INT("card_max_inr", 1, 1_000_000, "most credit one Indian card/UPI purchase may buy, in rupees"),
  {
    key: "card_presets_inr",
    kind: "json",
    doc: "rupee amounts the Indian card checkout offers with one click: [45, 225, 999]",
    group: "default",
  },
  {
    key: "card_default_inr",
    kind: "int",
    min: 1,
    max: 1_000_000,
    doc: "rupee amount the Indian card checkout starts on",
    group: "default",
  },
  INT(
    "card_min_usd",
    1,
    10_000,
    "least credit one international card purchase may buy, in dollars"
  ),
  INT("card_max_usd", 1, 10_000, "most credit one international card purchase may buy, in dollars"),
  {
    key: "card_presets_usd",
    kind: "json",
    doc: "dollar amounts the international card checkout offers with one click: [5, 25, 50]",
    group: "default",
  },
  {
    key: "card_default_usd",
    kind: "int",
    min: 1,
    max: 10_000,
    doc: "dollar amount the international card checkout starts on",
    group: "default",
  },
  {
    key: "max_upload_bytes",
    kind: "json",
    doc: "attachment ceiling per kind: text, pdf, image, audio, sheet (xlsx)",
    group: "limit",
  },
  INT("max_thumbnail_bytes", 1, 100_000_000_000, "largest bytes a PDF thumbnail may take"),
  INT("max_tool_rounds", 1, 100, "tool rounds one turn may take before it must answer"),
  INT("message_page", 1, 1000, "transcript page size when none is asked for"),
  INT("max_message_page", 1, 10_000, "largest transcript page a caller may ask for"),
  INT("session_page", 1, 1000, "session list page size when none is asked for"),
  INT("agent_page", 1, 1000, "agent list page size when none is asked for"),
  INT("max_agent_page", 1, 10_000, "largest agent page a caller may ask for"),
  INT("voice_note_limit", 1, 100_000, "characters one voice note may carry"),
  INT("max_files_per_message", 1, 100, "attachments one message may carry"),
  INT("max_session_page", 1, 10_000, "largest session page a caller may ask for"),
  INT("max_icon_bytes", 1, 1_000_000, "largest SVG icon an MCP template may carry, in bytes"),
  INT(
    "compact_after_tokens",
    0,
    10_000_000,
    "prompt tokens past which older messages are summarised; 0 never auto-compacts"
  ),
  INT(
    "sandbox_quota_minutes",
    0,
    44_640,
    "minutes one account's sandbox may be awake a month, idle time included; 0 = none"
  ),
  INT("sandbox_idle_seconds", 30, 3600, "seconds a sandbox stays awake after its last use"),
  INT("sandbox_run_seconds", 10, 3600, "seconds one sandbox command may run before it is stopped"),
  INT("sandbox_max_projects", 1, 1000, "Google Sheets projects one agent may hold"),
  INT(
    "sandbox_max_output_cells",
    1,
    10_000_000,
    "cells one run may push to a project's sheet, all tabs together (Google's cap is 10M)"
  ),
  INT("sandbox_output_page_rows", 1, 1000, "rows one read_output page shows"),
  INT("sandbox_preview_rows", 0, 100, "rows of each tab a run's report shows the model"),
  INT("sandbox_max_dashboard_widgets", 1, 40, "KPI tiles and charts one Dashboard tab may hold"),
  {
    key: "sandbox_instance",
    kind: "string",
    doc: `container size every sandbox starts on: ${SANDBOX_INSTANCES.join(", ")}`,
    group: "limit",
  },

  {
    key: "models",
    kind: "json",
    doc: "models the settings page offers: [{id,label,vision}], at least one",
    group: "default",
  },
  {
    key: "default_model",
    kind: "string",
    doc: "model a new agent is seeded with",
    group: "default",
  },
  {
    key: "swiggy_live_orders",
    kind: "int",
    min: 0,
    max: 1,
    doc: "1 places Swiggy orders for real once their emailed code is entered; 0 simulates them",
    group: "default",
  },
  {
    key: "embedding_model",
    kind: "string",
    doc: "OpenRouter embedding model search_files ranks a chat's documents with",
    group: "default",
  },
  {
    key: "system_prompt",
    kind: "string",
    doc: "line every agent is told first; blank says nothing",
    group: "default",
  },
  {
    key: "config_defaults",
    kind: "json",
    doc: `starting values for every one of: ${SETTABLE_CONFIG_KEYS.join(", ")}`,
    group: "default",
  },
  {
    key: "mcp_catalog",
    kind: "json",
    doc: "MCP templates offered: [{id,name,url,auth,icon?,letter?,color?}], icon an SVG; empty offers none",
    group: "default",
  },
  {
    key: "field_options",
    kind: "json",
    doc: `models each fixed-choice field offers (${CHOICE_FIELD_KEYS.join(", ")}): [{id,label}], at least one`,
    group: "default",
  },
];

const FIELD_BY_KEY = new Map(SETTINGS_FIELDS.map((f) => [f.key as string, f]));

/** Every missing field as a dotted path (`max_upload_bytes.pdf`). */
export function missingSettings(stored: StoredSettings): string[] {
  const missing: string[] = [];
  for (const field of SETTINGS_FIELDS) {
    if (stored[field.key] === undefined) missing.push(field.key);
  }
  if (stored.max_upload_bytes) {
    for (const kind of UPLOAD_KINDS) {
      if (stored.max_upload_bytes[kind] === undefined) missing.push(`max_upload_bytes.${kind}`);
    }
  }
  if (stored.config_defaults) {
    for (const key of SETTABLE_CONFIG_KEYS) {
      if (stored.config_defaults[key] === undefined) missing.push(`config_defaults.${key}`);
    }
  }
  if (stored.field_options) {
    // A column still holding bare ids is from before menus carried their names, so it
    // is as good as unset: `init` writes the shipped menu over it.
    for (const key of CHOICE_FIELD_KEYS) {
      const menu = stored.field_options[key] as unknown;
      if (!Array.isArray(menu) || !menu.length || menu.some((o) => !isObject(o))) {
        missing.push(`field_options.${key}`);
      }
    }
  }
  if (stored.models && !stored.models.length) missing.push("models");
  if (stored.default_model !== undefined && !stored.default_model.trim()) {
    missing.push("default_model");
  }
  if (stored.embedding_model !== undefined && !stored.embedding_model.trim()) {
    missing.push("embedding_model");
  }
  return missing;
}

/** What a deployment with an incomplete settings document answers with. */
export class SettingsIncompleteError extends Error {
  constructor(readonly missing: string[]) {
    super(
      `This deployment's settings are incomplete: ${missing.join(", ")} not set. ` +
        "Set them with the admin CLI — `npm run init` in admin-cli writes the shipped defaults for every field not yet set."
    );
  }
}

/** The stored document as the full settings, or a refusal naming what is missing. */
export function completeSettings(stored: StoredSettings): DeploymentSettings {
  const missing = missingSettings(stored);
  if (missing.length) throw new SettingsIncompleteError(missing);
  return structuredClone(stored) as DeploymentSettings;
}

/** What a rejected patch says. Thrown, so every caller reports it the same way. */
export class SettingsError extends Error {}

const isObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);

function requireInt(key: string, value: unknown, min: number, max: number): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new SettingsError(`${key} must be a whole number from ${min} to ${max}`);
  }
  return n;
}

/**
 * Validate a settings patch. Unknown keys and `null` are refused rather than ignored,
 * so a typo cannot look like a limit that does not work.
 */
export function validateSettingsPatch(input: unknown, current: StoredSettings): StoredSettings {
  if (!isObject(input)) throw new SettingsError("a settings object is required");
  // A key this Worker no longer has a field for is dropped on the way through, so a
  // setting removed from the code leaves the stored document on its next save.
  const next: StoredSettings = Object.fromEntries(
    Object.entries(current).filter(([key]) => FIELD_BY_KEY.has(key))
  );

  for (const [key, value] of Object.entries(input)) {
    const field = FIELD_BY_KEY.get(key);
    if (!field) throw new SettingsError(`unknown setting: ${key}`);

    if (value === null || value === undefined) {
      throw new SettingsError(`${key} cannot be unset: every setting is required`);
    }

    switch (field.key) {
      case "max_upload_bytes": {
        if (!isObject(value)) throw new SettingsError("max_upload_bytes must be an object");
        const merged: Partial<UploadLimits> = { ...next.max_upload_bytes };
        for (const [kind, bytes] of Object.entries(value)) {
          if (!(UPLOAD_KINDS as readonly string[]).includes(kind)) {
            throw new SettingsError(`unknown upload kind: ${kind}`);
          }
          merged[kind as keyof UploadLimits] = requireInt(
            `max_upload_bytes.${kind}`,
            bytes,
            1,
            100_000_000_000
          );
        }
        next.max_upload_bytes = merged as UploadLimits;
        break;
      }
      case "models": {
        if (!Array.isArray(value) || !value.length) {
          throw new SettingsError("models must be an array of at least one model");
        }
        next.models = value.map((m, i) => {
          if (!isObject(m)) throw new SettingsError(`models[${i}] must be an object`);
          const id = String(m.id ?? "").trim();
          if (!id) throw new SettingsError(`models[${i}].id is required`);
          const label = String(m.label ?? id).trim() || id;
          // Absent means yes: only a model that cannot be sent an image has to say so.
          return { id, label, vision: m.vision === undefined ? true : !!m.vision };
        });
        break;
      }
      case "mcp_catalog": {
        if (!Array.isArray(value)) throw new SettingsError("mcp_catalog must be an array");
        next.mcp_catalog = value.map((entry, i) => {
          if (!isObject(entry)) throw new SettingsError(`mcp_catalog[${i}] must be an object`);
          const id = String(entry.id ?? "").trim();
          const name = String(entry.name ?? "").trim();
          const url = String(entry.url ?? "").trim();
          const auth = String(entry.auth ?? "oauth").trim();
          if (!id || !name || !url) {
            throw new SettingsError(`mcp_catalog[${i}] needs an id, a name and a url`);
          }
          if (auth !== "none" && auth !== "headers" && auth !== "oauth") {
            throw new SettingsError(`mcp_catalog[${i}].auth must be none, headers or oauth`);
          }
          const out: McpCatalogEntry = { id, name, url, auth };
          if (entry.icon !== undefined) out.icon = svgIcon(entry.icon, `mcp_catalog[${i}].icon`);
          if (entry.letter !== undefined) out.letter = String(entry.letter).trim().slice(0, 1);
          if (entry.color !== undefined) out.color = String(entry.color).trim();
          if (entry.headers !== undefined) {
            out.headers = catalogHeaders(entry.headers, `mcp_catalog[${i}].headers`);
          }
          if (entry.description !== undefined) {
            out.description = catalogDescription(
              entry.description,
              `mcp_catalog[${i}].description`
            );
          }
          if (entry.guide !== undefined)
            out.guide = guideSlug(entry.guide, `mcp_catalog[${i}].guide`);
          return out;
        });
        break;
      }
      case "field_options": {
        if (!isObject(value)) throw new SettingsError("field_options must be an object");
        const merged: Record<string, ChoiceOption[]> = { ...next.field_options };
        for (const [column, menu] of Object.entries(value)) {
          if (!(CHOICE_FIELD_KEYS as readonly string[]).includes(column)) {
            throw new SettingsError(
              `field_options.${column} is not a choice field; one of: ${CHOICE_FIELD_KEYS.join(", ")}`
            );
          }
          if (!Array.isArray(menu) || !menu.length) {
            throw new SettingsError(`field_options.${column} must be a list of at least one model`);
          }
          const seen = new Set<string>();
          merged[column] = menu.flatMap((entry, i) => {
            if (!isObject(entry)) {
              throw new SettingsError(`field_options.${column}[${i}] must be {id, label}`);
            }
            const id = String(entry.id ?? "").trim();
            // Same shape check the meta route applies: a provider id, not prose.
            if (!/^[\w.-]+\/[\w.\-:]+$/.test(id)) {
              throw new SettingsError(`not an OpenRouter model id: ${id}`);
            }
            if (seen.has(id)) return [];
            seen.add(id);
            return [{ id, label: String(entry.label ?? id).trim() || id }];
          });
        }
        next.field_options = merged as DeploymentSettings["field_options"];
        break;
      }
      case "config_defaults": {
        if (!isObject(value)) throw new SettingsError("config_defaults must be an object");
        const merged: Record<string, unknown> = { ...next.config_defaults };
        for (const [column, setting] of Object.entries(value)) {
          if (!(SETTABLE_CONFIG_KEYS as readonly string[]).includes(column)) {
            throw new SettingsError(
              `config_defaults.${column} is not a settable column; one of: ${SETTABLE_CONFIG_KEYS.join(", ")}`
            );
          }
          if (setting === null) {
            throw new SettingsError(
              `config_defaults.${column} cannot be unset: every setting is required`
            );
          }
          merged[column] = validateConfigDefault(column as SettableConfigKey, setting);
        }
        next.config_defaults = merged as Pick<Config, SettableConfigKey>;
        break;
      }
      case "default_model": {
        if (typeof value !== "string" || !value.trim()) {
          throw new SettingsError("default_model must be a model id");
        }
        next.default_model = value.trim();
        break;
      }
      case "embedding_model": {
        if (typeof value !== "string" || !/^[\w.-]+\/[\w.\-:]+$/.test(value.trim())) {
          throw new SettingsError("embedding_model must be an OpenRouter model id");
        }
        next.embedding_model = value.trim();
        break;
      }
      case "card_presets_inr":
      case "card_presets_usd": {
        if (!Array.isArray(value) || !value.length || value.length > 6) {
          throw new SettingsError(`${key} must be a list of one to six amounts`);
        }
        const most = key === "card_presets_inr" ? 1_000_000 : 10_000;
        next[key as "card_presets_inr" | "card_presets_usd"] = value.map((n, i) =>
          requireInt(`${key}[${i}]`, n, 1, most)
        );
        break;
      }
      case "message_packs": {
        if (!Array.isArray(value) || !value.length || value.length > 6) {
          throw new SettingsError(`${key} must be a list of one to six packs`);
        }
        next.message_packs = value.map((pack, i) => {
          if (!isObject(pack))
            throw new SettingsError(`${key}[${i}] must be {messages, price_usd}`);
          return {
            messages: requireInt(`${key}[${i}].messages`, pack.messages, 1, 10_000_000),
            price_usd: requireInt(`${key}[${i}].price_usd`, pack.price_usd, 1, 10_000),
          };
        });
        break;
      }
      case "system_prompt": {
        if (typeof value !== "string") throw new SettingsError(`${key} must be a string`);
        next.system_prompt = value;
        break;
      }
      case "sandbox_instance": {
        if (!(SANDBOX_INSTANCES as readonly unknown[]).includes(value)) {
          throw new SettingsError(`${key} must be one of: ${SANDBOX_INSTANCES.join(", ")}`);
        }
        next.sandbox_instance = value as SandboxInstance;
        break;
      }
      default: {
        next[field.key] = requireInt(
          key,
          value,
          field.min ?? 1,
          field.max ?? Number.MAX_SAFE_INTEGER
        ) as never;
      }
    }
  }

  // A page default above its own ceiling is refused once both halves are set.
  for (const [page, max] of [
    ["message_page", "max_message_page"],
    ["agent_page", "max_agent_page"],
    ["session_page", "max_session_page"],
  ] as const) {
    const size = next[page];
    const ceiling = next[max];
    if (size !== undefined && ceiling !== undefined && size > ceiling) {
      throw new SettingsError(`${page} cannot exceed ${max}`);
    }
  }

  for (const cur of ["inr", "usd"] as const) {
    const [lo, hi, def] = [`card_min_${cur}`, `card_max_${cur}`, `card_default_${cur}`] as const;
    const min = next[lo];
    const max = next[hi];
    if (min !== undefined && max !== undefined && min > max) {
      throw new SettingsError(`${lo} cannot exceed ${hi}`);
    }
    const start = next[def];
    if (
      start !== undefined &&
      ((min !== undefined && start < min) || (max !== undefined && start > max))
    ) {
      throw new SettingsError(`${def} must be from ${lo} to ${hi}`);
    }
  }

  // Checked once the whole patch is in, so a catalogue and a lowered ceiling sent
  // together are held to the new ceiling.
  if (next.max_icon_bytes !== undefined) {
    for (const entry of next.mcp_catalog ?? []) {
      if (entry.icon) checkIconSize(entry.icon, next.max_icon_bytes, `mcp_catalog ${entry.id}`);
    }
  }
  return next;
}

/** One config column's starting value, checked the way the agent's own settings route checks it. */
function validateConfigDefault(column: SettableConfigKey, value: unknown): number | string {
  if (column === "temperature") {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0 || n > 2) {
      throw new SettingsError("config_defaults.temperature must be between 0 and 2");
    }
    return n;
  }
  if (column === "max_tokens") return requireInt(column, value, 0, 1_000_000);
  if (column === "context_messages") return requireInt(column, value, 0, 10_000);
  if (column === "reasoning_effort") {
    const effort = String(value);
    if (!["off", "low", "medium", "high"].includes(effort)) {
      throw new SettingsError("config_defaults.reasoning_effort must be off, low, medium or high");
    }
    return effort;
  }
  if (column.startsWith("cap_")) {
    // Stored as 0/1: SQLite has no boolean, and the column is an INTEGER.
    if (typeof value === "boolean") return value ? 1 : 0;
    return requireInt(column, value, 0, 1);
  }
  // The model columns. An id typed in is not checked against a catalogue —
  // same reasoning as `models`: the built-in choices are a starting point, not a limit.
  const id = String(value).trim();
  // The YouTube fallback is optional: blank means no fallback.
  if (!id && column !== "youtube_model") {
    throw new SettingsError(`config_defaults.${column} cannot be blank`);
  }
  return id;
}

/** The stored document; an unparseable row reads as empty so the refusal lists fields. */
export function parseStoredSettings(json: string): StoredSettings {
  if (!json) return {};
  try {
    const parsed = JSON.parse(json);
    return isObject(parsed) ? (parsed as StoredSettings) : {};
  } catch {
    return {};
  }
}

/**
 * Cache lifetime for the settings. Ten seconds keeps an RPC hop off every message, and
 * staleness only means briefly enforcing an old ceiling (no security gate depends on it).
 */
const SETTINGS_TTL = 10_000;

/**
 * Per-isolate cache. One deployment per isolate, so one slot; module scope survives
 * across requests in the same isolate, which is exactly the lifetime wanted here.
 */
let cached: { at: number; value: DeploymentSettings } | null = null;

/** The one directory object, by the name every other caller uses. */
function directoryStub(env: Env) {
  return env.AgentDirectory.get(env.AgentDirectory.idFromName("root"));
}

/**
 * The deployment settings, cached for `SETTINGS_TTL`. Throws `SettingsIncompleteError`
 * while incomplete (never cached); an unreachable directory serves the last good copy.
 */
export async function deploymentSettings(env: Env): Promise<DeploymentSettings> {
  const now = Date.now();
  if (cached && now - cached.at < SETTINGS_TTL) return cached.value;
  let stored: StoredSettings;
  try {
    stored = await directoryStub(env).storedSettings();
  } catch (err) {
    if (!cached) throw err;
    cached = { at: now, value: cached.value };
    return cached.value;
  }
  const value = completeSettings(stored);
  cached = { at: now, value };
  return value;
}

/** Drop the cache so the owner who just saved sees the new value. */
export function forgetCachedSettings(): void {
  cached = null;
}

const SVG_DATA_URL = "data:image/svg+xml;base64,";

/**
 * An MCP template icon as an SVG data URL (raw `<svg>` is encoded). Only SVG is
 * accepted; it is drawn with `<img>`, which runs no script.
 */
export function svgIcon(value: unknown, name: string): string {
  if (typeof value !== "string") throw new SettingsError(`${name} must be an SVG`);
  const raw = value.trim();
  let markup: string;
  if (raw.startsWith(SVG_DATA_URL)) {
    try {
      const binary = atob(raw.slice(SVG_DATA_URL.length));
      markup = new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)));
    } catch {
      throw new SettingsError(`${name} is not valid base64`);
    }
  } else {
    markup = raw;
  }
  if (!/<svg[\s>]/i.test(markup)) throw new SettingsError(`${name} must be an SVG`);
  const bytes = new TextEncoder().encode(markup);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return SVG_DATA_URL + btoa(binary);
}

/**
 * An MCP template's starting headers: up to eight plain header names, each with a string
 * value (a placeholder such as `Bearer API-KEY` for the user to replace).
 */
export function catalogHeaders(value: unknown, name: string): Record<string, string> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new SettingsError(`${name} must be an object of header names to values`);
  }
  const entries = Object.entries(value);
  if (entries.length > 8) throw new SettingsError(`${name} may name at most 8 headers`);
  const out: Record<string, string> = {};
  for (const [key, v] of entries) {
    if (!/^[A-Za-z0-9-]{1,64}$/.test(key) || typeof v !== "string") {
      throw new SettingsError(`${name} must map plain header names to strings`);
    }
    out[key] = v.slice(0, 500);
  }
  return out;
}

/** An MCP template's one-line description: plain text, at most 200 characters. */
export function catalogDescription(value: unknown, name: string): string {
  if (typeof value !== "string") throw new SettingsError(`${name} must be a string`);
  const text = value.trim();
  if (text.length > 200) throw new SettingsError(`${name} may be at most 200 characters`);
  return text;
}

/** A user guide slug (`/guide/<slug>`): lowercase letters, digits and dashes. */
export function guideSlug(value: unknown, name: string): string {
  const slug = typeof value === "string" ? value.trim() : "";
  if (!/^[a-z0-9-]{1,64}$/.test(slug)) {
    throw new SettingsError(`${name} must be a guide slug such as mcp-github`);
  }
  return slug;
}

/** Refuse an icon past the deployment's `max_icon_bytes`, counted as SVG bytes. */
export function checkIconSize(icon: string, max: number, name: string): void {
  const size = atob(icon.slice(SVG_DATA_URL.length)).length;
  if (size > max) throw new SettingsError(`${name} icon is ${size} bytes; the most is ${max}`);
}
