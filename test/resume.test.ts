import { mathModeWith } from "./support/math-mode-with.ts";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { JsonlFile } from "../src/jsonl.ts";
import { runTask } from "../src/orchestrator.ts";
import type { LedgerEntry } from "../src/records.ts";
import { provedAgents } from "./support/proofs.ts";
import { runLayout } from "../src/run-layout.ts";
import { loadState } from "../src/run-state.ts";
import { defineTask } from "../src/task.ts";
import { fakeVerifier } from "./support/fake-verifier.ts";
import { createScriptedModel } from "./support/scripted-model.ts";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "infinity-resume-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

async function waitFor(condition: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe("resume after a kill", () => {
  it("continues the same agents from their session files and proves", async () => {
    const runDir = join(root, "run");
    const layout = runLayout(runDir);
    const child = spawn(process.execPath, [join(import.meta.dirname, "support", "child-run.ts"), runDir, root], { stdio: "ignore" });
    const submitsSoFar = () => new JsonlFile<LedgerEntry>(layout.ledger).readAll().filter((entry) => entry.type === "result").length;
    // Any live agent can win after resume. Six submissions by the first agent
    // do not imply that a late starter has even written its first proof.
    try {
      await waitFor(() => {
        if (submitsSoFar() < 6) return false;
        const live = Object.keys(loadState(layout.state)?.ladder.live ?? {});
        return (
          live.length === 4 &&
          live.every((id) => {
            const file = layout.sessionFile(Number(id));
            return existsSync(file) && readFileSync(file, "utf8").includes("BAD");
          })
        );
      }, 30_000);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise((resolve) => child.once("exit", resolve));
        child.kill("SIGKILL");
        await exited;
      }
    }

    const killedState = loadState(layout.state);
    expect(killedState?.finished).toBeNull();
    const liveBefore = Object.keys(killedState?.ladder.live ?? {}).map(Number);
    expect(liveBefore.length).toBeGreaterThanOrEqual(2);
    const submitsBefore = submitsSoFar();

    const model = createScriptedModel({ hints: [], isGood: () => true });
    const task = defineTask({
      name: "kill test",
      tools: { kind: "lean", statement: "True" },
      agents: 4,
      model: { baseUrl: "x", apiKey: "x", model: "x", contextWindow: 1 },
      runsDir: root,
    });
    const outcome = await runTask(task, { createClient: () => model, mode: mathModeWith({ verifier: fakeVerifier }), runDir, resume: true });

    expect(outcome.reason).toBe("target");
    const ledger = new JsonlFile<LedgerEntry>(layout.ledger).readAll();
    expect(ledger.filter((entry) => entry.type === "result").length).toBeGreaterThan(submitsBefore);
    const resumed = ledger.filter((entry) => entry.type === "lifecycle" && entry.detail === "resumed").map((entry) => entry.agent);
    expect(resumed.sort()).toEqual(liveBefore.sort());
    const winner = provedAgents(runDir)[0] ?? 0;
    expect(liveBefore).toContain(winner);
    // the session of the winner holds both lives of the agent: the work before the kill and after it
    const history = readFileSync(layout.sessionFile(winner), "utf8");
    expect(history).toContain("BAD");
    expect(history).toContain("GOOD");
  }, 60_000);
});
