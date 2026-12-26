// Exercise the installed host and its worker across process boundaries. Only the release runner
// supplies a disposable Secret Service. No model account or user credentials enter this fixture.
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { copyInstaller } from "../../website/src/build/installer";
import { closeChild } from "../../neuve-cli/src/workspace-child";
import { ACE_ASSET, ASSET, TARGET, announcement, installedTools, run, workspaceAnnouncement } from "../../../tests/release/release-fixture";
import { endpointRef } from "@neuve/runtime/routing";
import type { RoutingView, VmStorage, WorktreeStorage } from "../src/protocol";
import type { GatewayClient } from "../src/gateway-client";
import { inTerminal, withSignedInBrowser } from "./fixtures/browser-sign-in";
import type { Listing } from "../src/catalog";
import type { ChannelInfo, ReviewReceipt, Settings, TerminalOpened } from "../src/extension-protocol";

const archive = process.env.NEUVE_RELEASE_ARCHIVE;
const bus = process.env.NEUVE_TEST_SECRET_BUS;

/** An OpenAI-compatible loopback model sends real tool calls to the installed worker, without a model account. */
function storageModel() {
	const steps: { name: string; args: object }[] = [];
	let readId: string | undefined;
	let read = false;
	return {
		steps,
		restored: () => read,
		async respond(request: Request) {
			if (request.method === "GET") return Response.json({ data: [{ id: "storage" }] });
			const { tools, messages, response_format } = await request.json() as {
				tools?: { function: { name: string } }[]; messages: { role: string; content: unknown; tool_call_id?: string }[]; response_format?: object;
			};
			const last = messages.at(-1);
			if (readId && messages.some(m => m.role === "tool" && m.tool_call_id === readId && JSON.stringify(m.content).includes("retained draft"))) read = true;
			const offers = (name: string) => tools?.some(tool => tool.function.name === name);
			// The endpoint check calls echo before the worker gets the model.
			const call = offers("echo") && last?.role !== "tool" ? { name: "echo", args: { value: "blue" } }
				: steps[0] && offers(steps[0].name) ? steps.shift() : undefined;
			const id = crypto.randomUUID();
			if (call?.name === "read") { read = false; readId = id; }
			const frame = (data: object) => "data: " + JSON.stringify({ model: "storage", id, ...data }) + "\n\n";
			const delta = call ? { tool_calls: [{ index: 0, id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
				: { content: response_format ? '{"ok":true}' : "blue" };
			return new Response(
				frame({ choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: call ? "tool_calls" : "stop" }] }) +
				frame({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 } }) + "data: [DONE]\n\n",
				{ headers: { "Content-Type": "text/event-stream" } },
			);
		},
	};
}

async function checkDraft(session: (run: (client: GatewayClient) => Promise<void>) => Promise<void>, project: string, folder: string, baseUrl: string, model: ReturnType<typeof storageModel>, sandbox: boolean) {
	let record: Listing;
	const ask = async (client: GatewayClient) => {
		const { submission } = await client.channel<{ submission: number }>(record.id, { op: "ask", author: record.owner, text: "Check notes", attended: true });
		expect(await client.channel(record.id, { op: "wait", submission })).toBe("done");
		expect(model.steps).toHaveLength(0);
	};
	await session(async client => {
		const { version, config } = await client.request<RoutingView>({ op: "routing" });
		expect(config.endpoints).toEqual([]);
		const saved = await client.request<RoutingView>({ op: "routing-endpoint", version, createOnly: true, endpoint: {
			id: "storage", baseUrl, auth: "none", location: "local", modelId: "storage", contextWindow: 128000, maxOutputTokens: 4096,
		} });
		await client.request(sandbox ? { op: "vm-configure", enabled: true, folder, budgetBytes: 16 * 1024 ** 3 } : { op: "vm-configure", enabled: false });
		record = await client.request<Listing>({ op: "create", project, name: "storage-check", model: endpointRef(saved.config.endpoints[0]!) });
		expect(!!record.isolated).toBe(sandbox);
		if (!sandbox) model.steps.push({ name: "lane", args: { action: "start", name: "notes" } });
		model.steps.push({ name: "write", args: { path: "notes.txt", content: "retained draft" } });
		await ask(client);
		// A workspace restart resumes active workers. Wait for this chat to stop before checking its storage.
		const closed = Promise.withResolvers<void>();
		await client.channel(record.id, { op: "watch" }, { event() {}, closed: () => closed.resolve() });
		await client.channel(record.id, { op: "kill", author: record.owner });
		await closed.promise;
	});
	await session(async client => {
		const op = sandbox ? "vm-cleanup" : "worktree-cleanup";
		const worktree = async () => (await client.request<WorktreeStorage>({ op: "worktree-storage" })).worktrees.find(item => item.branch === record.prefix + "/notes");
		const checkRemoved = async () => {
			if (sandbox) expect((await client.request<VmStorage>({ op: "vm-storage" })).guests).toHaveLength(0);
			else expect(await worktree()).toBeUndefined();
		};
		const targets = async () => {
			if (!sandbox) {
				const lane = await worktree();
				expect(lane).toMatchObject({ channel: record.name, state: "ready" });
				return [lane!.key];
			}
			const view = await client.request<VmStorage>({ op: "vm-storage" });
			expect(view).toMatchObject({ runtime: "kata", folder, guests: [{ channel: record.name, folder, state: "stopped" }] });
			return [view.guests[0]!.key];
		};
		expect(await client.request({ op, action: "prune", targets: await targets() })).toMatchObject({ removed: 0, kept: [{ reason: expect.stringContaining(sandbox ? "snapshot" : "unsaved changes") }] });
		expect(await client.request({ op, action: "purge", targets: await targets(), confirm: true })).toEqual({ removed: 1, kept: [] });
		await checkRemoved();
		model.steps.push({ name: "read", args: { path: "notes.txt" } });
		await ask(client);
		expect(model.restored()).toBe(true);
		await client.request({ op: "delete", channel: record.id });
		expect(await client.request<Listing[]>({ op: "channels" })).toEqual([]);
		await checkRemoved();
		await client.request({ op: "routing-remove", endpointId: "storage", version: (await client.request<RoutingView>({ op: "routing" })).version });
		console.info("Installed chat verified", sandbox ? "Kata" : "host worktree", "draft retained on Prune, Purge, restart, read and channel deletion");
	});
}

test.skipIf(process.platform !== "linux" || !archive || !bus)("Linux release runs an Ace worktree, opens its review and resumes after restart", async () => {
	if (!archive || !bus) throw new Error("Missing native release fixture");
	// The channel's Unix socket has to fit below this home.
	const home = await mkdtemp(join(tmpdir(), "w"));
	const project = join(home, "project"), lane = join(home, "lane");
	const cli = join(home, ".neuve/bin/neuve");
	const assets = dirname(archive);
	const env = {
		HOME: home, USER: "tester", LANG: "C", TMPDIR: home,
		PATH: `${dirname(cli)}:${await installedTools(join(home, "tools"))}`,
		GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
		NEUVE_BUDGET_DIRECTORY: join(home, "budget"), ENTIRE_GRAPH_SERVICE: "off",
	};
	const command = async (args: string[], cwd = project) => {
		const result = await run(args, env, { cwd });
		expect(result.code, result.output).toBe(0);
		return result.stdout.trim();
	};
	const git = (...args: string[]) => command(["git", ...args]);
	const installArchive = (file: string, ...args: string[]) => command([
		"sh", join(home, "install.sh"), "--no-agent", "--no-modify-path", "--no-skills", ...args,
		"--archive", file, "--ace-archive", join(dirname(file), ACE_ASSET), "--checksums", join(dirname(file), "SHA256SUMS"),
	]);
	const downloads: string[] = [];
	const metadata = JSON.parse(await command(["tar", "-xOzf", archive, `neuve-${TARGET}/lib/neuve/release.json`], home));
	const version = metadata.version;
	console.info("Installed workspace source", metadata.commit, metadata.graphRevision, version);
	const model = storageModel();
	const kata = process.env.NEUVE_TEST_MICROVM === "1";
	const staged = Bun.serve({
		hostname: "127.0.0.1", port: 0,
		fetch(request) {
			const path = new URL(request.url).pathname;
			if (path.startsWith("/v1/")) return model.respond(request);
			downloads.push(path);
			const file = [ASSET, ACE_ASSET, "SHA256SUMS"].find(name => path.endsWith("/" + name));
			return file ? new Response(Bun.file(join(assets, file))) : new Response(null, { status: 404 });
		},
	});
	let channel = "";
	const session = async (address: string, exercise: (client: GatewayClient, web: URL) => Promise<void>, { storage, upgrade }: { storage?: boolean; upgrade?: boolean } = {}) => {
		const hostEnv = { ...env, DBUS_SESSION_BUS_ADDRESS: address, ...!storage && { ACE_OPENAI_API_KEY: "fixture-only" } };
		const child = Bun.spawn([cli, "workspace", "--loopback", "--repo", project, "--web-port", "0"], {
			env: hostEnv,
			cwd: project, stdin: "pipe", stdout: "pipe", stderr: "inherit", timeout: kata ? 900_000 : 150_000,
		});
		try {
			const ready = await announcement(child.stdout, line => {
				expect(/token=|[a-f0-9]{64}/.test(line)).toBe(false);
				return workspaceAnnouncement(line);
			});
			expect(ready).toMatchObject({ "neuve-host": "ready", repository: project, pid: child.pid });
			const web = new URL(ready.web);
			expect(web.hostname).toBe("127.0.0.1");
			expect(web.searchParams.get("project")).toBe(project);
			const page = await fetch(web, { signal: AbortSignal.timeout(10_000) });
			expect(page.ok).toBe(true);
			expect(await page.text()).toContain("/assets/");
			const refused = await fetch(new URL("/ws", web), { headers: { Origin: web.origin } });
			expect(refused.status).toBe(401);
			expect(await refused.text()).toBe("neuve ace");
			const open = [cli, "ace", "open"];
			const missing = await run(open, env, { cwd: home });
			expect(missing.code).toBe(1);
			expect(/token=|[a-f0-9]{64}/.test(missing.output)).toBe(false);
			expect(missing.stderr.includes("neuve ace open link")).toBe(true);
			const manual = await inTerminal([...open, "link"], env, home);
			expect(manual.code).toBe(0);
			const secret = await withSignedInBrowser(web, manual.output, client => exercise(client, web));
			const state = dirname(ready.tokenFile);
			const next = upgrade && process.env.NEUVE_UPGRADE_ARCHIVE;
			if (next) {
				// Use the same verified installer as neuve upgrade with the second native release.
				const worker = join(state, "channels", channel, "worker.pid");
				const previous = await readFile(worker, "utf8");
				await installArchive(next);
				expect(await announcement(child.stdout, workspaceAnnouncement)).toEqual(ready);
				const { build: { version: running }, webPort } = JSON.parse(await readFile(join(state, "workspace-runtime.json"), "utf8")).configuration;
				expect(webPort).toBe(0);
				expect(running).not.toBe(version);
				expect(await command([cli, "--version"])).toBe(`neuve ${running}`);
				expect(await readFile(worker, "utf8")).not.toBe(previous);
				expect(JSON.parse(await command([cli, "ace", "say", channel, "--json", "After upgrade"])).submission).toBeNumber();
			}
			await child.stdin.end();
			expect(await child.exited).toBe(0);
			await expect(fetch(web)).rejects.toThrow();
			if (next) {
				// A second installation can serve this home without inheriting the first installation's worker.
				const prefix = join(home, "second");
				await installArchive(archive, "--prefix", prefix, "--with", "ace");
				const second = await realpath(join(prefix, "bin/neuve"));
				const server = Bun.spawn([second, "ace", "serve", "--loopback", "--port=0"], {
					cwd: project, env: hostEnv,
					stdout: "pipe", stderr: "inherit", timeout: 60_000,
				});
				try {
					await announcement(server.stdout, line => line.startsWith("Neuve on http://") ? line : undefined);
					const current = JSON.parse(await readFile(join(state, "workspace-runtime.json"), "utf8")).configuration;
					expect(current.worker).toEqual([second, "workspace", "worker"]);
					expect(current.build.version).toBe(version);
				} finally { await closeChild(server); }
			}
			const log = await readFile(join(state, "logs/host.jsonl"), "utf8");
			const cliLog = await readFile(join(state, "logs/cli.jsonl"), "utf8");
			const receipt = await readFile(join(state, "workspace-runtime.json"), "utf8");
			expect([log, cliLog, receipt].some(text => text.includes(secret) || text.includes("token=") || text.includes("fixture-only"))).toBe(false);
			console.info(log.split("\n").filter(line => /"event":"(host.start|terminal.open|terminal.exit|review.handoff|host.stop)"/.test(line)).join("\n"));
		} finally {
			await closeChild(child);
		}
	};
	try {
		await mkdir(project);
		copyInstaller(home);
		const installed = await run(["sh", join(home, "install.sh"), "--with", "ace", "--no-agent", "--no-modify-path"], {
			...env, NEUVE_GITHUB_DOWNLOADS: staged.url.origin,
		}, { cwd: home });
		expect(installed.code, installed.output).toBe(0);
		expect(downloads).toEqual([
			`/NeuveAI/neuve/releases/latest/download/${ASSET}`,
			"/NeuveAI/neuve/releases/latest/download/SHA256SUMS",
			`/NeuveAI/neuve/releases/download/v${version}/${ACE_ASSET}`,
		]);
		expect(await command([cli, "--version"])).toBe(`neuve ${version}`);
		await git("init", "-q", "-b", "main");
		await git("config", "user.name", "Release fixture");
		await git("config", "user.email", "fixture@example.test");
		await writeFile(join(project, "file.txt"), "base\n");
		await git("add", "file.txt");
		await git("commit", "-qm", "base");
		const base = await git("rev-parse", "HEAD");
		await command([cli, "setup"]);
		await git("worktree", "add", "-q", "-b", "work", lane, "HEAD");
		const key = { plugin: "linear", name: "LINEAR_API_KEY" };
		const save = { op: "plugin-key-set", ...key, value: "fixture-only" } as const;
		let head = "", review = "";
		await session(`unix:path=${home}/absent`, async (client, web) => {
			await expect(client.request(save)).rejects.toThrow("Secret Service");
			if (kata) await client.request({ op: "vm-configure", enabled: false });
			const record = await client.request<Listing>({ op: "create", project, lane: { name: "work", path: lane } });
			expect(record.isolated).toBeFalsy();
			channel = record.id;
			const posted = await command([cli, "ace", "say", channel, "--json", "Inspect this worktree"]);
			expect(JSON.parse(posted).submission).toBeNumber();
			const opened = await client.request<TerminalOpened>({ op: "terminal", channel, cols: 80, rows: 24 });
			expect(opened.cwd).toBe(lane);
			const exit = Promise.withResolvers<number>();
			client.terminal(opened.terminal, frame => { if ("exit" in frame) exit.resolve(frame.exit); });
			await client.request({
				op: "terminal-input", terminal: opened.terminal,
				data: 'test -z "$ACE_OPENAI_API_KEY" && echo changed >> file.txt && git commit -qm change -- file.txt; exit $?\n',
			});
			expect(await exit.promise).toBe(0);
			head = await git("-C", lane, "rev-parse", "HEAD");
			expect(head).not.toBe(base);
			expect(await client.channel(channel, { op: "patch", file: "file.txt", state: "committed" })).toContain("+changed");
			const receipt = await client.request<ReviewReceipt>({ op: "review", channel });
			expect(receipt).toMatchObject({ base, head });
			review = receipt.reference;
			expect(new URL(receipt.url).origin).toBe(web.origin);
			expect(receipt.url).toContain(review);
			const desk = await fetch(receipt.url);
			expect(desk.status).toBe(200);
			expect(desk.headers.get("content-type")).toContain("text/html");
		}, { upgrade: true });
		await session(bus, async client => {
			await client.request(save);
			// Settings never waits on a slow keychain read; like the app, poll while the key is waiting.
			const credential = async (fresh?: true) => {
				const settings = await client.request<Settings>({ op: "settings", ...fresh && { fresh } });
				expect(JSON.stringify(settings)).not.toContain(save.value);
				return settings.plugins.find(plugin => plugin.name === key.plugin)?.credentials.find(found => found.name === key.name);
			};
			let saved = await credential(true);
			for (const deadline = Date.now() + 15_000; saved?.waiting && Date.now() < deadline;) {
				await Bun.sleep(250);
				saved = await credential();
			}
			expect(saved).toEqual({ name: key.name, source: "keychain", stored: true });
			await client.request({ op: "plugin-key-remove", ...key });
			const info = await client.channel<ChannelInfo>(channel, { op: "info" });
			expect(info.chats[0]?.cwd).toBe(lane);
			expect(await client.request({ op: "review-link", channel })).toMatchObject({ reference: review });
			expect(await git("-C", lane, "rev-parse", "HEAD")).toBe(head);
			await client.request({ op: "delete", channel });
			expect(await client.request<Listing[]>({ op: "channels" })).toEqual([]);
		});
		// An assigned worktree is the person's. Deleting its channel must leave the commit there.
		expect(await readFile(join(lane, "file.txt"), "utf8")).toBe("base\nchanged\n");
		await git("worktree", "remove", lane);
		const storageSession = (run: (client: GatewayClient) => Promise<void>) => session(bus, run, { storage: true });
		const folder = await mkdtemp(join(home, "VM storage "));
		if (kata) await checkDraft(storageSession, project, folder, staged.url.origin + "/v1", model, true);
		await checkDraft(storageSession, project, folder, staged.url.origin + "/v1", model, false);
		expect(await git("rev-parse", "HEAD")).toBe(base);
		expect(await git("status", "--porcelain")).toBe("");
	} finally {
		await staged.stop(true);
		if (await Bun.file(cli).exists()) await run([cli, "worker", "stop"], env, { cwd: project });
		await rm(home, { recursive: true, force: true });
	}
}, process.env.NEUVE_TEST_MICROVM === "1" ? 1_200_000 : 360_000);
