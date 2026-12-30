import type { Plan, PlanComment } from "@ace/channel/protocol";
import { EDITED } from "./ace";
import type { Page } from "./page";

/** A draft at the step that edited a file, as an agent's planning tool writes it. */
export const PLAN: Plan = { id: "plan", hash: "a".repeat(64), title: "Stop the retries", call: EDITED[0]!, state: "draft", written: Date.now() };

/** What a person said on the plan's third line, which did not reach the agent. */
export const FAILED_SEND: PlanComment = {
	id: "failed", plan: "plan", author: "ines", at: 1, text: "Why five?", sent: { at: 1, submission: 1 }, state: "failed", failure: "The channel stopped before the agent could read it",
	anchor: { hash: PLAN.hash, lines: [{ line: 3, text: "The worker sends a mail five times, and it should stop at the first answer." }], quote: "The worker", section: "" },
	placement: { kind: "stays", hash: PLAN.hash, lines: [{ line: 3, text: "The worker sends a mail five times, and it should stop at the first answer." }] },
	replies: [],
};

interface Planned {
	plan: Plan;
	comments: PlanComment[];
	/** The plan's file. */
	text: string;
}

/**
 * Gives the chat opened next a plan, which `revise` changes later. The channel keeps what is said on it, and sends and
 * approves it. While `window.__hold` is set, the plan's text is not answered; while `window.__refuse` is, nothing is kept, and `window.__refused` counts what was asked.
 */
export const onPlan = (page: Page, planned: Partial<Planned> = {}) =>
	page.tab.evaluate(`(() => {
		const state = window.__plan = ${JSON.stringify({ plan: PLAN, comments: [], text: "# Stop the retries\n", ...planned })}, watches = [], { send, dispatchEvent } = WebSocket.prototype;
		window.__revise = (next) => { Object.assign(state, next); watches.forEach((watch) => watch()); };
		WebSocket.prototype.send = function (data) {
			const { id, request } = JSON.parse(data), { plan } = state;
			const answer = (value) => void setTimeout(() => dispatchEvent.call(this, new MessageEvent("message", { data: JSON.stringify({ id, ...value }) })));
			if (request?.op === "plan") return window.__hold ? undefined : answer({ ok: true, value: { hash: plan.hash, text: state.text } });
			if (!request?.op.startsWith("plan-")) return send.call(this, data);
			// The channel takes a moment, in which the same can be asked again.
			setTimeout(() => {
				if (window.__refuse) return window.__refused++, answer({ ok: false, error: "The channel is restarting" });
				const { comments, plan } = state;
				const { op, author, lines, quote, text, comment, reply, hash } = request, name = "c" + performance.now(), at = Date.now();
				if (reply && !comments.some((each) => each.replies.some((other) => other.id === reply))) return answer({ ok: false, error: "Unknown reply in this plan comment." });
				const change = (edit) => ({ comments: comments.flatMap((each) => each.id === comment ? edit(each) : [each]) });
				const edited = (each) => each.id === reply ? { ...each, text } : each;
				__revise(op === "plan-approve" ? { plan: { ...plan, state: "approved", approved: { by: author, at } } }
					: op === "plan-comment" ? { comments: [...comments, { id: name, plan: plan.id, author, at, text, anchor: { hash, lines, quote, section: "" }, placement: { kind: "stays", hash, lines }, replies: [] }] }
					: op === "plan-comment-reply" ? change((each) => [{ ...each, replies: [...each.replies, { kind: "person", id: name, author, at, text }] }])
					: op === "plan-comment-edit" ? change((each) => [reply ? { ...each, replies: each.replies.map(edited) } : { ...each, text }])
					: op === "plan-comment-remove" ? change((each) => reply ? [{ ...each, replies: each.replies.filter((other) => other.id !== reply) }] : [])
					: { comments: comments.map((each) => ({ ...each, sent: { at, submission: 1 }, state: "sent", replies: each.replies.map((reply) => ({ ...reply, sent: { at, submission: 1 } })) })) });
				answer({ ok: true, value: { submission: 1, comments: comments.map((each) => each.id) } });
			}, 60);
		};
		WebSocket.prototype.dispatchEvent = function (event) {
			const { id, event: { kind, chat } = {} } = event.type === "message" ? JSON.parse(event.data) : {};
			const done = dispatchEvent.call(this, event);
			if (kind === "live") {
				const say = (event) => dispatchEvent.call(this, new MessageEvent("message", { data: JSON.stringify({ id, event: { chat, ...event } }) }));
				watches.push(() => { say({ kind: "plans", plans: [state.plan] }); say({ kind: "plan-comments", comments: state.comments }); });
				watches.at(-1)();
			}
			return done;
		};
	})()`);
/** Changes the plan or what is said on it, as its agent and other people do. */
export const revise = (page: Page, next: Partial<Planned>) => page.tab.evaluate(`__revise(${JSON.stringify(next)})`);
