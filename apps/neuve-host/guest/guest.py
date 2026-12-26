"""One private KVM disk and one SSH command stream for each hosted chat."""

from contextlib import chdir, contextmanager
from datetime import UTC, datetime
import errno
import fcntl
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import select
import shlex
import shutil
import signal
import socket
import stat
import subprocess
import sys
import tempfile

BUNDLE = Path("/opt/neuve/guest")
PROC = Path("/proc")
QEMU = "/usr/bin/qemu-system-x86_64"
USER = "agent"
DESTINATION = f"{USER}@guest"
SSH = ["/usr/bin/ssh", "-F", "/dev/null", "-S", "control", "-T", "-oBatchMode=yes", "-oIdentityAgent=none"]
NAME = re.compile(r"neuve-[a-f0-9]{12}-[1-9][0-9]*")
PENDING = re.compile(r"\.neuve-pending-([1-9][0-9]{0,6})-[a-z0-9_]+")


def available():
    if platform.machine() != "x86_64" or os.geteuid() == 0:
        raise ValueError("A non-root x86_64 KVM controller is required")
    for item in ["vmlinuz", "initrd", "root.qcow2"]:
        if not (BUNDLE / item).is_file() or os.access(BUNDLE / item, os.W_OK):
            raise ValueError(f"Missing or writable sandbox image component {item}")
    for path in [QEMU, "/usr/bin/ssh", "/usr/bin/ssh-keygen", "/usr/bin/cp"]:
        if not os.access(path, os.X_OK):
            raise ValueError(f"Missing {path}")
    with open("/dev/kvm", "r+b", buffering=0) as device:
        # KVM_GET_API_VERSION, the stable Linux userspace address and ABI.
        if fcntl.ioctl(device, 0xAE00) != 12:
            raise ValueError("Unsupported KVM API")


class InvalidGuest(ValueError):
    """Only a damaged per-chat record may be isolated from the rest of the inventory."""

    def __init__(self, path, record, reason="invalid"):
        super().__init__(f"Cannot verify {path.name}: {reason} {record}. Keep the sandbox disk for recovery.")


class ForcedStop(ValueError):
    """The pidfd confirmed exit after escalation. Retain the disk for verification."""


def identity(name, spec):
    if (not isinstance(spec, dict) or not isinstance(spec.get("channel"), str)
            or type(spec.get("chat")) is not int or not isinstance(spec.get("mounts"), list)):
        raise ValueError("Invalid sandbox identity")
    channel = hashlib.sha256(spec["channel"].encode()).hexdigest()[:12]
    if spec.get("name") != name or name != f"neuve-{channel}-{spec['chat']}" or spec.get("memory") != "8G":
        raise ValueError("The VM identity or resources do not match")


def machine(path):
    try:
        spec = json.loads((path / "machine.json").read_bytes())
        identity(path.name, spec)
        return spec
    except PermissionError as error:
        raise InvalidGuest(path, "machine.json", "unreadable") from error
    except (FileNotFoundError, IsADirectoryError, ValueError, RecursionError) as error:
        raise InvalidGuest(path, "machine.json") from error


def guest_pid(path):
    """A stopped VM may have no pidfile. An existing incomplete one cannot prove it stopped."""
    try:
        raw = (path / "pid").read_bytes()
    except FileNotFoundError:
        return None
    except (PermissionError, IsADirectoryError) as error:
        raise InvalidGuest(path, "pid", "unreadable") from error
    if not re.fullmatch(rb"[1-9][0-9]{0,6}\n?", raw):
        raise InvalidGuest(path, "pid")
    return int(raw)


def shares(root, name, spec):
    """The VM sees its own export, the controller's public scripts and optional installed skills."""
    identity(name, spec)
    allowed = [(root / "mirrors" / f"{name}.git", "/neuve/mirror"), (root / "server", "/neuve/server")]
    mounts = spec["mounts"]
    if len(mounts) == 3:
        skills = root.parent / "skills"
        allowed.append((skills, str(skills)))
    if len(mounts) != len(allowed):
        raise ValueError("Unexpected sandbox mounts")
    for mount, (source, target) in zip(mounts, allowed):
        if (mount != {"source": str(source), "target": target} or source.resolve(strict=True) != source
                or not source.is_dir() or any(c in target for c in "\t\r\n")):
            raise ValueError("Unexpected sandbox share")
    return allowed


def staging(guests):
    """Publishing or removing a guest is a single rename on the disk that owns it."""
    return tempfile.TemporaryDirectory(dir=guests, prefix=f".neuve-pending-{os.getpid()}-")


def create(root, path, spec):
    available()
    mounts = shares(root, path.name, spec)
    with staging(path.parent) as tmp:
        folder = Path(tmp)
        boot = folder / "boot"
        boot.mkdir()
        (folder / "machine.json").write_text(json.dumps(dict(spec, user=USER)))
        # A standalone sparse copy survives replacement of the controller's immutable base image.
        subprocess.run(["/usr/bin/cp", "--sparse=always", "--reflink=auto", BUNDLE / "root.qcow2",
                        folder / "disk.qcow2"], check=True)
        for key in [boot / "host", folder / "client"]:
            subprocess.run(["/usr/bin/ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", key], check=True)
        (folder / "client.pub").rename(boot / "authorized_keys")
        (folder / "known_hosts").write_text("guest " + (boot / "host.pub").read_text())
        (boot / "mounts").write_text("".join(f"share{i} {target}\n" for i, (_, target) in enumerate(mounts)))
        folder.rename(path)


def agent_disk(path):
    """The disk retains its own init and account database across controller upgrades."""
    spec = machine(path)
    if spec.get("user") != USER:
        raise ValueError("Incompatible sandbox disk. Use the previous controller to save and verify drafts before upgrading.")
    if not os.access(path / "disk.qcow2", os.R_OK | os.W_OK):
        raise ValueError("Sandbox disk inaccessible. Restore access before retrying.")
    return spec


def live(pid):
    """A recycled PID can now be a thread, which Linux rejects without PIDFD_THREAD."""
    try:
        fd = os.pidfd_open(pid)
    except OSError as error:
        if error.errno in (errno.ESRCH, errno.EINVAL, errno.ENOENT):
            return None
        raise
    if select.select([fd], [], [], 0)[0]:
        os.close(fd)
        return None
    return fd


def reclaim(guests):
    for path in guests.iterdir():
        pending = PENDING.fullmatch(path.name)
        if not pending or path.is_symlink() or not path.is_dir():
            continue
        owner = live(int(pending[1]))
        if owner is not None:
            os.close(owner)
            continue
        try:
            shutil.rmtree(path)
        except FileNotFoundError:
            pass


def process(path):
    """Return a live pidfd only for this disk's QEMU, including after a controller restart."""
    def owns(proc):
        return ((proc / "exe").samefile(QEMU)
                and os.fsencode(path / "pid") in (proc / "cmdline").read_bytes().split(b"\0"))

    pid = guest_pid(path)
    fd = live(pid) if pid is not None else None
    if fd is not None:
        try:
            if owns(PROC / str(pid)):
                return fd
        except (FileNotFoundError, ProcessLookupError):
            pass
        os.close(fd)

    # QEMU may still own the disk if its pidfile disappeared or was cut short at a valid number.
    # A match without the pidfile can veto reuse, never authorize a signal.
    for proc in PROC.glob("[0-9]*"):
        try:
            if (proc / "comm").read_bytes().startswith(b"qemu-system-") and owns(proc):
                raise InvalidGuest(path, "pid")
        except (FileNotFoundError, ProcessLookupError):
            continue
    return None


def running(path):
    fd = process(path)
    if fd is None:
        return False
    os.close(fd)
    return True


def inspect(path):
    spec = machine(path)
    labels = {"neuve.channel": spec["channel"], "neuve.chat": str(spec["chat"])}
    return {"configuration": {"id": path.name, "labels": labels},
            "status": {"state": "running" if running(path) else "stopped"}}


def qemu(path, mounts, fd, console):
    # QEMU escapes a literal comma in a key-value option by doubling it.
    def option(file):
        return str(file).replace(",", ",,")

    args = [
        QEMU, "-nodefaults", "-no-user-config", "-display", "none", "-nic", "none",
        "-chardev", f"socket,id=console,fd={console},server=off", "-serial", "chardev:console",
        "-no-reboot", "-pidfile", str(path / "pid"), "-name", path.name,
        "-machine", "q35,accel=kvm", "-cpu", "host", "-smp", "2", "-m", "8G",
        "-kernel", str(BUNDLE / "vmlinuz"), "-initrd", str(BUNDLE / "initrd"),
        "-append", "root=/dev/vda rw rootfstype=ext4 init=/sbin/neuve-init quiet console=ttyS0 panic=1",
        "-drive", f"file={option(path / 'disk.qcow2')},format=qcow2,if=virtio",
        "-device", "virtio-rng-pci", "-device", "virtio-serial-pci",
        "-chardev", f"socket,id=ssh,fd={fd},server=off",
        "-device", "virtserialport,nr=1,chardev=ssh,name=ssh",
        "-sandbox", "on,obsolete=deny,elevateprivileges=deny,spawn=deny,resourcecontrol=deny",
    ]
    exports = [("boot", path / "boot")] + [(f"share{i}", source) for i, (source, _) in enumerate(mounts)]
    for tag, source in exports:
        args += ["-virtfs", f"local,path={option(source)},mount_tag={tag},security_model=none,readonly=on"]
    return args


def boot(root):
    """Pass the virtio-serial connection to OpenSSH once the guest has opened its endpoint."""
    path = Path.cwd()
    mounts = shares(root, path.name, agent_disk(path))
    if running(path):
        raise ValueError("Sandbox already running")
    # Keep the proxy open until cleanup finishes so the launcher cannot race the child's stop.
    with socket.socket(fileno=1) as ssh, stop_log(root, path) as report:
        client, device = socket.socketpair()
        log, console = socket.socketpair()
        with device, console:
            fds = (device.fileno(), console.fileno())
            vm = subprocess.Popen(qemu(path, mounts, *fds), pass_fds=fds,
                                  stdout=subprocess.DEVNULL, stdin=subprocess.DEVNULL, start_new_session=True)
        try:
            with client, log:
                if not select.select([client], [], [], 90)[0] or not client.recv(1, socket.MSG_PEEK):
                    # Retain only bounded, private boot diagnostics. The console closes before any guest command.
                    output = log.recv(65536) if select.select([log], [], [], 1)[0] else b""
                    raise ValueError(f"Sandbox did not open its command port. Console: {output[-720:]!r}")
                socket.send_fds(ssh, [b"\x00"], [client.fileno()])
        except Exception as error:
            try:
                stop(root, path, "boot", report=report, child=vm)
            except ForcedStop as forced:
                raise ForcedStop(f"{error} {forced}") from error
            raise


@contextmanager
def stop_log(root, path, owner=None):
    """Pin the private log and disk identity across a fork and any later reuse of the guest name."""
    flags = os.O_WRONLY | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_SYNC
    fd = os.open(root / f"{path.name}.monitor.jsonl", flags, 0o600)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_mode & 0o077:
            raise ValueError("Sandbox monitor log is not a private file")
        disk = os.stat("disk.qcow2")

        def report(caller, event):
            incident = {"t": datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
                        "event": event, "caller": caller, "pid": os.getpid(),
                        "isolate": path.name, "disk": f"{disk.st_dev}:{disk.st_ino}"}
            if owner is not None:
                incident["worker"] = owner
            line = (json.dumps(incident) + "\n").encode()
            if os.write(fd, line) != len(line):
                raise OSError("Could not record the sandbox stop")

        yield report
    finally:
        os.close(fd)


def start(root, path, owner):
    # Descriptor 3 is the engine's connected grant. Only this launcher retains it across a worker crash.
    grant = socket.socket(fileno=3)
    worker = os.pidfd_open(owner)
    if (owner != os.getppid() or grant.family != socket.AF_UNIX
            or select.select([grant, worker], [], [], 0)[0]):
        raise ValueError("The sandbox has no live worker and agent grant")
    available()
    with chdir(path), stop_log(root, path, owner) as report:
        vm = launch(root, path, report)
        try:
            monitor = os.fork()
        except OSError:
            stop(root, path, "launcher", vm, report)
            raise
        if monitor:
            return

        try:
            os.setsid()
            os.closerange(0, 3)
            ready = select.select([vm, worker, grant], [], [])[0]
        except (OSError, ValueError):
            try:
                report("monitor", "isolate.stop.failed")
            finally:
                os._exit(1)
        try:
            # A normal stop frees the monitor. Losing the worker or engine first must stop this exact VM.
            if vm not in ready:
                stop(root, path, "monitor", vm, report)
        except ForcedStop:
            os._exit(4)
        except (OSError, ValueError, subprocess.SubprocessError):
            os._exit(1)
        os._exit(0)


def launch(root, path, report):
    """Boot the SSH master and return the process handle for this guest's QEMU."""
    (path / "control").unlink(missing_ok=True)
    # OpenSSH expands percent tokens and runs ProxyCommand through a shell. Pass only hex digits.
    proxy = f"/usr/bin/python3 -I {BUNDLE}/guest.py boot {os.fsencode(root).hex()}"
    master = SSH + [
        "-M", "-N", "-f", "-oIdentitiesOnly=yes", "-i", "client", "-oStrictHostKeyChecking=yes",
        "-oGlobalKnownHostsFile=/dev/null", "-oUserKnownHostsFile=known_hosts", "-oUpdateHostKeys=no",
        "-oProxyUseFdpass=yes", f"-oProxyCommand={proxy}", DESTINATION,
    ]
    # The detached master must never hold the caller's stdout or stderr pipe open.
    with tempfile.TemporaryFile(dir=path) as log:
        try:
            subprocess.run(master, cwd=path, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                           stderr=log, timeout=130, check=True)
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as error:
            log.seek(0)
            message = "Sandbox boot failed: " + log.read(1024).decode(errors="replace").strip()
            try:
                stop(root, path, "launcher", report=report)
            except ForcedStop as forced:
                raise ForcedStop(f"{message} {forced}") from error
            raise ValueError(message) from error
    vm = process(path)
    if vm is None:
        raise ValueError("Sandbox exited during boot")
    return vm


def stop(root, path, caller, fd=None, report=None, *, child=None):
    """Stop only the pinned guest. A direct stop must attempt shutdown even if logging fails."""
    if fd is None and child is None:
        fd = process(path)
        if fd is None:
            return
    event = "isolate.stop.failed"
    try:
        if child is not None:
            # The proxy already closed its stream. Pin its child before checking for exit or PID reuse.
            fd = live(child.pid)
            if fd is None or child.poll() is not None:
                event = None
                return
        else:
            # Closing the single stream asks PID 1 to sync and power off.
            try:
                subprocess.run(SSH + ["-O", "exit", "-oProxyCommand=false", DESTINATION], cwd=Path("."),
                               stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5)
            except (OSError, subprocess.TimeoutExpired):
                pass
        if not select.select([fd], [], [], 8)[0]:
            signal.pidfd_send_signal(fd, signal.SIGTERM)
            if not select.select([fd], [], [], 5)[0]:
                signal.pidfd_send_signal(fd, signal.SIGKILL)
                if not select.select([fd], [], [], 5)[0]:
                    raise ValueError("Sandbox failed to stop, retaining its disk")
            event = "isolate.stop.forced"
            raise ForcedStop("Sandbox needed a forced stop. Keep the sandbox disk and verify its drafts.")
        event = None
    finally:
        if fd is not None:
            os.close(fd)
        if event:
            if report is None:
                with stop_log(root, path) as direct:
                    direct(caller, event)
            else:
                report(caller, event)


def run(argv):
    if len(argv) == 2 and argv[0] == "boot":
        boot(Path(os.fsdecode(bytes.fromhex(argv[1]))))
        return
    directory, acceleration, action, *args = argv
    root = Path(directory)
    if acceleration != "kvm" or not root.is_absolute() or root.resolve(strict=True) != root:
        raise ValueError("Invalid sandbox runtime or state root")
    storage = root
    if action == "--storage":
        folder, action, *args = args
        storage = Path(folder)
        if (not storage.is_absolute() or storage.resolve(strict=True) != storage
                or not storage.is_dir() or storage.stat().st_uid != os.getuid() or storage.stat().st_mode & 0o077):
            raise ValueError("Invalid private sandbox storage")
    guests = storage / "guests"
    if guests.is_symlink():
        raise ValueError("Invalid sandbox directory")
    if action == "check":
        if not root.is_dir() or not os.access(root, os.W_OK | os.X_OK):
            raise ValueError("The controller cannot create its sandbox state")
        available()
        if guests.is_dir():
            reclaim(guests)
        return
    guests.mkdir(mode=0o700, exist_ok=True)
    if action == "list":
        reclaim(guests)
        prefix = f"neuve-{hashlib.sha256(args[0].encode()).hexdigest()[:12]}-" if args else "neuve-"
        machines = []
        for path in guests.iterdir():
            if not path.name.startswith(prefix) or not NAME.fullmatch(path.name) or path.is_symlink():
                continue
            try:
                machines.append(inspect(path))
            except InvalidGuest:
                # Removal can commit between enumeration and inspection.
                if not path.exists():
                    continue
                labels = {"neuve.channel": args[0], "neuve.chat": path.name.rsplit("-", 1)[1]} if args else {}
                machines.append({"configuration": {"id": path.name, "labels": labels},
                                 "status": {"state": "unavailable"}})
        print(json.dumps(machines))
        return
    prefix = ""
    if action == "exec":
        if args[0] in ("-i", "--interactive"):
            args.pop(0)
        if args[0] == "-w":
            prefix = f"cd -- {shlex.quote(args[1])} && "
            args = args[2:]
    if action == "stop" and args[:2] == ["--time", "1"]:
        args = args[2:]
    name, *rest = args
    if not NAME.fullmatch(name):
        raise ValueError("Invalid sandbox name")
    path = guests / name
    if path.resolve() != path:
        raise ValueError("Invalid sandbox directory")
    if action == "create":
        if path.exists():
            raise ValueError("Sandbox already exists. Keep the existing sandbox disk.")
        create(root, path, json.loads(rest[0]))
        return
    if not path.is_dir():
        raise ValueError("Guest not found")
    if action in ("start", "exec", "remove"):
        agent_disk(path)
    elif action in ("stop", "wait"):
        machine(path)
    if action == "inspect":
        print(json.dumps([inspect(path)]))
    elif action == "wait":
        fd = process(path)
        if fd is not None:
            try:
                select.select([fd], [], [])
            finally:
                os.close(fd)
    elif action == "start":
        owner, = rest
        if running(path):
            raise ValueError("Sandbox already running")
        start(root, path, int(owner))
    elif action == "exec":
        if not running(path):
            raise ValueError("Sandbox is not running")
        os.chdir(path)
        # With no control socket the only possible connection attempt runs /usr/bin/false.
        os.execv(SSH[0], SSH + ["-oProxyCommand=false", DESTINATION, prefix + "exec " + shlex.join(rest)])
    elif action in ("stop", "remove"):
        with chdir(path):
            stop(root, path, action)
        if action == "remove":
            with staging(guests) as tmp:
                path.rename(tmp)
    else:
        raise ValueError("Unknown sandbox operation")


if __name__ == "__main__":
    os.umask(0o077)
    os.environ.clear()
    os.environ.update(PATH="/usr/bin:/bin", SHELL="/bin/sh", LC_ALL="C.UTF-8")
    try:
        run(sys.argv[1:])
    except InvalidGuest as error:
        print(error, file=sys.stderr)
        sys.exit(3)
    except ForcedStop as error:
        print(error, file=sys.stderr)
        sys.exit(4)
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        sys.exit(str(error))
