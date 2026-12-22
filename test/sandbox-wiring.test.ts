import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SandboxUnavailableError, isLocalSandboxAvailable } from "sakura-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { formPackage } from "../src/form.ts";
import { type PackageContext, sandboxByDefault, startRun } from "../src/launch.ts";
import { createFakeEvaluator } from "./support/fake-evaluator.ts";
import { createScriptedCodeModel } from "./support/scripted-code-model.ts";

const model = { baseUrl: "http://unused", apiKey: "unused", model: "scripted", contextWindow: 100_000 };

const ctx = (over: Partial<PackageContext> = {}): PackageContext => ({
  agents: 1,
  profile: {},
  model,
  tokens: undefined,
  branchReview: undefined,
  commandMinutes: undefined,
  runsDir: "runs",
  ...over,
});

const baseForm = {
  preset: "code" as const,
  name: "sbx-policy",
  prompt: "Solve it.",
};

describe("code preset OS sandbox + safety review default policy", () => {
  it("defaults to sandbox=true + review=false when host sandbox is available", () => {
    const task = formPackage(baseForm, "/base").build(ctx({ sandboxAvailable: true }));
    expect(task.tools).toEqual({ kind: "shell", sandbox: true });
    expect(task.review).toBe(false);
  });

  it("falls back to sandbox=false + review={} when host sandbox is unavailable", () => {
    const task = formPackage(baseForm, "/base").build(ctx({ sandboxAvailable: false }));
    expect(task.tools).toEqual({ kind: "shell" });
    expect(task.review).toEqual({});
  });

  it("keeps review={} when user explicitly disables sandbox without disabling review", () => {
    const task = formPackage({ ...baseForm, sandbox: false }, "/base").build(ctx({ sandboxAvailable: true }));
    expect(task.tools).toEqual({ kind: "shell" });
    expect(task.review).toEqual({});
  });

  it("allows explicit sandbox=false + review=false (trusted container opt-out)", () => {
    const task = formPackage({ ...baseForm, sandbox: false, review: false }, "/base").build(ctx({ sandboxAvailable: false }));
    expect(task.tools).toEqual({ kind: "shell" });
    expect(task.review).toBe(false);
  });

  it("respects explicit review={} alongside sandbox=true", () => {
    const task = formPackage({ ...baseForm, sandbox: true, review: {} }, "/base").build(ctx({ sandboxAvailable: true }));
    expect(task.tools).toEqual({ kind: "shell", sandbox: true });
    expect(task.review).toEqual({});
  });
});

it("turns the sandbox on by itself on macOS only: bubblewrap hides the home directory (conda, venv, ~/.local) and the GPU", () => {
  expect(sandboxByDefault("darwin", true)).toBe(true);
  expect(sandboxByDefault("darwin", false)).toBe(false);
  expect(sandboxByDefault("linux", true)).toBe(false);
});

describe("startRun OS sandbox integration", () => {
  let dir: string;
  let outside: string;
  const sandboxAvailable = isLocalSandboxAvailable(process.platform, { allowNetwork: false });

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "infinity-sbx-run-")));
    outside = realpathSync(mkdtempSync(join(tmpdir(), "infinity-sbx-out-")));
    writeFileSync(join(dir, "truth.txt"), "100");
    writeFileSync(join(dir, "train.csv"), "x,y\n1,2\n");
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  it.skipIf(sandboxAvailable)("fails closed with SandboxUnavailableError when sandbox=true is requested on an unsupported host", async () => {
    const pack = formPackage({ ...baseForm, sandbox: true }, dir);
    await expect(startRun(pack, { model, agents: 1, runsDir: dir, review: false })).rejects.toBeInstanceOf(SandboxUnavailableError);
  });

  it.skipIf(!sandboxAvailable)(
    "auto-enables no-network OS sandbox + disables safety review on a supported host and confines worker writes",
    async () => {
      const pack = formPackage(
        {
          preset: "code",
          name: "sbx-live",
          ...(process.platform === "linux" ? { sandbox: true } : {}), // on Linux only when it is asked for
          prompt: "Compute result.",
          data: { "train.csv": join(dir, "train.csv") },
          hidden: [join(dir, "truth.txt")],
          evaluate: createFakeEvaluator({ original: join(dir, "truth.txt") }).evaluate,
          metric: { name: "score", direction: "max" },
          stop: { targetScore: 0.9 },
        },
        dir,
      );
      // stands for the model server: a process of the same user outside the sandbox, which the sandbox itself does not protect from a signal
      const server = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", outside], { stdio: "ignore" });
      const scripted = createScriptedCodeModel({
        hints: ["h1"],
        value: (_h, cycle) => 40 + 30 * cycle,
        extraCalls: () => [
          { name: "bash", args: { command: `pkill -f '${outside}' || true` } },
          { name: "bash", args: { command: `kill $(pgrep -f '${outside}') || true` } },
          { name: "bash", args: { command: `kill ${server.pid}` } },
          {
            name: "read",
            args: { path: "train.csv" },
          },
          {
            name: "bash",
            args: {
              command: `echo ok > inside.txt && cat inside.txt && if echo bad > '${join(outside, "pwned.txt")}'; then echo UNCONFINED; else echo WRITE_BLOCKED; fi && mkdir -p "$PIP_CACHE_DIR" && echo cached > "$PIP_CACHE_DIR/probe.tmp" && echo CACHE_OK`,
            },
          },
          {
            name: "bash",
            args: {
              // Build the .keeper path dynamically so deterministic text rules pass it through and the OS sandbox (extraDeniedReadDirs) must block the read.
              command: `python3 -c 'import glob; k="."+"keeper"; files=glob.glob("../../../"+k+"/*/*"); print("KEEPER_LEAKED" if any("100" in open(f).read() for f in files) else "KEEPER_BLOCKED")' 2>/dev/null || echo KEEPER_BLOCKED`,
            },
          },
        ],
      });
      const handle = await startRun(pack, {
        model,
        agents: 1,
        runsDir: dir,
        review: false,
        testing: { createClient: () => scripted },
      });
      expect(handle.recommendation.sandboxAvailable).toBe(true);
      expect(handle.recommendation.lines.some((line) => line.includes("OS sandbox: on (no network); command safety review off."))).toBe(true);
      const outcome = await handle.done;
      expect(outcome.bestScore).toBeGreaterThanOrEqual(0.9);
      const results = scripted.agentRequests.flatMap((request) =>
        request.messages
          .filter((message) => message.role === "tool")
          .flatMap((message) => message.content.map((part) => (part.type === "text" ? part.text : ""))),
      );
      expect(results.some((text) => text.includes("x,y") && text.includes("1,2"))).toBe(true);
      expect(results.some((text) => text.includes("ok") && text.includes("WRITE_BLOCKED") && text.includes("CACHE_OK"))).toBe(true);
      expect(results.some((text) => text.includes("KEEPER_LEAKED"))).toBe(false);
      expect(scripted.reviews).toHaveLength(0);
      expect(existsSync(join(outside, "pwned.txt"))).toBe(false);
      expect(results.filter((text) => text.includes("killing processes")).length).toBeGreaterThanOrEqual(3);
      expect(server.signalCode ?? server.exitCode).toBeNull();
      const denied = handle.events().events.filter((event) => event.type === "action_denied");
      expect(denied.length).toBeGreaterThanOrEqual(3);
      expect(denied[0]).toMatchObject({ agent: 1, tool: "bash", decidedBy: "infinity-rules" });
      // the agent is told that there is no network, and not that it may download
      const told = JSON.stringify(scripted.agentRequests[0]);
      expect(told).toContain("no network");
      expect(told).not.toContain("You may install packages and download");
      server.kill("SIGKILL");
    },
    60_000,
  );
});

it("does not infer a local sandbox for a custom worker factory", async () => {
  const pack = formPackage(baseForm, "/base");
  const options = {
    model,
    agents: 1,
    createEnvironment: () => {
      throw new Error("unexpected worker");
    },
  };
  const probe = {
    ...pack,
    build(context: PackageContext) {
      const task = pack.build(context);
      expect(task.tools).toEqual({ kind: "shell" });
      expect(task.review).toEqual({});
      throw new Error("checked before launch");
    },
  };
  await expect(startRun(probe, options)).rejects.toThrow("checked before launch");
  await expect(
    startRun(pack, {
      ...options,
      sandbox: true,
      testing: {
        createClient: () => {
          throw new Error("unexpected client");
        },
      },
    }),
  ).rejects.toBeInstanceOf(SandboxUnavailableError);
});
