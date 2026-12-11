#!/usr/bin/env bash
# Opens a REAL omp against the working-tree extension in a throwaway HOME + project.
# Everything lives in a mktemp dir under /tmp, kept across omp restarts and deleted on quit (any way out).
# Never touches ~/.omp. Usage: manual-session.sh
set -u
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd)"
command -v omp >/dev/null || { echo "need omp on PATH"; exit 2; }

S="$(mktemp -d /tmp/sps-manual.XXXXXX)"
trap 'rm -rf "$S"; echo "sandbox removed: $S"' EXIT
trap exit HUP TERM # closing the terminal still runs the EXIT cleanup

# Nested project A/B/C: omp runs in C, so A and B prompts show as [local:↑2 A] / [local:↑1 B].
A="$S/proj"; B="$A/api"; C="$B/svc"
mkdir -p "$S/home/.omp/agent" "$A/.agents/system-prompts-switch" "$B/.agents/system-prompts-switch" "$C/.agents/system-prompts-switch"
echo "setupVersion: 3" > "$S/home/.omp/agent/config.yml" # skips the first-run wizard
# alpha.md is long (scrolling, a very long line, a code block, a table, accents/emoji); beta.md is short (fits without scrolling).
cp "$(dirname "${BASH_SOURCE[0]}")/seed/alpha.md" "$(dirname "${BASH_SOURCE[0]}")/seed/beta.md" "$C/.agents/system-prompts-switch/"
# Same name at every level (rules.md) proves inherited prompts do not shadow each other.
printf '# style (grandparent A)\n\nAnswer in one sentence.\n' > "$A/.agents/system-prompts-switch/style.md"
printf '# rules (grandparent A)\n\nA-LEVEL RULES.\n' > "$A/.agents/system-prompts-switch/rules.md"
printf '# rules (parent B)\n\nB-LEVEL RULES.\n' > "$B/.agents/system-prompts-switch/rules.md"
printf '# api-only (parent B)\n\nOnly lives in B.\n' > "$B/.agents/system-prompts-switch/api-only.md"
printf '# rules (cwd C)\n\nC-LEVEL RULES.\n' > "$C/.agents/system-prompts-switch/rules.md"

echo "sandbox: $S (deleted when you quit). defaults.json lands under $S/home/.omp/agent/"
cd "$C" || exit 1

# The sandbox survives omp restarts, so persistence (defaults, -c, -r) can be tested; only [q] deletes it.
mode=""
while true; do
	HOME="$S/home" omp $mode -e "$REPO/extensions/index.ts"
	read -r -n1 -p $'\nomp exited. [Enter] new session  [c] omp -c  [r] omp -r  [q] quit and delete sandbox: ' key || break
	echo
	case "$key" in c) mode=-c ;; r) mode=-r ;; q | Q) break ;; *) mode="" ;; esac
done
