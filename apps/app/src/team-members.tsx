import { atom, useAtom } from "jotai";
import { type FormEvent, type ReactNode, type RefObject, useEffect, useId, useMemo, useRef } from "react";

import { Button, Dialog, DialogContent, Field, FieldLabel, Input } from "@ace/ui";

import { account, ours, restart } from "./hosted";
import { Link, Problem, Status } from "./settings-layout";
import { teamLink } from "./team-link";
import { Header } from "./team-setup";

/** A GitHub account. Its ID is the person; its username can change, and then belong to someone else. */
interface Person {
	id: number;
	login: string;
}

type Ask = { op: "list" } | { op: "lookup"; login: string } | { op: "add"; id: number; login: string } | { op: "remove"; id: number };

/** `status` is 0 where nobody here knows whether the service did as asked. */
type Answer = { status: number; error: string; people?: Person[] };

const ENDED: Answer = { status: 401, error: "" };
const UNREADABLE = "The team's service gave an answer this page can't read.";
/** Longer than the 15 seconds the service gives GitHub, so its own answer comes first. */
const PATIENCE = 20_000;
const LOGIN = /^[a-z\d][\w-]{0,38}$/i;

function isPerson(value: unknown): value is Person {
	return typeof value === "object" && value !== null
		&& "id" in value && typeof value.id === "number" && Number.isSafeInteger(value.id) && value.id > 0
		&& "login" in value && typeof value.login === "string" && LOGIN.test(value.login);
}

/** Asks the service, and gives nobody's name to a page whose browser is someone else's by then. */
async function send(ask: Ask): Promise<Answer> {
	if (!ours()) return ENDED;
	const response = await fetch("/auth/members", {
		method: "POST",
		redirect: "error",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(ask),
		signal: AbortSignal.timeout(PATIENCE),
	}).catch(() => undefined);
	const value: unknown = await response?.json().catch(() => undefined);
	if (!ours()) return ENDED;
	if (!response) return { status: 0, error: "Can't reach the team's service." };
	const body = typeof value === "object" && value !== null ? value : {};
	if (response.ok) {
		const people: unknown = ask.op === "lookup" ? [body] : "members" in body && body.members;
		if (Array.isArray(people) && people.every(isPerson)) return { status: response.status, error: "", people };
		return { status: 0, error: UNREADABLE };
	}
	return {
		status: response.status < 500 ? response.status : 0,
		error: "error" in body && typeof body.error === "string" ? body.error : `The team's service answered HTTP ${response.status}.`,
	};
}

type Change = { op: "add" | "remove"; person: Person };
/** `list` puts it by the list of people, rather than by the username. */
type Note = { text: string; bad?: boolean; list?: boolean };

/**
 * What the dialog is doing: at rest, with how the last request went, or on one request at a time, so
 * no answer lands on top of a later one. `ended` is a person who may no longer manage the team.
 */
type Doing = { at: "rest"; note?: Note } | { at: Ask["op"] } | { at: "ended" };
const REST: Doing = { at: "rest" };

/** One open dialog's own state: each makes its own, and it goes when the dialog closes. */
const dialogState = () => {
	const doing = atom<Doing>(REST);
	return {
		login: atom(""),
		/** The service's last list, or why it couldn't be read; undefined while it loads. */
		team: atom<Answer | undefined>(undefined),
		/** The change waiting for the owner to confirm it, or under way. */
		change: atom<Change | undefined>(undefined),
		/** Changes sent without a clear answer, until a list shows them made. */
		unsure: atom<Change[]>([]),
		/** Once ended it stays so, whatever a request still under way goes on to say. */
		doing: atom((get) => get(doing), (get, set, next: Doing) => {
			if (get(doing).at !== "ended") set(doing, next);
		}),
	};
};

/** Whether the service's list has `change` made. One that doesn't may only be early, so it never shows a change failed. */
const shows = ({ people }: Answer, { op, person }: Change) => people?.some(({ id }) => id === person.id) === (op === "add");

const Said = ({ note }: { note?: Note }) => note && (note.bad ? <Problem>{note.text}</Problem> : <Status>{note.text}</Status>);

/** Tells two accounts apart where a list still has one under a username the other has taken. */
const named = ({ id, login }: Person) => `${login} (GitHub ID ${id})`;

/** Moves focus to what just appeared, so a keyboard or a screen reader goes on from there. */
const arrive = (element: HTMLElement | null) => element?.focus();

/** The picture is asked for by ID, since the username may be someone else's by now. */
function Account({ person, children }: { person: Person; children: ReactNode }) {
	return (
		<div className="flex items-center gap-2">
			<img src={`https://avatars.githubusercontent.com/u/${person.id}?v=4&s=56`} alt="" className="size-7 shrink-0 rounded-full bg-muted" />
			<span className="min-w-0 flex-1">
				<span className="block text-sm font-medium break-all">{person.login}</span>
				<span className="block text-muted-foreground">GitHub ID {person.id}</span>
			</span>
			{children}
		</div>
	);
}

/**
 * Lets the owner of a hosted team add and remove people by GitHub account, and copy the link they
 * open. `channel` is the open channel's ID, which the link then names. `opener` takes focus back.
 */
export function InviteTeammate({ channel, opener, onClose }: {
	channel?: string;
	opener: RefObject<HTMLElement | null>;
	onClose: () => void;
}) {
	const id = useId();
	const field = useRef<HTMLInputElement>(null);
	const copy = useRef<HTMLButtonElement>(null);
	const heading = useRef<HTMLHeadingElement>(null);
	/** Where leaving a confirmation goes back to. */
	const back = useRef<HTMLElement>(null);
	const dialog = useMemo(dialogState, []);
	const [login, setLogin] = useAtom(dialog.login);
	const [team, setTeam] = useAtom(dialog.team);
	const [change, setChange] = useAtom(dialog.change);
	const [unsure, setUnsure] = useAtom(dialog.unsure);
	const [doing, setDoing] = useAtom(dialog.doing);
	const busy = doing.at === "rest" || doing.at === "ended" ? undefined : doing.at;
	const note = doing.at === "rest" ? doing.note : undefined;

	async function ask(request: Ask): Promise<Answer> {
		const answer = await send(request);
		if (answer.status === 401 || answer.status === 403) setDoing({ at: "ended" });
		return answer;
	}

	/** Shows `list`, or that who has access is unknown when it couldn't be read, and settles the changes it has made. */
	function take(list: Answer, sent: Change[] = []) {
		setTeam(list);
		setUnsure((before) =>
			[...before.filter(({ person }) => !sent.some((change) => change.person.id === person.id)), ...sent]
				.filter((change) => !shows(list, change))
		);
	}

	async function load() {
		setTeam(undefined);
		setDoing({ at: "list" });
		take(await ask({ op: "list" }));
		setDoing(REST);
	}
	useEffect(() => void load(), []);

	function propose(next?: Change, from: HTMLElement | null = field.current) {
		back.current = from;
		setChange(next);
	}

	async function find(event: FormEvent) {
		event.preventDefault();
		propose();
		const name = login.trim().replace(/^(@|(https:\/\/)?github\.com\/)/i, "");
		const say = (text: string, bad?: boolean) => setDoing({ at: "rest", note: { text, bad } });
		if (!LOGIN.test(name)) return say("Enter a GitHub username, such as octocat.", true);
		setDoing({ at: "lookup" });
		const { people: [person] = [], error } = await ask({ op: "lookup", login: name });
		if (person?.login.toLowerCase() !== name.toLowerCase()) return say(error || UNREADABLE, true);
		// Another tab may have changed the team since the list on screen.
		const list = await ask({ op: "list" });
		take(list);
		const found: Change = { op: "add", person };
		if (!list.people) return say(`Couldn't check whether ${person.login} has access. Try again.`, true);
		if (account === `github-${person.id}` || shows(list, found)) return say(`${named(person)} already has access.`);
		propose(found);
		setDoing(REST);
	}

	/**
	 * Sends the change and says how it went. Only the service's own yes confirms a username; a list read
	 * after anything else can show an account has access, but may have it under a username it has lost.
	 */
	async function confirm(sent: Change) {
		const { op, person } = sent;
		const adding = op === "add";
		setDoing({ at: op });
		const answer = await ask(adding ? { op, id: person.id, login: person.login } : { op, id: person.id });
		if (answer.status === 401 || answer.status === 403) return;
		const refused = answer.status >= 400;
		// Even a refusal needs the list, since an earlier try may have gone through.
		const list = answer.people ? answer : await ask({ op: "list" });
		take(list, refused ? [] : [sent]);
		setChange(undefined);
		setDoing(REST);
		if (refused) {
			setDoing({ at: "rest", note: { text: answer.error, bad: true, list: !adding } });
			return (adding ? field : heading).current?.focus();
		}
		if (!shows(list, sent)) return heading.current?.focus();
		if (!adding) {
			setDoing({ at: "rest", note: { text: "That account no longer has access.", list: true } });
			return heading.current?.focus();
		}
		const member = answer.people?.find(({ id }) => id === person.id);
		setLogin("");
		setDoing({
			at: "rest",
			note: {
				text: member
					? `${member.login} can sign in now. Send them the link below.`
					: "That account has access now. Check its GitHub username before you send the link.",
			},
		});
		copy.current?.focus();
	}

	const adding = change?.op === "add";
	const action = adding ? `Add ${change?.person.login}` : "Remove from team";
	const confirmation = change && (
		<div
			ref={arrive}
			role="group"
			tabIndex={-1}
			aria-label={`${adding ? "Add" : "Remove"} ${named(change.person)}?`}
			className="flex flex-col gap-2 rounded-md border bg-card p-3 outline-none focus-visible:ring-2 focus-visible:ring-ring/30"
		>
			{adding
				? (
					<>
						<Account person={change.person}>
							<Link href={`https://github.com/${encodeURIComponent(change.person.login)}`}>View profile</Link>
						</Account>
						<p className="text-muted-foreground">Check the profile first. A similar username can be someone else.</p>
					</>
				)
				: (
					<p className="break-words">
						This closes all of {change.person.login}'s sessions in this workspace and prevents new access. Work already running
						continues.
					</p>
				)}
			<div className="flex flex-wrap justify-end gap-2">
				<Button
					variant="ghost"
					disabled={!!busy}
					onClick={() => {
						setChange(undefined);
						setDoing(REST);
						back.current?.focus();
					}}
				>
					Back
				</Button>
				<Button
					focusableWhenDisabled
					variant={adding ? "default" : "destructive"}
					className="max-w-full data-disabled:opacity-50"
					disabled={!!busy}
					onClick={() => void confirm(change)}
				>
					<span className="truncate">{busy ? `${adding ? "Adding" : "Removing"}…` : action}</span>
				</Button>
			</div>
		</div>
	);

	return (
		// A change under way keeps this open, so its outcome is always seen.
		<Dialog open onOpenChange={(next) => next || busy === "add" || busy === "remove" || onClose()}>
			<DialogContent className="gap-4 sm:max-w-[30rem]" finalFocus={opener}>
				<Header
					title="Invite a teammate"
					description="People you add can open this project and all its channels. Each channel's agent access is set separately."
				/>
				{doing.at === "ended"
					? (
						<>
							<Problem>Your session ended, or you no longer manage this team.</Problem>
							<Button ref={arrive} className="justify-self-end" onClick={restart}>Reload</Button>
						</>
					)
					: (
						<>
							<form className="flex flex-col gap-2" onSubmit={(event) => void find(event)}>
								<Field>
									<FieldLabel htmlFor={id}>GitHub username</FieldLabel>
									<div className="flex gap-2">
										<Input
											ref={field}
											id={id}
											autoComplete="off"
											autoCorrect="off"
											autoCapitalize="off"
											spellCheck={false}
											placeholder="octocat"
											value={login}
											readOnly={!!busy && busy !== "list"}
											onChange={(event) => {
												setLogin(event.target.value);
												propose();
												// Typing is allowed while the list loads, which it doesn't end.
												if (!busy) setDoing(REST);
											}}
										/>
										<Button type="submit" variant="outline" disabled={!!busy || !login.trim()}>
											{busy === "lookup" ? "Finding…" : "Find"}
										</Button>
									</div>
								</Field>
								{adding ? confirmation : !note?.list && <Said note={note} />}
							</form>
							<CopyTeamLink link={teamLink(location.origin, channel)} button={copy} />
							<section className="flex flex-col gap-2">
								<h3 ref={heading} tabIndex={-1} className="font-medium outline-none">People you've added</h3>
								{note?.list && <Said note={note} />}
								{unsure.map(({ op, person }) => (
									<Problem key={person.id}>The request to {op} {named(person)} may still complete. Refresh the list, or try again.</Problem>
								))}
								{!team && <Status>Loading…</Status>}
								{team?.error && <Problem>Who has access isn't known right now. {team.error}</Problem>}
								{(team?.error || unsure.length > 0) && (
									<Button
										variant="outline"
										className="self-start"
										disabled={!!busy}
										onClick={() => {
											heading.current?.focus();
											void load();
										}}
									>
										Refresh list
									</Button>
								)}
								{team?.people?.length === 0 && !unsure.length && <p className="text-muted-foreground">Nobody yet.</p>}
								{!!team?.people?.length && <p className="text-muted-foreground">Usernames here update when people sign in.</p>}
								{!!team?.people?.length && (
									<ul className="flex flex-col gap-2">
										{team.people.map((person) => {
											const removing = change?.op === "remove" && change.person.id === person.id;
											return (
												<li key={person.id} className="flex flex-col gap-2">
													<Account person={person}>
														<Button
															variant="ghost"
															aria-label={`Remove ${named(person)}`}
															aria-expanded={removing}
															disabled={!!busy}
															onClick={(event) => {
																propose(removing ? undefined : { op: "remove", person }, event.currentTarget);
																setDoing(REST);
															}}
														>
															Remove
														</Button>
													</Account>
													{removing && confirmation}
												</li>
											);
										})}
									</ul>
								)}
							</section>
						</>
					)}
			</DialogContent>
		</Dialog>
	);
}

/** The link stays on screen, and is selected when the browser won't copy it, so the person still can. */
function CopyTeamLink({ link, button }: { link: string; button: RefObject<HTMLButtonElement | null> }) {
	const id = useId();
	const field = useRef<HTMLInputElement>(null);
	const [note, setNote] = useAtom(useMemo(() => atom<Note | undefined>(undefined), []));
	async function copy() {
		try {
			await navigator.clipboard.writeText(link);
			setNote({ text: "Copied." });
		} catch {
			field.current?.select();
			setNote({ text: "Your browser didn't allow copying. Copy the selected link yourself.", bad: true });
		}
	}
	return (
		<Field>
			<FieldLabel htmlFor={id}>Team link</FieldLabel>
			<div className="flex gap-2">
				<Input ref={field} id={id} readOnly aria-describedby={`${id}-note`} value={link} />
				<Button ref={button} variant="outline" onClick={() => void copy()}>Copy link</Button>
			</div>
			<p id={`${id}-note`} className="text-muted-foreground">Neuve doesn't send it. It opens only for people on the team.</p>
			<Said note={note} />
		</Field>
	);
}
