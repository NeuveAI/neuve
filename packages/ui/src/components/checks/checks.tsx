import type { ComponentType } from "react";

import { IconCircleCheck, IconCircleDashed, IconCircleX, IconX } from "../../icons";
import { Spinner } from "../../ui/spinner";
import { leaving } from "../../lib/leaving";
import { cn } from "../../lib/utils";
import { Button } from "../../ui/button";
import { type GitAction, GitActionButton, useGitKeyboard } from "../git-action";

export type Check = {
	name: string;
	url?: string;
	state: "pending" | "passed" | "failed" | "skipped";
};

type Icon = ComponentType<{ className?: string }>;

export const CHECK_ICONS: Record<Check["state"], [Icon, string]> = {
	failed: [IconCircleX, "text-destructive"],
	pending: [Spinner, "text-muted-foreground"],
	passed: [IconCircleCheck, "text-success"],
	skipped: [IconCircleDashed, "text-muted-foreground"],
};

const RANK: Record<Check["state"], number> = { failed: 0, pending: 1, passed: 2, skipped: 3 };

/** Failed checks first, then running ones, so what needs attention leads. */
export function sortChecks(checks: Check[]): Check[] {
	return checks.toSorted((a, b) => RANK[a.state] - RANK[b.state]);
}

/** One line for a pull request's checks, or nothing when only skipped checks ran. */
export function checkSummary(checks: Check[]): [Icon, string, string] | undefined {
	const counted = checks.filter((check) => check.state !== "skipped");
	if (!counted.length) return;
	const failed = counted.filter((check) => check.state === "failed").length;
	const pending = counted.filter((check) => check.state === "pending").length;
	if (failed) {
		return [...CHECK_ICONS.failed, `${failed} ${failed === 1 ? "check" : "checks"} failed`];
	}
	if (pending) {
		return [...CHECK_ICONS.pending, `Checks running ${counted.length - pending}/${counted.length}`];
	}
	return [...CHECK_ICONS.passed, "Checks passed"];
}

type ChecksNoticeProps = {
	pull: { number: number; url: string };
	failed: Check[];
	/** Has the failures fixed; absent while no one can take that now. */
	fix?: GitAction;
	onDismiss: () => void;
	className?: string;
};

/** A chat's line for failed checks on its pull request, naming each one. */
export function ChecksNotice({ pull, failed, fix, onDismiss, className }: ChecksNoticeProps) {
	const label = `${failed.length} ${failed.length === 1 ? "check" : "checks"} failed`;
	const keyboard = useGitKeyboard<HTMLDivElement>();
	return (
		<div
			{...keyboard}
			// To the chat rather than its message box, where Enter still held from Dismiss would send what is written there.
			ref={leaving((parent) => parent?.closest<HTMLElement>("[role=tabpanel]") ?? null, keyboard.ref)}
			role="status"
			className={cn(
				"mb-2 flex min-w-0 flex-wrap items-center gap-x-2 rounded-lg border border-border/60 bg-muted/40 py-1 pr-1 pl-3 text-xs",
				className,
			)}
		>
			{/* As wide as its first link, so that the buttons take a line of their own before they would leave the notice. */}
			<div className="flex min-h-7 min-w-0 flex-1 basis-[min-content] items-center gap-x-2 touch:flex-wrap">
				<span className="flex shrink-0 items-center gap-2">
					<IconCircleX className="size-4 shrink-0 text-destructive" aria-hidden />
					<a
						href={`${pull.url}/checks`}
						target="_blank"
						rel="noopener noreferrer"
						className="inline-flex shrink-0 items-center rounded-sm font-medium whitespace-nowrap hover:underline touch:min-h-touch"
					>
						{label} on #{pull.number}
					</a>
				</span>
				{/* What an ellipsis cuts can't be tapped, so by touch the names scroll sideways. */}
				<span className="contain-inline-size min-w-0 flex-1 truncate text-(--nv-ink-2) touch:min-w-touch touch:overflow-x-auto touch:text-clip">
					{failed.map((check, index) => (
						<span key={`${check.name}\0${check.url}`} className="touch:not-first:ml-4">
							{index > 0 && <span className="touch:hidden">,{" "}</span>}
							{check.url
								? (
									<a
										href={check.url}
										target="_blank"
										rel="noopener noreferrer"
										className="rounded-sm -outline-offset-2 hover:text-foreground hover:underline touch:inline-flex touch:min-h-touch touch:min-w-touch touch:items-center"
									>
										{check.name}
									</a>
								)
								: check.name}
						</span>
					))}
				</span>
			</div>
			<div className="ml-auto flex items-center gap-2">
				{fix && <GitActionButton action={fix} variant="ghost" />}
				<Button
					type="button"
					variant="ghost"
					size="icon-sm"
					aria-label="Dismiss failed checks"
					onClick={onDismiss}
				>
					<IconX aria-hidden />
				</Button>
			</div>
		</div>
	);
}
