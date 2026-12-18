import { expect, test } from "bun:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
} from "@earendil-works/pi-ai";
import {
  createRegistry,
  Harness,
  MemoryStorage,
} from "@earendil-works/pi-durable";
import { Effect } from "effect";
import { callSlots, limitProvider } from "../../../src/pi/call-slots.ts";
import { REVIEW_SETTINGS } from "../../../src/pi/host.ts";
import {
  nativeRetryAdmission,
  NativeAttemptsDoc,
} from "../../../src/pi/providers/retry-admission.ts";
import type { RunLogRecord } from "../../../src/run-log.ts";

// A deployment's shared hold must not keep a call slot that other conversations of the run could use.
test("a route's shared retry deadline is waited out before the call takes a slot and before its attempt is counted", async () => {
  const requests: Array<{ id: string; at: number }> = [];
  const records: RunLogRecord[] = [];
  const holding = Promise.withResolvers<void>();
  const log = {
    path: "",
    read: () => records,
    write: (record: RunLogRecord) => {
      records.push(record);
      if (
        record.type === "span.start" &&
        record.name === "harness.retry-after.wait"
      )
        holding.resolve();
    },
  };
  const models = createModels();
  const retry = nativeRetryAdmission(REVIEW_SETTINGS);
  const slotRuns: Array<Promise<unknown>> = [];
  const slots = callSlots(1, (effect, signal) => {
    const running = Effect.runPromise(
      effect,
      signal === undefined ? undefined : { signal },
    );
    slotRuns.push(running);
    return running;
  });
  const harness = await Harness.open(
    new MemoryStorage(),
    { models, registry: createRegistry(), settings: retry.settings },
    context,
  );
  let until = 0;
  try {
    const [held, free] = await Promise.all(
      ["held", "free"].map(async (id) => {
        const conversation = await harness.createConversation(
          {
            ownership: { kind: "ownerless" },
            agent: { model: { provider: id, modelId: "model-1" } },
          },
          context,
        );
        const fake = fauxProvider({
          provider: id,
          models: [{ id: "model-1" }],
          tokensPerSecond: 100_000,
        });
        fake.setResponses([
          () => {
            requests.push({ id, at: Date.now() });
            return fauxAssistantMessage("ok");
          },
        ]);
        models.setProvider(
          retry.provider(
            limitProvider(fake.provider, slots, {
              provider: "compatible",
              model: "model-1",
            }),
            {
              harness,
              conversationId: conversation.id,
              log,
              ...(id === "held" ? { routeRetryAt: () => until } : {}),
            },
          ),
        );
        return conversation;
      }),
    );
    until = Date.now() + 1_000;
    const waiting = await held!.submit(
      { type: "input", content: "held" },
      context,
    );
    await Promise.race([holding.promise, waiting.wait(context)]);
    expect(requests).toEqual([]);
    expect(
      await harness
        .snapshot(NativeAttemptsDoc, context)
        .then((doc) => Object.values(doc?.generations ?? {})),
    ).toEqual([]);
    const other = await free!.submit(
      { type: "input", content: "free" },
      context,
    );
    expect((await other.wait(context)).status).toBe("done");
    expect(requests.map((request) => request.id)).toEqual(["free"]);
    expect(requests[0]!.at).toBeLessThan(until);
    expect((await waiting.wait(context)).status).toBe("done");
    expect(requests.map((request) => request.id)).toEqual(["free", "held"]);
    expect(requests[1]!.at).toBeGreaterThanOrEqual(until);
    expect(
      Object.values(
        (await harness.snapshot(NativeAttemptsDoc, context))?.generations ?? {},
      ),
    ).toEqual([[1], [1]]);
  } finally {
    await harness.close(context);
    await Promise.allSettled(slotRuns);
  }
});
