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

set -euo pipefail

[[ $# -eq 1 && $1 =~ ^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$ ]] || {
    printf '%s\n' 'install-push-instructions.sh: expected the VM instance ID' >&2
    exit 1
}

claude_md='' requirements=''
trap 'rm -f "$claude_md" "$requirements"' EXIT
claude_md=$(mktemp /etc/claude-code/.CLAUDE.md.XXXXXX)
requirements=$(mktemp /etc/codex/.requirements.toml.XXXXXX)

# Provisioning regenerates the agents' instruction files in the guest user's
# home, so the namespace goes in the system-wide ones.
sed "s/VM-ID/$1/g" >"$claude_md" <<'EOF'
Push to GitHub only branches named `cog/VM-ID/NAME`. For example, create your
branch with `git switch -c cog/VM-ID/fix-login`. Before every push, fetch the
latest tip of your base branch from its remote and rebase your work onto that
commit. For the first push, use `git push -u origin HEAD`.
The gateway rejects other pushes, branch deletions, and pushes to
repositories the user has not granted push access to.
To open a pull request from a branch you pushed, post to the REST API with
curl, since `gh pr create` and `gh api` writes are refused here:

    jq -n --arg title TITLE --arg body BODY --arg base main \
      --arg head cog/VM-ID/NAME '$ARGS.named' |
      curl -sS --fail-with-body --json @- \
        https://api.github.com/repos/OWNER/REPO/pulls

The gateway accepts only `title`, `head`, `base`, `body` and `draft` there.
`head` must be one of your `cog/VM-ID/` branches, `base` a branch outside
`cog/`, and `draft` a boolean, which takes `--argjson draft true`. The gateway
rejects every other GitHub write, such as editing, commenting on or merging a
pull request. Tell the user which branch you pushed and the URL of a pull
request you opened.
EOF
{
    printf '%s\n' "additional_developer_instructions = '''"
    cat "$claude_md"
    printf '%s\n' "'''"
} >"$requirements"
chmod 644 "$claude_md" "$requirements"
mv -f "$claude_md" /etc/claude-code/CLAUDE.md
mv -f "$requirements" /etc/codex/requirements.toml
