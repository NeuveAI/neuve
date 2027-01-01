import {
	type ComponentType,
	type ReactNode,
	useId,
	useLayoutEffect,
	useRef,
} from "react";

import { useLocalAtom } from "../../hooks/use-local-atom";
import {
	IconBranch,
	IconChecklist,
	IconChevronDown,
	IconCircleDashed,
	IconExternal,
	IconFileDiff,
	IconGlobe,
	IconHand,
	IconIssue,
	IconPullRequest,
	IconX,
} from "../../icons";
import { reviewPath, useReviewOpen } from "../../lib/review-link";
import { cn } from "../../lib/utils";
import { Button } from "../../ui/button";
import { type Check, CHECK_ICONS, checkSummary, sortChecks } from "../checks/checks";
import { type GitAction, GitActionButton, useGitKeyboard } from "../git-action";
import { PullIcon, pullName, type PullState } from "../pull-state";
import { AGENT_STATE_ICONS, SUBAGENT_STATE_ICONS } from "../agents/agents";
import { LaneGlyph, REVIEW_LANE_COLORS } from "../requests/review";

type DetailsCheck = Check;
type DetailsPull = {
	number: number;
	title: string;
	url: string;
	state: PullState;
	checks: DetailsCheck[];
};
export type DetailsSubagent = {
	id: string;
	task: string;
	model?: string;
	state: "queued" | "running" | "waiting" | "done" | "failed" | "stopped" | "not run";
	/** Opens where the agent's work is read, such as a build's agent on the work log. */
	open?: () => void;
};
/** One of the channel's plans: its branch, its pull request, and its newest Neuve review. */
export type DetailsPlan = {
	id: string;
	title: string;
	/** What it waits for before it is built. */
	note?: string;
	branch?: string;
	pull?: DetailsPull;
	/** Shows the plan. */
	open?: () => void;
	/** Units needing a person in the plan's newest finished review, and its batch on the desk. */
	review?: { humanRequired: number; desk: string | null };
};
export type DetailsLink = { url: string; label: string; kind: "issue" | "pull" | "web" };
export type DetailsFact = { label: string; value: string; title?: string };
type Icon = ComponentType<{ className?: string }>;
/** One group's totals, such as committed or untracked files; ungrouped totals omit `group`. */
export type DetailsChanges = {
	group?: string;
	adds: number;
	dels: number;
	files: number;
	/** Whether `adds` and `dels` are known; untracked directories and binary files have none. */
	lines: boolean;
};

type SessionDetailsViewProps = {
	summary?: string;
	/** Totals for the chat's work, one per group the Diff shows; absent until first checked. */
	changes?: DetailsChanges[];
	branch?: string;
	/** `null` once looked up and none exists; absent while unknown or unavailable. */
	pull?: DetailsPull | null;
	subagents?: DetailsSubagent[];
	/** The channel's plans, newest first. */
	plans?: DetailsPlan[];
	/** The builds' agents, each opening its own work on the work log. */
	workers?: DetailsSubagent[];
	links?: DetailsLink[];
	facts?: DetailsFact[];
	/** A line under the facts, such as what the channel depends on. */
	note?: string;
	onDiff?: () => void;
	/** Opens a pull request; it takes the place of "No pull request" while one could be opened. */
	create?: GitAction;
	/** Rows after the pull request, each offered only while it can be taken. */
	actions?: GitAction[];
	onClose: () => void;
};

const LINKS = 5;
const ROW =
	"-mx-2 flex min-h-7 min-w-0 items-center gap-2 rounded-md px-2 py-0.5 text-left text-ui text-foreground -outline-offset-2 transition-colors";
const ACTIVE = "touch:min-h-touch hover:bg-(--nv-select)";
const GLYPH = "size-3.5 shrink-0";

/** An agent's state where only its icon says it. */
const STATE_ICONS = {
	...AGENT_STATE_ICONS,
	waiting: [IconHand, "text-warning-strong"],
	stopped: [IconCircleDashed, "text-muted-foreground"],
} satisfies typeof AGENT_STATE_ICONS;

const LINK_ICONS: Record<DetailsLink["kind"], Icon> = {
	issue: IconIssue,
	pull: IconPullRequest,
	web: IconGlobe,
};

function Section({ title, children }: { title: string; children: ReactNode }) {
	return (
		<section className="flex min-w-0 flex-col gap-0.5 border-t pt-3">
			<h3 className="mb-0.5 text-xs/[18px] font-semibold text-muted-foreground">{title}</h3>
			{children}
		</section>
	);
}

/** Agents with their state, each opening where its work is read when it can. */
function Agents(
	{ title, agents, icons }: { title: string; agents?: DetailsSubagent[]; icons: typeof AGENT_STATE_ICONS },
) {
	if (!agents?.length) return null;
	return (
		<Section title={title}>
			{agents.map((agent) => {
				const [Icon, color] = icons[agent.state];
				const Row = agent.open ? "button" : "div";
				return (
					<Row
						key={agent.id}
						{...(agent.open ? { type: "button" as const, onClick: agent.open } : {})}
						className={cn(ROW, agent.open && ACTIVE)}
						title={agent.task}
						aria-label={`${agent.state}: ${agent.task}`}
					>
						<Icon className={cn(GLYPH, color)} aria-hidden />
						<bdi className="min-w-0 flex-1 truncate">{agent.task}</bdi>
						{agent.model && (
							<span className="max-w-[40%] shrink-0 truncate text-xs text-muted-foreground">
								{agent.model}
							</span>
						)}
					</Row>
				);
			})}
		</Section>
	);
}

function External(
	{ href, label, children }: { href: string; label?: string; children: ReactNode },
) {
	// A review served from this origin opens in the channel's Review tab rather than the browser.
	const open = useReviewOpen();
	const review = open ? reviewPath(href) : undefined;
	return (
		<a
			href={href}
			target="_blank"
			rel="noopener noreferrer"
			aria-label={label}
			title={href}
			className={cn(ROW, ACTIVE, "group/row")}
			onClick={open && review
				? (event) => {
					if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
						return;
					}
					event.preventDefault();
					open(review);
				}
				: undefined}
		>
			{children}
			{!review && (
				<IconExternal
					className="ml-auto size-3 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover/row:opacity-100 group-focus-visible/row:opacity-100"
					aria-hidden
				/>
			)}
		</a>
	);
}

function Changes({ changes, onDiff }: { changes: DetailsChanges; onDiff?: () => void }) {
	const name = changes.group || "Changes";
	const files = `${changes.files.toLocaleString()} ${changes.files === 1 ? "file" : "files"}`;
	const adds = `${changes.adds} ${changes.adds === 1 ? "addition" : "additions"}`;
	const dels = `${changes.dels} ${changes.dels === 1 ? "deletion" : "deletions"}`;
	const label = changes.lines ? `${name}: ${files}, ${adds}, ${dels}` : `${name}: ${files}`;
	const content = (
		<>
			<IconFileDiff className={cn(GLYPH, "text-muted-foreground")} aria-hidden />
			<span className="min-w-0 truncate">{name}</span>
			<span className="ml-auto flex shrink-0 gap-1.5 text-xs/5 font-medium tabular-nums">
				{changes.group && <span className="font-normal text-muted-foreground">{files}</span>}
				{changes.lines && (
					<>
						<span className="text-success">+{changes.adds.toLocaleString()}</span>
						<span className="text-destructive">−{changes.dels.toLocaleString()}</span>
					</>
				)}
			</span>
		</>
	);
	if (!onDiff) {
		return <div className={ROW} aria-label={label}>{content}</div>;
	}
	return (
		<button type="button" className={cn(ROW, ACTIVE)} aria-label={label} onClick={onDiff}>
			{content}
		</button>
	);
}

/** The checks' summary, opening to each check; it opens on its own once any check fails. */
function Checks({ checks, summary: [Icon, color, label] }: {
	checks: DetailsCheck[];
	summary: [Icon, string, string];
}) {
	const id = useId();
	const [open, setOpen] = useLocalAtom(() => checks.some((check) => check.state === "failed"));
	return (
		<>
			<button
				type="button"
				className={cn(ROW, ACTIVE)}
				aria-expanded={open}
				aria-controls={id}
				onClick={() => setOpen(!open)}
			>
				<Icon className={cn(GLYPH, color)} aria-hidden />
				<span className="min-w-0 truncate">{label}</span>
				<IconChevronDown
					className={cn(
						"ml-auto size-3 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none",
						open && "rotate-180",
					)}
					aria-hidden
				/>
			</button>
			{open && (
				<div id={id} className="flex min-w-0 flex-col pl-5.5">
					{sortChecks(checks).map((check) => {
						const [State, tone] = CHECK_ICONS[check.state];
						const content = (
							<>
								<State className={cn(GLYPH, tone)} aria-hidden />
								<span className="min-w-0 truncate">{check.name}</span>
							</>
						);
						const name = `${check.name}: ${check.state}`;
						// GitHub can list several checks under one URL, such as codecov/patch and codecov/project.
						const key = `${check.name}\0${check.url}`;
						return check.url
							? (
								<External key={key} href={check.url} label={name}>
									{content}
								</External>
							)
							: <div key={key} className={ROW} aria-label={name}>{content}</div>;
					})}
				</div>
			)}
		</>
	);
}

/** Clamped to four lines, with Show more only while the text doesn't fit. */
function Summary({ text }: { text: string }) {
	const [open, setOpen] = useLocalAtom(() => false);
	const [long, setLong] = useLocalAtom(() => false);
	const ref = useRef<HTMLParagraphElement>(null);
	useLayoutEffect(() => {
		const node = ref.current;
		if (!node || open) return;
		const measure = () => setLong(node.scrollHeight > node.clientHeight);
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(node);
		return () => observer.disconnect();
	}, [text, open]);
	return (
		<>
			<p
				ref={ref}
				className={cn(
					"text-ui text-pretty whitespace-pre-wrap break-words text-foreground",
					!open && "line-clamp-4",
				)}
			>
				{text}
			</p>
			{(long || open) && (
				<button
					type="button"
					aria-expanded={open}
					className="-ml-1.5 min-h-6 self-start touch:min-h-touch touch:min-w-touch rounded-sm px-1.5 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
					onClick={() => setOpen(!open)}
				>
					{open ? "Show less" : "Show more"}
				</button>
			)}
		</>
	);
}

/** A pull request and its checks; under its plan's title, by its number alone. */
function Pull({ pull, titled = true }: { pull: DetailsPull; titled?: boolean }) {
	const failed = pull.checks.some((check) => check.state === "failed");
	// A closed pull request's checks are history; only live ones say anything about the branch.
	const summary = pull.state === "open" || pull.state === "draft"
		? checkSummary(pull.checks)
		: undefined;
	return (
		<>
			<External href={pull.url} label={pullName({ ...pull, title: titled ? pull.title : undefined })}>
				<PullIcon state={pull.state} />
				{titled && <span className="min-w-0 truncate">{pull.title}</span>}
				<span className={"shrink-0 text-muted-foreground tabular-nums"}>#{pull.number}</span>
			</External>
			{summary && (
				<Checks
					key={failed ? "failed" : "passing"}
					checks={pull.checks}
					summary={summary}
				/>
			)}
		</>
	);
}

/** How many units of a finished review need a person, as the build card and the plans say it. */
export function needPerson(count: number): string {
	if (count === 0) return "No units need a person";
	return count === 1 ? "1 unit needs a person" : `${count} units need a person`;
}

/** Each plan under its title: its branch, its pull request with its checks, and its review's units. */
function Plans({ plans }: { plans?: DetailsPlan[] }) {
	if (!plans?.length) return null;
	return (
		<Section title="Plans">
			{plans.map((plan) => (
				<div key={plan.id} className={cn("flex min-w-0 flex-col gap-0.5", REVIEW_LANE_COLORS)}>
					<PlanTitle plan={plan} />
					{plan.note && (
						<div className={ROW}>
							<IconCircleDashed className={cn(GLYPH, "text-muted-foreground")} aria-hidden />
							<span>{plan.note}</span>
						</div>
					)}
					{plan.branch && (
						<div className={ROW} title={plan.branch}>
							<IconBranch className={cn(GLYPH, "text-muted-foreground")} aria-hidden />
							<span className="min-w-0 truncate font-mono text-xs/5">{plan.branch}</span>
						</div>
					)}
					{plan.pull && <Pull pull={plan.pull} titled={false} />}
					{plan.review && <PlanReview review={plan.review} />}
				</div>
			))}
		</Section>
	);
}

function PlanTitle({ plan: { title, open } }: { plan: DetailsPlan }) {
	const Row = open ? "button" : "div";
	return (
		<Row
			{...(open ? { type: "button" as const, onClick: open } : {})}
			className={cn(ROW, "font-medium", open && ACTIVE)}
			title={title}
		>
			<IconChecklist className={cn(GLYPH, "text-muted-foreground")} aria-hidden />
			<bdi className="min-w-0 truncate">{title}</bdi>
		</Row>
	);
}

function PlanReview({ review }: { review: NonNullable<DetailsPlan["review"]> }) {
	const count = review.humanRequired;
	const content = (
		<>
			<span className="grid size-3.5 shrink-0 place-items-center">
				<LaneGlyph shape={count > 0 ? "required" : "agentic"} />
			</span>
			<span className={cn("min-w-0 truncate", count > 0 && "font-medium text-person")}>
				{needPerson(count)}
			</span>
		</>
	);
	return review.desk
		? <External href={review.desk} label={`${needPerson(count)}, open review desk`}>{content}</External>
		: <div className={ROW}>{content}</div>;
}

/**
 * Details of one channel. Each part shows once its data is known, so a channel with no work yet
 * shows only what exists.
 */
export function SessionDetailsView(
	{
		summary,
		changes,
		branch,
		pull,
		subagents,
		plans,
		workers,
		links,
		facts,
		note,
		onDiff,
		create,
		actions = [],
		onClose,
	}: SessionDetailsViewProps,
) {
	const [all, setAll] = useLocalAtom(() => false);
	const shown = all ? links : links?.slice(0, LINKS);
	const keyboard = useGitKeyboard<HTMLElement>();
	return (
		<aside
			aria-label="Channel details"
			className="flex h-full w-full min-w-0 max-w-full flex-col gap-3 overflow-y-auto px-4 pt-2 pb-6 [--merged:light-dark(#7a52b8,var(--nv-merged))]"
		>
			<section className="flex min-w-0 flex-col gap-0.5">
				<div className="flex min-w-0 items-center justify-between gap-2">
					<h2 className="text-xs/[18px] font-semibold text-muted-foreground">Summary</h2>
					<Button
						type="button"
						variant="ghost"
						size="icon-sm"
						className="-mr-1.5 size-6.5 text-muted-foreground"
						aria-label="Close details sidebar"
						onClick={onClose}
					>
						<IconX aria-hidden />
					</Button>
				</div>
				<Summary text={summary || "No summary yet."} />
			</section>

			{(changes || branch || pull !== undefined) && (
				<section {...keyboard} className="flex min-w-0 flex-col gap-0.5 border-t pt-3">
					{changes?.map((value) => (
						<Changes key={value.group || ""} changes={value} onDiff={onDiff} />
					))}
					{branch && (
						<div className={ROW} title={branch}>
							<IconBranch className={cn(GLYPH, "text-muted-foreground")} aria-hidden />
							<span className="min-w-0 truncate font-mono text-xs/5">{branch}</span>
						</div>
					)}
					{pull && <Pull pull={pull} />}
					{pull === null && !create && (
						<div className={ROW}>
							<IconPullRequest className={cn(GLYPH, "text-muted-foreground")} aria-hidden />
							<span className="min-w-0 truncate">No pull request</span>
						</div>
					)}
					{(create ? [create, ...actions] : actions).map((action) => (
						<GitActionButton
							key={action.id}
							action={action}
							variant="ghost"
							className="-mx-2 w-[calc(100%+1rem)]"
							primaryClassName="h-7 min-w-0 flex-1 justify-start gap-2 px-2 text-ui font-normal hover:bg-(--nv-select)"
							triggerClassName="h-7 w-7 px-0 hover:bg-(--nv-select)"
						/>
					))}
				</section>
			)}

			<Agents title="Subagents" agents={subagents} icons={{ ...STATE_ICONS, done: SUBAGENT_STATE_ICONS.done }} />
			<Plans plans={plans} />
			<Agents title="Agents" agents={workers} icons={STATE_ICONS} />

			{shown && shown.length > 0 && (
				<Section title="Links">
					{shown.map((link) => {
						const Icon = LINK_ICONS[link.kind];
						return (
							<External key={link.url} href={link.url}>
								<Icon className={cn(GLYPH, "text-muted-foreground")} aria-hidden />
								<span className="min-w-0 truncate">{link.label}</span>
							</External>
						);
					})}
					{links!.length > LINKS && (
						<button
							type="button"
							className={cn(ROW, ACTIVE)}
							aria-expanded={all}
							onClick={() => setAll(!all)}
						>
							<span className={GLYPH} aria-hidden />
							{all ? "Show fewer" : `Show all ${links!.length}`}
						</button>
					)}
				</Section>
			)}

			{facts && facts.length > 0 && (
				<Section title="Channel">
					<dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-xs/5">
						{facts.map((fact) => (
							<div key={fact.label} className="contents">
								<dt className="text-muted-foreground">{fact.label}</dt>
								{/* A value its title repeats ends in an ellipsis; any other is only here, so it wraps. */}
								<dd
									className={cn("min-w-0 text-right tabular-nums", fact.title?.includes(fact.value) ? "truncate" : "break-words")}
									title={fact.title}
								>
									{fact.value}
								</dd>
							</div>
						))}
					</dl>
					{note && <p className="mt-2 text-xs/[18px] text-pretty text-muted-foreground">{note}</p>}
				</Section>
			)}
		</aside>
	);
}
