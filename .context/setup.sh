#!/bin/bash
# Symlink Claude auto memory → .context/memory/ so repo is single source of truth
# Run from the project root: .context/setup.sh

set -e

CWD="$(cd "$(dirname "$0")/.." && pwd)"
CONTEXT_DIR="$CWD/.context/memory"
PARSED=$(echo "$CWD" | tr '/' '-')
CLAUDE_PROJECTS="$HOME/.claude/projects"
TARGET="$CLAUDE_PROJECTS/$PARSED/memory"

# Platform check
if [[ "$(uname -s)" == MINGW* ]] || [[ "$(uname -s)" == CYGWIN* ]]; then
  echo "Error: Native Windows detected. Run this from WSL instead."
  exit 1
fi

if [[ "$(uname -s)" == "Darwin" ]]; then
  echo "Note: macOS detected. Symlinks work fine here."
fi

# Source dir must exist
if [ ! -d "$CONTEXT_DIR" ]; then
  echo "Error: $CONTEXT_DIR not found."
  echo "Run this from the project root, or create .context/memory/ first."
  exit 1
fi

# Already a symlink pointing to the right place
if [ -L "$TARGET" ]; then
  current=$(readlink -f "$TARGET" 2>/dev/null || readlink "$TARGET")
  expected=$(readlink -f "$CONTEXT_DIR" 2>/dev/null || echo "$CONTEXT_DIR")
  if [ "$current" = "$expected" ]; then
    echo "Already linked: $TARGET → $CONTEXT_DIR"
    exit 0
  fi
  echo "Symlink exists but points to: $current"
  echo "Relinking to: $CONTEXT_DIR"
  rm "$TARGET"
fi

# Real directory exists — merge files into repo, then replace
if [ -d "$TARGET" ] && [ ! -L "$TARGET" ]; then
  file_count=$(find "$TARGET" -name "*.md" -maxdepth 1 2>/dev/null | wc -l)
  if [ "$file_count" -gt 0 ]; then
    echo "Existing memory directory found with $file_count .md files."
    echo "Merging into .context/memory/ (won't overwrite existing)..."
    cp -n "$TARGET"/*.md "$CONTEXT_DIR/" 2>/dev/null || true
  fi
  rm -rf "$TARGET"
  echo "Removed old directory."
fi

# Create parent and symlink
mkdir -p "$CLAUDE_PROJECTS/$PARSED"
ln -s "$CONTEXT_DIR" "$TARGET"

echo "Linked: $TARGET"
echo "     → $CONTEXT_DIR"
echo ""
echo "Claude auto memory now reads/writes directly to .context/memory/"
echo "Files are git-committable. On fresh install, just re-run this script."
