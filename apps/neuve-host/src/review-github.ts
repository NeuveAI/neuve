import { GithubPullDescriptorSchema, type GithubPullDescriptor } from "@ace/channel/github";
import { GitOid, type GitHubExternalRef, type ExternalReviewSource } from "@neuve/records-schema";
import { z } from "zod";
import { configuredRemotes, itemNumber, repository as checkedRepository } from "./github";
import { config } from "./host-config";

export { REMOTES } from "./github";

const ItemBody = z.object({
	number: z.int().positive(),
	html_url: z.url(),
	title: z.string(),
	body: z.string().nullable(),
	updated_at: z.string(),
});
const Repo = z.object({ full_name: z.string() });
const PullSource = ItemBody.extend({
	state: z.enum(["open", "closed"]).optional(),
	changed_files: z.int().nonnegative(),
	base: z.object({ ref: z.string(), sha: GitOid, repo: Repo }),
	head: z.object({ ref: z.string(), sha: GitOid, repo: Repo.nullable() }),
});

export function repository(value: string): string {
	return checkedRepository(value).toLowerCase();
}

/** Uses the inherited GitHub CLI account; never reads, copies or mutates its credentials. */
function environment(): Record<string, string> {
	const { GH_REPO: _repo, ...env } = config.environment;
	return {
		...env,
		GH_HOST: "github.com",
		GH_PROMPT_DISABLED: "1",
		GH_PAGER: "cat",
		GIT_TERMINAL_PROMPT: "0",
	};
}

async function gh<T>(schema: z.ZodType<T>, args: string[]): Promise<T> {
	const path = Bun.which("gh", { PATH: config.environment.PATH ?? "" });
	if (!path) throw new Error("GitHub CLI is unavailable on this host.");
	const child = Bun.spawn([path, ...args], {
		env: environment(),
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		timeout: 30_000,
	});
	const [out, error, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	if (code === 4) throw new Error("This host's GitHub CLI is not signed in.");
	if (code !== 0)
		throw new Error(
			error.trim().replace(/^GraphQL: /, "GitHub refused the request: ") ||
				"GitHub did not respond. Try again.",
		);
	let value: unknown;
	try {
		value = JSON.parse(out);
	} catch {
		throw new Error("GitHub CLI returned invalid JSON");
	}
	const parsed = schema.safeParse(value);
	if (!parsed.success)
		throw new Error(
			`GitHub CLI returned an unsupported response: ${z.prettifyError(parsed.error)}`,
		);
	return parsed.data;
}

/** A pull request follows gh's base repository, which can differ from a fork's origin. */
export function remote(text: string): string | null {
	const { remotes, preferred } = configuredRemotes(text);
	for (const name of [preferred, "origin", "upstream", ...remotes.keys()]) {
		const repo = name && remotes.get(name);
		if (repo) return repository(repo);
	}
	return null;
}

export async function descriptor(
	repo: string,
	id: number,
): Promise<GithubPullDescriptor> {
	const repositoryName = repository(repo);
	const raw = await gh(z.unknown(), [
		"api",
		`repos/${repositoryName}/pulls/${itemNumber(id)}`,
	]);
	const result = parseDescriptor(raw, repositoryName);
	if (result.number !== id)
		throw new Error("GitHub returned a different pull request than requested.");
	return result;
}

export function parseDescriptor(
	raw: unknown,
	repo: string,
	fetchedAt = new Date().toISOString(),
): GithubPullDescriptor {
	const repositoryName = repository(repo);
	const value = PullSource.parse(raw);
	if (!value.head.repo)
		throw new Error(
			"This pull request's head repository is unavailable; its exact source cannot be acquired.",
		);
	return GithubPullDescriptorSchema.parse({
		...(value.state === undefined ? {} : { state: value.state }),
		repo: repositoryName,
		number: value.number,
		url: value.html_url,
		baseRepo: repository(value.base.repo.full_name),
		headRepo: repository(value.head.repo.full_name),
		baseRef: value.base.ref,
		headRef: value.head.ref,
		baseOid: value.base.sha,
		headOid: value.head.sha,
		title: value.title,
		body: value.body || "",
		updatedAt: value.updated_at,
		fetchedAt,
		files: value.changed_files,
	});
}

/** The exact description body, fetched independently of cached rows or incomplete discussions. */
export async function body(item: GitHubExternalRef): Promise<ExternalReviewSource> {
	const value = await gh(ItemBody, [
		"api",
		`repos/${repository(item.repo)}/${item.kind === "issue" ? "issues" : "pulls"}/${itemNumber(item.number)}`,
	]);
	if (
		value.number !== item.number ||
		value.html_url.toLowerCase() !== item.url.toLowerCase()
	)
		throw new Error(
			"GitHub returned a different external item than requested.",
		);
	return {
		item,
		title: value.title,
		text: value.body || "",
		version: value.updated_at,
		fetchedAt: new Date().toISOString(),
		complete: true,
	};
}
