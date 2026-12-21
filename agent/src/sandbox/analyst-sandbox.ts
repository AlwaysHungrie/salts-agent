import {
  DirectoryBackup,
  type DirectoryBackupGatewayBinding,
  type DirectoryBackupRecord,
  Files,
} from "@cloudflare/sandbox";
import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env";
import { deploymentSettings } from "../settings";
import { directory, registry } from "../worker/stores";
import { type SandboxContainer, SandboxLifecycle, logStep } from "./lifecycle";
import { ProjectService, type RunStaging, type SheetUpdate, type UpdateOutcome } from "./projects";
import { createSpreadsheet, pushOutputs, readTab, trashSpreadsheet } from "./sheet-writer";

/**
 * One agent's Analyst Sandbox, by agent id: a Linux container with Python, started when
 * the agent needs it and stopped after `sandbox_idle_seconds` of quiet. `/workspace`
 * lives in R2 (`SANDBOX_WORKSPACES`) between runs. Awake time is charged to the agent's
 * owner account, one monthly pool for all its agents (`sandbox_quota_minutes`).
 *
 * Where no container is bound (the test pool), it reports itself asleep and refuses to run.
 */
export class AnalystSandbox extends DurableObject<Env> {
  private readonly life: SandboxLifecycle<DirectoryBackupRecord>;
  private readonly projects: ProjectService<DirectoryBackupRecord>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const container = ctx.container;
    const gateway = (
      ctx as unknown as { exports?: { DirectoryBackupGateway?: DirectoryBackupGatewayBinding } }
    ).exports?.DirectoryBackupGateway;
    const backups =
      container && gateway
        ? new DirectoryBackup(container, gateway, {
            binding: "SANDBOX_WORKSPACES",
            prefix: "workspaces/",
          })
        : undefined;
    const kv = ctx.storage.kv;
    this.life = new SandboxLifecycle<DirectoryBackupRecord>({
      container: container as SandboxContainer | undefined,
      image: container?.images.sandbox,
      files: container ? new Files(container) : undefined,
      backups: backups && {
        backup: (dir) => backups.backup({ dir }),
        restore: (record) => backups.restore(record),
        delete: (record) => backups.delete(record),
      },
      kv: {
        get: <T>(key: string) => kv.get<T>(key),
        put: (key, value) => kv.put(key, value),
        delete: (key) => void kv.delete(key),
      },
      setAlarm: (at) => ctx.storage.setAlarm(at),
      usage: {
        used: (owner) => directory(env).sandboxUsedMs(owner),
        add: (owner, ms) => directory(env).addSandboxUsage(owner, ms),
      },
      limits: async () => {
        const s = await deploymentSettings(env);
        return {
          quotaMs: s.sandbox_quota_minutes * 60_000,
          idleMs: s.sandbox_idle_seconds * 1000,
          runMs: s.sandbox_run_seconds * 1000,
          instance: s.sandbox_instance,
        };
      },
      now: () => Date.now(),
    });
    this.projects = new ProjectService<DirectoryBackupRecord>({
      life: this.life,
      kv: {
        get: <T>(key: string) => kv.get<T>(key),
        put: (key, value) => kv.put(key, value),
        list: <T>(prefix: string) => [...kv.list<T>({ prefix })].map(([, value]) => value),
        delete: (key) => void kv.delete(key),
      },
      sheets: {
        create: createSpreadsheet,
        push: pushOutputs,
        read: readTab,
        trash: trashSpreadsheet,
      },
      staging: this.staging(),
      updates: {
        send: async (update) => {
          await env.SHEET_UPDATES.send({ agent: this.agentId(), ...update });
        },
      },
      newId: () => crypto.randomUUID(),
      limits: async () => {
        const s = await deploymentSettings(env);
        return {
          maxProjects: s.sandbox_max_projects,
          maxOutputCells: s.sandbox_max_output_cells,
          pageRows: s.sandbox_output_page_rows,
          previewRows: s.sandbox_preview_rows,
          maxDashboardWidgets: s.sandbox_max_dashboard_widgets,
        };
      },
      now: () => Date.now(),
    });
  }

  /** The agent this sandbox belongs to: the name it was found by (`sandbox(env, agentId)`). */
  private agentId(): string {
    const name = this.ctx.id.name;
    if (!name) throw new Error("This sandbox was not reached by its agent's id.");
    return name;
  }

  /** Runs waiting for the sheet queue, in R2 under this agent's own prefix. */
  private staging(): RunStaging {
    const bucket = this.env.SANDBOX_WORKSPACES;
    const prefix = () => `sheet-runs/${this.agentId()}/`;
    return {
      put: async (key, body) => void (await bucket.put(prefix() + key, body)),
      get: async (key) => (await bucket.get(prefix() + key))?.text(),
      delete: async (keys) => {
        if (keys.length) await bucket.delete(keys.map((k) => prefix() + k));
      },
      list: async (start) => {
        const keys: string[] = [];
        let cursor: string | undefined;
        do {
          const page = await bucket.list({ prefix: prefix() + start, cursor });
          keys.push(...page.objects.map((o) => o.key.slice(prefix().length)));
          cursor = page.truncated ? page.cursor : undefined;
        } while (cursor);
        return keys;
      },
    };
  }

  /* ---- Google Sheets projects: `token` is the user's Google token, never stored here ---- */

  /**
   * Write a queued run to its sheet, with the user's token from the registry; once more with
   * a refreshed token if Google refused it.
   */
  async applySheetUpdate(update: SheetUpdate): Promise<UpdateOutcome> {
    const reg = registry(this.env, this.agentId());
    const began = Date.now();
    let outcome: UpdateOutcome | undefined;
    for (const force of [false, true]) {
      const got = await reg.googleSheetsToken(force);
      if ("error" in got) return { ok: false, retry: true, error: got.error };
      outcome = await this.projects.applyUpdate(update, got.token);
      if (outcome.ok || !("unauthorized" in outcome)) {
        logStep("sheet-write", Date.now() - began, outcome.ok ? outcome.outcome : "failed");
        return outcome;
      }
    }
    return outcome!;
  }

  listProjects() {
    return this.projects.list();
  }

  createProject(owner: string, name: string, token: string) {
    return this.projects.create(owner, name, token);
  }

  addProjectFile(owner: string, project: string, name: string, bytes: ArrayBuffer) {
    return this.projects.addFile(owner, project, name, bytes);
  }

  editPipeline(owner: string, project: string, code: string) {
    return this.projects.editPipeline(owner, project, code);
  }

  editProjectInfo(project: string, text: string) {
    return this.projects.editInfo(project, text);
  }

  /** `timeZone` is the agent's, for the About tab's "Last run"; "" means UTC. */
  runProject(owner: string, project: string, timeZone: string) {
    return this.projects.run(owner, project, timeZone);
  }

  deleteProject(owner: string, project: string, token: string) {
    return this.projects.delete(owner, project, token);
  }

  readOutput(project: string, tab: string, page: number, token: string) {
    return this.projects.readOutput(project, tab, page, token);
  }

  status() {
    return this.life.status();
  }

  exec(owner: string, argv: string[]) {
    return this.life.exec(owner, argv);
  }

  writeFile(owner: string, path: string, content: string | ArrayBuffer) {
    return this.life.writeFile(owner, path, content);
  }

  readFile(owner: string, path: string) {
    return this.life.readFile(owner, path);
  }

  stop() {
    return this.life.stop();
  }

  override async alarm() {
    await this.life.alarm();
  }

  /** Stop, drop the saved workspace and every record: the agent is being deleted. */
  async wipe() {
    await this.life.wipe();
    const staged = this.staging();
    await staged.delete(await staged.list(""));
    await this.ctx.storage.deleteAll();
  }
}
