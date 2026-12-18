import { usageFailure } from "@neuve/runtime/failure";
import { NativeHostRequestSchema } from "./parse";
import type { HostRequest, RoutingView } from "./protocol";

const usage = "ace routing [usage|limits|preview|policy|connect|discover|remove <name>]";

/** Only stdin accepts credentials. Validate locally before opening a gateway request. */
export async function routingCommand(
	args: readonly string[], send: <T>(request: HostRequest) => Promise<T>, stdin: () => Promise<string>,
) {
	const [command, name] = args;
	if (!command) return send({op: "routing"});
	if (args.length !== (command === "remove" ? 2 : 1)) throw usageFailure(usage);
	if (command === "usage") return send({op: "routing-usage"});
	if (command === "limits") return send({op: "routing-limits"});
	const version = async () => (await send<RoutingView>({op: "routing"})).version;
	if (command === "remove" && name) return send({op: "routing-remove", endpointId: name, version: await version()});
	if (command !== "preview" && command !== "discover" && command !== "policy" && command !== "connect")
		throw usageFailure(usage);
	let body: unknown;
	try { body = JSON.parse(await stdin()); }
	catch { throw usageFailure("Supply a JSON object on stdin."); }
	if (!body || typeof body !== "object" || Array.isArray(body)) throw usageFailure("Supply a JSON object on stdin.");
	const op = command === "connect" ? "routing-endpoint" : "routing-" + command;
	const request = NativeHostRequestSchema.safeParse({
		...body, op,
		...(command === "connect" && !("version" in body) ? {version: await version()} : {}),
	});
	if (!request.success) {
		const fields = request.error.issues.map(issue => issue.path.join(".") || "request");
		throw usageFailure("Check the routing JSON fields " + [...new Set(fields)].join(", ") + ".");
	}
	return send(request.data);
}
