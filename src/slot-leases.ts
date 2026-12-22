// CPU slots are a resource of the machine, not of one run. Every run that has a slot gate writes down how many slots it holds; a run that starts while
// others are live takes only what the cores leave over, so two runs on one machine cannot starve each other by both counting all the cores.
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";

interface Lease {
  pid: number;
  runDir: string;
  slots: number;
  threadsPerJob?: number;
  coresReserved?: number;
  memPerJobGb?: number;
  memReservedGb?: number;
}

export interface SlotClaim {
  /** The slots this run may use. */
  slots: number;
  /** What was taken away and why, for the person starting the run; empty when the run got what it asked for. */
  note: string | undefined;
  /** Gives the slots back (when the run ends). */
  release(): void;
}

/** One folder per machine (INFINITY_SLOT_LEASE_DIR moves it, for tests). */
const defaultLeaseDir = (): string => process.env.INFINITY_SLOT_LEASE_DIR || join(tmpdir(), "infinity-slot-leases");

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** The leases of other live runs on this machine (a lease whose process is gone is removed). */
function liveLeases(dir: string, self: string): Lease[] {
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const leases: Lease[] = [];
  for (const name of names) {
    const path = join(dir, name);
    try {
      const lease = JSON.parse(readFileSync(path, "utf8")) as Lease;
      if (name === self) continue;
      if (!Number.isInteger(lease.pid) || lease.pid <= 0) {
        rmSync(path, { force: true });
        continue;
      }
      if (typeof lease.slots !== "number" || !Number.isFinite(lease.slots) || lease.slots < 0) continue;
      if (lease.threadsPerJob !== undefined && (typeof lease.threadsPerJob !== "number" || !Number.isFinite(lease.threadsPerJob) || lease.threadsPerJob < 1))
        continue;
      if (lease.coresReserved !== undefined && (typeof lease.coresReserved !== "number" || !Number.isFinite(lease.coresReserved) || lease.coresReserved < 0))
        continue;
      if (lease.memReservedGb !== undefined && (typeof lease.memReservedGb !== "number" || !Number.isFinite(lease.memReservedGb) || lease.memReservedGb < 0))
        continue;
      if (alive(lease.pid)) leases.push(lease);
      else rmSync(path, { force: true });
    } catch {
      // half written or foreign: not a lease
    }
  }
  return leases;
}

/** A lock older than this was left by a process that died while claiming (a claim takes milliseconds). */
const STALE_LOCK_MS = 10_000;

/**
 * Runs `fn` while holding the folder's lock (a directory: mkdir is atomic). Reading the leases and writing one's own must be one step, or two runs
 * starting together both see the cores free and both take them all (formal/SlotLeases.tla). Without the lock after `waitMs`, it goes on anyway:
 * a slot count that is too high is better than a run that cannot start.
 */
function withLock<T>(dir: string, fn: () => T, waitMs = 2_000): T {
  const lock = join(dir, ".lock");
  const deadline = Date.now() + waitMs;
  let held = false;
  for (;;) {
    try {
      mkdirSync(dir, { recursive: true });
      mkdirSync(lock);
      held = true;
      break;
    } catch {
      try {
        if (Date.now() - statSync(lock).mtimeMs > STALE_LOCK_MS) rmSync(lock, { recursive: true, force: true });
      } catch {
        // gone in the meantime
      }
      if (Date.now() > deadline) break;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
  try {
    return fn();
  } finally {
    if (held) rmSync(lock, { recursive: true, force: true });
  }
}

/**
 * Takes up to `wanted` slots, leaving room for the cores and memory reserved by other live runs on this machine (at least one slot is always given).
 * `asked`: the user named the number, so only what other live runs hold limits it; the user knows the commands better than the profile does.
 */
export function claimSlots(
  wanted: number,
  runDir: string,
  options: {
    dir?: string;
    cores?: number;
    threadsPerJob?: number;
    memPerJobGb?: number;
    freeMemGb?: number;
    allocatableMemGb?: number;
    pid?: number;
    asked?: boolean;
  } = {},
): SlotClaim {
  const dir = options.dir ?? defaultLeaseDir();
  const pid = options.pid ?? process.pid;
  const cores = Number.isFinite(options.cores) ? Math.max(1, options.cores!) : availableParallelism();
  const safeWanted = Number.isFinite(wanted) ? Math.max(1, Math.floor(wanted)) : 1;
  const threadsPerJob = Number.isFinite(options.threadsPerJob) ? Math.max(1, Math.floor(options.threadsPerJob!)) : 1;
  const memPerJobGb = Number.isFinite(options.memPerJobGb) && options.memPerJobGb! > 0 ? options.memPerJobGb! : undefined;
  const freeMemGb = !options.asked && Number.isFinite(options.freeMemGb) ? Math.max(0, options.freeMemGb!) : undefined;
  const allocatableMemGb = Number.isFinite(options.allocatableMemGb) ? Math.max(0, options.allocatableMemGb!) : undefined;
  const name = `${pid}-${randomUUID().slice(0, 8)}-${runDir.replace(/[^A-Za-z0-9_.-]/g, "_").slice(-60)}.json`;
  const { others, heldCores, heldMemGb, slots } = withLock(dir, () => {
    const others = liveLeases(dir, name);
    const heldCores = others.reduce((sum, lease) => sum + (lease.coresReserved ?? lease.slots * Math.max(1, Math.floor(lease.threadsPerJob ?? 1))), 0);
    const heldMemGb = others.reduce((sum, lease) => sum + (lease.memReservedGb ?? 0), 0);
    const byCores = Math.floor(Math.max(0, cores - heldCores) / threadsPerJob);
    const byMem =
      memPerJobGb === undefined
        ? Number.POSITIVE_INFINITY
        : allocatableMemGb !== undefined
          ? Math.min(
              Math.floor(Math.max(0, allocatableMemGb - heldMemGb) / memPerJobGb),
              freeMemGb !== undefined ? Math.floor(Math.max(0, freeMemGb) / memPerJobGb) : Number.POSITIVE_INFINITY,
            )
          : freeMemGb !== undefined
            ? Math.floor(Math.max(0, freeMemGb - heldMemGb) / memPerJobGb)
            : Number.POSITIVE_INFINITY;
    const slots = options.asked && others.length === 0 ? safeWanted : Math.max(1, Math.min(safeWanted, byCores, byMem));
    const coresReserved = slots * threadsPerJob;
    try {
      writeFileSync(
        join(dir, name),
        JSON.stringify({
          pid,
          runDir,
          slots,
          threadsPerJob,
          coresReserved,
          ...(memPerJobGb !== undefined ? { memPerJobGb, memReservedGb: slots * memPerJobGb } : {}),
        } satisfies Lease),
      );
    } catch {
      // without a lease the other runs simply do not see this one
    }
    return { others, heldCores, heldMemGb, slots };
  });
  const memPart = heldMemGb > 0 ? ` and ${heldMemGb.toFixed(1)} GB RAM` : "";
  const note =
    slots < safeWanted
      ? others.length > 0
        ? `CPU slots: ${slots} instead of ${safeWanted}, because ${others.length} other run${others.length === 1 ? "" : "s"} on this machine hold${others.length === 1 ? "s" : ""} ${heldCores} of the ${cores} cores${memPart} (${others.map((lease) => lease.runDir).join(", ")}). Note: automatic recommendations assume one run per machine; pass --slots <N> to split slots explicitly.`
        : `CPU slots: ${slots} instead of ${safeWanted}, limited by host capacity (${cores} cores${freeMemGb !== undefined ? `, ${freeMemGb.toFixed(1)} GB allocatable RAM` : ""}).`
      : undefined;
  return { slots, note, release: () => rmSync(join(dir, name), { force: true }) };
}
