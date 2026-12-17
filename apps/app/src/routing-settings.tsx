import { useEffect, useState, useSyncExternalStore } from "react";

import { Button } from "@ace/ui";
import type { ModelRef, RoutingView } from "@ace/host/protocol";

import { host } from "./host";
import { LimitsView } from "./routing-limits";
import { PolicyEditor } from "./routing-policy";
import { Servers } from "./routing-servers";
import { UsageView } from "./routing-usage";
import { Page, Problem, Segmented, Status } from "./settings-layout";

type View = "usage" | "limits" | "routing" | "servers";
const VIEWS: { value: View; label: string }[] = [
	{ value: "usage", label: "Usage" },
	{ value: "limits", label: "Limits" },
	{ value: "routing", label: "Routing" },
	{ value: "servers", label: "Servers" },
];

/** The host's routing settings, read again whenever the host says its settings changed. */
function useRouting(active: boolean) {
	const status = useSyncExternalStore(host.subscribe, () => host.status);
	const version = useSyncExternalStore(host.subscribe, () => host.settingsVersion);
	const [state, setState] = useState<{ view?: RoutingView; error?: string }>({});
	const [again, setAgain] = useState(0);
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

/** Settings' Usage & routing, showing what ran and what it cost, account limits, routing policy and servers. */
export function RoutingSettings({ active, override }: { active: boolean; override?: ModelRef }) {
	const { view, error, setView, reload, offline } = useRouting(active);
	const [shown, setShown] = useState<View>("usage");
	// Views stay mounted after their first visit so an unsaved policy or server form survives a switch.
	const [visited, setVisited] = useState(() => new Set<View>(["usage"]));
	const [adding, setAdding] = useState(false);
	const show = (next: View) => {
		setShown(next);
		setVisited((seen) => seen.has(next) ? seen : new Set(seen).add(next));
	};
	const connect = () => {
		show("servers");
		setAdding(true);
	};
	return (
		<Page>
			<div className="flex flex-col gap-3">
				<Segmented aria-labelledby="routing-views" value={shown} options={VIEWS} onChange={show} />
				<span id="routing-views" hidden>Usage and routing views</span>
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
			</div>
			<div hidden={shown !== "usage"}>
				<UsageView
					active={active && shown === "usage"}
					models={view?.models ?? []}
					onConnect={view && !view.managed && !offline ? connect : undefined}
				/>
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
						{visited.has("servers") && (
							<div hidden={shown !== "servers"}>
								<Servers
									view={view}
									onView={setView}
									disabled={offline || view.managed}
									adding={adding}
									onAdding={setAdding}
								/>
							</div>
						)}
					</>
				)
				: (shown === "routing" || shown === "servers") && !error && <Status>Loading…</Status>}
		</Page>
	);
}
