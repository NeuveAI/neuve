import { realpath } from "node:fs/promises";
import { basename } from "node:path";
import { lanePlace } from "@ace/channel/external-lanes";
import { forkPoint, type GitCommand } from "@ace/channel/git";
import { ReviewRefusalError } from "@ace/channel/review-protocol";
import { reviewPaths } from "./app-gateway";
import type { ReviewCard } from "@ace/channel/review-cards";
import type { ReviewFeedSnapshot } from "./review-protocol";
import {githubRef} from "./external-ref";
import type { ReviewTarget, ReviewSnapshot, NativeHandoff, PreparedReview } from "./review-protocol";
import { GitHubExternalRefSchema, ExternalReviewSourceSchema, type GitHubExternalRef } from "@neuve/records-schema";
import { hostname } from "node:os";
import * as github from "./review-github";
import * as projects from "./projects";
import { validateRepository } from "./review-projects";
import { project as repository } from "./github";
import type { Changes, ChannelInfo } from "@ace/channel/protocol";

import * as catalog from "./catalog";
import type { Connection } from "./client";
import { git, workLanes } from "./projects";
import { chatRefs, chatRefsPattern } from "./isolate";
import type { ReviewHandoff, LaneReviewHandoff, PullReviewHandoff, ReviewReceipt } from "./extension-protocol";

export type Review = (handoff: ReviewHandoff) => Promise<ReviewReceipt>;

/**
 * Paths Git reports as changed or untracked in a checkout, and the commit they were compared to,
 * from one `git status` so the two describe the same moment. Unlike `changes`, whose file list
 * stops at a display cap, this counts every path; an untracked directory counts once.
 */
async function loose(cwd: string): Promise<{ head: string; paths: number }> {
	const result = await git(cwd, [
		"status",
		"--porcelain=v2",
		"--branch",
		"--untracked-files=normal",
		"-z",
	]);
	if (result.status !== 0) {
		throw new Error(result.stderr.trim() || `Could not read the status of ${cwd}`);
	}
	const fields = result.stdout.split("\0");
	let head = "";
	let paths = 0;
	for (let i = 0; i < fields.length; i++) {
		const field = fields[i]!;
		if (field.startsWith("# branch.oid ")) head = field.slice("# branch.oid ".length);
		else if (field && !field.startsWith("# ")) {
			paths++;
			// A rename or copy is followed by its original path as a field of its own.
			if (field.startsWith("2 ")) i++;
		}
	}
	return { head, paths };
}

/**
 * An isolated chat's lane as it reached the project: the commit its clone's ref holds, and how many
 * paths its working tree, sent as one commit on that commit, changes. A working tree that has not
 * arrived on that head is unknown, so it is refused rather than counted as clean. A chat that has
 * sent nothing yet, as a plan's reviewer reviewing another lane's branch before its first command,
 * has no head of its own and nothing uncommitted, unless `own` says its head is what is reviewed.
 */
async function arrived(project: string, refs: { head: string; work: string }, own = true): Promise<{ head: string; paths: number }> {
	const read = async (revision: string) => {
		const result = await git(project, ["rev-parse", "-q", "--verify", "--end-of-options", revision]);
		return result.status === 0 ? result.stdout.trim() : "";
	};
	const [head, work, parent] = await Promise.all([read(`${refs.head}^{commit}`), read(`${refs.work}^{commit}`), read(`${refs.work}^`)]);
	if (!head) {
		if (own) throw new ReviewRefusalError("nothing_to_review", "None of this chat's commits has reached the host yet");
		return { head: "", paths: 0 };
	}
	if (!work || parent !== head)
		throw new ReviewRefusalError("source_moved", "This chat's working tree has not reached the host since its last commit; run a command in its lane and try again");
	const changed = await git(project, ["diff", "--name-only", "-z", head, work]);
	if (changed.status !== 0) throw new Error(changed.stderr.trim() || "Could not read the chat's uncommitted work");
	return { head, paths: changed.stdout.split("\0").filter(Boolean).length };
}

/**
 * What a chat's lane holds for review: its commits from where it forked to its head. Work only on
 * disk is not in that history, so a lane with any is refused instead of reviewed partially; Git's
 * own status decides that, not the Diff's capped file list.
 */
export async function handoff(
	channel: string,
	chat: number | undefined,
	connection: Connection,
	items: GitHubExternalRef[] = [],
): Promise<LaneReviewHandoff> {
	const info = await connection.request<ChannelInfo>({ op: "info" });
	const id = chat ?? info.chats.find((value) => value.parent === undefined)?.id;
	if (id === undefined || !info.chats.some((value) => value.id === id)) {
		throw new Error(`No chat ${chat}`);
	}
	const changes = await connection.request<Changes>({ op: "changes", chat: id });
	if (!changes.lane) throw new ReviewRefusalError("no_lane", "This chat has no lane to review");
	const record = catalog.read(channel);
	const project = record.project;
	// An isolated chat's folder on the host does not hold its work; its refs in the project do.
	const cwd = record.isolated ? project : changes.cwd;
	const { head, paths: count } = record.isolated ? await arrived(project, chatRefs(channel, id, changes.cwd)) : await loose(cwd);
	if (head !== changes.head) {
		throw new ReviewRefusalError("source_moved", `Lane ${changes.lane} moved while its review was prepared; try again`);
	}
	if (count) {
		throw new ReviewRefusalError(
			"uncommitted_changes",
			`Lane ${changes.lane} has ${count} uncommitted or untracked ${
				count === 1 ? "path" : "paths"
			}; commit or remove ${count === 1 ? "it" : "them"} before review`,
		);
	}
	if (changes.base === changes.head) throw new ReviewRefusalError("nothing_to_review", `Lane ${changes.lane} has no commits to review`);
	const known = await connection.request<unknown[]>({ op: "review-origin", chat: id });
	const refs = references([...known.map(githubRef),...items]);
	const sources = await Promise.all(refs.map(item => github.body(item).then(value => ExternalReviewSourceSchema.parse(value))));
	return {
		origin: { kind: "channel", host: hostname(), channel, chat: id, lane: changes.lane, items: refs },
		externalSources: sources,
		channel,
		chat: id,
		project,
		cwd,
		lane: changes.lane,
		...(changes.branch ? { branch: changes.branch } : {}),
		...(changes.against ? { against: changes.against } : {}),
		base: changes.base,
		head: changes.head,
	};
}

function references(items: GitHubExternalRef[]): GitHubExternalRef[] {
	const refs = new Map<string,GitHubExternalRef>();
	for (const item of items) {
		const value = GitHubExternalRefSchema.parse(item);
		refs.set(`${value.repo.toLowerCase()}:${value.kind}:${value.number}`,value);
	}
	if (refs.size > 16) throw new Error("A review can reference at most 16 external items.");
	return [...refs.values()];
}

/** Fetch exact provider objects, without changing refs, branches, index or checkout files. */
export async function acquirePull(project: string, source: github.GithubPullDescriptor): Promise<{ base: string; head: string }> {
	await validateRepository(project);
	const localRepo = await repository(project);
	if (localRepo !== source.baseRepo.toLowerCase() && localRepo !== source.headRepo.toLowerCase()) throw new ReviewRefusalError("pull_request_unavailable", "The selected project does not match this pull request's base or head repository.");
	for (const [repo,oid] of [[source.baseRepo,source.baseOid],[source.headRepo,source.headOid]]) {
		if (!repo || !oid) throw new ReviewRefusalError("pull_request_unavailable", "The pull request is missing its immutable source identity.");
		const present = await git(project,["cat-file", "-e",`${oid}^{commit}`]);
		if (present.status !== 0) {
			const fetched = await git(project,["fetch", "--no-tags", "--no-write-fetch-head", `https://github.com/${github.repository(repo)}.git`,oid]);
			if (fetched.status !== 0) throw new ReviewRefusalError("pull_request_unavailable", fetched.stderr.trim() || `Could not acquire the pull request commit ${oid}`);
		}
		const verified = await git(project,["rev-parse", "--verify", "--end-of-options",`${oid}^{commit}`]);
		if (verified.status !== 0 || verified.stdout.trim() !== oid) throw new ReviewRefusalError("pull_request_unavailable", `The exact pull request commit ${oid} is unavailable.`);
	}
	const merged = await git(project,["merge-base",source.baseOid,source.headOid]);
	if (merged.status !== 0 || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(merged.stdout.trim())) throw new ReviewRefusalError("pull_request_unavailable", "The pull request's immutable base and head do not have an available merge base.");
	return { base: merged.stdout.trim(), head: source.headOid };
}
export async function pullHandoff(project: string, repo: string, number: number, expectedHead?: string): Promise<PullReviewHandoff> {
	const root = (await projects.checkout(project)).root;
	const connected = (await projects.list()).find(value => value.path === root);
	if (!connected) throw new ReviewRefusalError("pull_request_unavailable", "Open the pull request's project on this host first.");
	const descriptor = await github.descriptor(repo,number);
	if (expectedHead && expectedHead !== descriptor.headOid) throw new ReviewRefusalError("pull_request_changed", "This pull request changed since it was shown. Refresh it before starting review.");
	const range = await acquirePull(project,descriptor);
	const item = GitHubExternalRefSchema.parse({ provider: "github", repo: descriptor.repo, kind: "pull-request", number: descriptor.number, url: descriptor.url });
	const source = ExternalReviewSourceSchema.parse({ item, title: descriptor.title, text: descriptor.body, version: descriptor.updatedAt, fetchedAt: descriptor.fetchedAt, complete: true });
	return { project, cwd: project, base: range.base, head: range.head, against: descriptor.baseOid, origin: { kind: "external", host: hostname(), items: [item], display: { project: connected.name, branch: descriptor.headRef, base: descriptor.baseRef } }, externalSources: [source] };
}

/** Display lookup cannot refuse an otherwise valid review. */
async function projectNameFor(project: string): Promise<string> {
	try {
		const { root } = await projects.checkout(project);
		return (await projects.list()).find(value => value.path === root)?.name || basename(root) || root;
	} catch {
		return basename(project) || project;
	}
}

/**
 * Whether a review is of the chat's own work lane: one asked for as a lane review, or a branch
 * review asked for by a chat working in a lane that names no comparison base and has no other
 * branch to review. Preparing such a branch review keeps the lane when its diff contains work.
 */
const ofLane = (target: ReviewTarget, lane: boolean, sourceBranch: string | undefined) =>
	target.kind === "lane" || (target.kind === "project-branch" && lane && target.against === undefined && sourceBranch === undefined);

/** Reads the comparison range shared by Diff and lane review. */
function laneFork(cwd: string, head: string, base: string): Promise<string> {
	return forkPoint(async (args: GitCommand) => {
		const result = await git(cwd, args);
		if (result.status !== 0) throw new Error(result.stderr.trim() || "No merge base is available");
		return result.stdout;
	}, head, base);
}

/** Whether the lane changes tracked files from its fork point. */
async function worked(channel: string, project: string, lane: NonNullable<ReviewSnapshot["lane"]>, headRef: string | undefined): Promise<boolean> {
	const cwd = headRef ? project : await lanePath(channel, lane.name, lane.path).catch(() => undefined);
	if (!cwd) return false;
	const head = headRef ?? "HEAD";
	const base = await laneFork(cwd, head, lane.base).catch(() => undefined);
	return base !== undefined && (await git(cwd, ["diff", "--quiet", "--no-ext-diff", base, head, "--"])).status === 1;
}

/** Native admission never requests a read or write from its calling worker. */
export async function nativeHandoff(
	channel: string,
	target: ReviewTarget,
	snapshot: ReviewSnapshot,
): Promise<NativeHandoff> {
	if (!catalog.owns(channel))
		throw new Error("This channel does not belong to this host");
	const record = catalog.read(channel);
	const project = record.project;
	const projectName = await projectNameFor(project);
	const origin = {
		kind: "channel" as const,
		host: hostname(),
		channel,
		chat: snapshot.chat,
		items: references(snapshot.items),
	};
	if (target.kind === "pull-request") {
		const value = await pullHandoff(
			project,
			target.repo,
			target.number,
			target.expectedHead,
		);
		return {
			...value,
			channel,
			chat: snapshot.chat,
			origin: { ...origin, items: value.origin.items, display: value.origin.display },
		};
	}
	const candidate = ofLane(target, snapshot.lane !== null, snapshot.sourceBranch) ? snapshot.lane : null;
	const isolated = candidate && record.isolated ? await isolatedLane(record, snapshot.chat, candidate.name) : undefined;
	if (isolated && candidate?.path !== isolated.path) throw new Error("The lane path does not belong to this channel");
	const lane = candidate && (target.kind === "lane" || await worked(channel, project, candidate, isolated?.refs.head))
		? candidate
		: null;
	if (target.kind === "lane" && !lane)
		throw new ReviewRefusalError("no_lane", "This chat has no lane to review");
	// An agent in an isolate keeps its lane there; its commits and working tree reach the project at its refs.
	const refs = lane ? isolated?.refs : undefined;
	const cwd = lane && !refs ? await lanePath(channel, lane.name, lane.path) : project;
	const status = refs ? await arrived(project, refs, snapshot.sourceBranch === undefined) : await loose(cwd);
	if (status.paths)
		throw new ReviewRefusalError(
			"uncommitted_changes",
			`The review source has ${status.paths} uncommitted or untracked ${status.paths === 1 ? "path" : "paths"}; commit or remove ${status.paths === 1 ? "it" : "them"} before review`,
		);
	const { sourceBranch } = snapshot;
	const branchRead = sourceBranch === undefined && !refs
		? await git(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"])
		: undefined;
	const branch = sourceBranch ?? (lane ? isolated?.branch : undefined) ?? (branchRead?.status === 0 ? branchRead.stdout.trim() : undefined);
	const head = sourceBranch === undefined ? status.head : await commit(cwd, `refs/heads/${sourceBranch}`);
	let against =
		lane?.base ??
		(target.kind === "project-branch" ? target.against : undefined);
	if (!against) {
		if (!branch)
			throw new ReviewRefusalError(
				"no_comparison_base",
				"Detached project HEAD requires an explicit against comparison base",
			);
		const defaultRef = await git(project, [
			"symbolic-ref",
			"--quiet",
			"refs/remotes/origin/HEAD",
		]);
		if (defaultRef.status === 0) against = defaultRef.stdout.trim();
		else {
			const main = await git(project, [
				"rev-parse",
				"--verify",
				"--end-of-options",
				"refs/heads/main^{commit}",
			]);
			if (main.status === 0) against = "refs/heads/main";
		}
	}
	if (!against)
		throw new ReviewRefusalError(
			"no_comparison_base",
			"No local default comparison base is available. Supply target.against explicitly",
		);
	const base = await laneFork(cwd, head, lane ? against : await commit(cwd, against)).catch(() => {
		throw new ReviewRefusalError(
			"no_comparison_base",
			"The comparison base and review head have no available merge base",
		);
	});
	if (base === head)
		throw new ReviewRefusalError("nothing_to_review", "The selected range has no commits to review");
	const externalSources = await Promise.all(
		origin.items.map((item) =>
			github
				.body(item)
				.then((value) => ExternalReviewSourceSchema.parse(value)),
		),
	);
	return {
		project,
		cwd,
		channel,
		chat: snapshot.chat,
		...(lane ? { lane: lane.name } : {}),
		...(branch ? { branch } : {}),
		...(sourceBranch === undefined ? {} : { sourceBranch }),
		...(refs && sourceBranch === undefined ? { headRef: refs.head } : {}),
		against,
		base,
		head,
		origin: { ...origin, ...(lane ? { lane: lane.name } : {}), display: { project: projectName, ...(branch ? { branch } : {}), base: against } },
		externalSources,
	};
}
/** Identifies the host's branch and chat refs for a lane, including a branch with no worktree. */
export async function isolatedLane(record: catalog.Listing, chat: number, name: string) {
	const lanes = catalog.paths(record).lanes;
	const given = record.lane;
	const managed = lanes ? lanePlace({ lanes, name: record.prefix || record.name }, name) : undefined;
	const lane = given?.name === name
		? (await workLanes(record.project, lanes, given)).find(value => value.path === given.path)
		: managed;
	if (!lane?.branch || (await git(record.project, ["show-ref", "--verify", "--quiet", `refs/heads/${lane.branch}`])).status !== 0)
		throw new Error("The lane branch does not belong to this channel or is missing");
	return { path: lane.path, branch: lane.branch, refs: chatRefs(record.id, chat, lane.path) };
}

/** A lane is one Git lists for the channel: in its lanes folder, or the worktree it was given. */
async function lanePath(
	channel: string,
	name: string,
	path: string,
): Promise<string> {
	const record = catalog.read(channel);
	const actual = await realpath(path);
	for (const lane of await workLanes(record.project, catalog.paths(record).lanes, record.lane)) {
		if (lane.name === name && await realpath(lane.path).catch(() => undefined) === actual) return actual;
	}
	throw new Error("The lane path does not belong to this channel");
}
async function commit(cwd: string, revision: string): Promise<string> {
	const result = await git(cwd, [
		"rev-parse",
		"--verify",
		"--end-of-options",
		`${revision}^{commit}`,
	]);
	if (
		result.status !== 0 ||
		!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(result.stdout.trim())
	)
		throw new ReviewRefusalError("no_comparison_base", "The requested comparison commit is unavailable");
	return result.stdout.trim();
}
export async function validateNative(
	channel: string,
	prepared: PreparedReview,
	current: boolean,
): Promise<void> {
	if (!catalog.owns(channel))
		throw new Error("This channel does not belong to this host");
	const h = prepared.handoff;
	const record = catalog.read(channel);
	if (h.channel !== channel || h.project !== record.project)
		throw new Error(
			"The prepared review belongs to another project or channel",
		);
	if (
		h.origin.kind === "channel" &&
		(h.origin.channel !== channel ||
			h.origin.chat !== h.chat ||
			h.origin.lane !== h.lane)
	)
		throw new Error("The review provenance does not match its caller");
	if (prepared.target.kind === "lane" && !h.lane)
		throw new Error("A lane review requires its bound lane");
	const lane = ofLane(prepared.target, h.lane !== undefined, h.sourceBranch);
	const isolated = lane && h.lane && record.isolated ? await isolatedLane(record, h.chat, h.lane) : undefined;
	const refs = h.sourceBranch === undefined ? isolated?.refs : undefined;
	if (h.headRef !== refs?.head || (isolated && h.branch !== (h.sourceBranch ?? isolated.branch)))
		throw new Error("The prepared source does not match its lane");
	const cwd =
		lane && h.lane && !isolated
			? await lanePath(channel, h.lane, h.cwd)
			: h.project;
	if (cwd !== h.cwd || (!lane && h.lane))
		throw new Error("The prepared source path does not match its target");
	if (
		(await commit(cwd, h.base)) !== h.base ||
		(await commit(cwd, h.head)) !== h.head ||
		h.base === h.head
	)
		throw new Error("The pinned review range is unavailable or empty");
	if (current && prepared.target.kind !== "pull-request") {
		// A plan's reviewer reviews another lane's branch, whose head is read below.
		const status = !isolated ? await loose(cwd) : refs ? await arrived(cwd, refs, false) : await ownWork(cwd, channel, h.chat);
		const head = h.sourceBranch === undefined ? status.head : await commit(cwd, `refs/heads/${h.sourceBranch}`);
		if (head !== h.head)
			throw new ReviewRefusalError(
				"source_moved",
				"The review source moved after preparation; request a fresh review",
			);
		if (status.paths)
			throw new ReviewRefusalError("uncommitted_changes", "The review source has uncommitted or untracked paths");
	}
}

/** A plan's reviewer's own uncommitted work at admission, in every folder its clones sent from. */
async function ownWork(project: string, channel: string, chat: number): Promise<{ head: string; paths: number }> {
	let paths = 0;
	for (const refs of await sent(project, channel, chat)) paths += (await arrived(project, refs, false)).paths;
	return { head: "", paths };
}

/** The refs each of a chat's clones sends its commits and its working tree to. */
async function sent(project: string, channel: string, chat: number): Promise<{ head: string; work: string }[]> {
	const listed = await git(project, ["for-each-ref", "--format=%(refname)", chatRefsPattern(channel, chat)]);
	return listed.stdout.split("\n").filter((ref) => ref && !ref.endsWith("-work")).map((head) => ({ head, work: `${head}-work` }));
}

export async function projectReviewCard(card: Extract<ReviewCard, { kind: "review" }>, snapshot: ReviewFeedSnapshot, at: number): Promise<Extract<ReviewCard, { kind: "review" }>> {
	if (snapshot.review !== card.review) throw new Error("Records feed returned a different review request");
	const progress = snapshot.progress;
	let project: string;
	try { project = await realpath(snapshot.project); }
	catch { throw new ReviewRefusalError("not_connected", "The review project is temporarily unavailable."); }
	return {
		...card,
		phase: progress.phase,
		stages: snapshot.stages,
		stage: progress.phase === "running" ? progress.stage : null,
		finished: progress.phase === "finished" ? progress.finished : null,
		stopped: progress.phase === "stopped" ? { reason: progress.reason } : null,
		links: reviewPaths(project, snapshot.cycle),
		updatedAt: at,
	};
}

/** Pin the person's notification choice before admission, including a lost admission reply. */
export async function rememberReviewNotification(directory: string, review: string, notify: boolean, branch = "", head?: string): Promise<boolean> {
	const { mkdir, writeFile, readFile, link, rm } = await import("node:fs/promises");
	const { join } = await import("node:path");
	const { randomUUID } = await import("node:crypto");
	const { z } = await import("zod");
	const schema = z.strictObject({ review: z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/), notify: z.boolean(), branch: z.string(), head: z.string().optional() });
	const value = schema.parse({ review, notify, branch, ...(head ? { head } : {}) });
	const root = join(directory, "review-admissions");
	await mkdir(root, { recursive: true, mode: 0o700 });
	const path = join(root, `${value.review}.json`);
	const temporary = join(root, `${value.review}.${randomUUID()}.tmp`);
	try {
		await writeFile(temporary, JSON.stringify(value), { flag: "wx", mode: 0o600 });
		try { await link(temporary, path); }
		catch (error) { if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error; }
		const saved = schema.parse(JSON.parse(await readFile(path, "utf8")));
		if (saved.review !== review || saved.notify !== notify || saved.branch !== branch || saved.head !== head) throw new Error("Records admission identity was reused with a different notification choice");
		return saved.notify;
	} finally { await rm(temporary, { force: true }); }
}

/** Status reads the same branch captured at admission, even after the checkout switches branches. */
export async function reviewHasNewCommits(directory: string, review: string, project: string): Promise<boolean> {
	const { readFile } = await import("node:fs/promises");
	const { join } = await import("node:path");
	const { z } = await import("zod");
	const id = z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/).parse(review);
	let raw: string;
	try { raw = await readFile(join(directory, "review-admissions", `${id}.json`), "utf8"); }
	catch (error) { if (error instanceof Error && "code" in error && error.code === "ENOENT") return false; throw error; }
	const saved = z.object({ review: z.literal(id), branch: z.string(), head: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/).optional() }).parse(JSON.parse(raw));
	if (!saved.branch || !saved.head) return false;
	const current = await git(project, ["rev-parse", "--verify", "--end-of-options", `refs/heads/${saved.branch}^{commit}`]);
	const head = current.stdout.trim();
	return current.status === 0 && head !== saved.head && (await git(project, ["merge-base", "--is-ancestor", saved.head, head])).status === 0;
}
