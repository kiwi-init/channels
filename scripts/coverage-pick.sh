#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
python3 - "${1:-}" <<'PY'
import subprocess, sys, re

ALL = ["static", "test-unit", "test-flows", "build", "doc", "fuzz", "desktop-mac", "desktop-linux", "cli-macos"]

def every():
    print(" ".join(ALL))
    sys.exit(0)

if sys.argv[1]:
    every()
subject = subprocess.run(["git", "log", "-1", "--format=%s", "HEAD"], capture_output=True, text=True).stdout.strip()
if re.match(r"^kiwi \d{4}\.\d{1,2}\.\d+(-rc\.\d+)?$", subject):
    every()

try:
    base = subprocess.run(["git", "merge-base", "HEAD", "origin/main"], capture_output=True, text=True, check=True).stdout.strip()
    files = subprocess.run(["git", "diff", "--name-only", base, "HEAD"], capture_output=True, text=True, check=True).stdout.splitlines()
except subprocess.CalledProcessError:
    every()
if not base or not files:
    every()

def load_areas(path):
    try:
        import yaml
        return yaml.safe_load(open(path))["areas"]
    except ImportError:
        areas = {}
        cur = None
        in_paths = False
        for raw in open(path):
            line = raw.split("#", 1)[0].rstrip()
            if not line.strip() or line.strip() == "areas:":
                continue
            m = re.match(r"^  ([A-Za-z0-9_-]+):$", line)
            if m:
                cur = m.group(1)
                areas[cur] = {"paths": [], "skip": []}
                in_paths = False
                continue
            if cur is None:
                continue
            if line.strip() == "paths:":
                in_paths = True
                continue
            m = re.match(r"^    skip:\s*\[([^\]]*)\]", line)
            if m:
                areas[cur]["skip"] = [s.strip() for s in m.group(1).split(",") if s.strip()]
                in_paths = False
                continue
            if in_paths:
                m = re.match(r"^\s*-\s*(.+)$", line)
                if m:
                    areas[cur]["paths"].append(m.group(1).strip().strip("'\""))
        return areas

areas = load_areas(".github/coverage.yml")
touched = set()
for f in files:
    claimed = False
    for name, a in areas.items():
        if any(f.startswith(p) for p in a["paths"]):
            touched.add(name)
            claimed = True
    if not claimed:
        every()

skip = set(areas[touched.pop()]["skip"]) if touched else set()
for name in touched:
    skip &= set(areas[name]["skip"])

print(" ".join(j for j in ALL if j not in skip))
PY
