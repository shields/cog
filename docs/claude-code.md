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

# Claude Code

A VM holds no Claude credential. `cog new` maps `api.anthropic.com` to the
gateway in the VM and checks that the gateway answers there. The VM's
`~/.config/secrets/CLAUDE_CODE_OAUTH_TOKEN`, which dotfiles' `.zshrc` exports
only on Linux in interactive shells, holds the placeholder `cog`; the gateway
replaces `Authorization: Bearer cog` with the token of a pool account and
forwards the request.

`cog new` has the gateway read the pool again and fails before it clones
anything when the pool has no account, is not usable, or the running gateway is
too old to answer. Add an account with `cog account add claude NAME`, or pass
`--no-claude`, which skips the pool check, the mapping and the placeholder, so
that the VM reaches Anthropic directly and you can run `claude auth login` in
it. `cog new` never reads or asks for a token, and leaves
`~/.config/secrets/CLAUDE_CODE_OAUTH_TOKEN` on the Mac alone.

A base built by an older cog lacks `setup-model-gateway`. Run `cog base` again
before `cog new`; `new` fails and deletes the VM when the script is missing or
the check that the gateway answers fails. VMs that exist already keep the token
they have and are not affected. A base built before the gateway marker became
`/etc/cog-gateway` also needs `cog base` again, from a dotfiles checkout that
has caught up (cog does not check): its dotfiles read the earlier marker name,
so a VM from it gets the new marker and its shell and hooks do not see it.

At the end of setup `cog new` checks that the guest user's interactive zsh
exports `NODE_EXTRA_CA_CERTS` as the system bundle, which holds the gateway's
CA, and, unless `--no-claude`, `CLAUDE_CODE_OAUTH_TOKEN` as the placeholder. If
the check fails, the VM is deleted and its registration disabled; the base was
built from dotfiles that lack this, so update the dotfiles checkout and run
`cog base` again. When `limactl` cannot run the check at all, as when the
connection to the VM drops, the VM is deleted in the same way but the message
says to run `cog new` again, since that failure shows nothing about the
dotfiles.

## The Claude pool

The gateway can hold several Claude accounts, and their tokens stay on the Mac.
Make one token for each account with `claude setup-token`, then add it with
`cog account add claude NAME` (NAME is 1 to 32 lowercase letters, digits and
hyphens, starting with a letter or digit; name an account after what it is,
such as `personal` or `work`, rather than a number). `claude` names the provider
here, and `codex` is the other (see [The Codex accounts](codex.md)); every verb
that changes an account takes it. Use only the inference-only token that
`claude setup-token` makes, because the gateway forwards any path with it.

- `cog account add claude NAME` asks for the token without echo, stores it in
  `~/.config/secrets/cog/claude-pool/NAME` (directory 0700, file 0600), and
  tells the running gateway to reload the directory. It refuses a name that
  exists, so run `rm` first to replace a token.
- `cog account rm claude NAME` removes an account and reloads. It also takes
  the file name of a stray entry that is not an account, such as a copied file.
- `cog account rename claude OLD NEW` gives an account another name without a
  new token, refusing to replace an existing entry, and reloads.
- `cog account list` prints one line, `claude NAME`, for each Claude account
  (and `codex NAME` for each Codex one), and works without the gateway.
- `cog account status` asks the gateway for each account's hold (`limit reached`
  for a request that the rate limit rejected, `token refused (401)`) and, for
  each rate-limit window, its utilization and the time that reading lasts until
  (UTC: the window's reset when the provider gave one, and otherwise an hour
  after the reading). A time that the gateway chose itself has `~` before it. A
  weekly window that has ended is shown at 0% until a response reads the next
  one. It fails with the reason when the pool is configured but unusable.

When the gateway cannot be reached, `add`, `rm` and `rename` exit non-zero and
say that the change is on disk; start the gateway and run `cog account status`.
If the reload itself fails, they say that the gateway could not reload the
change; if it worked but the gateway's answer about the pool cannot be read (a
gateway older than the `cog` binary, say), they say that the change is saved
and reloaded but the state could not be read. Either way the exit is non-zero
and `cog account status` shows the state. A gateway from an older install does
not know the pool: run `./install.sh` again.

One bad entry makes the whole pool unusable, so use these commands rather than
editing the directory. The gateway reads the directory when it starts and when
`add`, `rm`, `rename`, `cog new`, `cog disable` or a VM's registration asks it
to, so an entry that you fixed by hand counts after one of those.

### Choosing an account

Every `cog new` VM uses the pool. Each rate-limit window of an account runs on
its own clock whether or not the account is used, and what is left in it is lost
at its reset, so the gateway sends each request to the account whose latest
known weekly reset comes soonest. An account whose weekly reset is unknown goes
first, so that one request learns it, unless it has already answered without
one, as an account whose token gets a 403 does; then it goes last. An account
is passed over while a reading shows it at 98% or more, so that VMs move to the
next account before the limit rejects a request, and an account with extra
usage does not pay for overage while another has quota left.

Some windows count one model family only (`7d_oi` counts Fable), so the gateway
reads the model from the request's body before it picks the account: such a
window neither orders nor passes over an account for a request of another
model. A request whose model the gateway does not read counts every window: one
with a compressed body, one that has not named its model in the first 64 KiB or
10 seconds of its body, and one that may consult the advisor tool, which can
spend another model. When the only window that rejects a request is one that
counts only some models, the account is held for five minutes only if the
request is of another model, since the guest writes the body and may name a
second model that the provider reads instead; otherwise the account is not
held, since the reading already keeps that family's requests away.

If the provider rejects a request for an account's limit and another account is
free, the client gets a 503 with `Retry-After: 1` instead of the 429, which
would end Claude Code's turn, and its retry goes to that account; the audit row
still records the 429. A 401 from the provider holds that account for ten
minutes, and a request that a VM sends can draw one, so `cog account status` may
show a hold on a working account. A held account gets no request while another
is free, so the hold lasts its ten minutes unless every account is held and a
request then succeeds on it.

When every Claude account has hit its limit and Anthropic has supplied a reset
time for each, Claude Code shows the earliest reset among the accounts still in
the pool.

The gateway saves each account's hold and readings in its state database after
every pooled response, so a restarted gateway knows which accounts are spent.
The saved state never holds a token, and an account whose token was replaced
starts with nothing. When a save fails, the gateway writes a line to its log and
the request goes on, so a restart then finds the state as of the last save.

### Renaming an account

The gateway keys an account's hold and rate-limit readings by name, so a renamed
account starts with none, and the audit rows of earlier requests keep the old
name. An account with no reading goes first until a request to it is answered,
so VMs may move to a renamed one once.

Between the rename's link of NEW and removal of OLD the directory holds two
entries with one token, which the loader accepts as two accounts; a crash in
that instant leaves both. The gateway reloads only when asked, so it sees them
only if another command triggers a reload before you finish, and then counts
the account twice. `cog account list` shows both names, and running the rename
again reports that OLD and NEW are one file; finish with
`cog account rm claude OLD`.

### Interrupting a command

`cog account add` and `rename` hold SIGHUP, SIGINT and SIGTERM while they
change the directory, so a signal takes effect afterwards: the command exits
129, 130 or 143 and prints `cog: interrupted`, without telling the gateway to
reload even though the change is made. The gateway reads it at its next reload
(`cog new`, a VM's registration, or another `add`, `rm` or `rename`), and only
then does `cog account status` show it.

- After an interrupted `add`, the token file is either complete (mode 600) with
  no temporary beside it, or absent. `cog account list` shows the account, and
  `add` again reports that it exists. A SIGKILL or a power loss can leave a
  temporary named `.NAME.` and 12 hex digits; `add`, `rm` and `rename` delete
  such a file once it is over a minute old. If the entry is linked and the
  temporary then cannot be removed, `add` exits non-zero, says that the token is
  saved and names the temporary, which you remove by hand, and does not tell the
  gateway to reload.
- After an interrupted `rename`, `cog account list` shows NEW while
  `cog account status` keeps showing OLD until the next reload, and running the
  rename again says that there is no account OLD. If the removal of OLD failed
  too, `cog: interrupted` is all that is shown and `cog account list` shows
  both names; finish with `cog account rm claude OLD`.

### Who can read the pool

Nothing in cog keeps a program that runs as you from reading the pool's files.
On the Mac, Claude Code's sandbox keeps the commands it runs from reading
`~/.config/secrets`, through `sandbox.filesystem.denyRead` in dotfiles'
`.claude/settings.json`; that setting covers no other program, and cog neither
sets nor checks it.
