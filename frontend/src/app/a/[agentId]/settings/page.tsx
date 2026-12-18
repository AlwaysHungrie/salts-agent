"use client";

import { use, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ArrowLeft, Check, ExternalLink } from "lucide-react";
import {
  CapabilitySection,
  ChipList,
  SaveButton,
} from "@/components/CapabilitySection";
import type {
  AgentRow,
  Capability,
  Config,
  ModelOption,
  ReasoningEffort,
  SpendState,
} from "@/lib/agent";
import { formatUsdShort } from "@/lib/format";
import { useIdentity } from "@/lib/identity";
import { ApiKeys } from "@/components/ApiKeys";
import { WalletKeyPicker } from "@/components/wallet/WalletKeyPicker";
import { MetaSettingsDialog } from "@/components/MetaSettings";
import { PhoneNumbersPanel } from "@/components/phone-numbers/PhoneNumbersPanel";
import {
  type BusinessNumber,
  BusinessNumberPicker,
} from "@/components/phone-numbers/BusinessNumberPicker";
import { WhatsAppConnect } from "@/components/phone-numbers/WhatsAppConnect";
import { MessageBalance } from "@/components/phone-numbers/MessageBalance";
import { cached, keys, remember, revise } from "@/lib/cache";
import { guideHref } from "@/lib/guide-link";

const REASONING: { id: ReasoningEffort; label: string; hint: string }[] = [
  { id: "off", label: "Off", hint: "Answers right away. Cheapest." },
  { id: "low", label: "Low", hint: "Thinks briefly before answering." },
  { id: "medium", label: "Medium", hint: "Good for multi-step questions." },
  { id: "high", label: "High", hint: "Thinks hardest. Slowest and priciest." },
];

/**
 * How much of a ceiling is left, as a whole number from 0 to 100.
 *
 * Whole numbers because a percentage with decimals in it invites reading it as an
 * exact figure; the dollars underneath are the exact figure. Rounded down, so a
 * nearly-spent agent never reads as having 1% left when it has 0.4%.
 */
/** Every IANA time zone the browser knows, for the Time zone picker. */
const TIME_ZONES: string[] =
  typeof Intl.supportedValuesOf === "function"
    ? Intl.supportedValuesOf("timeZone")
    : [];

function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone ?? "";
  } catch {
    return "";
  }
}

function remainingPercent(usd: number, limit: number): number {
  if (limit <= 0) return 100;
  const left = Math.max(0, limit - usd);
  return Math.max(0, Math.min(100, Math.floor((left / limit) * 100)));
}

/** One period's spend against its ceiling: what is left, and a bar of what is used. */
function SpendMeter({
  usd,
  limit,
  period,
}: {
  usd: number;
  limit: number;
  /** "this month" or "today", for when no limit is set. */
  period: string;
}) {
  return (
    <div className="bg-canvas-soft rounded-2xl px-5 py-4">
      <div className="tnum text-xl font-[650] leading-[1.3]">
        {limit > 0 ? (
          <>
            {remainingPercent(usd, limit)}% remaining{" "}
            <span className="text-muted text-xs font-light">
              {formatUsdShort(usd)} of {formatUsdShort(limit)} spent
            </span>
          </>
        ) : (
          <>
            {formatUsdShort(usd)}{" "}
            <span className="text-muted text-sm font-light">
              spent {period} (limit not set)
            </span>
          </>
        )}
      </div>
      {limit > 0 && (
        <>
          {/* The bar is the same number again, for the glance that does
              not stop to read it. */}
          <div className="bg-canvas mt-3 h-1.5 overflow-hidden rounded-full">
            <div
              className="bg-ink h-full rounded-full"
              style={{ width: `${100 - remainingPercent(usd, limit)}%` }}
            />
          </div>
        </>
      )}
    </div>
  );
}

function Row({
  title,
  hint,
  children,
}: {
  title: string;
  hint: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section className="border-hairline-soft border-t py-7">
      <h2 className="text-base font-semibold leading-[1.38]">{title}</h2>
      <p className="text-muted mt-1 text-sm font-light leading-[1.43]">
        {hint}
      </p>
      <div className="mt-4">{children}</div>
    </section>
  );
}

function Segmented<T extends string>({
  options,
  value,
  onChange,
}: {
  options: { id: T; label: string }[];
  value: T;
  onChange: (v: T) => void;
}) {
  return (
    <div className="bg-field inline-flex rounded-full p-1">
      {options.map((o) => (
        <button
          key={o.id}
          onClick={() => onChange(o.id)}
          className={`rounded-full px-4 py-1.5 text-sm font-semibold transition ${
            value === o.id
              ? "bg-canvas text-ink shadow-sm"
              : "text-muted hover:text-ink"
          }`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

function Slider({
  value,
  min,
  max,
  step,
  format,
  onChange,
}: {
  value: number;
  min: number;
  max: number;
  step: number;
  format: (v: number) => string;
  onChange: (v: number) => void;
}) {
  return (
    <div className="flex items-center gap-4">
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="accent-ink h-1 flex-1 cursor-pointer"
      />
      <span className="tnum text-muted w-24 shrink-0 text-right text-sm">
        {format(value)}
      </span>
    </div>
  );
}

/** What `/api/agents/:id/config` answers with. */
type ConfigPayload = {
  agent: AgentRow;
  config: Config;
  models: ModelOption[];
  capabilities: Capability[];
  locked?: string[];
  /** The admin's default OpenRouter key, which may be picked again; blank when none. */
  default_key_id?: string;
  /** The WhatsApp for Business number the agent answers on; null when none. */
  business_number?: BusinessNumber;
  spend?: SpendState;
  member_limit?: number;
  error?: string;
};

export default function Settings({
  params,
}: {
  params: Promise<{ agentId: string }>;
}) {
  const { agentId } = use(params);
  /** The signed-in address. It is on the list whatever the box says, so it is shown apart from it. */
  const { email: ownEmail } = useIdentity();
  // Drawn from the last read of this agent at once; the read below refreshes it.
  const held = cached<ConfigPayload>(keys.config(agentId));
  const [agent, setAgent] = useState<AgentRow | null>(held?.agent ?? null);
  const [name, setName] = useState(held?.agent?.name ?? "");
  /** The stored access list, one address per line, the signed-in address included. */
  const [emails, setEmails] = useState(held?.agent?.allowed_emails ?? "");
  const [models, setModels] = useState<ModelOption[]>(held?.models ?? []);
  const [config, setConfig] = useState<Config | null>(held?.config ?? null);
  /**
   * Settings this agent may not change for itself: config columns and capability
   * ids, locked in the meta dialog on the home page. A locked setting is not drawn
   * here at all — the Worker drops it from a PATCH, so an editor for it would be an
   * edit that silently does nothing.
   */
  const [locked, setLocked] = useState<Set<string>>(
    () => new Set(held?.locked ?? []),
  );
  /**
   * What the agent has spent this month, and the ceiling its administrator set.
   * Shown, never edited: this page is the agent's user's, and the ceiling is the
   * one thing on it that belongs to whoever provides the agent.
   */
  const [spend, setSpend] = useState<SpendState | null>(held?.spend ?? null);
  /** The key whoever provides the agent gave it, offered beside the caller's own. */
  const [defaultKeyId, setDefaultKeyId] = useState(held?.default_key_id ?? "");
  /**
   * How many addresses this agent's access list may hold, or 0 for no ceiling.
   * Set by whoever administers the agent; shown here so a list that is about to be
   * refused says so before it is saved rather than after.
   */
  const [memberLimit, setMemberLimit] = useState(held?.member_limit ?? 0);
  /** Whether the Business Phone Numbers sidebar is open. */
  const [numbersOpen, setNumbersOpen] = useState(false);
  const [businessNumber, setBusinessNumber] = useState<BusinessNumber>(
    held?.business_number ?? null,
  );
  /** Connecting the bot is setup rather than a tool, so it is shown here, first. */
  const [telegram, setTelegram] = useState<Capability | null>(
    held?.capabilities.find((c) => c.id === "telegram") ?? null,
  );
  /** Same reasoning as Telegram: connecting a number is setup, not a tool. */
  const [whatsapp, setWhatsapp] = useState<Capability | null>(
    held?.capabilities.find((c) => c.id === "whatsapp") ?? null,
  );
  const [whatsappBusiness, setWhatsappBusiness] = useState<Capability | null>(
    held?.capabilities.find((c) => c.id === "whatsapp_business") ?? null,
  );
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const debounce = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** A debounced patch not sent yet: shown as unsaved, and sent if the page is left. */
  const pending = useRef<Partial<Config> | null>(null);
  /** Saves sent so far, so an answer to an older one is not applied over a newer. */
  const sent = useRef(0);
  const [unsaved, setUnsaved] = useState(false);
  const nameBox = useRef<HTMLInputElement>(null);
  /** Whether this visit already filled in an unset time zone from the browser. */
  const zoneFilled = useRef(false);
  const [metaOpen, setMetaOpen] = useState(false);
  /** Bumped when the meta dialog closes: what it saved (models, locks) is read back. */
  const [reloads, setReloads] = useState(0);
  const isAdmin = !!ownEmail && agent?.admin_email === ownEmail.toLowerCase();

  useEffect(() => {
    void (async () => {
      const res = await fetch(
        `/api/agents/${encodeURIComponent(agentId)}/config`,
      );
      const payload = (await res
        .json()
        .catch(() => null)) as ConfigPayload | null;
      if (!res.ok || !payload) {
        setError(
          payload?.error ??
            "Couldn't load your settings. Refresh the page to try again.",
        );
        return;
      }
      remember(keys.config(agentId), payload);
      setModels(payload.models);
      // What was drawn from the cache is replaced only where it has not been edited
      // since: a late read must not undo a change already made on this page.
      setConfig((current) =>
        reloads > 0 || current === (held?.config ?? null)
          ? payload.config
          : current,
      );
      setLocked(new Set(payload.locked ?? []));
      setDefaultKeyId(payload.default_key_id ?? "");
      setBusinessNumber(payload.business_number ?? null);
      setSpend(payload.spend ?? null);
      setMemberLimit(payload.member_limit ?? 0);
      setAgent(payload.agent ?? null);
      setName((current) =>
        current === (held?.agent?.name ?? "")
          ? (payload.agent?.name ?? "")
          : current,
      );
      setEmails((current) =>
        current === (held?.agent?.allowed_emails ?? "")
          ? (payload.agent?.allowed_emails ?? "")
          : current,
      );
      setTelegram(
        payload.capabilities.find((c) => c.id === "telegram") ?? null,
      );
      setWhatsapp(
        payload.capabilities.find((c) => c.id === "whatsapp") ?? null,
      );
      setWhatsappBusiness(
        payload.capabilities.find((c) => c.id === "whatsapp_business") ?? null,
      );
      // An agent with no time zone yet takes this browser's, once: every message is
      // stamped with the date, and UTC gives the wrong day to anyone far from it.
      if (payload.config.time_zone === "" && !zoneFilled.current) {
        zoneFilled.current = true;
        const zone = browserTimeZone();
        if (zone && zone !== "UTC") {
          setConfig((c) => (c ? { ...c, time_zone: zone } : c));
          void fetch(`/api/agents/${encodeURIComponent(agentId)}/config`, {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ time_zone: zone }),
          });
        }
      }
    })();
    // Only the first render's cache matters here; later ones are this page's own.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentId, reloads]);

  // What is saved here is what the other pages of this agent open with next.
  useEffect(() => {
    if (!agent || !config) return;
    revise<ConfigPayload>(keys.config(agentId), (payload) => ({
      ...payload,
      agent,
      config,
    }));
  }, [agentId, agent, config]);

  /** The agent's name. It is the agent itself, not one of its settings. */
  const rename = async (next: string) => {
    const cleaned = next.trim();
    if (!cleaned || cleaned === agent?.name) {
      setName(agent?.name ?? "");
      return;
    }
    setSaving(true);
    const res = await fetch(`/api/agents/${encodeURIComponent(agentId)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: cleaned }),
    });
    setSaving(false);
    if (!res.ok) {
      setError("Couldn't rename this agent.");
      setName(agent?.name ?? "");
      return;
    }
    setAgent((a) => (a ? { ...a, name: cleaned } : a));
    setError(null);
  };

  /**
   * Who may open this agent. Your own address is added back by the Worker whatever
   * is sent: an agent you edited yourself out of would be one you could not edit
   * back, and an empty list would strand it for everyone.
   */
  const saveEmails = async (next: string) => {
    setSaving(true);
    const res = await fetch(`/api/agents/${encodeURIComponent(agentId)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ allowed_emails: next }),
    });
    setSaving(false);
    const payload = (await res.json().catch(() => null)) as
      | (AgentRow & { error?: string })
      | null;
    if (!res.ok || !payload?.id) {
      setError(payload?.error ?? "Couldn't save who can open this agent.");
      setEmails(agent?.allowed_emails ?? "");
      return;
    }
    setAgent(payload);
    // Take the stored list back: it is lowercased, de-duplicated and shorn of
    // anything that was not an address, so the chips show what is actually saved.
    setEmails(payload.allowed_emails);
    setError(null);
  };

  const save = async (patch: Partial<Config>) => {
    // Saves can overlap; only the latest one may speak for the page.
    const seq = ++sent.current;
    setSaving(true);
    const res = await fetch(
      `/api/agents/${encodeURIComponent(agentId)}/config`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(patch),
      },
    );
    if (seq === sent.current) setSaving(false);
    const payload = (await res.json().catch(() => null)) as {
      config: Config;
      /** The WhatsApp account subscription the Worker makes on every save. */
      whatsapp?: { ok: boolean; error?: string };
      error?: string;
    } | null;
    if (!res.ok || !payload) {
      setError(
        payload?.error ??
          "Couldn't save. The agent isn't responding. Change the setting again to retry.",
      );
      return;
    }
    // Take the server's row back: it clamps values the UI could send out of range.
    // But not over what is still being typed: that row is as of when this save left,
    // so keystrokes since — and any later save's answer — stay on top of it.
    if (seq === sent.current)
      setConfig({ ...payload.config, ...pending.current });
    // The settings saved either way, but without the subscription no message is ever
    // delivered — so a refusal is said here rather than discovered as silence.
    if (payload.whatsapp && !payload.whatsapp.ok) {
      setError(
        `Saved, but WhatsApp would not subscribe this account: ${
          payload.whatsapp.error ?? "Meta refused the request."
        } Check the business account ID and the access token.`,
      );
      return;
    }
    setError(null);
  };

  /**
   * The list as the editor shows it: everyone but you. Your own address is a fixed
   * chip instead, so it cannot be deleted by accident — the Worker puts it back
   * whatever is sent, and a list you had edited yourself out of would be one you
   * could not edit back.
   */
  const others = emails
    .split("\n")
    .map((e) => e.trim())
    .filter((e) => e !== "" && e.toLowerCase() !== ownEmail)
    .join("\n");

  /** Everyone on the list, your own address included — what the ceiling counts. */
  const memberCount = emails
    .split("\n")
    .map((e) => e.trim())
    .filter(Boolean).length;

  const set = (patch: Partial<Config>, wait = 0) => {
    setConfig((c) => (c ? { ...c, ...patch } : c));
    if (debounce.current) clearTimeout(debounce.current);
    // A patch still waiting is folded into this one rather than dropped.
    const merged = { ...pending.current, ...patch };
    if (wait === 0) {
      pending.current = null;
      setUnsaved(false);
      void save(merged);
      return;
    }
    pending.current = merged;
    setUnsaved(true);
    debounce.current = setTimeout(flush, wait);
  };

  /** Send a debounced patch now: when its field is left, or the page is. */
  const flush = () => {
    if (debounce.current) clearTimeout(debounce.current);
    const patch = pending.current;
    if (!patch) return;
    pending.current = null;
    setUnsaved(false);
    void save(patch);
  };

  // Leaving the page mid-debounce still saves what was typed.
  useEffect(
    () => () => {
      const patch = pending.current;
      if (!patch) return;
      void fetch(`/api/agents/${encodeURIComponent(agentId)}/config`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(patch),
        keepalive: true,
      });
    },
    [agentId],
  );

  return (
    <div className="bg-canvas text-ink min-h-screen">
      <div className="mx-auto w-full max-w-2xl px-5 py-10 md:px-8 md:py-14">
        <Link
          href={`/a/${encodeURIComponent(agentId)}`}
          className="text-muted hover:text-ink mb-10 inline-flex items-center gap-2 text-sm transition"
        >
          <ArrowLeft size={16} strokeWidth={1.75} />
          Sessions
        </Link>

        {/* Stuck to the top, so the save status is in view however far down the
            edit is. */}
        <div className="bg-canvas sticky top-0 z-20 -mx-5 flex items-baseline justify-between gap-4 px-5 py-3 md:-mx-8 md:px-8">
          <h1 className="text-[32px] font-[650] leading-[1.2]">Settings.</h1>
          <span className="text-faint text-xs leading-[1.33]">
            {saving ? "Saving…" : unsaved ? "Unsaved changes" : "Saved"}
          </span>
        </div>
        <p className="text-muted mt-1 text-sm font-light leading-[1.43]">
          Configure how this agent replies to messages. To manage its
          capabilities and give it additional tools, go to{" "}
          <Link
            href={`/a/${encodeURIComponent(agentId)}/capabilities`}
            className="text-ink underline"
          >
            Capabilities
          </Link>
          .
        </p>

        {error && (
          <div className="bg-canvas-soft border-hairline-soft mt-8 rounded-2xl border px-5 py-4 text-sm leading-[1.43]">
            {error}
          </div>
        )}

        {!config && !error && (
          <p className="text-muted py-16 text-sm leading-[1.43]">
            Loading settings…
          </p>
        )}

        {config && (
          <div className="mt-8">
            {/* Only a fleet agent on the fleet's default key: the limit guards the
                admin's money, so it lifts (and the Worker stops enforcing it) once
                the user switches to a key of their own. */}
            {spend &&
              agent?.fleet_id &&
              !!defaultKeyId &&
              config.openrouter_key_id === defaultKeyId && (
              <>
                <Row
                  title={
                    spend.limit > 0 ? "Monthly spend limit" : "This month's usage"
                  }
                  hint="Set by agent admin. Resets every calendar month."
                >
                  <SpendMeter usd={spend.usd} limit={spend.limit} period="this month" />
                </Row>
                {/* Only once the admin sets one: a second "usage" box would say little. */}
                {spend.day_limit > 0 && (
                  <Row
                    title="Daily spend limit"
                    hint="Set by agent admin. Resets every day at midnight UTC."
                  >
                    <SpendMeter usd={spend.day_usd} limit={spend.day_limit} period="today" />
                  </Row>
                )}
              </>
            )}

            {whatsappBusiness && !locked.has("whatsapp_business") && (
              <CapabilitySection
                capability={whatsappBusiness}
                agentId={agentId}
                config={config}
                set={set}
                tint="#128C7E"
                badge="Paid"
              >
                <button
                  onClick={() => setNumbersOpen(true)}
                  className="bg-canvas border-hairline hover:bg-canvas-soft mb-4 inline-flex items-center gap-1.5 rounded-full border px-4 py-2 text-xs font-semibold leading-[1.33] transition"
                >
                  Manage business phone numbers
                </button>
                <div className="mb-3">
                  <p className="mb-2 text-sm font-semibold leading-[1.43]">
                    Number
                  </p>
                  <BusinessNumberPicker
                    agentId={agentId}
                    value={businessNumber}
                    onChange={setBusinessNumber}
                  />
                </div>
                <WhatsAppConnect agentId={agentId} number={businessNumber} />
                <MessageBalance />
                {numbersOpen && (
                  <PhoneNumbersPanel onClose={() => setNumbersOpen(false)} />
                )}
              </CapabilitySection>
            )}

            {telegram && !locked.has("telegram") && (
              <CapabilitySection
                capability={telegram}
                agentId={agentId}
                config={config}
                set={set}
                tint="#229ED9"
              >
                {/* Read from Telegram when the token is saved, so it is never typed. */}
                {config.telegram_bot_username && (
                  <a
                    href={`https://t.me/${encodeURIComponent(config.telegram_bot_username)}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="bg-canvas border-hairline hover:bg-canvas-soft inline-flex items-center gap-1.5 rounded-full border px-4 py-2 text-xs font-semibold leading-[1.33] transition"
                  >
                    Open @{config.telegram_bot_username} in Telegram
                    <ExternalLink className="h-3.5 w-3.5" aria-hidden />
                  </a>
                )}
              </CapabilitySection>
            )}

            {whatsapp && !locked.has("whatsapp") && (
              <CapabilitySection
                capability={whatsapp}
                agentId={agentId}
                config={config}
                set={set}
                tint="#25D366"
              />
            )}

            {!locked.has("model") && (
              <Row title="Model" hint="Choose which model answers you.">
                <div className="space-y-2">
                  {models.map((m) => (
                    <button
                      key={m.id}
                      onClick={() => set({ model: m.id })}
                      className={`flex w-full items-center gap-3 rounded-2xl px-5 py-4 text-left transition ${
                        config.model === m.id
                          ? "bg-canvas-soft"
                          : "hover:bg-canvas-soft/60"
                      }`}
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-base font-semibold leading-[1.38]">
                          {m.label}
                        </span>
                        <span className="text-faint block truncate text-xs leading-[1.33]">
                          {m.id}
                          {!m.vision ? " · (no image)" : ""}
                        </span>
                      </span>
                      {config.model === m.id && (
                        <Check size={18} strokeWidth={2} className="shrink-0" />
                      )}
                    </button>
                  ))}
                </div>
              </Row>
            )}

            {!locked.has("system_prompt") && (
              <Row
                title="Custom instructions"
                hint="Tell the agent how to reply, every time."
              >
                <textarea
                  value={config.system_prompt}
                  onChange={(e) => set({ system_prompt: e.target.value }, 600)}
                  onBlur={flush}
                  rows={4}
                  maxLength={4000}
                  placeholder="Answer in short paragraphs. Show code before explaining it."
                  className="bg-field placeholder:text-faint w-full resize-y rounded-2xl px-5 py-4 text-sm leading-[1.43] outline-none"
                />
                <p className="text-faint mt-2 text-xs leading-[1.33]">
                  {config.system_prompt.length} / 4000 &middot; The agent is
                  always told its name first, whatever this says.
                </p>
              </Row>
            )}

            <Row
              title="Time zone"
              hint="Your agent uses it for today's date and the time, on every channel."
            >
              <select
                value={config.time_zone ?? ""}
                onChange={(e) => set({ time_zone: e.target.value })}
                className="bg-field w-full rounded-2xl px-5 py-3 text-sm leading-[1.43] outline-none"
              >
                <option value="">UTC</option>
                {TIME_ZONES.map((z) => (
                  <option key={z} value={z}>
                    {z}
                  </option>
                ))}
              </select>
            </Row>

            {!locked.has("reasoning_effort") && (
              <Row
                title="Extended reasoning"
                hint="Choose how long the agent thinks before it answers."
              >
                <Segmented
                  options={REASONING.map((r) => ({ id: r.id, label: r.label }))}
                  value={config.reasoning_effort}
                  onChange={(v) => set({ reasoning_effort: v })}
                />
                <p className="text-faint mt-3 text-xs leading-[1.33]">
                  {
                    REASONING.find((r) => r.id === config.reasoning_effort)
                      ?.hint
                  }
                </p>
              </Row>
            )}

            {!locked.has("temperature") && (
              <Row
                title="Creativity"
                hint="Low keeps answers literal. High makes them varied."
              >
                <Slider
                  value={config.temperature}
                  min={0}
                  max={2}
                  step={0.1}
                  format={(v) => v.toFixed(1)}
                  onChange={(v) => set({ temperature: v })}
                />
              </Row>
            )}

            {!locked.has("max_tokens") && (
              <Row
                title="Reply length cap"
                hint="Set how long a single reply can run."
              >
                <Slider
                  value={config.max_tokens}
                  min={0}
                  max={8000}
                  step={250}
                  format={(v) => (v === 0 ? "No cap" : `${v} tokens`)}
                  onChange={(v) => set({ max_tokens: v })}
                />
              </Row>
            )}

            {!locked.has("context_messages") && (
              <Row
                title="Context window"
                hint="Choose how much of the chat the agent sees each turn."
              >
                <Slider
                  value={config.context_messages}
                  min={0}
                  max={100}
                  step={2}
                  format={(v) => (v === 0 ? "Full history" : `Last ${v}`)}
                  onChange={(v) => set({ context_messages: v })}
                />
              </Row>
            )}

            {!locked.has("openrouter_api_key") && (
              <Row
                title="Key"
                hint="Your agent needs a key to reply."
              >
                <WalletKeyPicker
                  value={config.openrouter_key_id}
                  hasKey={!!config.openrouter_api_key}
                  defaultKeyId={defaultKeyId}
                  onChange={(id) => set({ openrouter_key_id: id })}
                />
                {!config.openrouter_api_key && (
                  <p className="text-faint mt-2 text-xs leading-[1.33]">
                    Pick a key from your Tokens Wallet.
                  </p>
                )}
              </Row>
            )}

            <Row title="Name" hint="What this agent is called, everywhere">
              <div className="flex gap-2">
              <input
                ref={nameBox}
                value={name}
                onChange={(e) => setName(e.target.value)}
                onBlur={() => void rename(name)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") e.currentTarget.blur();
                  if (e.key === "Escape") {
                    setName(agent?.name ?? "");
                    e.currentTarget.blur();
                  }
                }}
                maxLength={60}
                placeholder="New agent"
                className="bg-field placeholder:text-faint min-w-0 flex-1 rounded-2xl px-5 py-4 text-sm leading-[1.43] outline-none"
              />
              {name.trim() !== (agent?.name ?? "") && (
                <SaveButton onSave={() => nameBox.current?.blur()} />
              )}
              </div>
            </Row>

            <Row
              title="Manage access"
              hint="People here can manage this agent, chat with it and read every conversation in it. Only add people you trust."
            >
              <ChipList
                value={others}
                onChange={(v) => void saveEmails(v)}
                placeholder="teammate@example.com"
                locked={ownEmail ? [ownEmail] : []}
              />
              {/* Only when there is one. A ceiling of "none" is not a fact worth a
                  line of its own, and every agent outside a fleet has none. */}
              {memberLimit > 0 && (
                <p className="text-faint tnum mt-2 text-xs leading-[1.33]">
                  {memberLimit - memberCount} member
                  {memberLimit === 1 ? "" : "s"} remaining (set by agent admin)
                </p>
              )}
            </Row>

            <Row
              title="API key"
              hint={
                <>
                  Use this to reach your agent from your own code. Try it in
                  the{" "}
                  <a
                    href={guideHref("api-playground")}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-ink underline underline-offset-2"
                  >
                    API playground
                  </a>
                  .
                </>
              }
            >
              <ApiKeys agentId={agentId} roles={["user"]} />
            </Row>

            {/* The agent's administrator also sees the admin dialog the home page opens
                for fleet agents; nobody else could save it. */}
            {isAdmin && agent && (
              <section className="border-hairline-soft flex items-center justify-between gap-4 border-t py-5">
                <div className="min-w-0">
                  <h2 className="text-base font-semibold leading-[1.38]">
                    Admin settings
                  </h2>
                  <p className="text-muted text-xs font-light leading-[1.33]">
                    Defaults, locks and limits.
                  </p>
                </div>
                <button
                  onClick={() => setMetaOpen(true)}
                  className="border-hairline text-ink hover:bg-canvas-soft h-9 shrink-0 rounded-full border px-4 text-sm font-semibold transition"
                >
                  Open
                </button>
              </section>
            )}
          </div>
        )}
      </div>
      {metaOpen && agent && (
        <MetaSettingsDialog
          agent={agent}
          onClose={() => {
            setMetaOpen(false);
            setReloads((n) => n + 1);
          }}
        />
      )}
    </div>
  );
}
