import { SELF, env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type SandboxContainer,
  type SandboxHost,
  SandboxLifecycle,
  workspacePath,
} from "../src/sandbox/lifecycle";
import { directory, sandbox } from "../src/worker/stores";
import { signedIn } from "./clerk";

/**
 * The Analyst Sandbox: started on demand within the owner account's monthly minutes,
 * `/workspace` saved after every change and restored on the next start, stopped when
 * idle with its awake time charged to the account. The test pool has no containers, so
 * the lifecycle runs against a fake container and clock here; the Durable Object itself
 * is checked for what it does without one.
 */

const MIN = 60_000;

type Started = Parameters<SandboxContainer["start"]>[0];

afterEach(() => vi.restoreAllMocks());

function fakeHost(
  opts: { usedMs?: number; quotaMs?: number; idleMs?: number; runMs?: number } = {}
) {
  let clock = 1_000_000;
  let running = false;
  const started: Started[] = [];
  const execs: { argv: string[]; signal?: AbortSignal }[] = [];
  const files = new Map<string, string>();
  const saved: number[] = [];
  const deleted: number[] = [];
  const restored: number[] = [];
  const dirs: string[] = [];
  const kv = new Map<string, unknown>();
  const pool = new Map<string, number>([["owner@x.com", opts.usedMs ?? 0]]);
  let alarm: number | undefined;
  let exec: (argv: string[]) => Promise<{ exitCode: number; out: string }> = async () => ({
    exitCode: 0,
    out: "hi",
  });
  let backupCount = 0;

  const container: SandboxContainer = {
    get running() {
      return running;
    },
    start: (o) => {
      started.push(o);
      running = true;
    },
    destroy: async () => {
      running = false;
    },
    setInactivityTimeout: async () => undefined,
    exec: async (argv, o) => {
      execs.push({ argv, signal: o.signal });
      const r = await exec(argv);
      const enc = (s: string) => new TextEncoder().encode(s).buffer as ArrayBuffer;
      return {
        output: async () => ({ exitCode: r.exitCode, stdout: enc(r.out), stderr: enc("") }),
      };
    },
  };

  const host: SandboxHost<number> = {
    container,
    image: "sandbox-image",
    files: {
      mkdir: async (dir) => void dirs.push(`${dir} after ${restored.length} restores`),
      writeFile: async (path, content) => void files.set(path, String(content)),
      readFile: async (path) => new Response(files.get(path) ?? ""),
    },
    backups: {
      backup: async () => {
        backupCount++;
        saved.push(backupCount);
        return backupCount;
      },
      restore: async (r) => void restored.push(r),
      delete: async (r) => void deleted.push(r),
    },
    kv: {
      get: <T>(k: string) => kv.get(k) as T | undefined,
      put: (k, v) => void kv.set(k, v),
      delete: (k) => void kv.delete(k),
    },
    setAlarm: async (at) => void (alarm = at),
    usage: {
      used: async (o) => pool.get(o) ?? 0,
      add: async (o, ms) => {
        pool.set(o, (pool.get(o) ?? 0) + ms);
        return pool.get(o)!;
      },
    },
    limits: async () => ({
      quotaMs: opts.quotaMs ?? 600 * MIN,
      idleMs: opts.idleMs ?? 3 * MIN,
      runMs: opts.runMs ?? 5 * MIN,
      instance: "basic",
    }),
    now: () => clock,
  };

  return {
    life: new SandboxLifecycle(host),
    host,
    started,
    execs,
    files,
    saved,
    deleted,
    restored,
    dirs,
    pool,
    kv,
    alarm: () => alarm,
    advance: (ms: number) => void (clock += ms),
    stopBehindOurBack: () => void (running = false),
    onExec: (f: typeof exec) => void (exec = f),
    get running() {
      return running;
    },
  };
}

describe("starting", () => {
  it("starts on the first command, sized and capped by the settings, with no internet", async () => {
    const h = fakeHost({ usedMs: 100 * MIN });
    const result = await h.life.exec("owner@x.com", ["python", "-V"]);
    expect(result).toEqual({ ok: true, exitCode: 0, stdout: "hi", stderr: "" });
    expect(h.started).toEqual([
      {
        image: "sandbox-image",
        instance: "basic",
        enableInternet: false,
        // Never awake past what is left of the month: 600 - 100 minutes.
        hardTimeout: 500 * MIN,
      },
    ]);
    expect(h.execs[0].argv).toEqual(["python", "-V"]);
    expect(h.life.status().state).toBe("running");
  });

  it("restores the saved workspace on the next start, and not on the first", async () => {
    const h = fakeHost();
    await h.life.exec("owner@x.com", ["true"]);
    expect(h.restored).toEqual([]);
    await h.life.stop();
    await h.life.exec("owner@x.com", ["true"]);
    expect(h.restored).toEqual([1]);
  });

  it("logs how long each step took, for measuring on Cloudflare", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(line));
    const h = fakeHost();
    await h.life.exec("owner@x.com", ["python", "-V"]);
    await h.life.stop();
    await h.life.exec("owner@x.com", ["true"]);
    expect(lines.map((l) => l.replace(/ \d+ms/, " Nms"))).toEqual([
      "sandbox start Nms nothing to restore",
      "sandbox exec Nms python exit 0",
      "sandbox save Nms",
      "sandbox stop Nms awake",
      "sandbox start Nms with restore",
      "sandbox exec Nms true exit 0",
      "sandbox save Nms",
    ]);
    expect(lines.join("\n")).not.toContain("owner@x.com");
  });

  it("makes /workspace after a restore, since an empty saved one restores as nothing", async () => {
    const h = fakeHost();
    await h.life.exec("owner@x.com", ["true"]);
    await h.life.stop();
    await h.life.exec("owner@x.com", ["true"]);
    expect(h.dirs).toContain("/workspace after 1 restores");
  });

  it("stops, keeping the saved workspace, when the restore fails", async () => {
    const h = fakeHost();
    await h.life.exec("owner@x.com", ["true"]);
    await h.life.stop();
    h.host.backups!.restore = async () => {
      throw new Error("restore '/workspace': Cross-device link (os error 18)");
    };
    const result = await h.life.exec("owner@x.com", ["true"]);
    expect(result).toEqual({ ok: false, error: expect.stringMatching(/could not restore/) });
    expect(h.running).toBe(false);
    expect(h.saved).toEqual([1]);
    expect(h.deleted).toEqual([]);
    expect(h.execs).toHaveLength(1);
  });

  it("refuses once the account's month is used up, without starting", async () => {
    const h = fakeHost({ usedMs: 600 * MIN });
    const result = await h.life.exec("owner@x.com", ["true"]);
    expect(result).toEqual({ ok: false, error: expect.stringMatching(/used all of its/) });
    expect(h.started).toEqual([]);
  });

  it("refuses when the deployment's quota is zero", async () => {
    const h = fakeHost({ quotaMs: 0 });
    expect(await h.life.exec("owner@x.com", ["true"])).toEqual({
      ok: false,
      error: expect.stringMatching(/turned off/),
    });
  });

  it("refuses an agent with no owner to charge", async () => {
    const h = fakeHost();
    expect(await h.life.exec("", ["true"])).toMatchObject({ ok: false });
    expect(h.started).toEqual([]);
  });

  it("stops a running sandbox that has used up the month mid-session", async () => {
    const h = fakeHost({ usedMs: 590 * MIN });
    await h.life.exec("owner@x.com", ["true"]);
    h.advance(11 * MIN);
    expect(await h.life.exec("owner@x.com", ["true"])).toMatchObject({ ok: false });
    expect(h.running).toBe(false);
    expect(h.pool.get("owner@x.com")).toBe(601 * MIN);
  });
});

describe("running", () => {
  it("passes the settings' run timeout and reports a command that overran", async () => {
    const h = fakeHost({ runMs: 300_000 });
    h.onExec(async () => {
      const err = new Error("timed out");
      err.name = "TimeoutError";
      throw err;
    });
    const result = await h.life.exec("owner@x.com", ["sleep", "999"]);
    expect(result).toEqual({ ok: false, error: expect.stringMatching(/past 300 seconds/) });
    expect(h.execs[0].signal).toBeInstanceOf(AbortSignal);
  });

  it("saves the workspace after every command, dropping the copy before", async () => {
    const h = fakeHost();
    await h.life.exec("owner@x.com", ["true"]);
    await h.life.exec("owner@x.com", ["true"]);
    expect(h.saved).toEqual([1, 2]);
    expect(h.deleted).toEqual([1]);
    expect(h.kv.get("backup")).toBe(2);
  });

  it("keeps only the end of a long output, where errors are", async () => {
    const h = fakeHost();
    h.onExec(async () => ({ exitCode: 1, out: `${"x".repeat(30_000)}Traceback: boom` }));
    const result = await h.life.exec("owner@x.com", ["python", "bad.py"]);
    expect(result.ok && result.stdout.endsWith("Traceback: boom")).toBe(true);
    expect(result.ok && result.stdout.length).toBeLessThan(20_010);
  });

  it("writes and reads files under /workspace only", async () => {
    const h = fakeHost();
    expect(await h.life.writeFile("owner@x.com", "data/orders.csv", "a,b\n1,2")).toEqual({
      ok: true,
    });
    expect(h.files.get("/workspace/data/orders.csv")).toBe("a,b\n1,2");
    expect(await h.life.readFile("owner@x.com", "data/orders.csv")).toEqual({
      ok: true,
      text: "a,b\n1,2",
    });
    expect(await h.life.writeFile("owner@x.com", "../etc/passwd", "x")).toMatchObject({
      ok: false,
    });
    expect(await h.life.writeFile("owner@x.com", "/etc/passwd", "x")).toMatchObject({ ok: false });
  });
});

describe("stopping", () => {
  it("stops after the idle window, charging the awake time to the account", async () => {
    const h = fakeHost();
    await h.life.exec("owner@x.com", ["true"]);
    expect(h.alarm()).toBe(1_000_000 + 3 * MIN);
    h.advance(2 * MIN);
    await h.life.alarm(); // too early: rescheduled, still running
    expect(h.running).toBe(true);
    h.advance(1 * MIN);
    await h.life.alarm();
    expect(h.running).toBe(false);
    expect(h.pool.get("owner@x.com")).toBe(3 * MIN);
    expect(h.life.status()).toEqual({ state: "sleeping", awakeMs: 0 });
  });

  it("charges a container the platform stopped only up to when it would have", async () => {
    const h = fakeHost({ idleMs: 3 * MIN });
    await h.life.exec("owner@x.com", ["true"]);
    h.stopBehindOurBack();
    h.advance(60 * MIN); // an hour later, the next command
    await h.life.exec("owner@x.com", ["true"]);
    // Idle window plus the platform's safety margin, not the whole hour.
    expect(h.pool.get("owner@x.com")).toBe(13 * MIN);
  });

  it("drops the saved workspace when wiped", async () => {
    const h = fakeHost();
    await h.life.exec("owner@x.com", ["true"]);
    await h.life.wipe();
    expect(h.running).toBe(false);
    expect(h.deleted).toContain(1);
  });
});

describe("paths", () => {
  it("keeps every path inside /workspace", () => {
    expect(workspacePath("pipeline.py")).toBe("/workspace/pipeline.py");
    expect(workspacePath("./data//x.csv")).toBe("/workspace/data/x.csv");
    expect(workspacePath("a/../../b")).toBeUndefined();
    expect(workspacePath("/abs")).toBeUndefined();
    expect(workspacePath("")).toBeUndefined();
  });
});

describe("the Durable Object without a container", () => {
  it("reports itself asleep and refuses to run", async () => {
    const box = sandbox(env, `no-container-${crypto.randomUUID()}`);
    expect(await box.status()).toEqual({ state: "sleeping", awakeMs: 0 });
    expect(await box.exec("owner@x.com", ["true"])).toEqual({
      ok: false,
      error: expect.stringMatching(/not available/),
    });
  });

  it("does not stand in the way of deleting its agent", async () => {
    const email = `sbx-${crypto.randomUUID().slice(0, 8)}@x.com`;
    const created = await SELF.fetch("https://worker.test/api/agents", {
      method: "POST",
      headers: { "content-type": "application/json", ...signedIn(email) },
      body: JSON.stringify({ name: "S", allowed_emails: email }),
    });
    const { id } = (await created.json()) as { id: string };
    const deleted = await SELF.fetch(`https://worker.test/api/agents/${id}`, {
      method: "DELETE",
      headers: signedIn(email),
    });
    expect(deleted.status).toBe(200);
    // Usage stays with the account, not the agent: deleting an agent refunds nothing.
    await directory(env).addSandboxUsage(email, MIN);
    expect(await directory(env).sandboxUsedMs(email)).toBe(MIN);
  });
});
