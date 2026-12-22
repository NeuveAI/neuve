import "./fixtures/memory-secrets";
import * as keys from "../src/keys";
import * as runtime from "../src/runtime-hooks";
import * as store from "@neuve/runtime/routing-store";
import { emptyRouting, endpointRef, type Endpoint } from "@neuve/runtime/routing";
import { routingRequest } from "../src/routing";
import {expect, spyOn, test} from "bun:test";
import {createModels, fauxProvider} from "@earendil-works/pi-ai";
import {mkdir, mkdtemp, rm, writeFile} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {config} from "../src/config";
import {configure, bindConfiguredCatalog} from "../src/host-config";
import {configureRuntime} from "../src/runtime-hooks";
import {extendModels} from "../src/model-availability";
import {checkModel, setModel, settings} from "../src/settings";
import {defaultModel, models} from "../src/manage";
import {preference} from "../src/preferences";

test("the dashboard and default model picker offer only connected servers that can run agents", async () => {
	const root = await mkdtemp(join(tmpdir(), "models-"));
	const previous = { settings: config.settings, model: config.model };
	try {
		config.settings = root;
		config.model = undefined;
		const server: Endpoint = {
			id: "studio", modelId: "team/model", baseUrl: "https://studio.example/v1", auth: "none", location: "remote",
			contextWindow: 32768, maxOutputTokens: 4096,
			verified: { at: "2026-12-10T00:00:00Z", tools: true, usage: true, structured: false, modelId: "team/model" },
		};
		const text = { ...server, id: "text", verified: { ...server.verified!, tools: false } };
		const routing = { ...emptyRouting(), endpoints: [server, text] };
		using read = spyOn(store, "readRouting").mockReturnValue(routing);
		for (const choices of [await models(), (await settings()).models]) {
			expect(choices).toContainEqual(expect.objectContaining(endpointRef(server)));
			expect(choices).not.toContainEqual(expect.objectContaining(endpointRef(text)));
		}
		await expect(checkModel(endpointRef(text))).rejects.toThrow("agent");
	} finally {
		Object.assign(config, previous);
		await rm(root, {recursive: true, force: true});
	}
});

test("configured subscription identity reaches native preference admission and settings without inventing a provider key", async () => {
	const root = await mkdtemp(join(tmpdir(), "models-"));
	try {
		await mkdir(join(root, "h")); await mkdir(join(root, "l"));
		const configured = {provider: "openai", modelId: "configured-subscription-model"};
		configure({home: join(root, "h"), lanes: join(root, "l"), user: "owner", port: 0, environment: {}, worker: [process.execPath], model: configured});
		await bindConfiguredCatalog();
		expect(await models()).toContainEqual(configured);
		await checkModel(configured); await setModel(configured);
		expect(preference()).toEqual(configured);
		const shown = await settings();
		expect(shown.models).toContainEqual(configured);
		expect(shown.providers.find((provider) => provider.id === "openai")?.source).toBe("missing");
		await expect(checkModel({provider: "openai", modelId: "unknown"})).rejects.toThrow("no model named unknown");
		const native = {provider: "openai", modelId: "native-key-model"};
		configureRuntime({modelAvailability: () => [configured, native]});
		expect(await extendModels(Promise.resolve([native, {provider: "anthropic", modelId: "other-native"}]))).toEqual([native, {provider: "anthropic", modelId: "other-native"}, configured]);
		// A managed sign-in and native key can list the same model under distinct provider IDs.
		const managed = {provider: "account:openai", modelId: native.modelId, account: "openai"};
		configureRuntime({modelAvailability: () => [managed]});
		const listed = await extendModels(Promise.resolve([native]));
		expect(listed).toEqual([native, managed]);
		const pick = {provider: managed.provider, modelId: managed.modelId};
		await setModel(pick, listed);
		expect(preference()).toEqual(pick);
		configureRuntime({modelAvailability: () => []});
		await expect(extendModels(Promise.reject(new Error("native credentials failed")))).rejects.toThrow("native credentials failed");
	} finally {await rm(root, {recursive: true, force: true});}
});

// Why: an account's models (codex/<id>, claude/<id>) are not one of pi's providers, and only the
// running host lists them. Choosing one as a channel's model or the default must check it against
// that list, as the channel resolves it, and still refuse a model or provider nobody lists.
test("an account's model is accepted from the host's list, and an unknown one is still refused", async () => {
	const root = await mkdtemp(join(tmpdir(), "models-"));
	try {
		await mkdir(join(root, "h")); await mkdir(join(root, "l"));
		configure({home: join(root, "h"), lanes: join(root, "l"), user: "owner", port: 0, environment: {}, worker: [process.execPath]});
		await bindConfiguredCatalog();
		configureRuntime({modelAvailability: () => []});
		const account = {provider: "codex", modelId: "gpt-6.2-sol"};
		const host = [account];
		await checkModel(account, host);
		await setModel(account, host);
		expect(preference()).toEqual(account);
		await expect(checkModel({provider: "codex", modelId: "none"}, host)).rejects.toThrow("codex has no model named none.");
		await expect(checkModel({provider: "nobody", modelId: "x"}, host)).rejects.toThrow("There's no model provider or signed-in account named nobody.");
		// Without the host's list (no workspace running), the account is not known here.
		await expect(checkModel(account)).rejects.toThrow("neuve auth status codex --check");
	} finally {await rm(root, {recursive: true, force: true});}
});

// The last selected default may belong to a managed account, even when the native catalogue has keys.
test("the host uses the saved default from the worker catalogue and falls back if it disappears", async () => {
	const root = await mkdtemp(join(tmpdir(), "model-default-"));
	try {
		await mkdir(join(root, "h")); await mkdir(join(root, "l"));
		configure({home: join(root, "h"), lanes: join(root, "l"), user: "owner", port: 0, environment: {}, worker: [process.execPath]});
		const catalogue = createModels();
		const first = {provider: "test-native", modelId: "first"};
		const account = {provider: "test-account", modelId: "preferred"};
		for (const ref of [first, account]) {
			catalogue.setProvider(fauxProvider({provider: ref.provider, models: [{id: ref.modelId}]}).provider);
		}
		await setModel(account, [first, account]);
		expect(await defaultModel(catalogue)).toEqual(account);
		catalogue.deleteProvider(account.provider);
		expect(await defaultModel(catalogue)).toEqual(first);
	} finally {await rm(root, {recursive: true, force: true});}
});

test("a usable ACE_MODEL takes precedence over an invalid saved default", async () => {
	const root = await mkdtemp(join(tmpdir(), "model-override-"));
	const previous = {settings: config.settings, model: config.model};
	try {
		config.settings = root;
		await writeFile(join(root, "settings.json"), JSON.stringify({model: {provider: "incomplete"}}));
		const catalogue = createModels();
		catalogue.setProvider(fauxProvider({provider: "test-native", models: [{id: "available"}]}).provider);
		config.model = "test-native/available";
		expect(await defaultModel(catalogue)).toEqual({provider: "test-native", modelId: "available"});
		config.model = "test-native/missing";
		await expect(defaultModel(catalogue)).rejects.toThrow("The default model in Neuve settings is invalid");
	} finally {
		Object.assign(config, previous);
		await rm(root, {recursive: true, force: true});
	}
});

test("a native listing failure leaves workspace routes usable without exposing the failed credential", async () => {
	const root = await mkdtemp(join(tmpdir(), "models-"));
	const previous = { settings: config.settings, model: config.model };
	try {
		config.settings = root;
		config.model = undefined;
		const native = createModels();
		native.setProvider(fauxProvider({ provider: "offline", models: [{ id: "absent" }] }).provider);
		const account = { provider: "account:workspace", modelId: "preferred" };
		using failed = spyOn(native, "getAvailable").mockRejectedValue(new Error("private credential error"));
		using settled = spyOn(keys, "settled").mockReturnValue({models: native, waiting: () => false});
		using settings = spyOn(store, "routingSettings").mockReturnValue({config: emptyRouting(), managed: false});
		using hooks = spyOn(runtime, "runtimeHooks").mockReturnValue({ host: {
			config: {}, models: () => [],
			routing: {
				chat: () => [account], defaultModel: () => account, reviewModels: () => [],
				previewReview: () => { throw new Error("Unexpected review"); },
			},
		} });
		const view = await routingRequest({op: "routing"}, () => {});
		expect(view).toMatchObject({
			models: [{...account, available: true}],
			warnings: [expect.stringContaining("providers")],
		});
		expect(JSON.stringify(view)).not.toContain("private credential");
		const preview = await routingRequest({op: "routing-preview", task: {purpose: "chat"}}, () => {});
		expect(preview).toMatchObject({model: account});
	} finally {
		Object.assign(config, previous);
		await rm(root, {recursive: true, force: true});
	}
});
