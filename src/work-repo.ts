import { execFile } from "node:child_process";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const GIT_IDENTITY = ["-c", "user.name=infinity-agent", "-c", "user.email=agent@infinity.invalid", "-c", "commit.gpgsign=false"];

async function git(dir: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", [...GIT_IDENTITY, ...args], {
    cwd: dir,
    maxBuffer: 10 * 1024 * 1024,
    // the user's own settings stay out: a global ignore list would leave results out of the commit without a word, a global hook would stop it
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  });
  return stdout.trim();
}

/** Verifies `git` is executable in PATH before starting agents so a missing binary fails fast instead of triggering an infinite worker retry loop. */
export async function assertGitAvailable(env?: NodeJS.ProcessEnv): Promise<void> {
  try {
    await execFileAsync("git", ["--version"], env ? { env } : undefined);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") {
      throw new Error("git is required to run agents, but 'git' was not found in PATH");
    }
    throw error;
  }
}

/** Makes `dir` a Git repository on branch main (safe to call again). */
export async function initWorkRepo(dir: string): Promise<void> {
  await git(dir, ["init", "--quiet", "--initial-branch=main"]);
}

/** One look at the repository: the current commit (undefined when there is none yet) and whether anything is not committed. */
async function look(dir: string): Promise<{ head: string | undefined; changed: boolean }> {
  const lines = (await git(dir, ["status", "--porcelain=v2", "--branch", "--untracked-files=normal", "--ignore-submodules=dirty"])).split("\n");
  const oid = lines.find((line) => line.startsWith("# branch.oid "))?.slice("# branch.oid ".length);
  return { head: oid === "(initial)" ? undefined : oid, changed: lines.some((line) => line !== "" && !line.startsWith("#")) };
}

/**
 * Commits everything in `dir`, if there is anything: `commit` is the new commit, `head` the current one either way.
 * It runs after every reply of every agent, so a turn that changed nothing starts one program only.
 */
export async function saveWork(dir: string, message: string): Promise<{ commit?: string; head: string | undefined }> {
  const before = await look(dir);
  if (!before.changed) return { head: before.head };
  await git(dir, ["add", "--all"]);
  try {
    await git(dir, ["commit", "--quiet", "--message", message]);
  } catch (error) {
    // what looked like a change can be none once it is staged (a file added and then deleted)
    const after = await look(dir);
    if (after.changed) throw error;
    return { head: after.head };
  }
  const commit = await git(dir, ["rev-parse", "HEAD"]);
  return { commit, head: commit };
}

/** Commits everything in `dir`. Returns the new commit id, or undefined when nothing changed. */
export async function commitAll(dir: string, message: string): Promise<string | undefined> {
  return (await saveWork(dir, message)).commit;
}

/** The id of the current commit, or undefined when the repository has none yet. */
export async function headCommit(dir: string): Promise<string | undefined> {
  try {
    return await git(dir, ["rev-parse", "HEAD"]);
  } catch {
    return undefined;
  }
}

/** What a work directory starts with. */
export interface WorkDirContents {
  /** Name -> content; put in read-only. */
  files: Record<string, string>;
  /** Name -> absolute target of a symbolic link; kept out of Git. */
  links?: Record<string, string> | undefined;
  /** More lines for `.gitignore`. */
  gitignore?: string[] | undefined;
}

/** Exposes a read-only shared path inside `workDir`: hardlinks files (zero-copy, stays inside `workDir` for confined file tools) and falls back to symlinks across filesystems. */
function linkShared(target: string, dest: string): void {
  try {
    const info = lstatSync(target);
    if (info.isDirectory()) {
      mkdirSync(dest, { recursive: true });
      for (const entry of readdirSync(target)) linkShared(join(target, entry), join(dest, entry));
      return;
    }
    if (info.isFile()) {
      linkSync(target, dest);
      return;
    }
  } catch {
    // Fall back to symlink when target is missing, special, or on a different filesystem.
  }
  symlinkSync(target, dest);
}

/** Creates the work directory as a Git repository holding read-only copies of the given files, and commits them as "start". Safe to repeat on resume. */
export async function createWorkDir(workDir: string, contents: WorkDirContents): Promise<void> {
  mkdirSync(workDir, { recursive: true });
  if (existsSync(join(workDir, ".git"))) return;
  for (const [name, content] of Object.entries(contents.files)) {
    const path = join(workDir, name);
    writeFileSync(path, content);
    chmodSync(path, 0o444);
  }
  for (const [name, target] of Object.entries(contents.links ?? {})) linkShared(target, join(workDir, name));
  const ignored = [...Object.keys(contents.links ?? {}), ...(contents.gitignore ?? [])];
  if (ignored.length > 0) writeFileSync(join(workDir, ".gitignore"), `${ignored.join("\n")}\n`);
  await initWorkRepo(workDir);
  await commitAll(workDir, "start");
}
