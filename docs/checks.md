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

# Checks to run once with real credentials

Automated tests use stubs for launchd and Lima and do not deploy to Cloudflare.
They do not verify real launchd startup, VM network isolation, the guest relay,
agent behavior with managed settings, live GitHub authorizations, a Wrangler
deploy or an agent image build. After installing, run `cog base`, add a Claude
account with `cog account add claude NAME` and a Codex account with
`cog account add codex NAME`, and run `cog new t1 --repo OWNER/REPO` for a
public repository. Then check:

- The installed gateway starts under its Seatbelt profile
  (`launchctl print gui/$UID/dev.msrl.cog.gateway` lists
  `/usr/bin/sandbox-exec` first among its arguments), `cog gateway health`
  passes, a new cog registers, fetches and pushes through it, a certificate is
  reissued (delete `github.pem` and `github-key.pem` in
  `~/.config/secrets/cog` and restart), and a model request is served.
  `~/Library/Logs/dev.msrl.cog.gateway.err` shows no `EPERM` line, and no
  `ECONNREFUSED` for a host that is up, which is how Bun reports a connection
  that the profile denies.
  The system log records no sandbox denials on macOS 27, so a profile that is
  too tight shows only as that `EPERM`. A private repository is the check that
  the authorization record's temporary file and lock directory are allowed:
  `cog grant t1 OWNER/PRIVATE`, then fetch in the VM after the access token
  has expired (it lasts 8 hours), which makes the gateway refresh it and write
  the record again.
- `zsh -ic exit` prints nothing, `git --version` is 2.54 or later, and
  `git hook list pre-commit` lists gitleaks.
- `stat /usr/local/lib/cog` shows it root-owned and not writable by group or
  other.
- In a fresh repository under `~/src`, `c` opens with no dialogs and shows
  bypass-permissions mode, and `/sandbox` shows that the sandbox is off.
- In the VM, `gh api repos/OWNER/REPO` and `git pull` work, and
  `codex debug prompt-input hi` shows the `cog/VM-ID/`
  instructions. A push to `cog/VM-ID/check` fails. On the Mac, run
  `cog grant t1 OWNER/REPO` and complete authorization if prompted.
  Check that `gh run list` and `gh run view --log` work.
  A push to `cog/VM-ID/check` now succeeds, including a forced update,
  a push of more than 1 MiB and a push from a `--depth 1` clone. The `curl`
  command of those instructions opens a pull request from `cog/VM-ID/check`; if
  GitHub answers `Resource not accessible by integration`, the app lacks the
  Pull requests write permission or the installation's owner has not approved
  it. A push to `main`, a branch deletion, a pull request whose head is `main`
  or whose base is `cog/VM-ID/check`, a comment on a pull request, and a read of
  an ungranted private repository fail. `cog logs t1` on the Mac records each
  decision. Close the pull request and delete its branch at GitHub afterwards.
- `cog grant t1 OTHER/REPO` adds a grant while the VM runs; revoking it with
  `cog revoke t1 OTHER/REPO` takes effect on the next request.
- Replacing an expiring access token happens on the Mac on demand. After a
  revoked or expired refresh token, `cog authorize OWNER/REPO` restores
  the authorization; the VM never receives it.
- `claude -p hi` answers in a fresh cog without a login, and
  `~/.config/secrets/CLAUDE_CODE_OAUTH_TOKEN` in the VM holds only `cog` (no
  `sk-ant-` string is in the VM's files or environment). `cog logs t1` on the
  Mac shows `model.claude` rows that name the pool account, and
  `cog disable t1` makes `claude -p hi` fail. `codex exec "say hi"` answers
  without a login of its own, `~/.codex/auth.json` in the VM holds only the
  placeholder, and `cog logs t1` shows `model.codex` rows with the reason
  `codex account NAME`.
- `emacs -nw` starts and exits.
- `cog new` passes its shell check with the real dotfiles. In the VM, a Python
  program that opens `https://api.anthropic.com/__cog__/health` with
  `ssl.create_default_context()` verifies the gateway's certificate.
- With a Fireworks key on the Mac, `cg -p hi` answers on the Mac and in a fresh
  cog whose `~/.config/secrets/FIREWORKS_API_KEY` holds only `cog`, `/status`
  in `cg` names the Fireworks URL and the drop-in among the setting sources, and
  the status line's cost after a few requests matches the Fireworks dashboard.
  `cog logs NAME` shows `model.fireworks` rows with the reason `fireworks key`,
  and replacing the key file on the Mac makes the next request use the new key.
- From the VM, `curl -m3 host.lima.internal:PORT` fails at once for a server on
  the Mac, and `lsof -nP -iTCP -sTCP:LISTEN` on the Mac shows only Lima's
  `127.0.0.1` ports and, while the proxy is enabled, the gateway's
  `[::1]:17443`. For a server on the Mac's loopback it still fails after
  `sudo nft delete table inet lima_isolation`.
- In the VM, `docker info` lists `rootless` among the security options,
  `docker run --rm alpine wget -qO /dev/null https://example.com` succeeds,
  and `docker run --rm alpine wget -T3 -qO- http://host.lima.internal:PORT`
  fails at once for a server on the Mac. A Compose service resolves
  `github.com` to a public address.
- After `cog proxy enable`, `c -p hi` on the Mac answers with no login,
  `cog proxy logs` shows `model.claude` rows that name a pool account, and
  `curl -x 'http://[::1]:17443' https://example.com/` (no key) gets a 407. From
  a VM whose nftables table is deleted, `curl -m3 host.lima.internal:17443`
  still fails. After `cog proxy disable`, `c` on the Mac uses its own login
  again and nothing listens on the port.
- With the Worker deployed and `cog cloud config` run, `cog sessions key new`
  prints a recipient. After `claude -p hi` in a running VM, `cog sessions pull`
  saves its transcript (which runs `guest/list-sessions.sh` in a real guest),
  `cog sessions status` lists the VM as saved, and `cog sessions fetch DIR`
  writes the transcript and `sessions.json` under `DIR`.
  `launchctl print gui/$UID/dev.msrl.cog.sessions` lists the agent,
  `~/Library/Logs/dev.msrl.cog.sessions.err` has no line after a load, and
  `cog rm t1` saves the VM first and refuses to delete it while it is stopped.
  With `jq` moved aside in the guest, `cog sessions pull` fails and prints one
  `limactl shell:` line that names it, and nothing else of the guest's.
- With Herdr installed, `cog new t1` prints `added lima-t1`, Herdr lists
  `lima-t1` under Settings → Machines and opens a space on it, and `cog rm t1`
  prints `forgot lima-t1` and Herdr no longer lists it.
- In a Cloudflare VM reached with `wrangler containers ssh`, `ls /dev/pts`
  shows the session's terminal and `/usr/local/lib/cog/cloudflare/in-use.sh`
  exits 0 right after typing. With `bunx wrangler tail cog-agent` running, a VM
  left idle logs `stopping an idle container` about an hour later, and one in
  which you type every few minutes, or Claude Code works, is still running
  after two hours. One kept busy (`yes >/dev/null`) logs
  `stopping a container after 20 hours` about 20 hours after
  `cog cloud start`.
