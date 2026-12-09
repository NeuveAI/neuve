import { expect, test } from "bun:test";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import { failureStream, terminalText } from "../../src/chat-runtime/failure.ts";
import { account, fixture } from "./fixture.ts";

const now = Date.parse("2026-11-10T12:00:00Z");

// A refused account must get the exact command when it exists, without forwarding provider text.
test("account refusal text gives the sign-in command only when it is available", () => {
  const refusal = {
    _tag: "AccountRejected",
    account: account().name,
    reason: "other",
  } as const;
  expect(terminalText(refusal)).toBe("The account subscription was refused.");
  expect(
    terminalText({
      ...refusal,
      hint: {
        kind: "command",
        command: "neuve auth login",
        account: refusal.account,
      },
    }),
  ).toBe(
    "The account subscription was refused. To sign in again, run neuve auth login subscription on this machine, then send your message again.",
  );
});
for (const { label, resetsAt, options } of [
  {
    label: "under a day",
    resetsAt: "2026-11-11T11:59:59Z",
    options: { hour: "2-digit", minute: "2-digit" } as const,
  },
  {
    label: "exactly a day",
    resetsAt: "2026-11-11T12:00:00Z",
    options: { hour: "2-digit", minute: "2-digit", weekday: "short" } as const,
  },
  { label: "missing reset" },
]) {
  // Match the desk's local time and preserve terminal failure behavior at both pi heuristics.
  test(`usage limit with ${label} matches desk copy and never retries or compacts`, async () => {
    const text = terminalText(
      {
        _tag: "UsageLimitReached",
        account: account().name,
        ...(resetsAt === undefined ? {} : { resetsAt }),
      },
      now,
    );
    expect(text).toBe(
      resetsAt === undefined
        ? "Usage limit reached for subscription."
        : `Usage limit reached for subscription. Resets at ${new Date(resetsAt).toLocaleTimeString(undefined, options)}.`,
    );
    const run = await fixture();
    try {
      const model = run.models.getModel("subscription", "sonnet")!;
      const message = await failureStream(model, text).result();
      expect(message.errorMessage).toBe(text);
      expect(message.stopReason).toBe("error");
      expect(isRetryableAssistantError(message)).toBe(false);
      expect(isContextOverflow(message)).toBe(false);
      expect(run.fake.opened).toEqual([]);
    } finally {
      await run.close();
    }
  });
}

// A call stopped by capture must read as a failure with its reason, never as a person's Stop.
test("a capture failure stays an error, with its detail only when pi would not retry that text", async () => {
  const { chatRuntimeExtension } =
    await import("../../src/chat-runtime/extension.ts");
  const { captureRouteFailure, routeFailureDiagnostic, schedulerText } =
    await import("../../src/pi/providers/failure.ts");
  const { extensions } = chatRuntimeExtension(
    {} as Parameters<typeof chatRuntimeExtension>[0],
    () => false,
  );
  const afterResponse = extensions[0]!.hooks!.flatMap((registration) => {
    const handlers = registration.handlers as {
      afterResponse?: (message: unknown) => unknown;
    };
    return handlers.afterResponse ? [handlers.afterResponse] : [];
  })[0]!;
  const failed = (detail: string) => {
    const failure = captureRouteFailure(detail, new Error(detail));
    return {
      role: "assistant" as const,
      content: [],
      api: "openai-responses" as const,
      provider: "openai",
      model: "gpt-6.1-sol",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "error" as const,
      timestamp: now,
      errorMessage: schedulerText("Model error", failure),
      diagnostics: [routeFailureDiagnostic(failure, now)],
    };
  };
  const route = schedulerText("Model error", { kind: "capture" });
  const retryable =
    "capture failed: credential registration was not recorded: failed: an earlier capture failed (artifact: bash-call_ad4a500e95194d188b7945c4826ca186-full-output)";
  const plain =
    "capture failed: credential registration was not recorded: the journal is closed";
  expect(
    isRetryableAssistantError({
      ...failed(retryable),
      errorMessage: retryable,
    }),
  ).toBe(true);
  for (const [detail, shown] of [
    [retryable, route],
    [plain, plain],
  ] as const) {
    const message = failed(detail);
    await afterResponse(message);
    expect(message).toMatchObject({ stopReason: "error", errorMessage: shown });
    expect(isRetryableAssistantError(message)).toBe(false);
    expect(isContextOverflow(message)).toBe(false);
  }
});
