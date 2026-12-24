import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, relative, resolve } from "node:path";
import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { Effect } from "effect";
import { z } from "zod";

import type { Log } from "@ace/channel";
import { readThrough } from "@ace/channel/workspace";
import { Identity, resolveStoreLocation } from "@neuve/records-core/capture";
import { GitOid, MAX_SCOPE_DOCUMENTS, Ulid } from "@neuve/records-schema";
import { BudgetRefused, BudgetUnavailable, BudgetWaitTimedOut } from "../../../packages/harness/src/budget/local.ts";
import { repositoryOwner } from "../../../packages/harness/src/budget/owner.ts";
import { acquirePool, poolsHeld } from "../../../packages/harness/src/budget/pool.ts";
import { maskCredentials } from "../../../packages/harness/src/masking.ts";
import { workerEnv } from "./keys";
import { config } from "./host-config";
import { secretName } from "./plugin-manifest";
import { tail } from "./tail";
import { commandBytes, MAX_COMMAND_BYTES, MAX_LINE, PROOF_TEXT_MAX } from "./isolate-wire";

const argument = (value: unknown): value is string => typeof value === "string" && !value.includes("\0");
export const NeuveCall = z.strictObject({
	neuve: z.int().positive(),
	request: z.strictObject({
		// A separate error per malformed argument can take more memory than the whole line.
		argv: z.custom<string[]>(args => Array.isArray(args) && args.every(argument)),
		cwd: z.custom<string>(path => argument(path) && path.startsWith("/")),
		stdin: z.string().max(PROOF_TEXT_MAX).optional(),
	}),
}).refine(({ neuve, request }) => {
	const { argv, stdin } = request;
	if (stdin !== undefined && !(argv[0] === "proof" && argv[1] === "record" && argv.includes("--stdin"))) return false;
	return commandBytes(neuve, request) <= MAX_COMMAND_BYTES;
});

export type NeuveCall = z.infer<typeof NeuveCall>;

type Lane = { branch: string; base: string | undefined; refs: { head: string } };

/** A command inside an admitted turn inherits that chat's slot. */
export function neuveAdmission(holdsAgent: (chat: number) => boolean, acquire = acquirePool) {
	return (chat: number, input: Parameters<typeof acquirePool>[0]) => holdsAgent(chat) ? undefined : acquire(input);
}

export type NeuveHost = {
	command: readonly string[];
	admit: ReturnType<typeof neuveAdmission>;
	reviews(chat: number): number[];
	lane(chat: number, cwd: string): Promise<Lane | undefined>;
};

type Result = { code: number; stdout: string; stderr: string };
type Source = {
	host: NeuveHost | undefined;
	channel: string;
	chat: number;
	project: string;
	clone: string | undefined;
	files: ExecutionEnv;
	push(clone: string, say: (text: string) => void): Promise<void>;
	run(argv: string[]): Promise<Result>;
	guest: string[];
	signal: AbortSignal;
	log: Log;
};

const string = { type: "string" } as const;
const flag = { type: "boolean" } as const;
const paths = { ...string, multiple: true } as const;
const options: Record<string, ParseArgsOptionsConfig> = {
	query: {
		revision: string, question: string, scope: paths, branch: string, "max-results": string,
		"max-context-bytes": string, "relationship-plan": string, "refresh-cache": flag, json: flag,
	},
	"proof record": {
		kind: string, claim: string, requirement: string, file: string, text: string, stdin: flag,
		revision: string, "scope-item": string, "media-type": string, path: paths, json: flag,
	},
	"proof list": { path: paths, json: flag },
	review: { branch: string, detach: flag },
	"review show": { run: string, json: flag },
	vent: {},
	"--version": {},
	"--help": {},
};

const denied = new Set(["run", "jobs", "setup", "auth", "upgrade", "skills", "worker", "settings", "mcp", "records", "workspace", "semantic", "hybrid"]);
const hostedCommands = new Set(["query", "proof record", "proof list", "--help", "--version"]);

class Refusal extends Error {}

function commandName([first = "", second]: string[]) {
	if (first.includes(" ")) return;
	if (first === "proof" && second === "--help") return first;
	const pair = `${first} ${second}`;
	if (Object.hasOwn(options, pair)) return pair;
	if (Object.hasOwn(options, first)) return first;
}

function parse(argv: string[], name: string) {
	const words = name.split(" ");
	const args = argv.slice(words.length);
	if (args.length === 1 && args[0] === "--help" && !name.startsWith("--"))
		return { kind: "help" as const, words: [words[0]!, "--help"] };
	const allowed = options[name]!;
	const { tokens, positionals } = parseArgs({
		args, options: allowed, strict: true, allowPositionals: true, tokens: true,
	});
	const flags = new Map<string, string[]>();
	for (const token of tokens) {
		if (token.kind === "positional") continue;
		if (token.kind !== "option" || !Object.hasOwn(allowed, token.name) || token.value?.startsWith("--"))
			throw new Refusal("This option is unavailable in an isolate.");
		const values = flags.get(token.name) ?? [];
		if (flags.has(token.name) && !allowed[token.name]!.multiple) throw new Refusal("This option cannot be repeated.");
		if (token.value !== undefined) values.push(token.value);
		flags.set(token.name, values);
	}
	const run = flags.get("run")?.[0];
	const range = name === "proof record" || name === "proof list" || name === "review" ||
		(name === "review show" && run === undefined && positionals.length > 0);
	const count = range || name === "vent" ? 1 : 0;
	if (positionals.length !== count ||
		(run !== undefined && !Ulid.safeParse(run).success) || (name === "vent" && positionals[0]!.startsWith("-")))
		throw new Refusal("Check the command arguments with --help.");
	return { kind: "command" as const, name, words, positionals, flags, range };
}

const restricted = (path: string) => path.split("/").some(part => part === ".git" || /^\.env(?:\.|$)/.test(part));

/** Resolves names in the clone and checks the resulting commits against the ref that arrived through the door. */
async function bindCommits({ command, clone, lane, git, source, say }: {
	command: Extract<ReturnType<typeof parse>, { kind: "command" }>;
	clone: string;
	lane: Lane;
	git(...args: string[]): Promise<Result>;
	source: Source;
	say(text: string): void;
}) {
	const { name, flags, positionals, range } = command;
	const { run, project, push } = source;
	const [full, kind, short] = lane.base?.match(/^refs\/(heads|tags|remotes)\/(.+)$/) ?? [];
	const branch = kind === "heads" ? short : kind === "remotes" && short?.startsWith("origin/") ? short.slice("origin/".length) : undefined;
	const names = new Set(["HEAD", lane.branch, "refs/heads/" + lane.branch]);
	if (full && short) {
		names.add(full);
		names.add(short);
	}
	if (branch) {
		names.add(branch);
		names.add("origin/" + branch);
	}
	const resolveCommit = async (revision: string) => {
		const ref = revision.split(/[~^]/, 1)[0]!;
		const suffix = revision.slice(ref.length);
		if (!/^(?:[~^]\d*)*$/.test(suffix)) throw new Refusal("Use a commit or its ancestor.");
		if (!names.has(ref) && !/^[a-fA-F0-9]{4,64}$/.test(ref)) throw new Refusal("Use a revision from this chat's lane.");
		const read = (name: string) => git("rev-parse", "--verify", "--end-of-options", name + suffix + "^{commit}");
		let found = await read(ref);
		if (found.code && branch && (ref === branch || ref === full)) found = await read("origin/" + branch);
		const oid = GitOid.safeParse(found.stdout.trim());
		if (found.code || !oid.success) throw new Refusal("The clone cannot resolve that commit.");
		return oid.data;
	};
	const revisions = range ? positionals[0]!.split("..") : [];
	if (range && revisions.length !== 2) throw new Refusal("Give a base..head range.");
	const revision = flags.get("revision")?.[0];
	if (name === "query" && (!revision || !flags.get("question")?.[0]?.trim())) throw new Refusal("Give --revision and --question.");
	const head = await resolveCommit("HEAD");
	const ids = await Promise.all(revisions.map(revision => revision === "HEAD" ? head : resolveCommit(revision)));
	if (range && (name === "review" || name === "review show") && ids[1] !== head) throw new Refusal("The range must end at this chat's HEAD.");
	const observed = revision === undefined ? undefined : revision === "HEAD" ? head : await resolveCommit(revision);
	await push(clone, say);
	const projectGit = (...args: string[]) => run(["git", "-C", project, ...args]);
	const arrived = await projectGit("show-ref", "--hash", "--verify", "--", lane.refs.head);
	if (arrived.code || arrived.stdout.trim() !== head) throw new Refusal("This chat's HEAD has not reached the host.");
	const ancestor = async (oid: string, tip: string) =>
		(await projectGit("merge-base", "--is-ancestor", oid, tip)).code === 0;
	for (const oid of new Set([...ids, observed])) {
		if (!oid || oid === head || await ancestor(oid, head)) continue;
		if ((oid === ids[0] || name === "query") && oid !== ids[1] && lane.base && await ancestor(oid, lane.base)) continue;
		throw new Refusal("The commit is outside this lane's history on the host.");
	}
	if (range) positionals[0] = ids.join("..");
	if (observed) flags.set("revision", [observed]);
	if (name === "review" || name === "query") flags.set("branch", [lane.branch]);
	let worktree;
	if (name === "proof record") {
		const diff = await git("--literal-pathspecs", "diff", "--quiet", "--no-ext-diff", head, "--", ...(flags.get("path") ?? []));
		if (diff.code !== 0 && diff.code !== 1) throw new Refusal("Cannot read the clone's tracked changes.");
		worktree = { head, dirty: diff.code === 1, scope: flags.has("path") ? "owned-paths" : "tracked-tree" };
	}
	return { head, worktree };
}

/** Masks host credentials and private paths in output passed to a chat. */
export function redactNeuveOutput(text: string, paths: string[]): string {
	const secrets = Object.entries(workerEnv()).flatMap(([key, value]) => value && secretName(key) ? [value] : []);
	return maskCredentials(text, [...paths, ...secrets])
		.replace(/\bBearer\s+[^\s"']+/gi, "Bearer <masked>")
		.replace(/(https?:\/\/)[^/\s"']+@/gi, "$1<masked>@")
		.replace(/([?&](?:access_token|token|key)=)[^&\s"']+/gi, "$1<masked>")
		.replace(/\.git\/neuve(?=\/|[\s"']|$)/g, "<store>");
}

/** The pipe fixes the caller. The CLI opens only copies of the files read through that pipe. */
export async function answerNeuve({ argv, cwd, stdin }: NeuveCall["request"], source: Source): Promise<Result> {
	const { chat, channel, project, clone, host, log, signal, run } = source;
	const start = performance.now();
	const name = commandName(argv);
	let directory: string | undefined;
	let storeDirectory = "";
	let notices = "";
	const redact = (text: string) => redactNeuveOutput(text, [storeDirectory, directory ?? ""]);
	try {
		if (!name) throw new Refusal("This command is unavailable in an isolate.");
		if (config.hosted && !hostedCommands.has(name)) throw new Refusal("This command is unavailable in a hosted workspace.");
		const parsed = parse(argv, name);
		if (!host || !clone) throw new Refusal("Run neuve in this chat's clone.");
		const env: NodeJS.ProcessEnv = { ...process.env, ...Identity.aceChatEnvironment(channel, chat) };
		delete env.NEUVE_SESSION;
		delete env.NEUVE_WORKSPACE_PROJECT;
		env.NEUVE_ISOLATE_LANE = "";
		const args = parsed.words;
		if (parsed.kind === "command") {
			const { flags, positionals, range } = parsed;
			if (flags.has("stdin") !== (stdin !== undefined)) throw new Refusal("Check --stdin.");
			if (range || name === "query" || name === "review show") {
				const lane = await host.lane(chat, clone);
				if (!lane || flags.has("branch") && flags.get("branch")?.[0] !== lane.branch)
					throw new Refusal("Use this chat's own work lane.");
				const git = (...args: string[]) => run([...source.guest, "git", "-C", clone, ...args]);
				const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
				const scope: string[] = [];
				const key = name === "query" ? "scope" : "file";
				const inputs = flags.get(key) ?? [];
				if (inputs.length > MAX_SCOPE_DOCUMENTS) throw new Refusal("Too many scope files.");
				for (const [i, path] of inputs.entries()) {
					const absolute = resolve(cwd, path);
					const inClone = absolute.startsWith(clone + "/");
					if (!path || path.split("/").includes("..") || restricted(absolute) || !inClone && !absolute.startsWith("/tmp/"))
						throw new Refusal("Use a file in this clone or /tmp outside .git and .env.");
					const real = await source.files.canonicalPath(absolute, context);
					if (!real.ok || restricted(real.value) || !real.value.startsWith(inClone ? clone + "/" : "/tmp/"))
						throw new Refusal("The file is missing or leaves its folder.");
					if (inClone && (await git("check-ignore", "--quiet", "--", relative(clone, real.value))).code !== 1)
						throw new Refusal("Use a file Git does not ignore or a file in /tmp.");
					const bytes = await readThrough(source.files, real.value, context);
					directory ??= await mkdtemp(join(await realpath(tmpdir()), "neuve-"));
					const file = join(directory, key + i + extname(real.value));
					await writeFile(file, bytes, { mode: 0o600 });
					inputs[i] = file;
					if (key === "scope") scope.push(inClone ? relative(clone, real.value) : real.value);
				}
				env.NEUVE_ISOLATE_LANE = JSON.stringify({
					branch: lane.branch, headRef: lane.refs.head, scope,
					...(name === "proof list" && { reviews: host.reviews(chat) }),
					...await bindCommits({ command: parsed, clone, lane, git, source, say: text => { notices += text; } }),
				});
			}
			args.push(...positionals);
			for (const [key, values] of flags) {
				if (!values.length) args.push("--" + key);
				for (const value of values) args.push("--" + key, value);
			}
		}
		signal.throwIfAborted();
		storeDirectory = (await Effect.runPromise(resolveStoreLocation(project))).directory;
		const held = process.env.NEUVE_POOLS_HELD;
		const grant = await host.admit(chat, {
			pool: "agent", owner: repositoryOwner(project), command: ["neuve", name], cwd: project, held, signal,
		});
		let stdout, stderr, code;
		try {
			signal.throwIfAborted();
			env.NEUVE_POOLS_HELD = poolsHeld("agent", held);
			const input = stdin === undefined ? "ignore" : new Blob([stdin]);
			const child = Bun.spawn([...host.command, ...args], {
				cwd: project, env, signal,
				stdio: grant?.descriptor === undefined ? [input, "pipe", "pipe"] : [input, "pipe", "pipe", grant.descriptor],
			});
			try {
				grant?.setPid?.(child.pid);
				[stdout, stderr, code] = await Promise.all([
					tail(child.stdout, MAX_LINE), tail(child.stderr, MAX_LINE), child.exited,
				]);
			} catch (error) {
				child.kill();
				await child.exited;
				throw error;
			}
		} finally {
			await grant?.release();
		}
		if (stdout.length + stderr.length + notices.length >= MAX_LINE) throw new Refusal("The command output is too large.");
		const result = { stdout: redact(stdout), stderr: redact(notices + stderr), code };
		log("info", "isolate.neuve", { chat, command: name, code, ms: Math.round(performance.now() - start) });
		return result;
	} catch (error) {
		const refused = error instanceof Refusal ? error.message
			: error instanceof BudgetWaitTimedOut ? "Timed out connecting to the runtime engine. Try again."
			: error instanceof BudgetRefused ? "Machine budget refused the request. Try again."
			: error instanceof BudgetUnavailable ? "The runtime engine is unavailable. Try again."
			: error instanceof TypeError && "code" in error && String(error.code).startsWith("ERR_PARSE_ARGS_")
				? "This option is unknown or invalid in an isolate."
				: "The host could not run this command. Check its arguments with --help.";
		const command = name ?? (denied.has(argv[0]!) ? argv[0] : "unknown");
		log("warn", "isolate.neuve", { chat, command, code: 1, ms: Math.round(performance.now() - start), refused });
		const reply = { stdout: "", stderr: "neuve: " + refused + "\n", code: 1 };
		const output = redact(notices);
		const budget = MAX_LINE - Buffer.byteLength(JSON.stringify({ neuve: Number.MAX_SAFE_INTEGER, reply })) - 1;
		const bounded = output.length <= budget / 6 || Buffer.byteLength(JSON.stringify(output)) - 2 <= budget
			? output : output.slice(0, Math.floor(budget / 6));
		reply.stderr = bounded + reply.stderr;
		return reply;
	} finally {
		if (directory) await rm(directory, { recursive: true, force: true });
	}
}
