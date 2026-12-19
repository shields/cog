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

# Installing: details

This is the detail behind the [README's Installing](../README.md#installing).

## The gateway's sandbox profile

The gateway runs under the Seatbelt profile `gateway/gateway.sb`, installed as
`~/.local/share/cog/gateway.sb`, through `sandbox-exec`. The profile's comments
list what it allows. In short, the gateway may use only its own files in
`~/.config/secrets/cog` and `~/.local/state/cog`, listen only on its sockets and
`localhost:17443`, run only itself and `openssl`, and connect only to port 443
on other hosts. The Tailscale and Cloudflare credentials that only the CLI uses
sit in the same secrets directory and are out of its reach, though it can list
the names there. It cannot read the rest of your home directory, run other
programs, list other processes or read their arguments and environment.

Seatbelt cannot name a host, so a compromised gateway can still connect to any
remote host on port 443 and resolve any name, and it can still use what it owns:
the database, the CA key, the GitHub tokens, the Claude pool, the Codex logins,
the Fireworks key and the proxy's key. The profile does not protect those files
from other programs running as you. Apple deprecates `sandbox-exec`, but it
works.

The installer resolves every path in the profile to a real path and creates the
state and secrets directories (mode 700) when they are missing, so the profile
is fixed at install. Moving the place that the `FIREWORKS_API_KEY` link, or a
link on the way to any path in the profile such as `~/.config`, points to needs
`./install.sh` again. Before it replaces the running gateway, the installer runs
the new executable's `help` under the profile and stops if that fails; that
checks the profile and the executable, not what the gateway does.

## Rollback

Before the installer replaces the running gateway, it keeps the installed
binary, profile and plist as `.previous` files beside them. If the new gateway
does not report ready after 100 runs of `cog gateway health` (at least 10
seconds), or any step from stopping the previous agent to that report fails or
is interrupted (Ctrl-C while the previous gateway finishes its requests, for
example), the installer unloads the new agent, puts the kept files back, starts
the previous agent, waits for it to report ready, and exits 1 with one line that
says whether the previous gateway is healthy. If restoring fails, the line says
what failed and to run `./install.sh --uninstall` and install again. The
installer ignores further interrupts while it restores.

The installer stops the old agent first: the gateway finishes the requests in
flight, such as a streaming model response, and exits as soon as there are none;
launchd kills it after 60 seconds. If launchd has not released the previous
agent after 700 checks (at least 70 seconds), the installer gives up with a
timeout message and restores nothing.

A first install has nothing to restore: it reports the failure and leaves the
new files and agent in place. The rollback restores the program, the profile and
the agent, not the state: a gateway that ran, even briefly, may already have
disabled registrations or reissued its certificates. A run that was killed can
leave `.previous` files, and the next install then refuses to start until
`./install.sh --uninstall` removes them. SIGKILL and SIGQUIT also leave the
`.build.*` directory in `~/.local/share/cog` and the `.cog.*` directory in
`~/Library/LaunchAgents`; `--uninstall` removes those too.

## The sessions agent

`dev.msrl.cog.sessions` runs `cog sessions pull --if-configured` when it loads
and every 15 minutes, unsandboxed, with the directory of `limactl` first on its
`PATH` and, if `LIMA_HOME` is set when you run the installer, that directory as
`LIMA_HOME`; reinstall after moving either. It writes
`~/Library/Logs/dev.msrl.cog.sessions.out` and `.err`. Without a configured
[session archive](session-archive.md) the pull exits at once and does nothing.

The installer loads it after the gateway is installed and healthy. If loading it
fails, the installer exits 1 and says that the gateway is installed and healthy;
the gateway is not rolled back, and on a reinstall the previous sessions agent
is loaded again, which the message says.

## Commands that run `gh`

The cog command, never the gateway daemon, runs
`gh api repos/OWNER/REPO --jq .id` when `cog new` needs authorization for a
private repository, when `cog grant` needs authorization, and for
`cog authorize` and `cog cloud authorize`.
