#!/usr/bin/env bash
# Scan tracked (or staged) files for personal data before it reaches git history.
#
#   scripts/dev/pii-scan.sh [--staged] [--generic-only]
#
# Layer 1: generic patterns (CPF, CNPJ, +55 phones, emails, 13-19 digit card
#          numbers) minus the exact strings in scripts/dev/pii-allowlist.txt.
# Layer 2: private denylist at ${SALDO_HOME:-$HOME/.saldo}/pii_denylist, one
#          term per line, matched case- and accent-insensitively. The terms
#          are never printed: a hit reports file:line and the denylist line.
#
# Exit 1 on any finding, 0 otherwise.
set -euo pipefail

staged=0
generic_only=0
for arg in "$@"; do
  case "$arg" in
    --staged) staged=1 ;;
    --generic-only) generic_only=1 ;;
    -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
    *) echo "pii-scan: unknown option $arg" >&2; exit 2 ;;
  esac
done

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(git rev-parse --show-toplevel)"
cd "$root"
allowlist="${PII_ALLOWLIST:-$script_dir/pii-allowlist.txt}"
denylist="${SALDO_HOME:-$HOME/.saldo}/pii_denylist"
if [ "$generic_only" = 1 ]; then denylist=""; fi

export PII_STAGED="$staged" PII_ALLOWLIST_FILE="$allowlist" PII_DENYLIST_FILE="$denylist"
exec python3 -I - <<'PY'
import os, re, subprocess, sys, unicodedata

staged = os.environ["PII_STAGED"] == "1"
allow_file = os.environ["PII_ALLOWLIST_FILE"]
deny_file = os.environ["PII_DENYLIST_FILE"]

def git(*args):
    return subprocess.run(["git", *args], check=True, capture_output=True).stdout

if staged:
    names = git("diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z").split(b"\0")
else:
    names = git("ls-files", "-z").split(b"\0")
files = [n.decode("utf-8", "surrogateescape") for n in names if n]

allowed = set()
if os.path.isfile(allow_file):
    for raw in open(allow_file, encoding="utf-8"):
        line = raw.rstrip("\n")
        if line and not line.startswith("#"):
            allowed.add(line)

GENERIC = [
    ("CPF", re.compile(r"(?<!\d)\d{3}\.\d{3}\.\d{3}-\d{2}(?!\d)")),
    ("CNPJ", re.compile(r"(?<!\d)\d{2}\.\d{3}\.\d{3}/\d{4}-\d{2}(?!\d)")),
    ("phone", re.compile(r"\+55[ .-]?\(?\d{2}\)?[ .-]?9?\d{4}[ .-]?\d{4}(?!\d)")),
    ("email", re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}")),
    ("card", re.compile(r"(?<![\d.])\d{13,19}(?![\d.])")),
    ("card", re.compile(r"(?<!\d)\d{4}([ -])\d{4}\1\d{4}\1\d{1,7}(?!\d)")),
]

def fold(text):
    text = unicodedata.normalize("NFKD", text)
    return "".join(c for c in text if not unicodedata.combining(c)).casefold()

terms = []  # (denylist line number, folded term)
if deny_file and os.path.isfile(deny_file):
    for number, raw in enumerate(open(deny_file, encoding="utf-8", errors="replace"), 1):
        term = fold(raw.strip())
        if term and not raw.lstrip().startswith("#"):
            terms.append((number, term))

def content(path):
    if staged:
        try:
            return git("show", ":" + path)
        except subprocess.CalledProcessError:
            return None
    try:
        with open(path, "rb") as handle:
            return handle.read()
    except OSError:
        return None

findings = 0
for path in files:
    if os.path.basename(path) == "package-lock.json":
        continue
    data = content(path)
    if data is None or b"\0" in data[:8000]:
        continue
    for lineno, line in enumerate(data.decode("utf-8", "replace").splitlines(), 1):
        for kind, pattern in GENERIC:
            for match in pattern.finditer(line):
                if match.group(0) in allowed:
                    continue
                # Matched text is deliberately not printed: it may be real.
                print(f"{path}:{lineno}: {kind}")
                findings += 1
        if terms:
            folded = fold(line)
            for number, term in terms:
                if term in folded:
                    print(f"{path}:{lineno}: denylist entry at line {number}")
                    findings += 1

if findings:
    print(f"pii-scan: {findings} finding(s)", file=sys.stderr)
    sys.exit(1)
PY
