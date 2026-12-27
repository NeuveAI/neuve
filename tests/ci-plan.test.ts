import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ciPlan } from "../scripts/ci-plan.ts";

const folders: string[] = [];
afterEach(async () => {
  for (const folder of folders.splice(0))
    await rm(folder, { recursive: true, force: true });
});

const both = { test: "bun test", typecheck: "tsc --noEmit" };

const checkout = async (packages: Record<string, object>) => {
  const root = await mkdtemp(join(tmpdir(), "ci-plan-"));
  folders.push(root);
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({ workspaces: ["apps/*", "packages/*"] }),
  );
  for (const [path, manifest] of Object.entries(packages)) {
    await mkdir(join(root, path), { recursive: true });
    await writeFile(join(root, path, "package.json"), JSON.stringify(manifest));
  }
  return root;
};

test("the plan runs each checked package's tests, browser tests, typecheck and lint, holding Mac-only tests off Linux", async () => {
  const root = await checkout({
    "packages/records-core": { name: "@neuve/records-core", scripts: both },
    "apps/neuve-cli": { name: "@neuve/cli", scripts: both },
    "apps/neuve-host": { name: "@ace/host", scripts: both },
    "apps/web": {
      name: "web",
      scripts: {
        test: "bun test",
        "test:browser": "bun test browser",
        lint: "eslint",
      },
    },
    "packages/graph": { name: "@neuve/graph", scripts: both },
    "packages/other": { name: "other", scripts: both },
    "packages/runtime": { name: "@neuve/runtime", scripts: { typecheck: "" } },
  });
  const cli = [
    "--timeout",
    "15000",
    "--test-name-pattern",
    "^(?!(?:the worker this build starts loads neither the project's.*)$).*$",
  ];
  const records = [
    "--timeout",
    "15000",
    "--test-name-pattern",
    "^(?!(?:a process that can only read an older store.*)$).*$",
  ];
  const web = [
    "--test-name-pattern",
    "^(?!(?:the web app and the CLI freeze the same run key.*)$).*$",
  ];
  const run = (...args: string[]) => ["bun", "--no-env-file", "run", ...args];
  expect(await ciPlan(root)).toEqual([
    {
      id: "test-root",
      cwd: ".",
      command: run(
        "test:root",
        "--test-name-pattern",
        "^(?!the generated protocol preserves SDK and native types).*$",
      ),
    },
    { id: "typecheck-root", cwd: ".", command: run("typecheck:root") },
    { id: "lint-root", cwd: ".", command: run("lint:root") },
    {
      id: "test-neuve-cli",
      cwd: "apps/neuve-cli",
      command: run("test", ...cli),
      testArguments: cli,
    },
    {
      id: "typecheck-neuve-cli",
      cwd: "apps/neuve-cli",
      command: run("typecheck"),
    },
    {
      id: "test-ace-host",
      cwd: "apps/neuve-host",
      command: run(
        "test",
        "--test-name-pattern",
        "^(?!(?:a closed channel backs up and restores with its WAL gone.*)$).*$",
      ),
      testArguments: [
        "--test-name-pattern",
        "^(?!(?:a closed channel backs up and restores with its WAL gone.*)$).*$",
      ],
    },
    {
      id: "typecheck-ace-host",
      cwd: "apps/neuve-host",
      command: run("typecheck"),
    },
    {
      id: "test-web",
      cwd: "apps/web",
      command: run("test", ...web),
      testArguments: web,
    },
    { id: "test-browser-web", cwd: "apps/web", command: run("test:browser") },
    { id: "lint-web", cwd: "apps/web", command: run("lint") },
    {
      id: "test-neuve-records-core",
      cwd: "packages/records-core",
      command: run("test", ...records),
      testArguments: records,
    },
    {
      id: "typecheck-neuve-records-core",
      cwd: "packages/records-core",
      command: run("typecheck"),
    },
    {
      id: "check-ace",
      cwd: ".",
      command: ["bun", "--no-env-file", "./scripts/check-ace.ts"],
    },
    {
      id: "check-lookups",
      cwd: ".",
      command: ["bun", "--no-env-file", "./scripts/check-source-lookups.ts"],
    },
  ]);
  const held = new RegExp(cli[3]!);
  expect(
    held.test(
      "the worker this build starts loads neither the project's environment nor config",
    ),
  ).toBe(false);
  expect(held.test("the worker this build starts")).toBe(true);
});
