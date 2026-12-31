import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";

import { DiffView, type DiffViewFile, useLocalStorage } from "@ace/ui";
import type { Change, Changes } from "@ace/channel/protocol";
import type { Listing } from "@ace/host/protocol";
import { useLocalAtom } from "@ace/ui/local-atom";

import { publish, useDetails } from "../details";
import { useGit } from "../git";
import { host } from "../host";
import { hosted } from "../hosted";
import { Note } from "./note";

type Props = { channel: Listing; chat: number; user: string; active: boolean };

/** A loaded patch or its failure, for the version of the file described by `stamp`. */
type Loaded = { stamp: string; patch?: string; error?: string };

const POLL = 2000;
// Fetching the lane's base is a network round trip, so it runs far less often than the poll.
const FETCH = 60_000;
const LIMIT = 4;
/** No file marked viewed. */
const UNSEEN: Record<string, string> = {};
export const GROUPS = {
	committed: "Committed",
	uncommitted: "Uncommitted",
	untracked: "Untracked",
};

function group(change: Change) {
	return change.state && GROUPS[change.state];
}

/** The same identity DiffView gives a grouped file. */
function key(file: string, group: string | undefined) {
	return group ? `${group}/${file}` : file;
}

function stamp(change: Change, changes: Changes) {
	return `${changes.cwd}\0${changes.base}\0${changes.head}\0${
		change.from || ""
	}\0${change.version}\0${change.adds},${change.dels},${change.binary}`;
}

/** Tells whether a file changed since it was marked viewed: what its patch says of both its sides, or its version when it has none. */
function sides(change: Change, patch: string | undefined) {
	return patch?.split("\n@@", 1)[0] ?? change.version;
}

function request(change: Change) {
	return { file: change.file, ...(change.state ? { state: change.state } : {}) };
}

function same(a: Changes | undefined, b: Changes) {
	if (!a || a.cwd !== b.cwd || a.lane !== b.lane || a.base !== b.base || a.head !== b.head) {
		return false;
	}
	if (a.against !== b.against || a.behind !== b.behind || a.ahead !== b.ahead) return false;
	if (a.files.length !== b.files.length) return false;
	if (JSON.stringify(a.dirs) !== JSON.stringify(b.dirs)) return false;
	return a.files.every((change, i) =>
		change.file === b.files[i]!.file
		&& change.state === b.files[i]!.state
		&& stamp(change, a) === stamp(b.files[i]!, b)
	);
}

function short(ref: string) {
	return /^[0-9a-f]{40}$/.test(ref)
		? ref.slice(0, 7)
		: ref.replace(/^refs\/(heads|remotes|tags)\//, "");
}

function subscribe(listener: () => void) {
	window.addEventListener("focus", listener);
	window.addEventListener("blur", listener);
	return () => {
		window.removeEventListener("focus", listener);
		window.removeEventListener("blur", listener);
	};
}

/** The chat's changes, polled while the tab is visible and the window focused. */
export function Diff({ channel: listing, chat, user, active }: Props) {
	const channel = listing.id;
	const { pull, reveal } = useDetails(channel);
	const git = useGit(listing, chat, user);
	const status = useSyncExternalStore(host.subscribe, () => host.status);
	const focused = useSyncExternalStore(subscribe, () => document.hasFocus());
	const [changes, setChanges] = useLocalAtom<Changes | undefined>(() => undefined);
	const [error, setError] = useLocalAtom<string | undefined>(() => undefined);
	const [loaded, setLoaded] = useLocalAtom(() => new Map<string, Loaded>());
	const [first, setFirst] = useLocalAtom<string | undefined>(() => undefined);
	const [selected, setSelected] = useLocalAtom<{ file?: string; key?: number }>(() => ({}));
	const [seen, setSeen] = useLocalStorage(`ace:viewed:/channels/${channel}/${chat}`, UNSEEN);
	const inflight = useRef(new Set<string>());

	useEffect(() => {
		if (!active || !focused || status !== "open") return;
		let live = true;
		let timer: ReturnType<typeof setTimeout>;
		const poll = () =>
			host.channel<Changes>(channel, { op: "changes", chat }).then(
				(next) => {
					if (!live) return;
					setChanges((current) => same(current, next) ? current : next);
					setError(undefined);
				},
				(error: Error) => {
					if (live) setError(error.message);
				},
			).finally(() => {
				if (live) timer = setTimeout(poll, POLL);
			});
		void poll();
		return () => {
			live = false;
			clearTimeout(timer);
		};
	}, [channel, chat, active, focused, status]);

	// A turn's file card asks for its file before this tab may have read the changes listing it.
	useEffect(() => {
		if (!reveal || reveal.chat !== chat || !changes) return;
		const change = changes.files.find((change) => change.file === reveal.file);
		if (change) setSelected({ file: key(change.file, group(change)), key: reveal.key });
		publish(channel, { reveal: null });
	}, [channel, chat, changes, reveal]);

	// Git actions read the details' changes, so a fetch's new behind count reaches them from here.
	useEffect(() => {
		if (changes) publish(channel, { changes });
	}, [channel, changes]);

	// The changes read never fetches, so Rebase could otherwise wait on something else fetching.
	useEffect(() => {
		if (!active || !focused || status !== "open" || hosted) return;
		const fetch = () => void host.channel(channel, { op: "fetch", chat }).catch(() => {});
		fetch();
		const timer = setInterval(fetch, FETCH);
		return () => clearInterval(timer);
	}, [channel, chat, active, focused, status]);

	useEffect(() => {
		if (!changes || status !== "open") return;
		const wanted = changes.files.filter((change) =>
			!change.binary
			&& loaded.get(key(change.file, group(change)))?.stamp !== stamp(change, changes)
		);
		const index = wanted.findIndex((change) => key(change.file, group(change)) === first);
		if (index > 0) wanted.unshift(...wanted.splice(index, 1));

		for (const change of wanted) {
			if (inflight.current.size >= LIMIT) return;
			const id = key(change.file, group(change));
			const version = stamp(change, changes);
			const read = `${id}\0${version}`;
			if (inflight.current.has(read)) continue;
			inflight.current.add(read);
			host.channel<string>(channel, { op: "patch", chat, ...request(change) }).then(
				(patch) => ({ stamp: version, patch }),
				(error: Error) =>
					// A dropped connection isn't the file's failure; it reloads once reconnected.
					host.status === "open" ? { stamp: version, error: error.message } : undefined,
			).then((value) => {
				inflight.current.delete(read);
				setLoaded((current) => {
					const next = new Map(current);
					if (value) next.set(id, value);
					return next;
				});
			});
		}
	}, [channel, chat, changes, loaded, first, status]);

	const { files, now } = useMemo(
		() => {
			const now = new Map<string, string | undefined>();
			if (!changes) return { files: [], now };
			/** Whether a file is viewed, given what it is now. One being read again keeps its mark until it is known. */
			const viewed = (id: string, sides: string | undefined) => {
				now.set(id, sides);
				return seen[id] !== undefined && (sides === undefined || sides === seen[id]);
			};
			const files = changes.files.map((change): DiffViewFile => {
				const id = key(change.file, group(change));
				const value = loaded.get(id);
				const current = value?.stamp === stamp(change, changes) ? value : undefined;
				const pending = !change.binary && !current;
				return {
					group: group(change),
					file: change.file,
					from: change.from,
					binary: change.binary,
					adds: change.adds,
					dels: change.dels,
					patch: current?.patch,
					error: current?.error,
					pending,
					viewed: viewed(id, pending ? undefined : sides(change, current?.patch)),
				};
			});
			for (const { dir, files: count } of changes.dirs || []) {
				files.push({
					group: GROUPS.untracked,
					file: dir,
					adds: 0,
					dels: 0,
					note: `${count.toLocaleString()} files`,
					count,
					viewed: viewed(key(dir, GROUPS.untracked), `${count}`),
				});
			}
			return { files, now };
		},
		[changes, loaded, seen],
	);

	function open(file: DiffViewFile) {
		const id = key(file.file, file.group);
		setFirst(id);
		// Reopening a file that failed retries it.
		if (loaded.get(id)?.error) reload(file);
	}

	/** Reads a file's patch again. */
	function reload(file: DiffViewFile) {
		setLoaded((current) => {
			const next = new Map(current);
			next.delete(key(file.file, file.group));
			return next;
		});
	}

	/** Marks a file viewed, or not, and forgets the marks of files that changed or are no longer listed. */
	function view({ file, group }: DiffViewFile, viewed: boolean) {
		const id = key(file, group);
		setSeen((seen) => Object.fromEntries([
			...Object.entries(seen).filter(([other, sides]) => other !== id && now.has(other) && (now.get(other) ?? sides) === sides),
			...(viewed ? [[id, now.get(id)!]] : []),
		]));
	}

	function whole(file: DiffViewFile) {
		const change = changes!.files.find((change) => key(change.file, group(change)) === key(file.file, file.group));
		return change
			? host.channel<string>(channel, { op: "patch", chat, ...request(change), whole: true })
			: Promise.reject(new Error(`${file.file} is no longer changed`));
	}

	if (!changes) return <Note>{error || "Loading changes…"}</Note>;

	return (
		<DiffView
			files={files}
			base={short(changes.against || changes.base)}
			head={changes.lane || short(changes.head)}
			pr={git.create ? undefined : pull ?? undefined}
			actions={git.create ? [...git.actions, git.create] : git.actions}
			onFileOpen={open}
			onViewed={view}
			loadWhole={whole}
			onOutdated={reload}
			selected={selected.file}
			selectedKey={selected.key}
			onSelectedChange={(file) => setSelected({ file })}
			className="rounded-none border-0"
		/>
	);
}
