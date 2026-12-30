import type { ReactNode } from "react";

import { Button } from "../../ui/button";
import { buttonVariants } from "../../lib/button-variants";
import { Tooltip, TooltipContent, TooltipTrigger } from "../../ui/tooltip";

import { PullIcon, pullName } from "../pull-state";
import type { DiffViewPr } from "./types";

/** The branch's pull request, by its state and number. */
function PullChip({ pull }: { pull: DiffViewPr }) {
	return (
		<a
			href={pull.url}
			target="_blank"
			rel="noreferrer"
			title={pull.title}
			aria-label={pullName(pull)}
			className={buttonVariants({ variant: "outline", size: "sm" })}
		>
			<PullIcon state={pull.state} />
			<span>{pull.number}</span>
		</a>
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

export { PullChip, ToolButton };
