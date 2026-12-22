// Every reply of every agent ends in a commit check, so each program it starts is multiplied by agents and replies (perf/agents.ts: 4.7 for a reply before this).
import type { ChildProcess } from "node:child_process";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { commitAll, headCommit, initWorkRepo, saveWork } from "../src/work-repo.ts";

let dir: string;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "inf-git-count-"));
  await initWorkRepo(dir);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function programsOf(work: () => Promise<unknown>): Promise<number> {
  const seen: ChildProcess[] = [];
  const listen = (message: unknown) => void seen.push((message as { process: ChildProcess }).process);
  subscribe("child_process", listen);
  try {
    await work();
  } finally {
    unsubscribe("child_process", listen);
  }
  return seen.length;
}

it("a turn that changed nothing starts one program, and that one also says which commit is current", async () => {
  writeFileSync(join(dir, "a.txt"), "1");
  const first = await commitAll(dir, "one");
  let saved: Awaited<ReturnType<typeof saveWork>> | undefined;
  expect(await programsOf(async () => (saved = await saveWork(dir, "two")))).toBe(1);
  expect(saved).toEqual({ head: first });
});

it("a turn with a change starts four at most, and its commit is the current one", async () => {
  writeFileSync(join(dir, "a.txt"), "1");
  let saved: Awaited<ReturnType<typeof saveWork>> | undefined;
  expect(await programsOf(async () => (saved = await saveWork(dir, "one")))).toBeLessThanOrEqual(4);
  expect(saved?.commit).toMatch(/^[0-9a-f]{40}$/);
  expect(saved?.head).toBe(saved?.commit);
  expect(await headCommit(dir)).toBe(saved?.commit);
});

it("an empty repository has no commit", async () => {
  expect(await saveWork(dir, "nothing")).toEqual({ head: undefined });
});

it("a file the agent staged and then deleted leaves nothing to commit, and that is not an error", async () => {
  writeFileSync(join(dir, "a.txt"), "1");
  const first = await commitAll(dir, "one");
  writeFileSync(join(dir, "gone.txt"), "x");
  execFileSync("git", ["add", "gone.txt"], { cwd: dir });
  rmSync(join(dir, "gone.txt"));
  expect(await saveWork(dir, "two")).toEqual({ head: first });
});

it("a commit the agent made itself is the current one", async () => {
  writeFileSync(join(dir, "a.txt"), "1");
  await commitAll(dir, "one");
  writeFileSync(join(dir, "a.txt"), "2");
  execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@localhost", "commit", "-qam", "own"], { cwd: dir });
  const saved = await saveWork(dir, "two");
  expect(saved).toEqual({ head: await headCommit(dir) });
});

it("a user's Git setting that hides new files does not hide them from the commit", async () => {
  execFileSync("git", ["config", "status.showUntrackedFiles", "no"], { cwd: dir });
  writeFileSync(join(dir, "new.txt"), "1");
  expect((await saveWork(dir, "one")).commit).toBeDefined();
  expect(execFileSync("git", ["ls-files"], { cwd: dir, encoding: "utf8" })).toContain("new.txt");
});

it("a repository inside the work directory (a clone that running it has changed) does not stop the commits", async () => {
  const inner = (name: string, args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", ...args], { cwd: join(dir, name) });
  mkdirSync(join(dir, "clone"));
  inner("clone", ["init", "-q"]);
  writeFileSync(join(dir, "clone/a.py"), "1");
  inner("clone", ["add", "."]);
  inner("clone", ["commit", "-qm", "x"]);
  writeFileSync(join(dir, "answer.txt"), "1");
  const first = await saveWork(dir, "one");
  expect(first.commit).toBeDefined();
  writeFileSync(join(dir, "clone/a.py"), "2"); // running it left it changed
  writeFileSync(join(dir, "clone/new.py"), "2");
  expect(await saveWork(dir, "two")).toEqual({ head: first.commit });
  writeFileSync(join(dir, "answer.txt"), "2");
  expect((await saveWork(dir, "four")).commit).toBeDefined();
  expect(execFileSync("git", ["show", "HEAD:answer.txt"], { cwd: dir, encoding: "utf8" })).toBe("2");
});

it("the user's own Git settings (ignored files, hooks) do not reach the agents' commits", async () => {
  const home = mkdtempSync(join(tmpdir(), "inf-git-home-"));
  writeFileSync(join(home, "ignore"), "*.csv\n");
  writeFileSync(join(home, "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  writeFileSync(join(home, "config"), `[core]\n  excludesFile = ${home}/ignore\n  hooksPath = ${home}\n`);
  const before = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = join(home, "config");
  try {
    writeFileSync(join(dir, "predictions.csv"), "1");
    expect((await saveWork(dir, "one")).commit).toBeDefined();
    expect(execFileSync("git", ["ls-files"], { cwd: dir, encoding: "utf8" })).toContain("predictions.csv");
  } finally {
    if (before === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = before;
    rmSync(home, { recursive: true, force: true });
  }
});
