import { type FormEvent, type ReactNode, type RefObject, useEffect, useId, useRef, useState } from "react";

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
/** Longer than the 15 seconds the service gives GitHub, so its own answer comes first. */
const PATIENCE = 20_000;

function isPerson(value: unknown): value is Person {
	return typeof value === "object" && value !== null
		&& "id" in value && Number.isSafeInteger(value.id)
		&& "login" in value && typeof value.login === "string" && value.login !== "";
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
		return { status: 0, error: "The team's service gave an answer this page can't read." };
	}
	return {
		status: response.status < 500 ? response.status : 0,
		error: "error" in body && typeof body.error === "string" ? body.error : `The team's service answered HTTP ${response.status}.`,
	};
}

type Change = { op: "add" | "remove"; person: Person };
type Note = { text: string; bad?: boolean; op?: Change["op"] };

const Said = ({ note }: { note?: Note }) => note && (note.bad ? <Problem>{note.text}</Problem> : <Status>{note.text}</Status>);

/** Moves focus to what just appeared, so a keyboard or a screen reader goes on from there. */
const arrive = (element: HTMLElement | null) => element?.focus();

/** The picture is asked for by ID, since the username may be someone else's by now. */
function Account({ person, children }: { person: Person; children: ReactNode }) {
	return (
		<div className="flex items-center gap-2">
			<img src={`https://avatars.githubusercontent.com/u/${person.id}?v=4&s=56`} alt="" className="size-7 shrink-0 rounded-full bg-muted" />
			<span className="min-w-0 flex-1 text-sm font-medium break-all">{person.login}</span>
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
	/** What cancelling a change goes back to. */
	const back = useRef<HTMLElement>(null);
	const [login, setLogin] = useState("");
	const [team, setTeam] = useState<Answer>();
	const [change, setChange] = useState<Change>();
	/** One request at a time, so no answer lands on top of a later one. */
	const [busy, setBusy] = useState<Ask["op"]>();
	const [note, setNote] = useState<Note>();
	const [lost, setLost] = useState(false);

	async function ask(request: Ask): Promise<Answer> {
		const answer = await send(request);
		if (answer.status === 401 || answer.status === 403) setLost(true);
		return answer;
	}

	async function load() {
		setTeam(undefined);
		setBusy("list");
		setTeam(await ask({ op: "list" }));
		setBusy(undefined);
	}
	useEffect(() => void load(), []);

	function propose(next?: Change, from: HTMLElement | null = field.current) {
		back.current = from;
		setChange(next);
		setNote(undefined);
	}

	async function find(event: FormEvent) {
		event.preventDefault();
		propose();
		const name = login.trim().replace(/^(@|https:\/\/github\.com\/)/i, "");
		if (!/^[\w-]+$/.test(name)) return setNote({ text: "Enter a GitHub username, such as octocat, not an email address.", bad: true });
		setBusy("lookup");
		const { people: [person] = [], error } = await ask({ op: "lookup", login: name });
		setBusy(undefined);
		if (!person) return setNote({ text: error, bad: true });
		const admitted = account === `github-${person.id}` || team?.people?.some((member) => member.id === person.id);
		if (admitted) setNote({ text: `${person.login} already has access.` });
		else propose({ op: "add", person });
	}

	/** Makes the change, and says it is made only once the service's own list shows it. */
	async function confirm({ op, person }: Change) {
		const adding = op === "add";
		setNote(undefined);
		setBusy(op);
		const first = await ask(adding ? { op, id: person.id, login: person.login } : { op, id: person.id });
		// Without a clear answer the change may have been made, so the list decides.
		const last = first.status ? first : await ask({ op: "list" });
		setBusy(undefined);
		if (last.people) setTeam(last);
		if (last.people?.some((member) => member.id === person.id) === adding) {
			setChange(undefined);
			if (adding) setLogin("");
			setNote({ op, text: adding ? `${person.login} can sign in now. Send them the link below.` : `${person.login} no longer has access.` });
			return (adding ? copy : heading).current?.focus();
		}
		let text = first.error;
		if (last.people) text += ` ${person.login} ${adding ? "isn't added yet" : "still has access"}. Try again.`;
		else if (!first.status) text += ` ${person.login} may already be ${adding ? "added" : "removed"}. It's safe to try again.`;
		setNote({ op, text, bad: true });
		// The username no longer leads to the account that was confirmed.
		if (adding && (first.status === 404 || first.status === 409)) {
			setChange(undefined);
			field.current?.focus();
		}
	}

	const adding = change?.op === "add";
	const action = adding ? `Add ${change?.person.login}` : "Remove from team";
	const confirmation = change && (
		<div
			ref={arrive}
			role="group"
			tabIndex={-1}
			aria-label={`${adding ? "Add" : "Remove"} ${change.person.login}?`}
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
						continues. It applies to GitHub account {change.person.id}, even if its username has changed.
					</p>
				)}
			<Said note={note} />
			<div className="flex flex-wrap justify-end gap-2">
				<Button
					variant="ghost"
					disabled={!!busy}
					onClick={() => {
						setChange(undefined);
						setNote(undefined);
						back.current?.focus();
					}}
				>
					Cancel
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
				{lost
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
											}}
										/>
										<Button type="submit" variant="outline" disabled={!!busy || !login.trim()}>
											{busy === "lookup" ? "Finding…" : "Find"}
										</Button>
									</div>
								</Field>
								{adding ? confirmation : note?.op !== "remove" && <Said note={note} />}
							</form>
							<CopyTeamLink link={teamLink(location.origin, channel)} button={copy} />
							<section className="flex flex-col gap-2">
								<h3 ref={heading} tabIndex={-1} className="font-medium outline-none">People you've added</h3>
								{!change && note?.op === "remove" && <Said note={note} />}
								{!team && <Status>Loading…</Status>}
								{team?.error && (
									<>
										<Problem>{team.error}</Problem>
										<Button variant="outline" className="self-start" disabled={!!busy} onClick={() => void load()}>Try again</Button>
									</>
								)}
								{team?.people?.length === 0 && <p className="text-muted-foreground">Nobody yet.</p>}
								{!!team?.people?.length && (
									<ul className="flex flex-col gap-2">
										{team.people.map((person) => {
											const removing = change?.op === "remove" && change.person.id === person.id;
											return (
												<li key={person.id} className="flex flex-col gap-2">
													<Account person={person}>
														<Button
															variant="ghost"
															aria-label={`Remove ${person.login}`}
															aria-expanded={removing}
															disabled={!!busy}
															onClick={(event) => propose(removing ? undefined : { op: "remove", person }, event.currentTarget)}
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
	const [note, setNote] = useState<Note>();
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
