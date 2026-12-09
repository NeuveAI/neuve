import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config, HostConfigSchema } from "@ace/host/host-config";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import {
  err,
  type ExecutionEnv,
  FileError,
  ok,
} from "@earendil-works/pi-durable/env";
import { SOL_ROUTE } from "../../../packages/harness/src/route.ts";
import { codingWorkerSetup } from "../src/workspace-worker.ts";

// An isolated chat's bash spills inside its VM: capture must read it there, and a spill it can't
// keep must leave the call's own result and the capture of later calls in place.
test("a bash spill in an isolate is kept through its environment, and one capture can't keep is lost alone", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "workspace-worker-spill-"));
  let release: (() => Promise<void> | void) | undefined;
  try {
    const paths = {
      worktrees: join(scratch, "lanes"),
      state: join(scratch, "state"),
      captures: join(scratch, "captures"),
      cache: join(scratch, "cache"),
      bunCache: join(scratch, "bun-cache"),
      tmp: join(scratch, "tmp"),
      builds: join(scratch, "builds"),
      canonicalClone: join(scratch, "clone"),
    };
    const stateDirectory = join(paths.state, "channel");
    mkdirSync(stateDirectory, { recursive: true, mode: 0o700 });
    mkdirSync(paths.worktrees);
    const settings = HostConfigSchema.parse({
      home: paths.state,
      lanes: paths.worktrees,
      user: "person",
      port: 0,
      environment: {},
      worker: [process.execPath],
      model: { provider: "openai", modelId: SOL_ROUTE.model },
    });
    Object.assign(config, settings);
    Reflect.deleteProperty(config, "lanes");
    const worker = { sessionId: "channel", config: settings, stateDirectory };
    const setup = codingWorkerSetup({ paths }, SOL_ROUTE);
    release = await setup.openSource?.(worker);

    const full = new TextEncoder().encode("full output inside the VM\n");
    const reads: string[] = [];
    const sizes = new Map([
      ["/tmp/tmp-vm/pi-output-kept.log", full.byteLength],
      ["/tmp/tmp-vm/pi-output-huge.log", 32 * 1024 * 1024 + 1],
    ]);
    const env = {
      id: "isolate:neuve-test",
      fileInfo: async (path: string) =>
        sizes.has(path)
          ? ok({
              name: "out.log",
              path,
              kind: "file",
              size: sizes.get(path)!,
              mtimeMs: 0,
            })
          : err(new FileError("not_found", `${path} does not exist`, path)),
      readBinaryFile: async (path: string) => {
        reads.push(path);
        return ok(full);
      },
    } as unknown as ExecutionEnv;
    const bash = setup.tool!(worker, {
      name: "bash",
      description: "bash",
      parameters: {},
      execute: async (
        args: { spill: string },
        api: { diagnostic(value: unknown): void },
      ) => {
        api.diagnostic({
          severity: "info",
          code: "full_output",
          message: `Full output: ${args.spill}`,
        });
        return { content: [{ type: "text", text: `tail of ${args.spill}` }] };
      },
    } as unknown as ToolRegistration);
    const run = (callId: string, spill: string) =>
      (bash.execute as (...a: unknown[]) => Promise<unknown>)(
        { spill },
        { callId, conversationId: 1, env, diagnostic: () => {} },
        BACKGROUND_CONTEXT,
      );

    for (const [callId, spill] of [
      ["c1", "/tmp/tmp-vm/pi-output-missing.log"],
      ["c2", "/tmp/tmp-vm/pi-output-huge.log"],
      ["c3", "/tmp/tmp-vm/pi-output-kept.log"],
    ] as const)
      expect(await run(callId, spill)).toEqual({
        content: [{ type: "text", text: `tail of ${spill}` }],
      });

    expect(reads).toEqual(["/tmp/tmp-vm/pi-output-kept.log"]);
    const artifacts = readFileSync(
      join(stateDirectory, "capture", "events.jsonl"),
      "utf8",
    )
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).event)
      .filter((event) => event.type === "artifact");
    expect(artifacts).toMatchObject([
      { name: "bash-c3-full-output", size: full.byteLength },
    ]);
  } finally {
    await release?.();
    rmSync(scratch, { recursive: true, force: true });
  }
});
