// Only native release jobs supply the archive pair and its checksums.
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { copyInstaller } from "../../website/src/build/installer";
import { closeChild } from "../../neuve-cli/src/workspace-child";
import { ACE_ASSET, ASSET, TARGET, installedTools, run } from "../../../tests/release/release-fixture";
import { GatewayClient } from "../src/private-gateway-client";
import type { ChannelInfo, Listing, TerminalOpened } from "../src/extension-protocol";

const archive = process.env.NEUVE_RELEASE_ARCHIVE;

test.skipIf(process.platform !== "linux" || !archive)("installed Ace runs a terminal in the assigned host worktree", async () => {
	if (!archive) throw new Error("Missing native release fixture");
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
	const downloads: string[] = [];
	const metadata = JSON.parse(await command(["tar", "-xOzf", archive, `neuve-${TARGET}/lib/neuve/release.json`], home));
	const version = metadata.version;
	console.info("Installed workspace source", metadata.commit, metadata.graphRevision, version);
	const staged = Bun.serve({
		hostname: "127.0.0.1", port: 0,
		fetch(request) {
			const path = new URL(request.url).pathname;
			downloads.push(path);
			const file = [ASSET, ACE_ASSET, "SHA256SUMS"].find(name => path.endsWith("/" + name));
			return file ? new Response(Bun.file(join(assets, file))) : new Response(null, { status: 404 });
		},
	});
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
		const child = Bun.spawn([cli, "workspace", "--loopback", "--repo", project, "--web-port", "0"], {
			env,
			cwd: project, stdin: "pipe", stdout: "pipe", stderr: "inherit", timeout: 150_000,
		});
		let client: GatewayClient | undefined;
		try {
			const reader = child.stdout.getReader();
			let line = "";
			while (!line.includes("\n")) {
				const chunk = await reader.read();
				if (chunk.done) throw new Error("The installed workspace exited before ready");
				line += Buffer.from(chunk.value).toString();
			}
			const ready = JSON.parse(line.split("\n")[0]!);
			expect(ready).toMatchObject({ "neuve-host": "ready", repository: project, pid: child.pid });
			const web = new URL(ready.web);
			expect(web.hostname).toBe("127.0.0.1");
			expect(web.searchParams.get("project")).toBe(project);
			const page = await fetch(web);
			expect(page.ok).toBe(true);
			expect(await page.text()).toContain("/assets/");
			client = new GatewayClient(ready.url, await readFile(ready.tokenFile, "utf8"));
			const connected = Promise.withResolvers<void>();
			client.onOpen = () => connected.resolve();
			await Promise.race([connected.promise, child.exited.then(() => { throw new Error("Host exited"); })]);
			const record = await client.request<Listing>({ op: "create", project, lane: { name: "work", path: lane } });
			expect(record).not.toHaveProperty("isolated", true);
			const channel = record.id;
			const opened = await client.request<TerminalOpened>({ op: "terminal", channel, cols: 80, rows: 24 });
			expect(opened.cwd).toBe(lane);
			const exit = Promise.withResolvers<number>();
			client.terminal(opened.terminal, frame => { if ("exit" in frame) exit.resolve(frame.exit); });
			await client.request({
				op: "terminal-input", terminal: opened.terminal,
				data: 'echo changed >> file.txt && git commit -qm change -- file.txt; exit $?\n',
			});
			expect(await exit.promise).toBe(0);
			expect(await git("-C", lane, "rev-parse", "HEAD")).not.toBe(base);
			const info = await client.channel<ChannelInfo>(channel, { op: "info" });
			expect(info.chats[0]?.cwd).toBe(lane);
			await client.request({ op: "delete", channel });
			client.close();
			await child.stdin.end();
			expect(await child.exited).toBe(0);
			await expect(fetch(web)).rejects.toThrow();
		} finally {
			client?.close();
			await closeChild(child);
		}
		// An assigned worktree is the person's. Deleting its channel must leave the commit there.
		expect(await readFile(join(lane, "file.txt"), "utf8")).toBe("base\nchanged\n");
		await git("worktree", "remove", lane);
		expect(await git("rev-parse", "HEAD")).toBe(base);
		expect(await git("status", "--porcelain")).toBe("");
	} finally {
		await staged.stop(true);
		if (await Bun.file(cli).exists()) await run([cli, "worker", "stop"], env, { cwd: project });
		await rm(home, { recursive: true, force: true });
	}
}, 360_000);
