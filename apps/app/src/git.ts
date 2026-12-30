import { useEffect, useRef, useSyncExternalStore } from "react";

import type { Changes, GithubCheck, GithubPull } from "@ace/channel/protocol";
import type { ChannelInfo, Listing } from "@ace/host/protocol";
import { type GitAction, toast } from "@ace/ui";
import {
	IconBranch,
	IconCommit,
	IconMerge,
	IconPullRequest,
	IconPullRequestClosed,
	IconPullRequestDraft,
	IconPush,
	IconReview,
} from "@ace/ui/icons";

import { type Ask, publish, useDetails } from "./details";
import { host } from "./host";
import { hosted } from "./hosted";
import { refusal } from "./lasting";

function create(draft: boolean) {
	return `Open a ${
		draft ? "draft " : ""
	}pull request for this lane's work: commit what belongs in it, then push its branch with \`git push -u origin <branch>\` and run \`gh pr create${
		draft ? " --draft" : ""
	}\`, following this repository's instructions and pull request template.`;
}

function fix(pull: GithubPull, failed: GithubCheck[]) {
	const names = failed.map((check) => check.name).join(", ");
	return `Checks failed on #${pull.number}: ${names}. Find the cause in their logs, fix it in this lane, and push the fix with \`git push -u origin <branch>\`.`;
}

const ASKS: Record<Exclude<Ask, "create" | "fix">, (pull: number) => string> = {
	commit: () =>
		"Commit this lane's uncommitted work, following this repository's commit conventions. Leave out anything that doesn't belong, and don't push.",
	push: () =>
		"Push this branch's commits with `git push`, or `git push -u origin <branch>` if it has no upstream yet, following this repository's instructions. Don't open a pull request.",
	update: (pull) =>
		`Update #${pull} with this lane's work: commit what belongs in it, then push with \`git push -u origin <branch>\`, following this repository's instructions.`,
	rebase: () =>
		"Rebase this lane onto the latest of its base: `git fetch origin`, rebase, resolve any conflicts, and check the result still builds. If the lane has an open pull request, push with `git push --force-with-lease -u origin <branch>`.",
	review: (pull) =>
		`#${pull} has changes requested. Read its reviews and review comments with \`gh\`, address them in this lane, and push with \`git push -u origin <branch>\`.`,
	ready: (pull) => `Mark #${pull} ready for review with \`gh pr ready\`.`,
	merge: (pull) =>
		`Merge #${pull} with \`gh pr merge\`, following this repository's instructions for merging. If GitHub refuses, say why.`,
	close: (pull) => `Close #${pull} with \`gh pr close\`, keeping its branch.`,
};

const PENDING: Record<Ask, string> = {
	create: "Creating PR",
	commit: "Committing",
	push: "Pushing",
	update: "Updating PR",
	rebase: "Rebasing",
	review: "Addressing review",
	ready: "Marking ready",
	merge: "Merging",
	close: "Closing PR",
	fix: "Fixing checks",
};

/** Uncommitted or untracked work; older hosts don't group files, so they report none. */
function dirty(changes: Changes) {
	return !!changes.dirs || changes.files.some((file) => file.state && file.state !== "committed");
}

/**
 * Git and pull request actions for a chat's lane. Each one asks the chat's agent, which works in
 * the lane and pushes its branch with plain Git, so a click never bypasses the repository's
 * own pull request instructions. They're offered only while the agent could take the request now,
 * and never on a hosted service, which refuses them.
 */
export function useGit(channel: Listing, chat: number, user: string) {
	const { info, changes, pull, shared, asked } = useDetails(channel.id);
	const busy = !!info?.chats.find((value) => value.id === chat)?.busy;
	const ready = !hosted && !!info && !busy && (shared !== false || channel.owner === user);
	const changed = !!changes && (changes.files.length > 0 || !!changes.dirs);
	// The agent acts with the channel owner's GitHub account, which can't push to or ready another
	// author's pull request; an unknown login offers them anyway.
	const github = useSyncExternalStore(host.subscribe, () => host.people)[channel.owner];
	const own = !github || !pull || pull.author === github;

	function ask(text: string) {
		return host.channel(channel.id, { op: "ask", chat, author: user, text }).then(
			() => void toast.dismiss(refusal(channel.id, chat).id),
			(error: Error) => {
				toast.error("Could not invoke agent", { ...refusal(channel.id, chat), description: error.message });
				throw error;
			},
		);
	}

	function request(what: Ask, text: string) {
		const took = ask(text);
		publish(channel.id, { asked: { what, chat, took } });
		took.catch(() => publish(channel.id, { asked: null }));
	}

	const underway: GitAction | null | undefined = asked && { id: asked.what, label: PENDING[asked.what], pending: true };
	const actions: GitAction[] = [];
	if (underway && underway.id !== "create") actions.push(underway);
	else if (ready && changes) {
		const number = pull?.number || 0;
		const live = pull?.state === "open" || pull?.state === "draft";
		const action = (what: keyof typeof ASKS, label: string, icon: GitAction["icon"]) =>
			({ id: what, label, icon, onClick: () => request(what, ASKS[what](number)) });
		// GitHub's head differing from the lane's means commits it hasn't been pushed.
		const unpushed = live && !!pull.sha && pull.sha !== changes.head;
		const close = action("close", "Close PR", IconPullRequestClosed);
		if (changes.behind) {
			const commits = `${changes.behind} ${changes.behind === 1 ? "commit" : "commits"}`;
			actions.push({
				...action("rebase", "Rebase", IconBranch),
				tone: "text-accent",
				count: `+${changes.behind}`,
				title: `${commits} on the lane's base since it forked`,
			});
		}
		if (!live && dirty(changes)) {
			actions.push(action("commit", "Commit", IconCommit));
		}
		// Not every project uses pull requests, or has its remote on GitHub.
		if (!live && changes.ahead) {
			const commits = `${changes.ahead} ${changes.ahead === 1 ? "commit" : "commits"}`;
			actions.push({
				...action("push", "Push", IconPush),
				count: `${changes.ahead}`,
				title: `${commits} its remote doesn't have`,
			});
		}
		if (live && (unpushed || dirty(changes))) {
			actions.push({ ...action("update", "Update PR", IconPush), tone: "text-accent" });
		}
		if (live && pull.review === "changes") {
			actions.push(action("review", "Address review", IconReview));
		}
		if (pull?.state === "draft" && own) {
			actions.push({ ...action("ready", "Ready for review", IconPullRequest), menu: [close] });
		}
		// Offered only once GitHub would merge it as is, with nothing left to commit or push.
		const passing = pull?.checks.every((check) => ["passed", "skipped"].includes(check.state));
		const approved = pull?.review !== "changes" && pull?.review !== "required";
		if (pull?.state === "open" && passing && approved && !unpushed && !dirty(changes)) {
			actions.push({ ...action("merge", "Merge PR", IconMerge), tone: "text-merged", menu: [close] });
		} else if (pull?.state === "open") {
			// Until it can merge, Close has no Merge menu to sit in.
			actions.push(close);
		}
	}

	// A closed pull request, or a merged one the branch has moved past, leaves its work unproposed.
	const past = pull?.state === "closed"
		|| (pull?.state === "merged" && !!changes && (pull.sha !== changes.head || dirty(changes)));
	const open = ready && changed && (pull === null || past) && !asked;
	const make = (label: string, icon: GitAction["icon"], draft: boolean) =>
		({ id: "create", label, icon, onClick: () => request("create", create(draft)) });
	return {
		actions,
		/** Opens a pull request, or `undefined` when there is one, or nothing to open one for. */
		create: underway?.id === "create" ? underway : open
			? { ...make("Create PR", IconPullRequest, false), tone: "text-success", menu: [make("Create draft PR", IconPullRequestDraft, true)] }
			: undefined,
		/** Has failed checks fixed; `undefined` while no one can take that. */
		fix: underway?.id === "fix" ? () => underway : ready && pull && own && !asked
			? (failed: GithubCheck[]): GitAction => ({ id: "fix", label: "Fix", onClick: () => request("fix", fix(pull, failed)) })
			: undefined,
	};
}

const SETTLE = 15_000;

/**
 * Ends an action's pending state once the run it started ends, or for Create PR once the pull
 * request exists. Called once per shown channel, by its details, which stay mounted while the
 * channel is shown. What a channel last heard of its chats can be from before the run, or from
 * before the channel was left, so the host is asked before anything ends. A run's end is heard only
 * in the chat that is shown, so what was heard says a chat works only while the channel does.
 */
export function useAsked({ id: channel, busy: working }: Listing, pull: GithubPull | null | undefined) {
	const { asked, info } = useDetails(channel);
	const ended = useRef(0);
	useEffect(() => {
		if (!asked) {
			ended.current = 0;
			return;
		}
		const done = () => publish(channel, { asked: null });
		const busy = ({ chats }: ChannelInfo) => !!chats.find((value) => value.id === asked.chat)?.busy;
		// A closed or merged pull request from before isn't the one Create PR asked for.
		const live = pull?.state === "open" || pull?.state === "draft";
		if (asked.what === "create" && live) return done();
		if (working && info && busy(info)) return;
		let current = true;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const settle = async () => {
			await asked.took;
			if (!current || busy(await host.channel<ChannelInfo>(channel, { op: "info" })) || !current) return;
			// Merge and Close stay pending until GitHub reports the pull request settled, so the stale
			// Merge PR doesn't come back after the run; a refused merge shows it again after SETTLE.
			if ((asked.what === "merge" || asked.what === "close") && live) {
				ended.current ||= Date.now();
				timer = setTimeout(done, ended.current + SETTLE - Date.now());
			} else done();
		};
		// A refusal has ended it already. A host out of reach is asked again once it says how its chats are.
		settle().catch(() => {});
		return () => {
			current = false;
			clearTimeout(timer);
		};
	}, [channel, working, asked, info, pull]);
}
