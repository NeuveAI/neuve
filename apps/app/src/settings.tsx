import { type ComponentType, type ReactNode, useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react";

import {
	Button,
	CHEVRON,
	ChoiceItem,
	ChoiceMenu,
	DropdownMenuGroup,
	DropdownMenuLabel,
	Main,
	Segmented,
	Switch,
	type Theme,
	useTheme,
} from "@ace/ui";
import {
	IconArrowDownToLine,
	IconBolt,
	IconChevronDown,
	IconGlobe,
	IconKey,
	IconPointerArrow,
	IconReview,
	IconRows,
	type IconProps,
	IconServer,
	IconSettings,
	IconWrench,
	IconX,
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
import { HostStatus, useDiagnostics } from "./host-settings";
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
import { has, openSettings, type Section } from "./settings-address";
import { UpdateSettings } from "./updates";

const all: { label?: string; sections: { id: Section; label: string; icon: ComponentType<IconProps> }[] }[] = [
	{
		sections: [
			{ id: "general", label: "General", icon: IconSettings },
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
		sections: [
			{ id: "host", label: desktop ? "Neuve Helper" : "Host", icon: IconServer },
			{ id: "computer", label: "Computer use", icon: IconPointerArrow },
			{ id: "updates", label: "Updates", icon: IconArrowDownToLine },
		],
	},
];

const groups = all
	.map((group) => ({ ...group, sections: group.sections.filter(({ id }) => has(id)) }))
	.filter(({ sections }) => sections.length);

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
	const name = !settings
		? "Loading…"
		: chosen
		? `${serverName(chosen.provider) || !available.has(value) ? routeLabel(chosen) : chosen.modelId}${available.has(value) ? "" : " (unavailable)"}`
		: "Automatic";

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
			<ChoiceMenu
				align="end"
				className="inline-60 max-inline-(--available-width)"
				value={value}
				onChoose={(next) => void save(next)}
				trigger={
					<Button
						variant="outline"
						className="max-w-full"
						aria-label={`Default model: ${name}`}
						disabled={!settings || disabled || action.busy || !!settings.modelOverride}
					>
						<span className="truncate">{name}</span>
						<IconChevronDown aria-hidden className={CHEVRON} />
					</Button>
				}
			>
				<ChoiceItem value="">Automatic</ChoiceItem>
				{value && !available.has(value) && <ChoiceItem value={value} disabled>{name}</ChoiceItem>}
				{servers.length > 0 && (
					<DropdownMenuGroup>
						<DropdownMenuLabel className="font-normal">Connected servers</DropdownMenuLabel>
						{servers.map((model) => (
							<ChoiceItem key={`${model.provider}/${model.modelId}`} value={`${model.provider}/${model.modelId}`}>
								{routeLabel(model)}
							</ChoiceItem>
						))}
					</DropdownMenuGroup>
				)}
				{settings?.providers.map((provider) => {
					const models = settings.models.filter((model) => model.provider === provider.id);
					const missing = provider.source === "missing";
					return (
						<DropdownMenuGroup key={provider.id}>
							<DropdownMenuLabel className="font-normal">
								{provider.name}{models.length ? "" : ` (${missing ? "no key" : "unavailable"})`}
							</DropdownMenuLabel>
							{models.map(({ modelId }) => (
								<ChoiceItem key={modelId} value={`${provider.id}/${modelId}`}>{modelId}</ChoiceItem>
							))}
							{!models.length && (
								<ChoiceItem value={provider.id} disabled>
									{missing ? "Add a key" : "Check its key"} in Providers to use {provider.name} models
								</ChoiceItem>
							)}
						</DropdownMenuGroup>
					);
				})}
			</ChoiceMenu>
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

/**
 * Settings, over the whole window but the navigation. Closed, it stays mounted but out of sight while `open` is
 * false, so what was typed in it waits for the person to come back; `onClose` drops it. `notice` stands over the page.
 */
export function Settings({ section, open = true, notice, onClose }: { section: Section; open?: boolean; notice?: ReactNode; onClose: () => void }) {
	const status = useSyncExternalStore(host.subscribe, () => host.status);
	// Sections stay mounted after their first visit so in-flight key, helper, and update actions
	// keep their busy state and results; hidden sections stop their own polling.
	const [visited] = useLocalAtom(() => new Set<Section>());
	visited.add(section);
	const at = (value: Section) => open && section === value;
	const version = useSyncExternalStore(host.subscribe, () => host.settingsVersion);
	const [retry, setRetry] = useLocalAtom(() => 0);
	/** Only Refresh reads again a key whose last read waited on a Keychain prompt. */
	const refreshing = useRef(false);
	const [again, setAgain] = useLocalAtom<"busy" | "done" | undefined>(() => undefined);
	const [result, setResult] = useLocalAtom<{ settings?: HostSettings; error?: string }>(() => ({}));
	const { theme, set: setTheme } = useTheme();
	const { folder, error: folderError } = useFolder();
	const offline = status !== "open";
	const team = useDiagnostics(at("team"));
	const page = useRef<HTMLElement>(null);
	const current = useRef<HTMLButtonElement>(null);
	const content = useRef<HTMLDivElement>(null);

	// Leaving gives the keyboard back to what had it before. Both wait a frame, since a menu or the command palette
	// first gives it back to where it was opened from.
	useEffect(() => {
		const element = page.current;
		if (!open || !element) return;
		let before: Element | null = null;
		const frame = requestAnimationFrame(() => (before = document.activeElement));
		return () => {
			cancelAnimationFrame(frame);
			const { activeElement } = document;
			if (before instanceof HTMLElement && (activeElement === document.body || element.contains(activeElement))) before.focus();
		};
	}, [open]);
	useLayoutEffect(() => {
		if (content.current) content.current.scrollTop = 0;
	}, [section]);
	// The keyboard goes to the name of the section asked for, and a narrow window's row of names scrolls to it.
	useEffect(() => {
		if (!open) return;
		const frame = requestAnimationFrame(() => {
			current.current?.focus();
			current.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
		});
		return () => cancelAnimationFrame(frame);
	}, [open, section]);

	const [servers, setServers] = useLocalAtom(() => 0);
	function showServers() {
		setServers((count) => count + 1);
		openSettings("routing");
	}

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
	const shown = at("general") || at("providers") || at("plugins");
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
			className={section === "providers" ? "-mr-2" : undefined}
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
		<Main ref={page} aria-label="Settings" hidden={!open} className="layout:cover bg-background">
			{notice}
			<div className="flex min-h-0 flex-1 flex-col md:flex-row">
				<div className="flex flex-none flex-col gap-2 border-b border-border px-4 pt-3 pb-2 sm:px-3 sm:pt-10 sm:pb-2.5 md:w-52 md:gap-3.5 md:overflow-y-auto md:overscroll-contain md:border-r md:border-b-0 md:pt-9 md:pr-2 md:pb-4 md:pl-4">
					<h1 className="px-2 text-lg font-semibold">Settings</h1>
					<nav aria-label="Settings sections" className="scrollbar-none flex gap-1 overflow-x-auto overscroll-contain sm:gap-0 md:flex-col md:gap-4 md:overflow-visible">
						{groups.map((group) => (
							<div key={group.label || "app"} className="contents md:flex md:flex-col">
								{group.label && <h3 className="hidden px-2 pb-1.25 text-xs/4.5 font-semibold text-(--nv-ink-2) md:block">{group.label}</h3>}
								<ul className="contents md:flex md:flex-col md:gap-px">
									{group.sections.map(({ id, label, icon: Icon }) => (
										<li key={id} className="shrink-0">
											<button
												type="button"
												ref={section === id ? current : undefined}
												aria-current={section === id ? "page" : undefined}
												// WebKit leaves the keyboard where it was when a button is pressed.
												onClick={(event) => {
													event.currentTarget.focus();
													openSettings(id);
												}}
												className="flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-sm whitespace-nowrap -outline-offset-2 transition-colors duration-100 hover:bg-sidebar-hover aria-[current=page]:bg-sidebar-press touch:h-touch motion-reduce:transition-none"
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
				<div ref={content} className="@container [--focus-offset:-1px] min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain px-4 pt-5 pb-8 md:px-8 md:pt-9 md:pb-12">
					<div className="mx-auto flex max-w-170 flex-col gap-7">
						<header className="flex min-h-7 items-center">
							<h2 className="grow text-lg font-semibold">{labels[section]}</h2>
							{section === "plugins" && refresh("Refresh")}
							{section === "team" && (
								<Button variant="ghost" size="sm" disabled={!team.open} onClick={() => team.refresh(true)}>Refresh</Button>
							)}
							<Button variant="ghost" size="icon" aria-label="Close" title="Close" className="-mr-1.5 size-6.5 text-(--nv-ink-2)" onClick={onClose}>
								<IconX aria-hidden />
							</Button>
						</header>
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
												<FolderRow
													label="Lanes folder"
													description="Where new channels keep their work lanes"
													placeholder="Default"
													saved={result.settings?.lanesFolder}
													disabled={offline}
													onSave={async (value) => {
														await host.request({ op: "preferences", lanesFolder: value });
													}}
												/>
												<TextRow
													label="Branch prefix"
													description="What new channels’ branch names start with"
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
												active={at("general")}
												offline={offline}
											/>
											<Group title="Models">
												<DefaultModel settings={result.settings} disabled={offline} onRouting={() => openSettings("routing")} />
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
									<ReviewOptions settings={result.settings} active={at("neuve")} offline={offline} />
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
									active={at("routing")}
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
								<TeamSettings checks={team} />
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
								<HostStatus active={at("host")} />
							</div>
						)}
						{desktop && visited.has("computer") && (
							<div hidden={section !== "computer"}>
								<NativeStatus native={desktop.native} active={at("computer")} />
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
		</Main>
	);
}
