import { expect, setSystemTime, test } from "bun:test";
import { Effect, Exit, Scope } from "effect";
import { z } from "zod";
import { storedOutput } from "../../../src/pipeline.ts";
import {
  createModels,
  isRetryableAssistantError,
  type Context,
  type Provider,
} from "@earendil-works/pi-ai";
import {
  callSlots,
  limitProvider,
  type CallSlots,
} from "../../../src/pi/call-slots.ts";
import { Scheduler, type Observation } from "../../../src/budget/scheduler.ts";
import type { ConversationId } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { endpointRef, Endpoint } from "@neuve/runtime/routing";
import { endpointRetryAt } from "@neuve/runtime/routing-store";
import {
  delayReview,
  reviewEndpoint,
  withReviewRouting,
} from "../../fixtures/review-routing.ts";
import type { RunLogRecord } from "../../../src/run-log.ts";
import { compatibleRoute } from "../../../src/route.ts";
import type { Budget } from "../../../src/budget/scheduler.ts";
import { budgetTransport } from "../../../src/pi/attempt.ts";
import { routeFailureOf } from "../../../src/pi/providers/failure.ts";
import type { ModelCaptureEvent } from "../../../src/pi/capture/types.ts";
import {
  createAgentRouteProvider,
  type RouteTransportOptions,
} from "../../../src/pi/providers/agent-route-provider.ts";
import {
  buildReceipt,
  formatReceipt,
  modelCallCounts,
} from "../../../src/receipt.ts";
import { RunReceipt } from "@neuve/records-schema";
import { openEndpoint } from "../providers/fixture.ts";
import { world, settled } from "./fixture.ts";

const compatible = async (
  test: (
    profile: Endpoint,
    server: ReturnType<typeof openEndpoint>,
    save: (profile: Endpoint) => void,
  ) => Promise<void>,
) =>
  withReviewRouting(async (config, write) => {
    const server = openEndpoint();
    const save = (endpoint: Endpoint) => {
      config.endpoints = [endpoint];
      write();
    };
    try {
      const profile = {
        ...reviewEndpoint,
        baseUrl: server.server.url.origin + "/prefix/v1",
      };
      save(profile);
      await test(profile, server, save);
    } finally {
      server.stop();
    }
  });

const tools = (name: string, args: unknown) => ({
  tool_calls: [
    {
      index: 0,
      id: "call-" + name,
      type: "function",
      function: { name, arguments: JSON.stringify(args) },
    },
  ],
});
const response =
  (
    id: string,
    delta: Record<string, unknown>,
    reason: string,
    options: {
      model?: string;
      missing?: boolean;
      inputOnly?: boolean;
      cached?: number;
      written?: number;
    } = {},
  ) =>
  () => {
    const base = {
      id,
      model: options.model ?? "served-model",
      object: "chat.completion.chunk",
    };
    const frames = [
      {
        ...base,
        choices: [
          {
            index: 0,
            delta: { role: "assistant", ...delta },
            finish_reason: null,
          },
        ],
      },
      { ...base, choices: [{ index: 0, delta: {}, finish_reason: reason }] },
      ...(options.missing
        ? []
        : [
            {
              ...base,
              choices: [],
              usage: {
                prompt_tokens: 120,
                completion_tokens: options.inputOnly ? 0 : 10,
                total_tokens: options.inputOnly ? 120 : 130,
                prompt_tokens_details: {
                  cached_tokens: options.cached ?? 30,
                  cache_creation_tokens: options.written,
                },
                completion_tokens_details: {
                  reasoning_tokens: options.inputOnly ? 0 : 3,
                },
              },
            },
          ]),
    ];
    return new Response(
      frames.map((f) => "data: " + JSON.stringify(f) + "\n\n").join("") +
        "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } },
    );
  };

// A usable review must cross the actual stage, durable pi binding, tool and final generation boundaries.
test(
  "a keyless compatible stage reopens after a tool, disables tools for final JSON and counts both calls once",
  () =>
    compatible(async (profile, server, save) => {
      profile.verified = { ...profile.verified!, reasoningEffort: "none" };
      save(profile);
      const route = compatibleRoute(profile);
      const run = await world(
        "compatible",
        1,
        false,
        false,
        "openai-completions",
        { route },
      );
      server.respond(
        response("first", tools("probe", { n: 3 }), "tool_calls", {
          written: 8,
        }),
        response("last", { content: '{"answer":7}' }, "stop"),
      );
      const paused = Promise.withResolvers<void>();
      run.pauseRound(async (signal) => {
        paused.resolve();
        await new Promise<void>((_resolve, reject) =>
          signal?.addEventListener("abort", () => reject(new Error("closed")), {
            once: true,
          }),
        );
      });
      const first = await run.open();
      const id = await run.start(first);
      await first.harness.resume();
      await paused.promise;
      await first.harness.close(context);
      expect(run.probes).toEqual([{ n: 3 }]);
      run.pauseRound(undefined);
      const opened = await run.open();
      try {
        await opened.harness.resume();
        const result = await settled(opened.harness, id);
        expect(run.probes).toEqual([{ n: 3 }]);
        expect(
          await Effect.runPromise(
            storedOutput(run.ctx, result.key!, z.unknown()),
          ),
        ).toMatchObject({ output: { answer: 7 } });
        expect(result.agentResult?.finalGeneration).toBe(true);
        expect(run.backstops).toEqual([]);
        expect(server.received).toHaveLength(2);
        const [normal, final] = server.received;
        expect(normal?.path).toBe("/prefix/v1/chat/completions");
        expect(normal?.headers.get("authorization")).toBeNull();
        expect(normal?.body).toMatchObject({
          model: profile.modelId,
          reasoning_effort: "none",
          max_tokens: 4096,
          stream_options: { include_usage: true },
        });
        expect(JSON.stringify(normal?.body.tools)).toContain("submit_frame");
        expect(JSON.stringify(normal?.body.tools)).not.toContain('"pattern":');
        expect(final?.body.tools).toBeUndefined();
        expect(final?.body.reasoning_effort).toBe("none");
        expect(final?.body.response_format).toMatchObject({
          type: "json_schema",
          json_schema: { strict: true },
        });
        expect(JSON.stringify(final?.body.messages)).toContain("probed 3");
        const built = buildReceipt({
          ...run.ctx,
          generation: 0,
          jobSeq: 1,
          enqueuedAt: new Date(run.ctx.startedAt).toISOString(),
          endedAt: Date.now(),
          stages: [result],
          records: run.ctx.log.read(),
        });
        expect(built.route).toMatchObject({
          deployment: endpointRef(profile).provider,
          actualModel: "served-model",
          credentialSource: "none",
          effort: "off",
        });
        expect(built.totals).toMatchObject({
          modelCalls: 2,
          costUsd: null,
          usage: {
            input: 172,
            cacheRead: 60,
            cacheWrite5m: 8,
            output: 20,
            thinking: 6,
          },
        });
        expect(formatReceipt(built)).not.toContain("ChatGPT");
        const {
          type: _type,
          runId: _id,
          range: _range,
          cycleId: _cycle,
          ...payload
        } = built;
        expect(RunReceipt.safeParse(payload).success).toBe(true);
      } finally {
        await opened.harness.close(context);
        await Effect.runPromise(
          Scope.close(run.scope, Exit.succeed(undefined)),
        );
      }
    }),
  15_000,
);

// Incomplete or untrusted submissions must never reach the tool handler, even after a retry.
test("a compatible review refuses truncation, missing usage, changed models, oversized turns and revoked deployments", () =>
  compatible(async (profile, server, save) => {
    profile.rates = {
      input: 1.75,
      output: 8,
      cacheRead: 0.25,
      cacheWrite: 2.25,
    };
    save(profile);
    const route = compatibleRoute(profile);
    const models = createModels();
    const records: RunLogRecord[] = [];
    const logicalProvider = "review.stage";
    models.setProvider(
      createAgentRouteProvider({
        route,
        logicalProvider,
        credentialInspection: "ephemeral",
        log: {
          path: "",
          read: () => records,
          write: (record) => records.push(record),
        },
        capture: () => {},
        readBinding: async () => ({
          runId: "test",
          stage: "frame",
          agent: "frame",
          conversationId: 7 as ConversationId,
          logicalProvider,
          physicalProvider: route.provider,
          physicalModel: route.model,
          mode: { kind: "normal" },
        }),
      }),
    );
    const model = models.getModel(logicalProvider, route.model)!;
    const ask = (content: string) => {
      const context: Context = {
        messages: [{ role: "user", timestamp: 1, content }],
      };
      return models.complete(model, context);
    };
    const submit = tools("submit_frame", { answer: 7 });
    server.respond(
      response("bad", submit, "length"),
      response("absent", submit, "tool_calls", { missing: true }),
      response("remap", submit, "tool_calls", { model: "other" }),
      response("bad-cache", submit, "tool_calls", { cached: 121 }),
      response("empty", {}, "stop", { inputOnly: true, written: 8 }),
      response("unmetered-tool", submit, "tool_calls", { inputOnly: true }),
      response(
        "repeated",
        {
          tool_calls: [
            ...submit.tool_calls,
            { ...submit.tool_calls[0]!, index: 1, id: "another" },
          ],
        },
        "tool_calls",
      ),
      response("valid", submit, "tool_calls"),
    );
    for (const _ of [1, 2, 3])
      expect((await ask("Review")).stopReason).toBe("error");
    const malformed = await ask("Review");
    expect(malformed.stopReason).toBe("error");
    expect(malformed.usage.totalTokens).toBe(0);
    const empty = await ask("Review");
    expect(empty.stopReason).toBe("error");
    expect(empty.usage).toMatchObject({
      input: 82,
      cacheRead: 30,
      cacheWrite: 8,
      output: 0,
      totalTokens: 120,
      cost: { total: 0.000169 },
    });
    const unmetered = await ask("Review");
    expect(unmetered.stopReason).toBe("error");
    expect(unmetered.content).toHaveLength(0);
    expect(unmetered.usage.totalTokens).toBe(120);
    const calls = records.filter((record) => record.type === "model.call");
    expect(calls.at(-2)).toMatchObject({
      usage: { input: 82, cacheRead: 30, cacheWrite5m: 8, output: 0 },
      costUsd: 0.000169,
    });
    expect(calls.at(-1)).toMatchObject({
      partialUsage: true,
      usage: { input: 90, cacheRead: 30, output: 0 },
      costUsd: null,
    });
    const repeated = await ask("Review");
    expect(repeated.stopReason).toBe("error");
    expect(repeated.usage.totalTokens).toBe(130);
    expect(repeated.content).toHaveLength(0);
    expect((await ask("Review")).stopReason).toBe("toolUse");
    expect((await ask("x".repeat(90_000))).stopReason).toBe("error");
    save({ ...profile, revision: "updated" });
    expect((await ask("Review")).stopReason).toBe("error");
    expect(server.received).toHaveLength(8);
  }));

/** A review conversation already bound to the deployment, as each worker process opens it again. */
const bound = (
  profile: Endpoint,
  records: RunLogRecord[],
  captured: ModelCaptureEvent[],
  transport: Pick<RouteTransportOptions, "fetch" | "observeEndpoint"> = {},
  /** Runs inside each capture write, which the call awaits. */
  onCapture?: (event: ModelCaptureEvent) => Promise<void> | void,
  /** The run's model-call slots, as the review host limits every conversation's provider. */
  slots?: CallSlots,
) => {
  const route = compatibleRoute(profile);
  const logicalProvider = "review.stage";
  const models = createModels();
  const limit = (provider: Provider) =>
    slots === undefined
      ? provider
      : limitProvider(provider, slots, {
          provider: route.provider,
          model: route.model,
        });
  models.setProvider(
    limit(
      createAgentRouteProvider({
        route,
        logicalProvider,
        credentialInspection: "ephemeral",
        log: {
          path: "",
          read: () => records,
          write: (record) => records.push(record),
        },
        capture: (event) => {
          captured.push(event);
          return onCapture?.(event);
        },
        ...transport,
        readBinding: async () => ({
          runId: "test",
          stage: "frame",
          agent: "frame",
          conversationId: 7 as ConversationId,
          logicalProvider,
          physicalProvider: route.provider,
          physicalModel: route.model,
          mode: { kind: "normal" },
        }),
      }),
    ),
  );
  const model = models.getModel(logicalProvider, route.model)!;
  return (content: string, signal?: AbortSignal) =>
    models.complete(
      model,
      { messages: [{ role: "user", timestamp: 1, content }] },
      signal === undefined ? {} : { signal },
    );
};

/** The deployment answering in process: each request is kept with when it arrived, then answered in order. */
const served = (...answers: Array<() => Response>) => {
  const received: Array<{ at: number; body: Record<string, unknown> }> = [];
  const fetch = Object.assign(
    async (
      _input: Parameters<typeof globalThis.fetch>[0],
      init?: RequestInit,
    ) => {
      received.push({ at: Date.now(), body: JSON.parse(String(init?.body)) });
      return (
        answers.shift()?.() ?? new Response("no responder", { status: 500 })
      );
    },
    { preconnect: globalThis.fetch.preconnect },
  );
  return { received, fetch };
};

// A deadline another worker publishes binds every later dispatch of a review already pinned to the deployment.
test("a bound compatible review sends nothing while another worker's Retry-After holds its deployment, then dispatches there", () =>
  withReviewRouting(async (_config, save) => {
    save();
    const profile = reviewEndpoint;
    const records: RunLogRecord[] = [];
    const captured: ModelCaptureEvent[] = [];
    const submit = tools("submit_frame", { answer: 7 });
    const server = served(
      response("before", submit, "tool_calls"),
      response("after", submit, "tool_calls"),
    );
    const held = () =>
      records.filter(
        (record) =>
          record.type === "span.start" &&
          record.name === "harness.route.retry-after.wait",
      ).length;
    const requests = () =>
      captured.filter((event) => event.type === "model.request").length;
    const review = bound(profile, records, captured, { fetch: server.fetch });
    expect((await review("Review")).stopReason).toBe("toolUse");

    // Published 250 ms before it ends, so the wait is real but short.
    setSystemTime(new Date(Date.now() - 299_750));
    try {
      await delayReview(profile);
    } finally {
      setSystemTime();
    }
    const until = endpointRetryAt(endpointRef(profile))!;
    expect(until).toBeGreaterThan(Date.now());
    const resumed = await review("Review");
    expect(resumed.stopReason).toBe("toolUse");
    expect(server.received).toHaveLength(2);
    expect(server.received[1]!.at).toBeGreaterThanOrEqual(until);
    expect(server.received[1]!.body.model).toBe(profile.modelId);
    expect(held()).toBe(1);

    // The same review opened again by a restarted worker, cancelled while the hold lasts.
    await delayReview(profile);
    const waiting = new Promise<void>((resolve) => {
      const write = records.push.bind(records);
      records.push = (...items) => {
        const length = write(...items);
        if (held() === 2) resolve();
        return length;
      };
    });
    const controller = new AbortController();
    const pending = bound(profile, records, captured, { fetch: server.fetch })(
      "Review",
      controller.signal,
    );
    await Promise.race([waiting, pending]);
    expect(server.received).toHaveLength(2);
    controller.abort();
    const aborted = await pending;
    expect(aborted.stopReason).toBe("aborted");
    expect(aborted.usage.totalTokens).toBe(0);
    expect(aborted.content).toEqual([]);
    expect(server.received).toHaveLength(2);
    expect(requests()).toBe(2);
    expect(modelCallCounts(records)).toEqual({
      modelCalls: 2,
      failedModelCalls: 0,
      abortedModelCalls: 0,
    });
    expect(
      records.filter(
        (record) => record.type === "model.call" && record.usage !== undefined,
      ),
    ).toHaveLength(2);
  }));

/** Another worker's real retry hint, ending `ms` from now. */
const publishHold = async (profile: Endpoint, ms: number) => {
  setSystemTime(new Date(Date.now() - 300_000 + ms));
  try {
    await delayReview(profile);
  } finally {
    setSystemTime();
  }
  return endpointRetryAt(endpointRef(profile))!;
};

// Recording a request takes time, and another worker may publish a pause meanwhile.
test("a hold published while a compatible request is recorded stops it at the wire until the deadline, under the same policy and cancellation", () =>
  withReviewRouting(async (config, save) => {
    save();
    const profile = reviewEndpoint;
    const records: RunLogRecord[] = [];
    const captured: ModelCaptureEvent[] = [];
    const server = served(
      response("late", tools("submit_frame", { answer: 7 }), "tool_calls"),
    );
    let publish: (() => Promise<number>) | undefined;
    let until = 0;
    const review = bound(
      profile,
      records,
      captured,
      { fetch: server.fetch },
      async (event) => {
        const next = publish;
        if (event.type !== "model.request" || next === undefined) return;
        publish = undefined;
        until = await next();
      },
    );
    const holds = () =>
      records.filter(
        (record) =>
          record.type === "span.start" &&
          record.name === "harness.route.retry-after.wait",
      ).length;
    const holding = () => {
      const count = holds() + 1;
      return new Promise<void>((resolve) => {
        const write = records.push.bind(records);
        records.push = (...items) => {
          const length = write(...items);
          if (holds() >= count) resolve();
          return length;
        };
      });
    };
    const calls = () =>
      records.filter((record) => record.type === "model.call");
    const sentAt = () =>
      calls().flatMap((record) =>
        record["sentAt"] === undefined
          ? []
          : [Date.parse(String(record["sentAt"]))],
      );

    // A short pause is waited out, then the one request goes to the same deployment.
    publish = () => publishHold(profile, 500);
    const resumed = await review("Review");
    expect(until).toBeGreaterThan(0);
    expect(resumed.stopReason).toBe("toolUse");
    expect(server.received).toHaveLength(1);
    expect(server.received[0]!.at).toBeGreaterThanOrEqual(until);
    expect(server.received[0]!.body.model).toBe(profile.modelId);
    expect(sentAt()).toHaveLength(1);
    expect(sentAt()[0]).toBeGreaterThanOrEqual(until - 1);
    expect(modelCallCounts(records)).toEqual({
      modelCalls: 1,
      failedModelCalls: 0,
      abortedModelCalls: 0,
    });

    // A deployment withdrawn during the pause is refused when the pause ends.
    publish = () => publishHold(profile, 300);
    const withdrawn = holding();
    const refused = review("Review");
    await Promise.race([withdrawn, refused]);
    config.endpoints = [];
    save();
    expect((await refused).stopReason).toBe("error");
    expect(server.received).toHaveLength(1);
    config.endpoints = [profile];
    save();

    // A call cancelled during the pause sends nothing and reports no tokens.
    publish = () => publishHold(profile, 300_000);
    const cancelling = holding();
    const controller = new AbortController();
    const pending = review("Review", controller.signal);
    await Promise.race([cancelling, pending]);
    expect(server.received).toHaveLength(1);
    controller.abort();
    const aborted = await pending;
    expect(aborted.stopReason).toBe("aborted");
    expect(aborted.usage.totalTokens).toBe(0);
    expect(server.received).toHaveLength(1);
    expect(sentAt()).toHaveLength(1);
    expect(
      captured.filter((event) => event.type === "model.request"),
    ).toHaveLength(3);
    expect(modelCallCounts(records)).toEqual({
      modelCalls: 1,
      failedModelCalls: 0,
      abortedModelCalls: 0,
    });
    expect(
      calls().filter((record) => record["dispatched"] === false),
    ).toHaveLength(2);
  }));

// A pause that starts once a call already holds its slot must not keep the run's other work waiting.
/** The run's single model-call slot over a real scheduler, keeping how each slot went back. */
const oneSlot = (onGrant?: () => Promise<void>) => {
  const scheduler = new Scheduler(1, 1, 1);
  const releases: Array<Observation | undefined> = [];
  const admit = scheduler.admit.bind(scheduler);
  scheduler.admit = async (request, signal, onWaiting) => {
    const grant = await admit(request, signal, onWaiting);
    await onGrant?.();
    return {
      ...grant,
      release: (observation) => {
        releases.push(observation);
        return grant.release(observation);
      },
    };
  };
  const slots = callSlots(
    1,
    (effect, signal) =>
      Effect.runPromise(effect, signal === undefined ? undefined : { signal }),
    {
      budget: scheduler,
      account: "0".repeat(64),
      owner: "run",
      priority: () => ({ class: "interactive", position: "new", stage: 0 }),
    },
  );
  return { slots, releases };
};

for (const late of [
  { at: "grant", ms: 2_000, cancel: true },
  { at: "capture", ms: 500, cancel: false },
] as const)
  test(`a call that meets another worker's pause published at its ${late.at} gives its slot to other work, then ${late.cancel ? "is cancelled without sending" : "sends once on its deployment"}`, () =>
    withReviewRouting(async (config, save) => {
      const spareProfile: Endpoint = {
        ...reviewEndpoint,
        id: "spare",
        baseUrl: "http://127.0.0.1:8082/v1",
        revision: "spare-1",
      };
      config.endpoints.push(spareProfile);
      save();
      let publishing: (() => Promise<number>) | undefined;
      let until = 0;
      const publish = async () => {
        const next = publishing;
        publishing = undefined;
        if (next !== undefined) until = await next();
      };
      const { slots, releases } = oneSlot(
        late.at === "grant" ? publish : undefined,
      );
      const submit = tools("submit_frame", { answer: 7 });
      const records: RunLogRecord[] = [];
      const pausedServer = served(response("paused", submit, "tool_calls"));
      const spareServer = served(
        response("spare-1", submit, "tool_calls"),
        response("spare-2", submit, "tool_calls"),
      );
      const paused = bound(
        reviewEndpoint,
        records,
        [],
        { fetch: pausedServer.fetch },
        async (event) => {
          if (late.at === "capture" && event.type === "model.request")
            await publish();
        },
        slots,
      );
      const spare = bound(
        spareProfile,
        [],
        [],
        { fetch: spareServer.fetch },
        undefined,
        slots,
      );
      const waiting = new Promise<void>((resolve) => {
        const write = records.push.bind(records);
        records.push = (...items) => {
          const length = write(...items);
          if (
            items.some(
              (record) =>
                record.type === "span.start" &&
                record.name === "harness.route.retry-after.wait",
            )
          )
            resolve();
          return length;
        };
      });

      publishing = () => publishHold(reviewEndpoint, late.ms);
      const controller = new AbortController();
      const pending = paused("Review", controller.signal);
      await Promise.race([waiting, pending]);
      expect(until).toBeGreaterThan(Date.now());
      expect((await spare("Review")).stopReason).toBe("toolUse");
      expect(spareServer.received[0]!.at).toBeLessThan(until);
      expect(pausedServer.received).toHaveLength(0);

      if (late.cancel) {
        controller.abort();
        const cancelled = await pending;
        expect(cancelled.stopReason).toBe("aborted");
        expect(cancelled.usage.totalTokens).toBe(0);
        expect(pausedServer.received).toHaveLength(0);
      } else {
        const sent = await pending;
        expect(sent.stopReason).toBe("toolUse");
        expect(pausedServer.received).toHaveLength(1);
        expect(pausedServer.received[0]!.at).toBeGreaterThanOrEqual(until);
        expect(pausedServer.received[0]!.body.model).toBe(
          reviewEndpoint.modelId,
        );
      }
      // Nothing kept the only slot: more work runs at once.
      expect((await spare("Review")).stopReason).toBe("toolUse");
      expect(spareServer.received).toHaveLength(2);
      // Each slot went back once; only calls that were sent told the budget how they went.
      expect(releases.filter((release) => release === undefined)).toHaveLength(
        1,
      );
      expect(releases.filter((release) => release !== undefined)).toHaveLength(
        late.cancel ? 2 : 3,
      );
    }));

// A deployment withdrawn before the wire is a local refusal: never retried, sent or measured.
for (const withdrawn of ["capture", "pause"] as const)
  test(`a compatible call whose deployment is withdrawn ${withdrawn === "capture" ? "while its request is recorded" : "during a pause published while its request is recorded"} fails its binding without a retry, a send or a measurement`, () =>
    withReviewRouting(async (config, save) => {
      save();
      const { slots, releases } = oneSlot();
      const records: RunLogRecord[] = [];
      const submit = tools("submit_frame", { answer: 7 });
      const server = served(response("restored", submit, "tool_calls"));
      const withdraw = () => {
        config.endpoints = [];
        save();
      };
      const pausing = () =>
        records.filter(
          (record) =>
            record.type === "span.start" &&
            record.name === "harness.route.retry-after.wait",
        ).length;
      // Only the first call is interfered with: in its capture, or once its pause has begun.
      let step: "capture" | "pause" | "done" = "capture";
      const write = records.push.bind(records);
      records.push = (...items) => {
        const length = write(...items);
        if (step === "pause" && pausing() === 1) {
          step = "done";
          withdraw();
        }
        return length;
      };
      const review = bound(
        reviewEndpoint,
        records,
        [],
        { fetch: server.fetch },
        async (event) => {
          if (event.type !== "model.request" || step !== "capture") return;
          if (withdrawn === "capture") {
            step = "done";
            withdraw();
          } else {
            step = "pause";
            await publishHold(reviewEndpoint, 300);
          }
        },
        slots,
      );

      const refused = await review("Review");
      expect(refused.stopReason).toBe("error");
      expect(routeFailureOf(refused)?.kind).toBe("binding");
      expect(isRetryableAssistantError(refused)).toBe(false);
      expect(server.received).toHaveLength(0);
      expect(pausing()).toBe(withdrawn === "pause" ? 1 : 0);
      const [call] = records.filter((record) => record.type === "model.call");
      expect(call?.["sentAt"]).toBeUndefined();
      expect(call?.["failureKind"]).toBe("binding");
      // Each slot the call took went back once, and the budget heard nothing of a call never sent.
      const taken = withdrawn === "pause" ? 2 : 1;
      expect(releases).toHaveLength(taken);
      expect(releases.every((release) => release === undefined)).toBe(true);

      // Nothing was left holding the only slot: the restored deployment answers the next call.
      config.endpoints = [reviewEndpoint];
      save();
      expect((await review("Review")).stopReason).toBe("toolUse");
      expect(server.received).toHaveLength(1);
      expect(releases).toHaveLength(taken + 1);
      expect(releases[taken]).toBeDefined();
    }));

// Only local refusals change: a request that went out and failed on the network stays retryable.
test("a compatible request lost on the network after sending stays a retryable stream failure the budget hears of", () =>
  withReviewRouting(async (_config, save) => {
    save();
    const { slots, releases } = oneSlot();
    const records: RunLogRecord[] = [];
    let attempts = 0;
    const fetch = Object.assign(
      async () => {
        attempts++;
        throw new TypeError("fetch failed");
      },
      { preconnect: globalThis.fetch.preconnect },
    );
    const lost = await bound(
      reviewEndpoint,
      records,
      [],
      { fetch },
      undefined,
      slots,
    )("Review");
    expect(attempts).toBe(1);
    expect(lost.stopReason).toBe("error");
    expect(routeFailureOf(lost)?.kind).toBe("stream");
    expect(isRetryableAssistantError(lost)).toBe(true);
    const [call] = records.filter((record) => record.type === "model.call");
    expect(call?.["sentAt"]).toBeDefined();
    expect(releases).toHaveLength(1);
    expect(releases[0]).toBeDefined();
  }));

// The budget's reply must not delay the deadline other workers read.
test("a compatible review publishes the server's Retry-After before awaiting the budget, which hears of it once", () =>
  withReviewRouting(async (_config, save) => {
    save();
    const profile = reviewEndpoint;
    const heard = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<void>();
    const throttles: unknown[][] = [];
    const budget = {
      throttle: async (...args: unknown[]) => {
        throttles.push(args);
        heard.resolve();
        await reply.promise;
      },
    } as unknown as Budget;
    const server = served(
      () =>
        new Response("{}", { status: 429, headers: { "retry-after": "60" } }),
    );
    const pending = bound(
      profile,
      [],
      [],
      budgetTransport(
        compatibleRoute(profile),
        server.fetch,
        budget,
        "account",
      ),
    )("Review");
    await heard.promise;
    const now = Date.now();
    const until = endpointRetryAt(endpointRef(profile));
    expect(until).toBeGreaterThan(now + 59_000);
    expect(until).toBeLessThanOrEqual(now + 60_000);
    expect(throttles).toEqual([["account", true, true]]);
    // Time spent reporting the throttle must not restart this same call's retry interval.
    setSystemTime(new Date(now + 5_000));
    try {
      reply.resolve();
      const failed = await pending;
      expect(failed.stopReason).toBe("error");
      expect(routeFailureOf(failed)?.retryAfterAt).toBeLessThanOrEqual(
        now + 60_000,
      );
    } finally {
      setSystemTime();
    }
    expect(throttles).toHaveLength(1);
    expect(server.received).toHaveLength(1);
  }));

// An explicit local smoke test exercises the server's own chat template, tool parser and schema support.
const smoke = process.env.NEUVE_TEST_REVIEW_ENDPOINT;
test.if(Boolean(smoke))(
  "a local deployment completes a synthetic review stage",
  () =>
    withReviewRouting(async (config, save) => {
      const profile = Endpoint.parse(JSON.parse(smoke!));
      if (profile.location !== "local" || profile.auth !== "none")
        throw new Error("Use a keyless loopback deployment.");
      config.endpoints = [profile];
      save();
      const route = compatibleRoute(profile);
      const run = await world(
        "local-smoke",
        1,
        false,
        false,
        "openai-completions",
        { route },
        false,
        {},
        {
          configure: (step) => ({
            ...step,
            spec: {
              ...step.spec,
              system:
                "You are testing tool calls. Follow the task exactly. Use the probe tool when it is available. If no tools are available, respond only with valid JSON.",
              task: "First use the probe tool once with n equal to 3. Do not call submit_frame. When the result arrives, return a JSON object with answer equal to 7. /no_think",
            },
          }),
        },
      );
      const opened = await run.open();
      try {
        const id = await run.start(opened, Date.now() + 30_000);
        await opened.harness.resume();
        const result = await settled(opened.harness, id);
        const built = buildReceipt({
          ...run.ctx,
          generation: 0,
          jobSeq: 1,
          enqueuedAt: new Date(run.ctx.startedAt).toISOString(),
          endedAt: Date.now(),
          stages: [result],
          records: run.ctx.log.read(),
        });
        console.log(
          JSON.stringify({
            deployment: profile.id,
            stage: built.stages[0],
            probes: run.probes.length,
            backstops: run.backstops.length,
            route: built.route,
            totals: built.totals,
          }),
        );
        expect(run.probes).toMatchObject([{ n: 3 }]);
        expect(
          await Effect.runPromise(
            storedOutput(run.ctx, result.key!, z.unknown()),
          ),
        ).toMatchObject({ output: { answer: 7 } });
        expect(run.backstops).toEqual([]);
        expect(result.agentResult?.finalGeneration).toBe(true);
        expect(built.totals.modelCalls).toBe(2);
        expect(built.totals.usage.output).toBeGreaterThan(0);
        expect(built.totals.usage.input).toBeGreaterThan(0);
      } finally {
        await opened.harness.close(context);
        await Effect.runPromise(
          Scope.close(run.scope, Exit.succeed(undefined)),
        );
      }
    }),
  35_000,
);
