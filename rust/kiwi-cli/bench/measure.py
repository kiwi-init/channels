#!/usr/bin/env python3
"""Measure a built channels binary: wall time and peak memory for --version, one
command and one hook, against a stand-in daemon (so the numbers are the client's
own, not the daemon's).

    python3 rust/kiwi-cli/bench/measure.py target/release/channels [--runs 200]
        [--budget-mb 2] [--mac-budget-mb 4] [--json out.json]

Linux: the binary prints its VmHWM and its file pages when CHANNELS_MEASURE is set,
so it works for glibc and musl builds alike. macOS: /usr/bin/time -l. "Own memory" is
the peak without the pages of the program file, which differ from machine to machine.
Wall time is from spawn to exit, measured here; the /bin/true row is the floor that
spawning alone costs on the machine. Prints a Markdown table (for a PR or a job
summary) and exits 1 when any row's own memory is over --budget-mb, or over
--mac-budget-mb on a Mac, where the system counts more as a program's own, and 2 when
there is no number for what it used.
"""

import shutil
import argparse
import json
import os
import platform
import re
import socket
import statistics
import subprocess
import sys
import tempfile
import threading
import time

HOOK_INPUT = b'{"session_id":"bench","prompt":"x","cwd":"/tmp","hook_event_name":"UserPromptSubmit"}'


def stand_in_daemon(home: str) -> None:
    """Answer hook and cmd the way the daemon does, instantly."""
    with open(os.path.join(home, "daemon.token"), "w") as f:
        f.write("bench\n")
    path = os.path.join(home, "daemon.sock")
    srv = socket.socket(socket.AF_UNIX)
    srv.bind(path)
    srv.listen(64)

    def serve(conn: socket.socket) -> None:
        f = conn.makefile("rwb")
        for line in f:
            req = json.loads(line)
            rid = req.get("id")
            if req.get("verb") == "hook":
                out = {"id": rid, "ok": True, "answers": [{"kind": "prompt", "text": "New Kiwi Channels messages for you (bench):\n#12 @bob: hi"}]}
            elif req.get("verb") == "cmd":
                out = {"id": rid, "ok": True, "data": [
                    {"id": "T7", "title": "Remove agent worktrees", "owner": "@quick-wren", "state": "doing"},
                    {"id": "T8", "title": "Port hooks", "owner": None, "state": "open"},
                ]}
            else:
                out = {"id": rid, "ok": True}
            f.write((json.dumps(out) + "\n").encode())
            f.flush()
        conn.close()

    def accept() -> None:
        while True:
            c, _ = srv.accept()
            threading.Thread(target=serve, args=(c,), daemon=True).start()

    threading.Thread(target=accept, daemon=True).start()


def run_once(argv, env, stdin):
    t0 = time.perf_counter()
    p = subprocess.run(argv, input=stdin, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    return (time.perf_counter() - t0) * 1000, p.returncode, p.stderr.decode(errors="replace")


def used_kb(argv, env, stdin):
    if platform.system() == "Darwin":
        _, _, err = run_once(["/usr/bin/time", "-l", *argv], env, stdin)
        peak = re.search(r"(\d+)\s+maximum resident set size", err)
        own = re.search(r"(\d+)\s+peak memory footprint", err)
        return (int(peak.group(1)) // 1024, int(own.group(1)) // 1024) if peak and own else None
    _, _, err = run_once(argv, dict(env, CHANNELS_MEASURE="1"), stdin)
    m = re.search(r"channels-measure: peak_kb=(\d+) file_kb=(\d+)", err)
    return (int(m.group(1)), int(m.group(1)) - int(m.group(2))) if m else None


def mb(kb):
    return "-" if kb is None else f"{kb / 1024:.1f} MB"


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("binary")
    ap.add_argument("--runs", type=int, default=200)
    ap.add_argument("--budget-mb", type=float)
    ap.add_argument("--mac-budget-mb", type=float)
    ap.add_argument("--json")
    a = ap.parse_args()
    binary = os.path.abspath(a.binary)
    home = tempfile.mkdtemp(prefix="channels-measure-")
    stand_in_daemon(home)
    env = {k: v for k, v in os.environ.items() if not k.startswith(("KIWI_", "CHANNELS_"))}
    env.update(CHANNELS_HOME=home, NO_COLOR="1")

    cases = [
        ("true (spawn floor)", [shutil.which("true") or "/usr/bin/true"], None, False),
        ("channels --version", [binary, "--version"], None, True),
        ("channels task (one cmd)", [binary, "task"], None, True),
        ("channels hook prompt", [binary, "hook", "prompt"], HOOK_INPUT, True),
    ]
    rows = []
    for name, argv, stdin, ours in cases:
        _, code, err = run_once(argv, env, stdin)
        if code != 0:
            print(f"{name} exited {code}: {err.strip()}", file=sys.stderr)
            return 2
        for _ in range(5):
            run_once(argv, env, stdin)
        walls = sorted(run_once(argv, env, stdin)[0] for _ in range(a.runs))
        runs = [used_kb(argv, env, stdin) for _ in range(15)] if ours else []
        used = [u for u in runs if u]
        if len(used) < len(runs):
            print(f"{name} doesn't say how much memory it used: the binary is older than "
                  "this script, or the system gives no numbers", file=sys.stderr)
            return 2
        rows.append({
            "case": name,
            "wall_ms_median": round(statistics.median(walls), 2),
            "wall_ms_p95": round(walls[int(len(walls) * 0.95)], 2),
            "peak_kb": int(statistics.median(peak for peak, _ in used)) if used else None,
            "own_kb": int(statistics.median(own for _, own in used)) if used else None,
        })

    size = os.path.getsize(binary)
    print(f"channels {platform.system()} {platform.machine()}, binary {size / 1e6:.1f} MB, {a.runs} runs\n")
    print("| | wall median | wall p95 | peak RSS | own memory |")
    print("|---|---|---|---|---|")
    for r in rows:
        print(f"| {r['case']} | {r['wall_ms_median']} ms | {r['wall_ms_p95']} ms | {mb(r['peak_kb'])} | {mb(r['own_kb'])} |")
    if a.json:
        with open(a.json, "w") as f:
            json.dump({"binary_bytes": size, "os": platform.system(), "arch": platform.machine(), "rows": rows}, f, indent=2)
    budget_mb = a.mac_budget_mb if platform.system() == "Darwin" else a.budget_mb
    if budget_mb is not None:
        over = [r for r in rows if r["own_kb"] and r["own_kb"] > budget_mb * 1024]
        if over:
            print(f"\nover {budget_mb} MB of its own: " + ", ".join(r["case"] for r in over), file=sys.stderr)
            return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
