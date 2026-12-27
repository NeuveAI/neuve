#!/usr/bin/env bun
import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { Identity } from "@neuve/records-core/capture";
import { asCliFailure, CliFailure, reportFailure, shellWord, usageFailure } from "@neuve/runtime/failure";

import { EffortSchema } from "@ace/channel/parse";
import { buildPathScopes, ChannelRefusal, PLAN_ENTER_QUESTIONS, PLAN_ENTER_TOOL, QUESTION_TOOLS, unavailableBuildReason, type ChannelInfo, type ChatId, type Event, type MessagePosted, type ModelRef, type Request } from "@ace/channel/protocol";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";

import { appUrl, token } from "./auth";
import { backup, restore } from "./backup";
import { exportSeed, importSeed } from "./seed";
import * as catalog from "./catalog";
import { durationMs, inheritedAceChat, parseHostArgs, type WatchOnce } from "./cli-args";
import { Connection, request } from "./client";
import { config } from "./config";
import * as directory from "./directory";
import * as web from "./web";
import { serve } from "./gateway";
import type { GatewayClient, Watch } from "./gateway-client";
import { forget, store } from "./keys";
import { dir as logDir, failure, log, open as openLog } from "./log";
import { health, HostConflict } from "./health";
import { type Filter, follow, print } from "./logs";
import * as loopback from "./loopback";
import { within } from "./within";
import { preference } from "./preferences";
import * as projects from "./projects";
import {
	channelProject,
	type Diagnostics,
	githubRepo,
	type Hello,
	type HostRequest,
	type Listing,
	type Member,
	type Person,
	type Project,
	type ProjectAccess,
	type RouteDecision,
	projectId,
	TEAM,
	type TerminalShell,
	type WindowInfo,
} from "./protocol";
import { checkModel, setModel } from "./settings";
import {
	archive,
	defaultModel,
	fork,
	isRunning,
	kill,
	modelName,
	models,
	parseModel,
	project,
	remove,
} from "./manage";
import { move } from "./move";

const USAGE = `ace — channels on this host

  ace new [--project <dir>] [--name <name>] [--model <provider/id>]
  ace ls [--all] [--team]                        --team adds reachable teammates' channels
  ace info <channel>
  ace rename <channel> <name>                   rename without changing its lanes
  ace fork <channel>                             start a sibling channel from its summary and lane
  ace tabs [--port <port>] [--json]              list open windows and their current channel's tabs
  ace tab rename <window> <channel> <tab> <name>  rename one tab; an empty name restores its default
  ace backup <channel> <directory>              snapshot a local or hosted channel's data into a new directory
  ace restore <directory> [--project <dir>] [--name <name>]
                                                restore a backup as a new local channel
  ace export <channel> <file>                    save a channel's chats as an editable seed file
  ace import <file> [--project <dir>] [--name <name>] [--now]
                                                add a seed as a new local channel; --now moves its
                                                newest message to now
  ace say <channel> [--chat <id>] [--json] <text…>
                                                post without invoking the agent and print the entry
  ace ask <channel> [--chat <id>] [--model <provider/id>] [--effort <level>] [--detach [--json]] <text…>
                                                prints the entry before waiting for the run
                                                exits 1 if the run fails or is stopped
                                                --effort is kept for later runs
                                                --detach returns after posting
  ace watch <channel> [--chat <id>] [--plans] [--builds]
            [--after <entry> [--once [--timeout <duration>] [--json]]]
                                                --after replays what comes after <entry>, then follows
                                                --once prints a message or a finished run's last reply
                                                timeout defaults to 30m, with bare numbers in seconds
  ace answer <channel> [--chat <id>] <text…>     answer the chat's waiting question in writing
  ace answer <channel> [--chat <id>] --choice <number> <call>
                                                select an option on the displayed question
  ace plan <channel> [--chat <id>] <plan> [--json]
  ace chat <channel> [--model <provider/id>]     open another chat
  ace stop <channel> [--chat <id>]               stop the chat's current run
  ace kill <channel>                             stop all work in the channel now
  ace move <channel> --compute                   move an idle channel to a cloud workspace, which it
                                                can't leave
  ace move <channel> --local                     bring an idle channel back from a hosting service
  ace agents <channel> on|off                    let others invoke agents
  ace project access <project>                   who can see a project, by folder or owner/name
  ace project share|unshare <project> team|<github login>
                                                give the team or one person every channel in it
  ace desktop <channel> on|off                   let the channel's agents use native desktop tools
  ace models                                     list choices for --model, including endpoint:<name>
  ace routing [usage|limits]                    show routes, usage or account limits as JSON
  ace routing preview|policy|discover            read JSON from stdin
  ace routing connect                            test and save a server from stdin JSON, including
                                                 any key. Synthetic generation may incur charges.
  ace routing remove <name>                     remove an unused server
  ace model [provider/id|endpoint:<name>|auto]   show or set the host preference for new chats
  ace key set <NAME>                             store a key in the OS keychain, read from stdin;
                                                 a running host saves it so it can read it unprompted
  ace key rm <NAME>
  ace directory [<url> | off]                    the team's directory, which lists every host's channels;
                                                 a running host checks it with ACE_SECRET first
  ace web [<url> | off]                          the deployed web app your devices may use with this host
  ace serve [--port ${config.port}] [--loopback] [--demo <script.json>]
                                                serve the app and its WebSocket gateway;
                                                 --loopback stays off the tailnet and the directory;
                                                 --demo runs scripted synthetic teammates (docs/demo.md)
  ace logs [--channel <ref>] [--trace <id>] [--level warn] [--since 10m] [--grep <text>]
           [-n 200] [--follow] [--json]              every process's logs, merged in time order
  ace open [--port ${config.port}]                          open this host's authenticated app
  ace open link [--port ${config.port}]                     show the private owner sign-in link in a terminal
  ace archive <channel> | unarchive <channel> | delete <channel> [--yes]
                                                delete asks first while a run is in progress
  ace --version

ace say and ace ask print the submission when the message is queued.

info, say, ask, answer, plan, watch, chat and stop also take a teammate's channel, by name or ID, through this
host's running gateway (open Neuve or run ace serve). Their host decides who may invoke its agents.

Models are provider/id, such as openai/gpt-6-astra or anthropic/claude-opus-5-5.
A credential such as OPENAI_API_KEY comes from ACE_OPENAI_API_KEY, then OPENAI_API_KEY, then the
keychain. Store keys there for the desktop app, which starts without your shell's environment.`;

// The app installs the command under another name for Canary.
const HELP = USAGE.replace(/\bace\b/g, config.command);

let flags: ReturnType<typeof parseHostArgs>["values"];
let invoked: string | undefined;

const model = parseModel;

function effort(value: string) {
	const parsed = EffortSchema.safeParse(value);
	if (parsed.success) return parsed.data;
	throw usageFailure(`--effort is one of ${EffortSchema.options.join(", ")}`);
}

function chat(): ChatId | undefined {
	return flags.chat === undefined ? undefined : Number(flags.chat);
}

function printPosted({ submission, entry }: MessagePosted, channel: { name: string; ref: string }, op: "say" | "ask") {
	const id = chat();
	if (flags.json) return console.log(JSON.stringify({ chat: id ?? ROOT_CONVERSATION_ID, submission, entry }));
	if (entry === undefined) return console.log(`Queued in ${channel.name} as submission ${submission}. No entry yet.`);
	const posted = op === "say" ? `Posted to ${channel.name}` : `Asked ${channel.name}'s agent`;
	console.log(`${posted} at entry ${entry}.`);
	if (op === "ask" && !flags.detach) return;
	const target = [config.command, "watch", channel.ref, ...(id === undefined ? [] : ["--chat", String(id)])];
	console.log([...target, "--after", String(entry), "--once"].map(shellWord).join(" "));
}

function cliAgent(target?: string): string | undefined {
	if (inheritedAceChat === undefined) return;
	const channel = inheritedAceChat.slice(0, inheritedAceChat.indexOf("/"));
	const identity = Identity.readAceChat(channel, inheritedAceChat);
	if (!channel || !identity) {
		throw new CliFailure("refused", "invalid_chat_identity", "NEUVE_ACE_CHAT is malformed. Expected <channel id>/<chat number>.");
	}
	const record = catalog.list().find(({ id }) => id === channel);
	if (!record) return `agent@${channel}`;
	return `agent@${target === channel ? identity.subagentId : catalog.channelSelf(record).name}`;
}

const authorFor = (target?: string) => cliAgent(target) ?? catalog.user;

const dim = (text: string) => `\x1b[2m${text}\x1b[0m`;
const bold = (text: string) => `\x1b[1m${text}\x1b[0m`;

function clip(text: string, length: number): string {
	const line = text.replace(/\s+/g, " ").trim();
	return line.length > length ? `${line.slice(0, length - 1)}…` : line;
}

/** Whether `(run ended)` already printed, so `ask` doesn't print a second ending. */
let runEnded = false;
/** Whether a reply failed or was stopped, so `ask` exits 1 for a script. */
let unanswered = false;

function render(event: Event, info: ChannelInfo) {
	const tag = event.chat === 1 && info.chats.length === 1 ? "" : dim(`[${event.chat}] `);
	switch (event.kind) {
		case "message":
			return console.log(`${tag}${bold(event.author)}: ${event.text}`);
		case "stopped":
			return console.log(dim(`${tag}Stopped by ${event.author}.`));
		case "reply": {
			if (event.error || event.stopped) unanswered = true;
			const ending = event.error
				? `\x1b[31m${event.text ? "\n" : ""}Run failed: ${event.error}\x1b[0m`
				: event.stopped
				? dim(`${event.text ? "\n" : ""}Stopped.`)
				: "";
			return console.log(`${tag}${bold(event.model)}: ${event.text}${ending}`);
		}
		case "tool": {
			if (event.unrun) return console.log(dim(`${tag}  → ${event.name} (not run)`));
			if (!QUESTION_TOOLS.has(event.name)) {
				return console.log(dim(`${tag}  → ${event.name} ${clip(JSON.stringify(event.args), 100)}`));
			}
			const planEntry = event.name === PLAN_ENTER_TOOL;
			const questions = planEntry ? PLAN_ENTER_QUESTIONS : (event.args as {
				questions: { question: string; options: { label: string }[] }[];
			}).questions;
			for (const item of questions) {
				console.log(`${tag}  ? ${item.question}`);
				const options = item.options.map(({ label }, index) => planEntry ? `${index + 1}. ${label}` : label);
				console.log(dim(`${tag}    ${options.join(" · ")}`));
			}
			const flag = event.chat === 1 ? "" : ` --chat ${event.chat}`;
			const answer = planEntry ? `--choice <number> ${event.call}` : "<text…>";
			return console.log(dim(`${tag}  (answer with: ace answer ${info.name}${flag} ${answer})`));
		}
		case "result":
			return console.log(dim(`${tag}  ${event.error ? "✗" : "←"} ${clip(event.text, 100)}`));
		case "plans":
			for (const plan of event.plans) console.log(`${tag}${plan.state} plan ${plan.id}  ${plan.title}`);
			return;
		case "builds":
			for (const build of event.builds) {
				const { plan, state } = build;
				const detail = state.kind === "failed" ? state.detail
					: state.kind === "unavailable" ? unavailableBuildReason(state)
					: undefined;
				console.log(`${tag}${plan.title} (${state.kind})${detail ? ` ${detail}` : ""}`);
				for (const { role, part, state, needs } of buildPathScopes(build)) {
					const name = part === undefined ? role : `${role} ${JSON.stringify(part)}`;
					const required = needs.length ? ` needs ${needs.map(need => JSON.stringify(need)).join(", ")}` : "";
					console.log(`${tag}  ${name} (${state})${required}`);
				}
			}
			return;
		case "plan-comments":
			for (const comment of event.comments) {
				console.log(`${tag}${comment.author}: ${comment.text}`);
				for (const reply of comment.replies) {
					console.log(`${tag}  ${reply.kind === "person" ? reply.author : reply.model}: ${reply.text}`);
				}
			}
			return;
		case "run":
			if (event.state !== "end") return;
			runEnded = true;
			return console.log(dim(`${tag}  (run ended)`));
	}
}

/** A channel's requests: its local worker, or a teammate's channel relayed by this host's gateway. */
type Session = { request<T = unknown>(request: Request, watch?: Watch): Promise<T>; close(): void };

/** Once watching; `ended` resolves when its channel or relaying host ends the watch. */
async function watch(session: Session, replay = true, after?: number) {
	const info = await session.request<ChannelInfo>({ op: "info", includeAutomatic: false });
	let live = false;
	const closed = Promise.withResolvers<void>();
	let runOpen = false;
	let runEnd: PromiseWithResolvers<void> | undefined;
	await session.request({ op: "watch", chat: chat(), stops: true, after, ...(replay && flags.plans ? { plans: true, planComments: true } : {}), ...(flags.builds ? { builds: true } : {}) }, {
		event(event) {
			if (event.kind === "live") return void (live = true);
			if (live || replay) render(event, info);
			if (event.kind === "run") {
				runOpen = event.state === "start";
				if (live && !runOpen) runEnd?.resolve();
			}
		},
		closed: () => closed.resolve(),
	});
	return {
		ended: closed.promise,
		waitForRunEnd() {
			if (runEnded && !runOpen) return;
			runEnd = Promise.withResolvers<void>();
			return Promise.race([runEnd.promise, closed.promise]);
		},
	};
}

/** Wait after an entry, as in Vercel Board's `wait` (packages/board/src/cli/main.ts), and finish on a message or completed run. */
async function watchOnce(session: Session, { after, duration, milliseconds }: WatchOnce, args: string[]) {
	type Match = Extract<Event, { kind: "message" | "reply" }>;
	type Reply = Extract<Match, { kind: "reply" }>;
	type Outcome = { event: Match; failure?: never } | { event?: Reply; failure: CliFailure };
	const match = Promise.withResolvers<Outcome & { info: ChannelInfo }>();
	const timer = setTimeout(() => {
		match.reject(new CliFailure("failed", "timeout", `Nothing came after entry ${after} within ${duration}.`, [{
			argv: [config.command, ...args],
			when: "To wait again",
		}]));
	}, milliseconds);
	try {
		void session.request<ChannelInfo>({ op: "info", includeAutomatic: false }).then(info => {
			const id = chat() ?? ROOT_CONVERSATION_ID;
			let busy = info.chats.some(chat => chat.id === id && chat.busy);
			let live = false;
			let snapshotRun = false;
			let reply: Reply | undefined;
			let lastTool: string | undefined;
			let toolStopped = false;
			const finish = (event: Match) => match.resolve({ event, info });
			const finishStopped = () => match.resolve({
				event: reply?.text ? reply : undefined, info,
				failure: new CliFailure("failed", "run_stopped", "The run was stopped."),
			});
			const finishRun = () => {
				if (toolStopped || reply?.stopped) return finishStopped();
				if (reply && !lastTool) return finish(reply);
				const tool = lastTool ? ` The last tool was ${lastTool}.` : "";
				match.reject(new CliFailure("failed", "run_no_reply", `The run ended without a reply after entry ${after}.${tool}`));
			};
			return session.request({ op: "watch", chat: id, after, stops: true }, {
				event(event) {
					switch (event.kind) {
						case "reply":
							reply = event;
							lastTool = undefined;
							toolStopped = false;
							return;
						case "tool":
							if (!event.unrun) {
								lastTool = event.name;
								toolStopped = false;
							}
							return;
						case "result":
							// Aborted tool results precede run:end. The channel records Stop afterward.
							if (event.stopped) toolStopped = true;
							return;
						case "stopped":
							return finishStopped();
						case "message":
							if (!live && reply && !lastTool) return finishRun();
							return finish(event);
						case "run":
							if (!live) {
								busy = event.state === "start";
								snapshotRun = busy;
							} else if (event.state === "end") {
								finishRun();
							}
							return;
						case "live":
							live = true;
							// The watch snapshot can be idle even if the earlier info read saw a run.
							if (!snapshotRun) busy = false;
							if (!busy && (reply || lastTool || toolStopped)) finishRun();
					}
				},
				closed: error => match.reject(new Error(error)),
			});
		}).catch(match.reject);
		const { event, info, failure } = await match.promise;
		if (event) {
			if (flags.json) {
				console.log(JSON.stringify(event));
			} else {
				render(event, info);
				console.log(`Entry ${event.entry}.`);
			}
		}
		if (failure) throw failure;
		if (event?.kind === "reply" && event.error !== undefined)
			throw new CliFailure("failed", "run_failed", event.error);
	} finally {
		clearTimeout(timer);
	}
}

/** Warns on stderr, since scripts read a new channel's name from stdout. */
function warnUnsandboxed({ unsandboxed }: catalog.Listing): void {
	if (unsandboxed) console.error("Warning: Sandboxes aren't available, so this channel's agents run directly on this computer, with your permissions.");
}

function ago(at: number): string {
	const minutes = Math.round((Date.now() - at) / 6e4);
	if (minutes < 1) return "just now";
	if (minutes < 60) return `${minutes}m ago`;
	return `${Math.round(minutes / 60)}h ago`;
}

/** `10m`, `2h`, `1d`, or an ISO time. */
function since(value: string): number {
	const duration = durationMs(value);
	return duration === undefined ? Date.parse(value) : Date.now() - duration;
}

function gateway(): Promise<GatewayClient> {
	return loopback.gateway(Number(flags.port || config.port));
}

function local<T>(request: HostRequest): Promise<T> {
	return loopback.local<T>(request, Number(flags.port || config.port));
}

/**
 * macOS asks before a host reads a keychain item another program saved, so this host's running
 * gateway (Ace Helper or ace serve) saves and removes keys, and joins the directory, for the CLI.
 */
async function isHostRunning(): Promise<boolean> {
	return (await health(Number(flags.port || config.port)))?.home === config.home;
}

/**
 * The running host's models, an account's among them, which only it lists; this process's own
 * when no host runs.
 */
async function hostModels(): Promise<ModelRef[] | undefined> {
	return await isHostRunning() ? await local<ModelRef[]>({ op: "models" }) : undefined;
}

/** The running host knows each owner's GitHub login, as the app shows it. */
async function roster(): Promise<Member[]> {
	return await isHostRunning() ? await local<Member[]>({ op: "team-roster" }) : [];
}

/** What a teammate can do in a channel from the app; everything else acts on this host's own. */
const SWITCH = new Set(["on", "off"]);

const participant = new Set(["info", "say", "ask", "answer", "plan", "watch", "chat", "stop"]);

/** What only a channel's owner can do, phrased for refusing a teammate's channel. */
/** A project by its folder on this host, by GitHub owner/name, or by the name it was opened as. */
async function projectRef(value: string): Promise<string> {
	let path = existsSync(value) ? value : undefined;
	if (!path) {
		const repo = githubRepo(value);
		if (repo) return projectId("", "", repo);
		const named = (await local<Project[]>({ op: "projects" })).filter((project) =>
			project.name.toLowerCase() === value.toLowerCase()
		);
		if (named.length > 1) {
			throw new Error(`More than one project is named ${value}; use its folder`);
		}
		if (!named[0]) {
			throw new Error(`${value} is neither a project, a folder here, nor a GitHub owner/name`);
		}
		path = named[0].path;
	}
	const { root, repo } = await projects.checkout(realpathSync(resolve(path)));
	const { host } = await local<Hello>({ op: "hello" });
	return projectId(host, root, repo);
}

function findPerson(people: Person[], login: string): Person {
	const lower = login.toLowerCase();
	const found = people.find((value) =>
		value.github?.toLowerCase() === lower || value.person.toLowerCase() === lower
	);
	if (!found) throw new Error(`No one on the team is ${login} yet; their Neuve must be running`);
	return found;
}

const VIA: Record<NonNullable<Person["via"]>, string> = {
	github: "reads it on GitHub",
	folder: "their folder",
	team: "shared with the team",
	share: "shared with them",
};

function printAccess(access: ProjectAccess) {
	for (const value of access.people) {
		const name = value.github || value.person;
		console.log(`${name.padEnd(24)} ${value.via ? VIA[value.via] : dim("no access")}`);
	}
	if (!access.direct) {
		console.log(dim("Only people who read it on GitHub, or whose folder it is, can share it."));
	}
}

const owned: Record<string, string> = {
	backup: "back it up",
	export: "export it",
	rename: "rename it",
	fork: "fork it",
	kill: "kill it",
	move: "move it",
	agents: "change its agent access",
	desktop: "change its desktop tools",
	archive: "archive it",
	unarchive: "unarchive it",
	delete: "delete it",
};

function mine(ref: string): boolean {
	return catalog.list().some((record) => record.id === ref || record.name === ref);
}

/** The listing `ref` names, by ID before name. */
function listed(listings: Listing[], ref: string): Listing | undefined {
	const identified = listings.filter((listing) => listing.id === ref);
	const matches = identified.length ? identified : listings.filter((value) => value.name === ref);
	if (matches.length > 1) throw new Error(`More than one channel is named ${ref}; use its ID`);
	return matches[0];
}

/** A channel this host runs, or else one a reachable teammate's host runs, with that host's name. */
async function join(ref: string): Promise<{ id: string; name: string; host?: string; session: Session }> {
	if (mine(ref)) {
		const record = catalog.find(ref);
		return { id: record.id, name: record.name, session: await Connection.open(record.id) };
	}
	const client = await gateway();
	try {
		const listing = listed(
			await within(client.request<Listing[]>({ op: "channels" })),
			ref,
		);
		if (!listing) throw new Error(`No channel ${ref} here or on a reachable teammate's host`);
		const session: Session = {
			request: (request, watch) => client.channel(listing.id, request, watch),
			close: () => client.close(),
		};
		return { id: listing.id, name: listing.name, host: listing.host, session };
	} catch (error) {
		client.close();
		throw error;
	}
}

/**
 * A channel this host runs, for an owner-only command. A teammate's channel the running host can
 * see is refused by its owner and host, since info, say, ask and watch accept the same name.
 */
async function own(ref: string, action: string): Promise<catalog.Listing> {
	if (mine(ref) || !(await isHostRunning())) return catalog.find(ref);
	const listing = listed(await local<Listing[]>({ op: "channels" }), ref);
	if (!listing) return catalog.find(ref);
	throw new CliFailure(
		"refused",
		"channel_owner_required",
		`${listing.name} is ${listing.owner}'s channel on ${listing.host}; only its owner can ${action}`,
	);
}

function printTabs(windows: WindowInfo[]): void {
	if (flags.json) return console.log(JSON.stringify(windows, null, 2));
	if (!windows.length) return console.log("No open channel windows");
	console.log("Window\tChannel\tTab\tType\tActive\tName");
	for (const window of windows) {
		for (const tab of window.tabs) {
			console.log([
				window.id,
				window.channel.id,
				tab.id,
				tab.type,
				tab.active ? "yes" : "no",
				JSON.stringify(tab.name),
			].join("\t"));
		}
	}
}

/** Another Ace's host keeps its port; this command reaches its own host on another one. */
function advice(conflict: HostConflict): CliFailure {
	if (conflict.reason === "owner") {
		return new CliFailure(
			"refused", "host_conflict",
			`${conflict.message}\nLeave it running. Pass --port for this host, or set ACE_HOME=${conflict.home} to use that one.`,
			[{
				argv: ["env", `ACE_HOME=${conflict.home}`, config.command, "ls", "--port", String(conflict.port), "--team"],
				when: "To list channels on the running host",
			}],
		);
	}
	return new CliFailure(
		"refused", "host_conflict",
		`${conflict.message}\nLeave it running. Use an ace from the same version, or give this ace its own host: set ACE_HOME and ACE_PORT to unused values and run ace serve --loopback.`,
	);
}

async function main(args: string[]) {
	const extended = await (await import("./runtime-hooks")).runtimeHooks().command?.(args);
	if (extended !== undefined) return extended;
	const { values, positionals, after, wait } = parseHostArgs(args, config.command);
	flags = values;
	const [command, ref, ...rest] = positionals;
	invoked = command;

	if (flags.version) {
		return console.log(
			config.version
				? `${config.command} ${config.version}`
				: "Neuve from source has no release version",
		);
	}
	if (flags.help || !command || command === "help") return console.log(HELP);
	// Shells start background jobs with SIGINT ignored and Bun keeps that, so `kill -INT` would not
	// end a backgrounded watch. A listener takes SIGINT back; serve shuts down with its own.
	if (command !== "serve") process.on("SIGINT", () => process.exit(130));
	if (command !== "serve" && command !== "logs") {
		openLog("cli");
		log("info", "cli.command", { command, ...(ref && command !== "open" && command !== "routing" ? { ref } : {}) });
	}
	switch (command) {
		case "tabs":
			if (positionals.length !== 1) throw usageFailure("ace tabs [--port <port>] [--json]");
			return printTabs(await local<WindowInfo[]>({ op: "windows" }));
		case "tab": {
			if (ref !== "rename" || rest.length !== 4) {
				throw usageFailure("ace tab rename <window> <channel> <tab> <name> [--port <port>] [--json]");
			}
			const [window, channel, tab, value] = rest as [string, string, string, string];
			const name = value.trim();
			if (name.length > 80) throw usageFailure("Tab names must be at most 80 characters");
			const updated = await local<WindowInfo>({ op: "tab-rename", window, channel, tab, name });
			return printTabs([updated]);
		}
		case "logs": {
			const filter: Filter = {};
			// Ids of channels this host doesn't know, such as a peer's, filter as given.
			if (flags.channel) {
				filter.channel = catalog.list().find((r) => r.name === flags.channel)?.id ?? flags.channel;
			}
			if (flags.trace) filter.trace = flags.trace;
			if (flags.level) filter.level = flags.level;
			if (flags.since) {
				filter.since = since(flags.since);
				if (Number.isNaN(filter.since)) {
					throw usageFailure("--since takes a duration such as 10m, 2h or 1d, or a date");
				}
			}
			if (flags.grep) filter.grep = flags.grep;
			if (flags.follow) return follow(filter, !!flags.json);
			print(filter, Number(flags.lines || 200), !!flags.json);
			if (!flags.json) console.error(`\x1b[2m${logDir}\x1b[0m`);
			return;
		}
		case "new": {
			const dir = await project(resolve(flags.project || "."));
			const model = flags.model ? parseModel(flags.model) : undefined;
			if (model) await checkModel(model, await hostModels());
			const record = catalog.create(dir, model, flags.name);
			warnUnsandboxed(record);
			return console.log(`${record.name}\t${record.id}`);
		}
		case "ls": {
			if (flags.team) {
				console.log(["NAME", "ID", "STATE", "HOST", "OWNER", "PROJECT"].join("\t"));
				for (const listing of await local<Listing[]>({ op: "channels" })) {
					if (listing.state === "archived" && !flags.all) continue;
					const { name, id, state, host, owner, project } = listing;
					console.log([name, id, state, host, owner, project].join("\t"));
				}
				return;
			}
			console.log(["NAME", "ID", "STATE", "MODEL", "PROJECT"].join("\t"));
			for (const record of catalog.list()) {
				if (record.archived && !flags.all) continue;
				const running = isRunning(record.id) ? "running" : "dormant";
				const state = record.archived ? "archived" : running;
				console.log(
					[
						record.name,
						record.id,
						state,
						record.model ? modelName(record.model) : "automatic",
						record.project,
					].join("\t"),
				);
			}
			return;
		}
		case "restore": {
			if (positionals.length !== 2) {
				throw usageFailure("ace restore <backup-directory> [--project <dir>] [--name <name>]");
			}
			const record = await restore(ref!, { dir: flags.project, name: flags.name });
			warnUnsandboxed(record);
			return console.log(`${record.name}\t${record.id}`);
		}
		case "import": {
			if (positionals.length !== 2) {
				throw usageFailure("ace import <seed-file> [--project <dir>] [--name <name>] [--now]");
			}
			const record = await importSeed(ref!, {
				dir: flags.project || process.cwd(),
				name: flags.name,
				now: flags.now,
			});
			warnUnsandboxed(record);
			return console.log(`${record.name}\t${record.id}`);
		}
		case "routing": {
			if (inheritedAceChat !== undefined) throw new CliFailure("refused", "routing_owner", "Only the host owner can use routing and usage outside a channel.");
			const { routingCommand } = await import("./routing-cli");
			const value = await routingCommand(positionals.slice(1), local, () => Bun.stdin.text());
			return console.log(JSON.stringify(value, null, flags.json ? undefined : 2));
		}
		case "models": {
			for (const m of (await hostModels()) ?? (await models())) console.log(modelName(m));
			return;
		}
		case "project": {
			const [value, who] = rest;
			if (!value || !["access", "share", "unshare"].includes(ref!)) {
				throw usageFailure("ace project access|share|unshare <project> [team|<github login>]");
			}
			const project = await projectRef(value);
			const access = await local<ProjectAccess>({ op: "project-access", project });
			if (ref === "access") return printAccess(access);
			if (!who) throw usageFailure(`ace project ${ref} <project> team|<github login>`);
			const person = who === "team" ? TEAM : findPerson(access.people, who).person;
			const shared = ref === "share";
			await local({ op: "project-share", project, person, shared });
			if (!shared) {
				return console.log(
					`${person === TEAM ? "The team" : who} no longer sees it through a share.`,
				);
			}
			const channels = await local<Listing[]>({ op: "channels" });
			const others = new Set(
				channels.filter((value) => channelProject(value) === project).map((value) => value.owner),
			);
			others.delete(catalog.user);
			others.delete(person);
			const names = [...others].map((owner) =>
				access.people.find((value) => value.person === owner)?.github || owner
			);
			return console.log(
				`${person === TEAM ? "The team" : who} can now see every channel in it${
					names.length ? `, including ${names.join(", ")}'s,` : ""
				} and any created later.`,
			);
		}
		case "directory": {
			const url = ref === "off" ? null : ref;
			const rejoined = !!url && directory.url() === directory.canonical(url);
			const running = await isHostRunning();
			if (ref && running) await local({ op: "directory-set", url });
			else if (ref) await directory.configure(url || undefined);
			if (!running) {
				const joined = directory.url();
				if (!joined) return console.log("No directory");
				console.log(joined);
				return console.log(dim("Neuve isn't running here, so this Mac isn't syncing it."));
			}
			const { directory: status, tailscale } = await local<Diagnostics>({ op: "diagnostics" });
			if (!status.url) return console.log("No directory");
			console.log(
				rejoined ? `Already joined ${status.url}` : url ? `Joined ${status.url}` : status.url,
			);
			if (tailscale.loopback) {
				return console.log(dim("This host runs with --loopback, so it doesn't sync it."));
			}
			if (status.serving) console.log("This Mac serves it.");
			else if (status.server) console.log(`${status.server} serves it.`);
			if (status.error) {
				return console.log(`Last sync failed ${ago(status.failed!)}: ${status.error}`);
			}
			return console.log(status.synced ? `Synced ${ago(status.synced)}.` : "Not synced yet.");
		}
		case "web": {
			if (ref) web.configure(ref === "off" ? undefined : ref);
			return console.log(web.app() ?? "No web app");
		}
		case "model": {
			const running = await isHostRunning();
			if (ref) {
				const model = ref === "auto" ? null : parseModel(ref);
				if (running) await local({ op: "preferences", model });
				else await setModel(model);
			}
			const saved = preference();
			if (saved) console.log(modelName(saved));
			else {
				// The host owns the live account list and the keys. Resetting a preference needs no local credential read.
				const picked = running
					? (await local<RouteDecision>({ op: "routing-preview", task: { purpose: "chat" } })).model
					: ref ? undefined : await defaultModel().catch(() => undefined);
				console.log(picked ? `Automatic (${modelName(picked)})` : "Automatic");
			}
			if (config.model) console.log(`Overridden by ACE_MODEL=${config.model}`);
			return;
		}
		case "open": {
			if ((ref !== undefined && ref !== "link") || rest.length)
				throw usageFailure(`${config.command} open [link] [--port <port>]`);
			if (ref === "link" && (flags.json || !process.stdin.isTTY || !process.stdout.isTTY))
				throw new CliFailure("refused", "private_terminal_required", "Show the owner sign-in link in a private terminal without --json or redirection.");
			const port = Number(flags.port || config.port);
			const info = await health(port);
			if (!info || info.home !== config.home) {
				if (config.command === "neuve ace")
					throw new CliFailure("refused", "host_not_running", "Start neuve workspace in your project first.");
				throw loopback.hostNotRunning(port, "Start this host with ace serve first");
			}
			const url = appUrl(port);
			url.hash = new URLSearchParams({ token: token() }).toString();
			if (ref === "link")
				return console.log(`Open this link in your browser. Keep it private. It grants owner access.\n${url.href}`);
			// An opener can echo its arguments in diagnostics or in a spawn error.
			let opened = false;
			try {
				opened = Bun.spawnSync([process.platform === "darwin" ? "open" : "xdg-open", url.href], {
					stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: 10_000,
				}).success;
			} catch {}
			const link = `${config.command} open link${flags.port ? ` --port ${port}` : ""}`;
			if (!opened) throw new CliFailure("refused", "browser_open_failed",
				`Could not open Neuve in your browser. Run ${link} in a private terminal to sign in manually.`);
			return console.log(`Asked your browser to open ${url.origin}. If it didn't open, run ${link} in a private terminal.`);
		}
		case "serve":
			return serve(Number(flags.port || config.port), !!flags.loopback, flags.demo);
		case "key": {
			const name = rest[0];
			if (!name || !/^[A-Z][A-Z0-9_]*$/.test(name)) {
				throw usageFailure("ace key set|rm <NAME>, such as OPENAI_API_KEY");
			}
			const running = await isHostRunning();
			if (ref === "rm") {
				const removed = running
					? await local<boolean>({ op: "key-forget", name })
					: await forget(name);
				return console.log(removed ? `Removed ${name}` : `No ${name} in the keychain`);
			}
			if (ref !== "set") throw usageFailure("ace key set|rm <NAME>");
			// From stdin so the key stays out of shell history and the process list.
			if (process.stdin.isTTY) process.stderr.write(`${name} (end with Ctrl-D): `);
			const value = (await new Response(Bun.stdin.stream()).text()).trim();
			if (!value) throw usageFailure("No key on stdin");
			if (running) await local({ op: "key-store", name, value });
			else await store(name, value);
			return console.log(
				`Stored ${name} in the keychain${running ? " through the running host" : ""}`,
			);
		}
	}

	if (!ref) throw usageFailure(`ace ${command} needs a channel`);
	const text = rest.join(" ");
	if (participant.has(command)) {
		const { id, name, host, session } = await join(ref);
		try {
			switch (command) {
				case "info": {
					// docs/terms.md names it agent access, after `ace agents`; `shared` is the wire name.
					const { shared, owner, ...info } = await session.request<ChannelInfo>({ op: "info" });
					const members = await roster();
					const self = members.find((member) => member.self);
					return console.log(JSON.stringify(
						{
							...info,
							host: host || self?.host,
							owner: members.find((member) => member.login === owner)?.github || owner,
							agents: shared,
						},
						null,
						2,
					));
				}
				case "say": {
					if (!text) throw usageFailure("Nothing to say");
					const receipt = await session.request<MessagePosted>({ op: "say", chat: chat(), author: authorFor(id), text });
					return printPosted(receipt, { name, ref }, "say");
				}
				case "ask": {
					if (!text) throw usageFailure("Nothing to ask");
					const agent = cliAgent(id);
					const body = {
						op: "ask",
						chat: chat(),
						author: agent ?? catalog.user,
						text,
						attended: agent ? undefined : false,
						model: flags.model ? model(flags.model) : undefined,
						// The channel refuses a level the model does not list, naming those it does.
						effort: flags.effort === undefined ? undefined : effort(flags.effort),
					} as const;
					// The channel refuses by the owner's Tailscale login; name them as the app does.
					const refused = async (error: Error): Promise<never> => {
						const { shared, owner } = await session.request<ChannelInfo>({ op: "info" });
						if (shared || owner === catalog.user) throw error;
						const github = (await roster()).find((member) => member.login === owner)?.github;
						if (!github) throw error;
						const message = error.message.replace(owner, github);
						throw error instanceof ChannelRefusal
							? new ChannelRefusal(error.reason, message)
							: new Error(message);
					};
					const watching = flags.detach ? undefined : await watch(session, false);
					const receipt = await session.request<MessagePosted>(body).catch(refused);
					printPosted(receipt, { name, ref }, "ask");
					if (!watching) return;
					process.prependListener("SIGINT", () => {
						console.log(dim(`\nDetached; the run continues. Stop it with: ace stop ${name}`));
						process.exit(130);
					});
					const status = await session.request<string>({ op: "wait", submission: receipt.submission });
					await watching.waitForRunEnd();
					if (status === "unanswered" || unanswered)
						throw new CliFailure("failed", "ask_unanswered", "The run failed or stopped before answering.");
					return;
				}
				case "answer": {
					const target = { op: "answer", chat: chat(), author: authorFor(id) } as const;
					if (flags.choice === undefined) {
						if (!text) throw usageFailure("Nothing to answer");
						await session.request({ ...target, text });
					} else {
						const choice = Number(flags.choice);
						const [call] = rest;
						if (!Number.isSafeInteger(choice) || choice < 1 || !call || rest.length !== 1) {
							throw usageFailure("Give a positive option number and the call shown by ace watch.", [{
								argv: [config.command, "watch", ref],
								when: "To find the waiting question",
							}]);
						}
						await session.request({ ...target, call, answers: [{ choices: [choice - 1] }] });
					}
					return console.log(`Answered the question in ${name}.`);
				}
				case "plan": {
					const [plan] = rest;
					if (!plan || rest.length !== 1) throw usageFailure("Give the plan shown by ace watch --plans.", [{
						argv: [config.command, "watch", ref, "--plans"],
						when: "To find the plan",
					}]);
					const value = await session.request<{ hash: string; text: string }>({ op: "plan", chat: chat(), plan });
					if (flags.json) return console.log(JSON.stringify(value));
					console.error(`SHA-256 ${value.hash}`);
					process.stdout.write(value.text);
					return;
				}
				case "watch":
					if (wait) return await watchOnce(session, wait, args);
					return await (await watch(session, true, after)).ended;
				case "chat": {
					const body = {
						op: "chat",
						author: authorFor(id),
						model: flags.model ? model(flags.model) : undefined,
					} as const;
					return console.log((await session.request<{ chat: number }>(body)).chat);
				}
				case "stop": {
					const author = authorFor(id);
					// Stopping settles either way, so the chat's state beforehand says whether a run ended.
					const { chats } = await session.request<ChannelInfo>({ op: "info" });
					const chatId = chat();
					const busy = chats.find((value) =>
						chatId === undefined ? value.parent === undefined : value.id === chatId
					)?.busy;
					await session.request({ op: "stop", chat: chatId, author });
					return console.log(
						busy ? `Stopped the run in ${name}.` : `Nothing was running in ${name}.`,
					);
				}
			}
		} finally {
			session.close();
		}
	}
	const record = await own(ref, owned[command]!);
	switch (command) {
		case "backup":
			if (rest.length !== 1) throw usageFailure("ace backup <channel> <new-directory>");
			console.log(await backup(record, rest[0]!));
			console.log("Channel data saved. Back up project files and lane worktrees separately.");
			return;
		case "export":
			if (rest.length !== 1) throw usageFailure("ace export <channel> <file>");
			return console.log(await exportSeed(record, rest[0]!));
		case "rename":
			if (rest.length !== 1) throw usageFailure("ace rename <channel> <name>");
			await request(record.id, { op: "rename", author: authorFor(record.id), name: rest[0]! });
			return console.log(`Renamed ${record.name} to ${rest[0]}.`);
		case "fork": {
			const forked = await fork(record.id, authorFor());
			warnUnsandboxed(forked);
			return console.log(forked.name);
		}
		case "kill": {
			const agent = cliAgent(record.id);
			const work = record.busy ? "stopped its agent's run" : "no agent was working";
			// A running host owns the channel's terminals and closes them with it, as for the app.
			if (!await isHostRunning()) {
				await kill(record.id, agent);
				return console.log(`Killed ${record.name}: ${work}.`);
			}
			const shells = await local<TerminalShell[]>({ op: "terminals", channel: record.id });
			await local({
				op: "channel",
				channel: record.id,
				request: { op: "kill", author: agent ?? catalog.user },
			});
			const closed = shells.length
				? `closed ${shells.length} terminal${shells.length === 1 ? "" : "s"}`
				: "no terminals were open";
			return console.log(`Killed ${record.name}: ${work}; ${closed}.`);
		}
		case "move": {
			// `--hosted <url>` only finishes a move to a hosting service that an earlier version started.
			if ([flags.hosted, flags.local, flags.compute].filter(Boolean).length !== 1) {
				throw usageFailure("ace move <channel> --local | --compute");
			}
			await move(record.id, flags.local ? "local" : flags.compute ? "compute" : flags.hosted!, authorFor(record.id));
			const moved = catalog.read(record.id);
			return console.log(
				`${moved.name} now runs ${
					moved.compute
						? "in a cloud workspace"
						: moved.hosted
						? `at ${moved.hosted}`
						: "on this host"
				}`,
			);
		}
		case "agents": {
			if (rest.length !== 1 || !SWITCH.has(rest[0]!)) {
				throw usageFailure("ace agents <channel> on|off");
			}
			const shared = rest[0] === "on";
			await request(record.id, { op: "share", author: authorFor(record.id), shared });
			const reach = record.isolated || record.compute || record.hosted ? "with this channel's permissions" : "as you on this machine";
			return console.log(
				shared
					? `Agent access is on for ${record.name}. Teammates can run commands ${reach}.`
					: `Agent access is off for ${record.name}. Only you can ask its agents.`,
			);
		}
		case "desktop": {
			if (rest.length !== 1 || !SWITCH.has(rest[0]!)) {
				throw usageFailure("ace desktop <channel> on|off");
			}
			const enabled = rest[0] === "on";
			await request(record.id, { op: "desktop", author: authorFor(record.id), enabled });
			return console.log(
				enabled
					? `Desktop tools are on for ${record.name}. Its agents can operate this machine's apps.`
					: `Desktop tools are off for ${record.name}. Its agents' new desktop calls are refused.`,
			);
		}
		case "archive":
		case "unarchive": {
			const archived = command === "archive";
			const author = archived ? authorFor(record.id) : undefined;
			const kept = await isHostRunning()
				? await local<string | undefined>({ op: "archive", channel: record.id, archived, author })
				: (await archive(record.id, archived, undefined, author)).kept;
			console.log(
				archived
					? `Archived ${record.name}. Resume it with: ace unarchive ${record.name}`
					: `Unarchived ${record.name}.`,
			);
			if (kept) console.log(kept);
			return;
		}
		case "delete": {
			if (record.busy && !flags.yes) {
				const busy = `${record.name} has a run in progress.`;
				if (!process.stdin.isTTY) {
					throw new CliFailure("refused", "channel_busy", busy, [
						{ argv: [config.command, "stop", record.name], when: "To stop the current run" },
					]);
				}
				if (!/^y(es)?$/i.test(prompt(`${busy} Delete it anyway? [y/N]`)?.trim() || "")) {
					return console.log(`Kept ${record.name}.`);
				}
			}
			const author = authorFor(record.id);
			const kept = await isHostRunning()
				? await local<string | undefined>({ op: "delete", channel: record.id, author })
				: await remove(record.id, author);
			console.log(`Deleted ${record.name}. Its lane branches remain in ${record.project}.`);
			if (kept) console.log(kept);
			return;
		}
	}
}

const args = process.argv.slice(2);
try {
	process.exit((await main(args)) ?? 0);
} catch (error) {
	log("error", "cli.failed", { command: invoked ?? args[0], ...failure(error) });
	const result = error instanceof HostConflict ? advice(error)
		: error instanceof ChannelRefusal ? new CliFailure("refused", error.reason, error.message)
		: asCliFailure(error);
	process.exit(reportFailure(result, args));
}
