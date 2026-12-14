#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
# Run by the deploy tool before the service is switched to this version: every file parses on the
# unit's Node, and the settings file is JSON.
set -e
cd "$(dirname "$0")"
for f in afd.js uids.js anime.js audio.js oapgen.js fetch.js mp4.js hls.js demux.js m4a.js get.js; do
    node --check "$f"
done
node -e "JSON.parse(require('fs').readFileSync('config.json', 'utf8'))"
echo "anifats-d ok"
