import {existsSync, statSync} from "node:fs";
import { join } from "node:path";
import type { ModelOption } from "@ace/channel";
import type { RouteCandidate, RouteDecision, RouteRef, RoutingConfig, RoutingTask } from "@neuve/runtime/routing";
import type { NativeReviewCallbacks, ReviewSetting, ReviewSettings, ReviewHistoryQuery, ReviewReceipt } from "./extension-protocol";
import type { Review } from "./review";
import { config, configure } from "./host-config";
import { acquireHome } from "./ownership";
import { configureRuntime } from "./runtime-hooks";

/** A verified person for one session. Revocation ends open watches as well as future calls. */
export type HostedPrincipal = {
	user: string;
	github?: string;
	teamOwner?: true;
	revoked: AbortSignal;
	valid(): boolean;
};

/** The authentication handler owns sign-in, project membership and validation of the public origin. */
export type HostedAccess = {
	origin: string;
	port: number;
	/** GitHub unless the operator configured an OpenID Connect issuer. */
	login?: "oidc";
	/** Same-host proxies use loopback. A pod reached over the service network opts in explicitly. */
	bind?: "127.0.0.1" | "0.0.0.0";
	project: string;
	/** Display labels for verified authors already admitted to this project. */
	people?(): Record<string, string>;
	authorize(request: Request): Promise<Response | HostedPrincipal | undefined>;
};

export type HostOptions = NativeReviewCallbacks & {
	config: unknown;
	routing?: {
		reviewModels(config: RoutingConfig): readonly RouteCandidate[];
		previewReview(config: RoutingConfig, task: RoutingTask): RouteDecision;
		chat(): RouteCandidate[];
		defaultModel(): RouteRef | undefined;
	};
	review?: Review;
	reviewSettings?(change?: ReviewSetting): Promise<ReviewSettings>;
	reviewLink?(project: string, reference: string): Promise<string>;
	reviewHistory?(query: ReviewHistoryQuery): Promise<ReviewReceipt[]>;
	loopback?: boolean;
} & (
	| { hosted?: never; models(): ModelOption[] }
	| { hosted: HostedAccess; models(): { defaultModel: RouteRef; models: ModelOption[] } }
);
export type Host = { url: string; port: number; hostedPort?: number; token: string; close(): Promise<void> };

/** Configuration and ownership precede imports that initialize the native catalog. */
export async function startHost(options: HostOptions): Promise<Host> {
	configure(options.config);
	if (options.hosted && (!config.hosted || !config.isolates)) {
		throw new Error("Hosted access requires a configured isolated runtime");
	}
	const loopback = !!config.hosted || !!options.loopback;

	const release = acquireHome(config.home);
	configureRuntime({host: options, modelAvailability: options.hosted ? () => options.models().models : options.models,
		onFork: async (source, child) => (await import("./fork-origin")).forkOrigin(source, child),
		listening(port) {
		config.port = port;
		process.env.NEUVE_HOST_CONFIG = JSON.stringify(config);
	}});
	let served: import("./gateway").Gateway | undefined;
	let closed: Promise<void> | undefined;
	let entered = false;
	const close = () => closed ??= (async () => {
		if (served) await served.stop();
		else {
			const {shutdown} = await import("./shutdown");
			const terminals = await import("./terminals");
			const results = await Promise.allSettled([shutdown(), terminals.closeAll()]);
			const errors = results.filter((result) => result.status === "rejected");
			if (errors.length) throw new AggregateError(errors.map((result) => result.reason), "Host cleanup failed");
		}
		release();
	})();
	try {
		const channels = join(config.home, "channels");
		if (existsSync(channels) && !statSync(channels).isDirectory()) throw new Error("The channel catalog must be a directory");
		const catalog = await import("./catalog");
		config.channelScope = loopback || !catalog.tailnet ? "local" : "tailnet";
		process.env.NEUVE_HOST_CONFIG = JSON.stringify(config);
		catalog.bind({
			home: config.home, user: config.user, local: config.channelScope === "local",
			hostedProject: options.hosted?.project,
		});
		const gateway = await import("./gateway");
		entered = true;
		served = await gateway.start(config.port, loopback, undefined, true);
		const port = served.server.port!;
		return {
			url: `ws://127.0.0.1:${port}/ws`, port, token: (await import("./auth")).token(), close,
			...(served.hostedPort ? { hostedPort: served.hostedPort } : {}),
		};
	} catch (error) {
		try { if (entered) await close(); else release(); } catch (cleanup) { throw new AggregateError([error, cleanup], "Host startup and cleanup failed"); }
		throw error;
	}
}
