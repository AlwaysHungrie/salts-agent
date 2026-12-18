import { SELF, env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  SESSION_REGISTRY_MIGRATIONS,
  ZDR_REPLACEMENTS,
} from "../src/registry/session-registry-schema";
import { reportable } from "../src/session/format";
import { configModels, NotZdrError, refuseNonZdr } from "../src/zdr";
import { signedIn } from "./clerk";
import { ZDR_TEST_MODELS } from "./openrouter-mock";
import { SHIPPED } from "./shipped";

/**
 * Zero Data Retention only: every call asks OpenRouter for ZDR endpoints (see
 * cache.test.ts), so a model with none is refused wherever a model id is saved. The mock
 * serves OpenRouter's list with every shipped and test id on it, and not `vendor/no-zdr`.
 */

const BASE = "https://worker.test";
const OFF_LIST = "vendor/no-zdr";

const someone = () => `zdr-${crypto.randomUUID().slice(0, 8)}@x.com`;

function as(email: string, init: RequestInit = {}) {
  return {
    ...init,
    headers: { "content-type": "application/json", ...signedIn(email) },
  };
}

async function newAgent(email: string, meta?: unknown) {
  return await SELF.fetch(
    `${BASE}/api/agents`,
    as(email, {
      method: "POST",
      body: JSON.stringify({
        name: "ZDR Agent",
        allowed_emails: email,
        openrouter_api_key: "sk-fake-but-valid",
        ...(meta ? { meta } : {}),
      }),
    })
  );
}

async function agentFixture() {
  const email = someone();
  const { id } = (await (await newAgent(email)).json()) as { id: string };
  return { email, agentId: id };
}

const errorOf = async (res: Response) => ((await res.json()) as { error?: string }).error ?? "";

describe("the zero data retention check", () => {
  it("passes models on OpenRouter's list, a :variant as its base model", async () => {
    await expect(refuseNonZdr(["vendor/model", "vendor/model:free", ""])).resolves.toBeUndefined();
  });

  it("refuses a model with no zero data retention endpoint, by name", async () => {
    await expect(refuseNonZdr(["vendor/model", OFF_LIST])).rejects.toThrow(NotZdrError);
    await expect(refuseNonZdr([OFF_LIST])).rejects.toThrow(OFF_LIST);
  });

  it("reads every model column of a config, and nothing else", () => {
    expect(
      configModels({
        model: "a/b",
        image_model: "c/d",
        transcription_model: "e/f",
        voice_model: "g/h",
        youtube_model: "",
        system_prompt: "x/y",
      })
    ).toEqual(["a/b", "c/d", "e/f", "g/h", ""]);
  });
});

describe("saving a model", () => {
  it("refuses a chat model off the list in the agent's settings", async () => {
    const { email, agentId } = await agentFixture();
    const res = await SELF.fetch(
      `${BASE}/api/agents/${agentId}/config`,
      as(email, { method: "PATCH", body: JSON.stringify({ model: OFF_LIST }) })
    );
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toContain("zero data retention");
  });

  it("refuses a voice model off the list, and keeps one on it", async () => {
    const { email, agentId } = await agentFixture();
    const save = (voice_model: string) =>
      SELF.fetch(
        `${BASE}/api/agents/${agentId}/config`,
        as(email, { method: "PATCH", body: JSON.stringify({ voice_model }) })
      );
    expect((await save(OFF_LIST)).status).toBe(400);
    expect((await save("google/gemini-3.8-flash-tts")).status).toBe(200);
  });

  it("refuses an admin's model list naming a model off the list", async () => {
    const { email, agentId } = await agentFixture();
    const res = await SELF.fetch(
      `${BASE}/api/agents/${agentId}/meta`,
      as(email, {
        method: "PATCH",
        body: JSON.stringify({ models: [{ id: "vendor/model" }, { id: OFF_LIST }] }),
      })
    );
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toContain(OFF_LIST);
  });

  it("refuses a new agent whose meta names a model off the list", async () => {
    const res = await newAgent(someone(), { field_options: { voice_model: [OFF_LIST] } });
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toContain("zero data retention");
  });

  it("refuses deployment settings naming a model off the list", async () => {
    const res = await SELF.fetch(`${BASE}/api/admin/settings`, {
      method: "PATCH",
      headers: { "content-type": "application/json", "x-api-secret": env.API_SECRET as string },
      body: JSON.stringify({ embedding_model: OFF_LIST }),
    });
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toContain("zero data retention");
  });
});

describe("what ships", () => {
  it("names only models on the list", async () => {
    // The mock's list is built from the shipped settings, so this guards the mock as much
    // as the settings: a shipped id it lacks would make every save above meaningless.
    for (const id of [
      ...SHIPPED.models.map((m) => m.id),
      SHIPPED.default_model,
      SHIPPED.embedding_model,
    ]) {
      expect(ZDR_TEST_MODELS).toContain(id);
    }
  });

  it("moves each retired menu model to one its column still offers", () => {
    const menus = SHIPPED.field_options as Record<string, { id: string }[]>;
    for (const [column, from, to] of ZDR_REPLACEMENTS) {
      const offered = menus[column].map((o) => o.id);
      expect(offered, column).toContain(to);
      expect(offered, column).not.toContain(from);
    }
  });

  it("tells the chat to pick another model when OpenRouter finds no endpoint", () => {
    const raw =
      "No endpoints found matching your data policy (Zero data retention). Configure: https://openrouter.ai/settings/privacy";
    expect(reportable(new Error(raw), "s")).toBe(
      "This model has no zero data retention provider, so it cannot be used. Pick another model."
    );
  });
});

describe("an agent saved before the rule", () => {
  it("has its retired menu models moved to zero data retention ones", async () => {
    const { agentId } = await agentFixture();
    const reg = env.SessionRegistry.get(env.SessionRegistry.idFromName(agentId));
    const step = SESSION_REGISTRY_MIGRATIONS.find((m) => m.name === "zero data retention models")!;
    const row = await runInDurableObject(reg, (_i, ctx) => {
      const sql = ctx.storage.sql;
      sql.exec(
        `UPDATE config SET transcription_model = ?, voice_model = ?, youtube_model = ?, image_model = ?`,
        "google/gemini-2.5-flash-lite",
        "openai/gpt-audio",
        "",
        "google/gemini-2.5-flash-image"
      );
      step.up(sql);
      return sql
        .exec(`SELECT transcription_model, voice_model, youtube_model, image_model FROM config`)
        .one();
    });
    expect(row).toEqual({
      transcription_model: "google/gemini-3.5-flash-lite",
      voice_model: "google/gemini-3.8-flash-tts",
      // None chosen, and a model already on the list, are left as they were.
      youtube_model: "",
      image_model: "google/gemini-2.5-flash-image",
    });
  });
});
