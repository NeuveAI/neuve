import { isDeepStrictEqual } from "node:util";
import { channelApprovals } from "./channel-approvals";
import { watchTurnRecovery } from "./turn-recovery";
import { ReviewCardsDoc } from "./review-cards";
import { type ApprovalAdmission, ApprovalRequestsDoc, Approvals, requirePerson, watchApprovals } from "./approvals";
import { copyJson, type Context } from "@earendil-works/chord";
import { SharedWork } from "@neuve/records-core/shared-work";
import { type ChannelExtension, install, observe, chatUsage, toolRefusal, usageReceipt, type UsageReceipt } from "./extensions";
import { admitted, claim, digest } from "./requests";
import { conversationPages, pages } from "./pages";
import {
	type AssistantMessage,
	type Message,
	isContextOverflow,
} from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT as context, withCancel } from "@earendil-works/chord/context";
import {
	AgentDoc,
	type AgentEvent,
	type CommitChange,
	CompactionEntry,
	configure,
	type Conversation,
	type ConversationHandle,
	type ConversationId,
	type ConversationRecord,
	type ConversationWatch,
	type DocumentWatch,
	createRegistry,
	type Registry,
	defineDoc,
	defineEntry,
	defineExtension,
	type EntryId,
	type EntryRecord,
	GenerationTask,
	Harness,
	hook,
	type HarnessOptions,
	InboxDoc,
	type InboxState,
	type InputSubmissionDraft,
	LiveDoc,
	type LiveState,
	ROOT_CONVERSATION_ID,
	type Storage,
	type Submission,
	type SubmissionId,
	type SubmissionRecord,
	type Tx,
	ToolResultEntry,
	ToolTask,
	UsageDoc,
	watchEvents,
} from "@earendil-works/pi-durable";
import { type ExecutionEnv, FileError, getOrThrow } from "@earendil-works/pi-durable/env";
import { FileReadError, readThrough } from "./workspace";
import { CodingTools } from "@earendil-works/pi-durable/tools";

import { type Directory, messaging, subagent } from "./agents";
import { type Browser, browser } from "./browser";
import { Builds, BuildsDoc, buildSummary, buildTools, isMentionSubmission, isWorkMessageSubmission, MentionStopping, waitForBrief, workLogFailures, type BuildHost, type BuildsState, type Mention } from "./build";
import {
	AuxiliaryUsageEntry,
	caption,
	CaptionsDoc,
	isStale,
	type AuxiliaryPicker,
	recap,
	segments,
	recordAuxiliary,
	summaryForAttempt,
} from "./captions";
import { instructions } from "./context";
import { environment, type HostEnvironment } from "./environment";
import { capabilities } from "./capabilities";
import { changes, fetchBase, patch, type Tip } from "./changes";
import { type Desktop, desktop, DESKTOP_EXTENSION } from "./desktop";
import { HANDOFF, HANDOFF_SKIPPED, Handoffs } from "./handoffs";
import { type Images, images } from "./images";
import { ForeignLaneError, LanesDoc } from "./lanes";
import { checkoutDrafts, laneSnapshots, planAssignments, registeredWorktree } from "./external-lanes";
import { failure, type Log, logging, scoped } from "./log";
import {
	DeletionEntry,
	edit,
	EditEntry,
	messageEntry,
	type Messages,
	MessagesDoc,
	react,
	remove,
} from "./messages";
import { metadata, MetadataDoc, validateName } from "./metadata";
import { sameModel } from "./models";
import { measuredContext, ModelSettings, OwnerInputDoc, PendingModelDoc, type ModelSelection, type ModelSettingsOptions } from "./model-settings";
import { modelNamedByOwner, modelTool } from "./model-tool";
import { storageTool, type ManageStorage } from "./storage-tool";
import { canvasTool, changePanel, findPanel, PanelsDoc, unknownCanvas, type PanelsState } from "./panels";
import { Plans, PlansDoc, type PlanCommentReceipt, type PlanFiles, type PlansState } from "./plan";
import {
	changePlanComment, discardPlanCommentBatch, keepPlanComment, KEPT_PLAN_REPLIES_REASON, planCommentAnswers, planCommentBatch,
	planComments, PlanCommentPlacements, preparePlanCommentSend, recoverPlanCommentSends, stagePlanCommentBatch, updatePlanCommentDelivery,
} from "./plan-comments";
import { ChatModesDoc, isPlanning, type IsPlanning, planModeExtension, planModeModels, setChatMode, requestPlanExit, reconcilePlanEntry, reconcilePlanExit, type ModeTransition, type PluginOffers } from "./plan-mode";
import { deferredPluginTool, pluginDiscovery, PLUGIN_SEARCH } from "./plugin-search";
import { progress } from "./progress";
import { answer, PersonWaits, Questions } from "./questions";
import type {
	ApprovalRequestsState,
	BuildNotice,
	ChannelAccess,
	ChannelInfo,
	ChannelPermissions,
	Chat,
	ChatId,
	ChatMode,
	Effort,
	Event,
	HistoryPage,
	MessagePosted,
	Metadata,
	ModelRef,
	PendingModel,
	PlanNotice,
	Request,
	ReplayFlags,
	RunEnd,
	ReviewCard,
	ReviewNewCommits,
	ReviewNotice,
	QueuedMessage,
	Said,
} from "./protocol";
import { buildId, CANVAS_REQUEST_PREFIX, ChannelRefusal, MENTION, reservedBuildRequestId, reservedPlanRequestId, reservedReviewRequestId, reservedSubagentRequestId, ReviewFeedDefinition, STORAGE_TOOL } from "./protocol";
import { queue, withdrawn } from "./queue";
import * as room from "./room";
import { exportSeed, importSeed, type Seed } from "./seed";
import { type Tabs, tabs } from "./tabs";

const ReviewNewCommitsEntry = defineEntry<ReviewNewCommits & { at: number }>("neuve:review:new-commits");
const ReviewRequestedEntry = defineEntry<{ review: string; at: number }>("neuve:review:requested");
const ReviewFeedDoc = defineDoc(ReviewFeedDefinition);

declare const crypto: { randomUUID(): string };

type Settings = { shared: boolean; desktop: boolean; permissions?: ChannelPermissions; isolated?: boolean };

const SettingsDoc = defineDoc<Settings>({
	kind: "ace.settings",
	version: 2,
	scope: "session",
	initial: () => ({ shared: false, desktop: false }),
	migrate: (value) => ({ shared: value.shared as boolean, desktop: true }),
});

/** Channels created before new channels started unshared store no settings and stay shared. */
const LEGACY: Settings = { shared: true, desktop: true };

/** Inactivity is measured in hours, so activity is published at most this often. */
const ACTIVITY_INTERVAL = 5 * 60_000;

/** Only the local gateway can attest to the origin of an owner action. */
type ChannelRequest = Request & { localOwner?: true };

export type Options = ModelSettingsOptions & {
	manageStorage?: ManageStorage;
	id: string;
	name: string;
	/** Existing and explicitly named channels keep their name until a requested rename. */
	named?: boolean;
	/** Immutable Git branch prefix, seeded from the channel's initial name. */
	prefix?: string;
	owner: string;
	/** Current display names from the hosted gateway. Never used to identify a participant. */
	people?: room.People;
	/** Paths inside the execution environment's file system. */
	project: string;
	model?: ModelRef;
	/**
	 * The lane a forked channel's root chat starts in, recorded only in the commit that creates the
	 * root chat, so reopening never moves a chat that has since switched lanes.
	 */
	lane?: { name: string; path: string; base: string; hostCreated?: boolean };
	/**
	 * For a copy restored into another project: every chat moves to the project checkout and the
	 * original's lanes, which are worktrees of the original project, are forgotten before work resumes.
	 */
	relocate?: boolean;
	/** Administrative opens leave durable work for the configured worker. Defaults to true. */
	resume?: boolean;
	storage: Storage;
	/** Resolve model limits before work starts. History and model display use the current limits. */
	prepareModels?(): Promise<void>;
	env(cwd: string, chat?: ChatId, existingOnly?: true): ExecutionEnv;
	/** The canonical path of a file under the chat folder or project on this host. */
	localChatFile?(cwd: string, path: string): Promise<string>;
	/** Wrap shared file access for one chat. Check its mode when the file is opened. */
	planFileAccess?(env: ExecutionEnv, isPlanning: (context: Context) => Promise<boolean>): ExecutionEnv;
	/** The channel's Markdown files, in storage the host owns outside the project. */
	planFiles?: PlanFiles;
	/** A folder of skills the host carries, listed after every installed skill. */
	skills?: string;
	build?: BuildHost;
	hostEnvironment?: HostEnvironment;
	plugins?: PluginOffers & {
		hidden(): readonly string[];
		ownsTool(name: string): boolean;
		refresh(registry: Pick<Registry, "snapshot" | "install" | "uninstall">): Promise<void>;
		waitForStartup(signal: AbortSignal): Promise<void>;
		close(): Promise<void>;
	};
	desktop?: Desktop;
	/** Host-owned dispatch availability; refreshed for every request and dispatch. */
	desktopAvailable?(): boolean;
	browser?: Browser;
	images?: Images;
	tabs?: Tabs;
	directory: Directory;
	/**
	 * Reserve a new name among the runtime's channels: `exact` refuses a taken name, otherwise the
	 * name actually reserved comes back numbered. Hosted channels cannot see other channels yet.
	 */
	claim?(name: string, exact: boolean): Promise<string>;
	/** Publish a projection of committed metadata to the runtime's channel catalog. */
	onMetadata?(value: Metadata): void;
	onPlans?(value: ReturnType<Builds["summary"]>): void;
	/** Publish when the transcript last grew, in epoch milliseconds. */
	onActivity?(at: number): void;
	/** Rebuildable channel-wide projection of pi live runs, including child chats. */
	onBusy?(busy: boolean): void;
	/** Publish each run a person invoked as it ends, for their attention. */
	onRun?(run: RunEnd): void;
	/** A chat's run ended and none follows it, whoever started the run. */
	onIdle?(chat: ConversationId): void;
	/** Publish each message people and other channels' agents write, for teammates' attention. */
	onSaid?(said: Said): void;
	log: Log;
	extension?: Omit<ChannelExtension, "attach"> & {
		attach?(harness: Harness, admission: ApprovalAdmission): void | Promise<void>;
	};
	/** Host-owned document producers join before native storage closes. */
	feed?(harness: Harness, submitInput: Channel["submitInput"]): Promise<{ close(): Promise<void>; pending(): boolean; stop?(chat: ConversationId): void }>;
};

type Send = (event: Event) => void;
type MessageEvent = Extract<Event, { kind: "message" }>;
type SystemNotice = ReviewNotice | BuildNotice | PlanNotice;
type NoticeIndex = {
	entries: Map<number, SystemNotice>; submissions: Map<number, SystemNotice>;
	pendingEntries: Set<number>; pendingSubmissions: Set<number>;
};
type PlanDelivery = {
	chat: ConversationId;
	requestId: string;
	record: SubmissionRecord;
	pickedUp: boolean;
	runError?: string;
};
/** `reacted` once a reactions event, which carries the chat's whole state, has been sent. */
type Listener = {
	chat: ChatId;
	send: Send;
	captions: boolean;
	actions: boolean;
	typing: boolean;
	panels: boolean;
	agent: boolean;
	reacted?: boolean;
};

export class Channel {
	#options: Options;
	#modelSettings: ModelSettings;
	#harness: Harness;
	#earlierUsage = new Map<ConversationId, { before: EntryId; receipts: UsageReceipt[] }>();
	#log: Log;
	#refreshPlugins?: (signal?: AbortSignal) => Promise<void> | undefined;
	#metadata: Metadata;
	#plans: Plans;
	#builds: Builds;
	#planState?: Readonly<PlansState>;
	#planPlacements = new Map<ConversationId, PlanCommentPlacements>();
	#pendingPlanDeliveries: PlanDelivery[][] = [];
	#planDeliveries?: Promise<void>;
	#approvals: Approvals;
	#channelApprovals: ReturnType<typeof channelApprovals>;
	/** Committed settings, maintained from pi's commit stream before native dispatch. */
	#settings: Settings;
	#active = 0;
	/** Each live run's inputs, from pi's `LiveDoc`. */
	#runs = new Map<ConversationId, readonly SubmissionId[]>();
	#publishedBusy?: boolean;
	#unsubscribe?: () => void;
	#unbind?: () => void;
	#resuming?: Promise<void>;
	#closed?: Promise<void>;
	#feed?: Awaited<ReturnType<NonNullable<Options["feed"]>>>;
	#backgroundTasks = new Set<Promise<unknown>>();
	#admissions = new Map<ChatId, Promise<unknown>>();
	#canvasStarts = new SharedWork<SubmissionId>();
	#canvasSubmissions = new Map<string, SubmissionId>();
	// Only a dormant worker’s checkout can be purged. Check its recovery refs once per opening.
	#checkedLanes = new Set<string>();
	#changingModes = new Map<ChatId, Promise<unknown>>();
	#listeners = new Set<Listener>();
	/** Chats with a captioning pass in progress; `true` when another pass must follow it. */
	#captioning = new Map<ConversationId, boolean>();
	#closing = new AbortController();

	private constructor(
		options: Options,
		modelSettings: ModelSettings,
		harness: Harness,
		log: Log,
		value: Metadata,
		settings: Settings,
		plans: Plans,
		approvals: Approvals,
	) {
		this.#options = options;
		this.#modelSettings = modelSettings;
		this.#harness = harness;
		this.#log = log;
		this.#metadata = value;
		this.#settings = settings;
		this.#plans = plans;
		this.#builds = new Builds(harness, log, {
			hosted: !!options.people,
			shared: () => this.#settings.shared,
			canInvoke: (author, shared) => this.#canInvoke(author, shared),
			admit: (chat, action) => this.#admitted(chat, action),
			submitInput: this.submitInput.bind(this),
			stop: async (chat, by, at, requestId, label) =>
				this.#stopChat(await this.#conversation(chat), { by, label }, requestId ? { at, requestId } : undefined, true),
			host: options.build,
		});
		this.#approvals = approvals;
		this.#channelApprovals = channelApprovals(harness, options.storage, log,
			chat => this.#conversation(chat), async chat => (await this.#readNotices(chat)).entries);
	}

	static async open(options: Options): Promise<Channel> {
		let ownedHarness: Harness | undefined;
		let ownedChannel: Channel | undefined;
		let unbind: (() => void) | undefined;
		try {
		const log = scoped(options.log, { channel: options.id });
		let channel: Channel;
		const planning: IsPlanning = async (chat, context) =>
			isPlanning(channel.#harness, chat, context, id => channel.#changingModes.get(id));
		const canEnterPlan: IsPlanning = (chat, context) => channel.#harness.commit(async tx => {
			const conversation = await tx.conversation(chat);
			return !!conversation && !conversation.owner && !channel.#builds.agent(chat);
		}, context);
		const registry = createRegistry();
		const reason = toolRefusal(planning, !!options.planFileAccess, log,
			(chat, scope) => channel.#builds.paused(chat, scope));
		registry.install({ name: "ace-tool-guard", hooks: [hook(ToolTask, {
			async beforeTool({ name }, { conversationId }, scope) {
				const block = await reason(name, conversationId, scope);
				if (block) return { block };
			},
		})] });
		const { plugins } = options;
		const environmentFor: HarnessOptions["env"] = async ({ cwd, conversationId }, context) => {
			const folder = cwd || options.project;
			const { planFileAccess } = options;
			const chatPlanning = (context: Context) => planning(conversationId, context);
			if (options.extension?.environment?.(folder) === false) {
				if (!planFileAccess || !await chatPlanning(context).catch(() => false)) return;
				// An environment granted by plan mode stays confined for its lifetime.
				return planFileAccess(options.env(folder, conversationId), async () => true);
			}
			const env = options.env(folder, conversationId);
			return planFileAccess?.(env, chatPlanning) ?? env;
		};
		const modelSettings = new ModelSettings(options, chat => channel.#builds.agent(chat)?.role, options.extension?.thinkingLevel, environmentFor);
		if (options.routing) registry.install(modelSettings.extension);
		registry.install(logging(log, plugins && (name => name === PLUGIN_SEARCH || plugins.ownsTool(name))));
		registry.install(CodingTools);
		const handoffs = new Handoffs(options.directory);
		registry.install(handoffs.extension);
		const waits = new PersonWaits((chat, phase) => {
			if (channel.#closing.signal.aborted) return;
			const task = Promise.resolve().then(() => channel.#asked(chat, phase))
				.catch(error => log("warn", "run.attention", failure(error)));
			channel.#backgroundTasks.add(task);
			void task.finally(() => channel.#backgroundTasks.delete(task));
		});
		const questions = new Questions(waits, options.people);
		const approvals = new Approvals(waits, error => log("warn", "approval.dismiss.failed", failure(error)),
			() => ({ harness: channel.#harness, permissions: channel.#accessSettings().permissions,
				coordinates: chat => channel.coordinates(chat), planBranch: (chat, folder) => channel.#builds.planBranch(chat, folder),
				project: options.project, log }),
			(chat, work) => channel.#admitted(chat, work));
		registry.install(questions.extension);
		const execute = options.desktop;
		const available = () => !!channel && channel.#settings.desktop && (options.desktopAvailable?.() ?? true);
		if (execute) {
			registry.install(desktop(async (request, context) => {
				// Check every dispatch, including child chats and calls from already-active runs.
				if (!channel.#settings.desktop) {
					return {
						text: "Desktop tools are off for this channel. No desktop operation ran.",
						isError: true,
						outcome: "refused",
					};
				}
				return execute(request, context);
			}));
		}
		if (options.browser) registry.install(browser(options.browser));
		if (options.images) registry.install(images(options.images));
		if (options.tabs) registry.install(tabs(options.tabs));
		registry.install(subagent(
			(handle, input, scope) => channel.submitInput(handle, input, scope),
			(tx, chat, requested) => modelNamedByOwner(tx, chat, requested, modelSettings),
			questions.extension,
		));
		if (options.manageStorage) registry.install(storageTool(options.manageStorage, approvals, () => !channel.#settings.shared));
		registry.install(modelTool(modelSettings, async (tx, from, role, part) => {
			if (role === "main") return part === undefined
				? { chat: ROOT_CONVERSATION_ID }
				: { refusal: "Omit the path scope for the main agent." };
			return channel.#builds.findAgent(tx, from, role, part);
		}));
		registry.install(metadata((value) => channel.#changed(value), options.claim));
		registry.install(messaging(options.directory, options.people));
		const role = (chat: number) => channel.#builds.agent(chat)?.role;
		registry.install(
			defineExtension({ name: "ace-channel", sections: [
				room.section(options, role),
				environment(
					options.hostEnvironment,
					chat => role(chat) ?? (chat === ROOT_CONVERSATION_ID ? "main chat" : "thread chat"),
					planning,
					options.ownTools,
					{ models: options.models, used: async (id, scope) => contextTokens((await channel.#activeContext(id, scope))?.messages) },
					() => channel.#accessSettings().permissions,
					!!options.people,
				),
				instructions(options.models, options.skills),
			] }),
		);
		registry.install(approvals.extension);
		registry.install(planModeExtension(planning, canEnterPlan));
		const plans = new Plans(options.planFiles);
		const plan = plans.extension(planning, canEnterPlan, questions.ask, (chat, work) => channel.#admitted(chat, work), log);
		if (plan) registry.install(plan);
		registry.install(canvasTool((by, panel, part) => channel.#point(by, by, panel, part)));
		registry.install(planCommentAnswers(planning));
		const { agents, query, clearInheritedQuery } = buildTools(() => channel.#builds);
		registry.install(agents);
		if (options.build?.query) registry.install(query);
		const installGuarded = install(registry, options.extension, reason);
		const nativeSearch = (model: ModelRef | undefined) => {
			if (!model) return;
			if (options.ownTools?.(model.provider)) return "codex";
			if (options.models.getModel(model.provider, model.modelId)?.api === "neuve-runtime") return "claude";
		};
		const discovery = plugins && pluginDiscovery(
			(id, context) => channel.#harness.conversation(id, context),
			nativeSearch, planning, plugins.ownsTool,
			async (tools, id, context) => tools.some(tool => plugins.nativeTool?.(tool.name)) &&
				await approvals.attended(channel.#harness, id, context)
				? tools.filter(tool => !plugins.nativeTool?.(tool.name))
				: tools,
		);
		if (discovery) installGuarded(discovery.extension);
		const unpublishedPlugins = new Set<string>();
		const pluginRegistry = {
			snapshot: () => registry.snapshot(),
			uninstall: (extension: Parameters<Registry["uninstall"]>[0]) => {
				unpublishedPlugins.delete(extension.name);
				return registry.uninstall(extension);
			},
			install: (extension: Parameters<typeof installGuarded>[0]) => {
				if (channel && channel.#closing.signal.aborted) return;
				unpublishedPlugins.add(extension.name);
				const names = new Set(extension.tools?.map(tool => tool.name));
				return installGuarded({
					...extension,
					tools: extension.tools?.map(tool => discovery?.guard(tool) ?? tool),
					sections: extension.sections?.map(section => ({
						...section,
						async render(input, context) {
							if (await planning(input.conversationId, context)) return;
							const search = nativeSearch(input.agent.model);
							const http = search === "codex" ? plugins?.httpTools() : undefined;
							const candidates = input.agent.tools.filter(tool => names.has(tool.name) &&
								(!http || http.has(tool.name) || plugins?.nativeTool?.(tool.name)));
							const tools = candidates.some(tool => plugins?.nativeTool?.(tool.name)) &&
								await approvals.attended(input.read, input.conversationId, context)
								? candidates.filter(tool => !plugins?.nativeTool?.(tool.name))
								: candidates;
							if (!tools.length) return;
							const listed = search === "claude" ? [] : http ? tools.filter(tool => http.has(tool.name)) : tools;
							const text = await section.render({ ...input, agent: { ...input.agent, tools: listed } }, context);
							if (text === undefined || !listed.length) return text;
							return `${text}\n\n${search === "codex"
								? "Use Codex's tool discovery to load tools from the `neuve_plugins` server on demand."
								: `Use \`${PLUGIN_SEARCH}\` to load these tools before calling them.`}`;
						},
					})),
				});
			},
		};
		let pluginRefresh: Promise<void> | undefined;
		const refreshPlugins = plugins && ((signal?: AbortSignal) => {
			unpublishedPlugins.clear();
			pluginRefresh ??= plugins.refresh(pluginRegistry)
				.catch(() => log("warn", "plugin.refresh.unavailable"))
				.finally(() => { pluginRefresh = undefined; });
			if (signal) return plugins.waitForStartup(signal).then(() => { unpublishedPlugins.clear(); });
		});
		const visible = execute || plugins
			? capabilities(registry, () => [
				...(execute && !available() ? [DESKTOP_EXTENSION] : []),
				...(plugins?.hidden() ?? []),
				...unpublishedPlugins,
			])
			: registry;
		refreshPlugins?.();
		const harness = await Harness.open(options.storage, {
			models: planModeModels(options.models, provider => approvals.receivesAttendance(provider), plugins && {
				...plugins,
				deferredTools: () => new Map<string, string | undefined>(visible.snapshot().tools().flatMap(({ tool }) => {
					if (!deferredPluginTool(tool)) return [];
					const codexApp = "codexApp" in tool && typeof tool.codexApp === "string" ? tool.codexApp : undefined;
					return [[tool.name, codexApp]];
				})),
			}, modelSettings.verify),
			registry: options.people ? room.hostedRegistry(visible) : visible,
			settings: { get extensions() { return registry.snapshot().installed().filter(extension => extension.name !== query.name); } },
			conversationCreated: clearInheritedQuery,
			env: environmentFor,
			onReport: (error) => log("error", "harness.report", failure(error)),
		}, context);
		ownedHarness = harness;
		unbind = await observe(harness, options.extension);
		// Only a new channel stores its settings at creation; an existing one without them is legacy.
		if (!await harness.conversation(ROOT_CONVERSATION_ID, context)) {
			await harness.commit(async (tx) => void await tx.doc(SettingsDoc), context);
		}
		const { lane } = options;
		await harness.root(context, {
			agent: { model: options.model, cwd: lane?.path || options.project, ...(options.extension?.thinkingLevel ? {thinkingLevel: options.extension.thinkingLevel} : {}) },
			...(lane
				? {
					init: async (tx, chat) => {
						const { name, hostCreated, ...assigned } = lane;
						(await tx.doc(LanesDoc)).lanes[name] = { chat, ...assigned, ...(hostCreated && { hostCreated }) };
					},
				}
				: {}),
		});
		const value = await harness.commit(async (tx) => {
			await tx.doc(ChatModesDoc);
			const doc = await tx.doc(MetadataDoc);
			// A missing document is the version 0 upgrade; existing pi metadata always wins.
			if (!doc.name) {
				doc.name = options.name;
				doc.named = options.named ?? true;
			}
			return { name: doc.name, summary: doc.summary, revision: doc.revision };
		}, context);
		const settings = await harness.snapshot(SettingsDoc, context);
		channel = new Channel(
			options,
			modelSettings,
			harness,
			log,
			value,
			settings || LEGACY,
			plans,
			approvals,
		);
		ownedChannel = channel;
		channel.#refreshPlugins = refreshPlugins;
		channel.#unbind = unbind;
		channel.#changed(value);
		// Scheduling has not resumed and no caller has this channel yet, so the initial snapshot
		// and subscription cannot miss a run transition. LiveDoc forks start empty in pi.
		channel.#planState = await recoverPlanCommentSends(harness, await harness.snapshot(PlansDoc, context), context);
		channel.#builds.observe(await channel.#builds.restoreAgentThread());
		await channel.#restoreRunsAndHandoffs(handoffs);
		for (const submission of (await harness.inspect(context)).submissions) channel.#observeCanvasStart(submission);
		let opened = false;
		channel.#unsubscribe = harness.subscribeCommits(({ changes }) => {
			const commentMessages = channel.#observePlanCommentSends(changes);
			const unannouncedEntries = new Set<EntryId>();
			for (const change of changes) {
				channel.#channelApprovals.changed(change);
				if (change.type !== "submission") continue;
				const submission = change.value;
				channel.#observeCanvasStart(submission);
				const workMessage = isWorkMessageSubmission(submission);
				const mention = isMentionSubmission(submission);
				const subagentTask = submission.type === "input" && reservedSubagentRequestId(submission.requestId);
				if (workMessage) handoffs.buildSteer(submission);
				if (submission.entry !== undefined && (workMessage || mention || subagentTask || channel.#builds.isBrief(submission))) {
					unannouncedEntries.add(submission.entry);
				}
				channel.#builds.postedMention(submission);
			}
			const selected = new Set<ConversationId>();
			const ended: [ConversationId, readonly SubmissionId[]][] = [];
			const began: [ConversationId, SubmissionId][] = [];
			const reviewed: ConversationId[] = [];
			const endedChats: ConversationId[] = [];
			for (const change of changes) {
				if (change.type === "entry" && CompactionEntry.is(change.value)) {
					log("info", "chat.compacted", { chat: change.value.conversationId, reason: change.value.data.reason });
				}
				if (change.type === "entry" && change.value.model?.[0]?.role === "assistant") {
					channel.#caption(change.value.conversationId);
				}
				if (change.type === "entry" && !room.isMessageToAgent(change.value) && !unannouncedEntries.has(change.value.id)) {
					channel.#said(change.value, commentMessages?.has(change.value.id));
				}
				if (change.type !== "document") continue;
				if (change.record.scope.kind === "conversation"
					&& (change.record.kind === PendingModelDoc.definition.kind
						|| change.record.kind === AgentDoc.definition.kind && (!change.ops.length || change.ops.some(([kind, path]) =>
							kind === "r" || Array.isArray(path) && (path[0] === "model" || path[0] === "thinkingLevel"))))) {
					selected.add(change.record.scope.conversationId);
				}
				if (change.record.kind === BuildsDoc.definition.kind) {
					const woken = channel.#builds.observe(change.value as BuildsState | null);
					if (options.resume !== false && woken.length) void Promise.resolve().then(() => channel.#builds.resume(woken));
					continue;
				}
				// Commit order, not request completion order, decides the state clients see.
				if (change.record.kind === SettingsDoc.definition.kind) {
					channel.#settings = change.value as Settings;
					channel.#broadcast();
					continue;
				}
				if (change.record.kind === MessagesDoc.definition.kind) {
					const { scope } = change.record;
					const value = change.value as Messages | null;
					if (scope.kind === "conversation" && value) {
						const chat = scope.conversationId;
						channel.#sendChat("actions", { kind: "reactions", chat, reactions: value.reactions });
					}
					continue;
				}
				if (change.record.kind === InboxDoc.definition.kind) {
					const { scope } = change.record;
					if (scope.kind === "conversation") {
						handoffs.inbox(scope.conversationId, change.value as InboxState | null);
						waits.inbox(scope.conversationId, change.value as InboxState | null);
					}
					continue;
				}
				if (change.record.kind === ApprovalRequestsDoc.definition.kind) {
					const { scope } = change.record;
					if (scope.kind === "conversation") approvals.changed(harness, scope.conversationId, change.value as ApprovalRequestsState | null);
					continue;
				}
				if (change.record.kind === ReviewCardsDoc.definition.kind && change.record.scope.kind === "conversation") {
					reviewed.push(change.record.scope.conversationId);
				}
				if (change.record.kind !== LiveDoc.definition.kind) continue;
				const { scope } = change.record;
				if (scope.kind !== "conversation") continue;
				const { run } = (change.value || {}) as LiveState;
				const inputs = channel.#runs.get(scope.conversationId);
				if (inputs && inputs[0] !== run?.inputs[0]) {
					endedChats.push(scope.conversationId);
					if (!run || channel.#builds.agent(scope.conversationId)) ended.push([scope.conversationId, inputs]);
				}
				if (run) {
					channel.#runs.set(scope.conversationId, run.inputs);
					if (inputs?.[0] !== run.inputs[0]) {
						began.push([scope.conversationId, run.inputs[0]!]);
					}
				} else if (inputs) {
					channel.#runs.delete(scope.conversationId);
					channel.#caption(scope.conversationId);
					channel.#options.onIdle?.(scope.conversationId);
				}
			}
			if (opened && changes.some(change => change.type === "document" && change.record.kind === LiveDoc.definition.kind
				&& !(change.value as LiveState | null)?.run)) {
				channel.#schedulePlanReconcile();
			}
			if (endedChats.length) void channel.#builds.replyToMentions();
			if (reviewed.length) void channel.#builds.refreshReviews(reviewed)
				.catch(error => log("error", "build.review.failed", failure(error)));
			// Ending a run settles its inputs in the same commit, in no particular change order.
			for (const [chat, inputs] of ended) {
				const task = channel.#ended(chat, inputs, changes);
				channel.#backgroundTasks.add(task);
				void task.finally(() => channel.#backgroundTasks.delete(task));
			}
			for (const [chat, input] of began) void channel.#builds.state(chat, "running", input, true);
			for (const chat of selected) void Promise.resolve().then(() => channel.#publishSelection(chat))
				.catch(error => channel.#log("warn", "agent.selection.failed", failure(error)));
			if (changes.some(change => change.type === "document"
				&& (change.record.kind === PlansDoc.definition.kind || change.record.kind === BuildsDoc.definition.kind))) {
				channel.#publishPlans();
			}
			// Publish once per atomic commit, not once per chat or streaming delta.
			channel.#publishBusy();
			// A run's end refreshes usage. A later receipt can still change it, even with no caption text.
			if (changes.some(change => change.type === "entry" && AuxiliaryUsageEntry.is(change.value)
				&& !channel.#runs.has(change.value.conversationId))) {
				channel.#broadcast({ usageChanged: true });
			}
			if (changes.some((change) => change.type === "entry" && !room.isMessageToAgent(change.value))) channel.#activity();
		});
		await channel.#builds.refreshReviews();
		channel.#publishPlans();
		if (options.relocate) {
			await harness.commit(async (tx) => {
				for await (const records of pages(cursor => tx.scanConversations({}, 256, cursor))) {
					for (const record of records) {
						if (record.id !== channel.#builds.agentThread) await configure(tx, record.id, { cwd: options.project });
					}
				}
				(await tx.doc(LanesDoc)).lanes = {};
			}, context);
		}
		// Opening resumes work a crash interrupted; a killed channel left only terminal tasks behind.
		await options.extension?.attach?.(harness, {
			onStop: stop => approvals.registerStop(stop),
			onApprovalAnswer: send => approvals.registerAnswer(send),
			commandPermissions: (chat, folder) => approvals.commands(chat, folder),
			requestAttendance: owns => approvals.registerRuntimeModels(owns),
			agentAdmission: chat => channel.#builds.agentAdmission(chat, channel.#runs.get(chat)?.[0]),
		});
		await channel.#reconcilePlanModes("open");
		const prepareModels = options.resume !== false && options.prepareModels;
		const deferred = prepareModels && await channel.#hasRecoverableWork();
		const feed = Promise.resolve().then(async () => {
			channel.#feed = await options.feed?.(harness, channel.submitInput.bind(channel));
		});
		if (prepareModels && deferred) {
			const resuming = feed.then(() => prepareModels.call(options)).then(() => {
				if (!channel.#closing.signal.aborted) return channel.#resumeWork();
			});
			channel.#resuming = resuming;
			channel.#backgroundTasks.add(resuming);
			void resuming.then(() => {
				channel.#resuming = undefined;
			}, error => {
				void channel.close().catch(cleanup => log("error", "channel.close.failed", failure(cleanup)));
				log("error", "channel.resume.failed", failure(error));
			}).finally(() => {
				channel.#backgroundTasks.delete(resuming);
			});
		}
		await feed;
		if (options.resume !== false && !deferred) await channel.#resumeWork();
		log("info", "channel.open", { name: value.name, project: options.project });
		opened = true;
		channel.#schedulePlanReconcile();
		return channel;
		} catch (error) {
			const errors: unknown[] = [error];
			if (!ownedChannel) {
				try {
					await options.plugins?.close();
				} catch (cleanup) {
					errors.push(cleanup);
				}
			}
			if (ownedChannel) {
				try {
					await ownedChannel.close();
				} catch (cleanup) {
					errors.push(cleanup);
				}
			} else if (ownedHarness) {
				try {
					await ownedHarness.close(context);
				} catch (cleanup) {
					errors.push(cleanup);
				}
				try {
					unbind?.();
				} catch (cleanup) {
					errors.push(cleanup);
				}
			} else {
				try {
					await options.storage.close(context);
				} catch (cleanup) {
					errors.push(cleanup);
				}
			}
			if (errors.length > 1)
				throw new AggregateError(errors, "Channel startup and cleanup failed");
			throw error;
		}
	}

	/** Background recovery, which the worker observes to retire a channel that failed to open. */
	get recovered(): Promise<void> | undefined { return this.#resuming; }

	/** Runs a client request, logging its outcome with the caller's `trace` id. */
	async handle(request: ChannelRequest, send: Send, trace?: string): Promise<unknown> {
		if (this.#closed) throw new Error("The channel is shutting down");
		const start = Date.now();
		const fields = {
			...(trace ? { trace } : {}),
			op: request.op,
			...("chat" in request && request.chat !== undefined ? { chat: request.chat } : {}),
			...("author" in request ? { author: request.author } : {}),
			...("requestId" in request && request.requestId ? { requestId: request.requestId } : {}),
			...("model" in request && request.model ? { model: request.model } : {}),
		};
		const quiet = request.op === "watch" || request.op === "info" || request.op === "models" || request.op === "history";
		try {
			if (this.#resuming && !quiet && request.op !== "tool-image" && request.op !== "chat-file") {
				await this.#resuming;
				if (this.#closed) throw new Error("The channel is shutting down");
			}
			const value = await this.#handle(request, send);
			this.#log(quiet ? "debug" : "info", "request", { ...fields, ms: Date.now() - start, ...result(value) });
			return value;
		} catch (error) {
			// Refused requests are expected; their message is enough.
			const message = error instanceof Error ? error.message : String(error);
			this.#log("warn", "request.failed", { ...fields, ms: Date.now() - start, error: message });
			throw error;
		}
	}

	async #handle(request: ChannelRequest, send: Send): Promise<unknown> {
		switch (request.op) {
			case "info":
				return this.info(request.includeAutomatic);
			case "models":
				return this.#modelSettings.listed();
			case "say":
				return this.#admitted(request.chat, () => this.#say(request));
			case "ask":
				if (request.chat !== undefined && request.chat === this.#builds.agentThread) {
					return this.#admitted(request.chat, () => this.#say({ ...request, op: "say" }));
				}
				return this.#ask(request);
			case "select":
				return this.#admitted(request.chat, () => this.#pick(request));
			case "chat":
				return this.#chat(request);
			case "answer": {
				this.#author(request.author);
				await this.#mayInvoke(request.author);
				const { id } = await this.#conversation(request.chat);
				const answers = "text" in request ? request.text : request.answers;
				return answer(this.#harness, id, request.call, request.author, answers, context, this.#options.people);
			}
			case "skip": {
				this.#author(request.author);
				await this.#mayInvoke(request.author);
				const { id } = await this.#conversation(request.chat);
				return answer(this.#harness, id, request.call, request.author, null, context, this.#options.people);
			}
			case "approval-answer":
				return this.#admitted(request.chat, async () => {
					requirePerson(request.author);
					this.#author(request.author);
					await this.#mayInvoke(request.author);
					const { id } = await this.#conversation(request.chat);
					return this.#approvals.answer(this.#harness, id, { ...request, label: room.label(request.author, this.#options.people) });
				});
			case "plan":
				return this.#admitted(request.chat, async () => {
					const { id } = await this.#conversation(request.chat);
					return this.#plans.read(this.#harness, id, request.plan, context);
				});
			case "plan-approve": {
				const { id, plan, state } = await this.#admitted(request.chat, async () => {
					this.#author(request.author);
					if (room.isAgent(request.author)) throw new ChannelRefusal("person_required", "Only a person can approve a plan.");
					await this.#mayInvoke(request.author);
					const { id } = await this.#conversation(request.chat);
					const approveBuild = (tx: Tx, fresh?: Parameters<Builds["approve"]>[3]) => {
						// Pi publishes changes to Agent access made during the plan read before this commit.
						const refusal = this.#invokeRefusal(request.author, this.#settings.shared);
						if (refusal) throw refusal;
						return this.#builds.approve(tx, id, request.hash, fresh);
					};
					let admission: ReturnType<Builds["approve"]> | undefined;
					let exit: ModeTransition | undefined;
					const plan = await this.#plans.approve(this.#harness, id, request.plan, request.hash, request.author, context,
						async (tx, stored, approved) => {
							const label = room.label(approved.by, this.#options.people);
							exit = await requestPlanExit(tx, id, { plan: stored.plan.id, hash: stored.plan.hash });
							admission = approveBuild(tx, { stored, approved, ...(label && { label }) });
							await admission;
						});
					const state = await (admission ?? this.#harness.commit(tx => approveBuild(tx), context));
					if (exit) await this.#planExited(exit);
					return { id, plan, state };
				});
				const build = buildId(id, plan.hash);
				if (state) this.#log("info", "build.recorded", { build, state });
				if (this.#options.resume !== false) void this.#builds.resume([build]);
				return plan;
			}
			case "plan-comment":
			case "plan-comment-reply":
			case "plan-comment-edit":
			case "plan-comment-remove":
			case "plan-comments-send":
				return this.#admitted(request.chat, async settled => {
					const conversation = await this.#writableChat(request.chat);
					this.#author(request.author);
					if (room.isAgent(request.author)) throw new ChannelRefusal("person_required", "Only a person can manage plan comments.");
					await this.#flushPlanDeliveries();
					if (request.op === "plan-comments-send") {
						this.#clientRequestId(request.requestId);
						await this.#mayInvoke(request.author);
						return this.#recordPlanCommentSend(conversation, request, settled);
					}
					const { id } = conversation;
					return request.op === "plan-comment"
						? keepPlanComment(this.#plans, this.#harness, id, request, context)
						: changePlanComment(this.#harness, id, request, this.#planPlacementCache(id), context);
				});
			case "panel-change": {
				this.#author(request.author);
				return this.#harness.commit(async tx => ({
					recorded: changePanel(await findPanel(tx, request.panel), request.author, request.change, request),
				}), context);
			}
			case "react": {
				this.#author(request.author);
				const { id } = await this.#conversation(request.chat);
				const entry = request.entry as EntryId;
				const reaction = { from: request.author, emoji: request.emoji };
				return react(this.#harness, id, entry, reaction, !!request.remove, context);
			}
			case "delete":
			case "edit": {
				this.#author(request.author);
				const { id } = await this.#writableChat(request.chat);
				const record = await this.#editableMessage(id, request.entry as EntryId);
				return request.op === "edit"
					? edit(this.#harness, record, request.author, request.text, context)
					: remove(this.#harness, record, request.author, context);
			}
			case "stop": {
				this.#author(request.author);
				// Whoever can't start a run here can't end the owner's either.
				await this.#mayInvoke(request.author);
				const conversation = await this.#conversation(request.chat);
				return this.#stopChat(conversation, { by: request.author, label: room.label(request.author, this.#options.people) },
					this.#runs.has(conversation.id) ? { at: Date.now() } : undefined);
			}
			case "build-merge":
				this.#author(request.author);
				if (room.isAgent(request.author)) throw new ChannelRefusal("person_required", "Only a person can merge a plan.");
				await this.#mayInvoke(request.author);
				return this.#builds.mergePull(request);
			case "build-stop":
				this.#author(request.author);
				if (room.isAgent(request.author)) throw new ChannelRefusal("person_required", "Only a person can stop the plan's agents.");
				await this.#mayInvoke(request.author);
				return this.#builds.stop(request.build, request.author, room.label(request.author, this.#options.people));
			case "kill":
				this.#author(request.author);
				await this.#mayInvoke(request.author);
				return this.kill(request.author);
			case "share":
				return this.#share(request);
			case "desktop":
			case "permissions":
				return this.#access(request);
			case "rename":
				return this.#rename(request);
			case "watch":
				return this.#watch(request, send);
			case "history":
				return this.#history(request);
			case "tool-image":
				return this.#toolImage(request);
			case "chat-file":
				return this.#chatFile(request);
			case "panel-pointer":
				this.#author(request.author);
				return this.#point(request.author, request.window, request.panel, request.part);
			case "typing": {
				this.#author(request.author);
				const { id } = await this.#conversation(request.chat);
				this.#sendChat("typing", { kind: "typing", chat: id, author: request.author });
				return;
			}
			case "changes": {
				const { cwd, lane, tip } = await this.#place(request.chat);
				return changes(this.#options.env(cwd), cwd, this.#options.project, lane, context, tip);
			}
			case "fetch": {
				const { cwd, lane, tip } = await this.#place(request.chat);
				const at = tip ? this.#options.project : cwd;
				return fetchBase(this.#options.env(at), at, lane?.base, context);
			}
			case "patch": {
				const { cwd, lane, tip } = await this.#place(request.chat);
				const { env, project } = this.#options;
				return patch(env(cwd), cwd, project, lane?.base, request.file, request.state, context, tip, request.whole);
			}
			case "wait": {
				const submission = await this.#harness.submission(
					request.submission as SubmissionId,
					context,
				);
				if (!submission) throw new Error(`Unknown submission ${request.submission}`);
				return (await submission.wait(context)).status;
			}
		}
	}

	async info(includeAutomatic = true): Promise<ChannelInfo> {
		const { id, project, owner } = this.#options;
		const { name, summary, revision } = (await this.#harness.snapshot(MetadataDoc, context))!;
		const records: ConversationRecord[] = [];
		for await (const page of conversationPages(this.#harness)) records.push(...page);
		const lanes = (await this.#harness.snapshot(LanesDoc, context))?.lanes || {};
		const modes = (await this.#harness.snapshot(ChatModesDoc, context))?.chats || {};
		const byPath = new Map(Object.entries(lanes).map(([lane, { path }]) => [path, lane]));
		const chats: Chat[] = await Promise.all(records.filter(record => record.id !== this.#builds.agentThread).map(async (record) => {
			const [agent, live, spent, modelChange] = await Promise.all([
				this.#harness.snapshot(AgentDoc, record.id, context),
				this.#harness.snapshot(LiveDoc, record.id, context),
				this.#harness.snapshot(UsageDoc, record.id, context),
				this.#harness.snapshot(PendingModelDoc, record.id, context),
			]);
			const cwd = agent?.cwd;
			const lane = cwd && byPath.get(cwd);
			const window = agent?.model
				&& this.#options.models.getModel(agent.model.provider, agent.model.modelId)?.contextWindow;
			const history = window || (spent && (Object.keys(spent.models).length || spent.tools.caption))
				? await this.#activeContext(record.id) : undefined;
			const earlier = history?.head?.head && await this.#priorUsage(record.id, history.head.head);
			const chat: Chat = {
				id: record.id, busy: !!live?.run,
				usage: chatUsage(spent, record.id, history?.entries, this.#options.extension?.priced, earlier),
			};
			chat.mode = modes[record.id] ?? "ace";
			const membership = this.#builds.agent(record.id);
			if (membership) {
				const { build, role, part } = membership;
				chat.build = { id: build, role, ...(part === undefined ? {} : { part }) };
			}
			const used = contextTokens(history?.messages);
			if (window && used) chat.context = { used, window };
			if (record.owner) chat.parent = record.owner.conversationId;
			if (agent?.model) chat.model = agent.model;
			if (modelChange?.decision) chat.decision = modelChange.decision;
			if (modelChange?.pending) chat.pending = modelChange.pending;
			chat.effort = agent?.thinkingLevel || "off";
			if (lane) Object.assign(chat, { lane, cwd });
			return chat;
		}));
		// Without a usable key there is nothing to name; asking says so.
		const automatic = includeAutomatic ? await this.#modelSettings.automatic().catch(() => undefined) : undefined;
		return {
			id,
			name,
			summary,
			revision,
			project,
			owner,
			...this.#accessSettings(),
			chats,
			...(automatic ? { automatic } : {}),
		};
	}

	/** Resets and compaction hide earlier calls. Entries before the active head are immutable. */
	async #priorUsage(chat: ConversationId, before: EntryId) {
		const cached = this.#earlierUsage.get(chat);
		if (cached?.before === before) return cached.receipts;
		const prefix = cached && cached.before < before ? cached : undefined;
		const query = { conversationId: chat, maxEntryId: (before - 1) as EntryId, ...(prefix && { minEntryId: prefix.before }) };
		const added: UsageReceipt[] = [];
		for await (const entries of pages(cursor => this.#harness.commit(tx => tx.scanEntries(query, 256, cursor), context))) {
			for (const entry of entries) {
				const receipt = usageReceipt(entry, chat);
				if (receipt) added.push(receipt);
			}
		}
		const receipts = (prefix?.receipts ?? []).concat(added.reverse());
		this.#earlierUsage.set(chat, { before, receipts });
		return receipts;
	}

	async #activeContext(id: ConversationId, scope = context) {
		const conversation = await this.#harness.conversation(id, scope);
		return conversation?.context(scope);
	}

	get busy(): boolean {
		return this.#runs.size > 0;
	}

	get observing(): boolean { return this.#feed?.pending() ?? false; }

	/** Reconsider pending starts after the host lets its agents run again. */
	resumeBuilds() {
		if (this.#options.resume !== false) return this.#builds.resume();
	}

	async isIdle(): Promise<boolean> {
		return !this.busy && !this.#builds.pending;
	}

	async #restoreRunsAndHandoffs(handoffs: Handoffs): Promise<void> {
		for await (const records of conversationPages(this.#harness)) {
			for (const { id } of records) {
				if (id === this.#builds.agentThread) continue;
				const live = await this.#harness.snapshot(LiveDoc, id, context);
				if (live?.run) this.#runs.set(id, live.run.inputs);
				if (!this.#builds.agent(id)) continue;
				const inbox = await this.#harness.snapshot(InboxDoc, id, context);
				for (const item of inbox?.items ?? []) {
					if (item.mode === "write") continue;
					const submission = await (await this.#harness.submission(item.id, context))?.status(context);
					if (submission && isWorkMessageSubmission(submission)) handoffs.buildSteer(submission);
				}
			}
		}
		this.#publishBusy();
	}

	#publishBusy(): void {
		const busy = this.busy;
		if (busy === this.#publishedBusy) return;
		try {
			this.#options.onBusy?.(busy);
			this.#publishedBusy = busy;
		} catch (error) {
			this.#log("warn", "busy.publish", failure(error));
		}
	}

	async #ended(
		chat: ConversationId,
		inputs: readonly SubmissionId[],
		changes: readonly CommitChange[],
	): Promise<void> {
		const settled = new Map<SubmissionId, SubmissionRecord>();
		for (const change of changes) {
			if (change.type === "submission") settled.set(change.value.id, change.value);
		}
		const first = settled.get(inputs[0]!);
		const last = settled.get(inputs.at(-1)!);
		if (!first || first.type !== "input" || (first.status !== "done" && first.status !== "unanswered") || !last) return;
		const outcome = last.status === "done"
			? "done"
			: last.reason === "aborted" || last.reason === "reset"
			? "stopped"
			: "failed";
		const response = changes.findLast(change => change.type === "entry" &&
			change.value.conversationId === chat && change.value.model?.[0]?.role === "assistant");
		const message = response?.type === "entry" ? response.value.model?.[0] : undefined;
		await this.#builds.endRun(chat, first, message?.role === "assistant" ? message : undefined);
		await this.#publishRun(chat, inputs.map((id) => settled.get(id)), outcome);
	}

	#planPlacementCache(chat: ConversationId): PlanCommentPlacements {
		let placements = this.#planPlacements.get(chat);
		if (!placements) {
			placements = new PlanCommentPlacements();
			placements.retain(this.#planState, chat);
			this.#planPlacements.set(chat, placements);
		}
		return placements;
	}

	#observePlanCommentSends(changes: readonly CommitChange[]): Set<EntryId> | undefined {
		const plans = changes.find(change => change.type === "document" && change.record.kind === PlansDoc.definition.kind);
		if (plans?.type === "document") {
			this.#planState = (plans.value as PlansState | null) ?? undefined;
			for (const [chat, placements] of this.#planPlacements) placements.retain(this.#planState, chat);
		}
		if (!this.#planState?.sends) return;
		const entries = new Set<EntryId>();
		const deliveries = changes.flatMap((change): PlanDelivery[] => {
			if (change.type !== "submission") return [];
			const { conversationId: chat, requestId, entry, id } = change.value;
			if (change.value.type !== "input" || requestId === undefined) return [];
			const batch = planCommentBatch(this.#planState, chat, requestId);
			if (!batch || (batch.receipt && batch.receipt.submission !== id)) return [];
			if (entry !== undefined) entries.add(entry);
			if (batch.settled) return [];
			const live = changes.find(change => change.type === "document" && change.record.kind === LiveDoc.definition.kind
				&& change.conversationId === chat);
			const run = live?.type === "document" ? (live.value as LiveState | null)?.run : undefined;
			const failed = changes.find(change => change.type === "task" && change.value.conversationId === chat
				&& change.value.kind === GenerationTask.definition.name && change.value.state.outcome?.error);
			const runError = failed?.type === "task" ? failed.value.state.outcome?.error?.message : undefined;
			return [{ chat, requestId, record: change.value, pickedUp: run?.inputs.includes(id) ?? false, runError }];
		});
		if (deliveries.length) {
			this.#pendingPlanDeliveries.push(deliveries);
			void this.#flushPlanDeliveries().catch(error => this.#log("warn", "plan.comments.delivery.failed", failure(error)));
		}
		return entries;
	}

	#flushPlanDeliveries(): Promise<void> {
		if (this.#planDeliveries) return this.#planDeliveries;
		if (!this.#pendingPlanDeliveries.length) return Promise.resolve();
		// A watcher can see Pi's transcript entry before the carried items are marked sent.
		// A crash there leaves the entry and staged batch. Retry drains these updates in-process.
		// Reopening reconciles the staged batch against Pi's durable submission.
		this.#planDeliveries = Promise.resolve().then(async () => {
			try {
				for (let deliveries; (deliveries = this.#pendingPlanDeliveries[0]);) {
					await this.#harness.commit(async tx => {
						const state = await tx.doc(PlansDoc);
						for (const { chat, requestId, record, pickedUp, runError } of deliveries) {
							const batch = planCommentBatch(state, chat, requestId);
							if (batch) updatePlanCommentDelivery(state, batch, record, pickedUp, runError);
						}
					}, context);
					this.#pendingPlanDeliveries.shift();
				}
			} finally {
				this.#planDeliveries = undefined;
			}
		});
		return this.#planDeliveries;
	}

	/** A run waiting on a person needs the same attention as one that ended. */
	async #asked(chat: ConversationId, phase: "question" | "answered"): Promise<void> {
		const inputs = this.#runs.get(chat);
		if (!inputs) return;
		await this.#builds.state(chat, phase === "question" ? "waiting" : "running", inputs[0]);
		const submissions = await Promise.all(inputs.map(async (id) => {
			const submission = await this.#harness.submission(id, context);
			return submission?.status(context);
		}));
		await this.#publishRun(chat, submissions, phase);
	}

	async #publishRun(
		chat: ConversationId,
		submissions: (SubmissionRecord | undefined)[],
		outcome: RunEnd["outcome"],
	): Promise<void> {
		try {
			// The newest human input names who is waiting; agents' inputs are their parents' work.
			const input = await this.#harness.commit(async (tx) => {
				let planEntry: EntryId | undefined;
				for (const submission of submissions.toReversed()) {
					if (submission?.type !== "input" || submission.conversationId !== chat || submission.entry === undefined) continue;
					if (this.#builds.isBrief(submission) || (isMentionSubmission(submission) && this.#builds.agent(chat))) continue;
					if (submission.requestId && reservedPlanRequestId(submission.requestId)
						&& (await tx.doc(ChatModesDoc)).entered?.[chat]?.includes(submission.requestId)) {
						planEntry ??= submission.entry;
						continue;
					}
					const human = room.human((await tx.entry(submission.entry))!);
					if (human && !room.isAgent(human.author)) return { author: human.author, submission: submission.id };
				}
				if (planEntry === undefined) return;
				// The Plan mode input resumes the person's prior request in a separate run.
				const mentionsByChat = new Map<ConversationId, Set<EntryId>>();
				const query = { conversationId: chat, maxEntryId: (planEntry - 1) as EntryId };
				for await (const entries of pages(cursor => tx.scanEntries(query, 32, cursor))) {
					for (const entry of entries) {
						const human = room.human(entry);
						if (!human?.invoked || room.isAgent(human.author)) continue;
						const source = entry.conversationId;
						if (this.#builds.agent(source)) {
							const mentions = mentionsByChat.get(source) ?? await this.#mentionInputEntries(source);
							mentionsByChat.set(source, mentions);
							if (mentions.has(entry.id)) continue;
						}
						return { author: human.author };
					}
				}
			}, context);
			if (!input) return;
			const feed = input.submission === undefined ? undefined : await this.#harness.snapshot(ReviewFeedDoc, chat, context);
			const notice = Object.entries(feed?.notices ?? {}).find(([, notice]) =>
				notice.delivered && notice.chat === chat && notice.submission === input.submission
			);
			const system: ReviewNotice | undefined = notice ? { kind: "neuve:review:terminal", review: notice[0] } : undefined;
			this.#options.onRun?.({ chat, at: Date.now(), outcome, author: input.author, ...(system ? { system } : {}) });
		} catch (error) {
			this.#log("warn", "run.publish", failure(error));
		}
	}

	async #mentionInputEntries(chat: ConversationId) {
		const entries = new Set<EntryId>();
		for await (const submissions of pages(cursor => this.#options.storage.scanSubmissions({ conversationId: chat }, 256, cursor, context))) {
			for (const submission of submissions) {
				if (isMentionSubmission(submission) && submission.entry !== undefined) entries.add(submission.entry);
			}
		}
		return entries;
	}

	/** Durably abort every chat's work, including background subagents, so reopening resumes none of it. */
	/** The channel's chats as a seed another channel can import. */
	export(): Promise<Seed> {
		return exportSeed(this.#harness);
	}

	/** Fills a new channel from a seed, `shift` milliseconds later than its own times. */
	import(value: Seed, shift?: number): Promise<void> {
		return importSeed(this.#harness, value, shift);
	}

	/** `author`'s kill records a Stop in each chat it ended, so their next runs know. */
	async kill(author?: string): Promise<void> {
		await this.#resuming;
		if (this.#closed) throw new Error("The channel is shutting down");
		const { chats } = await this.info();
		const busy = chats.filter((chat) => chat.busy);
		const label = author && room.label(author, this.#options.people);
		this.#log("warn", "channel.kill", { chats: busy.map((c) => c.id) });
		await Promise.all(chats.map(async (chat) => {
			const conversation = await this.#harness.conversation(chat.id as ConversationId, context);
			if (!conversation) return;
			if (author) await this.#approvals.stop(conversation.id, { by: author, ...(label && { label }) });
			await conversation.abort(context, { background: true });
		}));
		await this.#flushPlanDeliveries();
		if (!author) return;
		const at = Date.now();
		await Promise.all(busy.map(async (chat) => {
			const conversation = await this.#conversation(chat.id);
			await conversation.submit({ type: "write", entry: room.stop(author, at, !!this.#options.people, label) }, context);
		}));
	}

	close(): Promise<void> {
		return (this.#closed ??= Promise.resolve().then(async () => {
			const errors: unknown[] = [];
			try {
				this.#log("info", "channel.close");
			} catch (error) {
				errors.push(error);
			}
			this.#closing.abort();
			const builds = this.#builds.close();
			try { await this.#feed?.close(); } catch (error) { errors.push(error); }
			// Native close seals admission and joins generation and tool tasks before storage closes.
			// Join channel notifications and captions while they can still read the store.
			await Promise.allSettled(this.#backgroundTasks);
			await Promise.allSettled(this.#admissions.values());
			await builds;
			await this.#approvals.close();
			await this.#flushPlanDeliveries().catch(error => errors.push(error));
			try {
				await this.#harness.close(context);
			} catch (error) {
				errors.push(error);
			}
			try { await this.#options.plugins?.close(); } catch (error) { errors.push(error); }
			for (const remove of [this.#unsubscribe, this.#unbind]) {
				try {
					remove?.();
				} catch (error) {
					errors.push(error);
				}
			}
			this.#runs.clear();
			this.#canvasSubmissions.clear();
			try {
				this.#publishBusy();
			} catch (error) {
				errors.push(error);
			}
			if (errors.length > 1)
				throw new AggregateError(errors, "Channel close failed");
			if (errors.length === 1) throw errors[0];
		}));
	}

	/**
	 * Where a chat works: its current lane's worktree, or the project checkout before it has one.
	 * When agents work in isolates, that folder on the host does not hold the chat's work, so `tip`
	 * names the refs in the project where its HEAD and working tree arrive.
	 */
	async #place(
		chat: ChatId | undefined,
	): Promise<{ cwd: string; lane?: { name: string; base?: string }; tip?: Tip }> {
		const { id } = await this.#conversation(chat);
		const cwd = (await this.#harness.snapshot(AgentDoc, id, context))?.cwd || this.#options.project;
		const isolates = this.#options.build?.isolates;
		const found = await this.laneAt(cwd);
		const branch = found?.chat === id ? isolates?.pushBranch?.(cwd) : undefined;
		const tip = isolates ? { tip: { head: isolates.ref(id, cwd), work: isolates.work(id, cwd), ...(branch ? { branch } : {}) } } : {};
		if (!found) return { cwd, ...tip };
		const { name, base } = found;
		return { cwd, lane: base ? { name, base } : { name }, ...tip };
	}

	coordinates(chat: number) { return this.#builds.coordinates(chat); }

	isolatePlanRef(chat: number, cwd?: string) { return this.#builds.isolatePlanRef(chat, cwd); }

	/** The same command policy for the runtime hook and the isolate's execution server. */
	commandPermissions(chat: number, lane: string) { return this.#approvals.commands(chat as ConversationId, lane); }

	/** The implementers whose proof this chat may list as their build's reviewer. */
	reviewed(chat: number) { return this.#builds.reviewed(chat); }

	/** The lane, its holder and its comparison base from the same channel snapshot. */
	async laneAt(path: string) {
		const lanes = (await this.#harness.snapshot(LanesDoc, context))?.lanes || {};
		const found = Object.entries(lanes).find(([, lane]) => lane.path === path);
		if (found) return { name: found[0], ...found[1] };
	}

	async #conversation(chat: ChatId | undefined): Promise<Conversation> {
		const conversation = await this.#harness.conversation(
			(chat ?? ROOT_CONVERSATION_ID) as ConversationId,
			context,
		);
		if (!conversation) throw new Error(`No chat ${chat}`);
		return conversation;
	}

	async #writableChat(chat: ChatId | undefined): Promise<Conversation> {
		const conversation = await this.#conversation(chat);
		if (this.#builds.agent(conversation.id)) throw new Error("An agent's chat is read-only.");
		return conversation;
	}

	async #stopChat(
		conversation: Conversation,
		{ by, label }: { by: string; label: string | undefined },
		note?: { at: number; requestId?: string },
		background = false,
	) {
		// An idle chat has no unanswered submission to tell the feed that it was stopped.
		this.#feed?.stop?.(conversation.id);
		await this.#approvals.stop(conversation.id, { by, ...(label && { label }) });
		await conversation.abort(context, { background });
		await this.#flushPlanDeliveries();
		if (note) await conversation.submit({ type: "write", entry: room.stop(by, note.at, !!this.#options.people, label), requestId: note.requestId }, context);
	}

	#author(author: string) {
		if (!room.isAuthor(author)) throw new Error(`Invalid author ${author}`);
	}

	async #editableMessage(chat: ConversationId, entry: EntryId) {
		const target = await messageEntry(this.#harness, chat, entry, context);
		const feed = await this.#harness.snapshot(ReviewFeedDoc, chat, context);
		for (const notice of Object.values(feed?.notices ?? {})) {
			if (notice.chat !== chat) continue;
			const requestId = notice.requestId;
			const record = notice.delivered && notice.submission !== undefined
				? await (await this.#harness.submission(notice.submission as SubmissionId, context))?.status(context)
				: !notice.delivered && requestId
					? await this.#harness.commit(tx => tx.submissionByRequest(chat, requestId), context)
					: undefined;
			if (record?.type === "input" && record.conversationId === chat && record.entry === entry)
				throw new Error("Neuve review system messages cannot be edited or deleted");
		}
		return target;
	}

	async #messagePosted(submission: SubmissionId): Promise<MessagePosted> {
		const handle = await this.#harness.submission(submission, context);
		if (!handle) throw new Error(`Unknown submission ${submission}`);
		const { entry } = await handle.status(context);
		return { submission, ...(entry === undefined ? {} : { entry }) };
	}

	async #say(request: Extract<Request, { op: "say" }>) {
		this.#clientRequestId(request.requestId);
		this.#author(request.author);
		const conversation = await this.#writableChat(request.chat);
		room.checkAttachments(request);
		const label = room.label(request.author, this.#options.people);
		const mention = this.#mention(request, conversation.id, label);
		const requestId = mention?.requestId ?? request.requestId;
		const { author, text, images, files, agents } = request;
		const value = requestId && digest({ op: "say", author, text, images, files, agents });
		if (mention) {
			const existing = await this.#checkMessage(conversation.id, mention.requestId, value!, mention);
			if (existing !== undefined) return this.#messagePosted(existing);
		}
		// The chat's next run reads this message, so it must fit the model the chat has now.
		const stored = await this.#harness.snapshot(PendingModelDoc, conversation.id, context);
		const model = stored?.pending?.model ?? (await conversation.agent(context)).model;
		if (model && request.files?.length) await this.#options.prepareModels?.();
		const selected = model && this.#options.models.getModel(model.provider, model.modelId);
		if (selected) room.checkContext(selected, request);
		const entry = room.draft(request.author, request.text, Date.now(), request, label);
		const existing = await this.#afterMentionStops(() => this.#harness.commit(async tx => {
			if (requestId && value) {
				const claimed = await this.#claimMessage(tx, conversation.id, requestId, value, mention);
				if (claimed !== undefined) return claimed;
			}
			delete (await tx.doc(OwnerInputDoc, conversation.id)).input;
		}, context));
		if (existing !== undefined) return this.#messagePosted(existing);
		const submission = await conversation.submit({
			type: "write",
			entry,
			...(requestId ? { requestId } : {}),
		}, context);
		return this.#messagePosted(submission.id);
	}

	#mention({ agents, author, text, requestId }: Extract<Request, { op: "say" | "ask" }>, thread: ConversationId, label?: string): Mention | undefined {
		if (!agents || (thread === this.#builds.agentThread && !agents.length)) return;
		return { thread, author, ...(label && { label }), text, requestId: requestId ?? crypto.randomUUID(), agents: [...new Set(agents)] as ConversationId[] };
	}

	#mentionRefusal(author: string) {
		const access = this.#invokeRefusal(author, this.#settings.shared);
		if (room.isAgent(author))
			return new ChannelRefusal("person_required", [
				"Only a person can mention a plan's agents.",
				...(access === undefined ? [] : [access.message]),
			].join(" "));
		return access;
	}

	#checkMessage(chat: ConversationId, requestId: string, value: string, mention: Mention | undefined) {
		return this.#harness.commit(async tx => {
			const existing = await admitted(tx, chat, requestId, value);
			if (existing !== undefined) return existing;
			if (mention) {
				await this.#builds.checkMention(tx, mention, this.#mentionRefusal(mention.author));
			}
		}, context);
	}

	async #claimMessage(tx: Tx, chat: ConversationId, requestId: string, value: string, mention: Mention | undefined) {
		const existing = await claim(tx, chat, requestId, value);
		if (existing === undefined && mention) await this.#builds.recordMention(tx, mention, this.#mentionRefusal(mention.author));
		return existing;
	}

	async #afterMentionStops<T>(admit: () => Promise<T>): Promise<T> {
		for (;;) {
			try { return await admit(); }
			catch (error) {
				if (!(error instanceof MentionStopping)) throw error;
				await Promise.all(error.builds.map(build => this.#builds.finishStops(build)));
			}
		}
	}

	async #ask(request: Extract<ChannelRequest, { op: "ask" }>) {
		this.#clientRequestId(request.requestId);
		if (!request.canvas) return this.#admitted(request.chat, async settled => this.#messagePosted(await this.#admit(request, settled)));
		if (room.isAgent(request.author)) throw new ChannelRefusal("person_required", "Only a person can ask from a canvas.");
		const { id, part } = request.canvas;
		if (part === undefined) {
			this.#author(request.author);
			const refusal = this.#invokeRefusal(request.author, this.#settings.shared);
			if (refusal) throw refusal;
		}
		const key = part === undefined ? CANVAS_REQUEST_PREFIX + digest({ version: 1, canvas: id, text: request.text }) : undefined;
		const active = key === undefined ? undefined : this.#canvasSubmissions.get(key);
		const received = this.#harness.commit(async tx => {
			const panel = await findPanel(tx, id);
			if (!panel) throw new Error(unknownCanvas);
			return { chat: panel.chat, title: panel.title, suggestionOpen: !!panel.suggestion };
		}, context);
		if (key === undefined) {
			const { chat, title } = await received;
			return this.#admitted(chat, async settled => this.#messagePosted(await this.#admit({ ...request, chat }, settled, { point: { id, part: part!, title } })));
		}
		if (active !== undefined) {
			await this.#writableChat((await received).chat);
			return this.#messagePosted(active);
		}

		const work = this.#canvasStarts.run({
			scope: "canvas-start", key,
			run: async () => {
				const task = received.then(receipt => this.#startCanvas(request, key, receipt));
				this.#backgroundTasks.add(task);
				try {
					return { kind: "succeeded", value: await task };
				} finally {
					this.#backgroundTasks.delete(task);
				}
			},
		});
		const [{ outcome }] = await Promise.all([work, received]);
		if (outcome.kind === "failed") throw outcome.error;
		return this.#messagePosted(outcome.value);
	}

	#observeCanvasStart({ type, id, requestId, status }: SubmissionRecord) {
		if (type !== "input" || !requestId?.startsWith(CANVAS_REQUEST_PREFIX)) return;
		const key = requestId.slice(0, requestId.lastIndexOf(":"));
		if (status === "queued" || status === "placed") this.#canvasSubmissions.set(key, id);
		else if (this.#canvasSubmissions.get(key) === id) this.#canvasSubmissions.delete(key);
	}

	async #startCanvas(request: Extract<ChannelRequest, { op: "ask" }>, key: string,
		{ chat, suggestionOpen }: { chat: ChatId; suggestionOpen: boolean },
	): Promise<SubmissionId> {
		await this.#writableChat(chat);
		if (suggestionOpen) throw new Error("Keep or put back the suggestion first.");
		const startRequestId = `${key}:${crypto.randomUUID()}`;
		return this.#admitted(chat, settled => this.#admit({ ...request, chat }, settled, { startRequestId }));
	}

	async #recordPlanCommentSend(
		conversation: Conversation, request: Extract<Request, { op: "plan-comments-send" }>, settled: Promise<unknown>,
	): Promise<PlanCommentReceipt> {
		const chat = conversation.id;
		const requestId = request.requestId ?? crypto.randomUUID();
		const value = digest({ op: request.op, author: request.author, plan: request.plan });
		const existing = await this.#harness.commit(tx => admitted(tx, chat, requestId, value), context);
		if (existing !== undefined) {
			const receipt = planCommentBatch(this.#planState, chat, requestId)?.receipt;
			if (!receipt || receipt.submission !== existing) throw new Error("The plan comment send receipt is missing.");
			return receipt;
		}
		const batch = await preparePlanCommentSend(this.#planState, chat, request, this.#planPlacementCache(chat), this.#options.people);
		const bound = async (tx: Tx) => {
			if (await claim(tx, chat, requestId, value) !== undefined) {
				throw new Error(`Request ${requestId} was admitted by a concurrent request`);
			}
			await stagePlanCommentBatch(tx, chat, requestId, batch);
		};
		const input: InputSubmissionDraft = {
			type: "input", content: room.content(request.author, batch.message.text, undefined, room.label(request.author, this.#options.people)), whenBusy: "steer", requestId,
		};
		const queuedParents = new Set(batch.items.flatMap(({ comment, reply }) =>
			reply && comment.sent && comment.sent.entry === undefined ? [comment.sent.submission] : []));
		const cancellation = queuedParents.size ? withCancel(context) : undefined;
		const refusal = `Nothing was sent. ${KEPT_PLAN_REPLIES_REASON}`;
		// Pi publishes each withdrawal before checking cancellation for the next submission commit.
		const unsubscribe = cancellation && this.#harness.subscribeCommits(({ changes }) => {
			if (changes.some(change => change.type === "submission" && queuedParents.has(change.value.id)
				&& change.value.status === "unanswered" && change.value.entry === undefined)) {
				cancellation.cancel(new Error(refusal));
			}
		});
		let submission: SubmissionId | undefined;
		try {
			for (const parent of queuedParents) {
				const handle = await this.#harness.submission(parent as SubmissionId, context);
				const record = await handle?.status(context);
				if (record?.entry === undefined && record?.status !== "queued") throw new Error(refusal);
			}
			const ownerText = request.author === this.#options.owner
				? batch.items.flatMap(({ comment, reply }) => {
					const written = reply ?? comment;
					return written.author === request.author ? [written.text] : [];
				}).join("\n")
				: undefined;
			submission = await this.#invoke(conversation, {
				bound, mode: "plan", attended: undefined, input, settled, ownerText,
			}, cancellation?.context ?? context);
		} catch (error) {
			if (planCommentBatch(this.#planState, chat, requestId)) {
				await this.#harness.commit(tx => discardPlanCommentBatch(tx, chat, requestId), context)
					.catch(cleanup => this.#log("warn", "plan.comments.cleanup.failed", failure(cleanup)));
			}
			throw error;
		} finally {
			unsubscribe?.();
		}
		await this.#flushPlanDeliveries();
		const receipt = planCommentBatch(this.#planState, chat, requestId)?.receipt;
		if (!receipt || receipt.submission !== submission) throw new Error("The plan comment send receipt is missing.");
		return receipt;
	}

	#clientRequestId(requestId: string | undefined) {
		if (reservedReviewRequestId(requestId)) throw new Error("The neuve.review: request-ID namespace is reserved for the host");
		if (reservedBuildRequestId(requestId)) throw new Error("The neuve.build: request-ID namespace is reserved for the host.");
		if (reservedPlanRequestId(requestId)) throw new Error("The neuve.plan:enter: request-ID namespace is reserved for the host.");
		if (requestId?.startsWith(CANVAS_REQUEST_PREFIX)) throw new Error("The neuve.canvas: request-ID namespace is reserved for the host");
		if (reservedSubagentRequestId(requestId)) throw new Error("The subagent: request-ID namespace is reserved for the host.");
	}

	async #admitted<T>(id: ChatId | undefined, admit: (settled: Promise<T>) => Promise<T>): Promise<T> {
		const chat = id || ROOT_CONVERSATION_ID;
		const previous = this.#admissions.get(chat) || Promise.resolve();
		// Selection and submission must stay together across concurrent clients.
		const pending: Promise<T> = previous.catch(() => {}).then(async () => {
			if (this.#refreshPlugins) await this.#refreshPlugins(this.#closing.signal);
			return admit(pending);
		});
		this.#admissions.set(chat, pending);
		try {
			return await pending;
		} finally {
			if (this.#admissions.get(chat) === pending) this.#admissions.delete(chat);
		}
	}

	submitInput(handle: Pick<ConversationHandle, "id" | "submit">, input: InputSubmissionDraft, callContext: Context): Promise<Submission>;
	submitInput(handle: Pick<ConversationHandle, "id" | "submit">, input: InputSubmissionDraft, callContext: Context, canSubmit: () => boolean): Promise<Submission | undefined>;
	async submitInput(handle: Pick<ConversationHandle, "id" | "submit">, input: InputSubmissionDraft, callContext: Context, canSubmit?: () => boolean): Promise<Submission | undefined> {
		await this.#resuming;
		if (this.#closed) throw new Error("The channel is shutting down");
		return this.#admitted(handle.id, () => this.#submitInput(handle, input, callContext, canSubmit));
	}

	async #submitInput(handle: Pick<ConversationHandle, "id" | "submit">, input: InputSubmissionDraft, callContext: Context, canSubmit?: () => boolean) {
		if (handle.id === this.#builds.agentThread) throw new Error("The agent thread has no agent of its own.");
		if (canSubmit?.() === false) return;
		const { requestId } = input;
		if (requestId && await this.#harness.commit(tx => tx.submissionByRequest(handle.id, requestId), callContext)) {
			// A recovered tool can collect its existing submission even if the account is now exhausted.
			return handle.submit(input, callContext);
		}
		await this.#options.prepareModels?.();
		const selection = await this.#modelSettings.check(this.#harness, handle.id, {}, callContext, input);
		if (canSubmit?.() === false) return;
		await this.#placeChatLane(handle.id, callContext);
		if (canSubmit?.() === false) return;
		const mention = isMentionSubmission(input);
		const { author, text } = room.input(input.content);
		const ownerText = mention && author === this.#options.owner ? text : undefined;
		return this.#submit(handle, input, selection, ownerText, callContext);
	}

	async #submit(handle: Pick<ConversationHandle, "id" | "submit">, input: InputSubmissionDraft, selection: ModelSelection, ownerText: string | undefined, callContext: Context, localOwner = false): Promise<Submission> {
		const chat = handle.id;
		const requestId = input.requestId ?? (ownerText === undefined ? undefined : crypto.randomUUID());
		const undo = await this.#harness.commit(async tx => {
			if (requestId !== undefined && await tx.submissionByRequest(chat, requestId)) return;
			const agent = await tx.doc(AgentDoc, chat);
			const change = await tx.doc(PendingModelDoc, chat);
			const owner = await tx.doc(OwnerInputDoc, chat);
			const previous = {
				model: agent.model ? { ...agent.model } : null,
				thinkingLevel: agent.thinkingLevel ?? null,
			};
			const priorChange = copyJson(change) as typeof change;
			const priorInput = owner.input && { ...owner.input };
			await this.#modelSettings.select(tx, chat, selection, true);
			const configured = !sameModel(previous.model ?? undefined, agent.model)
				|| previous.thinkingLevel !== (agent.thinkingLevel ?? null);
			const selected = { model: agent.model && { ...agent.model }, effort: agent.thinkingLevel };
			const applied = { model: change.pending?.model && { ...change.pending.model }, effort: change.pending?.effort };
			const lastEntry = configured ? (await tx.scanEntries({ conversationId: chat }, 1)).items[0]?.id : undefined;
			owner.input = ownerText !== undefined && requestId !== undefined ? { requestId, text: ownerText, ...(localOwner && { localOwner: true as const }) } : undefined;
			return async (tx: Tx) => {
				if (requestId !== undefined && await tx.submissionByRequest(chat, requestId)) return;
				(await tx.doc(OwnerInputDoc, chat)).input = priorInput;
				const agent = await tx.doc(AgentDoc, chat);
				if (configured) {
					// Pi can pick up a queued run between commits. Preserve the selection if it did.
					if ((await tx.doc(LiveDoc, chat)).run
						|| (await tx.scanEntries({ conversationId: chat }, 1)).items[0]?.id !== lastEntry
						|| !sameModel(agent.model, selected.model) || agent.thinkingLevel !== selected.effort) return;
					await configure(tx, chat, previous);
				}
				const change = await tx.doc(PendingModelDoc, chat);
				if (sameModel(change.pending?.model, applied.model) && change.pending?.effort === applied.effort) {
					change.pending = priorChange.pending;
					change.decision = priorChange.decision;
					change.automatic = priorChange.automatic;
					change.inherited = priorChange.inherited;
				}
			};
		}, callContext);
		try {
			return await handle.submit(requestId === undefined ? input : { ...input, requestId }, callContext);
		} catch (error) {
			if (undo) {
				try { await this.#harness.commit(undo, context); }
				catch (rollback) {
					throw new AggregateError([error, rollback], "The chat could not restore its model settings after admission failed.");
				}
			}
			throw error;
		}
	}

	async #admit(request: Extract<ChannelRequest, { op: "ask" }>, settled: Promise<unknown>,
		{ point, startRequestId }: { point?: { id: string; part: string; title: string }; startRequestId?: string } = {},
	): Promise<SubmissionId> {
		this.#author(request.author);
		if (request.model !== undefined || request.effort !== undefined || request.automatic !== undefined) {
			this.#maySelect(request.author);
		}
		room.checkAttachments(request);
		if (!request.agents) await this.#mayInvoke(request.author);
		const conversation = await this.#writableChat(request.chat);
		const label = room.label(request.author, this.#options.people);
		const mention = this.#mention(request, conversation.id, label);
		const requestId = mention?.requestId ?? request.requestId;
		const { author, text, images, files, model, automatic, effort, mode, attended, agents } = request;
		let bound: ((tx: Tx) => Promise<void>) | undefined;
		if (requestId) {
			const value = digest({ op: "ask", author, text, images, files, model, automatic, effort, mode, attended, agents });
			// A retry gets its submission back without selecting again, so it never undoes a later choice.
			const existing = await this.#checkMessage(conversation.id, requestId, value, mention);
			if (existing !== undefined) return existing;
			bound = async (tx) => {
				if (await this.#claimMessage(tx, conversation.id, requestId, value, mention) !== undefined) {
					throw new Error(`Request ${requestId} was admitted by a concurrent request`);
				}
			};
		}
		if (mode !== undefined && room.isAgent(author)) throw new ChannelRefusal("person_required", "Only a person can set the chat's mode.");
		if (attended !== undefined && room.isAgent(author)) throw new ChannelRefusal("person_required", "Only a person can set the chat's attendance.");
		let selection: ModelSelection = request;
		if (point) {
			const { id, part, title } = point;
			const name = `${part} in ${title}`.replace(/[\r\n\u0085\u2028\u2029]+/g, " ");
			selection = { ...request, files: [{ name, text: `${name}\nCanvas ${id} › ${part}` }] };
			room.checkAttachments(selection);
		}
		const inputRequestId = startRequestId ?? requestId;
		const input: InputSubmissionDraft = {
			type: "input",
			content: room.content(author, text, selection, label),
			whenBusy: "steer",
			...(inputRequestId ? { requestId: inputRequestId } : {}),
		};
		const ownerText = startRequestId === undefined && author === this.#options.owner ? text : undefined;
		return this.#afterMentionStops(() => this.#invoke(conversation, {
			bound, mode, attended, input, settled, selection, ownerText,
			localOwner: ownerText !== undefined && !!request.localOwner && !!attended && !mention && !agents && conversation.id === ROOT_CONVERSATION_ID,
		}));
	}

	async #pick(request: Extract<Request, { op: "select" }>) {
		this.#author(request.author);
		this.#maySelect(request.author);
		const conversation = await this.#conversation(request.chat);
		if (conversation.id === this.#builds.agentThread) throw new Error("The agent thread has no agent of its own.");
		const agent = this.#builds.agent(conversation.id);
		if (agent && !await this.#harness.commit(tx => tx.submissionByRequest(conversation.id, agent.requestId), context)) {
			throw new Error(waitForBrief);
		}
		if (this.#options.routing) await this.#options.prepareModels?.();
		return this.#harness.commit(tx => this.#modelSettings.select(tx, conversation.id, request), context);
	}

	#publishPlans() {
		if (!this.#options.onPlans) return;
		try {
			const builds = this.#builds.summary();
			const drafts = Object.entries(this.#planState?.chats ?? {})
				.flatMap(([chat, plans]) => plans.flatMap(({ plan }) => plan.state === "draft"
					? [{ chat: Number(chat), id: plan.id, title: plan.title, written: plan.written }]
					: []))
				.sort((left, right) => left.written - right.written)
				.map(({ chat, id, title }) => ({ chat, id, title }));
			this.#options.onPlans(drafts.length ? { ...(builds ?? { branches: [] }), drafts } : builds);
		}
		catch (error) { this.#log("error", "build.summary.failed", failure(error)); }
	}

	#canInvoke(author: string, shared: boolean): boolean {
		// Hosts rewrite every client's author, so an agent author is another channel's agent on this
		// host, already running as the owner's user. Sharing gates teammates, not those handoffs.
		return author === this.#options.owner || room.isAgent(author) || shared;
	}

	#invokeRefusal(author: string, shared: boolean) {
		if (this.#canInvoke(author, shared)) return;
		const { owner, people } = this.#options;
		const name = people ? room.label(owner, people) : owner;
		const who = name ? `its owner, ${name},` : "the channel owner";
		return new ChannelRefusal("agent_access_off", `Agent access is off in this channel, so only ${who} can ask its agents.`);
	}

	async #mayInvoke(author: string) {
		const settings = await this.#harness.snapshot(SettingsDoc, context);
		const refusal = this.#invokeRefusal(author, settings?.shared !== false);
		if (refusal) throw refusal;
	}

	/** Runs within chat admission, or before scheduling resumes; never changes another lane. */
	async #placeChatLane(chat: ConversationId, callContext: Context): Promise<void> {
		const host = this.#options.build;
		if (!host) return;
		const cwd = (await this.#harness.snapshot(AgentDoc, chat, callContext))?.cwd || this.#options.project;
		// Plan never leaves the checkout, but can restore its already assigned snapshot after archive.
		if (cwd === this.#options.project && await isPlanning(this.#harness, chat, callContext, () => undefined)) return;
		const name = `chat-${chat}`;
		const lanes = (await this.#harness.snapshot(LanesDoc, callContext))?.lanes ?? {};
		const recorded = lanes[name];
		if (cwd !== this.#options.project) {
			const laneName = Object.keys(lanes).find(key => lanes[key]!.chat === chat && lanes[key]!.path === cwd);
			if (!laneName) return;
			const lane = planAssignments(lanes, laneName.startsWith("build-") ? await this.#harness.snapshot(BuildsDoc, callContext) : undefined)[laneName]!;
			const start = this.#options.lane;
			const fork = start?.hostCreated && start.name === laneName && start.path === cwd;
			if (laneName === name && !lane.hostCreated && !fork) return;
			if (start?.name === laneName && start.path === cwd && !fork) return;
			const branch = lane.planBranch ?? `${host.branches}/${laneName}`;
			const drafts = this.#checkedLanes.has(cwd) ? undefined
				: checkoutDrafts(laneSnapshots(laneName, branch), !!host.isolates);
			if (await registeredWorktree(this.#options.env(this.#options.project), cwd, callContext, branch, drafts)) {
				this.#checkedLanes.add(cwd);
				return;
			}
			if (laneName !== name || fork) {
				// Archive removed a lane the chat started; it comes back from its branch, with its saved work.
				// The host refuses a folder it doesn't own, such as a worktree the channel was given.
				const restored = await host.worktree(laneName, undefined, fork ? { ...lane, hostCreated: true } : lane).catch(error => {
					if (!(error instanceof ForeignLaneError)) throw error;
					this.#log("warn", "chat.lane.kept", { chat, path: cwd, ...failure(error) });
				});
				if (restored) this.#log("info", "chat.lane", { chat, ...restored });
				return;
			}
		}
		if (recorded && (!recorded.hostCreated || recorded.chat !== chat)) throw new Error(`Work lane ${name} is already assigned; it was not adopted.`);
		const lane = await host.worktree({ chat, ...(recorded ? { recorded } : {}) });
		await this.#harness.commit(async tx => {
			(await tx.doc(LanesDoc)).lanes[name] = { chat, path: lane.path, base: lane.base, hostCreated: true };
			await configure(tx, chat, { cwd: lane.path });
		}, callContext);
		this.#log("info", "chat.lane", { chat, ...lane });
	}

	/** Interrupted tasks bypass selection, so place their chats before any task can run. */
	async #placeResumingChats(): Promise<void> {
		if (!this.#options.build) return;
		const chats = new Set<ConversationId>();
		for (const status of ["pending", "running", "waiting"] as const) {
			const query = { status, abortRequested: false };
			for await (const tasks of pages(cursor => this.#harness.commit(tx => tx.scanTasks(query, 256, cursor), context))) {
				for (const task of tasks) chats.add(task.conversationId);
			}
		}
		for (const chat of chats) await this.#placeChatLane(chat, context);
	}

	async #hasRecoverableWork(): Promise<boolean> {
		return this.#harness.commit(async tx => {
			for (const status of ["pending", "running", "waiting"] as const) {
				if ((await tx.scanTasks({ status, abortRequested: false }, 1)).items.length) return true;
			}
			return (await this.#options.storage.scanSubmissions({ status: "queued" }, 1, undefined, context)).items.length > 0;
		}, context);
	}

	async #resumeWork(): Promise<void> {
		await this.#builds.finishStops();
		await this.#builds.reconcileRuns();
		await this.#builds.recoverMentionEntries();
		await this.#placeResumingChats();
		if (this.#closing.signal.aborted) return;
		this.#harness.resume();
		void this.#builds.resume();
	}

	async #invoke(
		conversation: Conversation,
		{ bound, mode, attended, input, settled, selection, ownerText, localOwner }: {
			bound: ((tx: Tx) => Promise<void>) | undefined;
			mode: ChatMode | undefined;
			attended: boolean | undefined;
			input: InputSubmissionDraft;
			settled: Promise<unknown>;
			selection?: ModelSelection;
			ownerText?: string | undefined;
			localOwner?: boolean;
		},
		callContext = context,
	): Promise<SubmissionId> {
		const chat = conversation.id;
		if (chat === this.#builds.agentThread) throw new Error("The agent thread has no agent of its own.");
		let modeChange: Awaited<ReturnType<typeof setChatMode>>;
		let submission: SubmissionId;
		try {
			await this.#options.prepareModels?.();
			selection = await this.#modelSettings.check(this.#harness, chat, selection ?? {}, callContext, input, mode);
			if (mode !== undefined) this.#changingModes.set(chat, settled);
			if (mode !== undefined || bound) {
				modeChange = await this.#harness.commit(async tx => {
					await bound?.(tx);
					if (mode !== undefined) return setChatMode(tx, chat, mode);
				}, callContext);
			}
			await this.#placeChatLane(chat, callContext);
			submission = (await this.#approvals.admit(this.#harness, chat, attended, settled,
				() => this.#submit(conversation, input, selection ?? {}, ownerText, callContext, localOwner))).id;
		} catch (error) {
			if (modeChange) {
				const { previous, pendingExit } = modeChange;
				try {
					await this.#harness.commit(async tx => {
						const modes = await tx.doc(ChatModesDoc);
						if (pendingExit) {
							modes.pendingExits ??= {};
							modes.pendingExits[chat] = pendingExit;
						}
						if (previous === undefined) delete modes.chats[chat];
						else modes.chats[chat] = previous;
					}, context);
				} catch (rollback) {
					throw new AggregateError([error, rollback], "The chat could not restore its mode after admission failed.");
				}
			}
			throw error;
		} finally {
			if (mode !== undefined) this.#changingModes.delete(chat);
		}
		if (modeChange) await this.#publishSelection(chat, mode);
		return submission;
	}

	#schedulePlanReconcile() {
		if (this.#options.resume === false || this.#closing.signal.aborted) return;
		const task = Promise.resolve(this.#resuming).then(() => this.#reconcilePlanModes("background"))
			.catch(error => this.#log("error", "plan.mode.reconcile", failure(error)));
		this.#backgroundTasks.add(task);
		void task.finally(() => this.#backgroundTasks.delete(task));
	}

	async #reconcilePlanModes(phase: "open" | "background") {
		if (this.#closing.signal.aborted) return;
		const { exits, entries } = await this.#harness.commit(async tx => {
			const doc = await tx.doc(ChatModesDoc);
			const exits: ModeTransition[] = [];
			for (const id of Object.keys(doc.pendingExits ?? {})) {
				const transition = await reconcilePlanExit(tx, Number(id) as ConversationId);
				if (transition) exits.push(transition);
			}
			return { exits, entries: Object.keys(doc.pendingEntries ?? {}) };
		}, context);
		for (const transition of exits) await this.#planExited(transition, phase === "background");
		for (const id of entries) {
			const chat = Number(id) as ConversationId;
			const conversation = await this.#harness.conversation(chat, context);
			if (!conversation) continue;
			const reconcile = async () => {
				if (this.#closing.signal.aborted) return;
				const transition = await this.#harness.commit(tx => reconcilePlanEntry(tx, chat), context);
				if (!transition) return;
				const { requestId, mode } = transition;
				if (mode) {
					if (phase === "background") await this.#publishSelection(chat, mode);
					this.#log("info", "plan.mode.entered", { chat, previousChatMode: "ace", chatMode: mode });
				}
				if (phase === "open") return;
				await this.#submitInput(conversation, {
					type: "input", whenBusy: "followUp", requestId,
					content: "[Neuve system note] Plan mode is on. Write the plan for the person's latest request.",
				}, context);
				await this.#harness.commit(async tx => {
					const pending = (await tx.doc(ChatModesDoc)).pendingEntries;
					if (pending?.[chat] === requestId) delete pending[chat];
				}, context);
			};
			if (phase === "open") await reconcile();
			else await this.#admitted(chat, reconcile);
		}
	}

	async #planExited({ chat, previous, mode, approval }: ModeTransition, publish = true) {
		this.#log("info", "plan.mode.exited", { chat, previousChatMode: previous, chatMode: mode, approvedPlanId: approval.plan });
		if (publish) await this.#publishSelection(chat, mode);
	}

	async #publishSelection(chat: ConversationId, mode?: ChatMode) {
		if (!mode && ![...this.#listeners].some(listener => listener.agent)) return;
		const [agent, change] = await Promise.all([
			this.#harness.snapshot(AgentDoc, chat, context),
			this.#harness.snapshot(PendingModelDoc, chat, context),
		]);
		const model = agent?.model ?? (mode && await this.#modelSettings.automatic(mode).catch(() => undefined));
		if (model) this.#agentChanged(chat, model, agent?.thinkingLevel ?? "off", change?.pending, mode);
	}

	#agentChanged(chat: ChatId, model: ModelRef, effort: Effort, pending?: PendingModel, mode?: ChatMode) {
		const event: Event = {
			kind: "agent", chat, model, effort,
			...(pending ? { pending } : {}),
			...(mode === undefined ? {} : { mode }),
		};
		if (mode !== undefined) this.#log("info", "plan.mode.changed", { chat, mode });
		this.#notify(listener => listener.agent && (mode === undefined || listener.chat === chat) ? event : undefined);
	}

	#maySelect(author: string) {
		if (author !== this.#options.owner) throw new ChannelRefusal("owner_required", "Only the channel's owner can change an agent's model.");
	}

	async #chat(request: Extract<Request, { op: "chat" }>) {
		this.#author(request.author);
		if (request.model !== undefined) {
			this.#maySelect(request.author);
			await this.#modelSettings.checkPin(request.model);
		}
		const conversation = await this.#harness.createConversation({
			ownership: { kind: "ownerless" },
			agent: { model: request.model || this.#options.model, cwd: this.#options.project, ...(this.#options.extension?.thinkingLevel ? {thinkingLevel: this.#options.extension.thinkingLevel} : {}) },
		}, context);
		return { chat: conversation.id };
	}

	async #share(request: Extract<Request, { op: "share" }>) {
		if (request.author !== this.#options.owner) {
			throw new ChannelRefusal("owner_required", "Only the owner can change sharing");
		}
		const resumed = await this.#harness.commit(async (tx) => {
			if (request.shared && request.previous) this.#checkAccess(request.previous);
			else if (request.shared && this.#accessSettings().permissions.mode === "full-access")
				throw new Error("Full access is on. Turn on Agent access in this channel’s header to confirm what teammates can use.");
			(await tx.doc(SettingsDoc)).shared = request.shared;
			return this.#builds.share(tx, request.shared);
		}, context);
		if (this.#options.resume !== false && resumed.length) void this.#builds.resume(resumed);
	}

	#accessSettings() {
		const { shared, desktop, permissions } = this.#settings;
		const isolated = this.#options.hostEnvironment?.isolated ?? !!this.#options.build?.isolates;
		// Moving a channel out of its VM cannot carry automatic grants onto the host.
		const effective: ChannelPermissions = !permissions
			? { mode: "default", allow: [], ask: [], deny: [] }
			: this.#settings.isolated && !isolated ? { ...permissions, mode: permissions.mode === "ask" ? "ask" : "default", allow: [] } : permissions;
		return { shared, desktop, isolated, permissions: effective };
	}

	#checkAccess(previous: ChannelAccess) {
		const { shared, isolated, permissions } = this.#accessSettings();
		if (!isDeepStrictEqual(previous, { shared, isolated, permissions }))
			throw new Error("The channel’s access changed. Reopen the dialog and check the new settings before saving.");
	}

	async #access(request: Extract<Request, { op: "desktop" | "permissions" }>) {
		if (request.author !== this.#options.owner) {
			throw new ChannelRefusal("owner_required", request.op === "desktop"
				? "Only the owner can change desktop tools access"
				: "Only the owner can change channel permissions.");
		}
		await this.#harness.commit(async (tx) => {
			const doc = await tx.doc(SettingsDoc);
			// A legacy channel's first write would otherwise store the unshared default.
			doc.shared = this.#settings.shared;
			if (request.op === "desktop") {
				if (typeof request.enabled !== "boolean") throw new Error("enabled must be a boolean");
				doc.desktop = request.enabled;
			} else {
				if (this.busy) throw new Error("Stop the channel’s active work or wait for it to finish before changing permissions.");
				this.#checkAccess(request.previous);
				doc.desktop = this.#settings.desktop;
				doc.isolated = request.previous.isolated;
				doc.permissions = request.permissions;
			}
		}, context);
	}

	async #rename(request: Extract<Request, { op: "rename" }>): Promise<Metadata> {
		if (request.author !== this.#options.owner) {
			throw new ChannelRefusal("owner_required", "Only the owner can rename the channel");
		}
		const name = validateName(request.name);
		const value = await this.#harness.commit(async (tx) => {
			const doc = await tx.doc(MetadataDoc);
			if (doc.name !== name) {
				doc.name = await this.#options.claim?.(name, true) || name;
				doc.revision++;
			}
			doc.named = true;
			return { name: doc.name, summary: doc.summary, revision: doc.revision };
		}, context);
		this.#changed(value);
		return value;
	}

	#changed(value: Metadata): void {
		if (value.revision < this.#metadata.revision) return;
		this.#metadata = value;
		try {
			this.#options.onMetadata?.(value);
		} catch (error) {
			this.#log("warn", "metadata.publish", failure(error));
		}
		this.#broadcast();
	}

	/** Every metadata event carries the whole current state, so the newest one a client saw wins. */
	#broadcast(hint?: { usageChanged: true }): void {
		this.#notify(listener => hint?.usageChanged && !listener.captions
			? undefined : { ...this.#event(listener.chat), ...hint });
	}

	#sendChat(option: "captions" | "typing" | "actions", event: Event): void {
		const { chat } = event;
		this.#notify(listener => listener.chat === chat && listener[option] ? event : undefined);
	}

	#notify(eventFor: (listener: Listener) => Event | undefined): void {
		for (const listener of this.#listeners) {
			try {
				const event = eventFor(listener);
				if (!event) continue;
				if (event.kind === "reactions") listener.reacted = true;
				listener.send(event);
			} catch {
				this.#listeners.delete(listener);
			}
		}
	}

	#event(chat: ChatId): Extract<Event, { kind: "metadata" }> {
		return { kind: "metadata", chat, ...this.#metadata, ...this.#accessSettings() };
	}

	#said(entry: EntryRecord, suppressMentions = false): void {
		const human = room.human(entry, true);
		if (!human) return;
		const names = suppressMentions ? [] : [...human.text.matchAll(MENTION)].map(match => match[1]!.toLowerCase());
		const mentions = [...new Set(names)];
		try {
			this.#options.onSaid?.({
				chat: entry.conversationId,
				at: human.at,
				author: human.author,
				...(mentions.length ? { mentions } : {}),
			});
		} catch (error) {
			this.#log("warn", "said.publish", failure(error));
		}
	}

	#activity(): void {
		const now = Date.now();
		if (now - this.#active < ACTIVITY_INTERVAL) return;
		this.#active = now;
		try {
			this.#options.onActivity?.(now);
		} catch (error) {
			this.#log("warn", "activity.publish", failure(error));
		}
	}

	/** Coalesces requests so each chat has at most one captioning pass running. */
	#caption(id: ConversationId): void {
		if (this.#captioning.has(id)) return void this.#captioning.set(id, true);
		this.#captioning.set(id, false);
		if (this.#closing.signal.aborted) return;
		const task = (async () => {
			do {
				this.#captioning.set(id, false);
				await this.#captionPass(id).catch((error) => {
					if (!this.#closing.signal.aborted) this.#log("warn", "caption", failure(error));
				});
			} while (this.#captioning.get(id) && !this.#closing.signal.aborted);
			this.#captioning.delete(id);
		})();
		this.#backgroundTasks.add(task);
		void task.finally(() => this.#backgroundTasks.delete(task));
	}

	async #captionPass(id: ConversationId): Promise<void> {
		const conversation = await this.#harness.conversation(id, context);
		if (!conversation) return;
		const [agent, live, view, stored] = await Promise.all([
			this.#harness.snapshot(AgentDoc, id, context),
			this.#harness.snapshot(LiveDoc, id, context),
			conversation.context(context),
			this.#harness.snapshot(CaptionsDoc, id, context),
		]);
		const captions = { ...stored?.groups };
		const recaps = { ...stored?.recaps };
		const signal = this.#closing.signal;
		const pickFor: AuxiliaryPicker = async (kind, inputTokens, outputTokens) => {
			await this.#options.prepareModels?.();
			const captured = this.#options.extension?.nonTurnModels?.(kind, id);
			return this.#modelSettings.auxiliary(kind, inputTokens, outputTokens, captured, agent?.model);
		};
		const { people } = this.#options;
		const messages = people ? view.messages.map(message => room.attributed(message, true)) : view.messages;
		for (const segment of segments(messages, !!live?.run)) {
			// Caption and recap models see tool status only. A declined storage request also completes successfully.
			if (segment.groups.some(group => group.calls.some(call => call.name === STORAGE_TOOL))) continue;
			for (const [index, group] of segment.groups.entries()) {
				const key = group.calls[0]!.id;
				if (!isStale(group, captions[key])) continue;
				const previous = segment.groups.slice(Math.max(0, index - 3), index)
					.flatMap((earlier) => captions[earlier.calls[0]!.id]?.text || []);
				const result = await caption(pickFor, group, previous, signal);
				if (!result) continue;
				const { text, receipt } = result;
				const calls = group.calls.map(call => call.id);
				const value = { ...summaryForAttempt(captions[key], calls, text), done: group.closed };
				await this.#harness.commit(async (tx) => {
					await recordAuxiliary(tx, id, receipt);
					(await tx.doc(CaptionsDoc, id)).groups[key] = value;
					if (text) await this.#builds.updateAgent(tx, id, { caption: text });
				}, context);
				captions[key] = value;
				if (text) this.#sendChat("captions", { kind: "caption", chat: id, calls, text });
			}
			if (!segment.closed || !segment.groups.length) continue;
			const calls = segment.groups.flatMap((group) => group.calls.map((call) => call.id));
			const key = calls[0]!;
			const previous = recaps[key];
			const attempted = previous?.attemptedCalls ?? previous?.calls;
			if (attempted?.length === calls.length && attempted.every((call, index) => call === calls[index])) continue;
			const result = await recap(pickFor, segment, captions, signal);
			if (!result) continue;
			const { text, receipt } = result;
			const value = summaryForAttempt(previous, calls, text);
			await this.#harness.commit(async (tx) => {
				await recordAuxiliary(tx, id, receipt);
				(await tx.doc(CaptionsDoc, id)).recaps[key] = value;
			}, context);
			recaps[key] = value;
			if (text) this.#sendChat("captions", { kind: "recap", chat: id, calls, text });
		}
	}

	/** Send a window's pointer to canvas watchers across all chats in this channel. */
	#point(author: string, window: string, panel: string, part?: string) {
		this.#notify(listener => listener.panels
			? { kind: "panel-pointer", chat: listener.chat, author, window, panel, ...(part === undefined ? {} : { part }) }
			: undefined);
	}

	/** One stored tool-result image, read when a person opens its tool group. */
	async #toolImage({ chat, call, index }: Extract<Request, { op: "tool-image" }>) {
		const conversation = await this.#conversation(chat);
		for await (const entries of pages(cursor => conversation.entries({}, 16, cursor, context))) {
			for (const entry of entries) {
				const message = entry.model?.[0];
				if (entry.conversationId !== chat || message?.role !== "toolResult" || message.toolCallId !== call) continue;
				const image = room.images(message)?.[index];
				if (image) return image;
			}
		}
		throw new Error("No such tool image");
	}

	async #chatFile({ chat, path }: Extract<Request, { op: "chat-file" }>) {
		const { id } = await this.#conversation(chat);
		const { cwd } = await this.#place(chat);
		const env = this.#options.env(cwd, chat, true);
		let gone = false;
		try {
			const file = this.#options.build?.isolates
				? getOrThrow(await env.canonicalPath(path, context))
				: await this.#options.localChatFile?.(cwd, path);
			if (file === undefined) return { status: 404 };
			return { status: 200, data: (await readThrough(env, file, context)).toBase64() };
		} catch (error) {
			if (error instanceof FileReadError) {
				gone = error.status === 410;
				return { status: error.status };
			}
			if (error instanceof FileError) {
				if (error.code === "permission_denied") return { status: 403 };
				if (["not_found", "not_directory", "is_directory", "invalid"].includes(error.code)) return { status: 404 };
			}
			throw error;
		} finally {
			// A read may wake a chat's stopped isolate; one with no run stops again, as after a turn.
			if (this.#options.build?.isolates && !gone && !this.#runs.has(id)) this.#options.onIdle?.(id);
		}
	}

	async #readNotices(chat: ConversationId): Promise<NoticeIndex> {
		const index: NoticeIndex = { entries: new Map(), submissions: new Map(), pendingEntries: new Set(), pendingSubmissions: new Set() };
		const brief = this.#builds.agent(chat);
		if (brief) {
			const record = await this.#harness.commit(tx => tx.submissionByRequest(chat, brief.requestId), context);
			if (record?.type === "input") {
				const system: BuildNotice = { kind: "neuve:build:brief", build: brief.build };
				index.submissions.set(record.id, system);
				if (record.entry !== undefined) index.entries.set(record.entry, system);
			}
		}
		const entered = (await this.#harness.snapshot(ChatModesDoc, context))?.entered?.[chat];
		if (entered?.length) await this.#harness.commit(async tx => {
			for (const requestId of entered) {
				const record = await tx.submissionByRequest(chat, requestId);
				if (record?.type !== "input") continue;
				const system: PlanNotice = { kind: "neuve:plan:entered" };
				index.submissions.set(record.id, system);
				if (record.entry !== undefined) index.entries.set(record.entry, system);
			}
		}, context);
		const feed = await this.#harness.snapshot(ReviewFeedDoc, chat, context);
		for (const [review, notice] of Object.entries(feed?.notices ?? {})) {
			if (notice.chat !== chat) continue;
			if (notice.delivered && notice.submission !== undefined) {
				const submission = await this.#harness.submission(notice.submission as SubmissionId, context);
				const record = await submission?.status(context);
				if (record?.type !== "input" || record.conversationId !== chat) continue;
				const system: ReviewNotice = { kind: "neuve:review:terminal", review };
				index.submissions.set(record.id, system);
				if (record.entry !== undefined) index.entries.set(record.entry, system);
			} else if (!notice.delivered && notice.requestId) {
				const requestId = notice.requestId;
				const record = await this.#harness.commit(tx => tx.submissionByRequest(chat, requestId), context);
				if (record?.type !== "input") continue;
				// Hold placement until the feed records its exact submission ID and acknowledges it.
				index.pendingSubmissions.add(record.id);
				if (record.entry !== undefined) index.pendingEntries.add(record.entry);
			}
		}
		return index;
	}

	#entrySender(
		flags: ReplayFlags,
		notices: ReadonlyMap<number, NoticeIndex>,
		deleted: Readonly<Messages>["deleted"],
		send: Send,
		held?: Map<number, MessageEvent>,
	): Send {
		return (event) => {
			if (event.kind === "message") {
				const index = notices.get(event.chat);
				if (index?.pendingEntries.has(event.entry)) { held?.set(event.entry, event); return; }
				const system = index?.entries.get(event.entry);
				if (system) event = { ...event, system };
				const agents = this.#builds.mentionAgents(event.entry);
				if (agents) event = { ...event, agents };
			}
			if ((event.kind === "deleted" || event.kind === "edited") && !flags.actions) return;
			if (event.kind === "stopped" && !flags.stops) return;
			if (event.kind !== "message" || !deleted[event.entry]) return send(event);
			const { images: _, files: __, edited: ___, ...rest } = event;
			send({ ...rest, text: "", deleted: true });
		};
	}

	async #replayCaptions(chat: ConversationId, replayedCalls: ReadonlySet<string> | undefined, send: Send) {
		const captions = await this.#harness.snapshot(CaptionsDoc, chat, context);
		for (const { calls, text } of Object.values(captions?.groups || {})) {
			if (!text) continue;
			if (replayedCalls && !calls.some(call => replayedCalls.has(call))) continue;
			send({ kind: "caption", chat, calls, text });
		}
		for (const { calls, text } of Object.values(captions?.recaps || {})) {
			if (!text) continue;
			if (replayedCalls && !calls.some(call => replayedCalls.has(call))) continue;
			send({ kind: "recap", chat, calls, text });
		}
	}

	async #history(request: Extract<Request, { op: "history" }>): Promise<HistoryPage> {
		const conversation = await this.#conversation(request.chat);
		const { entries } = await conversation.context(context);
		const index = entries.findIndex(entry => entry.id === (request.through ?? request.before));
		const end = request.through === undefined ? index : index + 1;
		if (end <= 0) return { events: [] };
		const start = replayStart(entries.slice(0, end), request.turns);
		const page = entries.slice(start, end);
		const notices = new Map<number, NoticeIndex>();
		for (const chat of sourceChats(page).add(conversation.id)) notices.set(chat, await this.#readNotices(chat));
		const messages = await this.#harness.snapshot(MessagesDoc, conversation.id, context);
		const events: Event[] = [];
		const send: Send = event => { events.push(event); };
		const forward = this.#entrySender(request, notices, messages?.deleted || {}, send);
		const calls = replayEntries(entries, page, await entryEvents(conversation, page), !!request.captions, forward);
		if (request.captions) await this.#replayCaptions(conversation.id, calls, send);
		return { events, ...(start > 0 ? { before: page[0]!.id } : {}) };
	}

	/** Replays the active transcript or the stored entries after a cursor, then streams. */
	async #watch(request: Extract<Request, { op: "watch" }>, send: Send) {
		if (request.channelApprovals) return this.#channelApprovals.watch(send);
		const conversation = await this.#conversation(request.chat);
		const { after, turns } = request;
		if (after !== undefined && !await this.#options.storage.entry(conversation.id, after as EntryId, context)) {
			throw new ChannelRefusal("entry_not_found", `No entry ${after} in chat ${conversation.id}.`);
		}
		const stream = await watchEvents(this.#harness, conversation.id, context);
		const entries = stream.snapshot.entries;
		const page = after !== undefined ? await replayAfter(conversation, after as EntryId, entries).catch(async error => {
			await stream.stop();
			throw error;
		})
			: turns === undefined ? entries : entries.slice(replayStart(entries, turns));
		const observedChats = new Set<ConversationId>([conversation.id]);
		const notices = new Map<number, NoticeIndex>();
		const held = new Map<number, MessageEvent>();
		let stopped = false;
		let refreshing = Promise.resolve();
		let queueSending = Promise.resolve();
		let releaseHeld = () => {};
		let queueChanged = async () => {};
		const loadNotices = (chats: Iterable<ConversationId>) => {
			const selected = [...chats];
			return refreshing = refreshing.catch(() => {}).then(async () => {
				if (stopped) return;
				for (const chat of selected) {
					if (stopped) return;
					observedChats.add(chat);
					notices.set(chat, await this.#readNotices(chat));
				}
				if (!stopped) releaseHeld();
			});
		};
		const updates = new Set<Promise<void>>();
		const unsubscribeNotices = this.#harness.subscribeCommits(({ changes }) => {
			const chats = new Set<ConversationId>();
			for (const change of changes) {
				if (change.type !== "document") continue;
				const { kind, scope } = change.record;
				if (kind === ReviewFeedDefinition.kind && scope.kind === "conversation" && observedChats.has(scope.conversationId)) {
					chats.add(scope.conversationId);
				}
			}
			if (!chats.size || stopped) return;
			const update = loadNotices(chats).then(() => queueChanged());
			updates.add(update);
			void update.catch(error => { if (!stopped) this.#log("warn", "review.notice.failed", failure(error)); }).finally(() => updates.delete(update));
		});
		const stopNotices = async () => {
			stopped = true;
			unsubscribeNotices();
			held.clear();
			await Promise.allSettled([...updates, refreshing, queueSending]);
		};
		const markQueue = (messages: QueuedMessage[]): QueuedMessage[] => {
			const index = notices.get(conversation.id);
			return messages.flatMap(message => {
				if (index?.pendingSubmissions.has(message.submission)) return [];
				const system = index?.submissions.get(message.submission);
				return [system ? { ...message, system } : message];
			});
		};
		await loadNotices([conversation.id, ...sourceChats(after === undefined ? entries : page)]).catch(async error => { await stopNotices(); await stream.stop(); throw error; });
		const tools = request.progress ? progress(conversation.id, send) : undefined;
		const harness = this.#harness;
		let reviews: DocumentWatch<{ cards: Record<string, ReviewCard> }> | undefined;
		let main: DocumentWatch<{ cards: Record<string, ReviewCard> }> | undefined;
		let plans: DocumentWatch<PlansState> | undefined;
		let builds: DocumentWatch<BuildsState> | undefined;
		let panels: DocumentWatch<PanelsState> | undefined;
		let approvals: Awaited<ReturnType<typeof watchApprovals>> | undefined;
		let recovery: Awaited<ReturnType<typeof watchTurnRecovery>> | undefined;
		let view: ConversationWatch | undefined;
		let mapEntry: EntryEvents;
		const stopDocs = () => Promise.all([reviews?.stop(), main?.stop(), plans?.stop(), builds?.stop(), panels?.stop(), approvals?.stop(), recovery?.stop()]);
		try {
			if (request.planComments) await this.#flushPlanDeliveries();
			await harness.commit(async tx => {
				await tx.doc(ReviewCardsDoc, conversation.id);
				if (conversation.id !== ROOT_CONVERSATION_ID) await tx.doc(ReviewCardsDoc, ROOT_CONVERSATION_ID);
				if (request.plans || request.planComments) await tx.doc(PlansDoc);
				if (request.builds) await tx.doc(BuildsDoc);
				if (request.panels) await tx.doc(PanelsDoc);
			}, context);
			reviews = await harness.watchDoc(ReviewCardsDoc, conversation.id, context);
			// The main chat's cards hold every live review of the channel, whichever chat requested it.
			if (conversation.id !== ROOT_CONVERSATION_ID) main = await harness.watchDoc(ReviewCardsDoc, ROOT_CONVERSATION_ID, context);
			if (request.plans || request.planComments) plans = await harness.watchDoc(PlansDoc, context);
			if (request.builds) builds = await harness.watchDoc(BuildsDoc, context);
			if (request.panels) panels = await harness.watchDoc(PanelsDoc, context);
			let own = reviews?.value?.cards || {};
			let channelCards = main?.value?.cards || {};
			const sendReviews = () => send({ kind: "review-cards", chat: conversation.id, cards: own, ...(main ? { main: channelCards } : {}) });
			sendReviews();
			reviews?.start(async value => { own = value?.cards || {}; sendReviews(); });
			main?.start(async value => { channelCards = value?.cards || {}; sendReviews(); });
			if (builds) {
				const sendBuilds = (value: Readonly<BuildsState> | null) => send({
					kind: "builds", chat: conversation.id,
					builds: Object.values(value?.records ?? {}).map(buildSummary),
					messages: workLogFailures(value),
					...(value?.agentThread === undefined ? {} : { agentThread: value.agentThread }),
				});
				sendBuilds(builds.value);
				builds.start(async value => sendBuilds(value));
			}
			if (panels) {
				let previous: PanelsState["panels"] = {};
				const sendPanels = (value: Readonly<PanelsState> | null) => {
					const current = value?.panels ?? {};
					for (const panel of Object.values(current)) {
						if (previous[panel.id] !== panel) send({ kind: "panel", chat: conversation.id, panel });
					}
					previous = current;
				};
				sendPanels(panels.value);
				panels.start(async value => sendPanels(value));
			}
			recovery = await watchTurnRecovery(harness, conversation.id, send);
			if (request.approvals) approvals = await watchApprovals(harness, conversation.id, send);
			if (plans) {
				let lastPlans: string | undefined;
				let lastComments: string | undefined;
				const sendPlans = (value: Readonly<PlansState> | null | undefined) => {
					if (!request.plans) return;
					const current = value?.chats[conversation.id]?.map(({ plan }) => plan) ?? [];
					const key = JSON.stringify(current);
					if (key === lastPlans) return;
					lastPlans = key;
					send({ kind: "plans", chat: conversation.id, plans: current });
				};
				const sendPlanComments = async (value: Readonly<PlansState> | null | undefined) => {
					if (!request.planComments) return;
					const chat = conversation.id;
					const comments = await planComments(value, chat, this.#planPlacementCache(chat));
					const key = JSON.stringify(comments);
					if (key === lastComments) return;
					lastComments = key;
					send({ kind: "plan-comments", chat: conversation.id, comments });
				};
				sendPlans(plans.value);
				await sendPlanComments(plans.value);
				plans.start(async value => { sendPlans(value); await sendPlanComments(value); });
			}
			// Agent events expose only inbox IDs. The shared conversation mount carries their content,
			// including an atomic initial snapshot and updates when the inbox is first created.
			if (request.queue) view = await conversation.watch(context);
			mapEntry = await entryEvents(conversation, page, after);
		} catch (error) {
			await view?.stop();
			await stopDocs();
			tools?.stop();
			await stopNotices();
			await stream.stop();
			throw error;
		}
		const actions = !!request.actions;
		const listener: Listener = {
			chat: conversation.id,
			send,
			captions: !!request.captions,
			actions,
			typing: !!request.typing,
			panels: !!request.panels,
			agent: !!request.agent,
		};
		this.#listeners.add(listener);
		// Read after the stream's snapshot, so every deletion it holds is here; later ones arrive live.
		const messages = await this.#harness.snapshot(MessagesDoc, conversation.id, context);
		const sendEntry = this.#entrySender(request, notices, messages?.deleted || {}, send, held);
		const forward = (event: Event) => {
			if (!stopped) sendEntry(event);
		};
		releaseHeld = () => {
			const messages = [...held.values()];
			held.clear();
			for (const message of messages) forward(message);
		};
		void stream.closed.then(async () => {
			await stopDocs();
			await stopNotices();
			this.#listeners.delete(listener);
			tools?.stop();
			return view?.stop();
		});
		void view?.closed.then(() => stream.stop());
		send(this.#event(conversation.id));
		const limited = after !== undefined || turns !== undefined;
		const calls = replayEntries(after === undefined ? entries : page, page, mapEntry, limited && !!request.captions, forward);
		// A commit while the document was read has already sent its newer state.
		if (actions && !listener.reacted && Object.keys(messages?.reactions || {}).length) {
			send({ kind: "reactions", chat: conversation.id, reactions: messages!.reactions });
		}
		if (request.captions) await this.#replayCaptions(conversation.id, calls, send);
		if (stream.snapshot.run) for (const event of live(conversation.id, stream.snapshot, mapEntry)) send(event);
		tools?.snapshot(stream.snapshot.tools);
		if (view) {
			await loadNotices([conversation.id]);
			let messages = markQueue(queue(view.value));
			send({ kind: "queue", chat: conversation.id, messages });
			queueChanged = () => queueSending = queueSending.catch(() => {}).then(async () => {
				if (stopped) return;
				const before = messages;
				messages = markQueue(queue(view.value));
				const gone = await withdrawn(this.#harness, before, messages);
				if (!stopped) send({ kind: "queue", chat: conversation.id, messages, ...(gone.length ? { withdrawn: gone } : {}) });
			});
			let inbox = view.value.docs[InboxDoc.definition.kind];
			view.start(async value => {
				const next = value.docs[InboxDoc.definition.kind];
				if (next === inbox) return;
				inbox = next;
				await loadNotices([conversation.id]);
				await queueChanged();
			});
		}
		const first = page[0];
		send({ kind: "live", chat: conversation.id, ...(first && (after !== undefined || page.length < entries.length) ? { older: true, before: first.id } : {}) });
		stream.start(async (batch) => {
			const chats = new Set<ConversationId>();
			for (const event of batch) {
				// Pi publishes the input entry and its placed submission in the same batch.
				if (event.type === "submission") chats.add(event.record.conversationId);
				else if (event.type === "snapshot") for (const chat of sourceChats(event.entries)) chats.add(chat);
			}
			if (chats.size) await loadNotices(chats);
			for (const event of batch) {
				if (event.type === "snapshot") tools?.snapshot(event.tools);
				else tools?.update(event);
				for (const mapped of live(conversation.id, event, mapEntry)) forward(mapped);
			}
		});
		return {
			stop: async () => {
				await stopNotices();
				this.#listeners.delete(listener);
				tools?.stop();
				await stopDocs();
				await view?.stop();
				return stream.stop();
			},
		};
	}
}

function sourceChats(entries: readonly EntryRecord[]) {
	return new Set(entries.filter(entry => entry.kind === "pi.user").map(entry => entry.conversationId));
}

/** Scan through the snapshot's newest entry. The stream delivers entries appended after it. */
async function replayAfter(conversation: Conversation, after: EntryId, snapshot: readonly EntryRecord[]) {
	const maxEntryId = snapshot.reduce((latest, { id }) => id > latest ? id : latest, after);
	if (maxEntryId === after) return [];
	const query = { minEntryId: (after + 1) as EntryId, maxEntryId };
	const entries: EntryRecord[] = [];
	for await (const page of pages(cursor => conversation.entries(query, 256, cursor, context))) entries.push(...page);
	return entries.reverse();
}

type EntryEvents = (entry: EntryRecord) => Event[];

/** Every event carries the turn it belongs to, even when the page starts inside a turn. */
async function entryEvents(conversation: Conversation, page: readonly EntryRecord[], after?: number): Promise<EntryEvents> {
	const advance = room.turnTracker();
	const maxEntryId = (after ?? (page.find(entry => entry.head === undefined)?.id ?? 0) - 1) as EntryId;
	if (maxEntryId > 0) {
		const prior: EntryRecord[] = [];
		scan: for await (const entries of pages(cursor => conversation.entries({ maxEntryId }, 256, cursor, context))) {
			for (const entry of entries) {
				prior.push(entry);
				if (entry.kind === "pi.user" && entry.byTaskId === undefined) break scan;
			}
		}
		for (const entry of prior.reverse()) advance(entry);
	}
	return entry => events(entry, advance(entry));
}

function replayEntries(entries: readonly EntryRecord[], page: readonly EntryRecord[], mapEntry: EntryEvents, trackCalls: boolean, send: Send) {
	// Edits outside the page still affect the messages it contains.
	const edits = new Map<number, { text: string; at: number }>();
	for (const entry of entries) {
		if (EditEntry.is(entry)) edits.set(entry.data.target, entry.data);
	}
	const calls = trackCalls ? new Set<string>() : undefined;
	for (const entry of page) {
		for (const event of mapEntry(entry)) {
			if (event.kind === "edited") continue;
			if (event.kind === "tool") calls?.add(event.call);
			if (event.kind !== "message") {
				send(event);
				continue;
			}
			const edit = edits.get(event.entry);
			send(edit ? { ...event, text: edit.text, edited: edit.at } : event);
		}
	}
	return calls;
}

function replayStart(entries: readonly EntryRecord[], turns: number): number {
	const cap = Math.max(0, entries.length - turns * 50);
	let start = cap;
	for (let i = entries.length - 1; i >= cap; i--) {
		if (room.human(entries[i]!) && --turns === 0) {
			start = i;
			break;
		}
	}
	if (start === 0) return start;
	const role = (index: number) => entries[index]?.model?.[0]?.role;
	// Results before the next assistant reply belong to the earlier reply, even with messages between them.
	for (let i = start; i < entries.length; i++) {
		const next = role(i);
		if (next === "assistant") break;
		if (next === "toolResult") {
			while (start > 0 && role(start) !== "assistant") start--;
			break;
		}
	}
	return start;
}

/** The newest response's own token count; providers report what that request carried. */
function contextTokens(messages: readonly Message[] = []): number | undefined {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index]!;
		if (message.role !== "assistant") continue;
		const measured = measuredContext(message);
		if (measured) return measured;
		const { input, output, cacheRead, cacheWrite } = message.usage;
		const total = input + output + cacheRead + cacheWrite;
		// A failed or aborted request reports nothing; the context is what the last real one carried.
		if (total) return total;
	}
}

/** Submission and chat ids a request produced, so later lines can be traced back to it. */
function result(value: unknown) {
	if (!value || typeof value !== "object") {
		return typeof value === "string"
			? { result: value }
			: {};
	}
	const { submission, chat } = value as { submission?: number; chat?: number };
	return { ...(submission ? { submission } : {}), ...(chat ? { created: chat } : {}) };
}

/** Providers append their JSON error body; its message is the part a person can act on. */
function readable(error: string | undefined): string {
	if (!error) return "The provider failed the response";
	const start = error.indexOf("{");
	if (start < 0) return error;
	try {
		const body = JSON.parse(error.slice(start));
		const detail = body.message ?? body.error?.message;
		return typeof detail === "string" ? `${error.slice(0, start).trim()} ${detail}` : error;
	} catch {
		return error;
	}
}

/**
 * The transcript keeps whatever overflowed, so every later run in the chat fails the same way until
 * a person removes it; channels from before attachments were checked against the model can hold one.
 */
function failed(message: AssistantMessage): string {
	const error = readable(message.errorMessage);
	if (!isContextOverflow(message)) return error;
	const hint = "This chat no longer fits the model's context, so every run fails this way until "
		+ "you delete the message with the large attachment or pick a model with a larger context.";
	return `${error.replace(/\.?$/, ".")} ${hint}`;
}

function live(chat: ChatId, event: AgentEvent, mapEntry: EntryEvents): Event[] {
	if (event.type === "message_end" || event.type === "entry_appended") return mapEntry(event.entry);
	if (event.type === "message_update") {
		const text = event.changes.flatMap((change) =>
			change.type === "text_delta" ? [change.delta] : []
		).join("");
		return text ? [{ kind: "delta", chat, text }] : [];
	}
	if (event.type === "run_start") return [{ kind: "run", chat, state: "start" }];
	if (event.type === "run_end") return [{ kind: "run", chat, state: "end" }];
	if (event.type === "snapshot") {
		const run: Event = { kind: "run", chat, state: event.run ? "start" : "end" };
		const message = event.run && event.generation?.message;
		const text = message && room.text(message);
		return text ? [run, { kind: "delta", chat, text }] : [run];
	}
	return [];
}

function events(entry: EntryRecord, turn: EntryId | undefined): Event[] {
	const chat = entry.conversationId;
	if (ReviewNewCommitsEntry.is(entry)) return [{ kind: "neuve:review:new-commits", chat, entry: entry.id, ...entry.data }];
	if (ReviewRequestedEntry.is(entry)) return [{ kind: "neuve:review:requested", chat, entry: entry.id, ...entry.data }];
	if (DeletionEntry.is(entry)) return [{ kind: "deleted", chat, entry: entry.data.target }];
	if (EditEntry.is(entry)) {
		const { target, text, at } = entry.data;
		return [{ kind: "edited", chat, entry: target, text, at }];
	}
	if (room.StopEntry.is(entry)) {
		const at = entry.model![0]!.timestamp;
		return [{ kind: "stopped", chat, at, author: entry.data.author }];
	}
	const human = room.human(entry);
	if (human) return [{ kind: "message", chat, entry: entry.id, ...human, ...(human.invoked && { turn }) }];
	const message = entry.model?.[0];
	if (message?.role === "assistant") {
		const out: Event[] = [];
		const text = room.text(message);
		const at = message.timestamp;
		const model = message.model;
		const error = message.stopReason === "error";
		const stopped = message.stopReason === "aborted";
		const mode = "neuveChatMode" in message && (message.neuveChatMode === "plan" || message.neuveChatMode === "ace")
			? message.neuveChatMode
			: undefined;
		if (text || error || stopped) {
			out.push({
				kind: "reply",
				chat,
				entry: entry.id,
				turn,
				at,
				model,
				text,
				...(mode === undefined ? {} : { mode }),
				...(error ? { error: failed(message) } : {}),
				...(stopped ? { stopped } : {}),
			});
		}
		for (const block of message.content) {
			if (block.type !== "toolCall") continue;
			out.push({
				kind: "tool",
				chat,
				turn,
				at,
				model,
				call: block.id,
				name: block.name,
				args: block.arguments,
				// pi runs calls only from a finished reply; a cut-off one's calls were never run.
				...(error || stopped ? { unrun: true as const } : {}),
			});
		}
		return out;
	}
	if (message?.role === "toolResult") {
		const codes = ToolResultEntry.is(entry) ? entry.data.diagnostics.map(({ code }) => code) : [];
		const stopped = codes.includes("aborted");
		// pi reports this only when recovery finds an unsafe call that a previous worker started.
		const interrupted = codes.includes("interrupted");
		const skipped = codes.includes(HANDOFF_SKIPPED);
		const handoff = skipped || codes.includes(HANDOFF);
		// Only the engine stores these three codes, each for a call it refused before running it. A refused
		// runtime_work record can still describe work the runtime already began.
		const unrun = message.toolName !== "runtime_work" && (
			skipped || codes.includes("blocked") || codes.includes("tool_unavailable") || codes.includes("invalid_arguments")
		);
		const images = message.content.flatMap(block => block.type === "image" ? [{ mimeType: block.mimeType }] : []);
		return [{
			kind: "result",
			chat,
			at: message.timestamp,
			call: message.toolCallId,
			error: message.isError,
			text: room.text(message),
			...(images.length ? { images } : {}),
			...(stopped ? { stopped: true } : {}),
			...(interrupted ? { interrupted: true } : {}),
			...(handoff ? { handoff: true } : {}),
			...(unrun ? { unrun: true } : {}),
		}];
	}
	return [];
}
