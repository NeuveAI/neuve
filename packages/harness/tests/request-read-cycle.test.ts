import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Deferred, Duration, Effect, Fiber, Option } from "effect";
import * as TestClock from "effect/testing/TestClock";
import {
  Conditions,
  Cycles,
  HumanCommands,
  Identity,
  JobQueue,
  Log,
  mintUlid,
  PublishedPackets,
  Queries,
  isReviewRun,
} from "@neuve/records-core";
import { defaultConfig, PIPELINE_VERSION, runKeyFor } from "../src/config.ts";
import { AccountStore } from "@neuve/runtime";
import { AccountStatus } from "@neuve/runtime/status";
import { endpointRef } from "@neuve/runtime/routing";
import { OPUS_ROUTE, compatibleRoute } from "../src/route.ts";
import {
  delayReview,
  reviewEndpoint,
  withReviewRouting,
} from "./fixtures/review-routing.ts";
import { publishSettled } from "../src/publish-sections.ts";
import {
  prepareReviewConfig,
  prepareReviewHandoff,
  previewReviewRoute,
  requestReview,
  resolveNamedRoute,
  type ReviewOptions,
  type ReviewRequest,
} from "../src/request.ts";
import { openRunLog } from "../src/run-log.ts";
import * as Settings from "../src/settings.ts";
import {
  keepLocalScope,
  readLocalScope,
  readScopeOpening,
  readScopeText,
} from "../src/scope.ts";
import { inputOf, threeBatches } from "./publish-sections-fixtures.ts";
import { reviewCycle } from "./fixtures/review-cycle.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

const fixture = () => {
  const repository = mkdtempSync(join(tmpdir(), "neuve-request-cycle-"));
  roots.push(repository);
  const repo = reviewCycle(repository);
  const { git, base, head, location } = repo;
  const request = (target = head, overrides: Partial<ReviewOptions> = {}) =>
    requestReview({
      repository,
      location,
      range: `${base}..${target}`,
      requester: { _tag: "Unresolved" },
      frozenConfig: defaultConfig(),
      ...overrides,
    });
  const read = (
    branch = "feature",
    revision = base,
    selectScope?: Parameters<typeof Cycles.openOrJoinCycle<never, never>>[2],
  ) =>
    Cycles.openOrJoinCycle(
      {
        baseOid: revision,
        baseRef: revision,
        branch: branch,
        branchTipOid: git("rev-parse", "refs/heads/" + branch),
      },
      Identity.UNRESOLVED_ACTOR,
      selectScope,
    );
  const readPlan = (text: string) => {
    writeFileSync(join(repository, "plan.md"), text);
    return repo.readFiles(["plan.md"]);
  };
  return { ...repo, read, readPlan, request };
};

const scopeJobs = Effect.gen(function* () {
  const queue = yield* JobQueue.JobQueue;
  const jobs = yield* queue.list({ states: ["waiting"], limit: 20 });
  return jobs.filter(
    (job) => job.kind === "scope.fetch" || job.kind === "scope.fetch@2",
  );
});

const reviewJobs = Effect.gen(function* () {
  const queue = yield* JobQueue.JobQueue;
  const jobs = yield* queue.list({ states: ["waiting"], limit: 20 });
  return jobs.filter((job) => isReviewRun(job.kind));
});

// Admission freezes the resolved Claude model. Preview must enforce that same destination.
test("an allowed alias cannot promise a review on a disallowed model", () =>
  withReviewRouting(async (config, save) => {
    const alias = { provider: "account:claude", modelId: "opus" };
    const resolved = { ...alias, modelId: OPUS_ROUTE.model };
    const local = endpointRef(reviewEndpoint);
    const status = AccountStatus.parse({
      name: "claude",
      kind: "claude-subscription",
      signIn: { state: "signed-in" },
      checkedAt: new Date().toISOString(),
      limits: [],
      models: [
        {
          id: alias.modelId,
          displayName: "Opus",
          resolvedModel: resolved.modelId,
          description: "",
          supportsEffort: true,
        },
      ],
    });
    const snapshots = spyOn(AccountStore, "readStatuses").mockReturnValue([
      status,
    ]);
    try {
      config.policy = {
        enabled: true,
        reviews: true,
        localOnly: false,
        allowedModels: [alias, local],
        automatic: [],
        rules: [
          {
            name: "Review",
            purpose: "review",
            prefer: [alias, local],
            fallback: "hold",
          },
        ],
      };
      save();
      const preview = previewReviewRoute(config);
      expect(preview.model).toEqual(local);
      expect(preview.excluded).toContainEqual({
        model: alias,
        reason: "Routing policy does not allow the model behind this alias.",
      });
      const request = () => Effect.runPromise(prepareReviewConfig({}));
      expect((await request()).route.provider).toBe("compatible");
      config.policy.allowedModels = [alias, resolved, local];
      save();
      expect(previewReviewRoute(config).model).toEqual(alias);
      expect((await request()).route.model).toBe(resolved.modelId);
    } finally {
      snapshots.mockRestore();
    }
  }));

test("pinned and Automatic Claude reviews freeze the same account limits through replay", () =>
  withReviewRouting(async (config, save) => {
    const repo = fixture();
    const alias = { provider: "account:claude", modelId: "opus" };
    config.policy = {
      ...config.policy,
      enabled: true,
      reviews: true,
      localOnly: false,
      automatic: [alias],
    };
    save();
    const pin = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const store = yield* AccountStore.make(repo.repository);
          return yield* resolveNamedRoute(
            "claude",
            store.directory,
            Option.none(),
          );
        }),
      ),
    );
    const status = AccountStatus.parse({
      name: "claude",
      kind: "claude-subscription",
      signIn: { state: "signed-in" },
      checkedAt: new Date().toISOString(),
      limits: [],
      models: [
        {
          id: alias.modelId,
          displayName: "Opus",
          resolvedModel: pin.model,
          description: "",
          supportsEffort: true,
          contextWindow: 200_000,
          maxOutputTokens: 16_384,
        },
      ],
    });
    const snapshots = spyOn(AccountStore, "readStatuses").mockReturnValue([
      status,
    ]);
    try {
      const automatic = await Effect.runPromise(prepareReviewConfig({}));
      const request = {
        requestId: mintUlid(),
        frozenConfig: undefined,
        route: pin,
      };
      const first = await repo.run(repo.request(repo.head, request));
      expect(first.config.decision?.source).toBe("pin");
      expect(first.config.route).toMatchObject({
        window: 200_000,
        maxOutputTokens: 16_384,
      });
      expect(first.config.budgets.contextCeiling).toBe(100_000);
      expect(first.config.route).toEqual(automatic.route);
      expect(first.config.precompute).toEqual(automatic.precompute);
      if (pin.provider !== "claude") throw new Error("Expected Claude Code");
      const smaller = {
        ...pin,
        window: 64_000,
        maxOutputTokens: 8192,
        effort: "high" as const,
      };
      expect(
        (await Effect.runPromise(prepareReviewConfig({ route: smaller })))
          .route,
      ).toEqual(smaller);
      snapshots.mockReturnValue([]);
      const again = await repo.run(repo.request(repo.head, request));
      expect(again.config).toEqual(first.config);
      expect(again.dedupeKey).toBe(first.dedupeKey);
      expect(await repo.run(reviewJobs)).toHaveLength(1);
      await expect(
        repo.run(repo.request(repo.head, { ...request, route: OPUS_ROUTE })),
      ).rejects.toThrow("identity");
      await expect(
        repo.run(repo.request(repo.head, { ...request, route: smaller })),
      ).rejects.toThrow("identity");
    } finally {
      snapshots.mockRestore();
    }
  }));

// Each caller owns its request event, even when the work belongs to one run.
test(
  "new callers join the first review before live limits can change its deployment",
  () =>
    withReviewRouting(async (config, save) => {
      const repo = fixture();
      const other = { ...reviewEndpoint, id: "other", revision: "revision-2" };
      config.endpoints.push(other);
      config.policy = {
        ...config.policy,
        enabled: true,
        reviews: true,
        automatic: [endpointRef(reviewEndpoint), endpointRef(other)],
      };
      save();
      const automatic = { frozenConfig: undefined };
      const first = await repo.run(repo.request(repo.head, automatic));
      expect(first.config.route).toEqual(compatibleRoute(reviewEndpoint));
      await delayReview(reviewEndpoint);
      expect(previewReviewRoute().model).toEqual(endpointRef(other));
      const human = { _tag: "Human", email: "reviewer@example.test" } as const;
      const second = await repo.run(
        repo.request(repo.head, { ...automatic, requester: human }),
      );
      expect(second.actor).not.toEqual(first.actor);
      expect(second.events.at(-1)?.id).not.toEqual(first.events.at(-1)?.id);
      expect(second.config).toEqual(first.config);
      expect(second.dedupeKey).toBe(first.dedupeKey);
      expect(await repo.run(reviewJobs)).toHaveLength(1);
      const changed = await repo.run(
        repo.request(repo.head, {
          ...automatic,
          deadline: Duration.minutes(30),
        }),
      );
      expect(changed.config.route).toEqual(compatibleRoute(other));
      expect(changed.dedupeKey).not.toBe(first.dedupeKey);
      const pinned = await repo.run(
        repo.request(repo.head, {
          ...automatic,
          route: compatibleRoute(other),
        }),
      );
      expect(pinned.config.decision?.source).toBe("pin");
      expect(pinned.dedupeKey).not.toBe(first.dedupeKey);
      await delayReview(other);
      expect(previewReviewRoute().source).toBe("hold");
      const statuses = spyOn(AccountStore, "readStatuses");
      try {
        const after = await repo.run(repo.request(repo.head, automatic));
        expect(after.dedupeKey).toBe(first.dedupeKey);
        expect(statuses).not.toHaveBeenCalled();
      } finally {
        statuses.mockRestore();
      }
      expect(await repo.run(reviewJobs)).toHaveLength(3);
      const head = repo.commit("new work");
      await expect(repo.run(repo.request(head, automatic))).rejects.toThrow(
        "on hold",
      );
      config.policy.automatic = [endpointRef(other)];
      save();
      await expect(
        repo.run(repo.request(repo.head, automatic)),
      ).rejects.toThrow("on hold");
    }),
  15000,
);

// A later preference change must not let Automatic join a review with different search settings.
test(
  "Automatic preserves Ace's search choice and refuses missing preparation without a second job",
  () =>
    withReviewRouting(async (config, save) => {
      const repo = fixture();
      config.policy = {
        ...config.policy,
        enabled: true,
        reviews: true,
        automatic: [endpointRef(reviewEndpoint)],
      };
      save();
      const settings = spyOn(Settings, "readSettings").mockReturnValue(
        Option.none(),
      );
      try {
        const off = await Effect.runPromise(prepareReviewHandoff());
        settings.mockReturnValue(
          Option.some({ version: 1, review: { hybridSearch: true } }),
        );
        const on = await Effect.runPromise(prepareReviewHandoff());
        const first = await repo.run(
          repo.request(repo.head, { frozenConfig: off }),
        );
        const explicit = await repo.run(
          repo.request(repo.head, {
            frozenConfig: undefined,
            hybridSearch: false,
          }),
        );
        expect(first.dedupeKey).toBe(explicit.dedupeKey);
        expect(first.config.hybridSearch).toBeUndefined();
        settings.mockReturnValue(Option.none());
        await expect(
          repo.run(repo.request(repo.head, { frozenConfig: on })),
        ).rejects.toThrow("check search.hybrid");
        expect(await repo.run(reviewJobs)).toHaveLength(1);
      } finally {
        settings.mockRestore();
      }
    }),
  15_000,
);

// The desk and Ace assign their own identities before the admission transaction.
test(
  "concurrent Ace and desk requests read capacity once and recover their own events",
  () =>
    withReviewRouting(async (config, save) => {
      const repo = fixture();
      const model = endpointRef(reviewEndpoint);
      config.policy = {
        ...config.policy,
        enabled: true,
        reviews: true,
        automatic: [model],
      };
      save();
      const statuses = spyOn(AccountStore, "readStatuses").mockReturnValue([]);
      try {
        const frozenConfig = await Effect.runPromise(prepareReviewHandoff());
        expect(frozenConfig).not.toHaveProperty("route");
        expect(statuses).not.toHaveBeenCalled();
        const ace = { requestId: mintUlid(), frozenConfig };
        const [first, second] = await repo.run(
          Effect.all(
            [
              repo.request(repo.head, ace),
              repo.request(repo.head, {
                frozenConfig: undefined,
                requester: { _tag: "Human", email: "reviewer@example.test" },
              }),
            ],
            { concurrency: 2 },
          ),
        );
        expect(first.dedupeKey).toBe(second.dedupeKey);
        expect(first.config).toEqual(second.config);
        expect(statuses).toHaveBeenCalledTimes(1);
        expect(await repo.run(reviewJobs)).toHaveLength(1);
        config.policy.automatic = [];
        save();
        const recovered = await repo.run(repo.request(repo.head, ace));
        expect(recovered.config).toEqual(first.config);
        await expect(
          repo.run(repo.request(repo.head, { frozenConfig })),
        ).rejects.toThrow("settings changed");
        const latest = await Effect.runPromise(prepareReviewHandoff());
        await expect(
          repo.run(repo.request(repo.head, { ...ace, frozenConfig: latest })),
        ).rejects.toThrow("identity");
        config.endpoints = [];
        save();
        await expect(repo.run(repo.request(repo.head, ace))).rejects.toThrow(
          "changed or was removed",
        );
        expect(await repo.run(reviewJobs)).toHaveLength(1);
        expect(statuses).toHaveBeenCalledTimes(1);
      } finally {
        statuses.mockRestore();
      }
    }),
  15000,
);

test(
  "a request saved before Automatic rejoins its original review and still checks access",
  () =>
    withReviewRouting(async (config, save) => {
      const repo = fixture();
      config.policy.localOnly = false;
      save();
      const request = { requestId: mintUlid(), frozenConfig: undefined };
      const first = await repo.run(repo.request(repo.head, request));
      expect(first.config.decision).toBeUndefined();
      expect(first.config.routingIntent).toBeUndefined();

      config.policy.enabled = true;
      config.policy.reviews = true;
      config.policy.automatic = [endpointRef(reviewEndpoint)];
      save();
      expect(previewReviewRoute().model).toEqual(endpointRef(reviewEndpoint));
      const replay = await repo.run(repo.request(repo.head, request));
      expect(replay.config).toEqual(first.config);
      expect(replay.dedupeKey).toBe(first.dedupeKey);
      expect(replay.events.map((event) => event.id)).toEqual([
        request.requestId,
      ]);
      await expect(
        repo.run(
          repo.request(repo.head, {
            ...request,
            route: compatibleRoute(reviewEndpoint),
          }),
        ),
      ).rejects.toThrow("identity was reused");

      config.policy.localOnly = true;
      save();
      await expect(repo.run(repo.request(repo.head, request))).rejects.toThrow(
        "local",
      );
      expect(await repo.run(reviewJobs)).toHaveLength(1);
    }),
  15_000,
);

// An earlier route survives changed policy preferences. A revoked destination cannot resume.
test(
  "Automatic freezes one deployment per request and keeps original work through replay",
  () =>
    withReviewRouting(async (config, save) => {
      const repo = fixture();
      const other = { ...reviewEndpoint, id: "other", revision: "revision-2" };
      config.endpoints.push(other);
      config.policy = {
        ...config.policy,
        enabled: true,
        reviews: true,
        automatic: [endpointRef(reviewEndpoint)],
      };
      save();
      const requestId = mintUlid();
      const automatic = { requestId, frozenConfig: undefined };
      const [first, concurrent] = await repo.run(
        Effect.all(
          [
            repo.request(repo.head, automatic),
            repo.request(repo.head, automatic),
          ],
          { concurrency: 2 },
        ),
      );
      expect(concurrent.dedupeKey).toBe(first.dedupeKey);
      expect(concurrent.config).toEqual(first.config);
      expect(first.config.route).toEqual(compatibleRoute(reviewEndpoint));
      expect(first.config.decision?.source).toBe("automatic");
      const pin = await repo.run(
        repo.request(repo.head, {
          frozenConfig: undefined,
          route: compatibleRoute(reviewEndpoint),
        }),
      );
      expect(pin.config.decision?.source).toBe("pin");
      expect(pin.dedupeKey).toBe(first.dedupeKey);
      config.policy.automatic = [endpointRef(other)];
      save();
      const replay = await repo.run(repo.request(repo.head, automatic));
      expect(replay.config).toEqual(first.config);
      expect(replay.dedupeKey).toBe(first.dedupeKey);
      expect(await repo.run(reviewJobs)).toHaveLength(1);
      await expect(
        repo.run(
          repo.request(repo.head, {
            frozenConfig: defaultConfig(undefined, OPUS_ROUTE),
          }),
        ),
      ).rejects.toThrow("local");
      config.endpoints = [other];
      save();
      await expect(
        repo.run(repo.request(repo.head, automatic)),
      ).rejects.toThrow("changed or was removed");
      expect(await repo.run(reviewJobs)).toHaveLength(1);
    }),
  15_000,
);

test.each(["feature", "other", "detached", "worktree"])(
  "joins the only branch ending at the head from the %s checkout",
  async (checkout) => {
    const repo = fixture();
    const read = await repo.run(repo.read());
    if (checkout === "other") repo.git("switch", "-c", "other", repo.base);
    if (checkout === "detached") repo.git("switch", "--detach", repo.head);
    let branchCheckout = repo.repository;
    if (checkout === "worktree") {
      branchCheckout = join(repo.repository, "review-worktree");
      repo.git("worktree", "add", "-b", "other", branchCheckout, repo.base);
    }
    const review = await repo.run(repo.request(repo.head, { branchCheckout }));
    expect(review.cycleId).toBe(read.cycleId);
    expect(review.openedCycle).toBe(false);
  },
);

test.each(["detached", "other"])(
  "names both branches at the review head from the %s checkout",
  async (checkout) => {
    const repo = fixture();
    repo.git("branch", "followup", repo.head);
    if (checkout === "detached") repo.git("switch", "--detach", repo.head);
    else repo.git("switch", "-c", "other", repo.base);
    await expect(repo.run(repo.request())).rejects.toThrow(
      '"feature" and "followup" end at this review\'s head, so pass --branch <name> with the branch to review.',
    );
  },
);

test("joins the bound range cycle from a detached checkout at a shared tip", async () => {
  const repo = fixture();
  const first = await repo.run(repo.request());
  repo.git("branch", "followup", repo.head);
  repo.git("switch", "--detach", repo.head);
  const review = await repo.run(repo.request());
  expect(review.cycleId).toBe(first.cycleId);
  expect(review.openedCycle).toBe(false);
});

test.each(["feature", "followup"])(
  "accepts --branch %s when both branches end at the review head",
  async (branch) => {
    const repo = fixture();
    repo.git("branch", "followup", repo.head);
    if (branch === "feature") repo.git("switch", "followup");
    const wrongBranch = () =>
      repo.run(repo.request(repo.head, { branch: "other" }));
    const refusal =
      '--branch names no branch that ends at this review\'s head, so pass --branch with "feature" or "followup".';
    await expect(wrongBranch()).rejects.toThrow(refusal);
    const read = await repo.run(repo.read(branch));
    const review = await repo.run(repo.request(repo.head, { branch }));
    expect(review.cycleId).toBe(read.cycleId);
    expect(review.openedCycle).toBe(false);
    await expect(wrongBranch()).rejects.toThrow(refusal);
  },
);

test("refuses a named branch that contains the head when another branch ends there", async () => {
  const repo = fixture();
  repo.git("switch", "-c", "other");
  repo.commit("later tip");
  const read = await repo.run(repo.read());
  const wrongBranch = () =>
    repo.run(repo.request(repo.head, { branch: "other" }));
  const refusal =
    '--branch names no branch that ends at this review\'s head, so pass --branch with "feature" or leave it out.';
  await expect(wrongBranch()).rejects.toThrow(refusal);
  const review = await repo.run(repo.request());
  expect(review.cycleId).toBe(read.cycleId);
  await expect(wrongBranch()).rejects.toThrow(refusal);
});

test.each([undefined, "feature", "missing"])(
  "reviews a head inside a branch's history with branch %s",
  async (branch) => {
    const repo = fixture();
    repo.commit("later tip");
    if (branch === "missing") {
      await expect(
        repo.run(repo.request(repo.head, { branch })),
      ).rejects.toThrow(
        "--branch names no local branch that holds this review's head. Pass --branch <name> with a local branch that does.",
      );
      return;
    }
    const read = await repo.run(repo.read());
    const review = await repo.run(repo.request(repo.head, { branch }));
    if (branch === "feature") {
      expect(review.cycleId).toBe(read.cycleId);
      expect(review.openedCycle).toBe(false);
    } else {
      expect(review.cycleId).not.toBe(read.cycleId);
      expect(review.openedCycle).toBe(true);
    }
  },
);

test("takes the plan for each branch in a stack from the upper checkout", async () => {
  const repo = fixture();
  repo.git("switch", "-c", "followup");
  const tip = repo.commit("upper tip");
  writeFileSync(join(repo.repository, "lower.md"), "Plan A");
  writeFileSync(join(repo.repository, "upper.md"), "Plan B");
  const { lower, upper, feature, followup } = await repo.run(
    Effect.gen(function* () {
      const planB = yield* readLocalScope(repo.repository, repo.head, [
        "upper.md",
      ]);
      const followup = yield* repo.read("followup", repo.head, (cycleId) =>
        keepLocalScope({ location: repo.location, cycleId }, planB, () => {}),
      );
      const planA = yield* readLocalScope(repo.repository, repo.base, [
        "lower.md",
      ]);
      const feature = yield* repo.read("feature", repo.base, (cycleId) =>
        keepLocalScope({ location: repo.location, cycleId }, planA, () => {}),
      );
      const lower = yield* repo.request();
      const upper = yield* repo.request(tip, {
        range: `${repo.head}..${tip}`,
      });
      return { lower, upper, feature, followup };
    }),
  );
  expect(lower.cycleId).toBe(feature.cycleId);
  expect(upper.cycleId).toBe(followup.cycleId);
  expect(readScopeText(repo.location, lower.cycleId, "S1").text).toBe("Plan A");
  expect(readScopeText(repo.location, upper.cycleId, "S1").text).toBe("Plan B");
});

test.each(["same", "reordered", "different"] as const)(
  "requests the same range from two worktrees with the %s pinned plan",
  async (plans) => {
    const repo = fixture();
    const other = join(repo.repository, "other-checkout");
    repo.git("worktree", "add", "-b", "followup", other, repo.head);
    const otherPlan = plans === "reordered" ? "plan.md" : "other-plan.md";
    writeFileSync(join(repo.repository, "plan.md"), "Plan A");
    writeFileSync(join(repo.repository, "details.md"), "Details");
    writeFileSync(join(other, "details.md"), "Details");
    writeFileSync(
      join(other, otherPlan),
      plans === "different" ? "Plan B" : "Plan A",
    );
    const requestId = mintUlid();
    const { feature, followup, first, second, retry, jobs } = await repo.run(
      Effect.gen(function* () {
        const firstPlan = yield* readLocalScope(repo.repository, repo.base, [
          "plan.md",
          "details.md",
        ]);
        const feature = yield* repo.read("feature", repo.base, (cycleId) =>
          keepLocalScope(
            { location: repo.location, cycleId },
            firstPlan,
            () => {},
          ),
        );
        const secondPlan = yield* readLocalScope(
          other,
          repo.base,
          plans === "reordered"
            ? ["details.md", otherPlan]
            : [otherPlan, "details.md"],
        );
        const followup = yield* repo.read("followup", repo.base, (cycleId) =>
          keepLocalScope(
            { location: repo.location, cycleId },
            secondPlan,
            () => {},
          ),
        );
        writeFileSync(join(repo.repository, "plan.md"), "Live edit");
        const first = yield* repo.request(repo.head, { requestId });
        const second = yield* repo.request(repo.head, {
          repository: other,
        });
        const retry = yield* repo.request(repo.head, {
          branch: "feature",
          repository: other,
          requestId,
        });
        return {
          feature,
          followup,
          first,
          second,
          retry,
          jobs: yield* reviewJobs,
        };
      }),
    );
    expect(first.cycleId).toBe(feature.cycleId);
    expect(first.runKey).not.toBe(runKeyFor(first.range, defaultConfig()));
    expect(readScopeText(repo.location, first.cycleId, "S1").text).toBe(
      "Plan A",
    );
    expect(retry.cycleId).toBe(first.cycleId);
    expect(retry.dedupeKey).toBe(first.dedupeKey);
    expect(retry.events.map(({ id }) => id)).toEqual([requestId]);
    if (plans !== "different") {
      expect(second.cycleId).toBe(first.cycleId);
      expect(second.runKey).toBe(first.runKey);
      expect(second.dedupeKey).toBe(first.dedupeKey);
      expect(jobs.map((job) => job.dedupeKey)).toEqual([first.dedupeKey]);
    } else {
      expect(second.cycleId).toBe(followup.cycleId);
      expect(second.runKey).not.toBe(first.runKey);
      expect(readScopeText(repo.location, second.cycleId, "S1").text).toBe(
        "Plan B",
      );
      expect(jobs.map((job) => job.dedupeKey).sort()).toEqual(
        [first.dedupeKey, second.dedupeKey].sort(),
      );
    }
  },
);

// The same bytes have a Git blob ID at the base and a working-file digest after a move.
test("moving a tracked plan without changing the range or the request shares one review", () => {
  const repo = fixture();
  writeFileSync(
    join(repo.repository, "plan.md"),
    "## Done when\n- Print the name.",
  );
  repo.git("add", "plan.md");
  const base = repo.commit("add plan");
  const head = repo.commit("greet caller");
  const review = (file: string) =>
    repo
      .readFiles([file], { baseOid: base })
      .pipe(Effect.andThen(repo.request(head, { range: base + ".." + head })));
  return repo.run(
    Effect.gen(function* () {
      const original = yield* review("plan.md");
      repo.git("mv", "plan.md", "moved.md");
      const moved = yield* review("moved.md");
      expect(moved.dedupeKey).toBe(original.dedupeKey);
      expect(yield* reviewJobs).toHaveLength(1);
    }),
  );
});

// Proof explicitly naming one branch's condition cannot satisfy another branch's ID.
test("the same checklist with distinct proof targets keeps each review on its own cycle", () => {
  const repo = fixture();
  repo.git("branch", "followup");
  return repo.run(
    Effect.gen(function* () {
      writeFileSync(
        join(repo.repository, "plan.md"),
        "## Done when\n- Print the name.",
      );
      for (const branch of ["feature", "followup"]) {
        const read = yield* repo.readFiles(["plan.md"], { branch });
        const review = yield* repo.request(repo.head, { branch });
        expect(review.cycleId).toBe(read.cycleId);
      }
      // With neither branch checked out, registration order cannot choose whose proof to use.
      repo.git("switch", "--detach", repo.head);
      expect(yield* Effect.result(repo.request())).toMatchObject({
        failure: { message: expect.stringContaining("pass --branch") },
      });
      expect(yield* reviewJobs).toHaveLength(2);
      // Once both tips advance, the same commit no longer identifies either branch.
      const later = repo.commit("advance both tips");
      for (const branch of ["feature", "followup"])
        repo.git("branch", "-f", branch, later);
      repo.git("switch", "--detach", repo.head);
      const unnamed = yield* repo.request();
      expect(unnamed.openedCycle).toBe(true);
      expect((yield* repo.request()).dedupeKey).toBe(unnamed.dedupeKey);
      expect(yield* reviewJobs).toHaveLength(3);
    }),
  );
});

// Frame selects by position. Reversing the recorded list changes which proof belongs to position one.
test("a review follows the recorded order of conditions across files", () => {
  const repo = fixture();
  writeFileSync(
    join(repo.repository, "a.md"),
    "## Done when\n- Print the name.",
  );
  writeFileSync(
    join(repo.repository, "b.md"),
    "## Done when\n- Reject blank names.",
  );
  return repo.run(
    Effect.gen(function* () {
      yield* repo.readFiles(["a.md", "b.md"]);
      const first = yield* repo.request();
      const next = yield* repo.readFiles(["b.md", "a.md"]);
      const review = yield* repo.request();
      expect(review.cycleId).toBe(next.cycleId);
      expect(review.dedupeKey).not.toBe(first.dedupeKey);
      expect((yield* repo.request()).dedupeKey).toBe(review.dedupeKey);
    }),
  );
});

const infer = (cycleId: string, text: string) =>
  Conditions.recordFirstReview({
    cycleId,
    actor: Identity.UNRESOLVED_ACTOR,
    conditions: [{ text, source: "commit-text", sourceRef: null }],
  });

// Workers can finish an earlier request after the next one has already joined the queue.
test("a queued review keeps its original scope when the previous review finishes", () => {
  const repo = fixture();
  return repo.run(
    Effect.gen(function* () {
      const first = yield* repo.request();
      const original = yield* infer(first.cycleId, "Print the name.");
      const earlier = yield* repo.request(repo.commit("change greeting"));
      const head = repo.commit("add punctuation");
      const queued = yield* repo.request(head);
      const changed = yield* infer(earlier.cycleId, "Print the full name.");
      expect(
        (yield* Conditions.inForceOnBranch("feature"))?.conditions,
      ).toEqual(changed.conditions);
      expect((yield* Conditions.inForce(queued.cycleId)).conditions).toEqual(
        original.conditions,
      );
      yield* infer(queued.cycleId, "End the greeting with a period.");
      expect((yield* repo.request(head)).dedupeKey).toBe(queued.dedupeKey);
      expect(yield* reviewJobs).toHaveLength(3);
    }),
  );
});

// Earlier inferences can already have named proof. This review's own answer is an output.
test("inherited proof targets stay separate when two branches reach the same range", () => {
  const repo = fixture();
  return repo.run(
    Effect.gen(function* () {
      const prior = repo.commit("initial change");
      const tip = repo.commit("follow-up");
      repo.git("branch", "followup");
      for (const [branch, base] of [
        ["feature", repo.base],
        ["followup", repo.head],
      ] as const) {
        const request = yield* repo.request(prior, {
          branch,
          range: base + ".." + prior,
        });
        yield* infer(request.cycleId, "Print the name.");
      }
      const first = yield* repo.request(tip, { branch: "feature" });
      const second = yield* repo.request(tip, { branch: "followup" });
      expect(second.dedupeKey).not.toBe(first.dedupeKey);
      yield* infer(first.cycleId, "Print the full name.");
      yield* repo.read();
      expect((yield* repo.request(tip, { branch: "feature" })).dedupeKey).toBe(
        first.dedupeKey,
      );
      expect(yield* reviewJobs).toHaveLength(4);
    }),
  );
});

// Records still has the checklist when it cannot keep the full document.
test("a failed copy never substitutes an earlier checklist at the same path", () => {
  const repo = fixture();
  return repo.run(
    Effect.gen(function* () {
      const folder = join(repo.location.directory, "scope");
      writeFileSync(folder, "Blocks the folder");
      const changed = "## Acceptance for hosted callers\n- Print the name.";
      yield* repo.readPlan(
        "## Acceptance for local callers\n- Print the name.",
      );
      const first = yield* repo.request();
      const next = yield* repo.readPlan(changed);
      const second = yield* repo.request();
      expect(second.cycleId).toBe(next.cycleId);
      expect(second.dedupeKey).not.toBe(first.dedupeKey);
      rmSync(folder);
      yield* repo.readPlan(changed);
      expect((yield* repo.request()).dedupeKey).not.toBe(second.dedupeKey);
    }),
  );
});

// The same assignment can qualify two different lists over the same commits.
test("keeps the assigned list and exclusions when the next read names nothing", () => {
  const repo = fixture();
  return repo.run(
    Effect.gen(function* () {
      const assigned = "Check the command.\n## Out of scope\n- Web service.";
      const assign = (item: string) =>
        Effect.gen(function* () {
          yield* repo.readPlan("## Done when\n- " + item);
          yield* repo.request();
          const read = yield* repo.readPlan(assigned);
          const review = yield* repo.request();
          expect(review.cycleId).toBe(read.cycleId);
          return review;
        });
      const first = yield* assign("Print the name.");
      const second = yield* assign("Reject blank names.");
      expect(second.dedupeKey).not.toBe(first.dedupeKey);
      yield* repo.read();
      const carried = yield* repo.request();
      expect(carried.cycleId).toBe(second.cycleId);
      expect(carried.dedupeKey).toBe(second.dedupeKey);
      expect(yield* Conditions.inForce(carried.cycleId)).toMatchObject({
        conditions: [{ text: "Reject blank names." }],
        outOfScope: [{ text: "Web service." }],
      });
      expect(yield* reviewJobs).toHaveLength(4);
      const tip = repo.commit("follow-up");
      const direct = yield* repo.request(tip);
      expect(direct.config.localPlan).toBe(second.config.localPlan);
      expect((yield* repo.request(tip)).dedupeKey).toBe(direct.dedupeKey);
    }),
  );
});

// A later read can state a checklist without adding a file to the opening selection.
test("a later checklist changes a review even with no new pinned file", () => {
  const repo = fixture();
  return repo.run(
    Effect.gen(function* () {
      const first = yield* repo.request();
      yield* infer(first.cycleId, "Print the name.");
      const next = yield* repo.read();
      expect((yield* repo.request()).dedupeKey).toBe(first.dedupeKey);
      const list = "## Done when\n- Print the name.";
      const late = yield* repo.readPlan(list);
      expect(late.cycleId).toBe(next.cycleId);
      const second = yield* repo.request();
      expect(second.cycleId).toBe(late.cycleId);
      expect(second.dedupeKey).not.toBe(first.dedupeKey);
      yield* repo.read();
      expect((yield* repo.request()).dedupeKey).toBe(second.dedupeKey);
      yield* repo.readPlan(list + "\n- Reject blank names.");
      const third = yield* repo.request();
      expect(third.dedupeKey).not.toBe(second.dedupeKey);
      expect(yield* reviewJobs).toHaveLength(3);
    }),
  );
});

// A read on another branch without a plan cannot borrow this branch's requirements.
test("an empty read joins only the review without a stated scope", () => {
  const repo = fixture();
  return repo.run(
    Effect.gen(function* () {
      yield* repo.readPlan("## Done when\n- Print the name.");
      const first = yield* repo.request();
      repo.git("switch", "-c", "followup");
      const read = yield* repo.read("followup");
      const second = yield* repo.request();
      expect(second.cycleId).toBe(read.cycleId);
      expect(second.dedupeKey).not.toBe(first.dedupeKey);
      yield* repo.read("followup");
      expect((yield* repo.request()).dedupeKey).toBe(second.dedupeKey);
    }),
  );
});

test("reuses the key and queued job of a review written before plans joined the key", async () => {
  const repo = fixture();
  writeFileSync(join(repo.repository, "plan.md"), "Plan A");
  const range = { baseRef: repo.base, baseOid: repo.base, headOid: repo.head };
  const config = defaultConfig();
  const runKey = runKeyFor(range, config);
  const { read, oldJobs, review, jobs } = await repo.run(
    Effect.gen(function* () {
      const plan = yield* readLocalScope(repo.repository, repo.base, [
        "plan.md",
      ]);
      const read = yield* repo.read("feature", repo.base, (cycleId) =>
        keepLocalScope({ location: repo.location, cycleId }, plan, () => {}),
      );
      const attribution = { cycleId: read.cycleId, range };
      const occurredAt = new Date().toISOString();
      const requestId = mintUlid();
      yield* Log.append([
        {
          id: mintUlid(),
          kind: "cycle.opened@1",
          idempotencyKey: `cycle:${read.cycleId}`,
          actor: Identity.UNRESOLVED_ACTOR,
          occurredAt,
          attribution,
          payload: {},
        },
        {
          id: requestId,
          kind: "review.requested@1",
          idempotencyKey: `review.requested:${requestId}`,
          actor: Identity.UNRESOLVED_ACTOR,
          occurredAt,
          attribution,
          payload: {
            runKey,
            generation: 0,
            pipeline: { version: PIPELINE_VERSION, config },
          },
        },
      ]);
      const oldJobs = yield* reviewJobs;
      const review = yield* repo.request();
      return { read, oldJobs, review, jobs: yield* reviewJobs };
    }),
  );
  expect(review.cycleId).toBe(read.cycleId);
  expect(review.runKey).toBe(runKey);
  expect(jobs).toMatchObject([{ dedupeKey: review.dedupeKey }]);
  expect(jobs.map((job) => job.seq)).toEqual(oldJobs.map((job) => job.seq));
});

test("opens and reuses a range cycle without recording an unknown branch", async () => {
  const repo = fixture();
  repo.git("switch", "--detach", repo.head);
  repo.git("branch", "-D", "feature");
  const { first, second, openings, jobs } = await repo.run(
    Effect.gen(function* () {
      const first = yield* repo.request();
      const second = yield* repo.request();
      return {
        first,
        second,
        openings: yield* Log.history({ cycleId: first.cycleId }),
        jobs: yield* scopeJobs,
      };
    }),
  );
  expect(first.openedCycle).toBe(true);
  expect(openings.map(({ event }) => event.kind)).toEqual([
    "cycle.opened@1",
    "cycle.conditions-recorded@1",
    "review.requested@1",
    "review.requested@1",
  ]);
  expect(second.cycleId).toBe(first.cycleId);
  expect(second.openedCycle).toBe(false);
  expect(jobs).toEqual([
    expect.objectContaining({
      kind: "scope.fetch",
      dedupeKey: `scope.fetch:${first.cycleId}`,
    }),
  ]);
});

test("a review-opened branch cycle queues one range scope fetch and the next read opens its own cycle", async () => {
  const repo = fixture();
  const tip = repo.commit("later tip");
  const { review, events, jobs, scope, taken, nextRead } = await repo.run(
    Effect.gen(function* () {
      const review = yield* repo.request(repo.head, { branch: "feature" });
      const events = yield* Log.history({ cycleId: review.cycleId });
      const jobs = yield* scopeJobs;
      const scope = yield* readScopeOpening(review.cycleId);
      const taken = yield* Cycles.branchReadCycle("feature");
      const nextRead = yield* repo.read();
      return { review, events, jobs, scope, taken, nextRead };
    }),
  );
  expect(events.map(({ event }) => event.kind)).toEqual([
    "cycle.opened@1",
    "cycle.opened@2",
    "cycle.conditions-recorded@1",
    "review.requested@1",
  ]);
  expect(events[1]?.event).toMatchObject({
    attribution: { cycleId: review.cycleId },
    payload: {
      baseRef: repo.base,
      baseOid: repo.base,
      branch: "feature",
      branchTipOid: tip,
    },
  });
  expect(jobs).toEqual([
    expect.objectContaining({
      kind: "scope.fetch",
      dedupeKey: `scope.fetch:${review.cycleId}`,
      eventId: events[0]?.event.id,
    }),
  ]);
  expect(scope).toBeUndefined();
  expect(taken).toEqual({ cycleId: review.cycleId, open: false });
  expect(nextRead.opened).toBe(true);
  expect(nextRead.cycleId).not.toBe(review.cycleId);
});

test("reviews without a prior read carry a person's approval after a branch rebase", async () => {
  const repo = fixture();
  const { a } = threeBatches();
  const publish = (review: ReviewRequest) =>
    Effect.gen(function* () {
      const runId = mintUlid();
      yield* publishSettled(
        {
          repository: repo.repository,
          runId,
          runKey: review.runKey,
          range: review.range,
          cycleId: review.cycleId,
          config: review.config,
          log: openRunLog(repo.location, runId),
          startedAt: Date.now(),
        },
        inputOf([a], {
          ending: true,
          totals: { batches: 1, sections: a.sections.length },
        }),
      );
      const packet = yield* PublishedPackets.readStanding(review.cycleId);
      const unit =
        packet?.kind === "packet.published@2"
          ? packet.batches[0]?.units.find(
              ({ judgement }) => judgement.lane === "human-required",
            )
          : undefined;
      if (unit === undefined) throw new Error("Missing human-required unit");
      return unit;
    });
  const request = (range: string) =>
    repo.run(repo.request(repo.head, { range }));

  repo.git("branch", "lower", repo.base);
  const first = await request("lower..feature");
  const before = await repo.run(publish(first));
  expect(before.judgement.closed).toBe(false);
  const decision = await repo.run(
    HumanCommands.recordDisposition({
      person: { email: "reviewer@example.test" },
      unitId: before.unitId,
      verdict: "approve",
    }),
  );

  repo.git("switch", "-c", "main", "lower");
  writeFileSync(join(repo.repository, "unrelated.txt"), "A change on main\n");
  repo.git("add", "unrelated.txt");
  repo.git("commit", "-qm", "Advance main");
  repo.git("rebase", "main", "feature");
  const second = await request("main..feature");
  expect(second.openedCycle).toBe(true);
  expect(second.cycleId).not.toBe(first.cycleId);
  const rebased = await repo.run(publish(second));
  expect(rebased.judgement.closed).toBe(true);
  expect(rebased.carriedDecisions).toMatchObject([
    {
      kind: "disposition.carried@1",
      payload: {
        verdict: "approve",
        from: { cycle: first.cycleId, judgement: decision.dispositionId },
      },
    },
  ]);
});

test.each([false, true])(
  "selects a cycle at the implementer's tip with reviewer read %s",
  async (reviewerRead) => {
    const repo = fixture();
    const implementer = await repo.run(repo.read());
    repo.git("switch", "-c", "reviewer");
    if (reviewerRead) {
      const reviewer = await repo.run(repo.read("reviewer"));
      const review = await repo.run(repo.request());
      expect(review.cycleId).toBe(reviewer.cycleId);
      expect(review.openedCycle).toBe(false);
      return;
    }
    await expect(repo.run(repo.request())).rejects.toThrow(
      '"feature" and "reviewer" end at this review\'s head, so pass --branch <name> with the branch to review.',
    );
    const review = await repo.run(
      repo.request(repo.head, { branch: "feature" }),
    );
    expect(review.cycleId).toBe(implementer.cycleId);
    expect(review.openedCycle).toBe(false);
  },
);

test("opens a cycle from the checkout when neither branch at the shared tip has a cycle", async () => {
  const repo = fixture();
  repo.git("branch", "channel/chat-1", repo.head);
  const review = await repo.run(repo.request());
  expect(review.openedCycle).toBe(true);
  expect(review.events[0]).toMatchObject({
    kind: "cycle.opened@1",
    attribution: {
      cycleId: review.cycleId,
      range: { baseOid: repo.base, headOid: repo.head },
    },
  });
});

test("joins the checkout's cycle when a work lane at the same tip has no open cycle", async () => {
  const repo = fixture();
  const read = await repo.run(repo.read());
  repo.git("branch", "channel/chat-1", repo.head);
  const review = await repo.run(repo.request());
  expect(review.cycleId).toBe(read.cycleId);
  expect(review.openedCycle).toBe(false);
});

test("joins the checkout's cycle when another branch at the same tip has a newer open read cycle", async () => {
  const repo = fixture();
  const checkout = await repo.run(repo.read());
  repo.git("branch", "followup", repo.head);
  const other = await repo.run(repo.read("followup"));
  expect(other.cycleId).not.toBe(checkout.cycleId);
  const review = await repo.run(repo.request());
  expect(review.cycleId).toBe(checkout.cycleId);
  expect(review.openedCycle).toBe(false);
});

const withBranchRead = async <A>(
  repo: ReturnType<typeof fixture>,
  branchRead: string,
  run: () => Promise<A>,
) => {
  const git = Bun.which("git");
  if (git === null) throw new Error("Git is required for the fixture");
  const bin = join(repo.repository, "git-fixture");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "git"),
    `#!${process.execPath}
import { Database } from "bun:sqlite";
const args = process.argv.slice(2);
if (args.includes("for-each-ref")) {
  ${branchRead}
}
const result = Bun.spawnSync([${JSON.stringify(git)}, ...args], {
  stdout: "inherit", stderr: "inherit",
});
process.exit(result.exitCode);
`,
    { mode: 0o755 },
  );
  const path = process.env.PATH ?? "";
  try {
    process.env.PATH = `${bin}:${path}`;
    return await run();
  } finally {
    process.env.PATH = path;
  }
};

// A branch lookup must leave the Records writer free for another process.
test("joins a read cycle while Git can acquire the store's write lock", async () => {
  const repo = fixture();
  const read = await repo.run(repo.read());
  const review = await withBranchRead(
    repo,
    `using db = new Database(${JSON.stringify(repo.location.database)});
     db.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE; ROLLBACK");`,
    () => repo.run(repo.request()),
  );
  expect(review.cycleId).toBe(read.cycleId);
  expect(review.openedCycle).toBe(false);
});

// An unreadable branch list can silently open a duplicate review cycle.
test("refuses to open a review cycle when Git cannot list local branches", async () => {
  const repo = fixture();
  await repo.run(repo.read());
  const { request, openings } = await withBranchRead(
    repo,
    'console.error("fixture branch read failed"); process.exit(2);',
    () =>
      repo.run(
        Effect.gen(function* () {
          const request = yield* Effect.result(repo.request());
          const openings = yield* Log.history({ kind: "cycle.opened@1" });
          return { request, openings };
        }),
      ),
  );
  expect(request).toMatchObject({
    _tag: "Failure",
    failure: {
      message:
        "Git could not list the local branches: fixture branch read failed",
      cause: { _tag: "GitFailed", exitCode: 2 },
    },
  });
  expect(openings).toEqual([]);
});

// A second review could revive older scope written by a build that opened cycles per revision.
test("never takes an older read cycle after the newest one is taken", async () => {
  const repo = fixture();
  const { older, newest, first, second } = await repo.run(
    Effect.gen(function* () {
      const older = yield* repo.read();
      const newest = mintUlid();
      yield* Log.append([
        {
          id: mintUlid(),
          kind: "cycle.opened@2",
          idempotencyKey: `cycle.read:${newest}`,
          actor: Identity.UNRESOLVED_ACTOR,
          occurredAt: new Date().toISOString(),
          attribution: { cycleId: newest },
          payload: {
            baseRef: repo.head,
            baseOid: repo.head,
            branch: "feature",
            branchTipOid: repo.head,
          },
        },
      ]);
      const first = yield* repo.request();
      const second = yield* repo.request(repo.commit("later tip"));
      return { older, newest, first, second };
    }),
  );
  expect(first.cycleId).toBe(newest);
  expect(second.openedCycle).toBe(true);
  expect(second.cycleId).not.toBe(older.cycleId);
});

// A request that has yet to publish can silently absorb the next round's scope.
test("the next read starts a cycle that a review of the newer head joins", async () => {
  const repo = fixture();
  const { read, first, nextRead, second, tip } = await repo.run(
    Effect.gen(function* () {
      const read = yield* repo.read();
      const first = yield* repo.request();
      const tip = repo.commit("later tip");
      const nextRead = yield* repo.read();
      const second = yield* repo.request(tip);
      return { read, first, nextRead, second, tip };
    }),
  );
  expect(first.cycleId).toBe(read.cycleId);
  expect(nextRead.opened).toBe(true);
  expect(nextRead.cycleId).not.toBe(read.cycleId);
  expect(second.cycleId).toBe(nextRead.cycleId);
  expect(second.openedCycle).toBe(false);
  expect(second.events[0]).toMatchObject({
    kind: "cycle.opened@1",
    attribution: { range: { headOid: tip } },
  });
});

// Counting from the opening can discard active scope, and waiting past seven days can reuse swept scope.
test("a recorded query resets the seven-day idle window", async () => {
  const repo = fixture();
  const { first, inside, expired, jobs } = await repo.run(
    Effect.gen(function* () {
      const now = Date.UTC(2026, 10, 1);
      const day = Duration.toMillis(Duration.days(1));
      yield* TestClock.setTime(now);
      const first = yield* repo.read();
      yield* TestClock.setTime(now + day);
      yield* Queries.record({
        actor: Identity.UNRESOLVED_ACTOR,
        attribution: { cycleId: first.cycleId },
        question: "What is the scope?",
        payload: {
          revision: repo.base,
          maxResults: 1,
          maxContextBytes: 1_000,
          cache: "reuse",
          profile: "full",
          relationshipPlanSize: 0,
          outcome: "completed",
          candidatesReturned: 0,
          relationships: 0,
          resultBytes: 0,
          resultsDroppedByBudget: 0,
          snippetsTruncatedByBudget: 0,
          startedAt: new Date(now + day).toISOString(),
          elapsedMs: 0,
        },
      });
      yield* TestClock.setTime(now + 8 * day - 1);
      const inside = yield* repo.read();
      yield* TestClock.setTime(now + 8 * day);
      const expired = yield* repo.read();
      return { first, inside, expired, jobs: yield* scopeJobs };
    }).pipe(Effect.provide(TestClock.layer())),
  );
  expect(inside).toEqual({ cycleId: first.cycleId, opened: false });
  expect(expired.opened).toBe(true);
  expect(expired.cycleId).not.toBe(first.cycleId);
  expect(jobs.map((job) => job.dedupeKey)).toEqual([
    `scope.fetch:${first.cycleId}`,
    `scope.fetch:${expired.cycleId}`,
  ]);
});

// Racing first reads at different revisions can silently split a branch's scope.
test("racing first reads at different revisions share one cycle", async () => {
  const repo = fixture();
  const { first, second, openings, jobs } = await repo.run(
    Effect.gen(function* () {
      const selecting = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const first = yield* Effect.forkChild(
        repo.read("feature", repo.base, () =>
          Deferred.succeed(selecting, undefined).pipe(
            Effect.andThen(Deferred.await(resume)),
            Effect.as(undefined),
          ),
        ),
      );
      yield* Deferred.await(selecting);
      const second = yield* repo.read("feature", repo.head);
      yield* Deferred.succeed(resume, undefined);
      return {
        first: yield* Fiber.join(first),
        second,
        openings: yield* Log.history({ kind: "cycle.opened@2" }),
        jobs: yield* scopeJobs,
      };
    }),
  );
  expect(second.opened).toBe(true);
  expect(first).toEqual({ cycleId: second.cycleId, opened: false });
  expect(openings.map(({ event }) => event)).toEqual([
    expect.objectContaining({
      attribution: { cycleId: second.cycleId },
      payload: expect.objectContaining({ baseOid: repo.head }),
    }),
  ]);
  expect(jobs.map((job) => job.dedupeKey)).toEqual([
    `scope.fetch:${second.cycleId}`,
  ]);
});

// The isolated head can be ahead of its project branch and share a tip with another branch.
test("joins the named lane's cycle when its chat ref holds the review head", async () => {
  const repo = fixture();
  const headRef = "refs/neuve/agents/chat-1";
  repo.git("branch", "another-lane", repo.head);
  repo.git("update-ref", headRef, repo.head);
  repo.git("reset", "--hard", repo.base);
  const read = await repo.run(repo.read());
  await expect(
    repo.run(
      repo.request(repo.head, {
        branch: "feature",
        branchHeadRef: "refs/heads/feature",
      }),
    ),
  ).rejects.toThrow();
  const review = await repo.run(
    repo.request(repo.head, { branch: "feature", branchHeadRef: headRef }),
  );
  expect(review.cycleId).toBe(read.cycleId);
  expect(review.openedCycle).toBe(false);
});
