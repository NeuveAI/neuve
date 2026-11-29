import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCheckedGraph } from "../scripts/check-graph.ts";

const folders: string[] = [];
afterEach(async () => {
  for (const folder of folders.splice(0))
    await rm(folder, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => {
  const result = Bun.spawnSync(
    [
      "git",
      "-c",
      "user.name=fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "protocol.file.allow=always",
      ...args,
    ],
    {
      cwd,
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
};

test("the Graph check refuses a submodule whose HEAD is not the commit's gitlink, naming the fix", async () => {
  const root = await mkdtemp(join(tmpdir(), "check-graph-"));
  folders.push(root);
  const sub = join(root, "sub");
  const repo = join(root, "repo");
  await mkdir(join(sub, "cmd/entire-graph"), { recursive: true });
  await mkdir(repo);
  git(sub, "init", "-q");
  await writeFile(join(sub, "go.mod"), "module fixture\n");
  await writeFile(join(sub, "cmd/entire-graph/main.go"), "package main\n");
  git(sub, "add", ".");
  git(sub, "commit", "-qm", "one");
  git(repo, "init", "-q");
  git(repo, "submodule", "add", sub, "apps/neuve-graph");
  git(repo, "commit", "-qm", "pointer");
  const checkout = join(repo, "apps/neuve-graph");
  await writeFile(join(checkout, "go.mod"), "module fixture/two\n");
  git(checkout, "commit", "-qam", "two");
  const refusal = buildCheckedGraph(repo);
  await expect(refusal).rejects.toThrow("does not match HEAD's gitlink");
  await expect(refusal).rejects.toThrow(
    "git submodule update --init --recursive -- apps/neuve-graph",
  );
});
