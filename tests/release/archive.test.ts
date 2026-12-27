// Why: the archive is what a friend runs, built natively on the host. These cases build it once
// with the real CLI build and check what it must hold (the CLI stamped with the version, the engine,
// the workers, release.json with the commit and Graph revision, the review desk and the neuve skill
// at that same version, and the notices with every license they name and every package compiled in), then install it into a
// scratch home and run neuve with neither Bun nor Go on PATH. Set NEUVE_RELEASE_ARCHIVE to check an
// archive built elsewhere (for example by a release dry run) instead of building one.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  copyFile,
  mkdir,
  readdir,
  readFile,
  realpath,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { installManifestSchema } from "../../apps/neuve-cli/src/install-manifest.ts";
import { releaseSchema } from "../../apps/neuve-cli/src/release-metadata.ts";
import { readDeskMetadata } from "../../apps/neuve-cli/src/review-desk-config.ts";
import { readSharedSkill } from "../../apps/neuve-cli/src/skill-bundle.ts";
import { closeChild } from "../../apps/neuve-cli/src/workspace-child.ts";
import { pushCommand } from "../../apps/neuve-host/src/door.ts";
import { buildArchive } from "../../scripts/release/build.ts";
import { writeChecksums } from "../../scripts/release/checksums.ts";
import { relativeLinks } from "../../scripts/release/notices.ts";
import {
  fullLicences,
  licenceRowProblems,
} from "../../scripts/release/licence-text.ts";
import {
  ACE_ASSET,
  ASSET,
  TARGET,
  announcement,
  install,
  installedTools,
  removeAllScratch,
  root,
  run,
  scratch,
  scratchDirectory,
  workspaceAnnouncement,
  type Scratch,
} from "./release-fixture.ts";

const engine = join(root, "apps/neuve-graph/entire-graph");
const available =
  !!process.env.NEUVE_RELEASE_ARCHIVE || (await Bun.file(engine).exists());
const VERSION = "0.1.0-test.archive";
const NAME = `neuve-${TARGET}`;

let archive: string;
let aceArchive: string;
let sums: string;
let extracted: string;
let members: Array<string>;

const git = (...args: Array<string>) =>
  Bun.spawnSync(["git", ...args], { cwd: root, stdout: "pipe" })
    .stdout.toString()
    .trim();

afterAll(removeAllScratch, 60_000);

test("the workspace readiness record can follow text and span output chunks", async () => {
  const stdout = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        Buffer.from('Neuve starting\n{"event":"start"}\n{"neuve-'),
      );
      controller.enqueue(
        Buffer.from(
          'host":"ready","web":"http://127.0.0.1:1234/","url":"ws://127.0.0.1:1235/","tokenFile":"host.token","repository":"project","pid":123}\n',
        ),
      );
      controller.close();
    },
  });
  expect((await announcement(stdout, workspaceAnnouncement)).web).toBe(
    "http://127.0.0.1:1234/",
  );
  await expect(announcement(stdout, workspaceAnnouncement)).rejects.toThrow(
    "before announcing readiness",
  );
});

test("rejects cross compilation before writing a release", async () => {
  const target = TARGET === "linux-x64" ? "linux-arm64" : "linux-x64";
  await expect(
    buildArchive({ version: VERSION, out: root, target }),
  ).rejects.toThrow("needs a native host");
});

// A complete archive can still fail at startup when the checkout and build tools are gone.
async function checkInstalledPage(
  command: string[],
  cwd: string,
  env: Scratch["env"],
) {
  const child = Bun.spawn(command, {
    cwd,
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
    timeout: 60_000,
    killSignal: "SIGKILL",
  });
  try {
    const address = await announcement(child.stdout, (line) =>
      command[1] === "workspace"
        ? workspaceAnnouncement(line)?.web
        : /^Review desk: (.+)$/.exec(line)?.[1],
    );
    expect(address).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//);
    const response = await fetch(address, {
      signal: AbortSignal.timeout(10_000),
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("Neuve");
  } finally {
    await closeChild(child);
  }
}

describe.skipIf(!available)("the native release archive", () => {
  beforeAll(async () => {
    const out = await scratchDirectory("neuve-archive-");
    if (process.env.NEUVE_RELEASE_ARCHIVE)
      archive = resolve(process.env.NEUVE_RELEASE_ARCHIVE);
    else
      // Actions provides an engine built once with the release flags, including -trimpath.
      // Local runs still build the release engine here.
      archive = (
        await buildArchive({
          version: VERSION,
          out,
          ...(process.env.GITHUB_ACTIONS === "true" ? { graph: engine } : {}),
        })
      ).archive;
    const assets = join(out, "assets");
    await mkdir(assets);
    aceArchive = join(assets, ACE_ASSET);
    await copyFile(join(dirname(archive), ACE_ASSET), aceArchive);
    await copyFile(archive, join(assets, ASSET));
    await writeChecksums(assets);
    sums = join(assets, "SHA256SUMS");
    archive = join(assets, ASSET);
    extracted = join(out, "extracted");
    await mkdir(extracted);
    expect(
      Bun.spawnSync(["tar", "-xzf", archive, "-C", extracted]).exitCode,
    ).toBe(0);
    members = Bun.spawnSync(["tar", "-tzf", archive], { stdout: "pipe" })
      .stdout.toString()
      .trim()
      .split("\n");
  }, 900_000);

  const inside = (path: string) => join(extracted, NAME, path);

  test("holds the CLI, engine, workers, release record, desk, skill and notices", async () => {
    for (const path of [
      "bin/neuve",
      "lib/neuve/entire-graph",
      "lib/neuve/semantic/worker.py",
      "lib/neuve/semantic/reranker_worker.py",
      "lib/neuve/release.json",
      "lib/neuve/install.json.in",
      "lib/neuve/desk/desk.json",
      "lib/neuve/desk/server/server.js",
      "share/neuve/skills/manifest.json",
      "share/neuve/skills/neuve/SKILL.md",
      "share/neuve/notices/THIRD_PARTY_NOTICES.md",
    ])
      expect(members).toContain(`${NAME}/${path}`);
    expect(members.every((member) => member.startsWith(`${NAME}/`))).toBe(true);
    expect(members.some((member) => /(^|\/)\._/.test(member))).toBe(false);
    expect(members).toContain(`${NAME}/share/neuve/notices/LICENSE`);
    expect(members).toContain(
      `${NAME}/share/neuve/notices/apps/neuve-graph/LICENSE`,
    );
    const release = releaseSchema.parse(
      JSON.parse(await readFile(inside("lib/neuve/release.json"), "utf8")),
    );
    expect(TARGET).toBe(release.target);
    expect(release).not.toHaveProperty("terms");
    const version = release.version;
    if (
      !process.env.NEUVE_RELEASE_ARCHIVE ||
      process.env.GITHUB_ACTIONS === "true"
    ) {
      if (!process.env.NEUVE_RELEASE_ARCHIVE) expect(version).toBe(VERSION);
      if (process.env.GITHUB_ACTIONS) expect(release.dirty).toBe(false);
      expect(release.commit).toBe(git("rev-parse", "HEAD"));
      expect(release.graphRevision).toBe(
        git("ls-tree", "HEAD", "apps/neuve-graph").split(/\s+/)[2] ?? "",
      );
    }
    const reported = await run([inside("bin/neuve"), "--version"], {
      PATH: "/usr/bin:/bin",
    });
    expect(reported.stdout).toBe(`neuve ${version}\n`);
    const manifest = installManifestSchema.parse(
      JSON.parse(await readFile(inside("lib/neuve/install.json.in"), "utf8")),
    );
    expect(manifest.graph.workspaceRevision).toBe(release.graphRevision);
    expect(manifest).not.toHaveProperty("parser");
    // One version: the CLI's, the skill's metadata.version and desk.json's all agree.
    const skill = await readSharedSkill(inside("share/neuve/skills"));
    expect(skill.version).toBe(version);
    const entry = skill.files.find((file) => file.path === "SKILL.md");
    expect(new TextDecoder().decode(entry?.bytes)).toContain(
      `version: "${version}"`,
    );
    expect((await readDeskMetadata(inside("lib/neuve/desk"))).version).toBe(
      version,
    );
    expect(release.files).toContain("lib/neuve/desk");
    expect(manifest.skills?.version).toBe(version);
    expect(manifest.skills?.path).toBe("@NEUVE_PREFIX@/share/neuve/skills");
    // The release's help leaves out the workspace, which isn't part of it.
    const help = await run([inside("bin/neuve"), "--help"], {
      PATH: "/usr/bin:/bin",
    });
    expect(help.stdout).toContain("review desk");
    expect(help.stdout).not.toContain("workspace [--profile");
  });

  // The runner can have a newer libc than the oldest version accepted by the installer.
  test.skipIf(process.platform !== "linux")(
    "both binaries work within the glibc 2.34 symbol versions",
    async () => {
      for (const path of ["bin/neuve", "lib/neuve/entire-graph"]) {
        const versions = await run(
          ["readelf", "--version-info", inside(path)],
          {
            PATH: "/usr/bin:/bin",
            LC_ALL: "C",
          },
        );
        expect(versions.code, versions.stderr).toBe(0);
        const requirements = [
          ...versions.stdout.matchAll(/Name: GLIBC_(\d+)\.(\d+)/g),
        ];
        expect(requirements.length, path).toBeGreaterThan(0);
        for (const [symbol, major, minor] of requirements) {
          expect(Number(major), `${path}: ${symbol}`).toBe(2);
          expect(Number(minor), `${path}: ${symbol}`).toBeLessThanOrEqual(34);
        }
      }
    },
  );

  // Why: the archive goes to other machines, so no member, binary or text, may name the build
  // machine's folders or account: the checkout, the temporary folder, the home folder, the user.
  test("no member names the build machine's checkout, temporary folder, home or user", async () => {
    const user = userInfo().username;
    // Every compiled CLI carries Bun's runtime, whose own build paths can name a CI account (GitHub's
    // runners build Bun as "runner"). A needle that Bun's executable already holds isn't ours.
    const runtime = await readFile(process.execPath);
    const needles = [
      root,
      await realpath(root),
      tmpdir(),
      await realpath(tmpdir()),
      homedir(),
      `/${user}/`,
    ].filter((needle) => needle.length > 2 && !runtime.includes(needle));
    const found: Array<string> = [];
    const visit = async (folder: string): Promise<void> => {
      for (const entry of await readdir(folder, { withFileTypes: true })) {
        const path = join(folder, entry.name);
        if (entry.isDirectory()) await visit(path);
        else if (entry.isFile()) {
          const bytes = await readFile(path);
          for (const needle of needles)
            if (bytes.includes(needle))
              found.push(`${path.slice(extracted.length + 1)}: ${needle}`);
        }
      }
    };
    await visit(extracted);
    expect(found).toEqual([]);
  });

  test("its notices name the Graph revision it was built from, and every link resolves inside it", async () => {
    const release = releaseSchema.parse(
      JSON.parse(await readFile(inside("lib/neuve/release.json"), "utf8")),
    );
    const notices = inside("share/neuve/notices");
    const text = await readFile(
      join(notices, "THIRD_PARTY_NOTICES.md"),
      "utf8",
    );
    expect(text).toContain(`pins Neuve Graph at \`${release.graphRevision}\``);
    expect(text.toLowerCase()).not.toContain("private preview");
    // No stale pin from an earlier copy of the notices.
    for (const stale of ["3ca479ef", "1fe686f4"])
      expect(text).not.toContain(stale);
    expect(text).toContain(
      "Neuve's own code is under the MIT license in [LICENSE](LICENSE): the repository's root `LICENSE`, which a release archive carries beside this file in `share/neuve/notices/`.",
    );
    const links = relativeLinks(text);
    expect(links.length).toBeGreaterThan(40);
    for (const link of links)
      expect(await Bun.file(join(notices, link)).exists(), link).toBe(true);
    for (const required of [
      "apps/neuve-graph/LICENSE",
      "apps/neuve-graph/internal/sem/grammars/perl/bsearch.h",
      "apps/desktop/licenses/bun.md",
      "packages/harness/src/linguist/NOTICE",
    ])
      expect(links).toContain(required);
    // The packages compiled in, each with its license file.
    for (const pattern of [
      /\| effect \| 4\.0\.0 \| MIT \| \[LICENSE\]\(bundled\/npm\/effect@4\.0\.0\/LICENSE\) \|/,
      /\| zod \| [0-9.]+ \| MIT \|/,
      /\| Go \| go1\.[0-9.]+ \| BSD-3-Clause \|/,
      /\| github\.com\/smacker\/go-tree-sitter \|/,
    ])
      expect(text).toMatch(pattern);
    expect(text).toContain("- [services/NOTICE](services/NOTICE)");
    const bundled = await readdir(join(notices, "bundled/npm"), {
      recursive: true,
    });
    expect(bundled.length).toBeGreaterThan(50);
    // Every compiled-in package carries a license text, its own or the stored upstream one.
    expect(text).not.toContain("none in the package");
    for (const name of [
      "@earendil-works/chord@1.0.0",
      "@earendil-works/pi-ai@1.0.0",
      "@earendil-works/pi-durable@1.0.0",
      "standardwebhooks@1.1.1",
    ]) {
      expect(
        await Bun.file(join(notices, "bundled/npm", name, "LICENSE")).exists(),
        name,
      ).toBe(true);
      expect(
        await Bun.file(
          join(notices, "bundled/npm", name, "source.json"),
        ).exists(),
        name,
      ).toBe(true);
    }
    // Neuve's MIT licence, with its holder, and the exceptions' own texts, as shipped.
    const license = await readFile(join(notices, "LICENSE"), "utf8");
    expect(license).toBe(await readFile(join(root, "LICENSE"), "utf8"));
    expect(license).toContain("Copyright (c) 2026 Neuve AI");
    expect(fullLicences(license)).toEqual(["MIT"]);
    const diffs = join(notices, "packages/diffs");
    expect(
      fullLicences(await readFile(join(diffs, "LICENSE.md"), "utf8")),
    ).toContain("Apache-2.0");
    const notice = await readFile(join(diffs, "NOTICE.md"), "utf8");
    expect(notice.replace(/\s+/g, " ")).toContain(
      "are distributed under the same Apache-2.0 license.",
    );
    const bun = join(notices, "bundled/bun");
    expect(
      await readFile(join(bun, "oven-sh__bun/LICENSE.md"), "utf8"),
    ).toContain(
      "Bun statically links JavaScriptCore (and WebKit) which is LGPL-2 licensed.",
    );
    expect(
      fullLicences(
        await readFile(
          join(bun, "oven-sh__webkit/Source__JavaScriptCore__COPYING.LIB"),
          "utf8",
        ),
      ),
    ).toContain("LGPL-2.0-only");
    // Every shipped Bun text is the one fetched upstream, byte for byte.
    const manifest = JSON.parse(
      await readFile(join(bun, "manifest.json"), "utf8"),
    ) as { entries: Array<string> };
    expect(manifest.entries.length).toBeGreaterThan(80);
    for (const slug of manifest.entries) {
      const source = JSON.parse(
        await readFile(join(bun, slug, "source.json"), "utf8"),
      ) as {
        files: Array<{ name: string; sha256: string }>;
      };
      for (const file of source.files)
        expect(
          new Bun.CryptoHasher("sha256")
            .update(await readFile(join(bun, slug, file.name)))
            .digest("hex"),
          `${slug}/${file.name}`,
        ).toBe(file.sha256);
    }
    // No row says a component is under a licence its shipped text isn't (no non-MIT part called MIT).
    const shippedText = async (target: string) =>
      (await Bun.file(join(notices, target)).exists())
        ? readFile(join(notices, target), "utf8")
        : undefined;
    expect(await licenceRowProblems(text, shippedText)).toEqual([]);
  });

  test("the Ace archive ships the browser app and the notices for the same release", async () => {
    const note = join(`neuve-ace-${TARGET}`, "lib/neuve/ace");
    const readPart = (...path: string[]) =>
      run(["tar", "-xOzf", aceArchive, join(note, ...path)], {
        PATH: "/usr/bin:/bin",
      });
    const version = releaseSchema.parse(
      await Bun.file(inside("lib/neuve/release.json")).json(),
    ).version;
    expect(await readPart("version")).toMatchObject({
      code: 0,
      stdout: `${version}\n`,
    });
    const html = await readPart("app/index.html");
    expect(html.code).toBe(0);
    expect(html.stdout).toContain("/assets/");
    const notices = await readPart("notices/THIRD_PARTY_NOTICES.md");
    expect(notices.code).toBe(0);
    expect(notices.stdout).toContain("under the [MIT license](LICENSE)");
    expect(notices.stdout).toContain("| react |");
    // The diff engine is compiled from this repository, and its license travels with every copy.
    expect(notices.stdout).toContain("(packages/diffs/LICENSE.md)");
    expect(notices.stdout).toContain("| tailwindcss |");
    expect(
      members.some((member) => member.startsWith(`${NAME}/lib/neuve/ace/`)),
    ).toBe(false);
  });

  async function installInScratchHome() {
    const context: Scratch = await scratch();
    const home = context.home;
    context.env = {
      ...context.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      XDG_CONFIG_HOME: join(home, ".config"),
      XDG_DATA_HOME: join(home, ".local/share"),
      XDG_STATE_HOME: join(home, ".local/state"),
      XDG_CACHE_HOME: join(home, ".cache"),
      NEUVE_BUDGET_DIRECTORY: join(home, "budget"),
      ENTIRE_GRAPH_SERVICE: "off",
    };
    const tools = await installedTools(join(context.directory, "tools"));
    context.env = { ...context.env, PATH: tools };
    for (const tool of ["bun", "go"])
      expect(
        (
          await run(
            ["/bin/sh", "-c", `command -v ${tool} || echo none`],
            context.env,
          )
        ).stdout.trim(),
      ).toBe("none");
    const installed = await install(context, {
      directory: "",
      archive,
      sums,
      version: VERSION,
    });
    expect(installed.code, installed.output).toBe(0);
    return { context, cli: join(await realpath(context.prefix), "bin/neuve") };
  }

  // Why: source tests have the door's check on disk, so only the installed release shows whether its door takes a push.
  test("the installed door takes a push only to the chat's own ref", async () => {
    const { context, cli } = await installInScratchHome();
    const clone = join(context.directory, "clone");
    const repository = join(context.directory, "door.git");
    const env = {
      ...context.env,
      GIT_AUTHOR_NAME: "agent",
      GIT_AUTHOR_EMAIL: "agent@isolate.invalid",
      GIT_COMMITTER_NAME: "agent",
      GIT_COMMITTER_EMAIL: "agent@isolate.invalid",
    };
    async function git(...args: string[]) {
      const result = await run(["git", ...args], env, {
        cwd: context.directory,
      });
      expect(result.code, result.output).toBe(0);
      return result.stdout.trim();
    }
    await git("init", "--quiet", "--initial-branch=main", clone);
    await git("-C", clone, "commit", "--quiet", "--allow-empty", "-m", "first");
    const head = await git("-C", clone, "rev-parse", "HEAD");

    async function push(chat: string) {
      const pusher = Bun.spawn(pushCommand(chat), {
        cwd: clone,
        env,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
      const door = Bun.spawn([cli, "workspace", "door", repository, "chat-1"], {
        cwd: context.directory,
        env,
        stdin: pusher.stdout,
        stdout: "pipe",
        stderr: "pipe",
      });
      const doorError = new Response(door.stderr).text();
      const pushError = new Response(pusher.stderr).text();
      for await (const chunk of door.stdout) {
        pusher.stdin.write(chunk);
        await pusher.stdin.flush();
      }
      await pusher.stdin.end();
      const stderr = await pushError;
      const message = `Door: ${await doorError}\nPusher: ${stderr}`;
      expect(await door.exited, message).toBe(0);
      return { code: await pusher.exited, stderr, message };
    }

    const accepted = await push("chat-1");
    expect(accepted.code, accepted.message).toBe(0);
    const refused = await push("chat-2");
    expect(refused.code, refused.message).not.toBe(0);
    expect(refused.stderr, refused.message).toContain(
      "The door takes no push to refs/neuve/agents/chat-2.",
    );
    const refs = await run(["git", "show-ref"], env, { cwd: repository });
    expect(refs, `${accepted.message}\n${refused.message}`).toMatchObject({
      code: 0,
      stdout: `${head} refs/neuve/agents/chat-1\n`,
    });
  }, 180_000);

  test("sets up the installed desk and starts optional Ace without Bun or Go on PATH", async () => {
    const { context, cli } = await installInScratchHome();
    const repository = join(context.directory, "repository");
    await mkdir(repository);
    for (const argv of [
      ["git", "init", "--quiet"],
      ["git", "config", "user.name", "Release test"],
      ["git", "config", "user.email", "release@example.test"],
    ])
      expect((await run(argv, context.env, { cwd: repository })).code).toBe(0);
    await writeFile(
      join(repository, "example.ts"),
      "export function answer() { return 42; }\n",
    );
    expect(
      (await run(["git", "add", "."], context.env, { cwd: repository })).code,
    ).toBe(0);
    expect(
      (
        await run(["git", "commit", "--quiet", "-m", "fixture"], context.env, {
          cwd: repository,
        })
      ).code,
    ).toBe(0);
    const refused = await run([cli, "workspace"], context.env, {
      cwd: repository,
    });
    expect(refused.code, refused.output).toBe(1);
    expect(refused.stderr).toContain(
      "curl -fsSL https://neuve.ai/install.sh | sh -s -- --with ace",
    );
    const setup = await run([cli, "setup", "--repo", repository], context.env, {
      cwd: repository,
    });
    // On a failure, show the engine's own record of why, which setup names but doesn't print.
    const observation = await readFile(
      join(repository, ".git/neuve/setup/initial-index.json"),
      "utf8",
    ).catch(() => "");
    try {
      expect(setup.code, `${setup.output}\n${observation}`).toBe(0);
      await checkInstalledPage(
        [cli, "review", "desk", "--port", "0"],
        repository,
        context.env,
      );
    } finally {
      await run([cli, "worker", "stop", "--repo", repository], context.env, {
        cwd: repository,
      });
    }
    const withAce = await install(
      context,
      { directory: "", archive, sums, version: VERSION },
      ["--with", "ace", "--ace-archive", aceArchive],
    );
    expect(withAce.code, withAce.output).toBe(0);
    const channels = await run(
      [cli, "ace", "ls"],
      { ...context.env, USER: "release-test" },
      { cwd: repository },
    );
    expect(channels).toMatchObject({
      code: 0,
      stdout: "NAME\tID\tSTATE\tMODEL\tPROJECT\n",
    });
    context.env.PATH = `${dirname(cli)}:${context.env.PATH}`;
    const invoke = async (args: string[], code = 0) => {
      const result = await run(args, context.env, { cwd: repository });
      expect(result.code, result.output).toBe(code);
      return result.stdout.trim();
    };
    try {
      await checkInstalledPage(
        [
          cli,
          "workspace",
          "--loopback",
          "--repo",
          repository,
          "--web-port",
          "0",
          "--user",
          "release-test",
        ],
        repository,
        context.env,
      );
      await invoke([cli, "setup", "hooks"]);
      for (const hook of ["post-commit", "post-rewrite"])
        expect(
          await Bun.file(join(repository, ".git/hooks", hook)).exists(),
        ).toBe(true);
      const doctor = JSON.parse(await invoke([cli, "doctor", "--json"], 1));
      for (const check of [
        "Graph engine",
        "review desk",
        "Ace's coding app",
        "setup",
        "offline Git reads",
      ])
        expect(doctor.checks).toContainEqual(
          expect.objectContaining({ check, status: "ok" }),
        );
      expect(doctor.checks).toContainEqual(
        expect.objectContaining({ check: "sign-in", status: "missing" }),
      );
      const accounts = JSON.parse(
        await invoke([cli, "auth", "list", "--json"]),
      );
      for (const name of ["anthropic", "chatgpt", "claude", "codex"])
        expect(accounts).toContainEqual(expect.objectContaining({ name }));

      const revision = await invoke(["git", "rev-parse", "HEAD"]);
      const query = await invoke([
        cli,
        "query",
        "--revision",
        revision,
        "--question",
        "answer",
        "--refresh-cache",
      ]);
      const result = JSON.parse(query);
      expect(result.source.revision).toBe(revision);
      expect(result.retrieval.status).toBe("ok");
      expect(result.retrieval.candidates).toContainEqual(
        expect.objectContaining({
          source: expect.objectContaining({ path: "example.ts" }),
        }),
      );

      // Both workers must reject an unrelated snapshot before loading any optional ML libraries.
      if (process.platform === "linux") {
        for (const name of ["worker.py", "reranker_worker.py"]) {
          const script = join(context.prefix, "lib/neuve/semantic", name);
          const failure = await invoke(
            ["python3", "-I", script, "--snapshot", repository],
            1,
          );
          expect(JSON.parse(failure)).toEqual({
            kind: "fatal",
            reason: "wrong-model-revision",
          });
        }
      }
    } finally {
      await invoke([cli, "worker", "stop"]);
    }
  }, 300_000);
});
