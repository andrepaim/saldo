#!/usr/bin/env bash
set -euo pipefail

skill_name="saldo-cli"
repo_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
skill_src="$repo_dir/skills/$skill_name"
claude_skills_dir="$HOME/.claude/skills"
codex_skills_dir="${CODEX_HOME:-$HOME/.codex}/skills"

[[ -d "$skill_src" ]] || { echo "error: $skill_src not found" >&2; exit 1; }

# True for a live symlink this installer made: it points at this checkout's
# skill directory, or at the skill directory of another checkout of this
# project, whose package.json two levels up has the top-level name "saldo" (a
# checkout with the skill at the root) or "@saldo/core" (packages/core). Node
# parses the manifest, since a text match would also accept a nested "name"
# such as an author's. A path suffix alone proves nothing, a broken link is
# never ours, and neither is one whose manifest node cannot read or parse (or
# no node at all): all of them stay with a warning. Plain bash tests only, so
# it runs on bash 3.2 without realpath.
is_our_link() {
  local link="$1" target
  local read_name='try { const m = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.exit(m !== null && typeof m === "object" && (m.name === "saldo" || m.name === "@saldo/core") ? 0 : 1); } catch { process.exit(1); }'
  [[ -L "$link" && -d "$link" ]] || return 1
  [[ "$link" -ef "$skill_src" ]] && return 0
  target="$(readlink "$link")"
  [[ "$target" == /* ]] || target="${link%/*}/$target"
  target="${target%/}"
  [[ "$target" == */skills/"$skill_name" && -f "$target/../../package.json" ]] || return 1
  command -v node >/dev/null 2>&1 || return 1
  node -e "$read_name" "$target/../../package.json" </dev/null >/dev/null 2>&1
}

# Explains why an existing destination was left in place.
leave_alone() {
  local destination="$1"
  if [[ -L "$destination" && ! -e "$destination" ]]; then
    echo "warning: $destination is a broken symlink; leaving it unchanged. Remove it yourself with: rm $(printf '%q' "$destination")" >&2
  else
    echo "warning: $destination exists and is not a link to this skill; leaving it unchanged" >&2
  fi
}

link_skill() {
  local target_dir="$1" destination="$1/$skill_name"
  mkdir -p "$target_dir"
  if is_our_link "$destination"; then
    rm "$destination"
  elif [[ -L "$destination" || -e "$destination" ]]; then
    leave_alone "$destination"
    return
  fi
  ln -s "$skill_src" "$destination"
  echo "linked $destination -> $skill_src"
}

unlink_skill() {
  local destination="$1/$skill_name"
  if is_our_link "$destination"; then
    rm "$destination"
    echo "removed $destination"
  elif [[ -L "$destination" || -e "$destination" ]]; then
    leave_alone "$destination"
  fi
}

if [[ "${1:-}" == "--uninstall" ]]; then
  unlink_skill "$claude_skills_dir"
  unlink_skill "$codex_skills_dir"
else
  link_skill "$claude_skills_dir"
  link_skill "$codex_skills_dir"
fi
