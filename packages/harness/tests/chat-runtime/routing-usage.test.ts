import { expect, test } from "bun:test";
import { FakeRuntime, caps, fixture } from "./fixture.ts";

test("turn-only counters survive the pi transcript without changing a message's context usage", async () => {
  const fake = new FakeRuntime();
  fake.capabilities = {
    ...caps,
    toolEndsTurn: false,
    resumeInTurn: false,
    perMessageUsage: false,
  };
  const run = await fixture({ fake });
  try {
    fake.frames.push({
      text: "ok",
      modelUsage: { subscription: false },
      beforeMessage() {
        fake.opened[0]!.session.emit({
          type: "usage",
          scope: "turn",
          usage: {
            input: 5,
            output: 1,
            cacheRead: 0,
            cacheWrite5m: 0,
            cacheWrite1h: 0,
          },
          costUsd: null,
        });
      },
    });
    expect((await run.submit("hello")).status).toBe("done");
    const message = (await run.messages()).findLast(
      (item) => item.role === "assistant",
    )!;
    expect(message.usage.totalTokens).toBe(0);
    const turn = message.diagnostics?.find((item) => item.type === "neuve.turn")
      ?.details?.["turnId"];
    expect(turn).toBeString();
    expect(
      message.diagnostics?.filter((item) => item.type === "neuve.usage"),
    ).toEqual([
      {
        type: "neuve.usage",
        timestamp: Date.parse("2026-11-10T12:00:00Z"),
        details: {
          turnId: turn!,
          scope: "turn",
          subscription: false,
          usage: {
            input: 10,
            output: 4,
            cacheRead: 2,
            cacheWrite5m: 1,
            cacheWrite1h: 0,
          },
          costUsd: null,
        },
      },
    ]);
  } finally {
    await run.close();
  }
});
