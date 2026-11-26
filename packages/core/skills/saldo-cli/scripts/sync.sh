#!/usr/bin/env bash
set -euo pipefail

# Owner use: runs the built `saldo sync` of the core package with the same arguments.
# An agent runs it only when the owner asks for a sync.
#
# The skill is installed as a symlink (~/.claude/skills/saldo-cli -> <package>/skills/saldo-cli),
# so resolve this file's real location before walking up to the core package,
# then run its built `saldo sync` with the same arguments.
source_path="${BASH_SOURCE[0]}"
while [[ -L "$source_path" ]]; do
  link_dir="$(cd -P -- "$(dirname -- "$source_path")" && pwd)"
  source_path="$(readlink -- "$source_path")"
  [[ "$source_path" == /* ]] || source_path="$link_dir/$source_path"
done
package_dir="$(cd -P -- "$(dirname -- "$source_path")/../../.." && pwd)"
cli="$package_dir/dist/src/cli/index.js"
if [[ ! -f "$cli" ]]; then
  printf 'Error: Saldo is not built; run npm run build in %s\n' "$package_dir" >&2
  exit 1
fi
exec node "$cli" sync "$@"
