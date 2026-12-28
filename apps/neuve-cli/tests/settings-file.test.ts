import { workspaceReviewSettings } from "../src/workspace-review-settings.ts";
import { afterAll, expect, test } from "bun:test";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { settingsPath } from "../../../packages/harness/src/settings.ts";
import {
  SettingRefused,
  readSetting,
  settingsRoute,
  SettingsUnreadable,
  writeSetting,
} from "../src/settings-file.ts";

const cli = async (home: string, ...args: string[]) => {
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      join(import.meta.dir, "../src/cli.ts"),
      "settings",
      ...args,
    ],
    {
      cwd: home,
      env: { HOME: home, PATH: process.env.PATH, TMPDIR: home },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, stdout, stderr };
};

const homes: string[] = [];
afterAll(async () => {
  for (const home of homes) await rm(home, { recursive: true, force: true });
});
const scratchHome = async (contents?: string) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "neuve-settings-")));
  homes.push(home);
  const path = settingsPath(home);
  if (contents !== undefined) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, contents);
  }
  return { home, path };
};

test("a settings file with other keys keeps every byte but the route", async () => {
  const original = `{
    "version": 1,
  "telemetry":{"enabled":false},
  "review": { "effort": "high",   "route": "anthropic" }
}
`;
  const { home, path } = await scratchHome(original);
  await writeSetting("review.route", "openai", home);
  expect(await readFile(path, "utf8")).toBe(
    original.replace('"route": "anthropic"', '"route": "openai"'),
  );
  expect(await settingsRoute(home)).toBe("openai");
});

test("a route is added where none was set, and nothing else moves", async () => {
  const withReview = `{"version": 1, "review": {"effort": "low"}}\n`;
  const first = await scratchHome(withReview);
  await writeSetting("review.route", "openai", first.home);
  expect(await readFile(first.path, "utf8")).toBe(
    `{"version": 1, "review": {"route": "openai", "effort": "low"}}\n`,
  );
  const withoutReview = `{\n  "version": 1\n}\n`;
  const second = await scratchHome(withoutReview);
  await writeSetting("review.route", "anthropic", second.home);
  expect(await readFile(second.path, "utf8")).toBe(
    `{\n  "version": 1, "review": {"route": "anthropic"}\n}\n`,
  );
  const none = await scratchHome();
  await writeSetting("review.route", "openai", none.home);
  expect(JSON.parse(await readFile(none.path, "utf8"))).toEqual({
    version: 1,
    review: { route: "openai" },
  });
});

test("a file setup can't read is refused and left byte for byte", async () => {
  for (const unreadable of [
    "{ not json",
    `{"version": 2, "review": {"route": "openai"}}`,
    `{"version": 1, "mystery": true}`,
  ]) {
    const { home, path } = await scratchHome(unreadable);
    await expect(
      writeSetting("review.route", "openai", home),
    ).rejects.toBeInstanceOf(SettingsUnreadable);
    expect(await readFile(path, "utf8")).toBe(unreadable);
  }
});

test("a route over an existing one changes it; a route the schema refuses writes nothing", async () => {
  const original = `{"version": 1, "review": {"route": "openai"}}\n`;
  const { home, path } = await scratchHome(original);
  await writeSetting("review.route", "anthropic", home);
  expect(await settingsRoute(home)).toBe("anthropic");
  const before = await readFile(path, "utf8");
  for (const invalid of ["chatgpt", "OPENAI", ""])
    await expect(
      writeSetting("review.route", invalid, home),
    ).rejects.toBeInstanceOf(SettingRefused);
  expect(await readFile(path, "utf8")).toBe(before);
  const none = await scratchHome();
  await expect(
    writeSetting("review.route", "work", none.home),
  ).rejects.toBeInstanceOf(SettingRefused);
  expect(await Bun.file(none.path).exists()).toBe(false);
});

test("the Claude route is written and read back like the others", async () => {
  const { home, path } = await scratchHome();
  await writeSetting("review.route", "claude", home);
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
    version: 1,
    review: { route: "claude" },
  });
  expect(await settingsRoute(home)).toBe("claude");
});

test("a linked settings file is written through the link, which stays; a link to no file of yours is refused", async () => {
  const { home, path } = await scratchHome();
  const dotfiles = join(home, "dotfiles");
  await mkdir(dotfiles);
  const real = join(dotfiles, "neuve-settings.json");
  await writeFile(real, '{"version": 1}\n');
  await chmod(real, 0o644);
  await mkdir(dirname(path), { recursive: true });
  await symlink(real, path);
  await writeSetting("review.route", "openai", home);
  expect(await readlink(path)).toBe(real);
  expect(await readFile(real, "utf8")).toBe(
    '{"version": 1, "review": {"route": "openai"}}\n',
  );
  expect((await lstat(real)).mode & 0o777).toBe(0o644);
  expect(await settingsRoute(home)).toBe("openai");
  expect(await readdir(dotfiles)).toEqual(["neuve-settings.json"]);
  expect(await readdir(dirname(path))).toEqual(["settings.json"]);
  for (const target of [join(home, "gone.json"), dotfiles]) {
    await rm(path);
    await symlink(target, path);
    await expect(
      writeSetting("review.route", "anthropic", home),
    ).rejects.toBeInstanceOf(SettingsUnreadable);
    expect(await readlink(path)).toBe(target);
  }
  expect(await readFile(real, "utf8")).toContain('"route": "openai"');
});

test("a nested edit touches only the last occurrence of an escaped key", async () => {
  const payload = (effort: string) =>
    '{"version":1,"stack":{"a":[{}, ["]"], "✨"]},"review":{"effort":"low"},"review":{"eff\\u006frt" : "' +
    effort +
    '"}}\r\n';
  const { home, path } = await scratchHome(payload("medium"));
  await writeSetting("review.effort", "high", home);
  expect(await readFile(path, "utf8")).toBe(payload("high"));
  expect(await readSetting("review.effort", home)).toBe("high");
});

test("inserts missing objects in the nearest existing object", async () => {
  const { home, path } = await scratchHome('{"version":1, "search":{ }}\r\n');
  await writeSetting("search.graph.executable", "/bin/graph", home);
  expect(await readFile(path, "utf8")).toBe(
    '{"version":1, "search":{"graph": {"executable": "/bin/graph"} }}\r\n',
  );
});

test("refuses a settings file with invalid UTF-8 bytes", async () => {
  const { home, path } = await scratchHome('{"version":1}');
  const bytes = Buffer.concat([
    Buffer.from('{"version":1,"stack":"'),
    Buffer.from([0xff]),
    Buffer.from('"}\n'),
  ]);
  await writeFile(path, bytes);
  await expect(writeSetting("review.effort", "high", home)).rejects.toThrow(
    "isn't valid JSON",
  );
  expect(await readFile(path)).toEqual(bytes);
});

test("settings reads raw strings and JSON, and a missing key exits quietly", async () => {
  const { home, path } = await scratchHome();
  const ok = { code: 0, stdout: "", stderr: "" };
  expect(await cli(home, "--help")).toMatchObject({
    ...ok,
    stdout: expect.stringContaining("Usage: neuve settings <key> [<value>]"),
  });
  expect(await cli(home, "review.effort")).toEqual({ ...ok, code: 1 });
  expect(await cli(home, "review.effort", "high")).toEqual(ok);
  expect(await readFile(path, "utf8")).toBe(
    '{\n  "version": 1,\n  "review": {\n    "effort": "high"\n  }\n}\n',
  );
  expect(await cli(home, "review.effort")).toEqual({ ...ok, stdout: "high\n" });
  expect(await cli(home, "review.effort", '"medium"')).toEqual(ok);
  expect(await cli(home, "review.effort")).toEqual({
    ...ok,
    stdout: "medium\n",
  });
  expect(await cli(home, "telemetry.enabled", "true")).toEqual(ok);
  expect(await cli(home, "telemetry.enabled")).toEqual({
    ...ok,
    stdout: "true\n",
  });
  expect(await cli(home, "telemetry")).toEqual({
    ...ok,
    stdout: '{"enabled":true}\n',
  });
  expect(await cli(home, "review.route")).toEqual({ ...ok, code: 1 });
});

test("settings prints allowed values and leaves a refused edit untouched", async () => {
  const original = '{"version":1,"review":{"effort":"low"}}\n';
  const { home, path } = await scratchHome(original);
  expect(await cli(home, "review.effort", "nope")).toEqual({
    code: 1,
    stdout: "",
    stderr: "neuve: review.effort: Expected low or medium or high.\n",
  });
  expect(await readFile(path, "utf8")).toBe(original);
});

test("settings edits hybrid preparation in place when the block is complete", async () => {
  const original =
    '{"version":1, "search": { "hybrid": {"device":"cpu","python":"/bin/python","e0":{"snapshot":"/e0"},"reranker":{"snapshot":"/reranker"}, "prepare" : false }}}\n';
  const { home, path } = await scratchHome(original);
  expect(await cli(home, "search.hybrid.prepare", "true")).toEqual({
    code: 0,
    stdout: "",
    stderr: "",
  });
  expect(await readFile(path, "utf8")).toBe(
    '{"version":1, "search": { "hybrid": {"device":"cpu","python":"/bin/python","e0":{"snapshot":"/e0"},"reranker":{"snapshot":"/reranker"}, "prepare" : true }}}\n',
  );
});

test("settings names what hybrid preparation needs and keeps an incomplete edit off disk", async () => {
  const original = '{"version":1,"search":{}}\n';
  const { home, path } = await scratchHome(original);
  const result = await cli(home, "search.hybrid.prepare", "true");
  expect(result).toMatchObject({ code: 1, stdout: "" });
  for (const key of ["device", "python", "e0.snapshot", "reranker.snapshot"])
    expect(result.stderr).toContain("search.hybrid." + key);
  expect(await readFile(path, "utf8")).toBe(original);
});

test("settings hides OTLP header values in every read and on refused or successful writes", async () => {
  const original =
    '{"version":1,"telemetry":{"otlp":{"baseUrl":"https://collector.example","headers":{"Authorization":"old-secret","x-api-key":"another-secret"}}}}\n';
  const { home, path } = await scratchHome(original);
  const headers = '{"Authorization":"<redacted>","x-api-key":"<redacted>"}';
  const otlp =
    '{"baseUrl":"https://collector.example","headers":' + headers + "}";
  for (const [key, output] of [
    ["telemetry", '{"otlp":' + otlp + "}"],
    ["telemetry.otlp", otlp],
    ["telemetry.otlp.headers", headers],
    ["telemetry.otlp.headers.Authorization", "<redacted>"],
  ] as const) {
    expect(await cli(home, key)).toEqual({
      code: 0,
      stdout: output + "\n",
      stderr: "",
    });
  }
  const header = "telemetry.otlp.headers.Authorization";
  const refused = await cli(home, header, '{"secret":"refused-secret"}');
  expect(refused).toEqual({
    code: 1,
    stdout: "",
    stderr: "neuve: " + header + ": Expected string.\n",
  });
  const refusedObject = await cli(
    home,
    "telemetry.otlp",
    '{"baseUrl":"https://collector.example","headers":{"Authorization":"refused-secret"},"refused-secret":true}',
  );
  expect(refusedObject).toEqual({
    code: 1,
    stdout: "",
    stderr: "neuve: telemetry.otlp: Contains an unknown setting.\n",
  });
  expect(await readFile(path, "utf8")).toBe(original);
  expect(await cli(home, header, "new-secret")).toEqual({
    code: 0,
    stdout: "",
    stderr: "",
  });
  expect(await readFile(path, "utf8")).toBe(
    '{"version":1,"telemetry":{"otlp":{"baseUrl":"https://collector.example","headers":{"Authorization":"new-secret","x-api-key":"another-secret"}}}}\n',
  );
});

test("settings hides credentials embedded in an OTLP URL", async () => {
  const { home } = await scratchHome(
    '{"version":1,"telemetry":{"otlp":{"baseUrl":"https://user:secret@collector.example"}}}',
  );
  expect(await cli(home, "telemetry.otlp")).toEqual({
    code: 0,
    stdout: '{"baseUrl":"<redacted>"}\n',
    stderr: "",
  });
});

test("settings hides an OTLP URL with a token in its path", async () => {
  const { home } = await scratchHome(
    '{"version":1,"telemetry":{"otlp":{"baseUrl":"https://collector.example/v1/path-token"}}}',
  );
  expect(await cli(home, "telemetry.otlp.baseUrl")).toEqual({
    code: 0,
    stdout: "<redacted>\n",
    stderr: "",
  });
});

test("Ace changes only the requested option and returns no local paths or credentials", async () => {
  const { home, path } = await scratchHome(
    JSON.stringify({
      version: 1,
      telemetry: {
        otlp: {
          baseUrl: "https://example.com",
          headers: { authorization: "secret" },
        },
      },
      search: {
        hybrid: {
          device: "cpu",
          python: "/bin/sh",
          graph: { executable: "/bin/sh" },
          e0: { snapshot: import.meta.dir },
          reranker: { snapshot: import.meta.dir },
        },
      },
    }),
  );
  const original = JSON.parse(await readFile(path, "utf8"));
  const initial = {
    prepare: false,
    hybridSearch: false,
    deadline: 10,
    hybridAvailable: true,
  };
  expect(await workspaceReviewSettings(undefined, home)).toEqual(initial);
  expect(
    await workspaceReviewSettings(
      { key: "search.hybrid.prepare", value: true },
      home,
    ),
  ).toEqual({ ...initial, prepare: true });
  await workspaceReviewSettings(
    { key: "review.hybridSearch", value: true },
    home,
  );
  await workspaceReviewSettings({ key: "review.deadline", value: 16 }, home);
  expect(await workspaceReviewSettings(undefined, home)).toEqual({
    ...initial,
    prepare: true,
    hybridSearch: true,
    deadline: 16,
  });
  original.search.hybrid.prepare = true;
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
    ...original,
    review: { hybridSearch: true, deadline: 16 },
  });
  await writeSetting("search.hybrid.python", join(home, "missing"), home);
  expect(
    await workspaceReviewSettings(
      { key: "review.hybridSearch", value: false },
      home,
    ),
  ).toEqual({
    ...initial,
    prepare: true,
    deadline: 16,
    hybridAvailable: false,
  });
  expect(
    (
      await workspaceReviewSettings(
        { key: "search.hybrid.prepare", value: false },
        home,
      )
    ).prepare,
  ).toBe(false);
});

test("missing setup and invalid values cannot enable hybrid work or damage a settings file", async () => {
  const { home, path } = await scratchHome();
  expect(await workspaceReviewSettings(undefined, home)).toEqual({
    prepare: false,
    hybridSearch: false,
    deadline: 10,
    hybridAvailable: false,
  });
  for (const key of ["search.hybrid.prepare", "review.hybridSearch"] as const)
    await expect(
      workspaceReviewSettings({ key, value: true }, home),
    ).rejects.toThrow("Configure search.hybrid");
  for (const value of [9, 31, 10.5])
    await expect(
      workspaceReviewSettings({ key: "review.deadline", value }, home),
    ).rejects.toThrow("10 to 30");
  expect(await Bun.file(path).exists()).toBe(false);
  await writeSetting("review.deadline", 20, home);
  await writeFile(path, "private malformed data");
  await expect(workspaceReviewSettings(undefined, home)).rejects.toThrow(
    /^Check your Neuve settings file and its permissions with neuve settings review.deadline, then try again\.$/,
  );
  await expect(
    workspaceReviewSettings({ key: "review.deadline", value: 15 }, home),
  ).rejects.toThrow("Check your Neuve settings");
  expect(await readFile(path, "utf8")).toBe("private malformed data");
});

test("concurrent Ace saves retain both changes and a refusal leaves later saves usable", async () => {
  const { home } = await scratchHome(
    '{"version":1,"review":{"hybridSearch":true}}',
  );
  await Promise.all([
    workspaceReviewSettings({ key: "review.deadline", value: 23 }, home),
    workspaceReviewSettings({ key: "review.hybridSearch", value: false }, home),
  ]);
  expect(await workspaceReviewSettings(undefined, home)).toMatchObject({
    deadline: 23,
    hybridSearch: false,
  });
  await expect(
    workspaceReviewSettings({ key: "review.deadline", value: 9 }, home),
  ).rejects.toThrow("10 to 30");
  expect(
    (await workspaceReviewSettings({ key: "review.deadline", value: 16 }, home))
      .deadline,
  ).toBe(16);
});
