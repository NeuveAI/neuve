import "./fixtures/memory-secrets";
import {expect, mock, spyOn, test} from "bun:test";
import {Database} from "bun:sqlite";
import {mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {applySqliteMigrations} from "@earendil-works/pi-durable/storage/sqlite";
import {openNodeSqliteDatabase} from "@earendil-works/pi-durable/storage/sqlite/node";
import {exportSnapshot, type Snapshot} from "@ace/channel/transfer";
import {configure, bindConfiguredCatalog} from "../src/host-config";
import {configureRuntime} from "../src/runtime-hooks";
import {dispatchGateway} from "../src/gateway-extensions";
import * as catalog from "../src/catalog";
import {projectId, type HostRequest} from "../src/protocol";
import type {HostRequest as GatewayRequest} from "../src/extension-protocol";
import {Connection} from "../src/client";
import type {Gateway} from "../src/gateway";
import {parseHostFrame} from "../src/host-frame";
import {startHost} from "../src/host";
import * as github from "../src/github";
import * as tailnet from "../src/tailnet";

test("plain nonlocal native creation retains native authorization and result", async () => {
	const root = await mkdtemp(join(tmpdir(), "dispatch-"));
	try {
		for (const name of ["home", "lanes", "project"]) await mkdir(join(root, name));
		const project = join(root, "project");
		const git = (...args: string[]) => {
			const result = Bun.spawnSync(["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-C", project, ...args]);
			if (result.exitCode) throw new Error(result.stderr.toString());
		};
		git("init", "-q", "-b", "main"); await writeFile(join(project, "a"), "a"); git("add", "a"); git("commit", "-qm", "fixture");
		const config = configure({home: join(root, "home"), lanes: join(root, "lanes"), user: "owner", port: 0, environment: {PATH: process.env.PATH || ""}, worker: [process.execPath]});
		await bindConfiguredCatalog();
		configureRuntime({host: {config, models: () => []}});
		const calls: HostRequest[] = [];
		const native = async (request: HostRequest) => {
			calls.push(request);
			if (request.op !== "create") throw new Error("unexpected native request");
			return catalog.create(project, request.model, request.name);
		};
		const connection = async (): Promise<never> => {throw new Error("no worker is needed for plain admission");};
		const owner = {user: "owner", local: false, peer: false};
		const created = await dispatchGateway(owner, {op: "create", project, name: "native"}, "test", connection, native);
		expect(calls).toEqual([{op: "create", project, name: "native"}]);
		expect(created).toMatchObject({owner: "owner", project});
		expect(catalog.read(catalog.find("native").id).lane).toBeUndefined();
		await expect(dispatchGateway({...owner, peer: true}, {op: "create", project}, "test", connection, async () => {throw new Error("native peer refusal");})).rejects.toThrow("native peer refusal");
		await expect(dispatchGateway(owner, {op: "create", project, lane: {name: "work", path: "/not-used"}}, "test", connection, native)).rejects.toThrow("authenticated local owner");
		const cloud = {nativeCloud: true};
		expect(await dispatchGateway(owner, {op: "create", project, cloud: true}, "test", connection, async () => cloud)).toBe(cloud);
		expect(calls).toHaveLength(1);
	} finally {await rm(root, {recursive: true, force: true});}
});

type WorkerCall = Parameters<Connection["request"]>;

function workerConnection(receive: (...call: WorkerCall) => Promise<unknown>) {
	const closed = Promise.withResolvers<void>();
	const worker = {
		async request(...call: WorkerCall) {
			const value = await receive(...call);
			if (call[0].op === "kill") closed.resolve();
			return value;
		},
		closed: closed.promise,
		close: closed.resolve,
	};
	return new Proxy(Connection.prototype, {get: (_target, property) => Reflect.get(worker, property)});
}

test("the gateway limits draft titles to readers with access and rechecks access after unsharing", async () => {
	const root = await mkdtemp(join(tmpdir(), "dispatch-shared-"));
	const machine = {name: "fixture", dns: "fixture.test", address: "::1", login: "owner"};
	const person = "teammate";
	const port = 31000;
	const page = {events: [], before: 21};
	const receive = mock(async (...call: WorkerCall) => call[0].op === "history" ? page : null);
	const open = spyOn(Connection, "open").mockImplementation(async () => workerConnection(receive));
	const serve = spyOn(Bun, "serve").mockImplementation(new Proxy(Bun.serve, {
		apply: () => ({hostname: "127.0.0.1", port, stop: async () => {}}),
	}));
	let snapshot: Snapshot | undefined;
	const fetchFixture = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input, init);
		const url = new URL(request.url);
		if (snapshot && request.url === `https://hosted.example/channels/${snapshot.channel}/transfer`) {
			const {action} = await request.json() as {action: string};
			if (action === "freeze") return Response.json({digest: snapshot.digest});
			if (action === "export") return Response.json(snapshot);
		}
		if (url.origin !== `http://[::1]:${port}` || !url.pathname.startsWith("/directory/")) {
			throw new Error(`Unexpected fixture fetch: ${url}`);
		}
		const directory = await import("../src/directory-server");
		return directory.handle(url.pathname.slice("/directory".length), request, {login: machine.login, host: machine.name}, () => {});
	}, globalThis.fetch);
	const mocks: {mockRestore(): void}[] = [open, serve, spyOn(globalThis, "fetch").mockImplementation(fetchFixture),
		spyOn(await import("../src/catalog-watch"), "watchCatalog").mockReturnValue({ready: Promise.resolve(), close: async () => {}}),
		spyOn(tailnet, "self").mockResolvedValue(machine),
		spyOn(tailnet, "peers").mockResolvedValue([]),
		spyOn(tailnet, "watch").mockReturnValue(() => {}),
		spyOn(tailnet, "certificate").mockRejectedValue(new Error("Fixture has no TLS certificate")),
		spyOn(github, "login").mockReturnValue(undefined),
	];
	const previousDirectory = process.env.ACE_DIRECTORY;
	delete process.env.ACE_DIRECTORY;
	let host: Awaited<ReturnType<typeof startHost>> | undefined;
	let closePeer: (() => void | Promise<void>) | undefined;
	try {
		for (const name of ["home", "lanes", "project"]) await mkdir(join(root, name));
		const project = await realpath(join(root, "project"));
		host = await startHost({
			config: {home: join(root, "home"), lanes: join(root, "lanes"), user: machine.login, port: 0,
				environment: {PATH: process.env.PATH || ""}, worker: [process.execPath]},
			models: () => [],
		});
		const lobby = await import("../src/lobby");
		mocks.push(spyOn(lobby, "update").mockImplementation(() => {}),
			spyOn(lobby, "published").mockImplementation(() => {}));
		const handler = serve.mock.calls[0]?.[0].websocket;
		const {message, open: connected, close} = handler ?? {};
		if (!message || !connected || !close) throw new Error("Gateway did not register its WebSocket handler");
		type Client = NonNullable<NonNullable<Parameters<Gateway["server"]["upgrade"]>[1]>["data"]>;
		let id = 0;
		const socket = (user: string, peer: boolean, local = !peer) => {
			const send = mock((frame: string) => frame.length);
			const data: Client = {user, peer, local, disconnected: new AbortController(),
				channels: new Map(), remotes: new Map(), terminals: new Map(), pulls: new Map(), readable: new Map()};
			const connection = {data, send, readyState: WebSocket.OPEN};
			return {connection, async request(request: GatewayRequest) {
				const requestId = ++id;
				await Reflect.apply(message, handler, [connection, JSON.stringify({id: requestId, ...request})]);
				return send.mock.calls.map(([frame]) => parseHostFrame(frame))
					.find(frame => "id" in frame && frame.id === requestId && "ok" in frame);
			}};
		};
		const owner = socket(machine.login, false);
		const peer = socket(person, true);
		await Reflect.apply(connected, handler, [peer.connection]);
		closePeer = () => Reflect.apply(close, handler, [peer.connection, 1000, ""]);

		// The owner's other device can open a project without launching a dialog on the host.
		const other = socket(machine.login, false, false);
		const projects = await import("../src/projects");
		const prompt = spyOn(projects, "pickFolder").mockRejectedValue(new Error("Unexpected native dialog"));
		mocks.push(prompt);
		const pick = {op: "folder-pick", path: project} as const;
		const folders = {op: "folders", path: project} as const;
		expect(await other.request(pick)).toMatchObject({ok: true, value: false});
		expect(await other.request(folders)).toMatchObject({ok: true, value: {path: project, folders: []}});
		expect(await other.request({op: "project-open", path: project})).toMatchObject({ok: true, value: {path: project}});
		for (const denied of [peer, socket(machine.login, true), socket(person, false, false)]) {
			expect(await denied.request(pick)).toMatchObject({ok: false});
			expect(await denied.request(folders)).toMatchObject({ok: false});
		}
		expect(prompt).not.toHaveBeenCalled();
		expect(await owner.request({op: "settings"})).toMatchObject({ok: true, value: {canManageSandboxes: true}});
		expect(await other.request({op: "settings"})).toMatchObject({ok: true, value: {canManageSandboxes: false}});
		expect(await other.request({op: "vm-storage"})).toMatchObject({ok: false});
		expect(await other.request({op: "vm-configure", enabled: false})).toMatchObject({ok: false});

		const items = [{provider: "github", repo: "fixture/project", kind: "issue", number: 1, url: "https://github.com/fixture/project/issues/1"}] as const;
		const channel = catalog.create(project, undefined, undefined, undefined, [...items]).id;
		const drafts = [{chat: 1, id: "plan", title: "Plan for the shared project"}];
		const plans = {branches: ["work"], waiting: true, drafts};
		catalog.plans(channel, plans);
		const share = {op: "project-share", project: projectId(machine.name, project), person, shared: true} satisfies HostRequest;
		const team = await import("../src/directory-server");
		const folder = join(await realpath(root), "team's directory");
		await mkdir(folder);
		const unrelated = join(folder, "directory.sqlite");
		await writeFile(unrelated, "unrelated");
		const serveHere = {op: "directory-serve", serve: true, folder} as const;
		expect(await peer.request(serveHere)).toMatchObject({ok: false});
		expect(await owner.request(serveHere)).toMatchObject({ok: true});
		expect(team.status(true).storageFolder).toBe(folder);
		expect(team.status(false)).not.toHaveProperty("storageFolder");
		expect((await realpath(join(root, "home", "directory.sqlite"))).startsWith(folder + "/Neuve team-")).toBe(true);
		expect(await owner.request(share)).toMatchObject({ok: true});
		const channels = {op: "channels"} as const;
		for (const reader of [owner, peer]) {
			expect(await reader.request(channels)).toMatchObject({ok: true, value: [{id: channel, plans}]});
		}
		expect(await socket("unshared", true).request(channels)).toMatchObject({ok: true, value: []});
		await (await import("../src/directory")).refresh();
		const published = await team.handle("/", new Request("http://fixture/directory/"),
			{login: "unshared", host: "unshared"}, () => {});
		expect(published.ok).toBe(true);
		const directoryRow = await published.json() as {channels: {plans: object}[]};
		expect(directoryRow).toMatchObject({channels: [{id: channel, plans: {branches: ["work"], waiting: true}}]});
		expect(directoryRow.channels[0]!.plans).not.toHaveProperty("drafts");
		const pushed = peer.connection.send.mock.calls.map(([frame]) => parseHostFrame(frame))
			.filter(frame => "channels" in frame).at(-1);
		expect(pushed).toMatchObject({channels: [{id: channel, plans}]});
		const remote = await openNodeSqliteDatabase(join(root, "remote.sqlite"));
		try {
			await applySqliteMigrations(remote);
			snapshot = await exportSnapshot(remote, channel);
		} finally { await remote.close(); }
		catalog.write({...catalog.read(channel), hosted: "https://hosted.example"});
		const hosted = await owner.request(channels);
		expect(hosted).toMatchObject({ok: true, value: [{id: channel, plans: {branches: ["work"], waiting: true}}]});
		expect(hosted).not.toHaveProperty("value.0.plans.drafts");
		mocks.push(spyOn(await import("../src/client"), "hostedAuth").mockResolvedValue({}));
		expect(await owner.request({op: "move", channel, target: "local"})).toMatchObject({ok: true});
		const moved = await owner.request(channels);
		expect(moved).toMatchObject({ok: true, value: [{id: channel, items, plans: {branches: ["work"], waiting: true}}]});
		expect(moved).not.toHaveProperty("value.0.plans.drafts");
		const previous = team.status(true).shares;
		expect(previous).toMatchObject([{ person, project: share.project }]);
		const move = {op: "directory-storage", folder: null} as const;
		expect(await peer.request(move)).toMatchObject({ok: false});
		expect(await other.request(move)).toMatchObject({ok: false});
		expect(await owner.request({...move, folder: join(root, "missing")})).toMatchObject({ok: false});
		const activeFile = await realpath(join(root, "home", "directory.sqlite"));
		// Taking the drive offline needs the idle server to release its SQLite connection.
		{
			using maintenance = new Database(activeFile, {readwrite: true});
			maintenance.run("PRAGMA locking_mode = EXCLUSIVE");
			expect(maintenance.query("SELECT person FROM shares").all()).toEqual([{person}]);
		}
		await rename(activeFile, activeFile + ".original");
		try {
			await writeFile(activeFile, "replacement");
			expect(team.status(true).storageError).toContain("file changed");
			expect(await owner.request(move)).toMatchObject({ok: false});
			expect(await owner.request({op: "directory-serve", serve: false})).toMatchObject({ok: false});
			expect(await readFile(activeFile, "utf8")).toBe("replacement");
		} finally {
			await rename(activeFile + ".original", activeFile);
		}
		const disconnect = {op: "directory-serve", serve: false, forgetMissing: true} as const;
		await rename(folder, folder + ".offline");
		try {
			expect(team.status(true)).toMatchObject({ serving: true, storageFolder: folder, storageError: expect.any(String), storageMissing: true });
			expect(team.status(false)).not.toHaveProperty("storageMissing");
			expect(await peer.request(disconnect)).toMatchObject({ok: false});
			expect(await owner.request({op: "directory-serve", serve: false})).toMatchObject({ok: false});
			expect(await owner.request(move)).toMatchObject({ok: false});
			expect(await owner.request({op: "directory-serve", serve: true})).toMatchObject({ok: false});
		} finally {
			await rename(folder + ".offline", folder);
		}
		expect(await owner.request(disconnect)).toMatchObject({ok: false});
		expect(team.status(true)).toMatchObject({storageFolder: folder, shares: previous});
		const base = join(root, "home", "directory.sqlite");
		await writeFile(base + "-wal", "old log");
		expect(await owner.request(move)).toMatchObject({ok: true});
		expect(team.status(true)).toMatchObject({storageFolder: null, shares: previous});
		await expect(realpath(activeFile)).rejects.toMatchObject({code: "ENOENT"});
		expect((await readdir(join(root, "home"))).filter(name => name.startsWith("Neuve team-"))).toEqual([]);
		expect(await owner.request({...move, folder})).toMatchObject({ok: true});
		await expect(readFile(base + "-wal")).rejects.toThrow();
		expect(team.status(true)).toMatchObject({storageFolder: folder, shares: previous});
		expect(await readFile(unrelated, "utf8")).toBe("unrelated");
		const first = {op: "history", before: 41, turns: 20} satisfies Extract<HostRequest, {op: "channel"}>["request"];
		expect(await peer.request({op: "channel", channel, request: first})).toMatchObject({ok: true, value: page});
		for (const author of ["agent@7", "teammate"]) {
			expect(await owner.request({op: "channel", channel, request: {op: "kill", author}})).toMatchObject({ok: true});
		}
		expect(await peer.request({op: "channel", channel, request: {op: "stop", author: "agent@7"}})).toMatchObject({ok: true});
		const running = spyOn(Connection, "running");
		try {
			for (const author of ["agent@7", "teammate"]) {
				const {id} = catalog.create(project);
				running.mockResolvedValueOnce(workerConnection(receive));
				expect(await owner.request({op: "archive", channel: id, archived: true, author})).toMatchObject({ok: true});
				running.mockResolvedValueOnce(workerConnection(receive));
				expect(await owner.request({op: "delete", channel: id, author})).toMatchObject({ok: true});
			}
		} finally {
			running.mockRestore();
		}

		expect(await owner.request({...share, shared: false})).toMatchObject({ok: true});
		expect(await peer.request({op: "channel", channel, request: {...first, before: 21}}))
			.toMatchObject({ok: false, error: "You don't have access to this channel's project"});
		expect(receive.mock.calls.map(([request]) => request)).toEqual([
			first,
			{op: "kill", author: "agent@7"},
			{op: "kill", author: "owner"},
			{op: "stop", author: "teammate"},
			{op: "kill", author: "agent@7"},
			{op: "kill", author: "agent@7"},
			{op: "kill", author: "owner"},
			{op: "kill", author: "owner"},
		]);
		for (const request of [
			{op: "ask", author: "owner", text: "Storage", attended: true},
			{op: "approval-answer", author: "owner", chat: 1, requestId: "storage", decision: "allow"},
		] as const) {
			for (const client of [owner, other, socket(person, false)]) {
				if (request.op === "approval-answer") client.connection.data.readable.set(`${channel}:${request.chat}`, new Set([request.requestId]));
				expect(await client.request({op: "channel", channel, request})).toMatchObject({ok: true});
				const [sent, , , origin] = receive.mock.calls.at(-1)!;
				expect(sent).toMatchObject({ ...request, author: client.connection.data.user });
				expect(origin?.localOwner).toBe(client === owner ? true : undefined);
			}
		}
		const saved = await realpath(base);
		await rename(folder, folder + ".offline");
		try {
			expect(await owner.request(disconnect)).toMatchObject({ok: true});
			expect(team.isServing()).toBe(false);
			expect(await owner.request({ op: "directory-serve", serve: true })).toMatchObject({ok: true});
			expect(team.status(true)).toMatchObject({serving: true, storageFolder: null, shares: []});
		} finally {
			await rename(folder + ".offline", folder);
		}
		expect((await readFile(saved)).length).toBeGreaterThan(0);
		expect(await readFile(unrelated, "utf8")).toBe("unrelated");

		// A listing can still be waiting on Git when the host gives up its home.
		await closePeer();
		closePeer = undefined;
		const reading = Promise.withResolvers<void>();
		let finished = false;
		mocks.push(spyOn(Connection, "running").mockResolvedValue(undefined),
			spyOn(projects, "list").mockImplementationOnce(async () => {
				reading.resolve();
				await new Promise<void>(resolve => setImmediate(resolve));
				finished = true;
				return [];
			}));
		Reflect.apply(connected, handler, [owner.connection]);
		await reading.promise;
		Reflect.apply(close, handler, [owner.connection, 1000, ""]);
		await host.close();
		expect(finished).toBe(true);
	} finally {
		try {
			await closePeer?.();
			await host?.close();
			if (host) (await import("../src/directory-server")).remove();
		} finally {
			for (const spy of mocks) spy.mockRestore();
			if (previousDirectory !== undefined) process.env.ACE_DIRECTORY = previousDirectory;
			await rm(root, {recursive: true, force: true});
		}
	}
}, 20_000);
