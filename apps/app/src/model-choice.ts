import { atom, useAtom } from "jotai";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import { toast } from "@ace/ui";
import type { Effort, ModelOption, ModelRef, PendingModel } from "@ace/channel/protocol";
import type { Listing } from "@ace/host/protocol";
import type { AccountStatus } from "@neuve/runtime/status";

import { host } from "./host";
import { hosted, NO_TEAM_MODEL } from "./hosted";
import { key, listed } from "./listed-models";
import { automaticName, pickerChoice, serverName, storedChoice } from "./route-label";

export const EFFORTS: Record<Effort, string> = {
	off: "Off",
	minimal: "Minimal",
	low: "Low",
	medium: "Medium",
	high: "High",
	xhigh: "Extra high",
	max: "Max",
};

// One `models` request per channel at a time; every caller meanwhile takes its answer.
const asking = new Map<string, Promise<ModelOption[]>>();

function ask(channel: string): Promise<ModelOption[]> {
	let found = asking.get(channel);
	if (!found) {
		// Ask the channel itself: a hosted channel uses the service's credentials, not its workspace's.
		found = host.channel<ModelOption[]>(channel, { op: "models" }).finally(() => asking.delete(channel));
		asking.set(channel, found);
	}
	return found;
}

/**
 * Counts the times to ask for models again: each call of `again` and, on a hosted service, each
 * return to this window, since the service never says that the team's models changed. A person's own
 * host does say.
 */
function useAsks(): [asks: number, again: () => void] {
	const [asks, setAsks] = useAtom(useMemo(() => atom(0), []));
	const again = useCallback(() => setAsks((count) => count + 1), [setAsks]);
	useEffect(() => {
		if (!hosted) return;
		window.addEventListener("focus", again);
		return () => window.removeEventListener("focus", again);
	}, [again]);
	return [asks, again];
}

/**
 * The models a hosted service's agents can answer with. One that refuses to list them has none to a
 * person, but a lost connection says nothing about them, so it throws.
 */
async function teamModels(): Promise<ModelOption[]> {
	try {
		return await host.request<ModelOption[]>({ op: "models" });
	} catch (error) {
		if (host.status !== "open") throw error;
		return [];
	}
}

/**
 * The models a hosted service offers new channels, which it won't start without one: undefined until
 * it first answers and empty when it has none. `check` asks again. A person's own host is never
 * asked.
 */
export function useTeamModels(connected: boolean): { models?: ModelOption[]; check: () => void } {
	const [models, setModels] = useAtom(useMemo(() => atom<ModelOption[] | undefined>(undefined), []));
	const [asks, check] = useAsks();
	useEffect(() => {
		if (!hosted || !connected) return;
		let active = true;
		teamModels().then((value) => active && setModels(value), () => {});
		return () => {
			active = false;
		};
	}, [connected, asks, setModels]);
	return { models, check };
}

/**
 * Throws, before anything is sent, while a hosted service has no model for an agent to answer with.
 * `next` says what the person can do instead.
 */
export async function requireTeamModel(next: string): Promise<void> {
	if (!hosted || (await teamModels()).length) return;
	throw new Error(`${NO_TEAM_MODEL} ${next}`);
}

/**
 * The channel's models, asked again when the host's settings change and whenever `enabled` turns
 * on, which is how a refused channel's models recover, such as after a cloud workspace starts.
 */
export function useModels(channel: Listing, enabled: boolean) {
	const [models, setModels] = useState<ModelOption[]>();
	const [error, setError] = useState<string>();
	const status = useSyncExternalStore(host.subscribe, () => host.status);
	const settingsVersion = useSyncExternalStore(host.subscribe, () => host.settingsVersion);
	const [asks] = useAsks();
	// An offline channel can't answer; the conversation already says so.
	const offline = channel.state === "offline";
	useEffect(() => {
		if (status !== "open" || !enabled || offline) return;
		let active = true;
		ask(channel.id).then(
			(models) => {
				if (!active) return;
				setModels(models);
				setError(undefined);
			},
			(error: Error) => {
				if (!active || (hosted && host.status !== "open")) return;
				setModels([]);
				setError(error.message);
			},
		);
		return () => {
			active = false;
		};
	}, [channel.id, enabled, status, settingsVersion, asks, offline]);
	return { models, error };
}

type Shown = {
	/** The picker's list: Automatic, then each model once, named with its provider where two share a name. */
	choices: { id: string; name: string; vendor: string }[];
	/** The picked row's id, or `auto` for a stored model no account offers, which runs Automatic. */
	model: string;
	/** The picked model's levels; absent for a model with none. */
	efforts?: { id: string; name: string }[];
	effort: Effort;
};

/**
 * Whether the picker shows Automatic in place of `picked`, because the list offers other models and
 * not this one. An empty list proves nothing, and a server's model keeps its own row, as its chat holds.
 */
export function unoffered(models: readonly ModelRef[], picked: string) {
	return models.length > 0 && !models.some((value) => key(value) === picked) && !serverName(picked.split("/")[0]!);
}

/** What the picker shows for `picked` and `requested`, from the channel's own list of models. */
function shown(
	models: readonly ModelOption[],
	picked: string,
	requested: Effort,
	accounts?: readonly AccountStatus[],
	automatic?: ModelRef,
): Shown {
	const { rows, picked: kept } = listed(models, picked, accounts);
	const model = unoffered(models, picked) ? "auto" : kept;
	const levels = rows.find((value) => key(value) === model)?.efforts;
	const effort = requested === "off" || levels?.includes(requested) ? requested : "off";
	const efforts = levels && levels.some((level) => level !== "off")
		? (levels.includes("off") ? levels : ["off" as const, ...levels]).map((id) => ({
			id,
			name: id === "off" && !levels.includes("off") ? "Default" : EFFORTS[id],
		}))
		: undefined;
	const choices = rows.map(pickerChoice);
	if (model !== "auto" && !choices.some((value) => value.id === model)) {
		choices.unshift(storedChoice(model));
	}
	// Automatic stays offered so a chat whose model lost its key can hand the choice back.
	choices.unshift({ id: "auto", name: automaticName(automatic), vendor: "" });
	return { choices, model, efforts, effort };
}

type Values = { model?: ModelRef; effort?: Effort; pending?: PendingModel };
type Answer = { model: ModelRef; effort: Effort; pending?: PendingModel };

const id = (model?: ModelRef) => model ? key(model) : "auto";

/**
 * A chat's model and effort as one picker shows and sets them: the composer's, and its agent's line.
 * `next` is what the chat's next run uses, the pending change over the running value; `running`
 * is there only while a pending change differs from it. `choosing` holds while the latest pick
 * awaits the chat's answer, and only the latest pick's answer or failure applies.
 */
export function useModelChoice(
	channel: string,
	chat: number,
	user: string,
	values: Values,
	models: readonly ModelOption[] | undefined,
	automatic?: ModelRef,
	options: { onPicked?: (model: string) => void; onProviders?: () => void } = {},
) {
	const accounts = useSyncExternalStore(host.subscribe, () => host.accounts);
	const target = {
		model: values.pending?.model ?? values.model,
		effort: values.pending?.effort ?? values.effort ?? "off",
	};
	// A pick shows until the chat reports a change, which follows the pick's own answer.
	const chosen = `${id(target.model)} ${target.effort}`;
	const [picking, setPicking] = useState<{ model: string; effort?: Effort; from: string; pending?: boolean }>();
	const [choosing, setChoosing] = useState(false);
	const latest = useRef(0);
	if (picking && picking.from !== chosen) setPicking(undefined);
	const list = models || [];
	const next = shown(list, picking?.model || id(target.model), picking?.effort || target.effort, accounts, automatic);
	const running = values.pending || picking?.pending
		? shown(list, id(values.model), values.effort ?? "off", accounts, automatic)
		: undefined;

	async function pick(model: string, effort?: Effort) {
		const from = chosen;
		const attempt = ++latest.current;
		setPicking({ model, effort, from });
		setChoosing(true);
		const [provider, ...rest] = model.split("/");
		try {
			const answer = await host.channel<Answer>(channel, {
				op: "select",
				chat,
				author: user,
				...(model === "auto"
					? { automatic: true }
					: { model: { provider: provider!, modelId: rest.join("/") } }),
				...(effort ? { effort } : {}),
			});
			if (attempt !== latest.current) return;
			// A busy chat keeps the change pending, which is what its next run uses.
			setPicking({
				model: key(answer.pending?.model ?? answer.model),
				effort: answer.pending?.effort ?? answer.effort,
				from,
				pending: !!answer.pending,
			});
			options.onPicked?.(model);
		} catch (error) {
			if (attempt !== latest.current) return;
			setPicking(undefined);
			const { message } = error as Error;
			const { onProviders } = options;
			toast.error("Could not change the model", {
				description: message,
				...(onProviders && /provider key/i.test(message)
					? { action: { label: "Providers", onClick: onProviders } }
					: {}),
			});
		} finally {
			if (attempt === latest.current) setChoosing(false);
		}
	}

	return { next, running, pick, choosing };
}
