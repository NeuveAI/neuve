import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { GatewayClient } from "@ace/host/gateway-client";
import type { Seed, SeedItem } from "../../../packages/channel/src/seed";

/**
 * Ace for the browser tests: a production build of this app, served by a scratch host over a
 * scratch project with made-up channels. Nothing in it depends on an account, the network or what
 * the machine already holds.
 */

const APP = join(import.meta.dir, "..");
const WORKER = join(APP, "../neuve-host/tests/worker.ts");

const run = async (command: string[], cwd: string) => {
	// A test runner's own NODE_ENV would bundle React's development code.
	const env = { ...process.env, NODE_ENV: "production" };
	const child = Bun.spawn(command, { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
	const [code, out, err] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	if (code !== 0) throw new Error(`${command.join(" ")} exited ${code}\n${out}\n${err}`);
};

/**
 * When every message was sent, which the import moves to now. Were they minutes apart, midnight could
 * fall between two of them, and the second day's divider would move the rows and add to each count.
 */
const AT = Date.UTC(2026, 0, 1);
const ask = (text: string): SeedItem => ({ author: "owner", text, at: new Date(AT).toISOString(), invoke: true });
type Reply = Extract<Extract<SeedItem, { agent: unknown }>["agent"]["model"][number], { role: "assistant" }>;
const say = (content: Reply["content"]): SeedItem => ({
	agent: {
		kind: "pi.assistant",
		model: [{
			role: "assistant",
			content,
			api: "faux",
			provider: "faux",
			model: "coder",
			usage: {
				input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: AT,
		}],
	},
});
const answer = (text: string): SeedItem => say([{ type: "text", text }]);

/** The files the last turn in the channel "other" says it edited. */
export const EDITED = Array.from({ length: 30 }, (_, index) => `src/small-${index + 1}.ts`);

/** The text file attached in the channel "other": lines enough to scroll. */
export const ATTACHED = { name: "links.ts", lines: 200 };

const work: SeedItem[] = [
	{
		author: "owner",
		text: "Edit these",
		at: new Date(AT).toISOString(),
		invoke: true,
		files: [{ name: ATTACHED.name, text: Array.from({ length: ATTACHED.lines }, (_, line) => `export const link${line + 1} = "${line + 1}";\n`).join("") }],
	},
	say(EDITED.map((path) => ({ type: "toolCall", id: path, name: "edit", arguments: { path } }))),
	...EDITED.map((path): SeedItem => ({
		agent: {
			kind: "pi.tool-result",
			data: { diagnostics: [] },
			model: [{ role: "toolResult", toolCallId: path, toolName: "edit", content: [], isError: false, timestamp: AT }],
		},
	})),
	// A step that printed more than a window holds, in a row of its own: text parts it from the edits.
	say([{ type: "text", text: "Now count" }, { type: "toolCall", id: "seq", name: "bash", arguments: { command: "seq 90" } }]),
	{
		agent: {
			kind: "pi.tool-result",
			data: { diagnostics: [] },
			model: [{
				role: "toolResult",
				toolCallId: "seq",
				toolName: "bash",
				content: [{ type: "text", text: Array.from({ length: 90 }, (_, line) => `${line + 1}`).join("\n") }],
				isError: false,
				timestamp: AT,
			}],
		},
	},
	answer("Edited them"),
];

/** Turns in a long channel: more than one page of history, and far more than a screen shows. */
export const LONG = 200;

// Lines are short, so no font wraps them and every machine lays out the same rows.
const talk = (turns: number): SeedItem[] =>
	Array.from({ length: turns }, (_, turn) => [
		ask(`Question ${turn + 1}`),
		answer(`Answer ${turn + 1}\n\n- one\n- two\n\n\`\`\`ts\nconst n = ${turn + 1}\n\`\`\``),
	]).flat();

/** A message with a picture of one pixel. */
const PICTURE: SeedItem = {
	author: "owner",
	text: "Picture",
	at: new Date(AT).toISOString(),
	images: [{ mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==" }],
};

const seed = (name: string, items: SeedItem[]): Seed => ({
	format: "ace-seed",
	version: 1,
	name,
	chats: [{ model: { provider: "faux", modelId: "coder" }, items }],
});

/** Ace's own client, connected to the host at the address a page opens. */
export const connect = async (url: string) => {
	const { host, hash } = new URL(url);
	const client = new GatewayClient(`ws://${host}/ws`, hash.slice("#token=".length));
	await new Promise<void>((open) => (client.onOpen = open));
	return client;
};

/** Models enough that their menu is taller than the window. */
const MODELS = ["coder", ...Array.from({ length: 40 }, (_, index) => `model-${index + 1}`)];

/** One turn of the scripted model: a tool it calls, what it says, or the error its provider gives. */
export type Step = { tool: string; args: object; id: string } | { text: string } | { error: string };

export interface Ace {
	/** The address that signs a browser in at the project. */
	readonly url: string;
	/** The folder its channels work in: a Git repository with one empty commit. */
	readonly project: string;
	/** Adds one piece to the reply that is streaming; `null` ends it. */
	readonly reply: (piece: string | null) => void;
	/** What the agent does from its next turn on, before a new reply that streams. */
	readonly play: (steps: Step[]) => void;
	readonly stop: () => Promise<void>;
}

let built: Promise<string> | undefined;

/** Ace built as a release is, plus the counter in canvas frames: one build for every file in this process, in the folder the test launcher removes when a run passes, fails or is interrupted. */
const build = () => built ??= (async () => {
	const dist = join(process.env.NEUVE_BUDGET_DIRECTORY!, "ace");
	await run([process.execPath, "--no-env-file", "--bun", "node_modules/vite/bin/vite.js", "build", "--config", "browser/vite.config.ts", "--outDir", dist, "--logLevel", "error"], APP);
	return dist;
})();

/** Serves the built Ace over a project and state of its own until stopped, with a channel for each of `added` beside its own; if it fails to start, nothing of it is left. */
export async function startAce(added: Seed[] = []): Promise<Ace> {
	await using owned = new AsyncDisposableStack();
	// Short: a channel's socket path must fit in 104 bytes.
	const root = realpathSync(mkdtempSync(join(tmpdir(), "a")));
	owned.defer(() => rmSync(root, { recursive: true, force: true }));
	const project = join(root, "project");
	for (const folder of ["state", "lanes", "project", "home"]) mkdirSync(join(root, folder));
	const dist = await build();
	const git = (...args: string[]) =>
		run(["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], project);
	await git("init", "--quiet", "--initial-branch=main");
	await git("commit", "--quiet", "--allow-empty", "-m", "start");

	const replies = join(root, "reply.jsonl");
	const script = join(root, "script.json");
	const play = (steps: Step[]) => {
		writeFileSync(replies, "");
		writeFileSync(script, JSON.stringify([...steps, { follow: replies }]));
		writeFileSync(`${script}.cursor`, "0");
	};
	play([]);
	const seeds = [...added, seed("long", talk(LONG)), seed("short", talk(2)), seed("other", [PICTURE, ...talk(2), ...work])].map((each) => {
		const file = join(root, `${each.name}.json`);
		writeFileSync(file, JSON.stringify(each));
		return { name: each.name, file };
	});
	const environment = {
		PATH: process.env.PATH ?? "",
		HOME: join(root, "home"),
		TMPDIR: process.env.TMPDIR ?? tmpdir(),
		GIT_CONFIG_GLOBAL: "/dev/null",
		NEUVE_TEST_SCRIPT: script,
	};
	writeFileSync(join(root, "host.json"), JSON.stringify({
		config: {
			home: join(root, "state"),
			lanes: join(root, "lanes"),
			user: "owner",
			port: 0,
			environment,
			worker: [process.execPath, "--no-env-file", WORKER],
		},
		models: MODELS.map((modelId) => ({ provider: "faux", modelId, efforts: ["off", "low", "high"] })),
		seeds,
	}));

	type Ready = { url: string; token: string };
	const ready = Promise.withResolvers<Ready>();
	const child = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "host.ts"), root, dist], {
		cwd: APP,
		env: { ...environment, ACE_HOME: join(root, "state"), ACE_CONFIG_HOME: join(root, "state/settings") },
		stdin: "ignore",
		stdout: "ignore",
		stderr: "inherit",
		ipc: (message: Ready) => ready.resolve(message),
	});
	void child.exited.then((code) => ready.reject(new Error(`Ace's host exited ${code} before it was ready`)));
	const kill = () => child.kill("SIGTERM");
	process.once("exit", kill);
	owned.defer(async () => {
		process.off("exit", kill);
		kill();
		await child.exited;
	});
	const { url, token } = await ready.promise;
	const release = owned.move();
	return {
		url: `${url}#token=${token}`,
		project,
		reply: (piece) => appendFileSync(replies, `${JSON.stringify(piece)}\n`),
		play,
		stop: () => release.disposeAsync(),
	};
}
