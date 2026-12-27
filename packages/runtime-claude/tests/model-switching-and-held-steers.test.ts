import {
  policy,
  begin,
  end,
  stop,
  blockMessage,
  definition,
  run,
  send,
  connect,
  start,
  chain,
} from "./session-fixture.ts";
import { expect, test } from "bun:test";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { TOOL_USE_ID_META } from "../src/tools.ts";
import { assistant, result, SESSION_ID, usage } from "./frames.ts";

const lastChain = "00000000-0000-4000-8000-000000000012";

// The two controls of one model selection must leave a coherent model/effort pair.
test("overlapping model switches serialize model and effort and save the last pair", () =>
  run(
    (f, s) =>
      Effect.gen(function* () {
        const a = yield* s
          .setModel({ id: "model-a", effort: "low" })
          .pipe(Effect.forkScoped);
        yield* Effect.promise(() => f.modelStarted.promise);
        const b = yield* s
          .setModel({ id: "model-b", effort: "high" })
          .pipe(Effect.forkScoped);
        yield* Effect.yieldNow;
        f.modelRelease.resolve();
        yield* Fiber.join(a);
        yield* Fiber.join(b);
        yield* s.startTurn({ ...start, final: true });
        expect(f.controls).toEqual([
          ["model", "model-a"],
          ["flags", { effortLevel: "low" }],
          ["model", "model-b"],
          ["flags", { effortLevel: "high" }],
        ]);
        expect(f.children[1]!.options.model).toBe("model-b");
      }).pipe(Effect.ensuring(Effect.sync(() => f.modelRelease.resolve()))),
    { policy: { ...policy, outputSchema: { type: "object" } } },
  ));

// A declared complete assistant response supplies final request usage without partial events.
test("a complete non-stream assistant response preserves its request usage", () =>
  run((f, s, events, next) =>
    Effect.gen(function* () {
      yield* s.startTurn(start);
      const frame = assistant(undefined);
      frame.message.usage.input_tokens = 17;
      frame.message.usage.output_tokens = 5;
      yield* send(f, [
        frame,
        result({ modelUsage: { "test-model": usage(17, 5) } }),
      ]);
      yield* next("turn.finished");
      expect(
        events.find((e) => e.type === "message.finished")?.usage,
      ).toMatchObject({ input: 17, output: 5 });
    }),
  ));

// Tool-capable sessions must keep steers out of the native command queue.
test("endTurn discards held steers and completes without offering another request", () =>
  run(
    (f, s, _events, next) =>
      Effect.gen(function* () {
        const client = yield* connect(f);
        yield* s.startTurn(start);
        yield* send(f, [
          begin(),
          blockMessage("message-1", chain, [
            { id: "call-1", name: "mcp__neuve__work", input: {} },
          ]),
          end("tool_use"),
          stop(),
        ]);
        yield* next("tool.started");
        yield* s.steerTurn({ turnId: "one", message: "queued" });
        yield* Effect.promise(() =>
          client.callTool({
            name: "work",
            arguments: {},
            _meta: { [TOOL_USE_ID_META]: "call-1" },
          }),
        );
        yield* send(f, [
          result({
            user_message_uuid: f.sends[0]!.uuid!,
            user_message_uuids: [f.sends[0]!.uuid!],
            queued_turn_count: 0,
          }),
        ]);
        expect(yield* next("turn.finished")).toMatchObject({
          outcome: { status: "completed" },
        });
        expect(f.sends).toHaveLength(1);
      }),
    {
      policy: {
        ...policy,
        tools: [
          definition(() => Effect.succeed({ text: "fixture", endTurn: true })),
        ],
      },
    },
  ));

// A rejected effort update must not leave a usable child with a selection lost at reopen.
test("partial model switch failure retires the child and preserves the previous pair", () =>
  run(
    (f, s) =>
      Effect.gen(function* () {
        f.settingsFailure.enabled = true;
        expect(
          yield* s
            .setModel({ id: "model-b", effort: "high" })
            .pipe(Effect.flip),
        ).toMatchObject({ reason: "provider-failed" });
        expect(f.controls).toEqual([
          ["model", "model-b"],
          ["flags", { effortLevel: "high" }],
        ]);
        expect(f.children[0]!.closed).toBe(true);
        yield* s.startTurn({ ...start, final: true });
        expect(f.children[1]!.options).toMatchObject({
          model: "initial-model",
          effort: "low",
        });
      }),
    {
      policy: {
        ...policy,
        model: { id: "initial-model", effort: "low" },
        outputSchema: { type: "object" },
      },
    },
  ));

// Held sends must be delivered before the MCP result allows the next model round.
test("a continuing handler offers held steers before returning its result", () =>
  run(
    (f, s, _events, next) =>
      Effect.gen(function* () {
        const client = yield* connect(f);
        yield* s.startTurn(start);
        yield* s.steerTurn({ turnId: "one", message: "held" });
        expect(f.sends).toHaveLength(1);
        yield* send(f, [
          blockMessage("message-1", chain, [
            { id: "call-1", name: "mcp__neuve__work", input: {} },
          ]),
        ]);
        yield* next("tool.started");
        expect(
          yield* Effect.promise(() =>
            client.callTool({
              name: "work",
              arguments: {},
              _meta: { [TOOL_USE_ID_META]: "call-1" },
            }),
          ),
        ).toMatchObject({ content: [{ type: "text", text: "fixture" }] });
        expect(f.sends.map((m) => m.message.content)).toEqual([
          "fixture",
          "held",
        ]);
        expect(f.sends[1]!.priority).toBe("now");
        yield* send(f, [result()]);
        yield* next("turn.finished");
      }),
    {
      policy: {
        ...policy,
        tools: [definition(() => Effect.succeed({ text: "fixture" }))],
      },
    },
  ));

// A tool-capable session can also end a model round without invoking a handler.
test("a no-tool response offers held steers and keeps the turn open", () =>
  run(
    (f, s, events, next) =>
      Effect.gen(function* () {
        yield* s.startTurn(start);
        yield* s.steerTurn({ turnId: "one", message: "held" });
        expect(f.sends).toHaveLength(1);
        yield* send(f, [
          blockMessage("message-1", chain),
          result({
            user_message_uuids: [f.sends[0]!.uuid!],
            queued_turn_count: 0,
          }),
          { ...begin("message-2"), user_message_uuid: f.sends[0]!.uuid! },
        ]);
        // A subsequent event provides an ordered pump barrier.
        yield* send(f, [
          {
            type: "rate_limit_event",
            session_id: SESSION_ID,
            uuid: crypto.randomUUID(),
            rate_limit_info: { status: "allowed" },
          },
        ]);
        yield* next("rate-limit");
        expect(f.sends.map((m) => m.message.content)).toEqual([
          "fixture",
          "held",
        ]);
        expect(events.filter((e) => e.type === "turn.finished")).toHaveLength(
          0,
        );
        yield* send(f, [
          blockMessage("message-2", lastChain),
          result({
            user_message_uuids: [f.sends[1]!.uuid!],
            queued_turn_count: 0,
          }),
        ]);
        expect(yield* next("turn.finished")).toMatchObject({
          outcome: { status: "completed" },
        });
      }),
    {
      policy: {
        ...policy,
        tools: [definition(() => Effect.succeed({ text: "unused" }))],
      },
    },
  ));

// Lifecycle replacement must not save a control result from the previous generation.
test("a model switch cannot save its selection after the child reopens", () =>
  run(
    (f, s) =>
      Effect.gen(function* () {
        const switching = yield* s
          .setModel({ id: "model-a", effort: "high" })
          .pipe(Effect.forkScoped);
        yield* Effect.promise(() => f.modelStarted.promise);
        yield* s.startTurn({ ...start, final: true });
        f.modelRelease.resolve();
        expect(yield* Fiber.join(switching).pipe(Effect.flip)).toMatchObject({
          reason: "provider-failed",
        });
        expect(f.children[0]!.closed).toBe(true);
        expect(f.children[1]!.options).toMatchObject({
          model: "initial-model",
          effort: "low",
        });
      }).pipe(Effect.ensuring(Effect.sync(() => f.modelRelease.resolve()))),
    {
      policy: {
        ...policy,
        model: { id: "initial-model", effort: "low" },
        outputSchema: { type: "object" },
      },
    },
  ));

// A partial failure during a running turn must release that turn for the next start.
test("a partial model switch failure ends an active turn and reopens coherently", () =>
  run(
    (f, s, _events, next) =>
      Effect.gen(function* () {
        yield* s.startTurn(start);
        f.settingsFailure.enabled = true;
        expect(
          yield* s
            .setModel({ id: "model-b", effort: "high" })
            .pipe(Effect.flip),
        ).toMatchObject({ reason: "provider-failed" });
        expect(yield* next("turn.finished")).toMatchObject({
          outcome: {
            status: "failed",
            disposition: "reusable",
            failure: { reason: "provider-failed" },
          },
        });
        yield* s.startTurn({ ...start, turnId: "two" });
        expect(f.children[1]!.options).toMatchObject({
          model: "initial-model",
          effort: "low",
        });
        yield* send(f, [result()]);
        expect(yield* next("turn.finished")).toMatchObject({
          outcome: { status: "completed" },
        });
      }),
    { policy: { ...policy, model: { id: "initial-model", effort: "low" } } },
  ));

// Advance the real adapter's 25-second SDK deadline without waiting on wall time.
test("an effort timeout retires a partially switched child", () =>
  run(
    (f, s) =>
      Effect.gen(function* () {
        f.settingsFailure.stall = true;
        const switching = yield* s
          .setModel({ id: "model-b", effort: "high" })
          .pipe(Effect.forkScoped);
        yield* Effect.promise(() => f.settingsStarted.promise);
        yield* TestClock.adjust("25 seconds");
        expect(yield* Fiber.join(switching).pipe(Effect.flip)).toMatchObject({
          reason: "provider-failed",
        });
        expect(f.children[0]!.closed).toBe(true);
        yield* s.startTurn({ ...start, final: true });
        expect(f.children[1]!.options).toMatchObject({
          model: "initial-model",
          effort: "low",
        });
      }).pipe(Effect.provide(TestClock.layer())),
    {
      policy: {
        ...policy,
        model: { id: "initial-model", effort: "low" },
        outputSchema: { type: "object" },
      },
    },
  ));
