#!/usr/bin/env python3
# This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
# License: MS-RSL – see LICENSE.md for details
"""Measure what CoCalc's RunPod image contains, for runpod-image.json.

Run this whenever RUNPOD_MANAGED_VM_IMAGE changes (and paste its output into
src/packages/server/compute/providers/runpod-image.json). It starts one small
CPU pod (about 0.12 USD/hour, a few minutes) from the image, reads the
versions of the Python that Reflect uses there, and deletes the pod.

    RUNPOD_API_KEY_FILE=/path/to/key python3 -I runpod-image-record.py IMAGE

The key is read from the file and sent only to RunPod. The pod is deleted
when the script ends, and RunPod is also told to stop it after 30 minutes.
Check for leftovers named cocalc-image-check-* if the script is killed.
"""

import datetime, json, os, subprocess, sys, tempfile, time, urllib.error, urllib.request, uuid

API = "https://api.runpod.io/v2"
PROBE = r"""
import importlib, json, platform, sys
out = {"python": {"path": sys.executable, "version": platform.python_version()}, "packages": {}}
for name in ("ipykernel", "ipywidgets", "numpy", "torch"):
    try:
        out["packages"][name] = importlib.import_module(name).__version__
    except Exception:
        out["packages"][name] = None
try:
    import torch
    out["packages"]["cuda"] = torch.version.cuda
except Exception:
    out["packages"]["cuda"] = None
print(json.dumps(out))
"""


def api(key, method, path, body=None):
    request = urllib.request.Request(
        API + path,
        method=method,
        data=json.dumps(body).encode() if body is not None else None,
        headers={"Content-Type": "application/json", "Authorization": "Bearer " + key, "User-Agent": "cocalc-image-check"},
    )
    try:
        with urllib.request.urlopen(request, timeout=90) as response:
            raw = response.read()
            return response.status, json.loads(raw) if raw else None
    except urllib.error.HTTPError as error:
        return error.code, error.read().decode()[:800]


def main():
    if len(sys.argv) != 2:
        sys.exit("usage: RUNPOD_API_KEY_FILE=... runpod-image-record.py IMAGE")
    image = sys.argv[1]
    key = open(os.environ["RUNPOD_API_KEY_FILE"]).read().strip()
    with tempfile.TemporaryDirectory() as tmp:
        identity = os.path.join(tmp, "id")
        subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", identity], check=True)
        public = open(identity + ".pub").read().strip()
        # root, keys only, just for this check
        script = (
            "set -e; mkdir -p /root/.ssh /run/sshd; chmod 700 /root/.ssh; "
            f"printf '%s\\n' '{public}' >/root/.ssh/authorized_keys; chmod 600 /root/.ssh/authorized_keys; "
            "command -v sshd >/dev/null || test -x /usr/sbin/sshd || (apt-get update -qq && apt-get install -y -qq openssh-server >/dev/null); "
            "ssh-keygen -A; exec /usr/sbin/sshd -D -e -o PermitRootLogin=prohibit-password -o PasswordAuthentication=no"
        )
        stop_at = (datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(minutes=30)).isoformat(timespec="seconds")
        code, pod = api(key, "POST", "/pods", {
            "name": "cocalc-image-check-" + uuid.uuid4().hex[:8],
            "cloud": "SECURE",
            "cpu": {"id": "cpu3c", "vcpuCount": 4},
            "image": image,
            "disk": 40,
            "ports": ["22/tcp"],
            "startSsh": False,
            "startJupyter": False,
            "entrypoint": ["bash", "-c", script],
            "cmd": [],
            "stopAt": stop_at,
        })
        if code >= 300:
            sys.exit(f"creating the pod failed ({code}): {pod}")
        pod_id = pod["id"]
        print(f"pod {pod_id} created", file=sys.stderr)
        try:
            endpoint = None
            for _ in range(180):
                _, current = api(key, "GET", f"/pods/{pod_id}")
                endpoint = ((current or {}).get("ssh") or {}).get("direct") if isinstance(current, dict) else None
                if endpoint:
                    break
                time.sleep(5)
            if not endpoint:
                sys.exit("the pod published no SSH endpoint in 15 minutes")
            ssh = ["ssh", "-i", identity, "-p", str(endpoint["port"]), "-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null",
                   "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "LogLevel=ERROR", "root@" + endpoint["host"]]
            for _ in range(60):
                # a non-login command, like Reflect's: the python3 it finds
                result = subprocess.run(ssh + ["python3", "-"], input=PROBE, capture_output=True, text=True, timeout=120)
                if result.returncode == 0:
                    break
                time.sleep(5)
            else:
                sys.exit("could not run the probe over SSH: " + result.stderr[-300:])
            record = json.loads(result.stdout.strip().splitlines()[-1])
            print(json.dumps({"image": image, **record, "checked": datetime.date.today().isoformat()}, indent=2))
        finally:
            print(f"pod {pod_id} delete: {api(key, 'DELETE', f'/pods/{pod_id}')[0]}", file=sys.stderr)


main()
