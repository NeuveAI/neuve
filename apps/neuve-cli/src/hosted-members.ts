import { SharedWork } from "@neuve/records-core/shared-work";
import { randomUUID } from "node:crypto";
import {
  type Stats,
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";

export type Send = (url: string, init: RequestInit) => Promise<Response>;
export const account = z.object({
  id: z.int().positive(),
  login: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$/),
});
type Account = z.infer<typeof account>;
const action = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("list") }),
  z.strictObject({ op: z.literal("lookup"), login: account.shape.login }),
  z.strictObject({ op: z.literal("add"), ...account.shape }),
  z.strictObject({ op: z.literal("remove"), id: account.shape.id }),
]);
const publicUser = account.extend({ type: z.literal("User") });

export const headers = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

export function memberError(status: number, error: string) {
  return Response.json({ error }, { status, headers });
}

async function body(request: Request, revoked: AbortSignal) {
  if (
    request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !==
      "application/json" ||
    !request.body
  )
    return;
  const data = new Uint8Array(1024);
  let length = 0;
  await request.body.pipeTo(
    new WritableStream<Uint8Array>({
      write(chunk) {
        data.set(chunk, length);
        length += chunk.byteLength;
      },
    }),
    { signal: AbortSignal.any([request.signal, revoked]) },
  );
  return action.parse(
    JSON.parse(new TextDecoder().decode(data.subarray(0, length))),
  );
}

const maxFileSize = 65536;
export function readPrivate<A>(
  path: string,
  schema: z.ZodType<A>,
  watched?: Stats,
  label = "hosted settings",
) {
  // A rename can outlast several reads. Bound the synchronous wait on a busy directory.
  const deadline = performance.now() + 50;
  do {
    const result = readPrivateOnce(path, schema, watched, label);
    if (result !== "replaced") return result;
  } while (performance.now() < deadline);
  throw new Error(
    `Provide a valid private ${label} file owned by the service user or root.`,
  );
}

function readPrivateOnce<A>(
  path: string,
  schema: z.ZodType<A>,
  watched?: Stats,
  label = "hosted settings",
) {
  try {
    const parent = dirname(path);
    if (realpathSync(parent) !== parent) throw new Error();
    const fd = openSync(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const file = fstatSync(fd);
      const current = lstatSync(path);
      // Replacing a file is safe. A replacement directory is outside the original watch.
      const directory = lstatSync(parent);
      if (
        !directory.isDirectory() ||
        (watched &&
          (directory.dev !== watched.dev || directory.ino !== watched.ino))
      )
        throw new Error();
      if (
        !file.isFile() ||
        !current.isFile() ||
        file.dev !== current.dev ||
        file.nlink > 1 ||
        current.nlink > 1
      )
        throw new Error();
      // During rename both observations may refer to the same unlinked file.
      if (file.nlink === 0 || current.nlink === 0 || file.ino !== current.ino)
        return "replaced" as const;
      if (
        file.mode & 0o077 ||
        (file.uid !== 0 && file.uid !== process.getuid?.()) ||
        file.size > maxFileSize
      )
        throw new Error();
      return {
        directory,
        config: schema.parse(JSON.parse(readFileSync(fd, "utf8"))),
      };
    } finally {
      closeSync(fd);
    }
  } catch {
    throw new Error(
      `Provide a valid private ${label} file owned by the service user or root.`,
    );
  }
}

/** One GitHub team per retained controller home. The private sign-in file remains operator-owned. */
export function githubMembers(
  home: string | undefined,
  scope: { owner: number; origin: string; project: string },
  send: Send,
) {
  if (!home)
    throw Error("A hosted workspace needs a private home to manage members.");
  const directory = lstatSync(home);
  const file = "github-members.json";
  const path = join(home, file);
  const schema = z.strictObject({
    owner: z.literal(scope.owner),
    origin: z.literal(scope.origin),
    project: z.literal(scope.project),
    members: z.array(account.strict()),
  });
  const distinct = (members: Account[]) =>
    new Set([scope.owner, ...members.map((m) => m.id)]).size ===
      members.length + 1 &&
    new Set(members.map((m) => m.login.toLowerCase())).size === members.length;
  // Even a restarted controller can see a rename before its directory sync succeeds.
  let pendingSync = true;
  function syncDirectory() {
    try {
      const fd = openSync(
        dirname(path),
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    } catch (cause) {
      throw new Error(`Could not sync the directory containing ${file}.`, {
        cause,
      });
    }
    pendingSync = false;
  }
  function read() {
    const parent = dirname(path);
    const current = lstatSync(parent);
    if (
      realpathSync(parent) !== parent ||
      !current.isDirectory() ||
      current.mode & 0o022 ||
      current.uid !== process.getuid?.() ||
      current.ino !== directory.ino ||
      current.dev !== directory.dev
    )
      throw Error("Use a private hosted workspace home.");
    if (!lstatSync(path, { throwIfNoEntry: false })) return [];
    const { members } = readPrivate(path, schema, directory, file).config;
    if (!distinct(members)) throw Error(`Duplicate accounts in ${file}.`);
    if (pendingSync) syncDirectory();
    return members;
  }
  function save(members: Account[]) {
    const data = JSON.stringify({ ...scope, members });
    if (Buffer.byteLength(data) > maxFileSize) throw Error();
    const temporary = path + "." + randomUUID() + ".tmp";
    try {
      const fd = openSync(temporary, "wx", 0o600);
      try {
        writeFileSync(fd, data);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temporary, path);
      pendingSync = true;
      syncDirectory();
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  /** A returning person may refresh their own verified login, never add or transfer a grant. */
  function rename(id: number, login: string) {
    const members = read();
    const current = members.find((person) => person.id === id);
    if (!current) return;
    current.login = login;
    if (!distinct(members))
      throw Error("Another member is still listed under this name.");
    save(members);
  }

  const lookups = new SharedWork<Account, 404 | 409 | 503>();
  let grants = { revision: 0, pending: 0 };
  function lookup(login: string, signal: AbortSignal) {
    return lookups.run({
      scope: scope.origin,
      key: grants.revision + ":" + login.toLowerCase(),
      signal,
      run: async (signal) => {
        const reply = await send("https://api.github.com/users/" + login, {
          redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
          headers: {
            accept: "application/vnd.github+json",
            "user-agent": "Neuve",
          },
        });
        if (!reply.ok)
          return { kind: "failed", error: reply.status === 404 ? 404 : 503 };
        const result = publicUser.safeParse(await reply.json());
        if (!result.success) return { kind: "failed", error: 404 };
        if (result.data.login.toLowerCase() !== login.toLowerCase())
          return { kind: "failed", error: 409 };
        const { id, login: canonical } = result.data;
        return { kind: "succeeded", value: { id, login: canonical } };
      },
    });
  }

  const changed = () =>
    memberError(
      409,
      "The account or team changed. Check the GitHub username again.",
    );
  const unavailable = () =>
    memberError(503, "Could not verify the GitHub account. Try again later.");
  const expired = () => memberError(401, "Sign in again to continue.");
  async function manage(
    request: Request,
    revoked: AbortSignal,
    refresh: () => Account[] | undefined,
  ) {
    // A disconnected owner can ask for the list before an accepted add finishes.
    // Until its body is read, any member request could still be that add.
    const before = grants;
    before.pending++;
    const input = await body(request, revoked).catch(() => undefined);
    before.pending--;
    if (revoked.aborted) return expired();
    if (!input)
      return memberError(400, "Check the GitHub account and try again.");
    let members = refresh();
    if (!members) return expired();
    if (input.op === "list" && grants.pending)
      return memberError(
        503,
        "Team membership may still change. Check again in a moment.",
      );
    if (input.op === "lookup" || input.op === "add") {
      if (input.op === "add" && before !== grants) return changed();
      if (input.op === "add") before.pending++;
      const result = await lookup(input.login, revoked).catch(() => undefined);
      if (input.op === "add") before.pending--;
      members = refresh();
      if (!members) return expired();
      if (!result) return unavailable();
      const { outcome } = result;
      if (outcome.kind === "failed") {
        if (outcome.error === 409) return changed();
        if (outcome.error === 404)
          return memberError(
            404,
            "No public GitHub user was found with that name.",
          );
        return unavailable();
      }
      const person = outcome.value;
      if (input.op === "lookup") return Response.json(person, { headers });
      if (before !== grants || person.id !== input.id) return changed();
      if (person.id === scope.owner)
        return memberError(409, "This account already owns the workspace.");
      const current = members.find((m) => m.id === person.id);
      if (current?.login === person.login)
        return Response.json({ members }, { headers });
      if (current) current.login = person.login;
      else members.push(person);
      if (!distinct(members))
        return memberError(
          409,
          "Another member is still listed under this username. Check their account first.",
        );
    } else if (input.op === "remove") {
      if (input.id === scope.owner)
        return memberError(409, "The workspace owner cannot be removed.");
      // Even a repeated removal must defeat an earlier add still waiting on GitHub.
      grants = { revision: grants.revision + 1, pending: 0 };
      members = members.filter((m) => m.id !== input.id);
    }
    if (input.op !== "list") {
      try {
        save(members);
      } catch {
        refresh();
        return memberError(
          503,
          "Could not confirm your team change. Check the member list before trying again.",
        );
      }
      members = refresh();
      if (!members) return expired();
    }
    return Response.json({ members }, { headers });
  }
  return { home, file, read, manage, rename };
}
