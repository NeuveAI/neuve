import { type ReactNode, useEffect, useMemo, useRef, useSyncExternalStore } from "react";

import {
	type Attachment,
	Button,
	ChatComposer,
	type ChatComposerHandle,
	type Mention,
	mentionedAgents,
	serialize,
	toast,
	useLocalStorage,
	useMedia,
} from "@ace/ui";
import {
	type Build,
	type ChatMode,
	type Effort,
	MAX_IMAGES,
	type ModelOption,
	type ModelRef,
	type PendingModel,
	type QueuedMessage,
} from "@ace/channel/protocol";
import type { Listing } from "@ace/host/protocol";
import { useLocalAtom } from "@ace/ui/local-atom";
import { randomId } from "@ace/ui/random-id";

import {
	AGENT_ALIAS,
	hasAgentMention,
	normalizeAgentDraft,
	withAgentMention,
	withoutAgentMentions,
	withoutLeadingAgentMention,
} from "./agent-mention";
import { useAgentAvatar } from "./agent-avatar";
import { mentionable } from "./build-card";
import { agentMode, askMode, useChatMode } from "./composer-mode";
import { host } from "./host";
import { agentError, hosted, NO_TEAM_MODEL, ownScope } from "./hosted";
import { attachments } from "./attachments";
import { refusal } from "./lasting";
import { key } from "./listed-models";
import { requireTeamModel, unoffered, useModelChoice, useModels } from "./model-choice";
import { serverName } from "./route-label";

const AGENT_MODE = {
	id: "ace",
	name: AGENT_ALIAS.label,
	placeholder: "Ask the agent",
	color: "var(--accent)",
	mention: AGENT_ALIAS.name,
	mentionAliases: ["ace"],
};
export const MODES = [
	{ id: "chat", name: "Chat", placeholder: "Mention @neuve to ask the agent" },
	// No mention marks Plan: its messages are for the agent because of their mode.
	{ id: "plan", name: "Plan", placeholder: "Plan with the agent", color: "var(--agent-plan)" },
	AGENT_MODE,
];
// A teammate the owner hasn't let invoke sees no @neuve; the stored mode brings it back with access.
const BLOCKED_MODES = [{
	id: "chat",
	name: "Chat",
	placeholder: "Message the channel (agent access is off)",
}];
// The agent thread has no mode, model or effort: only the agents a message mentions answer it.
const THREAD_MODES = [{ id: "chat", name: "Chat", placeholder: "Mention an agent to ask it" }];
const READER_MODES = [{ id: "chat", name: "Chat", placeholder: "Message the thread" }];
const UNKNOWN_MODES = [{ id: "chat", name: "Chat", placeholder: "Message the channel" }];
/** The model new channels start on, as `provider/id` or `auto`: the dashboard's choice, or a chat's latest pick that is not a server's model. */
export const LAST_MODEL = `ace:last-model:${host.url}`;

/** The model a picker's `provider/id` names, or undefined for `auto`. */
export function modelRef(pick: string): ModelRef | undefined {
	if (pick === "auto") return;
	const [provider, ...rest] = pick.split("/");
	return { provider: provider!, modelId: rest.join("/") };
}

/** Whether a stored value is a pick: `auto`, or a `provider/id` that names both. */
export function isPick(value: unknown): value is string {
	if (typeof value !== "string") return false;
	const ref = modelRef(value);
	return !ref || !!(ref.provider.trim() && ref.modelId.trim());
}

/**
 * The model a channel starts on where no picker shows one, or undefined for Automatic. A hosted
 * service's team can withdraw a model after it was picked here, so only a pick in `offered` counts.
 */
export function lastModel(offered?: readonly ModelOption[]): ModelRef | undefined {
	try {
		const value: unknown = JSON.parse(localStorage.getItem(LAST_MODEL) || "null");
		if (!isPick(value) || (offered && !offered.some((model) => key(model) === value))) return;
		return modelRef(value);
	} catch {
		return;
	}
}

/**
 * The model a channel opened without a message starts on: this browser's pick, or none where the
 * new chat's picker would show Automatic. A host that can't list its models leaves the pick as it is.
 */
export async function openingModel(): Promise<ModelRef | undefined> {
	const model = lastModel();
	if (!model) return;
	const models = await host.request<ModelRef[]>({ op: "models" }).catch(() => []);
	return unoffered(models, key(model)) ? undefined : model;
}
// Errors a provider gives for the model or its key, which another try with them would repeat.
const MODEL_FAULT =
	/\b(401|403|404)\b|api key|unauthori[sz]ed|authenticat|permission|does not exist|not found|access to/i;
const RETRY = "Try again.";

/** Who can be suggested after @. */
export type Mentionable = {
	/** Whether the chat is the agent thread, which keeps a draft of its own and asks only the agents a message mentions. */
	thread?: boolean;
	/** People to suggest after @, by GitHub login. */
	members: { name: string; avatar?: string }[];
	/** The channel's builds, whose agents are suggested after @ wherever @neuve is. */
	builds: Build[];
	/** Neuve as one of the agent thread's agents, suggested first there in place of @neuve. */
	neuve?: Mention;
};

/** Who the message box and the edit box suggest after @ and mark in their text. `agents` is whether the person may ask agents. */
export function useMentions({ agents, members, builds, thread, neuve }: Mentionable & { agents: boolean }): Mention[] {
	const avatar = useAgentAvatar();
	const working = useMemo(() => agents ? mentionable(builds) : [], [agents, builds]);
	// A login spelled like an agent's name is left out, so that name always means the agent.
	return useMemo(() => {
		const people = members.filter((member) => !working.some((agent) => agent.name === member.name.toLowerCase()));
		if (!agents) return people;
		return [...(neuve ? [neuve] : thread ? [] : [{ name: AGENT_ALIAS.name, avatar }]), ...working, ...people];
	}, [agents, working, members, avatar, thread, neuve]);
}

type Props = Mentionable & {
	channel: Listing;
	chat: number;
	/** The chat's stored mode, which a chat this browser hasn't remembered opens in; absent while unknown. */
	chatMode?: ChatMode;
	user: string;
	current?: ModelRef;
	currentEffort?: Effort;
	/** The change the chat's next run takes, while it differs from the running value. */
	pending?: PendingModel;
	/** What the channel picks for a chat on Automatic. */
	automatic?: ModelRef;
	busy: boolean;
	/** What a pending send waits on, shown over the message box and as its submit control's label. */
	waiting: string;
	/** Whether teammates may invoke agents; absent while unknown. */
	shared?: boolean;
	ready: boolean;
	draft?: string;
	onDraftLoaded: () => void;
	/** The channel took a message this composer sent, at once or into its queue. */
	onSent?: () => void;
	/** Messages withdrawn from the chat's queue; the user's own come back into the draft. */
	returned: QueuedMessage[];
	/** The error of the chat's latest run, when it failed and nothing has run since. */
	failure?: string;
	onProviders?: () => void;
	accessory?: ReactNode;
	/** Whether the chat has a plan, so `plan.md` refers to it. */
	plan?: boolean;
	/** Whether files can be added. Defaults to `true`. */
	canAttach?: boolean;
};

/** Words under the message box, and what can be done about them. */
export function Notice({ children, action }: { children: ReactNode; action?: ReactNode }) {
	return (
		<div
			className="mt-2 flex items-center justify-between gap-3 px-3 text-xs text-muted-foreground"
			role="status"
		>
			<p>{children}</p>
			{action}
		</div>
	);
}

/** Before a first message in a team's hosted workspace: who can read it, and where and on whose account agents run. */
export function TeamNotice({ what, host }: { what: string; host: string }) {
	return (
		<Notice>
			Your team can read {what}. Agents run on {host} with the team's model account.
		</Notice>
	);
}

/** A failed admission keeps the draft and attachments available for retry. */
export function Composer(
	{
		channel,
		chat: id,
		thread,
		chatMode,
		user,
		current,
		currentEffort,
		pending: next,
		automatic,
		busy,
		waiting,
		shared,
		ready,
		draft,
		onDraftLoaded,
		onSent,
		returned,
		failure,
		onProviders,
		accessory,
		plan,
		members,
		builds,
		neuve,
		canAttach,
	}: Props,
) {
	const composer = useRef<ChatComposerHandle>(null);
	const sending = useRef(false);
	const typed = useRef(0);
	const [pending, setPending] = useLocalAtom(() => false);
	const [attached, setAttached] = useLocalAtom<Attachment[]>(() => []);
	const scope = ownScope(thread ? `/channels/${channel.id}/${id}` : `/channels/${channel.id}`);
	// Kept so a deliberate mode survives relaunch; until one is chosen here, the chat's own.
	const [stored, changeMode] = useChatMode(channel.id, id, chatMode);
	const [, setLast] = useLocalStorage(LAST_MODEL, "auto");
	// The channel refuses a blocked teammate's ask, stop, and kill too.
	const blocked = shared === false && channel.owner !== user;
	// Only the owner changes an agent's model, and the channel refuses anyone else.
	const owner = channel.owner === user;
	// Agent mode only once a teammate's access is known to be on, as it isn't while their Mac is offline.
	const agents = channel.owner === user || shared === true;
	const mode = agents && !thread ? stored : "chat";
	const agentic = !!agentMode(mode);
	const mentions = useMentions({ agents, members, builds, thread, neuve });
	const status = useSyncExternalStore(host.subscribe, () => host.status);
	// A chat that can't load can't answer either, so its models are asked for once it loads.
	const { models, error: modelError } = useModels(channel, agentic && ready);
	// An agent draft leads with the agent's mention, except in Plan, which has no marker.
	const agentDraft = (text: string) =>
		mode === "plan"
			? withoutLeadingAgentMention(normalizeAgentDraft(text))
			: withAgentMention(normalizeAgentDraft(text));
	useEffect(() => {
		if (!draft) return;
		composer.current?.set(agentDraft(draft));
		onDraftLoaded();
	}, [draft, onDraftLoaded]);
	// A saved agent draft keeps its words as a message; its mention returns with access, from the mode.
	useEffect(() => {
		if (!blocked) return;
		const doc = composer.current?.get();
		const text = doc ? serialize(doc) : "";
		if (hasAgentMention(text)) composer.current?.set(withoutAgentMentions(text));
	}, [blocked]);
	// An edit hides this box and takes the keyboard, which has nowhere else to go when the edit closes.
	useEffect(() => canAttach === false ? () => composer.current?.regain() : undefined, [canAttach]);
	// Each withdrawn message returns once, ahead of whatever the user has typed since.
	const restored = useRef(new Set<number>());
	useEffect(() => {
		const mine = returned.filter((message) =>
			message.author === user && !restored.current.has(message.submission)
		);
		if (!mine.length) return;
		for (const message of mine) restored.current.add(message.submission);
		const doc = composer.current?.get();
		// One leading mention invokes the whole draft; an empty agent-mode composer holds only that.
		const text = [...mine.map((message) => message.text), doc ? serialize(doc) : ""]
			.map(withoutLeadingAgentMention).filter(Boolean).join("\n\n");
		composer.current?.set(
			blocked ? withoutAgentMentions(text) : agentDraft(text),
		);
		const images = mine.flatMap((message) => message.images || []);
		const files = mine.flatMap((message) => message.files || []);
		if (images.length || files.length) {
			setAttached((current) => [
				...current,
				...images.map((image, index) => ({
					id: randomId(),
					name: `Image ${index + 1}`,
					type: image.mimeType,
					preview: `data:${image.mimeType};base64,${image.data}`,
				})),
				...files.map(({ name, text }) => {
					const file = new File([text], name, { type: "text/plain" });
					return { id: randomId(), name, type: file.type, size: file.size, file };
				}),
			]);
		}
		toast(
			mine.length === 1
				? "Stopped before your queued message ran"
				: `Stopped before ${mine.length} of your queued messages ran`,
			{ description: `${mine.length === 1 ? "It's" : "They're"} back in the composer.` },
		);
	}, [returned, user, blocked]);
	// An offline channel can't answer; the conversation already says so, so don't blame providers.
	const offline = channel.state === "offline";
	// The chat holds the pick, so details, the CLI and other clients name what its next run uses.
	const { next: { choices, model, efforts, effort }, pick, choosing } = useModelChoice(
		channel.id,
		id,
		user,
		{ model: current, effort: currentEffort, pending: next },
		models,
		automatic,
		{
			onPicked: (picked) => {
				// A server's model stays this chat's choice, so new channels never start on it unasked.
				if (!serverName(picked.split("/")[0]!)) setLast(picked);
			},
			onProviders,
		},
	);
	// Formatting tools crowd a phone's composer; they stay one tap away.
	const phone = useMedia("(width < 40rem)");

	function attach(next: Attachment[]) {
		let images = 0;
		const kept = next.filter((item) => !item.type.startsWith("image/") || ++images <= MAX_IMAGES);
		if (kept.length < next.length) {
			const left = next.length - kept.length;
			toast(`A message can carry ${MAX_IMAGES} images`, {
				description: left === 1 ? "One image wasn't attached." : `${left} images weren't attached.`,
			});
		}
		setAttached(kept);
	}

	async function send(text: string, chats: number[], mode: string, attached: Attachment[]) {
		if (sending.current) return;
		// Posted, a blocked teammate's "@neuve" would read as an ask nobody answers.
		if (blocked && hasAgentMention(text)) {
			toast.error("Agent access is off", {
				description:
					"The owner hasn't let teammates ask this channel's agent. Remove the agent mention to send this as a message.",
			});
			return;
		}
		const carried = blocked ? undefined : agentMode(mode);
		const invoke = !thread && !blocked && (!!carried || hasAgentMention(text));
		const change = blocked ? undefined : askMode(mode, chatMode);
		const body = text.trim();
		if (!body && !attached.length) return;
		// The channel would refuse it for want of a key; setup keeps the draft for sending after.
		if (carried && models?.length === 0 && !modelError && onProviders) {
			return onProviders();
		}
		// This handle still settles the draft if the person leaves before the channel answers.
		const input = composer.current;
		const doc = input?.get();
		const mentioned = chats.length ? { agents: chats } : {};
		sending.current = true;
		setPending(true);
		try {
			const encoded = await attachments(attached);
			if (invoke) {
				await requireTeamModel("Your message is still here. Switch to Chat to send it without asking an agent.");
				// The chat holds the pick; asking without a model lets the channel replace one whose
				// provider lost its key.
				await host.channel(channel.id, {
					op: "ask",
					chat: id,
					author: user,
					text: body,
					...encoded,
					...mentioned,
					...(change ? { mode: change } : {}),
					// A person is certainly here, where approval cards show, so the chat is attended.
					attended: true,
				});
				toast.dismiss(refusal(channel.id, id).id);
			} else {
				await host.channel(channel.id, {
					op: "say",
					chat: id,
					author: user,
					text: body,
					...encoded,
					...mentioned,
				});
			}
			onSent?.();
			if (doc) input?.accepted(doc);
			const sent = new Set(attached);
			setAttached((current) => current.filter((value) => !sent.has(value)));
		} catch (error) {
			const { message } = error as Error;
			// Only a missing key is fixed in Providers; busy, access and size errors are not.
			const keys = invoke && onProviders && /provider key/i.test(message);
			toast.error(invoke ? "Could not invoke agent" : "Could not send message", {
				...(invoke ? refusal(channel.id, id) : {}),
				description: agentError(message),
				...(keys ? { action: { label: "Providers", onAction: onProviders } } : {}),
			});
		} finally {
			sending.current = false;
			setPending(false);
		}
	}

	// Retrying a model's own failure on that model would fail again, so it hands the choice back.
	const reset = owner && !!failure && MODEL_FAULT.test(failure) && model !== "auto";
	async function retry() {
		if (sending.current) return;
		sending.current = true;
		setPending(true);
		// A retry is sent from the composer's mode as any message is, so Plan stays Plan.
		const change = blocked ? undefined : askMode(mode, chatMode);
		try {
			await requireTeamModel("Chat is still available.");
			await host.channel(channel.id, {
				op: "ask",
				chat: id,
				author: user,
				text: RETRY,
				...(reset ? { automatic: true } : {}),
				...(change ? { mode: change } : {}),
				attended: true,
			});
			onSent?.();
			toast.dismiss(refusal(channel.id, id).id);
			if (reset) {
				toast("Switched this chat to Automatic", {
					description: `${model} failed, so Retry let Neuve choose the model.`,
				});
			}
		} catch (error) {
			toast.error("Could not retry", { ...refusal(channel.id, id), description: agentError((error as Error).message) });
		} finally {
			sending.current = false;
			setPending(false);
		}
	}

	return (
		<>
			{/* Over the line of who is typing. A screen reader has these words as the send button's name. */}
			{pending && waiting !== "Sending" && (
				<p aria-hidden className="absolute right-5 bottom-full mb-0.5 [[data-typing]~*_&]:mb-5.5 max-w-[calc(100%-2.5rem)] rounded-md bg-background px-1 text-end text-xs text-muted-foreground wrap-anywhere">
					{waiting}
				</p>
			)}
			<ChatComposer
				ref={composer}
				className="row-span-4 grid-rows-subgrid"
				accessory={accessory}
				scope={scope}
				tools={!phone}
				joinedTools={thread}
				mic
				off={channel.state === "archived"}
				modes={thread ? agents ? THREAD_MODES : READER_MODES : agents ? MODES : blocked ? BLOCKED_MODES : UNKNOWN_MODES}
				mode={mode}
				onModeChange={changeMode}
				mentions={mentions}
				plan={plan}
				models={choices}
				model={model}
				onModelChange={owner ? (value) => void pick(value) : undefined}
				efforts={efforts}
				effort={effort}
				onEffortChange={owner ? (value) => void pick(model, value as Effort) : undefined}
				canAttach={canAttach}
				attachments={attached}
				onAttachmentsChange={attach}
				busy={busy}
				submitBusy={pending}
				submitLabel={waiting}
				onTypingChange={(value) => {
					// Watchers drop a typist after 5 s without a signal, so one every 3 s keeps them shown.
					if (!value || !ready || Date.now() - typed.current < 3000) return;
					typed.current = Date.now();
					host.channel(channel.id, { op: "typing", chat: id, author: user }).catch(() => {});
				}}
				canStop={busy && !blocked}
				onStop={() => void host.channel(channel.id, { op: "stop", chat: id, author: user })}
				// A message sent before the chat confirms a new model would run on the old one.
				canSend={ready && status === "open" && !pending && !choosing}
				clearOnSend={false}
				onSend={({ doc, mode, attachments }) => void send(serialize(doc), mentionedAgents(doc), mode, attachments)}
			/>
			{failure && !blocked && !busy && (
				<Notice
					action={
						<Button
							size="sm"
							variant="outline"
							disabled={!ready || status !== "open" || pending || choosing}
							onClick={() => void retry()}
						>
							Retry
						</Button>
					}
				>
					{reset
						? `The last run failed on ${model}. Retry switches this chat to Automatic.`
						: "The last run failed."}
				</Notice>
			)}
			{agentic && !offline && models?.length === 0 && (!hosted || status === "open") && (
				<Notice
					action={onProviders && (
						<Button size="sm" variant="outline" onClick={onProviders}>
							{modelError ? "Provider settings" : "Set up a provider"}
						</Button>
					)}
				>
					{hosted
						? `${NO_TEAM_MODEL} You can still send messages in Chat mode.`
						: modelError || "Add a provider to use Neuve. You can still send messages in Chat mode."}
				</Notice>
			)}
		</>
	);
}
