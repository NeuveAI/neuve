/** @example "owner/project" */
export type REPO = `${string}/${string}`;

/** A sortable unique identifier. */
export type ULID = string;

/** UNIX seconds */
export type UNIX = number;

type AgentMode = "interactive" | "plan" | "autopilot";

export type AgentSelection = {
	mode: AgentMode;
	custom?: { name: string; displayName: string };
};

/** Session actions the viewer may perform. */
export type Capabilities = {
	rename: boolean;
	archive: boolean;
	delete?: boolean;
	fork?: boolean;
	move?: boolean;
	/** The channel's workspace is a cloud container its host can stop and start. */
	compute?: boolean;
};

/** A tool call from an agent. */
export type Tool = {
	id: string;
	name: string;
	arguments: Record<string, unknown>;
	/** `stopped` when it was cut short before it could finish or fail, or with `unrun` before it began; `unknown` when nothing says how it ended. */
	status: "start" | "pending" | "success" | "error" | "stopped" | "unknown";
	agent?: Tool.Agent;
	/** One line describing the group of consecutive calls this one belongs to. */
	caption?: string;
	/** A summary of all the work this call was part of, for the folded agent turn. */
	recap?: string;
	/** `at` is when it was stored, as text ready to show; absent when no time was. */
	result?: { content: string; images?: string[]; at?: string };
	children?: Tool[];
	/** The permission requests about this call, oldest first. */
	requests?: Tool.Request[];
	/** Nothing ran: it was refused or cut off before it began, or it is only a permission request. */
	unrun?: true;
};

export namespace Tool {
	/** What became of a permission request and what it asked, as text ready to show. */
	export type Request = {
		id: string;
		/** Such as `Denied by you`, or `Not answered`. */
		answer: string;
		allowed?: boolean;
		/** Nobody has answered it yet. */
		waiting?: boolean;
		/** What ended a request nobody answered. */
		why?: string;
		/** When it was settled; absent when no time was stored. */
		at?: string;
		text: string;
		/** The runtime's raw input. */
		details: string;
		/** The text can't say all that was asked, so the raw input starts open. */
		partial: boolean;
	};

	export type Agent = {
		kind: "subagent";
		id?: string;
		name: string;
		display?: string;
		description?: string;
		model?: string;
		status: "pending" | "running" | "success" | "error";
		durationMs?: number;
		totalToolCalls?: number;
		totalTokens?: number;
		preview?: string;
		error?: string;
	};
}

/** A timeline entry. */
export type Event =
	| Event.Message
	| Event.Neuve.Review.Card
	| Event.Neuve.Review.Told
	| Event.Neuve.Plan.Card
	| Event.Neuve.Build.Card
	| Event.Neuve.Canvas.Card
	| Event.Noted
	| Event.ReviewNewCommits;

export namespace Event {
	export type ReviewNewCommits = KIND<"neuve:review:new-commits"> & {
		review: string; branch: string; reviewedHead: string; head: string; label: string;
	};

	/** Something that happened in the chat and that no one wrote, as a row of its own. */
	export type Noted = KIND<"neuve:note"> & { note: Note; text: string };

	type KIND<T extends string> = {
		id: string;
		uid: ULID;
		type: T;
		topic: string;
		created_at: UNIX;
		last_updated?: UNIX;
	};

	export type Sender = Sender.User<string | number> | Sender.Agent;

	/** The signed-in viewer; `own` lists additional sender values that belong to them. */
	export type Viewer = { id?: string | number; login: string; own?: readonly string[] };

	export namespace Sender {
		export type User<ID extends string | number = number> = {
			kind: "user";
			value: ID;
			display: string;
			/** Beside the name, such as whom a build's agent wrote to. */
			credit?: string;
		};

		export type Agent = {
			kind: "agent";
			/** @example "ace:bot" */
			value: string;
			/** @example "Ace" */
			display: string;
			/** Who asked for the run and what ran it, when someone other than its owner asked. */
			credit?: string;
		};
	}

	export type Message =
		& KIND<"message">
		& { reactions?: Message.Reaction[] }
		& (Message.User | Message.Agent);

	export namespace Message {
		export type User = {
			sender: Event.Sender.User<string | number>;
			content: Content[];
			system?: { kind: "neuve:review:terminal"; review: string };
			agent?: AgentSelection;
		};

		export type Agent = {
			sender: Event.Sender.Agent;
			content: Array<Content | Content.Tool>;
			/** Execution identity keeps adjacent turns by the same agent separate. */
			run?: string;
			agent?: AgentSelection;
		};

		/** Special spans within text content; gaps between parts are plain text. */
		export type Part = {
			type: "mention" | "session" | "document" | "path" | "code";
			value: string;
			index: number;
		};

		export type Content = Content.Text | Content.Image | Content.File;

		export namespace Content {
			/** With `note` the words are about the agent's work and not its own: what was said of it, and when it happened where that is not when the message was sent. */
			export type Text = { type: "text"; text: string; parts?: Part[]; note?: Note; detail?: string; at?: UNIX };
			export type Image = { type: "image"; image: string | { url: string } };
			export type File = {
				type: "file";
				name: string;
				file: string | { url: string };
				/** Contents carried with the message, which the block opens in a file view. */
				text?: string;
			};
			export type Tool = { type: "tool" } & import("./types").Tool;
		}

		export type Reaction = {
			/** Stable author identity. */
			from: string;
			/** Mutable author label. */
			display?: string;
			emoji: string;
		};
	}

	export namespace Neuve.Plan {
		/** The app's card for one plan, under the turn whose call last wrote it. */
		export type Card = KIND<"neuve:plan:card"> & { card: PlanCardView };
	}

	export namespace Neuve.Build {
		/** The app's card for the agents one approved plan started, right after that plan's card. */
		export type Card = KIND<"neuve:build:card"> & { card: BuildCardView };
	}

	export namespace Neuve.Canvas {
		/** The app's card for one live canvas, under the turn whose call made it. */
		export type Card = KIND<"neuve:canvas:card"> & { card: CanvasCardView };
	}

	export namespace Neuve.Review {
		/** The app's card for one review start call, placed under the turn that made it. */
		export type Card = KIND<"neuve:review:card"> & { call: string; card: ReviewCardView };

		/** The host told the agent that a review it was asked to report on has finished or stopped. */
		export type Told = KIND<"neuve:review:told"> & {
			review: string;
			/** Null when the chat doesn't hold the review's card. */
			phase: "finished" | "stopped" | null;
		};
	}
}

/** What a plan's card shows; `meta` is its second line, worked out by the app. */
export type PlanCardView = {
	plan: string;
	hash: string;
	title: string;
	state: "draft" | "approved" | "replaced";
	/** Who approved it. */
	approver?: string;
	/** Who approved it and when, or who wrote a draft. */
	meta?: string;
	/** Why no agent was started for it once it was approved, then who can get it started, where that is known. */
	notStarted?: string;
	/** Whether this person may start it now, on the approval it already has. */
	startable?: boolean;
};

/** What a live canvas's card shows; `meta` says who made it. */
export type CanvasCardView = { canvas: string; title: string; meta: string };

/** What happened to an agent's work, which a log marks with an icon. `info` is anything else. */
export type Note = "started" | "landed" | "approved" | "failed" | "stopped" | "info";

/** The role the host gave an agent it started for an approved plan. */
export type AgentRole = "implementer" | "reviewer";

/**
 * One agent as a line shows it: its role, or the main agent's avatar, the name it goes by, its
 * caption, and its state. A `held` start has no chat yet. One `waiting` waits for a person's answer,
 * and one `awaiting` for the agents it started.
 */
export type AgentLineView = {
	chat?: number;
	role?: AgentRole;
	avatar?: string;
	/** Its role, and its part where it has one. */
	name: string;
	caption?: string;
	state: "held" | "queued" | "running" | "waiting" | "awaiting" | "done" | "landed" | "failed" | "stopped";
};

/** What a build's card shows; the app words its state and second line. */
export type BuildCardView = {
	build: string;
	/** How the build ended, once its pull request merged or a person stopped it. */
	settled?: "merged" | "stopped";
	/** What the person must act on or is blocked by, in a few words; the agents' rows say the rest. */
	state?: string;
	/** The merge or who stopped it, with when, or why it cannot go on; nothing the plan's card above already says. */
	meta?: string;
	/** Whether `meta` wraps to be read whole, as an error's always does; otherwise it is one truncated line. */
	wrap?: boolean;
	/** `person` where `state` waits on one. */
	tone?: "error" | "person";
	agents: AgentLineView[];
	/** Whether any of its agents can still be stopped. */
	stoppable: boolean;
	/** The plan's pull request, as the host's reader last saw it. */
	pull?: {
		number: number;
		title: string;
		url: string;
		state: "open" | "draft" | "closed" | "merged";
		checks: { name: string; url?: string; state: "pending" | "passed" | "failed" | "skipped" }[];
		conflicts: boolean;
	};
	/** The plan's newest Neuve review; `stale` once the branch has moved past the reviewed head. */
	review?: {
		phase: "queued" | "running" | "finished";
		/** Units needing a person, once it finished. */
		humanRequired?: number;
		/** The batch on the desk, when it is a review entry route. */
		desk: string | null;
		stale: boolean;
	};
	/** Whether Merge is offered: GitHub would merge the pull request now. */
	mergeable: boolean;
};

/** What a Neuve review card shows: a review card entry, or the start call still running. */
export type ReviewCardView =
	| { kind: "asked"; label: string }
	| { kind: "refused"; title: string; detail: string; fix: string }
	| {
		kind: "review";
		review: string;
		/** The chat that requested it, when this card is the main chat's copy. */
		chat?: number;
		source: "branch" | "pull_request" | "lane";
		label: string;
		range: { branch: string; base: string; head: string; commits: number };
		recovered: boolean;
		phase: "queued" | "running" | "finished" | "stopped" | "connection_lost";
		stage: { done: number; of: number; name: string } | null;
		stages: string[];
		finished: {
			units: number;
			byReviewLane: { humanRequired: number; humanSuggested: number; agentic: number; static: number };
			needJudgment: number;
			complete: boolean;
			gaps: number;
			undecoded: number;
		} | null;
		stopped: { reason: string } | null;
		newCommits: { head: string } | null;
		/** Each link is null when it isn't a Review tab entry route; it then shows as plain text. */
		links: { batch: string | null; desk: string | null } | null;
	};
