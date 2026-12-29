import { useMemo } from "react";

import type { Listing } from "@ace/host/protocol";
import { AgentLine, RoleAvatar, Timeline } from "@ace/ui";
import { recordTime } from "@ace/ui/time";

import { useAgentAvatar } from "../agent-avatar";
import { agentAuthor, lineView, mainLines, otherLine, workEvents } from "../build-card";
import { Conversation } from "../conversation";
import { useDetails } from "../details";

type Props = {
	channel: Listing;
	channels: Listing[];
	user: string;
	/** The chat whose own work is shown, any of the channel's; none shows what the agents said to each other. */
	chat?: number;
	onChat: (chat?: number) => void;
	onOpen: (channel: Listing) => void;
};

const NOTHING = () => {};

/**
 * The channel's work log: one line for the main agent of each chat that planned, and one for each
 * of its builds' agents, then their conversation or one agent's own work. Any other chat has a line while it is the one shown.
 */
export function WorkLog({ channel, channels, user, chat, onChat, onOpen }: Props) {
	const { builds, info } = useDetails(channel.id);
	const avatar = useAgentAvatar();
	const list = builds?.list ?? [];
	const agents = list.flatMap((build) => build.agents);
	const working = mainLines(list, info?.chats ?? [], avatar).concat(agents.map((agent) => lineView(agent, agents)));
	const other = !builds || working.some((line) => line.chat === chat) ? undefined : info?.chats.find((value) => value.id === chat);
	const lines = other ? [...working, otherLine(other, avatar)] : working;
	const chosen = lines.find((line) => line.chat === chat);
	const agent = agents.find((each) => each.chat === chosen?.chat);
	const events = useMemo(
		() => workEvents(builds?.list ?? [], builds?.messages ?? [], channel.id),
		[builds, channel.id],
	);
	const roles = useMemo(
		() => Object.fromEntries(agents.map((agent) => [agentAuthor(agent.chat), agent.role])),
		[builds],
	);
	return (
		<section className="flex h-full min-h-0 flex-col bg-background">
			{lines.length > 0 && (
				<ul aria-label="Agents" className="m-3 flex max-h-1/2 shrink-0 flex-col divide-y divide-border overflow-y-auto rounded-lg border border-edge bg-card">
					{lines.map((line) => {
						const on = line.chat === chosen?.chat;
						// The row is the button, laid under the line so the line's model picker stays its own control.
						return (
							<li
								key={line.chat}
								className={`relative flex h-9 w-full min-w-0 shrink-0 items-center gap-2 px-3 text-ui transition-colors duration-120 first:rounded-t-lg last:rounded-b-lg motion-reduce:transition-none touch:h-touch ${
									on ? "bg-muted" : "hover:bg-muted"
								}`}
							>
								<button
									type="button"
									aria-pressed={on}
									aria-label={line.name}
									className="absolute inset-0 rounded-[inherit] -outline-offset-2"
									onClick={({ currentTarget }) => {
										// A line shown only while chosen goes now, and the line above it takes the keyboard.
										if (on && other) currentTarget.closest("li")?.previousElementSibling?.querySelector("button")?.focus();
										onChat(on && working.length ? undefined : line.chat);
									}}
								/>
								<AgentLine agent={line} />
							</li>
						);
					})}
				</ul>
			)}
			{agent && chosen && (
				<header className="flex shrink-0 items-center gap-2 px-6 pb-2">
					<RoleAvatar role={agent.role} size={28} />
					<div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2">
						<h2 className="min-w-0 grow wrap-anywhere text-sm/5.5 font-medium"><bdi>{chosen.name}</bdi></h2>
						<p className="text-xs/4.5 text-muted-foreground">Started {recordTime(agent.started)}</p>
					</div>
				</header>
			)}
			<div className="flex min-h-0 flex-1 flex-col">
				{chosen
					? (
						<Conversation
							key={chosen.chat}
							channel={channel}
							channels={channels}
							chat={chosen.chat}
							user={user}
							onDraftLoaded={NOTHING}
							onOpen={onOpen}
							beside
						/>
					)
					: (
						<Timeline
							className="h-full min-h-0 contain-paint scroll-fade [--fade:3rem]"
							events={events}
							currentUser={{ login: user, own: [user] }}
							toolbar={false}
							roles={roles}
						/>
					)}
			</div>
		</section>
	);
}
