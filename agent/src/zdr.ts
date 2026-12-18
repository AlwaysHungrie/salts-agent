import { CHOICE_FIELD_KEYS, type StoredSettings } from "./settings";
import type { Config, MetaSettings } from "./registry";
import { ApiError } from "./worker/http";

/**
 * OpenRouter's public list of Zero Data Retention endpoints. Every model call carries
 * `zdr: true` (see `NO_TRAIN`), so a model missing from this list cannot be served; it is
 * refused when saved rather than failing on the first message.
 */
export const ZDR_ENDPOINTS_URL = "https://openrouter.ai/api/v1/endpoints/zdr";

/** How long one isolate trusts its copy of the list. */
const ZDR_TTL_MS = 60 * 60 * 1000;

let cached: { at: number; ids: Set<string> } | undefined;

/** The model ids that have at least one Zero Data Retention endpoint. */
export async function zdrModels(): Promise<Set<string>> {
  if (cached && Date.now() - cached.at < ZDR_TTL_MS) return cached.ids;
  const res = await fetch(ZDR_ENDPOINTS_URL);
  if (!res.ok) throw new ZdrUnavailableError(`OpenRouter answered ${res.status}`);
  const body = (await res.json()) as { data?: { model_id?: unknown }[] };
  const ids = new Set(
    (body.data ?? []).map((e) => String(e.model_id ?? "")).filter((id) => id !== "")
  );
  if (ids.size === 0) throw new ZdrUnavailableError("OpenRouter listed no endpoints");
  cached = { at: Date.now(), ids };
  return ids;
}

/** Test hook: drop the isolate's copy so the next check fetches again. */
export function forgetZdrModels(): void {
  cached = undefined;
}

/** The list could not be read, so nothing naming a model can be saved just now. */
export class ZdrUnavailableError extends Error {
  constructor(why: string) {
    super(
      `Could not check the model against OpenRouter's zero data retention list (${why}). Try again.`
    );
  }
}

/** A model that no Zero Data Retention endpoint serves. */
export class NotZdrError extends Error {
  constructor(readonly model: string) {
    super(
      `${model} has no zero data retention provider on OpenRouter, so it cannot be used. Pick a model listed at https://openrouter.ai/docs/guides/features/zdr.`
    );
  }
}

/**
 * Refuse the first id no Zero Data Retention endpoint serves. A `:variant` suffix
 * (`:free`, `:nitro`) is checked as its base model. Nothing is fetched for no ids.
 */
export async function refuseNonZdr(ids: Iterable<string>): Promise<void> {
  const wanted = [...new Set([...ids].map((id) => id.trim()).filter((id) => id !== ""))];
  if (wanted.length === 0) return;
  const allowed = await zdrModels();
  for (const id of wanted) {
    if (!allowed.has(id.split(":")[0])) throw new NotZdrError(id);
  }
}

/** `refuseNonZdr` for a route: a 400 for a model it refuses, a 503 when the list is unreadable. */
export async function requireZdr(ids: Iterable<string>): Promise<void> {
  try {
    await refuseNonZdr(ids);
  } catch (err) {
    if (err instanceof NotZdrError) throw new ApiError(400, err.message);
    if (err instanceof ZdrUnavailableError) throw new ApiError(503, err.message);
    throw err;
  }
}

const CHOICE_KEYS: readonly string[] = CHOICE_FIELD_KEYS;

/** The model ids a config patch names: the chat model and every model menu column. */
export function configModels(patch: Partial<Config>): string[] {
  const ids: string[] = [];
  if (typeof patch.model === "string") ids.push(patch.model);
  for (const key of CHOICE_KEYS) {
    const value = patch[key as keyof Config];
    if (typeof value === "string") ids.push(value);
  }
  return ids;
}

/** The model ids a meta document names: its list, its menus, its defaults and fields. */
export function metaModels(meta: MetaSettings): string[] {
  const ids = meta.models.map((m) => m.id);
  for (const menu of Object.values(meta.field_options)) ids.push(...menu);
  ids.push(...configModels(meta.defaults as Partial<Config>));
  for (const entry of Object.values(meta.capabilities)) {
    ids.push(...configModels((entry.fields ?? {}) as Partial<Config>));
  }
  return ids;
}

/** The model ids a deployment settings document names. */
export function settingsModels(settings: StoredSettings): string[] {
  const ids = (settings.models ?? []).map((m) => m.id);
  if (settings.default_model) ids.push(settings.default_model);
  if (settings.embedding_model) ids.push(settings.embedding_model);
  for (const menu of Object.values(settings.field_options ?? {})) {
    ids.push(...menu.map((o) => o.id));
  }
  if (settings.config_defaults) ids.push(...configModels(settings.config_defaults));
  return ids;
}
