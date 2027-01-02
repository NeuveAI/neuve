import { atom, useAtom } from "jotai";
import { useEffect, useMemo, useSyncExternalStore } from "react";

import { Button, Segmented } from "@ace/ui";
import type { ModelRef, RoutingUsage, RoutingView } from "@ace/host/protocol";
import { useLocalAtom } from "@ace/ui/local-atom";

import { host } from "./host";
import { Limits } from "./routing-limits";
import { PolicyEditor } from "./routing-policy";
import { type ServerEdit, serverEditApplies, Servers } from "./routing-servers";
import { UsageView } from "./routing-usage";
import { Page, Problem, Status } from "./settings-layout";

type View = "usage" | "limits" | "routing" | "servers";
const VIEWS: { value: View; label: string }[] = [
	{ value: "usage", label: "Usage" },
	{ value: "limits", label: "Limits" },
	{ value: "routing", label: "Routing" },
	{ value: "servers", label: "Servers" },
];

/** The host's account windows, loading only while it is connected and has not reported them yet. */
function LimitsView() {
	const accounts = useSyncExternalStore(host.subscribe, () => host.accounts);
	const open = useSyncExternalStore(host.subscribe, () => host.status === "open");
	return <Limits accounts={accounts} loading={open && accounts === undefined} />;
}

/** The host's routing settings, read again whenever the host says its settings changed. */
function useRouting(active: boolean) {
	const status = useSyncExternalStore(host.subscribe, () => host.status);
	const version = useSyncExternalStore(host.subscribe, () => host.settingsVersion);
	const [state, setState] = useLocalAtom<{ view?: RoutingView; error?: string }>(() => ({}));
	const [again, setAgain] = useLocalAtom(() => 0);
	useEffect(() => {
		if (!active || status !== "open") return;
		let live = true;
		host.request<RoutingView>({ op: "routing" }).then(
			(view) => live && setState({ view }),
			(error: Error) => live && setState((last) => ({ view: last.view, error: error.message })),
		);
		return () => {
			live = false;
		};
	}, [active, status, version, again]);
	return {
		...state,
		setView: (view: RoutingView) => setState({ view }),
		reload: () => setAgain((value) => value + 1),
		offline: status !== "open",
	};
}

/**
 * The usage report, asked again on Refresh and once each time the host reconnects. A request cut off
 * by a lost connection is ignored, and nothing reads as refreshing while none can run.
 */
function useUsage(active: boolean) {
	const status = useSyncExternalStore(host.subscribe, () => host.status);
	const [state, setState] = useLocalAtom<{ usage?: RoutingUsage; error?: string; busy?: boolean }>(() => ({}));
	const [again, setAgain] = useLocalAtom(() => 0);
	useEffect(() => {
		if (!active || status !== "open") return;
		let live = true;
		setState((last) => ({ ...last, busy: true }));
		host.request<RoutingUsage>({ op: "routing-usage" }).then(
			(usage) => live && setState({ usage }),
			(error: Error) => live && setState((last) => ({ usage: last.usage, error: error.message })),
		);
		return () => {
			live = false;
		};
	}, [active, status, again]);
	const offline = status !== "open";
	return { ...state, busy: !!state.busy && active && !offline, offline, reload: () => setAgain((value) => value + 1) };
}

/**
 * Settings' Usage & routing, showing what ran and what it cost, account limits, routing policy and servers.
 * Each new `servers` count switches to the Servers view, leaving any open server form as it was.
 */
export function RoutingSettings({ active, override, servers = 0 }: {
	active: boolean;
	override?: ModelRef;
	servers?: number;
}) {
	const { view, error, setView, reload, offline } = useRouting(active);
	const [shown, setShown] = useAtom(useMemo(() => atom<View>(servers ? "servers" : "usage"), [servers]));
	const report = useUsage(active && shown === "usage");
	// Views stay mounted after their first visit so an unsaved policy or server form survives a switch.
	const [visited, setVisited] = useLocalAtom(() => new Set<View>(["usage"]));
	const [started, setEdit] = useLocalAtom<ServerEdit | undefined>(() => undefined);
	// A managed policy or a vanished server cancels the action, so it can neither return nor block the others.
	const edit = view && started && !serverEditApplies(view, started) ? undefined : started;
	useEffect(() => {
		if (started && !edit) setEdit(undefined);
	}, [started, edit]);
	const show = (next: View) => {
		setShown(next);
		setVisited((seen) => seen.has(next) ? seen : new Set(seen).add(next));
	};
	const connect = () => {
		show("servers");
		setEdit({ kind: "new" });
	};
	return (
		<Page>
			<div className="flex flex-col gap-3">
				{offline && <Status>Waiting for Neuve Helper…</Status>}
				{error && (
					<div className="flex items-center gap-3">
						<Problem>{error}</Problem>
						<Button variant="ghost" size="sm" onClick={reload}>Try again</Button>
					</div>
				)}
				{view?.managed && <Status>An administrator manages routing on this host.</Status>}
				{!!view?.warnings.length && (
					<ul aria-label="Routing warnings" className="flex flex-col gap-1">
						{view.warnings.map((warning) => (
							<li key={warning} className="text-xs/relaxed text-warning-strong">{warning}</li>
						))}
					</ul>
				)}
				<div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-3">
					<Segmented className="@max-md:*:px-1.5" aria-labelledby="routing-views" value={shown} options={VIEWS} onValueChange={show} />
					<span id="routing-views" hidden>Usage and routing views</span>
					<div className={shown === "usage" ? "contents" : "hidden"}>
						<UsageView
							{...report}
							models={view?.models ?? []}
							onConnect={view && !view.managed && !offline && !edit ? connect : undefined}
						/>
					</div>
				</div>
			</div>
			{shown === "limits" && <LimitsView />}
			{view
				? (
					<>
						{visited.has("routing") && (
							<div hidden={shown !== "routing"}>
								<PolicyEditor
									view={view}
									onView={setView}
									disabled={offline}
									override={override}
									live={active && shown === "routing" && !offline}
								/>
							</div>
						)}
						{(servers > 0 || visited.has("servers")) && (
							<div hidden={shown !== "servers"}>
								<Servers
									view={view}
									onView={setView}
									disabled={offline || view.managed}
									edit={edit}
									onEdit={setEdit}
								/>
							</div>
						)}
					</>
				)
				: (shown === "routing" || shown === "servers") && !error && <Status>Loading…</Status>}
		</Page>
	);
}
