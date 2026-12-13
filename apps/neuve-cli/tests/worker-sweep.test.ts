// Why: the sweep runs every five minutes, so logging idle repositories buries worker failures.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Registry } from "@neuve/records-core";

const root = mkdtempSync(join(tmpdir(), "worker-sweep-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const sweep = async (...repositories: string[]) => {
  const home = mkdtempSync(join(root, "home-"));
  const env = {
    ...process.env,
    HOME: home,
    XDG_STATE_HOME: join(home, "state"),
  };
  const registry =
    process.platform === "darwin"
      ? Registry.registryPath(home)
      : join(env.XDG_STATE_HOME, "neuve/repositories.json");
  mkdirSync(dirname(registry), { recursive: true });
  writeFileSync(
    registry,
    JSON.stringify({
      version: 1,
      repositories: repositories.map((repository) => ({
        repository,
        store: join(repository, ".git/neuve"),
      })),
    }),
  );
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      join(import.meta.dir, "../src/cli.ts"),
      "worker",
      "sweep",
    ],
    { env, stdout: "pipe", stderr: "pipe" },
  );
  const [code, out, errors] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expect(code, errors).toBe(0);
  expect(errors).toBe("");
  return out;
};

test("sweep is silent for missing and idle repositories", async () => {
  const idle = join(root, "idle");
  mkdirSync(join(idle, ".git/neuve"), { recursive: true });
  expect(await sweep(join(root, "missing"), idle)).toBe("");
});

test("sweep is silent for an empty registry", async () => {
  expect(await sweep()).toBe("");
});

test("sweep reports only the repository whose store cannot be read", async () => {
  const broken = join(root, "broken");
  const store = join(broken, ".git/neuve");
  mkdirSync(store, { recursive: true });
  writeFileSync(join(store, "records.sqlite"), "not a SQLite database");
  const out = await sweep(join(root, "missing"), broken);
  expect(out.trimEnd().split("\n")).toHaveLength(1);
  expect(out).toContain(` sweep ${broken}: 0 spool file(s), 0 job(s); error `);
  expect(out).toMatch(/; error \S.+\n$/);
});
