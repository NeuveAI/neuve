import "./fixtures/memory-secrets";
import type { ModelOption } from "@ace/channel";
import type { ApprovalRequest } from "@ace/channel/protocol";
import { afterEach, expect, spyOn, test } from "bun:test";
import { once } from "node:events";
import { createServer, type Socket as WorkerSocket } from "node:net";
import { mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import type WebSocket from "ws";
import type { Step } from "./worker";
import * as catalog from "../src/catalog";
import { Connection } from "../src/client";
import { startHost, type HostedPrincipal } from "../src/host";
import { hostedApprovals } from "../src/hosted-access";
import { parseHostFrame } from "../src/host-frame";
import type { HostFrame, Listing, Project, VmStorage } from "../src/protocol";
import { testTemporaryDirectory } from "./fixtures/temporary";
import { until } from "../../../packages/channel/tests/helpers";

const Socket: typeof WebSocket = createRequire(import.meta.url)("../node_modules/ws/index.js");
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});

async function browser(origin: string, cookie: string) {
	const socket = new Socket(origin.replace("http:", "ws:") + "/ws", { headers: { cookie } });
	const frames: HostFrame[] = [];
	socket.on("message", data => frames.push(parseHostFrame(data.toString())));
	const closed = once(socket, "close");
	cleanup.push(async () => { socket.close(); await closed; });
	await once(socket, "open");
	let next = 0;
	async function frame(matches: (value: HostFrame) => boolean) {
		const signal = AbortSignal.timeout(15_000);
		while (!frames.some(matches)) await once(socket, "message", { signal });
		return frames.find(matches)!;
	}
	async function send(request: object) {
		const id = ++next;
		socket.send(JSON.stringify({ id, ...request }));
		const reply = await frame(value => "id" in value && value.id === id && "ok" in value);
		if (!("ok" in reply)) throw new Error("Missing reply");
		return reply;
	}
	return {
		frames, frame, send, closed,
		async value<T>(request: object): Promise<T> {
			const reply = await send(request);
			if (!reply.ok) throw new Error(reply.error);
			return reply.value as T;
		},
	};
}

const teamModel = { provider: "faux", modelId: "coder" };
function models(defaultModel = teamModel, models: ModelOption[] = [{ ...defaultModel, efforts: ["off"], account: "private account" }]) {
	return { defaultModel, models };
}

async function fixture(available: () => ReturnType<typeof models> = models, steps?: Step[], login?: "oidc", retire = false) {
	const root = await realpath(await mkdtemp(join(testTemporaryDirectory(), "hg-")));
	cleanup.push(() => rm(root, { force: true, recursive: true }));
	const [home, project, lanes, isolates, app, bin] = ["h", "private-checkout", "lanes", "isolates", "app", "bin"].map(dir => join(root, dir));
	await Promise.all([home, project, lanes, isolates, app, bin].map(dir => mkdir(dir)));
	await mkdir(join(app, "assets"));
	await writeFile(join(app, "index.html"), "signed-out shell");
	await writeFile(join(app, "assets/main.js"), "public script");
	await writeFile(join(root, "private"), "not public");
	const script = join(root, "responses.json");
	if (steps) {
		await writeFile(script, JSON.stringify(steps));
		await writeFile(`${script}.cursor`, "0");
	}
	await symlink(join(root, "private"), join(app, "assets/escape"));
	for (const args of [["init", "-q", "-b", "main"], ["commit", "--allow-empty", "-qm", "initial"]]) {
		const git = Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-C", project, ...args], {
			env: { PATH: process.env.PATH, HOME: root },
		});
		expect(git.exitCode, git.stderr.toString()).toBe(0);
	}
	// The real worker may enumerate leftover VMs but cannot start a VM in this test.
	await writeFile(join(bin, "container"), "#!/bin/sh\n[ \"$1\" = list ] && echo '[]'\n", { mode: 0o700 });
	await writeFile(join(bin, "docker"), "#!/bin/sh\n[ \"$2\" = ps ]\n", { mode: 0o700 });
	const sessions = new Map<string, HostedPrincipal>();
	function signIn(user: string, github?: string, teamOwner?: true) {
		const cookie = `session=${crypto.randomUUID()}`;
		const revoke = new AbortController();
		const identity = { user, ...(teamOwner ? { teamOwner } : {}), ...(github ? { github } : {}), valid: () => sessions.has(cookie), revoked: revoke.signal };
		sessions.set(cookie, identity);
		return { cookie, expire: () => sessions.delete(cookie), revoke: () => { sessions.delete(cookie); revoke.abort(); } };
	}
	const people: Record<string, string> = login ? { "oidc-opaque": "Casey Lee" } : { "user-300": "offline-teammate" };
	const launch = () => startHost({
		config: {
			home, app, isolates, hosted: true, lanes, user: "service", port: 0,
			environment: { PATH: `${bin}:${process.env.PATH}`, HOME: home, TMPDIR: root, NEUVE_TEST_SCRIPT: script },
			worker: [...(retire ? ["/usr/bin/env", `NEUVE_TEST_RETIRE_NOW=${join(root, "retire")}`] : []), process.execPath, "--no-env-file",
				"--preload", process.env.NEUVE_TEST_PRELOAD!,
				...(steps ? ["--preload", join(import.meta.dir, "fixtures/hosted-approvals.ts")] : []),
				join(import.meta.dir, "worker.ts")],
		},
		async reviewSettings(change) {
			return { deadline: change?.key === "review.deadline" ? change.value : 10, prepare: false, hybridSearch: false, hybridAvailable: false };
		},
		models: available,
		hosted: {
			origin: "https://team.example", port: 0, project,
			...(login ? { login } : {}),
			people: () => people,
			async authorize(request) {
				if (request.headers.has("x-test-auth-error")) throw new Error("Cannot read /private/hosted-settings.json");
				if (new URL(request.url).pathname === "/auth/login") return new Response("sign in");
				if (request.headers.has("origin")) return new Response(null, { status: 403, headers: { "X-Neuve-User": "unverified", "X-Neuve-Team": "owner" } });
				return sessions.get(request.headers.get("cookie") ?? "");
			},
		},
	});
	const host = await launch();
	cleanup.push(() => host.close());
	const origin = `http://127.0.0.1:${host.hostedPort}`;
	async function restart() {
		await host.close();
		const next = await launch();
		cleanup.push(() => next.close());
		return `http://127.0.0.1:${next.hostedPort}`;
	}
	return { root, project, app, host, origin, signIn, restart, people };
}

test("hosted approvals project the same files in the card and raw details without editing the grant", () => {
	const principal = { user: "member", revoked: new AbortController().signal, valid: () => true };
	const session = { principal, checkout: "/repo", project: { path: "workspace", name: "Team" } };
	const common = { callId: "call", openedAt: 1, state: { kind: "open" } } as const;
	const requests = (root: string, lane: string): ApprovalRequest[] => [{
		...common, requestId: "edit", work: "file-change",
		asked: { kind: "file-change", changes: [{ kind: "update", path: root + "/a", newPath: lane + "/b", diff: "/repo/a" }] },
		input: { changes: [{ path: root + "/a", kind: { type: "update", move_path: lane + "/b" }, diff: "/repo/a" }] },
	}, {
		...common, requestId: "files", work: "tool",
		asked: { kind: "wider-access", folder: root, network: null, reason: "/repo/a",
			paths: [{ access: "write", target: { kind: "glob", pattern: lane + "/*" } },
				{ access: "read", target: { kind: "path", path: root + "/a" } }] },
		input: { cwd: root, permissions: { fileSystem: { read: [root + "/a", "/repo-other/a"], write: [lane],
			entries: [{ access: "write", path: { type: "glob_pattern", pattern: lane + "/*" } }] } },
			command: "/repo/command", reason: "/repo/a", metadata: { path: "/repo/a" } },
	}];
	const original = requests("/repo", "/lanes/topic");
	expect(hostedApprovals(session, "/lanes", original)).toEqual(requests("workspace", "workspace/topic"));
	expect(original).toEqual(requests("/repo", "/lanes/topic"));
});

test("the public listener only serves the app shell and static assets before authentication", async () => {
	const { origin, app, host, signIn } = await fixture();
	expect(host.hostedPort).not.toBe(host.port);
	const get = (path: string, headers?: Record<string, string>) => fetch(origin + path, { headers });
	expect(await (await get("/")).text()).toBe("signed-out shell");
	expect(await (await get("/assets/main.js")).text()).toBe("public script");
	for (const name of ["favicon.svg", "icon-180.png", "icon-192.png", "icon-512.png", "icon-maskable-512.png", "manifest.webmanifest"]) {
		await writeFile(join(app, name), name);
		const response = await get("/" + name);
		expect(response.status).toBe(200);
		expect(await response.text()).toBe(name);
	}
	await rm(join(app, "favicon.svg"));
	await symlink(join(app, "index.html"), join(app, "favicon.svg"));
	expect((await get("/favicon.svg")).status).toBe(404);
	for (const name of ["icon-999.png", "icon-512.png.backup", "manifest.json", "other.svg"]) {
		await writeFile(join(app, name), "private");
		expect((await get("/" + name)).status).toBe(401);
	}
	expect(await (await get("/auth/login")).text()).toBe("sign in");
	for (const path of ["/assets/escape", "/assets/%2e%2e%2Fprivate", "/files/private", "/health", "/directory", "/review"]) {
		expect((await get(path)).ok).toBe(false);
	}
	const { cookie } = signIn("user-100", "teammate");
	const owner = signIn("github-42", "Owner", true);
	expect((await get("/ws", { cookie: owner.cookie })).headers.get("X-Neuve-Team")).toBe("owner");
	expect((await get("/", { cookie: owner.cookie })).headers.get("X-Neuve-Team")).toBeNull();
	expect((await get("/private", { origin: "https://untrusted.invalid" })).headers.get("X-Neuve-Team")).toBeNull();
	owner.expire();
	for (const [headers, status] of [
		[{ authorization: `Bearer ${host.token}` }, 401],
		[{ cookie: owner.cookie }, 401],
		[{ cookie, "X-Neuve-Team": "owner" }, 200],
		[{ cookie, origin: "https://untrusted.invalid" }, 403],
		[{ cookie: signIn("agent@chat", "agent").cookie }, 403],
		[{ cookie: signIn("service", "owner").cookie }, 403],
		[{ cookie }, 200],
	] as const) {
		const response = await get("/ws", headers);
		expect(response.status).toBe(status);
		expect(response.headers.get("X-Neuve-Hosted")).toBe("1");
		expect(response.headers.get("X-Neuve-Login")).toBeNull();
		expect(response.headers.get("X-Neuve-Team")).toBeNull();
		expect(response.headers.get("X-Neuve-User")).toBe(status === 200 ? "user-100" : null);
	}
	for (const path of ["/callback", "/health", "/directory", "/review", "/files/alien", "/images/alien"]) {
		expect((await get(path, { cookie })).status).toBe(404);
	}
	const forged = new Socket(origin.replace("http:", "ws:") + "/ws", ["ace", `ace-token.${host.token}`]);
	forged.on("error", () => {});
	const [, denied] = await once(forged, "unexpected-response");
	expect(denied.statusCode).toBe(401);
	denied.resume();
	forged.terminate();
});

test("the hosted probe identifies OpenID Connect without treating a person's display label as a GitHub login", async () => {
	const { origin, signIn } = await fixture(models, undefined, "oidc");
	const { cookie } = signIn("oidc-opaque");
	for (const headers of [{}, { cookie }, { origin: "https://untrusted.invalid" }, { "x-test-auth-error": "1" }]) {
		const response = await fetch(origin + "/ws", { headers });
		expect(response.headers.get("X-Neuve-Login")).toBe("oidc");
		expect(response.headers.get("X-Neuve-Team")).toBeNull();
	}
	for (const path of ["/", "/auth/login", "/assets/main.js", "/files/private"]) {
		expect((await fetch(origin + path)).headers.get("X-Neuve-Login")).toBeNull();
	}
	const client = await browser(origin, cookie);
	expect(await client.value({ op: "hello" })).toEqual({ user: "oidc-opaque", hosted: true, host: "team.example" });
	expect(client.frames).toContainEqual({ people: { "oidc-opaque": "Casey Lee" } });
});

test("only the local operator can read and change review settings, one supported option at a time", async () => {
	const { origin, host, signIn } = await fixture();
	const operator = await browser(`http://127.0.0.1:${host.port}`, `ace-${host.port}=${host.token}`);
	const read = { op: "review-settings" };
	const save = { ...read, change: { key: "review.deadline", value: 16 } };
	for (const cookie of [signIn("user-100", "alice", true).cookie, signIn("user-200", "bob").cookie]) {
		const person = await browser(origin, cookie);
		for (const request of [read, save])
			expect(await person.send(request)).toMatchObject({ ok: false, error: "This action is unavailable in the hosted workspace." });
	}
	expect(await operator.value(read)).toMatchObject({ deadline: 10 });
	expect(await operator.value(save)).toMatchObject({ deadline: 16 });
	for (const change of [
		{ key: "search.hybrid.python", value: "/private" },
		{ key: "review.hybridSearch", value: "false" },
		{ key: "review.deadline", value: 12, extra: true },
	]) expect(await operator.send({ ...read, change })).toMatchObject({ ok: false });
});

test("only the local operator can browse and manage hosted storage, and pausing agents keeps the team conversation open", async () => {
	const { origin, host, signIn, root } = await fixture();
	const operator = await browser(`http://127.0.0.1:${host.port}`, `ace-${host.port}=${host.token}`);
	const owner = await browser(origin, signIn("user-100", "alice", true).cookie);
	const guest = await browser(origin, signIn("user-200", "bob").cookie);
	const read = { op: "vm-storage" };
	const trees = { op: "worktree-storage" };
	const pause = { op: "vm-configure", enabled: false, budgetBytes: 12345 };
	const folders = { op: "folders", path: root };
	const pick = { op: "folder-pick", path: root };
	const purge = { op: "vm-cleanup", action: "purge", targets: ["0".repeat(64)], confirm: true };
	// The controller fixture has no Linux display. On Mac, intercept the native prompt before it opens.
	const launch = Bun.spawn;
	const dialog = spyOn(Bun, "spawn").mockImplementation((command, options) => {
		if (!Array.isArray(command) || command[0] !== "/usr/bin/osascript") throw new Error("Expected the system picker");
		expect(command.at(-1)).toBe(root);
		return launch(["/usr/bin/printf", "%s/\n", root], options);
	});
	try {
		for (const person of [owner, guest]) {
			for (const request of [read, trees, folders, pick, pause, purge, { ...purge, op: "worktree-cleanup" }, {op: "directory-storage", folder: root}]) {
				expect(await person.send(request)).toMatchObject({ ok: false, error: "This action is unavailable in the hosted workspace." });
			}
		}
		expect(await operator.value(folders)).toMatchObject({ path: root });
		expect(dialog).not.toHaveBeenCalled();
		const desktop = process.platform === "darwin" && (await stat("/dev/console")).uid === process.getuid?.();
		expect(await operator.value(pick)).toBe(desktop ? root : false);
	} finally {
		dialog.mockRestore();
	}
	expect(await operator.value<VmStorage>(read)).toMatchObject({ hosted: true, enabled: true, guests: [], bytes: 0 });
	expect(await operator.value(trees)).toMatchObject({ worktrees: [] });
	const create = { op: "create", project: "workspace", name: "shared" };
	const { id } = await owner.value<Listing>(create);
	const channel = (request: object) => ({ op: "channel", channel: id, request });
	await owner.value(channel({ op: "share", shared: true }));
	await operator.value(pause);
	expect(await operator.value<VmStorage>(read)).toMatchObject({ hosted: true, enabled: false, budgetBytes: 12345 });
	await owner.value(channel({ op: "say", text: "Still talking" }));
	await owner.value(channel({ op: "share", shared: false }));
	expect(await owner.value(channel({ op: "info" }))).toMatchObject({ shared: false });
	for (const request of [create, channel({ op: "ask", text: "do not run" }), channel({ op: "say", agents: [1], text: "no" })]) {
		expect(await owner.send(request)).toMatchObject({ ok: false, error: expect.stringContaining("paused") });
	}
	expect(catalog.read(id).isolated).toBe(true);
	await operator.value({ op: "vm-configure", enabled: true, budgetBytes: null });
	expect((await operator.value<VmStorage>(read)).budgetBytes).toBeNull();
	const next = await owner.value<Listing>({ ...create, name: "resumed" });
	expect(catalog.read(next.id).isolated).toBe(true);
}, 35_000);

test.each(["open", "retired"])("an approved plan waits through a hosted pause and resumes with the worker %s", async state => {
	const { origin, host, signIn, root } = await fixture(models, [
		{ tool: "plan_write", args: { text: "# Export retries\n\nRetry in the export queue." }, id: "draft" },
		{ text: "Brief read." },
	], undefined, state === "retired");
	const operator = await browser(`http://127.0.0.1:${host.port}`, `ace-${host.port}=${host.token}`);
	const session = signIn("user-100", "alice", true);
	const owner = await browser(origin, session.cookie);
	const { id } = await owner.value<Listing>({ op: "create", project: "workspace", name: "exports" });
	const channel = (request: object) => ({ op: "channel", channel: id, request });
	await owner.value(channel({ op: "watch", chat: 1, plans: true, builds: true }));
	const { submission } = await owner.value<{ submission: number }>(channel({ op: "ask", mode: "plan", text: "Plan the fix" }));
	expect(await owner.value(channel({ op: "wait", submission }))).toBe("done");
	const draft = await owner.frame(frame => "event" in frame && frame.event.kind === "plans" && frame.event.plans.length === 1);
	if (!("event" in draft) || draft.event.kind !== "plans") throw new Error("Missing plan");
	const plan = draft.event.plans[0]!;
	const build = (state: string) => owner.frame(frame => "event" in frame && frame.event.kind === "builds"
		&& frame.event.builds[0]?.state.kind === state);
	await owner.value(channel({ op: "share", shared: true }));
	await owner.value(channel({ op: "plan-approve", plan: plan.id, hash: plan.hash }));
	await build("unavailable");
	await operator.value({ op: "vm-configure", enabled: false });
	await owner.value(channel({ op: "share", shared: false }));
	await build("starting");
	const cursor = Bun.file(join(root, "responses.json.cursor"));
	expect(catalog.read(id).plans?.resume).toBe(true);
	expect((await owner.value<Listing[]>({ op: "channels" }))[0]?.plans).not.toHaveProperty("resume");
	if (state === "retired") {
		session.revoke();
		await owner.closed;
		await writeFile(join(root, "retire"), "");
		await until(() => !catalog.isWorkerAlive(id), 10_000, "the idle worker to retire");
		await rm(join(root, "retire"));
	}
	expect(await cursor.text()).toBe("1");
	await operator.value({ op: "vm-configure", enabled: true });
	if (state === "retired") {
		await until(async () => await cursor.text() === "2" && !catalog.read(id).plans?.resume, 10_000, "the plan brief without another connection");
		expect(catalog.read(id).isolated).toBe(true);
		return;
	}
	const started = await build("started");
	if (!("event" in started) || started.event.kind !== "builds") throw new Error("Missing build");
	const agents = started.event.builds[0]!.agents;
	expect(agents).toHaveLength(1);
	await owner.value(channel({ op: "watch", chat: agents[0]!.chat }));
	await owner.frame(frame => "event" in frame && frame.event.kind === "reply" && frame.event.text === "Brief read.");
	expect(await Bun.file(join(root, "responses.json.cursor")).text()).toBe("2");
	expect(catalog.read(id).isolated).toBe(true);
}, 35_000);

test("host shutdown waits for a hosted worker to resume without delaying the switch", async () => {
	const { host, project, root } = await fixture();
	const operator = await browser(`http://127.0.0.1:${host.port}`, `ace-${host.port}=${host.token}`);
	await operator.value({ op: "vm-configure", enabled: false });
	const { id } = catalog.create(project, undefined, "exports", "user-100");
	catalog.plans(id, { branches: [], resume: true });
	const order: string[] = [];
	const connecting = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const open = spyOn(Connection, "open").mockImplementationOnce(async () => {
		connecting.resolve();
		await release.promise;
		order.push("resume");
		throw new Error("Resume refused during shutdown");
	});
	try {
		await operator.value({ op: "vm-configure", enabled: true });
		await connecting.promise;
		const closing = host.close().then(() => order.push("closed"));
		await operator.closed;
		expect(order).toEqual([]);
		release.resolve();
		await closing;
		expect(order).toEqual(["resume", "closed"]);
		const log = await Bun.file(join(root, "h/logs/host.jsonl")).text();
		expect(log.trim().split("\n").map(line => JSON.parse(line)).find(entry => entry.event === "host.stop")).toMatchObject({ pending: 1 });
		expect(log).toContain("Resume refused during shutdown");
	} finally {
		release.resolve();
		open.mockRestore();
	}
}, 20_000);

test("closing the host disconnects a silent worker instead of waiting indefinitely for resume", async () => {
	const { host, project, root } = await fixture();
	const operator = await browser(`http://127.0.0.1:${host.port}`, `ace-${host.port}=${host.token}`);
	await operator.value({ op: "vm-configure", enabled: false });
	const { id } = catalog.create(project, undefined, "exports", "user-100");
	catalog.plans(id, { branches: [], resume: true });
	const accepted = Promise.withResolvers<WorkerSocket>();
	const server = createServer(socket => accepted.resolve(socket));
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(catalog.paths(id).socket, resolve);
	});
	try {
		await operator.value({ op: "vm-configure", enabled: true });
		const worker = await accepted.promise;
		server.close();
		const closed = once(worker, "close");
		const [request] = await once(worker, "data");
		expect(JSON.parse(request.toString()).op).toBe("resume-agents");
		await host.close();
		await closed;
		expect(await Bun.file(join(root, "h/logs/host.jsonl")).text()).toContain("worker.resume.failed");
	} finally {
		if (server.listening) server.close();
	}
}, 20_000);

test("verified people see one project and keep channel permissions through reconnect and revocation", async () => {
	const { root, origin, project, signIn, restart } = await fixture();
	const alice = signIn("user-100", "alice");
	const bob = signIn("user-200", "bob");
	const first = await browser(origin, alice.cookie);
	const second = await browser(origin, bob.cookie);
	expect(await first.value({ op: "hello" })).toEqual({ user: "user-100", github: "alice", hosted: true, host: "team.example" });
	const projects = await first.value<Project[]>({ op: "projects" });
	expect(projects).toEqual([{ name: "private-checkout", path: "workspace" }]);
	expect(first.frames).toContainEqual({ projects });
	expect(first.frames).toContainEqual({ people: { "user-100": "alice", "user-300": "offline-teammate" } });
	expect(second.frames).toContainEqual({ people: { "user-100": "alice", "user-200": "bob", "user-300": "offline-teammate" } });
	const path = projects[0].path;
	const local = catalog.create(project, undefined, "private");
	await mkdir(join(root, "other"));
	const other = catalog.create(join(root, "other"), undefined, "other", "user-100");
	for (const request of [
		{ op: "create", project }, { op: "create", project: path, cloud: true },
		{ op: "create", project: path, model: { provider: "another", modelId: "personal" } },
		{ op: "project-open", path: root }, { op: "settings" }, { op: "compute" }, { op: "folder" },
		{ op: "key-store", name: "ACE_SECRET", value: "forged" }, { op: "models", host: "other" },
	]) expect(await first.send(request)).toMatchObject({ ok: false });
	expect(await first.value({ op: "models" })).toEqual([{ provider: "faux", modelId: "coder", efforts: ["off"] }]);
	const created = await first.value<Listing>({ op: "create", project: path, name: "shared" });
	const channel = created.id;
	expect(created).toMatchObject({ owner: "user-100", host: "team.example", project: path, root: path });
	expect(created.hosted).toBeUndefined();
	expect(catalog.read(channel)).toMatchObject({ owner: "user-100", localOwner: "service", isolated: true, project });
	expect(await second.value({ op: "channels" })).toEqual([created]);
	await second.frame(frame => "channels" in frame && frame.channels.some(value => value.id === channel));
	for (const record of [local, other]) {
		expect(await second.send({ op: "channel", channel: record.id, request: { op: "info" } })).toMatchObject({ ok: false });
		const file = await fetch(`${origin}/files/${record.id}/1/README.md`, { headers: { cookie: bob.cookie } });
		expect(file.status).toBe(404);
	}
	for (const request of [
		{ op: "terminal", channel, chat: 1, cols: 80, rows: 24 },
		{ op: "compute-start", channel }, { op: "delete", channel, author: "service" },
		{ op: "channel", channel, request: { op: "desktop", author: "user-100", enabled: true } },
		{ op: "channel", channel, request: { op: "kill", author: "user-100" } },
		{ op: "channel", channel, request: { op: "fetch" } },
	]) expect(await first.send(request)).toMatchObject({ ok: false });
	expect(JSON.stringify(second.frames)).not.toContain(root);
	expect(JSON.stringify(second.frames)).not.toContain(local.id);
	expect(JSON.stringify(second.frames)).not.toContain(other.id);
	const call = (request: object) => ({ op: "channel", channel, request });
	expect(await second.value(call({ op: "info" }))).toMatchObject({ owner: "user-100", project: path, isolated: true });
	await first.value(call({ op: "watch", chat: 1 }));
	await second.value(call({ op: "watch", chat: 1 }));
	await first.value(call({ op: "say", author: "agent@forged", text: "shared note" }));
	await second.frame(frame => "event" in frame && frame.event.kind === "message" && frame.event.author === "user-100");
	const share = call({ op: "share", author: "user-100", shared: false });
	expect(await second.send(share)).toMatchObject({ ok: false, reason: "owner_required" });
	await first.value(share);
	for (const request of [{ op: "ask", text: "must not run" }, { op: "stop" }]) {
		expect(await second.send(call({ ...request, author: "agent@forged" }))).toMatchObject({ ok: false, reason: "agent_access_off" });
	}
	bob.revoke();
	expect((await second.closed)[0]).toBe(4001);
	expect((await fetch(origin + "/ws", { headers: { cookie: bob.cookie } })).status).toBe(401);
	const renamed = signIn("user-200", "bob-renamed");
	const reconnected = await browser(origin, renamed.cookie);
	expect(await reconnected.value({ op: "hello" })).toMatchObject({ user: "user-200", github: "bob-renamed" });
	await reconnected.value(call({ op: "watch", chat: 1 }));
	await reconnected.frame(frame => "event" in frame && frame.event.kind === "message" && frame.event.author === "user-100");
	expect(await reconnected.send(share)).toMatchObject({ ok: false, reason: "owner_required" });
	alice.expire();
	await reconnected.value(call({ op: "say", author: "user-100", text: "after expiry" }));
	expect((await first.closed)[0]).toBe(4001);
	renamed.revoke();
	await reconnected.closed;
	const restored = await browser(await restart(), signIn("user-100", "alice").cookie);
	expect(await restored.value<Listing[]>({ op: "channels" })).toMatchObject([{ id: channel, owner: "user-100" }]);
	expect(await restored.value(call({ op: "info" }))).toMatchObject({ owner: "user-100", shared: false });
	await restored.value(call({ op: "watch", chat: 1 }));
	await restored.frame(frame => "event" in frame && frame.event.kind === "message" && frame.event.author === "user-200");
}, 35_000);

test("chat assets require a live project session both before and after the worker read", async () => {
	const { origin, signIn } = await fixture();
	const user = signIn("user-100", "alice");
	const signedIn = await browser(origin, user.cookie);
	const { id } = await signedIn.value<Listing>({ op: "create", project: "workspace", name: "proof" });
	const headers = { cookie: user.cookie };
	const image = `${origin}/images/${id}/1/tool/0`;
	expect((await fetch(image)).status).toBe(401);
	// Hold only the guest's data reply so revocation can race the real HTTP listener.
	const reading = Promise.withResolvers<void>();
	const result = Promise.withResolvers<{ status: 200; data: string }>();
	const bytes = "image bytes".repeat(12_000);
	const transport: { request: typeof Connection.prototype.request<unknown> } = Connection.prototype;
	const request = spyOn(transport, "request")
		.mockResolvedValueOnce({ mimeType: "image/png", data: btoa(bytes) })
		.mockImplementationOnce(() => { reading.resolve(); return result.promise; });
	try {
		for (const read of [{ op: "chat-file", chat: 1, path: "README.md" }, { op: "tool-image", chat: 1, call: "tool", index: 0 }]) {
			expect(await signedIn.send({ op: "channel", channel: id, request: read })).toMatchObject({
				ok: false, error: "This action is unavailable in the hosted workspace.",
			});
			expect(request).not.toHaveBeenCalled();
		}
		const response = await fetch(image, { headers });
		expect(response.status).toBe(200);
		expect(response.headers.get("cache-control")).toContain("no-store");
		expect(await response.text()).toBe(bytes);
		const file = fetch(`${origin}/files/${id}/1/README.md`, { headers });
		await reading.promise;
		user.revoke();
		result.resolve({ status: 200, data: btoa("private bytes") });
		const withheld = await file;
		expect(withheld.status).toBe(401);
		expect(await withheld.text()).toBe("");
		expect(request).toHaveBeenCalledTimes(2);
	} finally {
		request.mockRestore();
	}
}, 25_000);

test("reopening the same storage privately excludes the service's channel from restart recovery", async () => {
	const { host, origin, project, signIn } = await fixture();
	const user = signIn("user-100", "alice");
	const signedIn = await browser(origin, user.cookie);
	const shared = await signedIn.value<Listing>({ op: "create", project: "workspace", name: "shared" });
	const local = catalog.create(project, undefined, "private");
	expect(catalog.list().map(record => record.id)).toEqual([shared.id]);
	user.revoke();
	await signedIn.closed;
	await host.close();
	catalog.bind({ home: catalog.home, user: "service", local: true });
	expect(catalog.list().map(record => record.id)).toEqual([local.id]);
	expect(catalog.owns(shared.id)).toBe(false);
});

test("a failed live model lookup refuses each request without exposing the provider error or closing the socket", async () => {
	let available = true;
	const { origin, signIn } = await fixture(() => {
		if (!available) throw new Error("Cannot read /private/managed-policy.json");
		return models();
	});
	const client = await browser(origin, signIn("user-100", "alice").cookie);
	const model = { provider: "faux", modelId: "coder" };
	const create = { op: "create", project: "workspace", model };
	const { id: channel } = await client.value<Listing>(create);
	available = false;
	for (const request of [
		create, { op: "models" },
		{ op: "channel", channel, request: { op: "models" } },
		{ op: "channel", channel, request: { op: "select", author: "alice", model } },
		{ op: "channel", channel, request: { op: "ask", author: "alice", model, text: "do not run" } },
	]) expect(await client.send(request)).toMatchObject({ ok: false, error: "Hosted models are unavailable. Try again later." });
	expect(await client.value({ op: "hello" })).toMatchObject({ user: "user-100" });
	available = true;
	expect(await client.value({ op: "models" })).toEqual([{ ...model, efforts: ["off"] }]);
	expect(await client.value<Listing[]>({ op: "channels" })).toMatchObject([{ id: channel, state: "dormant" }]);
}, 20_000);

test("new channels take the current team default without a service restart", async () => {
	let policy = models();
	const { origin, signIn } = await fixture(() => policy);
	const client = await browser(origin, signIn("user-100", "alice").cookie);
	const create = { op: "create", project: "workspace" };
	const next = { provider: "another", modelId: "new" };
	policy = models(next);
	expect(await client.value({ op: "models" })).toEqual([{ ...next, efforts: ["off"] }]);
	expect(await client.send({ ...create, model: teamModel })).toMatchObject({ ok: false });
	expect(await client.value<Listing>(create)).toMatchObject({ project: "workspace" });
}, 20_000);

test.each(["empty", "unreadable", "replaced"] as const)("an implicit run cannot use a withdrawn team model (%s)", async state => {
	let withdrawn = false;
	const { origin, signIn, root } = await fixture(() => {
		if (!withdrawn) return models();
		if (state === "unreadable") throw new Error("Missing team policy");
		return models(teamModel, state === "empty" ? [] : [{ provider: "another", modelId: "new", efforts: [] }]);
	}, [{ tool: "bash", id: "withdrawn", args: { command: "git status" } }]);
	const client = await browser(origin, signIn("user-100", "alice").cookie);
	const create = { op: "create", project: "workspace" };
	const { id: channel } = await client.value<Listing>(create);
	const call = (request: object) => ({ op: "channel", channel, request: { author: "alice", ...request } });
	await client.value({ op: "channel", channel, request: { op: "watch", chat: 1 } });
	await client.value(call({ op: "select", model: { provider: "faux", modelId: "coder" } }));
	withdrawn = true;
	for (const request of [
		create, call({ op: "ask", text: "saved" }), call({ op: "ask", automatic: true, text: "automatic" }),
		call({ op: "chat" }), call({ op: "select", automatic: true }),
		call({ op: "plan-approve", plan: "draft", hash: "a".repeat(64) }),
		call({ op: "plan-comments-send", plan: "draft" }), call({ op: "say", text: "wake", agents: [1] }),
	]) expect(await client.send(request)).toMatchObject({ ok: false, error: expect.stringMatching(/model.*(?:unavailable|no longer available)/i) });
	await client.value(call({ op: "say", text: "Still here" }));
	await client.frame(frame => "event" in frame && frame.event.kind === "message" && frame.event.text === "Still here");
	expect(await Bun.file(join(root, "responses.json.cursor")).text()).toBe("0");
	expect(await client.value({ op: "channels" })).toHaveLength(1);
	withdrawn = false;
	expect(await client.value({ op: "channel", channel, request: { op: "models" } })).toHaveLength(1);
}, 20_000);

test.each(["revoke", "expire"] as const)("a hosted session ending mid-transfer fails the download (%s)", async endSession => {
	const { origin, signIn } = await fixture();
	const user = signIn("user-100", "alice");
	const client = await browser(origin, user.cookie);
	const { id } = await client.value<Listing>({ op: "create", project: "workspace", name: "transfer" });
	// Match the workspace's largest file. Only the worker's bounded bytes are a fixture.
	const size = 32 * 1024 * 1024;
	const data = Buffer.alloc(size, 65).toString("base64");
	const file = endSession === "revoke";
	const path = file ? `/files/${id}/1/proof.txt` : `/images/${id}/1/tool/0`;
	const request = spyOn(Connection.prototype, "request")
		.mockResolvedValueOnce(file ? { status: 200, data } : { mimeType: "image/png", data });
	try {
		const response = await fetch(origin + path, { headers: { cookie: user.cookie }, signal: AbortSignal.timeout(12_000) });
		expect(response.status).toBe(200);
		const reader = response.body!.getReader();
		let received = 0;
		let failure: unknown;
		try {
			while (true) {
				const chunk = await reader.read();
				if (chunk.done) break;
				if (!received) user[endSession]();
				received += chunk.value.byteLength;
			}
		} catch (error) { failure = error; }
		expect(String(failure)).toContain("ECONNRESET");
		expect(received).toBeGreaterThan(0);
		expect(received).toBeLessThan(size);
	} finally {
		request.mockRestore();
	}
}, 25_000);

test("authorization errors return the hosted sign-in marker without exposing the failure", async () => {
	const { origin } = await fixture();
	const response = await fetch(origin + "/ws", { headers: { "x-test-auth-error": "1" } });
	expect(response.status).toBe(403);
	expect(response.headers.get("X-Neuve-Hosted")).toBe("1");
	expect(response.headers.get("X-Neuve-User")).toBeNull();
	expect(await response.text()).not.toContain("private");
});

test("the hosted worker keeps the verified speaker across restart and refuses a forged author", async () => {
	const { origin, people, signIn, restart } = await fixture(models, [{ users: true }], "oidc");
	const first = signIn("oidc-opaque");
	const casey = await browser(origin, first.cookie);
	const { id: channel } = await casey.value<Listing>({ op: "create", project: "workspace", name: "notes" });
	const call = (request: object) => ({ op: "channel", channel, request });
	await casey.value(call({ op: "share", author: "ignored", shared: true }));
	await casey.value(call({ op: "say", author: "oidc-pretend", text: "Draft" }));
	first.revoke();
	await casey.closed;
	delete people["oidc-opaque"];
	const next = await restart();
	people["oidc-other"] = "Ánh Nguyễn";
	const peer = await browser(next, signIn("oidc-other").cookie);
	await peer.value(call({ op: "watch", chat: 1 }));
	await peer.frame(frame => "event" in frame && frame.event.kind === "message" && frame.event.author === "oidc-opaque");
	const { submission } = await peer.value<{ submission: number }>(call({ op: "ask", author: "oidc-opaque", text: "Check" }));
	expect(await peer.value(call({ op: "wait", submission }))).toBe("done");
	const frame = await peer.frame(value => "event" in value && value.event.kind === "reply");
	if (!("event" in frame) || frame.event.kind !== "reply") throw new Error("Missing reply");
	expect(frame.event.text).toContain("Casey Lee: Draft");
	expect(frame.event.text).toContain("Ánh Nguyễn: Check");
	expect(frame.event.text).not.toMatch(/oidc-|neuveDisplay/);
}, 35_000);

test("teammates can ask, deny a command and stop a run without seeing host folders", async () => {
	const command = "git push origin main";
	const { origin, root, signIn } = await fixture(models, [
		{ tool: "bash", id: "first", args: { command } },
		{ text: "Done" },
		{ tool: "bash", id: "second", args: { command } },
	]);
	const owner = await browser(origin, signIn("user-100", "alice").cookie);
	const peer = await browser(origin, signIn("user-200", "bob").cookie);
	const { id: channel } = await owner.value<Listing>({ op: "create", project: "workspace", name: "approvals" });
	const call = (request: object) => ({ op: "channel", channel, request });
	await owner.value(call({ op: "share", author: "user-200", shared: true }));
	const watch = call({ op: "watch", chat: 1, approvals: true });
	await owner.value(watch);
	const ask = call({ op: "ask", author: "user-100", attended: true, text: "Please publish" });
	const { submission } = await peer.value<{ submission: number }>(ask);
	await owner.frame(frame => "event" in frame && frame.event.kind === "message" && frame.event.author === "user-200");
	const pending = await owner.frame(frame => "event" in frame && frame.event.kind === "approval-requests"
		&& frame.event.requests.some(request => request.callId === "first" && request.state.kind === "open"));
	if (!("event" in pending) || pending.event.kind !== "approval-requests") throw new Error("Missing approval");
	const request = pending.event.requests[0];
	await peer.value(watch);
	await peer.frame(frame => "event" in frame && frame.event.kind === "approval-requests" && frame.event.requests.length === 1);
	await peer.value(call({ op: "approval-answer", requestId: request.requestId, author: "user-100", decision: "deny" }));
	await owner.frame(frame => "event" in frame && frame.event.kind === "approval-requests"
		&& frame.event.requests.some(request => request.state.kind === "answered" && request.state.by === "user-200"));
	expect(await peer.value(call({ op: "wait", submission }))).toBe("done");
	await peer.value(ask);
	await peer.frame(frame => "event" in frame && frame.event.kind === "approval-requests"
		&& frame.event.requests.some(request => request.callId === "second" && request.state.kind === "open"));
	await peer.value(call({ op: "stop", author: "user-100" }));
	await owner.frame(frame => "event" in frame && frame.event.kind === "approval-requests"
		&& frame.event.requests.some(request => request.callId === "second" && request.state.kind === "closed" && request.state.reason === "stopped"));
	expect(request.asked).toMatchObject({ kind: "command", command, folder: "workspace/chat-1" });
	expect(request.input).toMatchObject({ command, folder: "workspace/chat-1" });
	expect(JSON.stringify([owner.frames, peer.frames])).not.toContain(root);
}, 35_000);
