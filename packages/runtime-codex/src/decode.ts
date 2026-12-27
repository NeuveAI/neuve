/**
 * Decoders for the fields the runtime reads from Codex's answers and notifications, in place of
 * the client's cast to the generated types. Each keeps only what is read and lets the rest pass,
 * so a field a later Codex adds changes nothing, and one it renames or drops is a decode failure
 * the runtime handles, never a missing value read as if it were there.
 */
import { z } from "zod";

const loose = z.looseObject;
const text = z.string();
const optionalRecord = z.record(text, z.unknown()).nullish();

export function commandHookActive(
  value: unknown,
  hook: { key: string; hash: string; tool: string },
) {
  const entry = loose({
    key: z.literal(hook.key),
    currentHash: z.literal(hook.hash),
    source: z.literal("sessionFlags"),
    eventName: z.literal("preToolUse"),
    handlerType: z.literal("mcpTool"),
    matcher: z.literal("Bash"),
    server: z.literal("neuve"),
    tool: z.literal(hook.tool),
    enabled: z.literal(true),
    trustStatus: z.literal("trusted"),
  });
  return loose({
    data: z.tuple([
      loose({
        hooks: z
          .array(z.unknown())
          .refine((hooks) =>
            hooks.some((candidate) => entry.safeParse(candidate).success),
          ),
      }),
    ]),
  }).safeParse(value).success;
}

/** An automatic answer can approve one ordinary command, never an additional permission. */
export const CommandGrant = z.strictObject({
  kind: z.literal("command"),
  threadId: text,
  turnId: text,
  itemId: text,
  startedAtMs: z.number().optional(),
  approvalId: z.null().optional(),
  environmentId: z.enum(["local", "isolate"]).nullish(),
  command: text.min(1),
  cwd: text.min(1),
  reason: text.nullish(),
  commandActions: z.array(z.unknown()).nullish(),
  proposedExecpolicyAmendment: z.array(text).nullish(),
  proposedNetworkPolicyAmendments: z.null().optional(),
  networkApprovalContext: z.null().optional(),
  availableDecisions: z
    .array(z.unknown())
    .refine((items) => items.includes("accept"))
    .nullish(),
});

export const Initialize = loose({ userAgent: text });

export const ThreadAnswer = loose({
  thread: loose({
    id: text.min(1),
    /** Filled only when the resume or fork asked for its turns. */
    turns: z.array(loose({ id: text.min(1), status: text })).optional(),
  }),
});

export const TurnAnswer = loose({ turn: loose({ id: text.min(1) }) });

export const AccountAnswer = loose({
  account: loose({ type: text, email: text.nullish() }).nullish(),
  requiresOpenaiAuth: z.boolean(),
});

/** The names of the person's own settings, from their effective configuration. */
export const ConfigAnswer = loose({
  config: loose({
    mcp_servers: z
      .record(text, loose({ enabled: z.boolean().optional() }))
      .nullish(),
    plugins: optionalRecord,
    apps: optionalRecord,
    features: optionalRecord,
    web_search: z.unknown().optional(),
    shell_environment_policy: loose({
      exclude: z.array(text).nullish(),
      include_only: z.array(text).nullish(),
    }).nullish(),
  }),
});

export const HooksAnswer = loose({
  data: z.array(loose({ hooks: z.array(z.unknown()) })),
});

export const ServerStatusAnswer = loose({
  data: z.array(
    loose({
      name: text,
      tools: optionalRecord,
      runtimeStatus: z.unknown().optional(),
    }),
  ),
  nextCursor: text.nullish(),
});

export const SkillsAnswer = loose({
  data: z.array(
    loose({
      skills: z.array(loose({ name: text, path: text, enabled: z.boolean() })),
    }),
  ),
});

export const PluginReconcileAnswer = loose({
  failedRemotePluginIds: z.array(text),
});

const TurnError = loose({
  message: text,
  /** A name such as `usageLimitExceeded`, or an object keyed by one. */
  codexErrorInfo: z.union([text, z.record(text, z.unknown())]).nullish(),
});

export const TurnCompleted = loose({
  threadId: text,
  turn: loose({
    id: text.min(1),
    status: z.enum(["completed", "interrupted", "failed", "inProgress"]),
    error: TurnError.nullish(),
  }),
});

export const ErrorNotice = loose({
  error: TurnError,
  willRetry: z.boolean(),
  turnId: text,
});

export const Delta = loose({ turnId: text, itemId: text, delta: text });

export const KnownItem = z.discriminatedUnion("type", [
  loose({
    type: z.literal("agentMessage"),
    id: text,
    text,
    phase: text.nullish(),
  }),
  loose({
    type: z.literal("commandExecution"),
    id: text,
    command: text,
    cwd: text,
    status: text,
    aggregatedOutput: text.nullish(),
    exitCode: z.number().nullish(),
    durationMs: z.number().nullish(),
  }),
  loose({
    type: z.literal("fileChange"),
    id: text,
    status: text,
    changes: z.array(
      loose({ path: text, kind: loose({ type: text }), diff: text }),
    ),
  }),
  loose({
    type: z.literal("webSearch"),
    id: text,
    query: text,
    action: z.json().nullish(),
  }),
  loose({
    type: z.literal("mcpToolCall"),
    id: text,
    server: text,
    tool: text,
    status: text,
    arguments: z.json().nullish(),
    result: loose({ content: z.array(z.unknown()) }).nullish(),
    error: loose({ message: text }).nullish(),
    durationMs: z.number().nullish(),
  }),
]);
/** Items the runtime reports; any other type is read as nothing at all. */
export const ItemNotice = loose({
  turnId: text,
  item: loose({ type: text }),
});
export type KnownItem = z.infer<typeof KnownItem>;

const Breakdown = loose({
  inputTokens: z.number(),
  cachedInputTokens: z.number(),
  cacheWriteInputTokens: z.number(),
  outputTokens: z.number(),
  reasoningOutputTokens: z.number(),
});
export type Breakdown = z.infer<typeof Breakdown>;
export const TokenUsage = loose({
  turnId: text,
  tokenUsage: loose({
    total: Breakdown,
    last: Breakdown,
    modelContextWindow: z.number().nullish(),
  }),
});

const Window = loose({
  usedPercent: z.number(),
  windowDurationMins: z.number().nullish(),
  resetsAt: z.number().nullish(),
});
export const RateLimits = loose({
  rateLimits: loose({
    primary: Window.nullish(),
    secondary: Window.nullish(),
    rateLimitReachedType: z.unknown().nullish(),
  }),
});
export type RateLimits = z.infer<typeof RateLimits>["rateLimits"];

export const Resolved = loose({ requestId: z.union([text, z.number()]) });

/** What an approval request names, for the contract's event. */
export const ApprovalAsk = loose({
  turnId: text.nullish(),
  itemId: text,
  command: text.nullish(),
  cwd: text.nullish(),
  reason: text.nullish(),
});
export const Elicitation = loose({
  turnId: text.nullish(),
  serverName: text,
  mode: text,
  message: text,
});
