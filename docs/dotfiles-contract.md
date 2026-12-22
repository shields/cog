<!--
Copyright © 2026 Michael Shields

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
-->

# The contract with dotfiles

cog needs from a dotfiles checkout:

- a git work tree with an executable `./provision.sh [MODULE...]` that honours
  `DOTFILES_KEEP_BREW_DOWNLOADS` and leaves Homebrew at
  `/home/linuxbrew/.linuxbrew` with `uv`, `gh` and the `claude-code@latest` and
  `codex` casks;
- `.claude/settings.json` with a non-empty `permissions.deny` that includes the
  five `git push` rules the gateway setup removes (`Bash(git push*)`,
  `Bash(git -C * push*)`, `Bash(git -c * push*)`, `Bash(git --git-dir* push*)`
  and `Bash(git --work-tree* push*)`), a `PreToolUse` hook whose command
  contains `git_guard.py`, and optionally `statusLine`;
- `tools/configure_codex.py`, which cog runs again after it writes the throwaway
  marker;
- `~/.codex/rules/no-push.rules`, which cog removes in a gateway guest.

dotfiles reads two marker files that cog writes in the guest:
`/etc/cog-throwaway`, whose presence makes the machine a throwaway VM, and
`/etc/cog-gateway`, one line holding the VM's UUID, or `cloudflare`. Which of
its files read them is up to dotfiles, and cog does not check. Where the second
file holds a UUID, dotfiles' `wt` names a new worktree's branch
`cog/UUID/worktree-NAME`, since the gateway accepts pushes only to `cog/UUID/*`.
A marker that holds anything else, such as `cloudflare`, makes `wt` fail with
`invalid GitHub gateway identity`.
The dotfiles README points here for the contract, and
`tests/test_cog_contract.py` there checks dotfiles' side of it and lists the
files that read the markers.

Model access in a Lima guest also relies on dotfiles. Where `/etc/cog-gateway`
exists, `.zshenv` exports `SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS` and
`REQUESTS_CA_BUNDLE` as the system bundle, which holds the gateway's CA, so
Claude Code trusts the gateway for `api.anthropic.com` and `api.fireworks.ai`.
On Linux, `.zshrc` exports `CLAUDE_CODE_OAUTH_TOKEN` from
`~/.config/secrets/CLAUDE_CODE_OAUTH_TOKEN`, where cog writes the placeholder,
so Claude Code sends `Authorization: Bearer cog` and stays in direct mode. `cg`
sends the content of `~/.config/secrets/FIREWORKS_API_KEY`, the placeholder
again, as the bearer token to `https://api.fireworks.ai/inference` and no other
credential.

`cog new` checks the first two of these at its end (see
[Claude Code](claude-code.md)), so `.zshenv` must export `NODE_EXTRA_CA_CERTS`
as `/etc/ssl/certs/ca-certificates.crt` and `.zshrc` must export
`CLAUDE_CODE_OAUTH_TOKEN` from its secrets file. It does not check
`SSL_CERT_FILE`, `REQUESTS_CA_BUNDLE` or `cg`.

For Codex, cog appends `[features]` with `apps = false` and `plugins = false` to
`/etc/codex/requirements.toml` in a guest that it wires to `chatgpt.com`. Codex
reads that file above `~/.codex/config.toml`, which `tools/configure_codex.py`
writes, so dotfiles cannot turn those two features on there, and
`setup-model-gateway codex` fails when the file already has another `[features]`
table.

On the Mac, dotfiles' `c`, and the `claude` function of its shell, read what
`cog proxy enable` writes. Where `~/.config/secrets/cog/proxy-url` exists, each
runs `cog proxy status`, starts nothing unless the output begins with
`listening `, and then exports `HTTPS_PROXY` (the file's content),
`NODE_EXTRA_CA_CERTS` (`~/.local/state/cog/ca.pem`), `CLAUDE_CODE_OAUTH_TOKEN`
(`cog`) and a `NO_PROXY` for the loopback names to the `claude` it starts alone.
A change to either path, to that word of `cog proxy status` or to the
placeholder needs the same change in dotfiles.

In a pooled session (a Lima guest, or Claude Code on the Mac behind
`cog proxy`), dotfiles' status line shows the pool instead of asking Anthropic's
usage endpoint, which refuses a pool token. It fetches
`GET https://api.anthropic.com/__cog__/pool`, which the instance server answers
for that host alone, beside the health path and with the same request checks and
refusal of a disabled VM. It needs no credential and writes no audit row and no
log line. Fireworks does not serve it, and the answer is only for the exact
target with GET: a query string, HEAD or POST goes upstream. The answer is
status 200, `Content-Type: application/json`, `Cache-Control: no-store` and one
object, with every time in milliseconds since the epoch:

- `state`: `usable`, or `unusable` with `current` null and `accounts` empty. No
  reason is given.
- `now`: the gateway's clock, so that a reader whose own clock has drifted still
  computes the right durations.
- `current`: the name of the account that this VM's next pooled request would
  use, counting every window, as for a request whose model is unknown (see
  [The Claude pool](claude-code.md#the-claude-pool)); a request for a model
  that a window does not count may go to another account.
- `accounts`: for each account its `name`, `held`, `heldUntil` (or null), `hold`
  (`limit` for a request that the rate limit rejected, `refused` for a 401, or
  null), `holdEstimated` and `buckets`. `heldUntil` is the provider's reset for
  a `limit` hold that came with one, so `holdEstimated` is false then. It is
  true when the gateway chose the end itself (five minutes for a rejection with
  no usable reset, ten for a 401), and null when the account is not held. A
  hold that an older gateway saved, with no record of which it is, also reads
  as true, until it ends or the provider rejects the account again with a
  reset. A bucket has `bucket` (the middle of the header name
  `anthropic-ratelimit-unified-BUCKET-utilization`: `5h`, `7d`, `7d_oi`),
  `utilization` (a fraction that can be more than one), `expires` (the window's
  reset; for a reading with no usable one, the reset an earlier reading gave
  while it is still ahead, or else an hour after the reading) and `estimated`
  (true when `expires` is that hour, so no window is known to begin then).
  Anthropic's weekly windows run on a fixed cycle, so once a weekly bucket's
  reset passes, the gateway reports the next window in the cycle as unused
  (`utilization` 0, `expires` the next reset in that cycle, `estimated` false)
  until a response gives a reading of it. `cog account status` writes `~` before
  each time that is an estimate: `held until ~...Z` and `until ~...Z`.

No token, path or error text appears, but any program in a VM can read every
account's name and how full it is. A request that a program in a VM sends can
draw a 401 (see [The Claude pool](claude-code.md#the-claude-pool)), so `refused`
shows that the provider answered 401 to some request, not that the token is bad.
The status line detects a pooled session on the Mac from an `HTTPS_PROXY` of the
shape that `cog proxy enable` writes (`http://cog:KEY@[::1]:PORT`), with the CA
at `~/.local/state/cog/ca.pem`, and in a guest from `/etc/cog-gateway` with the
placeholder token. A change to the path, the shape or either sign needs the same
change in dotfiles.
