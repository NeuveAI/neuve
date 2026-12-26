import {
  policy,
  begin,
  end,
  stop,
  blockMessage,
  definition,
  type Fixture,
  run,
  send,
  connect,
  start,
  chain,
} from "./session-fixture.ts";
import { expect, test } from "bun:test";
import { Effect, Fiber } from "effect";
import { TOOL_USE_ID_META } from "../src/tools.ts";
import { result, SESSION_ID } from "./frames.ts";

const barrier = (f: Fixture) =>
  send(f, [
    {
      type: "rate_limit_event",
      session_id: SESSION_ID,
      uuid: crypto.randomUUID(),
      rate_limit_info: { status: "allowed" },
    },
  ]);

// Publication happens at message_stop even when no later frame arrives.
test("message_stop publishes before any later model frame or result", () =>
  run((f, s, events, next) =>
    Effect.gen(function* () {
      yield* s.startTurn(start);
      yield* send(f, [
        begin(),
        blockMessage("message-1", chain),
        end(),
        stop(),
      ]);
      yield* barrier(f);
      yield* next("rate-limit");
      expect(events.filter((e) => e.type === "message.finished")).toHaveLength(
        1,
      );
    }),
  ));

// A completed content block is not a completed model response. Stop must not promote it.
test("stopping an incomplete model response emits no message.finished", () =>
  run((f, s, events, next) =>
    Effect.gen(function* () {
      yield* s.startTurn(start);
      const before = (yield* s.continuation).resumePoint;
      yield* send(f, [begin(), blockMessage("message-1", chain)]);
      yield* barrier(f);
      yield* next("rate-limit");
      yield* s.interruptTurn({ turnId: "one", reason: "stop" });
      expect(yield* next("turn.finished")).toMatchObject({
        outcome: { status: "interrupted", reason: "stop" },
      });
      expect(events.filter((e) => e.type === "message.finished")).toHaveLength(
        0,
      );
      expect((yield* s.continuation).resumePoint).toBe(before);
    }),
  ));

// A continuing call must not expose steers that survive a sibling's endTurn.
test("mixed parallel tool outcomes discard the held steer before endTurn", () => {
  const bothStarted = Promise.withResolvers<void>();
  const continueRelease = Promise.withResolvers<void>();
  const endRelease = Promise.withResolvers<void>();
  let running = 0;
  return run(
    (f, s, _events, next) =>
      Effect.gen(function* () {
        const client = yield* connect(f);
        yield* s.startTurn(start);
        yield* send(f, [
          begin(),
          blockMessage("message-1", chain, [
            { id: "call-continue", name: "mcp__neuve__work", input: {} },
            { id: "call-end", name: "mcp__neuve__work", input: {} },
          ]),
          end("tool_use"),
          stop(),
        ]);
        yield* next("tool.started");
        yield* next("tool.started");
        const invoke = (id: string) =>
          Effect.promise(() =>
            client.callTool({
              name: "work",
              arguments: {},
              _meta: { [TOOL_USE_ID_META]: id },
            }),
          ).pipe(Effect.forkScoped);
        const continuing = yield* invoke("call-continue");
        const ending = yield* invoke("call-end");
        yield* Effect.promise(() => bothStarted.promise);
        yield* s.steerTurn({ turnId: "one", message: "fixture" });
        expect(f.sends).toHaveLength(1);
        continueRelease.resolve();
        yield* Fiber.join(continuing);
        expect(f.sends).toHaveLength(1);
        endRelease.resolve();
        expect(yield* Fiber.join(ending)).toMatchObject({
          _meta: { "claude/endTurn": true },
        });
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
          definition((_input, call) =>
            Effect.gen(function* () {
              if (++running === 2) bothStarted.resolve();
              const ending = call?.callId === "call-end";
              yield* Effect.promise(() =>
                ending ? endRelease.promise : continueRelease.promise,
              );
              return {
                text: "fixture",
                ...(ending ? { endTurn: true as const } : {}),
              };
            }),
          ),
        ],
      },
    },
  ).finally(() => {
    continueRelease.resolve();
    endRelease.resolve();
  });
});

for (const scenario of [
  { name: "second ends", ends: true, between: false },
  { name: "both continue", ends: false, between: false },
  { name: "steer arrives between calls", ends: true, between: true },
]) {
  test(`serial calls: ${scenario.name}`, () =>
    run(
      (f, s, _events, next) =>
        Effect.gen(function* () {
          const client = yield* connect(f);
          yield* s.startTurn(start);
          yield* send(f, [
            begin(),
            blockMessage("message-1", chain, [
              { id: "call-continue", name: "mcp__neuve__work", input: {} },
              { id: "call-last", name: "mcp__neuve__work", input: {} },
            ]),
            end("tool_use"),
            stop(),
          ]);
          yield* next("tool.started");
          yield* next("tool.started");
          if (!scenario.between)
            yield* s.steerTurn({ turnId: "one", message: "held" });
          const invoke = (id: string) =>
            Effect.promise(() =>
              client.callTool({
                name: "work",
                arguments: {},
                _meta: { [TOOL_USE_ID_META]: id },
              }),
            );
          yield* invoke("call-continue");
          expect(f.sends).toHaveLength(1);
          if (scenario.between)
            yield* s.steerTurn({ turnId: "one", message: "held" });
          const reply = yield* invoke("call-last");
          expect(f.sends.map((m) => m.message.content)).toEqual(
            scenario.ends ? ["fixture"] : ["fixture", "held"],
          );
          if (scenario.ends)
            expect(reply).toMatchObject({ _meta: { "claude/endTurn": true } });
          yield* send(f, [
            result({
              user_message_uuid: f.sends[0]!.uuid!,
              user_message_uuids: [f.sends[0]!.uuid!],
              queued_turn_count: scenario.ends ? 0 : 1,
            }),
          ]);
          if (!scenario.ends)
            yield* send(f, [
              result({
                user_message_uuid: f.sends[1]!.uuid!,
                user_message_uuids: [f.sends[1]!.uuid!],
                queued_turn_count: 0,
              }),
            ]);
          expect(yield* next("turn.finished")).toMatchObject({
            outcome: { status: "completed" },
          });
          expect(f.sends).toHaveLength(scenario.ends ? 1 : 2);
        }),
      {
        policy: {
          ...policy,
          tools: [
            definition((_input, call) =>
              Effect.succeed({
                text: "fixture",
                ...(scenario.ends && call?.callId === "call-last"
                  ? { endTurn: true as const }
                  : {}),
              }),
            ),
          ],
        },
      },
    ));
}

// Why: any MCP error flag can override a sibling's endTurn. Tool failures stay in the text
// and runtime events, while only the ending result carries the marker.
for (const ending of [true, false])
  test(`errored tool result ${ending ? "ending" : "continuing"} the turn omits the MCP error flag`, () =>
    run(
      (f, s, events, next) =>
        Effect.gen(function* () {
          const client = yield* connect(f);
          yield* s.startTurn(start);
          yield* send(f, [
            begin(),
            blockMessage("message-1", chain, [
              { id: "call-refused", name: "mcp__neuve__work", input: {} },
            ]),
            end("tool_use"),
            stop(),
          ]);
          yield* next("tool.started");
          const reply = yield* Effect.promise(() =>
            client.callTool({
              name: "work",
              arguments: {},
              _meta: { [TOOL_USE_ID_META]: "call-refused" },
            }),
          );
          expect(reply).toEqual({
            content: [{ type: "text", text: "Not submitted." }],
            isError: false,
            ...(ending ? { _meta: { "claude/endTurn": true } } : {}),
          });
          expect(yield* next("tool.finished")).toMatchObject({
            callId: "call-refused",
            errored: true,
          });
          if (!ending) return;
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
          expect(
            events.filter((event) => event.type === "message.finished"),
          ).toHaveLength(1);
        }),
      {
        policy: {
          ...policy,
          tools: [
            definition(() =>
              Effect.succeed({
                text: "Not submitted.",
                error: "CheckFailed",
                ...(ending ? { endTurn: true as const } : {}),
              }),
            ),
          ],
        },
      },
    ));

// Why: Claude Code lets any errored sibling override claude/endTurn, even if it returned first.
for (const errorFirst of [true, false])
  test(`end-turn survives a failed sibling returned ${errorFirst ? "before" : "after"} it`, () =>
    run(
      (f, s, events, next) =>
        Effect.gen(function* () {
          const client = yield* connect(f);
          yield* s.startTurn(start);
          yield* send(f, [
            begin(),
            blockMessage("message-1", chain, [
              { id: "failed", name: "mcp__neuve__work", input: {} },
              { id: "ending", name: "mcp__neuve__work", input: {} },
            ]),
            end("tool_use"),
            stop(),
          ]);
          yield* next("message.finished");
          for (const callId of errorFirst
            ? ["failed", "ending"]
            : ["ending", "failed"]) {
            const reply = yield* Effect.promise(() =>
              client.callTool({
                name: "work",
                arguments: {},
                _meta: { [TOOL_USE_ID_META]: callId },
              }),
            );
            expect(reply).toEqual({
              content: [
                {
                  type: "text",
                  text: callId === "failed" ? "Lookup refused." : "Submitted.",
                },
              ],
              isError: false,
              ...(callId === "ending"
                ? { _meta: { "claude/endTurn": true } }
                : {}),
            });
          }
          yield* send(f, [result()]);
          expect(yield* next("turn.finished")).toMatchObject({
            outcome: { status: "completed" },
          });
          expect(
            events.filter((event) => event.type === "tool.finished"),
          ).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ callId: "failed", errored: true }),
              expect.objectContaining({ callId: "ending", errored: false }),
            ]),
          );
        }),
      {
        policy: {
          ...policy,
          tools: [
            definition((_input, call) =>
              Effect.succeed(
                call?.callId === "failed"
                  ? { text: "Lookup refused.", error: "LookupFailed" }
                  : { text: "Submitted.", endTurn: true },
              ),
            ),
          ],
        },
      },
    ));
