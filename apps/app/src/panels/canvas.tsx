import {
	equal,
	isRecord,
	type Panel,
	type RequestedChange,
	type RequestedOp,
	requestedOpsSchema,
	stateOps,
	takenBack,
} from "@ace/channel/panel-change";
import { isAgent } from "@ace/channel/protocol";
import { CanvasBar, type CanvasChangeView, CanvasPointer, toast } from "@ace/ui";
import { useLocalAtom } from "@ace/ui/local-atom";
import { randomId } from "@ace/ui/random-id";
import { recordTime } from "@ace/ui/time";
import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef } from "react";

import { useAgentAvatar } from "../agent-avatar";
import { agentAuthors } from "../build-card";
import { useDetail } from "../details";
import { host } from "../host";
import { peopleFact, useHostFact } from "../host-facts";
import { githubPicture } from "../hosted";
import {
	askChange,
	backStep,
	redoStep,
	type Step,
	undoStep,
	usePanel,
	usePointers,
	WINDOW,
} from "../panel-state";
import { panelAuthor } from "../timeline";
import type { ToFrame } from "./canvas-frame";
import { Note } from "./note";

/** How often a resting pointer says it is still there. */
const RESTING = 3000;
/** The attributes of the page's root element that carry its theme. */
const THEME = ["class", "style", "data-theme"];
const RequestedOpsSchema = requestedOpsSchema();

type Props = { channel: string; id: string; user: string };
type Value = RequestedOp["now"];
type Point = { x: number; y: number };

const theme = () => Object.fromEntries(THEME.map((name) => [name, document.documentElement.getAttribute(name)]));
const tell = (port: MessagePort | undefined, message: ToFrame) => port?.postMessage(message);

/** The page a canvas's module runs in: the app's styles, the fonts they declare in a build, and the frame's script, with every other load refused. */
function frameDocument(): string {
	const page = document.implementation.createHTMLDocument();
	for (const [name, value] of Object.entries(theme())) {
		if (value !== null) page.documentElement.setAttribute(name, value);
	}
	page.body.className = document.body.className;

	const site = new URL("/", location.href).href;
	const script = page.createElement("script");
	// A build emits the script as an asset; the dev server serves it at a fixed path (vite.config.ts).
	const [frameScript = "/canvas-frame.js"] = import.meta.env.PROD
		? Object.values(import.meta.glob<string>("./canvas-frame.ts", { query: "?worker&url", import: "default", eager: true }))
		: [];
	script.src = new URL(frameScript, location.href).href;
	const policy = page.createElement("meta");
	policy.httpEquiv = "Content-Security-Policy";
	// Chrome reports every font the styles declare that the policy blocks, used or not; a build keeps them beside the script.
	const fontSource = import.meta.env.PROD ? new URL(".", script.src).href : "'none'";
	policy.content = `default-src 'none'; script-src ${script.src} blob:; style-src ${site} 'unsafe-inline'; font-src ${fontSource}`;

	const styles = [...document.querySelectorAll<HTMLElement>('link[rel="stylesheet"], style')].map((element) => {
		const copy = page.importNode(element, true);
		// A CORS request from an opaque origin is refused; a plain stylesheet request is not.
		copy.removeAttribute("crossorigin");
		return copy;
	});
	// Webfonts are refused to an opaque origin, so the frame uses the system fallbacks; last, to win over the app's styles.
	const fonts = page.createElement("style");
	fonts.textContent = ":root { --font-sans: system-ui, sans-serif; --font-mono: ui-monospace, monospace; }";
	page.head.append(policy, ...styles, fonts);
	page.body.append(script);
	return `<!doctype html>${page.documentElement.outerHTML}`;
}

/** Where the frame says each named part is, in its own viewport. */
function readPoints(value: Value): Map<string, Point> {
	const points = new Map<string, Point>();
	if (!Array.isArray(value)) return points;
	for (const point of value) {
		if (!isRecord(point)) continue;
		const { part, x, y } = point;
		if (typeof part === "string" && typeof x === "number" && typeof y === "number") points.set(part, { x, y });
	}
	return points;
}

/** Shows the change here at once and asks the channel to keep it; a refusal takes it away again. */
function ask({ channel, id: panel, user }: Props, asked: RequestedChange & { text: string }) {
	const change = randomId();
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

/** Tells the other windows which named part of the canvas this window's pointer is on, each time it is called with one. */
function pointing({ channel, id, user }: Props): (part?: string) => void {
	let part: string | undefined;
	let resting: ReturnType<typeof setInterval> | undefined;
	const send = () =>
		void host.channel(channel, { op: "panel-pointer", author: user, window: WINDOW, panel: id, ...(part === undefined ? {} : { part }) })
			.catch(() => {});
	return (next) => {
		if (next === part) return;
		part = next;
		clearInterval(resting);
		if (part !== undefined) resting = setInterval(send, RESTING);
		send();
	};
}

type DrawingProps = Props & Pick<Panel, "title" | "source" | "state"> & { archived: boolean; name: (author: string) => string };

/**
 * Runs a canvas's source in a sandboxed frame, with the other windows' pointers over it.
 * An error in it ends there until its values next change.
 */
function Drawing({ channel, id, user, title, source, state, archived, name }: DrawingProps) {
	const frame = useRef<HTMLIFrameElement>(null);
	const page = useMemo(frameDocument, []);
	const [port, setPort] = useLocalAtom<MessagePort | undefined>(() => undefined);
	const [points, setPoints] = useLocalAtom<Map<string, Point>>(() => new Map());
	const [error, setError] = useLocalAtom<string | undefined>(() => undefined);
	// Replaced after each change the frame asks for, which is always answered with the state that holds.
	const [answer, setAnswer] = useLocalAtom<object>(() => ({}));
	const stopped = error !== undefined;
	const others = usePointers(id);
	const parts = JSON.stringify([...new Set(others.map(([, { part }]) => part))]);

	const hear = useEffectEvent((data: string, point: (part?: string) => void) => {
		const message: Value = JSON.parse(data);
		if (!isRecord(message)) return;
		const { kind, text, part } = message;
		if (kind === "change") {
			const ops = RequestedOpsSchema.safeParse(message.ops).data;
			const same = ({ path, now }: RequestedOp) =>
				equal(path.reduce<Value>((value, key) => isRecord(value) ? value[key] : undefined, state), now);
			if (!archived && typeof text === "string" && ops && !ops.every(same)) ask({ channel, id, user }, { text, ops: stateOps(ops) });
			setAnswer({});
		} else if (kind === "part") {
			point(typeof part === "string" ? part : undefined);
		} else if (kind === "points") {
			setPoints(readPoints(message.points));
		} else if (kind === "error") {
			setError(typeof text === "string" ? text : "Unknown error");
		}
	});

	useEffect(() => setError(undefined), [state, setError]);
	useLayoutEffect(() => {
		const element = frame.current;
		if (!element) return;
		const point = pointing({ channel, id, user });
		let opened: MessagePort | undefined;
		const load = () => {
			// Only the first load is the page given here; a later one is somewhere the module went.
			if (opened) return setError("It left its page.");
			const { port1, port2 } = new MessageChannel();
			opened = port1;
			port1.onmessage = ({ data }) => hear(String(data), point);
			// An opaque origin cannot be named as a target.
			element.contentWindow?.postMessage(null, "*", [port2]);
			setPort(port1);
		};
		element.addEventListener("load", load);
		return () => {
			element.removeEventListener("load", load);
			opened?.close();
			point();
		};
	}, [channel, id, user, stopped, setPort, setError]);

	useEffect(() => {
		if (!port) return;
		const send = () => tell(port, { theme: theme() });
		send();
		const changes = new MutationObserver(send);
		changes.observe(document.documentElement, { attributeFilter: THEME });
		return () => changes.disconnect();
	}, [port]);
	useEffect(() => {
		tell(port, { state, archived });
	}, [port, state, archived, answer]);
	useEffect(() => {
		tell(port, { parts: JSON.parse(parts) });
	}, [port, parts]);
	// Last, so the module first draws with its theme and state in place.
	useEffect(() => {
		tell(port, { source });
	}, [port, source]);

	if (stopped) return <Note><span role="alert" className="text-foreground">This canvas stopped: {error}</span></Note>;
	return (
		<>
			<iframe ref={frame} title={title} sandbox="allow-scripts" srcDoc={page} className="block size-full border-0" />
			<div aria-hidden className="pointer-events-none absolute inset-0 overflow-hidden [container-type:size]">
				{others.map(([window, { author, part }]) => {
					const point = points.get(part);
					return point && (
						<CanvasPointer
							key={window}
							name={name(author)}
							agent={isAgent(author)}
							className="transition-transform duration-200 motion-reduce:transition-none"
							style={{
								transform: `translate(clamp(0px, ${point.x}px, 100cqw - 100%), clamp(0px, ${point.y}px, 100cqh - 100%))`,
							}}
						/>
					);
				})}
			</div>
		</>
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

	const name = (author: string) => panelAuthor(author, people, agents);
	const face = (author: string) => {
		const github = people[author];
		return { name: name(author), avatar: isAgent(author) ? agentAvatar : github && githubPicture(github, 64) };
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
				{panel && (
					<Drawing
						key={JSON.stringify([channel, id, user, panel.source])}
						{...props}
						title={panel.title}
						source={panel.source}
						state={panel.state}
						archived={archived}
						name={name}
					/>
				)}
			</div>
		</section>
	);
}
