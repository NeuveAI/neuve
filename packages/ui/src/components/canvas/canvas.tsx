import type { ComponentPropsWithRef, ReactNode } from "react";

import { IconHistory, IconPointer, IconRedo, IconUndo } from "../../icons";
import { cn } from "../../lib/utils";
import { Button } from "../../ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "../../ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "../../ui/tooltip";
import { Facepile } from "../facepile/facepile";

/** One line of a canvas's changes. */
export type CanvasChangeView = {
	id: string;
	name: string;
	avatar?: string;
	text: string;
	time: string;
	/** Who took it back, once someone has. */
	undoneBy?: string;
	/** The newest change still in effect. */
	current?: boolean;
};

/** Undo or Redo: the words of the change it acts on, and doing it. */
export type CanvasStep = { text: string; run: () => void };

export type CanvasBarProps = {
	title: string;
	/** Absent when there is nothing to take back, or to put back, or the canvas cannot be changed. */
	undo?: CanvasStep;
	redo?: CanvasStep;
	/** Newest first, down to the canvas being made. */
	changes: CanvasChangeView[];
	/** Goes back to how the canvas was right after a change. Absent when the canvas cannot be changed. */
	onBack?: (id: string) => void;
};

function Tip({ tip, children }: { tip: string; children: ReactNode }) {
	return (
		<Tooltip>
			<TooltipTrigger render={<span className="inline-flex shrink-0">{children}</span>} />
			<TooltipContent>{tip}</TooltipContent>
		</Tooltip>
	);
}

function Step({ label, step, children }: { label: string; step?: CanvasStep; children: ReactNode }) {
	return (
		<Tip tip={step ? `${label}: ${step.text}` : label}>
			<Button variant="ghost" size="icon-sm" aria-label={label} disabled={!step} onClick={step?.run}>{children}</Button>
		</Tip>
	);
}

/** The bar over a live canvas: its title, Undo, Redo, and the list of its changes. */
export function CanvasBar({ title, undo, redo, changes, onBack }: CanvasBarProps) {
	return (
		<header className="touch:[--focus-offset:-2px] flex h-10 touch:h-auto shrink-0 items-center gap-1 border-b border-border pr-2 pl-4">
			<h2 className="min-w-0 flex-1 truncate text-sm font-medium">{title}</h2>
			<Step label="Undo" step={undo}><IconUndo aria-hidden /></Step>
			<Step label="Redo" step={redo}><IconRedo aria-hidden /></Step>
			<Popover>
				<Tip tip="Changes">
					<PopoverTrigger render={<Button variant="ghost" size="icon-sm" aria-label="Changes"><IconHistory aria-hidden /></Button>} />
				</Tip>
				<PopoverContent align="end" aria-label="Changes" className="max-h-80 w-72 max-w-[calc(100vw-2rem)] overflow-y-auto">
					{changes.map((change) => (
						<button
							key={change.id}
							type="button"
							aria-current={change.current || undefined}
							className="flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left text-sm leading-5 outline-none enabled:hover:bg-muted focus-visible:bg-muted aria-[current]:bg-muted"
							disabled={!onBack}
							onClick={() => onBack?.(change.id)}
						>
							<Facepile avatars={[{ src: change.avatar, alt: change.name }]} />
							<span className="min-w-0 flex-1">
								{change.undoneBy ? <s>{change.text}</s> : change.text}
								{change.undoneBy && <span className="block text-xs leading-4">Undone by {change.undoneBy}</span>}
							</span>
							<time className="shrink-0 text-xs leading-5">{change.time}</time>
						</button>
					))}
				</PopoverContent>
			</Popover>
		</header>
	);
}

/** Someone's pointer over a live canvas, named: a person's in green, an agent's in ink. */
export function CanvasPointer({ name, agent, className, ...props }: ComponentPropsWithRef<"div"> & { name: string; agent: boolean }) {
	return (
		<div
			{...props}
			className={cn("pointer-events-none absolute top-0 left-0 flex items-start", agent ? "text-foreground" : "text-accent-text", className)}
		>
			<IconPointer aria-hidden className="size-4 shrink-0 fill-background" />
			<span
				className={cn(
					"mt-2 max-w-40 truncate rounded-sm px-1 text-xs leading-4 font-medium",
					agent ? "bg-foreground text-background" : "bg-accent text-accent-foreground",
				)}
			>
				{name}
			</span>
		</div>
	);
}
