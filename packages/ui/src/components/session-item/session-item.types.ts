import type { Capabilities, UNIX } from "../../types";

/**
 * The data a single sidebar row reads.
 */
export type SidebarRow = {
	// Opaque presentation keys; persisted cell IDs belong to the runtime, not the sidebar.
	uid: string;
	kind: "session" | "lobby";
	renderKey?: string;
	name: string;
	summary?: string;
	parent?: string;
	depth?: number;
	createdAt: UNIX;

	// Lifecycle (orthogonal to connectivity)
	lifecycle: "live" | "archived";

	// Permissions / role
	/** Runs on the team's cloud compute rather than a teammate's machine. */
	cloud?: boolean;
	/** Lives on the team's hosting service while its tools run on a teammate's machine. */
	hosted?: boolean;
	mine: boolean;
	/** The name of the teammate whose channel it is. */
	owner?: string;
	member: boolean;
	/** Omitted by local/legacy callers; explicit peer policy controls administrative actions. */
	capabilities?: Capabilities;

	// Connectivity (only meaningful when lifecycle === "live")
	// "starting" and "stopping" are its cloud workspace's.
	connection: "connected" | "starting" | "stopping" | "idle" | "offline";
	/** The machine running the channel, which an offline row names. */
	host?: string;
	/** Its cloud workspace is stopped; the chat stays readable and Start compute resumes it. */
	stopped?: boolean;

	// Agent (only meaningful while connection === "connected")
	agent: "idle" | "thinking" | "tool" | "streaming" | "aborting";

	/** What the channel's plans hold for a person: a pull request `ready` to merge, review units needing a person, a `draft` they can approve. */
	plans?: { ready: boolean; humanRequired: number; draft?: boolean };

	// Conversation (viewer-relative)
	unreadCount: number;
	mentionCount: number;
	/** A run they started, or an agent of one of the channel's plans, waits for an answer. */
	waiting?: boolean;
	/** A run they started failed since they last looked. */
	failed?: boolean;
	lastSpeaker?: "user" | "agent";
	lastActivityAt: UNIX;

	// Per-session presence (current user excluded), away people last. An empty avatar leaves the name's initials.
	online: { id: string; name: string; avatar?: string; away?: boolean }[];

	// Optional / deferred (v1.1)
	hasPlan?: boolean;
	hasSummary?: boolean;
	openTodos?: number;
};

/**
 * A place a channel can move to; `target` is opaque to the sidebar, and `label` completes "Move to".
 */
export type MoveTarget = { target: string; label: string; place: "local" | "hosted" | "cloud" };
