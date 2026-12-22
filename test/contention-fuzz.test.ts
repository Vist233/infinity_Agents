import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type SlotClaim, claimSlots } from "../src/slot-leases.ts";

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const temps: string[] = [];
const makeTemp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
};

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe("slot-leases conservation invariant fuzzing (seeded)", () => {
  const seed = Number(process.env.FUZZ_SEED ?? 20261220);
  const steps = Number(process.env.FUZZ_ROUNDS ?? 80);

  it(`preserves core & memory conservation invariants across ${steps} random claim/release/poison steps (seed=${seed})`, () => {
    const rand = mulberry32(seed);
    const dir = makeTemp("inf-fuzz-leases-");
    const cores = 16;
    const freeMemGb = 32;
    const live: Array<{ claim: SlotClaim; threads: number; memGb: number }> = [];

    try {
      for (let step = 0; step < steps; step++) {
        const op = rand();
        if (op < 0.15) {
          // Inject malformed, pid-0, live-pid bad threadsPerJob, or negative coresReserved poison files; must never cause NaN or overcommit
          const kind = Math.floor(rand() * 4);
          const payload =
            kind === 0
              ? '{"pid":0,"slots":99}'
              : kind === 1
                ? "{corrupt-json"
                : kind === 2
                  ? JSON.stringify({ pid: process.pid, runDir: "/poison-threads", slots: 2, threadsPerJob: "oops" })
                  : JSON.stringify({ pid: process.pid, runDir: "/poison-neg", slots: 2, coresReserved: -5, memReservedGb: -10 });
          writeFileSync(join(dir, `poison-${step}.json`), payload);
        } else if (live.length > 0 && (op < 0.5 || live.length >= 6)) {
          const idx = Math.floor(rand() * live.length);
          const [removed] = live.splice(idx, 1);
          removed!.claim.release();
        } else {
          const threads = [1, 2, 4, 8][Math.floor(rand() * 4)]!;
          const memGb = [1, 2, 4, 8][Math.floor(rand() * 4)]!;
          const wanted = 1 + Math.floor(rand() * 6);
          const beforeCores = live.reduce((s, e) => s + e.claim.slots * e.threads, 0);
          const beforeMem = live.reduce((s, e) => s + e.claim.slots * e.memGb, 0);
          const expectedByCores = Math.floor(Math.max(0, cores - beforeCores) / threads);
          const expectedByMem = Math.floor(Math.max(0, freeMemGb - beforeMem) / memGb);
          const expectedSlots = Math.max(1, Math.min(wanted, expectedByCores, expectedByMem));
          const claim = claimSlots(wanted, `/runs/fuzz-${step}`, {
            dir,
            cores,
            threadsPerJob: threads,
            memPerJobGb: memGb,
            freeMemGb,
            pid: process.pid,
          });
          // Exact oracle check: catches both over-allocation AND degenerate always-1 bugs
          expect(claim.slots).toBe(expectedSlots);
          if (claim.slots > 1) {
            expect(beforeCores + claim.slots * threads).toBeLessThanOrEqual(cores);
            expect(beforeMem + claim.slots * memGb).toBeLessThanOrEqual(freeMemGb);
          }
          live.push({ claim, threads, memGb });
        }
      }
    } finally {
      for (const entry of live) entry.claim.release();
    }
    // After releasing all live claims, no valid claim files remain (poison pid-0 files are cleaned on next scan)
    const probe = claimSlots(1, "/runs/cleanup-check", { dir, cores, threadsPerJob: 1, pid: process.pid });
    probe.release();
    const jsonLeft = readdirSync(dir).filter((f) => f.endsWith(".json") && !f.startsWith("poison-"));
    expect(jsonLeft).toEqual([]);
  });
});
