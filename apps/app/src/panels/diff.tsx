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
const UNSEEN: string[] = [];
/** What a file's change is part of, in the order the Diff lists them. */
export const GROUPS = {
	uncommitted: "Uncommitted",
	untracked: "Untracked",
	committed: "Committed",
};

function order(group: string | undefined) {
	return Object.values(GROUPS).indexOf(group!);
}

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

/** What a file holds, as its patch names it, so that it is the same however much of the file is committed. */
function contents(change: Change, patch: string | undefined) {
	const header = patch?.split("\n@@", 1)[0];
	const blob = header?.match(/^index \w+\.\.(\w+)/m)?.[1];
	const mode = header?.match(/^(?:new mode|new file mode|index \S+) (\d+)$/m)?.[1] ?? "deleted";
	return blob ? `${mode} ${blob}` : header || change.version;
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
		const wanted = changes.files.filter((change) => loaded.get(key(change.file, group(change)))?.stamp !== stamp(change, changes))
			.sort((a, b) => order(group(a)) - order(group(b)));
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

	const { files, marks } = useMemo(
		() => {
			/** The mark each listed file takes when it is viewed, which names what it holds. */
			const marks = new Map<string, string | undefined>();
			if (!changes) return { files: [], marks };
			/** Whether a file is viewed, given what it holds. One not read yet is, while any of its marks is kept. */
			const viewed = (file: string, group: string | undefined, contents: string | undefined) => {
				const mark = contents && `${file}\0${contents}`;
				marks.set(key(file, group), mark);
				return mark ? seen.includes(mark) : seen.some((mark) => mark.startsWith(`${file}\0`));
			};
			const files = changes.files.map((change): DiffViewFile => {
				const id = key(change.file, group(change));
				const value = loaded.get(id);
				const current = value?.stamp === stamp(change, changes) ? value : undefined;
				const pending = !current;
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
					// While it is read again, it is what it was.
					viewed: viewed(change.file, group(change), value && contents(change, value.patch)),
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
					viewed: viewed(dir, GROUPS.untracked, `${count}`),
				});
			}
			return { files: files.sort((a, b) => order(a.group) - order(b.group)), marks };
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

	/** Marks a file viewed, or not, and forgets the marks of files that changed or are no longer listed, once all are read. */
	function view({ file, group }: DiffViewFile, viewed: boolean) {
		const own = marks.get(key(file, group))!;
		const kept = new Set(marks.values());
		setSeen((seen) => [
			...seen.filter((mark) => mark !== own && (kept.has(mark) || kept.has(undefined))),
			...(viewed ? [own] : []),
		]);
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
			head={changes.branch ?? changes.lane ?? short(changes.head)}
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
