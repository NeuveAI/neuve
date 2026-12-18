import { expect, test } from "bun:test";
import { AccountStatus, type LimitWindow } from "../src/status.ts";
import {
  chooseRoute,
  emptyRouting,
  Endpoint,
  endpointCostUsd,
  endpointRef,
  policyModels,
  reviewReady,
  RouteDecision,
  ruleWarnings,
  sumUsd,
  type RoutingInput,
  type RouteCandidate,
  type RouteRule,
} from "../src/routing.ts";

test("one price per token category, aggregated as decimal dollars before presentation", () => {
  const rates = { input: 0.1, output: 1.2, cacheRead: 0.02, cacheWrite: 0.125 };
  expect(
    endpointCostUsd(rates, {
      input: 55,
      output: 50,
      cacheRead: 100,
      cacheWrite: 4,
    }),
  ).toBe(0.000068);
  expect(sumUsd(Array(15_000).fill(0.000001))).toBe(0.015);
  expect(sumUsd([0.3, -0.1, -0.2])).toBe(0);
  expect(sumUsd([])).toBe(0);
});

const now = Date.parse("2026-07-12T10:00:00Z");
const at = (age = 0) => new Date(now - age * 60_000).toISOString();
const local: Endpoint = {
  id: "office",
  baseUrl: "http://127.0.0.1:8000/inference/v1",
  auth: "none",
  location: "local",
  modelId: "team/open",
  contextWindow: 32000,
  maxOutputTokens: 4000,
  revision: "release",
  verified: {
    at: at(),
    tools: true,
    usage: true,
    structured: true,
    modelId: "open-2",
  },
};
const workstation = endpointRef(local);
const fast = { provider: "account:fast", modelId: "fast" };
const large = { provider: "account:large", modelId: "opus" };
const fastModel: RouteCandidate = {
  ...fast,
  account: "fast",
  efforts: ["low"],
  contextWindow: 128000,
  maxOutputTokens: 8192,
  images: true,
};
const largeModel: RouteCandidate = {
  ...large,
  account: "large",
  efforts: ["low", "high"],
  contextWindow: 200000,
  maxOutputTokens: 128000,
  images: true,
  review: true,
};
const models: RouteCandidate[] = [
  fastModel,
  largeModel,
  { ...workstation, review: true },
];
const rule: RouteRule = {
  name: "Save large calls",
  purpose: "implement",
  complexity: "bounded",
  below: { model: large, remainingPercent: 20 },
  prefer: [workstation, fast],
  fallback: "hold",
};
const config = () => ({
  ...emptyRouting(),
  endpoints: [local],
  policy: {
    enabled: true,
    localOnly: false,
    defaultModel: large,
    reviews: true,
    automatic: [fast, large, workstation],
    rules: [rule],
  },
});
const input = (overrides: Partial<RoutingInput> = {}): RoutingInput => ({
  config: config(),
  task: { purpose: "implement", complexity: "bounded" },
  now,
  candidates: models,
  ...overrides,
});
const window = (utilization: number, age = 0): LimitWindow => ({
  window: "five-hour",
  status: "allowed",
  utilization,
  observedAt: at(age),
});
const account = (name: string, ...limits: LimitWindow[]) =>
  AccountStatus.parse({
    name,
    kind: "claude-subscription",
    signIn: { state: "signed-in" },
    checkedAt: at(),
    limits,
    models: [
      {
        id: "opus",
        resolvedModel: "full-name",
        displayName: "Opus",
        description: "",
      },
    ],
  });

test("preview and replay honor every applicable window, including a resolved alias, independent of catalog order", () => {
  const statuses = [
    account(
      "large",
      window(0.5),
      { ...window(0.88), window: "weekly-model", model: "full-name" },
      { ...window(0.99), window: "weekly-model", model: "other" },
      { ...window(0.95), window: "overage" },
    ),
  ];
  const decision = chooseRoute(input({ statuses }));
  expect(decision).toMatchObject({
    source: "rule",
    rule: rule.name,
    model: workstation,
  });
  expect(decision.reason).toContain("12%");
  expect(
    chooseRoute(input({ statuses, candidates: [...models].reverse() })),
  ).toEqual(decision);
  expect(RouteDecision.parse(JSON.parse(JSON.stringify(decision)))).toEqual(
    decision,
  );
  expect(policyModels(config().policy)).toEqual([large, fast, workstation]);
});

test("sibling model aliases share the same account window, even when a rule watches an absent alias", () => {
  const defaultRef = { ...large, modelId: "default" };
  const other = { ...large, modelId: "sonnet" };
  const cfg = config();
  cfg.policy.defaultModel = defaultRef;
  cfg.policy.automatic = [defaultRef, fast];
  const status = account("large", {
    ...window(0.9),
    window: "weekly-model",
    model: "opus",
    status: "rejected",
  });
  const opus = status.models![0]!;
  const catalog = [opus, { ...opus, id: "default" }];
  for (const rows of [catalog, [...catalog].reverse()]) {
    const state = input({
      config: cfg,
      statuses: [{ ...status, models: rows }, account("fast")],
      candidates: [
        { ...largeModel, ...defaultRef },
        { ...largeModel, ...other },
        fastModel,
      ],
      task: { purpose: "chat" },
    });
    expect(chooseRoute(state).model).toEqual(fast);
    expect(chooseRoute({ ...state, pin: defaultRef }).source).toBe("hold");
    expect(chooseRoute({ ...state, bound: defaultRef }).source).toBe("hold");
    expect(chooseRoute({ ...state, pin: other }).model).toEqual(other);
  }
  cfg.policy.rules = [
    { ...rule, below: { model: defaultRef, remainingPercent: 20 } },
  ];
  const watched = account("large", {
    ...window(0.9),
    window: "weekly-model",
    model: "opus",
  });
  expect(
    chooseRoute(
      input({ config: cfg, statuses: [{ ...watched, models: catalog }] }),
    ),
  ).toMatchObject({ source: "rule", rule: rule.name, model: workstation });
});

test("capacity comparisons require a fresh applicable window, below excludes equality", () => {
  for (const item of [
    window(0.8),
    window(0.95, 16),
    window(0.93, -1),
    { ...window(1), resetsAt: at() },
    { ...window(0.99), model: "other" },
    { window: "weekly" as const, status: "allowed" as const },
  ]) {
    const decision = chooseRoute(input({ statuses: [account("large", item)] }));
    expect(decision.rule).toBeUndefined();
    expect(decision.model).toEqual(workstation);
  }
});

// A displayed percentage can round across a reserve or even turn positive capacity into zero.
test("reserves, rank and exhaustion use the reported share before display rounding", () => {
  const state = config();
  state.policy.rules = [
    { ...rule, below: { model: large, remainingPercent: 12.5 } },
  ];
  const choice = (used: number) =>
    input({
      config: state,
      statuses: [account("large", window(used))],
    });
  expect(chooseRoute(choice(0.875)).rule).toBeUndefined();
  expect(chooseRoute(choice(0.87501))).toMatchObject({
    rule: rule.name,
    model: workstation,
    reason: expect.stringContaining("12.499% remains"),
  });
  state.policy.rules[0]!.below!.remainingPercent = 12.3;
  expect(chooseRoute(choice(0.877)).rule).toBeUndefined();
  expect(chooseRoute({ ...choice(0.99999), bound: large }).source).toBe(
    "session",
  );
  expect(chooseRoute({ ...choice(1), bound: large }).source).toBe("hold");
  state.policy.automatic = [fast, large];
  expect(
    chooseRoute(
      input({
        config: state,
        task: { purpose: "implement", complexity: "complex" },
        statuses: [
          account("large", window(0.875)),
          account("fast", window(0.87501)),
        ],
      }),
    ).model,
  ).toEqual(large);
});

// A watched account can still have a current report after its model leaves the chat catalog.
test("a reserve watches an account independently of which models can take this task", () => {
  for (const candidates of [
    [fastModel],
    [fastModel, { ...large, available: false }],
  ]) {
    const request = input({
      candidates,
      statuses: [account("large", window(0.93))],
    });
    expect(chooseRoute(request)).toMatchObject({
      model: fast,
      rule: rule.name,
    });
    expect(chooseRoute({ ...request, bound: large }).source).toBe("hold");
    expect(chooseRoute({ ...request, statuses: [] }).rule).toBeUndefined();
  }
});

test("a rejection without a reset stops holding work once the report goes stale", () => {
  const rejected: LimitWindow = {
    window: "five-hour",
    status: "rejected",
    observedAt: at(),
  };
  const state = input({
    task: { purpose: "chat" },
    statuses: [account("large", rejected)],
  });
  const after = now + 15 * 60_000 + 1;
  expect(chooseRoute({ ...state, bound: large, now: after - 1 }).source).toBe(
    "hold",
  );
  expect(chooseRoute({ ...state, bound: large, now: after })).toMatchObject({
    source: "session",
    model: large,
  });
  expect(chooseRoute({ ...state, now: after }).model).toEqual(large);

  const reset = after + 60_000;
  const withReset = input({
    statuses: [
      account("large", {
        ...rejected,
        resetsAt: new Date(reset).toISOString(),
      }),
    ],
    pin: large,
  });
  expect(chooseRoute({ ...withReset, now: after }).source).toBe("hold");
  expect(chooseRoute({ ...withReset, now: reset }).source).toBe("pin");
});

test("a server delay excludes new work and holds bound work until the original deadline", () => {
  const state = input({
    candidates: [
      fastModel,
      largeModel,
      { ...workstation, retryAt: now + 2500 },
    ],
  });
  const decision = chooseRoute(state);
  expect(decision.model).toEqual(fast);
  expect(decision.excluded).toEqual([
    { model: workstation, reason: expect.stringContaining("3 seconds") },
  ]);
  expect(chooseRoute({ ...state, bound: workstation }).source).toBe("hold");
  expect(chooseRoute({ ...state, pin: workstation }).source).toBe("hold");
  expect(chooseRoute({ ...state, now: now + 2500 }).model).toEqual(workstation);
});

test("a pin and an existing conversation never fall through on exhaustion or policy revocation", () => {
  const statuses = [account("large", { ...window(0), status: "rejected" })];
  for (const selected of [
    { pin: large },
    { bound: large },
    { bound: large, pin: workstation },
  ]) {
    const decision = chooseRoute(input({ statuses, ...selected }));
    expect(decision.model).toBeUndefined();
    expect(decision.reason).toContain("limit");
    const restricted = config();
    restricted.policy.localOnly = true;
    expect(
      chooseRoute(input({ ...selected, config: restricted })).reason,
    ).toContain("local");
  }
  expect(chooseRoute(input({ pin: fast })).source).toBe("pin");
  expect(chooseRoute(input({ bound: large })).source).toBe("session");
});

test("build rules distinguish the implementing agent, its reviewer and the final review", () => {
  const state = input();
  state.config.policy.rules = [
    {
      name: "Author",
      role: "implementer",
      prefer: [workstation],
      fallback: "hold",
    },
    {
      name: "Reader",
      role: "reviewer",
      complexity: "complex",
      prefer: [fast],
      fallback: "hold",
    },
  ];
  expect(ruleWarnings(state.config.policy)).toEqual([]);
  expect(
    chooseRoute({ ...state, task: { purpose: "implement", role: "reviewer" } }),
  ).toMatchObject({
    model: fast,
    rule: "Reader",
    task: { complexity: "complex", role: "reviewer" },
  });
  expect(
    chooseRoute({
      ...state,
      task: { purpose: "implement", role: "implementer" },
    }).model,
  ).toEqual(workstation);
  expect(
    chooseRoute({ ...state, task: { purpose: "review" } }).rule,
  ).toBeUndefined();
});

test("an explicit allowlist restricts defaults, pins and existing sessions even when Automatic is off", () => {
  const state = input();
  state.config.policy.allowedModels = [workstation];
  expect(chooseRoute(state).model).toEqual(workstation);
  state.config.policy.enabled = false;
  for (const override of [
    { pin: fast },
    { bound: large },
    { preferred: fast },
  ]) {
    expect(chooseRoute({ ...state, ...override })).toMatchObject({
      source: "hold",
      reason: expect.stringContaining("policy"),
    });
  }
  state.config.policy.allowedModels = [];
  expect(chooseRoute({ ...state, pin: workstation }).source).toBe("hold");
});

test("first matching rule owns fallback, thresholds and shadow warnings", () => {
  const narrow = { ...rule, name: "Size", minInputTokens: 500 };
  const configNow = config();
  configNow.policy.rules = [rule, narrow];
  expect(ruleWarnings(configNow.policy)).toHaveLength(1);
  configNow.policy.rules = [narrow, rule];
  expect(ruleWarnings(configNow.policy)).toHaveLength(0);
  const state = input({
    config: configNow,
    statuses: [account("large", window(0.95))],
    candidates: [largeModel],
  });
  expect(chooseRoute(state)).toMatchObject({ source: "hold", rule: rule.name });
  configNow.policy.rules = [{ ...narrow, fallback: "default" }, rule];
  expect(
    chooseRoute({ ...state, task: { ...state.task, inputTokens: 500 } }),
  ).toMatchObject({ source: "default", rule: "Size", model: large });
});

test("unknown work uses the explicit default, Automatic without an explicit default uses the chosen pool", () => {
  const state = input({ task: { purpose: "chat" }, preferred: large });
  expect(chooseRoute(state)).toMatchObject({ source: "default", model: large });
  delete state.config.policy.defaultModel;
  state.config.policy.automatic = [workstation];
  expect(chooseRoute(state)).toMatchObject({
    source: "automatic",
    model: workstation,
  });
  state.config.policy.enabled = false;
  expect(chooseRoute(state)).toMatchObject({ source: "default", model: large });
});

test("an exhausted explicit pool cannot leak work to an implicit hosted default", () => {
  const state = input({
    task: { purpose: "chat" },
    preferred: large,
    candidates: [largeModel],
  });
  delete state.config.policy.defaultModel;
  state.config.policy.automatic = [workstation];
  expect(chooseRoute(state).source).toBe("hold");
  state.config.policy.defaultModel = large;
  expect(chooseRoute(state).model).toEqual(large);
});

test("among peers the router compares available capacity, then comparable prices, then configured order", () => {
  const cheap = {
    ...largeModel,
    rates: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
  };
  const dear = {
    ...fastModel,
    rates: { input: 8, output: 12, cacheRead: 2, cacheWrite: 0 },
  };
  const state = input({
    task: {
      purpose: "implement",
      complexity: "complex",
      inputTokens: 3500,
      outputTokens: 500,
    },
    candidates: [cheap, dear],
  });
  expect(chooseRoute(state).model).toEqual(large);
  expect(
    chooseRoute({
      ...state,
      statuses: [account("large", window(0.93)), account("fast", window(0.4))],
    }).model,
  ).toEqual(fast);
  expect(
    chooseRoute({ ...state, candidates: [largeModel, dear] }).model,
  ).toEqual(fast);
  expect(
    chooseRoute({
      ...state,
      candidates: [cheap, fastModel],
      statuses: [account("fast", window(1))],
    }).model,
  ).toEqual(large);
});

test("caption and recap choices include the reasoning a provider requires before ranking or applying a rule", () => {
  const rates = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
  const required = { ...fastModel, maxOutputTokens: 2060, contextWindow: 2160 };
  const other = { ...largeModel, efforts: ["off", "low"] };
  const state = input({
    task: { purpose: "caption", inputTokens: 100 },
    candidates: [required, other],
  });
  state.config.policy.automatic = [fast, large];
  expect(chooseRoute(state).model).toEqual(fast);
  state.task.inputTokens = 101;
  expect(chooseRoute(state)).toMatchObject({
    model: large,
    excluded: [{ model: fast, reason: expect.stringContaining("context") }],
  });
  state.task = { purpose: "recap", inputTokens: 100, outputTokens: 300 };
  state.config.policy.rules = [
    { name: "Summaries", prefer: [fast, large], fallback: "hold" },
  ];
  expect(chooseRoute(state)).toMatchObject({
    source: "rule",
    model: large,
    excluded: [{ model: fast, reason: expect.stringContaining("output") }],
  });
  state.config.policy.rules = [];
  state.candidates = [
    { ...fastModel, rates },
    { ...other, rates: { ...rates, output: 2 } },
  ];
  expect(chooseRoute(state)).toMatchObject({
    model: large,
    reason: expect.stringContaining("cost"),
  });
});

test("Automatic allows room for an unsized review without overriding ordered rules or the deployment cap", () => {
  const narrow = {
    ...local,
    id: "narrow",
    contextWindow: 64000,
    maxOutputTokens: 60000,
  };
  const first = endpointRef(narrow);
  const state = input({
    task: { purpose: "review" },
    candidates: [
      { ...first, review: true },
      { ...workstation, review: true },
    ],
  });
  state.config.endpoints.push(narrow);
  state.config.policy.automatic = [first, workstation];
  expect(chooseRoute(state)).toMatchObject({
    model: workstation,
    reason: expect.stringContaining("room"),
  });
  state.config.policy.rules = [
    {
      name: "Specific reviews",
      purpose: "review",
      prefer: [first, workstation],
      fallback: "hold",
    },
  ];
  expect(chooseRoute(state).model).toEqual(first);
  state.task.inputTokens = 4000;
  expect(chooseRoute(state).model).toEqual(first);
  state.task.inputTokens = 4001;
  state.task.outputTokens = 512;
  expect(chooseRoute(state).model).toEqual(workstation);
  expect(chooseRoute({ ...state, pin: first })).toMatchObject({
    source: "hold",
    reason: "This review needs 4,001 input tokens. This route allows 4,000.",
  });
});

test("context, image, reasoning and final review requirements cannot be overridden by a pin", () => {
  for (const task of [
    { purpose: "chat", inputTokens: 28001 },
    { purpose: "chat", outputTokens: 4001 },
    { purpose: "chat", images: true },
    { purpose: "chat", effort: "high" },
    { purpose: "review", inputTokens: 16001 },
  ] as const)
    expect(chooseRoute(input({ task, pin: workstation })).source).toBe("hold");
  expect(
    chooseRoute(
      input({
        task: { purpose: "review", inputTokens: 16000 },
        pin: workstation,
      }),
    ).model,
  ).toEqual(workstation);
  expect(
    chooseRoute(input({ task: { purpose: "review" }, pin: fast })).source,
  ).toBe("hold");
  expect(
    chooseRoute(input({ task: { purpose: "chat", effort: "high" } })).model,
  ).toEqual(large);
  expect(reviewReady({ ...local, revision: undefined })).toBe(false);
  for (const key of ["usage", "tools", "structured"] as const) {
    const downgraded = {
      ...local,
      verified: { ...local.verified!, [key]: false },
    };
    expect(reviewReady(downgraded)).toBe(false);
    expect(endpointRef(downgraded)).not.toEqual(workstation);
  }
});

test("endpoint identity freezes the destination, limits, alias and revision but ignores prices and probe dates", () => {
  const same = endpointRef({
    ...local,
    rates: { input: 2, output: 3, cacheRead: 0, cacheWrite: 0 },
    verified: { ...local.verified!, at: at(60) },
  });
  expect(same).toEqual(workstation);
  for (const change of [
    { baseUrl: "http://localhost/v1" },
    { revision: "2" },
    { modelId: "open" },
    { maxOutputTokens: 3000 },
    { verified: { ...local.verified!, modelId: "another" } },
    { verified: { ...local.verified!, reasoningEffort: "none" as const } },
  ])
    expect(endpointRef({ ...local, ...change })).not.toEqual(workstation);
  expect(
    Endpoint.parse({ ...local, baseUrl: "http://localhost:5521/prefix/v1/" })
      .baseUrl,
  ).toBe("http://localhost:5521/prefix/v1");
  for (const baseUrl of [
    "http://cloud.example/v1",
    "http://user:pass@localhost/v1",
    "https://api.example/v1?q=token",
    "https://localhost/v1#key",
    "file:///tmp/server",
    "https://x.example/v1",
  ])
    expect(Endpoint.safeParse({ ...local, baseUrl }).success).toBe(false);
});
