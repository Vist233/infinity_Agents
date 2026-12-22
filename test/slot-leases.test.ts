// Slots are the machine's: a second live run takes only what the first leaves of the cores.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { claimSlots } from "../src/slot-leases.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "infinity-leases-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("claimSlots", () => {
  it("a run alone gets what it asks for", () => {
    const claim = claimSlots(12, "/runs/a", { dir, cores: 16 });
    expect(claim).toMatchObject({ slots: 12, note: undefined });
    claim.release();
  });
  it("a second run gets what the first leaves, and says why; after the first ends the full number is back", () => {
    const first = claimSlots(12, "/runs/a", { dir, cores: 16 });
    const second = claimSlots(12, "/runs/b", { dir, cores: 16 });
    expect(second.slots).toBe(4);
    expect(second.note).toContain("4 instead of 12");
    expect(second.note).toContain("/runs/a");
    second.release();
    first.release();
    expect(claimSlots(12, "/runs/c", { dir, cores: 16 }).slots).toBe(12);
  });
  it("ignores and removes the lease of a run whose process is gone, and always gives at least one slot", () => {
    writeFileSync(join(dir, "999999999-dead.json"), JSON.stringify({ pid: 999_999_999, runDir: "/runs/dead", slots: 16 }));
    expect(claimSlots(8, "/runs/a", { dir, cores: 16 }).slots).toBe(8);
    claimSlots(16, "/runs/big", { dir, cores: 16, pid: process.ppid });
    expect(claimSlots(8, "/runs/b", { dir, cores: 16 }).slots).toBe(1);
  });
});

// formal/SlotLeases.tla: reading the leases and writing one's own is one step under a lock, or two runs starting
// together both see the cores free and both take them all.
describe("the claim lock", () => {
  it("waits while another process claims, then counts that process's lease", () => {
    mkdirSync(join(dir, ".lock"));
    // the other process writes its lease and releases the lock 300 ms later
    const other = spawn("sh", [
      "-c",
      `sleep 0.3; printf '{"pid":${process.pid},"runDir":"/runs/other","slots":3}' > ${join(dir, "other.json")}; rmdir ${join(dir, ".lock")}`,
    ]);
    const start = Date.now();
    const claim = claimSlots(4, "/runs/me", { dir, cores: 4, pid: process.pid + 1_000_000 });
    const waited = Date.now() - start;
    expect(waited).toBeGreaterThanOrEqual(250);
    expect(claim.slots).toBe(1);
    expect(existsSync(join(dir, ".lock"))).toBe(false);
    other.kill();
  });

  it("takes over a lock left by a process that died while claiming", () => {
    mkdirSync(join(dir, ".lock"));
    const old = new Date(Date.now() - 60_000);
    utimesSync(join(dir, ".lock"), old, old);
    const start = Date.now();
    const claim = claimSlots(4, "/runs/me", { dir, cores: 4 });
    expect(Date.now() - start).toBeLessThan(500);
    expect(claim.slots).toBe(4);
    claim.release();
  });
});

describe("a number of slots that the user asked for", () => {
  const small = { cores: 8, threadsPerJob: 2, memPerJobGb: 4, freeMemGb: 0, allocatableMemGb: 8 };
  it("is given as it is when no other run holds anything, whatever memory the system calls free (macOS calls very little free)", () => {
    const claim = claimSlots(8, "/runs/asked", { dir, ...small, asked: true });
    expect(claim.slots).toBe(8);
    expect(claim.note).toBeUndefined();
  });
  it("still leaves the cores of other live runs alone", () => {
    claimSlots(3, "/runs/first", { dir, cores: 8, threadsPerJob: 2, pid: process.ppid });
    expect(claimSlots(8, "/runs/asked", { dir, ...small, allocatableMemGb: 100, asked: true }).slots).toBe(1);
  });
  it("a recommended number is still held to what the machine has", () => {
    expect(claimSlots(8, "/runs/auto", { dir, ...small }).slots).toBe(1);
  });
});
