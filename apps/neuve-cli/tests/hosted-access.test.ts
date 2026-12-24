import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { hostedAccess } from "../src/hosted-access.ts";

const origin = "https://team.example";
const channel = "ea93bdd15d63d700";
const settings = {
  origin,
  port: 8080,
  clientId: "client",
  clientSecret: "private-value",
  members: [42],
};
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  setSystemTime();
  for (const close of cleanup.splice(0)) await close();
});

async function workspace(
  config: object,
  send: Parameters<typeof hostedAccess>[3],
) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "neuve-team-")));
  const file = join(dir, "workspace", "team.json");
  await mkdir(dirname(file));
  let stop = new AbortController();
  cleanup.push(async () => {
    stop.abort();
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(file, JSON.stringify(config), { mode: 0o600 });
  const open = () => hostedAccess(file, "/project", stop.signal, send, dir);
  let access = open();
  function restart() {
    stop.abort();
    stop = new AbortController();
    access = open();
  }
  const request = (
    path: string,
    cookie = "",
    headers: Record<string, string> = {},
    method = "GET",
    body?: BodyInit,
    signal?: AbortSignal,
  ) =>
    access.authorize(
      new Request(origin + path, {
        method,
        body: body ?? null,
        signal: signal ?? null,
        headers: { host: "team.example", cookie, ...headers },
      }),
    );
  async function begin(path = "/auth/login?channel=" + channel, previous = "") {
    const start = (await request(path, previous)) as Response;
    expect(start.status).toBe(303);
    const redirect = new URL(start.headers.get("location")!);
    expect(redirect.searchParams.get("code_challenge_method")).toBe("S256");
    expect(redirect.toString()).not.toContain(settings.clientSecret);
    expect(redirect.searchParams.get("redirect_uri")).toBe(
      origin + "/auth/callback",
    );
    expect(redirect.searchParams.get("client_id")).toBe(settings.clientId);
    const header = start.headers.get("set-cookie")!;
    expect(header).toContain("SameSite=Lax");
    const cookie = header.split(";")[0]!;
    return {
      cookie,
      redirect,
      path:
        "/auth/callback?code=valid-code&state=" +
        redirect.searchParams.get("state"),
    };
  }
  async function session(path: string, cookie: string) {
    const res = (await request(path, cookie)) as Response;
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/?channel=" + channel);
    const header = res.headers
      .getSetCookie()
      .find((s) => s.startsWith("__Host-neuve-session="))!;
    for (const attr of ["HttpOnly", "Secure", "SameSite=Strict", "Path=/"])
      expect(header).toContain(attr);
    return header.split(";")[0]!;
  }
  return { request, begin, session, access, file, stop, restart, dir };
}

async function setup(id = 42) {
  const account = { login: "Helper", id };
  let calls = 0;
  let challenge = "";
  const team = await workspace(settings, async (url, init) => {
    calls++;
    expect(init.redirect).toBe("error");
    if (url === "https://github.com/login/oauth/access_token") {
      const body = new URLSearchParams(String(init.body));
      expect(body.get("client_secret")).toBe(settings.clientSecret);
      expect(body.get("redirect_uri")).toBe(origin + "/auth/callback");
      expect(body.get("code")).toBe("valid-code");
      expect(
        createHash("sha256")
          .update(body.get("code_verifier")!)
          .digest("base64url"),
      ).toBe(challenge);
      return Response.json({ access_token: "temporary", token_type: "bearer" });
    }
    expect(url).toBe("https://api.github.com/user");
    expect(new Headers(init.headers).get("authorization")).toBe(
      "Bearer temporary",
    );
    return Response.json(account);
  });
  async function begin(path?: string, previous?: string) {
    const attempt = await team.begin(path, previous);
    const { redirect } = attempt;
    expect(redirect.origin + redirect.pathname).toBe(
      "https://github.com/login/oauth/authorize",
    );
    expect(redirect.searchParams.has("scope")).toBe(false);
    challenge = redirect.searchParams.get("code_challenge")!;
    return attempt;
  }
  async function login() {
    const { path, cookie } = await begin();
    return team.session(path, cookie);
  }
  return { ...team, begin, login, account, calls: () => calls };
}

const issuer = "https://id.example/realms/team";
const subject = "org/Case-Sensitive:42";
const enterprise = { ...settings, issuer, members: { [subject]: "Casey Lee" } };
const signing = generateKeyPair("RS256");

// Only the issuer transport is replaced. Discovery, signature verification, callback validation
// and the workspace session use their production paths.
async function organization(config = enterprise) {
  const { publicKey, privateKey } = await signing;
  const id = config.issuer;
  const metadata = {
    issuer: id,
    authorization_endpoint: id + "/authorize",
    token_endpoint: id + "/token",
    jwks_uri: id + "/keys",
    token_endpoint_auth_methods_supported: ["client_secret_basic"],
    id_token_signing_alg_values_supported: ["RS256"],
    response_types_supported: ["code"],
    subject_types_supported: ["public"],
  };
  const claims: Record<string, unknown> = {
    iss: id,
    sub: subject,
    aud: settings.clientId,
    email: "not-authority@example.invalid",
    preferred_username: "not-a-github-login",
  };
  let challenge = "";
  let exchanges = 0;
  let signedBy = privateKey;
  let nonce = "";
  const team = await workspace(config, async (url, init) => {
    expect(init.redirect).toBe("error");
    if (url === id + "/.well-known/openid-configuration")
      return Response.json(metadata);
    if (url === id + "/keys")
      return Response.json({
        keys: [
          { ...(await exportJWK(publicKey)), kid: "issuer-key", alg: "RS256" },
        ],
      });
    expect(url).toBe(id + "/token");
    exchanges++;
    const auth = new Headers(init.headers).get("authorization")!;
    expect(auth.startsWith("Basic ")).toBe(true);
    expect(decodeURIComponent(atob(auth.slice(6)))).toBe(
      settings.clientId + ":" + settings.clientSecret,
    );
    const body = new URLSearchParams(String(init.body));
    expect(body.get("code")).toBe("valid-code");
    expect(body.get("redirect_uri")).toBe(origin + "/auth/callback");
    expect(
      createHash("sha256")
        .update(body.get("code_verifier")!)
        .digest("base64url"),
    ).toBe(challenge);
    const now = Math.floor(Date.now() / 1000);
    const token = await new SignJWT({
      iat: now,
      exp: now + 60,
      nonce,
      ...claims,
    })
      .setProtectedHeader({ alg: "RS256", kid: "issuer-key" })
      .sign(signedBy);
    return Response.json({
      access_token: "temporary",
      token_type: "Bearer",
      id_token: token,
    });
  });
  async function begin() {
    const attempt = await team.begin();
    const { redirect } = attempt;
    expect(redirect.origin + redirect.pathname).toBe(id + "/authorize");
    expect(redirect.searchParams.get("scope")).toBe("openid");
    expect(redirect.searchParams.get("response_type")).toBe("code");
    nonce = redirect.searchParams.get("nonce")!;
    expect(nonce).toBeTruthy();
    challenge = redirect.searchParams.get("code_challenge")!;
    return attempt;
  }
  async function login() {
    const { path, cookie } = await begin();
    const browser = await team.session(path, cookie);
    const person = await team.request("/ws", browser);
    if (!person || person instanceof Response)
      throw new Error("Missing session");
    return { browser, person };
  }
  return {
    ...team,
    begin,
    login,
    claims,
    metadata,
    exchanges: () => exchanges,
    useWrongKey: async () => {
      signedBy = (await generateKeyPair("RS256")).privateKey;
    },
  };
}

test("the configured issuer and exact subject own one opaque actor across sessions and label changes", async () => {
  const team = await organization();
  const { browser, person } = await team.login();
  expect(team.access.login).toBe("oidc");
  expect(
    (
      (await team.request(
        "/auth/members",
        browser,
        { origin, "content-type": "application/json" },
        "POST",
        JSON.stringify({ op: "list" }),
      )) as Response
    ).status,
  ).toBe(403);
  expect(person.user).toMatch(/^oidc-[\w-]{43}$/);
  expect(person.github).toBeUndefined();
  expect(team.access.people()).toEqual({ [person.user]: "Casey Lee" });
  const publicValues = JSON.stringify([
    team.access,
    person,
    team.access.people(),
  ]);
  for (const value of [
    subject,
    issuer,
    settings.clientSecret,
    "temporary",
    "not-authority",
    "not-a-github-login",
  ])
    expect(publicValues).not.toContain(value);
  await team.request("/auth/logout", browser, { origin }, "POST");
  expect(person.revoked.aborted).toBe(true);
  expect(await team.request("/ws", browser)).toBeUndefined();
  const renamed = await organization({
    ...enterprise,
    members: { [subject]: "Ánh Nguyễn" },
  });
  const again = await renamed.login();
  expect(again.person.user).toBe(person.user);
  expect(renamed.access.people()).toEqual({ [person.user]: "Ánh Nguyễn" });
  const other = await organization({
    ...enterprise,
    issuer: "https://another.example",
  });
  expect((await other.login()).person.user).not.toBe(person.user);
  const revoked = new Promise<void>((resolve) =>
    again.person.revoked.addEventListener("abort", () => resolve(), {
      once: true,
    }),
  );
  await writeFile(
    renamed.file + ".new",
    JSON.stringify({ ...enterprise, members: {} }),
    { mode: 0o600 },
  );
  await rename(renamed.file + ".new", renamed.file);
  await revoked;
  expect(await renamed.request("/ws", again.browser)).toBeUndefined();
  expect(renamed.access.people()).toEqual({});
});

test("an unknown subject cannot join through email, display name or a differently cased subject", async () => {
  const team = await organization();
  Object.assign(team.claims, {
    sub: subject.toLowerCase(),
    email: subject,
    preferred_username: "Casey Lee",
  });
  const { path, cookie } = await team.begin();
  const result = (await team.request(path, cookie)) as Response;
  expect(result.headers.get("location")).toBe(
    "/?channel=" + channel + "&denied=1",
  );
  expect(team.access.people()).toEqual({});
  expect(
    result.headers
      .getSetCookie()
      .every((cookie) => cookie.endsWith("Max-Age=0")),
  ).toBe(true);
});

test("OpenID Connect redeems the signed browser challenge once, even across simultaneous callbacks", async () => {
  const team = await organization();
  const { path, cookie } = await team.begin();
  for (const request of [
    team.request(path),
    team.request(path + "x", cookie),
    team.request(path + "&code=other", cookie),
    team.request(path + "&state=x", cookie),
  ]) {
    expect(((await request) as Response).status).toBe(400);
  }
  expect(team.exchanges()).toBe(0);
  const results = await Promise.all([
    team.request(path, cookie),
    team.request(path, cookie),
  ]);
  expect(results.map((r) => (r as Response).status).sort()).toEqual([303, 400]);
  expect(team.exchanges()).toBe(1);
});

test.each(["iss", "aud", "nonce", "exp", "signature"] as const)(
  "OpenID Connect rejects the wrong %s",
  async (field) => {
    const team = await organization();
    if (field === "signature") await team.useWrongKey();
    else team.claims[field] = field === "exp" ? 1 : "another-value";
    const { path, cookie } = await team.begin();
    const result = (await team.request(path, cookie)) as Response;
    expect(result.status).toBe(401);
    expect(result.headers.has("Set-Cookie")).toBe(false);
    expect(await result.text()).not.toContain("another-value");
    expect(team.access.people()).toEqual({});
  },
);

test("discovery cannot substitute a different issuer, and an unavailable provider never falls back to GitHub", async () => {
  const team = await organization();
  team.metadata.issuer = "https://another.example";
  expect(((await team.request("/auth/login")) as Response).status).toBe(503);
  team.metadata.issuer = issuer;
  const { person } = await team.login();
  expect(person.valid()).toBe(true);
});

test("login binds the callback to the browser and consumes it once", async () => {
  const { request, begin, calls, access } = await setup();
  expect(access.bind).toBe("127.0.0.1");
  const { path, cookie } = await begin();
  expect(((await request(path)) as Response).status).toBe(400);
  expect(((await request(path + "wrong", cookie)) as Response).status).toBe(
    400,
  );
  expect(calls()).toBe(0);
  expect(((await request(path, cookie)) as Response).status).toBe(303);
  expect(((await request(path, cookie)) as Response).status).toBe(400);
  expect(calls()).toBe(2);
  expect(JSON.stringify(access)).not.toContain(settings.clientSecret);
});

test("anonymous sign-in starts cannot exhaust or evict another browser's challenge", async () => {
  const { request, begin, calls } = await setup();
  const attempt = await begin();
  for (let i = 0; i < 1100; i++) {
    const response = (await request("/auth/login")) as Response;
    expect(response.status).toBe(303);
  }
  const second = (await request("/auth/login")) as Response;
  expect(second.status).toBe(303);
  const changed = attempt.cookie.replace(channel, "ffffffffffffffff");
  expect(((await request(attempt.path, changed)) as Response).status).toBe(400);
  expect(calls()).toBe(0);
  expect(
    ((await request(attempt.path, attempt.cookie)) as Response).status,
  ).toBe(303);
});

test("a managed GitHub login is admitted by number and expires even after the host sleeps", async () => {
  const { request, login, begin, account, calls } = await setup();
  account.login = "alex_company";
  const browser = await login();
  const person = await request("/ws", browser);
  if (!person || person instanceof Response) throw new Error("Missing session");
  expect(person.github).toBe(account.login);
  const attempt = await begin();
  setSystemTime(Date.now() + 11 * 60 * 1000);
  expect(
    ((await request(attempt.path, attempt.cookie)) as Response).status,
  ).toBe(400);
  expect(calls()).toBe(2);
  expect(person.valid()).toBe(true);
  setSystemTime(Date.now() + 8 * 60 * 60 * 1000);
  expect(person.valid()).toBe(false);
  expect(await request("/ws", browser)).toBeUndefined();
});

for (const id of [42, 43]) {
  test(
    "the previous socket ends after a cross-site callback even without its Strict cookie, returning as " +
      id,
    async () => {
      const { request, begin, login, account } = await setup();
      const original = await login();
      const person = await request("/ws", original);
      if (!person || person instanceof Response)
        throw new Error("Missing session");
      const { path, cookie } = await begin("/auth/login", original);
      expect(cookie).not.toContain(original.split("=")[1]!);
      expect(person.valid()).toBe(true);
      account.id = id;
      const response = (await request(path, cookie)) as Response;
      expect(response.headers.get("location")).toBe(
        id === 42 ? "/" : "/?denied=1",
      );
      expect(person.revoked.aborted).toBe(true);
      expect(await request("/ws", original)).toBeUndefined();
    },
  );
}

test("only admitted GitHub IDs can establish a session, regardless of login spelling", async () => {
  const { request, begin, access } = await setup(43);
  const { path, cookie } = await begin();
  const response = (await request(path, cookie)) as Response;
  expect(response.status).toBe(303);
  expect(response.headers.get("location")).toBe(
    "/?channel=" + channel + "&denied=1",
  );
  expect(
    response.headers
      .getSetCookie()
      .every((value) => value.endsWith("Max-Age=0")),
  ).toBe(true);
  expect(access.people()).toEqual({});
  expect(await request("/ws", cookie)).toBeUndefined();
});

test("a session revokes open sockets on sign-out and rejects cross-site access and owner credentials", async () => {
  const { request, login, access } = await setup();
  const cookie = await login();
  const person = await request("/ws", cookie, { origin });
  if (!person || person instanceof Response) throw new Error("Missing session");
  expect(person.user).toBe("github-42");
  expect(person.github).toBe("Helper");
  expect(access.people()).toEqual({ "github-42": "Helper" });
  expect(person.valid()).toBe(true);
  for (const headers of [
    { origin: "https://other.example" },
    { host: "other.example" },
    { "sec-websocket-protocol": "ace-token.other" },
    { authorization: "Bearer other" },
  ]) {
    expect(((await request("/ws", cookie, headers)) as Response).status).toBe(
      403,
    );
  }
  expect(
    ((await request("/auth/logout", cookie, {}, "POST")) as Response).status,
  ).toBe(403);
  expect(person.valid()).toBe(true);
  expect(
    ((await request("/auth/logout", cookie, { origin }, "POST")) as Response)
      .status,
  ).toBe(303);
  expect(person.revoked.aborted).toBe(true);
  expect(person.valid()).toBe(false);
  expect(await request("/ws", cookie)).toBeUndefined();
});

test("membership replacement ends the socket without the browser making another call", async () => {
  const { request, login, file, access } = await setup();
  const cookie = await login();
  const person = await request("/ws", cookie);
  if (!person || person instanceof Response) throw new Error("Missing session");
  const revoked = new Promise<void>((resolve) =>
    person.revoked.addEventListener("abort", () => resolve(), { once: true }),
  );
  await writeFile(
    file + ".new",
    JSON.stringify({ ...settings, members: [43] }),
    { mode: 0o600 },
  );
  await rename(file + ".new", file);
  await revoked;
  expect(await request("/ws", cookie)).toBeUndefined();
  expect(access.people()).toEqual({});
});

test.each(["new file", "unlinked inode"])(
  "an atomic membership update keeps an existing session when the path shows the %s",
  async (pathState) => {
    const { request, login, file, account } = await setup();
    const cookie = await login();
    const retained = await request("/ws", cookie);
    if (!retained || retained instanceof Response)
      throw new Error("Missing session");
    account.id = 43;
    account.login = "Newcomer";
    const next = join(dirname(dirname(file)), "next");
    await writeFile(next, JSON.stringify({ ...settings, members: [42, 43] }), {
      mode: 0o600,
    });
    const stat = fs.fstatSync;
    const lookup = spyOn(fs, "lstatSync");
    const swap = spyOn(fs, "fstatSync").mockImplementationOnce(((
      fd: number,
    ) => {
      fs.renameSync(next, file);
      const opened = stat(fd);
      if (pathState === "unlinked inode") {
        // Linux can still report the unlinked inode by name during rename.
        expect(opened.nlink).toBe(0);
        lookup.mockImplementationOnce(((path: fs.PathLike) => {
          expect(path).toBe(file);
          return opened;
        }) as typeof fs.lstatSync);
      }
      return opened;
    }) as typeof fs.fstatSync);
    try {
      const added = await login();
      expect(await request("/ws", added)).toMatchObject({ github: "Newcomer" });
      expect(swap).toHaveBeenCalled();
      expect(retained.revoked.aborted).toBe(false);
      expect(await request("/ws", cookie)).toBe(retained);
    } finally {
      swap.mockRestore();
      lookup.mockRestore();
    }
  },
);

test("the public origin is exact, return links stay local and secrets must be private", async () => {
  const { file, stop, begin, request } = await setup();
  const { cookie, path } = await begin("/auth/login?channel=//bad.example");
  expect(
    ((await request(path, cookie)) as Response).headers.get("location"),
  ).toBe("/");
  const open = () => hostedAccess(file, "/project", stop.signal);
  await symlink(file, file + ".link");
  expect(() => hostedAccess(file + ".link", "/project", stop.signal)).toThrow(
    /private/,
  );
  fs.linkSync(file, file + ".hardlink");
  expect(open).toThrow(/private/);
  fs.unlinkSync(file + ".hardlink");
  if (process.getuid && process.getuid() !== 0) {
    const different = spyOn(process, "getuid").mockReturnValue(
      process.getuid() + 1,
    );
    try {
      expect(open).toThrow(/private/);
    } finally {
      different.mockRestore();
    }
  }
  await chmod(file, 0o644);
  expect(open).toThrow(/private/);
  await chmod(file, 0o600);
  for (const invalid of [
    "http://team.example",
    "https://user@team.example",
    "https://team.example/wrong",
    "https://team.example?key=private-value",
  ]) {
    await writeFile(file, JSON.stringify({ ...settings, origin: invalid }));
    expect(open).toThrow(/hosted/);
  }
});

test("settings select exactly one provider and a trusted HTTPS issuer", async () => {
  const { file, stop } = await setup();
  for (const invalid of [
    { ...settings, issuer },
    { ...settings, owner: 42 },
    { ...enterprise, owner: 42 },
    { ...managed, owner: 0 },
    { ...managed, issuer },
    { ...settings, members: enterprise.members },
    { ...enterprise, members: { member: "<script>" } },
    { ...enterprise, members: { member: "[Jo](https://example.test/)" } },
    { ...enterprise, members: { member: "Jo: forged" } },
    { ...enterprise, members: { member: "Jo\nAdmin" } },
    ...[
      "http://id.example",
      "https://user@id.example",
      issuer + "?x=1",
      issuer + "#x",
      issuer + "/.well-known/openid-configuration",
    ].map((issuer) => ({ ...enterprise, issuer })),
  ]) {
    await writeFile(file, JSON.stringify(invalid));
    expect(() => hostedAccess(file, "/project", stop.signal)).toThrow(
      /private/,
    );
  }
});

test("only the explicit private file is used, including when a settings parent becomes a link", async () => {
  const { file, stop, request, login, begin } = await setup();
  const dir = dirname(file);
  const personal = join(dir, "settings");
  await mkdir(personal);
  await writeFile(
    join(personal, "settings.json"),
    JSON.stringify({ model: "personal" }),
    { mode: 0o600 },
  );
  const open = (path: string) => hostedAccess(path, "/project", stop.signal);
  for (const path of [
    personal,
    join(personal, "settings.json"),
    join(personal, "team.json"),
  ]) {
    expect(() => open(path)).toThrow(/private/);
  }
  const cookie = await login();
  const person = await request("/ws", cookie);
  if (!person || person instanceof Response) throw new Error("Missing session");
  const revoked = new Promise<void>((resolve) =>
    person.revoked.addEventListener("abort", () => resolve(), { once: true }),
  );
  const pending = await begin();
  await rename(dir, dir + ".old");
  await symlink(dir + ".old", dir);
  expect(() => open(file)).toThrow(/private/);
  await revoked;
  expect(await request("/ws", cookie)).toBeUndefined();
  await rm(dir);
  await mkdir(dir);
  await writeFile(file, JSON.stringify(settings), { mode: 0o600 });
  const response = (await request(pending.path, pending.cookie)) as Response;
  expect(response.headers.get("location")).not.toBe("/?channel=" + channel);
  expect(
    response.headers
      .getSetCookie()
      .every((cookie) => cookie.endsWith("Max-Age=0")),
  ).toBe(true);
});

test("changing the origin disables existing access without a reconnect", async () => {
  const { request, login, file } = await setup();
  const cookie = await login();
  const person = await request("/ws", cookie);
  if (!person || person instanceof Response) throw new Error("Missing session");
  const revoked = new Promise<void>((resolve) =>
    person.revoked.addEventListener("abort", () => resolve(), { once: true }),
  );
  await writeFile(
    file + ".new",
    JSON.stringify({ ...settings, origin: "https://other.example" }),
    { mode: 0o600 },
  );
  await rename(file + ".new", file);
  await revoked;
  expect(await request("/ws", cookie)).toBeUndefined();
});

const managed = { ...settings, members: undefined, owner: 42 };
const guest = { id: 76, login: "Taylor" };
const add = { op: "add", ...guest };
const remove = { op: "remove", id: guest.id };
const list = { op: "list" };

async function githubTeam() {
  const who = { id: 42, login: "Owner" };
  let searches = 0;
  let find = async () =>
    Response.json({ ...guest, type: "User", email: "private" });
  const team = await workspace(managed, async (url, init) => {
    if (url === "https://github.com/login/oauth/access_token")
      return Response.json({ access_token: "temporary" });
    if (url === "https://api.github.com/user") return Response.json(who);
    searches++;
    expect(url.toLowerCase()).toBe("https://api.github.com/users/taylor");
    expect(init.redirect).toBe("error");
    expect(new Headers(init.headers).get("authorization")).toBeNull();
    return find();
  });
  async function login(person = { id: 42, login: "Owner" }) {
    Object.assign(who, person);
    const { path, cookie } = await team.begin();
    return team.session(path, cookie);
  }
  async function post(
    cookie: string,
    value: unknown,
    headers: Record<string, string> = {},
    signal?: AbortSignal,
  ) {
    const response = await team.request(
      "/auth/members",
      cookie,
      {
        origin,
        "content-type": "application/json",
        ...headers,
      },
      "POST",
      value instanceof ReadableStream ? value : JSON.stringify(value),
      signal,
    );
    if (!(response instanceof Response)) throw Error("No response");
    expect(response.headers.has("location")).toBe(false);
    expect(response.headers.get("cache-control")).toBe("no-store");
    if (!response.ok)
      expect(await response.clone().json()).toEqual({
        error: expect.any(String),
      });
    return response;
  }
  return {
    ...team,
    post,
    login,
    who,
    searches: () => searches,
    find: (search: typeof find) => (find = search),
  };
}

test("the designated GitHub owner confirms a public account, revokes all its sessions by ID and retains changes across replacements", async () => {
  const team = await githubTeam();
  const owner = await team.login();
  expect(await team.request("/ws", owner)).toMatchObject({ teamOwner: true });
  expect(await (await team.post(owner, list)).json()).toEqual({ members: [] });
  expect(
    await (await team.post(owner, { op: "lookup", login: "taylor" })).json(),
  ).toEqual(guest);
  for (const _ of [1, 2])
    expect(await (await team.post(owner, add)).json()).toEqual({
      members: [guest],
    });
  expect((await team.post(owner, { ...add, id: 77 })).status).toBe(409);
  expect((await team.post(owner, { op: "remove", id: 42 })).status).toBe(409);
  const deployed = JSON.parse(await readFile(team.file, "utf8"));
  expect(deployed).toEqual({ ...managed });
  team.restart();
  const replacement = await team.login();
  const renamed = { ...guest, login: "NewLogin" };
  const a = await team.login(renamed),
    b = await team.login(renamed);
  const first = await team.request("/ws", a),
    second = await team.request("/ws", b);
  if (
    !first ||
    first instanceof Response ||
    !second ||
    second instanceof Response
  )
    throw Error("Missing session");
  expect(first.github).toBe(renamed.login);
  expect(first.teamOwner).toBeUndefined();
  expect(await (await team.post(replacement, list)).json()).toEqual({
    members: [renamed],
  });
  expect((await team.post(a, remove, { "X-Neuve-Team": "owner" })).status).toBe(
    403,
  );
  const before = team.searches();
  for (const _ of [1, 2])
    expect(await (await team.post(replacement, remove)).json()).toEqual({
      members: [],
    });
  expect(team.searches()).toBe(before);
  expect(first.revoked.aborted && second.revoked.aborted).toBe(true);
  expect(await team.request("/ws", replacement)).toMatchObject({
    teamOwner: true,
  });
  team.restart();
  const { path, cookie } = await team.begin();
  expect(
    ((await team.request(path, cookie)) as Response).headers.get("location"),
  ).toContain("denied=1");
});

test("member management refuses untrusted callers, unsupported lookups and malformed requests before changing access", async () => {
  const team = await githubTeam();
  const owner = await team.login();
  expect((await team.post("", add)).status).toBe(401);
  const missingOrigin = await team.request(
    "/auth/members",
    owner,
    { "content-type": "application/json" },
    "POST",
    JSON.stringify(add),
  );
  expect(missingOrigin).toMatchObject({ status: 403 });
  for (const headers of [
    { origin: "https://other.example" },
    { origin: "" },
    { host: "other.example" },
    { "content-type": "text/plain" },
    { upgrade: "websocket" },
  ])
    expect((await team.post(owner, add, headers)).ok).toBe(false);
  for (const value of [
    { ...add, login: "a@b.test" },
    { ...add, login: "../x" },
    { ...add, owner: true },
    { op: "remove", id: -1 },
    new Response(" ".repeat(1024) + JSON.stringify(add)).body,
  ])
    expect((await team.post(owner, value)).status).toBe(400);
  expect(team.searches()).toBe(0);
  team.find(async () => new Response(null, { status: 404 }));
  expect((await team.post(owner, add)).status).toBe(404);
  team.find(async () => Response.json({ ...guest, type: "Organization" }));
  expect((await team.post(owner, add)).ok).toBe(false);
  team.find(async () =>
    Response.json({ ...guest, type: "User", login: "renamed" }),
  );
  expect((await team.post(owner, add)).status).toBe(409);
  team.find(async () => new Response("private", { status: 429 }));
  expect((await team.post(owner, add)).status).toBe(503);
  expect(await (await team.post(owner, list)).json()).toEqual({ members: [] });
  const plain = await setup();
  const cookie = await plain.login();
  expect(
    (
      (await plain.request(
        "/auth/members",
        cookie,
        { origin, "content-type": "application/json" },
        "POST",
        JSON.stringify(list),
      )) as Response
    ).status,
  ).toBe(403);
});

test("a recycled GitHub login never transfers a grant and a verified rename survives restart", async () => {
  const team = await githubTeam();
  const owner = await team.login();
  expect((await team.post(owner, add)).status).toBe(200);
  const newcomer = { ...guest, id: 77 };
  team.find(async () => Response.json({ ...newcomer, type: "User" }));
  Object.assign(team.who, newcomer);
  const { path, cookie } = await team.begin();
  expect(
    ((await team.request(path, cookie)) as Response).headers.get("location"),
  ).toContain("denied=1");
  expect((await team.post(owner, add)).status).toBe(409);
  const confirm = { op: "add", ...newcomer };
  expect((await team.post(owner, confirm)).status).toBe(409);
  const renamed = { ...guest, login: "NewLogin" };
  await team.login(renamed);
  team.restart();
  const current = await team.login();
  expect(await (await team.post(current, list)).json()).toEqual({
    members: [renamed],
  });
  expect(await (await team.post(current, confirm)).json()).toEqual({
    members: [renamed, newcomer],
  });
  expect(await team.request("/ws", await team.login(newcomer))).toMatchObject({
    user: "github-77",
  });
});

test.each(["success", "sign-out", "expiry", "provider failure"])(
  "a list cannot rule out an earlier add after a lost response (%s)",
  async (ending) => {
    const team = await githubTeam();
    const owner = await team.login();
    const pending = Promise.withResolvers<Response>();
    const started = Promise.withResolvers<void>();
    team.find(() => {
      started.resolve();
      return pending.promise;
    });
    const disconnected = new AbortController();
    const adding = team.post(owner, add, {}, disconnected.signal);
    await started.promise;
    disconnected.abort();
    const checking = await team.post(owner, list);
    expect(checking.status).toBe(503);
    expect(await checking.json()).toEqual({
      error: expect.stringMatching(/again/i),
    });
    if (ending === "sign-out")
      await team.request("/auth/logout", owner, { origin }, "POST");
    if (ending === "expiry") setSystemTime(Date.now() + 8 * 60 * 60 * 1000);
    if (ending === "provider failure")
      pending.reject(new Error("provider unavailable"));
    else pending.resolve(Response.json({ ...guest, type: "User" }));
    expect((await adding).status).toBe(
      ending === "success" ? 200 : ending === "provider failure" ? 503 : 401,
    );
    const next = await team.login();
    expect(await (await team.post(next, list)).json()).toEqual({
      members: ending === "success" ? [guest] : [],
    });
  },
);

test.each(["removal", "sign-out", "disconnect"])(
  "an unfinished request body can hide an add only until %s",
  async (ending) => {
    const team = await githubTeam();
    const owner = await team.login();
    const other = await team.login();
    const connection = new AbortController();
    const input = new TransformStream<Uint8Array>();
    const adding = team.post(owner, input.readable, {}, connection.signal);
    const writer = input.writable.getWriter();
    await writer.write(new TextEncoder().encode(JSON.stringify(add)));
    expect((await team.post(other, list)).status).toBe(503);
    if (ending === "sign-out")
      await team.request("/auth/logout", owner, { origin }, "POST");
    if (ending === "disconnect") connection.abort();
    if (ending === "removal")
      expect((await team.post(other, remove)).status).toBe(200);
    expect(await (await team.post(other, list)).json()).toEqual({
      members: [],
    });
    if (ending === "removal") await writer.close();
    expect((await adding).status).toBe(
      ending === "removal" ? 409 : ending === "sign-out" ? 401 : 400,
    );
    expect(team.searches()).toBe(0);
  },
);

test("concurrent confirmations share one lookup while revocation prevents a stale grant", async () => {
  const team = await githubTeam();
  const owner = await team.login();
  const resolving = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  team.find(() => {
    started.resolve();
    return resolving.promise;
  });
  const adds = [
    team.post(owner, add),
    team.post(owner, { ...add, login: "taylor" }),
  ];
  await started.promise;
  expect((await team.post(owner, list)).status).toBe(503);
  expect((await team.post(owner, remove)).status).toBe(200);
  expect(await (await team.post(owner, list)).json()).toEqual({ members: [] });
  resolving.resolve(Response.json({ ...guest, type: "User" }));
  expect((await Promise.all(adds)).map((r) => r.status)).toEqual([409, 409]);
  expect(team.searches()).toBe(1);
  expect(await (await team.post(owner, list)).json()).toEqual({ members: [] });
});

test.each(["file", "directory"])(
  "when membership sync fails on the %s only a confirmed roster can grant access",
  async (failure) => {
    const team = await githubTeam();
    const owner = await team.login();
    await team.post(owner, add);
    const member = await team.request("/ws", await team.login(guest));
    if (!member || member instanceof Response) throw Error("Missing session");
    const sync = fs.fsyncSync;
    const fault = spyOn(fs, "fsyncSync").mockImplementation((fd) => {
      if (fs.fstatSync(fd).isDirectory() === (failure === "directory"))
        throw Error("storage fault");
      sync(fd);
    });
    try {
      const response = await team.post(owner, remove);
      expect(response.status).toBe(503);
      expect(await response.text()).toMatch(/confirm/i);
      expect(member.revoked.aborted).toBe(failure === "directory");
      expect((await team.post(owner, list)).ok).toBe(failure === "file");
      if (failure === "directory")
        expect(() =>
          hostedAccess(
            team.file,
            "/project",
            team.stop.signal,
            fetch,
            team.dir,
          ),
        ).toThrow(
          "Could not sync the directory containing github-members.json.",
        );
    } finally {
      fault.mockRestore();
    }
    const expected = { members: failure === "directory" ? [] : [guest] };
    expect(await (await team.post(await team.login(), list)).json()).toEqual(
      expected,
    );
    team.restart();
    expect(await (await team.post(await team.login(), list)).json()).toEqual(
      expected,
    );
  },
);

test("linking the stored team closes the admitted member and cannot redirect a write", async () => {
  const team = await githubTeam();
  const owner = await team.login();
  await team.post(owner, add);
  const member = await team.request("/ws", await team.login(guest));
  if (!member || member instanceof Response) throw Error("Missing session");
  const revoked = Promise.withResolvers<void>();
  member.revoked.addEventListener("abort", () => revoked.resolve(), {
    once: true,
  });
  const roster = join(team.dir, "github-members.json");
  const saved = await readFile(roster, "utf8");
  await rename(roster, roster + ".bak");
  await symlink(roster + ".bak", roster);
  await revoked.promise;
  expect((await team.post(owner, remove)).ok).toBe(false);
  expect(await readFile(roster + ".bak", "utf8")).toBe(saved);
  expect(team.restart).toThrow();
});

test.each(["removal", "sign-out", "operator change"])(
  "an in-flight GitHub add loses to %s",
  async (change) => {
    const team = await githubTeam();
    const owner = await team.login();
    expect((await team.post(owner, add)).ok).toBe(true);
    const pending = Promise.withResolvers<Response>();
    const started = Promise.withResolvers<void>();
    team.find(() => {
      started.resolve();
      return pending.promise;
    });
    const adding = team.post(owner, add);
    await started.promise;
    if (change === "removal")
      expect((await team.post(owner, remove)).ok).toBe(true);
    else if (change === "sign-out")
      await team.request("/auth/logout", owner, { origin }, "POST");
    else await writeFile(team.file, JSON.stringify(settings));
    pending.resolve(Response.json({ ...guest, type: "User" }));
    expect((await adding).ok).toBe(false);
    if (change === "removal")
      expect(await (await team.post(owner, list)).json()).toEqual({
        members: [],
      });
    else expect(await team.request("/ws", owner)).toBeUndefined();
  },
);

test("a hosted roster cannot carry access across owner, project or origin changes or be repaired by an add", async () => {
  const team = await githubTeam();
  const owner = await team.login();
  await team.post(owner, add);
  const roster = join(team.dir, "github-members.json");
  const saved = await readFile(roster, "utf8");
  expect(saved).not.toContain(settings.clientSecret);
  const verify = () =>
    hostedAccess(team.file, "/another", team.stop.signal, fetch, team.dir);
  expect(verify).toThrow("github-members.json");
  for (const change of [{ owner: 81 }, { origin: "https://else.example" }]) {
    await writeFile(team.file, JSON.stringify({ ...managed, ...change }));
    expect(() =>
      hostedAccess(team.file, "/project", team.stop.signal, fetch, team.dir),
    ).toThrow("github-members.json");
  }
  await writeFile(team.file, JSON.stringify(managed));
  await writeFile(roster, "{");
  expect((await team.post(owner, add)).ok).toBe(false);
  expect(await readFile(roster, "utf8")).toBe("{");
  expect(team.restart).toThrow("github-members.json");
});
