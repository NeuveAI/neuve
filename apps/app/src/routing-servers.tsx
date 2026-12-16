import { type ReactNode, useId, useState } from "react";

import { Button, Input } from "@ace/ui";
import type { Endpoint, Rates, RoutingView } from "@ace/host/protocol";

import { host } from "./host";
import { age } from "./routing-limits";
import { Confirm, Group, Problem, Row, Segmented, Status } from "./settings-layout";

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const NAME = /^[a-z][a-z0-9-]{0,47}$/;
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
	const contextWindow = Number(draft.contextWindow);
	const maxOutputTokens = Number(draft.maxOutputTokens);
	if (!Number.isInteger(contextWindow) || contextWindow <= 0) return { problem: "Enter the context window in tokens." };
	if (!Number.isInteger(maxOutputTokens) || maxOutputTokens <= 0) return { problem: "Enter the output cap in tokens." };
	if (maxOutputTokens >= contextWindow) return { problem: "Keep the output cap below the context window." };
	const entered = RATES.filter(([field]) => draft.rates[field].trim() !== "");
	if (entered.length && entered.length < RATES.length) return { problem: "Enter all four prices, or none." };
	const rates = entered.length
		? Object.fromEntries(RATES.map(([field]) => [field, Number(draft.rates[field])])) as Rates
		: undefined;
	if (rates && Object.values(rates).some((value) => !Number.isFinite(value) || value < 0)) {
		return { problem: "Prices are dollars per million tokens, zero or more." };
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

/** The servers this host connects to, each tested by the host before it is saved. */
export function Servers({ view, onView, disabled, adding, onAdding }: {
	view: RoutingView;
	onView: (view: RoutingView) => void;
	disabled: boolean;
	adding: boolean;
	onAdding: (adding: boolean) => void;
}) {
	const [editing, setEditing] = useState<string>();
	const [removing, setRemoving] = useState<string>();
	const [action, setAction] = useState<{ busy?: boolean; error?: string; message?: string }>({});
	const endpoints = view.config.endpoints;

	async function remove(id: string) {
		setAction({ busy: true });
		try {
			onView(await host.request<RoutingView>({ op: "routing-remove", endpointId: id, version: view.version }));
			setRemoving(undefined);
			setAction({ message: `Removed ${id}.` });
		} catch (error) {
			setAction({ error: (error as Error).message });
		}
	}

	return (
		<div className="flex flex-col gap-6">
			<Group
				title="Servers"
				action={!adding && !disabled && (
					<Button variant="outline" size="sm" onClick={() => {
						setEditing(undefined);
						onAdding(true);
					}}>
						Connect a server
					</Button>
				)}
			>
				{!endpoints.length && !adding && (
					<div className="flex flex-col items-start gap-3 py-4">
						<p className="text-xs/relaxed text-muted-foreground">No servers connected.</p>
						{!disabled && <Button onClick={() => onAdding(true)}>Connect a server</Button>}
					</div>
				)}
				{endpoints.map((endpoint) =>
					editing === endpoint.id
						? (
							<ServerForm
								key={endpoint.id}
								view={view}
								initial={endpoint}
								onDone={(next) => {
									if (next) onView(next);
									setEditing(undefined);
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
								footer={removing === endpoint.id && (
									<Confirm
										action="Remove server"
										busy={action.busy}
										onConfirm={() => void remove(endpoint.id)}
										onCancel={() => setRemoving(undefined)}
									>
										Remove {endpoint.id}? Clear it from the default, Automatic and rules first.
									</Confirm>
								)}
							>
								<Button
									variant="outline"
									aria-label={`Edit ${endpoint.id}`}
									disabled={disabled || action.busy}
									onClick={() => {
										onAdding(false);
										setEditing(endpoint.id);
									}}
								>
									Edit
								</Button>
								{removing !== endpoint.id && (
									<Button
										variant="ghost"
										aria-label={`Remove ${endpoint.id}…`}
										disabled={disabled || action.busy}
										onClick={() => setRemoving(endpoint.id)}
									>
										Remove…
									</Button>
								)}
							</Row>
						)
				)}
				{adding && (
					<ServerForm
						view={view}
						onDone={(next) => {
							if (next) onView(next);
							onAdding(false);
						}}
					/>
				)}
			</Group>
			{action.error && <Problem>{action.error}</Problem>}
			{action.message && <Status>{action.message}</Status>}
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

/** Connects or changes one server. The host tests it with short synthetic calls, then saves it. */
export function ServerForm({ view, initial, onDone }: {
	view: RoutingView;
	initial?: Endpoint;
	onDone: (view?: RoutingView) => void;
}) {
	const id = useId();
	const [draft, setDraft] = useState<Draft>(() => initial ? draftOf(initial) : blank);
	const [found, setFound] = useState<string[]>();
	const [action, setAction] = useState<{ busy?: "test" | "list"; error?: string }>({});
	const [more, setMore] = useState(() => !!(initial?.revision || initial?.rates));
	const set = <K extends keyof Draft>(key: K, value: Draft[K]) => setDraft((last) => ({ ...last, [key]: value }));
	// A saved key is kept for the same name and URL, so leaving the field empty keeps it.
	const keeps = !!initial && initial.auth === "key" && draft.auth === "key"
		&& initial.baseUrl === draft.baseUrl.trim().replace(/\/+$/, "");
	const local = loopback(draft.baseUrl);

	async function list() {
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
		const checked = endpointOf(draft);
		if ("problem" in checked) return setAction({ error: checked.problem });
		if (draft.auth === "key" && !draft.key && !keeps) return setAction({ error: "Enter the API key." });
		setAction({ busy: "test" });
		try {
			const next = await host.request<RoutingView>({
				op: "routing-endpoint",
				endpoint: checked.endpoint,
				...(draft.auth === "key" && draft.key ? { key: draft.key } : {}),
				version: view.version,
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
						onChange={(event) => set("id", event.target.value.toLowerCase())}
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
							setDraft((last) => ({
								...last,
								baseUrl: value,
								// Only loopback can be local, so a URL elsewhere goes back to remote.
								location: loopback(value) ? last.location : "remote",
							}));
							setFound(undefined);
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
						onChange={(value) => set("auth", value)}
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
						disabled={busy || !draft.baseUrl.trim() || !NAME.test(draft.id.trim())}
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
						onChange={(event) => set("contextWindow", event.target.value.replace(/[^\d]/g, ""))}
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
						onChange={(event) => set("maxOutputTokens", event.target.value.replace(/[^\d]/g, ""))}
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
									<Field key={field} id={`${id}-${field}`} label={label}>
										<Input
											id={`${id}-${field}`}
											inputMode="decimal"
											className="h-7 text-xs tabular-nums"
											disabled={busy}
											value={draft.rates[field]}
											onChange={(event) =>
												setDraft((last) => ({
													...last,
													rates: { ...last.rates, [field]: event.target.value.replace(/[^\d.]/g, "") },
												}))}
										/>
									</Field>
								))}
							</div>
						</fieldset>
					</>
				)}
			</div>

			<div className="flex flex-col gap-2 rounded-md bg-muted/50 p-3 text-xs @md:flex-row @md:items-center @md:justify-between">
				<p className="text-xs/relaxed">
					Testing can incur charges. It makes up to four synthetic calls of 192 output tokens each, and may
					repeat once with reasoning off.
				</p>
				<div className="flex shrink-0 gap-2">
					<Button type="submit" disabled={busy}>
						{action.busy === "test" ? "Testing…" : "Test and save"}
					</Button>
					<Button type="button" variant="ghost" disabled={busy} onClick={() => onDone()}>Cancel</Button>
				</div>
			</div>
			{action.error && <Problem>{action.error}</Problem>}
		</form>
	);
}
