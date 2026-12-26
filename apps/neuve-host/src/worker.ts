import { errorFrame } from "@ace/channel/frame";
import {bindWorkerCatalog} from "./worker-runtime";
import {clearClose, recordClose} from "./worker-close";
import { RequestSchema as NativeChannelRequestSchema } from "@ace/channel/parse";
const parseNativeChannelRequest = (value: unknown) => NativeChannelRequestSchema.parse(value);
import { openChannel, workerStorage, extensionRequest } from "./worker-runtime";
import { parseWorkerEnvelope } from "./parse";
import { manageStorage } from "./storage";
import { existsSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createServer, type Socket } from "node:net";

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

import { Channel, type Envelope, type Frame } from "@ace/channel";
import { Identity, Sessions } from "@neuve/records-core/capture";

import * as catalog from "./catalog";
import { request } from "./client";
import { localChatFile } from "./chat-file-path";
import { browser } from "./browser";
import { desktop, desktopAvailable } from "./desktop";
import { installEndpoints } from "./endpoint";
import { images } from "./images";
import { models, seal, workerEnv } from "./keys";
import { hasHost } from "./ownership";
import { defaultModel, leaveIsolates } from "./manage";
import { lines } from "./lines";
import { failure, log, open } from "./log";
import type { People, WorkerInfo, WorkerRequest } from "./protocol";
import { tabs } from "./tabs";
import { config, requireHostedIsolation } from "./host-config";
import { config as hostHome } from "./config";
import { isolates, leftBehind, planRecovery } from "./isolate";
import { channelContainer, checkVmStorage, cleanupCheck } from "./vm-storage";
import { neuveAdmission } from "./isolate-neuve";
import { isolatedLane } from "./review";
import { runtimeHooks } from "./runtime-hooks";
import { bringIn, forwardOutbox } from "./arrivals";
import { pushNotes } from "./push-notes";
import { hostedAgentsPaused, vmPreferences } from "./preferences";

const RETIRE_AFTER = 10 * 60_000;
/** An archived channel keeps its history as it was archived. */
const ARCHIVED = new Set(["say", "ask", "select", "chat", "react", "delete", "edit", "panel-change", "plan-approve", "build-merge", "approval-answer", "permissions"]);
for (const op of ["plan-comment", "plan-comment-reply", "plan-comment-edit", "plan-comment-remove", "plan-comments-send"]) {
	ARCHIVED.add(op);
}

delete process.env[Identity.ACE_CHAT_VARIABLE];
seal();

const id = process.argv[2];
open(`channel-${id}`, { channel: id });
const paths = catalog.paths(id);
await bindWorkerCatalog();

if (!catalog.lock(id)) {
	log("info", "worker.redundant");
	process.exit(0);
}
// A delete removes the record while it holds the lock, so read it only once this worker does.
if (!existsSync(paths.record)) {
	rmSync(paths.pid, { force: true });
	log("info", "worker.deleted");
	process.exit(0);
}
let record = catalog.read(id);
if (config.hosted) catalog.bind({ home: config.home, user: config.user, local: true, hostedProject: record.project });
try {
	requireHostedIsolation(record);
} catch (error) {
	catalog.unlock(id);
	log("error", "worker.refused", failure(error));
	process.exit(1);
}
// A hosted or moving channel's local storage is parked; waking it would fork the channel's history.
if (record.hosted || record.moving) {
	rmSync(paths.pid, { force: true });
	log("info", "worker.parked", { hosted: record.hosted, moving: record.moving?.to });
	process.exit(0);
}
log("info", "worker.start", { bun: Bun.version });
// Only personal workspaces may carry on in host folders when their VM runtime is gone.
if (record.isolated && !config.isolates) record = await leaveIsolates(id, vmPreferences().enabled);

// Model SDKs turn a failed request into "Connection error." and pi-ai keeps only that message, so
// the network error that explains it is logged here before it is wrapped.
const send = globalThis.fetch;
globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
	try {
		return await send(input, init);
	} catch (error) {
		const url = new URL(input instanceof Request ? input.url : input);
		log("warn", "fetch.failed", { url: url.origin + url.pathname, ...failure(error) });
		throw error;
	}
}, send);
rmSync(paths.socket, { force: true });
catalog.busy(id, false);
clearClose(paths.base);

const envs = new Map<string, NodeExecutionEnv>();
/** With isolates set up, a chat's calls run only in its isolate; the host's own Git calls name no chat. */
const isolatesRoot = record.isolated ? config.isolates : undefined;
const isolationLanes = config.lanes && paths.lanes ? { lanes: paths.lanes, name: record.prefix || record.name } : undefined;
const neuve = runtimeHooks().worker?.neuve;
const isolated = isolatesRoot ? isolates({
	root: isolatesRoot,
	container: channelContainer(record),
	checkStorage: checkVmStorage,
	channel: id,
	project: record.project,
	planRef: (chat, cwd) => channel.isolatePlanRef(chat, cwd),
	checkCommand: (chat, lane, command, folder, call, signal) =>
		channel.commandPermissions(chat, lane).check(command, folder, call, signal),
	...(isolationLanes ? { lanes: isolationLanes } : {}),
	...(neuve ? { admit: neuve.admit(id), neuve: {
		command: neuve.command,
		admit: neuveAdmission(chat => neuve.holdsAgent(id, chat)),
		reviews: chat => channel.reviewed(chat),
		async lane(chat: number, cwd: string) {
			const held = await channel.laneAt(cwd);
			if (held?.chat !== chat) return;
			const lane = await isolatedLane(record, chat, held.name);
			if (lane.path === cwd) return { ...lane, base: held.base };
		},
	} } : {}),
	shared: [
		...(config.hosted ? [] : [{ source: join(homedir(), ".agents", "skills"), target: "/root/.agents/skills" }]),
		...(config.skills ? [{ source: config.skills, target: config.skills }] : []),
	],
	door: {
		async arrived(arrival) {
			const started = performance.now();
			const commits = await bringIn(record.project, id, arrival);
			log("info", "isolate.arrived", { chat: arrival.chat, ref: arrival.ref, commits: commits.length, ms: Math.round(performance.now() - started) });
		},
		outbox: outbox => forwardOutbox({ ...outbox, project: record.project, channel: id, ...(isolationLanes ? { lanes: isolationLanes } : {}), log,
			closing: () => exiting,
			coordinates: chat => channel.coordinates(chat),
			holder: async (cwd): Promise<number | undefined> => (await channel.laneAt(cwd))?.chat }),
	},
	log,
}) : undefined;
// VMs a worker before this one left running, as one that crashed with calls open does.
await isolated?.recover().catch((error: unknown) => {
	log(config.hosted ? "error" : "warn", "isolate.recover.failed", failure(error));
	if (config.hosted) {
		catalog.unlock(id);
		process.exit(1);
	}
});
const isolatedEnvs = new Map<string, ExecutionEnv>();
/** What chats of a channel that left its isolates have yet to be told, each said once, at the chat's first shell call. */
const waiting = isolated ? new Map<number, string>() : await leftBehind({ root: join(hostHome.home, "isolates"), channel: id, project: record.project })
	.catch((error: unknown) => { log("warn", "isolate.left.unread", failure(error)); return new Map<number, string>(); });
const storage = await workerStorage(id, paths.base, paths.storage);
const closeSession = await Sessions.openAceChannelSession(record.project, id, (error) =>
	log("warn", "worker.session.unavailable", failure(error)),
);
let exiting = false;
let restart: ((environment: NodeJS.ProcessEnv) => never) | undefined;
let frozen = false;
const pushOutcomes = isolated && pushNotes(isolated, () => {
	const current = catalog.read(id);
	return !exiting && !frozen && !current.archived && !current.moving && !current.hosted;
}, log, hostedAgentsPaused);
let people: People = {};
const channel: Channel = await openChannel({
	id,
	...(config.hosted ? { people: () => people } : { manageStorage }),
	name: record.name,
	prefix: record.prefix,
	named: record.named,
	claim: async (name, exact) => catalog.claim(id, name, exact),
	onMetadata: (value) => catalog.metadata(id, value),
	onPlans: (plans) => catalog.plans(id, plans),
	onActivity: (at) => catalog.activity(id, at),
	onBusy: (busy) => catalog.busy(id, busy),
	onRun: (ran) => catalog.ran(id, ran),
	...(isolated && pushOutcomes ? {
		feed: (harness, submitInput) => {
			isolated.bindPushOutcomes(harness);
			return pushOutcomes.feed(harness, submitInput);
		},
		onIdle: chat => { void pushOutcomes.onIdle(chat); },
	} : {}),
	onSaid: (said) => catalog.said(id, said),
	owner: record.owner,
	project: record.project,
	model: record.model,
	lane: record.lane,
	defaultModel,
	storage,
	models: config.hosted ? installEndpoints(createModels(), undefined, true) : models(),
	images,
	...(config.hosted ? {} : { desktop, desktopAvailable, browser, tabs: tabs(id) }),
	env(cwd, chat, existingOnly) {
		if (existingOnly && isolated && chat !== undefined) return isolated.env(cwd, chat, existingOnly);
		const key = JSON.stringify([cwd, chat]);
		if (isolated && chat !== undefined) {
			let env = isolatedEnvs.get(key);
			if (!env) isolatedEnvs.set(key, env = isolated.env(cwd, chat));
			return env;
		}
		let env = envs.get(key);
		if (!env) {
			const shellEnv = chat === undefined ? undefined : Identity.aceChatEnvironment(id, chat);
			envs.set(key, env = new NodeExecutionEnv({ cwd, shellEnv }));
			let plan = planRecovery(record.project, isolationLanes, cwd);
			if (chat !== undefined && (waiting.has(chat) || plan)) {
				const exec = env.exec.bind(env);
				env.exec = async (command, options, context) => {
					const result = await exec(command, options, context);
					if (options?.onOutput) {
						const notice = waiting.get(chat);
						if (notice && waiting.delete(chat)) options.onOutput(notice, context);
						const check = plan;
						plan = undefined;
						const saved = await check?.().catch((error: unknown) => { log("warn", "isolate.left.unread", failure(error)); });
						if (saved) options.onOutput(saved, context);
					}
					return result;
				};
			}
		}
		return env;
	},
	localChatFile: (cwd, path) => localChatFile({ cwd, path, project: record.project }),
	directory: {
		self: catalog.channelSelf(record),
		// Delivery carries an agent author, with no person's grant to another hosted channel.
		list: async () => config.hosted ? [] : catalog.list().filter((other) => other.id !== id && !other.archived),
		async deliver(delivery) {
			if (config.hosted) throw new Error("Hosted agents can only message their own channel");
			const op = delivery.invoke ? "ask" : "say";
			const { channel: target, chat, author, text, requestId } = delivery;
			await request(target, {
				op,
				...(chat === undefined ? {} : { chat }),
				author,
				text,
				requestId,
			});
		},
	},
	log,
}, paths.base, isolated && { repository: isolated.repository, ref: (chat, path) => isolated.ref(chat, path), work: (chat, path) => isolated.work(chat, path), pushBranch: isolated.pushBranch, landed: (ref) => isolated.landed(ref), teardown: (chat) => isolated.teardown(chat) }, isolated && ((cwd, chat) => isolated.executor(cwd, chat))).catch(async (error: unknown) => {
	try { await closeSession?.(); }
	catch (cleanup) { throw new AggregateError([error, cleanup], "Worker startup and session cleanup failed"); }
	throw error;
});

const clients = new Set<Socket>();
let quiet = Date.now();
/** Requests between admission and reply; a move waits for them so none lands after its snapshot. */
let admitting = 0;
let drained = Promise.withResolvers<void>();

/** Stop admitting requests, let admitted ones finish, then exit if no work remains for the move. */
async function freeze(): Promise<void> {
	frozen = true;
	if (admitting) await drained.promise;
	if (await channel.isIdle()) return;
	frozen = false;
	throw new Error("The channel is busy; stop its work before moving it");
}

async function exit(kill: boolean, reason: string, replace?: typeof restart) {
	// A stop during upgrade cleanup cancels replacement without starting cleanup twice.
	restart = replace;
	if (exiting) return;
	exiting = true;
	const deadline = performance.now() + config.workerCloseTimeoutMs;
	log("info", "worker.exit", { reason, kill, clients: clients.size });
	const errors: unknown[] = [];
	try {
		if (kill) await channel.kill();
		await channel.close();
	} catch (error) { errors.push(error); log("error", "worker.close.failed", failure(error)); }
	catalog.busy(id, false);
	for (const env of envs.values()) {
		try { await env.cleanup(BACKGROUND_CONTEXT); } catch (error) { errors.push(error); log("error", "worker.cleanup.failed", failure(error)); }
	}
	try { await isolated?.close(deadline - performance.now()); } catch (error) { errors.push(error); log("error", "worker.isolates.close.failed", failure(error)); }
	try { await closeSession?.(); } catch (error) { errors.push(error); log("error", "worker.session.close.failed", failure(error)); }
	recordClose(paths.base, errors);
	server.close();
	rmSync(paths.socket, { force: true });
	rmSync(paths.pid, { force: true });
	for (const client of clients) client.destroy();
	if (!errors.length) restart?.(workerEnv());
	process.exit(errors.length || reason === "resume-failed" ? 1 : 0);
}

function serve(socket: Socket) {
	clients.add(socket);
	log("debug", "client.open", { clients: clients.size });
	const watches: { stop(): Promise<unknown> }[] = [];
	const send = (frame: Frame) => socket.writable && socket.write(`${JSON.stringify(frame)}\n`);
	socket.on("error", (error) => {
		log("warn", "client.error", { error: error.message });
		socket.destroy();
	});
	socket.on("close", () => {
		clients.delete(socket);
		quiet = Date.now();
		for (const watch of watches) watch.stop();
	});
	lines(socket, async (line) => {
		let frame: number | undefined;
		try {
			const {id: parsedId, trace, people: names, localOwner, ...body} = parseWorkerEnvelope(line);
			if (config.hosted && names) people = names;
			frame = parsedId;
			if (body.op === "worker") {
				return send({ id: frame, ok: true, value: { id, pid: process.pid } satisfies WorkerInfo });
			}
			if (exiting) throw new Error("The channel worker is shutting down");
			if (frozen) throw new Error("The channel is moving");
			if (body.op === "freeze") {
				await freeze();
				send({ id: frame, ok: true, value: null });
				return exit(false, "move");
			}
			if (body.op === "export") return send({ id: frame, ok: true, value: await channel.export() });
			if (catalog.read(id).archived && ARCHIVED.has(body.op)) {
				throw new Error("The channel is archived");
			}
			// `wait` lasts as long as a run, which the move's busy check already refuses.
			const admitted = body.op !== "wait";
			if (admitted) admitting++;
			let value: unknown;
			try {
				if (body.op === "resume-agents") {
					if (config.hosted && !catalog.read(id).archived && !hostedAgentsPaused()) {
						void channel.resumeBuilds();
						void pushOutcomes?.resume();
					}
					return send({ id: frame, ok: true, value: null });
				}
				if (body.op === "release-vm") {
					if (!isolated || admitting > 1 || !await channel.isIdle()) throw new Error("The channel is busy.");
					const released = await isolated.teardown(body.chat, cleanupCheck(record, body.chat, body.action, body.key));
					return send({ id: frame, ok: true, value: released });
				}
				const extension = await extensionRequest(channel, body, !!catalog.read(id).archived);
				value = extension.handled ? extension.value : await channel.handle({ ...parseNativeChannelRequest(body), ...(localOwner && { localOwner }) }, (event) => send({ id: parsedId, event }), trace);
			} finally {
				if (admitted && !--admitting) {
					drained.resolve();
					drained = Promise.withResolvers<void>();
				}
			}
			if (body.op === "watch") {
				watches.push(value as { stop(): Promise<unknown> });
				return send({ id: frame, ok: true, value: null });
			}
			send({ id: frame, ok: true, value: value ?? null });
			if (body.op === "kill") exit(false, "kill");
		} catch (error) {
			if (frame === undefined) { log("warn", "client.refused", failure(error)); socket.destroy(); }
			else send(errorFrame(frame, error));
		}
	});
}

const server = createServer(serve);
server.listen(paths.socket);
runtimeHooks().onUpgrade?.(replace => {
	if (!exiting && !hasHost(config.home)) void exit(false, "upgrade", replace);
});
void channel.recovered?.catch(() => exit(false, "resume-failed"));

// Dormant channels are files, not processes: retire once nobody is attached and no work is live.
setInterval(async () => {
	if (clients.size > 0 || exiting) return;
	if (!(await channel.isIdle()) || (!catalog.read(id).archived && channel.observing)) return void (quiet = Date.now());
	if (Date.now() - quiet > RETIRE_AFTER) exit(false, "idle");
}, 30_000);

// A signal closes without aborting, so a restarted worker resumes the work.
process.on("SIGTERM", () => exit(false, "SIGTERM"));
process.on("SIGINT", () => exit(false, "SIGINT"));
