import "./fixtures/memory-secrets";
import {afterEach, expect, spyOn, test} from "bun:test";
import {mkdir, mkdtemp, readFile, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {configure, bindConfiguredCatalog} from "../src/host-config";
import {configureRuntime} from "../src/runtime-hooks";
import {dispatchGateway} from "../src/gateway-extensions";
import {create as createCompute} from "../src/compute";
import * as client from "../src/client";
import {parseHostFrame} from "../src/host-frame";
import * as catalog from "../src/catalog";
import {open as openLog} from "../src/log";
import {saveCompute} from "../src/preferences";
import type {HostRequest} from "../src/protocol";

const item = {provider: "github", repo: "githubnext/ace", kind: "issue", number: 1, url: "https://github.com/githubnext/ace/issues/1"} as const;
const roots: string[] = [];
afterEach(async () => {
	configureRuntime({channelProvenance: false});
	for (const root of roots.splice(0)) await rm(root, {recursive: true, force: true});
});

async function setup(configured: boolean) {
	const root = await mkdtemp(join(tmpdir(), "create-"));
	roots.push(root);
	for (const name of ["home", "lanes", "project"]) await mkdir(join(root, name));
	for (const args of [["init", "-q", "-b", "main"], ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-q", "--allow-empty", "-m", "fixture"]]) {
		const result = Bun.spawnSync(["git", "-C", join(root, "project"), ...args]);
		if (result.exitCode !== 0) throw new Error(result.stderr.toString());
	}
	configure({home: join(root, "home"), lanes: join(root, "lanes"), user: "owner", port: 0, environment: {}, worker: [process.execPath]});
	await bindConfiguredCatalog();
	openLog("host");
	configureRuntime({channelProvenance: configured});
	return join(root, "project");
}

for (const [branch, prefix] of [["neuve/release", "neuve/release-2"], ["neuve/release/old-work", "neuve/release-2"], ["neuve/release-notes", "neuve/release"]] as const) {
	test(`native create chooses ${prefix} when ${branch} exists`, async () => {
		const project = await setup(false);
		const git = (...args: string[]) => {
			const result = Bun.spawnSync(["git", "-C", project, ...args]);
			if (!result.success) throw new Error(result.stderr.toString());
			return result.stdout.toString();
		};
		git("branch", branch);
		const refs = () => git("for-each-ref", "refs/heads/");
		const before = refs();
		const record = catalog.create(project, undefined, "release");
		expect(catalog.read(record.id)).toMatchObject({name: "release", prefix});
		expect(refs()).toBe(before);
	});
}

for (const configured of [false, true]) {
	test(`GitHub cloud create saves creation items without opening a local worker with provenance configured=${configured}`, async () => {
		const project = await setup(configured);
		for (const args of [
			["config", "user.name", "Fixture"],
			["config", "user.email", "fixture@example.invalid"],
			["remote", "add", "origin", `https://github.com/${item.repo}.git`],
		]) {
			expect(Bun.spawnSync(["git", "-C", project, ...args]).exitCode).toBe(0);
		}
		const url = "https://compute.example.invalid";
		saveCompute({enabled: true, url});
		const auth = spyOn(client, "hostedAuth").mockResolvedValue({});
		const initialize = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
			const request = new Request(input, init);
			const target = new URL(request.url);
			expect(target.origin).toBe(url);
			expect(target.pathname).toMatch(/^\/workspaces\/[a-f0-9]{16}\/init$/);
			expect(request.method).toBe("POST");
			return Response.json({});
		}, globalThis.fetch);
		const fetch = spyOn(globalThis, "fetch").mockImplementation(initialize);
		const calls: HostRequest[] = [];
		try {
			const value = await dispatchGateway({user: "owner", local: true, peer: false},
				{op: "create", project, cloud: true, items: [item]}, "cloud",
				async () => {throw new Error("cloud must not contact a local worker");},
				async request => {
					calls.push(request);
					if (request.op !== "create" || !request.cloud) throw new Error("Expected a cloud create request");
					return createCompute(request.project, request.model, request.name, request.items);
				});
			expect(calls).toEqual([{op: "create", project, cloud: true, items: [item]}]);
			const [saved] = catalog.list();
			expect(value).toMatchObject({id: saved?.id, compute: true, stopped: true});
			expect(saved?.items).toEqual([item]);
		} finally {
			fetch.mockRestore();
			auth.mockRestore();
		}
	});
}

test("the catalog keeps creation items for a reopened channel and its fork", async () => {
	const project = await setup(false);
	const record = catalog.create(project, undefined, "origin", undefined, [item]);
	await bindConfiguredCatalog();
	const reopened = catalog.read(record.id);
	expect(reopened.items).toEqual([item]);
	expect(catalog.fork(reopened, undefined).items).toEqual([item]);
});

test("the channel listing frame keeps creation items from a newer host and accepts listings without them", () => {
	const listing = {id: "channel", host: "host", name: "work", owner: "owner", project: "/project", created: 1, state: "dormant"};
	const channels = [{...listing, items: [item]}, {...listing, id: "older"}];
	expect(parseHostFrame(JSON.stringify({channels}))).toEqual({channels});
});

test("plain Ace GitHub create has no worker extension or worktree prerequisite and the ask follows", async () => {
	const project = await setup(false);
	const record = catalog.create(project, undefined, "native");
	const calls: HostRequest[] = [];
	let extensions = 0;
	const native = async (request: HostRequest) => {calls.push(request); return request.op === "create" ? record : "asked";};
	const connection = async (): Promise<never> => {extensions++; throw new Error("The channel extension is not configured");};
	const owner = {user: "owner", local: true, peer: false};
	expect(await dispatchGateway(owner, {op: "create", project, items: [item]}, "plain", connection, native)).toBe(record);
	expect(await dispatchGateway(owner, {op: "channel", channel: record.id, request: {op: "ask", author: "owner", text: "Start the issue"}}, "plain", connection, native)).toBe("asked");
	expect(extensions).toBe(0);
	expect(catalog.read(record.id).lane).toBeUndefined();
	expect(calls.map(call => call.op)).toEqual(["create", "channel"]);
});

for (const outcome of ["reject", "pending", "log failure"] as const) {
	test(`owner tailnet-web GitHub create and ask survive ${outcome} Neuve provenance`, async () => {
		const project = await setup(true);
		const logs = join(catalog.home, "logs");
		if (outcome === "log failure") await rm(logs, {recursive: true});
		const record = catalog.create(project, undefined, "native");
		const calls: HostRequest[] = [];
		let extensions = 0;
		const connection = async (): Promise<never> => {extensions++; if (outcome !== "pending") throw new Error("fixture unavailable provenance"); return new Promise<never>(() => {});};
		const native = async (request: HostRequest) => {calls.push(request); return request.op === "create" ? record : "asked";};
		const owner = {user: "owner", local: false, peer: false};
		expect(await dispatchGateway(owner, {op: "create", project, items: [item]}, "tailnet-web", connection, native)).toBe(record);
		expect(await dispatchGateway(owner, {op: "channel", channel: record.id, request: {op: "ask", author: "owner", text: "Start the issue"}}, "tailnet-web", connection, native)).toBe("asked");
		await Bun.sleep(0);
		if (outcome === "reject") {
			const warning = (await readFile(join(logs, "host.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
			expect(warning).toContainEqual(expect.objectContaining({level: "warn", event: "review.origin.failed", trace: "tailnet-web", error: "fixture unavailable provenance"}));
		}
		expect(extensions).toBe(1);
		expect(catalog.read(record.id).lane).toBeUndefined();
		expect(calls.map(call => call.op)).toEqual(["create", "channel"]);
	});
}
