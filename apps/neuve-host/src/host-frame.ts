import { AccountStatus } from "@neuve/runtime/status";
import { compatibilityNotice, safeRead, sayOnce } from "@neuve/records-schema/compatible-read";
import {z} from "zod";
import {frameJson, FrameSchema} from "@ace/channel/frame";
import {ModelRefSchema} from "@ace/channel/parse";
import {GitHubExternalRefSchema} from "@neuve/records-schema";
const runEnd = z.object({ chat: z.int().nonnegative(), at: z.number(), outcome: z.enum(["done", "failed", "stopped", "question", "answered"]), author: z.string(), system: z.object({ kind: z.literal("neuve:review:terminal"), review: z.string() }).optional() });
const listing = z.object({
	id: z.string(), host: z.string(), name: z.string(), prefix: z.string().optional(), owner: z.string(), project: z.string(), created: z.number(),
	state: z.enum(["running", "dormant", "archived", "offline"]), root: z.string().optional(), repo: z.string().optional(), hosted: z.string().optional(), compute: z.literal(true).optional(), computing: z.enum(["starting", "stopping"]).optional(), stopped: z.literal(true).optional(), unsandboxed: z.literal(true).optional(), moving: z.string().optional(), stalled: z.boolean().optional(), summary: z.string().optional(), revision: z.int().optional(), model: ModelRefSchema.optional(),
	panels: z.literal(true).optional(), active: z.number().optional(), busy: z.boolean().optional(), ran: runEnd.optional(),
	plans: z.object({
		branches: z.array(z.string()).optional(), ready: z.boolean().optional(), humanRequired: z.int().nonnegative().optional(), waiting: z.boolean().optional(),
		drafts: z.array(z.object({ chat: z.int().nonnegative(), id: z.string(), title: z.string() })).optional(),
	}).optional(),
	said: z.object({ at: z.number(), author: z.string() }).optional(),
	mentions: z.record(z.string(), z.number()).optional(),
	items: z.array(GitHubExternalRefSchema).max(16).optional(),
});

const githubPull = z.object({
	kind: z.enum(["prs", "issues"]), number: z.int().positive(), title: z.string(), url: z.string(),
	state: z.enum(["open", "closed", "merged", "draft"]), author: z.string(), created: z.string(), updated: z.string(),
	labels: z.array(z.object({ name: z.string(), color: z.string() })), head: z.string().optional(),
	fork: z.boolean().optional(), sha: z.string().optional(),
	checks: z.array(z.object({ name: z.string(), url: z.string().optional(), state: z.enum(["pending", "passed", "failed", "skipped"]) })),
	review: z.enum(["approved", "changes", "required"]).optional(),
	merge: z.enum(["ready", "blocked", "conflicts", "unknown"]).optional(),
});
const HostFrameSchema = z.union([
	z.object({ githubPull: z.object({
		subscription: z.string(), repo: z.string(), branch: z.string(), pull: githubPull.nullable(), error: z.string().optional(),
	}) }),
	z.object({ accounts: z.array(AccountStatus) }),
	FrameSchema,
	z.object({ people: z.record(z.string(), z.string()) }),
	z.object({ presence: z.record(z.string(), z.array(z.object({ login: z.string(), host: z.string(), channels: z.array(z.string()), away: z.boolean() }))) }),
	z.object({ settings: z.literal(true) }),
	z.object({ asks: z.array(z.object({ id: z.string(), login: z.string(), host: z.string(), github: z.string().optional(), expires: z.number() })) }),
	z.object({ rename: z.object({ call: z.string(), channel: z.string(), tab: z.string(), name: z.string(), expires: z.number(), live: z.number().optional() }) }),
	z.object({ id: z.int().nonnegative(), waiting: z.string().nullable() }),
	z.object({ projects: z.array(z.object({ path: z.string(), name: z.string(), git: z.literal(false).optional(), repo: z.string().optional(), empty: z.literal(true).optional(), ignored: z.literal(true).optional() })) }),
	z.object({ channels: z.array(listing) }),
	z.object({ terminal: z.string(), data: z.string(), replay: z.literal(true).optional() }),
	z.object({ terminal: z.string(), exit: z.number() }),
]) satisfies z.ZodType<import("./extension-protocol").HostFrame>;

export function parseHostFrame(text: string): import("./extension-protocol").HostFrame {
	const read = safeRead(HostFrameSchema, frameJson(text), { source: "host frame", notice: false });
	if (!read.success) throw read.error;
	if (read.droppedKeys.length) {
		sayOnce(`host frame ${read.droppedKeys}`, compatibilityNotice(read.droppedKeys), console.warn);
	}
	return read.data;
}

true satisfies [import("./extension-protocol").HostFrame] extends [z.output<typeof HostFrameSchema>] ? true : never;
