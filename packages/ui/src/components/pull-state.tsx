import type { ComponentType } from "react";

import { IconMerge, IconPullRequest, IconPullRequestClosed, IconPullRequestDraft } from "../icons";
import { cn } from "../lib/utils";

export type PullState = "open" | "draft" | "closed" | "merged";

/** How a pull request's state looks wherever one shows: a shape of its own, and its color. */
export const PULL_ICONS: Record<PullState, [ComponentType<{ className?: string }>, string]> = {
	open: [IconPullRequest, "text-success"],
	draft: [IconPullRequestDraft, "text-muted-foreground"],
	closed: [IconPullRequestClosed, "text-destructive"],
	merged: [IconMerge, "text-merged"],
};

/** The icon alone says the state to the eye; what holds it says it in words, as `pullName` does. */
export function PullIcon({ state, className }: { state: PullState; className?: string }) {
	const [Icon, color] = PULL_ICONS[state];
	return <Icon className={cn("size-3.5 shrink-0", color, className)} aria-hidden />;
}

/** What a link to a pull request is called, its state included. */
export function pullName({ number, state, title }: { number: number; state: PullState; title?: string }): string {
	return `Pull request #${number}, ${state}${title ? `: ${title}` : ""}`;
}
