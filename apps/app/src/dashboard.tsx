import { atom, useAtom } from "jotai";
import { type ReactNode, useEffect, useMemo, useRef, useSyncExternalStore } from "react";

import {
	Button,
	buttonVariants,
	ChatComposer,
	type ChatComposerHandle,
	Facepile,
	LIST,
	ProjectPicker,
	type SendPayload,
	serialize,
	SessionRow,
	type SessionSidebarRepo,
	type SidebarRow,
	Tooltip,
	TooltipContent,
	TooltipTrigger,
	useDraft,
	useLocalStorage,
	Spinner,
} from "@ace/ui";
import {
	IconChevronDown,
	IconCloud,
	IconExternal,
	IconHash,
	IconLaptop,
	IconPlus,
	IconRotate,
	IconTasks,
} from "@ace/ui/icons";
import { recordTime } from "@ace/ui/time";
import type { GitHubExternalRef } from "@ace/host/extension-protocol";
import type { GithubList, ModelOption, ModelRef } from "@ace/channel/protocol";
import type { Listing, People, Presence, Settings } from "@ace/host/protocol";
import { useLocalAtom } from "@ace/ui/local-atom";

import { useAgentAvatar } from "./agent-avatar";
import { AGENT_ALIAS } from "./agent-mention";
import { isPick, LAST_MODEL, modelRef, Notice, TeamNotice } from "./composer";
import { key, listed } from "./listed-models";
import { desktop, here } from "./desktop";
import { githubPicture, hosted, NO_TEAM_MODEL, ownScope, unnamed } from "./hosted";
import { prompt, StateIcon } from "./github";
import { useGithub } from "./github-cache";
import { host } from "./host";
import { InitGit } from "./open-project";
import type { AppProject } from "./projects";
import { pulse, type Teammate } from "./pulse";
import { automaticName, pickerChoice, routeLabel, storedChoice } from "./route-label";
import { channelOn, type Draft, draftPlans, itemRef, pickBackUp, type Work } from "./work";

/**
 * A project's dashboard draft and history follow its identity, so setting up a GitHub project here
 * keeps them. Earlier versions scoped each to one checkout; the first one found moves over once.
 */
function adopt(project: AppProject): string {
	const scope = ownScope(`/projects/${project.id}/dashboard`);
	for (const kind of ["draft", "history"]) {
		const key = `ace:${kind}:${scope}`;
		try {
			// useDraft still moves drafts that earlier versions kept in sessionStorage.
			const stores = kind === "draft" ? [localStorage, sessionStorage] : [localStorage];
			if (stores.some((store) => store.getItem(key) !== null)) continue;
			for (const checkout of project.checkouts) {
				const legacy = `ace:${kind}:${ownScope(`/projects/${checkout}/dashboard`)}`;
				const store = legacy !== key && stores.find((store) => store.getItem(legacy) !== null);
				if (!store) continue;
				// A failed write throws before the legacy copy is removed.
				store.setItem(key, store.getItem(legacy)!);
				store.removeItem(legacy);
				break;
			}
		} catch {
			// Unavailable storage leaves both scopes as they were.
		}
	}
	return scope;
}

const MODES = [{ id: "ace", name: AGENT_ALIAS.label, placeholder: "Start a new channel" }];

/** Where a new channel's agent works, offered while the cloud compute beta is on. */
const PLACES = [
	{
		id: "local",
		name: desktop ? "This Mac" : "This host",
		description: "This checkout",
		icon: IconLaptop,
	},
	{
		id: "cloud",
		name: "Run in cloud",
		description: "A team compute container",
		icon: IconCloud,
	},
];

/**
 * Teammates' pulse covers what ended since this project's dashboard was last opened here, and at
 * least the last day, so a reload or a quick look doesn't clear what someone hasn't read yet.
 */
const DAY = 24 * 60 * 60_000;

function useLastVisit(project: string): number {
	const key = `ace:dashboard-visit:${host.url}:${project}`;
	const since = useMemo(() => {
		const day = Date.now() - DAY;
		try {
			return Math.min(Number(localStorage.getItem(key)) || day, day);
		} catch {
			return day;
		}
	}, []);
	useEffect(() => {
		try {
			localStorage.setItem(key, String(Date.now()));
		} catch {
			// Without storage, every visit covers only the last day.
		}
	}, [key]);
	return since;
}

function Section({ title, action, children }: {
	title: string;
	action?: ReactNode;
	children: ReactNode;
}) {
	return (
		<section className="mt-8">
			<div className="mb-2 flex min-h-7 items-center justify-between gap-3">
				<h2 className="text-xs/4.5 font-semibold text-muted-foreground">{title}</h2>
				{action}
			</div>
			{children}
		</section>
	);
}

/** When a run ended, by the time alone when that was today. */
function when(at: number): string {
	const today = new Date(at).toDateString() === new Date().toDateString();
	return `${today ? "at" : "on"} ${recordTime(at, Date.now())}`;
}

function ChannelLink({ channel, onChannel }: {
	channel: Listing;
	onChannel: (channel: Listing) => void;
}) {
	return (
		<button
			type="button"
			className="rounded-sm font-medium text-foreground underline-offset-2 hover:underline"
			onClick={() => onChannel(channel)}
		>
			#{channel.name}
		</button>
	);
}

/** What a list says while it has nothing to show. */
const EMPTY = "py-4.5 text-center text-ui text-pretty text-muted-foreground";

/** One thing to pick back up: what it is, where it stands, and the button that goes on with it. */
function PickRow({ icon, title, meta, children }: { icon: ReactNode; title: ReactNode; meta: ReactNode; children: ReactNode }) {
	return (
		<li className="flex min-h-14 min-w-0 items-center gap-3 py-2.5 text-sm">
			{icon}
			<span className="min-w-0 flex-1">
				<span className="block leading-5.5 font-medium wrap-anywhere sm:truncate">{title}</span>
				<span className="block truncate text-xs text-muted-foreground">{meta}</span>
			</span>
			{children}
		</li>
	);
}

function Continue({ channel, onClick }: { channel: Listing; onClick: () => void }) {
	return <Button variant="outline" aria-label={`Continue in #${channel.name}`} onClick={onClick}>Continue</Button>;
}

/** A plan that waits for approval goes on in the chat that wrote it. */
function PlanRow({ draft: { channel, chat, title }, onChannel }: {
	draft: Draft;
	onChannel: (channel: Listing, chat: number) => void;
}) {
	return (
		<PickRow
			icon={<IconTasks className="size-4 shrink-0 text-muted-foreground" aria-hidden />}
			title={title || "Plan"}
			meta={`Plan · in #${channel.name}`}
		>
			<Continue channel={channel} onClick={() => onChannel(channel, chat)} />
		</PickRow>
	);
}

/** The channel on an item opens it, whoever owns it; otherwise a new channel starts on it. */
function WorkRow({ work, owner, busy, onChannel, onStart }: {
	work: Work;
	owner?: string;
	busy: boolean;
	onChannel: (channel: Listing) => void;
	onStart?: (work: Work) => void;
}) {
	const { item, channel } = work;
	return (
		<PickRow
			icon={<StateIcon item={item} />}
			title={
				<a
					href={item.url}
					target="_blank"
					rel="noopener noreferrer"
					className="rounded-sm [--focus-offset:-2px] hover:underline"
				>
					{item.title}
				</a>
			}
			meta={
				<>
					#{item.number} · {work.reason}
					{channel && ` · in #${channel.name}${owner ? ` · ${owner}` : ""}`}
				</>
			}
		>
			{channel
				? <Continue channel={channel} onClick={() => onChannel(channel)} />
				: onStart
				? (
					<Button
						variant="outline"
						aria-label={`Open #${item.number} in a channel`}
						disabled={busy}
						onClick={() => onStart(work)}
					>
						<IconHash className="size-3" aria-hidden />
						<span className="hidden sm:inline">Open in a channel</span>
					</Button>
				)
				: (
					<a
						href={item.url}
						target="_blank"
						rel="noopener noreferrer"
						className={buttonVariants({ variant: "outline" })}
						aria-label={`Open #${item.number} on GitHub`}
						// WebKit skips links on Tab unless macOS keyboard navigation is on.
						tabIndex={0}
					>
						<IconExternal aria-hidden />
						<span className="hidden sm:inline">Open on GitHub</span>
					</a>
				)}
		</PickRow>
	);
}

function TeammateRow({ teammate, onChannel }: {
	teammate: Teammate;
	onChannel: (channel: Listing) => void;
}) {
	const { login, neuve, here, active, finished, failed } = teammate;
	const mark = useAgentAvatar();
	const list = (channels: Listing[]) =>
		channels.map((channel, index) => (
			<span key={channel.id}>
				{index > 0 && ", "}
				<ChannelLink channel={channel} onChannel={onChannel} />
				{channel.ran && ` ${when(channel.ran.at)}`}
			</span>
		));
	return (
		<li className="flex min-h-14 min-w-0 gap-3 py-2.5 text-sm/5.5">
			<Facepile
				className="shrink-0"
				size={24}
				avatars={[
					neuve
						? { src: mark, alt: login }
						: { src: githubPicture(login, 40), alt: login, away: here === "away" },
				]}
			/>
			<span className="flex min-w-0 flex-1 flex-col gap-1">
				<span>
					<span className="font-medium">{login}</span>
					{here && (
						<span className="text-muted-foreground">
							{" "}· {here === "here" ? "Here" : "Away"}
						</span>
					)}
				</span>
				{active.map((channel) => (
					<span key={channel.id} className="min-w-0 text-ui text-muted-foreground">
						<ChannelLink channel={channel} onChannel={onChannel} />
						{channel.busy && " · working"}
						{channel.summary && <span className="line-clamp-2 text-xs">{channel.summary}</span>}
					</span>
				))}
				{/* Neuve's runs are the agent's turns after a review ended, which its wake started. */}
				{finished.length > 0 && (
					<span className="text-ui text-muted-foreground">
						{neuve ? "Review ended" : "Finished"} in {list(finished)}
					</span>
				)}
				{failed.length > 0 && (
					<span className="text-ui text-muted-foreground">
						{neuve ? "The agent's reply to a review failed" : "Failed"} in {list(failed)}
					</span>
				)}
			</span>
		</li>
	);
}

export function Dashboard(
	{
		project,
		repos,
		channels,
		user,
		people,
		presence,
		rowOf,
		local,
		connected,
		onSetup,
		onInit,
		onProject,
		onRemove,
		onOpen,
		onClone,
		onChannel,
		onCreate,
		onProviders,
		team,
		cloud,
	}: {
		project: AppProject;
		repos: SessionSidebarRepo[];
		channels: Listing[];
		user: string;
		people: People;
		presence: Presence[] | undefined;
		/** A channel as the channel list shows it. */
		rowOf: (channel: Listing) => SidebarRow;
		local: boolean;
		connected: boolean;
		/** Offered for a GitHub project with no checkout on this host. */
		onSetup?: () => void;
		onInit: () => Promise<void>;
		onProject: (id: string) => void;
		onRemove: (repo: SessionSidebarRepo) => void;
		onOpen?: () => void;
		onClone?: () => void;
		/** Opens a channel, at `chat` when one is given. */
		onChannel: (channel: Listing, chat?: number) => void;
		/** `pick` is the model the picker shows, on a hosted service, which starts the channel on it or refuses. */
		onCreate: (text?: string, onCreated?: () => void, cloud?: boolean, items?: GitHubExternalRef[], pick?: string) => Promise<void>;
		/** Absent where the person can't set up a model provider. */
		onProviders?: () => void;
		/** The models a hosted service offers new channels, and how to ask it again. */
		team: { models?: ModelOption[]; check: () => void };
		/** The cloud compute beta is on and this project has a GitHub repository. */
		cloud?: boolean;
	},
) {
	const composer = useRef<ChatComposerHandle>(null);
	// A new channel has no one else in it yet; a list also stops unknown @words becoming chips.
	const avatar = useAgentAvatar();
	const mentions = useMemo(() => [{ name: AGENT_ALIAS.name, avatar }], [avatar]);
	const [busy, setBusy] = useLocalAtom(() => false);
	const [place, setPlace] = useLocalAtom(() => "local");
	const scope = useMemo(() => adopt(project), []);
	const needsGit = local && project.git === false;
	const creatable = (local && !needsGit) || !!onSetup;
	const active = channels.filter((channel) => channel.state !== "archived")
		.sort((a, b) => b.created - a.created);
	const since = useLastVisit(project.id);
	const now = Date.now();
	const list = (kind: "prs" | "issues", search: string) =>
		project.repo
			? {
				op: "github-list" as const,
				repo: project.repo,
				kind,
				state: "open" as const,
				search,
				limit: 20,
			}
			: undefined;
	// `@me` is this host's GitHub CLI account, the only one Ace reads GitHub with.
	const authored = useGithub<GithubList>(list("prs", "author:@me"));
	const assigned = useGithub<GithubList>(list("issues", "assignee:@me"));
	const github = [authored, assigned];
	const work = pickBackUp(authored.value?.items || [], assigned.value?.items || [], channelOn(channels, user));
	const drafts = draftPlans(active, user, work);
	const notice = github.find((query) => query.error)?.error
		|| (github.some((query) => query.value === undefined)
			? "Loading from GitHub…"
			: !drafts.length && "None of your pull requests or assigned issues are open.");
	const teammates = pulse(channels, presence, people, user, since, now);
	const owner = (channel?: Listing) =>
		channel && channel.owner !== user ? people[channel.owner] || unnamed(channel.owner) : undefined;
	const settingsVersion = useSyncExternalStore(host.subscribe, () => host.settingsVersion);
	const [own, setModels] = useLocalAtom<ModelOption[] | undefined>(() => undefined);
	const models = hosted ? team.models : own;
	const [automatic, setAutomatic] = useLocalAtom<ModelRef | undefined>(() => undefined);
	useEffect(() => {
		if (!local || !connected || hosted) return;
		let active = true;
		// An unread answer offers no setup; starting then reports whatever failed.
		host.request<ModelOption[]>({ op: "models" }).then(
			(value) => active && setModels(value),
			() => active && setModels(undefined),
		);
		host.request<Settings>({ op: "settings" }).then(
			(value) => active && setAutomatic(value.automatic),
			() => active && setAutomatic(undefined),
		);
		return () => {
			active = false;
		};
	}, [local, connected, settingsVersion]);
	// A cloud channel runs on the service's credentials, not this host's.
	const unprovided = models?.length === 0 && place === "local";
	// `create` starts a local channel on this pick, which a chat's pick of a model that is not a server's also sets.
	const [last, store] = useLocalStorage<unknown>(LAST_MODEL, "auto");
	const stored = isPick(last) ? last : "auto";
	// On a hosted service the choice first shown stays until the person makes another, so neither
	// another tab's pick nor the team withdrawing it sends their words to a model they didn't see.
	// A saved draft brings back the model it was written for; one without any, the remembered pick; and
	// one whose model can't be read, "", which starts nothing until the person chooses.
	const draft = useDraft(scope);
	const [kept, keep] = useAtom(useMemo(() => {
		const first = draft.model === undefined ? stored : isPick(draft.model) ? draft.model : "";
		return atom<string | undefined>(hosted && draft.defaultValue ? first : undefined);
	}, []));
	// A hosted service refuses a channel it has no model for, even one opened only to chat.
	const startable = connected && !busy && (!hosted || (!!models?.length && kept !== ""));
	const accounts = useSyncExternalStore(host.subscribe, () => host.accounts);
	const { rows, picked } = listed(place === "local" && models || [], kept ?? stored, accounts);
	// With no draft to belong to, a pick the team withdrew before it was shown here starts as Automatic.
	const model = hosted && kept === undefined && !rows.some((value) => key(value) === picked) ? "auto" : picked;
	// The first choice shown is the one kept, unless the person has already made another.
	const held = kept ?? (hosted && rows.length ? model : undefined);
	useEffect(() => {
		if (held !== undefined) keep((now) => now ?? held);
	}, [held, keep]);
	const setModel = (next: string) => {
		if (hosted) keep(next);
		const doc = composer.current?.get();
		if (doc) draft.bind(doc, next, true);
		store(next);
	};
	const choices = rows.length
		? rows.map(pickerChoice)
		: undefined;
	const unlisted = choices && model !== "auto" && !choices.some((value) => value.id === model);
	if (unlisted) choices.unshift(model ? storedChoice(model) : { id: model, name: "Choose a model", vendor: "" });
	choices?.unshift({ id: "auto", name: automaticName(automatic), vendor: "" });
	const hour = new Date().getHours();
	const greeting = hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";

	async function start(doc?: SendPayload["doc"]) {
		if (busy) return;
		// Its agent would fail for want of a key; setup keeps the text for sending after.
		if (unprovided) return onProviders?.();
		setBusy(true);
		try {
			const input = composer.current;
			await onCreate(doc && serialize(doc), () => {
				if (doc) input?.accepted(doc);
			}, cloud && place === "cloud", undefined, hosted ? model : undefined);
		} finally {
			setBusy(false);
		}
	}

	async function open(item: Work) {
		if (busy) return;
		setBusy(true);
		try {
			await onCreate(prompt(item.item), undefined, cloud && place === "cloud", [itemRef(item.item)]);
		} finally {
			setBusy(false);
		}
	}

	return (
		<div className="mx-auto grow w-full max-w-[49.5rem] px-4 pb-8 md:max-w-[51.5rem] md:px-8">
			<section className="flex flex-col items-start gap-1.5 pt-11 md:pt-12">
				<ProjectPicker
					repos={repos}
					selectedRepoId={project.id}
					onRepoChange={(repo) => onProject(repo.id)}
					onRepoRemove={onRemove}
					onAddRepo={connected ? onOpen : undefined}
					onCloneRepo={connected ? onClone : undefined}
					trigger={
						<button
							type="button"
							aria-label={`Select project, currently ${project.label}`}
							className="group -ml-2 inline-flex max-w-full touch:min-h-touch touch:min-w-touch select-none items-center gap-1 rounded-md px-2 py-0.75 text-ui font-medium transition-[background-color,box-shadow] hover:bg-muted aria-expanded:bg-muted -outline-offset-2"
						/>
					}
				>
					<span className="truncate">{project.label}</span>
					<IconChevronDown className="size-3.5 shrink-0" aria-hidden />
				</ProjectPicker>
				<h1 className="text-balance text-3xl font-semibold tracking-[-0.02em]">
					{greeting}
				</h1>
				<p className="text-pretty text-base">
					{local
						? `What would you like to work on in ${project.label}?`
						: `Catch up on ${project.label}’s channels on ${[...project.hosts].join(", ")}. ${
							onSetup
								? `Set it up on ${here} to start channels here.`
								: "Open a checkout on this host to start channels here."
						}`}
				</p>
				{onSetup && (
					<Button variant="outline" disabled={!connected} onClick={onSetup}>
						Set up on {here}
					</Button>
				)}
			</section>
			{needsGit && (
				<div className="mt-8">
					<InitGit
						path={project.path}
						name={project.label}
						empty={project.empty}
						ignored={project.ignored}
						disabled={!connected}
						onInit={onInit}
					/>
				</div>
			)}
			{creatable && (
				<div className="mt-8">
					<ChatComposer
						ref={composer}
						className="[--accent:color-mix(in_srgb,var(--foreground)_10%,transparent)] hover:[--accent:color-mix(in_srgb,var(--foreground)_22%,transparent)] [&_.ProseMirror]:min-h-15! [&_.ProseMirror]:pt-3! [&_.ProseMirror]:pb-1! [&_.ProseMirror]:leading-5.5!"
						scope={scope}
						modes={MODES}
						mentions={mentions}
						mode="ace"
						models={choices}
						model={hosted ? held : model}
						onModelChange={setModel}
						agents={cloud ? PLACES : undefined}
						agent={place}
						onAgentChange={setPlace}
						mic
						tools={false}
						canAttach={false}
						canStop={false}
						busy={busy}
						submitBusy={busy}
						canSend={startable}
						clearOnSend={false}
						onSend={({ doc }) => void start(doc)}
					/>
					{hosted && unlisted && (
						<Notice
							action={
								<Button
									size="sm"
									variant="outline"
									onClick={() => {
										setModel("auto");
										composer.current?.focus();
									}}
								>
									Use Automatic
								</Button>
							}
						>
							{model
								? `The team no longer offers ${routeLabel(modelRef(model)!)}. Choose another model to start a channel.`
								: "The model saved with this draft can't be read. Choose one to start a channel."}
						</Notice>
					)}
					{hosted && !unprovided && (
						<TeamNotice what="new channels" host={project.host} />
					)}
					{unprovided && (
						<Notice
							action={hosted
								? (
									<Button size="sm" variant="outline" disabled={!connected} onClick={team.check}>
										Check again
									</Button>
								)
								: onProviders && (
									<Button size="sm" variant="outline" onClick={onProviders}>
										Set up a provider
									</Button>
								)}
						>
							{hosted
								? `${NO_TEAM_MODEL} New channels can’t start until they are. What you write here is kept, and you can still chat in existing channels.`
								: `Add a provider key or connect a model server so Neuve can work on ${project.label}.`}
						</Notice>
					)}
				</div>
			)}
			{project.repo && !hosted && (
				<Section
					title="Pick back up"
					action={
						<Button
							variant="ghost"
							size="icon-sm"
							className="-mr-1.5 size-6.5 text-muted-foreground"
							aria-label="Refresh from GitHub"
							disabled={github.some((query) => query.loading)}
							onClick={() => github.forEach((query) => query.refresh())}
						>
							{github.some((query) => query.loading) ? <Spinner /> : <IconRotate aria-hidden />}
						</Button>
					}
				>
					<ul className={LIST}>
						{drafts.map((value) => (
							<PlanRow key={`${value.channel.id}:${value.id}`} draft={value} onChannel={onChannel} />
						))}
						{work.map((value) => (
							<WorkRow
								key={value.item.url}
								work={value}
								owner={owner(value.channel)}
								busy={busy || !connected}
								onChannel={onChannel}
								onStart={creatable ? (item) => void open(item) : undefined}
							/>
						))}
						{!work.length && notice && <li><p className={EMPTY} role="status">{notice}</p></li>}
					</ul>
				</Section>
			)}
			{teammates.length > 0 && (
				<Section title="Team pulse">
					<ul className={LIST}>
						{teammates.map((teammate) => (
							<TeammateRow
								key={teammate.id}
								teammate={teammate}
								onChannel={onChannel}
							/>
						))}
					</ul>
				</Section>
			)}
			<Section
				title="Channels"
				action={creatable && (
					<Button size="sm" variant="ghost" className="-mr-2 h-6.5 text-muted-foreground" disabled={!startable} onClick={() => void start()}>
						<IconPlus className="size-3.5" aria-hidden />
						New channel
					</Button>
				)}
			>
				<div className={`${LIST} overflow-hidden [--focus-offset:-2px]`}>
					{active.length
						? active.map((channel) => (
							<SessionRow
								key={channel.id}
								data={rowOf(channel)}
								onClick={() => onChannel(channel)}
								className="min-h-14 py-2.5 text-sm hover:bg-(--nv-expand)"
								wide
							/>
						))
						: <p className={EMPTY}>Your channels in this project will appear here.</p>}
				</div>
			</Section>
		</div>
	);
}
