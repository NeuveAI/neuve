import type { Changes, GithubItem, GithubPull } from "@ace/channel/protocol";
import type { ReviewReceipt } from "@ace/host/extension-protocol";
import type { Listing } from "@ace/host/protocol";
import type { Page } from "./page";

const HEAD = "a".repeat(40);
export const FAILED = { name: "test", url: "https://github.com/made-up/project/runs/1", state: "failed" } as const;
export const pull = (patch: Partial<GithubPull> = {}): GithubPull => ({
	kind: "prs", number: 407, title: "Stop the retries", url: "https://github.com/made-up/project/pull/407", state: "open", author: "owner",
	created: "2026-01-01T00:00:00Z", updated: "2026-01-01T00:00:00Z", labels: [], checks: [{ name: "test", state: "passed" }], sha: HEAD, ...patch,
});
const FILE = { file: "worker.ts", version: "1", adds: 1, dels: 0, binary: false, state: "committed" } as const;

interface Github {
	pull: GithubPull | null;
	changes?: Partial<Changes>;
	/** What the Issues and Pull requests pages list, and `reviews` Neuve's reviews of each. */
	items?: GithubItem[];
	reviews?: ReviewReceipt[];
	/** What the host says of a channel beside what it knows, by the channel's name. */
	channels?: Record<string, Partial<Listing>>;
}

/**
 * Puts the project on GitHub as this page sees it: its channels' branch has `pull` and `changes`, which
 * `tell` changes later, and its pages list `items`. While `window.__refuse` is set, no agent can be asked, no channel made and no list read; `window.__late` holds each answer back that many milliseconds.
 */
export const onGithub = async (page: Page, github: Github) => {
	await page.tab.send("Page.addScriptToEvaluateOnNewDocument", { source: `(() => {
		const github = window.__github = ${JSON.stringify(github)}, watches = [], { send, dispatchEvent } = WebSocket.prototype;
		window.__sent = [];
		window.__tell = (next) => { Object.assign(github, next); watches.forEach((watch) => watch()); };
		WebSocket.prototype.send = function (data) {
			const frame = JSON.parse(data), { id, op, request } = frame;
			__sent.push(request?.op ?? op);
			const answer = (value) => setTimeout(() => dispatchEvent.call(this, new MessageEvent("message", { data: JSON.stringify({ id, ...value }) })), window.__late);
			if (op === "project-repo") return answer({ ok: true, value: "made-up/project" });
			if (op === "github-list") {
				const items = (github.items ?? []).filter((item) => item.kind === frame.kind);
				return answer(window.__refuse ? { ok: false, error: "GitHub is away" } : { ok: true, value: { items: items.slice(0, frame.limit), more: items.length > frame.limit } });
			}
			if (op === "create" && window.__refuse) return answer({ ok: false, error: "The host is away" });
			if (op === "github-detail") return answer({ ok: true, value: { ...github.items.find((item) => item.kind === frame.kind && item.number === frame.number), body: "", comments: [] } });
			if (op === "reviews") return answer({ ok: true, value: github.reviews ?? [] });
			if (op === "github-pull-watch") {
				const { subscription, repo, branch } = frame;
				answer({ ok: true });
				watches.push(() => dispatchEvent.call(this, new MessageEvent("message", { data: JSON.stringify({ githubPull: { subscription, repo, branch, pull: github.pull } }) })));
				return void setTimeout(watches.at(-1));
			}
			if (op === "github-pull-unwatch") return answer({ ok: true });
			if (request?.op === "ask" && window.__refuse) return answer({ ok: false, error: "The channel is restarting" });
			if (request?.op === "changes") (window.__reads ??= new Set()).add(id);
			return send.call(this, data);
		};
		WebSocket.prototype.dispatchEvent = function (event) {
			if (event.type !== "message") return dispatchEvent.call(this, event);
			const frame = JSON.parse(event.data);
			const listed = (value) => Array.isArray(value) ? value.map((each) => each?.owner && each.project ? { ...each, repo: "made-up/project", ...github.channels?.[each.name] } : each) : value;
			if (window.__reads?.has(frame.id)) Object.assign(frame.value, { head: "${HEAD}", files: [${JSON.stringify(FILE)}] }, github.changes);
			if (frame.channels) frame.channels = listed(frame.channels);
			frame.value = listed(frame.value);
			return dispatchEvent.call(this, new MessageEvent("message", { data: JSON.stringify(frame) }));
		};
	})()` });
	await page.tab.send("Page.reload");
	await page.find("link", "Issues");
};
/** How often the page has sent `op`. */
export const sent = (page: Page, op: string) => page.tab.evaluate<number>(`__sent.filter((each) => each === "${op}").length`);
/** Changes what GitHub and the channel's branch say. */
export const tell = (page: Page, github: Partial<Github>) => page.tab.evaluate(`__tell(${JSON.stringify(github)})`);
