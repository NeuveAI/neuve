import { TurnRetryStatusSchema } from "@neuve/records-schema/turn-recovery";
import { compatibilityNotice, safeRead, sayOnce } from "@neuve/records-schema/compatible-read";
import { ApprovalAsked, WorkKind } from "@neuve/runtime/approval";
import { z } from "zod";

import { RefusalReasonSchema, ReviewRangeSchema, ReviewStateSchema, ReviewStatusSchema } from "./review-protocol";
import type { ReviewCard } from "./review-cards";

import { EffortSchema } from "./effort";
import { ApprovalAnswerSchema, ChannelPermissionsSchema, ChatModeSchema, ModelRefSchema } from "./parse";
import { CHANNEL_REFUSAL_REASONS, ChannelRefusal, PERSON_LABEL, type AgentFailure, type ApprovalRequest, type Build, type ErrorFrame, type Event, type Frame, type Panel, type Plan, type PlanComment, type WorkMessage } from "./protocol";

export { ApprovalAsked as ApprovalAskedSchema };

const id = z.int().nonnegative();
const text = z.string();
const images = z.array(z.object({ mimeType: text, data: text })).optional();
const files = z.array(z.object({ name: text, text })).optional();
const system = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("neuve:review:terminal"), review: text }),
	z.object({ kind: z.literal("neuve:build:brief"), build: text }),
	z.object({ kind: z.literal("neuve:plan:entered") }),
]).optional();
const queued = z.object({
	submission: id,
	author: text,
	text,
	images,
	files,
	invoked: z.boolean(),
	system,
});
const base = { chat: id };
const message = { ...base, entry: id, at: z.number(), text };

const label = text.regex(PERSON_LABEL).optional();
const closed = { kind: z.literal("closed"), at: z.number().optional() };
const approvalRequest = {
	requestId: ApprovalAnswerSchema.shape.requestId,
	callId: z.string().min(1),
	input: z.json(),
	asked: ApprovalAsked,
	openedAt: z.number(),
	unreadable: z.literal(true).optional(),
	state: z.discriminatedUnion("kind", [
		z.strictObject({ kind: z.literal("open") }),
		z.strictObject({
			kind: z.literal("answered"),
			by: text,
			label,
			at: z.number(),
			decision: ApprovalAnswerSchema.shape.decision,
		}),
		z.discriminatedUnion("reason", [
			z.strictObject({ ...closed, reason: z.enum(["turn-ended", "runtime-resolved", "restarted"]) }),
			z.strictObject({ ...closed, reason: z.literal("stopped"), by: text.optional(), label }),
			z.strictObject({ ...closed, reason: z.literal("message"), by: text, label }),
		]),
	]),
};

export const ApprovalRequestSchema = z.union([
	z.strictObject({ ...approvalRequest, toolName: z.string().min(1) }),
	z.strictObject({ ...approvalRequest, work: WorkKind }),
]) satisfies z.ZodType<ApprovalRequest>;

/** The parts of an unreadable request that still say which request it is, each read on its own. */
const UnreadableRequestSchema = z.object({
	requestId: approvalRequest.requestId.optional().catch(undefined),
	callId: approvalRequest.callId.catch("unknown"),
	input: approvalRequest.input.catch(null),
	openedAt: approvalRequest.openedAt.catch(0),
	toolName: z.string().min(1).optional().catch(undefined),
	work: WorkKind.catch("tool"),
	state: z.unknown().optional().transform((value) => {
		const read = safeRead(approvalRequest.state, value, { source: "permission request", notice: false });
		if (read.success) return read.data;
		const settled = z.object({ kind: z.enum(["answered", "closed"]) }).safeParse(value).success;
		return settled ? { kind: "closed" as const, reason: "runtime-resolved" as const } : { kind: "open" as const };
	}),
});

/**
 * Reads one permission request another build sent. Fields added to an answered or closed state are
 * dropped. Any other part this build can't read makes the request `unreadable`: it keeps its raw
 * input and describes nothing, so nobody is shown part of what Allow would grant.
 */
function readApprovalRequest(value: unknown, index: number): ApprovalRequest {
	const read = safeRead(ApprovalRequestSchema, value, { source: "permission request", notice: false });
	const dropped = read.success ? read.droppedKeys.map((key) => `event.requests.[].${key}`) : [];
	if (dropped.length) sayOnce(`permission request ${dropped}`, compatibilityNotice(dropped), console.warn);
	if (read.success && (!dropped.length || (read.data.state.kind !== "open" && read.droppedPaths.every(([field]) => field === "state")))) {
		return read.data;
	}
	const { requestId = `unreadable-${index}`, toolName, work, ...rest } =
		UnreadableRequestSchema.parse({ ...(value as object) });
	return { requestId, ...rest, asked: { kind: "unrecognised" }, unreadable: true, ...(toolName ? { toolName } : { work }) };
}

/** A frame's JSON with its permission requests already read one by one, so a bad one never fails the frame. */
export function frameJson(text: string): unknown {
	const frame = JSON.parse(text);
	const event = frame?.event;
	if (event?.kind === "approval-requests" && Array.isArray(event.requests)) event.requests = event.requests.map(readApprovalRequest);
	return frame;
}

const ReviewCardSchema = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("refused"), reason: RefusalReasonSchema, title: text, detail: text, fix: text }),
	z.object({ kind: z.literal("review"), review: text, chat: id.optional(), source: z.enum(["branch", "pull_request", "lane"]), label: text,
		range: ReviewRangeSchema, recovered: z.boolean(), notify: z.boolean(),
		phase: z.enum(["queued", "running", "finished", "stopped", "connection_lost"]),
		stage: ReviewStatusSchema.shape.stage.unwrap().nullable(), stages: z.array(text),
		finished: z.object({ units: id, byReviewLane: z.object({ humanRequired: id, humanSuggested: id, agentic: id, static: id }),
			needJudgment: id, complete: z.boolean(), gaps: id, undecoded: id }).nullable(),
		stopped: z.object({ reason: text }).nullable(), newCommits: z.object({ head: text }).nullable(),
		links: z.object({ batch: text, desk: text }).nullable(), updatedAt: z.number(),
	}),
]) satisfies z.ZodType<ReviewCard>;

const panelLine = { id: text, by: text, at: z.number(), text };
const panelOp = z.object({ path: z.array(text), now: z.json().optional() });
const PanelSchema = z.object({
	id: text, title: text, chat: id, call: text, made: z.object({ by: text, at: z.number() }),
	source: text, state: z.record(text, z.json()),
	changes: z.array(z.object({
		...panelLine, undoes: text.optional(), keptBy: text.optional(),
		ops: z.array(panelOp.extend({ was: z.json().optional() })),
	})),
	suggestion: z.object({
		...panelLine,
		ops: z.array(panelOp.extend({ if: z.object({ value: z.json().optional() }).optional() })),
	}).optional(),
}) satisfies z.ZodType<Panel>;

const PlanSchema = z.object({
	id: text,
	hash: text,
	call: text,
	title: text,
	state: z.enum(["draft", "approved", "replaced"]),
	written: z.number(),
	approved: z.object({ by: text, at: z.number() }).optional(),
}) satisfies z.ZodType<Plan>;

const fileLine = z.object({ line: id, text });
const send = z.object({ at: z.number(), submission: id, entry: id.optional() });
const PlanCommentSchema = z.object({
	id: text,
	plan: text,
	author: text,
	at: z.number(),
	text,
	sent: send.optional(),
	anchor: z.object({ hash: text, lines: z.array(fileLine), quote: text, section: text }),
	placement: z.discriminatedUnion("kind", [
		z.object({ kind: z.literal("stays"), hash: text, lines: z.array(fileLine) }),
		z.object({ kind: z.literal("changed"), hash: text, removed: z.array(fileLine), added: z.array(fileLine) }),
		z.object({ kind: z.literal("ambiguous"), hash: text, section: text }),
	]),
	state: z.enum(["queued", "sent", "picked-up", "working", "replied", "failed"]).optional(),
	failure: text.optional(),
	replies: z.array(z.discriminatedUnion("kind", [
		z.object({ kind: z.literal("person"), id: text, author: text, at: z.number(), text, sent: send.optional() }),
		z.object({ kind: z.literal("agent"), id: text, model: text, at: z.number(), text }),
	])),
}) satisfies z.ZodType<PlanComment>;

const AgentFailureSchema = z.object({
	role: z.enum(["implementer", "reviewer"]),
	part: text.optional(),
	turn: text,
	at: z.number(),
	reason: text,
	attempts: z.int().positive(),
}) satisfies z.ZodType<AgentFailure>;

const BuildSchema = z.object({
	id: text,
	chat: id,
	plan: z.object({ id: text, hash: text, title: text, call: text }),
	approved: z.object({ by: text, at: z.number() }),
	state: z.discriminatedUnion("kind", [
		z.object({ kind: z.literal("starting") }),
		z.object({ kind: z.literal("started") }),
		z.object({ kind: z.literal("delivered"), to: text }),
		z.object({ kind: z.literal("unavailable"), reason: z.enum(["shared", "hosted"]) }),
		z.object({ kind: z.literal("paused"), reason: z.literal("shared") }),
		z.object({ kind: z.literal("stopped"), by: text, at: z.number() }),
		z.object({ kind: z.literal("failed"), detail: text }),
	]),
	agents: z.array(z.object({
		role: z.enum(["implementer", "reviewer"]),
		part: text.optional(),
		chat: id,
		by: id.optional(),
		started: z.number(),
		state: z.enum(["running", "queued", "waiting", "done", "failed", "stopped"]),
		caption: text.optional(),
		failure: AgentFailureSchema.optional(),
		landed: z.object({ head: text, at: z.number() }).optional(),
		needs: z.array(text).optional(),
	})),
	held: z.array(z.object({ part: text, needs: z.array(text) })).optional(),
	branch: text.optional(),
	review: z.object({
		chat: id, review: text, phase: z.union([ReviewStateSchema, z.literal("connection_lost")]),
		head: text, humanRequired: z.int().nonnegative().optional(), desk: text.optional(),
	}).optional(),
	merged: z.object({ number: z.int().positive(), at: z.number() }).optional(),
}) satisfies z.ZodType<Build>;

const workMessage = z.object({ build: text, from: id, to: id, at: z.number(), text });
const WorkMessageSchema = z.union([
	workMessage.extend({
		kind: z.literal("agent-failure"),
		failure: AgentFailureSchema,
		deliveries: z.array(z.object({ to: id, status: z.enum(["pending", "failed", "sent"]) })),
	}),
	workMessage.extend({ kind: z.never().optional() }),
]) satisfies z.ZodType<WorkMessage>;

export const EventSchema = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("review-cards"), ...base, cards: z.record(text, ReviewCardSchema), main: z.record(text, ReviewCardSchema).optional() }),
	z.object({ kind: z.literal("plans"), ...base, plans: z.array(PlanSchema) }),
	z.object({ kind: z.literal("plan-comments"), ...base, comments: z.array(PlanCommentSchema) }),
	z.object({ kind: z.literal("panel"), ...base, panel: PanelSchema }),
	z.object({ kind: z.literal("panel-pointer"), ...base, author: text, window: text, panel: text, part: text.optional() }),
	z.object({ kind: z.literal("builds"), ...base, builds: z.array(BuildSchema), messages: z.array(WorkMessageSchema), agentThread: id.optional() }),
	z.object({ kind: z.literal("neuve:review:new-commits"), ...base, entry: id, at: z.number(), review: text, branch: text, reviewedHead: text, head: text, label: text }),
	z.object({ kind: z.literal("neuve:review:requested"), ...base, entry: id, at: z.number(), review: text }),
	z.object({
		kind: z.literal("queue"),
		...base,
		messages: z.array(queued),
		withdrawn: z.array(queued).optional(),
	}),
	z.object({
		kind: z.literal("message"),
		...message,
		turn: id.optional(),
		author: text,
		label,
		images,
		files,
		invoked: z.boolean(),
		system,
		agents: z.array(id).optional(),
		to: text.optional(),
		deleted: z.boolean().optional(),
		edited: z.number().optional(),
	}),
	z.object({ kind: z.literal("deleted"), ...base, entry: id }),
	z.object({ kind: z.literal("edited"), ...message }),
	z.object({
		kind: z.literal("reactions"),
		...base,
		reactions: z.record(z.string(), z.array(z.object({ from: text, emoji: text }))),
	}),
	z.object({
		kind: z.literal("reply"),
		...message,
		turn: id.optional(),
		model: text,
		mode: ChatModeSchema.optional(),
		error: text.optional(),
		stopped: z.boolean().optional(),
	}),
	z.object({ kind: z.literal("delta"), ...base, text }),
	z.object({
		kind: z.literal("tool"),
		...base,
		turn: id.optional(),
		at: z.number(),
		model: text,
		call: text,
		name: text,
		args: z.unknown(),
		unrun: z.literal(true).optional(),
	}),
	z.object({
		kind: z.literal("progress"),
		...base,
		call: text,
		text,
		truncated: z.boolean().optional(),
	}),
	z.object({
		kind: z.literal("result"),
		...base,
		at: z.number().optional(),
		call: text,
		text,
		error: z.boolean(),
		images: z.array(z.object({ mimeType: text })).optional(),
		stopped: z.boolean().optional(),
		interrupted: z.boolean().optional(),
		handoff: z.boolean().optional(),
		unrun: z.literal(true).optional(),
	}),
	z.object({ kind: z.literal("caption"), ...base, calls: z.array(text), text }),
	z.object({ kind: z.literal("recap"), ...base, calls: z.array(text), text }),
	z.object({ kind: z.literal("run"), ...base, state: z.enum(["start", "end"]) }),
	z.object({ kind: z.literal("stopped"), ...base, at: z.number(), author: text }),
	z.object({
		kind: z.literal("agent"),
		...base,
		model: ModelRefSchema,
		effort: EffortSchema,
		pending: z.strictObject({ model: ModelRefSchema.optional(), effort: EffortSchema.optional() }).optional(),
		mode: ChatModeSchema.optional(),
	}),
	z.object({
		kind: z.literal("metadata"),
		...base,
		shared: z.boolean().optional(),
		desktop: z.boolean().optional(),
		permissions: ChannelPermissionsSchema.optional(),
		isolated: z.boolean().optional(),
		usageChanged: z.literal(true).optional(),
		name: text,
		summary: text,
		revision: id,
	}),
	z.object({ kind: z.literal("live"), ...base, older: z.literal(true).optional(), before: id.optional() }),
	z.object({ kind: z.literal("typing"), ...base, author: text }),
	z.object({
		kind: z.literal("approval-requests"), ...base, requests: z.array(ApprovalRequestSchema),
		history: z.object({
			messages: z.array(z.object({
				entry: id, at: z.number(), author: text, label, text, system,
				deleted: z.boolean().optional(), edited: z.number().optional(),
			})),
			origins: z.record(text, z.object({
				message: id.optional(),
				step: z.object({ entry: id, call: text, result: id.optional(), failed: z.literal(true).optional() }).optional(),
			})),
		}).optional(),
	}),
	z.object({ kind: z.literal("turn-retry-status"), ...base, status: TurnRetryStatusSchema.optional() }),
]) satisfies z.ZodType<Event>;

export const FrameSchema = z.union([
	z.object({ id, ok: z.literal(true), value: z.unknown() }),
	z.object({ id, ok: z.literal(false), error: text, reason: z.enum(CHANNEL_REFUSAL_REASONS).optional() }),
	z.object({ id, event: EventSchema }),
]) satisfies z.ZodType<Frame>;

// Schema inputs must accept every value the native wire contract can publish.
true satisfies [Event] extends [z.output<typeof EventSchema>] ? true : never;
true satisfies [Frame] extends [z.output<typeof FrameSchema>] ? true : never;

export function parseFrame(text: string): Frame { return FrameSchema.parse(frameJson(text)); }


export function errorFrame(id: number, error: unknown): ErrorFrame {
	return {
		id,
		ok: false,
		error: error instanceof Error ? error.message : String(error),
		...(error instanceof ChannelRefusal ? { reason: error.reason } : {}),
	};
}

export function frameError({ error, reason }: ErrorFrame): Error {
	return reason === undefined ? new Error(error) : new ChannelRefusal(reason, error);
}
