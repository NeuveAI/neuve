import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import * as Decimal from "effect/BigDecimal";
import { z } from "zod";
import { ACCOUNT_PROVIDER_PREFIX, accountForProvider } from "./account.ts";
import { freshReport, remainingPercent } from "./allowance.ts";
import type { AccountStatus, LimitWindow } from "./status.ts";

const label = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .regex(/^[^\p{Cc}]+$/u);
export const RouteRef = z.strictObject({ provider: label, modelId: label });
export type RouteRef = z.infer<typeof RouteRef>;
export const RoutePurpose = z.enum([
  "chat",
  "plan",
  "implement",
  "review",
  "caption",
  "recap",
]);
export type RoutePurpose = z.infer<typeof RoutePurpose>;
export const Complexity = z.enum(["bounded", "complex", "unknown"]);
export type Complexity = z.infer<typeof Complexity>;
const agentRole = z.enum(["implementer", "reviewer"]);
export const RoutingTask = z.strictObject({
  purpose: RoutePurpose,
  role: agentRole.optional(),
  complexity: Complexity.optional(),
  inputTokens: z.int().nonnegative().optional(),
  outputTokens: z.int().positive().optional(),
  effort: label.optional(),
  images: z.boolean().optional(),
  tools: z.boolean().optional(),
});
export type RoutingTask = z.infer<typeof RoutingTask>;

const rate = z.number().nonnegative().max(1_000_000);
export const Rates = z.strictObject({
  input: rate,
  output: rate,
  cacheRead: rate,
  cacheWrite: rate,
});
export type Rates = z.infer<typeof Rates>;

/** Add the recorded decimal amounts before converting back to a JSON number for display. */
export function sumUsd(amounts: readonly number[]) {
  if (amounts.length < 2) return amounts[0] ?? 0;
  return Decimal.toNumberUnsafe(
    Decimal.sumAll(amounts.map(Decimal.fromNumberUnsafe)),
  );
}

/** Rates are USD per million tokens. A multiplier applies only to the category it prices. */
export function tokenCostUsd(
  ...lines: [tokens: number, rate: number, multiplier?: number][]
) {
  return Decimal.toNumberUnsafe(
    Decimal.sumAll(
      lines.map(([tokens, rate, multiplier = 1]) =>
        Decimal.multiplyAll([
          Decimal.make(BigInt(tokens), 6),
          Decimal.fromNumberUnsafe(rate),
          Decimal.fromNumberUnsafe(multiplier),
        ]),
      ),
    ),
  );
}

/** Input excludes cache reads and writes. Output already includes reasoning. */
export function endpointCostUsd(
  rates: Rates,
  usage: Record<keyof Rates, number>,
) {
  return tokenCostUsd(
    [usage.input, rates.input],
    [usage.output, rates.output],
    [usage.cacheRead, rates.cacheRead],
    [usage.cacheWrite, rates.cacheWrite],
  );
}

export const EndpointName = z.string().regex(/^[a-z][a-z0-9-]{0,47}$/);
export const loopback = (url: URL) =>
  ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
export const EndpointUrl = z
  .string()
  .trim()
  .max(2048)
  .url()
  .refine((value) => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return (
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      !/[?#\\\s]/.test(value) &&
      (url.protocol === "https:" || (url.protocol === "http:" && loopback(url)))
    );
  }, "Use HTTPS or loopback HTTP without credentials, query or fragment.")
  .transform((value) => new URL(value).href.replace(/\/+$/, ""));
export const Endpoint = z
  .strictObject({
    id: EndpointName,
    baseUrl: EndpointUrl,
    modelId: label,
    location: z.enum(["local", "remote"]),
    auth: z.enum(["none", "key"]),
    contextWindow: z.int().positive().max(100_000_000),
    maxOutputTokens: z.int().positive().max(100_000_000),
    revision: label.optional(),
    rates: Rates.optional(),
    verified: z
      .strictObject({
        at: z.iso.datetime({ offset: true }),
        tools: z.boolean(),
        usage: z.boolean(),
        structured: z.boolean(),
        reasoningEffort: z.literal("none").optional(),
        modelId: label,
      })
      .optional(),
  })
  .refine(
    (e) =>
      e.location !== "local" ||
      (URL.canParse(e.baseUrl) && loopback(new URL(e.baseUrl))),
    "Only a loopback server can be marked local.",
  )
  .refine(
    (e) => e.maxOutputTokens < e.contextWindow,
    "Leave room in the context window for the prompt.",
  );
export type Endpoint = z.infer<typeof Endpoint>;

export const sameRoute = (a: RouteRef, b: RouteRef) =>
  a.provider === b.provider && a.modelId === b.modelId;
const identity = (ref: RouteRef) => JSON.stringify([ref.provider, ref.modelId]);
export function routingVersion(value: unknown) {
  return bytesToHex(
    sha256(new TextEncoder().encode(JSON.stringify(value))),
  ).slice(0, 20);
}

/** A stored chat cannot silently follow an edited destination or a remapped alias. */
export function endpointRef(endpoint: Endpoint): RouteRef {
  const {
    id,
    baseUrl,
    modelId,
    revision,
    location,
    auth,
    contextWindow,
    maxOutputTokens,
    verified,
  } = endpoint;
  const fingerprint = routingVersion([
    baseUrl,
    modelId,
    revision,
    location,
    auth,
    contextWindow,
    maxOutputTokens,
    verified?.modelId,
    verified?.tools,
    verified?.usage,
    verified?.structured,
    ...(verified?.reasoningEffort ? [verified.reasoningEffort] : []),
  ]);
  return { provider: "endpoint:" + id + ":" + fingerprint, modelId };
}
export const isEndpoint = (provider: string) =>
  provider.startsWith("endpoint:");
export function reviewReady(endpoint: Endpoint) {
  return !!(
    endpoint.revision &&
    endpoint.verified?.structured &&
    endpoint.verified.tools &&
    endpoint.verified.usage
  );
}
const uniqueRefs = z
  .array(RouteRef)
  .max(128)
  .refine(
    (refs) => new Set(refs.map(identity)).size === refs.length,
    "A route may appear only once.",
  );
export const RouteRule = z
  .strictObject({
    name: label.max(80),
    purpose: RoutePurpose.optional(),
    role: agentRole.optional(),
    complexity: Complexity.optional(),
    minInputTokens: z.int().nonnegative().optional(),
    below: z
      .strictObject({
        model: RouteRef,
        remainingPercent: z.number().positive().max(100),
      })
      .optional(),
    prefer: uniqueRefs.refine((refs) => refs.length > 0),
    fallback: z.enum(["default", "hold"]),
  })
  .refine(
    (rule) => !rule.role || !rule.purpose || rule.purpose === "implement",
    "An agent role only applies to build agents.",
  );
export type RouteRule = z.infer<typeof RouteRule>;
export const RoutingPolicy = z
  .strictObject({
    enabled: z.boolean(),
    localOnly: z.boolean(),
    allowedModels: uniqueRefs.optional(),
    defaultModel: RouteRef.optional(),
    automatic: uniqueRefs,
    rules: z.array(RouteRule).max(64),
    reviews: z.boolean(),
  })
  .refine(
    (p) => new Set(p.rules.map((r) => r.name)).size === p.rules.length,
    "Give each rule a unique name.",
  );
export type RoutingPolicy = z.infer<typeof RoutingPolicy>;

/** Disabling automatic selection leaves mandatory destination restrictions in force. */
export const routingActive = (policy: RoutingPolicy) =>
  policy.enabled || policy.localOnly || policy.allowedModels !== undefined;

export function destinationRefusal(
  policy: RoutingPolicy,
  ref: RouteRef,
  endpoint?: Endpoint,
) {
  if (policy.localOnly && endpoint?.location !== "local")
    return "Only local inference is allowed.";
  if (
    policy.allowedModels &&
    !policy.allowedModels.some((model) => sameRoute(model, ref))
  )
    return "Routing policy does not allow this model.";
}

export function policyModels(policy: RoutingPolicy): RouteRef[] {
  const refs = [
    policy.defaultModel,
    ...policy.automatic,
    ...policy.rules.flatMap((r) => [...r.prefer, r.below?.model]),
  ];
  return [
    ...new Map(
      refs.flatMap((ref) => (ref ? [[identity(ref), ref] as const] : [])),
    ).values(),
  ];
}

export function ruleWarnings(policy: RoutingPolicy) {
  return policy.rules.flatMap((rule, index) => {
    const prior = policy.rules
      .slice(0, index)
      .find(
        (first) =>
          (!first.purpose || first.purpose === rule.purpose) &&
          (!first.role || first.role === rule.role) &&
          (!first.complexity || first.complexity === rule.complexity) &&
          (first.minInputTokens === undefined ||
            (rule.minInputTokens !== undefined &&
              first.minInputTokens <= rule.minInputTokens)) &&
          (!first.below ||
            (rule.below &&
              sameRoute(first.below.model, rule.below.model) &&
              first.below.remainingPercent >= rule.below.remainingPercent)),
      );
    return prior
      ? [
          "“" +
            rule.name +
            "” will never run because “" +
            prior.name +
            "” matches first.",
        ]
      : [];
  });
}
export const RoutingConfig = z
  .strictObject({
    version: z.literal(1),
    endpoints: z.array(Endpoint).max(64),
    policy: RoutingPolicy,
  })
  .refine(
    (c) => new Set(c.endpoints.map((e) => e.id)).size === c.endpoints.length,
    "Give each endpoint a unique name.",
  );
export type RoutingConfig = z.infer<typeof RoutingConfig>;
export const emptyRouting = (): RoutingConfig => ({
  version: 1,
  endpoints: [],
  policy: {
    enabled: false,
    localOnly: false,
    automatic: [],
    rules: [],
    reviews: false,
  },
});

export type RouteCandidate = RouteRef & {
  account?: string | undefined;
  /** Pi shortens a native account's provider when it has no built-in namesake. */
  chatProvider?: string;
  /** A native review can select an alias but always runs the resolved model. */
  resolvedModel?: string | undefined;
  retryAt?: number | undefined;
  efforts?: readonly string[] | undefined;
  contextWindow?: number | undefined;
  maxOutputTokens?: number | undefined;
  images?: boolean | undefined;
  tools?: boolean | undefined;
  review?: boolean | undefined;
  available?: boolean | undefined;
  rates?: Rates | undefined;
};
export function routeCandidate(
  model: {
    id: string;
    provider: string;
    api?: string;
    contextWindow?: number;
    maxTokens?: number;
    input?: readonly string[];
  },
  option?: {
    account?: string | undefined;
    retryAt?: number | undefined;
    efforts?: readonly string[] | undefined;
  },
): RouteCandidate {
  const shortened =
    model.api === "neuve-runtime" && !accountForProvider(model.provider);
  return {
    provider: shortened
      ? ACCOUNT_PROVIDER_PREFIX + model.provider
      : model.provider,
    ...(shortened ? { chatProvider: model.provider } : {}),
    modelId: model.id,
    account: option?.account,
    retryAt: option?.retryAt,
    efforts: option?.efforts,
    contextWindow: model.contextWindow,
    maxOutputTokens: model.maxTokens,
    images: model.input?.includes("image"),
  };
}

export const RouteDecision = z.strictObject({
  model: RouteRef.optional(),
  reason: z.string(),
  rule: z.string().optional(),
  excluded: z.array(z.strictObject({ model: RouteRef, reason: z.string() })),
  task: RoutingTask,
  source: z.enum(["pin", "session", "rule", "automatic", "default", "hold"]),
  policyVersion: z.string(),
});
export type RouteDecision = z.infer<typeof RouteDecision>;
export type RoutingInput = {
  config: RoutingConfig;
  task: RoutingTask;
  candidates: readonly RouteCandidate[];
  statuses?: readonly AccountStatus[] | undefined;
  pin?: RouteRef | undefined;
  bound?: RouteRef | undefined;
  preferred?: RouteRef | undefined;
  now: number;
};
export type RoutingUsageRow = {
  at: string;
  /** One response or a receipt can cover several calls. Some turn and ledger totals omit the count. */
  calls: number | null;
  workspace: string;
  work: "chat" | "review" | "caption" | "recap";
  label: string;
  model: RouteRef;
  account?: string;
  actualModel?: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number | null;
  pricing: "reported" | "estimated" | "subscription" | "unknown";
  partial?: boolean;
  decision?: RouteDecision;
};
export type RoutingUsage = {
  rows: RoutingUsageRow[];
  /** A missing workspace means the warning applies to the whole report. */
  gaps: { workspace?: string; message: string }[];
};

/** Pi records zero for both an unknown price and a free call. Only a price recorded at dispatch can confirm the latter. */
export function recordedCost(
  cost:
    | {
        total: number;
        neuvePriced?: boolean | undefined;
        neuveReportedUsd?: number | undefined;
      }
    | undefined,
) {
  const reported = cost?.neuveReportedUsd;
  if (reported !== undefined && Number.isFinite(reported) && reported >= 0)
    return { costUsd: reported, reported: true };
  return {
    costUsd: cost?.total || (cost?.neuvePriced ? 0 : null),
    reported: false,
  };
}

export function classifyTask(task: RoutingTask): Complexity {
  if (task.complexity) return task.complexity;
  if (task.purpose === "caption" || task.purpose === "recap") return "bounded";
  if (
    task.purpose === "review" ||
    task.role === "reviewer" ||
    (task.effort && ["high", "xhigh", "max"].includes(task.effort))
  )
    return "complex";
  if (task.effort === "low" || task.effort === "minimal") return "bounded";
  return "unknown";
}

/** Window reports are snapshots. A reset invalidates the old report, never a promise of full capacity. */
function allowance(
  status: AccountStatus | undefined,
  model: RouteRef,
  now: number,
) {
  const models = status?.models ?? [];
  const resolved =
    models.find((row) => row.id === model.modelId)?.resolvedModel ||
    model.modelId;
  const aliases = new Set([model.modelId, resolved]);
  for (const row of models) {
    if (row.resolvedModel === resolved) aliases.add(row.id);
  }
  const relevant = (status?.limits ?? []).filter(
    (w) =>
      (w.model === undefined || aliases.has(w.model)) &&
      w.window !== "overage" &&
      (!w.resetsAt || Date.parse(w.resetsAt) > now),
  );
  const fresh = (w: LimitWindow) => freshReport(w.observedAt, now);
  // An account probe may confirm sign-in without supplying a new window.
  const rejected = relevant.some(
    (w) => w.status === "rejected" && (w.resetsAt !== undefined || fresh(w)),
  );
  const values = relevant.flatMap((w) => {
    if (!fresh(w) || w.utilization === undefined) return [];
    return [remainingPercent(w.utilization)];
  });
  return {
    rejected,
    remaining: values.length ? Math.min(...values) : undefined,
  };
}

/** Retry-After is measured at receipt so a restart never restarts the delay. */
export const retryAfterAt = (
  header: string | null,
  receivedAt: number,
): number | undefined => {
  if (header === null) return undefined;
  const value = header.trim();
  if (/^\d+(?:\.\d+)?$/.test(value))
    return Math.min(
      Number.MAX_SAFE_INTEGER,
      receivedAt + Number(value) * 1_000,
    );
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(receivedAt, at) : undefined;
};

export function retryNotice(retryAt: number | undefined, now: number) {
  if (!retryAt || retryAt <= now) return;
  const seconds = Math.ceil((retryAt - now) / 1000);
  return (
    "The server is busy. Retry after " +
    seconds +
    (seconds === 1 ? " second." : " seconds.")
  );
}

/** A compatible server shares one window between input and its frozen output allowance. */
export function reviewInputLimit(window: number, sharedOutput = 0) {
  return Math.min(Math.floor(window / 2), window - sharedOutput);
}

/** Captions and recaps use the least reasoning available. Reserve the same space at selection and dispatch. */
export function auxiliaryOutputTokens(
  purpose: "caption" | "recap",
  efforts?: readonly string[],
) {
  const text = purpose === "caption" ? 60 : 300;
  return efforts?.length && !efforts.includes("off") ? text + 2000 : text;
}

function requiredOutput(task: RoutingTask, candidate: RouteCandidate) {
  if (task.purpose !== "caption" && task.purpose !== "recap")
    return task.outputTokens;
  return Math.max(
    task.outputTokens ?? 0,
    auxiliaryOutputTokens(task.purpose, candidate.efforts),
  );
}

function eligibility(
  candidate: RouteCandidate,
  endpoint: Endpoint | undefined,
  task: RoutingTask,
  policy: RoutingPolicy,
) {
  const refusal = destinationRefusal(policy, candidate, endpoint);
  if (refusal) return refusal;
  if (
    candidate.resolvedModel &&
    candidate.resolvedModel !== candidate.modelId
  ) {
    const resolved = destinationRefusal(policy, {
      provider: candidate.provider,
      modelId: candidate.resolvedModel,
    });
    if (resolved)
      return "Routing policy does not allow the model behind this alias.";
  }
  if (candidate.available === false)
    return "This model or account is unavailable.";
  if (isEndpoint(candidate.provider) && !endpoint?.verified)
    return "Test this endpoint before using it.";
  if (
    task.purpose === "review" &&
    (!candidate.review || (endpoint && !reviewReady(endpoint)))
  )
    return "This route is not qualified for final review.";
  if (task.images && !candidate.images) return "Image input is unavailable.";
  const tools = task.tools ?? !["caption", "recap"].includes(task.purpose);
  if (
    tools &&
    (endpoint ? !endpoint.verified?.tools : candidate.tools === false)
  )
    return "Tool calls have not been verified.";
  if (
    task.effort &&
    task.effort !== "off" &&
    !candidate.efforts?.includes(task.effort)
  )
    return "The required reasoning effort is unavailable.";
  const window = endpoint?.contextWindow ?? candidate.contextWindow;
  const maxOutput = endpoint?.maxOutputTokens ?? candidate.maxOutputTokens;
  if (task.purpose === "review" && (!window || !maxOutput))
    return "Review limits are unknown.";
  const outputTokens = requiredOutput(task, candidate);
  if (outputTokens && (!maxOutput || outputTokens > maxOutput))
    return "The requested output exceeds the verified limit.";
  if (task.purpose === "review" && task.inputTokens !== undefined && window) {
    const limit = reviewInputLimit(window, endpoint?.maxOutputTokens);
    if (task.inputTokens > limit)
      return `This review needs ${task.inputTokens.toLocaleString("en-US")} input tokens. This route allows ${limit.toLocaleString("en-US")}.`;
  }
  if (
    task.inputTokens !== undefined &&
    (!window ||
      task.inputTokens + (outputTokens ?? endpoint?.maxOutputTokens ?? 1) >
        window)
  )
    return "The input and output do not fit the context window.";
}

/** Pure admission and preview over the same snapshots. Preference cannot override eligibility. */
export function chooseRoute(input: RoutingInput): RouteDecision {
  const { config, now, statuses = [], pin, bound, preferred } = input;
  const { policy } = config;
  const task = { ...input.task, complexity: classifyTask(input.task) };
  const excluded: RouteDecision["excluded"] = [];
  const version = routingVersion(config);
  const candidates = new Map(input.candidates.map((c) => [identity(c), c]));
  const endpoints = new Map(
    config.endpoints.map((e) => [identity(endpointRef(e)), e]),
  );
  const accounts = new Map<string, AccountStatus>(
    statuses.map((s) => [s.name, s]),
  );
  const capacity = new Map<string, number>();
  const eligible = new Map<string, RouteCandidate>();
  const byKey = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  for (const key of [...candidates.keys()].sort(byKey)) {
    const candidate = candidates.get(key)!;
    const model = { provider: candidate.provider, modelId: candidate.modelId };
    const endpoint = endpoints.get(key);
    const account = candidate.account ?? accountForProvider(candidate.provider);
    const status = account ? accounts.get(account) : undefined;
    const { remaining, rejected } = allowance(status, model, now);
    if (remaining !== undefined) capacity.set(key, remaining);
    const reason =
      eligibility(candidate, endpoint, task, policy) ??
      retryNotice(candidate.retryAt, now) ??
      (status &&
      status.signIn.state !== "signed-in" &&
      status.signIn.state !== "unknown"
        ? "The account is not signed in."
        : rejected || remaining === 0
          ? "The account has reached a usage limit."
          : undefined);
    if (reason) excluded.push({ model, reason });
    else eligible.set(key, candidate);
  }
  function finish(
    source: RouteDecision["source"],
    reason: string,
    ref?: RouteRef,
    rule?: string,
  ): RouteDecision {
    return {
      task,
      source,
      reason,
      policyVersion: version,
      excluded,
      ...(rule ? { rule } : {}),
      ...(ref
        ? { model: { provider: ref.provider, modelId: ref.modelId } }
        : {}),
    };
  }
  const rejectedReason = (ref: RouteRef) =>
    excluded.find((e) => sameRoute(e.model, ref))?.reason ??
    "This route is unavailable.";
  const selected = bound ?? pin;
  if (selected) {
    if (!eligible.has(identity(selected)))
      return finish("hold", rejectedReason(selected));
    return bound
      ? finish("session", "Continue the existing session.", bound)
      : finish("pin", "Explicit model selection.", selected);
  }
  const fallback = policy.enabled
    ? (policy.defaultModel ?? (policy.automatic.length ? undefined : preferred))
    : preferred;
  // A reserve can watch a named account even when the current task's catalog omits its model.
  const watched = (ref: RouteRef) => {
    const account = accountForProvider(ref.provider);
    return (
      capacity.get(identity(ref)) ??
      (account
        ? allowance(accounts.get(account), ref, now).remaining
        : undefined)
    );
  };
  const rule =
    policy.enabled &&
    policy.rules.find(
      (r) =>
        (!r.purpose || r.purpose === task.purpose) &&
        (!r.role || r.role === task.role) &&
        (!r.complexity || r.complexity === task.complexity) &&
        (r.minInputTokens === undefined ||
          (task.inputTokens !== undefined &&
            task.inputTokens >= r.minInputTokens)) &&
        (!r.below ||
          (watched(r.below.model) ?? Infinity) < r.below.remainingPercent),
    );
  if (rule) {
    const first = rule.prefer.find((ref) => eligible.has(identity(ref)));
    const remaining = rule.below ? watched(rule.below.model) : undefined;
    const detail = rule.below
      ? " " +
        remaining +
        "% remains, below " +
        rule.below.remainingPercent +
        "%."
      : "";
    if (first)
      return finish(
        "rule",
        "Matched " + rule.name + "." + detail,
        first,
        rule.name,
      );
    if (
      rule.fallback === "default" &&
      fallback &&
      eligible.has(identity(fallback))
    )
      return finish(
        "default",
        "No preferred route qualifies. Use the default.",
        fallback,
        rule.name,
      );
    return finish(
      "hold",
      "No eligible route for " +
        rule.name +
        ". " +
        rejectedReason(rule.prefer[0]!),
      undefined,
      rule.name,
    );
  }
  const pool = policy.enabled
    ? policy.automatic.filter((ref) => eligible.has(identity(ref)))
    : [];
  if (
    fallback &&
    eligible.has(identity(fallback)) &&
    ((task.complexity === "unknown" && policy.defaultModel) || !pool.length)
  )
    return finish("default", "Use the configured default.", fallback);
  if (pool.length) {
    const ranked = pool.map((ref, index) => {
      const key = identity(ref);
      const candidate = eligible.get(key)!;
      const endpoint = endpoints.get(key);
      const rates = endpoint?.rates ?? candidate.rates;
      const window = endpoint?.contextWindow ?? candidate.contextWindow;
      const outputTokens = requiredOutput(task, candidate);
      const price =
        rates && task.inputTokens !== undefined && outputTokens !== undefined
          ? tokenCostUsd(
              [task.inputTokens, rates.input],
              [outputTokens, rates.output],
            )
          : undefined;
      return {
        ref,
        index,
        local: endpoint?.location === "local",
        remaining: capacity.get(key),
        reviewRoom:
          task.purpose === "review" && task.inputTokens === undefined && window
            ? reviewInputLimit(window, endpoint?.maxOutputTokens)
            : 0,
        price,
      };
    });
    const local = task.complexity === "bounded" && ranked.some((c) => c.local);
    const peers = local ? ranked.filter((c) => c.local) : ranked;
    const comparable = peers.every((c) => c.price !== undefined);
    const knownCapacity = peers.every((c) => c.remaining !== undefined);
    const [best, second] = peers.sort(
      (a, b) =>
        (knownCapacity ? b.remaining! - a.remaining! : 0) ||
        b.reviewRoom - a.reviewRoom ||
        (comparable ? a.price! - b.price! : 0) ||
        a.index - b.index,
    );
    if (best) {
      const reason =
        second && knownCapacity && best.remaining !== second.remaining
          ? best.remaining + "% remaining, the most available capacity."
          : second && best.reviewRoom !== second.reviewRoom
            ? "Most room for review input before the full prompt size is known."
            : second && comparable && best.price !== second.price
              ? "Lowest estimated cost for the specified input and output."
              : local
                ? "Prefer qualified local inference for bounded work."
                : "First eligible model in Automatic.";
      return finish("automatic", reason, best.ref);
    }
  }
  if (fallback) return finish("hold", rejectedReason(fallback));
  return finish(
    "hold",
    excluded[0]?.reason ??
      "Choose a default or add eligible models to Automatic.",
  );
}
