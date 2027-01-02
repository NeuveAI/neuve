import { type ReactNode, type Ref, useEffect, useRef } from "react";

import { buildPathScopes } from "@ace/channel/protocol";
import type { Listing } from "@ace/host/protocol";
import { AgentLine, type AgentLineView, ScrollStack, useScrollStack } from "@ace/ui";
import { useLocalAtom } from "@ace/ui/local-atom";

import { useAgentAvatar } from "../agent-avatar";
import { type ChatLineView, mainLines, otherLine, scopeLines } from "../build-card";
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
	/** The chat the Chat tab shows in full, of which only the steps are shown here. */
	main: number;
	/** Whether the tab is in front. No chat is watched while it is not. */
	active: boolean;
	onOpen: (channel: Listing) => void;
};

const NOTHING = () => {};

/** How far outside the view a section's chat is already watched, so that it has mostly loaded by the time it shows. */
const NEAR = "300px 0px";

/** An agent's line, with `action` before its state, over its work. The line under it lies on its work's first row, or on the frame where there is none. In a narrow pane its second row holds what the agent is doing and its model. */
function Frame({ line, ref, action, children }: { line: AgentLineView; ref?: Ref<HTMLElement>; action?: ReactNode; children?: ReactNode }) {
	return (
		<section ref={ref} aria-label={line.name} className="flex flex-col overflow-clip rounded-[12px] border border-edge bg-card">
			<header
				tabIndex={-1}
				className="sticky top-0 z-30 -mb-px flex min-h-13 items-center gap-x-2 rounded-t-[11px] border-b border-edge bg-card px-3 py-2 text-ui focus-visible:-outline-offset-2 @max-[35rem]:flex-wrap @max-[35rem]:after:order-1 @max-[35rem]:after:w-full"
			>
				<AgentLine agent={line} heading>{action}</AgentLine>
			</header>
			{children}
		</section>
	);
}

/**
 * An agent's line over its own work, which is watched while it is near the view. The line stays in
 * view as the work scrolls by. The section asked for is followed at its end, where the newest work
 * and any request are. One whose step was asked for is left to its chat, which finds the step.
 */
function Section(
	{ line, stoppable, sought, onShown, main, active, mayAsk, channel, channels, user, onOpen }:
		& Omit<Props, "chat">
		& { line: ChatLineView; stoppable: boolean; mayAsk: boolean },
) {
	const section = useRef<HTMLElement>(null);
	const [near, setNear] = useLocalAtom(() => false);
	const stack = useScrollStack()!;
	const target = useDetail(channel.id, "target");
	const step = target?.chat === line.chat ? target.call : undefined;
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
			// A chat that has loaded has found the step by now, and given it the keyboard.
			if (!step || document.activeElement?.closest<HTMLElement>("[data-step]")?.dataset.step !== step) {
				if (step) section.current!.scrollIntoView();
				else stack.follow(section.current!);
				section.current!.querySelector("header")!.focus({ preventScroll: true });
			}
			onShown();
		});
		return () => cancelAnimationFrame(frame);
	}, [sought, active]);
	return (
		<Frame
			ref={section}
			line={line}
			action={stoppable && <span className="mr-1 flex"><StopAgent channel={channel.id} chat={line.chat} user={user} mayAsk={mayAsk} /></span>}
		>
			<Conversation
				channel={channel}
				channels={channels}
				chat={line.chat}
				user={user}
				onDraftLoaded={NOTHING}
				onOpen={onOpen}
				beside={line.chat === main ? "steps" : "log"}
				watched={active && near}
			/>
		</Frame>
	);
}

/**
 * The channel's work log: a section for the main agent of each chat that planned, then one for each
 * of its builds' agents, where a held one has only its line. Any other chat has one while it is the last asked for.
 */
export function WorkLog({ chat, sought, ...props }: Props) {
	const { channel, user } = props;
	const { builds, info, shared } = useDetails(channel.id);
	const avatar = useAgentAvatar();
	const list = builds?.list ?? [];
	const scopes = list.flatMap(buildPathScopes);
	const running = new Set(list.flatMap((build) => build.agents).filter(({ state }) => state === "running" || state === "waiting").map((agent) => agent.chat));
	const working = [...mainLines(list, info?.chats ?? [], avatar), ...list.flatMap((build) => scopeLines(build, scopes))];
	const other = !builds || working.some((line) => line.chat === chat) ? undefined : info?.chats.find((value) => value.id === chat);
	const lines = other ? [...working, otherLine(other, avatar)] : working;
	return (
		<ScrollStack role="region" aria-label="Agents" className="h-full overflow-y-auto bg-background">
			<div className="utils:max-width flex flex-col gap-4 px-3 pt-4 pb-6">
				{lines.map((line, index) => line.chat === undefined ? <Frame key={`held-${index}`} line={line} /> : (
					<Section
						key={line.chat}
						{...props}
						line={{ ...line, chat: line.chat }}
						stoppable={line.role ? running.has(line.chat) : line.state === "running"}
						sought={sought && line.chat === chat}
						mayAsk={channel.owner === user || shared !== false}
					/>
				))}
			</div>
		</ScrollStack>
	);
}
