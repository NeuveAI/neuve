import {
	equal,
	isRecord,
	type Panel,
	type RequestedChange,
	type RequestedOp,
	requestedOpsSchema,
	stateOps,
	type Suggestion,
	takenBack,
} from "@ace/channel/panel-change";
import { isAgent } from "@ace/channel/protocol";
import { Button, CanvasAsk, CanvasBar, type CanvasChangeView, CanvasCompare, type CanvasCompareBy, CanvasPointer, CanvasStrip, toast } from "@ace/ui";
import { useLocalAtom } from "@ace/ui/local-atom";
import { randomId } from "@ace/ui/random-id";
import { recordTime } from "@ace/ui/time";
import { type RefObject, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef } from "react";

import { agentAuthors, readOnly } from "../build-card";
import { useDetail } from "../details";
import { host } from "../host";
import { peopleFact, useHostFact } from "../host-facts";
import { agentError, githubPicture } from "../hosted";
import {
	type Asked,
	askChange,
	backStep,
	redoStep,
	type Step,
	suggestedState,
	undoStep,
	usePanel,
	usePointers,
	WINDOW,
} from "../panel-state";
import { panelAuthor } from "../timeline";
import type { Place, ToFrame } from "./canvas-frame";
import { Note } from "./note";

/** How often a resting pointer says it is still there. */
const RESTING = 3000;
/** The attributes of the page's root element that carry its theme. */
const THEME = ["class", "style", "data-theme"];
const RequestedOpsSchema = requestedOpsSchema();
/**
 * What a frame's page adds to the app's styles. Webfonts are refused to an opaque origin, so it uses the
 * system's. The name of the part pointed at hangs on the part, or in a corner where a browser cannot
 * hang it. While the box that asks is open the name shows only above a part that has the box under it.
 */
const FRAME_STYLES = `
:root { --font-sans: system-ui, sans-serif; --font-mono: ui-monospace, monospace; }
body { accent-color: var(--foreground); }
[data-pointing] * { cursor: crosshair !important; user-select: none; -webkit-user-select: none; -webkit-touch-callout: none; }
[data-pointing] :disabled { pointer-events: auto !important; }
:where([data-pointed]) { border-radius: 8px; }
[data-pointed] { anchor-name: --pointed; outline: 2px solid var(--foreground) !important; outline-offset: 2px !important; }
#pointed { position: fixed; left: 8px; top: 8px; }
[data-pointing=asking] #pointed { display: none; }
@supports (left: anchor(--pointed left)) {
	#pointed { position-anchor: --pointed; left: anchor(--pointed left, 8px); top: auto; bottom: anchor(--pointed top, calc(100% - 32px)); margin-block: 4px; position-try-fallbacks: flip-block, flip-inline, flip-block flip-inline, --inside; }
}
@supports (position-visibility: no-overflow) {
	[data-pointing=asking][data-under] #pointed:not(:empty) { display: block; position-try-fallbacks: flip-inline; position-visibility: no-overflow; }
}
@position-try --inside { left: 8px; top: 8px; bottom: auto; }
`;

type Props = { channel: string; id: string; user: string };
type Value = RequestedOp["now"];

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
	// Last, to win over the app's styles.
	const own = page.createElement("style");
	own.textContent = FRAME_STYLES;
	page.head.append(policy, ...styles, own);
	page.body.append(script);
	return `<!doctype html>${page.documentElement.outerHTML}`;
}

/** A named part and where the frame says it is, in its own viewport. */
function readPlace(value: Value): Place[] {
	if (!isRecord(value)) return [];
	const { part, x, y, width, height } = value;
	return part && typeof part === "string" && typeof x === "number" && typeof y === "number" && typeof width === "number" && typeof height === "number"
		? [{ part, x, y, width, height }]
		: [];
}

/** What an open suggestion holds up asks this of the person. */
const SETTLE_FIRST = "Keep or put back the suggestion first";

/**
 * Shows the change here at once and asks the channel to keep it; a refusal takes it away again.
 * `line` is what its line says of who made it, when that is not only this person.
 */
function ask({ channel, id: panel, user }: Props, asked: RequestedChange & Pick<Asked, "text" | "settles">, line?: Pick<Asked, "by" | "keptBy">) {
	const change = randomId();
	const { drop } = askChange(panel, { id: change, by: user, at: Date.now(), ...asked, ...line });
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
function sharePointer({ channel, id, user }: Props): (part?: string) => void {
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

/** A question about a part, from the press that picked it until it is sent. Without a part, its words wait for the next one picked. */
type Question = { place?: Place; text: string; sending?: boolean; error?: string };

type DrawingProps = Props & Pick<Panel, "title" | "source" | "state"> & {
	/** The values without the open suggestion, while there is one. */
	stored?: Panel["state"];
	archived: boolean;
	name: (author: string) => string;
	frame: RefObject<HTMLIFrameElement | null>;
	pointing: boolean;
	question?: Question;
	onQuestion: (question: Question) => void;
	onSend: () => void;
	/** Escape, pressed in the frame or in the box beside a part. */
	onEscape: () => void;
	/** The canvas offers words to send. */
	onStart: (text: string) => void;
	/** What only this window tries has changed what the canvas shows. */
	onTried: () => void;
};

/**
 * Runs a canvas's source in a sandboxed frame, with the other windows' pointers over it.
 * An error in it ends there until its values next change.
 */
function Drawing({
	channel, id, user, title, source, state, stored, archived, name, frame, pointing, question, onQuestion, onSend, onEscape, onStart, onTried,
}: DrawingProps) {
	const page = useMemo(frameDocument, []);
	const [port, setPort] = useLocalAtom<MessagePort | undefined>(() => undefined);
	const [points, setPoints] = useLocalAtom<Map<string, Place>>(() => new Map());
	const [error, setError] = useLocalAtom<string | undefined>(() => undefined);
	// Replaced after each change the frame asks for, which is always answered with the state that holds.
	const [answer, setAnswer] = useLocalAtom<object>(() => ({}));
	const stopped = error !== undefined;
	const others = usePointers(id);
	const place = question?.place;
	const picked = place?.part;
	const parts = JSON.stringify([...new Set([...others.map(([, { part }]) => part), ...(picked ? [picked] : [])])]);

	const hear = useEffectEvent((data: string, point: (part?: string) => void) => {
		const message: Value = JSON.parse(data);
		if (!isRecord(message)) return;
		const { kind, text, part } = message;
		if (kind === "change") {
			const ops = RequestedOpsSchema.safeParse(message.ops).data;
			const same = ({ path, now }: RequestedOp) =>
				[state, stored ?? state].every((state) => equal(path.reduce<Value>((value, key) => isRecord(value) ? value[key] : undefined, state), now));
			if (!archived && typeof text === "string" && ops && !ops.every(same)) ask({ channel, id, user }, { text, ops: stateOps(ops) });
			setAnswer({});
		} else if (kind === "refused") {
			toast.error("Could not make the change", { id: "settle-first", description: SETTLE_FIRST });
		} else if (kind === "part") {
			point(typeof part === "string" ? part : undefined);
		} else if (kind === "points") {
			setPoints(new Map((Array.isArray(message.points) ? message.points : []).flatMap(readPlace).map((place) => [place.part, place])));
		} else if (kind === "pick") {
			const [place] = readPlace(message);
			// Words already typed stay for the part picked instead.
			if (place && pointing && !question?.sending) onQuestion({ place, text: question?.text ?? "" });
		} else if (kind === "gone") {
			// One being sent waits for its answer, which may say why it was refused.
			if (question && !question.sending && part === picked) onQuestion({ ...question, place: undefined });
		} else if (kind === "escape") {
			onEscape();
		} else if (kind === "start") {
			if (!archived && typeof text === "string" && text.trim()) onStart(text);
		} else if (kind === "tried") {
			onTried();
		} else if (kind === "error") {
			setError(typeof text === "string" ? text : "Unknown error");
		}
	});

	useEffect(() => setError(undefined), [state, setError]);
	useLayoutEffect(() => {
		const element = frame.current;
		if (!element) return;
		const point = sharePointer({ channel, id, user });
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
		tell(port, { state, stored, archived });
	}, [port, state, stored, archived, answer]);
	const point = pointing ? picked === undefined ? "choosing" : "asking" : null;
	useEffect(() => {
		tell(port, { pointing: point, ...(point === "asking" && { picked }) });
	}, [port, point, picked]);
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
					const place = points.get(part);
					return place && (
						<CanvasPointer
							key={window}
							name={name(author)}
							agent={isAgent(author)}
							className="transition-transform duration-200 motion-reduce:transition-none"
							style={{
								transform: `translate(clamp(0px, ${place.x + place.width * 0.6}px, 100cqw - 100%), clamp(0px, ${place.y + place.height * 0.6}px, 100cqh - 100%))`,
							}}
						/>
					);
				})}
			</div>
			{pointing && question && place && (
				<CanvasAsk
					part={place.part}
					pick={place}
					at={() => {
						const { x, y, width, height } = points.get(place.part) ?? place;
						const { left, top, right, bottom } = frame.current!.getBoundingClientRect();
						// A part scrolled out of the canvas keeps its box at the edge it left by.
						const [x1, x2] = [left + x, left + x + width].map((x) => Math.min(Math.max(x, left), right)) as [number, number];
						const [y1, y2] = [top + y, top + y + height].map((y) => Math.min(Math.max(y, top), bottom)) as [number, number];
						return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
					}}
					text={question.text}
					onText={(text) => onQuestion({ ...question, text })}
					sending={!!question.sending}
					error={question.error}
					onSend={onSend}
					onClose={onEscape}
					onUnder={(under) => tell(port, { under })}
					returnFocus={() => frame.current}
				/>
			)}
		</>
	);
}

/**
 * A live canvas: its bar, the interface its agent made, everyone else's pointers on it, and under it
 * what waits for a press: an agent's suggestion, and words the canvas offers to send. `active` while
 * its tab is the one shown.
 */
export function Canvas({ archived, owner, active, ...props }: Props & { archived: boolean; owner: string; active: boolean }) {
	const { channel, id, user } = props;
	const panel = usePanel(channel, id);
	const people = useHostFact(peopleFact);
	const builds = useDetail(channel, "builds");
	const agents = useMemo(() => agentAuthors(builds?.list ?? []), [builds]);
	const shared = useDetail(channel, "shared");
	const info = useDetail(channel, "info");
	const frame = useRef<HTMLIFrameElement>(null);
	const strips = useRef<HTMLDivElement>(null);
	const startButton = useRef<HTMLButtonElement>(null);
	/** The suggestion whose values Compare hides. */
	const [comparing, setComparing] = useLocalAtom<{ suggestion: string; by: CanvasCompareBy } | undefined>(() => undefined);
	const [starting, setStarting] = useLocalAtom<{ text: string; sending?: boolean; error?: string } | undefined>(() => undefined);
	const [choosing, setChoosing] = useLocalAtom(() => false);
	const [question, setQuestion] = useLocalAtom<Question | undefined>(() => undefined);

	const suggestion = archived ? undefined : panel?.suggestion;
	const compared = !!suggestion && comparing?.suggestion === suggestion.id;
	useEffect(() => {
		if (!active || archived) setComparing(undefined);
	}, [active, archived, setComparing]);
	const proposed = useMemo(() => panel && (suggestion ? suggestedState(panel) : panel.state), [panel, suggestion]);
	const state = compared ? panel?.state : proposed;
	/** What the canvas shows, but for a look at what was there. */
	const shows = useMemo(() => JSON.stringify([panel?.source, proposed]), [panel?.source, proposed]);
	const showing = useRef<string | undefined>(shows);
	/** Words name the values they were offered with, so they go with them. Those being sent wait for their answer. */
	const dropWords = useCallback((shows?: string) => {
		showing.current = shows;
		setStarting((starting) => starting?.sending ? starting : undefined);
	}, [setStarting]);
	useLayoutEffect(() => dropWords(shows), [shows, dropWords]);

	const blocked = shared === false && owner !== user ? "Agent access is off" : undefined;
	const agentChat = !!panel && readOnly(panel.chat, info?.chats.find((chat) => chat.id === panel.chat), builds?.list ?? []);
	const pointing = choosing && !archived && !agentChat && !blocked && active;
	/** Asks the canvas's own chat, and gives why when it was refused. */
	const send = (request: { text: string; part?: string; attended?: true }) => {
		const { part, ...ask } = request;
		return host.channel(channel, { op: "ask", chat: panel?.chat, author: user, ...ask, canvas: { id, ...(part === undefined ? {} : { part }) } })
			.then(() => undefined, (error: Error) => agentError(error.message));
	};
	/** Pressed in two windows, the same words are one run: the channel joins them. */
	const start = async () => {
		if (!starting || starting.sending) return;
		const { text } = starting;
		showing.current = shows;
		setStarting({ text, sending: true });
		const error = await send({ text });
		const stale = showing.current !== shows;
		if (error !== undefined && stale) toast.error("Could not start", { description: error });
		setStarting(error === undefined || stale ? undefined : { text, error });
	};
	const cancel = () => {
		if (!starting?.sending) setStarting(undefined);
	};
	const togglePointing = useCallback((enter: boolean) => {
		setChoosing((on) => !on);
		// One being sent comes back if it is refused.
		setQuestion((question) => question?.sending ? question : undefined);
		if (enter) frame.current?.focus();
	}, [setChoosing, setQuestion]);
	const sendQuestion = async () => {
		if (!question?.place || question.sending) return;
		setQuestion({ ...question, sending: true, error: undefined });
		// The person is here, as when they write in the message box.
		const error = await send({ text: question.text.trim(), part: question.place.part, attended: true });
		setQuestion((question) => error === undefined ? undefined : question && { ...question, sending: false, error });
		setChoosing(error !== undefined);
	};
	const escape = () => {
		if (question?.sending) return;
		if (!question?.place) setChoosing(false);
		setQuestion(undefined);
	};
	const escaped = useEffectEvent((event: KeyboardEvent) => {
		if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
		event.preventDefault();
		escape();
	});
	useEffect(() => {
		if (!pointing) return;
		const hear = (event: KeyboardEvent) => escaped(event);
		addEventListener("keydown", hear);
		return () => removeEventListener("keydown", hear);
	}, [pointing]);

	const name = (author: string) => panelAuthor(author, people, agents);
	const face = (author: string) => {
		const github = people[author];
		return { name: name(author), agent: isAgent(author), avatar: github && githubPicture(github, 64) };
	};
	const step = (step: Step | undefined) => {
		if (!step || archived) return;
		const { of, ...asked } = step;
		return { text: of, run: () => ask(props, asked) };
	};
	const settle = ({ id, by, text }: Suggestion, keep: boolean) =>
		ask(props, { text: keep ? text : `Put back “${text}”`, settles: { suggestion: id, keep } }, keep ? { by, keptBy: user } : undefined);
	const now = Date.now();
	const taken = takenBack(panel?.changes ?? []);
	const made = panel?.changes.filter((change) => !change.undoes) ?? [];
	const current = made.findLast((change) => change.ops.length && !taken.has(change.id))?.id ?? id;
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
					keptBy: change.keptBy && name(change.keptBy),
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
					point={archived || agentChat ? undefined : {
						on: pointing,
						unavailable: blocked ?? null,
						onToggle: togglePointing,
					}}
				/>
			)}
			{/* A pointer that leaves Compare over the frame would be heard only there. */}
			<div className={`relative min-h-0 flex-1 ${compared ? "pointer-events-none" : ""}`}>
				{panel && state && (
					<Drawing
						key={JSON.stringify([channel, id, user, panel.source])}
						{...props}
						title={panel.title}
						source={panel.source}
						state={state}
						stored={suggestion && panel.state}
						archived={archived}
						name={name}
						frame={frame}
						pointing={pointing}
						question={question}
						onQuestion={setQuestion}
						onSend={sendQuestion}
						onEscape={escape}
						// Words offered during a look at what was there would name values that go when it ends.
						onStart={(text) => compared || setStarting((starting) => starting?.sending ? starting : { text })}
						onTried={dropWords}
					/>
				)}
			</div>
			<div ref={strips} aria-live="polite" className="max-h-3/4 shrink-0 overflow-y-auto">
				{suggestion && (
					<CanvasStrip key={suggestion.id} label="Suggestion" above={starting?.text} {...face(suggestion.by)} text={suggestion.text} returnFocus={() => frame.current}>
						<CanvasCompare by={compared ? comparing.by : undefined} onCompare={(by) => setComparing(by && { suggestion: suggestion.id, by })} />
						<Button variant="outline" onClick={() => settle(suggestion, false)}>Put back</Button>
						<Button onClick={() => settle(suggestion, true)}>Keep</Button>
					</CanvasStrip>
				)}
				{starting && !archived && (
					<CanvasStrip
						key={starting.text}
						label="Start"
						{...face(user)}
						text={starting.text}
						error={starting.error}
						onEscape={cancel}
						returnFocus={() => frame.current}
					>
						<Button variant="outline" aria-disabled={starting.sending} onClick={cancel}>Cancel</Button>
						<Button
							ref={startButton}
							aria-disabled={starting.sending}
							// Over Start, but clear of every button in the strips.
							reasonAnchor={{
								getBoundingClientRect: () => {
									const { x, width } = startButton.current!.getBoundingClientRect();
									const { y, height } = strips.current!.getBoundingClientRect();
									return { x, y, width, height };
								},
							}}
							unavailable={agentChat ? "An agent's chat is read-only" : blocked ?? (suggestion ? SETTLE_FIRST : null)}
							onClick={start}
						>
							Start
						</Button>
					</CanvasStrip>
				)}
			</div>
		</section>
	);
}
