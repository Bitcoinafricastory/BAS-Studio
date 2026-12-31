#!/usr/bin/env bash
# Packs a finished `BUILD_STANDALONE=1 next build` into one file.
#   droplet/pack.sh out.tar.gz
set -euo pipefail
[[ -f .next/standalone/server.js ]] || { echo "Build with BUILD_STANDALONE=1 first."; exit 1; }
mkdir -p .next/standalone/.next
cp -R public .next/standalone/
cp -R .next/static .next/standalone/.next/
# Settings live on the server, never in a build (this repository is public).
find .next/standalone -maxdepth 1 -name '.env*' -delete
tar -czf "$1" -C .next/standalone .
