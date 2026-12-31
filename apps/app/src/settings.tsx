import { type ComponentType, useEffect, useRef, useSyncExternalStore } from "react";

import {
	Button,
	Dialog,
	DialogContent,
	DialogTitle,
	Segmented,
	Select,
	Switch,
	type Theme,
	useTheme,
} from "@ace/ui";
import {
	IconArrowDownToLine,
	IconBolt,
	IconGlobe,
	IconKey,
	IconPointer,
	IconReview,
	IconRows,
	type IconProps,
	IconServer,
	IconSettings,
	IconWrench,
} from "@ace/ui/icons";
import type { ProviderSettings, Settings as HostSettings } from "@ace/host/protocol";
import { useLocalAtom } from "@ace/ui/local-atom";

import { HostAccounts } from "./accounts";
import { useCompute } from "./compute";
import { desktop } from "./desktop";
import { TeamSettings } from "./directory-settings";
import { useFolder } from "./folder";
import { FolderRow } from "./folder-chooser";
import { host } from "./host";
import { hosted } from "./hosted";
import { HostStatus } from "./host-settings";
import { NativeStatus } from "./native-settings";
import { Plugin } from "./plugin-settings";
import { ReviewOptions } from "./review-settings";
import { routeLabel, serverName } from "./route-label";
import { RoutingSettings } from "./routing-settings";
import { StorageSettings } from "./sandbox-settings";
import {
	Group,
	KeyRow,
	Link,
	Page,
	Problem,
	Row,
	Status,
	TextRow,
} from "./settings-layout";
import { UpdateSettings } from "./updates";

export type Section =
	| "general"
	| "neuve"
	| "providers"
	| "routing"
	| "plugins"
	| "team"
	| "beta"
	| "host"
	| "computer"
	| "updates";

type Info = { id: Section; label: string; icon: ComponentType<IconProps>; desktop?: boolean };

const only = (sections: Info[]) => sections.filter((section) => !section.desktop || desktop);

const general: Info = { id: "general", label: "General", icon: IconSettings };

// Everything but this browser's own appearance is set by whoever runs a hosted service.
const groups: { label?: string; sections: Info[] }[] = hosted ? [{ sections: [general] }] : [
	{
		sections: [
			general,
			{ id: "neuve", label: "Neuve", icon: IconReview },
			{ id: "providers", label: "Providers", icon: IconKey },
			{ id: "routing", label: "Usage & routing", icon: IconRows },
			{ id: "plugins", label: "Plugins", icon: IconWrench },
			{ id: "team", label: "Team", icon: IconGlobe },
			{ id: "beta", label: "Beta", icon: IconBolt },
		],
	},
	{
		label: desktop ? "This Mac" : "This host",
		sections: only([
			{ id: "host", label: desktop ? "Neuve Helper" : "Host", icon: IconServer },
			{ id: "computer", label: "Computer use", icon: IconPointer, desktop: true },
			{ id: "updates", label: "Updates", icon: IconArrowDownToLine, desktop: true },
		]),
	},
];

const labels = Object.fromEntries(
	groups.flatMap((group) => group.sections).map(({ id, label }) => [id, label]),
) as Record<Section, string>;

const themes: { value: Theme; label: string }[] = [
	{ value: "system", label: "System" },
	{ value: "light", label: "Light" },
	{ value: "dark", label: "Dark" },
];

function Provider({ provider, disabled }: { provider: ProviderSettings; disabled: boolean }) {
	return (
		<KeyRow
			id={`key-${provider.id}`}
			label={provider.name}
			subject={`${provider.name} key`}
			status={provider}
			disabled={disabled}
			onSave={(value) => host.request({ op: "key-set", provider: provider.id, value })}
			onCheck={() => host.request({ op: "key-check", provider: provider.id })}
			onRemove={() => host.request({ op: "key-remove", provider: provider.id })}
		/>
	);
}

function DefaultModel({ settings, disabled, onRouting }: {
	settings?: HostSettings;
	disabled: boolean;
	onRouting: () => void;
}) {
	const [action, setAction] = useLocalAtom<{ busy?: boolean; error?: string }>(() => ({}));
	// Routing's own default or Automatic models decide new chats, so the saved pick here has no effect.
	if (settings?.routingDefault && !settings.modelOverride) {
		return (
			<Row id="default-model-label" label="Default model" description="Set in Usage & routing">
				<Button variant="outline" onClick={onRouting}>Open Usage & routing</Button>
			</Row>
		);
	}
	const chosen = settings?.modelOverride || settings?.model;
	const value = chosen ? `${chosen.provider}/${chosen.modelId}` : "";
	const available = new Set(settings?.models.map((model) => `${model.provider}/${model.modelId}`));
	const servers = settings?.models.filter((model) => serverName(model.provider)) ?? [];

	async function save(value: string) {
		const split = value.indexOf("/");
		const model = value
			? { provider: value.slice(0, split), modelId: value.slice(split + 1) }
			: null;
		setAction({ busy: true });
		try {
			await host.request({ op: "preferences", model });
			setAction({});
		} catch (error) {
			setAction({ error: (error as Error).message });
		}
	}

	return (
		<Row
			id="default-model-label"
			label="Default model"
			description={settings?.modelOverride ? "Set by ACE_MODEL" : "For new chats"}
			busy={action.busy && "Saving…"}
			footer={
				<>
					{settings?.waiting && <Status>{settings.waiting}…</Status>}
					{action.error && <Problem>{action.error}</Problem>}
				</>
			}
		>
			<Select
				aria-labelledby="default-model-label"
				className="w-64"
				value={value}
				disabled={!settings || disabled || action.busy || !!settings.modelOverride}
				onChange={(event) => void save(event.target.value)}
			>
				<option value="">{settings ? "Automatic" : "Loading…"}</option>
				{value && !available.has(value) && chosen && (
					<option value={value} disabled>{routeLabel(chosen)} (unavailable)</option>
				)}
				{servers.length > 0 && (
					<optgroup label="Connected servers">
						{servers.map((model) => (
							<option key={`${model.provider}/${model.modelId}`} value={`${model.provider}/${model.modelId}`}>
								{routeLabel(model)}
							</option>
						))}
					</optgroup>
				)}
				{settings?.providers.map((provider) => {
					const models = settings.models.filter((model) => model.provider === provider.id);
					if (models.length) {
						return (
							<optgroup key={provider.id} label={provider.name}>
								{models.map(({ modelId }) => (
									<option key={modelId} value={`${provider.id}/${modelId}`}>{modelId}</option>
								))}
							</optgroup>
						);
					}
					const missing = provider.source === "missing";
					return (
						<optgroup
							key={provider.id}
							label={`${provider.name} (${missing ? "no key" : "unavailable"})`}
						>
							<option disabled>
								{missing ? "Add a key" : "Check its key"} in Providers to use {provider.name} models
							</option>
						</optgroup>
					);
				})}
			</Select>
		</Row>
	);
}

function CloudCompute({ disabled }: { disabled: boolean }) {
	const { compute, error } = useCompute();
	const [action, setAction] = useLocalAtom<{ busy?: boolean; error?: string }>(() => ({}));
	const [note, setNote] = useLocalAtom<string | undefined>(() => undefined);

	async function save(enabled: boolean, url: string | null) {
		await host.request({ op: "preferences", compute: { enabled, url: url || null } });
	}

	async function link(url: string) {
		setNote(undefined);
		await save(!!compute?.enabled, url);
		setNote(
			url
				? `Saved. ${new URL(url).host} answered as a compute service for this tailnet.`
				: "Cleared.",
		);
	}

	async function toggle(enabled: boolean) {
		setAction({ busy: true });
		try {
			await save(enabled, compute!.url);
			setAction({});
		} catch (error) {
			setAction({ error: (error as Error).message });
		}
	}

	return (
		<Group title="Cloud compute">
			<Row
				id="cloud-compute-label"
				label="Run in cloud"
				description="Offer cloud containers when starting a channel in a GitHub project"
				busy={action.busy && "Saving…"}
				footer={(error || action.error) && <Problem>{error || action.error}</Problem>}
			>
				<Switch
					aria-labelledby="cloud-compute-label"
					checked={!!compute?.enabled}
					disabled={!compute || disabled}
					readOnly={action.busy}
					onCheckedChange={(enabled) => void toggle(enabled)}
				/>
			</Row>
			<TextRow
				label="Service URL"
				type="url"
				placeholder="https://ace-compute.example.workers.dev"
				saved={compute && (compute.url || "")}
				disabled={disabled}
				footer={note && <Status>{note}</Status>}
				onSave={link}
			/>
		</Group>
	);
}

export function Settings(
	{ onClose, initialSection }: { onClose: () => void; initialSection?: Section },
) {
	const status = useSyncExternalStore(host.subscribe, () => host.status);
	const [section, setSection] = useLocalAtom<Section>(
		// Updates exist only in the desktop app; browsers keep their usual first section.
		() => hosted ? "general" : (initialSection !== "updates" || desktop ? initialSection : undefined)
			|| (status === "open" ? "general" : "host"),
	);
	// Sections stay mounted after their first visit so in-flight key, helper, and update actions
	// keep their busy state and results; hidden sections stop their own polling.
	const [visited, setVisited] = useLocalAtom(() => new Set([section]));
	const version = useSyncExternalStore(host.subscribe, () => host.settingsVersion);
	const [retry, setRetry] = useLocalAtom(() => 0);
	/** Only Refresh reads again a key whose last read waited on a Keychain prompt. */
	const refreshing = useRef(false);
	const [again, setAgain] = useLocalAtom<"busy" | "done" | undefined>(() => undefined);
	const [result, setResult] = useLocalAtom<{ settings?: HostSettings; error?: string }>(() => ({}));
	const { theme, set: setTheme } = useTheme();
	const { folder, error: folderError } = useFolder();
	const offline = status !== "open";
	const current = useRef<HTMLButtonElement>(null);

	function show(next: Section) {
		setSection(next);
		setVisited((seen) => seen.has(next) ? seen : new Set(seen).add(next));
	}

	const [led, setLed] = useLocalAtom(() => 0);
	/** Shows a section asked for anywhere but in the list, and gives the keyboard to its name there, which brings the list into view. */
	function lead(next: Section) {
		show(next);
		setLed((count) => count + 1);
	}
	// A frame later, since the command palette gives focus back to the section it was opened over as it closes.
	useEffect(() => {
		if (!led) return;
		const frame = requestAnimationFrame(() => current.current?.focus());
		return () => cancelAnimationFrame(frame);
	}, [led]);

	const [servers, setServers] = useLocalAtom(() => 0);
	function showServers() {
		setServers((count) => count + 1);
		lead("routing");
	}

	useEffect(() => {
		if (!desktop) return;
		const updates = () => lead("updates");
		const helper = () => lead("host");
		window.addEventListener("ace:updates", updates);
		window.addEventListener("ace:helper", helper);
		return () => {
			window.removeEventListener("ace:updates", updates);
			window.removeEventListener("ace:helper", helper);
		};
	}, []);

	useEffect(() => {
		if (hosted) return;
		const team = () => lead("team");
		window.addEventListener("ace:team", team);
		return () => window.removeEventListener("ace:team", team);
	}, []);

	// Reading provider settings touches Keychain, so only pages that show them, or Neuve, which needs to
	// know whether this is the host's owner, request them.
	const needed = !hosted
		&& (visited.has("general") || visited.has("neuve") || visited.has("providers") || visited.has("plugins"));
	useEffect(() => {
		if (status !== "open" || !needed) return;
		let active = true;
		const fresh = refreshing.current;
		refreshing.current = false;
		host.request<HostSettings>({ op: "settings", ...(fresh ? { fresh } : {}) }).then(
			(settings) => {
				if (!active) return;
				setResult({ settings });
				if (fresh) setAgain("done");
			},
			(error: Error) => {
				if (!active) return;
				// Keep the last snapshot so mounted provider rows keep their drafts and busy state.
				setResult((last) => ({ settings: last.settings, error: error.message }));
				if (fresh) setAgain(undefined);
			},
		);
		return () => {
			active = false;
		};
	}, [status, version, retry, needed]);

	// A Keychain read waiting on a prompt lands in the background; show its result without a refresh.
	const waiting = !!result.settings?.waiting
		|| !!result.settings?.providers.some((provider) => provider.waiting)
		|| !!result.settings?.plugins.some((plugin) => plugin.credentials.some((key) => key.waiting));
	const shown = section === "general" || section === "providers" || section === "plugins";
	useEffect(() => {
		if (!shown || !waiting) return;
		const timer = setTimeout(() => setRetry((value) => value + 1), 3000);
		return () => clearTimeout(timer);
	}, [shown, waiting, result]);

	const reading = !result.settings && !result.error && !offline;
	const refresh = (label: string) => (
		<Button
			variant="ghost"
			size="sm"
			disabled={offline || again === "busy"}
			onClick={() => {
				refreshing.current = true;
				setAgain("busy");
				setRetry((value) => value + 1);
			}}
		>
			{again === "busy" ? "Refreshing…" : label}
		</Button>
	);
	const problems = (
		<>
			{offline && <Status>Waiting for Neuve Helper…</Status>}
			{reading && <Status>Loading…</Status>}
			{result.error && <Problem>{result.error}</Problem>}
			{result.settings?.error && <Problem>{result.settings.error}</Problem>}
		</>
	);

	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
		>
			<DialogContent
				initialFocus={() => current.current}
				className="grid h-[min(40rem,var(--dialog-max))] w-[min(56rem,calc(100vw-2rem))] max-w-none grid-rows-1 gap-0 overflow-hidden bg-background p-0 sm:max-w-none sm:grid-cols-[13rem_minmax(0,1fr)] sm:not-touch:*:[button]:top-4.5 sm:not-touch:*:[button]:right-4.5"
			>
				{/* Stacked, the list and the section scroll as one under the title; side by side, each scrolls on its own. */}
				<div className="isolate min-w-0 scroll-pt-14 overflow-y-auto overscroll-contain sm:contents">
					<div className="contents sm:flex sm:flex-col sm:gap-3 sm:overflow-y-auto sm:overscroll-contain sm:border-r sm:border-border sm:p-2 sm:pt-3">
						<DialogTitle className="sticky top-0 z-10 bg-background px-4 pt-4 pb-3 sm:static sm:px-2 sm:pt-1 sm:pb-0">Settings</DialogTitle>
						<nav
							aria-label="Settings sections"
							// From the last control Tab comes round to the list, which may have scrolled away.
							onFocus={({ target }) => { if (target.matches(":focus-visible")) target.scrollIntoView({ block: "nearest" }); }}
							className="flex flex-wrap gap-0.5 border-b border-border px-2 pb-2 sm:flex-col sm:flex-nowrap sm:gap-4 sm:border-b-0 sm:p-0"
						>
							{groups.map((group) => (
								<div
									key={group.label || "app"}
									className="contents sm:flex sm:shrink-0 sm:flex-col sm:gap-0.5"
								>
									{group.label && (
										<h3 className="hidden px-2 pb-1 text-xs font-semibold text-(--nv-ink-2) sm:block">
											{group.label}
										</h3>
									)}
									<ul className="contents sm:flex sm:flex-col sm:gap-0.5">
										{group.sections.map(({ id, label, icon: Icon }) => (
											<li key={id} className="shrink-0">
												<button
													type="button"
													ref={section === id ? current : undefined}
													aria-current={section === id ? "page" : undefined}
													// WebKit leaves focus where it was when a button is pressed, so the
													// focus ring would stay on the section the dialog opened with.
													onClick={(event) => {
														event.currentTarget.focus();
														show(id);
													}}
													className="flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-ui font-medium text-(--nv-ink-2) transition-colors duration-100 hover:bg-muted hover:text-foreground aria-[current=page]:bg-(--nv-raised-2) aria-[current=page]:text-foreground touch:h-touch motion-reduce:transition-none"
												>
													<Icon className="size-3.5 shrink-0" aria-hidden />
													{label}
												</button>
											</li>
										))}
									</ul>
								</div>
							))}
						</nav>
					</div>
					<div className="min-w-0 sm:grid sm:min-h-0 sm:grid-rows-[auto_minmax(0,1fr)]">
						<header className="flex items-center justify-between gap-2 py-4 pr-6 pl-6 sm:pr-12 sm:touch:pr-13">
							<h2 className="text-xl font-semibold">{labels[section]}</h2>
							{section === "plugins" && <div className="-my-2 flex">{refresh("Refresh")}</div>}
						</header>
						<div className="@container -mt-1 px-6 pt-1 pb-6 sm:min-h-0 sm:overflow-y-auto sm:overscroll-contain">
							{visited.has("general") && (
								<div hidden={section !== "general"}>
									<Page>
										<Group title="Appearance">
											<Row id="theme-label" label="Theme">
												<Segmented
													aria-labelledby="theme-label"
													value={theme}
													options={themes}
													onValueChange={setTheme}
												/>
											</Row>
										</Group>
										{!hosted && (
											<>
												<Group title="Projects">
													<FolderRow
														label="Projects folder"
														description="Where Clone from URL puts repositories"
														placeholder="~/code"
														saved={folder}
														disabled={offline}
														footer={folderError && <Problem>{folderError}</Problem>}
														onSave={async (value) => {
															await host.request({ op: "preferences", folder: value });
														}}
													/>
													<TextRow
														label="Branch prefix"
														description="What new channels' branch names start with"
														placeholder="neuve"
														saved={result.settings?.branchPrefix}
														disabled={offline}
														onSave={async (value) => {
															await host.request({ op: "preferences", branchPrefix: value });
														}}
													/>
												</Group>
												<StorageSettings
													settings={result.settings}
													active={section === "general"}
													offline={offline}
												/>
												<Group title="Models">
													<DefaultModel settings={result.settings} disabled={offline} onRouting={() => lead("routing")} />
												</Group>
											</>
										)}
										<Group title="About">
											<Row
												label="Neuve"
												description={
													<>
														Built on <Link href="https://github.com/githubnext/ace">Ace</Link>, © 2026
														Ace contributors, under the MIT License.
													</>
												}
											/>
										</Group>
										{!hosted && problems}
										{result.error && <div>{refresh("Try again")}</div>}
									</Page>
								</div>
							)}
							{!hosted && visited.has("neuve") && (
								<div hidden={section !== "neuve"}>
									<Page>
										<ReviewOptions settings={result.settings} active={section === "neuve"} offline={offline} />
										{problems}
										{result.error && <div>{refresh("Try again")}</div>}
									</Page>
								</div>
							)}
							{visited.has("providers") && (
								<div hidden={section !== "providers"}>
									<Page>
										<HostAccounts host={host} />
										{/* Keychain unlocks and environment changes happen outside Ace. */}
										<Group title="API keys" action={refresh("Refresh")}>
											{result.settings?.providers.map((provider) => (
												<Provider key={provider.id} provider={provider} disabled={offline} />
											))}
										</Group>
										{again === "done" && <Status>Read the keys again.</Status>}
										<Group title="Model servers">
											<Row label="OpenAI-compatible server" description="Local or remote, connected by its URL">
												<Button variant="outline" onClick={showServers}>Open Servers</Button>
											</Row>
										</Group>
										{problems}
									</Page>
								</div>
							)}
							{visited.has("routing") && (
								<div hidden={section !== "routing"}>
									<RoutingSettings
										active={section === "routing"}
										override={result.settings?.modelOverride}
										servers={servers}
									/>
								</div>
							)}
							{visited.has("plugins") && (
								<div hidden={section !== "plugins"}>
									<Page>
										<Group>
											{result.settings?.plugins.map((plugin) => (
												<Plugin
													key={plugin.name}
													plugin={plugin}
													disabled={offline}
													request={(request) => host.request(request)}
												/>
											))}
										</Group>
										{problems}
									</Page>
								</div>
							)}
							{visited.has("team") && (
								<div hidden={section !== "team"}>
									<TeamSettings active={section === "team"} />
								</div>
							)}
							{visited.has("beta") && (
								<div hidden={section !== "beta"}>
									<Page>
										<CloudCompute disabled={offline} />
									</Page>
								</div>
							)}
							{visited.has("host") && (
								<div hidden={section !== "host"}>
									<HostStatus active={section === "host"} />
								</div>
							)}
							{desktop && visited.has("computer") && (
								<div hidden={section !== "computer"}>
									<NativeStatus native={desktop.native} active={section === "computer"} />
								</div>
							)}
							{desktop && visited.has("updates") && (
								<div hidden={section !== "updates"}>
									<UpdateSettings />
								</div>
							)}
						</div>
					</div>
				</div>
			</DialogContent>
		</Dialog>
	);
}
