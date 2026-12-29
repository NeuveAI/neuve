import { type KeyboardEvent, type ReactNode, useEffect, useId, useRef } from "react";

import { Button, Input, Segmented } from "@ace/ui";
import { age } from "@ace/ui/time";
import type { DiscoveredModel, Endpoint, Rates, RoutingPolicy, RoutingView } from "@ace/host/protocol";
import { useLocalAtom } from "@ace/ui/local-atom";
import { destinationRefusal, EndpointName, endpointRef, EndpointUrl, loopback } from "@neuve/runtime/routing";

import { host } from "./host";
import { routeLabel } from "./route-label";
import { compact, decimalNumber, exact, wholeNumber } from "./routing-data";
import { Confirm, Group, Problem, Row, Status } from "./settings-layout";

const NAME_LENGTH = 48;
const SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
// A provider's usual first label on its API host, which names nothing.
const GENERIC_LABELS = new Set(["api", "www"]);
// Past this many models the chooser offers a filter.
const FILTER_AT = 8;
const OUTPUT_CAP = 4096;
const URL_PROBLEM = "Use HTTPS, or HTTP on this machine, with no user name, password, query or fragment.";
// The host's own limits for a server's token caps and prices.
const MAX_TOKENS = 100_000_000;
const MAX_RATE = 1_000_000;
const RATES = [
	["input", "Input"],
	["output", "Output"],
	["cacheRead", "Cache read"],
	["cacheWrite", "Cache write"],
] as const;

/**
 * The base URL the host stores for what a person typed, or undefined when the host would refuse
 * it. Text without a scheme is HTTPS. The path, such as /v1 or a gateway's own prefix, stays.
 */
export function serverUrl(text: string): string | undefined {
	const trimmed = text.trim();
	if (!trimmed) return;
	const parsed = EndpointUrl.safeParse(SCHEME.test(trimmed) ? trimmed : `https://${trimmed}`);
	return parsed.success ? parsed.data : undefined;
}

/** What a server at `url` is called unless named: its host's first telling label, or `local` on loopback. */
function hostName(url: string) {
	const parsed = new URL(url);
	if (loopback(parsed)) return "local";
	const { hostname } = parsed;
	if (hostname.startsWith("[") || /^[\d.]+$/.test(hostname)) return "server";
	const label = hostname.split(".").find((part) => !GENERIC_LABELS.has(part)) ?? "";
	return label.replace(/[^a-z0-9-]+/g, "-").replace(/^[^a-z]+|-+$/g, "") || "server";
}

/** A name no saved server has: `base`, else `base-2`, `base-3` and so on. */
function freshName(base: string, taken: ReadonlySet<string>) {
	for (let count = 1;; count++) {
		const suffix = count === 1 ? "" : `-${count}`;
		const name = base.slice(0, NAME_LENGTH - suffix.length).replace(/-+$/, "") + suffix;
		if (!taken.has(name)) return name;
	}
}

/** A starting output cap for a known window: 4,096 tokens, or a quarter of a smaller window. */
const outputCap = (contextWindow: number) => Math.min(OUTPUT_CAP, Math.floor(contextWindow / 4));

export type Draft = {
	id: string;
	baseUrl: string;
	auth: Endpoint["auth"];
	key: string;
	location: Endpoint["location"];
	modelId: string;
	contextWindow: string;
	maxOutputTokens: string;
	revision: string;
	rates: Record<keyof Rates, string>;
};

const blank: Draft = {
	id: "",
	baseUrl: "",
	auth: "none",
	key: "",
	location: "remote",
	modelId: "",
	contextWindow: "",
	maxOutputTokens: "",
	revision: "",
	rates: { input: "", output: "", cacheRead: "", cacheWrite: "" },
};

export function draftOf(endpoint: Endpoint): Draft {
	const rate = (value?: number) => value === undefined ? "" : String(value);
	return {
		id: endpoint.id,
		baseUrl: endpoint.baseUrl,
		auth: endpoint.auth,
		key: "",
		location: endpoint.location,
		modelId: endpoint.modelId,
		contextWindow: String(endpoint.contextWindow),
		maxOutputTokens: String(endpoint.maxOutputTokens),
		revision: endpoint.revision ?? "",
		rates: {
			input: rate(endpoint.rates?.input),
			output: rate(endpoint.rates?.output),
			cacheRead: rate(endpoint.rates?.cacheRead),
			cacheWrite: rate(endpoint.rates?.cacheWrite),
		},
	};
}

/** The values the form put in a draft from a server's list, so it can take back only those. */
type Filled = Partial<Pick<Draft, "modelId" | "contextWindow" | "maxOutputTokens">>;

/** Empties each field that still holds what the form filled. A value a person typed stays. */
function unfill(draft: Draft, filled: Filled): Draft {
	const next = { ...draft };
	for (const field of ["modelId", "contextWindow", "maxOutputTokens"] as const) {
		if (filled[field] !== undefined && next[field] === filled[field]) next[field] = "";
	}
	return next;
}

/**
 * The draft with `modelId`, `listed` when the server listed it and `chosen` when the form put it
 * there rather than a person typing it. Limits the form filled for an earlier report give way to
 * this one's: its window and a cap below it, never above the cap the server reports, or nothing
 * the server did not report. Limits a person typed stay.
 */
function withModel(draft: Draft, filled: Filled, modelId: string, listed: DiscoveredModel | undefined, chosen: boolean) {
	const { contextWindow, maxOutputTokens } = filled;
	const next = { ...unfill(draft, { contextWindow, maxOutputTokens }), modelId };
	const now: Filled = chosen ? { modelId } : {};
	if (listed?.contextWindow && !next.contextWindow) next.contextWindow = now.contextWindow = String(listed.contextWindow);
	const reported = listed?.contextWindow || listed?.maxOutputTokens;
	const suggestion = listed?.contextWindow ? outputCap(wholeNumber(next.contextWindow)) : OUTPUT_CAP;
	const cap = Math.min(suggestion, listed?.maxOutputTokens ?? Infinity);
	if (reported && cap > 0 && !next.maxOutputTokens) next.maxOutputTokens = now.maxOutputTokens = String(cap);
	return { draft: next, filled: now };
}

/**
 * The endpoint a draft describes, or the first thing a person must fix. The host checks it again
 * and sets `verified` only after its own test, so a draft never carries one.
 */
export function endpointOf(draft: Draft): { endpoint: Endpoint } | { problem: string } {
	if (!draft.baseUrl.trim()) return { problem: "Enter the server's base URL." };
	const baseUrl = serverUrl(draft.baseUrl);
	if (!baseUrl) return { problem: URL_PROBLEM };
	if (draft.location === "local" && !loopback(new URL(baseUrl))) {
		return { problem: "Only a server on this machine's loopback address runs locally." };
	}
	const modelId = draft.modelId.trim();
	if (!modelId) return { problem: "Enter or list the served model." };
	const id = draft.id.trim();
	if (!EndpointName.safeParse(id).success) return { problem: "Name it with lowercase letters, digits and dashes, starting with a letter." };
	const contextWindow = wholeNumber(draft.contextWindow);
	const maxOutputTokens = wholeNumber(draft.maxOutputTokens);
	const tokens = (value: number) => value > 0 && value <= MAX_TOKENS;
	if (!tokens(contextWindow)) return { problem: "Enter the context window as whole tokens, up to 100,000,000." };
	if (!tokens(maxOutputTokens)) return { problem: "Enter the output cap as whole tokens, up to 100,000,000." };
	if (maxOutputTokens >= contextWindow) return { problem: "Keep the output cap below the context window." };
	const entered = RATES.filter(([field]) => draft.rates[field].trim() !== "");
	if (entered.length && entered.length < RATES.length) return { problem: "Enter all four prices, or none." };
	const rates = entered.length
		? Object.fromEntries(RATES.map(([field]) => [field, decimalNumber(draft.rates[field])])) as Rates
		: undefined;
	// A failed read is NaN, which fails both comparisons.
	if (rates && Object.values(rates).some((value) => !(value >= 0 && value <= MAX_RATE))) {
		return { problem: "Enter prices in dollars per million tokens, from 0 to 1,000,000." };
	}
	const revision = draft.revision.trim();
	return {
		endpoint: {
			id,
			baseUrl,
			modelId,
			location: draft.location,
			auth: draft.auth,
			contextWindow,
			maxOutputTokens,
			...(revision ? { revision } : {}),
			...(rates ? { rates } : {}),
		},
	};
}

/** What the host's last test showed, in a line. */
export function verifiedText(endpoint: Endpoint, now = Date.now()) {
	const verified = endpoint.verified;
	if (!verified) return "Not tested";
	const passed = (value: boolean, name: string) => value ? name : `no ${name}`;
	return [
		`Tested ${age(verified.at, now)}`,
		passed(verified.tools, "tools"),
		passed(verified.usage, "token counts"),
		passed(verified.structured, "structured output"),
		verified.reasoningEffort === "none" && "reasoning off",
		verified.modelId !== endpoint.modelId && `served as ${verified.modelId}`,
	].filter(Boolean).join(" · ");
}

/** Whether a deployment is pinned and fully tested, which a final review requires. */
export const reviewReady = (endpoint: Endpoint) =>
	!!(endpoint.revision && endpoint.verified?.tools && endpoint.verified.usage && endpoint.verified.structured);

/** What a save made usable under `policy`, naming the server's model as an agent's model choices do. */
function savedText(endpoint: Endpoint, policy: RoutingPolicy) {
	const label = routeLabel({ provider: `endpoint:${endpoint.id}`, modelId: endpoint.modelId });
	if (!endpoint.verified?.tools) {
		return `Saved ${endpoint.id}. Its tool calls failed the test, so agents cannot run on ${label}.`;
	}
	const refusal = destinationRefusal(policy, endpointRef(endpoint), endpoint);
	return refusal ? `Saved ${endpoint.id}. ${refusal}` : `Saved ${endpoint.id}. Choose ${label} as an agent's model.`;
}

/**
 * The one server action open in Settings: a new server, optionally another model `from` a saved
 * server, an edit of a saved one, or a removal asked on a version, so a change made meanwhile is
 * never overwritten.
 */
export type ServerEdit =
	| { kind: "new"; from?: string }
	| { kind: "edit"; id: string }
	| { kind: "remove"; id: string; version: string };

/** Whether an open server action still applies: the host is not managed and the server it starts from still exists. */
export function serverEditApplies(view: RoutingView, edit: ServerEdit) {
	const id = edit.kind === "new" ? edit.from : edit.id;
	return !view.managed && (id === undefined || view.config.endpoints.some((endpoint) => endpoint.id === id));
}

/**
 * The servers this host connects to, each tested by the host before it is saved. While a form or a
 * removal is open, every other server action waits until it is done or cancelled.
 */
export function Servers({ view, onView, disabled, edit, onEdit }: {
	view: RoutingView;
	onView: (view: RoutingView) => void;
	disabled: boolean;
	edit: ServerEdit | undefined;
	onEdit: (edit?: ServerEdit) => void;
}) {
	const [action, setAction] = useLocalAtom<{ busy?: boolean; error?: string; message?: string }>(() => ({}));
	const endpoints = view.config.endpoints;
	const connecting = edit?.kind === "new" && !edit.from;
	const open = (next: ServerEdit) => {
		setAction({});
		onEdit(next);
	};
	const done = (next?: RoutingView, saved?: string) => {
		if (next) {
			onView(next);
			const endpoint = next.config.endpoints.find((value) => value.id === saved);
			if (endpoint) setAction({ message: savedText(endpoint, next.config.policy) });
		}
		onEdit();
	};

	async function remove({ id, version }: { id: string; version: string }) {
		if (disabled) return;
		setAction({ busy: true });
		try {
			onView(await host.request<RoutingView>({ op: "routing-remove", endpointId: id, version }));
			onEdit();
			setAction({ message: `Removed ${id}.` });
		} catch (error) {
			setAction({ error: (error as Error).message });
		}
	}

	return (
		<div className="flex flex-col gap-6">
			<Group
				title="Servers"
				action={!connecting && !disabled && endpoints.length > 0 && (
					<Button variant="outline" size="sm" disabled={!!edit} onClick={() => open({ kind: "new" })}>
						Connect a server
					</Button>
				)}
			>
				{!endpoints.length && !connecting && (
					<div className="flex flex-col items-start gap-3 py-4">
						<p className="text-xs/relaxed text-muted-foreground">No servers connected.</p>
						{!disabled && <Button onClick={() => open({ kind: "new" })}>Connect a server</Button>}
					</div>
				)}
				{endpoints.map((endpoint) =>
					edit?.kind === "edit" && edit.id === endpoint.id
						? <ServerForm key={endpoint.id} view={view} initial={endpoint} offline={disabled} onDone={done} />
						: (
							<Row
								key={endpoint.id}
								label={
									<span className="flex flex-wrap items-baseline gap-x-2">
										<span className="font-medium">{endpoint.id}</span>
										<span className="text-muted-foreground">{endpoint.modelId}</span>
									</span>
								}
								description={
									<>
										<span className="block truncate">
											{endpoint.location === "local" ? "Runs on this machine" : "Remote or gateway"}
											{" · "}
											{endpoint.auth === "key" ? "API key" : "No key"} · {endpoint.baseUrl}
										</span>
										<span className={`block ${endpoint.verified ? "" : "text-warning-strong"}`}>
											{verifiedText(endpoint)}
											{endpoint.verified && !endpoint.verified.tools && " · agents cannot run on it"}
											{reviewReady(endpoint) && " · ready for final review"}
										</span>
									</>
								}
								footer={edit?.kind === "remove" && edit.id === endpoint.id
									? (
										edit.version === view.version
											? (
												<Confirm
													action="Remove server"
													busy={action.busy || disabled}
													onConfirm={() => void remove(edit)}
													onCancel={() => onEdit()}
												>
													Remove {endpoint.id}? Clear it from the default, Automatic and rules first.
												</Confirm>
											)
											: (
												<Stale
													onReload={() => onEdit({ ...edit, version: view.version })}
													onCancel={() => onEdit()}
												/>
											)
									)
									: edit?.kind === "new" && edit.from === endpoint.id && (
										<ServerForm view={view} from={endpoint} offline={disabled} onDone={done} />
									)}
							>
								<Button
									variant="outline"
									aria-label={`Add model from ${endpoint.id}`}
									disabled={disabled || action.busy || !!edit}
									onClick={() => open({ kind: "new", from: endpoint.id })}
								>
									Add model
								</Button>
								<Button
									variant="outline"
									aria-label={`Edit ${endpoint.id}`}
									disabled={disabled || action.busy || !!edit}
									onClick={() => open({ kind: "edit", id: endpoint.id })}
								>
									Edit
								</Button>
								{!(edit?.kind === "remove" && edit.id === endpoint.id) && (
									<Button
										variant="ghost"
										aria-label={`Remove ${endpoint.id}…`}
										disabled={disabled || action.busy || !!edit}
										onClick={() => open({ kind: "remove", id: endpoint.id, version: view.version })}
									>
										Remove…
									</Button>
								)}
							</Row>
						)
				)}
				{connecting && <ServerForm view={view} offline={disabled} onDone={done} />}
			</Group>
			{action.error && <Problem>{action.error}</Problem>}
			{action.message && <Status>{action.message}</Status>}
		</div>
	);
}

/** Says routing changed since an edit began, with a way to continue from the latest version. */
function Stale({ onReload, onCancel }: { onReload: () => void; onCancel: () => void }) {
	return (
		<div className="flex flex-col gap-2 rounded-md bg-muted/50 p-3 text-xs @md:flex-row @md:items-center @md:justify-between">
			<Problem>Routing changed since you started. Load the latest to continue.</Problem>
			<div className="flex shrink-0 gap-2">
				<Button variant="outline" onClick={onReload}>Load latest</Button>
				<Button variant="ghost" onClick={onCancel}>Cancel</Button>
			</div>
		</div>
	);
}

function Field({ label, hint, children, id }: { label: string; hint?: ReactNode; children: ReactNode; id: string }) {
	return (
		<div className="flex min-w-0 flex-col gap-1">
			<label htmlFor={id} className="text-xs text-foreground">{label}</label>
			{children}
			{hint && <p className="text-xs/relaxed text-muted-foreground">{hint}</p>}
		</div>
	);
}

const LOCATIONS = [
	{ value: "remote" as const, label: "Remote or gateway" },
	{ value: "local" as const, label: "This machine" },
];
const AUTHS = [
	{ value: "none" as const, label: "No key" },
	{ value: "key" as const, label: "API key" },
];

/** Keeps Enter in a field used before a model is chosen from submitting a test, which can incur charges. */
function holdEnter(event: KeyboardEvent) {
	if (event.key === "Enter") event.preventDefault();
}

/**
 * Connects or changes one server, or connects another model `from` a saved server, starting from
 * its URL, key choice and location only. The host tests it with short synthetic calls, then saves
 * it. While `offline`, the draft stays editable and nothing is sent to the host.
 */
export function ServerForm({ view, initial, from, offline, onDone }: {
	view: RoutingView;
	initial?: Endpoint;
	from?: Endpoint;
	offline: boolean;
	/** Called with the saved routing and the saved server's name, or with nothing on cancel. */
	onDone: (view?: RoutingView, saved?: string) => void;
}) {
	const id = useId();
	const [draft, setDraft] = useLocalAtom<Draft>(() =>
		initial
			? draftOf(initial)
			: from
			? { ...blank, baseUrl: from.baseUrl, auth: from.auth, location: from.location }
			: blank
	);
	// Until a person types a name, a new server takes the suggested one.
	const [named, setNamed] = useLocalAtom(() => !!initial);
	const [found, setFound] = useLocalAtom<DiscoveredModel[] | undefined>(() => undefined);
	const [filled, setFilled] = useLocalAtom<Filled>(() => ({}));
	const [filter, setFilter] = useLocalAtom(() => "");
	const [action, setAction] = useLocalAtom<{ busy?: "test" | "list"; error?: string }>(() => ({}));
	const [more, setMore] = useLocalAtom(() => !!(initial?.revision || initial?.rates));
	// The form saves against the version it opened on, so a change made meanwhile is never overwritten.
	const [version, setVersion] = useLocalAtom(() => view.version);
	const stale = version !== view.version;
	const set = <K extends keyof Draft>(key: K, value: Draft[K]) => setDraft((last) => ({ ...last, [key]: value }));
	const update = (next: { draft: Draft; filled: Filled }) => {
		setDraft(next.draft);
		setFilled(next.filled);
	};
	// A server's list, and what the form filled from it, belong to one URL, key choice and key.
	const destination = (next: Partial<Draft>) => {
		update({ draft: unfill({ ...draft, ...next }, filled), filled: {} });
		setFound(undefined);
		setFilter("");
	};
	// A new draft and its list stay. An edit starts again from the saved server.
	function reload() {
		if (initial) {
			update({ draft: draftOf(initial), filled: {} });
			setFound(undefined);
			setFilter("");
		}
		setVersion(view.version);
		setAction({});
	}
	const url = serverUrl(draft.baseUrl);
	const local = !!url && loopback(new URL(url));
	const endpoints = view.config.endpoints;
	const taken = new Set(endpoints.map((endpoint) => endpoint.id));
	const suggested = from ? freshName(from.id, taken) : url ? freshName(hostName(url), taken) : "";
	const name = named ? draft.id : suggested;
	// A saved key is kept for the same name and URL, so leaving the field empty keeps it.
	const keeps = !!initial && initial.auth === "key" && draft.auth === "key" && initial.baseUrl === url;
	const needsKey = draft.auth === "key" && !draft.key && !keeps;
	/** The other saved servers that already connect `modelId` at this URL. */
	const connected = (modelId: string) =>
		endpoints
			.filter((endpoint) => endpoint.id !== initial?.id && endpoint.baseUrl === url && endpoint.modelId === modelId)
			.map((endpoint) => endpoint.id);
	const pick = (modelId: string, chosen: boolean) =>
		update(withModel(draft, filled, modelId, found?.find((model) => model.id === modelId), chosen));
	const [listed, setListed] = useLocalAtom(() => 0);
	const results = useRef<HTMLDivElement>(null);
	const problem = useRef<HTMLDivElement>(null);
	// A finished list shows its models, or why it failed, even when the form runs below the window.
	useEffect(() => {
		if (listed) (results.current ?? problem.current)?.scrollIntoView?.({ block: "nearest" });
	}, [listed]);

	async function list() {
		if (offline || action.busy) return;
		if (!url) return setAction({ error: draft.baseUrl.trim() ? URL_PROBLEM : "Enter the server's base URL." });
		if (needsKey) return setAction({ error: "Enter the API key." });
		// The field shows the URL the host is asked about.
		const asked = { ...draft, baseUrl: url };
		setDraft(asked);
		setAction({ busy: "list" });
		try {
			const models = await host.request<DiscoveredModel[]>({
				op: "routing-discover",
				baseUrl: url,
				// Only a saved server's own name can bring its saved key.
				...(initial ? { endpointId: initial.id } : {}),
				auth: asked.auth,
				...(asked.auth === "key" && asked.key ? { key: asked.key } : {}),
				details: true,
			});
			setFound(models);
			setFilter("");
			setAction({});
			// What the form filled follows this list's report for the model, or goes when the server no longer lists it.
			const row = models.find((model) => model.id === asked.modelId);
			let next = row
				? withModel(asked, filled, row.id, row, filled.modelId === row.id)
				: { draft: unfill(asked, filled), filled: {} };
			const [sole, ...rest] = models;
			if (sole && !rest.length && !initial && !next.draft.modelId.trim() && !connected(sole.id).length) {
				next = withModel(next.draft, next.filled, sole.id, sole, true);
			}
			update(next);
		} catch (error) {
			update({ draft: unfill(asked, filled), filled: {} });
			setFound(undefined);
			setAction({ error: (error as Error).message });
		}
		setListed((count) => count + 1);
	}

	async function save() {
		if (stale || offline || action.busy) return;
		const checked = endpointOf({ ...draft, id: name });
		if ("problem" in checked) return setAction({ error: checked.problem });
		const { endpoint } = checked;
		if (!initial && taken.has(endpoint.id)) {
			return setAction({ error: `A server named ${endpoint.id} is already saved. Choose another name.` });
		}
		const twin = initial ? undefined : connected(endpoint.modelId)[0];
		if (twin) return setAction({ error: `${endpoint.modelId} is already connected as ${twin}.` });
		if (needsKey) return setAction({ error: "Enter the API key." });
		// The field shows the URL the host tests.
		set("baseUrl", endpoint.baseUrl);
		setAction({ busy: "test" });
		try {
			const next = await host.request<RoutingView>({
				op: "routing-endpoint",
				endpoint,
				...(draft.auth === "key" && draft.key ? { key: draft.key } : {}),
				version,
				// A new server never replaces a saved one that took its name meanwhile.
				...(initial ? {} : { createOnly: true }),
			});
			// The key lives only in the host's keychain from here on.
			setDraft((last) => ({ ...last, key: "" }));
			onDone(next, endpoint.id);
		} catch (error) {
			setAction({ error: (error as Error).message });
		}
	}

	const busy = !!action.busy;
	const query = filter.trim().toLowerCase();
	const shown = query ? found?.filter((model) => model.id.toLowerCase().includes(query)) : found;
	// A listed model whose server reported no window, with none entered yet.
	const unreported = !draft.contextWindow.trim() && !!found?.some((model) => model.id === draft.modelId && !model.contextWindow);
	return (
		<form
			aria-label={initial ? `Edit ${initial.id}` : from ? `Add a model from ${from.id}` : "Connect a server"}
			className="flex flex-col gap-4 py-4"
			onSubmit={(event) => {
				event.preventDefault();
				void save();
			}}
			onKeyDown={(event) => {
				if (event.key !== "Escape" || busy) return;
				// Escape closes the form before it reaches the dialog.
				event.stopPropagation();
				onDone();
			}}
		>
			<Field id={`${id}-url`} label="Base URL" hint="Include the API prefix, such as /v1.">
				<Input
					id={`${id}-url`}
					autoFocus={!initial}
					inputMode="url"
					autoCapitalize="off"
					className="h-7 text-xs"
					spellCheck={false}
					placeholder="http://127.0.0.1:8080/v1"
					disabled={busy}
					value={draft.baseUrl}
					onKeyDown={holdEnter}
					onChange={(event) => {
						const value = event.target.value;
						const next = serverUrl(value);
						// A typed key belongs to one URL. Only loopback can be local, so a URL elsewhere goes back to remote.
						destination({ baseUrl: value, key: "", ...(next && loopback(new URL(next)) ? {} : { location: "remote" }) });
					}}
				/>
			</Field>

			<div className="flex flex-wrap gap-x-6 gap-y-3">
				<div className="flex flex-col gap-1">
					<span id={`${id}-where`} className="text-xs">Inference runs</span>
					<Segmented
						aria-labelledby={`${id}-where`}
						value={draft.location}
						options={local ? LOCATIONS : LOCATIONS.slice(0, 1)}
						onKeyDownCapture={holdEnter}
						onValueChange={(value) => !busy && set("location", value)}
					/>
				</div>
				<div className="flex flex-col gap-1">
					<span id={`${id}-auth`} className="text-xs">Authentication</span>
					<Segmented
						aria-labelledby={`${id}-auth`}
						value={draft.auth}
						options={AUTHS}
						onKeyDownCapture={holdEnter}
						onValueChange={(value) => !busy && value !== draft.auth && destination({ auth: value, key: "" })}
					/>
				</div>
			</div>
			{local && draft.location === "remote" && (
				<Status>Choose this machine only if no upstream leaves it.</Status>
			)}

			{draft.auth === "key" && (
				<Field id={`${id}-key`} label="API key" hint="Kept in this host's keychain.">
					<Input
						id={`${id}-key`}
						type="password"
						autoComplete="new-password"
						spellCheck={false}
						maxLength={4096}
						className="h-7 text-xs"
						placeholder={keeps ? "Saved key kept unless replaced" : "API key"}
						disabled={busy}
						value={draft.key}
						onKeyDown={holdEnter}
						onChange={(event) => destination({ key: event.target.value })}
					/>
				</Field>
			)}

			<Field
				id={`${id}-model`}
				label="Model"
				hint={found && (found.length ? undefined : "The server listed no models. Enter its name.")}
			>
				<div className="flex gap-2">
					<Input
						id={`${id}-model`}
						className="h-7 text-xs"
						spellCheck={false}
						placeholder="Served model or alias"
						disabled={busy}
						value={draft.modelId}
						onChange={(event) => pick(event.target.value, false)}
					/>
					<Button
						type="button"
						variant="outline"
						disabled={busy || offline || !draft.baseUrl.trim()}
						onClick={() => void list()}
					>
						{action.busy === "list" ? "Listing…" : "List models"}
					</Button>
				</div>
				{!!found?.length && (
					<div ref={results} className="flex flex-col gap-1 pt-1">
						{found.length > FILTER_AT && (
							<Input
								type="search"
								aria-label="Filter models"
								placeholder="Filter models"
								className="h-7 text-xs"
								spellCheck={false}
								disabled={busy}
								value={filter}
								onChange={(event) => setFilter(event.target.value)}
								onKeyDown={(event) => {
									holdEnter(event);
									// Escape clears a filter before it closes the form.
									if (event.key === "Escape" && filter) {
										event.stopPropagation();
										setFilter("");
									}
								}}
							/>
						)}
						<div
							role="radiogroup"
							aria-label="Served models"
							className="flex max-h-56 flex-col overflow-y-auto rounded-md border border-border"
							onKeyDown={holdEnter}
						>
							{shown!.map((model) => {
								const twins = connected(model.id);
								return (
									<label
										key={model.id}
										// The radio sits in the padding, so details that do not fit beside the name wrap under it.
										className="relative flex flex-wrap items-baseline gap-x-2 py-1 pr-2 pl-7 text-xs hover:bg-foreground/5 has-[:checked]:bg-foreground/[0.07]"
									>
										<input
											type="radio"
											name={`${id}-models`}
											className="absolute top-1.5 left-2 accent-foreground"
											checked={draft.modelId === model.id}
											// A new server cannot connect a model already connected at this URL.
											disabled={busy || (!initial && twins.length > 0)}
											onChange={() => pick(model.id, true)}
										/>
										<span className="min-w-0 flex-[1_1_8rem] break-all">{model.id}</span>
										{!!model.contextWindow && (
											<span
												className="whitespace-nowrap tabular-nums text-muted-foreground"
												title={`${exact.format(model.contextWindow)} tokens`}
											>
												{compact.format(model.contextWindow)} context
											</span>
										)}
										{twins.length > 0 && (
											<span className="min-w-0 break-words text-muted-foreground">Connected as {twins.join(", ")}</span>
										)}
									</label>
								);
							})}
							{!shown!.length && <p className="px-2 py-1 text-xs text-muted-foreground">No models match.</p>}
						</div>
					</div>
				)}
			</Field>

			<div className="grid grid-cols-2 gap-3 @md:max-w-xl @md:grid-cols-[minmax(0,10rem)_minmax(0,8rem)_minmax(0,8rem)]">
				<div className="col-span-2 @md:col-span-1">
					<Field id={`${id}-name`} label="Name">
						<Input
							id={`${id}-name`}
							className="h-7 text-xs"
							spellCheck={false}
							placeholder="studio"
							maxLength={NAME_LENGTH}
							disabled={!!initial || busy}
							value={name}
							onChange={(event) => {
								setNamed(true);
								set("id", event.target.value.toLowerCase());
							}}
						/>
					</Field>
				</div>
				<Field
					id={`${id}-window`}
					label="Context window"
					hint={unreported && "Not reported. Enter the server's limit per request."}
				>
					<Input
						id={`${id}-window`}
						inputMode="numeric"
						className="h-7 text-xs tabular-nums"
						placeholder="32768"
						disabled={busy}
						value={draft.contextWindow}
						onChange={(event) => set("contextWindow", event.target.value)}
					/>
				</Field>
				<Field id={`${id}-output`} label="Output cap">
					<Input
						id={`${id}-output`}
						inputMode="numeric"
						className="h-7 text-xs tabular-nums"
						placeholder="4096"
						disabled={busy}
						value={draft.maxOutputTokens}
						onChange={(event) => set("maxOutputTokens", event.target.value)}
					/>
				</Field>
			</div>

			<div className="flex flex-col gap-3">
				<button
					type="button"
					aria-expanded={more}
					onClick={() => setMore((value) => !value)}
					className="self-start text-xs text-foreground underline-offset-2 hover:underline"
				>
					{more ? "Hide review and pricing" : "Review and pricing"}
				</button>
				{more && (
					<>
						<Field
							id={`${id}-revision`}
							label="Pinned revision"
							hint="Required for final reviews."
						>
							<Input
								id={`${id}-revision`}
								className="h-7 text-xs @md:max-w-sm"
								spellCheck={false}
								disabled={busy}
								value={draft.revision}
								onChange={(event) => set("revision", event.target.value)}
							/>
						</Field>
						<fieldset className="flex flex-col gap-1">
							<legend className="pb-1 text-xs">USD per million tokens</legend>
							<div className="grid grid-cols-2 gap-3 @md:grid-cols-4">
								{RATES.map(([field, label]) => (
									<Field key={field} id={`${id}-rate-${field}`} label={label}>
										<Input
											id={`${id}-rate-${field}`}
											inputMode="decimal"
											className="h-7 text-xs tabular-nums"
											disabled={busy}
											value={draft.rates[field]}
											onChange={(event) =>
												setDraft((last) => ({
													...last,
													rates: { ...last.rates, [field]: event.target.value },
												}))}
										/>
									</Field>
								))}
							</div>
						</fieldset>
					</>
				)}
			</div>

			{stale && !busy && <Stale onReload={reload} onCancel={() => onDone()} />}
			<div className="flex flex-col gap-2 rounded-md bg-muted/50 p-3 text-xs @md:flex-row @md:items-center @md:justify-between">
				<p className="text-xs/relaxed">
					Testing can incur charges. It makes up to four synthetic calls of 192 output tokens each, and may
					repeat once with reasoning off.
				</p>
				<div className="flex shrink-0 gap-2">
					<Button type="submit" disabled={busy || stale || offline}>
						{action.busy === "test" ? "Testing…" : "Test and save"}
					</Button>
					<Button type="button" variant="ghost" disabled={busy} onClick={() => onDone()}>Cancel</Button>
				</div>
			</div>
			{action.error && <div ref={problem}><Problem>{action.error}</Problem></div>}
		</form>
	);
}
