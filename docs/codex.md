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

# The Codex accounts

The gateway can hold Codex logins (ChatGPT sign-ins) on the Mac and serve
`chatgpt.com` as a third model host, as it serves `api.anthropic.com` and
`api.fireworks.ai`. `cog new` wires a Lima guest to it, unless `--no-codex`:
see [Codex in a VM](#codex-in-a-vm). The Cloudflare code does not wire Codex.

The gateway's leaf certificate names `chatgpt.com`, and each VM's listener
picks the host by the `Host` header alone. A program in any enabled VM that
connects to the relay on `127.0.0.1:443` with `Host: chatgpt.com` is therefore
lent the login as soon as an account exists, wired or not. The tests use local
stubs for the provider, the token endpoint and the revoke endpoint, so
[the checks to run once with real credentials](checks.md) are what try the real
ones.

## Adding and removing accounts

Add an account with `cog account add codex NAME` (NAME follows the rule for
Claude accounts). It refuses a NAME that exists and runs `codex login` with your
terminal in a private login directory, with an environment of only `HOME`,
`PATH`, `TERM` and `CODEX_HOME`, so `codex` must be on `PATH` and `~/.codex` is
never read or changed. It keeps only the access token, the refresh token and the
account ID, writes them to `codex-pool/NAME.json` (mode 0600), removes the login
directory whether the login succeeded, failed or was interrupted, and tells the
gateway to reload. It prints the plan and the number of accounts the gateway
then has. A login directory left by a SIGKILL holds tokens; the next `add`
removes it once it is an hour old.

Only personal plans are accepted, judged by the `chatgpt_plan_type` claim of the
access token: `free`, `go`, `plus`, `pro`, `prolite` and `promax`. Team,
business, enterprise, education and science plans, and a login with no plan or
an unknown one, are refused with the reason, because a workspace login needs
routing headers that the gateway does not send.

`cog account rm codex NAME` asks the gateway to revoke the refresh token, as
`codex logout` does, and then removes the record. If the provider does not
confirm the revoke, the record is removed all the same, and the command exits 1
and says to sign out of the session in ChatGPT's settings if it must stop
working. An account that the gateway has marked unusable is removed with no
revoke attempt. `cog account rename codex OLD NEW` renames a record, refusing to
replace one. `rm` and `rename` need the running gateway and fail without it;
they wait behind the token refreshes that it has started, so `cog` gives them
three minutes, where the other calls to the gateway get ten seconds.

`cog account list` prints `codex NAME` for each record after the `claude`
lines, and fails on an entry that is not an account. `cog account status`
prints, after the Claude lines, one line per account:

```
codex NAME; in use|not in use|unusable: REASON; expires TIME; [last refresh failed: X;] [not saved: X;] [refused since TIME;] READINGS
```

READINGS is `no rate-limit reading` or, for each limit the provider named, its
primary and secondary used percent, window and reset, and the time of the
reading. A gateway from an older install answers none of this: run
`./install.sh` again.

One bad entry in `codex-pool/` (a record with group or other access, a file that
is not a regular `NAME.json`, unreadable JSON or a missing field) makes the
whole Codex store unusable, and `rm` cannot remove it; delete the file by hand
and have the gateway reload (`add` does, or restart it). While the store is
unusable, `rm` and `rename` of an account that the gateway has not loaded fail
with the reason, since the record may be there unread.

## Which account is used

One account is in use at a time: the first by name that is not unusable. The
gateway stays on it until it becomes unusable or is removed, also when it is
renamed or an account with an earlier name is added, so that a running Codex
thread keeps the account it began on; a restart of the gateway chooses again.

## What the gateway lends

The gateway lends that account to a request that carries the placeholder
`Authorization: Bearer
eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0.eyJleHAiOjQxMDI0NDQ4MDB9.cog` (an unsigned
token whose `exp` is 4102444800, so that Codex does not try to refresh it). It
replaces that header with the access token and adds `chatgpt-account-id`, and
lends the login only for these exact method and path pairs, with an optional
query of letters, digits and `._~=&%+-`:

```
POST /backend-api/codex/responses        GET /backend-api/codex/models
POST /backend-api/codex/alpha/search     GET /backend-api/wham/usage
POST /backend-api/codex/images/generations
POST /backend-api/codex/images/edits
```

- A placeholder request for any other method, path or query is answered 404 and
  not sent.
- A request that names the account, workspace or region (`chatgpt-account-id`,
  `x-openai-account-routing-override`, `openai-organization`, `openai-project`,
  `x-openai-fedramp`), sends `x-api-key`, or carries any other `Authorization`
  is refused with 403. A request with no `Authorization` goes through as sent.
- An `Upgrade` request is answered 426 with no audit row, which makes Codex use
  plain HTTP instead of a WebSocket.
- The gateway's own refusals on this host are JSON with `error.message` and
  `error.type` and no `code`.
- Audit rows are `model.codex` with the reason `codex account NAME`. A request
  for `chatgpt.com` inside the Mac proxy's tunnel for `api.anthropic.com` is
  refused like one for the other hosts, while a tunnel to `chatgpt.com` itself
  is piped untouched, with no audit row.

## Refreshing and failures

The gateway refreshes the login itself. A lent request waits for a refresh when
the access token expires within ten minutes. After an upstream 401 on the
current access token it refreshes once for that token, and not more than once in
ten minutes.

- A 401 from `chatgpt.com` is answered to the guest as 503 with
  `Retry-After: 1`, which Codex retries; the audit row keeps status 401. A 401
  never marks an account unusable by itself, so a guest cannot disable one;
  further 401s show as `refused since` in the status until a 2xx clears it.
- A refresh answered 401, `refresh_token_expired`, `refresh_token_reused`,
  `refresh_token_invalidated` or 400 `invalid_grant` marks the account unusable,
  in memory and in its record, and lent requests then answer 503 until you `rm`
  it and `add` it again.
- Any other failure (no connection, a timeout, a 5xx, an unexpected answer)
  leaves the account in use with its tokens, shows in the status, and is not
  retried for 60 seconds.
- A save that fails keeps the new tokens in memory, writes one log line per
  change, and is tried again before each later lent request.
- With no account, an unusable account or an unusable store, a placeholder
  request gets 503 with a fixed message.
- The gateway keeps the rate-limit readings from the `x-codex-*` response
  headers in memory only, so a restart forgets them.

The gateway puts no token, account ID or text from the provider's error bodies
in a log, an audit row, an admin answer or a message. An audit row also holds
the path that a guest asked for, where the guest can write anything it knows,
such as the account's identifiers from `GET /backend-api/wham/usage`.

## Codex in a VM

`cog new` asks the gateway before it clones the base, and fails when there is no
account, when the store is unusable, or when no account is in use because every
one is unusable. The message says to run `cog account add codex NAME` (no
account), to fix the entry by hand in `codex-pool/` (an unusable store, which
`cog account rm codex NAME` cannot clear), to run `cog account rm codex NAME`
for each account and add one again (every account unusable, which the message
lists with its reason), or to pass `--no-codex`. A gateway from an older install
answers 404, and `cog new` then says to run `./install.sh`.

In the VM, `chatgpt.com` maps to `127.0.0.1`, and Codex's `apps` and `plugins`
features are turned off in `/etc/codex/requirements.toml`, which Codex reads
above `~/.codex/config.toml`, so they stay off. Setup fails, and `cog new`
deletes the VM, when `requirements.toml` is missing or unreadable or holds a
`[features]` table of any other shape. `cog new` writes a placeholder login to
`~/.codex/auth.json` in the VM: ChatGPT mode, the placeholder above as the
access token, `cog` as the refresh token, and an unsigned ID token with no
claims. No real token reaches the VM. The Mac's own `~/.codex/auth.json` is
never read. The shell check at the end of setup (see
[Claude Code](claude-code.md)) covers a VM with only Codex wired too.

What a wired VM loses: the WebSocket transport (Codex falls back to HTTP), and
what Codex does outside the six pairs above, such as apps and connectors, plugin
sync, `codex cloud` and telemetry. The ChatGPT web app is not lent the login
either.

`--no-codex` leaves all of it out (no check, no mapping, no placeholder), for a
VM that will use `codex login --device-auth`; `cog new` then says to run that in
the VM, after you turn on device code login in ChatGPT's security settings. A
base built before `setup-model-gateway` knew `codex` makes `cog new` fail and
delete the VM until `cog base` rebuilds it, so run `cog base` again after
installing this version.

What a guest can read, as soon as an account exists: the gateway passes
responses through untouched, so a request to `GET /backend-api/wham/usage`
returns what ChatGPT reports for the account, such as its identifiers, address,
plan and credit balance. A guest can also spend the account's usage on any of
the six paths. The login's tokens stay on the Mac.
