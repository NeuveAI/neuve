import { expect, test } from "bun:test";
import { join } from "node:path";

// Why: the production SDK layer copies only the validated exit facts of a raw SDK rejection into
// `ClaudeSdkError`, never provider content or malformed fields. It runs in its own process, against
// a mocked SDK module, without launching Claude Code.
test("production sdkError copies only validated exit fields", async () => {
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      join(import.meta.dirname, "production-errors-fixture.ts"),
    ],
    { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
  );
  try {
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(stderr).toBe("");
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual({ passed: 9 });
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    await child.exited;
  }
});
