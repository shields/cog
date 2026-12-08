#!/bin/bash

# Copyright © 2026 Michael Shields
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

# List the Claude Code and Codex transcripts in this home as JSON lines, with
# paths relative to $HOME: a "file" line for each transcript and a "session"
# line with its working directory and git origin. Nothing else of a transcript
# is printed. cog sends this script to bash on standard input, which bash has
# read to its end before it runs the script, so the script must not read
# standard input itself.

set -euo pipefail

die() {
    printf 'list-sessions.sh: %s\n' "$*" >&2
    exit 1
}

[[ -n ${HOME:-} ]] || die "HOME is not set"
command -v jq >/dev/null || die "jq is not installed"
cd "$HOME"

listing=$(mktemp)
trap 'rm -f "$listing"' EXIT

# An agent chooses paths, working directories and remotes, and one argument of
# 128 KiB or more makes exec fail, which would end the whole listing; so they
# reach jq through files, never through its argument list.
emit_file() {
    jq -nc --rawfile path <(printf '%s' "$1") --argjson size "$2" \
        '{type: "file", path: $path, size: $size}'
}

emit_session() {
    # An agent chooses the file names that ids come from, and the Mac refuses
    # a whole listing that holds any other id.
    local LC_ALL=C pattern='^[A-Za-z0-9._-]{1,200}$'
    [[ $2 =~ $pattern && $2 != __proto__ ]] || return 0
    jq -nc --arg agent "$1" --arg id "$2" \
        --rawfile cwd <(printf '%s' "$3") --rawfile origin <(printf '%s' "$4") \
        '{type: "session", agent: $agent, id: $id,
          cwd: (if $cwd == "" then null else $cwd end),
          origin: (if $origin == "" then null else $origin end)}'
}

git_origin() {
    [[ -n $1 && -d $1 ]] || return 0
    git -C "$1" config --get remote.origin.url </dev/null 2>/dev/null || true
}

claude_cwd() {
    head -n 200 -- "$1" 2>/dev/null |
        jq -nrR 'first(inputs | fromjson? | objects | .cwd | strings) // empty' \
            2>/dev/null || true
}

codex_header() {
    local first
    case $1 in
    *.zst)
        command -v zstd >/dev/null || return 0
        first=$(zstd -dc -- "$1" 2>/dev/null | head -n 1 || true)
        ;;
    *)
        first=$(head -n 1 -- "$1" 2>/dev/null || true)
        ;;
    esac
    printf '%s\n' "$first" | jq -c '
        def text: if type == "string" then . else null end;
        select(type == "object" and .type == "session_meta")
        | .payload
        | {id: (.id | text), cwd: (.cwd | text),
           origin: (.git.repository_url | text)}' 2>/dev/null || true
}

if [[ -d .claude/projects ]]; then
    find .claude/projects -ignore_readdir_race -type f -name '*.jsonl' \
        -printf '%p\0%s\0' >"$listing"
    while IFS= read -r -d '' path && IFS= read -r -d '' size; do
        emit_file "$path" "$size"
        if [[ $path =~ ^\.claude/projects/[^/]+/([^/]+)\.jsonl$ ]]; then
            cwd=$(claude_cwd "$path")
            emit_session claude "${BASH_REMATCH[1]}" "$cwd" "$(git_origin "$cwd")"
        fi
    done <"$listing"
fi

if [[ -d .codex/sessions ]]; then
    find .codex/sessions -ignore_readdir_race -type f \
        \( -name '*.jsonl' -o -name '*.jsonl.zst' \) \
        -printf '%p\0%s\0' >"$listing"
    uuid='[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
    while IFS= read -r -d '' path && IFS= read -r -d '' size; do
        emit_file "$path" "$size"
        id=
        if [[ $path =~ ($uuid)\.jsonl(\.zst)?$ ]]; then
            id=${BASH_REMATCH[1]}
        fi
        header=$(codex_header "$path")
        cwd=
        origin=
        if [[ -n $header ]]; then
            header_id=$(jq -r '.id // empty' <<<"$header")
            [[ -z $header_id ]] || id=$header_id
            cwd=$(jq -r '.cwd // empty' <<<"$header")
            origin=$(jq -r '.origin // empty' <<<"$header")
        fi
        [[ -n $id ]] || continue
        [[ -n $origin ]] || origin=$(git_origin "$cwd")
        emit_session codex "$id" "$cwd" "$origin"
    done <"$listing"
fi
