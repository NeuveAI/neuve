import { IconDots } from "../../icons";
import { cn } from "../../lib/utils";
import { Button } from "../../ui/button";
import { buttonVariants } from "../../lib/button-variants";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "../../ui/dropdown-menu";

import { type GitAction, GitActionButton, GitActionItem } from "../git-action";
import { PullIcon, pullName } from "../pull-state";
import type { DiffViewPr } from "./types";

/** How a button of the Diff's bar looks, also while its action runs. */
const BAR = "h-7 gap-1.5 bg-card px-2.5 text-diff/4 font-medium! shadow-button-line unavailable:bg-card! unavailable:shadow-(--shadow-button-line)!";

/** The branch's pull request, by its state and number. */
function PullChip({ pull }: { pull: DiffViewPr }) {
	return (
		<a
			href={pull.url}
			target="_blank"
			rel="noreferrer"
			title={pull.title}
			aria-label={pullName(pull)}
			className={cn(buttonVariants({ variant: "outline" }), BAR)}
		>
			<PullIcon state={pull.state} />
			<span>{pull.number}</span>
		</a>
	);
}

/** The branch's Git actions. Where it is `crowded`, only the next one is a button, with the rest and what their menus hold behind "More actions". */
function DiffActions({ actions, crowded }: { actions: GitAction[]; crowded: boolean }) {
	let next = actions.find(({ id }) => id !== "rebase") ?? actions[0];
	let rest = crowded ? [...actions.filter((action) => action !== next), ...actions.flatMap(({ menu }) => menu ?? [])] : [];
	return (
		<>
			{(rest.length && next ? [{ ...next, menu: undefined }] : actions).map((action) => (
				<GitActionButton
					key={action.id}
					action={action}
					variant="outline"
					primaryClassName={BAR}
					triggerClassName={cn(BAR, "ml-px w-6.5 px-0 text-foreground")}
				/>
			))}
			{rest.length > 0 && (
				<DropdownMenu>
					<DropdownMenuTrigger
						render={
							<Button type="button" variant="outline" className={cn(BAR, "w-7 px-0")} aria-label="More actions" title="More actions">
								<IconDots aria-hidden />
							</Button>
						}
					/>
					<DropdownMenuContent align="end" className="inline-[max-content] min-inline-36">
						{rest.map((action) => <GitActionItem key={action.label} action={action} />)}
					</DropdownMenuContent>
				</DropdownMenu>
			)}
		</>
	);
}

export { DiffActions, PullChip };
