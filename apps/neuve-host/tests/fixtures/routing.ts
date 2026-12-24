import { calls } from "./memory-secrets";
import { strict as assert } from "node:assert";
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { endpointRef, routeCandidate, type Endpoint, type RouteDecision } from "@neuve/runtime/routing";
import { endpointSecret, hostedModels, readRouting, writeRouting } from "@neuve/runtime/routing-store";
import type { RoutingView, RoutingUsage, Settings } from "../../src/protocol";

const { startHost } = await import("../../src/host");
const { GatewayClient } = await import("../../src/private-gateway-client");
const { routingCommand } = await import("../../src/routing-cli");
const { parseHostArgs } = await import("../../src/cli-args");
const { dispatchGateway } = await import("../../src/gateway-extensions");
const { models, KEYCHAIN_WAITING } = await import("../../src/keys");
const { modelName, parseModel } = await import("../../src/manage");
const { config: ace } = await import("../../src/config");
const { installEndpoints, probe, refreshEndpoints } = await import("../../src/endpoint");
const { createModels } = await import("@earendil-works/pi-ai");

const home = process.env.ACE_HOME!;
const lanes = join(process.env.HOME!, "lanes");
mkdirSync(home, {recursive: true});
mkdirSync(lanes, {recursive: true});
const attempts: {path: string; key: string | null; project: string | null; max?: number; effort?: string}[] = [];
let behavior = "good";
const server = Bun.serve({
	hostname: "127.0.0.1", port: 0,
	async fetch(request) {
		const path = new URL(request.url).pathname;
		const sent = {path, key: request.headers.get("authorization"), project: request.headers.get("OpenAI-Project")};
		if (request.method === "GET") {
			attempts.push(sent);
			if (behavior === "manual") return new Response(null, {status:404});
			return Response.json({data:[{id:"team/model"},{id:"team/model",max_model_len:32000}]});
		}
		const body = await request.json() as {max_tokens?: number; tools?: unknown; messages: {role: string}[]; response_format?: unknown; reasoning_effort?: string};
		attempts.push({...sent, max: body.max_tokens, effort: body.reasoning_effort});
		if (behavior === "denied") return new Response("private response", {status: 401});
		if (behavior === "throttled") return new Response("private response", {status:429, headers:{"retry-after":"60"}});
		if (behavior === "redirect") return Response.redirect(new URL("/other", request.url),307);
		const call = !!body.tools && !body.messages.some(m => m.role === "tool");
		const chunk = (value: object) => "data: " + JSON.stringify({
			model: behavior === "remapped" ? "another" : "fixed", id: "request", ...value,
		}) + "\n\n";
		const emit = (delta: object, finish_reason: string | null = null) => chunk({choices:[{index:0,delta,finish_reason}]});
		let events = emit({role:"assistant"});
		if (behavior === "cut-tool") {
			events += emit({tool_calls:[{index:0,id:"one",type:"function",function:{name:"echo",arguments:'{"value":"blue"}'}}]});
			return new Response(events + chunk({error:{message:"private response"}}), {headers:{"Content-Type":"text/event-stream"}});
		}
		if (["repeat", "collision", "partial", "distinct"].includes(behavior)) {
			events += emit({tool_calls:[{index:0,id:"one",type:"function",function:{name:"echo",arguments:'{"value":"blue","n":1}'}}]});
			const id = behavior === "collision" ? "one" : "two";
			const args = behavior === "repeat" ? '{"n":1, "value":"blue"}' : behavior === "partial" ? '{"value":"red"' : '{"value":"red"}';
			events += emit({tool_calls:[{index:1,id,type:"function",function:{name:"echo",arguments:args}}]}, "tool_calls");
		} else if (behavior === "input-only") {
			events += emit({}, "stop");
		} else if (behavior === "reasoning" && !body.reasoning_effort && call) {
			events += emit({reasoning: "test"}, "length");
		} else if (call) {
			events += emit({tool_calls:[{index:0,id:"one",type:"function",function:{name:"echo",arguments:'{"value":'}}]});
			events += emit({tool_calls:[{index:0,function:{arguments:'"blue"}'}}]}, "tool_calls");
		} else {
			events += emit({content:body.response_format ? '{"ok":true}' : "blue"}, behavior === "truncated" ? null : "stop");
		}
		if (behavior === "metered" || behavior === "unitless" || behavior === "conflict") {
			events += chunk({choices:[], usage:{
				prompt_tokens: 120, completion_tokens: 10, total_tokens: 130,
				prompt_tokens_details: {cached_tokens:30, cache_creation_tokens:8},
				cache_creation_input_tokens:behavior === "conflict" ? 9 : 8,
				completion_tokens_details: {reasoning_tokens:3}, cost:0.0054321,
			}});
		} else if (behavior === "input-only" || behavior === "unmetered-output") {
			events += chunk({choices:[],usage:{prompt_tokens:12, completion_tokens:0, total_tokens:12}});
		} else if (behavior !== "no-usage") events += chunk({choices:[], usage:{
			prompt_tokens:12, completion_tokens:3, total_tokens:behavior === "wrong-total" ? 16 : 15,
			...(behavior === "bad-cache" ? {prompt_tokens_details:{cached_tokens:9, cache_write_tokens:4}} : {}),
		}});
		return new Response(events + "data: [DONE]\n\n",{headers:{"Content-Type":"text/event-stream",
			...(behavior === "metered" ? {"x-litellm-call-id":"gateway", "x-litellm-response-cost":"0"} : {})}});
	},
});
const endpoint: Endpoint = {
	id:"llama", modelId:"team/model", baseUrl: server.url.origin + "/tenant/v1",
	auth:"key",location:"remote", contextWindow:32000,maxOutputTokens:2048, revision:"release",
	rates:{input:1.2,output:4,cacheRead:0.08,cacheWrite:1.5},
};
const key = "test-endpoint-credential";
const workspace = {provider:"account:workspace",modelId:"workspace-default"};
const picker = {...workspace,provider:"workspace"};
const host = await startHost({
	loopback:true,config:{home,lanes,user:"owner",port:0,environment:{},worker:[process.execPath]},models:()=>[],
	routing:{
		chat:()=>[routeCandidate({api:"neuve-runtime",provider:picker.provider,id:picker.modelId},{account:picker.provider})],
		defaultModel:()=>picker,
		reviewModels:()=>[{...workspace,review:true}],
		previewReview:taskConfig=>({task:{purpose:"review"},model:workspace,source:"default",
			reason:"Use the configured review model.",excluded:[],policyVersion:String(taskConfig.version)}),
	},
});
const client = new GatewayClient(host.url,host.token);
try {
	await new Promise<void>((resolve, reject) => {
		const timer = setTimeout(()=>reject(new Error("Cannot connect to local gateway")),3000);
		const ready = () => {
			if (client.status !== "open") return;
			clearTimeout(timer);
			unsubscribe();
			resolve();
		};
		const unsubscribe = client.subscribe(ready);
		ready();
	});
	const before = await client.request<RoutingView>({op:"routing"});
	assert.deepEqual(before.config.endpoints,[]);
	const offered = before.models.filter(m=>m.modelId===workspace.modelId);
	assert.equal(offered.length,1);
	assert(offered[0]?.available && offered[0]?.review && offered[0]?.provider===workspace.provider);
	const catalog = models();
	const cli = (args:string[],body:unknown) => {
		const {positionals} = parseHostArgs(["routing",...args,"--json"],"ace");
		return routingCommand(positionals.slice(1), request => client.request(request), async()=>JSON.stringify(body));
	};
	const discover = {baseUrl:endpoint.baseUrl,endpointId:endpoint.id,auth:endpoint.auth};
	assert.deepEqual((await cli(["preview"],{task:{purpose:"review"}}) as RouteDecision).model, workspace);
	assert.deepEqual(await cli(["discover"],{...discover,key}), ["team/model"]);
	assert.equal(attempts[0]?.path, "/tenant/v1/models");
	const connect = {op:"routing-endpoint" as const,endpoint,key,version:before.version};
	const [saved, duplicate] = await Promise.all([
		client.request<RoutingView>(connect), client.request<RoutingView>(connect),
		assert.rejects(client.request({...connect, key:"concurrent-replacement"}), /changed/),
	]);
	assert.equal(saved.version,duplicate.version);
	assert.equal(attempts.length,6);
	assert.equal(calls.set,1);
	assert.equal(attempts[1]?.path, "/tenant/v1/models");
	assert(attempts.slice(2).every(req=>req.path === "/tenant/v1/chat/completions"));
	assert(attempts.every(req=>req.key === "Bearer " + key && req.project === null));
	const tested = saved.config.endpoints[0]!;
	assert(tested.verified?.structured && tested.verified.tools && tested.verified.usage);
	assert.equal(tested.verified.modelId,"fixed");
	assert(!JSON.stringify(saved).includes(key));
	assert(!JSON.stringify(readRouting()).includes(key));
	assert.equal(await Bun.secrets.get(endpointSecret(endpoint)),key);
	const ref = endpointRef(tested);
	assert.equal(modelName(ref), "endpoint:llama");
	assert.deepEqual(parseModel("endpoint:llama"), ref);
	assert.deepEqual(parseModel(ref.provider + "/" + ref.modelId), ref);
	assert.equal(modelName(parseModel("account/team/model")), "account/team/model");
	assert(saved.models.some(m=>m.provider===ref.provider && m.available));
	assert(!catalog.getModel(ref.provider,ref.modelId));
	refreshEndpoints(catalog);
	const model = catalog.getModel(ref.provider,ref.modelId);
	assert(model);
	assert.equal(model.name, "team/model · llama");
	ace.model = "endpoint:llama";
	assert((await client.request<RoutingView>({op:"routing"})).warnings.some(w => w.includes("ACE_MODEL selects team/model · llama")));
	ace.model = undefined;
	// A change from the shell must reach the open composer's settings subscription.
	const cliDefault = async (target: string) => {
		const seen = client.settingsVersion;
		const child = Bun.spawn(["bun", "--no-env-file", "--preload", join(import.meta.dir, "memory-secrets.ts"),
			join(import.meta.dir, "../../src/cli.ts"), "model", target, "--port", String(host.port)], {
			env: { ...process.env, ACE_HOME: ace.home, ACE_CONFIG_HOME: ace.settings },
			stdin: "ignore", stdout: "pipe", stderr: "pipe",
		});
		const [code, out, error] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
		assert.equal(code, 0, error);
		await client.request({op:"routing"});
		assert(client.settingsVersion > seen);
		return out.trim();
	};
	// A saved server is the new-chat default even when the workspace has its own signed-in account.
	assert.deepEqual((await cli(["preview"],{task:{purpose:"chat"}}) as RouteDecision).model, workspace);
	assert.equal(await cliDefault("endpoint:llama"), "endpoint:llama");
	assert.deepEqual((await cli(["preview"],{task:{purpose:"chat"}}) as RouteDecision).model, ref);
	const settings = () => client.request<Settings>({op:"settings"});
	assert.deepEqual((await settings()).automatic, ref);
	// One unattended keychain prompt must leave Settings, usage and preview reachable.
	const get = Bun.secrets.get;
	const prompt = Promise.withResolvers<void>();
	let reads = 0;
	const {service, name} = endpointSecret(tested);
	Bun.secrets.get = async options => {
		if (options.service === service && options.name === name) {
			reads++;
			await prompt.promise;
		}
		return get(options);
	};
	try {
		const screens = Promise.all([
			settings(), client.request<RoutingView>({op:"routing"}), client.request<RoutingUsage>({op:"routing-usage"}),
			cli(["preview"],{task:{purpose:"chat"}}) as Promise<RouteDecision>,
		]);
		const timeout = new Promise<never>((_, reject) => {
			setTimeout(() => reject(new Error("An endpoint keychain prompt blocked Settings.")), 2000).unref();
		});
		const [general, routing, usage, preview] = await Promise.race([screens, timeout]);
		assert.equal(general.waiting,KEYCHAIN_WAITING);
		assert(routing.warnings.includes(KEYCHAIN_WAITING));
		assert.equal(usage.rows.length,0);
		assert.deepEqual(preview.model,ref);
		assert.equal(reads,1);
		assert.equal(attempts.length,6);
	} finally {
		Bun.secrets.get = get;
		prompt.resolve();
	}
	assert.deepEqual((await settings()).automatic, ref);
	// Last known availability can help draw the picker but never authorizes a request.
	Bun.secrets.get = async options => options.service === service && options.name === name ? null : get(options);
	try {
		assert.deepEqual(await catalog.getAvailable(ref.provider), []);
		assert.equal((await client.request<Settings>({op:"settings",fresh:true})).automatic, undefined);
		assert.equal((await cli(["preview"],{task:{purpose:"chat"}}) as RouteDecision).source, "hold");
		assert.equal(attempts.length,6);
	} finally { Bun.secrets.get = get; }
	assert.deepEqual((await settings()).automatic, ref);
	const enabled = {...saved.config.policy, enabled:true, defaultModel:ref, automatic:[ref]};
	const beforeRejected = client.settingsVersion;
	await assert.rejects(client.request({op:"routing-policy",version:before.version,policy:enabled}),/changed/);
	await assert.rejects(client.request({op:"routing-policy",version:saved.version,policy:{...enabled,defaultModel:{...ref,modelId:"absent"}}}),/configured/);
	assert.equal(client.settingsVersion, beforeRejected);
	const active = await client.request<RoutingView>({op:"routing-policy",version:saved.version,policy:enabled});
	assert.equal((await settings()).routingDefault, true);
	assert.equal((await settings()).automatic, undefined);
	const decision = await cli(["preview"],{task:{purpose:"chat"}}) as RouteDecision;
	assert.deepEqual(decision.model,ref);
	assert.equal(decision.policyVersion,active.version);
	ace.model = modelName(picker);
	assert.deepEqual((await cli(["preview"],{task:{purpose:"chat"}}) as RouteDecision).model, workspace);
	ace.model = undefined;
	assert.equal((await client.request<RoutingUsage>({op:"routing-usage"})).rows.length,0);
	const secretInModel = {...endpoint, modelId: "sk-" + "a".repeat(34)};
	await assert.rejects(client.request({...connect, endpoint: secretInModel, version:active.version}), /credential/);
	assert.equal(calls.set,1);
	await assert.rejects(cli(["discover"],{...discover,baseUrl:server.url.origin+"/moved/v1"}),/Enter an API key/);
	await assert.rejects(cli(["remove",endpoint.id],{}),/Remove this endpoint/);
	assert.equal(attempts.length,6);
	const ask = () => catalog.completeSimple(model,{messages:[{role:"user",content:"test",timestamp:Date.now()}]}, {maxTokens:9000});
	const message = await ask();
	assert.equal(message.stopReason,"stop",message.errorMessage);
	assert.equal(message.responseModel,"fixed");
	assert.equal(message.usage.output,3);
	assert.equal(attempts.at(-1)?.max,2048);
	behavior = "unitless";
	const estimated = (await ask()).usage;
	assert.deepEqual([estimated.input,estimated.output,estimated.cacheRead,estimated.cacheWrite,estimated.reasoning,estimated.totalTokens],
		[82,10,30,8,3,130]);
	assert.equal(estimated.cost.total,0.0001528);
	assert(!("neuveReportedUsd" in estimated.cost));
	behavior = "input-only";
	const empty = (await ask()).usage;
	assert.equal(empty.totalTokens,12);
	assert.equal(empty.cost.total,0.0000144);
	assert("neuvePriced" in empty.cost && empty.cost.neuvePriced);
	assert("neuvePromptOnly" in empty && empty.neuvePromptOnly);
	behavior = "unmetered-output";
	const partial = await ask();
	assert(partial.content.some(piece => piece.type === "text" && piece.text === "blue"));
	assert.equal(partial.usage.totalTokens,12);
	assert(!("neuvePromptOnly" in partial.usage));
	assert(!("neuvePriced" in partial.usage.cost));
	assert.equal(partial.usage.cost.total,0);
	behavior = "metered";
	const reported = (await ask()).usage;
	assert("neuveReportedUsd" in reported.cost && reported.cost.neuveReportedUsd === 0.0054321);
	behavior = "conflict";
	assert.equal((await ask()).usage.totalTokens,0);
	behavior = "remapped";
	assert.equal((await ask()).stopReason,"error");
	behavior = "denied";
	assert(!(await ask()).errorMessage?.includes("private response"));
	behavior = "redirect";
	assert.equal((await ask()).stopReason,"error");
	assert(!attempts.some(req=>req.path === "/other"));
	behavior = "cut-tool";
	const cut = await ask();
	assert.equal(cut.stopReason,"error");
	assert.match(cut.errorMessage ?? "", /did not run/);
	assert(!cut.content.some(part => part.type === "toolCall"));
	for (behavior of ["repeat", "collision", "partial"]) {
		const invalid = await ask();
		assert.equal(invalid.stopReason, "error", behavior);
		assert.match(invalid.errorMessage ?? "", /tool call/);
		assert.equal(invalid.usage.output, 3);
		assert(!invalid.content.some(part => part.type === "toolCall"));
	}
	behavior = "distinct";
	const valid = await ask();
	assert.equal(valid.stopReason, "toolUse");
	assert.equal(valid.content.filter(part => part.type === "toolCall").length, 2);
	behavior = "throttled";
	const limitedReply = await ask();
	assert.equal(limitedReply.stopReason,"error");
	assert.match(limitedReply.errorMessage ?? "", /retry after/i);
	const beforePreview = attempts.length;
	const limited = await cli(["preview"],{task:{purpose:"chat"}}) as RouteDecision;
	assert.equal(limited.source,"hold");
	assert.match(limited.reason, /retry after/i);
	assert.equal(limited.policyVersion,active.version);
	assert.equal(attempts.length,beforePreview);
	behavior = "good";
	const held = await ask();
	assert.equal(held.stopReason, "error");
	assert.match(held.errorMessage ?? "", /retry after/i);
	assert.equal(attempts.length, beforePreview);
	// A second host can publish a policy while the first is waiting for its keychain.
	const set = Bun.secrets.set;
	try {
		Bun.secrets.set = async options => {
			await set(options);
			if (options.value === "new-credential") {
				writeRouting({...active.config,policy:{...active.config.policy,reviews:true}});
			}
		};
		await assert.rejects(client.request({...connect, key:"new-credential", version:active.version}), /changed/);
		assert.equal(await Bun.secrets.get(endpointSecret(endpoint)),key);
		assert(readRouting().policy.reviews);
	} finally {
		Bun.secrets.set = set;
		writeRouting(active.config);
	}
	const reset = await client.request<RoutingView>({op:"routing-policy",version:active.version,policy:before.config.policy});
	const removed = await client.request<RoutingView>({op:"routing-remove",version:reset.version,endpointId:endpoint.id});
	assert.equal(removed.config.endpoints.length,0);
	assert.equal((await cli(["preview"],{task:{purpose:"chat"}}) as RouteDecision).source,"hold");
	assert.equal((await settings()).automatic, undefined);
	assert.equal(await cliDefault("auto"), "Automatic (account:workspace/workspace-default)");
	assert.deepEqual((await settings()).automatic, picker);
	assert.deepEqual((await cli(["preview"],{task:{purpose:"chat"}}) as RouteDecision).model, workspace);
	assert.throws(() => parseModel("endpoint:llama"), /tested endpoint/);
	assert.equal(await Bun.secrets.get(endpointSecret(endpoint)),null);
	// A saved removal must reach open Settings even when the keychain refuses cleanup.
	const second = await client.request<RoutingView>({...connect, version:removed.version});
	const seen = client.settingsVersion;
	const forget = Bun.secrets.delete;
	try {
		Bun.secrets.delete = async () => { throw new Error("locked"); };
		await assert.rejects(client.request({op:"routing-remove",version:second.version,endpointId:endpoint.id}), /old key could not be removed/);
		assert.equal(client.settingsVersion, seen + 1);
		assert.deepEqual((await client.request<RoutingView>({op:"routing"})).config.endpoints, []);
	} finally {
		Bun.secrets.delete = forget;
	}
	const count = attempts.length;
	assert.equal((await ask()).stopReason,"error");
	assert.equal(attempts.length,count);
	refreshEndpoints(catalog);
	assert(!catalog.getModel(ref.provider,ref.modelId));
	const keyless = {...endpoint,auth:"none" as const,rates:{input:0,output:0,cacheRead:0,cacheWrite:0}};
	const larger = {...keyless,contextWindow:32001};
	await assert.rejects(probe(larger),/32000 tokens/);
	assert.deepEqual(attempts.slice(count).map(req=>req.path), ["/tenant/v1/models"]);
	behavior = "manual";
	assert((await probe(larger)).tools);
	behavior = "no-usage";
	assert.equal((await probe(keyless)).usage,false);
	for (behavior of ["bad-cache", "wrong-total", "unmetered-output"]) {
		const checked = await probe(keyless);
		assert(checked.tools && checked.structured);
		assert.equal(checked.usage, false, behavior);
	}
	assert(attempts.slice(count).every(req=>!req.key));
	behavior = "truncated";
	await assert.rejects(probe(keyless),/complete/);
	behavior = "reasoning";
	const retried = await cli(["connect"],{endpoint:keyless}) as RoutingView;
	const testedAgain = retried.config.endpoints[0]!;
	assert.deepEqual(testedAgain.verified, {
		tools:true, usage:true, structured:true, modelId:"fixed", reasoningEffort:"none", at:testedAgain.verified?.at,
	});
	assert(attempts.slice(-4).every(req => req.effort === "none"));
	refreshEndpoints(catalog);
	const selected = catalog.getModel(endpointRef(testedAgain).provider, testedAgain.modelId);
	assert(selected);
	const free = await catalog.completeSimple(selected,{messages:[{role:"user",content:"test",timestamp:Date.now()}]});
	assert("neuvePriced" in free.usage.cost && free.usage.cost.neuvePriced && free.usage.cost.total === 0);
	assert.equal(attempts.at(-1)?.effort, "none");
	behavior = "input-only";
	const freePrompt = (await catalog.completeSimple(selected,{messages:[{role:"user",content:"test",timestamp:Date.now()}]})).usage;
	assert.equal(freePrompt.totalTokens, 12);
	assert("neuvePriced" in freePrompt.cost && freePrompt.cost.neuvePriced && freePrompt.cost.total === 0);
	behavior = "bad-cache";
	const badCounts = await catalog.completeSimple(selected,{messages:[{role:"user",content:"test",timestamp:Date.now()}]});
	assert.equal(badCounts.stopReason, "stop");
	assert.equal(badCounts.usage.totalTokens, 0);
	assert(!("neuvePriced" in badCounts.usage.cost));
	behavior = "good";
	// A new server lists over the gateway as rows on request and as names for the shell.
	const unnamed = {baseUrl:endpoint.baseUrl, auth:"none" as const};
	const listed = attempts.length;
	assert.deepEqual(await client.request({op:"routing-discover", ...unnamed, details:true}), [{id:"team/model", contextWindow:32000}]);
	assert.deepEqual(await cli(["discover"], unnamed), ["team/model"]);
	assert.equal(attempts.length, listed + 2);
	assert(attempts.slice(listed).every(req => req.path === "/tenant/v1/models" && !req.key));
	for (const identity of [{local:false,peer:false,user:"owner"},{local:true,peer:true,user:"owner"},{local:true,peer:false,user:"guest"}]) {
		for (const request of [{op:"routing-usage"} as const, {op:"routing-discover", ...unnamed} as const, connect]) {
			await assert.rejects(dispatchGateway(identity, request, "test", async()=>{ throw new Error("opened a channel") }, async()=>{ throw new Error("reached host operations") }),/owner/);
		}
	}
	// Exercise the host owner boundary and an already-open catalog when an administrator withdraws access.
	const { AccountStore } = await import("@neuve/runtime");
	const permission = join(process.env.HOME!, "organization.json");
	const pointer = join(AccountStore.neuveFolder(process.env.HOME!), "routing", "policy.json");
	const managed = { ...retried.config, policy: { ...enabled, defaultModel: endpointRef(testedAgain), automatic: [] } };
	writeFileSync(permission, JSON.stringify(managed), {mode:0o600});
	writeFileSync(pointer, JSON.stringify({version:1,managed:permission}));
	const readOnly = await client.request<RoutingView>({op:"routing"});
	assert.equal(readOnly.managed, true);
	assert.equal((await cli(["preview"],{task:{purpose:"chat"}}) as RouteDecision).source, "default");
	const previousRequests = attempts.length;
	for (const request of [
		{op:"routing-discover", ...discover, key},
		{op:"routing-discover", ...unnamed, details:true},
		{op:"routing-policy", version:readOnly.version, policy:before.config.policy},
		{op:"routing-preview", task:{purpose:"chat"}, policy:before.config.policy},
		{op:"routing-remove", version:readOnly.version, endpointId:endpoint.id},
		{...connect, version:readOnly.version},
	] as const) await assert.rejects(client.request(request), /administrator/);
	writeFileSync(permission, JSON.stringify({...managed,policy:{...managed.policy,allowedModels:[]}}));
	assert.equal((await cli(["preview"],{task:{purpose:"chat"}}) as RouteDecision).source, "hold");
	const again = () => catalog.completeSimple(selected,{messages:[{role:"user",content:"test",timestamp:Date.now()}]});
	assert.equal((await again()).stopReason, "error");
	assert.equal(attempts.length, previousRequests);

	// A running hosted worker retains the selected model between calls. Changing the allow-list
	// must take effect even before the next refresh and even if both endpoints remain configured.
	const other = {...testedAgain, id:"second"};
	const policyFor = (model: Endpoint) => ({
		...managed, endpoints:[testedAgain, other],
		policy:{...managed.policy,defaultModel:endpointRef(model),allowedModels:[endpointRef(model)]},
	});
	writeFileSync(permission, JSON.stringify(policyFor(testedAgain)));
	const hostedCatalog = installEndpoints(createModels(), undefined, true);
	const chosen = hostedCatalog.getModel(endpointRef(testedAgain).provider, testedAgain.modelId);
	assert(chosen);
	assert(!hostedCatalog.getModel(endpointRef(other).provider, other.modelId));
	const invoke = () => hostedCatalog.completeSimple(chosen,{messages:[{role:"user",content:"test",timestamp:Date.now()}]});
	assert.equal((await invoke()).stopReason, "stop");
	assert.equal(attempts.length, previousRequests + 1);
	writeFileSync(permission, JSON.stringify(policyFor(other)));
	assert.equal((await invoke()).stopReason, "error");
	refreshEndpoints(hostedCatalog);
	assert(!hostedCatalog.getModel(endpointRef(testedAgain).provider, testedAgain.modelId));
	assert(hostedCatalog.getModel(endpointRef(other).provider, other.modelId));
	assert.deepEqual(hostedModels().defaultModel, endpointRef(other));
	writeFileSync(permission, JSON.stringify(policyFor(testedAgain)));
	refreshEndpoints(hostedCatalog);
	assert(hostedCatalog.getModel(endpointRef(testedAgain).provider, testedAgain.modelId));
	writeFileSync(pointer, JSON.stringify(policyFor(testedAgain)));
	assert.throws(() => hostedModels(), /managed routing policy/);
	assert.equal((await invoke()).stopReason, "error");
	refreshEndpoints(hostedCatalog);
	assert.deepEqual(hostedCatalog.getModels(), []);
	assert.equal(attempts.length, previousRequests + 1);
	console.log("hosted routing passed");
	writeFileSync(pointer, JSON.stringify({version:1,managed:permission}));
	unlinkSync(permission);
	await assert.rejects(client.request({op:"routing"}), /required managed/);
	assert.equal((await again()).stopReason, "error");
	assert.equal(attempts.length, previousRequests + 1);
	const entries = readFileSync(join(home,"logs","host.jsonl"),"utf8");
	assert(entries.includes("routing.changed"));
	assert(!entries.includes(key));
	assert(!entries.includes("private response"));
	assert.equal(calls.externalFetch,0);
	console.log("routing passed");
} catch (error) {
	console.error(error);
	throw error;
} finally {
	client.close();
	await host.close();
	server.stop(true);
}
