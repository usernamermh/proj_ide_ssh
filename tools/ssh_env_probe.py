import argparse
import json
import socket
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Dict, List, Optional

import paramiko


@dataclass
class HostProfile:
    host_alias: str
    host_name: str = ""
    user: str = ""
    port: int = 22
    proxy_jump: str = ""
    start_dir: str = ""
    password: str = ""
    identity_file: str = ""


def strip_quotes(value: str) -> str:
    value = value.strip()
    if len(value) >= 2 and value[0] == value[-1] and value[0] in {'"', "'"}:
        return value[1:-1]
    return value


def parse_ssh_config(path: Path) -> Dict[str, HostProfile]:
    profiles: Dict[str, HostProfile] = {}
    current: Optional[HostProfile] = None

    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if line.lower().startswith("host "):
            alias = strip_quotes(line[5:].strip())
            current = HostProfile(host_alias=alias)
            profiles[alias] = current
            continue
        if current is None:
            continue
        parts = line.split(None, 1)
        if len(parts) != 2:
            continue
        key, value = parts[0].lower(), strip_quotes(parts[1])
        if key == "hostname":
            current.host_name = value
        elif key == "user":
            current.user = value
        elif key == "port":
            try:
                current.port = int(value)
            except ValueError:
                pass
        elif key == "proxyjump":
            current.proxy_jump = value
        elif key == "startdir":
            current.start_dir = value
        elif key == "password":
            current.password = value
        elif key == "identityfile":
            current.identity_file = value
    return profiles


def tcp_probe(host: str, port: int, timeout: float) -> Dict[str, object]:
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return {"ok": True, "message": "tcp connect succeeded"}
    except OSError as exc:
        return {"ok": False, "message": str(exc)}


def ssh_probe(profile: HostProfile, timeout: float) -> Dict[str, object]:
    client = paramiko.SSHClient()
    client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    try:
        kwargs = {
            "hostname": profile.host_name,
            "port": profile.port,
            "username": profile.user,
            "timeout": timeout,
            "banner_timeout": timeout,
            "auth_timeout": timeout,
        }
        if profile.password:
            kwargs["password"] = profile.password
        if profile.identity_file:
            kwargs["key_filename"] = profile.identity_file
        client.connect(**kwargs)
        stdin, stdout, stderr = client.exec_command("pwd")
        cwd = stdout.read().decode("utf-8", "ignore").strip()
        err = stderr.read().decode("utf-8", "ignore").strip()
        return {
            "ok": True,
            "message": "ssh login succeeded",
            "pwd": cwd,
            "stderr": err,
        }
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "message": str(exc)}
    finally:
        client.close()


def main() -> None:
    parser = argparse.ArgumentParser(description="Probe imported SSH environments.")
    parser.add_argument("--config", required=True, help="Path to SSH config-style file.")
    parser.add_argument("--host", help="Host alias to probe from config.")
    parser.add_argument("--hostname", help="Override hostname for ad hoc probing.")
    parser.add_argument("--port", type=int, help="Override port for ad hoc probing.")
    parser.add_argument("--user", help="Override user for ad hoc probing.")
    parser.add_argument("--password", help="Override password for ad hoc probing.")
    parser.add_argument("--timeout", type=float, default=5.0, help="Socket and SSH timeout.")
    parser.add_argument("--tcp-only", action="store_true", help="Skip SSH auth test.")
    parser.add_argument("--list", action="store_true", help="List imported hosts and exit.")
    args = parser.parse_args()

    profiles = parse_ssh_config(Path(args.config))
    if args.list:
        payload: List[Dict[str, object]] = []
        for alias in sorted(profiles):
            profile = profiles[alias]
            row = asdict(profile)
            row["password"] = "***" if profile.password else ""
            payload.append(row)
        print(json.dumps(payload, indent=2, ensure_ascii=False))
        return

    if args.host and args.host in profiles:
        profile = profiles[args.host]
    else:
        profile = HostProfile(
            host_alias=args.host or "adhoc",
            host_name=args.hostname or "",
            user=args.user or "",
            port=args.port or 22,
            password=args.password or "",
        )

    if args.hostname:
        profile.host_name = args.hostname
    if args.port:
        profile.port = args.port
    if args.user:
        profile.user = args.user
    if args.password is not None:
        profile.password = args.password

    result = {
        "host_alias": profile.host_alias,
        "host_name": profile.host_name,
        "port": profile.port,
        "user": profile.user,
        "start_dir": profile.start_dir,
        "proxy_jump": profile.proxy_jump,
        "tcp": tcp_probe(profile.host_name, profile.port, args.timeout),
    }
    if not args.tcp_only and result["tcp"]["ok"]:
        result["ssh"] = ssh_probe(profile, args.timeout)
    print(json.dumps(result, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
