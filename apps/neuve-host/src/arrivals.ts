/**
 * Commits that came through the door reach the project: the chat's ref is copied from the mirror
 * into the project's repository, where reviews, preparation and the host's push read, and each
 * commit new to the project is recorded in its Records store as made by that chat.
 */
import { join } from "node:path";

import { Effect } from "effect";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import { RecordEvent } from "@neuve/records-schema";
import { Identity, mintUlid, resolveStoreLocation, Spool, Starter } from "@neuve/records-core/capture";

import type { Arrival } from "./isolate";

const FIELD = "%x00";

/** Runs host Git with no hooks, monitor or lazy fetch; nothing an isolate wrote is ever opened. */
async function git(repository: string, args: string[]): Promise<string> {
	const child = Bun.spawn(["git", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-C", repository, ...args], {
		env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
		stdin: "ignore", stdout: "pipe", stderr: "pipe",
	});
	const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
	if (code !== 0) throw new Error(`git ${args[0]} failed: ${stderr.trim() || `exit ${code}`}`);
	return stdout;
}

/** The project's store, when capture is set up for it: its location and the command that starts its worker. */
async function capture(project: string) {
	const location = await Effect.runPromise(resolveStoreLocation(project).pipe(
		Effect.orElseSucceed(() => undefined),
		Effect.provide(BunFileSystem.layer),
	));
	if (!location) return;
	const config = await Bun.file(join(location.directory, "capture.json")).json().catch(() => undefined) as { command?: unknown } | undefined;
	const command = config?.command;
	if (!Array.isArray(command) || !command.length || !command.every((part) => typeof part === "string")) return;
	return { location, command: command as string[] };
}

/**
 * Brings `arrival`'s commits into `project` and records each one that neither the chat's head the
 * project last held nor another of the project's refs reaches. The ref is copied first, so
 * preparation finds every commit it is told about. It compares against the project, not the mirror,
 * so an arrival that failed is brought in by the next one.
 */
export async function bringIn(project: string, channel: string, arrival: Arrival): Promise<string[]> {
	const { ref, mirror, after, chat } = arrival;
	const before = (await git(project, ["rev-parse", "--verify", "--quiet", ref]).catch(() => "")).trim() || undefined;
	if (before === after) return [];
	await git(project, ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", mirror, `+${ref}:${ref}`]);
	// Lists up to what was fetched, which a later push may have moved past `after`.
	const listed = await git(project, [
		"log", "--reverse", `--format=%H${FIELD}%T${FIELD}%P${FIELD}%an${FIELD}%ae${FIELD}%cn${FIELD}%ce`,
		ref, "--not", ...(before ? [before] : []), `--exclude=${ref}`, "--all",
	]);
	const commits = listed.split("\n").filter(Boolean).map((line) => line.split("\0"));
	const store = commits.length ? await capture(project) : undefined;
	if (!store) return commits.map(([oid]) => oid!);
	const identity = Identity.aceChatIdentity(channel, chat);
	const person = (name = "", email = "") => ({ name: name.slice(0, 256), email: email.slice(0, 320) });
	const events = [
		Identity.agentRegistration(identity),
		...commits.map(([oid, tree, parents, authorName, authorEmail, name, email]) => RecordEvent.parse({
			id: mintUlid(),
			kind: "commit.recorded@2",
			idempotencyKey: `git:commit:${oid}`,
			actor: identity.actorId,
			occurredAt: new Date().toISOString(),
			attribution: { sessionId: identity.sessionId },
			payload: {
				oid, tree,
				parents: (parents ?? "").split(" ").filter(Boolean),
				author: person(authorName, authorEmail),
				committer: person(name, email),
				link: "door",
			},
		})),
	];
	await Effect.runPromise(Effect.forEach(events, (event) => Spool.writeSpoolLine(store.location.spool, event)).pipe(
		Effect.provide(BunFileSystem.layer),
	));
	await Effect.runPromise(Effect.ignore(Starter.ensureWorker({ repository: project, command: store.command })).pipe(
		Effect.provide(BunFileSystem.layer),
	));
	return commits.map(([oid]) => oid!);
}
