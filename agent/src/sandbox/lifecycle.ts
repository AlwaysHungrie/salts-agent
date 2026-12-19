/**
 * The Analyst Sandbox's lifecycle, apart from the Durable Object so it can be tested with
 * a fake container: start on demand (quota permitting), restore `/workspace`, run, save
 * `/workspace` after every change, stop when idle, and charge the awake time to the owner
 * account's monthly pool.
 *
 * The container's disk does not outlive it, so `/workspace` is saved to R2 after every
 * write or command: a container the platform stops behind our back loses nothing.
 */

/** What the lifecycle needs of a container (Cloudflare's `ctx.container`, or a fake). */
export interface SandboxContainer {
  readonly running: boolean;
  start(options: {
    image?: string;
    instance?: string;
    enableInternet?: boolean;
    hardTimeout?: number;
  }): void;
  destroy(): Promise<void>;
  setInactivityTimeout(ms: number): Promise<void>;
  exec(
    argv: string[],
    options: { cwd?: string; signal?: AbortSignal }
  ): Promise<{
    output(): Promise<{ exitCode: number; stdout: ArrayBuffer; stderr: ArrayBuffer }>;
  }>;
}

export interface SandboxFiles {
  mkdir(path: string, options?: { recursive?: boolean }): Promise<void>;
  writeFile(path: string, content: string | ArrayBuffer | Uint8Array): Promise<void>;
  readFile(path: string): Promise<Response>;
}

/** Saves and restores `/workspace`; a record names one saved copy. */
export interface SandboxBackups<R> {
  backup(dir: string): Promise<R>;
  restore(record: R): Promise<void>;
  delete(record: R): Promise<void>;
}

export interface SandboxLimits {
  quotaMs: number;
  idleMs: number;
  runMs: number;
  instance: string;
}

export interface SandboxHost<R> {
  /** Undefined where no container is bound (tests, or a deployment without one). */
  container: SandboxContainer | undefined;
  /** The image to start, when the platform names one. */
  image?: string;
  files: SandboxFiles | undefined;
  backups: SandboxBackups<R> | undefined;
  kv: {
    get<T>(key: string): T | undefined;
    put(key: string, value: unknown): void;
    delete(key: string): void;
  };
  setAlarm(at: number): Promise<void>;
  usage: {
    used(owner: string): Promise<number>;
    add(owner: string, ms: number): Promise<number>;
  };
  limits(): Promise<SandboxLimits>;
  now(): number;
}

export const WORKSPACE = "/workspace";
/** Where the runner writes a run's outputs, outside the saved workspace. */
export const RUN_OUTPUT = "/tmp/salts-out";

/** A refusal in words the model can pass on. */
export type SandboxRefusal = { ok: false; error: string };
export type ExecResult = { ok: true; exitCode: number; stdout: string; stderr: string };

const KEY = {
  backup: "backup",
  startedAt: "startedAt",
  owner: "owner",
  lastActivity: "lastActivity",
} as const;

/** How long past the idle window the platform may keep a container if our alarm is lost. */
const SAFETY_MARGIN_MS = 10 * 60 * 1000;
const MAX_OUTPUT_CHARS = 20_000;

/**
 * One line per sandbox step with how long it took, for `wrangler tail`: what cold starts,
 * restores, runs and saves really cost on Cloudflare. No account or file names.
 */
export function logStep(step: string, ms: number, detail = ""): void {
  console.log(`sandbox ${step} ${Math.round(ms)}ms${detail ? ` ${detail}` : ""}`);
}

/** A path under `/workspace`, or undefined for one that would leave it. */
export function workspacePath(path: string): string | undefined {
  const parts = path.split("/").filter((p) => p !== "" && p !== ".");
  if (!parts.length || path.startsWith("/") || parts.includes("..") || path.includes("\0")) {
    return undefined;
  }
  return `${WORKSPACE}/${parts.join("/")}`;
}

const decode = (b: ArrayBuffer) => {
  const text = new TextDecoder().decode(b);
  return text.length > MAX_OUTPUT_CHARS
    ? `…${text.slice(-MAX_OUTPUT_CHARS)}` // the end is where errors are
    : text;
};

export class SandboxLifecycle<R> {
  constructor(private readonly host: SandboxHost<R>) {}

  /** Whether the container is awake, and for how long this stretch has been. */
  status(): { state: "running" | "sleeping"; awakeMs: number } {
    const running = !!this.host.container?.running;
    const startedAt = this.host.kv.get<number>(KEY.startedAt);
    return {
      state: running ? "running" : "sleeping",
      awakeMs: running && startedAt !== undefined ? this.host.now() - startedAt : 0,
    };
  }

  /** Run a command in `/workspace`, starting the container if needed. */
  async exec(owner: string, argv: string[]): Promise<ExecResult | SandboxRefusal> {
    const ready = await this.ensureStarted(owner);
    if (ready) return ready;
    const { runMs } = await this.host.limits();
    try {
      const began = this.host.now();
      const proc = await this.host.container!.exec(argv, {
        cwd: WORKSPACE,
        signal: AbortSignal.timeout(runMs),
      });
      const { exitCode, stdout, stderr } = await proc.output();
      logStep("exec", this.host.now() - began, `${argv[0]} exit ${exitCode}`);
      return { ok: true, exitCode, stdout: decode(stdout), stderr: decode(stderr) };
    } catch (err) {
      const timedOut = err instanceof Error && err.name === "TimeoutError";
      return {
        ok: false,
        error: timedOut
          ? `The command ran past ${Math.round(runMs / 1000)} seconds and was stopped.`
          : `The command could not run: ${err instanceof Error ? err.message : String(err)}`,
      };
    } finally {
      await this.saveWorkspace();
      await this.touch();
    }
  }

  /** Write a file under `/workspace`, starting the container if needed. */
  async writeFile(
    owner: string,
    path: string,
    content: string | ArrayBuffer | Uint8Array
  ): Promise<{ ok: true } | SandboxRefusal> {
    const full = workspacePath(path);
    if (!full) return { ok: false, error: `Not a path inside the workspace: ${path}` };
    const ready = await this.ensureStarted(owner);
    if (ready) return ready;
    const dir = full.slice(0, full.lastIndexOf("/"));
    if (dir !== WORKSPACE) await this.host.files!.mkdir(dir, { recursive: true });
    await this.host.files!.writeFile(full, content);
    await this.saveWorkspace();
    await this.touch();
    return { ok: true };
  }

  /** Read a file under `/workspace` as text. */
  async readFile(
    owner: string,
    path: string
  ): Promise<{ ok: true; text: string } | SandboxRefusal> {
    const full = workspacePath(path);
    if (!full) return { ok: false, error: `Not a path inside the workspace: ${path}` };
    const ready = await this.ensureStarted(owner);
    if (ready) return ready;
    try {
      return { ok: true, text: await (await this.host.files!.readFile(full)).text() };
    } catch (err) {
      return {
        ok: false,
        error: `Could not read ${path}: ${err instanceof Error ? err.message : err}`,
      };
    } finally {
      await this.touch();
    }
  }

  /**
   * Read a file a run wrote to `/tmp/salts-out` (outputs are kept out of `/workspace`, so
   * they are never saved with it). Only while the container that ran it is awake.
   */
  async readRunOutput(relative: string): Promise<{ ok: true; text: string } | SandboxRefusal> {
    const parts = relative.split("/").filter(Boolean);
    if (!parts.length || parts.includes("..") || relative.includes("\0") || !this.host.files) {
      return { ok: false, error: `Not a run output: ${relative}` };
    }
    if (!this.host.container?.running) {
      return { ok: false, error: "The sandbox stopped before its outputs were read. Run again." };
    }
    try {
      const res = await this.host.files.readFile(`${RUN_OUTPUT}/${parts.join("/")}`);
      return { ok: true, text: await res.text() };
    } catch (err) {
      return {
        ok: false,
        error: `Could not read the run's outputs: ${err instanceof Error ? err.message : err}`,
      };
    }
  }

  /** Stop the container now; its awake time goes to the owner's pool. */
  async stop(): Promise<void> {
    const startedAt = this.host.kv.get<number>(KEY.startedAt);
    if (this.host.container?.running) await this.host.container.destroy();
    if (startedAt !== undefined) logStep("stop", this.host.now() - startedAt, "awake");
    await this.closeSession(this.host.now());
  }

  /** The idle alarm: stop once the idle window has passed, else check again then. */
  async alarm(): Promise<void> {
    const { idleMs } = await this.host.limits();
    const idleUntil = (this.host.kv.get<number>(KEY.lastActivity) ?? 0) + idleMs;
    if (this.host.now() < idleUntil) {
      await this.host.setAlarm(idleUntil);
      return;
    }
    await this.stop();
  }

  /** Stop, and drop the saved workspace: the agent is being deleted. */
  async wipe(): Promise<void> {
    await this.stop();
    const backup = this.host.kv.get<R>(KEY.backup);
    if (backup !== undefined && this.host.backups) {
      await this.host.backups.delete(backup).catch(() => undefined);
    }
  }

  /** Start the container unless it runs, or the reason it may not. */
  private async ensureStarted(owner: string): Promise<SandboxRefusal | undefined> {
    const { container, files } = this.host;
    if (!container || !files) {
      return { ok: false, error: "The Analyst Sandbox is not available on this deployment." };
    }
    if (!owner)
      return { ok: false, error: "This agent has no owner account to charge sandbox time to." };
    const limits = await this.host.limits();
    if (limits.quotaMs <= 0) {
      return { ok: false, error: "The Analyst Sandbox is turned off on this deployment." };
    }

    if (container.running) {
      // Time awake counts as it passes: a long session can use up the month mid-way.
      const used = (await this.host.usage.used(owner)) + this.status().awakeMs;
      if (used < limits.quotaMs) return undefined;
      await this.stop();
      return this.quotaRefusal();
    }

    // Stopped behind our back (the platform's own timeout): charge up to when it would have.
    if (this.host.kv.get<number>(KEY.startedAt) !== undefined) {
      const last = this.host.kv.get<number>(KEY.lastActivity) ?? this.host.now();
      await this.closeSession(Math.min(this.host.now(), last + limits.idleMs + SAFETY_MARGIN_MS));
    }
    const used = await this.host.usage.used(owner);
    if (used >= limits.quotaMs) return this.quotaRefusal();

    const booting = this.host.now();
    container.start({
      image: this.host.image,
      instance: limits.instance,
      enableInternet: false,
      // Never awake past the month's remaining minutes, whatever else goes wrong.
      hardTimeout: Math.max(60_000, limits.quotaMs - used),
    });
    this.host.kv.put(KEY.startedAt, this.host.now());
    this.host.kv.put(KEY.owner, owner);
    await container.setInactivityTimeout(limits.idleMs + SAFETY_MARGIN_MS);
    const backup = this.host.kv.get<R>(KEY.backup);
    if (backup === undefined || !this.host.backups) {
      await files.mkdir(WORKSPACE, { recursive: true });
      logStep("start", this.host.now() - booting, "nothing to restore");
      return undefined;
    }
    try {
      await this.host.backups.restore(backup);
      logStep("start", this.host.now() - booting, "with restore");
    } catch (err) {
      // A container left running without its files would have them saved over by the next
      // change; stopped, the next call restores again and the saved copy stays as it was.
      await this.stop();
      return {
        ok: false,
        error: `The sandbox could not restore its saved files, so it stopped without changing them: ${err instanceof Error ? err.message : err}`,
      };
    }
    // A saved workspace that was empty restores as no folder at all.
    await files.mkdir(WORKSPACE, { recursive: true });
    return undefined;
  }

  private quotaRefusal(): SandboxRefusal {
    return {
      ok: false,
      error:
        "This account has used all of its Analyst Sandbox time for the month. It resets on the first of next month.",
    };
  }

  private async saveWorkspace(): Promise<void> {
    if (!this.host.backups || !this.host.container?.running) return;
    const previous = this.host.kv.get<R>(KEY.backup);
    await this.host.files?.mkdir(WORKSPACE, { recursive: true });
    const began = this.host.now();
    const record = await this.host.backups.backup(WORKSPACE);
    logStep("save", this.host.now() - began);
    this.host.kv.put(KEY.backup, record);
    if (previous !== undefined) await this.host.backups.delete(previous).catch(() => undefined);
  }

  private async touch(): Promise<void> {
    const now = this.host.now();
    this.host.kv.put(KEY.lastActivity, now);
    const { idleMs } = await this.host.limits();
    await this.host.setAlarm(now + idleMs);
  }

  /** Charge the stretch that started at `startedAt` and ended at `stoppedAt`. */
  private async closeSession(stoppedAt: number): Promise<void> {
    const startedAt = this.host.kv.get<number>(KEY.startedAt);
    if (startedAt === undefined) return;
    const owner = this.host.kv.get<string>(KEY.owner) ?? "";
    this.host.kv.delete(KEY.startedAt);
    if (owner) await this.host.usage.add(owner, Math.max(0, stoppedAt - startedAt));
  }
}
