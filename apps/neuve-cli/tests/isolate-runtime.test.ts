import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isolateState,
  isolateSteps,
  kataState,
  linuxIsolation,
} from "../src/isolate-runtime.ts";
import { runSteps } from "../src/setup-steps.ts";
import { plainScreen } from "../src/terminal.ts";

// The workspace chooses where new chats run. Installing Docker alone must never select isolates.
test("Linux needs KVM and a Kata shim on the local engine, even with Docker on PATH", async () => {
  const bin = await mkdtemp(join(tmpdir(), "kata-"));
  try {
    const kvm = join(bin, "kvm");
    expect(kataState(bin, kvm)).toBe("no-kvm");
    await writeFile(kvm, "");
    expect(kataState(bin, kvm)).toBe("absent");
    const probe = async (result: string) => {
      await writeFile(
        join(bin, "docker"),
        `#!/bin/sh
[ "$*" = '--host=unix:///var/run/docker.sock info --format {{json .Runtimes.kata}}' ] || exit 1
${result}
`,
        { mode: 0o755 },
      );
      return kataState(bin, kvm);
    };
    expect(await probe("exit 1")).toBe("stopped");
    expect(await probe("echo permission denied >&2; exit 1")).toBe("denied");
    expect(await probe("echo null")).toBe("no-kata");
    expect(await probe(`echo '{"path":"runc"}'`)).toBe("no-kata");
    expect(await probe("echo '[]'")).toBe("no-kata");
    expect(await probe("echo '{}'")).toBe("ready");
    expect(linuxIsolation("no-kata")).toContain("host worktrees");
  } finally {
    await rm(bin, { recursive: true, force: true });
  }
});

test("only a lasting decision retries a stopped Docker service before leaving isolates", () => {
  let attempts = 0;
  const probe = () =>
    ++attempts === 3 ? ("ready" as const) : ("stopped" as const);
  expect(isolateState("", true, "linux", probe, 0)).toBe("stopped");
  expect(attempts).toBe(1);
  attempts = 0;
  expect(isolateState("", false, "linux", probe, 0)).toBe("ready");
  expect(attempts).toBe(3);
  attempts = 0;
  expect(
    isolateState(
      "",
      false,
      "linux",
      () => {
        attempts++;
        return "no-kata";
      },
      0,
    ),
  ).toBe("no-kata");
  expect(attempts).toBe(1);
});

test("Linux upgrade replaces the skipped Apple offer with a non-privileged Kata check once", async () => {
  const root = await mkdtemp(join(tmpdir(), "isolate-upgrade-"));
  try {
    const record = join(root, "steps.json");
    await writeFile(
      record,
      JSON.stringify({
        schemaVersion: 1,
        steps: {
          "apple-container": {
            appliedAt: "2026-12-01",
            by: "0.3.21",
            outcome: "considered",
          },
        },
      }),
    );
    const screen = plainScreen(async () => {});
    const upgrade = () =>
      runSteps({
        steps: isolateSteps(screen, "linux"),
        record,
        mode: "upgrade",
        where: "this machine",
        version: "0.4.0",
        screen,
      });
    expect((await upgrade()).changed).toEqual([
      "apple-container",
      "linux-kata",
    ]);
    expect((await Bun.file(record).json()).steps["linux-kata"].outcome).toBe(
      "checked",
    );
    expect((await upgrade()).changed).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.skipIf(
  process.platform !== "linux" || process.env.NEUVE_TEST_MICROVM !== "1",
)("the workspace recognizes the local Kata registration", () => {
  expect(isolateState(process.env.PATH ?? "", true)).toBe("ready");
});
