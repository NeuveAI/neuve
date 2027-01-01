import {
	Button,
	Popover,
	PopoverContent,
	PopoverTrigger,
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@ace/ui";
import type { Usage as Totals } from "@ace/channel/protocol";

import { chatCost, NO_COUNT, recordedUsage } from "./routing-data";

const exact = new Intl.NumberFormat("en-US");

/** A ring for how full the context window is, like other coding agents show. */
function Ring({ fraction }: { fraction: number }) {
	const radius = 6;
	const length = 2 * Math.PI * radius;
	return (
		<svg viewBox="0 0 16 16" className="size-4 -rotate-90" aria-hidden>
			<circle
				cx="8"
				cy="8"
				r={radius}
				fill="none"
				strokeWidth="2"
				className="stroke-[light-dark(#d8d2c5,#45403a)]"
			/>
			<circle
				cx="8"
				cy="8"
				r={radius}
				fill="none"
				strokeWidth="2"
				strokeLinecap="round"
				strokeDasharray={length}
				strokeDashoffset={length * (1 - Math.min(fraction, 1))}
				className={fraction > 0.9
					? "stroke-destructive"
					: fraction > 0.7
					? "stroke-amber-500"
					: "stroke-muted-foreground"}
			/>
		</svg>
	);
}

export function Usage({ value, context }: {
	value: Totals;
	context?: { used: number; window: number };
}) {
	const fraction = context ? context.used / context.window : 0;
	const percent = Math.round(fraction * 100);
	const label = context ? `Context ${percent}% full` : "Chat usage";
	const rows = [
		["Input", value.input],
		["Output", value.output],
		["Cache read", value.cacheRead],
		["Cache write", value.cacheWrite],
	] as const;
	return (
		<Popover>
			<Tooltip>
				<TooltipTrigger
					render={<PopoverTrigger aria-label={label} render={<Button variant="ghost" size="icon" className="touch-inset text-muted-foreground" />} />}
				>
					<Ring fraction={fraction} />
				</TooltipTrigger>
				<TooltipContent>{label}</TooltipContent>
			</Tooltip>
			<PopoverContent
				side="top"
				align="end"
				sideOffset={4}
				className="w-68 max-w-[calc(100vw-2rem)] p-4 text-xs/4.5"
				aria-label="Chat usage"
			>
				<h3 className="mb-0.5 text-sm/5 font-medium">Context</h3>
				<p className="mb-3 tabular-nums text-muted-foreground">
					{context
						? `${percent}% · ${exact.format(context.used)} of ${exact.format(context.window)} tokens`
						: recordedUsage(value) ? "Unavailable" : "No responses yet"}
				</p>
				<h3 className="mb-1 text-sm/5 font-medium">Billed in this chat</h3>
				{value.partial && (
					<p className="mb-2 text-muted-foreground">{value.totalTokens ? "Some token counts are missing" : NO_COUNT}</p>
				)}
				<dl className="space-y-0.5">
					{!(value.partial && !value.totalTokens) && rows.map(([label, count]) => (
						<div key={label} className="flex justify-between gap-4">
							<dt className="text-muted-foreground">{label}</dt>
							<dd className="tabular-nums">{exact.format(count)}</dd>
						</div>
					))}
					<div className="flex flex-wrap justify-between gap-x-4 gap-y-1 border-t pt-2 not-first:mt-2">
						<dt className="text-muted-foreground">Estimated cost (USD)</dt>
						<dd className="ml-auto tabular-nums">{chatCost(value.cost)}</dd>
					</div>
				</dl>
				<p className="mt-2 text-pretty text-muted-foreground">
					Token counts are what each provider reported. Every request re-sends the conversation,
					mostly as cache reads, so billed tokens grow faster than the context. Cost adds what
					providers reported to estimates from rates.
				</p>
			</PopoverContent>
		</Popover>
	);
}
