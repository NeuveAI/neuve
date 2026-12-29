import type { ComponentPropsWithRef, ReactNode } from "react";

import { IconCloud, IconGlobe } from "../../icons";
import { cn } from "../../lib/utils";
import { Spinner } from "../../ui/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "../../ui/tooltip";
import { names } from "../presence/presence";
import { needPerson } from "../session-details/session-details";

import type { SidebarRow } from "./session-item.types";

function kind(data: SidebarRow) {
	if (data.kind === "lobby") return "Lobby";
	if (data.lifecycle === "archived") return "Archived channel";
	if (data.cloud) return "Cloud channel";
	return data.hosted ? "Hosted channel" : "Channel";
}

/** Why nothing runs in the channel now: the word its row shows, and the whole reason. */
function halt(data: SidebarRow): [word: string, reason: string] | undefined {
	if (data.connection === "offline") return ["Offline", `Offline: ${data.host} is unreachable`];
	if (data.connection === "starting") return ["Starting", "Starting its cloud workspace"];
	if (data.connection === "stopping") return ["Stopping", "Stopping its cloud workspace"];
	if (data.stopped) return ["Stopped", "Stopped: its cloud workspace isn't running"];
}

/**
 * Everything a row says of its channel. States that can hold at once each have a part of their own, so none
 * hides another, and `reasons` starts with what to act on first. The open channel leaves out what only asks
 * the person to open it.
 */
function read(data: SidebarRow, selected: boolean) {
	const units = data.plans?.humanRequired ?? 0;
	const mentions = selected ? 0 : data.mentionCount;
	const working = data.connection === "connected" && data.agent !== "idle";
	const unread = data.unreadCount > 0;
	const halted = halt(data);
	const reasons = [
		...(data.waiting && !selected ? ["Waiting on you"] : []),
		...(data.failed && !selected ? ["A run you started failed"] : []),
		...(units ? [needPerson(units)] : []),
		...(data.plans?.ready ? ["Pull request ready to merge"] : []),
	];
	const states = [
		...(halted ? [halted[1]] : []),
		...reasons,
		...(working ? ["Working"] : []),
		...(mentions ? [`${mentions} direct ${mentions === 1 ? "mention" : "mentions"}`] : []),
		...(unread ? ["Unread"] : []),
	];
	return { word: halted?.[0], working, mentions, unread, reasons, states };
}

/**
 * A channel's button, in the channel list and on the Dashboard: its name, then what is going on, then a line
 * for each thing that needs a person, the first in the person colour. A long name is cut to keep what is going
 * on beside it, so the row's height stays as work starts and ends; only where that would leave the name less
 * than 5rem does the rest go under it. `children` go under both. Resting on it, by pointer or keyboard, shows
 * its states in full, its summary and who is here; a screen reader hears the same as its description.
 */
export function SessionRow({ data, selected = false, className, children, ...props }: Omit<ComponentPropsWithRef<"button">, "children"> & {
	data: SidebarRow;
	selected?: boolean;
	children?: ReactNode;
}) {
	const { word, working, mentions, unread, reasons, states } = read(data, selected);
	const summary = data.summary && data.summary.length > 180
		? `${data.summary.slice(0, 177).trimEnd()}…`
		: data.summary;
	const more = [
		...states,
		...(summary ? [summary] : []),
		...(data.online.length ? [`Here: ${names(data.online)}`] : []),
	];
	const Place = data.lifecycle === "archived" ? undefined : data.cloud ? IconCloud : data.hosted ? IconGlobe : undefined;
	return (
		<Tooltip disabled={more.length === 0}>
			<TooltipTrigger
				render={
					<button
						type="button"
						aria-current={selected ? "page" : undefined}
						className={cn("flex w-full min-w-0 flex-col text-left", className)}
						{...props}
						aria-label={`${kind(data)} ${data.name}`}
						aria-description={more.map((line) => /[.!?…]$/.test(line) ? line : `${line}.`).join(" ") || undefined}
					/>
				}
			>
				<span data-row-line className="flex w-full flex-wrap items-center gap-x-1.5">
					<span className="max-w-max min-w-0 grow basis-20 truncate leading-5">{data.name}</span>
					{Place && <Place className="size-3.5 shrink-0" aria-hidden />}
					<span data-row-end className="ml-auto flex shrink-0 items-center gap-1.5 self-stretch text-xs leading-4 empty:hidden">
						{word ?? (working && <Spinner />)}
						{mentions > 0 && (
							<span className="grid h-4 min-w-5 place-items-center rounded-md rounded-bl-none bg-person px-1 text-2xs leading-none font-semibold text-person-foreground tabular-nums">
								{mentions}
							</span>
						)}
						{unread && <span className="size-2 rounded-full bg-primary" />}
					</span>
				</span>
				{children}
				{reasons.map((reason, index) => (
					<span key={reason} className={cn("text-xs", index === 0 ? "font-medium text-person" : "font-normal text-foreground")}>
						{reason}
					</span>
				))}
			</TooltipTrigger>
			<TooltipContent side="right" className="flex-col items-start gap-0.5">
				<span className="font-medium">{data.name}</span>
				{more.map((line) => <span key={line}>{line}</span>)}
			</TooltipContent>
		</Tooltip>
	);
}
