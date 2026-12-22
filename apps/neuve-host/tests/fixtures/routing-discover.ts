import { calls } from "./memory-secrets";
import { strict as assert } from "node:assert";
import { routingVersion, type Endpoint } from "@neuve/runtime/routing";
import { endpointSecret, readRouting, routingSettings, writeRouting } from "@neuve/runtime/routing-store";
import type { HostRequest, RoutingRequest } from "../../src/protocol";

const { routingRequest } = await import("../../src/routing");
const { routingCommand } = await import("../../src/routing-cli");

const base = "https://models.example/v1";
const saved: Endpoint = {
	id: "studio", baseUrl: base, modelId: "primary", location: "remote", auth: "key", contextWindow: 32000, maxOutputTokens: 2048,
};
writeRouting({...readRouting(), endpoints: [saved]});
await Bun.secrets.set({...endpointSecret(saved), value: "saved-credential"});

// The server stands in for the transport: each listing is held at the gate until the test releases it.
const gets: {url: string; authorization: string | null; signal: AbortSignal | undefined}[] = [];
let gate: Promise<void> = Promise.resolve();
let reply = () => Response.json({data: [{id: "primary", root: "a different string", max_model_len: 1048576}, {id: "primary"}]});
globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
	const signal = init?.signal ?? undefined;
	gets.push({url: String(input), authorization: new Headers(init?.headers).get("authorization"), signal});
	await new Promise<void>((resolve, reject) => {
		void gate.then(resolve);
		signal?.addEventListener("abort", () => reject(signal.reason), {once: true});
	});
	return reply();
}, {preconnect: () => undefined}) as typeof fetch;

const noop = () => undefined;
/** Every pending call reaches the shared run before a timer fires, since nothing on its way does I/O. */
const settle = () => new Promise(resolve => setTimeout(resolve, 0));
const send = <T,>(request: HostRequest) => routingRequest(request as RoutingRequest, noop) as Promise<T>;
const cli = (body: object) => routingCommand(["discover"], send, async () => JSON.stringify(body));
const unnamed = {op: "routing-discover", baseUrl: base, auth: "key"} as const;
const rows = [{id: "primary", contextWindow: 1048576}];

// Existing clients get names and the detailed caller gets rows from one request; another key gets its own.
let hold = Promise.withResolvers<void>();
gate = hold.promise;
const legacy = cli({baseUrl: base + "/", auth: "key", key: "typed-credential"});
const detailed = routingRequest({...unnamed, key: "typed-credential", details: true}, noop);
const sibling = routingRequest({...unnamed, key: "other-credential"}, noop);
await settle();
assert.equal(gets.length, 2);
hold.resolve();
assert.deepEqual(await legacy, ["primary"]);
assert.deepEqual(await detailed, rows);
assert.deepEqual(await sibling, ["primary"]);
assert.deepEqual(gets.map(get => get.authorization).sort(), ["Bearer other-credential", "Bearer typed-credential"]);
assert(gets.every(get => get.url === base + "/models"));

// A caller that leaves gets its own reason while the other keeps the listing; the last one to leave stops it.
hold = Promise.withResolvers<void>();
gate = hold.promise;
const leaving = new AbortController();
const left = routingRequest({...unnamed, key: "typed-credential"}, noop, leaving.signal);
const stays = routingRequest({...unnamed, key: "typed-credential", details: true}, noop, new AbortController().signal);
await settle();
assert.equal(gets.length, 3);
const reason = new Error("first caller left");
leaving.abort(reason);
await assert.rejects(left, error => error === reason);
assert.equal(gets.at(-1)?.signal?.aborted, false);
hold.resolve();
assert.deepEqual(await stays, rows);
hold = Promise.withResolvers<void>();
gate = hold.promise;
const only = new AbortController();
const alone = routingRequest({...unnamed, key: "typed-credential"}, noop, only.signal);
await settle();
only.abort(new Error("last caller left"));
await assert.rejects(alone, /last caller left/);
assert.equal(gets.length, 4);
assert.equal(gets.at(-1)?.signal?.aborted, true);
hold.resolve();
await settle();

// A refusal reaches every caller of the shared request without repeating the key or the reply.
reply = () => new Response("private reply", {status: 401});
hold = Promise.withResolvers<void>();
gate = hold.promise;
const refused = Promise.allSettled([
	routingRequest({...unnamed, key: "typed-credential"}, noop), routingRequest({...unnamed, key: "typed-credential", details: true}, noop),
]);
await settle();
hold.resolve();
for (const result of await refused) {
	assert(result.status === "rejected");
	assert.match(result.reason.message, /refused the API key/);
	assert(!result.reason.message.includes("typed-credential") && !result.reason.message.includes("private reply"));
}
assert.equal(gets.length, 5);
reply = () => Response.json({data: [{id: "primary", max_model_len: 1048576}]});
gate = Promise.resolve();

// Only a named saved server reuses its key, and only at its own URL.
await assert.rejects(routingRequest(unnamed, noop), /Enter an API key/);
await assert.rejects(cli({baseUrl: base, auth: "key"}), /Enter an API key/);
await assert.rejects(routingRequest({...unnamed, endpointId: "studio", baseUrl: base + "/other"}, noop), /Enter an API key/);
assert.equal(gets.length, 5);
assert.deepEqual(await routingRequest({...unnamed, endpointId: "studio"}, noop), ["primary"]);
assert.equal(gets.at(-1)?.authorization, "Bearer saved-credential");
await assert.rejects(routingRequest({op: "routing-discover", baseUrl: base, auth: "none", key: "typed-credential"}, noop), /key authentication/);
assert.equal(gets.length, 6);

// Local-only routing refuses a remote listing before any request and still lists a loopback server.
const open = readRouting();
writeRouting({...open, policy: {...open.policy, localOnly: true}});
await assert.rejects(routingRequest({op: "routing-discover", baseUrl: base, auth: "none", details: true}, noop), /Only local inference/);
assert.equal(gets.length, 6);
assert.deepEqual(await routingRequest({op: "routing-discover", baseUrl: "http://127.0.0.1:8080/v1", auth: "none", details: true}, noop), rows);
assert.deepEqual(gets.at(-1), {url: "http://127.0.0.1:8080/v1/models", authorization: null, signal: gets.at(-1)?.signal});
writeRouting(open);

// Connecting a new server under a saved name is refused before its test, its key or the keychain.
const sets = calls.set;
await assert.rejects(routingRequest({
	op: "routing-endpoint", endpoint: {...saved, modelId: "other"}, key: "typed-credential",
	version: routingVersion(routingSettings().config), createOnly: true,
}, noop), /already connected/);
assert.equal(calls.set, sets);
assert.equal(gets.length, 7);
assert.equal(await Bun.secrets.get(endpointSecret(saved)), "saved-credential");
assert.deepEqual(readRouting().endpoints, [saved]);
console.log("discovery passed");
process.exit(0);
