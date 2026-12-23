// Count actual Git launches: concurrent listings share probes and empty folders remain fresh.
import './fixtures/memory-secrets';
import { expect, test, spyOn } from 'bun:test';
import { statSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as tailnet from '../src/tailnet';
import { config } from '../src/host-config';
// Project probing is independent of this machine's external tailnet account.
const identity = spyOn(tailnet, 'identity').mockReturnValue({});
const { checkout, pickFolder } = await import('../src/projects');
identity.mockRestore();

test.skipIf(process.platform !== 'darwin' || statSync('/dev/console', { throwIfNoEntry: false })?.uid !== process.getuid?.())('one system prompt can only update the control that opened it and distinguishes cancellation from failure', async () => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "pick 'quoted' folder ")));
  const launch = Bun.spawn;
  const replies = [['/usr/bin/printf', '%s/\\n', folder], ['/usr/bin/printf', '\\n'], ['/usr/bin/false']];
  const spawn = spyOn(Bun, 'spawn').mockImplementation((command, options) => {
    if (!Array.isArray(command) || command[0] !== '/usr/bin/osascript') throw new Error('Expected the system picker');
    expect(command[2]).not.toContain(folder);
    expect(command.at(-1)).toBe(folder);
    return launch(replies.shift()!, options);
  });
  try {
    const choices = await Promise.all([pickFolder(folder), pickFolder(folder)]);
    expect(choices.filter(Boolean)).toEqual([folder]);
    expect(choices).toContain(null);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(await pickFolder(folder)).toBeNull();
    await expect(pickFolder(folder)).rejects.toThrow('system folder picker');
    await expect(pickFolder(folder, AbortSignal.abort(new Error("closed")))).rejects.toThrow("closed");
    expect(spawn).toHaveBeenCalledTimes(3);
  } finally {
    spawn.mockRestore();
    await rm(folder, { recursive: true });
  }
});

test.skipIf(process.platform !== 'linux')('a Linux controller can pick a folder or cancel, and falls back only if the display is unreachable', async () => {
  const { environment, hosted } = config;
  config.hosted = true;
  config.environment = { DISPLAY: ':1' };
  const which = spyOn(Bun, 'which').mockImplementation(name => name === 'zenity' ? '/usr/bin/zenity' : null);
  const launch = Bun.spawn;
  const replies = [
    ['/usr/bin/printf', '/\\n'],
    ['/bin/false'],
    ['/bin/sh', '-c', 'echo "Gtk-WARNING: cannot open display: :1" >&2; exit 1'],
  ];
  const spawn = spyOn(Bun, 'spawn').mockImplementation((command, options) => {
    expect(command).toEqual(['/usr/bin/zenity', '--file-selection', '--directory', '--filename=/']);
    return launch(replies.shift()!, options);
  });
  try {
    expect(await pickFolder('/')).toBe('/');
    expect(await pickFolder('/')).toBeNull();
    expect(await pickFolder('/')).toBe(false);
  } finally {
    spawn.mockRestore();
    which.mockRestore();
    config.environment = environment;
    config.hosted = hosted;
  }
});

test('cold checkouts share Git probes, cache commits, and recheck empty folders', async () => {
  const root = await mkdtemp(join(tmpdir(), 'checkout-shared-'));
  const other = await mkdtemp(join(tmpdir(), 'checkout-other-'));
  const spawn = spyOn(Bun, 'spawn');
  try {
    const [a, b, c] = await Promise.all([
      checkout(root),
      checkout(root),
      checkout(other),
    ]);
    expect(a).toBe(b);
    expect(c.root).toBe(other);
    expect(a.commit).toBe(false);
    expect(
      spawn.mock.calls.filter(
        ([args]) => Array.isArray(args) && args[0] === 'git'
      )
    ).toHaveLength(6);
    const init = Bun.spawnSync(['git', '-C', root, 'init', '--quiet']);
    expect(init.exitCode).toBe(0);
    const commit = Bun.spawnSync([
      'git',
      '-C',
      root,
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--allow-empty',
      '--quiet',
      '-m',
      'fixture',
    ]);
    expect(commit.exitCode).toBe(0);
    expect((await checkout(root)).commit).toBe(true);
    expect((await checkout(root)).commit).toBe(true);
    expect(
      spawn.mock.calls.filter(
        ([args]) => Array.isArray(args) && args[0] === 'git'
      )
    ).toHaveLength(9);
  } finally {
    spawn.mockRestore();
    await Promise.all([
      rm(root, { recursive: true, force: true }),
      rm(other, { recursive: true, force: true }),
    ]);
  }
}, 60000);
