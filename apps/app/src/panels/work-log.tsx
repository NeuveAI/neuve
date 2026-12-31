import { useEffect, useRef } from "react";

import type { Listing } from "@ace/host/protocol";
import { AgentLine } from "@ace/ui";
import { useLocalAtom } from "@ace/ui/local-atom";
import { recordTime } from "@ace/ui/time";

import { useAgentAvatar } from "../agent-avatar";
import { type ChatLineView, lineView, mainLines, otherLine } from "../build-card";
import { Conversation, StopAgent } from "../conversation";
import { useDetail, useDetails } from "../details";

type Props = {
	channel: Listing;
	channels: Listing[];
	user: string;
	/** The chat last asked for, any of the channel's. */
	chat?: number;
	/** Whether `chat` is still to be brought into view. */
	sought?: boolean;
	/** Called once it has been. */
	onShown: () => void;
	/** The chat the Chat tab shows in full, of which only the work is shown here. */
	main: number;
	/** Whether the tab is in front. No chat is watched while it is not. */
	active: boolean;
	onOpen: (channel: Listing) => void;
};

const NOTHING = () => {};

/** How far outside the view a section's chat is already watched, so that it has mostly loaded by the time it shows. */
const NEAR = "300px 0px";

/** What a person does to move, or to use what is on show. */
const ACTS = ["wheel", "touchstart", "pointerdown", "keydown"] as const;

/**
 * An agent's line over its own work, which is watched while it is near the view. The line stays in
 * view as the work scrolls by. The section asked for is held at its end, where the newest work and
 * any request are, while it and the sections above it load, until the person does something. One
 * whose step was asked for is left to its chat, which finds the step.
 */
function Section(
	{ line, started, sought, onShown, main, active, mayAsk, channel, channels, user, onOpen }:
		& Omit<Props, "chat">
		& { line: ChatLineView; started?: number; mayAsk: boolean },
) {
	const section = useRef<HTMLElement>(null);
	const [near, setNear] = useLocalAtom(() => false);
	const [held, setHeld] = useLocalAtom(() => false);
	const step = useDetail(channel.id, "target")?.chat === line.chat;
	useEffect(() => {
		const observer = new IntersectionObserver((entries) => setNear(entries.at(-1)!.isIntersecting), {
			root: section.current!.closest("[data-scroll-stack]"),
			rootMargin: NEAR,
		});
		observer.observe(section.current!);
		return () => observer.disconnect();
	}, []);
	useEffect(() => {
		if (!sought || !active) return;
		// After the tab has taken the keyboard for having been opened.
		const frame = requestAnimationFrame(() => {
			section.current!.scrollIntoView();
			section.current!.querySelector("header")!.focus({ preventScroll: true });
			setHeld(!step);
			onShown();
		});
		return () => cancelAnimationFrame(frame);
	}, [sought, active]);
	useEffect(() => {
		if (!held || !active) return;
		const log = section.current!.closest<HTMLElement>("[data-scroll-stack]")!;
		const observer = new ResizeObserver(() =>
			section.current!.scrollIntoView({ block: section.current!.offsetHeight > log.clientHeight ? "end" : "start" })
		);
		observer.observe(log);
		observer.observe(log.firstElementChild!);
		const release = () => setHeld(false);
		for (const act of ACTS) log.addEventListener(act, release, { capture: true, passive: true });
		return () => {
			observer.disconnect();
			for (const act of ACTS) log.removeEventListener(act, release, { capture: true });
		};
	}, [held, active]);
	return (
		<section ref={section} aria-label={line.name} className="flex flex-col rounded-lg border border-edge bg-card">
			{/* In a narrow pane its second row holds what the agent is doing and its model. */}
			<header
				tabIndex={-1}
				className="sticky top-0 z-30 flex min-h-13 items-center gap-x-2 rounded-t-lg border-b border-border bg-card px-3 py-2 text-ui focus-visible:-outline-offset-2 @max-[35rem]:flex-wrap @max-[35rem]:after:order-1 @max-[35rem]:after:w-full"
			>
				<AgentLine agent={line} heading>
					{(line.state === "running" || line.state === "waiting") && (
						<StopAgent channel={channel.id} chat={line.chat} user={user} mayAsk={mayAsk} />
					)}
				</AgentLine>
			</header>
			{started !== undefined && <p className="px-3 pt-2 text-xs text-muted-foreground">Started {recordTime(started)}</p>}
			<Conversation
				channel={channel}
				channels={channels}
				chat={line.chat}
				user={user}
				onDraftLoaded={NOTHING}
				onOpen={onOpen}
				beside="log"
				work={line.chat === main}
				watched={active && near}
			/>
		</section>
	);
}

/**
 * The channel's work log: a section for the main agent of each chat that planned, then one for each
 * of its builds' agents. Any other chat has one while it is the last asked for.
 */
export function WorkLog({ chat, sought, ...props }: Props) {
	const { channel, user } = props;
	const { builds, info, shared } = useDetails(channel.id);
	const avatar = useAgentAvatar();
	const list = builds?.list ?? [];
	const agents = list.flatMap((build) => build.agents);
	const working = mainLines(list, info?.chats ?? [], avatar).concat(agents.map((agent) => lineView(agent, agents)));
	const other = !builds || working.some((line) => line.chat === chat) ? undefined : info?.chats.find((value) => value.id === chat);
	const lines = other ? [...working, otherLine(other, avatar)] : working;
	return (
		<div role="region" aria-label="Agents" data-scroll-stack className="h-full overflow-y-auto bg-background">
			<div className="utils:max-width flex flex-col gap-4 px-3 pt-4 pb-6">
				{lines.map((line) => (
					<Section
						key={line.chat}
						{...props}
						line={line}
						started={agents.find((agent) => agent.chat === line.chat)?.started}
						sought={sought && line.chat === chat}
						mayAsk={channel.owner === user || shared !== false}
					/>
				))}
			</div>
		</div>
	);
}
