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

# cog

cog makes throwaway machines where Claude Code and Codex run with no sandbox and
no permission prompts, and keeps what those agents can reach outside the machine
small. A machine is a Debian 13 VM on a Mac (Lima 2.3.0 or later, vz, arm64) or
a Cloudflare container. Its GitHub access goes through a gateway that holds the
GitHub App tokens on the Mac or in a Cloudflare Worker, so the machine itself
never has one.

cog isolates, and does not hide, what the agents can do inside the machine: the
agents run with full access there, and anything with root can undo the network
rules. What remains is limited to state outside it: the deny rules, the
`git_guard.py` hook from dotfiles, the gateway and the network isolation
described in [What is isolated](docs/isolation.md).

The VM and gateway files come from shields/dotfiles, where they started. A base
VM and the Cloudflare image are built from a dotfiles checkout: cog runs that
checkout's `provision.sh`, then applies the throwaway policy, and `cog new` adds
the GitHub relay and the secrets to each VM.

## Installing

The Mac needs `limactl`, `git`, `tar`, `gitleaks` 8.19 or newer, `jq`, `socat`,
`gh`, `bun` and `openssl` (macOS ships one). The Homebrew modules in dotfiles
(`brew/*.Brewfile` there) install them; cog installs none itself, because
`brew bundle cleanup` in dotfiles' `provision.sh` would remove it again. Public
checkouts work without a `gh` login; for GitHub App authorization, log in to
`gh` on the Mac. Run `make setup` for the dependencies of the tests.

From the cog checkout, run `./install.sh` (or `make install`) as the logged-in
macOS user, without `sudo`. The installer compiles one executable, installs it
as `~/.local/share/cog/cog`, links `~/bin/cog` to it and loads the
`dev.msrl.cog.gateway` LaunchAgent running `cog gateway serve`. It also loads
`dev.msrl.cog.sessions`, which pulls the
[session archive](docs/session-archive.md) every 15 minutes. Reinstall the same
way after updating the checkout; nothing installed points into the checkout.

If the installer fails after it has stopped the running gateway, it puts the
previous gateway back, starts it and exits 1 with one line that says whether
that gateway is healthy; a first install has none to put back. To investigate,
read `~/Library/Logs/dev.msrl.cog.gateway.err`; standard output goes to the
adjacent `.out` file. If the installer was killed, the next install refuses to
start until `./install.sh --uninstall` removes what it left. It also stops,
changing nothing, when a gateway that launchd did not start is answering, such
as a `cog gateway serve` left running in a terminal: stop that gateway and
install again.

`./install.sh --uninstall` unloads both agents and removes their plists, the
binary, the profile and the link. It keeps logs, `~/.local/state/cog`,
`~/.config/secrets/cog`, `~/.config/cog` and the VMs. If `cog proxy enable` has
run, run `cog proxy disable` first: the kept `proxy-url` makes dotfiles' `c`
fail, with `cog` gone, until you delete that file.

A VM made before the gateway's sockets moved to `~/.local/state/cog/sock` loses
gateway access. When the gateway starts, it disables each such registration and
writes a line to the `.err` log that names the VM and its ID. Run `cog rm NAME`
and make the VM again with `cog new`; `cog rm` still deletes it and cleans up
its Tailscale device, and `cog logs ID` still shows its history. With the
session archive configured, `cog rm` first saves the VM's sessions, which needs
it running, or takes `--discard-sessions`.

Homebrew has an unrelated formula named `cog`. While `~/bin` comes before
Homebrew's directory on `PATH`, as dotfiles' `.zshrc` arranges, `~/bin/cog`
shadows it; do not install the formula where this order does not hold.

[Installing: details](docs/installing.md) covers the gateway's sandbox profile,
the rollback, the sessions agent and the commands that run `gh`.

## Commands

`cog help` lists the VM, gateway and Cloudflare commands.

```
cog base [--dotfiles DIR] [MODULE...]
cog new [NAME] [--repo OWNER/REPO | --no-repo] [--no-claude] [--no-codex]
cog grant NAME [OWNER/REPO ...] [--profile read|cog]
cog account add claude|codex NAME | rm claude|codex NAME | rename claude|codex OLD NEW | list | status
cog proxy enable | disable | status | logs [--follow|--all]
cog tailscale config CLIENT-ID
cog disable NAME
cog rm NAME [--discard-sessions]
cog list | ls
```

`cog help` also lists commands that other documents describe: `revoke`, `show`,
`edit`, `logs` and `authorize` in [GitHub access](docs/github-access.md),
`cloud` in [Cloudflare containers](docs/cloudflare.md), `sessions` in
[Session archive](docs/session-archive.md), and `gateway serve|health`, which
is the daemon that launchd runs and its health check.

- `cog base` builds the base VM `cog-base` once, and again to refresh it; it
  takes tens of minutes. `COG_BASE` replaces the name `cog-base`.
- `cog new` makes a VM from a clone of the base, installs the secrets and the
  repository, and opens a shell in it.
- `cog grant` grants access to one or more repositories for a running VM (see
  [GitHub access](docs/github-access.md)).
- `cog account` keeps the Claude accounts that every VM uses through the
  gateway (see [The Claude pool](docs/claude-code.md#the-claude-pool)), and the
  Codex logins that the gateway holds (see
  [The Codex accounts](docs/codex.md)).
- `cog proxy` lets the Claude Code that runs on the Mac use those accounts too
  (see [Claude Code on the Mac](docs/claude-on-the-mac.md)).
- `cog tailscale config` sets up automatic Tailscale SSH access to new VMs.
- `cog disable` cuts a VM off from the gateway (GitHub and the models) for
  good: there is no enable, and `cog rm NAME` then deletes the VM.
- `cog rm` disables the VM's gateway access itself and deletes the VM, and
  refuses the base. With the session archive configured it saves the VM's
  sessions first (see [Session archive](docs/session-archive.md)).
- `cog list`, also spelled `cog ls`, is `limactl list`. `ssh lima-NAME` also
  works, through `~/.lima/*/ssh.config`.

### cog base

`cog base` takes the dotfiles checkout from `--dotfiles DIR`, or else
`~/src/github.com/shields/dotfiles`; it never infers it from the current
directory. Options must come before the first module. The directory must be the
top level of a git checkout with a commit and an executable `provision.sh`,
`.claude/settings.json` and `tools/configure_codex.py`. It prints the checkout
and commit it uses. With no module, `provision.sh` installs the checkout's own
default.

The build copies the checkout's files, including those that are not committed,
and keeps the checked-out branch (or a detached HEAD), its history and its
tags. Local changes appear as unstaged or untracked files after provisioning.
The checkout's other local branches survive only as `origin/` branches, and
only if it has an origin. Gitleaks scans the copied files, the history of every
ref and the copy of `guest/`, and a finding stops the build. An origin of the
form `git@github.com:OWNER/REPO` or `ssh://git@github.com/OWNER/REPO` is
rewritten to HTTPS. Any other origin is kept as it is, but a URL with a user or
password (`ssh://git@gitlab.com/...` too), or any origin with a query, a
fragment or control characters, fails the build; with no origin, the guest has
none.

The build then replaces any existing `cog-base`, starts one from the embedded
`lima/dev.yaml` (which installs Herdr Core, `hc`, in `/usr/local/bin`), copies
the dotfiles tree to `~/src/github.com/shields/dotfiles` in the guest, installs
`guest/` into `/usr/local/lib/cog`, runs `./provision.sh MODULE...` and the
checkout's `tools/configure_codex.py`, makes the VM a throwaway, forgets the
identifiers the agents stored, sets the shell to zsh and protects the VM from
deletion. It refuses a VM whose `~/.lima/_config` has added a host mount, and
fails before it deletes the old base when one of the scripts it runs in the
guest is missing.

If a build fails, the half-built VM stays for inspection with
`limactl shell cog-base`, and the next `cog base` replaces it.

### cog new

`cog new` clones the base (an APFS copy-on-write clone, so it needs little
disk), registers the clone with the gateway, upgrades the Claude Code and Codex
casks before any secret is present, installs the gateway CA, relay and
instructions, and prepares the selected checkout. It then installs secrets,
each read from stdin. `COG_CPUS` and `COG_MEMORY` (a whole number of GiB)
override the size in `lima/dev.yaml` (6 CPUs and 16 GiB).

If setup fails or is interrupted after a successful clone, `cog` disables the
VM's registration and deletes the VM. A signal that ends the clone before it
finishes deletes nothing, since a VM under that name may be another run's. If
the killed `limactl clone` left a directory without `lima.yaml` (`~/.lima/NAME`,
or under `LIMA_HOME`), which `limactl delete --force` refuses to remove, `cog`
prints its path and the `rm -rf` that removes it; until then `cog new` says that
the name exists. If opening the shell fails after setup, the VM stays ready;
reconnect with `limactl shell NAME`.

### Herdr

When Herdr is installed (`herdr-core` is on `PATH` or in `~/.local/bin`, where
Herdr puts it), `cog new` adds the VM to the Mac's Herdr as the machine
`lima-NAME`, and `cog rm` removes it. Herdr reaches the VM with the `ssh.config`
that Lima writes for it, so it needs no `Include` in `~/.ssh/config`, and
`--install` lets it copy the Mac's `herdr-core` into a VM whose own, from
`lima/dev.yaml`, is too old for it.

`cog new` adds the machine once the VM is set up, just before the shell opens;
a failure there rolls the VM back like any other setup failure, and removes the
machine if Herdr added it. Before it clones, `cog new` refuses a VM name that
Herdr cannot use in a machine name (it takes at most 27 lowercase letters,
digits, `.`, `_` and `-`), and a name that Herdr already has: no VM has that
name, so the machine is left from one that is gone, and
`herdr-core machine rm lima-NAME` removes it. `cog rm` removes `lima-NAME` once
the VM is deleted, whoever added it; when Herdr cannot do that, the VM stays
deleted and the error names that command. Where `PATH` lacks `herdr-core`, cog's
messages name it by its path in `~/.local/bin`.

### Test settings

Tests replace the terminal and the gateway locations with `COG_PROMPT_INPUT`
(a file supplying the first line for a hidden credential prompt) and
`COG_ROOT`, and the proxy's port with `COG_PROXY_PORT`. The program honours all
three outside tests, but the installed gateway's profile lets it listen only on
the default port.

## What is isolated

A VM has no mounted host directory, no forwarded guest port, no SSH agent and
no proxy environment. A guest filter rejects connections to the Mac, to the
private ranges and to the other link-local and shared ranges; at the Mac's
address the VM may use only Lima's DNS and DHCP. Lima separately refuses to pass
guest connections on to the Mac's loopback.

A VM holds no real Claude, Codex or GitHub credential. It sends the placeholder
`cog`, and the gateway on the Mac adds the real token. A VM's own Anthropic
login to `api.anthropic.com` is refused with 403 while the mapping is installed.

In a throwaway VM, Claude Code and Codex run with no sandbox and no prompts. A
guest may push only to `cog/VM-ID/*` and open pull requests from those
branches, and the gateway checks every GitHub API call.

Not protected: the internet, which the agents need; anything with root in the
VM, which can delete the filter and the hosts mapping; direct connections to
GitHub that bypass the gateway; a login a VM makes for itself; and what a Codex
account or Fireworks key on the Mac allows, which any enabled VM can use until
`cog disable NAME`.

See [What is isolated](docs/isolation.md).

## The contract with dotfiles

The [contract with dotfiles](docs/dotfiles-contract.md) lists what cog needs
from a dotfiles checkout, the marker files `/etc/cog-throwaway` and
`/etc/cog-gateway` that cog writes in a guest and dotfiles reads, what dotfiles
must do for model access in a guest, what its `c` reads on the Mac from `cog
proxy enable`, and the `/__cog__/pool` endpoint behind its status line.

## More documentation

- [docs/installing.md](docs/installing.md): the gateway's sandbox profile, what
  the installer does when it fails, the sessions agent and the commands that
  run `gh`.
- [docs/isolation.md](docs/isolation.md): what a VM can and cannot reach, and
  what the agents may do in it.
- [docs/github-access.md](docs/github-access.md): the GitHub App, granting a VM
  repositories, and what the gateway allows and records.
- [docs/claude-code.md](docs/claude-code.md): Claude Code in a VM and the pool
  of Claude accounts.
- [docs/claude-on-the-mac.md](docs/claude-on-the-mac.md): `cog proxy`, which
  gives the Mac's own Claude Code a pool account, and its limits.
- [docs/codex.md](docs/codex.md): the Codex accounts and Codex in a VM.
- [docs/other-secrets.md](docs/other-secrets.md): how a secret reaches a guest,
  and the secrets that are neither Claude's nor Codex's.
- [docs/session-archive.md](docs/session-archive.md): saving the agents'
  sessions from the VMs.
- [docs/phone.md](docs/phone.md): reaching a VM from a phone over Tailscale.
- [docs/docker.md](docs/docker.md): Docker in a VM.
- [docs/cloudflare.md](docs/cloudflare.md): VMs in Cloudflare containers.
- [docs/dotfiles-contract.md](docs/dotfiles-contract.md): what cog and
  dotfiles rely on in each other.
- [docs/checks.md](docs/checks.md): checks to run once with real credentials,
  which no test covers.

## History

The commits before "Move the files to their places in this repository" come
from shields/dotfiles, filtered to the files that moved here. Each shows only
that part of its original change, names the paths as they were in dotfiles, and
refers to dotfiles pull requests as `shields/dotfiles#N`. `git log --follow`
follows a file across the move.

## Development

`make setup lint build test` is what CI runs, after `make ci-tools`. `make
build` checks the TypeScript and compiles `build/cog` ahead of time. To use
that binary without installing it, run `./build/cog gateway serve` in a
separate terminal before running `./build/cog new`, and stop it before running
`./install.sh`, which refuses to install while it answers. `make test-zsh`
builds its own test executable and tests it with a real gateway daemon and
stub Lima commands. See AGENTS.md for the layout and the rules for changing
the code.
