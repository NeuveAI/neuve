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
import socket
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
        with chdir(external), patch.dict(os.environ, clear=True):
            with patch("socket.socket"), patch("socket.socketpair", side_effect=RuntimeError("ready for QEMU")):
                with self.assertRaisesRegex(RuntimeError, "ready for QEMU"):
                    guest.run(["boot", os.fsencode(self.root).hex()])
            self.assertTrue((self.root / f"{self.name}.monitor.jsonl").is_file())
            self.assertFalse((storage / f"{self.name}.monitor.jsonl").exists())
            with self.assertRaises(ValueError):
                guest.run(["boot", os.fsencode(storage).hex()])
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

    def test_wait_observes_only_the_pinned_guest_and_never_asks_it_to_stop(self):
        (self.path / "machine.json").write_text(json.dumps(self.spec))
        command = [str(self.root), "kvm", "wait", self.name]
        with patch.object(guest, "process", side_effect=[71, None]) as identify, \
             patch.object(guest.select, "select", return_value=([71], [], [])) as wait, \
             patch.object(guest.os, "close") as close, patch.object(guest, "stop") as stop:
            guest.run(command)
            guest.run(command)
            self.assertEqual(identify.call_count, 2)
            identify.assert_called_with(self.path)
            wait.assert_called_once_with([71], [], [])
            close.assert_called_once_with(71)
            stop.assert_not_called()

    def test_a_recycled_thread_id_is_not_a_live_vm_but_other_kernel_errors_propagate(self):
        (self.path / "pid").write_text("123")
        for error in [errno.ESRCH, errno.EINVAL, errno.ENOENT, errno.EPERM]:
            with patch.object(os, "pidfd_open", create=True, side_effect=OSError(error, "pidfd_open")):
                if error == errno.EPERM:
                    with self.assertRaises(PermissionError):
                        guest.process(self.path)
                else:
                    self.assertIsNone(guest.process(self.path))

    def test_damaged_guest_is_unavailable_without_hiding_its_peers_or_touching_its_disk(self):
        command = [str(self.root), "kvm"]
        disk = self.path / "disk.qcow2"
        disk.write_bytes(b"only copy")
        machine = self.path / "machine.json"
        pid = self.path / "pid"
        spec = dict(self.spec, user="agent")
        other = self.path.with_name(self.name[:-1] + "3")
        other.mkdir()
        (other / "machine.json").write_text(json.dumps(dict(spec, name=other.name, chat=3)))
        for file, data in [(machine, None), (machine, b""), (machine, b'{"chat":'), (machine, b"null"),
                           (machine, b"{}"), (machine, json.dumps(dict(spec, chat=3)).encode()),
                           (pid, b""), (pid, b"12x"), (pid, b"0"), (pid, b"-1"), (pid, b"\xff")]:
            with self.subTest(file=file.name, data=data):
                machine.write_text(json.dumps(spec))
                pid.unlink(missing_ok=True)
                if data is None:
                    file.unlink()
                else:
                    file.write_bytes(data)
                with patch.object(guest, "live", return_value=None) as live, patch.object(guest, "start") as launch, \
                     patch.object(guest, "available") as create, patch("os.execv") as execute, \
                     patch.object(guest.signal, "pidfd_send_signal", create=True) as send:
                    with redirect_stdout(io.StringIO()) as output:
                        guest.run([*command, "list", "channel"])
                    states = {item["configuration"]["id"]: item["status"]["state"]
                              for item in json.loads(output.getvalue())}
                    self.assertEqual(states, {self.name: "unavailable", other.name: "stopped"})
                    for action in (["inspect", self.name], ["start", self.name, "1"],
                                   ["exec", self.name, "true"], ["stop", self.name], ["wait", self.name], ["remove", self.name],
                                   ["create", self.name, json.dumps(spec)]):
                        with self.assertRaisesRegex(ValueError, "sandbox disk"):
                            guest.run([*command, *action])
                    for operation in (live, launch, create, execute, send):
                        operation.assert_not_called()
                self.assertEqual(disk.read_bytes(), b"only copy")

    def test_lost_or_truncated_pid_cannot_hide_a_running_guest(self):
        (self.path / "machine.json").write_text(json.dumps(dict(self.spec, user="agent")))
        disk = self.path / "disk.qcow2"
        disk.write_bytes(b"only copy")
        pid = self.path / "pid"
        proc = self.root / "proc" / "12345"
        proc.mkdir(parents=True)
        (proc / "comm").write_bytes(b"qemu-system-x86\n")
        (proc / "exe").touch()
        (proc / "cmdline").write_bytes(b"qemu\0-pidfile\0" + os.fsencode(pid) + b"\0")
        with patch.object(guest, "PROC", proc.parent, create=True), patch.object(guest, "QEMU", proc / "exe"), \
             patch.object(guest, "live", return_value=None), patch.object(guest, "start") as launch, \
             patch("os.execv") as execute, patch.object(signal, "pidfd_send_signal", create=True) as send:
            for content in [None, "123"]:
                if content:
                    pid.write_text(content)
                with self.subTest(pid=content):
                    with redirect_stdout(io.StringIO()) as output:
                        guest.run([str(self.root), "kvm", "list", "channel"])
                    self.assertEqual(json.loads(output.getvalue())[0]["status"]["state"], "unavailable")
                    for action in (["start", self.name, "1"], ["exec", self.name, "true"],
                                   ["stop", self.name], ["remove", self.name]):
                        with self.assertRaisesRegex(ValueError, "invalid pid"):
                            guest.run([str(self.root), "kvm", *action])
                    self.assertEqual(disk.read_bytes(), b"only copy")
            for operation in (launch, execute, send):
                operation.assert_not_called()
            (proc / "cmdline").write_bytes(b"qemu\0-pidfile\0/not-this-guest/pid\0")
            self.assertEqual(guest.inspect(self.path)["status"]["state"], "stopped")

    @unittest.skipIf(os.geteuid() == 0, "root can read files regardless of mode")
    def test_denied_metadata_only_blocks_its_own_chat(self):
        machine = self.path / "machine.json"
        machine.write_text(json.dumps(dict(self.spec, user="agent")))
        (self.path / "disk.qcow2").write_bytes(b"draft")
        for record in [machine, self.path / "pid"]:
            with self.subTest(record=record.name):
                record.touch()
                record.chmod(0)
                try:
                    with redirect_stdout(io.StringIO()) as output:
                        guest.run([str(self.root), "kvm", "list", "channel"])
                    self.assertEqual(json.loads(output.getvalue())[0]["status"]["state"], "unavailable")
                    with self.assertRaises(guest.InvalidGuest):
                        guest.run([str(self.root), "kvm", "remove", self.name])
                finally:
                    record.chmod(0o600)
        self.assertEqual((self.path / "disk.qcow2").read_bytes(), b"draft")

    def test_boot_proxy_hands_off_the_greeting_or_records_only_a_forced_child_exit(self):
        disk = self.path / "disk.qcow2"
        disk.write_bytes(b"draft")
        original = disk.stat()
        (self.path / "machine.json").write_text(json.dumps(dict(self.spec, user="agent")))
        log = self.root / f"{self.name}.monitor.jsonl"

        for case in ("ready", "exited", "reused", "silent"):
            with self.subTest(case=case):
                client, device = socket.socketpair()
                console, output = socket.socketpair()
                proxy, master = socket.socketpair()
                master.settimeout(1)
                if case == "ready":
                    peer = device.dup()
                    self.addCleanup(peer.close)
                    peer.sendall(b"SSH")

                def wait(read, write, error, timeout):
                    if timeout == 90 and case == "silent":
                        self.path.rename(self.root / "previous")
                        self.path.mkdir()
                        disk.write_bytes(b"replacement")
                    ready = (timeout == 90 and case != "silent") or (timeout == 0 and case == "exited") or timeout == 5
                    return (read if ready else []), [], []

                def signal_child(fd, sig):
                    self.assertEqual(os.fstat(fd).st_ino, original.st_ino)
                    self.assertNotEqual(proxy.fileno(), -1)

                with chdir(self.path), master, patch.object(guest, "running", return_value=False), \
                     patch.object(guest, "process", side_effect=AssertionError), patch("subprocess.Popen") as spawn, \
                     patch("socket.socketpair", side_effect=[(client, device), (console, output)]), \
                     patch("socket.socket", return_value=proxy), patch("select.select", side_effect=wait), \
                     patch.object(os, "pidfd_open", side_effect=lambda pid: os.open("disk.qcow2", os.O_RDONLY), create=True) as pin, \
                     patch.object(signal, "pidfd_send_signal", side_effect=signal_child, create=True) as send, \
                     patch("subprocess.run", side_effect=AssertionError):
                    spawn.return_value.pid = 52
                    spawn.return_value.poll.return_value = 0 if case in ("exited", "reused") else None
                    if case == "ready":
                        guest.run(["boot", os.fsencode(self.root).hex()])
                        marker, (fd,), _, _ = socket.recv_fds(master, 1, 1)
                    else:
                        with self.assertRaisesRegex(ValueError, "Sandbox did not open its command port"):
                            guest.run(["boot", os.fsencode(self.root).hex()])
                if case == "ready":
                    with socket.socket(fileno=fd) as stream:
                        stream.settimeout(1)
                        self.assertEqual(marker, b"\x00")
                        self.assertEqual(stream.recv(3), b"SSH")
                if case != "silent":
                    send.assert_not_called()
                    self.assertFalse(log.exists() and log.read_bytes())
                    continue
                self.assertTrue(log.is_file() and log.read_bytes(), "silent guest forced off without a record")
                pin.assert_called_once_with(52)
                self.assertEqual([call.args[1] for call in send.call_args_list], [signal.SIGTERM])
                incident = json.loads(log.read_text())
                self.assertEqual(incident["event"], "isolate.stop.forced")
                self.assertEqual(incident["caller"], "boot")
                self.assertEqual(incident["pid"], os.getpid())
                self.assertNotIn("worker", incident)
                self.assertEqual(incident["disk"], f"{original.st_dev}:{original.st_ino}")
                self.assertEqual((self.root / "previous" / "disk.qcow2").read_bytes(), b"draft")
                self.assertEqual(disk.read_bytes(), b"replacement")

    def test_forced_boot_cleanup_keeps_the_original_diagnostic(self):
        disk = self.path / "disk.qcow2"
        disk.write_bytes(b"draft")

        def fail_boot(*args, **kwargs):
            if kwargs.get("check"):
                kwargs["stderr"].write(b"boot diagnostic")
                raise guest.subprocess.CalledProcessError(1, args[0])

        fd = os.open(self.path, os.O_RDONLY)
        waits = [([], [], []), ([], [], []), ([fd], [], [])]
        with patch.object(guest, "process", return_value=fd), patch.object(guest, "available"), \
             patch("socket.socket") as grant, patch.object(os, "pidfd_open", create=True), \
             patch("subprocess.run", side_effect=fail_boot), patch("select.select", side_effect=waits), \
             patch.object(signal, "pidfd_send_signal", create=True):
            grant.return_value.family = guest.socket.AF_UNIX
            with self.assertRaisesRegex(guest.ForcedStop, "boot diagnostic.*forced"):
                guest.start(self.root, self.path, os.getppid())
        log = (self.root / f"{self.name}.monitor.jsonl").read_text()
        self.assertNotIn("boot diagnostic", log)
        incident = json.loads(log)
        self.assertEqual(incident["event"], "isolate.stop.forced")
        self.assertEqual(incident["caller"], "launcher")
        self.assertEqual(incident["pid"], os.getpid())
        self.assertEqual(incident["worker"], os.getppid())
        self.assertEqual(incident["disk"], f"{disk.stat().st_dev}:{disk.stat().st_ino}")
        self.assertEqual(disk.read_bytes(), b"draft")

    def simulate_loss(self, first, waits, replace=False):
        """Stand in for the kernel, SSH and fork while the monitor handles a real guest directory."""
        vm = os.open(self.path / "disk.qcow2", os.O_RDONLY)
        controls = []
        expected = (signal.SIGTERM, signal.SIGKILL)[:waits.count(False)]

        def ready(read, write, error, timeout=None):
            if timeout is None:
                if first == "error":
                    raise OSError("cannot wait for guest")
                if replace:
                    self.path.rename(self.root / "previous")
                    self.path.mkdir()
                    (self.path / "disk.qcow2").write_bytes(b"replacement")
                return [dict(zip(("vm", "worker", "grant"), read))[first]], [], []
            return [vm] if timeout and waits.pop(0) else [], [], []

        def ssh(command, **options):
            if "-O" in command:
                controls.append((Path(options["cwd"]) / "disk.qcow2").read_bytes())

        with patch.object(guest, "process", return_value=vm), patch.object(guest, "available"), \
             patch("socket.socket") as grant, patch.object(os, "pidfd_open", create=True), \
             patch("subprocess.run", side_effect=ssh), patch("select.select", side_effect=ready), \
             patch("os.fork", return_value=0), patch("os.setsid"), patch("os.closerange"), \
             patch("os._exit", side_effect=SystemExit) as exited, \
             patch.object(signal, "pidfd_send_signal", create=True) as send:
            grant.return_value.family = guest.socket.AF_UNIX
            with self.assertRaises(SystemExit):
                guest.start(self.root, self.path, os.getppid())
        if first in ("vm", "error"):
            os.close(vm)
            self.assertEqual(controls, [])
        else:
            self.assertEqual(controls, [b"draft"])
        self.assertEqual([call.args for call in send.call_args_list], [(vm, sig) for sig in expected])
        return exited.call_args.args[0]

    def test_monitor_reports_only_forced_or_unconfirmed_stops_after_worker_or_grant_loss(self):
        disk = self.path / "disk.qcow2"
        disk.write_bytes(b"draft")
        original = disk.stat()
        log = self.root / f"{self.name}.monitor.jsonl"
        self.assertEqual(self.simulate_loss("vm", []), 0)
        self.assertEqual(self.simulate_loss("worker", [True]), 0)
        self.assertFalse(log.exists() and log.read_bytes())
        self.assertEqual(self.simulate_loss("worker", [False, True]), 4)
        self.assertEqual(self.simulate_loss("grant", [False, False, True]), 4)
        self.assertEqual(self.simulate_loss("grant", [False, False, False]), 1)
        self.assertEqual(self.simulate_loss("error", []), 1)
        self.assertEqual(self.simulate_loss("grant", [True]), 0)
        lines = [json.loads(line) for line in log.read_text().splitlines()]
        self.assertEqual([line["event"] for line in lines],
                         ["isolate.stop.forced", "isolate.stop.forced", "isolate.stop.failed", "isolate.stop.failed"])
        for line in lines:
            self.assertRegex(line["t"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$")
            self.assertEqual(line["isolate"], self.name)
            self.assertEqual(line["caller"], "monitor")
            self.assertEqual(line["pid"], os.getpid())
            self.assertEqual(line["worker"], os.getppid())
            self.assertEqual(line["disk"], f"{original.st_dev}:{original.st_ino}")
        self.assertEqual(log.stat().st_mode & 0o077, 0)
        self.assertEqual(disk.read_bytes(), b"draft")
        (self.path / "machine.json").write_text(json.dumps(dict(self.spec, user="agent")))
        with patch.object(guest, "process", return_value=None):
            self.assertEqual(guest.inspect(self.path)["status"], {"state": "stopped"})
            guest.run([str(self.root), "kvm", "remove", self.name])
        self.assertFalse(self.path.exists())
        self.assertEqual([json.loads(line) for line in log.read_text().splitlines()], lines)

    def test_monitor_fails_if_it_cannot_record_a_forced_stop(self):
        disk = self.path / "disk.qcow2"
        disk.write_bytes(b"draft")
        with patch("os.write", return_value=0):
            self.assertEqual(self.simulate_loss("worker", [False, True]), 1)
        self.assertEqual(disk.read_bytes(), b"draft")

    def test_monitor_stays_with_its_disk_when_a_guest_at_the_same_name_replaces_it(self):
        disk = self.path / "disk.qcow2"
        disk.write_bytes(b"draft")
        original = disk.stat()
        self.assertEqual(self.simulate_loss("worker", [False, True], replace=True), 4)
        self.assertEqual(disk.read_bytes(), b"replacement")
        self.assertEqual((self.root / "previous" / "disk.qcow2").read_bytes(), b"draft")
        incident = json.loads((self.root / f"{self.name}.monitor.jsonl").read_text())
        self.assertEqual(incident["disk"], f"{original.st_dev}:{original.st_ino}")
        self.assertNotEqual(incident["disk"], f"{disk.stat().st_dev}:{disk.stat().st_ino}")

    def test_monitor_refuses_a_log_link_to_another_file_before_launch(self):
        target = self.root / "other.qcow2"
        target.write_bytes(b"untouched")
        log = self.root / f"{self.name}.monitor.jsonl"
        with patch.object(guest, "available"), patch.object(guest, "launch", side_effect=AssertionError) as launch, \
             patch("socket.socket") as grant, patch.object(os, "pidfd_open", create=True), \
             patch("select.select", return_value=([], [], [])):
            grant.return_value.family = guest.socket.AF_UNIX
            for link in (log.symlink_to, log.hardlink_to):
                link(target)
                with self.assertRaises((OSError, ValueError)):
                    guest.start(self.root, self.path, os.getppid())
                log.unlink()
            launch.assert_not_called()
        self.assertEqual(target.read_bytes(), b"untouched")

    def test_inventory_propagates_unrelated_kernel_failures(self):
        (self.path / "machine.json").write_text(json.dumps(self.spec))
        (self.path / "pid").write_text("123")
        with patch.object(guest, "live", side_effect=PermissionError(errno.EPERM, "pidfd_open")):
            with self.assertRaises(PermissionError):
                guest.run([str(self.root), "kvm", "list", "channel"])

    def test_forced_stop_reports_an_unclean_exit_and_keeps_the_disk(self):
        disk = self.path / "disk.qcow2"
        log = self.root / f"{self.name}.monitor.jsonl"
        for action, signals in [("stop", [signal.SIGTERM]), ("remove", [signal.SIGTERM, signal.SIGKILL])]:
            with self.subTest(action=action):
                self.path.mkdir(exist_ok=True)
                (self.path / "machine.json").write_text(json.dumps(dict(self.spec, user="agent")))
                disk.write_bytes(b"draft")
                fd = os.open(disk, os.O_RDONLY)
                waits = [([], [], [])] * len(signals) + [([fd], [], [])]
                with patch.object(guest, "process", return_value=fd), patch("subprocess.run"), \
                     patch("select.select", side_effect=waits), patch.object(signal, "pidfd_send_signal", create=True) as send:
                    with self.assertRaisesRegex(guest.ForcedStop, "forced"):
                        guest.run([str(self.root), "kvm", action, self.name])
                self.assertEqual([call.args for call in send.call_args_list], [(fd, sig) for sig in signals])
                self.assertEqual(disk.read_bytes(), b"draft")
                self.assertEqual(self.simulate_loss("vm", []), 0)
                incident = json.loads(log.read_text())
                self.assertEqual(incident["event"], "isolate.stop.forced")
                self.assertEqual(incident["caller"], action)
                self.assertEqual(incident["pid"], os.getpid())
                self.assertNotIn("worker", incident)
                self.assertEqual(incident["disk"], f"{disk.stat().st_dev}:{disk.stat().st_ino}")
                log.unlink()

    def test_forced_stop_attempts_exit_even_if_the_log_cannot_be_opened(self):
        disk = self.path / "disk.qcow2"
        disk.write_bytes(b"draft")
        (self.path / "machine.json").write_text(json.dumps(dict(self.spec, user="agent")))
        log = self.root / f"{self.name}.monitor.jsonl"
        log.symlink_to(disk)
        fd = os.open(disk, os.O_RDONLY)
        with patch.object(guest, "process", return_value=fd), patch("subprocess.run"), \
             patch("select.select", side_effect=[([], [], []), ([fd], [], [])]), \
             patch.object(signal, "pidfd_send_signal", create=True) as send:
            with self.assertRaises(OSError):
                guest.run([str(self.root), "kvm", "remove", self.name])
        send.assert_called_once_with(fd, signal.SIGTERM)
        self.assertEqual(disk.read_bytes(), b"draft")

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
        with chdir(self.root), patch.object(guest, "running", return_value=True), patch("os.execv") as launch:
            guest.run([str(self.root), "kvm", "exec", "-i", "-w", folder, self.name, *command])
            self.assertEqual(Path.cwd(), self.path)
        executable, argv = launch.call_args.args
        self.assertEqual(executable, "/usr/bin/ssh")
        self.assertIn("-oProxyCommand=false", argv)
        self.assertEqual(argv[-2], "agent@guest")
        self.assertEqual(shlex.split(argv[-1]), ["cd", "--", folder, "&&", "exec", *command])


if __name__ == "__main__":
    unittest.main()
