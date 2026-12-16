#!/bin/bash
set -euo pipefail
umask 077

[[ $(uname -s) == Darwin ]] || { echo 'This script requires macOS.' >&2; exit 1; }

repo=$(CDPATH='' cd "$(dirname "$0")/../.." && pwd)
remote="${ABLETON_USER_LIBRARY:-$HOME/Music/Ableton/User Library}/Remote Scripts/WaviNoteSeek"
fixture="${WAVI_GLASS_HARBOR_ROOT:-$HOME/wavi-ableton-rehearsal}"
ableton="${ABLETON_APP:-/Applications/Ableton Live 12 Trial.app}"
snapshot_items=(remote-script glass-harbor screenshots screencasts)

verify() {
  sw_vers
  printf 'Architecture: %s; hypervisor: %s\n' "$(uname -m)" "$(sysctl -n kern.hv_support)"
  printf 'Ableton: '
  /usr/libexec/PlistBuddy -c 'Print CFBundleShortVersionString' "$ableton/Contents/Info.plist" 2>/dev/null || echo 'not found'
  for app in '/Applications/FL Studio.app' "$HOME/Applications/FL Studio.app"; do
    [[ -d "$app" ]] || continue
    printf 'FL Studio (%s): ' "$app"
    /usr/libexec/PlistBuddy -c 'Print CFBundleShortVersionString' "$app/Contents/Info.plist"
  done
  for tool in node ffmpeg postgres psql supabase docker; do
    printf '%s: %s\n' "$tool" "$(command -v "$tool" || echo 'not on PATH')"
  done
  system_profiler SPAudioDataType
  for dir in "$repo" "$fixture" "$HOME/screencasts" "$HOME/screenshots"; do
    if [[ -d "$dir" ]]; then printf 'Present: %s\n' "$dir"; else printf 'Missing: %s\n' "$dir"; fi
  done
  if [[ -f "$remote/__init__.py" ]]; then
    shasum -a 256 "$remote/__init__.py"
    if cmp -s "$remote/__init__.py" "$repo/native/ableton/WaviNoteSeek/__init__.py"; then
      echo 'Installed Remote Script matches checkout'
    else
      echo 'Installed Remote Script differs from checkout'
    fi
  else
    echo 'Remote Script not installed'
  fi
  if [[ -f "$fixture/Glass Harbor Project/Glass Harbor.als" ]]; then
    shasum -a 256 "$fixture/Glass Harbor Project/Glass Harbor.als"
  fi
  echo 'Local backend and bridge listeners:'
  lsof -nP -iTCP -sTCP:LISTEN | grep -E ':(5432[0-9]?|47821|47822|5173|8080) \(LISTEN\)$' || true
}

case ${1:-verify} in
  verify)
    [[ $# -le 1 ]] || exit 2
    verify
    ;;
  snapshot)
    [[ $# == 2 && "$2" = /* && ! -e "$2" && ! -L "$2" ]] || {
      echo 'Usage: environment.sh snapshot /absolute/new-directory' >&2; exit 2;
    }
    [[ -f "$remote/__init__.py" && -f "$fixture/Glass Harbor Project/Glass Harbor.als" ]] || {
      echo 'The installed Remote Script or Glass Harbor Set is missing.' >&2; exit 1;
    }
    mkdir -m 700 "$2"
    ditto "$remote" "$2/remote-script"
    ditto "$fixture" "$2/glass-harbor"
    for item in screenshots screencasts; do
      if [[ -d "$HOME/$item" ]]; then ditto "$HOME/$item" "$2/$item"; fi
    done
    verify > "$2/inventory.txt"
    printf 'Snapshot saved to %s\n' "$2"
    ;;
  restore)
    [[ $# == 3 && -d "$2" && "$3" = /* && ! -e "$3" && ! -L "$3" ]] || {
      echo 'Usage: environment.sh restore /path/to/snapshot /absolute/new-directory' >&2; exit 2;
    }
    mkdir -m 700 "$3"
    for item in "${snapshot_items[@]}"; do
      if [[ -d "$2/$item" ]]; then ditto "$2/$item" "$3/$item"; fi
    done
    printf 'Files restored to %s; no installed files were changed.\n' "$3"
    ;;
  *)
    echo 'Usage: environment.sh [verify | snapshot <destination> | restore <snapshot> <destination>]' >&2
    exit 2
    ;;
esac
