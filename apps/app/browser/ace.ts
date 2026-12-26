import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
type Said = Extract<SeedItem, { agent: unknown }>["agent"]["model"][number];
type Content = Extract<Said, { role: "assistant" }>["content"];
const said = (content: Content, stopReason: "stop" | "toolUse"): SeedItem => ({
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
			stopReason,
			timestamp: AT,
		}],
	},
});
const answer = (text: string) => said([{ type: "text", text }], "stop");
/** One command and what it printed. */
const step = (command: string, text: string): SeedItem[] => [
	said([{ type: "toolCall", id: "step", name: "bash", arguments: { command } }], "toolUse"),
	{
		agent: {
			kind: "pi.tool-result",
			model: [{ role: "toolResult", toolCallId: "step", toolName: "bash", content: [{ type: "text", text }], isError: false, timestamp: AT }],
			data: { diagnostics: [] },
		},
	},
];

/** Turns in a long channel: more than one page of history, and far more than a screen shows. */
export const LONG = 200;

// Lines are short, so no font wraps them and every machine lays out the same rows.
const talk = (turns: number): SeedItem[] =>
	Array.from({ length: turns }, (_, turn) => [
		ask(`Question ${turn + 1}`),
		answer(`Answer ${turn + 1}\n\n- one\n- two\n\n\`\`\`ts\nconst n = ${turn + 1}\n\`\`\``),
	]).flat();

/** A newest turn whose one step printed more than a window holds. */
const PRINTED = [ask("Count"), ...step("seq 90", Array.from({ length: 90 }, (_, line) => `${line + 1}`).join("\n")), answer("Counted")];

const seed = (name: string, turns: number, last: SeedItem[]): Seed => ({
	format: "ace-seed",
	version: 1,
	name,
	chats: [{ model: { provider: "faux", modelId: "coder" }, items: [...talk(turns), ...last] }],
});

/** Models enough that their menu is taller than the window. */
const MODELS = ["coder", ...Array.from({ length: 40 }, (_, index) => `model-${index + 1}`)];

export interface Ace {
	/** The address that signs a browser in at the project. */
	readonly url: string;
	/** Adds one piece to the reply that is streaming; `null` ends it. */
	readonly reply: (piece: string | null) => void;
	readonly stop: () => Promise<void>;
}

/** Builds Ace as a release does and serves it until stopped; if it fails to start, nothing of it is left. */
export async function startAce(): Promise<Ace> {
	await using owned = new AsyncDisposableStack();
	// Short: a channel's socket path must fit in 104 bytes.
	const root = realpathSync(mkdtempSync(join(tmpdir(), "a")));
	owned.defer(() => rmSync(root, { recursive: true, force: true }));
	const project = join(root, "project");
	const dist = join(root, "dist");
	for (const folder of ["state", "lanes", "project", "home"]) mkdirSync(join(root, folder));
	await run([process.execPath, "--no-env-file", "--bun", "node_modules/vite/bin/vite.js", "build", "--outDir", dist, "--logLevel", "error"], APP);
	const git = (...args: string[]) =>
		run(["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], project);
	await git("init", "--quiet", "--initial-branch=main");
	await git("commit", "--quiet", "--allow-empty", "-m", "start");

	const replies = join(root, "reply.jsonl");
	const script = join(root, "script.json");
	writeFileSync(replies, "");
	writeFileSync(script, JSON.stringify([{ follow: replies }]));
	writeFileSync(`${script}.cursor`, "0");
	const seeds = [["long", LONG], ["short", 2], ["other", 2]].map(([name, turns]) => {
		const file = join(root, `${name}.json`);
		writeFileSync(file, JSON.stringify(seed(String(name), Number(turns), name === "other" ? PRINTED : [])));
		return { name, file };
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
		reply: (piece) => appendFileSync(replies, `${JSON.stringify(piece)}\n`),
		stop: () => release.disposeAsync(),
	};
}
