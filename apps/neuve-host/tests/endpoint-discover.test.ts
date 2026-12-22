import { expect, test } from "bun:test";
import { discover, probe } from "../src/endpoint";
import { parseHostEnvelope } from "../src/parse";

const base = "https://models.example/tenant/v1";
type Sent = { url: string; init: RequestInit };

/** A server that answers each request with the next reply and records what was sent. */
function server(...replies: (Response | (() => Response | Promise<Response>))[]) {
	const sent: Sent[] = [];
	const transport = (async (url: string, init: RequestInit) => {
		sent.push({url, init});
		const reply = replies.shift();
		if (!reply) throw new Error("unexpected request " + url);
		return typeof reply === "function" ? reply() : reply;
	}) as unknown as typeof fetch;
	return {sent, transport};
}

test("lists a deployment under its API prefix with only the supplied key and no redirects or cookies", async () => {
	const {sent, transport} = server(Response.json({object: "list", data: [
		{id: "primary", object: "model", root: "a different string", max_model_len: 1048576},
	]}));
	expect(await discover(base, "listing-credential", transport)).toEqual([{id: "primary", contextWindow: 1048576}]);
	expect(sent.map(request => request.url)).toEqual([base + "/models"]);
	expect(sent[0]!.init).toMatchObject({redirect: "error", credentials: "omit", headers: {authorization: "Bearer listing-credential"}});
	const keyless = server(Response.json({data: [{id: "b"}, {id: "a"}]}));
	expect(await discover(base, undefined, keyless.transport)).toEqual([{id: "a"}, {id: "b"}]);
	expect(keyless.sent[0]!.init.headers).toEqual({});
});

test("keeps one row per name with the smallest window inside the endpoint limit", async () => {
	const {transport} = server(Response.json({data: [
		{id: "shared", max_model_len: 64000}, {id: "shared"}, {id: "shared", max_model_len: 32000},
		{id: "zero", max_model_len: 0}, {id: "fraction", max_model_len: 1.5},
		{id: "huge", max_model_len: 100_000_001}, {id: "text", max_model_len: "big"}, {id: "  padded  "},
	]}));
	expect(await discover(base, undefined, transport)).toEqual([
		{id: "fraction"}, {id: "huge"}, {id: "padded"}, {id: "shared", contextWindow: 32000}, {id: "text"}, {id: "zero"},
	]);
	expect(await discover(base, undefined, server(Response.json({data: []})).transport)).toEqual([]);
});

test("gateway models respect both model and provider ceilings and ignore training metadata", async () => {
	const catalog = () => Response.json({data: [
		{id: "studio/coder", context_length: 131072, top_provider: {context_length: 32768, max_completion_tokens: 2048}},
		{id: "studio/coder", context_length: 65536, top_provider: {max_completion_tokens: 4096}},
		{id: "planner", context_length: 16384, top_provider: {context_length: 32768, max_completion_tokens: null}},
		{id: "tiny", context_length: 0, top_provider: {context_length: "unknown", max_completion_tokens: -1}, meta: {n_ctx_train: 32768}},
	]});
	const {sent, transport} = server(catalog(), catalog(), new Response(null, {status: 400}));
	expect(await discover(base, undefined, transport)).toEqual([
		{id: "planner", contextWindow: 16384},
		{id: "studio/coder", contextWindow: 32768, maxOutputTokens: 2048},
		{id: "tiny"},
	]);
	await expect(probe({
		id: "gateway", modelId: "studio/coder", baseUrl: base, auth: "none", location: "remote",
		contextWindow: 32768, maxOutputTokens: 4096,
	}, undefined, transport)).rejects.toThrow("output limit of 2048");
	expect(sent.map(request => request.url)).toEqual([base + "/models", base + "/models"]);
});

test("follows pages only through an encoded after cursor, never a URL from the reply", async () => {
	const {sent, transport} = server(
		Response.json({data: [{id: "a"}], has_more: true, last_id: "a&after=z", next: "https://elsewhere.example/steal"}),
		Response.json({data: [{id: "b"}], has_more: true, last_id: null}),
		Response.json({data: [{id: "a", max_model_len: 8192}], has_more: false}),
	);
	expect(await discover(base, "listing-credential", transport)).toEqual([{id: "a", contextWindow: 8192}, {id: "b"}]);
	expect(sent.map(request => request.url)).toEqual([
		base + "/models", base + "/models?after=a%26after%3Dz", base + "/models?after=b",
	]);
	expect(sent.every(request => (request.init.headers as Record<string, string>).authorization === "Bearer listing-credential")).toBe(true);
});

test("listing and testing share one read and a later page error cannot erase a reported context limit", async () => {
	const {sent, transport} = server(
		Response.json({data: [{id: "primary", max_model_len: 8192}], has_more: true}),
		new Response(null, {status: 503}),
		new Response(null, {status: 400}),
	);
	const listing = discover(base, "owner-key", transport);
	const check = probe({
		id: "studio", modelId: "primary", baseUrl: base, auth: "key", location: "remote",
		contextWindow: 16384, maxOutputTokens: 1024,
	}, "owner-key", transport);
	const [listResult, checkResult] = await Promise.allSettled([listing, check]);
	expect(listResult).toMatchObject({status: "rejected", reason: expect.objectContaining({message: expect.stringContaining("Cannot list models")})});
	expect(checkResult).toMatchObject({status: "rejected", reason: expect.objectContaining({message: expect.stringContaining("context window of 8192")})});
	expect(sent.map(request => request.url)).toEqual([base + "/models", base + "/models?after=primary"]);
});

test("refuses pages that do not advance, repeat a cursor or carry an unusable one", async () => {
	for (const replies of [
		[Response.json({data: [], has_more: true, last_id: "next"})],
		[Response.json({data: [{id: "a"}], has_more: true, last_id: "x"}), Response.json({data: [{id: "b"}], has_more: true, last_id: "x"})],
		[Response.json({data: [{id: "a"}], has_more: true, last_id: "a"}), Response.json({data: [{id: "a"}], has_more: true})],
		...["bad\u0000cursor", "\ud800", "x".repeat(257), "", 7].map(last_id => [Response.json({data: [{id: "a"}], has_more: true, last_id})]),
	]) {
		const {sent, transport} = server(...replies);
		await expect(discover(base, undefined, transport)).rejects.toThrow(/does not page correctly/);
		expect(sent.length).toBe(replies.length);
	}
	// Paging fields are read only when the reply says there is more.
	const single = server(Response.json({data: [{id: "a"}], has_more: "no", last_id: 7}));
	expect(await discover(base, undefined, single.transport)).toEqual([{id: "a"}]);
	expect(single.sent.length).toBe(1);
});

test("caps the list across pages and the bytes it reads", async () => {
	const rows = (count: number, prefix: string) => Array.from({length: count}, (_, n) => ({id: prefix + n}));
	await expect(discover(base, undefined, server(
		Response.json({data: rows(4000, "a"), has_more: true}), Response.json({data: rows(97, "b")}),
	).transport)).rejects.toThrow(/more than 4096 models/);
	expect(await discover(base, undefined, server(Response.json({data: rows(4096, "c")})).transport)).toHaveLength(4096);
	let cancelled = false;
	const endless = new ReadableStream<Uint8Array>({
		pull: controller => controller.enqueue(new Uint8Array(1024 * 1024).fill(32)),
		cancel: () => { cancelled = true; },
	});
	await expect(discover(base, undefined, server(new Response(endless)).transport)).rejects.toThrow(/too large/);
	expect(cancelled).toBe(true);
});

test("explains refusals and malformed replies without repeating the reply or the key", async () => {
	const key = "listing-credential";
	const leak = "private reply " + key;
	const cases: [Response | (() => never), string | undefined, RegExp][] = [
		[new Response(leak, {status: 401}), key, /refused the API key/],
		[new Response(leak, {status: 403}), undefined, /asks for an API key/],
		[new Response(leak, {status: 404}), key, /API prefix, such as \/v1/],
		[new Response(leak, {status: 500}), key, /Cannot list models/],
		[() => { throw new Error("connect refused " + leak); }, key, /Cannot list models/],
		[new Response("not json " + leak), key, /Expected a list of model names/],
		[new Response(null), key, /Expected a list of model names/],
		[Response.json({data: [{id: "bad\u0007name"}]}), key, /Expected a list of model names/],
		[Response.json({data: [{id: "x".repeat(257)}]}), key, /Expected a list of model names/],
		[Response.json({models: ["a"]}), key, /Expected a list of model names/],
	];
	for (const [reply, supplied, message] of cases) {
		const failure = await discover(base, supplied, server(reply).transport).then(() => undefined, (error: Error) => error);
		expect(failure?.message).toMatch(message);
		expect(failure?.message).not.toContain(key);
		expect(failure?.message).not.toContain("private reply");
	}
});

test("the gateway accepts an unnamed detailed listing and a create-only connection, and nothing looser", () => {
	const parse = (body: object) => parseHostEnvelope(JSON.stringify({id: 1, ...body}), "owner");
	const listing = {op: "routing-discover", baseUrl: base, auth: "none"} as const;
	expect(parse({...listing, baseUrl: base + "/", details: true})).toEqual({id: 1, ...listing, details: true});
	expect(parse(listing)).toEqual({id: 1, ...listing});
	for (const loose of [{details: false}, {details: "yes"}, {endpointId: "Not A Name"}]) expect(() => parse({...listing, ...loose})).toThrow();
	const endpoint = {id: "studio", baseUrl: base, modelId: "primary", location: "remote", auth: "none", contextWindow: 32000, maxOutputTokens: 2048};
	expect(parse({op: "routing-endpoint", endpoint, version: "current", createOnly: true})).toMatchObject({createOnly: true});
	expect(() => parse({op: "routing-endpoint", endpoint, version: "current", createOnly: false})).toThrow();
});

test("a cancelled caller aborts the request and receives its own reason", async () => {
	const controller = new AbortController();
	const started = Promise.withResolvers<AbortSignal>();
	const transport = ((_url: string, init: RequestInit) => new Promise<Response>((_, reject) => {
		const signal = init.signal!;
		signal.addEventListener("abort", () => reject(signal.reason));
		started.resolve(signal);
	})) as unknown as typeof fetch;
	const listing = discover(base, undefined, transport, controller.signal);
	const seen = await started.promise;
	const reason = new Error("caller left");
	controller.abort(reason);
	await expect(listing).rejects.toBe(reason);
	expect(seen.aborted).toBe(true);
});
