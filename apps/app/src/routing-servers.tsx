import { type ReactNode, useId, useState } from "react";

import { Button, Input } from "@ace/ui";
import type { Endpoint, Rates, RoutingView } from "@ace/host/protocol";

import { host } from "./host";
import { decimalNumber, wholeNumber } from "./routing-data";
import { age } from "./routing-limits";
import { Confirm, Group, Problem, Row, Segmented, Status } from "./settings-layout";

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const NAME = /^[a-z][a-z0-9-]{0,47}$/;
// The host's own limits for a server's token caps and prices.
const MAX_TOKENS = 100_000_000;
const MAX_RATE = 1_000_000;
const RATES = [
	["input", "Input"],
	["output", "Output"],
	["cacheRead", "Cache read"],
	["cacheWrite", "Cache write"],
] as const;

/** Whether `url` reaches this machine only, which is the one case inference can be called local. */
export function loopback(url: string) {
	try {
		return LOOPBACK.has(new URL(url).hostname);
	} catch {
		return false;
	}
}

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

/**
 * The endpoint a draft describes, or the first thing a person must fix. The host checks it again
 * and sets `verified` only after its own test, so a draft never carries one.
 */
export function endpointOf(draft: Draft): { endpoint: Endpoint } | { problem: string } {
	const id = draft.id.trim();
	if (!NAME.test(id)) return { problem: "Name it with lowercase letters, digits and dashes, starting with a letter." };
	const baseUrl = draft.baseUrl.trim();
	if (!baseUrl) return { problem: "Enter the server's base URL." };
	if (draft.location === "local" && !loopback(baseUrl)) {
		return { problem: "Only a server on this machine's loopback address runs locally." };
	}
	const modelId = draft.modelId.trim();
	if (!modelId) return { problem: "Enter or list the served model." };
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

/**
 * The one server action open in Settings: a new server, an edit of a saved one, or a removal asked
 * on a version, so a change made meanwhile is never overwritten.
 */
export type ServerEdit = { kind: "new" } | { kind: "edit"; id: string } | { kind: "remove"; id: string; version: string };

/** Whether an open server action still applies: the host is not managed and its server still exists. */
export function serverEditApplies(view: RoutingView, edit: ServerEdit) {
	return !view.managed && (edit.kind === "new" || view.config.endpoints.some((endpoint) => endpoint.id === edit.id));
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
	const [action, setAction] = useState<{ busy?: boolean; error?: string; message?: string }>({});
	const endpoints = view.config.endpoints;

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
				action={edit?.kind !== "new" && !disabled && endpoints.length > 0 && (
					<Button variant="outline" size="sm" disabled={!!edit} onClick={() => onEdit({ kind: "new" })}>
						Connect a server
					</Button>
				)}
			>
				{!endpoints.length && edit?.kind !== "new" && (
					<div className="flex flex-col items-start gap-3 py-4">
						<p className="text-xs/relaxed text-muted-foreground">No servers connected.</p>
						{!disabled && <Button onClick={() => onEdit({ kind: "new" })}>Connect a server</Button>}
					</div>
				)}
				{endpoints.map((endpoint) =>
					edit?.kind === "edit" && edit.id === endpoint.id
						? (
							<ServerForm
								key={endpoint.id}
								view={view}
								initial={endpoint}
								offline={disabled}
								onDone={(next) => {
									if (next) onView(next);
									onEdit();
								}}
							/>
						)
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
											{reviewReady(endpoint) && " · ready for final review"}
										</span>
									</>
								}
								footer={edit?.kind === "remove" && edit.id === endpoint.id && (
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
								)}
							>
								<Button
									variant="outline"
									aria-label={`Edit ${endpoint.id}`}
									disabled={disabled || action.busy || !!edit}
									onClick={() => onEdit({ kind: "edit", id: endpoint.id })}
								>
									Edit
								</Button>
								{!(edit?.kind === "remove" && edit.id === endpoint.id) && (
									<Button
										variant="ghost"
										aria-label={`Remove ${endpoint.id}…`}
										disabled={disabled || action.busy || !!edit}
										onClick={() => onEdit({ kind: "remove", id: endpoint.id, version: view.version })}
									>
										Remove…
									</Button>
								)}
							</Row>
						)
				)}
				{edit?.kind === "new" && (
					<ServerForm
						view={view}
						offline={disabled}
						onDone={(next) => {
							if (next) onView(next);
							onEdit();
						}}
					/>
				)}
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

/**
 * Connects or changes one server. The host tests it with short synthetic calls, then saves it.
 * While `offline`, the draft stays editable and nothing is sent to the host.
 */
export function ServerForm({ view, initial, offline, onDone }: {
	view: RoutingView;
	initial?: Endpoint;
	offline: boolean;
	onDone: (view?: RoutingView) => void;
}) {
	const id = useId();
	const [draft, setDraft] = useState<Draft>(() => initial ? draftOf(initial) : blank);
	const [found, setFound] = useState<string[]>();
	const [action, setAction] = useState<{ busy?: "test" | "list"; error?: string }>({});
	const [more, setMore] = useState(() => !!(initial?.revision || initial?.rates));
	// The form saves against the version it opened on, so a change made meanwhile is never overwritten.
	const [version, setVersion] = useState(view.version);
	const stale = version !== view.version;
	const set = <K extends keyof Draft>(key: K, value: Draft[K]) => setDraft((last) => ({ ...last, [key]: value }));
	// A typed key belongs to one destination, so a new name, URL or no-key choice drops it.
	const destination = (next: Partial<Pick<Draft, "id" | "baseUrl" | "auth">>) => {
		setDraft((last) => ({ ...last, ...next, key: "" }));
		setFound(undefined);
	};
	function reload() {
		if (initial) setDraft(draftOf(initial));
		setVersion(view.version);
		setFound(undefined);
		setAction({});
	}
	// A saved key is kept for the same name and URL, so leaving the field empty keeps it.
	const keeps = !!initial && initial.auth === "key" && draft.auth === "key"
		&& initial.baseUrl === draft.baseUrl.trim().replace(/\/+$/, "");
	const local = loopback(draft.baseUrl);

	async function list() {
		if (offline) return;
		setAction({ busy: "list" });
		try {
			const models = await host.request<string[]>({
				op: "routing-discover",
				baseUrl: draft.baseUrl.trim(),
				endpointId: draft.id.trim(),
				auth: draft.auth,
				...(draft.auth === "key" && draft.key ? { key: draft.key } : {}),
			});
			setFound(models);
			setAction({});
		} catch (error) {
			setAction({ error: (error as Error).message });
		}
	}

	async function save() {
		if (stale || offline || action.busy) return;
		const checked = endpointOf(draft);
		if ("problem" in checked) return setAction({ error: checked.problem });
		if (draft.auth === "key" && !draft.key && !keeps) return setAction({ error: "Enter the API key." });
		setAction({ busy: "test" });
		try {
			const next = await host.request<RoutingView>({
				op: "routing-endpoint",
				endpoint: checked.endpoint,
				...(draft.auth === "key" && draft.key ? { key: draft.key } : {}),
				version,
			});
			// The key lives only in the host's keychain from here on.
			setDraft((last) => ({ ...last, key: "" }));
			onDone(next);
		} catch (error) {
			setAction({ error: (error as Error).message });
		}
	}

	const busy = !!action.busy;
	return (
		<form
			aria-label={initial ? `Edit ${initial.id}` : "Connect a server"}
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
			<div className="grid gap-3 @md:grid-cols-[10rem_minmax(0,1fr)]">
				<Field id={`${id}-name`} label="Name">
					<Input
						id={`${id}-name`}
						autoFocus={!initial}
						className="h-7 text-xs"
						spellCheck={false}
						placeholder="studio"
						maxLength={48}
						disabled={!!initial || busy}
						value={draft.id}
						onChange={(event) => destination({ id: event.target.value.toLowerCase() })}
					/>
				</Field>
				<Field id={`${id}-url`} label="Base URL" hint="Include the API prefix, such as /v1.">
					<Input
						id={`${id}-url`}
						type="url"
						className="h-7 text-xs"
						spellCheck={false}
						placeholder="http://127.0.0.1:8080/v1"
						disabled={busy}
						value={draft.baseUrl}
						onChange={(event) => {
							const value = event.target.value;
							destination({ baseUrl: value });
							// Only loopback can be local, so a URL elsewhere goes back to remote.
							if (!loopback(value)) set("location", "remote");
						}}
					/>
				</Field>
			</div>

			<div className="flex flex-wrap gap-x-6 gap-y-3">
				<div className="flex flex-col gap-1">
					<span id={`${id}-where`} className="text-xs">Inference runs</span>
					<Segmented
						aria-labelledby={`${id}-where`}
						value={draft.location}
						options={local ? LOCATIONS : LOCATIONS.slice(0, 1)}
						onChange={(value) => set("location", value)}
					/>
				</div>
				<div className="flex flex-col gap-1">
					<span id={`${id}-auth`} className="text-xs">Authentication</span>
					<Segmented
						aria-labelledby={`${id}-auth`}
						value={draft.auth}
						options={AUTHS}
						onChange={(value) => value === "none" ? destination({ auth: value }) : set("auth", value)}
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
						onChange={(event) => set("key", event.target.value)}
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
						onChange={(event) => set("modelId", event.target.value)}
					/>
					<Button
						type="button"
						variant="outline"
						disabled={busy || offline || !draft.baseUrl.trim() || !NAME.test(draft.id.trim())}
						onClick={() => void list()}
					>
						{action.busy === "list" ? "Listing…" : "List models"}
					</Button>
				</div>
				{!!found?.length && (
					<div role="group" aria-label="Served models" className="flex flex-wrap gap-1 pt-1">
						{found.map((model) => (
							<button
								key={model}
								type="button"
								aria-pressed={draft.modelId === model}
								onClick={() => set("modelId", model)}
								className="max-w-full truncate rounded-md border border-border px-2 py-0.5 text-xs outline-none hover:bg-foreground/5 focus-visible:ring-2 focus-visible:ring-ring/50 aria-pressed:border-foreground aria-pressed:bg-foreground/[0.07]"
							>
								{model}
							</button>
						))}
					</div>
				)}
			</Field>

			<div className="grid grid-cols-2 gap-3 @md:max-w-sm">
				<Field id={`${id}-window`} label="Context window">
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
					className="self-start text-xs text-foreground underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/50"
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
			{action.error && <Problem>{action.error}</Problem>}
		</form>
	);
}
