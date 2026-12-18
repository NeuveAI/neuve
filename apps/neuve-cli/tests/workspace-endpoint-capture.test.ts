import { expect, test } from "bun:test";
import { createModels } from "@earendil-works/pi-ai";
import { captureNativeModels } from "@neuve/harness/native-models-capture";
import { endpointRef } from "@neuve/runtime/routing";
import { endpointRetryAt } from "@neuve/runtime/routing-store";
import {
  delayReview,
  reviewEndpoint,
  withReviewRouting,
} from "../../../packages/harness/tests/fixtures/review-routing.ts";
import { installEndpoints } from "../../neuve-host/src/endpoint.ts";

const ref = endpointRef(reviewEndpoint);
const context = {
  messages: [{ role: "user" as const, content: "ping", timestamp: 1 }],
};

function transport() {
  let sent = 0;
  return {
    calls: () => sent,
    fetch: Object.assign(
      async () => {
        sent++;
        return new Response(null, {
          status: 429,
          headers: { "retry-after": "60" },
        });
      },
      { preconnect: fetch.preconnect },
    ),
  };
}

// Credential registration, capture and payload construction can all yield after the selector admitted a chat.
for (const mode of ["capture", "direct"]) {
  for (const change of ["hold", "remove"]) {
    test(`a chat sends and bills nothing on a late ${change} during ${mode} request preparation`, () =>
      withReviewRouting(async (config, save) => {
        save();
        const server = transport();
        const defaults = installEndpoints(createModels());
        const model = defaults.getModel(ref.provider, ref.modelId)!;
        let changed = false;
        const update = async () => {
          if (change === "hold") await delayReview(reviewEndpoint);
          else {
            config.endpoints = [];
            save();
          }
          changed = true;
        };
        const models =
          mode === "direct"
            ? defaults
            : captureNativeModels(defaults, {
                runId: "chat-before-send",
                credentialInspection: "ephemeral",
                capture: async (event) => {
                  if (event.type === "model.request") await update();
                },
              });
        const result = await models.completeSimple(model, context, {
          fetch: server.fetch,
          ...(mode === "direct" ? { onPayload: update } : {}),
        });
        expect(changed).toBe(true);
        expect(server.calls()).toBe(0);
        expect(result.stopReason).toBe("error");
        expect(result.usage).toMatchObject({
          totalTokens: 0,
          neuveUnsent: true,
        });
        expect(result.errorMessage).toMatch(
          change === "hold" ? /retry after/i : /changed or was removed/i,
        );
      }));
  }
}

test("a server refusal pauses other workers before recording the response, and remains one real attempt", () =>
  withReviewRouting(async (_config, save) => {
    save();
    const server = transport();
    const defaults = installEndpoints(createModels());
    const model = defaults.getModel(ref.provider, ref.modelId)!;
    const captured: Array<number | undefined> = [];
    const models = captureNativeModels(defaults, {
      runId: "chat-received",
      credentialInspection: "ephemeral",
      capture: async (event) => {
        if (event.type === "model.response") {
          captured.push(endpointRetryAt(ref));
          await Bun.sleep(15);
        }
      },
    });
    const answer = await models.completeSimple(model, context, {
      fetch: server.fetch,
    });
    expect(server.calls()).toBe(1);
    expect(answer.stopReason).toBe("error");
    expect(answer.errorMessage).toMatch(/retry after/i);
    expect(answer.usage).not.toHaveProperty("neuveUnsent");
    expect(captured).toHaveLength(1);
    expect(captured[0]).toBeGreaterThan(Date.now());
    expect(endpointRetryAt(ref)).toBe(captured[0]);
    const held = await models.completeSimple(model, context, {
      fetch: server.fetch,
    });
    expect(held.stopReason).toBe("error");
    expect(server.calls()).toBe(1);
    expect(held.errorMessage).toMatch(/retry after/i);
    expect(held.usage).toMatchObject({ totalTokens: 0, neuveUnsent: true });
  }));
