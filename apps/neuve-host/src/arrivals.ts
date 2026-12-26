/**
 * Commits that came through the door reach the project: the chat's ref is copied from the mirror
 * into the project's repository, where reviews, preparation and the host's push read, and each
 * commit new to the project is recorded in its Records store as made by that chat.
 */
import { join } from "node:path";

import type { Log } from "@ace/channel";
import { pushBranch, type Place } from "@ace/channel/external-lanes";
import type { GitCommand } from "@ace/channel/git";

import { Effect } from "effect";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import { RecordEvent } from "@neuve/records-schema";
import { Identity, mintUlid, resolveStoreLocation, Spool, Starter } from "@neuve/records-core/capture";

import { chatRefs, UnrecoveredPush, type Arrival, type Outbox } from "./isolate";
import { config } from "./host-config";
import { git as hostGit } from "./projects";

const FIELD = "%x00";

const gitEnv = { GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" };

/** Reads Git data without hooks, a filesystem monitor or lazy fetch. */
async function git(repository: string, args: GitCommand): Promise<string> {
	const { stdout, stderr, status } = await hostGit(repository, args, undefined, gitEnv);
	if (status !== 0) throw new Error(`git ${args[0]} failed: ${stderr.trim() || `exit ${status}`}`);
	return stdout;
}

/** What the chat is told once its lane branch is on the project's remote. */
export const pushedLine = (branch: string) => `The host pushed ${branch} to the project's remote (origin), so it is ready for a pull request.`;

const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const zero = /^0+$/;
type ForwardOutbox = Outbox & {
	project: string; channel: string; lanes?: Pick<Place, "lanes" | "name">; log: Log;
	/** The chat that holds the lane at `cwd` now; a chat that no longer holds it may not push it. */
	holder(cwd: string): Promise<number | undefined>;
	/** Leave pending pushes in the guest when the channel is closing and cannot confirm its lanes. */
	closing?(): boolean;
	coordinates?(chat: number): boolean;
};

const remoteConfig = ["protocol.ext.allow=never"];

/**
 * The tip of `ref` on the project's remote, fetched into `tracking` when the remote has it, so the
 * project holds the commit a lease names. Only that one ref is read: no tags, no submodules.
 */
async function remoteTip(project: string, ref: string, tracking: string): Promise<string | undefined | { error: string }> {
	const listed = await hostGit(project, ["ls-remote", "--", "origin", ref], remoteConfig, gitEnv);
	if (listed.status !== 0) return { error: listed.stderr.trim() || `exit ${listed.status}` };
	const tip = listed.stdout.split("\n").map(line => line.split("\t")).find(([, name]) => name === ref)?.[0];
	if (!tip) return undefined;
	const fetched = await hostGit(project, [
		"fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", "origin", `+${ref}:${tracking}`,
	], remoteConfig, gitEnv);
	if (fetched.status !== 0) return { error: fetched.stderr.trim() || `exit ${fetched.status}` };
	return (await hostGit(project, ["show-ref", "--hash", "--verify", tracking], undefined, gitEnv)).stdout.trim() || undefined;
}

/** Forwards only the arrived commits of the lane this chat holds and rolls refused updates back to the remote tip. */
export async function forwardOutbox({ project, channel, lanes, cwd, chat, lines, resuming, hold, recover, move, beginForce, mark, refused, log, holder, closing, coordinates }: ForwardOutbox): Promise<string[]> {
	if (closing?.()) return [];
	const branch = pushBranch(lanes, cwd);
	const lane = branch && `refs/heads/${branch}`;
	const arrived = chatRefs(channel, chat, cwd).head;
	const retryForce = "Check the remote branch first. If you still intend to replace its history, only the approved plan's coordinator can force-push again while holding this lane.";
	const ancestor = async (before: string, after: string) =>
		(await hostGit(project, ["merge-base", "--is-ancestor", before, after], undefined, gitEnv)).status === 0;
	const output: string[] = [];
	const report = (accepted: boolean, ref: string, message: string) => {
		log(accepted ? "info" : "warn", accepted ? "isolate.outbox.pushed" : "isolate.outbox.refused", { chat, cwd, ref, message });
		output.push(message);
	};
	for (const line of lines.trimEnd().split("\n")) {
		if (closing?.()) break;
		if (!line) continue;
		const [ref, tip, old, extra] = line.split(" ");
		// A channel that closes during Git or while recording the refusal cannot tell the chat to retry.
		const refuse = async (target: string, message: string, rejected?: string, rollback?: string, recoveryNotice?: string) => {
			if (closing?.()) return;
			if (target.startsWith("refs/heads/") && tip && !zero.test(tip)) {
				const saved = `neuve-recovered-${tip}`;
				try {
					await recover(tip, saved);
					message += ` Its commit is on the local branch ${saved}.`;
				} catch (error) {
					if (resuming && recoveryNotice && error instanceof UnrecoveredPush) throw new UnrecoveredPush(`${recoveryNotice} ${error.message}`);
					if (resuming) throw error;
					message = `${recoveryNotice ?? "Push refused."} The sandbox could not save ${tip} on ${saved}. Keep the outbox and ask the operator to check that branch before retrying.`;
					rejected = undefined;
				}
			}
			if (closing?.()) return;
			await refused?.(message);
			if (closing?.()) return;
			report(false, target, message);
			if (!rejected) return;
			const moved = await move(target, rejected, rollback);
			// A plain push from a changed base need not descend from the rejected commit.
			if (moved && rollback && (resuming || rollback !== old)) await mark(target, rollback);
		};
		const lockedAt = resuming ? /^locked-([1-9]\d*)$/.exec(old ?? "")?.[1] : undefined;
		const interrupted = resuming && (lockedAt !== undefined || old === "incomplete");
		if (!ref?.startsWith("refs/") || /[\s\p{Cc}]/u.test(ref) || !tip || !old || extra !== undefined || !oid.test(tip) || (!interrupted && old !== "refused" && (!oid.test(old) || tip.length !== old.length))) {
			await refuse("", "Push refused. The outbox returned an invalid ref update.");
			continue;
		}
		if (zero.test(tip) || !branch || ref !== lane) {
			await refuse(ref, zero.test(tip) ? `Push refused. Deleting ${ref} is not allowed.` : `Push refused. ${ref} is not this chat's pushable lane.`, tip);
			continue;
		}
		if (interrupted) {
			const retry = "Only the chat holding the lane can push again.";
			if (lockedAt) {
				await refuse(ref, `Push refused. The last push to ${branch} was interrupted. Wait for Git to finish. If the lock remains, have the operator confirm it is stale before removing .git/neuve-outbox/${ref}.lock in the sandbox. Integrate remote changes first. ${retry}`);
				if (!closing?.()) await mark(ref, tip, lockedAt);
			} else {
				await refuse(ref, `Push refused. The last push to ${branch} has an incomplete record. Check the remote branch first. ${retry}`, tip);
			}
			continue;
		}
		const tracking = `refs/remotes/origin/${branch}`;
		const acceptedTip = async () => (await hostGit(project, ["show-ref", "--hash", "--verify", tracking], undefined, gitEnv)).stdout.trim() || undefined;
		const forwarded = await acceptedTip();
		if (closing?.()) break;
		if (tip === forwarded) {
			await mark(ref, tip);
			continue;
		}
		if (!resuming && old !== "refused" && !await hold(ref, tip)) {
			output.push(`The host could not record the push to ${branch}, so it did not check or send it. The next check may send it or ask you to push again.`);
			continue;
		}
		const held = resuming ? undefined : await holder(cwd).then(held => ({ held }), () => undefined);
		const unavailable = resuming || held?.held === chat ? undefined : !held
			? `The host could not check that this chat still holds ${branch}.`
			: held.held === undefined ? `No chat holds ${branch} now.` : `Another chat holds ${branch} now.`;
		const unconfirmed = (detail?: string) => {
			const warning = `The host could not confirm the push to ${branch}. Check the remote branch first.${detail ? " " + detail : ""}`;
			return refuse(ref, `${warning} If the commit is missing and still needed, only the chat holding the lane can push again.`, tip, forwarded, warning);
		};
		if (old === "refused") {
			await unconfirmed(unavailable);
			continue;
		}
		if (unavailable) {
			await refuse(ref, `Push refused. ${unavailable}`, tip, forwarded);
			continue;
		}
		if (resuming) {
			// Restore the guest's base even when its first push and amendment both predate publication.
			await refuse(ref, `Force push refused. The request to replace ${branch} was still pending when this lane resumed. ${retryForce}`, tip, old);
			continue;
		}
		if (!await ancestor(tip, arrived)) {
			await refuse(ref, `Push refused. The commit for ${branch} has not arrived from this chat.`, tip, forwarded);
			continue;
		}
		// The chat forced when its pushes since the last forwarded one don't amount to a fast-forward.
		const force = !zero.test(old) && !await ancestor(old, tip);
		if (closing?.()) break;
		let lease = forwarded;
		if (force && !coordinates?.(chat)) {
			await refuse(ref, "Push refused. Only the coordinator of an approved plan can force-push. Integrate the remote changes and push normally.", tip, forwarded);
			continue;
		}
		if (force) {
			if (!await beginForce(ref, tip)) {
				await refuse(ref, `Force push refused. The host could not confirm a new request to replace ${branch}. ${retryForce}`, tip, forwarded);
				continue;
			}
			if (closing?.()) break;
			// As a forced push from a checkout that just fetched: the lease is the branch's tip on the
			// remote now, so only a commit that lands between this read and the push is kept.
			const current = await remoteTip(project, ref, tracking);
			if (typeof current !== "string" && current !== undefined) {
				const message = `The host could not read ${branch} on the project's remote`;
				await refuse(ref, config.hosted
					? `${message}. The host operator can check the project's remote. When it is available, repeat your \`git push\` command in this lane.`
					: `${message}:\n${current.error}`, tip, forwarded, `${message}.`);
				continue;
			}
			lease = current;
		}
		if (closing?.()) break;
		const sent = await hostGit(project, [
			"push", "--porcelain", "--no-follow-tags", "--no-recurse-submodules", ...(force ? [`--force-with-lease=${ref}:${lease ?? ""}`] : []),
			"origin", `${tip}:${ref}`,
		], [...remoteConfig, "advice.pushUpdateRejected=false"], gitEnv, closing);
		if (sent.status !== 0) {
			// Git can exit unsuccessfully after the receiver updated the branch. Only a per-ref rejection is conclusive.
			const prefix = `!\t${tip}:${ref}\t`;
			const summary = sent.stdout.split("\n").find(line => line.startsWith(prefix))?.slice(prefix.length);
			if (summary && /^\[(?:remote )?rejected\]/.test(summary)) {
				const rejection = config.hosted
					? `Git rejected the push to ${branch}. Merge any newer work and check the branch rules with the host operator before pushing again.`
					: undefined;
				await refuse(ref, rejection ?? `The host could not push ${branch} to the project's remote:\n${[sent.stderr.trim(), summary].filter(Boolean).join("\n")}`, tip, forwarded, rejection);
			} else await unconfirmed(config.hosted
				? "The host operator can check whether your `git push` reached the project's remote."
				: sent.stderr.trim());
			continue;
		}
		await mark(ref, tip);
		try {
			const seen = await acceptedTip();
			if (seen !== tip && seen === lease) await git(project, ["update-ref", tracking, tip, lease ?? ""]);
			await git(project, ["config", "--replace-all", `branch.${branch}.remote`, "origin"]);
			await git(project, ["config", "--replace-all", `branch.${branch}.merge`, ref]);
			report(true, ref, pushedLine(branch));
		} catch (error) {
			report(true, ref, `${pushedLine(branch)} Could not set its upstream: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	return output;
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
 * project last held nor another of the project's refs reaches. The objects come first and the
 * chat's ref moves last, by compare-and-swap, so a failure at any step leaves the ref where it was
 * and the next arrival brings the same commits in again.
 */
export async function bringIn(project: string, channel: string, arrival: Arrival): Promise<string[]> {
	const { ref, mirror, chat } = arrival;
	const tip = (await git(mirror, ["rev-parse", "--verify", `${ref}^{commit}`])).trim();
	const before = (await git(project, ["rev-parse", "--verify", "--quiet", ref]).catch(() => "")).trim() || undefined;
	if (before === tip) return [];
	// No destination: the objects arrive and no ref moves. Submodules are never fetched.
	await git(project, ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", mirror, ref]);
	const listed = await git(project, [
		"log", "--reverse", `--format=%H${FIELD}%T${FIELD}%P${FIELD}%an${FIELD}%ae${FIELD}%cn${FIELD}%ce`,
		tip, "--not", ...(before ? [before] : []), "--all",
	]);
	const commits = listed.split("\n").filter(Boolean).map((line) => line.split("\0"));
	const store = commits.length ? await capture(project) : undefined;
	if (store) await record(project, channel, chat, store, commits);
	await git(project, ["update-ref", ref, tip, before ?? ""]);
	return commits.map(([oid]) => oid!);
}

/** Spools each commit as made by `chat`, then wakes the store's worker. */
async function record(project: string, channel: string, chat: number, store: NonNullable<Awaited<ReturnType<typeof capture>>>, commits: string[][]) {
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
}
