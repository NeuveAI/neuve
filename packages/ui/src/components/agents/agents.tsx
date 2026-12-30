import { type ComponentType, createContext, type CSSProperties, type ReactNode, use } from "react";

import {
	IconCircleCheck,
	IconCircleDashed,
	IconCircleX,
	IconCode,
	IconEye,
	IconHand,
	IconHourglass,
	IconMerge,
	IconStop,
} from "../../icons";
import { Spinner } from "../../ui/spinner";
import { cn } from "../../lib/utils";
import type { AgentLineView, AgentRole } from "../../types";

type Icon = ComponentType<{ className?: string }>;

/**
 * A build's agent's state, with `waiting` for an open question. Its run ends `done` after every
 * exchange, which says nothing of the work, so it is muted; `landed` is its work merged into the
 * plan's branch, drawn as a merge is. Only a subagent is ever `not run`: its call never began.
 */
export const AGENT_STATE_ICONS: Record<AgentLineView["state"] | "not run", [Icon, string]> = {
	held: [IconHourglass, "text-muted-foreground"],
	queued: [IconCircleDashed, "text-muted-foreground"],
	running: [Spinner, "text-muted-foreground"],
	waiting: [IconHand, "text-person"],
	done: [IconCircleCheck, "text-muted-foreground"],
	landed: [IconMerge, "text-merged"],
	failed: [IconCircleX, "text-destructive"],
	stopped: [IconStop, "text-muted-foreground"],
	"not run": [IconCircleDashed, "text-muted-foreground"],
};

/** A subagent's `done` is the answer its call returned, so it keeps the success tone. None is ever held, so one in the queue takes that shape, and only one not run is dashed. */
export const SUBAGENT_STATE_ICONS = { ...AGENT_STATE_ICONS, queued: AGENT_STATE_ICONS.held, done: [IconCircleCheck, "text-success"] } satisfies typeof AGENT_STATE_ICONS;

/** A state's icon and its word, which a `plain` line only reads out. */
function AgentState({ state, plain }: { state: AgentLineView["state"]; plain?: boolean }) {
	const [Icon, color] = AGENT_STATE_ICONS[state];
	if (plain) {
		return (
			<span className="inline-flex shrink-0" role="img" aria-label={state}>
				<Icon className={cn("size-3.5", color)} aria-hidden />
			</span>
		);
	}
	return (
		<span className="inline-flex shrink-0 items-center gap-1 text-xs font-medium">
			<Icon className={cn("size-3.5", color)} aria-hidden />
			<span className="inline-block first-letter:uppercase">{state}</span>
		</span>
	);
}

const ROLES: Record<AgentRole, Icon> = { implementer: IconCode, reviewer: IconEye };

/** A role's avatar, in the tone of a person's initials, which an agent's messages carry instead. */
export function RoleAvatar(
	{ role, size, className, style }: { role: AgentRole; size: number; className?: string; style?: CSSProperties },
) {
	const Icon = ROLES[role];
	return (
		<span
			aria-hidden
			className={cn("grid shrink-0 place-items-center rounded-full bg-muted text-muted-foreground", className)}
			style={{ inlineSize: size, blockSize: size, ...style }}
		>
			<Icon className="size-[55%]" />
		</span>
	);
}

/**
 * An agent's name and what it says it is doing, isolated so neither can reorder the other. The name
 * comes first and truncates only before the line's model and effort, which always show in full. What
 * it is doing is only read out where the name leaves it under 4rem.
 */
function AgentLabel({ agent }: { agent: Pick<AgentLineView, "name" | "caption"> }) {
	return (
		<span className="flex h-lh min-w-0 flex-1 flex-wrap gap-x-2 overflow-hidden">
			<bdi className="max-w-full truncate font-medium">{agent.name}</bdi>
			{agent.caption && <bdi className="min-w-0 grow basis-16 truncate text-muted-foreground">{agent.caption}</bdi>}
		</span>
	);
}

/**
 * The model and effort an agent's chat runs on, as the app draws them on its line; `plain` where
 * the line is itself a control, as in the mention list.
 */
const AgentModelContext = createContext<((chat: number, plain?: boolean) => ReactNode) | null>(null);
export const AgentModelProvider = AgentModelContext.Provider;

/** An agent's line, the same wherever it is listed: the work log, the build's card and the mention list. */
export function AgentLine({ agent, plain }: { agent: AgentLineView; plain?: boolean }) {
	let model = use(AgentModelContext);
	return (
		<>
			{agent.role
				? <RoleAvatar role={agent.role} size={20} />
				: <img className="size-5 shrink-0 rounded-full object-cover" src={agent.avatar} alt="" />}
			<AgentLabel agent={agent} />
			<span className="ml-auto flex shrink-0 items-center gap-2">
				{agent.chat !== undefined && model?.(agent.chat, plain)}
				<AgentState state={agent.state} plain={plain} />
			</span>
		</>
	);
}
