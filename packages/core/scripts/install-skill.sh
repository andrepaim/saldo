#!/usr/bin/env bash
set -euo pipefail

skill_name="saldo-cli"
repo_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
skill_src="$repo_dir/skills/$skill_name"
claude_skills_dir="$HOME/.claude/skills"
codex_skills_dir="${CODEX_HOME:-$HOME/.codex}/skills"

[[ -d "$skill_src" ]] || { echo "error: $skill_src not found" >&2; exit 1; }

link_skill() {
  local target_dir="$1" destination="$1/$skill_name"
  mkdir -p "$target_dir"
  if [[ -L "$destination" ]]; then
    rm "$destination"
  elif [[ -e "$destination" ]]; then
    echo "warning: $destination exists and is not a symlink; leaving it unchanged" >&2
    return
  fi
  ln -s "$skill_src" "$destination"
  echo "linked $destination -> $skill_src"
}

unlink_skill() {
  local destination="$1/$skill_name"
  if [[ -L "$destination" ]]; then
    rm "$destination"
    echo "removed $destination"
  elif [[ -e "$destination" ]]; then
    echo "warning: $destination exists and is not a symlink; leaving it unchanged" >&2
  fi
}

if [[ "${1:-}" == "--uninstall" ]]; then
  unlink_skill "$claude_skills_dir"
  unlink_skill "$codex_skills_dir"
else
  link_skill "$claude_skills_dir"
  link_skill "$codex_skills_dir"
fi
