import { type ComponentPropsWithRef, Fragment } from "react";

import { cn } from "../../lib/utils";
import { Spinner } from "../../ui/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "../../ui/tooltip";
import { names } from "../presence/presence";
import { needPerson } from "../session-details/session-details";

import type { SidebarRow } from "./session-item.types";

/** Where the channel runs. */
function place(data: SidebarRow): [name: string, value: string] | undefined {
	if (data.cloud) return ["Workspace", "Cloud"];
	if (data.hosted) return ["Hosted", `Tools run on ${data.host}`];
	return data.host ? ["Host", data.host] : undefined;
}

/** How many of the people here a row names. */
const HERE = 5;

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

/** Whether nobody can act in the channel now. A stopped one can be started again. */
const stuck = ({ connection }: SidebarRow) => connection === "offline" || connection === "starting" || connection === "stopping";

/**
 * What a channel's work waits on a person for, first what to act on first, and whether it is `yours` to do:
 * units and a pull request are the owner's, and a stuck channel's are nobody's. An archived channel is put away,
 * so it asks for nothing. The open one leaves out what only asks the person to open it.
 */
function asks(data: SidebarRow, selected: boolean): { line: string; yours: boolean }[] {
	if (data.lifecycle === "archived") return [];
	const units = data.plans?.humanRequired ?? 0;
	const ask = (line: string, yours = true) => ({ line, yours: yours && !stuck(data) });
	return [
		...(data.waiting && !selected ? [ask("Waiting on you")] : []),
		...(data.failed && !selected ? [ask("A run you started failed")] : []),
		...(units ? [ask(needPerson(units), data.mine)] : []),
		...(data.plans?.draft ? [ask("Plan ready")] : []),
		...(data.plans?.ready ? [ask("Pull request ready to merge", data.mine)] : []),
	];
}

/** The first thing a channel needs this person for, by which every list and count tells that it needs them. */
export const needOf = (data: SidebarRow, selected = false) => asks(data, selected).find(({ yours }) => yours)?.line;

/** How many of these channels need this person. */
export const countNeedingPerson = (rows: readonly SidebarRow[], selected?: SidebarRow["uid"]) =>
	rows.filter((row) => needOf(row, row.uid === selected)).length;

/** A count of channels that need this person, in words that hold for whatever each needs them for. */
export const channelsNeedPerson = (count: number) => count === 1 ? "1 needs you" : `${count} need you`;

/**
 * Everything a row says of its channel. States that can hold at once each have a part of their own, so none
 * hides another.
 */
function read(data: SidebarRow, selected: boolean) {
	const mentions = selected ? 0 : data.mentionCount;
	const working = data.connection === "connected" && data.agent !== "idle";
	const unread = data.unreadCount > 0;
	const halted = halt(data);
	const asked = asks(data, selected);
	const states = [
		...(halted ? [halted[1]] : []),
		...asked.map(({ line }) => line),
		...(working ? ["Working"] : []),
		...(mentions ? [`${mentions} direct ${mentions === 1 ? "mention" : "mentions"}`] : []),
		...(unread ? ["Unread"] : []),
	];
	return { halted, working, mentions, unread, asked, states };
}

/**
 * A channel's button, in the channel list and on the Dashboard: its name, then what is going on, then a line
 * for each thing that needs this person, the first in the person colour. A stuck channel shows only why. A long
 * name is cut to keep what is going on beside it, its owner's first, so the row's height stays as work starts and ends; only where
 * that would leave the name less than 5rem does the rest go under it. The name is bold while there is something
 * new to read.
 *
 * Resting on it, by pointer or keyboard, shows its states in full, its summary and who is here; a screen reader
 * hears the same as its description. A `wide` row has room for a line of its summary, for what waits on somebody else and, unless that would leave the name less than 6rem, for those lines at
 * its end; its hint says only what the row doesn't. There is none while the row is `quiet`, as under its open menu.
 */
export function SessionRow({ data, selected = false, quiet = false, wide = false, className, ...props }: Omit<ComponentPropsWithRef<"button">, "children"> & {
	data: SidebarRow;
	selected?: boolean;
	quiet?: boolean;
	wide?: boolean;
}) {
	const { owner } = data;
	const { halted, working, mentions, unread, asked, states } = read(data, selected);
	const shown = asked.filter(({ yours }) => yours || (wide && !stuck(data)));
	const summary = data.summary && data.summary.length > 180
		? `${data.summary.slice(0, 177).trimEnd()}…`
		: data.summary;
	const here = data.online.length ? [`Here: ${names(data.online, HERE)}`] : [];
	const more = [...states, ...(owner ? [`Owner: ${owner}`] : []), ...(summary ? [summary] : []), ...here];
	const where = place(data);
	const extra = [
		...(halted ? [halted[1]] : []),
		...asked.filter((ask) => !shown.includes(ask)).map(({ line }) => line),
		...(where && (data.cloud || data.hosted) ? [where.join(": ")] : []),
		...here,
	];
	const needed = needOf(data, selected);
	const facts = [
		...(owner || data.mine ? [["Owner", owner ?? "You"]] : []),
		...(where ? [where] : []),
		...(here.length ? [["Here", names(data.online, HERE)]] : []),
	];
	const end = (halted?.[0] || working || mentions > 0 || unread) && (
		<span data-row-end className={cn("flex shrink-0 items-center justify-end gap-1.5 self-stretch text-xs leading-4 text-muted-foreground", (wide || !owner) && "ml-auto", !wide && "min-w-5.5")}>
			{halted?.[0] ?? (working && <Spinner className="text-foreground" />)}
			{mentions > 0 && (
				<span className="relative -top-px h-4 min-w-5 rounded-sm bg-person px-1.25 text-center text-2xs font-[650] text-person-foreground tabular-nums after:absolute after:top-[15px] after:left-1.25 after:h-1 after:w-1.5 after:bg-person after:[clip-path:polygon(0_0,100%_0,0_100%)]">
					{mentions}
				</span>
			)}
			{unread && !mentions && <span className={cn("size-2 rounded-full bg-primary forced-colors:bg-[CanvasText]", !wide && "mx-1.5")} />}
		</span>
	);
	const title = (
		<span data-row-line className={cn("flex w-full flex-wrap", wide ? "items-baseline gap-x-2" : "items-center gap-x-1.5", !wide && !end && "pr-7")}>
			<span className={cn("max-w-max min-w-0 grow-999 truncate", wide ? "basis-16 leading-5.5" : "basis-20 leading-5", (unread || mentions > 0) && "font-[650]")}>{data.name}</span>
			{owner && <span className={cn("truncate text-xs", wide ? "max-w-full" : "ml-auto max-w-max grow basis-10 text-muted-foreground supports-[width:calc-size(max-content,size)]:max-w-[calc-size(max-content,min(size,5.25rem))]")}>{owner}</span>}
			{!wide && end}
		</span>
	);
	const needs = shown.map(({ line, yours }, index) => (
		<span key={line} data-row-need className={cn("text-xs", wide ? "leading-4" : "leading-[17px]", yours && index === 0 ? "font-medium text-person" : "font-normal text-foreground")}>
			{line}
		</span>
	));
	return (
		<Tooltip disabled={quiet || !(extra.length || (!wide && more.length))}>
			<TooltipTrigger
				render={
					<button
						type="button"
						aria-current={selected ? "page" : undefined}
						className={cn("flex w-full min-w-0 text-left", wide ? "flex-wrap content-center items-center gap-x-3" : "flex-col", className)}
						{...props}
						aria-label={`${kind(data)} ${data.name}`}
						aria-description={more.map((line) => /[.!?…]$/.test(line) ? line : `${line}.`).join(" ") || undefined}
					/>
				}
			>
				{wide
					? (
						<>
							<span className="flex min-w-0 grow-999 basis-24 flex-col">
								{title}
								{data.summary && <span className="truncate text-xs">{data.summary}</span>}
							</span>
							{states.length > 0 && (
								<span className="flex max-w-full grow items-center gap-3">
									{needs.length > 0 && <span className="flex min-w-0 flex-col">{needs}</span>}
									{end}
								</span>
							)}
						</>
					)
					: <>{title}{needs}</>}
			</TooltipTrigger>
			{wide
				? (
					<TooltipContent side="top" className="flex-col items-start gap-0.5">
						{extra.map((line) => <span key={line}>{line}</span>)}
					</TooltipContent>
				)
				: (
					<TooltipContent side="right" align="start" sideOffset={6} card className="inline-66 wrap-anywhere">
						<span className="text-sm font-semibold">{data.name}</span>
						{states.map((line) => <span key={line} className={cn("text-xs/4.5 font-medium", line === needed && "text-person")}>{line}</span>)}
						{summary && <span className="mt-1 text-ui text-pretty">{summary}</span>}
						{facts.length > 0 && (
							<dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 border-t border-(--nv-raised-2) pt-2 text-xs/4.5">
								{facts.map(([name, value]) => (
									<Fragment key={name}>
										<dt className="text-muted-foreground">{name}</dt>
										<dd className="font-medium">{value}</dd>
									</Fragment>
								))}
							</dl>
						)}
					</TooltipContent>
				)}
		</Tooltip>
	);
}
