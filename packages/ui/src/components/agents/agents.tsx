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
	IconCircleStop,
} from "../../icons";
import { controlHeight } from "../../lib/control-height";
import { Spinner } from "../../ui/spinner";
import { cn } from "../../lib/utils";
import type { AgentLineView, AgentRole } from "../../types";

type Icon = ComponentType<{ className?: string }>;

/**
 * A build's agent's state, with `waiting` for an open question. Its run ends `done` after every
 * exchange, which says nothing of the work, so it is muted; `landed` is its work merged into the
 * plan's branch. Only a subagent is ever `not run`: its call never began.
 */
export const AGENT_STATE_ICONS: Record<AgentLineView["state"] | "not run", [Icon, string]> = {
	held: [IconHourglass, "text-muted-foreground"],
	queued: [IconCircleDashed, "text-muted-foreground"],
	running: [Spinner, "text-muted-foreground"],
	waiting: [IconHand, "text-person"],
	awaiting: [IconHourglass, "text-muted-foreground"],
	done: [IconCircleCheck, "text-muted-foreground"],
	landed: [IconMerge, "text-muted-foreground"],
	failed: [IconCircleX, "text-destructive"],
	stopped: [IconCircleStop, "text-muted-foreground"],
	"not run": [IconCircleDashed, "text-muted-foreground"],
};

/** A subagent's `done` is the answer its call returned, so it keeps the success tone. */
export const SUBAGENT_STATE_ICONS = { ...AGENT_STATE_ICONS, done: [IconCircleCheck, "text-success"] } satisfies typeof AGENT_STATE_ICONS;

/** A state's icon and its word, which a `plain` line only reads out. */
function AgentState({ state, plain, className = "size-3.5" }: { state: AgentLineView["state"]; plain?: boolean; className?: string }) {
	const [Icon, color] = AGENT_STATE_ICONS[state];
	const word = state === "awaiting" ? "waiting" : state;
	if (plain) {
		return (
			<span className="inline-flex shrink-0" role="img" aria-label={word}>
				<Icon className={cn(className, color)} aria-hidden />
			</span>
		);
	}
	return (
		<span className={cn("ml-auto inline-flex shrink-0 items-center gap-1.25 text-ui/4.5", state === "failed" && "font-semibold text-destructive")}>
			<Icon className={cn("size-3.5", state === "waiting" && color)} aria-hidden />
			<span className="inline-block first-letter:uppercase">{word}</span>
		</span>
	);
}

const ROLES: Record<AgentRole, Icon> = { implementer: IconCode, reviewer: IconEye };

/** A role's avatar, on the ground of a person's initials, which an agent's messages carry instead. */
export function RoleAvatar(
	{ role, size, className, style }: { role: AgentRole; size: number; className?: string; style?: CSSProperties },
) {
	const Icon = ROLES[role];
	return (
		<span
			aria-hidden
			className={cn("grid shrink-0 place-items-center rounded-full bg-(--face-3) text-foreground", className)}
			style={{ inlineSize: size, blockSize: size, ...style }}
		>
			<Icon className={size < 24 ? "size-3" : "size-4"} />
		</span>
	);
}

/**
 * An agent's name and what it says it is doing, isolated so neither can reorder the other. The name
 * comes first and truncates only before the line's model and effort, which always show in full. What
 * it is doing is only read out where the name leaves it under 2rem.
 */
function AgentLabel({ agent, heading }: { agent: Pick<AgentLineView, "name" | "caption" | "state">; heading?: boolean }) {
	if (heading) {
		return (
			<span className="flex min-w-0 grow items-baseline gap-x-2 @max-[35rem]:contents">
				<h2 title={agent.name} className="text-[15px]/5.5 font-semibold wrap-anywhere @max-[35rem]:min-w-12 @max-[35rem]:max-w-[calc(100%-1.75rem)] @max-[35rem]:grow @max-[35rem]:basis-0 @max-[35rem]:overflow-hidden @max-[35rem]:text-ellipsis @max-[35rem]:wrap-normal"><bdi>{agent.name}</bdi></h2>
				{agent.caption && (
					<bdi className={cn("min-w-0 grow basis-16 truncate @max-[35rem]:order-2 @max-[35rem]:basis-0 @max-[35rem]:pl-7", agent.state === "failed" ? "text-destructive" : "text-muted-foreground")}>{agent.caption}</bdi>
				)}
			</span>
		);
	}
	return (
		<span className="flex h-lh min-w-0 flex-1 flex-wrap gap-x-2.5 overflow-hidden">
			<bdi className="max-w-full truncate font-medium">{agent.name}</bdi>
			{agent.caption && <bdi className={cn("min-w-0 grow basis-8 truncate", agent.state === "waiting" ? "text-person" : "text-muted-foreground")}>{agent.caption}</bdi>}
		</span>
	);
}

/**
 * The model and effort an agent's chat runs on, as the app draws them on its line; `plain` where
 * the line is itself a control, as in the mention list.
 */
const AgentModelContext = createContext<((chat: number, plain?: boolean) => ReactNode) | null>(null);
export const AgentModelProvider = AgentModelContext.Provider;

const ROW = 36;
/** The model and effort's own line in a narrow card, and what is around the two lines. */
const MODEL_LINE = 26;
const TWO_LINES_PAD = 4;
/** How narrow a card is for an agent's model and effort to go under its name. */
const NARROW = 440;

/** Whether an agent's model goes under its name in a card of `width`. A held agent has none yet. */
const twoLines = (agent: AgentLineView, width: number) => width <= NARROW && agent.chat !== undefined;

/** The height of an agent's row in a card of `width`. */
export function agentRowHeight(agent: AgentLineView, width: number) {
	return controlHeight(ROW) + (twoLines(agent, width) ? controlHeight(MODEL_LINE) + TWO_LINES_PAD * 2 : 0);
}

/** An agent's row in its build's card of `width`. A press on its name opens its work; its state shows as an icon. */
export function AgentRow({ agent, width, onOpen }: { agent: AgentLineView; width: number; onOpen: () => void }) {
	let model = use(AgentModelContext);
	let narrow = twoLines(agent, width);
	return (
		<li
			className={cn("flex min-w-0 items-center gap-x-2.5 pr-1.5", narrow && "flex-wrap content-start")}
			style={{ blockSize: agentRowHeight(agent, width), paddingBlock: narrow ? TWO_LINES_PAD : undefined }}
		>
			<button
				type="button"
				aria-label={`Open ${agent.name} in the work log`}
				className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-md px-1.5 text-start -outline-offset-2 hover:bg-muted"
				style={{ blockSize: controlHeight(ROW) }}
				onClick={onOpen}
			>
				<RoleAvatar role={agent.role ?? "implementer"} size={20} />
				<AgentLabel agent={agent.caption === undefined && agent.state === "queued" ? { ...agent, caption: "Queued" } : agent} />
			</button>
			<span className={cn("flex", narrow ? "order-last basis-full pl-9" : "shrink-0")}>{agent.chat !== undefined && model?.(agent.chat)}</span>
			<AgentState state={agent.state} plain className="size-4" />
		</li>
	);
}

/**
 * An agent's line in the work log and the mention list. As the `heading` of its work it says its
 * whole name, on more lines where it must, with `children` before its state. In a heading narrower than 35rem a word too
 * long for the room beside those is cut, and what it is doing and its model go after what the heading orders first.
 */
export function AgentLine({ agent, plain, heading, children }: { agent: AgentLineView; plain?: boolean; heading?: boolean; children?: ReactNode }) {
	let model = use(AgentModelContext);
	return (
		<>
			{agent.role
				? <RoleAvatar role={agent.role} size={20} />
				: <img className="size-5 shrink-0 rounded-full object-cover" src={agent.avatar} alt="" />}
			<AgentLabel agent={agent} heading={heading} />
			<span className={cn("ml-auto flex shrink-0 items-center gap-2", heading && "@max-[35rem]:contents")}>
				{heading
					? <span className="ml-auto shrink-0 @max-[35rem]:order-2">{agent.chat !== undefined && model?.(agent.chat)}</span>
					: agent.chat !== undefined && model?.(agent.chat, plain)}
				{children}
				<AgentState state={agent.state} plain={plain} />
			</span>
		</>
	);
}
