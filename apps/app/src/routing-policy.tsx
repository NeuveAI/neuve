import { atom, useAtom } from "jotai";
import { type ReactNode, useEffect, useId, useMemo, useRef, useSyncExternalStore } from "react";

import { Button, Input, Switch } from "@ace/ui";
import { IconArrowUpMicro, IconXMicro } from "@ace/ui/icons";
import type {
	Complexity,
	ModelRef,
	RouteDecision,
	RoutePurpose,
	RouteRef,
	RouteRule,
	RoutingModel,
	RoutingPolicy,
	RoutingTask,
	RoutingView,
} from "@ace/host/protocol";
import { useLocalAtom } from "@ace/ui/local-atom";

import { host } from "./host";
import { routeLabel } from "./route-label";
import { decimalNumber, decisionLines, modelName, routeKey, wholeNumber } from "./routing-data";
import { Group, Problem, Row, Select, Status } from "./settings-layout";

type Role = NonNullable<RouteRule["role"]>;
/** A rule as edited, with the text typed for its numbers kept as typed. A number that does not read is NaN. */
type DraftRule = RouteRule & { entered?: { size?: string; share?: string } };
type DraftPolicy = Omit<RoutingPolicy, "rules"> & { rules: DraftRule[] };
/** The policy the host takes, without the typed text. */
const settled = (policy: DraftPolicy): RoutingPolicy => ({
	...policy,
	rules: policy.rules.map(({ entered: _, ...rule }) => rule),
});

export const PURPOSES: Record<RoutePurpose, string> = {
	chat: "Chats",
	plan: "Plans",
	implement: "Build agents",
	review: "Final reviews",
	caption: "Tool captions",
	recap: "Recaps",
};
export const ROLES: Record<Role, string> = { implementer: "Implementers", reviewer: "Reviewers" };
export const COMPLEXITY: Record<Complexity, string> = { bounded: "Bounded", complex: "Complex", unknown: "Unknown" };

/** JSON with sorted keys, so two policies compare by content whatever order their fields were set in. */
function canonical(value: unknown): string {
	return JSON.stringify(value, (_key, item: unknown) =>
		item && typeof item === "object" && !Array.isArray(item)
			? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)))
			: item);
}
export const samePolicy = (a: RoutingPolicy, b: RoutingPolicy) => canonical(a) === canonical(b);

/** The first thing to fix before the host would accept `policy`, checked here so Save says it at once. */
export function policyProblem(policy: RoutingPolicy): string | undefined {
	const names = new Set<string>();
	for (const [index, rule] of policy.rules.entries()) {
		const name = rule.name.trim();
		if (!name) return `Name rule ${index + 1}.`;
		if (names.has(name)) return `Give each rule its own name. “${name}” appears twice.`;
		names.add(name);
		if (!rule.prefer.length) return `Add a model to “${name}”.`;
		if (rule.role && rule.purpose && rule.purpose !== "implement") {
			return `“${name}” names an agent role, which only build agents have.`;
		}
		if (rule.minInputTokens !== undefined && !(Number.isSafeInteger(rule.minInputTokens) && rule.minInputTokens >= 0)) {
			return `Enter the input size in “${name}” as whole tokens, or leave it blank.`;
		}
		if (rule.below && !(rule.below.remainingPercent > 0 && rule.below.remainingPercent <= 100)) {
			return `Set the remaining share in “${name}” above 0 and up to 100%.`;
		}
	}
}

/** A rule in one line, saying when it matches, what it prefers and what happens when none qualify. */
export function ruleSummary(rule: RouteRule, name: (ref: RouteRef) => string) {
	const when = [
		rule.purpose ? PURPOSES[rule.purpose] : "Any work",
		rule.role && ROLES[rule.role].toLowerCase(),
		rule.complexity && COMPLEXITY[rule.complexity].toLowerCase(),
		Number.isSafeInteger(rule.minInputTokens) && `input ≥ ${rule.minInputTokens!.toLocaleString("en-US")}`,
		rule.below && !Number.isNaN(rule.below.remainingPercent)
			&& `${name(rule.below.model)} under ${rule.below.remainingPercent}% left`,
	].filter(Boolean).join(", ");
	const then = rule.prefer.length ? rule.prefer.map(name).join(" → ") : "no model yet";
	return `${when} → ${then}, else ${rule.fallback === "hold" ? "hold" : "default"}`;
}

/** A model's option text, with its account where two share a name and what keeps it from use. */
function optionText(model: RoutingModel, models: readonly RoutingModel[], policy: RoutingPolicy) {
	const name = modelName(model, models);
	const twin = models.some((other) => other !== model && modelName(other, models) === name);
	const allowed = !policy.allowedModels || policy.allowedModels.some((ref) => routeKey(ref) === routeKey(model));
	return [
		twin && model.account ? `${name} · ${model.account}` : name,
		// `available` describes the chat catalog and `review` final-review support, still subject to sign-in.
		!model.available && (model.review ? "(review only)" : "(unavailable)"),
		!allowed && "(not allowed)",
	].filter(Boolean).join(" ");
}

function RouteSelect({ value, models, policy, onChange, empty, label, only, className, disabled }: {
	value?: RouteRef;
	models: readonly RoutingModel[];
	policy: RoutingPolicy;
	onChange: (ref: RouteRef | undefined) => void;
	empty: string;
	label: string;
	only?: (model: RoutingModel) => boolean;
	className?: string;
	disabled?: boolean;
}) {
	const offered = models.filter((model) => !only || only(model));
	const servers = offered.filter((model) => model.provider.startsWith("endpoint:"));
	const others = offered.filter((model) => !model.provider.startsWith("endpoint:"));
	const current = value && routeKey(value);
	const missing = value && !offered.some((model) => routeKey(model) === current);
	const option = (model: RoutingModel) => (
		<option key={routeKey(model)} value={routeKey(model)}>{optionText(model, models, policy)}</option>
	);
	return (
		<Select
			aria-label={label}
			className={className ?? "w-56"}
			disabled={disabled}
			value={current ?? ""}
			onChange={(event) => {
				const found = models.find((model) => routeKey(model) === event.target.value);
				onChange(found && { provider: found.provider, modelId: found.modelId });
			}}
		>
			<option value="">{empty}</option>
			{missing && <option value={current} disabled>{routeLabel(value)} (missing)</option>}
			{servers.length > 0 && <optgroup label="Connected servers">{servers.map(option)}</optgroup>}
			{others.length > 0 && <optgroup label="Accounts and keys">{others.map(option)}</optgroup>}
		</Select>
	);
}

/** An ordered list of models, reordered with buttons so it works from the keyboard. */
function RouteList({ refs, models, policy, onChange, label, disabled }: {
	refs: readonly RouteRef[];
	models: readonly RoutingModel[];
	policy: RoutingPolicy;
	onChange: (refs: RouteRef[]) => void;
	label: string;
	disabled: boolean;
}) {
	const name = (ref: RouteRef) => modelName(ref, models);
	const move = (from: number, to: number) => {
		const next = [...refs];
		const [item] = next.splice(from, 1);
		next.splice(to, 0, item!);
		onChange(next);
	};
	return (
		<div className="flex flex-col gap-1.5">
			{refs.length > 0 && (
				<ol aria-label={label} className="flex flex-col gap-1">
					{refs.map((ref, index) => (
						<li
							key={routeKey(ref)}
							className="flex min-h-7 items-center gap-2 rounded-md bg-muted/50 pr-1 pl-2 text-xs"
						>
							<span className="w-4 shrink-0 tabular-nums text-muted-foreground">{index + 1}</span>
							<span className="min-w-0 flex-1 truncate">{name(ref)}</span>
							<Order
								name={name(ref)}
								index={index}
								count={refs.length}
								disabled={disabled}
								onMove={move}
								onRemove={() => onChange(refs.filter((_, at) => at !== index))}
							/>
						</li>
					))}
				</ol>
			)}
			{!disabled && (
				<RouteSelect
					label={`Add to ${label}`}
					empty={refs.length ? "Add another model…" : "Add a model…"}
					models={models}
					policy={policy}
					only={(model) => !refs.some((ref) => routeKey(ref) === routeKey(model))}
					onChange={(ref) => ref && onChange([...refs, ref])}
				/>
			)}
		</div>
	);
}

function Order({ name, index, count, disabled, onMove, onRemove }: {
	name: string;
	index: number;
	count: number;
	disabled: boolean;
	onMove: (from: number, to: number) => void;
	onRemove: () => void;
}) {
	if (disabled) return null;
	return (
		<span className="flex shrink-0 items-center">
			<Button
				variant="ghost"
				size="icon-sm"
				className="size-6"
				aria-label={`Move ${name} up`}
				disabled={index === 0}
				onClick={() => onMove(index, index - 1)}
			>
				<IconArrowUpMicro className="size-3" />
			</Button>
			<Button
				variant="ghost"
				size="icon-sm"
				className="size-6"
				aria-label={`Move ${name} down`}
				disabled={index === count - 1}
				onClick={() => onMove(index, index + 1)}
			>
				<IconArrowUpMicro className="size-3 rotate-180" />
			</Button>
			<Button variant="ghost" size="icon-sm" className="size-6" aria-label={`Remove ${name}`} onClick={onRemove}>
				<IconXMicro className="size-3" />
			</Button>
		</span>
	);
}

function Labeled({ label, children, id }: { label: string; children: ReactNode; id: string }) {
	return (
		<div className="flex min-w-0 flex-col gap-1">
			<label htmlFor={id} className="text-xs text-muted-foreground">{label}</label>
			{children}
		</div>
	);
}

function RuleCard({ rule, index, count, open, models, policy, disabled, onOpen, onChange, onMove, onRemove }: {
	rule: DraftRule;
	index: number;
	count: number;
	open: boolean;
	models: readonly RoutingModel[];
	policy: RoutingPolicy;
	disabled: boolean;
	onOpen: (open: boolean) => void;
	onChange: (rule: DraftRule) => void;
	onMove: (from: number, to: number) => void;
	onRemove: () => void;
}) {
	const id = useId();
	const name = (ref: RouteRef) => modelName(ref, models);
	const patch = (next: Partial<DraftRule>) => {
		const merged = { ...rule, ...next };
		// Clearing a condition removes its field, so the saved rule holds only what was set.
		for (const key of Object.keys(merged) as (keyof DraftRule)[]) {
			if (merged[key] === undefined) delete merged[key];
		}
		onChange(merged);
	};
	const roles = !rule.purpose || rule.purpose === "implement";
	return (
		<li className="flex flex-col rounded-lg border border-border/80">
			<div className="flex items-start gap-2 py-2 pr-1 pl-3">
				<span className="pt-0.5 text-xs tabular-nums text-muted-foreground">{index + 1}</span>
				<button
					type="button"
					aria-expanded={open}
					onClick={() => onOpen(!open)}
					className="flex min-w-0 flex-1 flex-col items-start gap-0.5 rounded-sm text-left "
				>
					<span className="text-sm">{rule.name || "Untitled rule"}</span>
					<span className="text-xs/relaxed text-muted-foreground">{ruleSummary(rule, name)}</span>
				</button>
				<Order
					name={rule.name || `rule ${index + 1}`}
					index={index}
					count={count}
					disabled={disabled}
					onMove={onMove}
					onRemove={onRemove}
				/>
			</div>
			{open && (
				<div className="flex flex-col gap-3 border-t border-border/60 p-3">
					<div className="grid gap-3 @md:grid-cols-2">
						<Labeled id={`${id}-name`} label="Name">
							<Input
								id={`${id}-name`}
								className="h-7 text-xs"
								maxLength={80}
								disabled={disabled}
								value={rule.name}
								onChange={(event) => patch({ name: event.target.value })}
							/>
						</Labeled>
						<Labeled id={`${id}-purpose`} label="Work">
							<Select
								id={`${id}-purpose`}
								disabled={disabled}
								value={rule.purpose ?? ""}
								onChange={(event) => {
									const purpose = (event.target.value || undefined) as RoutePurpose | undefined;
									patch({ purpose, ...(purpose && purpose !== "implement" ? { role: undefined } : {}) });
								}}
							>
								<option value="">Any work</option>
								{Object.entries(PURPOSES).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
							</Select>
						</Labeled>
						{roles && (
							<Labeled id={`${id}-role`} label="Agent role">
								<Select
									id={`${id}-role`}
									disabled={disabled}
									value={rule.role ?? ""}
									onChange={(event) => patch({ role: (event.target.value || undefined) as Role | undefined })}
								>
									<option value="">Any role</option>
									{Object.entries(ROLES).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
								</Select>
							</Labeled>
						)}
						<Labeled id={`${id}-complexity`} label="Complexity">
							<Select
								id={`${id}-complexity`}
								disabled={disabled}
								value={rule.complexity ?? ""}
								onChange={(event) =>
									patch({ complexity: (event.target.value || undefined) as Complexity | undefined })}
							>
								<option value="">Any complexity</option>
								{Object.entries(COMPLEXITY).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
							</Select>
						</Labeled>
						<Labeled id={`${id}-size`} label="Input of at least (tokens)">
							<Input
								id={`${id}-size`}
								inputMode="numeric"
								className="h-7 text-xs tabular-nums"
								placeholder="Any size"
								disabled={disabled}
								value={String(rule.entered?.size ?? rule.minInputTokens ?? "")}
								onChange={(event) => {
									const size = event.target.value;
									patch({
										minInputTokens: size.trim() ? wholeNumber(size) : undefined,
										entered: { ...rule.entered, size },
									});
								}}
							/>
						</Labeled>
					</div>
					<div className="flex flex-col gap-1">
						<span id={`${id}-below`} className="text-xs text-muted-foreground">When an account runs low</span>
						<div role="group" aria-labelledby={`${id}-below`} className="flex flex-wrap items-center gap-2">
							<RouteSelect
								label="Account model to watch"
								empty="Any remaining capacity"
								models={models}
								policy={policy}
								only={(model) => !!model.account}
								disabled={disabled}
								value={rule.below?.model}
								onChange={(model) =>
									patch({
										below: model && { model, remainingPercent: rule.below?.remainingPercent ?? 20 },
										...(model ? {} : { entered: { ...rule.entered, share: undefined } }),
									})}
							/>
							{rule.below && (
								<label className="flex items-center gap-1.5 text-xs">
									<span>under</span>
									<Input
										aria-label="Remaining share"
										inputMode="decimal"
										className="h-7 w-14 text-xs tabular-nums"
										disabled={disabled}
										value={String(rule.entered?.share ?? rule.below.remainingPercent)}
										onChange={(event) => {
											const share = event.target.value;
											patch({
												below: { ...rule.below!, remainingPercent: decimalNumber(share) },
												entered: { ...rule.entered, share },
											});
										}}
									/>
									<span>% left</span>
								</label>
							)}
						</div>
					</div>
					<div className="flex flex-col gap-1">
						<span className="text-xs text-muted-foreground">Prefer, in order</span>
						<RouteList
							label={`${rule.name || "this rule"}'s models`}
							refs={rule.prefer}
							models={models}
							policy={policy}
							disabled={disabled}
							onChange={(prefer) => patch({ prefer })}
						/>
					</div>
					<Labeled id={`${id}-fallback`} label="When none of them qualify">
						<Select
							id={`${id}-fallback`}
							className="w-56"
							disabled={disabled}
							value={rule.fallback}
							onChange={(event) => patch({ fallback: event.target.value as RouteRule["fallback"] })}
						>
							<option value="default">Use the default model</option>
							<option value="hold">Hold the work</option>
						</Select>
					</Labeled>
				</div>
			)}
		</li>
	);
}

/** An edited policy, with the saved policy and version the edit started from. */
type Draft = { version: string; base: RoutingPolicy; policy: DraftPolicy };

/**
 * The draft as it stands against `view`. Without edits it is the saved policy. A save elsewhere that
 * leaves `base` unchanged, such as connecting a server, moves the edit onto the new version instead
 * of discarding it.
 */
function follow(draft: Draft, view: RoutingView): Draft {
	const { version, config: { policy: saved } } = view;
	if (draft.version === version) return draft;
	if (samePolicy(settled(draft.policy), draft.base)) return { version, base: saved, policy: saved };
	return samePolicy(draft.base, saved) ? { ...draft, version, base: saved } : draft;
}

/** The policy as saved on the host and as edited here. Save sends the whole policy with its version. */
export function PolicyEditor({ view, onView, disabled, override, live }: {
	view: RoutingView;
	onView: (view: RoutingView) => void;
	disabled: boolean;
	/** The model `ACE_MODEL` names for new chats, which comes before Automatic. */
	override?: ModelRef;
	/** The editor is on screen with the host connected. The preview asks the host only then. */
	live: boolean;
}) {
	const saved = view.config.policy;
	const [kept, setDraft] = useLocalAtom<Draft>(() => ({ version: view.version, base: saved, policy: saved }));
	const draft = follow(kept, view);
	const [open, setOpen] = useLocalAtom<number | undefined>(() => undefined);
	const [action, setAction] = useLocalAtom<{ busy?: boolean; error?: string; message?: string }>(() => ({}));
	const policy = draft.policy;
	const edited = settled(policy);
	const dirty = !samePolicy(edited, draft.base);
	const stale = dirty && draft.version !== view.version;
	const locked = disabled || view.managed || !!action.busy;
	const models = view.models;
	const set = (next: Partial<DraftPolicy>) => {
		setAction({});
		setDraft((last) => {
			const current = follow(last, view);
			const merged = { ...current.policy, ...next };
			if (merged.defaultModel === undefined) delete merged.defaultModel;
			return { ...current, policy: merged };
		});
	};
	const rules = (next: DraftRule[]) => set({ rules: next });
	const problem = dirty ? policyProblem(edited) : undefined;

	async function save() {
		setAction({ busy: true });
		try {
			const next = await host.request<RoutingView>({ op: "routing-policy", policy: edited, version: draft.version });
			setDraft({ version: next.version, base: next.config.policy, policy: next.config.policy });
			onView(next);
			setAction({ message: "Saved." });
		} catch (error) {
			setAction({ error: (error as Error).message });
		}
	}

	function addRule() {
		const taken = new Set(policy.rules.map((rule) => rule.name));
		let number = policy.rules.length + 1;
		while (taken.has(`Rule ${number}`)) number++;
		rules([...policy.rules, { name: `Rule ${number}`, prefer: [], fallback: "default" }]);
		setOpen(policy.rules.length);
	}

	return (
		<div className="flex flex-col gap-8">
			<Group title="Selection">
				<Row
					id="routing-enabled"
					label="Automatic routing"
					description="New work follows your rules, then your Automatic models"
				>
					<Switch
						aria-labelledby="routing-enabled"
						checked={policy.enabled}
						disabled={locked}
						onCheckedChange={(enabled) => set({ enabled })}
					/>
				</Row>
				<Row id="routing-local" label="Local inference only" description="Applies to every chat, review and choice">
					<Switch
						aria-labelledby="routing-local"
						checked={policy.localOnly}
						disabled={locked}
						onCheckedChange={(localOnly) => set({ localOnly })}
					/>
				</Row>
				<Row id="routing-reviews" label="Final reviews" description="Let routing choose the model for new Neuve reviews">
					<Switch
						aria-labelledby="routing-reviews"
						checked={policy.reviews}
						disabled={locked}
						onCheckedChange={(reviews) => set({ reviews })}
					/>
				</Row>
				<Row
					id="routing-default"
					label="Default model"
					description={override
						? `ACE_MODEL starts new chats on ${modelName(override, models)}`
						: policy.enabled && policy.automatic.length
						? "Used before Automatic models when a task's complexity is unknown"
						: "For work no rule matches"}
				>
					<RouteSelect
						label="Default model"
						empty={policy.enabled && policy.automatic.length ? "None, Automatic models decide" : "Host default"}
						models={models}
						policy={policy}
						disabled={locked}
						value={policy.defaultModel}
						onChange={(defaultModel) => set({ defaultModel })}
					/>
				</Row>
				{policy.allowedModels && (
					<Row
						label="Allowed models"
						description={policy.allowedModels.length
							? policy.allowedModels.map((ref) => modelName(ref, models)).join(", ")
							: "None. Every model is blocked."}
					/>
				)}
			</Group>

			<Group title="Automatic models">
				<div className="flex flex-col gap-2 pt-1">
					<RouteList
						label="Automatic models"
						refs={policy.automatic}
						models={models}
						policy={policy}
						disabled={locked}
						onChange={(automatic) => set({ automatic })}
					/>
				</div>
			</Group>

			<Group
				title="Rules"
				action={!locked && <Button variant="outline" size="sm" onClick={addRule}>Add rule</Button>}
			>
				<div className="pt-1">
					{policy.rules.length
						? (
							<ol aria-label="Rules, first match wins" className="flex flex-col gap-2">
								{policy.rules.map((rule, index) => (
									<RuleCard
										key={index}
										rule={rule}
										index={index}
										count={policy.rules.length}
										open={open === index}
										models={models}
										policy={policy}
										disabled={locked}
										onOpen={(next) => setOpen(next ? index : undefined)}
										onChange={(next) => rules(policy.rules.map((value, at) => at === index ? next : value))}
										onMove={(from, to) => {
											const next = [...policy.rules];
											const [item] = next.splice(from, 1);
											next.splice(to, 0, item!);
											rules(next);
											if (open !== undefined) setOpen(next.indexOf(policy.rules[open]!));
										}}
										onRemove={() => {
											rules(policy.rules.filter((_, at) => at !== index));
											setOpen(undefined);
										}}
									/>
								))}
							</ol>
						)
						: <Status>No rules. The default and Automatic models decide.</Status>}
				</div>
			</Group>

			{!dirty && !action.error && action.message && <Status>{action.message}</Status>}
			{(dirty || action.error) && (
				<div
					role="region"
					aria-label={dirty ? "Unsaved routing changes" : "Routing save"}
					className="flex flex-col gap-2 rounded-lg border border-border bg-background p-3 @md:flex-row @md:items-center @md:justify-between"
				>
					<div className="flex min-w-0 flex-col gap-0.5">
						{dirty && <p className="text-xs font-medium">Unsaved changes</p>}
						{stale && <Problem>Routing changed elsewhere. Discard to load it.</Problem>}
						{problem && <Problem>{problem}</Problem>}
						{action.error && <Problem>{action.error}</Problem>}
					</div>
					{dirty && (
						<div className="flex shrink-0 gap-2">
							<Button disabled={locked || !!problem || stale} onClick={() => void save()}>
								{action.busy ? "Saving…" : "Save"}
							</Button>
							<Button
								variant="ghost"
								disabled={!!action.busy}
								onClick={() => {
									setDraft({ version: view.version, base: saved, policy: saved });
									setAction({});
								}}
							>
								Discard
							</Button>
						</div>
					)}
				</div>
			)}

			<Preview
				policy={dirty && !view.managed ? edited : undefined}
				blocked={!!problem}
				models={models}
				version={view.version}
				live={live}
			/>
		</div>
	);
}

type Ask = {
	purpose: RoutePurpose;
	role: Role | "";
	complexity: Complexity | "";
	inputTokens: string;
	outputTokens: string;
	tools: "" | "yes" | "no";
	images: boolean;
};

/** The task a preview asks about, or what to fix first. Unset fields are left for the host to infer. */
export function previewTask(ask: Ask): { task: RoutingTask } | { problem: string } {
	const input = ask.inputTokens.trim() ? wholeNumber(ask.inputTokens) : undefined;
	const output = ask.outputTokens.trim() ? wholeNumber(ask.outputTokens) : undefined;
	if (Number.isNaN(input)) return { problem: "Enter input tokens as a whole number, or leave it blank." };
	if (output !== undefined && !(output > 0)) {
		return { problem: "Enter output tokens as a whole number above 0, or leave it blank." };
	}
	return {
		task: {
			purpose: ask.purpose,
			...(ask.purpose === "implement" && ask.role ? { role: ask.role } : {}),
			...(ask.complexity ? { complexity: ask.complexity } : {}),
			...(input !== undefined ? { inputTokens: input } : {}),
			...(output !== undefined ? { outputTokens: output } : {}),
			...(ask.tools ? { tools: ask.tools === "yes" } : {}),
			...(ask.images ? { images: true } : {}),
		},
	};
}

/**
 * Asks the host which model a task would get under the saved policy, or under `policy` while it
 * is unsaved. The host's selector answers. Nothing runs and no capacity is reserved.
 *
 * The answer also depends on account limits and availability the form does not show, so it is asked
 * again whenever it could have changed unseen: on coming back on screen or reconnecting, on a new
 * account report, and when the window regains focus. Nothing is asked while `live` is false.
 */
function Preview({ policy, blocked, models, version, live }: {
	policy?: RoutingPolicy;
	/** The unsaved policy has a problem the host would refuse, so nothing is asked until it is fixed. */
	blocked: boolean;
	models: readonly RoutingModel[];
	version: string;
	live: boolean;
}) {
	const id = useId();
	const [ask, setAsk] = useLocalAtom<Ask>(() => ({
		purpose: "implement",
		role: "",
		complexity: "",
		inputTokens: "",
		outputTokens: "",
		tools: "",
		images: false,
	}));
	const accounts = useSyncExternalStore(host.subscribe, () => host.accounts);
	const [focuses, setFocuses] = useLocalAtom(() => 0);
	useEffect(() => {
		if (!live) return;
		const again = () => setFocuses((count) => count + 1);
		window.addEventListener("focus", again);
		return () => window.removeEventListener("focus", again);
	}, [live]);
	// An answer shows only for the exact task, policy, version and focus it was asked for. Coming back
	// on screen, reconnecting or a new account report starts without one.
	const answers = useMemo(
		() => atom<{ key?: string; decision?: RouteDecision; error?: string }>({}),
		[live, live ? accounts : undefined],
	);
	const [answer, setAnswer] = useAtom(answers);
	const asked = useRef(0);
	const checked = previewTask(ask);
	const task = "task" in checked ? checked.task : undefined;
	const key = JSON.stringify([task ?? null, policy ?? null, version, blocked, live, focuses]);
	useEffect(() => {
		const turn = ++asked.current;
		if (!live || blocked || !task) return;
		const timer = setTimeout(() => {
			host.request<RouteDecision>({ op: "routing-preview", task, ...(policy ? { policy } : {}) }).then(
				(decision) => turn === asked.current && setAnswer({ key, decision }),
				(error: Error) => turn === asked.current && setAnswer({ key, error: error.message }),
			);
		}, 250);
		return () => clearTimeout(timer);
	}, [key, answers]);
	const set = <K extends keyof Ask>(field: K, value: Ask[K]) => setAsk((last) => ({ ...last, [field]: value }));
	const current = answer.key === key ? answer : {};
	const decision = current.decision;
	const waiting = !blocked && !!task && !decision && !current.error;
	const lines = decision && decisionLines(decision);
	const name = (ref: RouteRef) => modelName(ref, models);

	return (
		<Group title="Preview">
			<div className="flex flex-col gap-4 pt-1">
				<div className="grid grid-cols-2 gap-3 @md:grid-cols-3">
					<Labeled id={`${id}-purpose`} label="Work">
						<Select
							id={`${id}-purpose`}
							value={ask.purpose}
							onChange={(event) => set("purpose", event.target.value as RoutePurpose)}
						>
							{Object.entries(PURPOSES).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
						</Select>
					</Labeled>
					{ask.purpose === "implement" && (
						<Labeled id={`${id}-role`} label="Agent role">
							<Select id={`${id}-role`} value={ask.role} onChange={(event) => set("role", event.target.value as Role | "")}>
								<option value="">Not set</option>
								{Object.entries(ROLES).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
							</Select>
						</Labeled>
					)}
					<Labeled id={`${id}-complexity`} label="Complexity">
						<Select
							id={`${id}-complexity`}
							value={ask.complexity}
							onChange={(event) => set("complexity", event.target.value as Complexity | "")}
						>
							<option value="">From the task</option>
							{Object.entries(COMPLEXITY).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
						</Select>
					</Labeled>
					<Labeled id={`${id}-input`} label="Input tokens">
						<Input
							id={`${id}-input`}
							inputMode="numeric"
							placeholder="Unknown"
							className="h-7 text-xs tabular-nums"
							value={ask.inputTokens}
							onChange={(event) => set("inputTokens", event.target.value)}
						/>
					</Labeled>
					<Labeled id={`${id}-output`} label="Output tokens">
						<Input
							id={`${id}-output`}
							inputMode="numeric"
							placeholder="Unknown"
							className="h-7 text-xs tabular-nums"
							value={ask.outputTokens}
							onChange={(event) => set("outputTokens", event.target.value)}
						/>
					</Labeled>
					<Labeled id={`${id}-tools`} label="Tools">
						<Select
							id={`${id}-tools`}
							value={ask.tools}
							onChange={(event) => set("tools", event.target.value as Ask["tools"])}
						>
							<option value="">As the work needs</option>
							<option value="yes">Needs tools</option>
							<option value="no">No tools</option>
						</Select>
					</Labeled>
				</div>
				<label className="flex items-center gap-2 text-xs">
					<input
						type="checkbox"
						className="size-3.5 accent-foreground"
						checked={ask.images}
						onChange={(event) => set("images", event.target.checked)}
					/>
					Includes images
				</label>

				<div
					aria-live="polite"
					aria-busy={live && waiting}
					hidden={!live && waiting}
					className={`flex flex-col gap-1.5 rounded-lg p-3 ${decision && !decision.model ? "bg-destructive/[0.06]" : "bg-muted/50"}`}
				>
					{policy && decision && <p className="text-xs text-muted-foreground">With your unsaved changes</p>}
					{blocked
						? <Status>Fix the change above to preview it.</Status>
						: "problem" in checked
						? <Problem>{checked.problem}</Problem>
						: decision && lines
						? (
							<>
								<p className="text-sm font-medium">{decision.model ? name(decision.model) : "On hold"}</p>
								{(lines.source || decision.task.complexity) && (
									<p className="text-xs text-muted-foreground">
										{[
											lines.source,
											decision.task.complexity && `${COMPLEXITY[decision.task.complexity].toLowerCase()} task`,
										].filter(Boolean).join(" · ")}
									</p>
								)}
								{lines.reason && <p className="text-xs/relaxed">{lines.reason}</p>}
								{decision.excluded.length > 0 && (
									<details className="text-xs">
										<summary className="cursor-pointer rounded-sm select-none">
											Why not the others ({decision.excluded.length})
										</summary>
										<ul className="mt-1.5 flex flex-col gap-1">
											{decision.excluded.map((entry) => (
												<li key={routeKey(entry.model)}>
													<span>{name(entry.model)}</span>
													<span className="text-muted-foreground"> · {entry.reason}</span>
												</li>
											))}
										</ul>
									</details>
								)}
							</>
						)
						: current.error
						? <Problem>{current.error}</Problem>
						: live && <Status>Asking the host…</Status>}
				</div>
			</div>
		</Group>
	);
}
