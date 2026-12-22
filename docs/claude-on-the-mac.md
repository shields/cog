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

# Claude Code on the Mac

`cog proxy enable` lets the Claude Code that runs on the Mac itself use the
pool and hold only the placeholder `cog`, as a VM's does. The gateway then
listens on `[::1]:17443` as an HTTP proxy that accepts only `CONNECT` to port
443 with the proxy's key. A tunnel for `api.anthropic.com` ends at the gateway,
which treats the requests in it as it treats a VM's (see
[The Claude pool](claude-code.md#the-claude-pool)): `Authorization: Bearer cog`
gets a pool token, a request with no credential goes through as sent, and any
other credential is refused. A tunnel for any other host is connected to that
host and carried untouched, with no inspection and no audit row. It has to be:
with `HTTPS_PROXY` set, Claude Code and the programs it starts send every HTTPS
connection to the proxy.

The command needs a running gateway with a usable pool. It writes the value for
`HTTPS_PROXY`, `http://cog:KEY@[::1]:17443`, to
`~/.config/secrets/cog/proxy-url` (mode 0600), registers the Mac with the
gateway as the instance `mac`, checks that the gateway listens, and copies the
gateway's CA certificate to `~/.local/state/cog/ca.pem`. If the registration
fails or the gateway does not listen, it removes what it wrote and says why. If
a later step fails, the file and the registration stay, `cog proxy status` fails
with the reason, and `cog proxy enable` again repairs it. Claude Code uses the
proxy when it starts with these in its environment:

```
HTTPS_PROXY                  the content of ~/.config/secrets/cog/proxy-url
NODE_EXTRA_CA_CERTS          ~/.local/state/cog/ca.pem
CLAUDE_CODE_OAUTH_TOKEN      cog
```

dotfiles' `c` sets them on a Mac where the file exists, after `cog proxy status`
has confirmed that the proxy listens, and so does a `claude` typed at its shell
(`command claude` bypasses it). `cog proxy status` prints `listening on
[::1]:17443 as VM-ID` or `off`, and fails with the reason in any other state:
the file without the registration or the reverse, a file that cog did not write,
a port that another program holds, or a CA copy that is not the gateway's CA.
`cog proxy enable` repairs each of those except a held port: while another
program holds the port, `enable` fails with the same reason and removes what it
wrote, so stop that program and run `enable` again. `cog proxy logs
[--follow|--all]` prints the Mac's requests to Anthropic as `cog logs` prints a
VM's. `cog proxy disable` removes the file and the CA copy, disables the
registration, and closes the listener and every tunnel. An `enable` after that
makes a new key and a new registration, which is how to replace a key, and a
session that started before it must be started again.

## Limits

What this does not do, and what it costs:

- The key is in the file, in the environment of Claude Code and of every
  program it starts outside its sandbox, and in each `CONNECT` on the loopback
  interface, so it is only as secret as your account on the Mac. It keeps other
  users of the Mac out. A VM cannot use it even with the key: the proxy listens
  on `::1` only, and Lima carries a guest's connections to the Mac's
  `127.0.0.1` and no further. Whoever can connect with the key can use the pool
  as `mac` and open a tunnel to any host on port 443 that the Mac can reach.
- Every HTTPS connection of such a session goes through the gateway. Running
  `./install.sh` or stopping the gateway cuts them, and while no gateway runs
  the session has no HTTPS at all; `c` and `claude` refuse to start then.
- Only port 443 is tunnelled. HTTPS on another port fails with 403, and the
  Mac's own addresses with 502 (the installed gateway's profile denies them; a
  gateway run by hand has no profile), so `c` and `claude` list `localhost`,
  `127.0.0.1` and `::1` in `NO_PROXY`. Claude Code's sandbox sends the
  connections of the commands it runs on through the proxy as well, whatever
  their port, so git over ssh from a sandboxed command fails unless `NO_PROXY`
  names the host, which the sandbox then reaches directly; `c` and `claude` name
  `github.com`.
- Another Anthropic client in the session reaches the gateway too, so it works
  only with the placeholder and only if it trusts the gateway's CA, which
  `NODE_EXTRA_CA_CERTS` gives to Node and Bun programs alone. A program with
  its own API key needs `HTTPS_PROXY` unset.
- A pool token is inference-only, as in a VM, so what Claude Code offers only
  to a claude.ai login, such as Remote Control and Claude in Chrome, is refused
  in such a session. The `claude` of dotfiles' shell takes the proxy with its
  subcommands too, so those features, `/ultrareview`, `claude attach` and
  `claude auth` need `command claude`, which starts without the three variables
  and has the Mac's own login. So does a `claude` that no interactive zsh of
  dotfiles starts, such as one in a script or an editor.
- The registration `mac` gets `api.anthropic.com` and nothing else: a request
  for `api.fireworks.ai` or GitHub inside its tunnel is refused, so the proxy's
  key never lends the Mac's Fireworks key or a GitHub token. The Mac's own
  `cg`, `git` and `gh` keep their own credentials, and their connections are
  tunnelled untouched.
- A fault of the proxy (the port is taken, the file is damaged) does not stop
  the gateway or a VM's access. The gateway writes one line to its log for each
  change, tries again at every sync and every minute, and `cog proxy status`
  gives the reason.
- A tunnel that carries nothing for 20 minutes is closed, and a caller that has
  not shown the key within 5 seconds is dropped. The gateway keeps 64 places for
  callers that have not shown the key yet, so a program on the Mac that has no
  key can still fill them, at 5 seconds a time, and keep the proxy from
  answering anyone: the key protects the pool and the tunnels, not the proxy's
  availability.
