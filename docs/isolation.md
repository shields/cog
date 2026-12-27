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

# What is isolated

Isolated, with `lima/dev.yaml` as the source:

- No host directory is mounted. `cog base` fails if `~/.lima/_config` has
  added any.
- No guest port is forwarded to the Mac. Lima still opens `127.0.0.1` ports on
  the Mac for SSH and for its DNS resolver, which other programs on the Mac can
  reach. The gateway has one reverse Unix socket forward per VM.
- On enrolled VMs, the Tailscale interface accepts SSH. Guest services on
  other ports and forwarded traffic are dropped. The VM keeps Lima DNS and
  does not accept subnet routes.
- The SSH agent is not forwarded, and the proxy environment is not propagated.
- An nftables filter in the guest rejects connections to the Mac
  (`192.168.5.2`, also `host.lima.internal`), to the private ranges
  `10.0.0.0/8`, `172.16.0.0/12` and `192.168.0.0/16`, to `100.64.0.0/10`, to
  `169.254.0.0/16` and to `fc00::/7`. The VM may use only DNS and DHCP at
  `192.168.5.2`.
- The guest routes nothing, so a container runtime that needs the guest to
  route, such as rootful Docker, has no network (see
  [Docker in a VM](docker.md)).
- Lima itself refuses to pass a connection from the guest on to the Mac's
  loopback, for services bound to `127.0.0.1` or to every address. This is on
  the Mac's side, so it holds for a guest whose filter is gone. It does not
  cover the Mac's LAN address, which only the filter rejects.

A VM holds no real Claude credential: its Claude Code sends the placeholder
`cog`, and the gateway adds a pool token on the Mac. While the `/etc/hosts`
mapping is installed, a program in the guest that sends its own Anthropic API
key or login to `api.anthropic.com` is refused with 403, since the gateway
accepts only the placeholder or no credential. The gateway attributes each
request to the VM, and `cog logs NAME` shows it, except `GET /__cog__/pool`,
which has no row. A VM made with `--no-claude` has no mapping and keeps
whatever login it makes. The gateway does not record which VMs were wired for
a model, so a program with root in such a VM can still reach the pool by
mapping the name itself.

The same holds for Fireworks when the Mac has a key file: the VM holds only the
placeholder `cog` for `api.fireworks.ai`, the gateway adds the key on the Mac,
and any other credential, or `x-api-key`, sent to that name is refused with 403.

Not isolated:

- The internet. The agents need it, so HTTPS and every other public address
  work, and so does DNS, through Lima's resolver on the Mac.
- Anything with root in the VM. `sudo` needs no password, so a process there can
  delete the filter or the GitHub hosts mapping. These controls stop ordinary
  clients, not a determined attacker. Without the filter the VM reaches the
  Mac's LAN address and the private ranges, though still not the Mac's
  loopback.
- Direct connections to GitHub IPs, other GitHub hostnames or a new outbound
  proxy. General internet access is unrestricted, so the gateway cannot force
  every possible GitHub connection through itself. It does keep its app tokens
  off the VM; the policy is a boundary around those tokens, not around arbitrary
  network traffic or credentials acquired by the guest.
- A login that a VM makes for itself, such as `codex login --device-auth` after
  `--no-codex`. Agents can read and send it to public addresses. A wired VM
  holds no Codex token, no GitHub App token and no refresh token.
- What a Codex account on the Mac allows, as soon as one exists. The gateway
  lends the login for the six paths in [The Codex accounts](codex.md) and
  passes the answers through, so a guest can use the account's quota and read
  what `wham/usage` reports, until `cog disable NAME` or `cog account rm codex`.
  Any enabled VM can reach it, wired or not.
- What a Fireworks key on the Mac allows. The gateway forwards any path on
  `api.fireworks.ai` with it, as it does for the Claude token, so anything in an
  enabled VM can do what the key allows without reading it, until
  `cog disable NAME` or removing the key file stops it.
- The Mac's own public address, if it has one. Only the private ranges are
  rejected.

## What the agents may do

`guest/throwaway.sh --claude-settings FILE` makes a machine a throwaway
environment. It creates `/etc/cog-throwaway`, which dotfiles' `.zshrc` tests
(without a fork) and only on Linux; the Mac and a persistent Linux box have no
such file and keep their sandboxed, prompting behavior.

- Claude Code gets `/etc/claude-code/managed-settings.json`, which no other
  settings file overrides. It starts in `bypassPermissions` mode and disables
  the sandbox. Managed settings are the only source of permission rules and
  hooks, since ask rules still prompt in that mode. The ask rules of dotfiles'
  `.claude/settings.json` (installs that change the machine) therefore do not
  apply, and neither do hooks from a project's own `.claude/settings.json`. In
  dotfiles' `c`, the usual `--permission-mode=auto` and sandbox settings are
  left out, because they would override managed settings.
- Codex gets `/etc/codex/config.toml` with `approval_policy = "never"` and
  `default_permissions = ":danger-full-access"`, and a rules file that forbids
  `gh api` write methods. `~/.codex/config.toml` overrides any key it sets, so
  the dotfiles checkout's `tools/configure_codex.py` detects
  `/etc/cog-throwaway` and selects the same full-access profile there. The
  network proxy is disabled in both configs. Re-provisioning preserves these
  settings. `cx` is plain `codex`.
- In a gateway VM, `git_guard.py` and the installed deny rules allow `git push`;
  the gateway checks the destinations against `cog/VM-ID/*`. The hook still
  stops `git commit --no-verify`, and the agent policies still refuse the listed
  `gh` write commands. The hook also refuses `gh api` with a method other than
  GET or HEAD, and with `-f`, `-F` or `--input` unless it names GET or HEAD; a
  GraphQL query is exempt. The deny rules refuse `gh api` write methods as well,
  and Claude Code's matcher also looks inside a quoted `$(...)`, which the hook
  does not. The gateway is the final check for API calls.
- Both backends run `configure-github-access.sh`. It removes the five
  `git push` deny rules from the managed settings, deletes
  `~/.codex/rules/no-push.rules` and writes the Lima VM's UUID or `cloudflare`
  to `/etc/cog-gateway`. With the marker present, dotfiles' `provision.sh`
  configures only gist.github.com's credential helper.
- On Lima, `setup-github-gateway` also installs the CA, the `/etc/hosts`
  mapping of the GitHub hosts to `127.0.0.1` and the relay unit
  `cog-gateway`. `setup-model-gateway` then adds the mappings of
  `api.anthropic.com` (`claude`), `api.fireworks.ai` (`fireworks`) and
  `chatgpt.com` (`codex`) to the same relay, and `codex` also pins `apps` and
  `plugins` off in `/etc/codex/requirements.toml`. The Cloudflare image does not
  run it.
- Both backends tell agents their exact `cog/VM-ID/*` namespace and instruct
  them to fetch and rebase onto the updated base branch before every push.
  They also give the `curl` command that opens a pull request, the one GitHub
  API write that the gateway allows, since the `gh` rules above refuse it. The
  instructions survive re-provisioning in Claude Code's
  `/etc/claude-code/CLAUDE.md` and Codex's `/etc/codex/requirements.toml`. On
  Cloudflare, dotfiles' `wt` refuses to create a worktree because the gateway
  marker holds `cloudflare`.
