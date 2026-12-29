import { readData } from "@neuve/records-core";
import { homedir } from "node:os";
import {
  chooseRoute,
  classifyTask,
  destinationRefusal,
  endpointRef,
  isEndpoint,
  reviewReady,
  routingVersion,
  sameRoute,
  type RoutingConfig,
  type RouteCandidate,
  type RoutingInput,
  type RoutingTask,
  type RouteDecision,
  type RouteRef,
} from "@neuve/runtime/routing";
import {
  endpointRetryAt,
  enforceRoute,
  readRouting,
} from "@neuve/runtime/routing-store";
import { Clock, type Duration, Effect, Option } from "effect";
import { SqlClient } from "effect/sql/SqlClient";
import {
  ExternalReviewSourceSchema,
  ReviewOriginSchema,
  GitOid,
  Sha256,
  Ulid,
  type ExternalReviewPin,
  type ExternalReviewSource,
  type ReviewOrigin,
  RecordEvent,
  type Range,
} from "@neuve/records-schema";
import {
  Blobs,
  Caller,
  Computations,
  Conditions,
  Cycles,
  Identity,
  JobQueue,
  Log,
  ReviewOrigins,
  canonicalJson,
  mintUlid,
  sha256Hex,
  type StoreLocation,
} from "@neuve/records-core";
import {
  CompletedRun,
  PIPELINE_VERSION,
  defaultConfig,
  keyedStub,
  runKeyFor,
  PipelineConfig,
  precomputeSettings,
  routeOwnsLoop,
  sectionsConfig,
  type SectionsConfig,
  type StubSettings,
  type ReadingsConfig,
} from "./config.ts";
import { DEFAULT_READING_BOUNDS } from "./reading-groups.ts";
import { READING_RECIPE_SCOPE_AND_TESTS } from "./readings/plan.ts";
import { z } from "zod";
import { git, resolveCommit } from "./git.ts";
import { hybridSearchFor } from "./readings/found.ts";
import {
  ClaudeRouteConfig,
  compatibleRoute,
  OPUS_ROUTE,
  SOL_ROUTE,
  reviewRouteRef,
  RouteName,
  routeByName,
  type RouteConfig,
} from "./route.ts";
import {
  graphConfigFor,
  hybridConfigFor,
  requireHybrid,
  searchRuntimeFrom,
} from "./search-config.ts";
import {
  readSettings,
  reviewDeadline,
  reviewEffort,
  reviewReasoningSummaries,
  reviewResponsibilitySections,
  reviewRoute,
  type Settings,
  reviewStepEffort,
} from "./settings.ts";
import { keepExternalFetched, selectedLocalScope } from "./scope-storage.ts";
import { externalScopeText } from "./github-scope.ts";
import {
  AccountName,
  AccountStore,
  DEFAULT_ACCOUNTS,
  type AccountDirectoryShape,
  type RuntimeRegistryShape,
} from "@neuve/runtime";

/**
 * A review request as `neuve review <range>` makes it: the range resolved to
 * OIDs, the configuration and route frozen, the run key computed, the cycle joined or opened, and
 * the generation that keeps a request after a failed run from joining the failed job.
 */

export interface ReviewRequest {
  readonly range: Range;
  readonly config: PipelineConfig;
  readonly runKey: string;
  readonly generation: number;
  readonly cycleId: string;
  readonly openedCycle: boolean;
  readonly actor: string;
  readonly events: ReadonlyArray<RecordEvent>;
  /** Set when a complete run of this key exists: the request joins that run's completed job. */
  readonly complete: CompletedRun | undefined;
  /** The job's de-duplication key, which `jobsFor` derives from the request. */
  readonly dedupeKey: string;
  readonly association?: string | undefined;
}

/**
 * A route by its name, at the effort the user's settings name (`review.effort`), else the route's
 * own, with the per-kind step efforts (`review.stepEffort`) and reasoning summaries when they ask
 * for them: what `neuve review --route <name>` freezes.
 */
export const namedRoute = (
  name: RouteName,
  settings = readSettings(),
): RouteConfig =>
  routeByName(
    name,
    reviewEffort(settings),
    reviewReasoningSummaries(settings),
    reviewStepEffort(settings),
  );

/** Resolve a CLI route choice without probing, starting a child or reading a credential. */
export const resolveNamedRoute = (
  name: string,
  directory: Pick<AccountDirectoryShape, "lookup">,
  settings = readSettings(),
) =>
  Effect.gen(function* () {
    const direct = RouteName.safeParse(name);
    if (direct.success) return namedRoute(direct.data, settings);
    if (name.startsWith("endpoint:")) {
      const endpoint = readRouting().endpoints.find(
        (e) => e.id === name.slice("endpoint:".length),
      );
      if (!endpoint)
        return yield* Effect.fail(
          new Error(
            "No such endpoint. Check the configured connections in Ace.",
          ),
        );
      if (!reviewReady(endpoint))
        return yield* Effect.fail(
          new Error(
            "Test tools, per-call usage and structured output, and set a deployment revision before reviewing.",
          ),
        );
      return compatibleRoute(endpoint);
    }
    const parsed = AccountName.safeParse(name);
    const account = parsed.success
      ? yield* directory.lookup(parsed.data, "use")
      : undefined;
    if (account?.kind !== "claude-subscription")
      return yield* Effect.fail(
        new Error(
          "--route must name anthropic, openai or a Claude subscription account. Use endpoint:<name> for a verified compatible server.",
        ),
      );
    return claudeRoute(account, settings);
  });

/**
 * Claude Opus on a Claude subscription account, through Claude Code, at the settings'
 * effort and per-kind step efforts: what `--route <account>` and `review.route: "claude"` freeze.
 */
export const claudeRoute = (
  account: { readonly name: AccountName; readonly kind: "claude-subscription" },
  settings: Option.Option<Settings>,
): ClaudeRouteConfig => {
  // The per-kind step efforts only when they name a kind, as `routeByName` freezes them.
  const stepEffort = reviewStepEffort(settings);
  return ClaudeRouteConfig.parse({
    provider: "claude",
    account: { name: account.name, kind: account.kind },
    model: OPUS_ROUTE.model,
    // Claude Code defaults to extended context and uses the model's output cap.
    // https://code.claude.com/docs/en/model-config#extended-context
    // https://code.claude.com/docs/en/env-vars
    window: OPUS_ROUTE.window,
    maxOutputTokens: OPUS_ROUTE.maxOutputTokens,
    effort: reviewEffort(settings) ?? OPUS_ROUTE.effort,
    price: null,
    ...(stepEffort === undefined || Object.keys(stepEffort).length === 0
      ? {}
      : { stepEffort }),
  });
};

/** The built-in Claude account (Claude Code's own sign-in), as `review.route: "claude"` names it. */
const builtInClaude = (() => {
  const account = DEFAULT_ACCOUNTS.find((entry) => entry.name === "claude");
  if (account?.kind !== "claude-subscription")
    throw new Error(
      "The built-in claude account is missing from the defaults.",
    );
  return account;
})();

/**
 * The legacy preference for both CLI and desk reviews, built without looking up an account.
 * Automatic can supersede this preference when enabled for reviews.
 */
export const settingsRoute = (settings = readSettings()): RouteConfig => {
  const named = reviewRoute(settings) ?? "anthropic";
  return named === "claude"
    ? claudeRoute(builtInClaude, settings)
    : namedRoute(RouteName.parse(named), settings);
};

/** Snapshot only. Neither provider probes nor keychain reads belong in route selection. */
export function reviewRoutingInput(
  config: RoutingConfig,
  task: RoutingTask = { purpose: "review" },
  pin?: RouteRef,
  settings = readSettings(),
): RoutingInput {
  const statuses = AccountStore.readStatuses(homedir());
  const preferred = reviewRouteRef(settingsRoute(settings));
  const effort = reviewEffort(settings) ?? task.effort;
  const risk =
    Option.getOrUndefined(settings)?.review?.sectionReadingsEffort ===
    "by-risk";
  const steps = Object.values(reviewStepEffort(settings) ?? {});
  const candidates: RouteCandidate[] = [OPUS_ROUTE, SOL_ROUTE].map((route) => ({
    ...reviewRouteRef(route),
    account: route.account?.name,
    review: true,
    efforts: ["low", "medium", "high"],
    contextWindow: route.window,
    maxOutputTokens: route.maxOutputTokens,
    ...(route.price
      ? {
          rates: {
            input: route.price.input,
            output: route.price.output,
            cacheRead: route.price.input * route.price.cacheRead,
            cacheWrite: route.price.input * route.price.cacheWrite5m,
          },
        }
      : {}),
  }));
  for (const status of statuses) {
    if (status.kind !== "claude-subscription") continue;
    const rows =
      status.models?.filter(
        (row) => (row.resolvedModel ?? row.id) === OPUS_ROUTE.model,
      ) ?? [];
    const model = rows[0];
    const efforts = model?.supportedEffortLevels ?? ["low", "medium", "high"];
    const supported =
      model?.supportsEffort !== false &&
      [
        reviewEffort(settings) ?? OPUS_ROUTE.effort,
        ...steps,
        ...(risk ? (["high", "medium"] as const) : []),
      ].every((required) => efforts.includes(required));
    for (const modelId of new Set([
      OPUS_ROUTE.model,
      ...rows.map((row) => row.id),
    ]))
      candidates.push({
        provider: "account:" + status.name,
        modelId,
        resolvedModel: OPUS_ROUTE.model,
        account: status.name,
        efforts,
        review: supported,
        available: !status.models?.length || !!model,
        contextWindow: Math.min(
          model?.contextWindow ?? Infinity,
          OPUS_ROUTE.window,
        ),
        maxOutputTokens: Math.min(
          model?.maxOutputTokens ?? Infinity,
          OPUS_ROUTE.maxOutputTokens,
        ),
      });
  }
  for (const endpoint of config.endpoints) {
    const ref = endpointRef(endpoint);
    candidates.push({
      ...ref,
      retryAt: endpointRetryAt(ref),
      review: reviewReady(endpoint) && !risk && !steps.length,
      efforts: ["off"],
      contextWindow: endpoint.contextWindow,
      maxOutputTokens: endpoint.maxOutputTokens,
      rates: endpoint.rates,
    });
  }
  return {
    task: {
      ...task,
      purpose: "review",
      tools: true,
      ...(effort ? { effort } : {}),
    },
    config,
    candidates,
    statuses,
    now: Date.now(),
    preferred,
    pin,
  };
}

const routeReviews = (config: RoutingConfig, pin?: RouteRef) =>
  (config.policy.enabled && config.policy.reviews) ||
  (pin !== undefined && isEndpoint(pin.provider));

/** The worker can have a sign-in the host lacks. Only opted-in reviews use the host's account snapshot. */
export function previewReviewRoute(
  config = readRouting(),
  task: RoutingTask = { purpose: "review" },
  pin?: RouteRef,
): RouteDecision {
  const settings = readSettings();
  if (routeReviews(config, pin))
    return chooseRoute(reviewRoutingInput(config, task, pin, settings));
  const model = pin ?? reviewRouteRef(settingsRoute(settings));
  const refusal = destinationRefusal(config.policy, model);
  const work = { ...task, purpose: "review" as const, tools: true };
  return {
    task: { ...work, complexity: classifyTask(work) },
    policyVersion: routingVersion(config),
    ...(refusal
      ? {
          source: "hold",
          reason: refusal,
          excluded: [{ model, reason: refusal }],
        }
      : {
          source: pin ? "pin" : "default",
          model,
          reason: "Review routing is off. The worker checks access.",
          excluded: [],
        }),
  };
}

function limitClaudeRoute(
  route: ClaudeRouteConfig,
  window = route.window,
  maxOutputTokens = route.maxOutputTokens,
): ClaudeRouteConfig {
  return {
    ...route,
    window: Math.min(route.window, window),
    maxOutputTokens: Math.min(route.maxOutputTokens, maxOutputTokens),
  };
}

function selectReviewRoute(
  settings: Option.Option<Settings>,
  config: RoutingConfig,
  pin?: RouteConfig,
  recorded?: PipelineConfig,
) {
  // A recorded request owns its route even when it predates routing decisions.
  if (recorded) {
    // Resolving a repeated CLI pin starts with the built-in limits again.
    const saved = recorded.route;
    const route =
      pin?.provider === "claude" && saved.provider === "claude"
        ? limitClaudeRoute(pin, saved.window, saved.maxOutputTokens)
        : (pin ?? saved);
    return { route, decision: recorded.decision };
  }
  const ref = pin && reviewRouteRef(pin);
  if (!routeReviews(config, ref))
    return { route: pin ?? settingsRoute(settings) };
  const input = reviewRoutingInput(config, undefined, ref, settings);
  const decision = chooseRoute(input);
  const selected = decision.model;
  if (!selected) throw new Error("Review is on hold. " + decision.reason);
  if (pin && pin.provider !== "claude") return { route: pin, decision };
  const endpoint = config.endpoints.find((e) =>
    sameRoute(endpointRef(e), selected),
  );
  if (endpoint) return { route: compatibleRoute(endpoint), decision };
  const candidate = input.candidates.find((c) => sameRoute(c, selected));
  if (
    candidate?.account &&
    selected.provider === "account:" + candidate.account
  ) {
    const route =
      pin ??
      claudeRoute(
        {
          name: AccountName.parse(candidate.account),
          kind: "claude-subscription",
        },
        settings,
      );
    return {
      route: limitClaudeRoute(
        route,
        candidate.contextWindow,
        candidate.maxOutputTokens,
      ),
      decision,
    };
  }
  return {
    route: namedRoute(RouteName.parse(selected.provider), settings),
    decision,
  };
}

/** The section readings configuration a new request freezes. */
export const readingsConfig = (
  settings: Option.Option<Settings>,
): ReadingsConfig => {
  const review = Option.getOrUndefined(settings)?.review;
  return {
    mode: "probe",
    bounds: { ...DEFAULT_READING_BOUNDS },
    recipe: READING_RECIPE_SCOPE_AND_TESTS,
    scopeAndTests: true,
    ...(review?.sectionReadingsEffort === "by-risk"
      ? { effort: "by-risk" as const }
      : {}),
  };
};

/** Parses `<base>..<head>`; a single revision means `<revision>^..<revision>`. */
export const parseRange = (text: string) => {
  const at = text.indexOf("..");
  if (at > 0 && text[at + 2] !== ".")
    return { base: text.slice(0, at), head: text.slice(at + 2) || "HEAD" };
  return { base: `${text}^`, head: text };
};

/**
 * Who asks for a review. The request never resolves its caller: the CLI resolves the agent
 * session it runs in and falls back to the human git names; the web app always passes the human git
 * names (ID1).
 */
export type Requester =
  | {
      readonly _tag: "Agent";
      readonly harness: string;
      readonly sessionId: string;
      readonly subagentId?: string | undefined;
    }
  /** An actor already registered in Records, such as the agent session a CLI call runs in. */
  | {
      readonly _tag: "Actor";
      readonly actorId: string;
      readonly sessionId?: string | undefined;
    }
  /** A person, registered as a human actor by the request. */
  | {
      readonly _tag: "Human";
      readonly email: string;
      readonly displayName?: string | undefined;
    }
  /** No session and no git email: the request is attributed to the unresolved actor. */
  | { readonly _tag: "Unresolved" };

/** The human git names in the repository (`user.email`, `user.name`); none when no email is set. */
export const gitHuman = (repository: string) =>
  Effect.gen(function* () {
    const email = (yield* git(repository, ["config", "user.email"]).pipe(
      Effect.orElseSucceed(() => ""),
    )).trim();
    if (email === "") return Option.none<Requester>();
    const name = (yield* git(repository, ["config", "user.name"]).pipe(
      Effect.orElseSucceed(() => ""),
    )).trim();
    return Option.some<Requester>({
      _tag: "Human",
      email,
      ...(name === "" ? {} : { displayName: name }),
    });
  });

/** Who asks for a CLI read or review: a linked session, the human Git names, or unresolved. */
export const resolveRequester = (location: StoreLocation, repository: string) =>
  Effect.gen(function* () {
    const caller = yield* Caller.resolveCaller(location).pipe(
      Effect.orElseSucceed(() => ({ _tag: "None" }) as const),
    );
    if (caller._tag === "Linked") {
      const { harness, sessionId, subagentId, actorId } = caller;
      return harness === Identity.ACE_CHANNEL_HARNESS
        ? ({ _tag: "Agent", harness, sessionId, subagentId } as const)
        : ({ _tag: "Actor", actorId, sessionId } as const);
    }
    return Option.getOrElse(yield* gitHuman(repository), (): Requester => ({
      _tag: "Unresolved",
    }));
  });

/** The requester's actor ID and idempotent registration for a named person or native agent. */
export const requesterAttribution = (requester: Requester) => {
  if (requester._tag === "Agent") {
    const registration = Identity.agentRegistration(requester);
    return { actor: registration.actor, registration };
  }
  if (requester._tag === "Actor")
    return { actor: requester.actorId, registration: undefined };
  if (requester._tag === "Unresolved")
    return { actor: Identity.UNRESOLVED_ACTOR, registration: undefined };
  const actor = Identity.humanFingerprint(requester.email);
  // Trimmed as Records' human commands trim it, so a person named by either path is one registration.
  const name = requester.displayName?.trim() ?? "";
  const registration = Identity.actorRegistration(actor, {
    actorKind: "human",
    harness: "git",
    email: Identity.normalizeEmail(requester.email),
    ...(name === "" ? {} : { displayName: name }),
  });
  return { actor, registration };
};

const handoffSearch = { useHybridSearch: z.literal(true).optional() };

/** Ace pins the choice here. Admission binds it to the prepared hunks for the submitted range. */
export const ReviewHandoff = z.union([
  PipelineConfig.safeExtend(handoffSearch),
  z.strictObject({
    routingIntent: Sha256,
    externalContext: Sha256.optional(),
    ...handoffSearch,
  }),
]);
export type ReviewHandoff = z.infer<typeof ReviewHandoff>;

export type ReviewOptions = {
  readonly runtimes?: Pick<RuntimeRegistryShape, "capabilities"> | undefined;
  readonly requestId?: string | undefined;
  readonly frozenConfig?: ReviewHandoff | undefined;
  readonly location: StoreLocation;
  readonly repository: string;
  readonly branchCheckout?: string | undefined;
  readonly branch?: string | undefined;
  /** The ref holding the named branch's review head when it lives outside refs/heads. */
  readonly branchHeadRef?: string | undefined;
  readonly range: string;
  readonly origin?: ReviewOrigin | undefined;
  readonly externalSources?: readonly ExternalReviewSource[] | undefined;
  /** Who asks; the caller resolves it. */
  readonly requester: Requester;
  readonly stub?: StubSettings | undefined;
  /** The settings already read to resolve an explicit route, if any. */
  readonly settings?: Option.Option<Settings> | undefined;
  /** An explicit route. Its absence follows the review policy and settings. */
  readonly route?: RouteConfig | undefined;
  /**
   * Show the readings and claim checks excerpts from the range's prepared hybrid search results
   * (`neuve review --hybrid-search`). Overrides review.hybridSearch unless the handoff is frozen.
   */
  readonly hybridSearch?: boolean | undefined;
  /**
   * Responsibility sections the run is frozen with; from the user's settings
   * (`review.responsibilitySections`, on unless false) when absent.
   */
  readonly sections?: SectionsConfig | undefined;
  /**
   * The run's lifetime; from the user's settings (`review.deadline`) when not given, and 10 minutes
   * when those name none or it is given as undefined. Read here so the CLI and the desk
   * freeze the same one.
   */
  readonly deadline?: Duration.Duration | undefined;
  /** The section readings; from the user's settings (`readingsConfig`) when absent. */
  readonly readings?: ReadingsConfig | undefined;
};

type ReviewPreferences = Pick<
  ReviewOptions,
  | "settings"
  | "sections"
  | "deadline"
  | "stub"
  | "route"
  | "runtimes"
  | "readings"
  | "hybridSearch"
>;

const reviewHybridSearch = (settings: Option.Option<Settings>) =>
  Option.getOrUndefined(settings)?.review?.hybridSearch ?? false;

/** Capture one settings snapshot before considering volatile availability. */
const reviewPreferences = (options: ReviewPreferences) =>
  Effect.try({
    try: () => {
      const settings = options.settings ?? readSettings();
      const hybridSearch = options.hybridSearch ?? reviewHybridSearch(settings);
      const routing = readRouting();
      const deadline =
        "deadline" in options ? options.deadline : reviewDeadline(settings);
      const sections =
        "sections" in options
          ? options.sections
          : sectionsConfig(reviewResponsibilitySections(settings));
      const readings =
        "readings" in options ? options.readings : readingsConfig(settings);
      const make = (route: RouteConfig) =>
        defaultConfig(options.stub, route, deadline, sections, readings);
      const routingIntent = routeReviews(
        routing,
        options.route && reviewRouteRef(options.route),
      )
        ? sha256Hex(
            canonicalJson({
              pipeline: PIPELINE_VERSION,
              policy: routingVersion(routing),
              pin: options.route !== undefined,
              effort: reviewEffort(settings),
              summaries: reviewReasoningSummaries(settings),
              hybrid: hybridSearch,
              ...make(options.route ?? settingsRoute(settings)),
              stub: keyedStub(options.stub),
            }),
          )
        : undefined;
      return { options, settings, routing, routingIntent, make, hybridSearch };
    },
    catch: reviewError,
  });

const reviewError = (cause: unknown) =>
  cause instanceof Error
    ? cause
    : new Error("Cannot prepare the review route.");

type Preferences = Effect.Success<ReturnType<typeof reviewPreferences>>;

/** Recheck access and the runtime contract even when joining an already recorded run. */
const checkReviewRoute = (
  config: PipelineConfig,
  runtimes?: ReviewOptions["runtimes"],
) =>
  Effect.gen(function* () {
    yield* Effect.try({
      try: () => enforceRoute(reviewRouteRef(config.route)),
      catch: reviewError,
    });
    if (runtimes) yield* routeOwnsLoop(config.route, runtimes);
    return config;
  });

const resolveReviewConfig = (
  preferences: Preferences,
  recorded?: PipelineConfig,
) =>
  Effect.gen(function* () {
    const { options, settings, routing, routingIntent, make } = preferences;
    const config = yield* Effect.try({
      try: () => {
        const { route, decision } = selectReviewRoute(
          settings,
          routing,
          options.route,
          recorded,
        );
        const binding = recorded ? recorded.routingIntent : routingIntent;
        return PipelineConfig.parse({
          ...make(route),
          ...(decision ? { decision } : {}),
          ...(binding ? { routingIntent: binding } : {}),
        });
      },
      catch: reviewError,
    });
    return yield* checkReviewRoute(config, options.runtimes);
  });

/** Shared settings resolution. Preparing intent never writes a review. */
export const prepareReviewConfig = (
  options: ReviewPreferences,
  recorded?: PipelineConfig,
) =>
  Effect.gen(function* () {
    return yield* resolveReviewConfig(
      yield* reviewPreferences(options),
      recorded,
    );
  });

/** The channel persists this before the review request transaction has a cycle to bind. */
export const prepareReviewHandoff = () =>
  Effect.gen(function* () {
    const preferences = yield* reviewPreferences({});
    const config = preferences.routingIntent
      ? { routingIntent: preferences.routingIntent }
      : yield* resolveReviewConfig(preferences);
    return preferences.hybridSearch
      ? { ...config, useHybridSearch: true as const }
      : config;
  });

const localBranches = (repository: string, filter: string) =>
  git(repository, [
    "for-each-ref",
    filter,
    "--format=%(refname:strip=2)",
    "refs/heads/",
  ]).pipe(
    Effect.map((refs) => refs.split("\n").filter(Boolean)),
    Effect.mapError(
      (error) =>
        new Error(
          `Git could not list the local branches: ${error.message || `git for-each-ref exited with code ${error.exitCode}`}`,
          { cause: error },
        ),
    ),
  );

const formatBranchNames = (
  branches: readonly string[],
  type: "conjunction" | "disjunction",
) =>
  new Intl.ListFormat("en", { type }).format(
    branches.map((name) => JSON.stringify(name)),
  );

const pinnedFiles = (cycleId: string) =>
  Effect.gen(function* () {
    const pins = yield* selectedLocalScope(cycleId);
    if (!pins) return undefined;
    const { sources, omitted } = pins;
    return sha256Hex(
      canonicalJson({
        omitted,
        sources: sources
          .map((source) => {
            if (source.kind === "gap")
              return [source.kind, source.sha256 ?? source.path];
            if (source.kind === "repository-document" && !source.sha256)
              return [source.kind, source.blob];
            // Preserve the key for existing byte digests, regardless of where the bytes came from.
            return ["working-file", source.sha256];
          })
          .sort(),
      }),
    );
  });

const proofTargets = (held: Conditions.InForce) =>
  held.conditions.map((row) => row.conditionId);

/** A later read can carry this review's answer. Rejoin it under the original inputs. */
const localPlanIdentity = (cycleId: string, nextCycle = false) =>
  Effect.gen(function* () {
    const held = yield* Conditions.inForce(
      cycleId,
      nextCycle ? "branch" : "cycle",
    );
    if (!held.statedIn || Conditions.isProvisional(held)) {
      const assignment = nextCycle ? undefined : yield* pinnedFiles(cycleId);
      const identity = (list: Conditions.InForce) =>
        list.conditions.length
          ? sha256Hex(canonicalJson({ ids: proofTargets(list), assignment }))
          : assignment;
      const opened = nextCycle
        ? held
        : yield* Conditions.atRequest(cycleId, held);
      const plan = identity(opened);
      return opened === held ? { plan } : { plan, inferred: identity(held) };
    }
    const { statedIn, assignedIn = statedIn } = held;
    const ids = proofTargets(held);
    const assignment = yield* pinnedFiles(assignedIn);
    if (held.writtenAt === "cycle-open" && assignment) {
      // The original files preserve all headings, including repeats stored as one line.
      const original =
        statedIn === assignedIn ? assignment : yield* pinnedFiles(statedIn);
      if (original)
        return {
          plan: sha256Hex(canonicalJson({ ids, original, assignment })),
        };
    }
    // A later read states its lines without pinning the file.
    const lines = (rows: Conditions.StatedScope["outOfScope"]) =>
      rows.map(({ text, sourceRef }) => [sourceRef?.section, text]);
    return {
      plan: sha256Hex(
        canonicalJson({
          ids,
          assignment,
          conditions: lines(held.conditions),
          outOfScope: lines(held.outOfScope),
          omitted: held.omitted,
        }),
      ),
    };
  });

type ReviewBranch = {
  readonly branch: string | undefined;
  readonly sharedTips?: readonly string[];
};

const branchRequired = (tips: readonly string[]) =>
  Effect.fail(
    new Error(
      `${formatBranchNames(tips, "conjunction")} end at this review's head, so pass --branch <name> with the branch to review.`,
    ),
  );

const selectReviewCycle = (range: Range, target: ReviewBranch | undefined) =>
  Effect.gen(function* () {
    const boundCycles = yield* Cycles.boundToRange(range);
    const { branch, sharedTips } = target ?? {};
    if (sharedTips && branch === undefined && boundCycles.length !== 1)
      return yield* branchRequired(sharedTips);
    const read =
      branch === undefined ? undefined : yield* Cycles.branchReadCycle(branch);
    const bound =
      !target || (sharedTips && branch === undefined)
        ? boundCycles[0]
        : read && boundCycles.includes(read.cycleId)
          ? read.cycleId
          : undefined;
    if (bound !== undefined)
      return {
        cycle: { cycleId: bound, bound: true },
        plan: target && (yield* localPlanIdentity(bound)).plan,
      };
    const plan =
      read && (yield* localPlanIdentity(read.cycleId, !read.open)).plan;
    for (const cycleId of boundCycles) {
      const known = yield* localPlanIdentity(cycleId);
      if (
        known.plan === plan ||
        (plan !== undefined && known.inferred === plan)
      )
        return { cycle: { cycleId, bound: true }, plan: known.plan };
    }
    if (read?.open)
      return { cycle: { cycleId: read.cycleId, bound: false }, plan };
    if (sharedTips) {
      const other = yield* Effect.findFirst(
        sharedTips.filter((tip) => tip !== branch),
        (tip) =>
          Effect.map(
            Cycles.branchReadCycle(tip),
            (cycle) => cycle?.open ?? false,
          ),
      );
      if (Option.isSome(other)) return yield* branchRequired(sharedTips);
    }
    return { cycle: undefined, plan };
  });

/** Calls for the same cycle already agree on the source range and pinned plan. */
const sharedReviewConfig = (
  cycle: { cycleId: string; bound: boolean } | undefined,
  routingIntent: string | undefined,
  externalContext?: string,
) =>
  Effect.gen(function* () {
    if (!cycle?.bound || !routingIntent) return;
    const stored = yield* Cycles.requestedRoute(
      cycle.cycleId,
      routingIntent,
      externalContext,
    );
    if (stored) return readData(PipelineConfig, stored);
  });

/** A desk preview of an existing review describes the run the caller would join. */
export const boundReviewDecision = (range: Range, branch: string) =>
  Effect.gen(function* () {
    const { routingIntent } = yield* reviewPreferences({});
    if (!routingIntent) return;
    const { cycle } = yield* selectReviewCycle(range, { branch });
    const saved = yield* sharedReviewConfig(cycle, routingIntent);
    if (saved) return (yield* checkReviewRoute(saved)).decision;
  });

/** Review requests are recorded with this hash as their correlation ID and matched by it, so the hashed shape, `scope` included, must not change. */
const reviewRequestIntent = (origin?: ReviewOrigin) =>
  `neuve-review-intent:${sha256Hex(canonicalJson({ origin: origin ?? null, scope: null }))}`;

export const commandLineReviewIntent = reviewRequestIntent();
export const commandLineReviewRole = "command-line-review";
export const CommandLineReview = z.strictObject({
  branch: z.string(),
  pullRequest: z.int().positive().nullable(),
  commits: z.int().nonnegative(),
});

export const reviewCommitCount = (
  repository: string,
  base: string,
  head: string,
) =>
  git(repository, ["rev-list", "--count", `${base}..${head}`]).pipe(
    Effect.map((output) =>
      z.coerce.number().int().nonnegative().parse(output.trim()),
    ),
  );

/** What a request with hybrid search freezes: this machine's search and the range's results. */
const frozenHybridSearch = (
  options: ReviewOptions,
  range: Range,
  config: PipelineConfig,
  settings: Option.Option<Settings>,
) =>
  Effect.gen(function* () {
    const retriever = yield* Effect.gen(function* () {
      const hybrid = yield* requireHybrid(
        searchRuntimeFrom(settings, options.location.directory),
      );
      return hybridConfigFor(hybrid, yield* graphConfigFor(hybrid.graph));
    }).pipe(
      Effect.mapError((error) =>
        options.frozenConfig
          ? new Error(
              "Hybrid search is unavailable. Ask the host owner to check search.hybrid and Graph, or turn off hybrid search in Neuve settings before requesting another review.",
            )
          : error,
      ),
    );
    return yield* hybridSearchFor({
      repository: options.repository,
      range,
      rangeText: options.range,
      settings: precomputeSettings(config),
      retriever,
    });
  });

export const requestReview = (options: ReviewOptions) =>
  Effect.gen(function* () {
    const origin =
      options.origin === undefined
        ? undefined
        : ReviewOriginSchema.parse(options.origin);
    const externalSources =
      options.externalSources?.map((source) =>
        ExternalReviewSourceSchema.parse(source),
      ) ?? [];
    if (externalSources.length > 16)
      throw new Error("A review accepts at most 16 explicit external sources");
    if (externalSources.length && !origin)
      throw new Error("External review context requires an explicit origin");
    for (const source of externalSources) {
      if (
        !origin?.items.some(
          (item) =>
            item.repo.toLowerCase() === source.item.repo.toLowerCase() &&
            item.kind === source.item.kind &&
            item.number === source.item.number,
        )
      )
        throw new Error(
          "External review context must belong to an explicitly selected item",
        );
    }
    const contextIdentity = externalSources.length
      ? sha256Hex(
          canonicalJson(
            externalSources.map(
              ({ fetchedAt: _at, version: _version, ...source }) => source,
            ),
          ),
        )
      : undefined;
    if (options.branch !== undefined && contextIdentity !== undefined)
      return yield* Effect.fail(
        new Error(
          "A review with its own sources opens its own cycle, so omit --branch.",
        ),
      );
    const { base, head } = parseRange(options.range);
    if (origin !== undefined) {
      GitOid.parse(base);
      GitOid.parse(head);
    }
    const range: Range = {
      baseRef: base,
      baseOid: yield* resolveCommit(options.repository, base),
      headOid: yield* resolveCommit(options.repository, head),
    };
    const requestId =
      options.requestId === undefined
        ? mintUlid()
        : Ulid.parse(options.requestId);
    const recorded =
      options.requestId === undefined
        ? Option.none()
        : yield* Log.get(requestId);
    const frozen =
      options.frozenConfig && ReviewHandoff.parse(options.frozenConfig);
    if (frozen && frozen.externalContext !== contextIdentity)
      throw new Error(
        "Frozen review configuration does not match its external context",
      );
    const { actor, registration } = requesterAttribution(options.requester);
    const intent = reviewRequestIntent(origin);
    const sql = yield* SqlClient;
    const store = yield* Computations.ComputationStore;
    const blobs = yield* Blobs.BlobStore;
    const branchSelection =
      Option.isNone(recorded) && contextIdentity === undefined
        ? yield* Effect.gen(function* () {
            const named = options.branch;
            if (named !== undefined && options.branchHeadRef !== undefined) {
              const head = (yield* git(options.repository, [
                "show-ref",
                "--verify",
                "--hash",
                "--",
                options.branchHeadRef,
              ])).trim();
              if (head !== range.headOid)
                return yield* Effect.fail(
                  new Error("The named branch's source ref has moved."),
                );
              yield* git(options.repository, [
                "show-ref",
                "--verify",
                "--quiet",
                `refs/heads/${named}`,
              ]);
              return { branch: named, branchTipOid: head };
            }
            const tips = yield* localBranches(
              options.repository,
              `--points-at=${range.headOid}`,
            );
            if (named !== undefined) {
              const accepted =
                tips.length === 0
                  ? yield* localBranches(
                      options.repository,
                      `--contains=${range.headOid}`,
                    )
                  : tips;
              if (accepted.includes(named))
                return {
                  branch: named,
                  branchTipOid:
                    tips.length === 0
                      ? yield* resolveCommit(
                          options.repository,
                          `refs/heads/${named}`,
                        )
                      : range.headOid,
                };
              const message =
                tips.length === 0
                  ? "--branch names no local branch that holds this review's head. Pass --branch <name> with a local branch that does."
                  : `--branch names no branch that ends at this review's head, so pass --branch with ${formatBranchNames(tips, "disjunction")}${tips.length === 1 ? " or leave it out" : ""}.`;
              return yield* Effect.fail(new Error(message));
            }
            const branchTipOid = range.headOid;
            if (tips.length < 2) return { branch: tips[0], branchTipOid };
            const checkout = (yield* git(
              options.branchCheckout ?? options.repository,
              ["symbolic-ref", "--quiet", "HEAD"],
            ).pipe(
              Effect.catchIf(
                (error) => error.exitCode === 1,
                () => Effect.succeed(""),
              ),
            )).trimEnd();
            const branch = tips.find(
              (name) => `refs/heads/${name}` === checkout,
            );
            return { branch, branchTipOid, sharedTips: tips };
          })
        : undefined;
    const pullRequest = /^refs\/pull\/([1-9]\d{0,14})\/(?:head|merge)$/.exec(
      head,
    )?.[1];
    const commandLine =
      Option.isNone(recorded) &&
      intent === commandLineReviewIntent &&
      options.requester._tag === "Agent" &&
      options.requester.harness === Identity.ACE_CHANNEL_HARNESS
        ? CommandLineReview.parse({
            branch: pullRequest ? "" : (branchSelection?.branch ?? ""),
            pullRequest: pullRequest ? Number(pullRequest) : null,
            commits: yield* reviewCommitCount(
              options.repository,
              range.baseOid,
              range.headOid,
            ),
          })
        : undefined;
    const settings = yield* Effect.cached(
      Effect.try({
        try: () => options.settings ?? readSettings(),
        catch: reviewError,
      }),
    );
    const search = frozen
      ? frozen.useHybridSearch === true
      : (options.hybridSearch ?? reviewHybridSearch(yield* settings));
    // The cycle, the generation and the append are one write transaction (`BEGIN IMMEDIATE`), so
    // two first requests for the same range and plan cannot open two cycles or pick different generations.
    const admit = (searched?: PipelineConfig) =>
      Effect.gen(function* () {
        const previous = Option.isSome(recorded)
          ? recorded
          : yield* Log.get(requestId);
        const event = Option.getOrUndefined(previous)?.event;
        const saved =
          event?.kind === "review.requested@1"
            ? readData(PipelineConfig, event.payload.pipeline.config)
            : undefined;
        const { cycle, plan } = event
          ? {}
          : yield* selectReviewCycle(range, branchSelection);
        const selected = yield* Effect.gen(function* () {
          if (frozen && "route" in frozen) {
            const { useHybridSearch: _useHybridSearch, ...config } = frozen;
            return yield* checkReviewRoute(config, options.runtimes);
          }
          if (saved && frozen) {
            if (
              !!saved.hybridSearch !== search ||
              saved.routingIntent !== frozen.routingIntent ||
              saved.externalContext !== contextIdentity
            )
              return yield* Effect.fail(
                new Error(
                  "Review request identity was reused for different settings.",
                ),
              );
            return yield* checkReviewRoute(saved, options.runtimes);
          }
          const preferences = yield* reviewPreferences({
            ...options,
            hybridSearch: search,
            settings: yield* settings,
          });
          if (frozen && frozen.routingIntent !== preferences.routingIntent)
            return yield* Effect.fail(
              new Error(
                "Review settings changed before submission. Request the review again.",
              ),
            );
          const recordedRoute =
            saved ??
            (yield* sharedReviewConfig(
              cycle,
              preferences.routingIntent,
              contextIdentity,
            ));
          if (
            !recordedRoute &&
            searched &&
            searched.routingIntent === preferences.routingIntent
          )
            return yield* checkReviewRoute(searched, options.runtimes);
          return yield* resolveReviewConfig(preferences, recordedRoute);
        });
        // The manifest reads Git and search caches outside the writer. A concurrent binding
        // can change the window, in which case the other manifest is the one the run reads.
        if (search && saved && !saved.hybridSearch)
          return yield* Effect.fail(
            new Error(
              "Review request identity was reused for different settings.",
            ),
          );
        const manifest = saved?.hybridSearch ?? searched?.hybridSearch;
        if (
          search &&
          !saved &&
          (!searched ||
            canonicalJson(precomputeSettings(searched)) !==
              canonicalJson(precomputeSettings(selected)))
        )
          return { searchFor: selected };
        const { localPlan: _localPlan, ...preparedConfig } = {
          ...selected,
          ...(contextIdentity ? { externalContext: contextIdentity } : {}),
          ...(search && manifest ? { hybridSearch: manifest } : {}),
        };
        if (event) {
          const config =
            saved?.localPlan !== undefined
              ? { ...preparedConfig, localPlan: saved.localPlan }
              : preparedConfig;
          if (
            event.kind !== "review.requested@1" ||
            event.actor !== actor ||
            canonicalJson(event.attribution.range) !== canonicalJson(range) ||
            event.payload.runKey !== runKeyFor(range, config) ||
            canonicalJson(event.payload.pipeline.config) !==
              canonicalJson(config) ||
            event.causation?.correlationId !== intent
          )
            throw new Error(
              "Review request identity was reused for different source, configuration, actor or provenance",
            );
          const { runKey, generation } = event.payload;
          const cycleId = event.attribution.cycleId;
          const association =
            origin === undefined
              ? undefined
              : (yield* ReviewOrigins.list({
                  identity: sha256Hex(
                    canonicalJson({
                      cycleId,
                      base: range.baseOid,
                      head: range.headOid,
                      origin,
                    }),
                  ),
                }))[0]?.association;
          return {
            range,
            config,
            runKey,
            generation,
            cycleId,
            openedCycle: false,
            actor,
            complete: undefined,
            events: [event],
            dedupeKey: `review.run:${runKey}:${generation}`,
            ...(association ? { association } : {}),
          } satisfies ReviewRequest;
        }
        const cycleId = cycle?.cycleId ?? mintUlid();
        const joined = cycle?.bound === true;
        const existingKey =
          joined && plan !== undefined
            ? yield* Cycles.requestedRunKey(
                cycleId,
                runKeyFor(range, preparedConfig),
              )
            : undefined;
        const localPlan = existingKey === undefined ? plan : undefined;
        const config =
          localPlan === undefined
            ? preparedConfig
            : { ...preparedConfig, localPlan };
        const runKey = existingKey ?? runKeyFor(range, config);
        const prefix = `review.run:${runKey}:`;
        // A complete run of this key is the range's review: the request joins its job.
        const stored = yield* store.lookup(runKey);
        const complete = Option.isNone(stored)
          ? undefined
          : yield* Effect.map(blobs.get(stored.value.outputHash), (read) =>
              read._tag === "Present"
                ? readData(
                    CompletedRun,
                    JSON.parse(new TextDecoder().decode(read.bytes)),
                  )
                : undefined,
            );
        // Otherwise every ended job of this key (failed, or completed with gaps after a timeout)
        // is an earlier generation, and the request starts or joins the next one. A newer
        // build's job of the key (`review.run@2`) counts too, so a request after its run ended
        // starts the next generation instead of joining the ended job.
        const ended = yield* JobQueue.endedWithPrefix(prefix);
        const generation = complete?.generation ?? ended;
        const occurredAt = new Date(
          yield* Clock.currentTimeMillis,
        ).toISOString();
        const events: Array<unknown> = [];
        if (registration !== undefined) events.push(registration);
        const externalSelection = (yield* Log.history({
          kind: "cycle.external-context-selected@1",
          cycleId,
          limit: 2,
        }))[0]?.event;
        if (
          contextIdentity !== undefined &&
          joined &&
          (externalSelection?.kind !== "cycle.external-context-selected@1" ||
            externalSelection.payload.identity !== contextIdentity)
        )
          throw new Error(
            "This range already belongs to a cycle with different external context. Its pinned source cannot be replaced.",
          );
        if (!joined && contextIdentity !== undefined) {
          const pins: ExternalReviewPin[] = [];
          for (const [index, source] of externalSources.entries()) {
            const sourceId = `E${index + 1}`;
            const text = externalScopeText(source);
            const capture = yield* keepExternalFetched(
              options.location,
              cycleId,
              sourceId,
              { ...source, text },
            );
            const { text: _text, ...metadata } = source;
            pins.push({
              ...metadata,
              sourceId,
              sha256: sha256Hex(text),
              capture,
            });
          }
          events.push({
            id: mintUlid(),
            kind: "cycle.external-context-selected@1",
            idempotencyKey: `cycle.external-context:${cycleId}`,
            actor,
            occurredAt,
            attribution: { cycleId, range },
            payload: { identity: contextIdentity, sources: pins },
            refs: pins.map((pin) => ({
              ref: `blob:${pin.capture.blob}`,
              role: "external-scope",
            })),
          });
        }
        if (!joined)
          events.push({
            id: mintUlid(),
            kind: "cycle.opened@1",
            idempotencyKey: `cycle:${cycleId}`,
            actor,
            occurredAt,
            attribution: { cycleId, range },
            payload: {},
          });
        if (cycle === undefined && branchSelection?.branch !== undefined)
          events.push({
            id: mintUlid(),
            kind: "cycle.opened@2",
            idempotencyKey: `cycle.review:${cycleId}`,
            actor,
            occurredAt,
            attribution: { cycleId },
            payload: {
              baseRef: range.baseRef,
              baseOid: range.baseOid,
              branch: branchSelection.branch,
              branchTipOid: branchSelection.branchTipOid,
            },
          });
        // A cycle a request opens records no condition at its opening, also when the request pins
        // a ticket: nothing is read here. The first review's are recorded when it has them. A cycle
        // a read opened already holds its opening.
        if (cycle === undefined)
          events.push(
            yield* Conditions.opening({
              cycleId,
              branch: branchSelection?.branch,
              actor,
              occurredAt,
            }),
          );
        let association: string | undefined;
        if (origin !== undefined) {
          const identity = sha256Hex(
            canonicalJson({
              cycleId,
              base: range.baseOid,
              head: range.headOid,
              origin,
            }),
          );
          association = (yield* ReviewOrigins.list({ identity }))[0]
            ?.association;
          if (association === undefined) {
            association = mintUlid();
            events.push({
              id: association,
              kind: "review.origin-recorded@1",
              idempotencyKey: `review.origin:${identity}`,
              actor,
              occurredAt,
              attribution: { cycleId, range },
              payload: { identity, origin },
            });
          }
        }
        const presentation =
          commandLine === undefined
            ? undefined
            : yield* blobs.put({
                bytes: new TextEncoder().encode(canonicalJson(commandLine)),
                mediaType: "application/json",
                retention: "durable",
              });
        events.push({
          id: requestId,
          kind: "review.requested@1",
          idempotencyKey: `review.requested:${requestId}`,
          causation: { correlationId: intent },
          ...(presentation === undefined
            ? {}
            : {
                refs: [
                  {
                    role: commandLineReviewRole,
                    ref: `blob:${presentation.blob.hash}`,
                  },
                ],
              }),
          actor,
          occurredAt,
          attribution: { cycleId, range },
          payload: {
            runKey,
            generation,
            pipeline: { version: PIPELINE_VERSION, config },
          },
        });
        const request: ReviewRequest = {
          range,
          config,
          runKey,
          generation,
          cycleId,
          openedCycle: cycle === undefined,
          actor,
          complete,
          events: events.map((event) => RecordEvent.parse(event)),
          dedupeKey: `${prefix}${generation}`,
          ...(association === undefined ? {} : { association }),
        };
        yield* Log.append(request.events);
        return request;
      });
    let result: ReviewRequest | { searchFor: PipelineConfig } =
      yield* sql.withTransaction(admit());
    while ("searchFor" in result) {
      const config = result.searchFor;
      const hybridSearch = yield* frozenHybridSearch(
        options,
        range,
        config,
        yield* settings,
      );
      result = yield* sql.withTransaction(admit({ ...config, hybridSearch }));
    }
    return result;
  });
