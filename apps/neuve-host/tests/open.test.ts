import "./fixtures/memory-secrets";
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { testTemporaryDirectory } from "./fixtures/temporary";
import { serveCodingUi, type CodingUi } from "../src/app-gateway";
import { startHost, type Host } from "./fixture-host";
import { inTerminal, withSignedInBrowser } from "./fixtures/browser-sign-in";

// A successful static page load does not show whether the browser can talk to the owner gateway.
test.skipIf(process.platform !== "linux")("Ace opens the workspace's browser listener and confines manual sign-in to a terminal", async () => {
	const root = await realpath(await mkdtemp(join(testTemporaryDirectory(), "ace-open-")));
	const home = join(root, "home"), lanes = join(root, "lanes"), bin = join(root, "bin"), app = join(root, "app");
	const open = [process.execPath, "--no-env-file", "--preload", join(import.meta.dir, "fixtures/memory-secrets.ts"),
		join(import.meta.dir, "../../neuve-cli/src/ace-cli.ts"), "open"];
	let host: Host | undefined, ui: CodingUi | undefined;
	try {
		for (const path of [home, lanes, bin, app]) await mkdir(path);
		await writeFile(join(app, "index.html"), "<title>Ace</title>");
		const environment = { HOME: root, USER: "owner", ACE_HOME: home, PATH: bin };
		host = await startHost({ config: { home, lanes, user: "owner", port: 0, environment, worker: [process.execPath] }, models: () => [] });
		ui = await serveCodingUi({ host, directory: app, port: 0 });
		const web = new URL(ui.url);
		web.searchParams.set("project", "/a project");
		web.hash = "dashboard";
		expect((await fetch(new URL("/ws", web), { headers: { Origin: web.origin } })).status).toBe(401);
		const env = { ...environment, ACE_APP_URL: web.href, ACE_PORT: String(host.port) };
		const secret = host.token;
		const checkPublicOutput = async (args: string[], code: number, hint: string) => {
			const result = await inTerminal([...open, ...args], env, root);
			expect(result.code).toBe(code);
			expect(result.output.includes(secret)).toBe(false);
			expect(result.output.includes(hint)).toBe(true);
		};
		await checkPublicOutput([], 1, "ace open link");
		const opener = join(bin, "xdg-open");
		await writeFile(opener, '#!/bin/sh\necho "$1"\necho "$1" >&2\nexit 1\n', { mode: 0o700 });
		await checkPublicOutput([], 1, "ace open link");
		await checkPublicOutput(["link", "--json"], 1, "private_terminal_required");
		const piped = Bun.spawn([...open, "link"], { env, cwd: root, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
		expect(await piped.exited).toBe(1);
		expect((await new Response(piped.stdout).text()).length).toBe(0);
		expect((await new Response(piped.stderr).text()).includes(secret)).toBe(false);
		const manual = await inTerminal([...open, "link"], env, root);
		expect(manual.code).toBe(0);
		await withSignedInBrowser(web, manual.output, async client => {
			expect(await client.request({ op: "hello" })).toMatchObject({ user: "owner" });
		});
		await writeFile(opener, '#!/bin/sh\necho "$1" >&2\nexit 0\n');
		await checkPublicOutput([], 0, web.origin);
		await host.close();
		await checkPublicOutput(["link"], 1, "Start this host");
		const log = await readFile(join(home, "logs/cli.jsonl"), "utf8");
		expect(log.includes(secret)).toBe(false);
		for (const line of log.trim().split("\n")) {
			const { t, event, command, error } = JSON.parse(line);
			if (event === "cli.failed") console.info(JSON.stringify({ t, event, command, error }));
		}
	} finally {
		await ui?.close();
		await host?.close();
		await rm(root, { force: true, recursive: true });
	}
}, 60_000);
