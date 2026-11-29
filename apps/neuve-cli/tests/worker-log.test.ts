// Why: the worker log is what a person reads when a background job misbehaves, and a log entry that
// is a record must be printed with its fields.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "worker-log-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const repository = join(root, "repo");
const env = {
  ...process.env,
  HOME: join(root, "home"),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};
const git = (...args: string[]) => {
  const done = Bun.spawnSync(["git", "-C", repository, ...args], { env });
  if (done.exitCode !== 0) throw new Error(done.stderr.toString());
  return done.stdout.toString().trim();
};
const commit = (text: string) => {
  writeFileSync(join(repository, "notes.md"), text);
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "c");
  return git("rev-parse", "HEAD");
};

test("a commit preparation's manifest entry is logged with its fields", async () => {
  mkdirSync(repository, { recursive: true });
  mkdirSync(env.HOME);
  git("init", "-q");
  const parent = commit("# One\n\none\n");
  const oid = commit("# One\n\ntwo\n");
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      join(import.meta.dir, "../src/cli.ts"),
      "worker",
      "prepare-commit",
      "--repo",
      repository,
      "--oid",
      oid,
      "--tree",
      git("rev-parse", `${oid}^{tree}`),
      "--parent",
      parent,
    ],
    { env, stdout: "pipe", stderr: "pipe" },
  );
  const [code, out, errors] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expect(code, errors).toBe(0);
  expect(out).not.toContain("[object Object]");
  const entry = out
    .split("\n")
    .find((line) => line.includes("commit.prepare.manifest"));
  expect(entry ?? out).toContain(`"commit":"${oid}"`);
  expect(entry ?? out).toContain('"hunks":1');
}, 120_000);
