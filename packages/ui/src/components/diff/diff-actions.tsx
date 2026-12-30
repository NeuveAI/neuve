import type { ReactNode } from "react";

import { CreatePrMenu } from "../create-pr-menu";
import { Spinner } from "../../ui/spinner";
import { Button } from "../../ui/button";
import { buttonVariants } from "../../lib/button-variants";
import { SplitButton } from "../../ui/split-button";
import { Tooltip, TooltipContent, TooltipTrigger } from "../../ui/tooltip";

import { PullIcon, pullName } from "../pull-state";
import type { DiffViewPr } from "./types";

function PrAction({
	pr,
	creatingPr = false,
	onCreatePr,
	onCreateDraftPr,
}: {
	pr?: DiffViewPr;
	creatingPr?: boolean;
	onCreatePr?: () => void;
	onCreateDraftPr?: () => void;
}) {
	if (pr) {
		return (
			<a
				href={pr.url}
				target="_blank"
				rel="noreferrer"
				title={pr.title}
				aria-label={pullName(pr)}
				className={buttonVariants({ variant: "outline", size: "sm" })}
			>
				<PullIcon state={pr.state} />
				<span>{pr.number}</span>
			</a>
		);
	}

	if (!creatingPr && !onCreatePr) return null;

	let content = (
		<>
			{creatingPr
				? (
					<span className="grid size-4 shrink-0 place-items-center text-muted-foreground">
						<Spinner />
					</span>
				)
				: null}
			<span>{creatingPr ? "Creating PR" : "Create PR"}</span>
		</>
	);

	if (onCreateDraftPr) {
		return (
			<SplitButton
				type="button"
				variant="outline"
				size="sm"
				contentClassName="inline-[max-content]"
				disabled={creatingPr || !onCreatePr}
				onClick={onCreatePr}
				menu={
					<CreatePrMenu
						onCreateDraftPr={onCreateDraftPr}
					/>
				}
				menuLabel="Create PR options"
			>
				{content}
			</SplitButton>
		);
	}

	return (
		<Button
			type="button"
			variant="outline"
			size="sm"
			disabled={creatingPr || !onCreatePr}
			onClick={onCreatePr}
		>
			{content}
		</Button>
	);
}

function ToolButton({
	label,
	pressed,
	onClick,
	children,
}: {
	label: string;
	pressed?: boolean;
	onClick: () => void;
	children: ReactNode;
}) {
	return (
		<Tooltip>
			<TooltipTrigger
				render={
					<Button
						type="button"
						variant="ghost"
						size="icon-sm"
						aria-label={label}
						aria-pressed={pressed}
						onClick={onClick}
					>
						{children}
					</Button>
				}
			/>
			<TooltipContent>{label}</TooltipContent>
		</Tooltip>
	);
}

export { PrAction, ToolButton };
