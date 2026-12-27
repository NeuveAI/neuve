import { type Panel, type RequestedChange, type RequestedOp, stateOps } from "@ace/channel/panel-change";
import { CanvasBar, type CanvasChangeView, CanvasPointer, toast } from "@ace/ui";
import { useLocalAtom } from "@ace/ui/local-atom";
import { recordTime } from "@ace/ui/time";
import { atom, type PrimitiveAtom, useAtom, useSetAtom } from "jotai";
import { useAtomValueRawSync } from "jotai/react";
import {
	type ComponentType,
	createElement,
	Fragment,
	memo,
	type RefObject,
	useCallback,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
} from "react";
import { createRoot } from "react-dom/client";

import { useAgentAvatar } from "../agent-avatar";
import { agentAuthors } from "../build-card";
import { useDetail } from "../details";
import { host } from "../host";
import { peopleFact, useHostFact } from "../host-facts";
import { githubPicture } from "../hosted";
import {
	askChange,
	backStep,
	difference,
	isRecord,
	redoStep,
	type Step,
	takenBack,
	undoStep,
	usePanel,
	usePointers,
	WINDOW,
	withChanges,
} from "../panel-state";
import { panelAuthor } from "../panel-card";
import { Note } from "./note";

/** How often a resting pointer says it is still there. */
const RESTING = 3000;

/** What a canvas's module is given each time it draws. */
type Drawn = {
	state: Record<string, unknown>;
	change: (text: string, ops: RequestedOp[]) => void;
	preview: (ops: RequestedOp[]) => void;
};
type Props = { channel: string; id: string; user: string };

/** What a canvas's module builds with: React without its state hooks, and atoms for what only one person sees. */
const TOOLS = {
	React: { createElement, Fragment, memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef },
	atom,
	useAtom,
};

async function load(source: string): Promise<ComponentType<Drawn>> {
	const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
	try {
		return (await import(/* @vite-ignore */ url)).default(TOOLS);
	} finally {
		URL.revokeObjectURL(url);
	}
}

/** Shows the change here at once and asks the channel to keep it; a refusal takes it away again. */
function ask({ channel, id: panel, user }: Props, asked: RequestedChange & { text: string }) {
	const change = crypto.randomUUID();
	const { drop } = askChange(panel, { id: change, by: user, at: Date.now(), ...asked });
	const refused = (description: string) => {
		drop();
		toast.error("Could not make the change", { description });
	};
	host.channel<{ recorded: boolean }>(channel, {
		op: "panel-change",
		author: user,
		panel,
		change,
		...asked,
	}).then(
		({ recorded }) => recorded || refused("Someone changed it first."),
		(error: Error) => refused(error.message),
	);
}

/** The canvas's own component, drawn with what the channel holds and what this window is trying. */
function Live({ component: Component, tried, ...props }: Props & { component: ComponentType<Drawn>; tried: PrimitiveAtom<RequestedOp[]> }) {
	const panel = usePanel(props.channel, props.id)!;
	const ops = useAtomValueRawSync(tried);
	const setTried = useSetAtom(tried);
	const { state } = ops.length ? withChanges(panel, [{ id: "", by: "", at: 0, text: "", ops }]) : panel;
	return (
		<Component
			state={state}
			preview={(ops) => setTried(stateOps(ops))}
			change={(text, ops) => {
				setTried([]);
				const same = ({ path, now }: RequestedOp) =>
					!difference(path.reduce<RequestedOp["now"]>((value, key) => isRecord(value) ? value[key] : undefined, panel.state), now).length;
				if (ops.every(same)) return;
				ask(props, { text, ops: stateOps(ops) });
			}}
		/>
	);
}

/** Draws a canvas's source in a React root of its own, so an error in it ends there until its values next change. */
function Drawing({ source, state, ...props }: Props & Pick<Panel, "source" | "state">) {
	const box = useRef<HTMLDivElement>(null);
	const [error, setError] = useLocalAtom<string | undefined>(() => undefined);
	const stopped = error !== undefined;
	const { channel, id, user } = props;
	useEffect(() => setError(undefined), [state, setError]);
	useEffect(() => {
		if (stopped) return;
		const fail = (cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause));
		const root = createRoot(box.current!, { onUncaughtError: fail });
		let open = true;
		load(source).then(
			(component) => open && root.render(<Live component={component} tried={atom<RequestedOp[]>([])} channel={channel} id={id} user={user} />),
			fail,
		);
		return () => {
			open = false;
			// React refuses to take one root down while it is drawing another.
			queueMicrotask(() => root.unmount());
		};
	}, [source, channel, id, user, stopped, setError]);
	return (
		<>
			<div ref={box} className={stopped ? "hidden" : "min-h-full p-4"} />
			{stopped && <Note><span role="alert" className="text-foreground">This canvas stopped: {error}</span></Note>}
		</>
	);
}

/** Tells the other windows which named part of the canvas this window's pointer is on. */
function usePointing(body: RefObject<HTMLDivElement | null>, { channel, id, user }: Props) {
	useEffect(() => {
		const element = body.current!;
		let part: string | undefined;
		let resting: ReturnType<typeof setInterval> | undefined;
		const send = () =>
			void host.channel(channel, { op: "panel-pointer", author: user, window: WINDOW, panel: id, ...(part === undefined ? {} : { part }) })
				.catch(() => {});
		const point = (next?: string) => {
			if (next === part) return;
			part = next;
			clearInterval(resting);
			if (part !== undefined) resting = setInterval(send, RESTING);
			send();
		};
		const over = (event: PointerEvent) => point((event.target as Element).closest<HTMLElement>("[data-part]")?.dataset.part);
		const leave = () => point();
		element.addEventListener("pointerover", over);
		element.addEventListener("pointerleave", leave);
		return () => {
			leave();
			element.removeEventListener("pointerover", over);
			element.removeEventListener("pointerleave", leave);
		};
	}, [body, channel, id, user]);
}

/** The other windows' pointers, each kept on the part it is on as the canvas draws, scrolls and resizes. */
function Pointers({ body, id, name }: { body: RefObject<HTMLDivElement | null>; id: string; name: (author: string) => string }) {
	const others = usePointers(id);
	const layer = useRef<HTMLDivElement>(null);
	const parts = JSON.stringify(others.map(([window, { part }]) => [window, part]));
	useLayoutEffect(() => {
		const drawn = body.current!;
		const targets = JSON.parse(parts) as [string, string][];
		if (!targets.length) return;
		const place = () => {
			const edge = layer.current!.getBoundingClientRect();
			targets.forEach(([, part], index) => {
				const pointer = layer.current!.children[index] as HTMLElement;
				const target = drawn.querySelector(`[data-part="${CSS.escape(part)}"]`)?.getBoundingClientRect();
				pointer.hidden = !target;
				if (!target) return;
				const x = Math.max(0, Math.min(target.left - edge.left + target.width * 0.6, edge.width - pointer.offsetWidth));
				const y = Math.max(0, Math.min(target.top - edge.top + target.height * 0.6, edge.height - pointer.offsetHeight));
				pointer.style.transform = `translate(${x}px, ${y}px)`;
			});
		};
		place();
		const changes = new MutationObserver(place);
		changes.observe(drawn, { subtree: true, childList: true, attributes: true, characterData: true });
		const size = new ResizeObserver(place);
		size.observe(drawn);
		drawn.addEventListener("scroll", place, true);
		return () => {
			changes.disconnect();
			size.disconnect();
			drawn.removeEventListener("scroll", place, true);
		};
	}, [body, parts]);
	return (
		<div ref={layer} aria-hidden className="pointer-events-none absolute inset-0 overflow-hidden">
			{others.map(([window, { author }]) => (
				<CanvasPointer
					key={window}
					name={name(author)}
					agent={author.startsWith("agent@")}
					className="transition-transform duration-200 motion-reduce:transition-none"
				/>
			))}
		</div>
	);
}

/** A live canvas: its bar, the interface its agent made, and everyone else's pointers on it. */
export function Canvas({ archived, ...props }: Props & { archived: boolean }) {
	const { channel, id, user } = props;
	const panel = usePanel(channel, id);
	const people = useHostFact(peopleFact);
	const builds = useDetail(channel, "builds");
	const agents = useMemo(() => agentAuthors(builds?.list ?? []), [builds]);
	const agentAvatar = useAgentAvatar();
	const body = useRef<HTMLDivElement>(null);
	usePointing(body, props);

	const name = (author: string) => panelAuthor(author, people, agents);
	const face = (author: string) => {
		const github = people[author];
		return { name: name(author), avatar: author.startsWith("agent@") ? agentAvatar : github && githubPicture(github, 64) };
	};
	const step = (step: Step | undefined) => {
		if (!step || archived) return;
		const { of, ...asked } = step;
		return { text: of, run: () => ask(props, asked) };
	};
	const now = Date.now();
	const taken = takenBack(panel?.changes ?? []);
	const made = panel?.changes.filter((change) => !change.undoes) ?? [];
	const current = made.findLast((change) => !taken.has(change.id))?.id ?? id;
	const changes: CanvasChangeView[] = panel
		? [
			{ id, ...face(panel.made.by), text: "Built it", time: recordTime(panel.made.at, now), current: current === id },
			...made.map((change) => {
				const undone = taken.get(change.id);
				return {
					id: change.id,
					...face(change.by),
					text: change.text,
					time: recordTime(change.at, now),
					undoneBy: undone && name(undone.by),
					current: current === change.id,
				};
			}),
		].toReversed()
		: [];

	return (
		<section className="flex h-full min-h-0 flex-col bg-background text-foreground" aria-label={panel?.title}>
			{panel && (
				<CanvasBar
					title={panel.title}
					undo={step(undoStep(panel, user))}
					redo={step(redoStep(panel, user))}
					changes={changes}
					onBack={archived ? undefined : (change) => {
						const step = backStep(panel, change);
						if (step) ask(props, step);
					}}
				/>
			)}
			<div className="relative min-h-0 flex-1">
				<div ref={body} className="h-full overflow-auto">
					{panel && <Drawing key={panel.source} {...props} source={panel.source} state={panel.state} />}
				</div>
				<Pointers body={body} id={id} name={name} />
			</div>
		</section>
	);
}
