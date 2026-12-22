"""Refusals before boot must leave the controller and every other disk untouched."""

from contextlib import chdir, redirect_stdout
import errno
import hashlib
import io
import json
import os
from pathlib import Path
import shlex
import signal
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

    def test_storage_moves_only_guest_disks_and_rejects_replaced_or_shared_folders(self):
        storage = self.root.parent / "private storage"
        storage.mkdir(mode=0o700)
        command = [str(self.root), "kvm", "--storage", str(storage)]
        external = storage / "guests" / self.name
        external.mkdir(parents=True)
        (external / "machine.json").write_text(json.dumps(dict(self.spec, user=guest.USER)))
        (external / "disk.qcow2").write_bytes(b"selected")
        (self.path / "disk.qcow2").write_bytes(b"original")
        with redirect_stdout(io.StringIO()) as output:
            guest.run(command + ["list", "channel"])
        self.assertEqual(json.loads(output.getvalue())[0]["configuration"]["id"], self.name)
        with chdir(external), patch.dict(os.environ, NEUVE_GUEST_ROOT=str(self.root)):
            with patch.object(guest.socket, "socketpair", side_effect=RuntimeError("ready for QEMU")):
                with self.assertRaisesRegex(RuntimeError, "ready for QEMU"):
                    guest.boot()
            with patch.dict(os.environ, NEUVE_GUEST_ROOT=str(storage)), self.assertRaises(ValueError):
                guest.boot()
        storage.chmod(0o755)
        with self.assertRaises(ValueError):
            guest.run(command + ["remove", self.name])
        storage.chmod(0o700)
        link = storage.parent / "link"
        link.symlink_to(storage)
        with self.assertRaises(ValueError):
            guest.run([*command[:-1], str(link), "remove", self.name])
        guest.run(command + ["remove", self.name])
        self.assertFalse(external.exists())
        self.assertEqual((self.path / "disk.qcow2").read_bytes(), b"original")

    def test_other_runtimes_and_paths_never_remove_a_disk(self):
        for mode, name in [("tcg", self.name), ("kvm", "../" + self.name), ("kvm", ".")]:
            with self.assertRaises(ValueError):
                guest.run([str(self.root), mode, "remove", name])
            self.assertTrue(self.path.is_dir())

    def test_old_disks_can_be_inventoried_and_stopped_but_never_started_executed_or_removed(self):
        command = [str(self.root), "kvm"]
        disk = self.path / "disk.qcow2"
        disk.write_bytes(b"only copy")
        for spec in (self.spec, dict(self.spec, user="root")):
            (self.path / "machine.json").write_text(json.dumps(spec))
            with redirect_stdout(io.StringIO()) as output:
                guest.run([*command, "list", "channel"])
            self.assertEqual(json.loads(output.getvalue())[0]["status"]["state"], "stopped")
            guest.run([*command, "stop", self.name])
            with patch.object(guest, "start") as launch, patch("os.execv") as execute:
                for action in (["start", self.name, "1"], ["exec", self.name, "true"], ["remove", self.name]):
                    with self.assertRaisesRegex(ValueError, "previous controller"):
                        guest.run([*command, *action])
                    self.assertEqual(disk.read_bytes(), b"only copy")
                launch.assert_not_called()
                execute.assert_not_called()
        (self.path / "machine.json").write_text(json.dumps(dict(self.spec, user="agent")))
        with patch.object(os, "access", return_value=False), self.assertRaisesRegex(ValueError, "inaccessible"):
            guest.run([*command, "remove", self.name])
        self.assertEqual(disk.read_bytes(), b"only copy")

    def test_a_recycled_thread_id_is_not_a_live_vm_but_other_kernel_errors_propagate(self):
        (self.path / "pid").write_text("123")
        for error in [errno.ESRCH, errno.EINVAL, errno.ENOENT, errno.EPERM]:
            with patch.object(os, "pidfd_open", create=True, side_effect=OSError(error, "pidfd_open")):
                if error == errno.EPERM:
                    with self.assertRaises(PermissionError):
                        guest.process(self.path)
                else:
                    self.assertIsNone(guest.process(self.path))

    def test_inventory_does_not_read_another_channels_incomplete_guest(self):
        # A previous controller could leave a partially deleted guest under its live name.
        with redirect_stdout(io.StringIO()) as output:
            guest.run([str(self.root), "kvm", "list", "unrelated"])
        self.assertEqual(json.loads(output.getvalue()), [])
        self.assertTrue(self.path.exists())

    @unittest.skipUnless(hasattr(os, "pidfd_open"), "Linux process handles required")
    def test_sigkill_before_publish_and_during_deletion_reclaims_only_abandoned_files(self):
        # Exercise the actual sparse copy, key generation and filesystem renames, without starting a VM.
        guests = self.path.parent
        self.path.rmdir()
        (self.root / "root.qcow2").write_bytes(b"disk")
        other = guests / (self.name[:-1] + "3")
        other.mkdir()
        (other / "machine.json").write_text(json.dumps(dict(self.spec, name=other.name, chat=3)))
        command = [str(self.root), "kvm"]
        create = [*command, "create", self.name, json.dumps(self.spec)]
        rename = Path.rename

        def crash(source, target):
            if source == self.path:
                moved = rename(source, target)
                (moved / "machine.json").unlink()
            elif target != self.path:
                return rename(source, target)
            os.kill(os.getpid(), signal.SIGKILL)

        with patch.object(guest, "available"), patch.object(guest, "BUNDLE", self.root):
            for operation in (create, [*command, "remove", self.name]):
                with self.subTest(operation=operation[2]):
                    if operation[2] == "remove":
                        guest.run(create)
                    pid = os.fork()
                    if not pid:
                        try:
                            with patch.object(Path, "rename", crash):
                                guest.run(operation)
                        finally:
                            os._exit(1)
                    self.assertEqual(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]), -signal.SIGKILL)
                    self.assertFalse(self.path.exists())
                    pending, = guests.glob(f".neuve-pending-{pid}-*")
                    self.assertTrue((pending / "client").is_file())
                    self.assertEqual((pending / "disk.qcow2").read_bytes(), b"disk")
                    link = guests / f".neuve-pending-{pid}-link"
                    link.symlink_to(other, target_is_directory=True)
                    with guest.staging(guests) as active, redirect_stdout(io.StringIO()) as output:
                        guest.run([*command, "list", "channel"])
                        self.assertTrue(Path(active).is_dir())
                        self.assertTrue(link.is_symlink())
                        self.assertEqual([vm["configuration"]["id"] for vm in json.loads(output.getvalue())], [other.name])
                    self.assertFalse(pending.exists())

    def test_argv_is_data_and_a_closed_master_cannot_retry_over_the_network(self):
        folder = "/clone's path; exit 1"
        command = ["printf", "%s", "$(id)\n\"'"]
        (self.path / "machine.json").write_text(json.dumps(dict(self.spec, user="agent")))
        (self.path / "disk.qcow2").write_bytes(b"disk")
        with chdir(self.root), patch("os.execv") as launch:
            guest.run([str(self.root), "kvm", "exec", "-i", "-w", folder, self.name, *command])
            self.assertEqual(Path.cwd(), self.path)
        executable, argv = launch.call_args.args
        self.assertEqual(executable, "/usr/bin/ssh")
        self.assertIn("-oProxyCommand=false", argv)
        self.assertEqual(argv[-2], "agent@guest")
        self.assertEqual(shlex.split(argv[-1]), ["cd", "--", folder, "&&", "exec", *command])


if __name__ == "__main__":
    unittest.main()
