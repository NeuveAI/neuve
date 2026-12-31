import { expect, test } from "bun:test";

import type { GithubItem } from "@ace/channel/protocol";
import type { Listing } from "@ace/host/protocol";

import { row } from "../src/row";
import { channelOn, draftPlans, itemRef, pickBackUp } from "../src/work";

const made = (id: string, patch: Partial<Listing> = {}): Listing => ({
	id, host: "laptop", name: id, prefix: `made-up/${id}`, owner: "owner", project: "/project", created: 0, state: "running", ...patch,
});
const item = (kind: GithubItem["kind"], number: number, patch: Partial<GithubItem> = {}): GithubItem => ({
	kind, number, title: `Item ${number}`, url: `https://github.com/made-up/project/${kind === "prs" ? "pull" : "issues"}/${number}`,
	state: "open", author: "owner", created: "", updated: "", labels: [], ...patch,
});

// Why: the Dashboard, Issues and Pull requests offer Continue by this match alone, so a wrong one opens someone's unrelated channel.
test("a channel is on the pull request its lane pushed and on the items it was started on", () => {
	const issue = item("issues", 7);
	const on = channelOn([made("pushed"), made("started", { items: [{ ...itemRef(issue), repo: "Made-Up/Project" }] })], "owner");
	expect(on(item("prs", 1, { head: "made-up/pushed/fix" }))?.id).toBe("pushed");
	expect(on(issue)?.id).toBe("started");
	// The same number is another item as a pull request, and in another repository.
	expect(on(item("prs", 7))).toBeUndefined();
	expect(on(item("issues", 7, { url: "https://github.com/made-up/other/issues/7" }))).toBeUndefined();
	expect(on(item("prs", 2, { head: "main" }))).toBeUndefined();
});

// Why: when a teammate and the viewer both work on an item, Continue must not send the viewer into the teammate's channel.
test("the viewer's own channel wins over a teammate's on either ground, and an archived one is on nothing", () => {
	const pull = item("prs", 1, { head: "made-up/shared/fix" });
	const items = [itemRef(pull)];
	const theirs = made("theirs", { owner: "teammate", prefix: "made-up/shared" });
	expect(channelOn([made("mine", { items }), theirs], "owner")(pull)?.id).toBe("mine");
	expect(channelOn([made("mine", { prefix: "made-up/shared" }), { ...theirs, items }], "owner")(pull)?.id).toBe("mine");
	expect(channelOn([made("mine", { items, state: "archived" }), theirs], "owner")(pull)?.id).toBe("theirs");
	expect(channelOn([{ ...theirs, state: "archived" }], "owner")(pull)).toBeUndefined();
});

// Why: the list is cut to its first rows, so work already under way must not fall off its end.
test("an assigned issue with a channel stands before a draft without one", () => {
	const issue = item("issues", 7);
	const work = pickBackUp([item("prs", 1, { state: "draft" })], [item("issues", 8), issue], channelOn([made("started", { items: [itemRef(issue)] })], "owner"));
	expect(work.map(({ item, channel }) => [item.number, channel?.id])).toEqual([[7, "started"], [1, undefined], [8, undefined]]);
});

// Why: a plan listed twice, or one nobody here can approve, asks for something already done.
test("only your own open channels' draft plans wait, newest first, and not beside the channel's pull request", () => {
	const plans = { drafts: [{ chat: 1, id: "old", title: "Old" }, { chat: 2, id: "new", title: "" }] };
	const channels = [
		made("mine", { plans }),
		made("theirs", { plans, owner: "teammate" }),
		made("archived", { plans, state: "archived" }),
		made("offline", { plans, state: "offline" }),
		made("pulled", { plans }),
		made("on-an-issue", { plans, items: [itemRef(item("issues", 7))] }),
	];
	const work = pickBackUp([item("prs", 1, { head: "made-up/pulled/fix" })], [item("issues", 7)], channelOn(channels, "owner"));
	expect(draftPlans(channels, "owner", work).map(({ channel, chat, id }) => [channel.id, chat, id])).toEqual([
		["mine", 2, "new"], ["mine", 1, "old"], ["on-an-issue", 2, "new"], ["on-an-issue", 1, "old"],
	]);
	// Their rows know of the same plans, an offline one's too, and never call a plan to approve a pull request to merge.
	expect(channels.map((channel) => [channel.id, row(channel, "owner", "laptop", []).plans])).toEqual([
		["mine", { ready: false, humanRequired: 0, draft: true }], ["theirs", undefined], ["archived", undefined],
		["offline", { ready: false, humanRequired: 0, draft: true }],
		["pulled", { ready: false, humanRequired: 0, draft: true }], ["on-an-issue", { ready: false, humanRequired: 0, draft: true }],
	]);
});
