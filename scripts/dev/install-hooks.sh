#!/usr/bin/env bash
# Install a pre-commit hook that runs both PII scan layers on staged files.
set -euo pipefail

root="$(git rev-parse --show-toplevel)"
hook="$(git -C "$root" rev-parse --git-path hooks/pre-commit)"
case "$hook" in /*) ;; *) hook="$root/$hook" ;; esac
mkdir -p "$(dirname "$hook")"

if [ -e "$hook" ] && ! grep -q "saldo-pii-scan" "$hook"; then
  echo "install-hooks: $hook already exists and is not ours; not overwriting" >&2
  exit 1
fi

cat > "$hook" <<HOOK
#!/usr/bin/env bash
# saldo-pii-scan: installed by scripts/dev/install-hooks.sh
exec "$root/scripts/dev/pii-scan.sh" --staged
HOOK
chmod +x "$hook"
echo "Installed pre-commit hook at $hook"
