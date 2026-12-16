import { expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountName, TurnLimit } from "@neuve/runtime";
import { Effect, Stream } from "effect";
import { processLayer } from "../src/production.ts";
import { openCodexSession } from "../src/session.ts";

const program = Bun.which("codex");

/** A local Responses endpoint supplies only the two calls. The real app server decides what runs. */
function model(fullAccess: boolean) {
  const commands = ["touch allowed", "touch denied"];
  let next = 0;
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (!request.url.endsWith("/responses")) return Response.json({});
      const cmd = commands[next++];
      const id = "resp_" + next;
      const item = cmd
        ? {
            type: "function_call",
            name: "exec_command",
            arguments: JSON.stringify(
              fullAccess
                ? { cmd }
                : {
                    cmd,
                    sandbox_permissions: "require_escalated",
                    justification: "Run the local fixture?",
                  },
            ),
            id: "fc_" + next,
            call_id: "call_" + next,
            status: "completed",
          }
        : {
            type: "message",
            role: "assistant",
            id: "msg_done",
            status: "completed",
            content: [{ type: "output_text", text: "Done.", annotations: [] }],
          };
      const events = [
        {
          type: "response.created",
          response: { id, status: "in_progress", output: [] },
        },
        { type: "response.output_item.done", output_index: 0, item },
        {
          type: "response.completed",
          response: { id, status: "completed", output: [item] },
        },
      ];
      return new Response(
        events
          .map(
            (event) =>
              "event: " +
              event.type +
              "\ndata: " +
              JSON.stringify(event) +
              "\n\n",
          )
          .join(""),
        { headers: { "Content-Type": "text/event-stream" } },
      );
    },
  });
}

// Codex must check commands both when a grant is needed and when it would run one without asking.
for (const fullAccess of [false, true])
  test.skipIf(!program)(
    "Codex checks unattended commands under " +
      (fullAccess ? "Full access" : "a channel allow rule"),
    async () => {
      const home = await realpath(
        await mkdtemp(join(tmpdir(), "neuve-command-")),
      );
      const cwd = join(home, "work");
      const server = model(fullAccess);
      try {
        await mkdir(cwd);
        await writeFile(
          join(home, "config.toml"),
          [
            'model_provider="fixture"',
            'model="gpt-5.4"',
            "features.apps=false",
            "features.plugins=false",
            "features.remote_plugin=false",
            'model_providers.fixture={name="Fixture",base_url="http://127.0.0.1:' +
              server.port +
              '/v1",wire_api="responses",supports_websockets=false}',
          ].join("\n"),
        );
        const checked: string[] = [];
        const requested: string[] = [];
        const result = await Effect.runPromise(
          Effect.gen(function* () {
            const session = yield* openCodexSession({
              account: AccountName.parse("codex"),
              program: program!,
              codexHome: home,
              cwd,
              environment: { HOME: home, PATH: process.env.PATH },
              start: { kind: "new" },
              policy: {
                systemPrompt: "Local command fixture",
                tools: [],
                approvalPolicy: "allow",
                turnLimit: TurnLimit.parse(4),
                commands: {
                  fullAccess,
                  hasAllow: !fullAccess,
                  allows: (command) => {
                    if (command !== "touch allowed") requested.push(command);
                    return command.includes("touch allowed");
                  },
                  check: async (command) => {
                    checked.push(command);
                    return command === "touch allowed"
                      ? undefined
                      : "Blocked by the channel.";
                  },
                },
              },
            });
            yield* session.startTurn({
              turnId: "test",
              message: "Run the fixture.",
              workspace: { access: "write", folder: cwd },
            });
            return yield* session.events.pipe(
              Stream.filter((event) => event.type === "turn.finished"),
              Stream.runHead,
            );
          }).pipe(
            Effect.scoped,
            Effect.provide(processLayer),
            Effect.timeout("25 seconds"),
          ),
        );
        expect(result).toMatchObject({
          value: { outcome: { status: "completed" } },
        });
        expect(checked).toEqual(["touch allowed", "touch denied"]);
        expect(requested).toEqual(
          fullAccess ? [] : [expect.stringContaining("touch allowed")],
        );
        expect(await readdir(cwd)).toEqual(["allowed"]);
      } finally {
        await server.stop(true);
        await rm(home, { recursive: true, force: true });
      }
    },
    30000,
  );
