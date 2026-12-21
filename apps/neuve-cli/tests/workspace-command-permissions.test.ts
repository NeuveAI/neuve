import { expect, test } from "bun:test";
import { mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Account } from "@neuve/runtime";
import { chatRuntimeExtension } from "@neuve/harness/chat-runtime";
import { Effect } from "effect";
import { Fixture, OWNER } from "../../../packages/channel/tests/helpers.ts";
import {
  FakeRuntime,
  fixture,
} from "../../../packages/harness/tests/chat-runtime/fixture.ts";
import {
  completed,
  created,
  messageItem,
  sse,
} from "../../../packages/harness/tests/pi/providers/fixture.ts";
import {
  capabilities,
  openCodexSession,
  processLayer,
} from "../../../packages/runtime-codex/src/index.ts";
import { approvalRecords } from "../src/workspace-chat-runtime.ts";

const alias = "git -c alias.summary=status summary";
const computed = '"$(command -v touch)" computed';

// The parent is inside the disposable fixture, outside the ordinary work lane.
const commands = [
  "touch keep",
  "git add keep",
  "git rm -f keep",
  "rm -r keep",
  "mkdir build",
  "touch continued",
  undefined,
  "touch ../allowed",
  "touch ../denied",
  "nice touch wrapped",
  "touch ask",
  "touch red blue",
  'touch "red blue"',
  'rm -r "$(printf red)"',
  "rm -r r?d",
  "rm -r build/.?/keep",
  "cd build && rm -r ../keep",
  "test ! -e missing && touch blocked",
  "test ! -e missing-file && touch checked",
  alias,
  "git -c color.ui=false status --short",
  "touch after",
  undefined,
  "touch revoked",
  undefined,
  computed,
];
const program = Bun.which("codex");

/** The local Responses fixture supplies commands. The real Codex program decides what runs. */
function model(fullAccess: boolean) {
  let next = 0;
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (!request.url.endsWith("/responses")) return Response.json({});
      const cmd = commands[next++];
      const id = "resp_" + next;
      const items = cmd
        ? [
            {
              type: "response.output_item.done",
              output_index: 0,
              item: {
                type: "function_call",
                name: "exec_command",
                arguments: JSON.stringify(
                  !fullAccess && cmd === "touch ../allowed"
                    ? {
                        cmd,
                        sandbox_permissions: "require_escalated",
                        justification: "Run the local fixture?",
                      }
                    : { cmd },
                ),
                id: "fc_" + next,
                call_id: "call_" + next,
                status: "completed",
              },
            },
          ]
        : messageItem(0, "msg_done", "final_answer", "Done.");
      return sse([created(id), ...items, completed(id)]);
    },
  });
}

// The request card, recorded decisions and files must all agree, including after a refusal.
async function exercise(
  runtime: Awaited<ReturnType<typeof fixture>>,
  fullAccess: boolean,
) {
  const { name: provider, kind, models } = runtime.statuses.current()[0]!;
  if (!models?.[0]) throw new Error("Missing fixture model");
  const model = { provider, modelId: models[0].id };
  const owns = (id: string) => id === provider;
  const extension = chatRuntimeExtension(runtime.bridge, owns, approvalRecords);
  const channel = await Fixture.create({
    models: runtime.models,
    model,
    ownTools: (id) => owns(id) && kind === "chatgpt-subscription",
    extension: {
      extensions: extension.extensions,
      nonTurnModels: () => runtime.native,
      attach(harness, admission) {
        admission?.requestAttendance?.(owns);
        return extension.attach(harness, admission);
      },
    },
  });
  try {
    // A brand new channel must skip a default question without delaying useful work.
    const fresh = await channel.request<{ submission: number }>({
      op: "ask",
      model,
      author: OWNER,
      text: "Run the fixture with the defaults.",
      attended: false,
    });
    expect(
      await channel.request({ op: "wait", submission: fresh.submission }),
    ).toBe("done");
    const initial = await readdir(channel.lane.path);
    expect(initial).toContain("keep");
    expect(initial).toContain("continued");
    const decisions = () =>
      channel.log
        .filter((entry) => entry.event === "command.permission")
        .map((entry) => entry.fields?.decision);
    expect(decisions()).toEqual(["ask", "ask"]);
    await channel.request({
      op: "permissions",
      author: OWNER,
      permissions: {
        mode: fullAccess ? "full-access" : "ask",
        allow: [
          "touch ../allowed",
          "touch red blue",
          "rm -r r?d",
          "rm -r build/.?/keep",
          "cd build",
          "rm -r ../keep",
          "test ! -e *",
          "touch blocked",
          "touch checked",
          "git -c *",
          "touch after",
        ],
        deny: ["touch ../denied", "touch wrapped", "test ! -e missing"],
        ask: ["touch ask"],
      },
      previous: {
        isolated: false,
        shared: false,
        permissions: { mode: "default", allow: [], ask: [], deny: [] },
      },
    });
    const watch = await channel.watch({ op: "watch", approvals: true });
    try {
      const start = (text: string) =>
        channel.request<{ submission: number }>({
          op: "ask",
          model,
          author: OWNER,
          text,
          attended: fullAccess,
        });
      const answer = async (
        command: string,
        decision: "allow" | "deny",
        file?: string,
      ) => {
        const { requests } = await watch.until("approval-requests", (event) =>
          event.requests.some(
            (r) =>
              r.state.kind === "open" &&
              r.asked.kind === "command" &&
              r.asked.command === command,
          ),
        );
        const request = requests.find((r) => r.state.kind === "open")!;
        expect(request.asked).toMatchObject({ kind: "command", command });
        if (file) expect(await readdir(channel.lane.path)).not.toContain(file);
        await channel.request({
          op: "approval-answer",
          requestId: request.requestId,
          author: OWNER,
          decision,
        });
      };
      const { submission } = await start("Run the fixture.");
      if (fullAccess) {
        await answer("touch ask", "allow", "ask");
        await answer(alias, "deny");
      }
      expect(await channel.request({ op: "wait", submission })).toBe("done");
      expect(watch.of("approval-requests").at(-1)?.requests).toHaveLength(
        fullAccess ? 2 : 0,
      );
      const firstTurn = [
        "ask",
        "ask",
        "allow",
        "deny",
        "deny",
        "ask",
        "allow",
        fullAccess ? "allow" : "ask",
        "deny",
        "deny",
        "deny",
        "deny",
        "deny",
        "allow",
        "ask",
        "allow",
        "allow",
      ];
      expect(decisions()).toEqual(firstTurn);
      const files = await readdir(channel.lane.path);
      const parent = await readdir(join(channel.lane.path, ".."));
      expect(parent).toContain("allowed");
      expect(files).toContain("keep");
      expect(files).not.toContain("blocked");
      expect(files).toContain("checked");
      expect(files).toContain("red");
      expect(files).toContain("blue");
      expect(files.includes("red blue")).toBe(fullAccess);
      expect(files).toContain("after");
      expect(files).not.toContain("wrapped");
      expect(files.includes("ask")).toBe(fullAccess);
      expect(parent).not.toContain("denied");

      // The next turn must see a new denial even when the runtime can reuse its session.
      const permissions = (await channel.channel.info()).permissions!;
      await channel.request({
        op: "permissions",
        author: OWNER,
        previous: { isolated: false, shared: false, permissions },
        permissions: { ...permissions, mode: "ask", deny: ["touch *"] },
      });
      const next = await start("Continue.");
      expect(
        await channel.request({ op: "wait", submission: next.submission }),
      ).toBe("done");
      expect(decisions()).toEqual([...firstTurn, "deny"]);
      expect(await readdir(channel.lane.path)).not.toContain("revoked");

      if (fullAccess) {
        await channel.request({
          op: "permissions",
          author: OWNER,
          previous: {
            isolated: false,
            shared: false,
            permissions: (await channel.channel.info()).permissions!,
          },
          permissions: { mode: "full-access", allow: [], ask: [], deny: [] },
        });
        const last = await start("Run the command with no rules.");
        await answer(computed, "allow", "computed");
        expect(
          await channel.request({ op: "wait", submission: last.submission }),
        ).toBe("done");
        expect(decisions()).toEqual([...firstTurn, "deny", "ask"]);
        expect(await readdir(channel.lane.path)).toContain("computed");
      }
    } finally {
      await watch.stop();
    }
  } finally {
    await channel.dispose();
    await extension.close();
  }
}

test("a Claude subscription fixture using Ace's shell waits for the channel answer", async () => {
  const runtime = await fixture();
  try {
    runtime.fake.frames.push(
      ...commands.map((command, i) =>
        command === undefined
          ? { text: "Done." }
          : {
              calls: [
                { callId: "call-" + i, toolName: "bash", input: { command } },
              ],
            },
      ),
      { text: "Done." },
    );
    await exercise(runtime, true);
  } finally {
    await runtime.close();
  }
}, 30000);

for (const fullAccess of [false, true])
  test.skipIf(!program)(
    "Codex enforces shell rules under " +
      (fullAccess ? "Full access" : "an unattended channel allow rule"),
    async () => {
      const home = await realpath(
        await mkdtemp(join(tmpdir(), "neuve-command-")),
      );
      const server = model(fullAccess);
      try {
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
        const runtime = await fixture({
          channel: "one",
          accounts: [
            Account.parse({
              name: "codex",
              kind: "chatgpt-subscription",
              runtime: "codex",
              credential: { kind: "codex-home" },
            }),
          ],
          statusModels: [
            {
              id: "gpt-5.4",
              displayName: "GPT",
              description: "Local",
              supportsEffort: false,
              supportedEffortLevels: [],
            },
          ],
          runtimes: [
            {
              ...new FakeRuntime().shape,
              kind: "codex",
              continuation: ({ name }) => ({ runtime: "codex", key: name }),
              capabilities: () => Effect.succeed(capabilities),
              openSession: (account, policy, start) =>
                openCodexSession({
                  account: account.name,
                  program: program!,
                  codexHome: home,
                  cwd: policy.folder!,
                  environment: { HOME: home, PATH: process.env.PATH },
                  policy,
                  start,
                }).pipe(Effect.provide(processLayer)),
            },
          ],
        });
        try {
          await exercise(runtime, fullAccess);
        } finally {
          await runtime.close();
        }
      } finally {
        await server.stop(true);
        await rm(home, { recursive: true, force: true });
      }
    },
    30000,
  );
