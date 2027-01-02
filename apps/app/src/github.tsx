import { useEffect, useId, useRef, useSyncExternalStore } from "react";

import type { GithubFilter, GithubItem, GithubKind, GithubList } from "@ace/channel/protocol";
import type { GitHubExternalRef, ReviewReceipt } from "@ace/host/extension-protocol";
import { checkoutId, type Listing } from "@ace/host/protocol";
import {
	Alert,
	AlertDescription,
	Button,
	buttonVariants,
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
	Input,
	pressOnce,
	ProjectSidebar,
	PULL_ICONS,
	reviewPath,
	type SessionSidebarRepo,
	useLayoutLeft,
	useLocalStorage,
	toast,
	useMedia,
	Spinner,
} from "@ace/ui";
import {
	IconCircleCheck,
	IconExternal,
	IconHash,
	IconIssue,
	IconListTree,
	IconRotate,
	IconSearch,
	IconX,
} from "@ace/ui/icons";
import { useLocalAtom } from "@ace/ui/local-atom";
import { recordTime } from "@ace/ui/time";

import { AGENT_ALIAS } from "./agent-mention";
import { type Query, useGithub } from "./github-cache";
import { host } from "./host";
import { ListToggle } from "./layout/bar";
import { githubReturnList, githubReturnQuery, type GithubReturnTarget } from "./github-return";
import type { AppProject } from "./projects";
import { openReviewWhenShown, reviewChannel } from "./review-destination";
import { channelOn, itemRef } from "./work";

const NAMES = { issues: "Issues", prs: "Pull requests" };

type Filter = { state: GithubFilter; search: string; limit: number };
const DEFAULT_FILTER: Filter = { state: "open", search: "", limit: 50 };

const ISSUE_ICONS = {
	open: [IconIssue, "text-accent"],
	closed: [IconCircleCheck, "text-(--nv-merged)"],
} as const;

function useGithubFilter(kind: GithubKind, project: AppProject) {
	return useLocalStorage<Filter>(
		`ace:github-filter:${host.url}:${checkoutId(project.host, project.path)}:${kind}`,
		DEFAULT_FILTER,
	);
}

export function GithubSidebar(
	{ kind, project, repos, connected, onProject, onRemove, onOpen, onClone, onClearTarget }: {
		kind: GithubKind;
		project: AppProject;
		repos: SessionSidebarRepo[];
		connected: boolean;
		onProject: (id: string) => void;
		onRemove: (repo: SessionSidebarRepo) => void;
		onOpen: () => void;
		onClone: () => void;
		onClearTarget?: () => void;
	},
) {
	const [filter, setFilter] = useGithubFilter(kind, project);
	const left = useLayoutLeft();
	const phone = useMedia("(width < 40rem)");
	return (
		<ProjectSidebar
			className="min-h-0 w-full min-w-0 flex-1 bg-transparent"
			projectName={project.label}
			repos={repos}
			selectedRepoId={project.id}
			onRepoChange={(repo) => onProject(repo.id)}
			onRepoRemove={onRemove}
			onAddRepo={connected ? onOpen : undefined}
			onCloneRepo={connected ? onClone : undefined}
		>
			<h2 className="px-2.5 pt-1.5 pb-1 text-xs font-semibold text-muted-foreground">{NAMES[kind]}</h2>
			<nav className="flex flex-col gap-0.5 px-0.5" aria-label={`${NAMES[kind]} state`}>
				{(["open", "closed", "all"] as const).map((state) => {
					const Icon = state === "all" ? IconListTree : (kind === "prs" ? PULL_ICONS : ISSUE_ICONS)[state][0];
					return (
						<Button
							key={state}
							variant="ghost"
							className="h-7.5 justify-start gap-2.5 text-sm font-[450] not-aria-pressed:hover:bg-sidebar-hover aria-pressed:selected-surface aria-pressed:bg-background"
							aria-pressed={filter.state === state}
							onClick={() => {
								setFilter({ ...filter, state, limit: 50 });
								onClearTarget?.();
								if (phone) left.setOpen(false);
							}}
						>
							<Icon className="size-4 text-muted-foreground group-aria-pressed/button:text-foreground" aria-hidden />
							{state[0]!.toUpperCase() + state.slice(1)}
						</Button>
					);
				})}
			</nav>
		</ProjectSidebar>
	);
}

/** An item's state at the start of its row. A draft has an open one's shape, as the row says "draft" in words. */
export function StateIcon({ item }: { item: Pick<GithubItem, "kind" | "state"> }) {
	const [Icon, color] = item.kind === "issues"
		? ISSUE_ICONS[item.state === "closed" ? "closed" : "open"]
		: item.state === "open" || item.state === "draft"
		? [PULL_ICONS.open[0], item.state === "open" ? ISSUE_ICONS.open[1] : PULL_ICONS.draft[1]]
		: PULL_ICONS[item.state];
	return <Icon className={`size-4 shrink-0 ${color}`} aria-hidden />;
}

function Notice({ error, loading, empty, onRetry }: {
	error?: string;
	loading?: boolean;
	empty: string;
	onRetry: () => void;
}) {
	return (
		<div
			className="mt-3 flex min-h-60 flex-col items-center justify-center gap-2 px-6 py-8 text-center text-ui text-muted-foreground"
			role={error ? "alert" : "status"}
		>
			{loading && !error && <Spinner className="size-6" />}
			<p>{error || (loading ? "Loading from GitHub…" : empty)}</p>
			{error && <Button variant="outline" size="sm" className="mt-1 text-foreground" onClick={onRetry}>Try again</Button>}
		</div>
	);
}

function Refresh({ loading, onClick }: { loading: boolean; onClick: () => void }) {
	return (
		<Button
			variant="ghost"
			size="icon-sm"
			className="size-6.5 text-muted-foreground"
			aria-label="Refresh from GitHub"
			disabled={loading}
			focusableWhenDisabled
			onKeyDown={pressOnce}
			onClick={onClick}
		>
			{loading ? <Spinner /> : <IconRotate aria-hidden />}
		</Button>
	);
}

function Labels({ labels }: Pick<GithubItem, "labels">) {
	return labels.map((label) => (
		<span
			key={label.name}
			className="inline-flex h-5 max-w-[min(12rem,100%)] items-center gap-1.25 rounded-full border border-border bg-card px-2 text-xs"
		>
			<span
				className="size-2 shrink-0 rounded-full"
				style={{ backgroundColor: `#${label.color}` }}
			/>
			<span className="truncate">{label.name}</span>
		</span>
	));
}

const ULID = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** Records' references are ULIDs, so each one carries the moment Records accepted the review. */
function accepted(reference: string): string | undefined {
	if (!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(reference)) return;
	let time = 0;
	for (const char of reference.slice(0, 10)) time = time * 32 + ULID.indexOf(char);
	return recordTime(time);
}

/** A few rows read at once, so a long list neither floods the host nor waits on one slow read. */
const READERS = 4;
let readers = 0;
const waiting: (() => void)[] = [];
async function slot<T>(run: () => Promise<T>): Promise<T> {
	if (readers >= READERS) await new Promise<void>((resolve) => waiting.push(resolve));
	readers++;
	try {
		return await run();
	} finally {
		readers--;
		waiting.shift()?.();
	}
}

/** One row's Records reviews, newest first. */
function useItemReviews(project: string, item: GitHubExternalRef) {
	const status = useSyncExternalStore(host.subscribe, () => host.status);
	const [receipts, setReceipts] = useLocalAtom<ReviewReceipt[] | undefined>(() => undefined);
	const [error, setError] = useLocalAtom<string | undefined>(() => undefined);
	const [version, setVersion] = useLocalAtom(() => 0);
	const key = `${project}:${item.repo}:${item.kind}:${item.number}`;
	useEffect(() => {
		if (status !== "open") return;
		let active = true;
		void slot(async () => {
			if (!active) return;
			try {
				const value = await host.request<ReviewReceipt[]>({ op: "reviews", project, item });
				if (!active) return;
				setReceipts([...value].sort((a, b) => b.reference.localeCompare(a.reference)));
				setError(undefined);
			} catch (cause) {
				if (active) setError(cause instanceof Error ? cause.message : String(cause));
			}
		});
		return () => {
			active = false;
		};
	}, [key, status, version]);
	return { receipts, error, refresh: () => setVersion((value) => value + 1) };
}

function short(commit: string | undefined) {
	return commit?.slice(0, 7);
}

/** A failure toast's description: what went wrong as a sentence, then the next step. */
function failed(cause: unknown, next: string): string {
	const reason = (cause instanceof Error ? cause.message : String(cause)).trim();
	return `${reason}${/[.!?]$/.test(reason) ? "" : "."} ${next}`;
}

/** Parts a row's meta line. It holds to the words before it, so no line starts with a dot. */
const DOT = "\u00A0· ";

/** The review state in a row's meta line. A review never approves the change, so the title says so. */
function ReviewMeta({ receipts }: { receipts?: ReviewReceipt[] }) {
	const latest = receipts?.[0];
	if (!latest) return null;
	const commit = short(latest.head);
	const what = receipts.length === 1 ? "Neuve review" : `${receipts.length} Neuve reviews, latest`;
	const when = commit ? `at ${commit}` : accepted(latest.reference);
	return (
		<>
			{DOT}
			<span title={`Recorded by Neuve${commit ? ` at commit ${commit}` : ""}. A review never approves the change.`}>
				{what}{when ? ` ${when}` : ""}
			</span>
		</>
	);
}

/** Opens a past review of an item; it throws when it can't. */
type Past = (item: GithubItem, receipt: ReviewReceipt) => void;

function ReviewActions({ item, reviews, described, disabled, onReview, onPast }: {
	item: GitHubExternalRef;
	reviews: ReturnType<typeof useItemReviews>;
	described: string;
	disabled: boolean;
	onReview?: () => void;
	/** Opens a past review in this item's channel's Review tab; it throws when it can't. */
	onPast: (receipt: ReviewReceipt) => void;
}) {
	const { receipts, error, refresh } = reviews;
	const pull = item.kind === "pull-request";

	function open(receipt: ReviewReceipt) {
		try {
			onPast(receipt);
		} catch (cause) {
			toast.error("Could not open the review", {
				description: failed(cause, "Try again, or open it from the pull request's channel."),
				action: { label: "Try again", onAction: () => open(receipt) },
			});
		}
	}

	// Issues keep the history only once a review links to them; pull requests also keep it to show a failed read.
	const history = !!receipts?.length || (pull && !!error);
	return (
		<>
			{pull && onReview && (
				<Button
					variant="ghost"
					size="sm"
					className="h-6.5"
					aria-label="Review with Neuve"
					aria-describedby={described}
					disabled={disabled}
					focusableWhenDisabled
					onKeyDown={pressOnce}
					onClick={onReview}
				>
					<span>Review<span className="hidden @lg:inline"> with Neuve</span></span>
				</Button>
			)}
			{history && (
				<DropdownMenu>
					<DropdownMenuTrigger
						render={
							<Button
								variant="ghost"
								size="icon-sm"
								className="size-6.5"
								aria-label="Neuve review history"
								title="Neuve review history"
								aria-describedby={described}
							/>
						}
					>
						<IconListTree aria-hidden />
					</DropdownMenuTrigger>
					<DropdownMenuContent align="end" className="inline-auto min-inline-60">
						{error
							? <DropdownMenuItem onClick={refresh}>Couldn't read review history. Try again</DropdownMenuItem>
							: receipts?.map((receipt) => (
								<DropdownMenuItem key={receipt.reference} onClick={() => open(receipt)}>
									<span className="flex min-w-0 flex-1 justify-between gap-4">
										<span className="truncate">
											{short(receipt.head) ? `Commit ${short(receipt.head)}` : `Review ${receipt.reference.slice(-6)}`}
										</span>
										<span className="shrink-0 tabular-nums">{accepted(receipt.reference)}</span>
									</span>
								</DropdownMenuItem>
							))}
					</DropdownMenuContent>
				</DropdownMenu>
			)}
		</>
	);
}

function Item({ item, channel, busy, onChannel, onOpen, onPast, project, id }: {
	project: string;
	item: GithubItem;
	/** The channel already on the item, which its button opens in place of starting one. */
	channel?: Listing;
	busy: boolean;
	onChannel?: (item: GithubItem, text?: string) => void;
	onOpen: (channel: Listing) => void;
	onPast: Past;
	id: string;
}) {
	const ref = itemRef(item);
	const reviews = useItemReviews(project, ref);
	const described = `${id}-${item.number}`;
	const opens = channel ? `Continue in #${channel.name}` : "Open in a channel";
	return (
		<li className="group/row relative flex flex-wrap items-start gap-x-3 gap-y-1 px-2 py-3">
			<span className="pt-0.75">
				<StateIcon item={item} />
			</span>
			<span className="flex min-w-0 flex-1 flex-col gap-0.5 wrap-anywhere">
				<a
					id={described}
					href={item.url}
					target="_blank"
					rel="noopener noreferrer"
					className="self-start rounded-sm text-sm/5.5 font-medium text-pretty hover:underline touch:-mt-3 touch:-mb-0.5 touch:min-w-touch touch:py-3"
				>
					{item.title}
				</a>
				<span className="text-xs text-muted-foreground">
					#{item.number} <span className="capitalize">{item.state}</span> by {item.author}
					{DOT}
					<span title={recordTime(Date.parse(item.updated))}>Updated {new Date(item.updated).toLocaleDateString(undefined, { dateStyle: "medium" })}</span>
					{channel && <>{DOT}in #{channel.name}</>}
					<ReviewMeta receipts={reviews.receipts} />
				</span>
				{item.labels.length > 0 && (
					<span className="mt-1 flex flex-wrap gap-1.5">
						<Labels labels={item.labels} />
					</span>
				)}
			</span>
			{/* A line of their own, always shown, where the list is narrow or nothing hovers. Over the row's end, opacity keeps them in the tab order. */}
			<span className="flex basis-full flex-wrap items-center gap-0.5 pl-5 transition-opacity duration-150 motion-reduce:transition-none notouch:@3xl:absolute notouch:@3xl:inset-y-0 notouch:@3xl:right-0 notouch:@3xl:mb-px notouch:@3xl:bg-background notouch:@3xl:px-2 notouch:@3xl:pl-3 notouch:@3xl:not-group-hover/row:not-group-focus-within/row:not-has-aria-expanded:opacity-0">
				<ReviewActions
					item={ref}
					reviews={reviews}
					described={described}
					disabled={busy}
					onReview={onChannel && (() => onChannel(item, review(item)))}
					onPast={(receipt) => onPast(item, receipt)}
				/>
				{(channel || onChannel) && (
					<Button
						variant="ghost"
						size="sm"
						className="h-6.5"
						aria-label={opens}
						title={opens}
						aria-describedby={described}
						disabled={!channel && busy}
						focusableWhenDisabled
						onKeyDown={pressOnce}
						onClick={() => channel ? onOpen(channel) : onChannel?.(item)}
					>
						<IconHash aria-hidden />
						<span className="hidden @lg:inline">{channel ? "Continue" : "Open in a channel"}</span>
					</Button>
				)}
				<a
					href={item.url}
					target="_blank"
					rel="noopener noreferrer"
					title="Open on GitHub"
					className={`${buttonVariants({ variant: "ghost", size: "icon-sm" })} size-6.5!`}
					aria-label="Open on GitHub"
					// WebKit skips links on Tab unless macOS keyboard navigation is on.
					tabIndex={0}
					aria-describedby={described}
				>
					<IconExternal className="size-3.5" aria-hidden />
				</a>
			</span>
		</li>
	);
}

type Rows = {
	/** The channel already on an item. */
	on: (item: GithubItem) => Listing | undefined;
	busy: boolean;
	onChannel?: (item: GithubItem, text?: string) => void;
	onOpen: (channel: Listing) => void;
};

function Items({ items, on, busy, onChannel, onOpen, onPast, project }: Rows & {
	project: string;
	items: GithubItem[];
	onPast: Past;
}) {
	const id = useId();
	return (
		<ul className="divide-y divide-border">
			{items.map((item) => (
				<Item
					key={item.number}
					item={item}
					channel={on(item)}
					busy={busy}
					onChannel={onChannel}
					onOpen={onOpen}
					onPast={onPast}
					project={project}
					id={id}
				/>
			))}
		</ul>
	);
}

/** A return link that can't be followed says why above the list, with the way back to the whole list. */
function ReturnNotice({ kind, error, onClear }: { kind: GithubKind; error: string; onClear?: () => void }) {
	return (
		<Alert variant="destructive" className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-[color:light-dark(#e9c4bd,color-mix(in_srgb,var(--destructive)_20%,transparent))] bg-[light-dark(#fcf1ef,var(--nv-del-bg))] py-1 pr-1.5 pl-3 text-[light-dark(#6f1d15,var(--destructive))]">
			<AlertDescription className="min-w-0 leading-4 text-current!">{error}</AlertDescription>
			{onClear && (
				<Button variant="outline" size="sm" className="shrink-0 text-current" onClick={onClear}>
					Show all {NAMES[kind].toLowerCase()}
				</Button>
			)}
		</Alert>
	);
}

/** The return link's item as a filter beside the search, cleared back to the whole list. */
function ReturnChip({ kind, number, onClear }: { kind: GithubKind; number: number; onClear?: () => void }) {
	return (
		<span className="inline-flex min-h-8.5 shrink-0 self-center items-center gap-0.5 rounded-md bg-(--nv-raised-2) pr-1.25 pl-3 text-ui">
			<span className="tabular-nums">Showing #{number}</span>
			{onClear && (
				<Button
					type="button"
					variant="ghost"
					size="icon-sm"
					className="text-muted-foreground"
					aria-label={`Clear the filter and show all ${NAMES[kind].toLowerCase()}`}
					onClick={onClear}
				>
					<IconX className="size-3" aria-hidden />
				</Button>
			)}
		</span>
	);
}

function Results({ kind, repo, data, filter, on, busy, onFilter, onRetry, onChannel, onOpen, onPast, project }: Rows & {
	project: string;
	onPast: Past;
	kind: GithubKind;
	repo: Query<string | null>;
	data: Query<GithubList>;
	filter: Filter;
	onFilter: (filter: Filter) => void;
	onRetry: () => void;
}) {
	const error = repo.error || data.error;
	const loading = repo.loading || data.loading;
	if (!repo.value) {
		return (
			<Notice
				error={error}
				loading={repo.value === undefined && loading}
				empty="This project has no GitHub remote."
				onRetry={onRetry}
			/>
		);
	}
	if (!data.value?.items.length) {
		const state = filter.state === "all" ? "" : `${filter.state} `;
		const scope = filter.search ? " match your search" : " in this project";
		return (
			<Notice
				error={error}
				loading={data.value === undefined && loading}
				empty={`No ${state}${NAMES[kind].toLowerCase()}${scope}.`}
				onRetry={onRetry}
			/>
		);
	}
	return (
		<>
			{error && <p role="alert" className="p-2 text-xs text-destructive">{error}</p>}
			<Items items={data.value.items} on={on} busy={busy} onChannel={onChannel} onOpen={onOpen} onPast={onPast} project={project} />
			{data.value.more && filter.limit < 1000 && (
				<div className="flex justify-center border-t p-4">
					<Button
						variant="outline"
						disabled={loading}
						focusableWhenDisabled
						onClick={() => onFilter({ ...filter, limit: Math.min(1000, filter.limit + 50) })}
					>
						Load more
					</Button>
				</div>
			)}
			{data.value.items.length === 1000 && (
				<p className="p-4 text-center text-xs">
					Showing the first 1,000 results. Search to narrow the list.
				</p>
			)}
		</>
	);
}

export function prompt(item: GithubItem): string {
	const work = item.kind === "prs"
		? "Continue this pull request on its existing branch: make the needed changes, validate them, and push them to it instead of opening a new pull request."
		: "Make the needed changes, validate them, and open or update a pull request.";
	return `Let's work on ${item.title} (${item.url}). Read the item and its discussion and inspect the project. ${work}`;
}

/**
 * The person's request that starts a review from the chat: the agent answers it
 * with its pull-request review tool, and the review card appears in that chat.
 */
export function review(item: GithubItem): string {
	const ref = itemRef(item);
	return `@${AGENT_ALIAS.name} review ${ref.repo}#${ref.number}`;
}

export function Github(
	{ kind, project, localHost, channels, user, connected, onCreate, onOpenChannel, target, onClearTarget }: {
	kind: GithubKind;
	project: AppProject;
	localHost: string;
	/** The project's channels. */
	channels: Listing[];
	/** The viewer, whose own channel wins when several are on one item. */
	user: string;
	connected: boolean;
	/** Starts a channel for the items; `onCreated` runs once it exists, just before it is shown. */
	onCreate?: (text: string, items: GitHubExternalRef[], onCreated?: () => void) => Promise<void>;
	/** Shows a channel this host already has. */
	onOpenChannel: (channel: Listing) => void;
	target?: GithubReturnTarget;
	onClearTarget?: () => void;
}) {
	const [filter, setFilter] = useGithubFilter(kind, project);
	const [search, setSearch] = useLocalAtom(() => filter.search);
	const [busy, setBusy] = useLocalAtom(() => false);
	const heading = useRef<HTMLHeadingElement>(null);
	const repo = useGithub<string | null>({
		op: "project-repo",
		project: project.path,
		host: project.host,
	});
	const list = useGithub<GithubList>(
		!target && repo.value ? { op: "github-list", repo: repo.value, kind, ...filter } : undefined,
	);
	const selection = target ? githubReturnQuery(target, project, repo.value, localHost) : undefined;
	const detail = useGithub<unknown>(selection?.request);
	let returned: GithubList | undefined;
	let returnError = selection?.error || detail.error;
	if (selection?.request && detail.value !== undefined && !detail.error) {
		try { returned = githubReturnList(selection.request, detail.value); }
		catch (cause) { returnError = cause instanceof Error ? cause.message : String(cause); }
	}
	const data: Query<GithubList> = target
		? { value: returned, error: returnError, loading: detail.loading, refresh: detail.refresh }
		: list;
	const loading = repo.loading || data.loading;
	function refresh() {
		repo.refresh();
		if (target) detail.refresh();
		else list.refresh();
	}
	/** Runs what a control asks for. If that takes the control away, its keyboard goes to the heading. */
	function leave(run: () => void) {
		const held = document.activeElement;
		run();
		requestAnimationFrame(() => {
			if (!held?.isConnected) heading.current?.focus();
		});
	}
	const clear = onClearTarget && (() => leave(onClearTarget));
	async function start(item: GithubItem, text = prompt(item), onCreated?: () => void) {
		if (!onCreate || busy) return;
		setBusy(true);
		try {
			await onCreate(text, [itemRef(item)], onCreated);
		} finally {
			setBusy(false);
		}
	}
	const on = channelOn(channels, user);
	// A past review opens in the channel it was asked from, else the one already on the item; with
	// neither, the item gets a channel as "Open in a channel" makes one, without asking its agent anything.
	function past(item: GithubItem, receipt: ReviewReceipt) {
		const path = reviewPath(receipt.url);
		if (!path) throw new Error("Records gave no address for this review that Neuve can open here");
		const id = reviewChannel(receipt.url);
		const channel = (id ? host.channels.find((value) => value.id === id && value.state !== "archived") : undefined)
			?? on(item);
		if (channel) {
			openReviewWhenShown(channel.id, path);
			return onOpenChannel(channel);
		}
		if (!onCreate) throw new Error("A channel for this item can't start here now");
		void start(item, "", () => openReviewWhenShown(undefined, path));
	}
	return (
		<section className="flex h-full min-h-0 flex-col bg-background">
			<header className="flex min-h-14 shrink-0 flex-wrap items-center gap-2 border-b py-2.5 pr-4 pl-10 sm:pr-6 electrobun-webkit-app-region-drag">
				<ListToggle label={NAMES[kind].toLowerCase()} className="mr-px -ml-8.75 size-6.5" />
				<h1 ref={heading} tabIndex={-1} className="shrink-0 rounded-sm text-lg font-semibold">{NAMES[kind]}</h1>
				<span className="ml-1 min-w-0 truncate font-mono text-ui text-muted-foreground">{repo.value}</span>
				<div className="flex shrink-0 electrobun-webkit-app-region-no-drag">
					<Refresh loading={loading} onClick={refresh} />
				</div>
			</header>
			<div className="min-h-0 flex-1 overflow-y-auto px-8 pt-4 pb-8" aria-busy={loading}>
				<div className="@container mx-auto max-w-240">
					<form
						className="flex flex-wrap gap-2 pb-3"
						onSubmit={(event) => {
							event.preventDefault();
							setFilter({ ...filter, search: search.trim(), limit: 50 });
							onClearTarget?.();
						}}
					>
						{target?.status === "item" && <ReturnChip kind={kind} number={target.number} onClear={clear} />}
						<div className="flex flex-1 basis-56 gap-2">
							<Input
								className="h-9 px-2.5 text-sm/5.5"
								value={search}
								onChange={(event) => setSearch(event.target.value)}
								placeholder={`Search ${NAMES[kind].toLowerCase()}…`}
								aria-label={`Search ${NAMES[kind].toLowerCase()}`}
							/>
							<Button type="submit" variant="outline" size="icon" className="size-8.5 self-center border border-input bg-card shadow-none" aria-label="Search GitHub">
								<IconSearch aria-hidden />
							</Button>
						</div>
					</form>
					{target && returnError
						? <ReturnNotice kind={kind} error={returnError} onClear={clear} />
						: (
							<Results
								project={selection?.project ?? project.path}
								kind={kind}
								repo={repo}
								data={data}
								filter={filter}
								on={on}
								busy={busy || !connected}
								onFilter={(next) => leave(() => setFilter(next))}
								onRetry={() => leave(refresh)}
								onChannel={onCreate && ((item, text) => void start(item, text))}
								onOpen={onOpenChannel}
								onPast={past}
							/>
						)}
				</div>
			</div>
		</section>
	);
}
