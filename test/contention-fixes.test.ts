import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginApi, ToolCall, ToolResult } from "sakura-agent";
import { afterEach, describe, expect, it } from "vitest";
import { limitPrefix } from "../src/command-limits.ts";
import { gpuShimText } from "../src/gpu-shim.ts";
import { type TaskPackage, startRun } from "../src/launch.ts";
import { SlotGate, commandLimits } from "../src/slot-gate.ts";
import { claimSlots } from "../src/slot-leases.ts";
import { assertGitAvailable } from "../src/work-repo.ts";

const temps: string[] = [];
const makeTemp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
};

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe("Infinity resource contention fixes (failing-first regressions)", () => {
  it("accounts for threadsPerJob when claiming CPU slots across concurrent runs (no 2x core overcommit)", () => {
    const dir = makeTemp("inf-lease-cores-");
    const r1 = claimSlots(2, "/tmp/run-A", { dir, cores: 8, threadsPerJob: 4, pid: process.pid });
    const r2 = claimSlots(2, "/tmp/run-B", { dir, cores: 8, threadsPerJob: 4, pid: process.pid });
    try {
      expect(r1.slots).toBe(2);
      // Run A already reserved 2 * 4 = 8 cores out of 8; Run B must be clamped to 1 minimum slot, NOT 2!
      expect(r2.slots).toBe(1);
      expect(r2.note).toBeDefined();
      expect(r2.note).toContain("8 of the 8 cores");
      expect(r2.note).toContain("--slots <N>");
    } finally {
      r1.release();
      r2.release();
    }
  });

  it("prevents head-of-line blocking for short fast-lane commands while heavy slots are saturated", async () => {
    const gate = new SlotGate(2);
    const heavy1 = gate.run(1, () => new Promise((r) => setTimeout(r, 250)));
    const heavy2 = gate.run(2, () => new Promise((r) => setTimeout(r, 250)));
    await new Promise((r) => setTimeout(r, 20));
    const t0 = Date.now();
    await gate.runFast(3, () => new Promise((r) => setTimeout(r, 10)));
    const elapsed = Date.now() - t0;
    await Promise.all([heavy1, heavy2]);
    expect(elapsed).toBeLessThan(120);
  });

  it("separates machine-wide GPU lock directory from per-run events directory and keys locks by physical GPU ID (R2)", () => {
    const textA = gpuShimText({ dir: "/tmp/run-A/gpu-locks", lockDir: "/tmp/shared-gpu-locks", slotMap: [0, 0, 1] });
    const textB = gpuShimText({ dir: "/tmp/run-B/gpu-locks", lockDir: "/tmp/shared-gpu-locks", slotMap: [1] });
    expect(textA).toContain("lockDir='/tmp/shared-gpu-locks'");
    expect(textA).toContain("locks=(gpu0-slot0 gpu0-slot1 gpu1-slot0)");
    expect(textB).toContain("locks=(gpu1-slot0)");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: bash array expansion in generated shim script
    expect(textA).toContain('exec 9>>"$lockDir/${locks[$i]}"');
    expect(textA).toContain('"$dir/events.jsonl"');
  });

  it("uses unique per-claim filenames so same-PID colliding paths do not overwrite or skip live leases (R3)", () => {
    const dir = makeTemp("inf-lease-nonce-");
    const suffix = "shared-suffix-".repeat(6);
    const r1 = claimSlots(2, `/a/${suffix}`, { dir, cores: 8, threadsPerJob: 4, pid: process.pid });
    const r2 = claimSlots(2, `/b/${suffix}`, { dir, cores: 8, threadsPerJob: 4, pid: process.pid });
    try {
      expect(r1.slots).toBe(2);
      expect(r2.slots).toBe(1);
      r1.release();
      // Releasing r1 must leave r2's lease file intact on disk
      const remaining = readdirSync(dir).filter((f) => f.endsWith(".json"));
      expect(remaining.length).toBe(1);
    } finally {
      r1.release();
      r2.release();
    }
  });

  it("ignores malformed or pid-0 lease files instead of poisoning heldCores with NaN (R7)", () => {
    const dir = makeTemp("inf-lease-poison-");
    writeFileSync(join(dir, "0-poison.json"), JSON.stringify({ pid: 0, runDir: "/bad" }));
    writeFileSync(join(dir, "bad-slots.json"), JSON.stringify({ pid: process.pid, runDir: "/bad2", slots: "oops" }));
    const claim = claimSlots(2, "/tmp/good", { dir, cores: 8, threadsPerJob: 4, pid: process.pid });
    try {
      expect(claim.slots).toBe(2);
      expect(Number.isFinite(claim.slots)).toBe(true);
    } finally {
      claim.release();
    }
  });

  it("exports extended numeric/ML thread caps, memory arena cap, and shared cache dirs in limitPrefix", () => {
    const prefix = limitPrefix({ threadsPerJob: 2, niceLevel: 0 }, { root: "/tmp/run-root", agent: 1 });
    expect(prefix).toContain("OMP_NUM_THREADS=2");
    expect(prefix).toContain("LOKY_MAX_CPU_COUNT=2");
    expect(prefix).toContain("RAYON_NUM_THREADS=2");
    expect(prefix).toContain("TORCH_NUM_THREADS=2");
    expect(prefix).toContain("VECLIB_MAXIMUM_THREADS=2");
    expect(prefix).toContain("MALLOC_ARENA_MAX=2");
    expect(prefix).toContain("PYTHONDONTWRITEBYTECODE=1");
    expect(prefix).toContain("PIP_CACHE_DIR=");
    expect(prefix).toContain("UV_CACHE_DIR=");
    expect(prefix).toContain("HF_HOME=");
  });

  it("clamps to 1 slot when freeMemGb <= 0 and formats clean host-capacity note with 0 other runs (R3/R6)", () => {
    const dir = makeTemp("inf-lease-mem0-");
    const cZero = claimSlots(8, "/tmp/mem0", { dir, cores: 16, threadsPerJob: 1, memPerJobGb: 4, freeMemGb: 0, pid: process.pid });
    try {
      expect(cZero.slots).toBe(1);
      expect(cZero.note).toContain("limited by host capacity");
      expect(cZero.note).not.toContain("0 other runs");
    } finally {
      cZero.release();
    }
  });

  it("rejects malformed live-PID threadsPerJob leases without NaN poisoning (R4)", () => {
    const dir = makeTemp("inf-lease-bad-threads-");
    writeFileSync(join(dir, "bad-threads.json"), JSON.stringify({ pid: process.pid, runDir: "/x", slots: 2, threadsPerJob: "oops" }));
    const claim = claimSlots(2, "/tmp/good-threads", { dir, cores: 8, threadsPerJob: 2, pid: process.pid });
    try {
      expect(claim.slots).toBe(2);
      expect(Number.isInteger(claim.slots)).toBe(true);
    } finally {
      claim.release();
    }
  });

  it("runFast uses free main pool slots in parallel when idle and spills to fastPool only when saturated (R7)", async () => {
    const gate = new SlotGate(4);
    const t0 = Date.now();
    await Promise.all([
      gate.runFast(1, () => new Promise((r) => setTimeout(r, 80))),
      gate.runFast(2, () => new Promise((r) => setTimeout(r, 80))),
      gate.runFast(3, () => new Promise((r) => setTimeout(r, 80))),
    ]);
    const elapsed = Date.now() - t0;
    // If serialized on fastPool(1), 3 x 80ms >= 240ms; on idle main pool(4), runs in parallel ~80ms
    expect(elapsed).toBeLessThan(180);
    expect(gate.stats.commands).toBe(3);
  });

  it("E2E Bug 1 (missing git binary): assertGitAvailable fails fast with actionable error instead of infinite backoff", async () => {
    await expect(assertGitAvailable({ PATH: "" })).rejects.toThrow(/git is required/i);
    await expect(assertGitAvailable()).resolves.toBeUndefined();
  });

  it("commandLimits routes explicit short timeout to fast-lane when wallSeconds > 15, and never collapses heavy slots when wallSeconds <= 15", async () => {
    type RunHook = (call: ToolCall, next: () => Promise<ToolResult>) => Promise<ToolResult>;
    const ok: ToolResult = { content: [{ type: "text", text: "ok" }] };
    const extractRunHook = (gate: SlotGate, wallMinutes: number): RunHook => {
      let hook: RunHook | undefined;
      const api = {
        on(event: string, fn: unknown) {
          if (event === "tool.run") hook = fn as RunHook;
        },
      } as unknown as PluginApi;
      commandLimits({ gate, wallMinutes, agent: 1 }).setup(api);
      if (!hook) throw new Error("tool.run hook not registered");
      return hook;
    };

    // Case 1: wallMinutes = 5 (wallSeconds = 300 > 15) -> explicit timeout <= 15 bypasses saturated heavy slots via fast-lane
    const gate1 = new SlotGate(2);
    const run1 = extractRunHook(gate1, 5);
    const heavyA = gate1.run(1, () => new Promise((r) => setTimeout(r, 220)));
    const heavyB = gate1.run(2, () => new Promise((r) => setTimeout(r, 220)));
    await new Promise((r) => setTimeout(r, 20));
    const tFast = Date.now();
    await run1({ id: "c1", name: "bash", args: { command: "python3 check.py", timeout: 10 } }, async () => {
      await new Promise((r) => setTimeout(r, 10));
      return ok;
    });
    expect(Date.now() - tFast).toBeLessThan(120);
    await Promise.all([heavyA, heavyB]);

    // Case 2: wallMinutes = 0.2 (wallSeconds = 12 <= 15) -> clamped heavy commands must still run in parallel on the 2-slot main pool, not collapse to fastPool(1)
    const gate2 = new SlotGate(2);
    const run2 = extractRunHook(gate2, 0.2);
    const tPar = Date.now();
    await Promise.all([
      run2({ id: "c2", name: "bash", args: { command: "python3 train.py", timeout: 12 } }, async () => {
        await new Promise((r) => setTimeout(r, 100));
        return ok;
      }),
      run2({ id: "c3", name: "bash", args: { command: "python3 train.py", timeout: 12 } }, async () => {
        await new Promise((r) => setTimeout(r, 100));
        return ok;
      }),
    ]);
    expect(Date.now() - tPar).toBeLessThan(170);
    expect(gate2.stats.commands).toBe(2);
  });

  it("startRun releases the claimed CPU slot lease if pack.build throws synchronously (I-R4)", async () => {
    const leaseDir = makeTemp("inf-launch-throw-");
    const brokenPack: TaskPackage = {
      name: "broken-pack",
      summary: "broken test package",
      profile: {
        kind: "cpu",
        cpu: { threadsPerJob: 2, memPerJobGb: 1, heavyShare: 0.8 },
      },
      build() {
        throw new Error("boom inside pack.build");
      },
    };
    await expect(
      startRun(brokenPack, {
        model: { baseUrl: "http://127.0.0.1:1", apiKey: "test", model: "test", contextWindow: 32768 },
        slotLeaseDir: leaseDir,
        gate: 2,
      }),
    ).rejects.toThrow(/boom inside pack\.build/);
    const left = readdirSync(leaseDir).filter((f) => f.endsWith(".json"));
    expect(left).toEqual([]);
  });

  it("claimSlots does not double-count live RSS of peer runs when allocatableMemGb is provided (R4)", () => {
    const leaseDir = makeTemp("inf-mem-nodouble-");
    // Host has 32 GB allocatable RAM; Run A claims 4 slots x 4 GB = 16 GB and consumes 16 GB RSS so OS freeMemGb drops to 16 GB.
    const a = claimSlots(4, "run-a", { dir: leaseDir, cores: 16, threadsPerJob: 2, memPerJobGb: 4, allocatableMemGb: 32, freeMemGb: 32 });
    const b = claimSlots(4, "run-b", { dir: leaseDir, cores: 16, threadsPerJob: 2, memPerJobGb: 4, allocatableMemGb: 32, freeMemGb: 16 });
    try {
      expect(a.slots).toBe(4);
      // Without double-counting: min((32 - 16)/4, 16/4) = 4 slots (not (16 - 16)/4 = 0 -> clamped to 1).
      expect(b.slots).toBe(4);
    } finally {
      a.release();
      b.release();
    }
  });
});
