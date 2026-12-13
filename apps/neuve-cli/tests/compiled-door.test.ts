import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runProcess } from "../../../packages/harness/tests/fixtures/process.ts";

const root = mkdtempSync(join(tmpdir(), "compiled-door-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

// Source tests have the hook on disk, so only a compiled build shows whether the door's check reaches the release.
test("the compiled door accepts only the chat's own ref", async () => {
  const fixture = join(import.meta.dir, "fixtures/compiled-door.ts");
  const binary = join(root, "door");
  const build = await runProcess(
    [process.execPath, "build", "--compile", fixture, "--outfile", binary],
    { timeout: 60_000 },
  );
  expect(build.exitCode, build.stderr.toString()).toBe(0);
  const result = await runProcess([binary, root], {
    env: {
      PATH: process.env.PATH,
      TMPDIR: root,
      HOME: root,
      XDG_CONFIG_HOME: root,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "agent",
      GIT_AUTHOR_EMAIL: "agent@isolate.invalid",
      GIT_COMMITTER_NAME: "agent",
      GIT_COMMITTER_EMAIL: "agent@isolate.invalid",
    },
    timeout: 30_000,
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
}, 100_000);
