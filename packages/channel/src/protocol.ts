import type { TurnRetryStatus } from "@neuve/records-schema/turn-recovery";
import type { ApprovalAsked as RuntimeApprovalAsked, WorkKind } from "@neuve/runtime/approval";
import type { JSONType } from "zod";
import type { Panel, RequestedChange } from "./panel-change";
export { type Panel, type PanelChange, type PanelOp, type RequestedChange, type RequestedOp, type Suggestion, requestedOpsSchema } from "./panel-change";
import type { ReviewCard } from "./review-cards";
export type { ReviewCard } from "./review-cards";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { RouteDecision } from "@neuve/runtime/routing";
import type { CommentThreadState } from "@neuve/review-rules/comment-thread";
import type { FileLine, FileLinesAnchor, FileLinesPlacement } from "@neuve/review-rules/file-lines-anchor";
export type { CommentThreadState } from "@neuve/review-rules/comment-thread";
export type { FileLine, FileLinesAnchor, FileLinesPlacement } from "@neuve/review-rules/file-lines-anchor";

/** The wire contract between a channel and its clients: one JSON value per line. */

export type ModelRef = { provider: string; modelId: string };
/** "off" leaves always-thinking providers at their default; otherwise disables reasoning. */
export type Effort = ModelThinkingLevel;
export type ModelOption = ModelRef & { efforts: Effort[]; account?: string };
export type PendingModel = { model?: ModelRef; effort?: Effort };

/** Cumulative usage for one chat, including compaction and usage reported by tools. */
export type Usage = {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	/** Some responses had incomplete or unavailable token counts. */
	partial?: boolean;
	/** Reported or estimated USD when prices cover the whole chat, including auxiliary calls. */
	cost?: number;
};

/** pi conversation and entry IDs. */
export type ChatId = number;
export type EntryId = number;

/** A posted message's submission and its entry, once placed in the chat. */
export type MessagePosted = { submission: number; entry?: EntryId };

export type Metadata = { name: string; summary: string; revision: number };

/**
 * The end of a run a person invoked. `stopped` means a participant aborted it; `author` is the
 * participant whose input the run answered last.
 */
export type RunEnd = {
	chat: ChatId;
	at: number;
	/**
	 * The host publishes `question` when a run starts waiting on a person for a question or approval
	 * request, and `answered` when that wait ends with the run still going.
	 */
	outcome: "done" | "failed" | "stopped" | "question" | "answered";
	author: string;
	system?: ReviewNotice;
};

/**
 * A message a person or another channel's agent wrote, published for teammates' attention.
 * `mentions` are the lowercased names it @mentions, which people write as GitHub logins.
 */
export type Said = { chat: ChatId; at: number; author: string; mentions?: string[] };

/** A host-originated input that wakes the agent and renders as a Neuve system row. */
export type ReviewNotice = { kind: "neuve:review:terminal"; review: string };

/**
 * The host's brief to an agent it started for build `build`, which renders as the host's, not a
 * person's. A revision delivered to a build's agents is the person's message and carries no mark.
 */
export type BuildNotice = { kind: "neuve:build:brief"; build: string };

/** The host's input that starts the next turn in Plan mode. */
export type PlanNotice = { kind: "neuve:plan:entered" };

export const PLAN_REQUEST_PREFIX = "neuve.plan:enter:";

export function reservedPlanRequestId(requestId: string | undefined): boolean {
	return requestId?.startsWith(PLAN_REQUEST_PREFIX) ?? false;
}

export function reservedReviewRequestId(requestId: string | undefined): boolean {
	return requestId?.startsWith("neuve.review:") ?? false;
}

/**
 * The host's own inputs to a build's chats use request IDs under `neuve.build:`: a brief, a
 * delivered revision and a message between agents. Clients may not claim one.
 */
export function reservedBuildRequestId(requestId: string | undefined): boolean {
	return requestId?.startsWith("neuve.build:") ?? false;
}

export const SUBAGENT_REQUEST_PREFIX = "subagent:";

export function reservedSubagentRequestId(requestId: string | undefined): boolean {
	return requestId?.startsWith(SUBAGENT_REQUEST_PREFIX) ?? false;
}

/** Host-only delivery state. Clients receive the system marker, never this document. */
export type ReviewFeedState = {
	positions: Record<string, number>;
	rows: Record<string, true>;
	ended?: Record<string, "not_found" | "records_mismatch">;
	notices: Record<string, { phase: "finished" | "stopped"; delivered: boolean; chat: number; requestId?: string; submission?: number }>;
};

/** A portable definition keeps the producer and channel reader on the same document contract. */
export const ReviewFeedDefinition = {
	kind: "neuve.review-feed", version: 1, scope: "conversation", history: "latest", fork: "current",
	initial: (): ReviewFeedState => ({ positions: {}, rows: {}, notices: {} }),
} as const;

export type ApprovalAsked = RuntimeApprovalAsked;
type ApprovalDecision = "allow" | "deny";
export type ApprovalPath = Extract<ApprovalAsked, { kind: "wider-access" }>["paths"][number]["target"];
export type ApprovalFileChange = NonNullable<Extract<ApprovalAsked, { kind: "file-change" }>["changes"]>[number];

/**
 * One runtime request. A single call can raise several requests, each with its own `requestId`.
 * The record and its state are JSON objects so pi-durable can store the same union the wire uses.
 */
export type ApprovalRequest = Record<string, JSONType> & {
	requestId: string;
	callId: string;
	/** The runtime's input for the card's details. */
	input: JSONType;
	/** What Allow grants. An unrecognised request uses its raw input for display. */
	asked: ApprovalAsked;
	/** When the request opened, in milliseconds since the Unix epoch. */
	openedAt: number;
	/**
	 * Set by the reader of a link, never stored: part of this request is unknown to that build. It can
	 * be denied but never allowed. A closed one's reason is a placeholder.
	 */
	unreadable?: true;
	/** Times are milliseconds since the Unix epoch. Older closures have no time or Stop author. */
	state: Record<string, JSONType> & (
		| { kind: "open"; by?: never; label?: never; at?: never; decision?: never; reason?: never }
		| { kind: "answered"; by: string; label?: string; at: number; decision: ApprovalDecision; reason?: never }
		| { kind: "closed"; reason: "turn-ended" | "runtime-resolved" | "restarted"; by?: never; label?: never; at?: number; decision?: never }
		| { kind: "closed"; reason: "stopped"; by?: string; label?: string; at?: number; decision?: never }
		| { kind: "closed"; reason: "message"; by: string; label?: string; at?: number; decision?: never }
	);
} & (
	| { toolName: string; work?: never }
	| { toolName?: never; work: WorkKind }
);

export type ApprovalHistory = {
	/** Messages that led to these requests, once each, without images or files. */
	messages: Pick<Extract<Event, { kind: "message" }>, "entry" | "at" | "author" | "label" | "text" | "system" | "deleted" | "edited">[];
	/** Requests without a known message or step have no entry. */
	origins: Record<string, { message?: EntryId; step?: { entry: EntryId; call: string; result?: EntryId; failed?: true } }>;
};

export type ApprovalRequestsState = { requests: ApprovalRequest[] };

/** Forks start empty because each request belongs to a turn in its original chat. */
export const ApprovalRequestsDefinition = {
	kind: "neuve.approval-requests", version: 1, scope: "conversation", history: "latest", fork: "initial",
	initial: (): ApprovalRequestsState => ({ requests: [] }),
} as const;

/** Subagent tasks and cross-channel messages carry `agent@<chat or channel>` authors. */
export function isAgent(author: string): boolean {
	return author.startsWith("agent@");
}

/** A single-line display name safe to use in author prefixes and plain-text descriptions. */
export const PERSON_LABEL = /^[\p{L}\p{N}][\p{L}\p{M}\p{N} ._'’-]{0,79}$/u;

/** An @mention in message text; the channel counts what the app links, so both use this one. */
export const MENTION = /(?<=^|\s)@([a-zA-Z0-9_-]+)/g;

/** Shell command patterns are channel-wide. Deny wins over Ask, which wins over Allow. */
export type ChannelPermissions = {
	mode: "default" | "ask" | "full-access";
	allow: string[];
	ask: string[];
	deny: string[];
};

/** The permission settings and execution boundary the owner saw before confirming a change. */
export type ChannelAccess = { permissions: ChannelPermissions; shared: boolean; isolated: boolean };

export type ChannelInfo = Metadata & {
	permissions?: ChannelPermissions;
	isolated?: boolean;
	id: string;
	/** Directory of the project checkout lanes are created from. */
	project: string;
	owner: string;
	/** Whether participants other than the owner may invoke agents. */
	shared: boolean;
	/** Channel-wide native desktop tools gate, including the owner's agents and child chats. */
	desktop: boolean;
	chats: Chat[];
	/** What a chat without a model, or one handed back with Automatic, runs next; absent without a key. */
	automatic?: ModelRef;
};

/**
 * How a chat's agent works: `plan` is plan mode, read-only by the channel's own check; `ace` is
 * the agent's ordinary mode. The ids are the composer's own mode ids.
 */
export type ChatMode = "plan" | "ace";

/**
 * A plan a planning chat's agent wrote. Its file lies in the host's storage for the channel,
 * outside the project, so clients never read it from disk: `plan` reads its text and
 * `plan-approve` approves it. A draft keeps its `id` while the agent rewrites it; once approved its
 * file never changes, and the agent's next write starts a new plan with a new `id`.
 */
export type Plan = {
	/** Names one plan file for the channel's life. */
	id: string;
	/** The SHA-256 of the file's bytes as the host last wrote them, in lowercase hex: the plan's version. */
	hash: string;
	/** The plan-writing tool call that last wrote the file; the chat shows the plan's card at it. */
	call: string;
	/** The file's first heading, without its marks; empty when it has none. */
	title: string;
	/**
	 * `replaced` once a later plan of the same chat is approved. A draft is never replaced: the
	 * agent's next write rewrites it.
	 */
	state: "draft" | "approved" | "replaced";
	/** When the host last wrote the file, in ms. */
	written: number;
	/** Who approved this version, and when, in ms; kept once the plan is replaced. */
	approved?: { by: string; at: number };
};

/** The tool agents use to create, read and change a channel's live canvases. */
export const CANVAS_TOOL = "live_canvas";
export const CANVAS_REQUEST_PREFIX = "neuve.canvas:";
/** Prefix of a stale write result that returns the current interface. */
export const CANVAS_MOVED_ON = "The interface has changed since the version you started from, so nothing was recorded; make your change to the current one below and send it with its version.";
/** The tool by which a planning chat's agent writes its plan; the only writer of plan files. */
export const PLAN_TOOL = "plan_write";
export const PLAN_ENTER_TOOL = "plan_enter";
/** The question plan_enter puts to the person, in the question tool's own shape. */
export const PLAN_ENTER_QUESTIONS = [{
	header: "Plan mode",
	question: "Switch this chat to Plan mode?",
	options: [
		{ label: "Yes", description: "Write a plan to approve before any change" },
		{ label: "No", description: "Keep working in this chat" },
	],
	multiple: false,
}] as const;
/** Tools whose pending call is a question card the person answers. */
export const QUESTION_TOOLS: ReadonlySet<string> = new Set(["question", PLAN_ENTER_TOOL]);

/**
 * A person's comment on lines of one of the chat's plans, with the replies under it. A person
 * keeps comments and replies with the plan, then sends all of their own kept ones at once, as one
 * message to the chat's agent (`plan-comments-send`). Comments live in the chat's session state,
 * not in Records, and are never deleted once sent.
 */
export type PlanComment = {
	/** Names the comment for the channel's life. */
	id: string;
	plan: string;
	/** The verified participant who wrote it. */
	author: string;
	/** When it was kept, in ms. */
	at: number;
	text: string;
	/** Absent while the comment is kept and not yet sent; a kept comment can be edited or removed. */
	sent?: PlanCommentSend;
	/** Where the comment was made, on the version it was made on. Never changes. */
	anchor: FileLinesAnchor;
	/** Where the comment sits on the plan's current version, by the file-lines anchor rule. */
	placement: FileLinesPlacement;
	/**
	 * Where the latest send that carried this comment or a reply under it is on its way to the
	 * agent: `queued` while its message waits as a submission, `sent` once the message is placed
	 * in the chat. Absent before the first such send. `working` is not used here.
	 */
	state?: CommentThreadState;
	/** Why the latest send failed, with `failed`. */
	failure?: string;
	/** Replies under the comment, oldest first. */
	replies: PlanCommentReply[];
};

export type PlanCommentReply =
	/** A person's reply; kept like a comment, and sent with the next send of its author. */
	| { kind: "person"; id: string; author: string; at: number; text: string; sent?: PlanCommentSend }
	/** The agent's answer, written by `PLAN_COMMENT_TOOL`; `model` is the model that wrote it. */
	| { kind: "agent"; id: string; model: string; at: number; text: string };

/**
 * The send that carried a comment or reply: when it was admitted, its message's submission, and
 * the chat entry that message became once it was placed. A send that Stop withdraws before its
 * message is placed leaves its items kept again, without `sent`.
 */
export type PlanCommentSend = { at: number; submission: number; entry?: EntryId };

/**
 * What `plan-comments-send` answers: the message's submission, its entry when it was placed at
 * once, and the comments it carried. `keptReplies` names the author's replies the send held back,
 * because a reply goes only with its comment or after the comment has reached the chat, and says
 * why in a sentence for the person.
 */
export type PlanCommentsSent = MessagePosted & {
	comments: string[];
	keptReplies?: { ids: string[]; reason: string };
};

/**
 * The plan-mode tool by which the agent answers one comment, with `{ comment, text }`. It writes
 * only into that comment's thread, and only for a comment on one of its own chat's plans.
 */
export const PLAN_COMMENT_TOOL = "plan_comment_answer";

/** A role the host stores on a chat it started for an approved plan; never read from a message's author. */
export type AgentRole = "implementer" | "reviewer";

/**
 * How an agent is named within its build: its role and, where a role has several agents, the short
 * name of its part. A role and part name one agent of a build, because the host refuses to start a
 * second with the same pair; the implementer the approval started has no part.
 */
export type AgentName = { role: AgentRole; part?: string };

/**
 * An agent is `queued` while it waits for an engine grant and `waiting` while it needs a person's answer.
 */
export type AgentState = "running" | "queued" | "waiting" | "done" | "failed" | "stopped";

export type AgentFailure = AgentName & {
	turn: string;
	at: number;
	reason: string;
	attempts: number;
};

export function failureCaption({ reason, attempts }: AgentFailure): string {
	switch (reason) {
		case "retry-budget-exhausted":
			return `Failed after ${attempts} attempts`;
		case "ambiguous-tool-effect":
			return "Stopped: a tool may have run without a recorded result";
		case "unsafe-continuation":
			return "Failed: the turn couldn't resume safely";
		case "no_model":
			return "Failed: no model to run on";
		default:
			return "Failed without an answer";
	}
}

/** One agent of a build, as the host recorded its start; the host keeps `state` and `caption` current. */
export type BuildAgent = AgentName & {
	chat: ChatId;
	/** The chat that asked the host to start this agent. Absent for the first implementer. */
	by?: ChatId;
	/** When the host started it, in ms. */
	started: number;
	state: AgentState;
	/** The caption Ace last wrote for the chat's work: what the agent says it is doing. Absent before the first. */
	caption?: string;
	failure?: AgentFailure;
	/** The last recorded lane head on the plan's branch and when the host recorded it, in ms. */
	landed?: { head: string; at: number };
	needs?: string[];
};

/** Where a build stands. The host writes it, and the build card says it plainly. */
export type BuildState =
	/** The start is recorded and the host is starting the first agent. */
	| { kind: "starting" }
	/** Its agents were started; each agent's own state says whether it works now. */
	| { kind: "started" }
	/** The plan was approved while build `to`'s agents were alive, so it went to them and started no one. */
	| { kind: "delivered"; to: string }
	/**
	 * No agent started. At approval, `shared` meant Agent access was on and `hosted` meant
	 * the channel had no host that could start plan agents.
	 */
	| { kind: "unavailable"; reason: "shared" | "hosted" }
	/**
	 * The owner let other people ask the channel's agents while it ran. Each agent finished its
	 * current step; turning the switch off clears the pause.
	 */
	| { kind: "paused"; reason: "shared" }
	/** `by`, a person, stopped all its agents at `at`, in ms. */
	| { kind: "stopped"; by: string; at: number }
	/** The host could not start its first agent; `detail` says why in a sentence for the person. */
	| { kind: "failed"; detail: string };

export function unavailableBuildReason(state: Extract<BuildState, { kind: "unavailable" }>): string {
	return state.reason === "shared" ? "Agent access was on when this plan was approved." : "This host cannot start plan agents.";
}

/**
 * The agents the host starts for one approved plan. Every approved plan has one: the host writes it
 * when the plan is approved and keeps it current, and its card sits right after the plan's card.
 */
export type Build = {
	/** `buildId(chat, plan.hash)`, so the same planning chat and plan version always name the same build. */
	id: string;
	/** The planning chat. */
	chat: ChatId;
	/** The approved plan's version; the build's card follows the plan's card at `call`. */
	plan: Pick<Plan, "id" | "hash" | "title" | "call">;
	/** The person who approved the plan, and when, in ms. */
	approved: { by: string; at: number };
	state: BuildState;
	/** Its agents, in the order the host started them. */
	agents: BuildAgent[];
	held?: { part: string; needs: string[] }[];
	/** The plan's branch: the first implementer's lane branch, set once its worktree exists. */
	branch?: string;
	/** The plan's newest Neuve review, from the review cards of its agents' chats. */
	review?: BuildReview;
	/** The host merged the plan's pull request at `at`, in ms, at the person's click. */
	merged?: { number: number; at: number };
};

export type BuildPathScope =
	| (AgentName & { chat: ChatId; needs: string[]; state: AgentState | "landed" })
	| { role: "implementer"; part: string; chat?: never; needs: string[]; state: "held" };

export function buildPathScopes(build: Build): BuildPathScope[] {
	const scopes = build.agents.map<BuildPathScope>(({ role, part, chat, needs, state, landed }) => ({
		role,
		...(part === undefined ? {} : { part }),
		chat,
		needs: needs ?? [],
		state: landed && (state === "running" || state === "done") ? "landed" : state,
	}));
	for (const { part, needs } of build.held ?? []) {
		scopes.push({ role: "implementer", part, needs, state: "held" });
	}
	return scopes;
}

/** A plan's newest Neuve review, as its card in agent chat `chat` last showed it. */
export type BuildReview = {
	chat: ChatId;
	review: string;
	phase: Extract<ReviewCard, { kind: "review" }>["phase"];
	/** The reviewed head commit. */
	head: string;
	/** Units needing a person, once the review has finished. */
	humanRequired?: number;
	/** The review's batch on the desk, once it has one. */
	desk?: string;
};

/** The one id of the build for version `hash` of a plan in planning chat `chat`. */
export function buildId(chat: ChatId, hash: string): string {
	return `${chat}:${hash}`;
}

/** A message the host records for delivery between a build's chats. */
export type AgentMessage = { build: string; from: ChatId; to: ChatId; at: number; text: string };
export type WorkMessage = AgentMessage & (
	| { kind?: never }
	| {
		kind: "agent-failure";
		failure: AgentFailure;
		deliveries: { to: ChatId; status: "pending" | "failed" | "sent" }[];
	}
);

/** The tool a build's agent or its planning chat uses to ask the host to start a reviewer or another implementer. */
export const AGENT_START_TOOL = "agent_start";

/**
 * What `AGENT_START_TOOL` takes. The host writes a reviewer's brief, so the tool takes none for a
 * reviewer; for an implementer it takes a brief from the asking chat and may name the path scopes
 * that must land first. It takes no model: an implementer starts on the model and effort the
 * planning chat had at approval, and a reviewer on the implementer's. The tool's schema is one flat
 * object, so the tool refuses at run time what this type rules out.
 */
export type AgentStartArgs =
	| { role: "implementer"; part: string; brief: string; needs?: string[] }
	| { role: "reviewer"; part?: string; brief?: never; needs?: never };

/** The tool by which a path-scope implementer lands its lane on the plan's branch. */
export const AGENT_LAND_TOOL = "agent_land";

/** The tool by which a build's agent or its planning chat sends free text to its agents. */
export const AGENT_MESSAGE_TOOL = "agent_message";
export const AGENT_MODEL_TOOL = "set_agent_model";
export const STORAGE_TOOL = "manage_storage";

/**
 * What `AGENT_MESSAGE_TOOL` takes: the recipient by its role and part within the sender's build
 * (or the planning chat's newest plan, following its recorded revision destination),
 * and the text. The tool refuses a name no agent of that build has.
 */
export type AgentMessageArgs = { to: AgentRole; part?: string; text: string };

export type PlanSummary = {
	branches: string[];
	humanRequired?: number;
	waiting?: boolean;
	resume?: true;
	drafts?: { chat: ChatId; id: string; title: string }[];
};

export type Chat = {
	id: ChatId;
	/** The chat whose agent created this one as a subagent. */
	parent?: ChatId;
	busy: boolean;
	/** The chat's stored mode; absent means `ace`. A change is announced by the `agent` event. */
	mode?: ChatMode;
	/** Set by the host on a chat it started for an approved plan: the build's `id`, and the agent's role and part in it. */
	build?: AgentName & { id: string };
	model?: ModelRef;
	/** How the current model was selected. A pending change has not run yet. */
	decision?: RouteDecision;
	effort?: Effort;
	pending?: PendingModel;
	lane?: string;
	/** The lane's worktree, present with `lane`. */
	cwd?: string;
	/** Older hosts may not report usage. */
	usage?: Usage;
	/**
	 * How full the model's context window is: the latest response's tokens, as its provider
	 * reported them. Absent before the first response.
	 */
	context?: { used: number; window: number };
};

/** A file the chat's work changed, relative to `Changes.cwd`. */
export type Change = {
	file: string;
	from?: string;
	binary: boolean;
	adds: number;
	dels: number;
	/** The worktree file's version, independent of its diff's line counts. */
	version: string;
	/**
	 * Committed on the checkout's branch since its base, or only on disk. A file can be listed
	 * once committed and again uncommitted. Older hosts omit it and list each file once against
	 * the base.
	 */
	state?: "committed" | "uncommitted" | "untracked";
};

/**
 * What a chat's work changed: its lane's commits since it forked from the lane's base, as a pull
 * request into that base would show them, then uncommitted and untracked files. A chat without a
 * lane has no committed changes.
 */
export type Changes = {
	lane?: string;
	/** The checked-out branch; absent when HEAD is detached. */
	branch?: string;
	cwd: string;
	base: string;
	head: string;
	/** What the lane's base names: a full ref such as `refs/remotes/origin/main`, or a commit. */
	against?: string;
	/**
	 * Commits on the lane's base, as last fetched, that the lane doesn't have yet; absent when
	 * none or without a lane.
	 */
	behind?: number;
	/**
	 * Commits its remote doesn't have: those past its upstream, or since its base for a lane not
	 * yet pushed. Absent when none or without a remote.
	 */
	ahead?: number;
	files: Change[];
	/** Untracked directories too large to list file by file. */
	dirs?: { dir: string; files: number }[];
};

/** GitHub views are read through the host; they are not durable channel state. */
export type GithubKind = "issues" | "prs";
export type GithubFilter = "open" | "closed" | "all";
export type GithubItem = {
	kind: GithubKind;
	number: number;
	title: string;
	url: string;
	state: "open" | "closed" | "merged" | "draft";
	author: string;
	created: string;
	updated: string;
	labels: { name: string; color: string }[];
	/** A pull request's head branch, which names the channel whose lane pushed it. */
	head?: string;
	/** A listed pull request comes from another repository. */
	fork?: boolean;
};
export type GithubList = { items: GithubItem[]; more: boolean };
export type GithubCheck = {
	name: string;
	url?: string;
	state: "pending" | "passed" | "failed" | "skipped";
};
/** The newest pull request from a branch, with its latest check results. */
export type GithubPull = GithubItem & {
	checks: GithubCheck[];
	/** The head commit GitHub has; older hosts omit it. */
	sha?: string;
	/** What reviewers decided, when the base branch requires a review or someone gave one. */
	review?: "approved" | "changes" | "required";
	/**
	 * Whether GitHub would merge it now: `ready` when it would, `blocked` by checks or required
	 * reviews, `conflicts` with its base, `unknown` while GitHub works it out.
	 */
	merge?: "ready" | "blocked" | "conflicts" | "unknown";
};
export type GithubComment = {
	id: string;
	url: string;
	author: string;
	body: string;
	created: string;
	review?: "approved" | "changes_requested" | "commented" | "dismissed";
};
export type GithubDetail = GithubItem & {
	body: string;
	comments: GithubComment[];
	pull?: {
		base: string;
		head: string;
		adds: number;
		dels: number;
		files: number;
		review: string;
	};
};
export type GithubFile = {
	file: string;
	from?: string;
	adds: number;
	dels: number;
	signature: string;
	patch?: string;
	error?: string;
};

/** An image as base64. Clients downscale before sending; see `checkAttachments` in room.ts. */
export type Image = { mimeType: string; data: string };

/** Images per message; composers refuse more before the channel would. */
export const MAX_IMAGES = 4;

/** A text file attached to a message; models read its contents beside the message's text. */
export type TextFile = { name: string; text: string };

/** A message admitted by pi but not yet placed in the chat's transcript. */
export type QueuedMessage = {
	submission: number;
	author: string;
	text: string;
	images?: Image[];
	files?: TextFile[];
	invoked: boolean;
	system?: ReviewNotice | BuildNotice | PlanNotice;
};

export type Answer = { choices: number[] } | { custom: string };

/** `from` is the author who reacted. */
export type Reaction = { from: string; emoji: string };

/** Each message's reactions by entry, in the order people added them. */
export type Reactions = Record<EntryId, Reaction[]>;

export type ReplayFlags = {
	/** Include caption and recap events. */
	captions?: boolean;
	/** Include deleted events and, when watching live, edits and reactions. */
	actions?: boolean;
	/** Include stopped events. */
	stops?: boolean;
};

export type HistoryPage = { events: Event[]; before?: number };

export type Request =
	| { op: "info"; includeAutomatic?: false }
	| { op: "models" }
	/** Post to the chat without invoking its agent. */
	| {
		op: "say";
		chat?: ChatId;
		author: string;
		text: string;
		images?: Image[];
		files?: TextFile[];
		/**
		 * The agents of an inner development loop this message mentions, by chat, as the person chose
		 * them in the composer. The text is never read for them.
		 */
		agents?: ChatId[];
		requestId?: string;
	}
	/** Post to the chat and invoke its agent; a busy chat takes the message as steering. */
	| {
		op: "ask";
		chat?: ChatId;
		author: string;
		text: string;
		/** Ask in this canvas's chat. Text is the person's question when part is present and the canvas's Start text otherwise. */
		canvas?: { id: string; part?: string };
		images?: Image[];
		files?: TextFile[];
		model?: ModelRef;
		/** Without `model`, replace the chat's model with the channel's choice, as for a new chat. */
		automatic?: boolean;
		effort?: Effort;
		/**
		 * The mode the person sent this in, stored as the chat's. Absent leaves the chat's mode as it
		 * is; one equal to it changes nothing. Changing a busy chat's mode, or a mode on a message an
		 * agent authored, is refused as any `ask` is. Part of the digest that recognises a retried
		 * `requestId`, so a retry cannot carry another mode.
		 */
		mode?: ChatMode;
		/** The agents it mentions, as on `say`. */
		agents?: ChatId[];
		requestId?: string;
		/** Whether the person's client can show approval cards, stored on the chat. Omit to keep the stored value. */
		attended?: boolean;
	}
	/**
	 * Set the model and effort the chat's next run uses, as `ask` would, without posting. Answers
	 * with the chat's resulting model and effort.
	 */
	| {
		op: "select";
		chat?: ChatId;
		author: string;
		model?: ModelRef;
		/** Without `model`, replace the chat's model with the channel's choice, as for a new chat. */
		automatic?: boolean;
		effort?: Effort;
	}
	| { op: "chat"; author: string; model?: ModelRef }
	/** Answer a pending question card: each question's chosen option indices or written answer. */
	| { op: "answer"; chat?: ChatId; call: string; author: string; answers: Answer[] }
	/** Answer every item of `call`, or of the chat's newest open question, with one written answer. */
	| { op: "answer"; chat?: ChatId; call?: string; author: string; text: string }
	/** Decline a pending question card; the agent hears that no answer was given. */
	| { op: "skip"; chat?: ChatId; call: string; author: string }
	/** The current text of one of the chat's plans, with the hash of exactly those bytes. */
	| { op: "plan"; chat?: ChatId; plan: string }
	/**
	 * Approve the version `hash` of plan `plan`, as the person read it. Answers with the approved
	 * `Plan`. Refused for an agent author, a hash the file's bytes no longer have, an unknown plan,
	 * and a replaced one. Repeating approval keeps the original approval and can start the
	 * same plan when Agent access is off or retry a failed start.
	 */
	| { op: "plan-approve"; chat?: ChatId; author: string; plan: string; hash: string }
	// Every plan-comment request refuses an agent author; agents answer with PLAN_COMMENT_TOOL.
	/**
	 * Keep a comment on lines of version `hash` of plan `plan`, as the person read it. `lines` are
	 * consecutive, 1-based, with their exact text in that version, and `quote` is inside them; the
	 * host checks both against the file's bytes and sets the section itself. Answers with the
	 * `PlanComment`. Refused for an unknown or replaced plan, a hash the plan no longer has, lines or
	 * a quote that do not match, and empty text.
	 */
	| {
		op: "plan-comment";
		chat?: ChatId;
		author: string;
		plan: string;
		hash: string;
		lines: FileLine[];
		quote: string;
		text: string;
	}
	/** Keep a reply under comment `comment`. Answers with the `PlanComment`. Refused for empty text. */
	| { op: "plan-comment-reply"; chat?: ChatId; author: string; comment: string; text: string }
	/**
	 * Replace the text of the author's own kept comment, or of its kept reply `reply`. Answers with
	 * the `PlanComment`. Refused once sent, for another person's, and for empty text.
	 */
	| { op: "plan-comment-edit"; chat?: ChatId; author: string; comment: string; reply?: string; text: string }
	/**
	 * Remove the author's own kept comment with its kept replies, or only its kept reply `reply`.
	 * Refused once sent and for another person's.
	 */
	| { op: "plan-comment-remove"; chat?: ChatId; author: string; comment: string; reply?: string }
	/**
	 * Send every comment and reply the author keeps on plan `plan`, together, as one message of the
	 * author's to the chat the plan belongs to, invoking its agent in plan mode as `ask` with mode
	 * `plan` would, and refused as that `ask` would be. The host writes the message: for each comment
	 * its id, section and lines, the quoted plan text marked as quotation, and the words; for each
	 * reply the comment it answers and the words. Mentions in it are never published. A reply goes
	 * only with its comment or once that comment has reached the chat; the others stay kept. Answers
	 * with `PlanCommentsSent`. Refused when nothing can be carried, saying why, and for a replaced
	 * plan. A retried `requestId` answers as the first send.
	 */
	| { op: "plan-comments-send"; chat?: ChatId; author: string; plan: string; requestId?: string }
	/**
	 * Send `ops`, `undoes` to take back a change, or `settles` to keep or put back a suggestion.
	 * Settling uses the stored suggestion's text and resolves with `{ recorded: boolean }`, like an edit.
	 */
	| ({ op: "panel-change"; author: string; panel: string; change: string; text: string; settles?: { suggestion: string; keep: boolean } } & RequestedChange)
	/** Share this window's pointer without storing it. A missing `part` means the pointer left. */
	| { op: "panel-pointer"; author: string; window: string; panel: string; part?: string }
	/** Add, or `remove`, the author's reaction to a human message or agent reply. */
	| { op: "react"; chat?: ChatId; author: string; entry: EntryId; emoji: string; remove?: boolean }
	/** Replace the author's own human message with a tombstone, for people and later model context. */
	| { op: "delete"; chat?: ChatId; author: string; entry: EntryId }
	/** Replace the text of the author's own human message, for people and later model context. */
	| { op: "edit"; chat?: ChatId; author: string; entry: EntryId; text: string }
	/** Stop and kill are admitted like `ask`. Older clients omit `author`; gateways stamp it anyway. */
	| { op: "stop"; chat?: ChatId; author: string }
	| { op: "kill"; author: string }
	/**
	 * Stop every agent of build `build` as `stop` stops one chat, their subagents too, and mark the
	 * build stopped by the author. Refused for an agent author and an unknown build; stopping a
	 * stopped build changes nothing.
	 */
	| { op: "build-stop"; author: string; build: string }
	| { op: "build-merge"; author: string; build: string; number: number; head: string }
	| { op: "share"; author: string; shared: boolean; previous?: ChannelAccess }
	| { op: "desktop"; author: string; enabled: boolean }
	| { op: "permissions"; author: string; permissions: ChannelPermissions; previous: ChannelAccess }
	| { op: "rename"; author: string; name: string }
	/** Tell the chat's other watchers that the author is writing. Nothing is stored. */
	| { op: "typing"; chat?: ChatId; author: string }
	/** Resolve once the answer to a submission is placed: "done", or "unanswered" when stopped or killed. */
	| { op: "wait"; submission: number }
	| { op: "changes"; chat?: ChatId }
	/** Fetch the lane's remote base so `Changes.behind` counts what landed since; no-op otherwise. */
	| { op: "fetch"; chat?: ChatId }
	/** One listed file's unified diff; without `state`, its worktree against the base. */
	| { op: "patch"; chat?: ChatId; file: string; state?: Change["state"]; whole?: true }
	/** Answer one open approval request by its runtime `requestId`. The host stamps the verified author. */
	| { op: "approval-answer"; chat?: ChatId; author: string; requestId: string; decision: ApprovalDecision }
	| { op: "tool-image"; chat: ChatId; call: string; index: number }
	| { op: "chat-file"; chat: ChatId; path: string }
	/** Read a page excluding before or including through. */
	| ({ op: "history"; chat?: ChatId; turns: number } & ReplayFlags & ({ before: EntryId; through?: never } | { through: EntryId; before?: never }))
	/** Replay the chat's transcript, then stream its events until the connection closes. */
	| ({
		op: "watch";
		/**
		 * A separate watch for every chat’s permission requests, without transcript replay.
		 * `live` means every request stored when the watch opened has been sent.
		 * A request made during the first read may arrive just after `live` as an update.
		 */
		channelApprovals?: true;
		chat?: ChatId;
		/** Replay only the newest this many turns. */
		turns?: number;
		/** Replay strictly after this entry in the chat. Mutually exclusive with turns. */
		after?: EntryId;
		/** Include approval-requests events; older clients do not understand them. */
		approvals?: boolean;
		/** Include queue events; older clients do not understand them. */
		queue?: boolean;
		/** Include progress events; older clients do not understand them. */
		progress?: boolean;
		/** Include typing events; older clients do not understand them. */
		typing?: boolean;
		/** Include model and effort updates for every chat in the channel, and mode updates for this chat. */
		agent?: boolean;
		/** Include plans events; older clients do not understand them. */
		plans?: boolean;
		/** Include plan-comments events; older clients do not understand them. */
		planComments?: boolean;
		/** Include builds events; older clients do not understand them. */
		builds?: boolean;
		/** Include canvases and pointers; older clients do not understand them. */
		panels?: boolean;
	} & ReplayFlags);

export type ReviewNewCommits = { review: string; branch: string; reviewedHead: string; head: string; label: string };

export type Event =
	/** The chat's review cards, and in any other chat the main chat's, which hold the channel's live reviews. */
	| { kind: "review-cards"; chat: ChatId; cards: Record<string, ReviewCard>; main?: Record<string, ReviewCard> }
	/** The chat's complete plans, oldest first, sent on attachment and on every change. */
	| { kind: "plans"; chat: ChatId; plans: Plan[] }
	/** The comments on all the chat's plans, oldest first, sent on attachment and on every change. */
	| { kind: "plan-comments"; chat: ChatId; comments: PlanComment[] }
	/**
	 * The channel's builds, oldest approval first, and failed runs in `messages`, oldest first.
	 * Sent on attachment and on every change, whichever chat is watched.
	 */
	| { kind: "builds"; chat: ChatId; builds: Build[]; messages: WorkMessage[]; agentThread?: ChatId }
	/** Each canvas in the channel once when the watch opens, then each changed canvas in full. */
	| { kind: "panel"; chat: ChatId; panel: Panel }
	/** A window's pointer, never stored. A missing `part` means the pointer left. */
	| { kind: "panel-pointer"; chat: ChatId; author: string; window: string; panel: string; part?: string }
	| ({ kind: "neuve:review:new-commits"; chat: ChatId; entry: EntryId; at: number } & ReviewNewCommits)
	| { kind: "neuve:review:requested"; chat: ChatId; entry: EntryId; at: number; review: string }
	/**
	 * The complete current message queue, sent on attachment and every committed change.
	 * `withdrawn` lists the invoked messages this change removed without running them, as Stop
	 * does; pi keeps no copy, so they are sent once, live, for their authors to get back.
	 */
	| { kind: "queue"; chat: ChatId; messages: QueuedMessage[]; withdrawn?: QueuedMessage[] }
	/**
	 * A human message; `invoked` when it asked the chat's agent to run. A message its author deleted
	 * replays `deleted`, without its text or images. An edited one replays its latest text, and
	 * `edited` is when it was last edited.
	 */
	| {
		kind: "message";
		chat: ChatId;
		entry: EntryId;
		/** The input entry that started this turn, shared by its replies and tools. Only present when invoked. */
		turn?: EntryId;
		at: number;
		author: string;
		/** The hosted display name saved when the author sent this message. */
		label?: string;
		/** The recipient's author value in the agent thread. */
		to?: string;
		text: string;
		images?: Image[];
		files?: TextFile[];
		invoked: boolean;
		system?: ReviewNotice | BuildNotice | PlanNotice;
		/** The channel fills this with the chats of the agents the message was delivered to. */
		agents?: ChatId[];
		deleted?: boolean;
		edited?: number;
	}
	/** The message `entry` was deleted by its author since it was sent. */
	| { kind: "deleted"; chat: ChatId; entry: EntryId }
	/** The message `entry` was edited by its author at `at`, and now reads `text`. */
	| { kind: "edited"; chat: ChatId; entry: EntryId; text: string; at: number }
	/** The chat's complete reactions, sent on attachment when there are any and on every change. */
	| { kind: "reactions"; chat: ChatId; reactions: Reactions }
	/** `error` when the provider failed the response; `stopped` when someone stopped it. */
	| {
		kind: "reply";
		chat: ChatId;
		entry: EntryId;
		turn?: EntryId;
		at: number;
		model: string;
		text: string;
		error?: string;
		stopped?: boolean;
		/** The mode the run that wrote this reply ran in; absent from older hosts. */
		mode?: ChatMode;
	}
	/** Streamed text of the reply being generated; the next `reply` replaces it. */
	| { kind: "delta"; chat: ChatId; text: string }
	| {
		kind: "tool";
		chat: ChatId;
		turn?: EntryId;
		at: number;
		model: string;
		call: string;
		name: string;
		args: unknown;
		/** The reply ended while the agent was still writing this call, so it never ran. */
		unrun?: true;
	}
	/**
	 * The bounded tail of a running tool call's output, sent on attachment and as it grows, at most
	 * every half second. Each replaces the call's previous one; its `result` supersedes them all.
	 * `truncated` when earlier output is not shown. Not stored: only pi's live state backs it.
	 */
	| { kind: "progress"; chat: ChatId; call: string; text: string; truncated?: boolean }
	/**
	 * `interrupted` when the channel restarted while the tool ran, so it may have partially run.
	 * `handoff` when another channel's agent's message stopped the shell command or kept it from
	 * starting.
	 */
	| {
		kind: "result";
		chat: ChatId;
		/** When the result was stored. For a call a restart cut off, that is when recovery stored it, not when the call ended. Absent from an older build, and gives no duration: no start is stored. */
		at?: number;
		call: string;
		error: boolean;
		text: string;
		/** Image order supplies the zero-based index for `tool-image`. */
		images?: Pick<Image, "mimeType">[];
		stopped?: boolean;
		interrupted?: boolean;
		handoff?: boolean;
		/** Present only when the channel knows the call never began. Absent when the record cannot tell:
		 * a stopped call, a command stopped while starting, a runtime's record of its own work, a skipped
		 * command stored by an older version, or a call allowed while its plan was paused, which never
		 * starts but is stored like a failure. */
		unrun?: true;
	}
	/**
	 * A fast model's one-line description of a group of consecutive tool calls, sent on attachment
	 * and whenever a group is captioned again. Clients show it for whichever group holds `calls`.
	 */
	| { kind: "caption"; chat: ChatId; calls: string[]; text: string }
	/**
	 * A stronger model's summary of all the work after a human message, sent on attachment and
	 * once the work ends. Clients show it for whichever agent turn holds `calls`.
	 */
	| { kind: "recap"; chat: ChatId; calls: string[]; text: string }
	| { kind: "run"; chat: ChatId; state: "start" | "end" }
	/** `author` stopped the run, whose aborted reply came before this. */
	| { kind: "stopped"; chat: ChatId; at: number; author: string }
	/** Model and effort for `chat`. An absent `pending` clears a previous pending change. */
	| {
		kind: "agent";
		chat: ChatId;
		model: ModelRef;
		effort: Effort;
		pending?: PendingModel;
		/** The chat's stored mode, sent when it changes. */
		mode?: ChatMode;
	}
	/**
	 * Channel-wide metadata, sent initially and whenever its name, summary, or settings change.
	 * `revision` covers only the name and summary. Older hosts omit `shared` and `desktop`;
	 * missing settings do not establish support for changing them. On watches with captions,
	 * `usageChanged` asks clients to refresh the channel totals when work settles after a run.
	 */
	| ({ kind: "metadata"; chat: ChatId; shared?: boolean; desktop?: boolean; permissions?: ChannelPermissions; isolated?: boolean; usageChanged?: true } & Metadata)
	/** The replayed transcript has been sent; later events are live. */
	| {
		kind: "live";
		chat: ChatId;
		/** Entries before the replayed window exist. */
		older?: true;
		/** First entry of the replayed window, when older entries exist. */
		before?: number;
	}
	/**
	 * The chat's complete list of open, answered, and closed approval requests, oldest opening
	 * first. Only the separate channelApprovals watch includes history. A chat watch
	 * opts in to the requests alone with approvals.
	 */
	| { kind: "approval-requests"; chat: ChatId; requests: ApprovalRequest[]; history?: ApprovalHistory }
	/** Durable retry projection, sent initially and on every transition. */
	| { kind: "turn-retry-status"; chat: ChatId; status?: TurnRetryStatus }
	/** `author` is writing in the chat; live only, and stale once a few seconds pass without another. */
	| { kind: "typing"; chat: ChatId; author: string };

export const CHANNEL_REFUSAL_REASONS = ["person_required", "agent_access_off", "entry_not_found", "owner_required", "routing_hold"] as const;
type ChannelRefusalReason = typeof CHANNEL_REFUSAL_REASONS[number];

export class ChannelRefusal extends Error {
	constructor(readonly reason: ChannelRefusalReason, message: string) {
		super(message);
	}
}

export type ErrorFrame = { id: number; ok: false; error: string; reason?: ChannelRefusalReason };

export type Frame =
	| { id: number; ok: true; value: unknown }
	| ErrorFrame
	| { id: number; event: Event };

/** `trace` ties a request's log lines together across the processes that relay it. */
export type Envelope = { id: number; trace?: string } & Request;

/** A message one channel's agent sends to another channel. */
export type Delivery = {
	channel: string;
	chat?: ChatId;
	author: string;
	text: string;
	invoke: boolean;
	requestId: string;
};
