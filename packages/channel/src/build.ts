import type { Context } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { Type, type AssistantMessage, type Static } from "@earendil-works/pi-ai";
import { TURN_CANCELLED, TURN_RETRY_FAILURE, TurnRetryFailure } from "@neuve/records-schema/turn-recovery";
import {
	AgentDoc, configure, defineDoc, defineExtension, defineTool, InboxDoc, LiveDoc,
	type ConversationId, type EntryId, type Harness, type InputSubmissionDraft, type SubmissionId, type SubmissionRecord, type TaskId, type ToolExecutionApi, type ToolExecutionResult, type Tx,
} from "@earendil-works/pi-durable";
import { z } from "zod";
import type { Channel } from "./channel";
import type { Admission } from "./extensions";
import type { RecordedWorktree, WorktreeSource } from "./external-lanes";
import { forkPoint, type GitCommand } from "./git";
import { LanesDoc, laneSnapshots } from "./lanes";
import { failure, type Log } from "./log";
import { PendingModelDoc } from "./model-settings";
import { pages } from "./pages";
import { checkedPlanText, findPlan, PlansDoc, type StoredPlan } from "./plan";
import { AGENT_LAND_TOOL, AGENT_MESSAGE_TOOL, AGENT_START_TOOL, buildId, ChannelRefusal, failureCaption, unavailableBuildReason, type AgentFailure, type AgentMessage, type AgentMessageArgs, type AgentRole, type AgentStartArgs, type Build, type BuildAgent, type BuildReview, type Effort, type ModelRef, type PlanSummary, type Request, type WorkMessage } from "./protocol";
import { ReviewCardsDoc } from "./review-cards";
import { content, draft, MessageEntry, text as messageText } from "./room";

declare const crypto: { randomUUID(): string };

type Worktree = { path: string; branch: string; base: string };
type ReviewSource = Pick<Worktree, "branch" | "base">;
type GitResult = { status: number | null; stdout: string; stderr: string };
export type BuildHost = {
	/** While a hosted operator pauses agents, pending briefs stay in the build record. */
	paused?(): boolean;
	share<T>(key: string, run: () => Promise<T>): Promise<T>;
	worktree(...args:
		| [name: string, source?: WorktreeSource, recorded?: RecordedWorktree]
		| [placement: { chat: ConversationId; recorded?: { path: string; base?: string } }]
	): Promise<Worktree>;
	git(dir: string, args: GitCommand, config?: readonly string[]): Promise<GitResult>;
	/** What every branch this channel's lanes make is named under. Landing pushes no other branch. */
	branches: string;
	/**
	 * Present when each chat's work runs in its own isolate. A plan's lanes are then only branches in
	 * the host's `repository`, with no folder on the host, and a chat's commits reach that repository
	 * only at `ref(chat, path)`, and its working tree, as one commit on that HEAD, at `work(chat, path)`.
	 * Landing moves the plan's branch there by one compare-and-swap of the
	 * ref, which checks nothing out and runs nothing; `landed` passes the moved branch on to the
	 * isolates. `teardown` deletes a done agent's isolate once its work has left as a snapshot, or
	 * says why it kept it.
	 */
	isolates?: {
		repository: string;
		ref(chat: ConversationId, path: string): string;
		work(chat: ConversationId, path: string): string;
		pushBranch?(path: string): string | undefined;
		landed(planRef: string): Promise<void>;
		teardown(chat: ConversationId): Promise<{ kept?: string }>;
	};
	pulls?: {
		repo: string;
		gh(args: string[], body?: string): Promise<string>;
		prune(path: string, branch: string): Promise<GitResult>;
		git(args: GitCommand): Promise<GitResult>;
	};
	query?: {
		sessionId: string;
		read(input: ScopeRead): Promise<ScopeReadAnswer>;
	};
};

type ScopeRead = {
	repository: string;
	revision: string;
	branch?: string;
	question: string;
	scope: readonly string[];
	plan: PlanCitation & { text: string };
	previousPlans: readonly PlanCitation[];
	requester: { _tag: "Agent"; harness: "neuve-pi"; sessionId: string; subagentId: string };
};

type PlanCitation = Pick<StoredPlan, "file"> & Pick<StoredPlan["plan"], "title" | "hash">;
type ScopeReadAnswer = { text: string; isError?: true };

type Start = {
	part?: string;
	needs?: string[];
	model?: ModelRef;
	effort: Effort;
	worktree?: Worktree;
	brief?: { chat: ConversationId; requestId: string };
	lane: string;
	pendingRuns?: SubmissionId[];
	lastRun?: SubmissionId;
	state: Extract<Build["state"], { kind: "starting" | "started" | "failed" }> | { kind: "held" };
} & (
	| { role: "implementer" }
	| { by: ConversationId; task: TaskId } & (
		| { role: "reviewer"; source: ReviewSource }
		| { role: "implementer"; part: string; text: string }
	)
);
type StoredBuild = {
	build: Build;
	starts: Record<string, Start>;
	approvedLabel?: string;
	revision?: { requests: Record<string, string>; submissions?: Record<string, SubmissionId> };
	stopping?: { chat: ConversationId; running: boolean; label?: string }[];
};

type StoredMessage = {
	requestId: string;
	message: AgentMessage & { to: ConversationId };
	submission?: SubmissionId;
	failure?: AgentFailure;
	deliveryFailed?: true;
};
export type Mention = { thread: ConversationId; requestId: string; author: string; label?: string; text: string; agents: ConversationId[] };
type PendingMention = Omit<Mention, "author" | "text"> & {
	entry?: EntryId;
	author?: string;
	text?: string;
	deliveries?: Record<string, SubmissionId | "settled">;
};
type StoredMention = PendingMention | { entry: EntryId; agents: ConversationId[] };
type MentionReply = {
	thread: ConversationId;
	chat: ConversationId;
	answer: EntryId;
	inputs: { id: SubmissionId; requestId: string; mention: string; entry: EntryId }[];
};
export type BuildsState = {
	records: Record<string, StoredBuild>;
	messages: StoredMessage[];
	mentions?: StoredMention[];
	agentThread?: ConversationId;
};
export const BuildsDoc = defineDoc<BuildsState>({
	kind: "neuve.builds",
	version: 1,
	scope: "session",
	initial: () => ({ records: {}, messages: [] }),
});

const Role = Type.Union([Type.Literal("implementer"), Type.Literal("reviewer")]);
const StartParameters = Type.Object({
	role: Role,
	part: Type.Optional(Type.String()),
	brief: Type.Optional(Type.String()),
	needs: Type.Optional(Type.Array(Type.String())),
}, { additionalProperties: false });
const ScopeParameters = Type.Object({
	question: Type.String({ pattern: "\\S" }),
	scope: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
}, { additionalProperties: false });
const scopeReadExtension = { name: "neuve-query" };

const agentKey = (role: AgentRole, part?: string) => JSON.stringify([role, part ?? null]);

export function buildSummary({ build, starts }: StoredBuild): Build {
	const agents = build.agents.map(agent => {
		const needs = starts[agentKey(agent.role, agent.part)]?.needs;
		return needs?.length ? { ...agent, needs: [...needs] } : agent;
	});
	const held = Object.values(starts).flatMap(({ state, part, needs }) =>
		state.kind === "held" && part !== undefined && needs !== undefined ? [{ part, needs: [...needs] }] : []);
	return { ...build, agents, ...(held.length ? { held } : {}) };
}

const firstImplementer = agentKey("implementer");
const messagePrefix = "neuve.build:message:";
/** A notice that an agent's isolate was kept, which reaches the planning chat after its plan ends. */
const keptPrefix = `${messagePrefix}isolate-kept:`;
const failurePrefix = `${messagePrefix}failure:`;
const mentionPrefix = "neuve.build:mention:";
const stopped = "The plan's agents have been stopped.";
const pendingStart = "The agent start is recorded and will finish when work resumes.";
export const waitForBrief = "Wait for the host to send the agent’s brief.";

const isPendingStart = (state: Start["state"] | undefined) => state?.kind === "starting" || state?.kind === "held";
const pathScopes = (parts: readonly string[]) => parts.map(part => JSON.stringify(part)).join(", ");

function landingRefs({ build, starts }: StoredBuild, isolates: BuildHost["isolates"]) {
	const path = isolates?.repository ?? starts[firstImplementer]?.worktree?.path;
	const { branch } = build;
	if (!path || !branch) return;
	return { path, branch, planRef: `refs/heads/${branch}` };
}

type LandingTarget = NonNullable<ReturnType<typeof landingRefs>>;

async function planHead(host: BuildHost, { path, planRef }: LandingTarget) {
	const tip = await host.git(path, ["rev-parse", "--verify", `${planRef}^{commit}`]);
	if (tip.status !== 0) throw new Error(tip.stderr.trim() || "Git could not read the plan's branch.");
	return tip.stdout.trim();
}

function landingLaneRef(lane: Worktree, chat: ConversationId, isolates: BuildHost["isolates"]) {
	return isolates ? isolates.ref(chat, lane.path) : `refs/heads/${lane.branch}`;
}

async function hasLanded(record: StoredBuild, host: BuildHost, agent: BuildAgent | undefined) {
	if (!agent?.landed) return false;
	const lane = record.starts[agentKey(agent.role, agent.part)]?.worktree;
	const target = landingRefs(record, host.isolates);
	return lane !== undefined && target !== undefined
		&& (await host.git(target.path, ["merge-base", "--is-ancestor", landingLaneRef(lane, agent.chat as ConversationId, host.isolates), target.planRef])).status === 0;
}

function unknownAgent(records: readonly StoredBuild[]): string {
	const agents = new Set(records.flatMap(record => record.build.agents
		.filter(({ role, part }) => record.starts[agentKey(role, part)]?.state.kind === "started")
		.map(({ role, part }) => `${role === "implementer" ? "an" : "a"} ${role}${part === undefined ? "" : ` for ${JSON.stringify(part)}`}`)));
	const multiple = records.length > 1;
	const target = multiple ? "The available plans have no unique started agent with that role and path scope."
		: "This plan has no started agent with that role and path scope.";
	const subject = multiple ? "The available plans have" : "The plan has";
	const listing = agents.size ? `started ${new Intl.ListFormat("en").format(agents)}.` : "no started agents yet.";
	return `${target} ${subject} ${listing}`;
}

export class MentionStopping extends Error {
	constructor(readonly builds: string[]) { super(stopped); }
}

export function isWorkMessageSubmission(submission: SubmissionRecord): boolean {
	return submission.type === "input" && (submission.requestId?.startsWith(messagePrefix) ?? false);
}

export function isMentionSubmission<T extends Pick<SubmissionRecord, "type" | "requestId">>(submission: T): submission is T & { type: "input"; requestId: string } {
	return submission.type === "input" && (submission.requestId?.startsWith(mentionPrefix) ?? false);
}

const mentionKey = (thread: ConversationId, requestId: string) => `${thread}:${requestId}`;
const mentionDeliveryId = ({ thread, requestId }: PendingMention, chat: ConversationId) =>
	`${mentionPrefix}${mentionKey(thread, requestId)}:${chat}`;

function compactMention(mentions: StoredMention[], index: number, mention: PendingMention) {
	const { deliveries } = mention;
	if (!deliveries || !mention.agents.every(chat => deliveries[chat] !== undefined)) return;
	if (mention.agents.every(chat => deliveries[chat] === "settled")) {
		mentions[index] = { entry: mention.entry!, agents: [...mention.agents] };
	} else {
		delete mention.author;
		delete mention.label;
		delete mention.text;
	}
}

export function workLog(value: Readonly<BuildsState> | null): WorkMessage[] {
	const failures = new Map<string, Extract<WorkMessage, { kind: "agent-failure" }>>();
	const messages = (value?.messages ?? [])
		.flatMap(({ requestId, message, submission, failure, deliveryFailed }) => {
			if (!failure) return submission === undefined ? [] : [{ message, submission }];
			const key = JSON.stringify([message.build, message.from, failure.turn]);
			let entry = failures.get(key);
			if (!entry) {
				entry = { ...message, kind: "agent-failure", failure, deliveries: [] };
				failures.set(key, entry);
			}
			if (requestId.startsWith(messagePrefix)) {
				entry.deliveries.push({
					to: message.to,
					status: submission !== undefined ? "sent" : deliveryFailed ? "failed" : "pending",
				});
			}
			return [];
		})
		.sort((a, b) => a.submission - b.submission)
		.map(({ message }) => message);
	if (!failures.size) return messages;
	return [...messages, ...failures.values()].sort((a, b) => a.at - b.at);
}

function agentMessage(from: number, to: string | undefined, text: string, at: number) {
	const entry = draft(`agent@${from}`, text, at);
	return to === undefined ? entry : { ...entry, data: { ...entry.data, to } };
}

function appendAgentMessage(tx: Tx, thread: ConversationId, { from, to, at, text }: Omit<AgentMessage, "build">) {
	return tx.appendEntry(thread, agentMessage(from, `agent@${to}`, text, at));
}

async function createAgentThread(tx: Tx, document: BuildsState) {
	if (document.agentThread !== undefined) return;
	const { id } = await tx.createConversation({ ownership: { kind: "ownerless" } });
	for (const message of workLog(document)) {
		if (!message.kind) await appendAgentMessage(tx, id, message);
	}
	document.agentThread = id;
}

async function appendBrief(tx: Tx, thread: ConversationId, from: number, to: ConversationId, requestId: string, text?: string) {
	const submission = await tx.submissionByRequest(to, requestId);
	const user = submission?.entry === undefined ? undefined : (await tx.entry(submission.entry))?.model?.[0];
	const at = user?.timestamp ?? Date.now();
	if (text === undefined && user?.role === "user") text = messageText(user);
	if (text === undefined && submission?.status === "queued") {
		const item = (await tx.doc(InboxDoc, to)).items.find(item => item.id === submission.id);
		if (item && item.mode !== "write") text = messageText({ role: "user", content: item.content, timestamp: at });
	}
	if (text !== undefined) await appendAgentMessage(tx, thread, { from, to, at, text });
}

type EndedInput = Extract<SubmissionRecord, { type: "input"; status: "done" | "unanswered" }>;
const endedInput = (input: SubmissionRecord | undefined): input is EndedInput =>
	input?.type === "input" && (input.status === "done" || input.status === "unanswered");

function runFailure(input: EndedInput, response?: AssistantMessage) {
	if (input.status !== "unanswered" || input.entry === undefined) return;
	if (["aborted", "reset", "stale", "cancelled", "canceled"].includes(input.reason)) return;
	if (response?.diagnostics?.some(item => item.type === TURN_CANCELLED)) return;
	const diagnostic = response?.diagnostics?.findLast(item => item.type === TURN_RETRY_FAILURE);
	const retry = TurnRetryFailure.safeParse(diagnostic?.details);
	if (diagnostic && retry.success) return {
		turn: retry.data.turn, reason: retry.data.reason, attempts: retry.data.attempt + 1,
		at: Number.isFinite(diagnostic.timestamp) ? diagnostic.timestamp : Date.now(),
	};
	const reason = ["model_error", "no_model", "faulted"].includes(input.reason) ? input.reason : "run_failed";
	return { turn: `submission:${input.id}`, reason, attempts: 1, at: Date.now() };
}

function answer(text: string): ToolExecutionResult {
	return { content: [{ type: "text", text }] };
}

function refuse(text: string): ToolExecutionResult {
	return { ...answer(text), isError: true };
}

export function buildTools(builds: () => Builds) {
	const agents = defineExtension({
		name: "neuve-build",
		tools: [defineTool({
			name: AGENT_START_TOOL,
			description: "Ask the host to start another agent of this plan. Give an implementer a path scope in the part field and a brief. Use needs to name any existing implementer path scopes this one needs. The host starts it once all those scopes have landed on the plan's branch. For a reviewer, the host writes the brief. A reviewer follows the implementer who asked for it, or the first implementer if the planning chat or a reviewer asked.",
			parameters: StartParameters,
			replay: "safe",
			execute: (args, api, context) => builds().startAgent(args, api, context),
		}), defineTool({
			name: AGENT_LAND_TOOL,
			description: "Fast-forward the plan's branch to your lane head after committing your path scope's work.",
			parameters: Type.Object({}, { additionalProperties: false }),
			replay: "safe",
			executionMode: "sequential",
			execute: (_args, api, context) => builds().landAgent(api, context),
		}), defineTool({
			name: AGENT_MESSAGE_TOOL,
			description: "Send a message to an agent of this plan, from a started agent or the chat that drafted the plan. Name its role and give its path scope in the part field. Omit that field to reach the agent assigned to the whole plan.",
			parameters: Type.Object({
				to: Role,
				part: Type.Optional(Type.String()),
				text: Type.String(),
			}, { additionalProperties: false }),
			replay: "safe",
			execute: (args, api, context) => builds().messageAgent(args, api, context),
		})],
	});
	const query = defineExtension({
		...scopeReadExtension,
		tools: [defineTool({
			name: "neuve_query",
			description: "Read code and scope for the approved plan. Ask a question and optionally name extra files in scope.",
			parameters: ScopeParameters,
			replay: "safe",
			execute: (args, api, context) => builds().readScope(args, api, context),
		})],
	});
	return {
		agents,
		query,
		async clearInheritedQuery(tx: Tx, { id }: { id: ConversationId }) {
			const agent = await tx.doc(AgentDoc, id);
			if (!Array.isArray(agent.extensions) && agent.extensions?.add?.includes(query.name)) {
				agent.extensions.add = agent.extensions.add.filter(name => name !== query.name);
			}
		},
	};
}

async function firstStart(tx: Tx, chat: ConversationId, plan: string): Promise<Start> {
	const agent = await tx.doc(AgentDoc, chat);
	return {
		role: "implementer", state: { kind: "starting" }, lane: `build-${plan}`,
		...(agent.model ? { model: { ...agent.model } } : {}), effort: agent.thinkingLevel ?? "off",
	};
}

function buildRefusal(state: Build["state"]["kind"]): string | undefined {
	if (state === "stopped") return stopped;
	if (state === "paused") return "The plan's agents are paused while other people may ask them.";
}

const refusedBySharing = (state: Build["state"]) => state.kind === "unavailable" && state.reason === "shared";

function latestApproval(plans: readonly StoredPlan[] | undefined) {
	return plans?.findLast(({ plan }) => plan.state === "approved");
}

/** An approved revision can share the running build's branch and agents. */
function buildForPlan(records: BuildsState["records"], chat: ConversationId, hash: string) {
	const record = records[buildId(chat, hash)];
	return record?.build.state.kind === "delivered" ? records[record.build.state.to] : record;
}

async function approvedPlan(plans: readonly StoredPlan[] | undefined) {
	const stored = latestApproval(plans)!;
	const { file, plan: { title, hash }, text } = stored;
	return { file, title, hash, text: await checkedPlanText(hash, text) };
}

const Pull = z.object({
	number: z.int().positive(), isDraft: z.boolean(), headRefOid: z.string(),
	state: z.enum(["OPEN", "CLOSED", "MERGED"]),
});
type Pull = z.infer<typeof Pull>;
type PlanPush = { branch: string; pull?: Pull; pushed?: true }
	| { branch: string; readError: string }
	| { branch: string; failed: { detail: string; requestId: string; delivery: Promise<void> } };
const MergeSettings = z.object({
	squashMergeAllowed: z.boolean(), mergeCommitAllowed: z.boolean(), rebaseMergeAllowed: z.boolean(),
});

async function viewPull({ gh, repo }: NonNullable<BuildHost["pulls"]>, branch: string) {
	const output = await gh(["pr", "view", branch, "--repo", repo, "--json", "number,isDraft,headRefOid,state"])
		.catch((error: unknown) => {
			if (error instanceof Error && error.message.startsWith("no pull requests found for branch ")) return undefined;
			throw error;
		});
	return output === undefined ? undefined : Pull.parse(JSON.parse(output));
}

async function nextPlanBranch(pulls: NonNullable<BuildHost["pulls"]>, base: string) {
	const pattern = `refs/heads/${base}-*`;
	const [local, remote] = await Promise.all([
		pulls.git(["for-each-ref", "--format=%(refname)", pattern]),
		pulls.git(["ls-remote", "origin", pattern]),
	]);
	if (local.status !== 0) throw new Error(local.stderr.trim() || "Could not read local branches.");
	if (remote.status !== 0) throw new Error(remote.stderr.trim() || "Could not read origin.");
	const taken = new Set(local.stdout.split("\n"));
	for (const line of remote.stdout.split("\n")) {
		const [, ref] = line.split("\t");
		if (ref) taken.add(ref);
	}
	for (let suffix = 2; ; suffix++) {
		const candidate = `${base}-${suffix}`;
		if (taken.has(`refs/heads/${candidate}`)) continue;
		if (!await viewPull(pulls, candidate)) return candidate;
	}
}

function hostedHandoff(start: Start, branch: string, query: boolean): string[] {
	const range = [
		query ? "Use source.revision from neuve_query as the base."
			: start.role === "implementer" ? "Save your starting commit as the base." : "Get the base commit from the implementer.",
		"Use full Git IDs for <base>..<head>. Read the head with `git rev-parse HEAD`.",
	];
	if (start.role === "reviewer") return [
		...range,
		`Review ${start.source.branch} at your starting HEAD. For later landings, fetch ${start.source.branch} from origin and fast-forward to FETCH_HEAD.`,
		"Read the diff, inspect `neuve proof list <base>..<head> --path <file>` and independently rerun the checks. Send defects to the implementer.",
		start.part ? `Report your findings for ${start.part} to the implementer.`
			: `On approval, give the host operator ${start.source.branch}, the exact <base>..<head> and the evidence in your reply for Neuve review.`,
	];
	return [
		...range,
		"Commit, test and record results with `neuve proof record <base>..<head>` (see `neuve proof record --help`). Check them with `neuve proof list <base>..<head>`.",
		`Use ${AGENT_LAND_TOOL} to land your commit on ${branch}. Check the host's push result.`,
		`If asked to merge, fetch ${branch} from origin, merge FETCH_HEAD, then test, record proof and land again.`,
		...(start.part ? [] : [`After landing, use ${AGENT_START_TOOL} to start the plan's reviewer. Use ${AGENT_MESSAGE_TOOL} for later heads.`]),
	];
}

function briefText(plan: ScopeRead["plan"], { path, branch }: Worktree, start: Start, query: boolean, planBranch: string, isolated?: "hosted" | "personal"): string {
	const scoped = "text" in start;
	const lands = isolated && start.role === "implementer";
	const hosted = isolated === "hosted";
	const reference = [
		`Approved plan "${plan.title}" (${plan.hash}).`,
		`Work on branch ${branch} in the worktree at ${path}.`,
		...(hosted ? [] : ["Load the Neuve skill."]),
		...(hosted ? hostedHandoff(start, planBranch, query) : scoped ? [
			`Commit your work in this lane. Use ${AGENT_LAND_TOOL} to land it on ${planBranch}.`,
			`If ${AGENT_LAND_TOOL} asks you to merge, merge ${planBranch} into your lane and call it again.`,
		] : lands ? [
			`Commit your work in this lane. Use ${AGENT_LAND_TOOL} to land it on ${planBranch}; the host pushes it. The pull request becomes ready only after the plan's reviewer approves the work and their Neuve review publishes.`,
			`If ${AGENT_LAND_TOOL} asks you to merge, merge ${planBranch} into your lane and call it again.`,
			"Once you land your work, use agent_start to start the plan's reviewer.",
			"If you land a new head after the plan's Neuve review has published, use agent_message to ask the plan's reviewer to review the new head and request a fresh Neuve review once they approve it.",
		] : isolated ? [
			"Your commits reach the host after each shell command, so there is nothing to push. The pull request becomes ready only after the plan's reviewer approves the work and their Neuve review publishes. Do not run gh pr create, gh pr ready or gh pr merge yourself.",
		] : [
			"Push your work with `git push -u origin <branch>`. The pull request becomes ready only after the plan's reviewer approves the work and their Neuve review publishes. Do not run gh pr create, gh pr ready or gh pr merge yourself.",
			...(start.role === "implementer" ? ["Once you push your work, use agent_start to start the plan's reviewer."] : []),
			"If you push a new head to the plan's branch after the plan's Neuve review has published, use agent_message to ask the plan's reviewer to review the new head and request a fresh Neuve review once they approve it.",
		]),
		...(query ? ["Ask for your scope with neuve_query using the plan's goal and done-when items as your question."] : []),
		"",
		plan.text,
		"",
	];
	if (scoped) return [...reference, start.text].join("\n");
	const source = start.role === "reviewer" ? start.source.branch : undefined;
	return [
		...reference,
		...(!source ? ["Implement this plan."] : hosted ? [] : [
			`Review the implementer's work on branch ${source}. If asked to review a new head, review it and request a fresh Neuve review once you approve it.`,
		]),
		"Use agent_message to message another agent of this plan.",
	].join("\n");
}

async function alive(tx: Tx, build: Build): Promise<boolean> {
	if (build.merged) return false;
	if (build.state.kind === "starting") return true;
	if (build.state.kind !== "started") return false;
	for (const agent of build.agents) {
		const chat = agent.chat as ConversationId;
		if ((await tx.doc(LiveDoc, chat)).run) return true;
		if ((await tx.doc(InboxDoc, chat)).items.length) return true;
		if (Object.values((await tx.doc(ReviewCardsDoc, chat)).cards).some(card =>
			card.kind === "review" && (card.phase === "queued" || card.phase === "running"))) return true;
	}
	return false;
}

export class Builds {
	#agents = new Map<number, { build: string; index: number; requestId: string; role: AgentRole; part?: string }>();
	#mentions = new Map<string, PendingMention>();
	#mentionEntries = new Map<number, ConversationId[]>();
	#document?: Readonly<BuildsState> | null;
	#pending = new Set<Promise<unknown>>();
	#closing = false;

	constructor(private readonly harness: Harness, private readonly log: Log, private readonly options: {
		hosted: boolean;
		shared(): boolean;
		canInvoke(author: string, shared: boolean): boolean;
		admit: Admission["serialize"];
		submitInput: Channel["submitInput"];
		stop(chat: ConversationId, by: string, at: number, requestId?: string, label?: string): Promise<void>;
		host?: BuildHost;
	}) {}

	observe(value: Readonly<BuildsState> | null | undefined): string[] {
		const previous = this.#document;
		this.#document = value;
		this.#agents.clear();
		for (const { build, starts } of Object.values(value?.records ?? {})) {
			for (const [index, { chat, role, part }] of build.agents.entries()) {
				const { requestId } = starts[agentKey(role, part)]!.brief!;
				this.#agents.set(chat, { build: build.id, index, requestId, role, part });
			}
		}
		const previousMentions = this.#mentions;
		this.#mentions = new Map();
		if (!value?.mentions) this.#mentionEntries.clear();
		for (const mention of value?.mentions ?? []) {
			if (mention.entry !== undefined) this.#mentionEntries.set(mention.entry, mention.agents);
			if (!("thread" in mention)) continue;
			const key = mentionKey(mention.thread, mention.requestId);
			this.#mentions.set(key, mention);
			if (!previous || previousMentions.has(key)) continue;
			for (const build of new Set(mention.agents.map(chat => this.agent(chat)?.build))) {
				this.log("info", "build.mention.recorded", { build, thread: mention.thread, agents: mention.agents });
			}
		}
		const woken = Object.values(value?.records ?? {})
			.filter(({ build }) => build.state.kind === "started" && previous?.records[build.id]?.build.state.kind === "stopped")
			.map(({ build }) => build.id);
		for (const build of woken) this.log("info", "build.woken", { build });
		return woken;
	}

	agent(chat: number) { return this.#agents.get(chat); }

	get agentThread() { return this.#document?.agentThread; }

	async restoreAgentThread() {
		const saved = await this.harness.snapshot(BuildsDoc, context);
		if (saved && saved.agentThread === undefined && Object.values(saved.records).some(({ build }) => build.state.kind !== "unavailable")) {
			await this.harness.commit(async tx => createAgentThread(tx, await tx.doc(BuildsDoc)), context);
			return this.harness.snapshot(BuildsDoc, context);
		}
		return saved;
	}

	/** The approved plan ref this agent can fetch in its own isolate. This grants no push permission. */
	isolatePlanRef(chat: number, cwd?: string): string | undefined {
		const agent = this.agent(chat);
		const host = this.options.host;
		if (!agent || !host?.isolates || this.#closing || !this.#active(agent.build)) return;
		const record = this.#document!.records[agent.build]!;
		const lane = record.starts[agentKey(agent.role, agent.part)]?.worktree;
		if (!lane || (cwd !== undefined && cwd !== lane.path)) return;
		const target = landingRefs(record, host.isolates);
		if (target?.branch.startsWith(`${host.branches}/`)) return target.planRef;
	}

	/** The branch an active implementer was instructed to push from this worktree. */
	planBranch(chat: number, folder: string): string | undefined {
		const agent = this.agent(chat);
		if (agent?.role !== "implementer" || agent.part !== undefined || this.options.host?.isolates) return;
		const record = this.#document?.records[agent.build];
		if (record?.build.state.kind !== "started" || record.build.merged) return;
		const start = record.starts[agentKey(agent.role, agent.part)];
		if (start?.state.kind === "started" && start.worktree?.path === folder) return start.worktree.branch;
	}

	reviewed(chat: number): number[] {
		const agent = this.agent(chat);
		if (agent?.role !== "reviewer") return [];
		const { agents } = this.#document!.records[agent.build]!.build;
		return agents.filter(member => member.role === "implementer").map(member => member.chat);
	}

	summary(): PlanSummary | undefined {
		const branches: string[] = [];
		let humanRequired = 0;
		let waiting = false;
		// The host can wake a retired worker without opening every channel to inspect its build record.
		let resume = this.options.hosted && (
			!!this.#document?.messages.some(({ requestId, submission, message }) =>
				submission === undefined && (requestId.startsWith(keptPrefix) || this.#active(message.build)))
			|| !!this.#document?.mentions?.some(mention => "thread" in mention && mention.entry !== undefined
				&& mention.agents.some(chat => {
					const build = this.agent(chat)?.build;
					return mention.deliveries?.[chat] === undefined && (build === undefined || this.#active(build));
				}))
		);
		for (const { build, starts, revision } of Object.values(this.#document?.records ?? {})) {
			if (this.options.hosted && !resume) {
				resume = (revision !== undefined && build.state.kind === "delivered" && this.#active(build.state.to))
					|| (this.#active(build.id) && Object.values(starts).some(start => isPendingStart(start.state)));
			}
			if (build.merged) continue;
			if (build.branch) branches.push(build.branch);
			humanRequired += build.review?.humanRequired ?? 0;
			waiting ||= build.agents.some(agent => agent.state === "waiting");
		}
		if (branches.length || humanRequired || waiting || resume) {
			return { branches, ...(humanRequired ? { humanRequired } : {}), ...(waiting ? { waiting } : {}), ...(resume ? { resume: true } : {}) };
		}
	}

	coordinates(chat: number): boolean {
		return Object.values(this.#document?.records ?? {}).some(({ build }) =>
			build.chat === chat && !build.merged && build.state.kind === "started");
	}

	async refreshReviews(chats?: readonly number[]) {
		const ids = chats ? new Set(chats.flatMap(chat => {
			const agent = this.agent(chat);
			return agent?.role === "reviewer" ? [agent.build] : [];
		}))
			: new Set(Object.keys(this.#document?.records ?? {}));
		if (!ids.size) return;
		const finished = new Set<string>();
		await this.#track(this.harness.commit(async tx => {
			const { records } = await tx.doc(BuildsDoc);
			for (const id of ids) {
				const record = records[id];
				if (!record) continue;
				const { build, starts } = record;
				build.branch ??= starts[firstImplementer]?.worktree?.branch;
				const review = await this.#finishedReview(tx, build);
				if (chats && review && (build.review?.phase !== "finished" || build.review.review !== review.review)) {
					finished.add(id);
				}
				if (JSON.stringify(build.review) === JSON.stringify(review)) continue;
				if (review) build.review = review;
				else delete build.review;
			}
		}, context));
		await Promise.all([...finished].map(id => this.#syncPull(id, false)));
	}

	async #syncPull(id: string, ended: boolean) {
		const host = this.options.host;
		const commands = host?.pulls;
		const build = this.#document?.records[id]?.build;
		if (!host || !commands || !build?.branch || build.merged || this.#closing) return;
		const { repo, gh, git } = commands;
		let branch = build.branch;
		await this.#track(this.options.admit(build.chat, async () => {
			const record = (await this.harness.snapshot(BuildsDoc, context))?.records[id];
			if (!record || record.build.merged) return;
			const current = record.build;
			const landed = current.agents.find(agent => agent.landed);
			let pull: Pull | undefined;
			if (landed) {
				const result = await this.#pushPlan(host, record, { from: landed.chat });
				branch = result.branch;
				if ("readError" in result) throw new Error(result.readError);
				if ("failed" in result) return;
				pull = result.pushed ? await viewPull(commands, branch) : result.pull;
			} else {
				pull = await viewPull(commands, branch);
			}
			if (!pull && ended) {
				const ref = `refs/heads/${branch}`;
				const { status, stdout, stderr } = await git(["ls-remote", "--symref", "origin", "HEAD", ref]);
				if (status !== 0) throw new Error(stderr.trim() || "Could not read origin.");
				const head = stdout.split("\n").find(line => line.endsWith(`\t${ref}`))?.split("\t")[0];
				if (!head) {
					this.log("info", "pull.branch.missing", { repo, branch });
					return;
				}
				const base = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(stdout)?.[1];
				if (!base) throw new Error("Origin advertises no default branch.");
				const plans = (await this.harness.snapshot(PlansDoc, context))?.chats[current.chat];
				const plan = findPlan(plans, current.plan.id);
				const body = await checkedPlanText(current.plan.hash, plan.text);
				await gh(["pr", "create", "--draft", "--repo", repo, "--head", branch, "--base", base,
					"--title", current.plan.title, "--body-file", "-"], body);
				pull = await viewPull(commands, branch);
				this.log("info", "pull.draft.opened", { repo, branch, number: pull?.number, head: pull?.headRefOid ?? head });
			}
			if (pull?.state !== "OPEN") return;
			const { number, headRefOid: head, isDraft } = pull;
			const reviewedHead = (await this.harness.commit(tx => this.#finishedReview(tx, current), context))?.head;
			const fields = { repo, branch, number, head };
			if (isDraft && head === reviewedHead) {
				await gh(["pr", "ready", String(number), "--repo", repo]);
				this.log("info", "pull.ready", fields);
			} else if (ended && !isDraft && head !== reviewedHead) {
				await gh(["pr", "ready", String(number), "--undo", "--repo", repo]);
				this.log("info", "pull.review.stale", { ...fields, reviewedHead });
			}
		}).catch(error => this.log("warn", "pull.sync.failed", { repo, branch, ...failure(error) })));
	}

	async #finishedReview(tx: Tx, build: Build): Promise<BuildReview | undefined> {
		let newest: BuildReview | undefined;
		for (const { chat, role } of build.agents) {
			if (role !== "reviewer") continue;
			for (const card of Object.values((await tx.doc(ReviewCardsDoc, chat as ConversationId)).cards)) {
				// Review IDs are time-ordered. Old cards can be updated when the branch moves.
				if (card.kind !== "review" || card.phase !== "finished" || newest && card.review <= newest.review) continue;
				newest = {
					chat, review: card.review, phase: card.phase, head: card.range.head,
					...(card.finished ? { humanRequired: card.finished.byReviewLane.humanRequired } : {}),
					...(card.links ? { desk: card.links.desk } : {}),
				};
			}
		}
		return newest;
	}

	async mergePull({ build: id, number, head, author }: Extract<Request, { op: "build-merge" }>) {
		const host = this.options.host;
		const commands = host?.pulls;
		const build = this.#document?.records[id]?.build;
		if (!host || !commands || !build?.branch) throw new Error("This plan has no GitHub pull request.");
		const { repo, gh, git } = commands;
		const { branch } = build;
		await this.#track(host.share(JSON.stringify(["build:merge", id, number, head]), async () => {
			const merged = await this.options.admit(build.chat, async () => {
				const saved = (await this.harness.snapshot(BuildsDoc, context))?.records[id]?.build;
				if (saved?.merged?.number === number) return;
				const pull = await viewPull(commands, branch);
				if (!saved || !pull || pull.number !== number || saved.merged) throw new Error("This pull request belongs to a different plan.");
				const review = await this.harness.commit(tx => this.#finishedReview(tx, saved), context);
				if (head !== review?.head) {
					throw new Error("The plan's reviewer has not finished a review of this pull request head.");
				}
				const fields = { repo, branch, number, head };
				try {
					if (pull.state !== "MERGED") {
						const settings = MergeSettings.parse(JSON.parse(await gh(["repo", "view", repo, "--json",
							"squashMergeAllowed,mergeCommitAllowed,rebaseMergeAllowed"])));
						const method = settings.squashMergeAllowed ? "--squash" : settings.mergeCommitAllowed ? "--merge"
							: settings.rebaseMergeAllowed ? "--rebase" : undefined;
						if (!method) throw new Error("The repository has no enabled merge method.");
						await gh(["pr", "merge", String(number), "--repo", repo, "--match-head-commit", head, "--delete-branch", method]);
						const merged = await viewPull(commands, String(number));
						if (merged?.state !== "MERGED" || merged.number !== number || merged.headRefOid !== head) {
							throw new Error("GitHub has not confirmed the pull request merged at this head.");
						}
					} else if (pull.headRefOid !== head) {
						throw new Error("GitHub merged a different head.");
					}
				} catch (error) {
					this.log("warn", "pull.merge.failed", { ...fields, ...failure(error) });
					throw error;
				}
				const at = Date.now();
				const lanes = await this.harness.commit(async tx => {
					const { build, starts } = (await tx.doc(BuildsDoc)).records[id]!;
					build.merged = { number, at };
					for (const agent of build.agents) {
						agent.state = "done";
						delete agent.failure;
					}
					return Object.values(starts).map(({ lane, worktree, brief }) => ({
						lane, worktree: worktree && { ...worktree }, chat: brief?.chat,
					}));
				}, context);
				this.log("info", "pull.merged", fields);
				return { at, lanes };
			});
			if (!merged) return;
			const { at, lanes } = merged;
			for (const { chat } of lanes) {
				if (chat === undefined) continue;
				await this.options.admit(chat, () => this.options.stop(chat, author, at));
			}
			const isolates = this.options.host?.isolates;
			// Every isolate is torn down before any lane branch goes, so no agent's work is judged against a branch already deleted.
			const torn = new Set<number>();
			if (isolates) {
				for (const { chat } of lanes) if (chat !== undefined && await this.#tearDown(id, chat as ConversationId)) torn.add(chat);
			}
			for (const { lane, worktree, chat } of lanes) {
				if (!worktree) continue;
				const { path, branch } = worktree;
				const holder = (await this.harness.snapshot(LanesDoc, context))?.lanes[lane];
				if (holder && (holder.chat !== chat || holder.path !== path)) {
					this.log("warn", "build.lane.kept", { branch, path, reason: "The lane has changed hands." });
					continue;
				}
				const ref = `refs/heads/${branch}`;
				const tip = await git(["rev-parse", "--verify", ref]);
				if (isolates) {
					if (chat === undefined || !torn.has(chat) || tip.status !== 0) continue;
					if ((await git(["merge-base", "--is-ancestor", tip.stdout.trim(), head])).status !== 0) {
						this.log("warn", "build.lane.kept", { branch, path, reason: "The lane branch holds commits the merge does not." });
						continue;
					}
				} else {
					if (tip.status !== 0 || tip.stdout.trim() !== head) {
						this.log("warn", "build.lane.kept", { branch, path, reason: tip.stderr.trim() || "The lane branch is at a different head." });
						continue;
					}
					const removed = await commands.prune(path, branch);
					if (removed.status !== 0) {
						this.log("warn", "build.lane.kept", { branch, path, reason: removed.stderr.trim() || "Git did not remove the lane." });
						continue;
					}
				}
				// A checkout may have moved, or storage cleanup may have saved a draft before removing it.
				const refs = Object.values(laneSnapshots(lane, branch)).filter(ref => ref !== undefined);
				const listed = await git(["for-each-ref", "--format=%(refname) %(worktreepath)", ref, ...refs]);
				if (listed.status !== 0 || listed.stdout.trim() !== ref) {
					const reason = listed.status !== 0 ? "Could not check the lane's worktree and snapshots." : "The lane still has a worktree or a saved draft.";
					this.log("warn", "build.lane.kept", { branch, path, reason });
					continue;
				}
				const result = await git(["update-ref", "-d", ref, tip.stdout.trim()]);
				if (result.status !== 0) {
					this.log("warn", "build.lane.kept", { branch, path, reason: result.stderr.trim() || "Git did not complete the lane cleanup." });
					continue;
				}
				await this.harness.commit(async tx => {
					const { lanes } = await tx.doc(LanesDoc);
					if (lanes[lane]?.chat === chat && lanes[lane]?.path === path) delete lanes[lane];
					const { starts } = (await tx.doc(BuildsDoc)).records[id]!;
					for (const start of Object.values(starts)) if (start.lane === lane && start.worktree?.branch === branch) delete start.worktree;
				}, context);
				this.log("info", "build.lane.removed", { branch, path });
			}
		}));
	}

	async findAgent(tx: Tx, from: ConversationId, role: AgentRole, part?: string) {
		const { records } = await tx.doc(BuildsDoc);
		const key = agentKey(role, part);
		const member = this.agent(from);
		const candidates = Object.values(records).filter(({ build }) =>
			!build.merged && (build.state.kind === "started" || build.state.kind === "starting"));
		const local = member ? candidates.filter(({ build }) => build.id === member.build)
			: candidates.filter(({ build }) => build.chat === from);
		const eligible = local.length ? local : member ? [] : candidates;
		const matches = eligible.flatMap(({ starts }) => {
			const start = starts[key];
			return start?.state.kind === "started" && start.brief ? [start.brief.chat] : [];
		});
		const [chat] = matches;
		return chat !== undefined && matches.length === 1 ? { chat } : { refusal: unknownAgent(eligible) };
	}

	isBrief(submission: SubmissionRecord): boolean {
		return submission.type === "input" && submission.requestId !== undefined
			&& submission.requestId === this.agent(submission.conversationId)?.requestId;
	}

	async checkMention(tx: Tx, { thread, agents }: Mention, refusal?: ChannelRefusal): Promise<StoredBuild[]> {
		const problems = refusal ? [refusal.message] : [];
		const { records, agentThread } = await tx.doc(BuildsDoc);
		const builds = new Map<string, StoredBuild>();
		let foreign = false;
		for (const chat of agents) {
			const agent = this.agent(chat);
			if (!agent) {
				if (thread === agentThread && Object.values(records).some(({ build }) => build.chat === chat)) continue;
				if (!foreign) problems.push("Mention only agents of this channel's plans.");
				foreign = true;
				continue;
			}
			const { build, role, part, requestId } = agent;
			const record = records[build]!;
			builds.set(build, record);
			const name = `The ${role}${part === undefined ? "" : ` for ${JSON.stringify(part)}`}`;
			if (record.build.merged) problems.push(`${name}: The plan has merged.`);
			if (!await tx.submissionByRequest(chat, requestId)) problems.push(`${name}: ${waitForBrief}`);
			// A stopped plan stays stopped when sharing turns on, so a mention must not wake it then either.
			const kind = record.build.state.kind;
			if (kind === "paused") problems.push(`${name}: ${buildRefusal("paused")}`);
			else if (kind === "stopped" && this.options.shared())
				problems.push(`${name}: The plan's agents are stopped, and a mention can't restart them while other people may ask them.`);
		}
		if (refusal) throw new ChannelRefusal(refusal.reason, problems.join(" "));
		if (problems.length) throw new Error(problems.join(" "));
		return [...builds.values()];
	}

	async recordMention(tx: Tx, mention: Mention, refusal?: ChannelRefusal) {
		const builds = await this.checkMention(tx, mention, refusal);
		const stopping = builds.filter(record => record.stopping).map(({ build }) => build.id);
		if (stopping.length) throw new MentionStopping(stopping);
		const document = await tx.doc(BuildsDoc);
		document.mentions ??= [];
		const { mentions } = document;
		const index = mentions.findIndex(old => "thread" in old && old.thread === mention.thread && old.requestId === mention.requestId);
		if (index === -1) mentions.push(mention);
		else mentions[index] = mention;
		for (const { build } of builds) {
			if (build.state.kind === "stopped") build.state = { kind: "started" };
		}
	}

	mentionAgents(entry: number) { return this.#mentionEntries.get(entry); }

	postedMention({ conversationId: thread, entry, requestId }: SubmissionRecord) {
		if (this.#closing || entry === undefined || requestId === undefined || this.#mentionEntries.has(entry)) return;
		const mention = this.#mentions.get(mentionKey(thread, requestId));
		if (!mention) return;
		this.#mentionEntries.set(entry, mention.agents);
		void this.#track(Promise.resolve().then(async () => {
			await this.harness.commit(async tx => {
				const stored = (await tx.doc(BuildsDoc)).mentions!.find(old =>
					"thread" in old && old.thread === thread && old.requestId === requestId)!;
				stored.entry = entry;
			}, context);
			await this.#deliverMention(mention);
		}).catch(error => this.log("error", "build.mention.failed", { thread, ...failure(error) })));
	}

	async paused(chat: ConversationId, scope: Context): Promise<string | undefined> {
		if (!this.options.shared() || !this.#agents.size) return;
		return this.harness.commit(async tx => {
			for (let id: ConversationId | undefined = chat; id !== undefined;) {
				const agent = this.agent(id);
				if (agent && this.#document?.records[agent.build]?.build.state.kind === "paused") return buildRefusal("paused");
				id = (await tx.conversation(id))?.owner?.conversationId;
			}
		}, scope);
	}

	async share(tx: Tx, shared: boolean): Promise<string[]> {
		const document = await tx.doc(BuildsDoc);
		const { records } = document;
		const resumed: string[] = [];
		for (const { build, starts } of Object.values(records)) {
			if (build.merged) continue;
			if (shared && (build.state.kind === "starting" || build.state.kind === "started")) {
				build.state = { kind: "paused", reason: "shared" };
			} else if (!shared && build.state.kind === "paused") {
				const { state } = starts[firstImplementer]!;
				if (state.kind === "held") continue;
				build.state = state;
				resumed.push(build.id);
			}
		}
		if (shared || !this.options.host) return resumed;
		for (const record of Object.values(records)) {
			const { build } = record;
			if (!refusedBySharing(build.state)) continue;
			const current = latestApproval((await tx.doc(PlansDoc)).chats[build.chat])?.plan;
			if (current?.hash !== build.plan.hash || !current.approved || !this.options.canInvoke(current.approved.by, shared)) continue;
			await this.#admit(tx, document, record);
			resumed.push(build.id);
		}
		return resumed;
	}

	async stop(id: string, by: string, label?: string) {
		const stopping = await this.harness.commit(async tx => {
			const record = (await tx.doc(BuildsDoc)).records[id];
			if (!record) throw new Error("This plan has no agents to stop.");
			if (record.build.merged || record.build.state.kind === "stopped") return false;
			record.build.state = { kind: "stopped", by, at: Date.now() };
			record.stopping = [];
			for (const agent of record.build.agents) {
				const chat = agent.chat as ConversationId;
				const running = !!(await tx.doc(LiveDoc, chat)).run;
				if (running || agent.state === "running" || agent.state === "waiting" || agent.state === "queued") agent.state = "stopped";
				record.stopping.push({ chat, running, ...(running && label && { label }) });
			}
			return true;
		}, context);
		if (stopping) await this.finishStops(id);
	}

	async finishStops(id?: string) {
		const records = this.#document?.records ?? {};
		for (const record of id === undefined ? Object.values(records) : [records[id]]) {
			if (!record?.stopping || record.build.state.kind !== "stopped") continue;
			const { build } = record;
			const { by, at } = record.build.state;
			const key = `neuve.build:${build.id}:stop:${at}`;
			const finish = async () => {
				const current = this.#document?.records[build.id];
				if (current?.build.state.kind !== "stopped" || current.build.state.at !== at || !current.stopping) return;
				await Promise.all(current.stopping.map(async ({ chat, running, label }) => {
					// Drain admission before aborting, without holding it while tools finish.
					await this.options.admit(chat, async () => {});
					await this.options.stop(chat, by, at, running ? `neuve.build:${build.id}:stop:${chat}:${at}` : undefined, label);
					// A stopped plan is closed, so its agents are done.
					if (this.options.host?.isolates) await this.#tearDown(build.id, chat);
				}));
				await this.harness.commit(async tx => { delete (await tx.doc(BuildsDoc)).records[build.id]!.stopping; }, context);
				this.log("info", "build.stopped", { build: build.id });
			};
			if (this.options.host) await this.options.host.share(key, finish);
			else await finish();
		}
	}

	async updateAgent(tx: Tx, chat: ConversationId, change: Partial<Pick<BuildAgent, "state" | "caption">>) {
		const agent = this.agent(chat);
		if (!agent) return;
		const record = (await tx.doc(BuildsDoc)).records[agent.build];
		if (!record || record.build.merged || (record.stopping && change.state)) return;
		Object.assign(record.build.agents[agent.index]!, change);
	}

	async state(chat: ConversationId, state: BuildAgent["state"], firstInput: SubmissionId | undefined, begin = false) {
		const brief = this.agent(chat);
		if (!brief) return;
		return this.#track(this.harness.commit(async tx => {
			const record = (await tx.doc(BuildsDoc)).records[brief.build];
			if (!record) return;
			const agent = record.build.agents[brief.index]!;
			// Steering keeps the run’s first input. A follow-up starts a new run.
			const current = (await tx.doc(LiveDoc, chat)).run?.inputs[0] === firstInput;
			const changed = current && !record.build.merged && !record.stopping && (!begin || agent.state !== "queued");
			if (changed) agent.state = state;
			if (begin && firstInput !== undefined) {
				const start = record.starts[agentKey(brief.role, brief.part)];
				if (start?.state.kind === "started" && (start.lastRun ?? 0) < firstInput && !start.pendingRuns?.includes(firstInput)) {
					start.pendingRuns = [...(start.pendingRuns ?? []), firstInput];
				}
			}
			return changed;
		}, context).catch(error => this.log("error", "build.agent.state.failed", {
			build: brief.build, chat, state, ...failure(error),
		})));
	}

	agentAdmission(chat: ConversationId, firstInput: SubmissionId | undefined) {
		const agent = this.agent(chat);
		if (!agent) return;
		const write = async (state: "queued" | "running", event: string) => {
			if (await this.state(chat, state, firstInput))
				this.log("info", event, { build: agent.build, chat });
		};
		return {
			queued: () => write("queued", "build.agent.queued"),
			admitted: () => write("running", "build.agent.admitted"),
		};
	}

	async endRun(chat: ConversationId, input: EndedInput, response?: AssistantMessage, deliver = true) {
		const member = this.agent(chat);
		if (!member) return;
		const recordEnd = (async () => {
			const failed = runFailure(input, response);
			const delivery = await this.harness.commit(async tx => {
				const { records, messages } = await tx.doc(BuildsDoc);
				const record = records[member.build];
				const start = record?.starts[agentKey(member.role, member.part)];
				if (!record || record.build.merged || !start) return;
				const pending = start.pendingRuns;
				const remembered = pending !== undefined && pending.includes(input.id);
				if (remembered) {
					const remaining = pending.filter(id => id !== input.id);
					if (remaining.length) start.pendingRuns = remaining;
					else delete start.pendingRuns;
				}
				const latest = (start.lastRun ?? 0) < input.id;
				if (!latest && !remembered) return;
				const { build } = record;
				const agent = build.agents[member.index]!;
				const { role, part } = member;
				const pathScope = role === "implementer" ? part : undefined;
				const lane = pathScope === undefined ? undefined : start.worktree;
				const landed = pathScope !== undefined && !record.stopping && this.options.host !== undefined && await hasLanded(record, this.options.host, agent);
				if (latest) {
					start.lastRun = input.id;
					if (!record.stopping && !(await tx.doc(LiveDoc, chat)).run) {
						if (failed) {
							agent.state = "failed";
						} else if (pathScope !== undefined) {
							agent.state = landed ? "done" : "stopped";
						} else {
							agent.state = input.status === "done" ? "done" : "stopped";
						}
					}
					if (input.status === "done") delete agent.failure;
				}
				if (record.stopping || (start.state.kind !== "started" &&
					!(start.state.kind === "starting" && start.brief?.requestId === input.requestId))) return;
				const requestIds: string[] = [];
				const planningChat = build.chat as ConversationId;
				const held = pathScope === undefined || landed ? [] : Object.values(record.starts).flatMap(other =>
					other.state.kind === "held" && other.part !== undefined && other.needs?.includes(pathScope) ? [other.part] : []);
				const heldNote = held.length
					? ` The host is holding starts for ${pathScopes(held)} until ${JSON.stringify(pathScope)} lands.`
					: "";
				if (!failed && pathScope !== undefined && lane && !landed) {
					const requestId = `${messagePrefix}unlanded:${JSON.stringify([build.id, chat, input.id])}`;
					const text = `The turn for path scope ${JSON.stringify(pathScope)} ended on branch ${JSON.stringify(lane.branch)}. Its work has not landed on the plan's branch.${heldNote}`;
					messages.push({ requestId, message: { build: build.id, from: chat, to: planningChat, at: Date.now(), text } });
					requestIds.push(requestId);
				}
				if (!failed || messages.some(row => row.message.build === build.id && row.message.from === chat && row.failure?.turn === failed.turn)) {
					return { requestIds };
				}
				const notice: AgentFailure = { ...failed, role, ...(part === undefined ? {} : { part }) };
				if (latest) agent.failure = notice;
				const name = part === undefined ? role : `${role} for ${JSON.stringify(part)}`;
				const branch = start.worktree?.branch;
				const text = [
					`${failureCaption(notice)}.`,
					`The ${name} was working in lane ${JSON.stringify(start.lane)}${branch ? ` on branch ${JSON.stringify(branch)}` : ""}.`,
					...(notice.reason === "ambiguous-tool-effect" ? ["Check whether the last tool ran before trying it again."] : []),
					"Review the work there and decide what to do next.",
				].join(" ");
				const message = { build: build.id, from: chat, at: notice.at, text };
				const recipients = new Set([planningChat]);
				if (!input.requestId?.startsWith(failurePrefix)) {
					for (const other of Object.values(record.starts)) {
						if (other.state.kind === "started" && other.brief) recipients.add(other.brief.chat);
					}
				}
				recipients.delete(chat);
				for (const to of recipients) {
					const requestId = failurePrefix + JSON.stringify([build.id, chat, notice.turn, to]);
					messages.push({ requestId, message: { ...message, to, text: to === planningChat ? text + heldNote : text }, failure: notice });
					requestIds.push(requestId);
				}
				return { requestIds, failed };
			}, context);
			if (!delivery) return;
			const { requestIds } = delivery;
			if (delivery.failed) this.log("info", "build.agent.turn.failed", {
				build: member.build, chat, ...delivery.failed,
			});
			const host = this.options.host;
			if (!deliver || !host || !requestIds.length) return;
			void this.#track((async () => {
				for (const requestId of requestIds) {
					if (this.#closing) return;
					await host.share(requestId, () => this.#deliverMessage(requestId)).catch(error =>
						this.#messageFailed(requestId, member.build, chat, error));
				}
			})());
		})().catch(error => this.log("error", "build.agent.end.failed", { build: member.build, chat, ...failure(error) }));
		await this.#track(recordEnd);
		await this.#syncPull(member.build, true);
	}

	async reconcileRuns(): Promise<void> {
		for (const { starts } of Object.values(this.#document?.records ?? {})) {
			for (const { pendingRuns, brief, state, lastRun } of Object.values(starts)) {
				if (!brief) continue;
				if (state.kind === "starting" && lastRun === undefined) {
					const input = await this.harness.commit(tx => tx.submissionByRequest(brief.chat, brief.requestId), context);
					if (endedInput(input)) await this.endRun(brief.chat, input, await this.#failedResponse(brief.chat, input), false);
				}
				for (const run of pendingRuns ?? []) {
					const input = await (await this.harness.submission(run, context))?.status(context);
					if (!endedInput(input)) continue;
					await this.endRun(brief.chat, input, await this.#failedResponse(brief.chat, input), false);
				}
			}
		}
	}

	async #failedResponse(chat: ConversationId, input: EndedInput): Promise<AssistantMessage | undefined> {
		if (input.status !== "unanswered" || input.reason !== "model_error" || input.entry === undefined) return;
		return this.harness.commit(async tx => {
			const seen = new Set<TaskId>();
			let response: AssistantMessage | undefined;
			const query = { conversationId: chat, minEntryId: input.entry };
			for await (const entries of pages(cursor => tx.scanEntries(query, 64, cursor))) {
				for (const entry of entries) {
					if (entry.byTaskId === undefined || seen.has(entry.byTaskId)) continue;
					seen.add(entry.byTaskId);
					const message = entry.model?.[0];
					if (message?.role !== "assistant" || message.errorMessage !== input.detail) continue;
					const task = await tx.task(entry.byTaskId);
					if (task?.state.outcome?.status === "failed") response = message;
				}
			}
			return response;
		}, context);
	}

	async approve(tx: Tx, chat: ConversationId, hash: string, fresh?: { stored: StoredPlan; approved: Build["approved"]; label?: string }) {
		const id = buildId(chat, hash);
		if (!fresh && !this.#document?.records[id]) return;
		const document = await tx.doc(BuildsDoc);
		const { records } = document;
		const refusal = !this.options.host ? "hosted" : this.options.shared() ? "shared" : undefined;
		let record = records[id];
		if (record) {
			const { state } = record.build;
			if (refusal || (state.kind !== "failed" && !refusedBySharing(state))) return;
		} else {
			if (!fresh) return;
			const { stored: { plan }, approved } = fresh;
			record = { starts: { [firstImplementer]: await firstStart(tx, chat, plan.id) }, build: {
				id, chat, approved, agents: [],
				state: refusal ? { kind: "unavailable", reason: refusal } : { kind: "starting" },
				plan: { id: plan.id, hash, title: plan.title, call: plan.call },
			} };
			if (fresh.label) record.approvedLabel = fresh.label;
		}
		if (!refusal) await this.#admit(tx, document, record);
		records[id] ??= record;
		return record.build.state.kind;
	}

	async #admit(tx: Tx, document: BuildsState, record: StoredBuild) {
		const { build, starts } = record;
		for (const { build: prior } of Object.values(document.records).reverse()) {
			if (prior.chat !== build.chat || prior.id === build.id || !await alive(tx, prior)) continue;
			build.state = { kind: "delivered", to: prior.id };
			record.revision = { requests: {} };
			return;
		}
		starts[firstImplementer] ??= await firstStart(tx, build.chat as ConversationId, build.plan.id);
		starts[firstImplementer]!.state = { kind: "starting" };
		build.state = { kind: "starting" };
		await createAgentThread(tx, document);
	}

	get pending(): boolean { return this.#pending.size > 0; }

	async readScope(
		{ question, scope = [] }: Static<typeof ScopeParameters>,
		api: ToolExecutionApi,
		context: Context,
	): Promise<ToolExecutionResult> {
		const host = this.options.host!;
		const query = host.query!;
		const chat = api.conversationId;
		const member = this.agent(chat)!;
		const result = await host.share(`neuve.query:${chat}:${api.callId}`, async () => {
			const memo = await api.memo<ScopeReadAnswer>("neuve-query-result", context);
			if (memo) return memo;
			const { build, starts } = (await api.snapshot(BuildsDoc, context))!.records[member.build]!;
			if (build.state.kind === "stopped") {
				return { text: "The plan's agents were stopped, so there is nothing for you to read or fix.", isError: true } satisfies ScopeReadAnswer;
			}
			const start = starts[agentKey(member.role, member.part)]!;
			const { path, branch, base } = start.worktree!;
			const plans = (await api.snapshot(PlansDoc, context))?.chats[build.chat];
			const plan = await approvedPlan(plans);
			// An isolated lane has no host checkout. Omitting its branch would record the plan against the host's HEAD.
			const repository = host.isolates?.repository ?? path;
			const revision = await forkPoint(async args => {
				const { status, stdout, stderr } = await host.git(repository, args);
				if (status !== 0) throw new Error(stderr.trim() || `git ${args[0]} failed`);
				return stdout;
			}, `refs/heads/${branch}`, base);
			const value = await query.read({
				repository, revision, scope, plan,
				question: member.role === "implementer" && member.part !== undefined
					? `For path scope ${JSON.stringify(member.part)}: ${question}`
					: question,
				previousPlans: plans!.flatMap(({ file, plan }) =>
					plan.state === "replaced" ? [{ file, title: plan.title, hash: plan.hash }] : []),
				...(start.role === "reviewer" ? { branch: start.source.branch } : host.isolates ? { branch } : {}),
				requester: { _tag: "Agent", harness: "neuve-pi", sessionId: query.sessionId, subagentId: String(chat) },
			});
			return api.memo("neuve-query-result", value, context);
		});
		return result.isError ? refuse(result.text) : answer(result.text);
	}

	async startAgent(
		{ role, part, brief, needs }: Static<typeof StartParameters>,
		api: ToolExecutionApi,
		context: Context,
	): Promise<ToolExecutionResult> {
		let request: AgentStartArgs;
		if (role === "reviewer") {
			if (brief !== undefined) return refuse("The host writes the reviewer's brief.");
			if (needs !== undefined) return refuse("Only implementers can name needs.");
			if (part !== undefined && !part.trim()) return refuse("Give the reviewer a path scope or leave it out.");
			request = { role, part };
		} else {
			if (!part?.trim()) return refuse("Give the implementer a path scope.");
			if (!brief?.trim()) return refuse("Give the implementer a brief.");
			request = { role, part, brief, needs };
		}
		const key = agentKey(role, part);
		const reserved = await api.commit(async tx => {
			const { records } = await tx.doc(BuildsDoc);
			const chat = api.conversationId;
			const caller = this.agent(chat);
			let record = caller && records[caller.build];
			if (!caller) {
				const plans = (await tx.doc(PlansDoc)).chats[chat];
				if (!plans?.length) return { refusal: "Only the chat that drafted a plan, or one of its agents, can ask the host to start another agent." };
				const approved = latestApproval(plans);
				if (!approved) return { refusal: "A person must approve the plan before the host starts any agent for it." };
				record = buildForPlan(records, chat, approved.plan.hash);
			}
			if (!record) return { refusal: "The host could not find the plan's build." };
			const { build, starts } = record;
			if (build.merged) return { refusal: "The plan has merged." };
			const existing = starts[key];
			if (build.state.kind === "paused" && existing?.state.kind === "starting") return { pending: true as const };
			const blocked = buildRefusal(build.state.kind);
			if (blocked) return { refusal: blocked };
			if (build.state.kind === "failed") return { refusal: "The host couldn't finish starting the plan's implementer." };
			if (!caller && build.state.kind !== "started") {
				if (build.state.kind === "unavailable") return { refusal: unavailableBuildReason(build.state) };
				return { refusal: "Ask again once the first implementer has started." };
			}
			if (existing) {
				if ("task" in existing && existing.task === api.taskId) return { id: build.id };
				if (existing.state.kind === "started") {
					return { refusal: "This plan already has an agent with that role and path scope." };
				}
				if (existing.state.kind === "failed") {
					existing.state = { kind: "starting" };
					if ("task" in existing) existing.task = api.taskId;
				}
				return { id: build.id };
			}
			const start = {
				by: chat, task: api.taskId, lane: `build-${crypto.randomUUID()}`,
				state: { kind: "starting" as const },
			};
			if (request.role === "reviewer") {
				const implementer = starts[agentKey("implementer", caller?.role === "implementer" ? caller.part : undefined)]!;
				const { base } = implementer.worktree!;
				// An isolated implementer's work reaches the host only by landing on the plan's branch.
				const branch = this.options.host?.isolates ? build.branch ?? implementer.worktree!.branch : implementer.worktree!.branch;
				const settings = await tx.doc(AgentDoc, implementer.brief!.chat);
				starts[key] = {
					...start, role: request.role, ...(part === undefined ? {} : { part }),
					...(settings.model ? { model: { ...settings.model } } : {}), effort: settings.thinkingLevel ?? "off",
					source: { branch, base },
				};
			} else {
				const { needs } = request;
				if (needs?.includes(request.part)) {
					return { refusal: `Path scope ${JSON.stringify(request.part)} cannot need itself.` };
				}
				const unknown = needs?.find(need => !starts[agentKey("implementer", need)]);
				if (unknown !== undefined) {
					const known = Object.values(starts).flatMap(start =>
						start.role === "implementer" && start.part !== undefined ? [start.part] : []);
					const available = known.length ? `The plan has starts for ${pathScopes(known)}.` : "The plan has no path-scope starts.";
					return { refusal: `There is no start for ${JSON.stringify(unknown)} in this plan. ${available}` };
				}
				const approved = starts[firstImplementer]!;
				starts[key] = {
					...start, role: request.role, part: request.part, text: request.brief,
					...(needs?.length ? { needs } : {}),
					...(approved.model ? { model: { ...approved.model } } : {}), effort: approved.effort,
				};
			}
			return { id: build.id, fresh: true };
		}, context);
		if (reserved.refusal !== undefined) return refuse(reserved.refusal);
		if (reserved.pending) return answer(pendingStart);
		const { id } = reserved;
		const host = this.options.host!;
		if (reserved.fresh) this.log("info", "build.agent.recorded", { build: id, role, part });
		if (role === "reviewer") void this.#syncPull(id, true);
		await this.#track(this.#runStart(id, host, key));
		const { build, starts } = (await api.snapshot(BuildsDoc, context))!.records[id]!;
		const { state, needs: recordedNeeds } = starts[key]!;
		if (state.kind === "failed") return refuse(state.detail);
		if (state.kind === "held") {
			const verb = recordedNeeds?.length === 1 ? "lands" : "land";
			return answer(`The start for ${JSON.stringify(part)} is held until ${pathScopes(recordedNeeds ?? [])} ${verb} on the plan's branch.`);
		}
		if (state.kind === "starting") return build.state.kind === "stopped" ? refuse(stopped) : answer(pendingStart);
		return answer(part === undefined ? `The ${role} started.` : `The ${role} for ${part} started.`);
	}

	async landAgent(api: ToolExecutionApi, context: Context): Promise<ToolExecutionResult> {
		const chat = api.conversationId;
		const member = this.agent(chat);
		const host = this.options.host;
		const isolates = host?.isolates;
		const denied = isolates ? "Only an implementer of an active plan can land work." : "Only a path-scope implementer of an active plan can land work.";
		if (member?.role !== "implementer" || (member.part === undefined && !isolates) || !host) return refuse(denied);
		const { git } = host;
		const record = (await api.snapshot(BuildsDoc, context))?.records[member.build];
		if (record?.build.state.kind !== "started" || record.build.merged) return refuse(denied);
		const lane = record.starts[agentKey(member.role, member.part)]?.worktree;
		const target = landingRefs(record, isolates);
		if (!target || !lane) return refuse(denied);
		const { path, branch, planRef } = target;
		const laneRef = landingLaneRef(lane, chat, isolates);
		if (!branch.startsWith(`${host.branches}/`)) return refuse(`${branch} is not a branch this channel made, so the host does not land on it.`);
		if (!isolates) {
			const checkout = await git(path, ["symbolic-ref", "-q", "HEAD"]);
			if (checkout.status !== 0 || checkout.stdout.trim() !== planRef) {
				return refuse(`The plan's worktree does not have ${branch} checked out.`);
			}
		}
		const laneHead = await git(path, ["rev-parse", "--verify", `${laneRef}^{commit}`]);
		if (laneHead.status !== 0) return refuse(isolates ? "None of your commits has reached the host yet. Commit your work and ask again." : "Git could not read your lane's head.");
		const head = laneHead.stdout.trim();
		const included = await git(path, ["merge-base", "--is-ancestor", head, planRef]);
		if (included.status !== 0 && isolates) {
			// The plan's branch moves only if it is still where this check read it: one compare-and-swap.
			const tip = await git(path, ["rev-parse", "--verify", `${planRef}^{commit}`]);
			if (tip.status !== 0) return refuse("Git could not read the plan's branch.");
			const old = tip.stdout.trim();
			const descends = await git(path, ["merge-base", "--is-ancestor", old, head]);
			if (descends.status === 1) return refuse(`Merge ${branch} into your lane and ask again.`);
			const moved = descends.status === 0 && await git(path, ["update-ref", planRef, head, old]);
			if (!moved || moved.status !== 0) {
				const detail = moved ? moved.stderr.trim() : descends.stderr.trim();
				return refuse(`${detail || "Git could not move the plan's branch."}\nAsk again.`);
			}
		} else if (included.status !== 0) {
			// Git reads branch merge options before flags. A default squash can leave the ref at its old tip.
			const merge = await git(path, ["merge", "--ff-only", "--no-autostash", "--no-edit", head], [`branch.${branch}.mergeoptions=`]);
			if (merge.status !== 0) {
				const descends = await git(path, ["merge-base", "--is-ancestor", planRef, head]);
				if (descends.status === 1) return refuse(`Merge ${branch} into your lane and ask again.`);
				const detail = merge.stderr.trim() || merge.stdout.trim() || "Git could not fast-forward the plan's branch.";
				return refuse(`${detail}\nAsk again later.`);
			}
		}
		// Every landing passes the branch on, so one that failed after the swap is passed on when asked again.
		if (isolates) await isolates.landed(planRef);
		const landing = await api.commit(async tx => {
			const { build, starts } = (await tx.doc(BuildsDoc)).records[member.build]!;
			if (build.branch !== branch) return { moved: build.branch };
			const agent = build.agents[member.index]!;
			const recorded = agent.landed?.head !== head;
			if (recorded) agent.landed = { head, at: Date.now() };
			const held = Object.keys(starts).filter(key => starts[key]?.state.kind === "held");
			return { recorded, held };
		}, context);
		if ("moved" in landing) return refuse(`The plan's branch moved to ${landing.moved} while this landing ran. Ask again.`);
		const { recorded, held } = landing;
		const build = member.build;
		const fields = { build, branch, head };
		if (recorded) this.log("info", "build.agent.landed", { ...fields, part: member.part });
		if (held.length) {
			void this.#track(Promise.all(held.map(key => this.#runStart(build, host, key))).then(
				() => {},
				error => this.log("error", "build.resume.failed", { build, ...failure(error) }),
			));
		}
		const result = await this.#pushPlan(host, record, { from: chat, lander: chat });
		const landed = `Landed ${head} on ${result.branch}.`;
		if ("readError" in result) {
			return answer(`${landed} GitHub could not be read, so the branch was not pushed. The host will try again after the next turn.\n${result.readError}`);
		}
		if (!("failed" in result)) return answer(landed);
		const { failed } = result;
		await failed.delivery;
		const snapshot = await api.snapshot(BuildsDoc, context);
		const notice = snapshot?.messages.find(row => row.requestId === failed.requestId);
		const delivery = notice?.submission === undefined ? "The notice for the planning chat is recorded." : "The planning chat was told.";
		const retry = this.options.hosted ? ` When the remote is available, call ${AGENT_LAND_TOOL} again.` : "";
		return answer(`${landed} The push failed.\n${failed.detail}\n${delivery}${retry}`);
	}

	/**
	 * Shares the read and push for one plan head. A pull request already at that head needs no push.
	 * New work after a closed or merged pull request moves to the next free branch.
	 * Only a failed push notifies the planning chat. Sync holds that chat and must not await delivery.
	 */
	async #pushPlan(host: BuildHost, record: StoredBuild, { from, lander }: { from: number; lander?: number }): Promise<PlanPush> {
		const { git, pulls } = host;
		const { id: build, chat } = record.build;
		const target = landingRefs(record, host.isolates)!;
		const head = await planHead(host, target);
		return host.share<PlanPush>(JSON.stringify(["build:push", build, head]), async () => {
			let branch = target.branch;
			let pull: Pull | undefined;
			let move: { branch: string; pull: Pull } | undefined;
			try {
				pull = pulls && await viewPull(pulls, branch);
				if (pull?.headRefOid === head) return { branch, pull };
				if (pulls && pull && pull.state !== "OPEN") {
					const { headRefOid } = pull;
					if ((await git(target.path, ["cat-file", "-e", `${headRefOid}^{commit}`])).status !== 0) {
						const fetched = await git(target.path, ["fetch", "--no-tags", "origin", headRefOid], ["protocol.ext.allow=never"]);
						if (fetched.status !== 0) throw new Error(fetched.stderr.trim() || "Git could not fetch the pull request's head.");
					}
					const included = await git(target.path, ["merge-base", "--is-ancestor", head, headRefOid]);
					if (included.status === 0) return { branch, pull };
					if (included.status !== 1) throw new Error(included.stderr.trim() || "Git could not compare the plan and pull request heads.");
					const base = `${host.branches}/${record.starts[firstImplementer]!.lane}`;
					move = { branch: await nextPlanBranch(pulls, base), pull };
				}
			} catch (error) {
				this.log("warn", "build.plan.read.failed", { build, branch, head, ...failure(error) });
				return { branch, readError: error instanceof Error ? error.message : String(error) };
			}
			if (move) {
				branch = await this.#movePlan(host, build, target, { ...move, from, lander });
				pull = undefined;
			}
			const ref = `refs/heads/${branch}`;
			const push = await git(target.path, ["push", "-u", "origin", `${ref}:${ref}`], ["protocol.ext.allow=never", "advice.pushUpdateRejected=false"]);
			if (push.status === 0) {
				this.log("info", "build.plan.pushed", { build, branch, head });
				return { branch, pull, pushed: true };
			}
			const error = push.stderr.trim() || push.stdout.trim() || "Git could not push the plan's branch.";
			this.log("warn", "build.plan.push.failed", { build, branch, head, error });
			// Git can include a private remote URL or controller path in its output.
			const detail = this.options.hosted ? "The host operator can check the project's remote." : error;
			const planningChat = chat as ConversationId;
			const requestId = `${messagePrefix}push-failed:${JSON.stringify([build, branch, head])}`;
			await this.harness.commit(async tx => {
				const { messages, records } = await tx.doc(BuildsDoc);
				if (messages.some(row => row.requestId === requestId)) return;
				let text = `Git could not push branch ${branch} after landing ${head}.\n`;
				if (this.options.hosted) {
					const approved = latestApproval((await tx.doc(PlansDoc)).chats[planningChat])?.plan;
					if (approved && buildForPlan(records, planningChat, approved.hash)?.build.id === build) {
						const part = this.agent(from)?.part;
						text += `This branch belongs to this chat's approved plan ${JSON.stringify(approved.title)}.\n${detail}\n` +
							`If the latest approved plan still uses this branch after the operator restores access, use ${AGENT_MESSAGE_TOOL} to ask the implementer${part ? ` for ${JSON.stringify(part)}` : ""} to call ${AGENT_LAND_TOOL} again.`;
					} else {
						text += `This branch began with the earlier approved plan ${JSON.stringify(record.build.plan.title)}.\n${detail}\n` +
							"Do not ask the implementer on a different branch to retry. Have the operator check this branch and commit.";
					}
				} else {
					text += `${detail}\nThe host retries the push after each turn by this plan's agents. ` +
						"Once the person restores this project's access to its GitHub remote, message any of them with agent_message. " +
						"The push and draft pull request follow that turn. Do not push the branch from a shell.";
				}
				messages.push({ requestId, message: { build, from, to: planningChat, at: Date.now(), text } });
			}, context);
			const delivery = this.#track(host.share(requestId, () => this.#deliverMessage(requestId)).catch(error =>
				this.#messageFailed(requestId, build, planningChat, error)));
			return { branch, failed: { detail, requestId, delivery } };
		});
	}

	async #movePlan(host: BuildHost, build: string, target: LandingTarget,
		{ branch, pull, from, lander }: { branch: string; pull: Pull; from: number; lander?: number }) {
		const { path, branch: previous } = target;
		const ref = `refs/heads/${branch}`;
		let head: string | undefined;
		const move = await this.harness.commit(async tx => {
			const { records, messages } = await tx.doc(BuildsDoc);
			const { build: plan, starts } = records[build]!;
			if (plan.branch !== previous) return { branch: plan.branch! };
			const tip = await planHead(host, target);
			// A fresh isolate clones the first implementer's lane by its original branch name.
			const moved = await host.git(path, host.isolates ? ["update-ref", ref, tip, ""] : ["branch", "-m", previous, branch]);
			if (moved.status !== 0) throw new Error(moved.stderr.trim() || "Git could not move the plan's branch.");
			head = tip;
			plan.branch = branch;
			const notices: { requestId: string; to: ConversationId }[] = [];
			const text = `The plan's pull request ${pull.number} was ${pull.state.toLowerCase()}, so the plan's branch is now ${branch} at ${head}. Later work lands there.`;
			for (const start of Object.values(starts)) {
				if (!host.isolates && start.worktree?.branch === previous) start.worktree.branch = branch;
				if (start.role === "reviewer" && start.source.branch === previous) start.source.branch = branch;
				const to = start.brief?.chat;
				if (to === undefined || to === lander || start.state.kind !== "started") continue;
				const requestId = `${messagePrefix}branch:${JSON.stringify([build, branch, to])}`;
				messages.push({ requestId, message: { build, from, to, at: Date.now(), text } });
				notices.push({ requestId, to });
			}
			return { branch, notices };
		}, context).catch(async error => {
			if (head) {
				const result = await host.git(path, host.isolates ? ["update-ref", "-d", ref, head] : ["branch", "-m", branch, previous]);
				if (result.status !== 0) this.log("error", "build.plan.undo.failed", { build, previous, branch, head, error: result.stderr.trim() });
			}
			throw error;
		});
		if (!move.notices) return move.branch;
		this.log("info", "build.plan.branch", { build, previous, branch, head, number: pull.number, state: pull.state });
		await host.isolates?.landed(ref);
		for (const { requestId, to } of move.notices) {
			void this.#track(host.share(requestId, () => this.#deliverMessage(requestId)).catch(error =>
				this.#messageFailed(requestId, build, to, error)));
		}
		return branch;
	}

	async messageAgent({ to, part, text }: AgentMessageArgs, api: ToolExecutionApi, context: Context): Promise<ToolExecutionResult> {
		if (!text.trim()) return refuse("Write a message to send.");
		const from = api.conversationId;
		const requestId = `${messagePrefix}${from}:${api.taskId}`;
		const reserved = await api.commit(async tx => {
			const { records, messages } = await tx.doc(BuildsDoc);
			const existing = messages.find(message => message.requestId === requestId);
			if (existing?.submission !== undefined) return;
			if (existing) return { build: existing.message.build };
			const sender = this.agent(from);
			const plans = sender ? undefined : (await tx.doc(PlansDoc)).chats[from];
			const latest = (latestApproval(plans) ?? plans?.at(-1))?.plan;
			const record = sender ? records[sender.build] : latest && buildForPlan(records, from, latest.hash);
			if (!record && (sender || !latest)) return { refusal: "Only the chat that drafted a plan, or one of its agents, can message that plan's agents." };
			const blocked = record && buildRefusal(record.build.state.kind);
			if (blocked) return { refusal: blocked };
			const recipient = record?.starts[agentKey(to, part)];
			if (!record || recipient?.state.kind !== "started" || !recipient.brief) {
				return { refusal: unknownAgent(record ? [record] : []) };
			}
			const chat = recipient.brief.chat;
			if (chat === from) return { refusal: "Send the message to another agent of this plan." };
			const message = { build: record.build.id, from, to: chat, at: Date.now(), text };
			messages.push({ requestId, message });
			return { build: message.build, fresh: true };
		}, context);
		if (reserved?.refusal !== undefined) return refuse(reserved.refusal);
		if (reserved) {
			const { build, fresh } = reserved;
			const host = this.options.host!;
			if (fresh) this.log("info", "build.message.recorded", { build, chat: from });
			try {
				await this.#track(host.share(requestId, () => this.#deliverMessage(requestId)));
			} catch (error) {
				this.log("error", "build.message.failed", { build, chat: from, ...failure(error) });
				return refuse("The host could not finish sending this message.");
			}
			const { messages, records } = (await api.snapshot(BuildsDoc, context))!;
			if (messages.find(message => message.requestId === requestId)?.submission === undefined) {
				if (records[build]?.build.state.kind === "stopped") return refuse(stopped);
				return answer("The message is recorded and will be delivered when work resumes.");
			}
		}
		return answer("The message was sent.");
	}

	async #track<T>(task: Promise<T>): Promise<T> {
		this.#pending.add(task);
		try { return await task; }
		finally { this.#pending.delete(task); }
	}

	async recoverMentionEntries(): Promise<void> {
		if (!this.#mentions.size) return;
		await this.harness.commit(async tx => {
			const { mentions = [] } = await tx.doc(BuildsDoc);
			for (let index = mentions.length - 1; index >= 0; index--) {
				const mention = mentions[index]!;
				if (!("thread" in mention)) continue;
				if (mention.entry === undefined) {
					const submission = await tx.submissionByRequest(mention.thread, mention.requestId);
					if (submission?.entry !== undefined) mention.entry = submission.entry;
					else if (submission?.status !== "queued") {
						mentions.splice(index, 1);
						continue;
					}
				}
				compactMention(mentions, index, mention);
			}
		}, context);
	}

	async resume(ids?: readonly string[]): Promise<void> {
		const host = this.options.host;
		if (!host || this.#closing) return;
		const task = (async () => {
			const { records, messages, mentions } = (await this.harness.snapshot(BuildsDoc, context)) ?? { records: {}, messages: [] };
			await Promise.all((mentions ?? []).map(mention =>
				"thread" in mention && mention.entry !== undefined && this.#deliverMention(mention, ids)));
			if (!ids) await this.replyToMentions();
			for (const { requestId, message, submission } of messages) {
				if (this.#closing) return;
				if (!requestId.startsWith(messagePrefix) || submission !== undefined || (ids && !ids.includes(message.build))) continue;
				await this.#resumePending(host, message.build, requestId, () => this.#deliverMessage(requestId),
					() => this.#document?.messages.find(message => message.requestId === requestId)?.submission === undefined,
				).catch(error =>
					this.#messageFailed(requestId, message.build, message.to, error, "build.message.resume.failed"));
			}
			const selected = ids ? ids.flatMap(id => records[id] ? [records[id]] : []) : Object.values(records);
			await Promise.all(selected.map(async ({ build, revision, starts }) => {
				try {
					if (this.#closing) return;
					if (build.state.kind === "delivered" && revision) {
						await this.#deliver(build.state.to, host);
					}
					await Promise.all(Object.entries(starts).filter(([, start]) => isPendingStart(start.state))
						.map(([key]) => this.#runStart(build.id, host, key)));
					await this.#deliver(build.id, host);
				} catch (error) {
					this.log("error", "build.resume.failed", { build: build.id, ...failure(error) });
				}
			}));
		})().catch(error => this.log("error", "build.resume.failed", failure(error)));
		await this.#track(task);
	}

	#runStart(id: string, host: BuildHost, key: string) {
		return this.#resumePending(host, id, `${id}:${key}`, () => this.#start(id, host, key),
			() => isPendingStart(this.#document?.records[id]?.starts[key]?.state));
	}

	async #resumePending(host: BuildHost, id: string | undefined, key: string, run: () => Promise<void>, pending: () => boolean) {
		await host.share(key, run);
		// A caller can join an attempt that already yielded to a pause.
		if (this.#canSend(id, key) && pending()) await host.share(key, run);
	}

	async close(): Promise<void> {
		this.#closing = true;
		await Promise.allSettled(this.#pending);
	}

	#active(build: string) {
		const record = this.#document?.records[build]?.build;
		return !record?.merged && (record?.state.kind === "starting" || record?.state.kind === "started");
	}

	#canSend(build: string | undefined, requestId?: string) {
		// A kept guest can wake the planner after the plan ends, once the operator resumes agents.
		return !this.#closing && (build === undefined || requestId?.startsWith(keptPrefix) || this.#active(build)) && !this.options.host?.paused?.();
	}

	async #send(build: string | undefined, chat: ConversationId, draft: Omit<InputSubmissionDraft, "content"> & {
		requestId: string;
		content: InputSubmissionDraft["content"] | (() => Promise<string>);
	}) {
		const existing = await this.harness.commit(tx => tx.submissionByRequest(chat, draft.requestId), context);
		if (existing) return existing.id;
		const open = () => this.#canSend(build, draft.requestId);
		if (!open()) return;
		const conversation = await this.harness.conversation(chat, context);
		if (!conversation) throw new Error("The agent's chat could not be found.");
		const input = typeof draft.content === "function" ? await draft.content() : draft.content;
		const submission = await this.options.submitInput(conversation, { ...draft, content: input }, context, open);
		return submission?.id;
	}

	/**
	 * Tears down a done agent's isolate; true when nothing of it is left. When it is kept, the
	 * planning chat is told why, though the plan has ended.
	 */
	async #tearDown(build: string, chat: ConversationId): Promise<boolean> {
		const host = this.options.host!;
		const kept = await host.isolates!.teardown(chat).then(({ kept }) => kept, (error: unknown) =>
			`It could not be torn down: ${error instanceof Error ? error.message : String(error)}`);
		if (kept === undefined) return true;
		this.log("warn", "build.isolate.kept", { build, chat, reason: kept });
		const requestId = keptPrefix + JSON.stringify([build, chat, kept]);
		const planningChat = await this.harness.commit(async tx => {
			const { records, messages } = await tx.doc(BuildsDoc);
			const planningChat = records[build]?.build.chat as ConversationId | undefined;
			if (planningChat === undefined || messages.some(row => row.requestId === requestId)) return planningChat;
			const text = `The isolate of agent ${chat} was kept, not torn down. ${kept}`;
			messages.push({ requestId, message: { build, from: chat, to: planningChat, at: Date.now(), text } });
			return planningChat;
		}, context);
		if (planningChat !== undefined) {
			await this.#track(host.share(requestId, () => this.#deliverMessage(requestId)).catch(error =>
				this.#messageFailed(requestId, build, planningChat, error)));
		}
		return false;
	}

	async #deliverMessage(requestId: string): Promise<void> {
		const stored = (await this.harness.snapshot(BuildsDoc, context))?.messages.find(message => message.requestId === requestId);
		if (this.#closing || !stored || stored.submission !== undefined) return;
		const { build, from, to, text } = stored.message;
		const submission = await this.#send(build, to, {
			type: "input", whenBusy: "steer", requestId, content: content(`agent@${from}`, text),
		});
		if (submission === undefined) return;
		this.log("info", "build.message.submitted", { build, chat: to, submission });
		await this.harness.commit(async tx => {
			const { messages, agentThread } = await tx.doc(BuildsDoc);
			const message = messages.find(message => message.requestId === requestId)!;
			if (message.submission !== undefined) return;
			if (agentThread !== undefined && !message.failure) await appendAgentMessage(tx, agentThread, message.message);
			message.submission = submission;
			delete message.deliveryFailed;
		}, context);
		this.log("info", "build.message.delivered", { build, chat: to, submission });
	}

	async #messageFailed(requestId: string, build: string, chat: number, error: unknown, event = "build.message.failed") {
		this.log("error", event, { build, chat, requestId, ...failure(error) });
		if (!requestId.startsWith(failurePrefix)) return;
		await this.harness.commit(async tx => {
			const message = (await tx.doc(BuildsDoc)).messages.find(message => message.requestId === requestId);
			if (message && message.submission === undefined) message.deliveryFailed = true;
		}, context).catch(error => this.log("error", "build.message.receipt.failed", { build, chat, requestId, ...failure(error) }));
	}

	async #deliverMention(mention: PendingMention, ids?: readonly string[]): Promise<void> {
		const { thread, author, text } = mention;
		if (author === undefined || text === undefined) return;
		const key = mentionKey(thread, mention.requestId);
		const host = this.options.host!;
		await Promise.all(mention.agents.map(async chat => {
			const build = this.agent(chat)?.build;
			if (mention.deliveries?.[chat] !== undefined || (ids && (build === undefined || !ids.includes(build)))) return;
			const requestId = mentionDeliveryId(mention, chat);
			const pending = () => {
				const saved = this.#mentions.get(key);
				return saved !== undefined && saved.deliveries?.[chat] === undefined;
			};
			try {
				await this.#resumePending(host, build, requestId, async () => {
					if (!pending()) return;
					const submission = await this.#send(build, chat, {
						type: "input", whenBusy: "steer", requestId, content: content(author, text, undefined, mention.label),
					});
					if (submission === undefined) return;
					await this.harness.commit(async tx => {
						const { mentions = [] } = await tx.doc(BuildsDoc);
						const index = mentions.findIndex(old =>
							"thread" in old && old.thread === thread && old.requestId === mention.requestId);
						const saved = mentions[index];
						if (!saved || !("thread" in saved)) return;
						saved.deliveries ??= {};
						saved.deliveries[chat] ??= submission;
						compactMention(mentions, index, saved);
					}, context);
					this.log("info", "build.mention.delivered", { build, chat, submission });
				}, pending);
			} catch (error) {
				this.log("error", "build.mention.failed", { build, chat, thread, ...failure(error) });
			}
		}));
	}

	async replyToMentions(): Promise<void> {
		const host = this.options.host;
		if (!host || this.#closing || !this.#mentions.size) return;
		await this.#track(Promise.resolve().then(async () => {
			const replies = await this.harness.commit(async tx => {
				const { mentions = [] } = await tx.doc(BuildsDoc);
				const replies = new Map<string, MentionReply>();
				for (const [index, mention] of mentions.entries()) {
					if (!("thread" in mention) || mention.entry === undefined) continue;
					const { thread } = mention;
					for (const chat of mention.agents) {
						if (mention.deliveries?.[chat] === "settled") continue;
						const requestId = mentionDeliveryId(mention, chat);
						const submission = await tx.submissionByRequest(chat, requestId);
						if (submission?.status === "unanswered") {
							mention.deliveries ??= {};
							mention.deliveries[chat] = "settled";
						}
						if (submission?.type !== "input" || submission.status !== "done") continue;
						const { answer, id } = submission;
						const key = `${thread}:${answer}`;
						const reply = replies.get(key) ?? { thread, chat, answer, inputs: [] };
						reply.inputs.push({ id, requestId, mention: mention.requestId, entry: mention.entry });
						replies.set(key, reply);
					}
					compactMention(mentions, index, mention);
				}
				return [...replies.values()];
			}, context);
			await Promise.all(replies.map(reply => this.#postMentionReply(host, reply)));
		}).catch(error => this.log("error", "build.mention.reply.failed", failure(error))));
	}

	async #postMentionReply(host: BuildHost, { thread, chat, answer, inputs }: MentionReply) {
		const first = inputs.reduce((first, input) => input.id < first.id ? input : first);
		const requestId = `neuve.build:reply:${first.requestId}`;
		const build = this.agent(chat)?.build;
		try {
			await host.share(requestId, async () => {
				if (!inputs.some(input => {
					const mention = this.#mentions.get(mentionKey(thread, input.mention));
					return mention && mention.deliveries?.[chat] !== "settled";
				})) return;
				const { message, to } = await this.harness.commit(async tx => {
					const message = (await tx.entry(answer))?.model?.[0];
					if (thread !== this.agentThread || message?.role !== "assistant") return { message };
					const source = await tx.entry(MessageEntry, first.entry);
					if (source?.conversationId !== thread) throw new Error("The mention's author could not be found.");
					return { message, to: source.data.author };
				}, context);
				const text = message?.role === "assistant" && messageText(message);
				if (message && text) {
					const conversation = await this.harness.conversation(thread, context);
					if (!conversation) throw new Error("The mentioning thread could not be found.");
					const reply = await conversation.submit({
						type: "write", entry: agentMessage(chat, to, text, message.timestamp), requestId,
					}, context);
					if ((await reply.status(context)).status !== "done") return;
				}
				const sent = new Set(inputs.map(input => input.mention));
				await this.harness.commit(async tx => {
					const { mentions = [] } = await tx.doc(BuildsDoc);
					for (const [index, mention] of mentions.entries()) {
						if (!("thread" in mention) || mention.thread !== thread || !sent.has(mention.requestId)) continue;
						mention.deliveries ??= {};
						mention.deliveries[chat] = "settled";
						compactMention(mentions, index, mention);
					}
				}, context);
				if (text) this.log("info", "build.mention.replied", { build, chat, thread });
			});
		} catch (error) {
			this.log("error", "build.mention.reply.failed", { build, chat, thread, ...failure(error) });
		}
	}

	async #start(id: string, host: BuildHost, key: string): Promise<void> {
		const record = (await this.harness.snapshot(BuildsDoc, context))?.records[id];
		const start = record?.starts[key];
		if (!this.#canSend(id) || !record || !start || !isPendingStart(start.state)) return;
		const { role, part, lane } = start;
		const first = key === firstImplementer;
		const by = "by" in start ? start.by : undefined;
		const update = <T>(change: (saved: Start, build: Build, tx: Tx) => T | Promise<T>) =>
			this.harness.commit(async tx => {
				const { build, starts } = (await tx.doc(BuildsDoc)).records[id]!;
				return change(starts[key]!, build, tx);
			}, context);
		const log = (event: string, fields?: Record<string, unknown>) =>
			this.log("info", event, { build: id, role, part, ...fields });
		const { needs } = start;
		if (needs && !start.worktree) {
			const result = await this.harness.commit(async tx => {
				const { records, messages } = await tx.doc(BuildsDoc);
				const current = records[id]!;
				if (!this.#canSend(id)) return;
				const agents = needs.map(need => current.build.agents.find(agent => agent.role === "implementer" && agent.part === need));
				const landed = await Promise.all(agents.map(agent => hasLanded(current, host, agent)));
				const ready = landed.every(Boolean);
				const saved = current.starts[key]!;
				const kind = ready ? "starting" : "held";
				if (saved.state.kind === kind) return { ready };
				saved.state = { kind };
				const to = current.build.chat as ConversationId;
				if (ready || part === undefined || by === undefined || by === to) return { ready };
				const need = agents.find((agent, index) => !landed[index] && (agent?.state === "failed" || agent?.state === "stopped"))?.part;
				if (need === undefined) return { ready };
				const requestId = `${messagePrefix}held:${JSON.stringify([id, key, need])}`;
				if (messages.some(row => row.requestId === requestId)) return { ready };
				const text = `The host is holding the start for ${JSON.stringify(part)} until ${JSON.stringify(need)} lands.`;
				messages.push({ requestId, message: { build: id, from: by, to, at: Date.now(), text } });
				return { ready, requestId, to };
			}, context);
			if (!result) return;
			const { ready, requestId, to } = result;
			if (ready === false && start.state.kind === "starting") log("build.agent.held", { needs });
			if (ready && start.state.kind === "held") log("build.agent.released", { needs });
			if (requestId !== undefined) {
				await host.share(requestId, () => this.#deliverMessage(requestId)).catch(error =>
					this.#messageFailed(requestId, id, to, error));
			}
			if (!ready || !this.#canSend(id)) return;
		}
		let detail = `The ${role}'s worktree could not be created.`;
		try {
			const planBranch = record.build.branch ?? record.starts[firstImplementer]?.worktree?.branch;
			if (!first && role === "implementer" && !planBranch) throw new Error("The plan's branch could not be found.");
			let worktree = start.worktree;
			if (!worktree) {
				const fromPlan = !first && role === "implementer" && planBranch ? { branch: planBranch } : undefined;
				worktree = await host.worktree(lane, role === "reviewer" ? start.source : fromPlan);
				if (fromPlan) {
					// The plan's branch takes the part's work back, so the part is read from where it was cut.
					const cut = await host.git(host.isolates?.repository ?? worktree.path, ["rev-parse", "--verify", `refs/heads/${worktree.branch}^{commit}`]);
					if (cut.status !== 0) throw new Error(cut.stderr.trim() || "The part's branch could not be read.");
					worktree = { ...worktree, base: cut.stdout.trim() };
				}
				const created = worktree;
				await update((saved, build) => {
					saved.worktree = created;
					if (first) build.branch = created.branch;
				});
				log("build.worktree", { path: worktree.path, branch: worktree.branch });
			}
			detail = `The ${role}'s chat could not be created.`;
			const { path, base } = worktree;
			let brief = start.brief;
			if (!brief) {
				brief = await update(async (saved, build, tx) => {
					if (!this.#canSend(id)) return;
					const { id: chat } = await tx.createConversation({ ownership: { kind: "ownerless" } });
					await configure(tx, chat, {
						model: start.model, thinkingLevel: start.effort, cwd: path,
						...(host.query ? { extensions: { add: [scopeReadExtension] } } : {}),
					});
					if (start.model) (await tx.doc(PendingModelDoc, chat)).inherited = true;
					(await tx.doc(LanesDoc)).lanes[lane] = { chat, path, base };
					build.agents.push({
						chat, role, state: "running", started: Date.now(),
						...(part === undefined ? {} : { part }), ...(by === undefined ? {} : { by }),
					});
					const brief = { chat, requestId: `neuve.build:${id}:brief:${chat}` };
					saved.brief = brief;
					return brief;
				});
				if (!brief) return;
				log("build.chat", { chat: brief.chat });
			}
			detail = `The ${role}'s brief could not be sent.`;
			const submission = await this.#send(id, brief.chat, {
				type: "input", whenBusy: "followUp", requestId: brief.requestId,
				content: async () => briefText(
					await approvedPlan((await this.harness.snapshot(PlansDoc, context))?.chats[record.build.chat]),
					worktree, start, host.query !== undefined, planBranch ?? worktree.branch,
					host.isolates && (this.options.hosted ? "hosted" : "personal"),
				),
			});
			if (submission === undefined) return;
			log("build.brief", { chat: brief.chat, submission });
			detail = `The ${role}'s start could not be recorded.`;
			await update(async (saved, build, tx) => {
				if (saved.state.kind === "started") return;
				const { agentThread } = await tx.doc(BuildsDoc);
				if (agentThread !== undefined) await appendBrief(tx, agentThread, build.chat, brief.chat, brief.requestId);
				saved.state = { kind: "started" };
				if (saved.lastRun === undefined && !saved.pendingRuns?.includes(submission)) {
					saved.pendingRuns = [...(saved.pendingRuns ?? []), submission];
				}
				if (first && build.state.kind === "starting") build.state = saved.state;
			});
			log(first ? "build.started" : "build.agent.started");
		} catch (error) {
			this.log("error", first ? "build.failed" : "build.agent.failed", { build: id, role, part, ...failure(error) });
			await update(async (saved, build, tx) => {
				saved.state = { kind: "failed", detail };
				if (first && build.state.kind === "starting") build.state = saved.state;
				if (saved.brief && build.state.kind !== "stopped") await this.updateAgent(tx, saved.brief.chat, { state: "failed" });
			});
		}
	}

	async #deliver(to: string, host: BuildHost): Promise<void> {
		const records = (await this.harness.snapshot(BuildsDoc, context))?.records;
		const target = records?.[to];
		if (!records || target?.build.state.kind !== "started") return;
		for (const { build, revision } of Object.values(records)) {
			if (this.#closing) return;
			if (!revision || build.state.kind !== "delivered" || build.state.to !== to) continue;
			try {
				await this.#resumePending(host, to, build.id, () => this.#deliverRevision(build, target),
					() => this.#document?.records[build.id]?.revision !== undefined);
			} catch (error) {
				this.log("error", "build.revision.failed", { build: build.id, ...failure(error) });
				return;
			}
		}
	}

	async #deliverRevision(build: Build, target: StoredBuild): Promise<void> {
		const recipients = await this.harness.commit(async tx => {
			const record = (await tx.doc(BuildsDoc)).records[build.id];
			if (!record?.revision) return;
			const { revision: pending, approvedLabel } = record;
			const fresh = !Object.keys(pending.requests).length;
			return Object.values(target.starts).flatMap(({ state, brief }) => {
				if (state.kind !== "started" || !brief) return [];
				const { chat } = brief;
				if (fresh) pending.requests[chat] = `neuve.build:revision:${build.id}:${chat}`;
				const requestId = pending.requests[chat];
				return requestId ? [{ chat, requestId, approvedLabel }] : [];
			});
		}, context);
		if (!recipients) return;
		const plans = await this.harness.snapshot(PlansDoc, context);
		const { text } = findPlan(plans?.chats[build.chat], build.plan.id);
		const checked = await checkedPlanText(build.plan.hash, text);
		for (const { chat, requestId, approvedLabel } of recipients) {
			const submission = await this.#send(target.build.id, chat, {
				type: "input", whenBusy: "steer", requestId,
				content: content(build.approved.by, checked, undefined, approvedLabel),
			});
			if (submission === undefined) return;
			await this.harness.commit(async tx => {
				const { records, agentThread } = await tx.doc(BuildsDoc);
				const pending = records[build.id]?.revision;
				if (!pending || pending.submissions?.[chat] !== undefined || agentThread === undefined) return;
				await appendBrief(tx, agentThread, build.chat, chat, requestId, checked);
				pending.submissions ??= {};
				pending.submissions[chat] = submission;
			}, context);
			this.log("info", "build.revision.submitted", { build: build.id, chat, submission });
		}
		await this.harness.commit(async tx => {
			delete (await tx.doc(BuildsDoc)).records[build.id]!.revision;
		}, context);
	}
}
