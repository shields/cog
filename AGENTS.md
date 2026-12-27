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

# AGENTS.md

## Commands

- **Install**: `make install` compiles and installs `cog` and `gateway.sb` and
  starts its LaunchAgent on macOS; it needs `sandbox-exec`.
  `./install.sh --uninstall` keeps state, secrets, config, logs and VMs. Test
  `install.sh` only with a temporary HOME and stubs for `launchctl`,
  `sandbox-exec` and `plutil`; never let a test load an agent for real. Its
  rollback, the `.previous` files and the sessions agent are described in
  docs/installing.md ("Rollback", "The sessions agent"); read them before
  changing `install.sh`.
- **Setup**: `make setup` installs the locked Bun and uv dependencies,
  including the pinned Bun; any target that runs Bun installs first, so a fresh
  checkout needs no separate step.
- **Checks**: `make lint build test`. `COG_FAIL_ON_SKIP=1` makes any skipped
  pytest test fail the run, so a test that needs a tool needs it added to
  `tools/install_ci_tools.sh`, not a skip. Bun and zsh tests have no skip
  mechanism; keep it that way. The Python tests that need `codex`, `limactl`
  or `jq` fail when it is missing, so a Mac needs all three on `PATH` too.
  `make lint` also needs the `gh actions-lock` extension, which
  `make actions-lock-install` installs.
- **Formatting**: `make fmt` runs `bun fmt`, Ruff and shfmt; `make lint` checks
  them. Markdown wraps at 80 columns.
- **CI**: `.github/workflows/ci.yml` runs `make lint build test` on ubuntu-26.04
  after `make ci-tools` (`tools/install_ci_tools.sh`) installs the tools the
  tests need. The script pins Lima with a checksum; bump it by hand.
  `zizmor.yml` audits the workflows.
- **Bun**: `package.json` pins Bun as the exact optional dependencies
  `@oven/bun-darwin-aarch64`, `@oven/bun-linux-aarch64` and
  `@oven/bun-linux-x64`, and `bun install` installs the one for the machine. The
  Makefile runs it as `$(BUN)` and puts it first on `PATH` for the scripts it
  runs, and a target that needs Bun depends on `bun-install`, a phony target
  that runs `bun install` on every make and changes nothing when the install is
  current. It first checks that `packageManager` equals this machine's
  `@oven/bun-*` pin in `package.json`, and fails before installing anything
  otherwise; the frozen lockfile rejects another platform's pin that disagrees
  with `bun.lock`. It runs `bun install` with the pinned build when that is
  current and otherwise with a Bun from outside `node_modules`, so that the
  install never runs a build that may be broken or too old, and it sends the
  install's report to stderr. It then checks the installed build's version
  against this platform's pin, so that a download that failed is caught. It does
  not repair a build whose binary does not run: the check fails with a message
  to remove `node_modules/@oven/BUILD/package.json` and run make again, then
  `bun pm cache rm` if that fails. It deletes nothing. `install.sh` computes the
  same path with `uname`, checks the installed version and compiles with it;
  `cloudflare/deploy.sh` computes it in its staged tree and runs Wrangler as
  `"$pinned_bun" x wrangler`. Never add the `bun` package: its binary comes from
  a postinstall script, which an ignore-scripts setting skips, and the stub it
  leaves in `node_modules/.bin` shadows Bun. `packageManager` in `package.json`
  equals the three packages' version and is what CI's `setup-bun` installs to
  run the first `bun install`. Renovate updates the three packages,
  `packageManager` and `@types/bun` together.

## Layout

- `cog/main.ts` dispatches the Lima lifecycle and gateway commands through
  `cog/commands/`; `cog/proc.ts` runs children and handles signals. `make
build` type-checks and compiles `build/cog`. Both it and `install.sh` compile
  ahead of time with `bun compile`, which type-checks only what `cog/main.ts`
  imports, so `make build` keeps `bun check` for the tests and `cloudflare/`.
  Both disable Bun's dotenv and bunfig autoloaders, so that the executable loads
  no `.env` or `bunfig.toml` from the directory it runs in; keep both flags.
  Both pass `--no-script`, without which Bun runs a script, a file or a
  dependency's executable named `compile` in place of its compiler.
  `cog disable NAME` cuts the VM off from the gateway for good: there is no
  enable, and `cog rm NAME` then deletes it. `cog gateway` has only `serve` and
  `health`. The gateway commands use `gateway/control.ts` in-process; the daemon
  runs as `cog gateway serve`. The installer uses Bash 3.2: no `mapfile`,
  associative arrays, `${var,,}` or expansion of an empty array under `set -u`.
  The blocked `limactl` and stager stubs in `tests/test_cog.zsh` ignore SIGPIPE
  and die of the hangup itself, except that the `limactl` stub with
  `LIMA_STUB_SURVIVE` finishes its call; keep that when you change
  `Signals.settle` or the stubs.
- `cog/resources.ts` embeds `lima/dev.yaml`, `guest/` and `tools/stage_tree.sh`
  as text; a new file in `guest/` needs an import there.
- The Worker's `/sessions` routes (`cloudflare/worker.ts`) are on the R2
  binding `SESSIONS`, behind the admin token. A change to the key or prefix
  rules there needs the same change in `cog/session-store.ts`
  (`validObjectKey`, `validObjectPrefix`). There is no delete route.
- `cloudflare/deploy.sh`, `cloudflare/context.sh` and `tools/stage_tree.sh` also
  run on the Mac under bash 3.2. `guest/` and `cloudflare/guest/` run in the
  guest (Debian 13) and are installed root-owned in `/usr/local/lib/cog` by
  `cog base` or by the image's `COPY`. Nothing of cog goes in the guest's
  `~/bin`. Both backends run `guest/configure-github-access.sh` and
  `guest/install-push-instructions.sh` (with the instance UUID).
- `cloudflare/wrangler.jsonc` is a template that `deploy.sh` rewrites in a
  staged copy; `jq` reads it, so it takes no comments.
- `cog/herdr.ts` is the Mac's Herdr (`herdr-core`). `Context.herdr` is null
  without it, so the tests replace it. `cog new` and `cog rm` keep a Herdr
  machine `lima-NAME` in step with the VM; the order of those calls is in
  `cog/commands/new.ts` and `cog/commands/lifecycle.ts`. `--temp` is not passed
  to `machine add`: Herdr gives a temporary machine no spaces.
- `cog base` reads the dotfiles checkout from `--dotfiles DIR` or
  `~/src/github.com/shields/dotfiles`, never from the current directory.
  `cloudflare/context.sh` checks the same checkout contract independently so
  it can build an image without the macOS installation or gateway.
- The session archive (`cog sessions`, `cog/commands/sessions.ts`) saves the
  transcripts of Lima VMs to R2 through the Worker; docs/session-archive.md
  describes it for users. Its files in `cog/`: `age.ts` (recipient file
  `~/.config/cog/sessions-recipient`, whose existence means "configured", and
  the age calls; `age-encryption` is pinned exactly), `keychain.ts` (the
  login-keychain item, service `dev.msrl.cog.sessions`, account `age-identity`,
  behind an interface that tests replace), `cloud-connection.ts` (the Worker
  connection shared with `commands/cloud.ts`), `session-store.ts` (the Worker's
  object routes), `archive.ts` (the pull and `saveBeforeRemoval`), `sessions.ts`
  (pure logic), `session-state.ts` (state files and the lock) and `fetch.ts`.
  `guest/list-sessions.sh`, embedded like the other guest scripts and in
  `SHELL_SOURCES`, lists a guest's transcripts and sessions.
  - The guest is not trusted and chooses every file name, path and remote. Its
    output is checked for shape before use and no error or message quotes it.
    Its standard error never reaches the terminal as written: a call that
    fails shows a bounded excerpt with every byte outside printable ASCII
    replaced, and a call that succeeds shows none. Calls to the guest take
    `CaptureLimits` (`runScript`, `readHomeFile`); keep that when adding one.
    Loops that trim trailing newlines or slashes are deliberate, since a
    regular expression for them is quadratic.
  - The identity is a `Secret` from the moment it exists and never goes in an
    argument list; `keychain.ts` passes it to `security -i` on stdin. Only the
    age, archive, keychain and sessions files of `cog/` may use the Keychain,
    and no file of `gateway/`; `tests/test_cog.zsh` checks it.
  - `key new` stores the identity before it writes the recipient file, so that a
    kill between the two never leaves an archive that is on with a key that
    nobody holds.
  - A file whose complete lines are fewer bytes than were uploaded never
    overwrites its object; it goes to a `versions/` key. R2 keeps no versions
    and the Worker has no delete route.
  - A signal must never be dropped before `cog rm` deletes the VM: each store
    call and guest call waits under `signals.race` or ends in `signals.check`,
    and each hook and command ends with `signals.check()` before it uninstalls
    its handlers.
  - The lock `lock.sqlite` must stay an SQLite exclusive transaction, so that
    the kernel drops it when the process dies; keep the connection referenced
    until the work ends. State is the CLI's alone, so the gateway profile needs
    no rule for it.
  - `fetch DIR` must keep refusing a `DIR` that is open to group or other, since
    transcripts hold secrets, and keys that would leave `DIR`.
  - `cog rm` pulls the VM first unless `--discard-sessions`, and neither that
    nor `cog new` takes the lock, so a pull rechecks a VM's identity when its
    turn comes.
  - The client's `validObjectKey`, `validObjectPrefix` and `maxObjectBytes`
    (`cog/session-store.ts`) must match the Worker's `sessionKeyPattern`,
    `sessionPrefix` and `sessionObjectLimit` (`cloudflare/worker.ts`); change
    both together.
- `gateway/` holds the policy, state (SQLite), authorization, certificates and
  the HTTPS-over-Unix-socket server. `gateway/control.ts` is what the commands
  that administer it share (locations, health, sync, register and its
  rollback, disable, grant, revoke and the policy document).
  - Every `INSERT` in `gateway/state.ts` names its columns, and a column added
    to a table must be nullable or have a default: `install.sh`'s rollback
    restores the previous build, which then writes to the newer schema. A row
    that the previous build inserts, or rewrites with `INSERT OR REPLACE`, has
    NULL or the default there, so that value must be safe to read. The build
    that adds a column must be installed over one that names its columns, or a
    rollback restores a build whose inserts fail. The same holds before the
    install: any command of a build adds its columns when it opens the
    database, so `build/cog` run against the installed gateway's state leaves
    the installed daemon writing to the newer schema.
  - An audit row's `method`, `path` and `refs` are the guest's own text, and
    `cog logs` prints them on a terminal. `State.logDecision` cuts the target at
    its query or fragment, bounds it and the method, and replaces every
    character outside visible ASCII in both. It stores `refs` as they came, and
    `asciiJson` in `cog/commands/policy.ts` escapes them when they are printed.
    Never record a query or a header, which can hold a credential, or a URL that
    the gateway built for an upstream, which can hold what the guest does not
    know.
  - `gateway/gateway.sb` must keep its `network-outbound` rule for the literal
    `admin.sock`: `Control.daemonListening`, which `cog gateway serve` uses to
    refuse a second daemon, connects there, and Bun reports a connect that the
    profile denies as ECONNREFUSED, which reads as "no daemon". The tests that
    pin the profile's rules guard it.
  - `gateway/cert.ts` must keep giving the CA a Subject Key Identifier and the
    leaf both identifiers, since Python 3.13+ verifies strictly. LibreSSL's
    `-x509_strict` does not check them, so strict verification is real only on
    OpenSSL 3, as in CI; the Mac's `/usr/bin/openssl` is LibreSSL.
  - The `GET /__cog__/pool` answer is read by dotfiles' status line, so a
    change to its path, its fields or their meaning needs the same change
    there; docs/dotfiles-contract.md states the shape.
- `gateway/models.ts` (pure) classifies requests to the model hosts
  (`modelHosts` is the table of host, upstream, audit operation and credential
  source) and holds `ModelScanner`, which finds the `model` member.
  `gateway/pool.ts` is the Claude account pool, `gateway/key-file.ts` reads the
  Fireworks key, and `gateway/server.ts` relays and dispatches on `Host`. The
  rules for changing them:
  - The Claude and Fireworks hosts have no allow or deny list of paths, on
    purpose; the comment on `modelHosts` says why.
  - A guest controls the request, so a pooled Claude request is read only as
    far as its `model` member (`readModel`), bounded in bytes and time, and the
    revoked check runs again after the read. `Bearer cog` or no `Authorization`
    is all that passes; `x-api-key` and any other credential are refused.
  - The state saved in `pool_accounts` never holds a token, only `fingerprint`.
    Add no column to `pool_accounts`: `install.sh`'s rollback can restore a
    build that inserts into it without naming columns, so the hold's estimate
    is in `pool_hold_estimates`.
  - A guest picks the path and headers of the request that draws a 401 or a
    429, so a hold may only steer VMs between accounts: never let one request
    refuse a VM or hold an account for days.
  - The Fireworks key file is `~/.config/secrets/FIREWORKS_API_KEY` (`COG_ROOT`
    does not move it), passed to the gateway as `fireworksKeyFile` and read at
    each credentialed request. No output, including `GET /fireworks-key`,
    holds key bytes or file content.
- `GET /fireworks-key` on the admin socket (`Control.fireworksKey`, in
  `gateway/control.ts`) answers `{state, reason}` (`missing`, `usable` or
  `unusable`) from the same
  `readKeyFile` as the request path. It must never return key bytes or write to
  stderr. `cog new` asks it through `fireworksWired`, after the VM-exists check
  and before the pool check, because the profile lets only the daemon read the
  path the installer resolved; a 404 (an older daemon) says to run
  `./install.sh`.
- `cog/commands/account.ts` holds `cog account add|rm|rename|list|status` for
  the provider words `claude` and `codex`. A word that no account name can be
  must not be echoed in an error, since it may be a token typed there. The
  helpers both providers use are in `cog/commands/account-files.ts`, and the
  `codex` side is in `cog/commands/codex-account.ts`. The Claude commands change
  `claude-pool/` and ask the daemon to reload; `rm` takes any plain file name
  there, so that a stray entry that disables the pool can be removed. The
  signal and crash behaviour of `add` and `rename` is in the comments there;
  read them before changing either.
- `chatgpt.com` is the third model host (`codexHost`, operation `model.codex`,
  credential `login`) and the fifth name on the leaf; the Cloudflare code does
  not map it. docs/codex.md describes what a user sees and changes with the
  code; the rules that follow are not stated there:
  - Wiring is not what lets a VM in. Any program in an enabled VM that connects
    to the relay with `Host: chatgpt.com` is lent the login, so every check on
    this host must be in the gateway, never in the guest's setup.
  - The placeholder is `codexPlaceholderCredential`; any other `Authorization`
    is 403, and the account headers are refused 403 with or without a
    credential. A placeholder request outside `isCodexLent`'s six method and
    path pairs (compared as written, no normalising) is `ModelNotFound` and goes
    through the denial path; `classifyModel` returns `notLent`.
  - `handle()` answers an `Upgrade` request with 426 after the `mac` refusal and
    before audit and revocation checks, with no row. The server has no `upgrade`
    listener, because Bun hands such a request to the ordinary handler, as the
    Claude and Fireworks hosts still rely on; a test pins that.
  - Refusals on this host are `codexRefusal` bodies, with no `code`.
  - `relay`'s `replace` hook must call `codex.report` for every response to a
    lent request, and answers a 401 with 503 and `Retry-After: 1`, dropping the
    upstream body (the audit row keeps 401 and `completed`).
  - `Gateway` takes `codexPool`, which `cog gateway serve` passes from
    `Locations.codexPool`; `codexUpstream`, `codexTokenEndpoint` and
    `codexRevokeEndpoint` are the test seams. Tests never reach the real
    provider.
- `gateway/codex.ts` is `CodexStore`, of `SECRETS/codex-pool/` (one `NAME.json`
  per account, names as for the Claude pool). Its rules:
  - It must never put a token, an account ID or the provider's error text in a
    log, audit row, admin answer or message; only the status and a known code,
    with a fixed reason.
  - `load()` is synchronous and never throws; `lend()` never rejects; `report()`
    is synchronous. A 401 never marks an account unusable (a guest could
    otherwise disable one); only the refresh failures that docs/codex.md lists
    do.
  - Refreshes, revokes, removals and renames go through one in-process queue,
    and a save is synchronous, so nothing interleaves with it.
  - The directory must be a real directory closed to group and other, and any
    bad entry makes the whole store unusable; the stderr line for it names the
    account only when its name is one an account may have.
  - Nothing about Codex goes in `pool_accounts`.
  - A lend can wait for a refresh of up to 45 seconds, and a revoke can take 10.
    The revoked check runs again after a lend, and `shutdown()` waits for
    `codex.settled()`, all inside the LaunchAgent's `ExitTimeOut` of 60 seconds.
    `shutdown()` cuts every connection of the VM and admin servers and the Mac
    proxy's tunnels `stopDeadline` (10 seconds) after it begins, so that a
    request that never finishes cannot hold it past `ExitTimeOut` and lose its
    audit row. A refresh that a request starts just before the cut ends by
    10 + 45 seconds, which `settled()` also waits for, so `stopDeadline` plus 45
    seconds must stay well under 60. A request cut by it is audited as
    `interrupted`. A refresh queued behind another one is not covered: a revoke
    behind a refresh that began just before the cut ends by 10 + 45 + 10
    seconds.
  - The admin socket serves `GET /codex` (`Control.codex`, with no token or
    account ID) and `POST /codex/remove/NAME` and `POST /codex/rename/OLD/NEW`.
    A route that an older daemon lacks is a 404, which `adminRequest` turns
    into the message to run `./install.sh`. `GET /pool` (`Control.pool`) never
    carries a token.
  - Bun's HTTP server groups response header lines of one name next to the
    first and respells later ones, so a test of duplicate headers compares
    values and count, not their exact order.
- `cog/commands/codex-account.ts` is the CLI side of `cog account add|rm|rename
codex`. `add` runs `codex login` in a `SECRETS/.codex-login-XXXXXXXX`
  directory, which holds tokens until it is removed, so keep its `finally` and
  `removeStaleLogins`. A bad store entry cannot be removed through the daemon.
  `cog account status` always asks `GET /codex`, so an older daemon fails it
  for Claude users too.
- `cloudflare/` holds the Worker (`worker.ts`), the authority Durable Object and
  the outbound interceptor, which applies `gateway/policy.ts`. The container
  gets no GitHub token. How a container is stopped is in docs/cloudflare.md,
  and `cloudflare/guest/in-use.sh` exits 0 for in use and 10 for idle, and the
  Worker treats any other status as a failed check.
- `cog/commands/cloud.ts` administers the Worker using the HTTPS origin saved by
  `cog cloud config` and the admin token file written by `cloudflare/deploy.sh`.
  It refuses redirects and does not depend on the checkout.
  `gateway/policy.ts` defines both built-in grant profiles. `pushCogBranches`
  enables pushes and the opening of a pull request in a persisted grant.
  `cog new` reads public repositories anonymously and grants read-only access
  to a private checkout.
- `pullRequest` in `gateway/policy.ts` checks the one GitHub API write that a
  VM may make, `POST /repos/OWNER/REPO/pulls` (operation `pull.create`), and
  builds the body that both backends send in place of the guest's.
  docs/github-access.md, "Pull requests", describes it. The rules for changing
  it:
  - Never forward the guest's bytes on this route. GitHub may read them
    differently from `JSON.parse`, and a member that the check did not see,
    such as `issue` or `head_repo`, does something else.
  - `gateway/server.ts` copies the guest's `Content-Length` and `Content-Type`
    for every GitHub request, so this route replaces both; the length of the
    guest's body is not the length of the one sent.
  - The base stays a branch that no VM can push to. A VM that owned the base
    would get its pull request marked as merged by pushing to it.
  - A change to what the route accepts needs the same change in
    `guest/install-push-instructions.sh`, which tells the agents how to call
    it.
- `gateway/proxy.ts` is the proxy for the Claude Code that runs on the Mac,
  which `cog proxy` (`cog/commands/proxy.ts`) administers;
  docs/claude-on-the-mac.md describes it. The rules for changing it:
  - The Mac is one more registered instance, named `mac` (`macInstance`).
    `State.register` takes that one name without the `lima:` prefix and every
    VM command adds it (`gatewayName`), so none of them can change it; only
    `cog logs mac` reaches it.
  - Never bind `127.0.0.1` or a name: the listener is on `::1` alone, which is
    what keeps guests out.
  - `proxyPort` and the literal in `gateway/gateway.sb` are pinned together by
    a test. `COG_PROXY_PORT` moves the port for tests, which must not take the
    port of a gateway installed on the same Mac; the installed daemon can bind
    no other.
  - `handle()` refuses every Host but `api.anthropic.com` for the `mac`
    instance. Without it the proxy's key would lend the Mac's Fireworks key or
    a GitHub token to whoever holds it.
  - A fault of the proxy (`Gateway.reconcileProxy`) never fails the start or a
    sync, which every VM depends on.
  - `cog proxy disable` removes `proxy-url` and `STATE/ca.pem` before it tells
    the daemon, so a daemon that cannot be told leaves nothing usable.
  - dotfiles' `c` reads the first word of `cog proxy status` (`off` or
    `listening`) and the `proxy-url` file; a change to either changes the
    contract in docs/dotfiles-contract.md and dotfiles needs the same change.
- Names: the push namespace is `cog/VM-ID/*`; the markers are
  `/etc/cog-throwaway` and `/etc/cog-gateway`; the base is `cog-base`
  (`COG_BASE`); the guest socket is `/tmp/cog-github.sock` and the host sockets
  are in `STATE/sock`; the health path is `/__cog__/health`; the dummy
  credential is `cog`. State is `~/.local/state/cog` and secrets are
  `~/.config/secrets/cog`; `COG_ROOT` moves them in tests. `install.sh`
  installs `~/.local/share/cog/cog` by rename and links `~/bin/cog` to it. The
  generated `dev.msrl.cog.gateway` LaunchAgent names that executable, not the
  checkout.
- The LaunchAgent runs `cog gateway serve` under `/usr/bin/sandbox-exec` with
  `gateway/gateway.sb`. The profile takes exactly the parameters BINARY, STATE,
  SECRETS and FIREWORKS_KEY, and the plist passes the same set; change both
  together, and docs/installing.md where it says what the profile allows.
  `install.sh` resolves each path at install time, because Seatbelt matches
  resolved paths. The daemon never touches the Lima directory, which may be on
  an external volume.
- A new file that the daemon makes in SECRETS or STATE needs a rule in
  `gateway/gateway.sb` and a case in the tests of `gateway/control.test.ts`
  whose titles start with `the profile`, or it fails in production with EPERM
  that no Linux CI run shows. The CLI is not sandboxed, so a file that only it
  uses needs no rule, and a name that only fits the record pattern needs a
  deny, as `tailscale-oauth.json` has.
- Debugging the profile: an unreadable file gives EPERM and nothing in the
  system log, since macOS 27 records no sandbox denials. Find the rule a
  failure needs by removing candidates from a copy of the profile and running a
  scratch daemon under `/usr/bin/sandbox-exec` with `COG_ROOT` in a short
  `/tmp` directory. Pass the four parameters as resolved paths and start it
  from `/`, the plist's `WorkingDirectory`: started from the checkout, the
  daemon dies at startup with only "An unknown error occurred (Unexpected)".
  The Bash tool's own sandbox forbids `sandbox-exec`, Unix sockets and
  process inspection.
- The profile cannot name a remote host, so port 443 anywhere and any DNS name
  stay open, and it cannot hide the daemon's own database, CA key and tokens
  from the daemon. It admits `localhost:17443` for the Mac proxy, which also
  admits a bind of `127.0.0.1` or of every address, so the code's `::1` with
  `ipv6Only` is what keeps guests out. Keep that.
- `exit_timeout` (60 seconds) in `install.sh` bounds a shutdown, and the
  installer's wait for the label (`(exit_timeout + 10) * 10` checks) must stay
  longer than it. `cog gateway serve` handles SIGINT and SIGTERM from its first
  line, so that a signal during the issue of the certificates leaves no lock
  behind; do not move the handlers later.
- `guest/throwaway.sh` requires `--claude-settings FILE`, since cog has no
  `.claude/settings.json`; the tests use `tests/fixtures/claude-settings.json`.
- `lima/dev.yaml` runs Docker only in rootless mode, and the isolation depends
  on that (see docs/docker.md and docs/isolation.md): a change that makes the
  guest route (a rootful bridge, `ip_forward`) needs the output chain's rejects
  in the forward chain first. Its `docker.service.d/cog.conf` `ExecStart` must
  follow the one `dockerd-rootless-setuptool.sh` writes, and `--dns
192.168.5.2`, the driver and `--disable-host-loopback` must stay in the
  running RootlessKit's arguments, which the readiness probe checks.
  `networkOpts.hostLoopback: false` needs Lima 2.3.0.

## Secrets

No secret may reach an argument list, an environment, a log or a message,
except the Mac proxy's key in the environment of the Mac's Claude Code (below).

- A credential held as a string is a `Secret` (`gateway/secret.ts`) from where
  it is read, prompted for or parsed until its sink (a header, a request body, a
  file write, a child's stdin, a hash or comparison), where `reveal()` is called
  inline. A record is saved or sent by building a plain object with `reveal()`.
  `cloudflare/` reveals before it stores or replies and wraps again on load or
  receipt, since Durable Object storage drops the value and an RPC reply that
  holds one fails with `DataCloneError`.
- Placeholders (`cog`, the Codex placeholder login) and identifiers (account
  IDs, key IDs, fingerprints) stay strings.
- `assert.deepEqual` cannot see a `Secret`'s value and passes for any two, so a
  test compares `reveal()`.
- No login that the gateway holds goes into a guest: a Lima guest holds only
  placeholders (`cog`, and `codexPlaceholderLogin` in `gateway/models.ts`),
  which go to `guest/setup-secrets NAME` on stdin. The CA goes to
  `setup-github-gateway`'s stdin. A secret never goes to a guest any other way.
- `cog new` never opens the Fireworks key file (it learns its state from the
  gateway) and never reads the Mac's `~/.codex/auth.json`.
- The gateway holds the Codex tokens in `SECRETS/codex-pool/`. `cog account add
codex` never passes them in an argument or an environment (the login's
  environment is exactly four variables, and `CODEX_HOME` is a throwaway
  directory, never `~/.codex`) and never prints them. The store never puts a
  token, an account ID or the provider's error text in a log, audit row, admin
  answer or message.
- `cog account add claude` reads a pool token with the no-echo prompt and
  creates the file exclusively with mode 600, by a dot-named temporary and a
  link, so that the loader (which skips every dot name) never sees a partial
  entry. `add`, `rm` and `rename` refuse a pool location that is not a real
  directory.
- The staged dotfiles tree, its history and `guest/` are scanned with gitleaks
  before anything enters a guest.
- The proxy URL holds a key. cog writes it with `writeSecretFile` and never
  prints it, passes it or puts it in an environment. dotfiles' `c` exports it as
  `HTTPS_PROXY` to the Mac's Claude Code, whose children outside its sandbox
  inherit it: that is the one cog secret in an environment, because a client
  takes a proxy credential in no other way. The key keeps other users of the Mac
  out and nothing more; the bind to `::1` is what keeps guests out.
- The end-of-`cog new` check of the guest's shell (`guestExportsCheck` in
  `cog/commands/new.ts`) lets only the fixed words `ca`, `token` and `done`
  leave the guest, never a value, since the token variable could hold a real
  credential. The `2>/dev/null` belongs on the `exec`, since zsh's startup noise
  comes before the script runs. The Codex-only cases in `cog/lifecycle.test.ts`
  and `tests/test_cog.zsh` pin that the check runs with Codex alone.
- `cog new` upgrades the agents before it installs any secret, and needs a
  usable Claude pool, checked before the clone, unless `--no-claude`.
- Rollback of `cog new` starts after a successful clone and ends before the
  interactive shell opens. Never roll back, and never delete, a VM from a clone
  that failed, that a signal killed or that never started: the name may be
  another process's VM, and a killed clone's partial directory has no
  `lima.yaml`, which `limactl delete --force` refuses. `cog` prints a note with
  the `rm -rf` for the user (`partialCloneNote`) and never deletes it itself.
  A clone that ended with status 0 counts as successful whatever `Interrupted`
  says.
- Every `limactl` call reads `/dev/null` unless a pipe or file is meant for it,
  or it is the final shell, so that none swallows what was typed for the shell.
  `tests/test_cog.zsh` holds a line in cog's stdin and checks that only the
  final shell reads it. `cog base` never reads cog's stdin, including during
  staging.
- Tailscale enrollment uses a dedicated Mac OAuth client with `auth_keys` write
  access for `tag:cog` join keys and at least `devices:core:read` to verify SSH.
  Automatic cleanup requires `devices:core` write access, which permits deleting
  devices with other tags (see docs/phone.md). Only a one-use auth key enters a
  clone, on stdin. The base masks tailscaled. The gateway database records the
  auth key ID and stable node ID by instance UUID so cleanup works after a VM
  stops or is deleted. The SSH rule lives in `shields/tailscale-config`.

## Contract with dotfiles

docs/dotfiles-contract.md states the contract; read it before changing
anything that dotfiles reads or that cog reads from dotfiles. A change to any of
the following here needs the same change in dotfiles, and the reverse:

- The markers: renaming `/etc/cog-throwaway` or `/etc/cog-gateway`, or changing
  what the second holds (a VM UUID or `cloudflare`). cog keeps no list of the
  dotfiles files that read them and checks none. The `cog/UUID/*` branch names
  come from dotfiles' `wt`.
- What `guest/throwaway.sh` and `guest/configure-github-access.sh` require of
  `.claude/settings.json`: a non-empty `permissions.deny`, a `PreToolUse` hook
  containing `git_guard.py`, and at least one of the five `git push` deny rules.
  Also dotfiles' `provision.sh`, `tools/configure_codex.py` and
  `~/.codex/rules/no-push.rules`.
- Where cog writes the placeholder, which dotfiles' `.zshrc` and `cg` read, and
  the system bundle that holds the gateway's CA, which dotfiles' `.zshenv`
  exports in the CA variables where `/etc/cog-gateway` exists. `cog new`'s
  shell check reads two of the exports: `.zshenv` must export
  `NODE_EXTRA_CA_CERTS` as `/etc/ssl/certs/ca-certificates.crt` and `.zshrc`
  must export `CLAUDE_CODE_OAUTH_TOKEN` as the placeholder `cog`, so a change to
  either needs the same change in `cog/commands/new.ts`.
- `/etc/codex/requirements.toml`: cog appends `[features]` there, so dotfiles
  cannot turn `apps` and `plugins` on in a gateway guest, and
  `setup-model-gateway codex` refuses a file that already has another
  `[features]` table.
- On the Mac, what dotfiles' `c` reads: `SECRETS/proxy-url`, `STATE/ca.pem`, the
  first word of `cog proxy status` (`listening`) and the placeholder `cog`.
- The `GET /__cog__/pool` path, the shape of its answer
  (docs/dotfiles-contract.md), the shape of the proxy URL
  (`http://cog:KEY@[::1]:PORT`), the CA copy's place and the marker, which
  dotfiles' status line uses to detect a pooled session.

## Tests

- `make test-zsh` builds its own native executable (Bun autoloaders disabled,
  with a test-only stager wrapper that injects failures) and tests it against a
  real `cog gateway serve` and stubs for `limactl`, `herdr-core`, `gh` and the
  other commands cog runs, in `tests/test_cog.zsh`; the stub `codex` is in
  `cog/account.test.ts`. It must run each case's `COG_ROOT` under `/tmp`, since
  the gateway refuses socket paths over 100 bytes. Gateway state is read
  through `tests/gateway_state.ts`.
- Every test runs in an isolated `HOME`, `COG_ROOT` and `PATH`. No test may
  read the Mac's `~/.codex/auth.json`, reach `auth.openai.com`, use the Mac's
  Herdr (the suite drops each `PATH` directory that holds `herdr-core`) or
  listen on port 17443; take a free port on `::1`. Every fake token and key
  joins the leak checks: no secret may appear in any output.
- Do not add a test that sends SIGQUIT to the installer: it ends the Mac's bash
  3.2 but CI's bash 5 ignores it. Stub scripts must run under bash 3.2, where
  `set -e` ignores a failing `[[ ]]`, so end each guard in `|| exit 1`.
- `tests/test_lima_dev_yaml.py` reads `lima/dev.yaml` through
  `limactl template yq`. Starting a VM from it needs a scratch `LIMA_HOME` with
  a short path, which the Bash tool's sandbox forbids; the checks are in
  [docs/checks.md](docs/checks.md), "Checks to run once with real credentials".
- `tests/test_setup_model_gateway.py` and `tests/test_install.py` run the guest
  script and the installer against a temporary directory and stubs
  (`launchctl`, `sandbox-exec`, `plutil`, Bun). The installer test also checks
  the sandbox profile's text, since CI cannot run it: a change to
  `gateway.sb` needs the matching change in that test.
- No automated test runs the real sandbox profile, which needs macOS. For the
  proxy rules, run a scratch daemon (README "Development") without
  `COG_PROXY_PORT`, since the profile's port is literal, run `cog proxy enable`
  against it, and request `https://api.anthropic.com/__cog__/health` and one
  other host through it.
- No automated test covers a live launchd install, real GitHub authorization,
  network isolation and the relay in a VM, live Tailscale enrollment, a Herdr
  phone connection or a real `herdr-core machine add`, agent behavior under the
  installed managed settings, a Wrangler deploy (the R2 bucket creation in
  `deploy.sh` included), a build of the agent image, or the `onFailure` hook of
  `ConnectProxy`. Nor does one run `guest/list-sessions.sh`: the session
  fixtures fake its output, so a change to it needs a run in a real guest or
  against GNU `find` and `jq`.
- `gateway/cert.test.ts` does not test a real TLS handshake from Python.
- A test that counts connections per keep-alive `https.Agent` in
  `gateway/server.test.ts` uses one host for each agent, since Bun's
  `https.Agent` keys sockets by servername.
