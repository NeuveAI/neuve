import { token } from "./auth";
import { config } from "./config";
import { GatewayClient } from "./gateway-client";
import { health } from "./health";
import { CliFailure } from "@neuve/runtime/failure";
import type { HostRequest } from "./protocol";

export function within<T>(promise: Promise<T>, seconds = 10): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(
			() => reject(new Error(`The host did not answer within ${seconds} seconds`)),
			seconds * 1000,
		);
	});
	return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** This host's running gateway, authenticated as its owner over loopback. */
export async function gateway(port = config.port): Promise<GatewayClient> {
	if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid host port");
	const info = await health(port);
	if (!info || info.home !== config.home) {
		throw hostNotRunning(port, "Open Neuve or start this host with ace serve first");
	}
	const client = new GatewayClient(`ws://127.0.0.1:${port}/ws`, token());
	const opened = Promise.withResolvers<void>();
	const check = () => {
		if (client.status === "open") opened.resolve();
		if (client.status === "closed") opened.reject(new Error("Disconnected from the host"));
	};
	const unsubscribe = client.subscribe(check);
	try {
		check();
		await within(opened.promise);
		return client;
	} catch (error) {
		client.close();
		throw error;
	} finally {
		unsubscribe();
	}
}

export function hostNotRunning(port: number, message: string): CliFailure {
	return new CliFailure("refused", "host_not_running", message, [{
		argv: [config.command, "serve", "--port", String(port)],
		when: "To start this host",
	}]);
}

export async function local<T>(request: HostRequest, port?: number): Promise<T> {
	const client = await gateway(port);
	try {
		const reply = client.request<T>(request);
		const cleanup = request.op === "delete" || (request.op === "archive" && request.archived);
		if (!cleanup) return await within(reply, request.op === "routing-endpoint" ? 120 : 10);

		// Saving each guest can take longer than a short request. The gateway checks for silence while we wait.
		const stalled = Promise.withResolvers<never>();
		const unsubscribe = client.subscribe(() => {
			if (client.stalled) stalled.reject(new Error("The host stopped responding. Channel cleanup may still be running."));
		});
		return await Promise.race([reply, stalled.promise]).finally(unsubscribe);
	} finally {
		client.close();
	}
}
