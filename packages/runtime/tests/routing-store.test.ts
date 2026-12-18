import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Endpoint,
  emptyRouting,
  endpointRef,
  routingVersion,
} from "../src/routing.ts";
import {
  checkEndpointKey,
  endpointFetch,
  endpointHeaders,
  endpointKeyName,
  endpointRetryAt,
  endpointSchema,
  endpointUsage,
  enforceRoute,
  readRouting,
  routingSettings,
  writeRouting,
} from "../src/routing-store.ts";
import { neuveFolder } from "../src/store/files.ts";

const roots: string[] = [];
function storage() {
  const root = mkdtempSync(join(tmpdir(), "routing-"));
  roots.push(root);
  const config = { ...emptyRouting(), endpoints: [server] };
  writeRouting(config, root);
  return {
    root,
    config,
    path: join(neuveFolder(root), "routing", "policy.json"),
  };
}
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

const server: Endpoint = {
  id: "gateway",
  baseUrl: "https://example.test/team/v1",
  modelId: "provider/model",
  location: "remote",
  auth: "key",
  contextWindow: 32000,
  maxOutputTokens: 2048,
  verified: {
    at: "2026-03-10T10:00:00Z",
    tools: true,
    usage: true,
    structured: true,
    modelId: "concrete",
  },
};

test("a private atomic policy never accepts credential text, an unknown shape, a link or broader permissions", () => {
  const { root, config, path } = storage();
  expect(root).not.toBe(homedir());
  expect(readRouting(root)).toEqual(config);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  const secret = "sk-" + "a".repeat(34);
  expect(() =>
    writeRouting(
      { ...config, endpoints: [{ ...server, modelId: secret }] },
      root,
    ),
  ).toThrow("credential");
  expect(readFileSync(path, "utf8")).not.toContain(secret);
  chmodSync(path, 0o644);
  expect(() => readRouting(root)).toThrow("private");
  chmodSync(path, 0o600);
  writeFileSync(path, JSON.stringify({ ...config, extra: "unsupported" }));
  expect(() => readRouting(root)).toThrow("private");
  rmSync(path);
  symlinkSync(join(root, "missing"), path);
  expect(() => readRouting(root)).toThrow("private");
});

test("mandatory policy is read-only, checked again at dispatch, and fails closed if removed or invalid", () => {
  const { root, config, path } = storage();
  const managed = join(root, "company.json");
  writeFileSync(path, JSON.stringify({ version: 1, managed }));
  expect(() => readRouting(root)).toThrow("required managed");
  writeFileSync(managed, JSON.stringify(config), { mode: 0o600 });
  expect(routingSettings(root).managed).toBe(true);
  expect(() => writeRouting(config, root)).toThrow("administrator");
  enforceRoute(endpointRef(server), readRouting(root));
  config.policy.allowedModels = [endpointRef(server)];
  writeFileSync(managed, JSON.stringify(config));
  enforceRoute(endpointRef(server), readRouting(root));
  expect(() =>
    enforceRoute({ provider: "other", modelId: "another" }, readRouting(root)),
  ).toThrow("policy");
  config.policy.allowedModels = [];
  writeFileSync(managed, JSON.stringify(config));
  expect(() => enforceRoute(endpointRef(server), readRouting(root))).toThrow(
    "policy",
  );
  config.policy.localOnly = true;
  writeFileSync(managed, JSON.stringify(config));
  expect(() => enforceRoute(endpointRef(server), readRouting(root))).toThrow(
    "local",
  );
  expect(() =>
    enforceRoute({ provider: "other", modelId: "another" }, readRouting(root)),
  ).toThrow("local");
  expect(() => enforceRoute(endpointRef(server), emptyRouting())).toThrow(
    "removed",
  );
  writeFileSync(managed, "{");
  expect(() => readRouting(root)).toThrow("required managed");
});

test("the last completion report must agree on cache reads, writes and reasoning even when totals match", () => {
  const seen = endpointUsage();
  const raw = { prompt_tokens: 18, completion_tokens: 5, total_tokens: 23 };
  const usage = {
    input: 10,
    output: 5,
    cacheRead: 6,
    cacheWrite: 2,
    reasoning: 1,
    totalTokens: 23,
  };
  seen.observe({
    usage: {
      ...raw,
      prompt_tokens_details: { cached_tokens: 6, cache_write_tokens: 2 },
      completion_tokens_details: { reasoning_tokens: 1 },
    },
  });
  seen.observe({ usage: null });
  expect(seen.complete && seen.matches(usage)).toBe(true);
  expect(seen.matches({ ...usage, input: 11, cacheRead: 5 })).toBe(false);
  expect(seen.matches({ ...usage, cacheRead: 7, cacheWrite: 1 })).toBe(false);
  expect(seen.matches({ ...usage, reasoning: 0 })).toBe(false);
  for (const field of ["prompt_cache_hit_tokens", "cached_tokens"]) {
    seen.observe({ choices: [{ usage: { ...raw, [field]: 8 } }] });
    expect(
      seen.matches({ ...usage, cacheRead: 8, cacheWrite: 0, reasoning: 0 }),
    ).toBe(true);
    seen.observe({ usage: { ...raw, [field]: 19 } });
    expect(seen.report).toBeUndefined();
  }
  seen.observe({
    usage: { ...raw, completion_tokens_details: { reasoning_tokens: 6 } },
  });
  expect(seen.report).toBeUndefined();
});

test("a measured prompt can have zero completion tokens, but the count must be present and consistent", () => {
  const seen = endpointUsage();
  const prompt = { prompt_tokens: 18, total_tokens: 18 };
  seen.observe({ usage: { ...prompt, completion_tokens: 0 } });
  expect(seen.complete).toBe(true);
  for (const usage of [
    prompt,
    { ...prompt, completion_tokens: null },
    { ...prompt, completion_tokens: 0, total_tokens: 19 },
    {
      ...prompt,
      completion_tokens: 0,
      completion_tokens_details: { reasoning_tokens: 1 },
    },
    { prompt_tokens: 0, completion_tokens: 0 },
  ]) {
    seen.observe({ usage });
    expect(seen.complete).toBe(false);
  }
});

test("zero output is incomplete after any emitted content even if the last chunk is empty", () => {
  const usage = { prompt_tokens: 18, completion_tokens: 0 };
  for (const delta of [
    { content: " " },
    { reasoning: "thinking" },
    { reasoning_content: "thinking" },
    { reasoning_text: "thinking" },
    { reasoning_details: [{ type: "reasoning.encrypted" }] },
    { tool_calls: [{ index: 0 }] },
  ]) {
    const seen = endpointUsage();
    seen.observe({ choices: [{ delta }], usage: null });
    seen.observe({ choices: [{ delta: {} }] });
    seen.observe({ choices: [], usage });
    expect(seen.report?.input_tokens).toBe(18);
    expect(seen.complete).toBe(false);
    seen.observe({ usage: { ...usage, completion_tokens: 4 } });
    expect(seen.complete).toBe(true);
  }
  const empty = endpointUsage();
  empty.observe({
    choices: [
      {
        delta: {
          role: "assistant",
          content: "",
          reasoning: null,
          tool_calls: [],
        },
      },
    ],
  });
  empty.observe({ usage });
  expect(empty.complete).toBe(true);
});

test("LiteLLM cache creation is part of the prompt and duplicate fields must agree", () => {
  const seen = endpointUsage();
  const raw = {
    prompt_tokens: 120,
    completion_tokens: 10,
    total_tokens: 130,
    prompt_tokens_details: { cached_tokens: 30, cache_creation_tokens: 8 },
    completion_tokens_details: { reasoning_tokens: 3 },
    cache_creation_input_tokens: 8,
    cache_read_input_tokens: 30,
  };
  seen.observe({ usage: raw });
  expect(seen.report?.input_tokens_details).toEqual({
    cached_tokens: 30,
    cache_write_tokens: 8,
  });
  for (const invalid of [
    { cache_creation_input_tokens: 7 },
    { cache_read_input_tokens: 31 },
    { prompt_cache_hit_tokens: 29 },
    { cached_tokens: 28 },
    { prompt_tokens_details: { cache_write_tokens: 7 } },
    {
      prompt_tokens_details: { cache_creation_tokens: 92 },
      cache_creation_input_tokens: 92,
    },
    { prompt_tokens: 120.5 },
    { completion_tokens: -1 },
    { total_tokens: 129 },
  ]) {
    seen.observe({ usage: { ...raw, ...invalid } });
    expect(seen.report).toBeUndefined();
  }
});

test("credentials cannot move between servers or carry subscription tokens", () => {
  expect(endpointKeyName(server)).not.toEqual(
    endpointKeyName({ ...server, baseUrl: "https://another.test/v1" }),
  );
  expect(endpointKeyName(server)).not.toEqual(
    endpointKeyName({ ...server, id: "other" }),
  );
  for (const key of ["", "sk-ant-oat01-test", "line\nbreak", " key"])
    expect(() => checkEndpointKey(key)).toThrow("API key");
  expect(checkEndpointKey("test")).toBe("test");
});

test("a keyless POST strips ambient credentials, rejects redirects and refuses any other URL or method", async () => {
  const requests: Request[] = [];
  const transport = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push(new Request(input, init));
      return new Response("ok");
    },
    { preconnect: fetch.preconnect },
  );
  const endpoint = { ...server, auth: "none" as const };
  const send = endpointFetch(endpoint, transport);
  const url = server.baseUrl + "/chat/completions";
  const init = {
    method: "POST",
    headers: {
      authorization: "Bearer accidental",
      "x-api-key": "none",
      cookie: "tracking",
      "OpenAI-Project": "p",
      "content-type": "application/json",
    },
  };
  await send(url, init);
  await expect(send(url)).rejects.toThrow("Unexpected");
  await expect(send(url + "?leak", init)).rejects.toThrow("Unexpected");
  await expect(
    send("https://elsewhere.test/team/v1/chat/completions", init),
  ).rejects.toThrow("Unexpected");
  expect(requests).toHaveLength(1);
  expect(requests[0]!.redirect).toBe("error");
  expect(Object.fromEntries(requests[0]!.headers)).toEqual({
    "content-type": "application/json",
  });
  expect(endpointHeaders(endpoint).authorization).toBeNull();
});

test("a refusal publishes its retry deadline while the private body is still being discarded", async () => {
  const { root, config } = storage();
  const before = Date.now();
  const discarding = Promise.withResolvers<void>();
  const discarded = Promise.withResolvers<void>();
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("private"));
    },
    cancel() {
      discarding.resolve();
      return discarded.promise;
    },
  });
  const transport = Object.assign(
    async () =>
      new Response(body, {
        status: 429,
        headers: { "retry-after": "20", "x-detail": "private" },
      }),
    { preconnect: fetch.preconnect },
  );
  const send = endpointFetch(server, transport, root);
  const url = server.baseUrl + "/chat/completions";
  await expect(send(url, { method: "POST" })).rejects.toThrow("key");
  const pending = send(url, {
    method: "POST",
    headers: { authorization: "Bearer synthetic" },
  });
  await discarding.promise;
  const deadline = endpointRetryAt(endpointRef(server), root);
  discarded.resolve();
  const result = await pending;
  expect(result.status).toBe(429);
  expect(result.headers.get("retry-after")).toBe("20");
  expect(deadline).toBe(endpointRetryAt(endpointRef(server), root));
  expect(deadline).toBeGreaterThanOrEqual(before + 20_000);
  expect(
    endpointRetryAt(endpointRef({ ...server, revision: "other" }), root),
  ).toBeUndefined();
  expect(readRouting(root)).toEqual(config);
  expect(result.headers.has("x-detail")).toBe(false);
  expect(await result.text()).toBe("");
});

test("an extreme server wait is bounded once at receipt for this call and future workers", async () => {
  for (const header of [
    "4000000000",
    "9".repeat(400),
    "Fri, 01 Jan 2100 00:00:00 GMT",
  ]) {
    const { root } = storage();
    const send = endpointFetch(
      server,
      Object.assign(
        async () =>
          new Response(null, {
            status: 503,
            headers: { "retry-after": header },
          }),
        { preconnect: fetch.preconnect },
      ),
      root,
    );
    const start = Date.now();
    const response = await send(server.baseUrl + "/chat/completions", {
      method: "POST",
      headers: { authorization: "Bearer synthetic" },
    });
    expect(response.headers.get("retry-after")).toBe("86400");
    const deadline = endpointRetryAt(endpointRef(server), root);
    expect(deadline).toBeGreaterThanOrEqual(start + 86_400_000);
    expect(deadline).toBeLessThanOrEqual(Date.now() + 86_400_000);
    expect(endpointRetryAt(endpointRef(server), root)).toBe(deadline);
  }
});

test("overlapping workers keep the latest server deadline, even when the shorter wait publishes last", async () => {
  const first = storage();
  const second = storage();
  const later = Math.floor(Date.now() / 1000) * 1000 + 300_000;
  const reject = async (home: string, deadline: number) => {
    const send = endpointFetch(
      server,
      Object.assign(
        async () =>
          new Response(null, {
            status: 503,
            headers: { "retry-after": new Date(deadline).toUTCString() },
          }),
        { preconnect: fetch.preconnect },
      ),
      home,
    );
    await send(server.baseUrl + "/chat/completions", {
      method: "POST",
      headers: { authorization: "Bearer synthetic" },
    });
  };
  // Stage both publications from the same empty state so neither can observe the other.
  await reject(first.root, later);
  await reject(second.root, later - 60_000);
  const retry = (root: string) => join(neuveFolder(root), "routing", "retry");
  cpSync(retry(second.root), retry(first.root), { recursive: true });
  const ref = endpointRef(server);
  expect(endpointRetryAt(ref, first.root)).toBe(later);
  await reject(first.root, later);
  await reject(first.root, later - 30_000);
  expect(endpointRetryAt(ref, first.root)).toBe(later);
  await reject(first.root, later + 60_000);
  expect(endpointRetryAt(ref, first.root)).toBe(later + 60_000);
  const folder = join(
    retry(first.root),
    routingVersion([ref.provider, ref.modelId]),
  );
  expect(readdirSync(folder)).toHaveLength(1);
  // An upgrade must also honor a longer hold already in the single snapshot.
  writeFileSync(folder + ".json", String(later + 120_000), { mode: 0o600 });
  expect(endpointRetryAt(ref, first.root)).toBe(later + 120_000);
  expect(readRouting(first.root)).toEqual(first.config);
});

test("the wire grammar omits unsupported patterns and oversized repetitions without changing the source schema", () => {
  const original = {
    type: "object",
    properties: {
      pattern: { type: "string", pattern: "\\d+" },
      url: { type: "string", minLength: 1, maxLength: 4096 },
      maxLength: { type: "number", maximum: 4096 },
      items: {
        type: "array",
        minItems: 1,
        maxItems: 2000,
        items: { anyOf: [{ type: "string", pattern: "test" }] },
      },
    },
    const: { pattern: "value", maxLength: 4096 },
  };
  const wire = endpointSchema(original);
  expect(wire).toEqual({
    type: "object",
    properties: {
      pattern: { type: "string" },
      url: { type: "string", minLength: 1 },
      maxLength: { type: "number", maximum: 4096 },
      items: {
        type: "array",
        minItems: 1,
        items: { anyOf: [{ type: "string" }] },
      },
    },
    const: { pattern: "value", maxLength: 4096 },
  });
  expect(original.properties.pattern.pattern).toBe("\\d+");
  expect(original.properties.url.maxLength).toBe(4096);
  expect(original.properties.items.maxItems).toBe(2000);
});

test("relaxing a server grammar cannot exclude valid tool arguments", () => {
  const pattern = { type: "string", pattern: "^reserved$" };
  const safe = {
    not: { const: "blocked" },
    if: { const: "a" },
    then: { type: "string" },
  };
  const original = {
    $defs: { reserved: pattern },
    dependencies: {
      name: { properties: { target: { not: { $ref: "#/$defs/reserved" } } } },
      target: ["name"],
    },
    properties: {
      name: { type: "string", not: pattern },
      target: { not: { $ref: "#/$defs/reserved" } },
      count: { type: "array", not: { minItems: 2000 } },
      choice: { oneOf: [pattern, { const: "other" }] },
      tag: {
        if: { allOf: [pattern] },
        then: { const: "reserved" },
        else: { const: "ok" },
      },
      labels: { contains: pattern, maxContains: 1 },
      safe,
    },
  };
  expect(endpointSchema(original)).toEqual({
    $defs: { reserved: { type: "string" } },
    dependencies: {
      name: { properties: { target: {} } },
      target: ["name"],
    },
    properties: {
      name: { type: "string" },
      target: {},
      count: { type: "array" },
      choice: { anyOf: [{ type: "string" }, { const: "other" }] },
      tag: {},
      labels: { contains: { type: "string" } },
      safe,
    },
  });
  expect(original.properties.name.not.pattern).toBe("^reserved$");
  expect(original.properties.tag.else.const).toBe("ok");
  const supported = {
    $defs: { op: { const: "a" } },
    not: { $ref: "#/$defs/op" },
  };
  expect(endpointSchema(supported)).toEqual(supported);
});

test("a removed branch cannot make a permitted field look unevaluated to the server", () => {
  const guarded = {
    if: { properties: { type: { pattern: "^file$" } } },
    then: { properties: { path: true } },
    else: { properties: { name: true } },
  };
  expect(
    endpointSchema({
      type: "object",
      allOf: [guarded],
      unevaluatedProperties: false,
    }),
  ).toEqual({ type: "object", allOf: [{}] });
  const entry = { $ref: "#/$defs/entry" };
  expect(
    endpointSchema({
      $defs: { entry: guarded },
      properties: { file: { ...entry, unevaluatedProperties: false } },
    }),
  ).toEqual({ $defs: { entry: {} }, properties: { file: entry } });
});

test("the server never follows a pointer into a removed branch", () => {
  const choice = { type: "string", pattern: "^file$" };
  const schema = {
    properties: {
      kind: { oneOf: [choice, { const: "directory" }] },
      copy: { $ref: "#/properties/kind" },
      file: { $ref: "#/properties/kind/oneOf/0" },
    },
  };
  expect(endpointSchema(schema)).toEqual({
    properties: {
      kind: { anyOf: [{ type: "string" }, { const: "directory" }] },
      copy: schema.properties.copy,
      file: {},
    },
  });
  expect(schema.properties.file.$ref).toBe("#/properties/kind/oneOf/0");
});
