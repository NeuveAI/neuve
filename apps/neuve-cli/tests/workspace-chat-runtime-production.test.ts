import "../../neuve-host/tests/fixtures/memory-secrets.ts";
import { expect, test, spyOn } from "bun:test";
import { z } from "zod";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import * as fs from "node:fs";
import { join, basename } from "node:path";
import { tmpdir } from "node:os";
import * as os from "node:os";
import { Effect, Option, Stream } from "effect";
import {
  AccountName,
  DEFAULT_ACCOUNTS,
  AccountStore,
  TurnLimit,
  type Account,
  type SignInState,
} from "@neuve/runtime";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
  MemoryStorage,
  ROOT_CONVERSATION_ID,
  type Harness,
} from "@earendil-works/pi-durable";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { HostConfigSchema, config } from "@ace/host/host-config";
import {
  emptyRouting,
  endpointRef,
  type Endpoint,
} from "@neuve/runtime/routing";
import { configureRuntime, runtimeHooks } from "@ace/host/runtime-hooks";
import { installEndpoints } from "../../neuve-host/src/endpoint.ts";
import type { WorkerContext } from "@ace/host/worker-runtime";
import {
  Channel,
  type Build,
  type Event,
  type ModelRef,
  type Plan,
  type Request,
} from "@ace/channel";
import {
  claudeDefaultModel,
  productionChatSources,
  workspaceChatModels,
  workspaceChatRuntime,
} from "../src/workspace-chat-runtime.ts";
import { SOL_ROUTE } from "../../../packages/harness/src/route.ts";
import { settingsRoute } from "../../../packages/harness/src/request.ts";
import { Settings } from "../../../packages/harness/src/settings.ts";
import { routeCodingDefaults } from "../src/workspace-models.ts";
import { defaultClaudeWorkingFolder } from "@neuve/harness/runtimes";
import { PI_TRANSITION_STORAGE_PROFILE } from "../../../scripts/pi-storage.ts";
import {
  assistant,
  result,
  textDelta,
} from "../../../packages/runtime-claude/tests/frames.ts";
import {
  account as fakeAccount,
  fixture,
  until,
} from "../../../packages/harness/tests/chat-runtime/fixture.ts";
import {
  completed,
  created,
  messageItem,
  sse,
  tokenCommand,
} from "../../../packages/harness/tests/pi/providers/fixture.ts";
import {
  openCaptureJournal,
  readCaptureLosses,
} from "../../../packages/harness/src/pi/capture/journal.ts";
import {
  hostBudget,
  localBudget,
} from "../../../packages/harness/src/budget/local.ts";
import {
  git,
  until as waitForChannel,
} from "../../../packages/channel/tests/helpers.ts";

// The host's config is one object for the whole test process, and other test files fill it too:
// each test here replaces every field rather than merging into what an earlier file left.
const replaceConfig = (next: typeof config) => {
  for (const key of Object.keys(config)) Reflect.deleteProperty(config, key);
  Object.assign(config, next);
};

const MarkerEvent = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("started"),
    pid: z.number().int(),
    cwd: z.string(),
    folder: z.string().optional(),
    hasOAuthToken: z.boolean(),
    poolsHeld: z.string().optional(),
  }),
  z.object({ type: z.literal("exited"), pid: z.number().int() }),
  z.object({
    type: z.literal("control"),
    subtype: z.string(),
    mcpServers: z.array(z.string()).optional(),
  }),
  z.object({
    type: z.literal("prompt"),
    pid: z.number().int(),
    content: z.union([
      z.string(),
      z.array(z.object({ type: z.literal("text"), text: z.string() })),
    ]),
  }),
]);
const markerEvents = (path: string) =>
  readFileSync(path, "utf8")
    .split("\n")
    .slice(0, -1)
    .map((line) => MarkerEvent.parse(JSON.parse(line)));

function temporary() {
  const root = mkdtempSync(join(tmpdir(), "chat-production-"));
  const home = join(root, "home");
  mkdirSync(home, { mode: 0o700 });
  return {
    root,
    home,
    close: () => rmSync(root, { recursive: true, force: true }),
  };
}

function saveStatus(
  home: string,
  account: Account,
  signIn: SignInState,
  models: ReadonlyArray<Record<string, unknown>> = [
    { id: "default", displayName: "Test default", description: "Fake model" },
  ],
) {
  const path = AccountStore.statusesPath(home);
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  writeFileSync(
    path,
    JSON.stringify({
      version: 1,
      accounts: [
        {
          name: account.name,
          kind: account.kind,
          identity:
            "folder" in account.credential && account.credential.folder
              ? basename(account.credential.folder)
              : account.name,
          signIn,
          checkedAt: "2025-01-01T00:00:00.000Z",
          limits: [],
          models,
        },
      ],
    }),
    { mode: 0o600 },
  );
}

function fakeClaude(root: string, holdBuilds = false) {
  const executable = join(root, "fake-claude");
  const marker = join(root, "fake-marker.jsonl");
  const reply = assistant(undefined, "Reply from the fake Claude executable");
  writeFileSync(
    executable,
    `#!${process.execPath}
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const marker = ${JSON.stringify(marker)};
const record = (event) => appendFileSync(marker, JSON.stringify(event) + '\\n');
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
const mcpFlag = process.argv.indexOf('--mcp-config');
const stdioServers = mcpFlag < 0 ? [] : Object.keys(JSON.parse(process.argv[mcpFlag + 1]).mcpServers);
record({type:'started', pid:process.pid, cwd:process.cwd(), folder:process.env.CLAUDE_CONFIG_DIR, hasOAuthToken:process.env.CLAUDE_CODE_OAUTH_TOKEN !== undefined, poolsHeld:process.env.NEUVE_POOLS_HELD});
process.on('SIGTERM', () => process.exit(0));
process.on('exit', () => record({type:'exited', pid:process.pid}));
const session = process.argv[process.argv.indexOf('--session-id') + 1];
for await (const line of createInterface({input:process.stdin})) {
  const message = JSON.parse(line);
  if (message.type === 'control_request') {
    const {subtype, sdkMcpServers} = message.request;
    record({type:'control', subtype, mcpServers:subtype === 'initialize' ? [...stdioServers, ...(sdkMcpServers ?? [])] : undefined});
    send({type:'control_response', response:{subtype:'success', request_id:message.request_id, response:message.request.subtype === 'initialize' ? {
      commands:[], agents:[], account:{tokenSource:process.env.CLAUDE_CODE_OAUTH_TOKEN === undefined ? 'none' : 'CLAUDE_CODE_OAUTH_TOKEN'},
      models:[{value:'default', displayName:'Test default', description:'Fake model'}]
    } : {}}});
  } else if (message.type === 'user') {
    record({type:'prompt', pid:process.pid, content:message.message.content});
    if (${holdBuilds} && JSON.stringify(message.message.content).includes('Approved plan')) continue;
    send({type:'rate_limit_event', rate_limit_info:{status:'allowed_warning', rateLimitType:'five_hour', utilization:0.9, resetsAt:2000000000}, uuid:crypto.randomUUID(), session_id:session});
    send({...${JSON.stringify(textDelta("Reply from the fake Claude executable"))}, session_id:session});
    send({...${JSON.stringify(reply)}, session_id:session});
    send({...${JSON.stringify(result())}, session_id:session});
  }
}
`,
    { mode: 0o700 },
  );
  return { executable, marker };
}

for (const [end, name] of [
  ["close", "a queued plan agent starts after the first session closes"],
  ["exit", "a queued plan agent starts after the first process dies"],
  ["stop", "a stopped plan agent leaves the queue without opening a process"],
  [
    "guest",
    "an agent shares a place with its VM until both stop, even if the VM asks first",
  ],
] as const) {
  test(
    name,
    async () => {
      const at = temporary();
      const directory = join(at.root, "budget");
      const previous = {
        NEUVE_BUDGET_DIRECTORY: process.env.NEUVE_BUDGET_DIRECTORY,
        NEUVE_AGENT_POOL: process.env.NEUVE_AGENT_POOL,
        NEUVE_POOLS_HELD: process.env.NEUVE_POOLS_HELD,
      };
      process.env.NEUVE_BUDGET_DIRECTORY = directory;
      process.env.NEUVE_AGENT_POOL = "1";
      delete process.env.NEUVE_POOLS_HELD;
      let host: Awaited<ReturnType<typeof hostBudget>>;
      let channel: Channel | undefined;
      let worker: Awaited<ReturnType<typeof workspaceChatRuntime>> | undefined;
      let sources: ReturnType<typeof productionChatSources> | undefined;
      try {
        host = await hostBudget({ directory, threads: 1 });
        if (!host) throw new Error("The scratch engine did not start");
        const budget = localBudget(directory);
        const fake = fakeClaude(at.root, true);
        const builtin = DEFAULT_ACCOUNTS.find(
          (entry) => entry.name === "claude",
        )!;
        saveStatus(at.home, builtin, { state: "signed-in" });
        sources = productionChatSources({
          home: at.home,
          claude: {
            cwd: defaultClaudeWorkingFolder(at.home),
            executable: fake.executable,
            oauthToken: "test-token",
          },
          environment: { HOME: at.home, PATH: process.env.PATH },
        });
        const native = createModels();
        const planner = fauxProvider({
          provider: "faux",
          models: [{ id: "planner" }],
          tokensPerSecond: 100_000,
        });
        native.setProvider(planner.provider);
        const runtime = await workspaceChatRuntime(
          native,
          at.root,
          sources,
          "pool-test",
        );
        worker = runtime;
        if (end === "guest") {
          const signal = AbortSignal.timeout(4_000);
          const guest = {
            chat: 1,
            command: "docker exec",
            folder: at.root,
            signal,
          };
          const vm = await runtime.askAgent(guest);
          const agent = await runtime.askAgent({ ...guest, command: "claude" });
          expect(vm?.descriptor).toBeNumber();
          expect(vm?.descriptor).toBe(agent?.descriptor);
          await vm?.release();
          expect(runtime.holdsAgent(guest.chat)).toBe(true);

          const cancel = new AbortController();
          const queued = Promise.withResolvers<void>();
          const waiting = runtime.askAgent({
            ...guest,
            chat: 2,
            signal: cancel.signal,
          });
          const sameChat = runtime.askAgent({
            ...guest,
            chat: 2,
            command: "claude",
            onQueued: queued.resolve,
          });
          await queued.promise;
          expect(await budget.observe()).toMatchObject({
            agentHeld: 1,
            agentWaiting: 1,
          });
          cancel.abort();
          await expect(waiting).rejects.toThrow();
          expect((await budget.observe()).agentWaiting).toBe(1);
          await agent?.release();
          const admitted = await sameChat;
          expect(runtime.holdsAgent(guest.chat)).toBe(false);
          expect(runtime.holdsAgent(2)).toBe(true);
          await admitted?.release();
          expect(await budget.jobs()).toEqual([]);
          return;
        }
        git(at.root, "init", "-q", "-b", "main");
        git(at.root, "commit", "-q", "--allow-empty", "-m", "base");
        const model = { provider: "claude", modelId: "default" };
        const logs: { event: string; chat: unknown }[] = [];
        const opened = await Channel.open({
          id: "pool-test",
          name: "pool-test",
          owner: "person",
          project: at.root,
          storage: new MemoryStorage(),
          models: runtime.models,
          env: (cwd) => new NodeExecutionEnv({ cwd }),
          directory: {
            self: { id: "pool-test", name: "pool-test" },
            list: async () => [],
            deliver: async () => {},
          },
          log: (_level, event, fields) =>
            logs.push({ event, chat: fields?.chat }),
          planFiles: {
            stage: async () => {},
            read: async (_file, _hash, bytes) => bytes,
          },
          build: {
            share: (_key, run) => run(),
            async worktree(...[lane]) {
              const branch =
                typeof lane === "string" ? lane : `chat-${lane.chat}`;
              const path = join(at.root, branch);
              if (!existsSync(path))
                git(at.root, "worktree", "add", "-q", "-b", branch, path);
              return { path, branch, base: "main" };
            },
            git: async () => {
              throw new Error("Unexpected Git command");
            },
            branches: "workspace",
          },
          extension: {
            extensions: runtime.extensions,
            attach: runtime.attach,
            nonTurnModels: () => native,
          },
        });
        channel = opened;
        const events: Event[] = [];
        await opened.handle({ op: "watch", builds: true }, (event) =>
          events.push(event),
        );
        const request = (input: Request) => opened.handle(input, () => {});
        const posted = z.object({ submission: z.number() });
        const currentBuild = (plan: Plan) =>
          events
            .findLast((event) => event.kind === "builds")
            ?.builds.find((build) => build.plan.id === plan.id);
        async function startPlan(
          title: string,
        ): Promise<{ plan: Plan; build: Build }> {
          const { chat } = z
            .object({ chat: z.number() })
            .parse(await request({ op: "chat", author: "person" }));
          await opened.handle({ op: "watch", chat, plans: true }, (event) =>
            events.push(event),
          );
          const call = crypto.randomUUID();
          planner.appendResponses([
            fauxAssistantMessage(
              fauxToolCall(
                "plan_write",
                { text: `# ${title}\n\nImplement the plan.` },
                { id: call },
              ),
              { stopReason: "toolUse" },
            ),
          ]);
          const { submission } = posted.parse(
            await request({
              op: "ask",
              chat,
              author: "person",
              mode: "plan",
              model: { provider: "faux", modelId: "planner" },
              text: "Draft the plan.",
            }),
          );
          expect(await request({ op: "wait", submission })).toBe("done");
          const plan = await waitForChannel(
            () =>
              events
                .filter((event) => event.kind === "plans")
                .findLast((event) => event.chat === chat)
                ?.plans.find((plan) => plan.call === call),
            4_000,
            "a draft plan",
          );
          await request({ op: "select", chat, author: "person", model });
          await request({
            op: "plan-approve",
            chat,
            author: "person",
            plan: plan.id,
            hash: plan.hash,
          });
          const build = await waitForChannel(
            () => {
              const build = currentBuild(plan);
              return build?.state.kind === "started" && build;
            },
            4_000,
            "a started build",
          );
          return { plan, build };
        }
        const launches = () =>
          existsSync(fake.marker)
            ? markerEvents(fake.marker).filter(
                (event) => event.type === "started",
              )
            : [];
        const first = await startPlan("First plan");
        const child = await waitForChannel(
          () => launches()[0],
          4_000,
          "the first Claude process",
        );
        expect(child.poolsHeld).toBe("agent");
        const firstChat = first.build.agents[0]!.chat;
        expect(runtime.holdsAgent(firstChat)).toBe(true);
        const guest = await runtime.askAgent({
          chat: firstChat,
          command: "docker exec",
          folder: at.root,
          signal: AbortSignal.timeout(4_000),
        });
        await guest?.release();
        expect(runtime.holdsAgent(firstChat)).toBe(true);
        await waitForChannel(
          () =>
            markerEvents(fake.marker).some((event) => event.type === "prompt"),
          4_000,
          "the first Claude process to receive its brief",
        );

        const second = await startPlan("Second plan");
        const secondChat = second.build.agents[0]!.chat;
        await waitForChannel(
          () => currentBuild(second.plan)?.agents[0]?.state === "queued",
          4_000,
          "the second agent in the channel queue",
        );
        expect(await budget.observe()).toMatchObject({
          agentHeld: 1,
          agentWaiting: 1,
        });
        expect((await budget.capacity()).agentCap).toBe(1);
        expect(runtime.holdsAgent(secondChat)).toBe(false);
        expect(launches()).toHaveLength(1);

        if (end === "stop") {
          await request({
            op: "build-stop",
            author: "person",
            build: second.build.id,
          });
          await waitForChannel(
            async () => (await budget.observe()).agentWaiting === 0,
            4_000,
            "the engine to withdraw the stopped agent",
          );
          expect(currentBuild(second.plan)?.agents[0]?.state).toBe("stopped");
          expect((await budget.observe()).agentHeld).toBe(1);
          expect(launches()).toHaveLength(1);
          return;
        }

        if (end === "close") {
          const { submission } = posted.parse(
            await request({
              op: "ask",
              author: "person",
              model,
              text: "An ordinary chat",
            }),
          );
          const ordinary = await waitForChannel(
            () => launches()[1],
            4_000,
            "the ordinary Claude chat",
          );
          expect(await request({ op: "wait", submission })).toBe("done");
          expect(ordinary.poolsHeld).toBeUndefined();
          expect(await budget.observe()).toMatchObject({
            agentHeld: 1,
            agentWaiting: 1,
          });
          expect(currentBuild(second.plan)?.agents[0]?.state).toBe("queued");
          await request({
            op: "build-stop",
            author: "person",
            build: first.build.id,
          });
        } else {
          process.kill(child.pid, "SIGKILL");
        }

        await waitForChannel(
          () => currentBuild(second.plan)?.agents[0]?.state === "running",
          4_000,
          "the admitted agent in the channel",
        );
        const secondBrief = `Approved plan "${second.plan.title}" (${second.plan.hash}).`;
        const admitted = await waitForChannel(
          () => {
            const events = markerEvents(fake.marker);
            const prompt = events
              .filter((event) => event.type === "prompt")
              .find(({ content }) =>
                typeof content === "string"
                  ? content.includes(secondBrief)
                  : content.some(({ text }) => text.includes(secondBrief)),
              );
            return events
              .filter((event) => event.type === "started")
              .find((event) => event.pid === prompt?.pid);
          },
          4_000,
          "the admitted Claude process",
        );
        expect(admitted.poolsHeld).toBe("agent");
        expect(runtime.holdsAgent(firstChat)).toBe(false);
        expect(runtime.holdsAgent(secondChat)).toBe(true);
        expect(() => process.kill(child.pid, 0)).toThrow();
        if (end === "close") {
          expect(
            markerEvents(fake.marker)
              .filter(
                (event) =>
                  (event.type === "exited" && event.pid === child.pid) ||
                  (event.type === "started" && event.pid === admitted.pid),
              )
              .map((event) => event.type),
          ).toEqual(["exited", "started"]);
        }
        expect(await budget.observe()).toMatchObject({
          agentHeld: 1,
          agentWaiting: 0,
        });
        expect(
          logs
            .filter(
              ({ chat, event }) =>
                chat === secondChat &&
                (event === "build.agent.queued" ||
                  event === "build.agent.admitted"),
            )
            .map(({ event }) => event),
        ).toEqual(["build.agent.queued", "build.agent.admitted"]);
      } finally {
        try {
          await channel?.close();
        } finally {
          try {
            await worker?.close();
            await sources?.close();
          } finally {
            await host?.close();
            for (const [key, value] of Object.entries(previous)) {
              if (value === undefined) delete process.env[key];
              else process.env[key] = value;
            }
            at.close();
          }
        }
      }
    },
    20_000,
  );
}

// Reason: a chat's first limit event must reach the saved account snapshot through production wiring.
test("production sources save the default Claude account's chat limit", async () => {
  const at = temporary();
  const fake = fakeClaude(at.root);
  const previousPath = process.env.PATH;
  const bin = join(at.root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "claude"), "#!/bin/sh\nexit 97\n", { mode: 0o700 });
  process.env.PATH = `${bin}:${previousPath}`;
  const sources = productionChatSources({
    home: at.home,
    claude: { cwd: join(at.root, "work"), executable: fake.executable },
  });
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const session = yield* sources.registry.openSession(
            AccountName.parse("claude"),
            {
              systemPrompt: "Local test",
              tools: [],
              approvalPolicy: "allow",
              turnLimit: TurnLimit.parse(4),
            },
            { kind: "new" },
          );
          const events = yield* Stream.toPull(session.events);
          yield* session.startTurn({ turnId: "limit", message: "Local turn" });
          const seen = yield* Stream.fromPull(Effect.succeed(events)).pipe(
            Stream.takeUntil((event) => event.type === "turn.finished"),
            Stream.runCollect,
          );
          expect(
            seen.find((event) => event.type === "turn.finished"),
          ).toMatchObject({
            outcome: { status: "completed" },
          });
          expect(
            seen.filter((event) => event.type === "rate-limit"),
          ).toHaveLength(1);
        }),
      ),
    );
    expect(
      sources.statuses.current().find((status) => status.name === "claude")
        ?.limits,
    ).toEqual([
      expect.objectContaining({
        window: "five-hour",
        status: "warning",
        utilization: 0.9,
        resetsAt: "2033-05-18T03:33:20.000Z",
      }),
    ]);
  } finally {
    await sources.close();
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    for (const event of existsSync(fake.marker)
      ? markerEvents(fake.marker)
      : [])
      if (event.type === "started")
        expect(() => process.kill(event.pid, 0)).toThrow();
    at.close();
  }
});

// A hosted worker must never move a queued or saved turn to another endpoint or a personal account.
test(
  "hosted workers keep queued work bound when a managed model is withdrawn",
  () => checkWithdrawal(false),
  20000,
);
test(
  "hosted workers recover pending work only on its original managed model",
  () => checkWithdrawal(true),
  20000,
);

async function checkWithdrawal(restartPending: boolean) {
  const at = temporary();
  const home = spyOn(os, "homedir").mockReturnValue(at.home);
  const previousConfig = { ...config };
  const previousWorker = runtimeHooks().worker;
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const transport = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (_url: string | URL | globalThis.Request, init?: RequestInit) => {
        started.resolve();
        const signal = init?.signal;
        if (signal && restartPending) {
          signal.throwIfAborted();
          await Promise.race([
            finish.promise,
            new Promise<never>((_, reject) => {
              signal.addEventListener("abort", () => reject(signal.reason), {
                once: true,
              });
            }),
          ]);
        } else await finish.promise;
        const delta = { role: "assistant", content: "Answered" };
        const choices = [{ index: 0, delta, finish_reason: "stop" }];
        const usage = {
          prompt_tokens: 12,
          completion_tokens: 3,
          total_tokens: 15,
        };
        return sse([
          { type: "chat.completion.chunk", model: "model", choices, usage },
        ]);
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  const destinations = () => transport.mock.calls.map(([url]) => String(url));
  let channel: Channel | undefined;
  try {
    const { workspaceWorkerSetup } = await import("../src/workspace-worker.ts");
    const { openChannel, openWorkerStorage } =
      await import("@ace/host/worker-runtime");
    const account = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const store = yield* AccountStore.make(at.home);
          return yield* store.add("claude", "operator");
        }),
      ),
    );
    saveStatus(at.home, account, { state: "signed-in" });
    const skill = join(at.home, ".agents", "skills", "private");
    const policy = join(AccountStore.neuveFolder(at.home), "routing");
    const paths = {
      ...PI_TRANSITION_STORAGE_PROFILE.paths,
      state: join(at.root, "state"),
      captures: join(at.root, "captures"),
      tmp: join(at.root, "tmp"),
      worktrees: join(at.root, "lanes"),
    };
    const stateDirectory = join(paths.state, "worker");
    const isolates = join(paths.state, "isolates");
    for (const path of [
      stateDirectory,
      paths.captures,
      paths.tmp,
      paths.worktrees,
      isolates,
      skill,
      policy,
    ])
      mkdirSync(path, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(skill, "SKILL.md"),
      "---\nname: private\ndescription: operator only\n---\n",
    );
    const endpoint: Endpoint = {
      id: "team",
      modelId: "model",
      baseUrl: "https://team.example/v1",
      auth: "none",
      location: "remote",
      contextWindow: 32000,
      maxOutputTokens: 2048,
      revision: "release",
      verified: {
        modelId: "model",
        tools: true,
        usage: true,
        structured: true,
        at: new Date().toISOString(),
      },
    };
    const other = {
      ...endpoint,
      id: "other",
      baseUrl: "https://other.example/v1",
    };
    const model = endpointRef(endpoint);
    const managed = join(at.home, "organization.json");
    const routes = emptyRouting();
    routes.endpoints.push(endpoint, other);
    routes.policy = {
      ...routes.policy,
      enabled: true,
      defaultModel: model,
      allowedModels: [model],
    };
    writeFileSync(managed, JSON.stringify(routes), { mode: 0o600 });
    const pointer = join(policy, "policy.json");
    writeFileSync(pointer, JSON.stringify({ version: 1, managed }), {
      mode: 0o600,
    });
    replaceConfig(
      HostConfigSchema.parse({
        home: paths.state,
        lanes: paths.worktrees,
        user: "operator",
        port: 0,
        hosted: true,
        isolates,
        environment: { HOME: at.home },
        worker: [process.execPath],
      }),
    );
    const worker = { sessionId: "worker", config, stateDirectory };
    // No Git project or work lane is needed for a text-only turn.
    Reflect.deleteProperty(config, "lanes");
    const open = async () => {
      const setup = workspaceWorkerSetup({ paths }, config);
      configureRuntime({ worker: setup });
      const defaults = installEndpoints(createModels(), undefined, true);
      // Exercise source ownership and recovery without launching the detached capture scanner.
      const storage = await openWorkerStorage(
        { openSource: setup.openSource! },
        worker,
        () => openNodeSqliteStorage(join(stateDirectory, "channel.sqlite")),
      );
      channel = await openChannel(
        {
          id: worker.sessionId,
          name: "team",
          owner: "person",
          project: at.root,
          storage,
          models: defaults,
          env: (cwd) => new NodeExecutionEnv({ cwd }),
          directory: {
            self: { id: worker.sessionId, name: "team" },
            list: async () => [],
            deliver: async () => {},
          },
          log: () => {},
        },
        stateDirectory,
      );
      return { setup, defaults };
    };
    const { setup, defaults } = await open();
    const models = await setup.models(worker, defaults);
    expect(await setup.defaultModel?.(worker)).toEqual(model);
    expect(setup.accountStatuses).toBeUndefined();
    expect(setup.routeModel).toBeUndefined();
    expect(setup.extensions?.(worker).extensions).toHaveLength(0);
    expect(models.getModels().map((m) => m.provider)).toEqual([model.provider]);
    expect(
      setup
        .nonTurnModels?.(
          worker,
          "caption",
          ROOT_CONVERSATION_ID,
          createModels(),
        )
        .getModels(),
    ).toEqual([]);
    const request = (input: Request) => channel!.handle(input, () => {});
    const ask = async (text: string, chat = 1) =>
      z
        .object({ submission: z.number() })
        .parse(await request({ op: "ask", author: "person", text, chat }));

    const first = await ask("Keep this message");
    await started.promise;
    const queued = await ask("Stay on this account");
    const replacement = endpointRef(other);
    routes.policy.defaultModel = replacement;
    routes.policy.allowedModels = [replacement];
    writeFileSync(managed, JSON.stringify(routes));
    const firstUrl = endpoint.baseUrl + "/chat/completions";
    const restore = () => {
      routes.policy.defaultModel = model;
      routes.policy.allowedModels = [model];
      writeFileSync(managed, JSON.stringify(routes));
    };
    if (restartPending) {
      await channel!.close();
      finish.resolve();
      await open();
      expect(await request({ op: "wait", ...first })).toBe("unanswered");
      await expect(ask("Do not switch")).rejects.toMatchObject({
        reason: "routing_hold",
      });
      expect(destinations()).toEqual([firstUrl]);
      restore();
      const resumed = await ask("Resume on this account");
      expect(await request({ op: "wait", ...resumed })).toBe("done");
      expect(await request({ op: "wait", ...queued })).toBe("done");
      expect(destinations()).toEqual([firstUrl, firstUrl, firstUrl]);
      const body = await new Request(...transport.mock.calls[1]!).text();
      expect(body).toContain("Stay on this account");
      expect(body).not.toContain("Do not switch");
      const last = await new Request(...transport.mock.calls[2]!).text();
      expect(last).toContain("Resume on this account");
      expect(last).not.toContain("Do not switch");
      return;
    }
    finish.resolve();
    expect(await request({ op: "wait", ...first })).toBe("done");
    expect(await request({ op: "wait", ...queued })).toBe("unanswered");
    expect(destinations()).toEqual([firstUrl]);
    expect((await channel!.info()).automatic).toEqual(replacement);

    await channel!.close();
    const reopened = await open();
    const replay: Event[] = [];
    await channel!.handle({ op: "watch", chat: 1 }, (event) =>
      replay.push(event),
    );
    expect(
      replay
        .filter((event) => event.kind === "message")
        .map((event) => event.text),
    ).toEqual(["Keep this message", "Stay on this account"]);
    await expect(ask("Do not switch")).rejects.toMatchObject({
      reason: "routing_hold",
    });
    await expect(
      request({ op: "select", author: "person", automatic: true }),
    ).rejects.toMatchObject({ reason: "routing_hold" });
    expect(destinations()).toEqual([firstUrl]);

    const { chat } = z
      .object({ chat: z.number() })
      .parse(await request({ op: "chat", author: "person" }));
    const fresh = await ask("Start fresh", chat);
    expect(await request({ op: "wait", ...fresh })).toBe("done");
    expect(destinations()).toEqual([
      firstUrl,
      other.baseUrl + "/chat/completions",
    ]);
    const body = await new Request(...transport.mock.calls[1]!).text();
    expect(body).toContain("Start fresh");
    expect(body).not.toContain("Keep this message");
    expect(body).not.toContain("Stay on this account");
    const usage = { input: 12, output: 3, totalTokens: 15 };
    expect((await channel!.info()).chats).toMatchObject([
      { model, usage },
      { model: replacement, usage },
    ]);
    expect(await reopened.setup.defaultModel?.(worker)).toEqual(replacement);

    writeFileSync(pointer, JSON.stringify(routes));
    await expect(reopened.setup.defaultModel!(worker)).rejects.toThrow(
      "managed routing policy",
    );
    await expect(
      ask("Do not use personal credentials", chat),
    ).rejects.toMatchObject({ reason: "routing_hold" });
    expect(reopened.defaults.getModels()).toEqual([]);

    // An idle channel must reopen for people even when no agent can answer.
    for (const problem of ["unmanaged", "unreadable", "withdrawn"]) {
      await channel!.close();
      if (problem !== "unmanaged") {
        writeFileSync(pointer, JSON.stringify({ version: 1, managed }));
        const policy = {
          ...routes.policy,
          defaultModel: undefined,
          allowedModels: [],
        };
        writeFileSync(
          managed,
          problem === "unreadable"
            ? "{"
            : JSON.stringify({ ...routes, policy }),
        );
      }
      const idle = await open();
      expect(idle.defaults.getModels()).toEqual([]);
      expect((await channel!.info()).automatic).toBeUndefined();
      const text = "Still here: " + problem;
      await request({ op: "say", author: "person", text, chat });
      const messages: Event[] = [];
      await channel!.handle({ op: "watch", chat }, (event) =>
        messages.push(event),
      );
      expect(
        messages
          .filter((event) => event.kind === "message")
          .map((event) => event.text),
      ).toEqual(expect.arrayContaining(["Start fresh", text]));
      await expect(ask("Keep this private", chat)).rejects.toMatchObject({
        reason: "routing_hold",
      });
      expect(transport).toHaveBeenCalledTimes(2);
    }

    writeFileSync(managed, JSON.stringify(routes));
    const restored = await ask("Back online", chat);
    expect(await request({ op: "wait", ...restored })).toBe("done");
    expect(destinations()).toEqual([
      firstUrl,
      other.baseUrl + "/chat/completions",
      other.baseUrl + "/chat/completions",
    ]);
    expect(await new Request(...transport.mock.calls[2]!).text()).not.toContain(
      "Keep this private",
    );

    restore();
    const resumed = await ask("Resume on this account");
    expect(await request({ op: "wait", ...resumed })).toBe("done");
    expect(destinations()).toEqual([
      firstUrl,
      other.baseUrl + "/chat/completions",
      other.baseUrl + "/chat/completions",
      firstUrl,
    ]);
    const restoredBody = await new Request(...transport.mock.calls[3]!).text();
    expect(restoredBody).toContain("Resume on this account");
    expect(restoredBody).not.toContain("Do not switch");
  } finally {
    finish.resolve();
    try {
      await channel?.close();
    } finally {
      transport.mockRestore();
      configureRuntime(
        Object.defineProperty({}, "worker", {
          value: previousWorker,
          enumerable: true,
        }),
      );
      replaceConfig(previousConfig);
      home.mockRestore();
      at.close();
    }
  }
}

// Reason: the production registry and disk status source must drive the worker's real bridge, and sign-out must stop requests.
test("production sources deliver a worker chat through a fake Claude executable and reject the signed-out account", async () => {
  const at = temporary();
  const previousConfig = { ...config };
  const previousHooks = runtimeHooks();
  const previousHome = process.env.HOME;
  const previousPath = process.env.PATH;
  const bin = join(at.root, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "tailscale"),
    '#!/bin/sh\necho \'{"BackendState":"Stopped"}\'\n',
    { mode: 0o700 },
  );
  // A lost explicit executable must fail locally, even on a machine with real Claude Code installed.
  writeFileSync(join(bin, "claude"), "#!/bin/sh\nexit 97\n", { mode: 0o700 });
  // The worker can discover pi tools independently of what the fake Claude receives.
  writeFileSync(join(bin, "npx"), "#!/bin/sh\nexit 97\n", { mode: 0o700 });
  process.env.HOME = at.home;
  process.env.PATH = `${bin}:${previousPath}`;
  const { codingWorkerSetup } = await import("../src/workspace-worker.ts");
  const { openChannel, openWorkerStorage } =
    await import("@ace/host/worker-runtime");
  const fake = fakeClaude(at.root);
  const account = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const store = yield* AccountStore.make(at.home);
        return yield* store.add("claude", "worker-test");
      }),
    ),
  );
  saveStatus(at.home, account, { state: "signed-in" });
  const sources = productionChatSources({
    home: at.home,
    claude: {
      cwd: defaultClaudeWorkingFolder(at.home),
      executable: fake.executable,
    },
  });
  const paths = {
    ...PI_TRANSITION_STORAGE_PROFILE.paths,
    state: join(at.root, "state"),
    captures: join(at.root, "captures"),
    tmp: join(at.root, "tmp"),
  };
  const stateDirectory = join(paths.state, "worker");
  const lanes = join(at.root, "lanes");
  for (const path of [stateDirectory, paths.captures, paths.tmp, lanes])
    mkdirSync(path, { recursive: true });
  replaceConfig(
    HostConfigSchema.parse({
      home: paths.state,
      lanes,
      user: "person",
      port: 0,
      environment: { HOME: at.home },
      worker: [process.execPath],
    }),
  );
  const setup = codingWorkerSetup(
    { paths },
    SOL_ROUTE,
    {
      fetch: Object.assign(
        async () => {
          throw new Error("No model calls in the production-wiring test");
        },
        { preconnect: () => {} },
      ),
    },
    sources,
  );
  let harness: Harness | undefined;
  // Only the coding model/extension hooks are in this test's worker; no reviews or planning are requested.
  configureRuntime({
    worker: {
      models: setup.models,
      extensions: (worker) => {
        const extension = setup.extensions?.(worker);
        return {
          extensions: extension?.extensions ?? [],
          attach: async (attached, admission) => {
            harness = attached;
            await extension?.attach?.(attached, admission);
          },
        };
      },
      ...(setup.priced ? { priced: setup.priced } : {}),
    },
  });
  const worker: WorkerContext = { sessionId: "worker", config, stateDirectory };
  let channel: Channel | undefined;
  let listing: Awaited<ReturnType<typeof workspaceChatModels>> | undefined;
  // Runtime-only fixture: there is no host catalog or Git project to place chats in.
  Reflect.deleteProperty(config, "lanes");
  const native = createModels();
  const background = fauxProvider({
    provider: "faux",
    models: [{ id: "unused" }],
  });
  native.setProvider(background.provider);
  try {
    expect(existsSync(fake.marker)).toBe(false);
    const storage = await openWorkerStorage(setup, worker, () =>
      openNodeSqliteStorage(join(stateDirectory, "channel.sqlite")),
    );
    channel = await openChannel(
      {
        id: "worker",
        name: "worker",
        owner: "person",
        project: at.root,
        storage,
        models: native,
        resume: false,
        env: (cwd) => new NodeExecutionEnv({ cwd }),
        directory: {
          self: { id: "worker", name: "worker" },
          list: async () => [],
          deliver: async () => {},
        },
        log: () => {},
      },
      stateDirectory,
    );
    await setup.models(worker, native);
    listing = await workspaceChatModels(native, sources);
    expect(listing.current()).toContainEqual({
      provider: account.name,
      modelId: "default",
      efforts: [],
    });
    expect(existsSync(fake.marker)).toBe(false);
    const observed: unknown[] = [];
    await channel.handle({ op: "watch", chat: 1 }, (frame) =>
      observed.push(frame),
    );
    await channel.handle(
      {
        op: "ask",
        author: "person",
        text: "Production worker turn",
        model: { provider: account.name, modelId: "default" },
      },
      () => {},
    );
    if (!harness) throw new Error("Worker did not attach its Harness");
    await harness.waitForIdle(BACKGROUND_CONTEXT);
    await until(() => !channel!.busy);
    const events = markerEvents(fake.marker);
    const launches = events.filter((event) => event.type === "started");
    expect(launches).toHaveLength(1);
    const [started] = launches;
    if (!started) throw new Error("Claude did not start");
    expect(realpathSync(started.cwd)).toBe(realpathSync(at.root));
    expect(started).toMatchObject({
      folder:
        "folder" in account.credential ? account.credential.folder : undefined,
    });
    expect(
      events.find(
        (event) => event.type === "control" && event.subtype === "initialize",
      ),
    ).toMatchObject({
      mcpServers: expect.arrayContaining(["neuve", "chrome-devtools"]),
    });
    expect(events.filter((event) => event.type === "prompt")).toEqual([
      {
        type: "prompt",
        pid: started.pid,
        content: [{ type: "text", text: "person: Production worker turn" }],
      },
    ]);
    const conversation = await harness.conversation(
      ROOT_CONVERSATION_ID,
      BACKGROUND_CONTEXT,
    );
    expect(
      (await conversation?.context(BACKGROUND_CONTEXT))?.messages
        .filter((message) => message.role === "assistant")
        .map((message) => message.content),
    ).toEqual([
      [{ type: "text", text: "Reply from the fake Claude executable" }],
    ]);
    await until(() =>
      JSON.stringify(observed).includes(
        "Reply from the fake Claude executable",
      ),
    );
    expect(setup.priced?.({ provider: account.name, modelId: "default" })).toBe(
      false,
    );
    // Reason: the worker's production bridge must persist the same account limit as a direct session.
    expect(
      sources.statuses.current().find((status) => status.name === account.name)
        ?.limits,
    ).toEqual([
      expect.objectContaining({
        window: "five-hour",
        status: "warning",
        utilization: 0.9,
      }),
    ]);
    saveStatus(at.home, account, {
      state: "not-signed-in",
      hint: {
        kind: "command",
        command: "neuve auth login",
        account: account.name,
      },
    });
    expect(listing.current()).toEqual([]);
    await expect(
      channel.handle(
        {
          op: "ask",
          author: "person",
          chat: 1,
          text: "Do not send this",
          model: { provider: account.name, modelId: "default" },
        },
        () => {},
      ),
    ).rejects.toThrow(
      "Sign in for worker-test: run neuve auth login worker-test on this machine, then send your message again.",
    );
    expect(
      markerEvents(fake.marker).filter((event) => event.type === "prompt"),
    ).toHaveLength(1);
  } finally {
    await listing?.close();
    // Exercise the production close hook, while suppressing its unrelated detached capture scanner.
    const spawn = spyOn(Bun, "spawn").mockImplementation(() => {
      throw new Error("Capture scanner is outside this test");
    });
    try {
      if (channel)
        await expect(channel.close()).rejects.toThrow(
          "capture worker could not start",
        );
    } finally {
      spawn.mockRestore();
      await sources.close();
      replaceConfig(previousConfig);
      const restoredHooks = { ...previousHooks };
      Object.defineProperty(restoredHooks, "worker", {
        value: previousHooks.worker,
        enumerable: true,
      });
      configureRuntime(restoredHooks);
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      if (existsSync(fake.marker)) {
        const events = markerEvents(fake.marker);
        for (const started of events.filter(
          (event) => event.type === "started",
        )) {
          expect(
            events.some(
              (event) => event.type === "exited" && event.pid === started.pid,
            ),
          ).toBe(true);
          expect(() => process.kill(started.pid, 0)).toThrow();
        }
      }
      at.close();
    }
  }
}, 20000);

// Reason: with `review.route: "claude"` the workspace's coding sessions took their models from the
// direct route transport, which refuses a Claude route ("requires its runtime"), so no session
// could open. They must open, and a turn on one of the built-in account's models must run through
// its Claude Code, here a fake one, with no direct route admission kept.
test("a Claude review route opens coding sessions on the built-in account's Claude Code, defaulting to the route's model", async () => {
  const at = temporary();
  const previousConfig = { ...config };
  const previousHooks = runtimeHooks();
  const previousHome = process.env.HOME;
  const previousPath = process.env.PATH;
  const bin = join(at.root, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "tailscale"),
    '#!/bin/sh\necho \'{"BackendState":"Stopped"}\'\n',
    { mode: 0o700 },
  );
  writeFileSync(join(bin, "claude"), "#!/bin/sh\nexit 97\n", { mode: 0o700 });
  process.env.HOME = at.home;
  process.env.PATH = `${bin}:${previousPath}`;
  const { codingWorkerSetup } = await import("../src/workspace-worker.ts");
  const { openChannel, openWorkerStorage } =
    await import("@ace/host/worker-runtime");
  const route = settingsRoute(
    Option.some(Settings.parse({ version: 1, review: { route: "claude" } })),
  );
  expect(route).toMatchObject({
    provider: "claude",
    account: { name: "claude" },
    model: "claude-opus-5-5",
  });
  const builtIn = DEFAULT_ACCOUNTS.find((entry) => entry.name === "claude")!;
  const opus = {
    id: "opus",
    displayName: "Opus",
    description: "Fake alias row",
    resolvedModel: route.model,
    supportsEffort: true,
    supportedEffortLevels: ["low", "medium", "high"],
  };
  saveStatus(at.home, builtIn, { state: "signed-in" }, [
    { ...opus, id: "default", displayName: "Default" },
    opus,
  ]);
  const fake = fakeClaude(at.root);
  const previousToken = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  process.env.CLAUDE_CODE_OAUTH_TOKEN = "test-token";
  const sources = productionChatSources({
    home: at.home,
    claude: {
      cwd: defaultClaudeWorkingFolder(at.home),
      executable: fake.executable,
    },
  });
  delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  const paths = {
    ...PI_TRANSITION_STORAGE_PROFILE.paths,
    state: join(at.root, "state"),
    captures: join(at.root, "captures"),
    tmp: join(at.root, "tmp"),
  };
  const stateDirectory = join(paths.state, "worker");
  const lanes = join(at.root, "lanes");
  for (const path of [stateDirectory, paths.captures, paths.tmp, lanes])
    mkdirSync(path, { recursive: true });
  replaceConfig(
    HostConfigSchema.parse({
      home: paths.state,
      lanes,
      user: "person",
      port: 0,
      environment: { HOME: at.home },
      worker: [process.execPath],
      // As the workspace configures its host: no fixed model on a Claude route, its effort.
      ...routeCodingDefaults(route),
    }),
  );
  expect(config.model).toBeUndefined();
  const setup = codingWorkerSetup(
    { paths },
    route,
    {
      fetch: Object.assign(
        async () => {
          throw new Error("No direct model calls on the Claude route");
        },
        { preconnect: () => {} },
      ),
    },
    sources,
  );
  let harness: Harness | undefined;
  configureRuntime({
    worker: {
      models: setup.models,
      extensions: (worker) => {
        const extension = setup.extensions?.(worker);
        return {
          extensions: extension?.extensions ?? [],
          attach: async (attached) => {
            harness = attached;
            await extension?.attach?.(attached);
          },
        };
      },
      ...(setup.priced ? { priced: setup.priced } : {}),
      ...(setup.defaultModel ? { defaultModel: setup.defaultModel } : {}),
    },
  });
  const worker: WorkerContext = { sessionId: "worker", config, stateDirectory };
  let channel: Channel | undefined;
  // Runtime-only fixture: placement is exercised through actual host/worker admission elsewhere.
  Reflect.deleteProperty(config, "lanes");
  const native = createModels();
  try {
    const storage = await openWorkerStorage(setup, worker, () =>
      openNodeSqliteStorage(join(stateDirectory, "channel.sqlite")),
    );
    channel = await openChannel(
      {
        id: "worker",
        name: "worker",
        owner: "person",
        project: at.root,
        storage,
        models: native,
        resume: false,
        env: (cwd) => new NodeExecutionEnv({ cwd }),
        directory: {
          self: { id: "worker", name: "worker" },
          list: async () => [],
          deliver: async () => {},
        },
        log: () => {},
      },
      stateDirectory,
    );
    const models = await setup.models(worker, native);
    expect(models.getModel("claude", "opus")?.provider).toBe("claude");
    expect(
      setup.nonTurnModels?.(worker, "caption", ROOT_CONVERSATION_ID, native),
    ).toBeDefined();
    const observed: unknown[] = [];
    await channel.handle({ op: "watch", chat: 1 }, (frame) =>
      observed.push(frame),
    );
    await channel.handle(
      {
        op: "ask",
        author: "person",
        text: "Coding turn on the Claude route",
      },
      () => {},
    );
    if (!harness) throw new Error("Worker did not attach its Harness");
    await harness.waitForIdle(BACKGROUND_CONTEXT);
    await until(() => !channel!.busy);
    const events = markerEvents(fake.marker);
    expect(events.find((event) => event.type === "started")).toMatchObject({
      hasOAuthToken: true,
    });
    expect(events.filter((event) => event.type === "prompt")).toEqual([
      {
        type: "prompt",
        pid: expect.any(Number),
        content: [
          { type: "text", text: "person: Coding turn on the Claude route" },
        ],
      },
    ]);
    await until(() =>
      JSON.stringify(observed).includes(
        "Reply from the fake Claude executable",
      ),
    );
    // The chat with no model named ran the account's row for the route's model, at its effort.
    const agent = await (await harness.conversation(
      ROOT_CONVERSATION_ID,
      BACKGROUND_CONTEXT,
    ))!.agent(BACKGROUND_CONTEXT);
    expect(agent.model).toEqual({ provider: "claude", modelId: "opus" });
    expect(agent.thinkingLevel).toBe(route.effort);
    expect(setup.priced?.({ provider: "claude", modelId: "opus" })).toBe(false);
    // Each refusal is the plain sentence, never a missing API key, and no prompt reaches Claude Code.
    const refused = async (message: string) => {
      const { chat } = (await channel!.handle(
        { op: "chat", author: "person" },
        () => {},
      )) as { chat: number };
      await expect(
        channel!.handle(
          { op: "ask", author: "person", chat, text: "Do not send this" },
          () => {},
        ),
      ).rejects.toThrow(message);
    };
    saveStatus(at.home, builtIn, { state: "signed-in" }, [
      { ...opus, id: "sonnet", resolvedModel: "claude-sonnet-5" },
    ]);
    await refused(
      "Claude Code for account claude doesn't offer claude-opus-5-5, the model reviews run on. Run neuve auth status claude --check to read its models again, or pick another model for this chat.",
    );
    saveStatus(
      at.home,
      builtIn,
      {
        state: "not-signed-in",
        hint: { kind: "command", command: "claude auth login" },
      },
      [opus],
    );
    await refused(
      "Claude Code isn't signed in for account claude. Run claude auth login, then neuve auth status claude --check.",
    );
    saveStatus(
      at.home,
      builtIn,
      { state: "runtime-unavailable", reason: "not-installed" },
      [opus],
    );
    await refused(
      "Claude Code isn't installed for account claude: there's no claude on PATH. Install Claude Code, run claude auth login, then neuve auth status claude --check.",
    );
    expect(
      markerEvents(fake.marker).filter((event) => event.type === "prompt"),
    ).toHaveLength(1);
    saveStatus(at.home, builtIn, { state: "unknown", reason: "not-checked" }, [
      opus,
    ]);
    await refused(
      "Neuve doesn't know yet whether Claude Code is signed in for account claude. Run neuve auth status claude --check.",
    );
    expect(
      markerEvents(fake.marker).filter((event) => event.type === "prompt"),
    ).toHaveLength(1);
    // No direct route ran, so no direct retry deadline was kept.
    expect(existsSync(join(stateDirectory, "route-admission.json"))).toBe(
      false,
    );
  } finally {
    if (previousToken !== undefined)
      process.env.CLAUDE_CODE_OAUTH_TOKEN = previousToken;
    const spawn = spyOn(Bun, "spawn").mockImplementation(() => {
      throw new Error("Capture scanner is outside this test");
    });
    try {
      if (channel)
        await expect(channel.close()).rejects.toThrow(
          "capture worker could not start",
        );
    } finally {
      spawn.mockRestore();
      await sources.close();
      replaceConfig(previousConfig);
      const restoredHooks = { ...previousHooks };
      Object.defineProperty(restoredHooks, "worker", {
        value: previousHooks.worker,
        enumerable: true,
      });
      configureRuntime(restoredHooks);
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      if (existsSync(fake.marker))
        for (const event of markerEvents(fake.marker))
          if (event.type === "started")
            expect(() => process.kill(event.pid, 0)).toThrow();
      at.close();
    }
  }
}, 20000);

// Exercise worker admission with a live account catalogue as its status rows change.
test("worker admission keeps Claude route and colliding account refusals", async () => {
  const at = temporary();
  const previousConfig = { ...config };
  const previousHooks = runtimeHooks();
  const claude = fakeAccount("claude");
  const collision = fakeAccount("faux", "other");
  const run = await fixture({ accounts: [claude, collision] });
  const [claudeStatus, collidingStatus] = run.statuses.current();
  const route = { account: claude, model: "claude-sonnet-test" };
  const { openChannel } = await import("@ace/host/worker-runtime");
  let channel: Channel | undefined;
  try {
    Reflect.deleteProperty(config, "lanes");
    Reflect.deleteProperty(config, "model");
    configureRuntime({
      worker: {
        models: () => run.models,
        defaultModel: async () =>
          claudeDefaultModel(route, run.statuses.current()),
      },
    });
    const opened = await openChannel(
      {
        id: "account-admission",
        name: "Account admission",
        owner: "person",
        project: at.root,
        storage: new MemoryStorage(),
        models: run.native,
        env: (cwd) => new NodeExecutionEnv({ cwd }),
        directory: {
          self: { id: "account-admission", name: "Account admission" },
          list: async () => [],
          deliver: async () => {},
        },
        log: () => {},
      },
      at.root,
    );
    channel = opened;
    const ask = (selection: { chat?: number; model?: ModelRef } = {}) =>
      opened.handle(
        { op: "ask", author: "person", text: "Hello", ...selection },
        () => {},
      );
    run.fake.frames.push({ text: "Claude received the default turn" });
    await ask();
    await until(() => run.fake.requests.length === 1);
    expect(run.fake.opened[0]).toMatchObject({
      account: "claude",
      policy: { model: { id: "sonnet" } },
    });

    const signIn = {
      state: "not-signed-in",
      hint: {
        kind: "command",
        command: "neuve auth login",
        account: collision.name,
      },
    } as const;
    run.statuses.set([
      claudeStatus!,
      { ...collidingStatus!, signIn, models: [] },
    ]);
    await expect(
      ask({ model: { provider: "account:faux", modelId: "sonnet" } }),
    ).rejects.toThrow(
      "Sign in for faux: run neuve auth login faux on this machine, then send your message again.",
    );
    run.statuses.set([{ ...claudeStatus!, models: [] }, collidingStatus!]);
    const { chat } = (await channel.handle(
      { op: "chat", author: "person" },
      () => {},
    )) as { chat: number };
    await expect(ask({ chat })).rejects.toThrow(
      "Claude Code for account claude doesn't offer claude-sonnet-test",
    );
    expect(run.fake.requests).toHaveLength(1);
  } finally {
    try {
      await channel?.close();
    } finally {
      await run.close();
      replaceConfig(previousConfig);
      const restoredHooks = { ...previousHooks };
      Object.defineProperty(restoredHooks, "worker", {
        value: previousHooks.worker,
        enumerable: true,
      });
      configureRuntime(restoredHooks);
      at.close();
    }
  }
});

// Reason: a group-writable Neuve folder must leave native pi models usable and fail account selection with the existing copy.
test("an unreadable production store leaves pi executable", async () => {
  const at = temporary();
  const folder = AccountStore.neuveFolder(at.home);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  chmodSync(folder, 0o775);
  const sources = productionChatSources({
    home: at.home,
    claude: {
      cwd: join(at.root, "unused"),
      executable: join(at.root, "missing-claude"),
    },
  });
  const native = createModels();
  const fake = fauxProvider({ provider: "faux", models: [{ id: "pi" }] });
  fake.setResponses([fauxAssistantMessage("Pi still works")]);
  native.setProvider(fake.provider);
  let runtime: Awaited<ReturnType<typeof workspaceChatRuntime>> | undefined;
  let listing: Awaited<ReturnType<typeof workspaceChatModels>> | undefined;
  try {
    runtime = await workspaceChatRuntime(
      native,
      join(at.root, "chat"),
      sources,
    );
    listing = await workspaceChatModels(native, sources);
    const model = runtime.models.getModel("faux", "pi");
    if (!model) throw new Error("Missing pi fixture");
    expect(
      (await runtime.models.completeSimple(model, { messages: [] })).content,
    ).toEqual([{ type: "text", text: "Pi still works" }]);
    expect(() => runtime!.models.getModel("claude", "default")).toThrow(
      "The selected account claude cannot run here.",
    );
    expect(listing.current()).toEqual([]);
    expect(existsSync(join(at.root, "unused"))).toBe(false);
  } finally {
    await runtime?.close();
    await listing?.close();
    await sources.close();
    at.close();
  }
});

// Reason: constructing and closing unused process sources must not open the account store or create Claude's working folder.
test("unused production sources stay lazy", async () => {
  const at = temporary();
  const sources = productionChatSources({ home: at.home });
  try {
    expect(existsSync(AccountStore.neuveFolder(at.home))).toBe(false);
    await sources.close();
    await sources.close();
    expect(existsSync(AccountStore.neuveFolder(at.home))).toBe(false);
  } finally {
    await sources.close();
    at.close();
  }
});

test("the workspace account check replaces a stale Claude sign-in", async () => {
  const at = temporary();
  const fake = fakeClaude(at.root);
  const builtIn = DEFAULT_ACCOUNTS.find(
    (account) => account.name === "claude",
  )!;
  AccountStore.setProgramPath(at.home, join(at.root, "no-codex"));
  saveStatus(at.home, builtIn, {
    state: "signed-in",
    credentialSource: "environment",
    sourceMatchesAccount: false,
  });
  const sources = productionChatSources({
    home: at.home,
    claude: {
      cwd: join(at.root, "work"),
      executable: fake.executable,
      oauthToken: "test-token",
    },
    environment: { ANTHROPIC_API_KEY: "test-key" },
  });
  try {
    await sources.checkAccounts();
    const statuses = sources.statuses.current();
    expect(statuses.find((status) => status.name === "claude")?.signIn).toEqual(
      {
        state: "signed-in",
        credentialSource: "environment",
        sourceMatchesAccount: true,
      },
    );
    expect(
      statuses.find((status) => status.name === "anthropic")?.signIn,
    ).toEqual({
      state: "signed-in",
      credentialSource: "environment",
    });
  } finally {
    await sources.close();
    at.close();
  }
});

// Reason: a refused status snapshot must not prevent pi accounts from resolving or launch Claude Code.
test("an unreadable production status snapshot leaves the registry usable", async () => {
  const at = temporary();
  const path = AccountStore.statusesPath(at.home);
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  writeFileSync(path, "invalid snapshot", { mode: 0o600 });
  const fake = fakeClaude(at.root);
  const sources = productionChatSources({
    home: at.home,
    claude: { cwd: join(at.root, "work"), executable: fake.executable },
  });
  try {
    const result = await Effect.runPromise(
      sources.registry.capabilities(AccountName.parse("anthropic")).pipe(
        Effect.match({
          onFailure: (error) => error,
          onSuccess: (capabilities) => capabilities,
        }),
      ),
    );
    expect(result).toMatchObject({
      ownsLoop: false,
    });
    expect(existsSync(fake.marker)).toBe(false);
    expect(existsSync(join(at.root, "work"))).toBe(false);
  } finally {
    await sources.close();
    at.close();
  }
});

// Reason: resolving a missing Claude executable must neither launch a fallback nor prevent native pi turns.
test("a missing Claude executable leaves pi executable", async () => {
  const at = temporary();
  const sources = productionChatSources({
    home: at.home,
    claude: {
      cwd: join(at.root, "work"),
      executable: join(at.root, "missing-claude"),
    },
  });
  const native = createModels();
  const fake = fauxProvider({ provider: "faux", models: [{ id: "pi" }] });
  fake.setResponses([fauxAssistantMessage("Pi without Claude Code")]);
  native.setProvider(fake.provider);
  let runtime: Awaited<ReturnType<typeof workspaceChatRuntime>> | undefined;
  try {
    runtime = await workspaceChatRuntime(
      native,
      join(at.root, "chat"),
      sources,
    );
    const model = runtime.models.getModel("faux", "pi");
    if (!model) throw new Error("Missing pi fixture");
    expect(
      (await runtime.models.completeSimple(model, { messages: [] })).content,
    ).toEqual([{ type: "text", text: "Pi without Claude Code" }]);
    expect(runtime.owns("claude")).toBe(false);
  } finally {
    await runtime?.close();
    await sources.close();
    at.close();
  }
});

test("the coding worker answers after its capture journal cannot reopen", async () => {
  const at = temporary();
  const paths = {
    ...PI_TRANSITION_STORAGE_PROFILE.paths,
    state: join(at.root, "state"),
    captures: join(at.root, "captures"),
    tmp: join(at.root, "tmp"),
  };
  const stateDirectory = join(paths.state, "worker");
  const worker: WorkerContext = { sessionId: "worker", config, stateDirectory };
  const capture = join(stateDirectory, "capture");
  mkdirSync(stateDirectory, { recursive: true, mode: 0o700 });
  const { codingWorkerSetup } = await import("../src/workspace-worker.ts");
  const { path } = tokenCommand(at.root, "lease");
  const setup = () =>
    codingWorkerSetup({ paths }, SOL_ROUTE, {
      auth: { tokenCommand: path },
      fetch: Object.assign(
        async () =>
          sse([
            created("response"),
            ...messageItem(0, "message", "final_answer", "Done."),
            completed("response"),
          ]),
        { preconnect() {} },
      ),
    });
  try {
    const releasePrevious = await setup().openSource?.(worker);
    try {
      openCaptureJournal(capture, worker.sessionId, {
        allowCredentialLoss: true,
      }).close();
    } finally {
      releasePrevious?.();
    }
    const restarted = setup();
    const releaseRestarted = await restarted.openSource?.(worker);
    const fault = spyOn(fs, "appendFileSync").mockImplementation(() => {
      throw Object.assign(new Error("disk is full"), { code: "ENOSPC" });
    });
    try {
      const models = await restarted.models(worker, createModels());
      await restarted.prepareModels?.(worker);
      const model = models.getModel(SOL_ROUTE.provider, SOL_ROUTE.model);
      if (!model) throw new Error("Expected coding route model");
      const answer = await models.complete(model, {
        messages: [{ role: "user", content: "Check the work.", timestamp: 1 }],
      });
      expect(answer.stopReason).toBe("stop");
      expect(answer.content).toContainEqual(
        expect.objectContaining({ type: "text", text: "Done." }),
      );
      expect(readCaptureLosses(capture)).toEqual([
        expect.objectContaining({
          sessionId: expect.any(String),
          event: "journal.open",
          reason: "disk full",
        }),
        expect.objectContaining({
          callId: expect.any(String),
          event: "credential.registration",
          reason: "disk full",
        }),
      ]);
    } finally {
      fault.mockRestore();
      releaseRestarted?.();
    }
  } finally {
    at.close();
  }
}, 30_000);

// Reason: coding chats use the worker's recoverable directory, including every directory operation behind the registry.
for (const startup of [true, false]) {
  test(`production chats resolve defaults and recover a named account ${startup ? "refused at startup" : "refused after open"}`, async () => {
    const at = temporary();
    const name = AccountName.parse("work");
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const store = yield* AccountStore.make(at.home);
          yield* store.add("claude", name);
        }),
      ),
    );
    const folder = AccountStore.neuveFolder(at.home);
    if (startup) chmodSync(folder, 0o775);
    const sources = productionChatSources({
      home: at.home,
      claude: { cwd: join(at.root, "work"), executable: process.execPath },
    });
    try {
      if (!startup)
        expect(
          (await Effect.runPromise(sources.registry.continuation(name)))
            .runtime,
        ).toBe("claude-code");
      chmodSync(folder, 0o775);
      for (const account of ["anthropic", "chatgpt"])
        expect(
          await Effect.runPromise(
            sources.registry.capabilities(AccountName.parse(account)),
          ),
        ).toMatchObject({ ownsLoop: false });
      const refused = await Effect.runPromise(
        sources.registry.continuation(name).pipe(Effect.result),
      );
      expect(refused).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "AccountStoreRefused",
          folder,
          problem: { kind: "writable-by-others" },
        },
      });
      if (refused._tag !== "Failure") throw new Error("Expected refusal");
      expect(refused.failure.message).toBe(
        `${folder} is writable by other users. Neuve needs it writable only by you.`,
      );
      chmodSync(folder, 0o755);
      expect(
        (await Effect.runPromise(sources.registry.continuation(name))).runtime,
      ).toBe("claude-code");
      expect(existsSync(join(at.root, "work"))).toBe(false);
    } finally {
      await sources.close();
      at.close();
    }
  });
}
