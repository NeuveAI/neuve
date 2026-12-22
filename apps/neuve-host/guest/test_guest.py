"""Refusals before boot must leave the controller and every other disk untouched."""

from contextlib import chdir
import hashlib
from pathlib import Path
import shlex
import tempfile
import unittest
from unittest.mock import patch

import guest


class Isolation(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve() / "with spaces,state" / "isolates"
        prefix = hashlib.sha256(b"channel").hexdigest()[:12]
        self.name = f"neuve-{prefix}-2"
        self.path = self.root / "guests" / self.name
        self.path.mkdir(parents=True)
        self.spec = {
            "channel": "channel", "name": self.name, "chat": 2, "memory": "8G", "mounts": [],
        }
        skills = self.root.parent / "skills"
        mirror = self.root / "mirrors" / f"{self.name}.git"
        for source, target in [(mirror, "/neuve/mirror"), (self.root / "server", "/neuve/server"),
                               (skills, str(skills))]:
            source.mkdir(parents=True)
            self.spec["mounts"].append({"source": str(source), "target": target})

    def test_only_the_assigned_disk_and_read_only_exports(self):
        mounts = guest.shares(self.root, self.name, self.spec)
        args = guest.qemu(self.path, mounts, 9, 10)
        self.assertIn("q35,accel=kvm", args)
        self.assertEqual(args[args.index("-nic") + 1], "none")
        exports = [args[i + 1] for i, flag in enumerate(args) if flag == "-virtfs"]
        self.assertEqual(len(exports), 4)
        for export in exports:
            self.assertIn("spaces,,state", export)
            self.assertTrue(export.endswith(",readonly=on"))
        for substitute in [self.root, self.root.parent, self.path]:
            self.spec["mounts"][0]["source"] = str(substitute)
            with self.assertRaises(ValueError):
                guest.shares(self.root, self.name, self.spec)

    def test_rejects_changed_ownership_and_symlinked_export(self):
        with self.assertRaises(ValueError):
            guest.shares(self.root, self.name, dict(self.spec, chat=1))
        mirror = Path(self.spec["mounts"][0]["source"])
        mirror.rmdir()
        mirror.symlink_to(self.path, target_is_directory=True)
        with self.assertRaises(ValueError):
            guest.shares(self.root, self.name, self.spec)

    def test_other_runtimes_and_paths_never_remove_a_disk(self):
        for mode, name in [("tcg", self.name), ("kvm", "../" + self.name), ("kvm", ".")]:
            with self.assertRaises(ValueError):
                guest.run([str(self.root), mode, "remove", name])
            self.assertTrue(self.path.is_dir())

    def test_argv_is_data_and_a_closed_master_cannot_retry_over_the_network(self):
        folder = "/clone's path; exit 1"
        command = ["printf", "%s", "$(id)\n\"'"]
        with chdir(self.root), patch("os.execv") as launch:
            guest.run([str(self.root), "kvm", "exec", "-i", "-w", folder, self.name, *command])
            self.assertEqual(Path.cwd(), self.path)
        executable, argv = launch.call_args.args
        self.assertEqual(executable, "/usr/bin/ssh")
        self.assertIn("-oProxyCommand=false", argv)
        self.assertEqual(shlex.split(argv[-1]), ["cd", "--", folder, "&&", "exec", *command])


if __name__ == "__main__":
    unittest.main()
