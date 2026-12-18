# AGENTS.md

## Commands

- **Install**: `make install` compiles and installs `cog` and `gateway.sb` and
  starts its LaunchAgent on macOS; it needs `sandbox-exec`.
  `./install.sh --uninstall` keeps state, secrets, config, logs and VMs. Test
  only with a temporary HOME and stubs for `launchctl`, `sandbox-exec` and
  `plutil`.
  The installer links each installed binary, profile and plist to
  `NAME.previous` before it unloads the agent, and from the moment it runs
  `bootout` (`stopping`, then `swapping` once the label is released) an EXIT
  trap (also reached by HUP, INT and TERM, which it then ignores) rolls back
  through `roll_back`: it unloads, renames the `.previous`
  files back (one that is still the installed file is only removed, since `mv`
  leaves two links to one file in place), bootstraps the old plist and waits for
  `$binary gateway health`, with one message and exit 1. A timeout of the wait
  for the label is a plain `die`, with no rollback. A first install restores
  nothing. Success removes the `.previous` files. A leftover one makes a normal
  install die and `--uninstall` removes it. SIGKILL and SIGQUIT skip the EXIT
  trap and leave the `.build.*` staging directory in the share directory and
  the `.cog.*` one in `~/Library/LaunchAgents`; `--uninstall` removes them
  before its `rmdir` of the share directory, which still fails on any other
  file. State is not rolled back.
  The installer also loads a second LaunchAgent, `dev.msrl.cog.sessions`, that
  runs `cog sessions pull --if-configured` at load and every 900 seconds
  (`StartInterval`), with no `KeepAlive` and no `sandbox-exec`, since the CLI is
  not sandboxed and the daemon never touches `STATE/sessions/`, so the profile
  needs no rule for it. Its `PATH` starts with the directory of `limactl` at
  install time (no colon allowed), then the Homebrew and system directories,
  and `LIMA_HOME` is passed, resolved, only when the installer's environment
  sets it. Its plist is staged and linted with the gateway's, but is installed
  only after the gateway swap succeeded and `gateway health` answered, by
  `install_sessions`: `plutil -lint` the staged plist again, so that an invalid
  one dies before the running agent is touched; remove a leftover
  `dev.msrl.cog.sessions.plist.previous`; boot out the old agent and wait for
  its label (`ExitTimeOut` 30 seconds); hard-link an installed plist to
  `.previous`; rename the staged plist into place; bootstrap. When the bootstrap
  fails, a previous plist is moved back and bootstrapped, and the message says
  whether that agent was restored; a first install removes the new plist.
  Success removes `.previous`. A failure there is a `die` that says the gateway
  is installed and healthy, and rolls back no gateway file (`swapping` is
  already 0). `--uninstall`
  boots it out before the gateway and removes its plist and a leftover
  `.previous`; its logs stay.
  An answer to the staged binary's `gateway health` once the label is released
  is also a plain `die` with no rollback, since `stopping` is cleared first: no
  agent is loaded then, so the answer is from a gateway that launchd did not
  start, such as the hand-run `cog gateway serve` of the README's Development
  section. The new daemon would exit as already running
  (`Control.daemonListening`), and every later probe, the rollback's included,
  would be answered by that gateway and read as ready.
- **Setup**: `make setup` installs the locked Bun and uv dependencies.
- **Checks**: `make lint build test`. `COG_FAIL_ON_SKIP=1` makes any skipped
  pytest test fail the run, so a test that needs a tool needs it added to
  `tools/install_ci_tools.sh`, not a skip. Bun and zsh tests have no skip
  mechanism; keep it that way. The Python tests that need `codex`, `limactl`
  or `jq` fail when it is missing, so a Mac needs all three on `PATH` too.
  `make lint` also needs the `gh actions-lock` extension,
  which `make actions-lock-install` installs.
- **Formatting**: `make fmt` runs Prettier, Ruff and shfmt; `make lint` checks
  them. Markdown wraps at 80 columns.
- **CI**: `.github/workflows/ci.yml` runs `make lint build test` on ubuntu-26.04
  after `make ci-tools` (`tools/install_ci_tools.sh`) installs the tools the
  tests need. The script pins Lima with a checksum; bump it by hand.
  `zizmor.yml` audits the workflows.

## Layout

- `cog/main.ts` dispatches the Lima lifecycle and gateway commands through
  `cog/commands/`. `cog disable NAME` (`cog/commands/lifecycle.ts`) calls
  `Control.disable` and cuts the VM off from the gateway for good; there is no
  enable, and `cog rm NAME` then deletes it. `cog gateway` has only `serve` and
  `health`. `cog ls` is `cog list`. `grant` takes a bare VM name, any number of
  repositories, and optionally `--profile read|cog`. It applies one profile in a
  single policy update. The gateway (`gatewayName`) stores `lima:NAME`. The
  gateway commands use `gateway/control.ts` in-process; the daemon runs as
  `cog gateway serve`.
  `make build` type-checks and compiles `build/cog`. The installer uses Bash
  3.2, so
  no `mapfile`, associative arrays, `${var,,}` or expansion of an empty array
  under `set -u`. The TypeScript lifecycle gives children no standard input
  unless it is meant for them, inherits the environment unchanged, reads
  `HOME` from the environment, and uses fixed secret-validation and spawn
  errors. `cog/proc.ts` judges a child's exit two turns of the event loop after
  it (`Signals.settle`), as `runLogin` does and `new` does before it reads a
  signal after a failure: Bun runs a signal's handler on the tick after the
  signal reaches cog, and a child can die of SIGPIPE on a closed output before
  that. A signal that has not reached cog yet is not covered, so the blocked
  `limactl` and stager stubs in `tests/test_cog.zsh` ignore SIGPIPE and die of
  the hangup itself, except that the `limactl` stub with `LIMA_STUB_SURVIVE`
  finishes its call. A child that a signal ended reports 128 plus the signal's
  number, including one Bun cannot name (it gives a number, not a name). A name
  that `os.constants.signals` lacks, or no status and no signal, is a
  `CogError`. `capture` and `Signals.race` observe the rejection of the promise
  they wait on, so none ends cog with an unhandled rejection. Only
  `gateway serve` sets a global umask.
  `cog/resources.ts` embeds
  `lima/dev.yaml`, `guest/` and `tools/stage_tree.sh` as text;
  a new file in `guest/` needs an import there, and `cog/embedded.d.ts` declares
  each import's type, since bun-types types `*.yaml` as a parsed object.
  Both native builds disable Bun's dotenv and bunfig autoloaders.
- The session archive (`cog sessions`, `cog/commands/sessions.ts`) saves the
  transcripts of Lima VMs to R2 through the Worker. `cog/age.ts` holds the
  recipient file (`~/.config/cog/sessions-recipient`, whose existence is
  "configured") and the age calls (`age-encryption`, pinned exactly), and
  `cog/keychain.ts` the login-keychain item (service `dev.msrl.cog.sessions`,
  account `age-identity`) behind an interface that tests replace. `store` runs
  `/usr/bin/security -i` with the command on stdin, since the identity may not
  be in an argument list, and reads the item back, so that a command that
  exits 0 without storing it is an error too; a failing command exits with its
  own status (161 for a failed add on macOS 27), which `store` turns into the
  same fixed message. `key import` refuses a
  pasted identity whose recipient differs from the recipient file's or the
  keychain item's unless `--replace` is given; one that does not parse is not a
  key and is replaced. `key new` stores the identity before it writes the
  recipient, so that a kill between the two leaves no archive that is on with
  a key that nobody holds. The identity is a `Secret` from the moment it
  exists. `cog/cloud-connection.ts` is the Worker connection
  that `cog/commands/cloud.ts` and `cog/session-store.ts` (binary PUT and GET,
  paginated list; 300 seconds for a transfer) share. A missing URL or token
  file names the file and what writes it, and a 401 (`tokenRefused`) names the
  token file and `cloudflare/deploy.sh`, which gives the Worker its token. The
  store reads a 404 to a PUT or a list as a Worker deployed before the session
  routes or a URL that is not the Worker's, and says to deploy or save the
  URL; only an object GET can find nothing.
  `cog/archive.ts` is the pull and `saveBeforeRemoval`, `cog/sessions.ts` the
  pure logic (repository normalisation, truncation to the last newline,
  manifest merge),
  `cog/session-state.ts` the files and the lock, and `cog/fetch.ts` the fetch.
  `guest/list-sessions.sh`, embedded like the other guest scripts and sent to
  `bash` on stdin by `lima.runScript`, prints JSON lines for the transcripts
  and sessions; it is in `SHELL_SOURCES`.
  A pull skips stopped VMs, takes the instance UUID from the newest `lima:NAME`
  row of the gateway database (read directly, since `State` has no accessor that
  includes disabled rows) when the VM still forwards to its socket, which it
  checks again when that VM's turn comes (neither `cog rm --discard-sessions`
  nor `cog new` takes the lock), and uploads a file whose guest size differs
  from the recorded one, cut at its last newline, as `lima/UUID/PATH.age`, plus
  `lima/UUID/sessions.json.age`. A file whose complete lines are fewer bytes
  than were uploaded (the guest truncated or rewrote it) never overwrites its
  object, since R2 keeps no versions and the Worker has no delete: it goes to
  `lima/UUID/versions/YYYYMMDDTHHMMSSZ/PATH.age`, whose key its record keeps for
  later growth; a later shrink makes another version, and one whose key would
  pass 1024 characters counts as a name that cannot be archived. `.zst` rollouts
  go whole, and a file with no complete line waits. In a guest without `zstd`, a
  `.zst` rollout is listed by the id in its file name, with no working directory
  or repository. A guest path outside `.claude/projects/` and
  `.codex/sessions/`, or with an empty, `.` or `..` segment, is one that the
  script cannot list, and the VM fails with a fixed message before anything is
  read. A file whose name leaves the Worker's segment alphabet or makes an
  object key of more than 1024 characters (an agent chooses names), or whose
  listed size or ciphertext passes the Worker's 100 MiB, is skipped and counted:
  the rest of the VM is saved and then the VM fails with the counts, until the
  file is gone. A file that is gone when it is read (the guest command exits 66,
  and `readHomeFile` returns null) is skipped with no count, since an agent
  deletes sessions and Codex compresses rollouts. Any other failed read (the
  guest user cannot read it, say) ends that VM's pull at once, as a failed
  upload does: what was uploaded before stays saved, and the files after it wait
  for the next pull. A VM's reads and uploads get 10 minutes in a pull
  (`vmBudget`, counted from the end of the listing): after that no transcript of
  it is started, except that each pull saves at least one, the manifest is still
  written and the VM fails with the count of those left, so that a slow guest or
  a backlog holds the lock for a bounded time and `cog rm` of it refuses until a
  pull has finished. The script leaves out a session whose id the Mac would
  refuse, which would otherwise make the whole listing invalid. One VM's failure
  does not stop the others: one stderr line each, exit 1, and `lastSuccess`
  moves only when a pull of all VMs had no failure. An error that is neither a
  `CogError` nor `CommandFailed` is recorded as its class and code only, since
  its message may quote the guest.
  The guest is not trusted, so `runScript` and `readHomeFile` take
  `CaptureLimits`: `captureBytes` kills the child with SIGKILL (no handler reads
  that as an interruption) when its output passes `maxBytes` or the read is
  still open after `timeout` (a descendant can hold the pipe after the child has
  gone), with a message that quotes nothing, and `capture` trims trailing
  newlines in a loop, since `/\n+$/` takes time that grows with the square of a
  run of newlines (`withoutTrailingSlashes` in `cog/sessions.ts` is the same).
  Both calls also pass `stderrBytes` (2048), so the guest's standard error never
  reaches the terminal or the LaunchAgent's log, where its escape sequences and
  length would be the guest's to choose: a call that fails or is killed shows
  that many bytes of it, one line each under `limactl shell:` with every byte
  outside printable ASCII replaced by `?`, and a call that succeeds shows none.
  Each store call and each guest call waits under `signals.race` or ends in
  `signals.check`, and the hooks and commands end with a `signals.check()`
  before they uninstall their handlers, so that a signal is never dropped
  before `cog rm` deletes the VM.
  State is `STATE/sessions/` (mode 700): `UUID.json` (the `recipient` that its
  objects were encrypted to, which sends everything again when the key changes,
  `files` with `seen` and `uploaded` sizes and an optional `key`, and the
  manifest, written atomically at most every 5 seconds during a pull, at its
  end and when it fails, since an upload overwrites and lost progress only costs
  sending it again), `status.json` and the lock, `lock.sqlite`: an exclusive
  transaction on an empty database (`withLock`, polled with `busy_timeout` 0 and
  a bounded wait), whose POSIX lock the kernel drops when the process ends, so
  that SIGKILL or a power cut leaves no lock behind for the LaunchAgent to block
  on, unlike the cert and authorization locks. The connection must stay
  referenced until the work ends, since one that is collected closes and drops
  the lock. It is the CLI's alone, so the gateway profile needs no rule for it.
  `cog rm` pulls the VM first unless `--discard-sessions`; `cog ls` warns after
  45 minutes without a success, and fails after the list when `status.json` is
  damaged or the recipient file cannot be examined, as a pull would. `fetch DIR`
  makes a missing `DIR` and its parents with mode 700 and never changes the mode
  of one that exists, which must be a directory (a link to one will do) closed
  to group and other, since transcripts hold secrets; it refuses a `DIR` that
  starts with `-`, keeps
  `.cog-fetch.json` there and refuses keys that would leave `DIR`. An object
  whose name is in the way of another's (a directory where another is a file, or
  the reverse) or is too long to write is left out, since an agent chooses the
  names: the rest is fetched and then it fails with a count and the first key.
  A write that the disk refuses, and an object that the identity cannot decrypt
  (its error names the key), stop it at once. The keychain item is returned as
  stored, and only `fetch` parses it, so an item that is not an identity counts
  as no key for `key import` and `key new` still refuses while any item exists.
  `tests/test_cog.zsh` allows the age, archive, keychain and sessions files of
  `cog/` to use the Keychain, and no file of `gateway/`.
- The Worker's `/sessions` routes (`cloudflare/worker.ts`), behind the admin
  token and before the `/instances` match, are `PUT` and `GET
/sessions/objects/KEY` and `GET /sessions/objects?prefix=&cursor=`, on the R2
  binding `SESSIONS` (bucket `cog-sessions`, created by `deploy.sh` when
  `wrangler r2 bucket info` says error 10006). A key is `lima` or `cloudflare`,
  a UUID, then segments of `[A-Za-z0-9._@+=,-]` ending in `.age`, at most 1024
  characters. A prefix takes an empty segment only as its last, and the client's
  `validObjectPrefix` matches the Worker's `sessionPrefix`. A `PUT` needs a
  `Content-Length` of 1 to 100 MiB (else a
  `PolicyError`, 403), overwrites, and answers 204. There is no delete route,
  and other methods answer 405.
- `cloudflare/deploy.sh`, `cloudflare/context.sh` and `tools/stage_tree.sh` also
  run on the Mac under bash 3.2. `guest/` and `cloudflare/guest/` run in the
  guest (Debian 13) and are installed root-owned in `/usr/local/lib/cog` by
  `cog base` (`sudo tar -x --no-same-owner --no-same-permissions` after
  `gitleaks dir`) or by the image's `COPY`. Nothing of cog goes in the guest's
  `~/bin`. Both backends run `guest/configure-github-access.sh` for the push
  rules, dummy credential helper and gateway marker. Both run
  `guest/install-push-instructions.sh` with the instance UUID to tell Claude
  Code and Codex which branches they can push and to rebase before every push.
- The committed `cloudflare/wrangler.jsonc` is a template: `deploy.sh` rewrites
  its `dockerfile` and `build_context` in a staged copy to the context that
  `context.sh` assembles, and `jq` reads it, so it takes no comments.
- `cog/herdr.ts` is the Mac's Herdr, through the `herdr-core` that
  `findHerdr` finds on `PATH` or else in `$HOME/.local/bin`, where Herdr
  installs it (`Context.herdr`, null without it, so the tests
  replace it). It looks for the second by the file's own path, since a `PATH`
  of that directory would be split at a colon in `HOME`. `Herdr.command` is
  what a message tells the user to run: `herdr-core` when `PATH` has it, and
  otherwise that path as one sh word, since a shell with the same `PATH` would
  not find the bare name. Before it clones, `cog new` refuses a name whose
  `lima-NAME` Herdr would refuse (`herdrAccepts`: 1 to 32 of `a-z`, `0-9`,
  `.`, `_` and `-`, which `validName` allows more than) or that is among
  `herdr-core machine ls --json`, and the latter only once it has refused a
  name with a pending Tailscale cleanup, since the `cog rm` that finishes the
  cleanup removes the machine too. After the Tailscale enrollment it runs
  `machine add` with `--via '/usr/bin/ssh -F SSHCONFIG lima-NAME'`,
  `--name lima-NAME` and `--install`, where SSHCONFIG is
  `lima.sshConfigFile` (the `{{.SSHConfigFile}}` of `limactl list`) as one sh
  word. Its rollback removes
  the machine once it has started the add, since a signal can end cog after
  Herdr added it. `cog rm` removes the machine after the VM, and in the
  Tailscale path after the device, since nothing but a pending device lets
  `cog rm` run again for a deleted VM; a failure there says to run
  `herdr-core machine rm lima-NAME`. In that path a VM that still has the name
  (`lima.exists`) is not the registered one, which `cog rm` does not delete,
  and the machine stays, since it reaches that VM. `add` and `rm` leave Herdr's
  output on the terminal, as a call to `limactl` does. `--temp` is not passed:
  Herdr gives a temporary machine no spaces.
- `cog base` reads the dotfiles checkout from `--dotfiles DIR` or
  `~/src/github.com/shields/dotfiles`, never from the current directory.
  `cloudflare/context.sh` checks the same checkout contract independently so
  it can build an image without the macOS installation or gateway.
- `gateway/` holds the policy, state (SQLite), authorization, certificates and
  the HTTPS-over-Unix-socket server. `gateway/control.ts` is what the commands
  that administer it share (locations, health, sync, register and its
  rollback, disable, grant, revoke and the policy document). It opens the
  state and the authorizations on first use, and
  `State` refuses to register `lima:cog-base` and the VM that `COG_BASE`
  names. `register(name)` makes `STATE/sock` (mode 700) and registers
  `STATE/sock/github-UUID.sock`; `cog new` refuses a state directory whose path
  contains `{{`, `%`, `$`, `:` or `\`, which Lima or ssh would read as something
  else, and a socket that is not directly in that directory or is not named
  `github-[0-9a-f-]+.sock`, and writes the absolute path as the forward's
  `hostSocket`. `Control.register` raises `RegistrationFailedHere` for a
  failure in the caller's process (the socket path's length, the certificates,
  the socket directory, the database), and `cog new` shows that message, since
  the daemon's log holds nothing about it; a failure of the sync that follows
  is the daemon's, and the error points at its log. Once the check below finds
  no daemon, `cog gateway serve` makes the directory, disables each enabled
  registration whose socket is not directly inside it (through `State.disable`,
  as `cog disable` does) with one stderr line per VM, and removes files
  there named like a socket that no enabled registration owns. Bun unlinks a
  listener's socket file when its server closes, so retiring a VM and `stop()`
  need no removal of their own. Such a VM stays removable: `cog rm` of a VM
  whose registration is already disabled deletes it when the Lima VM still
  forwards to the socket that was registered (`State.retiredSocket`,
  `lima.hasGatewaySocket`), and otherwise answers `VM is not active`.
  `cog gateway serve` first asks `Control.daemonListening`, which connects to
  `STATE/admin.sock` and refuses (`a gateway is already running`) when anything
  accepts, whatever it answers or fails to answer; ENOENT and ECONNREFUSED (a
  killed daemon leaves its file) mean none, and any other error throws rather
  than starts, since a second daemon removes the first one's sockets; a
  leftover file that is not a socket is one such error (ENOTSOCK) and stays
  until it is removed by hand. macOS also answers ECONNREFUSED when a
  listener's queue of waiting connections is full, so a daemon that has
  stopped accepting for long enough to fill it reads as none. It is a check,
  not a lock: a second serve passes it if its check runs before the first has
  bound `admin.sock`, which the daemon does last, after the certificates, the
  database and the listener for each VM (tens of milliseconds, or longer when
  it generates RSA 3072 keys). launchd never starts two. The profile allows
  `network-outbound` to the literal admin socket for this probe; without the
  rule Bun reports the denied connect as ECONNREFUSED, which reads as no
  daemon, so the tests that pin the profile's rules are what guard it.
  `gateway/cert.ts` gives the CA a Subject Key Identifier and the leaf a
  Subject Key Identifier and an Authority Key Identifier, so the set passes
  `openssl verify -x509_strict` (Python 3.13+ verifies strictly by default).
  `validLeaf` requires strict verification and both identifiers, and under the
  lock `ensureCertificates` replaces a CA with no Subject Key Identifier, with a
  new key, and then the leaf. LibreSSL's `-x509_strict` does not check the
  identifiers, so `hasExtension` looks for them in `x509 -text`, and throws,
  naming the files to remove, when openssl cannot read the certificate, so that
  a damaged CA is never mistaken for one with no identifier and replaced; strict
  verification is real only on OpenSSL 3, as in CI. The Seatbelt profile needs
  nothing more, since only `req`, `x509` and `verify` run.
  When `handle()` answers an error (the relay 503, a model-host 403, a pool or
  key 503, a GitHub-route 403, audit unavailable) while the request is not
  `complete` and has a body, `respond` sets `Connection: close` and Bun closes
  the connection after the flush; the body is not drained. Bun sets `complete`
  only after the parser delivers the body, so a refusal before any await closes
  even for a small body. A bodiless request or one read to its end keeps the
  connection, the `PushDenied` path still drains up to 64 MB and answers 200,
  and a pipelined request behind a refused unread one is not answered. Bun
  emits no `drain` on an upstream request once its response has ended, so
  `sendBody` stops waiting for one then: it destroys the upstream request and
  reads and drops the rest of the guest's upload, which keeps that connection
  usable. An upstream that answers in full before the upload ends keeps
  receiving the rest only while its request takes each write without
  backpressure; at the first write that has to wait, the upload is cut off, and
  the audit row still says `completed`.
  `GET /__cog__/pool` (exact target, `api.anthropic.com` only, answered in
  `Gateway.respondPool` after the revoked check) is, but for the 426 that
  `chatgpt.com` answers to an `Upgrade` request (below), the one request that
  the server answers with no audit row and no stderr line, since a status line
  asks every half minute for every session: `{state, now, current, accounts}`
  from `AccountPool.choose(instance, now)` and `snapshot(now)`, or `unusable`
  with no reason when `this.pool` is null. Each bucket carries `estimated` (its
  `expires` is the hour that stands in for a missing or unusable reset; a
  reading without one keeps a provider's reset for that bucket that is still
  ahead) and each account `holdEstimated` (its `heldUntil` is a stand-in: the
  five minutes for a rejection with no usable reset, or a 401's ten; null when
  not held); a hold that a stand-in does not move keeps its flag. `observe`
  drops a reading whose reset has passed, since it is of a window that has
  ended, and, within one window, a reading of a request sent before the one
  behind the stored reading, since responses arrive in a different order from
  the requests and the provider may compute the header at admission. Otherwise
  the latest reading replaces the last, so a reading that falls or a reset that
  moves takes effect at once. The time a reading's request was sent is not
  saved, so after a restart any new reading replaces a restored one.
  Anthropic's weekly windows run on a fixed cycle, so a weekly reading whose
  provider-given reset has passed becomes, when the pool next reads or saves
  it (`rollWeekly`), one of utilization 0 that expires a whole number of weeks
  after that reset, the first such time still ahead, with `estimated` false;
  an ended five-hour reading or stand-in is dropped. The status line then
  shows such an account as unused with the next reset's countdown, and
  `choose` orders it by that reset. The rolled window's `sentAt` is when it
  began, so a reading of a request sent before then, which belongs to the window
  that ended, is dropped within it as for any older reading.
  `Control.pool` takes an account without `holdEstimated` for one from an older
  gateway, and a bucket whose `estimated` is not a boolean for invalid. Other
  methods and a query string go upstream as for the health path. The Fireworks
  host sends this path upstream too, though it answers the health path itself.
  The same server answers `api.anthropic.com` and `api.fireworks.ai`, the
  third and fourth names on the leaf, for a guest whose `/etc/hosts` points
  those names at the relay. `guest/setup-github-gateway` maps the two GitHub
  names, and `guest/setup-model-gateway` (run by `cog new` after the GitHub
  health probe) maps `api.anthropic.com` for `claude`, unless
  `--no-claude`, `api.fireworks.ai` for `fireworks`, when the Mac
  has a Fireworks key file, and `chatgpt.com` for `codex`, unless
  `--no-codex`, in that order. `codex` also appends `[features]` with
  `apps = false` and `plugins = false` to `/etc/codex/requirements.toml` (a
  temporary beside it, then a rename, mode 644, nothing written when the
  block is already there); a missing or unreadable file, a `[features]` table of
  another shape (any form of the name, dotted or inline too) or an unterminated
  multi-line string fails before `/etc/hosts` or the file changes, and the
  script tells a header from a line inside the push instructions' multi-line
  string by scanning quotes and comments (`features_state`, which ends a
  multi-line string as TOML does, ignores a CR at a line's end and a leading
  BOM, and takes a quoted name with a `\u`, `\U` or `\x` escape for another
  shape). The Cloudflare image runs none of these scripts. `cog new` checks
  Codex before the clone (`requireUsableCodex`: `GET /codex` after a sync,
  failing for state `none`, `unusable` or no account `inUse`, and for an older
  daemon's 404), unless `--no-codex`, and one memoized sync serves it and the
  Claude pool check. An `unusable` store is fixed by hand in `codex-pool/`,
  since `cog account rm codex` cannot remove an entry that the daemon has not
  loaded, and the message says so.
  `gateway/models.ts` (pure) has no allow or deny list of paths for the Claude
  and Fireworks hosts: the relay lends the host's credential for any path, which
  a guest that held a token of its own could also use, and a list would break
  when a provider adds an endpoint (the Codex host has one, below). It
  refuses a target that is not origin-form printable ASCII, a duplicate Host,
  ambiguous framing, TRACE, a chunked body on a method that the runtime's client
  sends unframed (GET, HEAD, DELETE, OPTIONS, CONNECT), a `Connection` header
  that names an end-to-end header, `x-api-key` and any `Authorization` other
  than `Bearer cog`. A request with no `Authorization` goes straight to
  Anthropic with the client's headers, less the hop-by-hop ones and `Expect`.
  `Bearer cog` is pooled: the gateway replaces that header's value in place
  with a token. For these two hosts it adds no header except `Content-Length: 0`
  on a body-less request that would otherwise go out chunked, and the runtime's
  client adds `Connection: keep-alive`. The target is sent as written and bodies
  are streamed unparsed, except that a pooled (`Bearer cog`) request to the
  Claude host is first read up to the top-level `model` member of its JSON
  body (`readModel` in `gateway/server.ts`, with `ModelScanner` in
  `gateway/models.ts`), and the account is chosen for that model. The read
  copies the guest's chunks into one buffer, scans at most 64 KiB of it
  (Claude Code sends `model` first) and
  waits at most 10 seconds (`modelReadTimeout`, a test seam); what was read
  goes upstream first, in slices of 64 KiB, each of which must drain within the
  60 seconds below, and is let go once sent. A body with a `Content-Encoding`
  other than `identity`, with no `model` string of at most 256 bytes in that
  much, or that names none in time has an unknown model, and so does a request
  whose `anthropic-beta` names the advisor tool (`namesAdvisor`), since it can
  spend the advisor's model too. Of two `model` members the first is taken; a
  provider that takes the other counts the request under another model, whose
  bucket's rejection then holds the account. The revoked check runs again after
  the read. An upload that the upstream stops reading for 60
  seconds fails, since Bun reports neither that stall nor a guest that leaves
  during it. `gateway/pool.ts` reads `claude-pool/` in the secrets
  directory, one file per account, at start and on `/sync`, which `register`,
  `disable` and `cog new`'s pool check request; a missing or empty directory
  means no pool, one bad entry disables the pool, and either way a `Bearer cog`
  request to the Claude host answers 503. `choose` puts first the account whose
  latest provider-given reset among its open weekly windows (buckets `7d` and
  `7d_*`) comes soonest, since a window's clock runs whether or not the account
  is used and what is left in it is lost at the reset. While some account's
  weekly reset is known, one with none that has not answered since the pool
  was built goes before them, so that a request learns it, and one that has
  answered without one (a 403, say) goes after them, or it would take every
  request; with none known the order is the hash order. A tie keeps each VM's
  hash order. It passes over an account that is held or that a reading shows at
  0.98 or more (`spentAt`), so that a VM moves on before the limit rejects its
  requests, which also keeps an account with extra usage from paying for
  overage while another has quota. `modelBuckets` names the buckets that count
  one model family's requests only (`7d_oi`, Fable: model IDs that contain
  `fable` in any case); such a bucket neither orders nor passes over an account
  for a request of another model, and counts for one whose model is unknown,
  as every other bucket counts for every request. `/__cog__/pool`'s `current`
  is the choice for an unknown model. A rejected 429 with at least one reading
  at 0.98 or more, all of them of such buckets, each counting the request's
  model and each stored at 0.98 or more after the reading, holds nothing
  (`steeredAway`): the reading keeps that family's requests away and the
  account takes the others. One whose readings at 0.98 or more are all of
  such buckets that do not count the request's model holds as if it gave no
  reset, since the guest may name a second model that the provider reads
  instead, and a hold to the reset would let one request take the account
  from every VM for days. Any other rejection holds the account until the
  provider's reset, or, when it gives none, for five minutes or the rest of a
  longer hold. A rejected 429 would end Claude Code's turn,
  so when `movesOn` says the VM's next request would go to another account
  that is not held, the guest gets a 503 with `Retry-After: 1` (`poolAnswer`),
  and the audit row keeps 429; otherwise the 429 goes through. When every
  account is held for a limit until the provider's reset, or kept from the
  request's model by such a bucket's reading with the provider's reset
  (`steeredUntil`), `applyPoolReset` gives the 429 the earliest time that an
  account takes that model again, the later of the two for an account that
  both keep away. A 401 holds the
  account for ten minutes; a guest picks the path and headers of the request
  that draws one, so a hold only steers VMs, never refuses one. A 2xx clears it,
  but a held account is chosen only when every account is held, so otherwise
  the hold lasts its ten minutes. The holds, their causes and the readings are
  also in the `pool_accounts` table of the state database, one row per account
  name with a SHA-256 of the token behind a fixed prefix (`fingerprint` in
  `gateway/pool.ts`), never a token. Each entry of the
  row's `buckets` JSON carries `estimated`. The hold's `holdEstimated` (0 or 1)
  is in `pool_hold_estimates`, one row per name with the `held_until` it goes
  with, and not a column of `pool_accounts`: install.sh's rollback can restore a
  build that inserts into that table without naming columns, which a sixth
  column would make fail. A row whose `held_until` has no estimate (one that
  such a build wrote, say) reads as 1, and `restore` counts a reading with no
  `estimated` as true; an estimate other than 0 or 1 or a non-boolean
  `estimated` makes the row unreadable. `Gateway.loadPool` gives each account
  the state of the pool in memory when its name and token are unchanged, or else
  the row with its name and fingerprint, and then replaces the table, estimates
  included, with the new pool's state; an unusable pool leaves the table alone
  and a pool with no account empties it. A failure to read or rewrite the table
  at a load fails the start, and a sync answers 503 after it has refreshed the
  listeners and the Mac's proxy. The pool that the directory
  holds is in use all the same: after a failed read an account that the pool in
  memory lacks starts with no saved state, and the table is left for the next
  load that succeeds. A sync that fails twice reports both failures. A restored
  time that lies more than eight days ahead is dropped, and so is one that has
  passed, but for a weekly reading with `estimated` false, which is rolled
  forward as above; a row that `restore` cannot read (a hold that no safe
  integer holds, say) is ignored with one stderr line. After each pooled
  response `Gateway.savePoolAccount` writes that account's row from the pool in
  use (the last usable one while the pool is unusable), which after a reload may
  not be the pool that the request was sent under. A failed save writes one
  stderr line per change of its message and the response goes on, since the
  caller is a listener that nothing catches a throw from. `heldAt` is not
  saved, since no request outlives the process.
  Each VM has its own upstream keep-alive agent for each scheme in use (both
  model hosts share the https one, since Node keys connections by host and port)
  and none is shared between VMs. An agent closes a socket that has been idle
  for 30 seconds, since one that the network dropped while the Mac slept would
  fail the next request, which cannot be sent again when it has a body.
  `modelHosts` in `gateway/models.ts` is the table of model hosts (host,
  upstream, audit operation, where `Bearer cog` is resolved), and the server
  dispatches on the `Host` header through it. `api.fireworks.ai` follows the
  same request rules as the Claude host. Its `Bearer cog` becomes
  `Bearer KEY`, where `gateway/key-file.ts` reads KEY from
  `Config.fireworksKeyFile` (`~/.config/secrets/FIREWORKS_API_KEY`, which
  `COG_ROOT` does not move), which `cog gateway serve` passes as
  `fireworksKeyFile`. The file is read for each credentialed request, so
  replacing it takes effect at the next request with no restart or sync. It
  must be a regular file (a link to one is followed) of at most 4096 bytes
  holding one word of visible ASCII once carriage returns and surrounding
  whitespace go. Anything
  else answers 503 with a fixed message, and the reason goes to stderr once per
  change, never for a missing file. A request with no credential goes through
  as sent. Rows are `model.fireworks`, reason `fireworks key` or
  `no credential`. Nothing reads Fireworks responses for rate limits, and any
  path on the host goes out with the key.
  `GET /fireworks-key` on the admin socket (`Control.fireworksKey`) answers
  `{state, reason}` from the same `readKeyFile`: `missing` (no file or none
  configured), `usable`, or `unusable` with the reader's fixed reason, and a
  dangling link is `unusable` (`is not a regular file`) though the request path
  treats it as missing. It never returns key bytes, writes nothing to stderr and
  needs no sync. `cog new` asks it through `fireworksWired`, after the VM-exists
  check and before the pool check, because the profile lets only the daemon read
  the path the installer resolved: `missing` leaves Fireworks unwired, `usable`
  wires it, `unusable` fails before the clone, a reason that starts with
  `cannot be read` says to run `./install.sh` again if the file or link moved,
  and a 404 (an older daemon) says to run `./install.sh`. `adminRequest` rejects
  an answer over its size limit rather than parsing a truncated one.
  `cog/commands/account.ts` holds `cog account`, whose `add`, `rm` and `rename`
  take the provider word `claude` or `codex` (any other word is a `CogError`
  that quotes the word only when an account may have that name, so that a token
  typed there is not echoed). For `claude` they change that directory and ask
  the daemon to reload (`rm` takes any plain file name there, so a stray entry
  that disables the pool can be removed). The helpers that both providers use
  (`holdingSignals`, `removeStrayTemporaries`, directory creation) are in
  `cog/commands/account-files.ts`, and `cog/commands/codex-account.ts` holds the
  `codex` side (below). `rename OLD NEW` never opens the token file: under
  `holdingSignals` it `linkSync`s OLD to NEW, which fails with EEXIST rather
  than replace an entry, and unlinks OLD. The loader accepts the two names in
  between as two accounts with one token, and a reload happens only on request,
  so a crash there leaves both; running `rename` again then says that the two
  are one file (same device and inode, read as bigints) and to `rm` OLD, and a
  failed unlink says the same and is not undone. An unlink that finds OLD gone
  is an error too: another command took it, and NEW holds the token. A signal
  that arrives meanwhile ends the command as it does for `add`: after the work,
  with no reload, and over a failed unlink, whose message is then not shown.
  `list` prints `claude NAME` and `status` prefixes each line with `claude`.
  `chatgpt.com` is the third model host (`codexHost`, operation `model.codex`,
  credential `login`), the fifth name on the leaf; `ensureCertificates` reissues
  a leaf that lacks a name under the same CA. `cog new` wires a Lima guest to it
  (above); `cloudflare/` does not map it. Wiring is not what lets a VM in: the
  per-VM listener picks the host by the `Host` header alone and the leaf names
  `chatgpt.com`, so a program in any enabled VM, wired or not, that connects to
  the relay on `127.0.0.1:443` with that `Host` (`curl --resolve` needs no
  `/etc/hosts` edit) is lent the login as soon as an account exists. The general
  request rules of the other model hosts apply, but `Bearer cog` is not the
  placeholder here: it is `codexPlaceholderCredential` (an unsigned JWT whose
  only claim is `exp` 4102444800, so that Codex does not refresh it), and any
  other `Authorization` is 403. `chatgpt-account-id`,
  `x-openai-account-routing-override`, `openai-organization`, `openai-project`
  and `x-openai-fedramp` are refused 403 with or without a credential. A
  placeholder request is lent the login only for six exact method and path pairs
  (`isCodexLent`, compared as written up to the first `?`, no normalising, query
  limited to `[A-Za-z0-9._~=&%+-]`); any other is `ModelNotFound`, which goes
  through the denial path (404, audit row `denied`, never sent), and
  `classifyModel` returns `notLent`. `modelRequestHeaders` puts
  `chatgpt-account-id` right after the replaced `Authorization`. A request with
  an `Upgrade` header is answered 426 with `Content-Length: 0` in `handle()`
  after the `mac` refusal and before audit or revocation checks, with no row and
  no stderr line; the server has no `upgrade` listener, since Bun hands such a
  request to the ordinary handler, which is what the Claude and Fireworks hosts
  still do with it (a test pins that). Refusals on this host are `codexRefusal`
  bodies, `{"error":{"message","type":"cog_gateway"}}` with no `code`, because a
  `code` such as `server_is_overloaded` on a 503 changes the client's error
  class. `relay`'s `replace` hook calls `codex.report` for every response to a
  lent request and, for a 401, answers 503 with `Retry-After: 1` and drops the
  upstream body (the audit row keeps 401 and `completed`). A lend can wait for a
  refresh of up to 45 seconds, so the revoked check runs again after it, and
  `shutdown()` waits for `codex.settled()` inside launchd's 60 seconds.
  `Gateway` takes `codexPool`, which `cog gateway serve` passes from
  `Locations.codexPool`; `codexUpstream`, `codexTokenEndpoint` and
  `codexRevokeEndpoint` are the test seams.
  `gateway/codex.ts` is the store (`CodexStore`) of `SECRETS/codex-pool/`, one
  `NAME.json` per account (`version` 1, `account_id`, `access_token`,
  `refresh_token`, and `unusable` when marked), names as for the Claude pool.
  The directory must be a real directory closed to group and other; a record
  that is open to them, not a regular file, not valid JSON or missing a field,
  or any non-dot entry that is not `NAME.json` or a leftover
  `NAME.json.PID.MS.tmp`, makes the store unusable, with one stderr line per
  change that names the account when its name is one that an account may have,
  and never its content. `load()` runs at the start and at each `/sync`, is
  synchronous and never throws; an account already in memory keeps its tokens
  and state (memory may be ahead of a failed save), a new name is read, a gone
  one is dropped, and a failed load leaves memory as it was and `lend` answering
  unavailable. One account is in use and stays in use, under any name, until it
  is unusable or removed, since a thread's later requests replay a routing token
  and encrypted items that the provider issued to the account of its earlier
  ones; then, and at the start, the first by name that is not unusable is
  taken. `lend()` never rejects: it waits for a refresh
  that is due (the access token's `exp` within ten minutes, read without
  verifying) or in flight, retries an unsaved record first, and lends the
  current tokens when a refresh fails transiently. `report()` is synchronous: a
  401 for the account's current token starts one refresh
  (`unauthorized_recovery`) per token and at most one in ten minutes, and never
  marks the account unusable; further 401s only set `refusedSince`, which a 2xx
  for the current token clears. Refreshes, revokes, removals and renames go
  through one in-process queue; a save is synchronous (a temporary at 600,
  fsync, rename, fsync of the directory) so nothing interleaves with it, and a
  failed one is retried before each lend. A 401, `refresh_token_expired`,
  `refresh_token_reused`, `refresh_token_invalidated` or 400 `invalid_grant`
  marks the account unusable with a fixed reason, in memory and in the record;
  any other failure keeps it in use, records a fixed description, and waits 60
  seconds. The provider's error text is never used, only the status and a known
  code. Readings (`x-codex-*`) are kept in memory per limit name, eight at most.
  Nothing about Codex goes in `pool_accounts`. `remove` revokes the refresh
  token (an unusable account is not revoked), then unlinks the record, and a
  failed revoke still removes it; `rename` links and unlinks, and removes the
  new link again if the unlink fails. While the store is unusable, `remove` and
  `rename` of a name that memory lacks fail with the store's reason instead of
  answering `unknown`, since its record may be on disk unread.
  The admin socket has `GET /codex` (`Control.codex`: state, reason and per
  account the fields of `snapshot()`, no token or account ID),
  `POST /codex/remove/NAME` and `POST /codex/rename/OLD/NEW`. The two POSTs
  answer 200 with a JSON `result` (`removed` with `revoke`, `renamed`,
  `unknown`, `exists`, `invalid`, or `failed` with a message), since
  `adminRequest` keeps the body of no other status. The answer waits behind the
  refreshes that the store queued before it (45 seconds each at most) and a
  removal then revokes (10 seconds at most), so `Control` gives these two calls
  180 seconds and every other admin call 10. Anything else under `/codex` is
  404, which the CLI reports as an older daemon.
  `cog account add codex NAME` (`addCodex`) refuses an existing NAME, runs
  `codex login` with the terminal and exactly `HOME`, `PATH`, `TERM` and
  `CODEX_HOME` in a `SECRETS/.codex-login-XXXXXXXX` directory (mode 700, with a
  `config.toml` that selects the file store), reads its `auth.json` through
  `O_NOFOLLOW` (regular, at most 1 MiB), refuses a login that `loginProblem`
  says the store would not accept and any plan not in `personalPlans`, writes
  the record exclusively by a dot-named temporary and a link under
  `holdingSignals`, removes the login directory in a `finally`, and asks for a
  reload. A SIGKILL leaves the login directory, which holds tokens; the next
  `add` removes such directories once they are an hour old
  (`removeStaleLogins`). `rm` and `rename` take only names that `accountName`
  allows and pass the daemon's answer on; a failed revoke exits 1 after the
  record is gone.
  `list` reads the directory and fails on an entry that is not an account;
  `status` always asks `GET /codex`, so an older daemon fails it for Claude
  users too, after the Claude lines. A bad entry that disables the store cannot
  be removed through the daemon; the file is deleted by hand.
  `GET /pool` on the admin socket
  (`Control.pool`) reports the state and each account's hold, the hold's cause
  (`hold`: `limit` or `refused`, whichever event set the hold's end, so a 401
  during a longer limit hold stays `limit`) and readings, never
  a token, and `list` reads the directory with the loader.
  Bun's HTTP server groups response header lines of one name next to the first
  and respells later ones, so duplicates keep their values and count but not
  their exact order.
  `cloudflare/` holds the Worker (`worker.ts`), the authority Durable Object and
  the outbound interceptor, which applies `gateway/policy.ts`. The container
  gets no GitHub token. `AgentContainer` starts it at 4 vCPU, 12 GiB and 20 GB
  and stops it after an hour without use (the README's "Cloudflare containers"
  says what counts): a Durable Object alarm every five minutes runs
  `cloudflare/guest/in-use.sh` through `exec` (0 in use, 10 idle, since 1 is
  any failure's status; anything else is a failure, logged with up to 1 KiB of
  the script's stderr, which never reads as idle and leaves the six-hour
  backstop), and `Outbound` calls `used()` for a model request
  (`isModelRequest`), at most once a minute per isolate, in `waitUntil` so that
  the request does not wait; a failed report is logged and the next model
  request reports again. `handleOutbound` answers a WebSocket upgrade to
  `chatgpt.com` with 426, as the Mac's gateway does, so that Codex sends its
  turns as requests that count. The alarm also stops a container 20 hours
  after `start()` recorded `started` (one with none, started by an older
  Worker, gets its time at the first alarm), whatever its use, since the guest
  controls every signal of use. `setInactivityTimeout` stays at six hours, its
  maximum, and each alarm sets it again, since the platform counts only
  requests that the object handles.
  `cog/commands/cloud.ts` administers the Worker using the
  HTTPS origin saved by `cog cloud config` and the admin token file written by
  `cloudflare/deploy.sh`. It refuses redirects and does not depend on the
  checkout. `gateway/policy.ts` defines both built-in grant profiles.
  `pushCogBranches` enables pushes in a persisted grant. `cog new` reads public
  repositories anonymously and grants read-only access to a private checkout.
- `gateway/proxy.ts` is the proxy for the Claude Code that runs on the Mac
  itself, which `cog proxy` (`cog/commands/proxy.ts`) administers. The Mac is
  one more registered instance, named `mac` (`macInstance`): `State.register`
  takes that one name without the `lima:` prefix, and every VM command adds the
  prefix (`gatewayName`), so none of them can change it; only `cog logs mac`
  reaches it, to read its rows, since `logs` falls back to the name as typed.
  `cog proxy enable` asks `GET /proxy` first (a 404 is an older daemon, and
  nothing is written), needs a usable pool, writes `SECRETS/proxy-url` (the
  whole value for `HTTPS_PROXY`, `http://cog:KEY@[::1]:17443`, KEY being 32
  random bytes in base64url), registers `mac`, asks `/proxy` again and, unless
  the answer is `listening`, removes the file and disables the instance. It then
  copies the CA certificate to `STATE/ca.pem` (`Locations.proxyCa`): the sandbox
  of the Mac's Claude Code keeps the commands it runs out of
  `~/.config/secrets`, and Bun warns at each connection when it cannot read the
  file that `NODE_EXTRA_CA_CERTS` names. `status` prints `off`, or
  `listening on` with the address and the instance's ID, and fails for
  `unusable` and for a CA copy that differs; dotfiles' `c` reads that first
  word. `disable` removes both files before it tells the daemon, so a daemon
  that cannot be told leaves nothing usable.
  `Gateway.reconcileProxy` runs after every refresh (the start, `/sync`, each
  minute), also one that failed for another instance's listener, and keeps a
  `ConnectProxy` listening while the file is usable and `mac` is active. A fault
  (an unusable file, no registration, EADDRINUSE) never fails the start or a
  sync, which every VM depends on: one stderr line per change of reason, the
  reason in `/proxy`, and another try at the next refresh. The listener is
  replaced only when the key or the socket changes, so a sync for something else
  cuts no tunnel.
  It listens on `::1` alone, and that is what keeps guests out: a guest that
  removes its firewall, in a VM whose template lacks
  `networkOpts.hostLoopback: false` (a clone of an older base, say), reaches
  the Mac's `127.0.0.1` through 192.168.5.2, and nothing forwards to `::1`.
  Never bind `127.0.0.1` or a name. The port is a constant (`proxyPort`) and a
  literal in the profile, pinned together by a test; `COG_PROXY_PORT` moves it
  for the tests, which must not take the port of a gateway installed on the
  same Mac, and the installed daemon can bind no other.
  The request head is parsed by hand: at most 8 KiB within 5 seconds, and at
  most 64 callers that have not yet shown the key (a program without the key can
  fill those places and keep the proxy from answering). Only `CONNECT host:443`
  with exactly one `Proxy-Authorization: Basic` whose decoded value is `cog:KEY`
  (SHA-256 digests under `timingSafeEqual`) is served, and the credential is
  judged first, so a caller without it sees 407 for any request that parses, 400
  for a head that does not, and nothing when a quota or the head timeout drops
  it. `api.anthropic.com` is piped to the `mac` instance's Unix socket, where
  the HTTPS server terminates TLS as it does behind a guest's relay, since Bun's
  `node:https` server cannot be handed an accepted socket. Any other host is
  connected on port 443 and piped, with no inspection and no audit row.
  `handle()` refuses every Host but `api.anthropic.com` for the `mac` instance:
  the request inside a tunnel names its own host, and the others would lend the
  Mac's Fireworks key or a GitHub token to whoever holds the proxy's key. The
  sockets are half-open and `pipe` propagates an end. When one side closes, the
  other is destroyed at once unless `pipe` has ended it, in which case it is
  destroyed once it has finished writing (`finish`); a close by error or reset
  drops what the other still holds. A tunnel that carries nothing for 20 minutes
  is dropped. On shutdown `quiesce()` stops the listener and destroys the
  tunnels to other hosts; a tunnel to the `mac` instance ends when that
  instance's server closes the connection, which Bun does only for an idle one,
  so `proxyGrace` (2 seconds) after the handlers finish the rest are destroyed,
  or a tunnel that connected and sent nothing would hold `stop()` until launchd
  kills the daemon. After the servers close, `close(grace)` waits that long
  again for the tunnels to empty, because a server that answers and closes
  (`Connection: close`) leaves the end of its answer in the pipe.
- Names: the push namespace is `cog/VM-ID/*`; the markers are
  `/etc/cog-throwaway` and `/etc/cog-gateway`; the base is `cog-base`
  (`COG_BASE`); the guest socket is `/tmp/cog-github.sock` and the host
  sockets are in `STATE/sock`; the health path is
  `/__cog__/health`; the dummy credential is `cog`. State is
  `~/.local/state/cog` and secrets are `~/.config/secrets/cog`; `COG_ROOT` moves
  them in tests. `install.sh` installs `~/.local/share/cog/cog` by rename and
  links `~/bin/cog` to it. The generated `dev.msrl.cog.gateway` LaunchAgent
  names that executable, not the checkout. The README describes the unrelated
  Homebrew formula named `cog`.
- The LaunchAgent runs `cog gateway serve` through `/usr/bin/sandbox-exec`
  with `-f ~/.local/share/cog/gateway.sb` and one `-D NAME=VALUE` for each
  parameter, with working directory `/` (the profile allows reading it) and
  `PATH=/usr/bin:/bin:/usr/sbin:/sbin`, so that `openssl` is
  `/usr/bin/openssl`, the only other program the profile lets it run. The
  gateway finishes its requests in flight on SIGTERM, and a model response can
  stream for minutes, so the plist sets `ExitTimeOut` to 60 seconds, after which
  launchd kills it, and `install.sh` checks for the label to go up to 700 times,
  pausing 0.1 second after each check, so it gives up at least ten seconds after
  launchd kills the gateway. `cog gateway serve` handles SIGINT and SIGTERM from
  its first line, since the default action during the issue of the certificates
  would leave their lock behind and block every later start. The handler runs
  once the issue ends, so a signal that arrives while it waits for a lock that
  another run holds (up to 120 seconds) is bounded by `ExitTimeOut`.
  `gateway/gateway.sb` takes exactly the parameters BINARY, STATE, SECRETS and
  FIREWORKS_KEY through `(param "NAME")`, and the plist passes the same set. The
  daemon never touches the Lima directory, which may be on an external volume.
  Seatbelt matches resolved paths, so `install.sh` resolves each value at
  install time (the Fireworks key link's final target, or its default name under
  the resolved directory when missing) and creates the missing state and
  secrets directories with mode 700, since the gateway cannot create parents.
  The profile names what the daemon may touch and nothing else. In SECRETS:
  `ca.pem`, `ca-key.pem`, `github.pem`, `github-key.pem` and `ca.srl`; `.lock`
  and `.issue-XXXXXX` with the files in it (`gateway/cert.ts`); the records
  `BASE64URL.json` with `.json.PID.MS.tmp` and `.json.lock`
  (`gateway/auth.ts`); `claude-pool/` read-only; `codex-pool/` listed, with
  `NAME.json` and `NAME.json.PID.MS.tmp` read and written and `NAME.json`
  linked, each by a regex that matches both names of a link (the profile denies
  `file-link` first and allows it again after, since a rename links the old
  record to the new name). The `.codex-login-*` directories get no rule. The
  record pattern also fits
  `tailscale-oauth.json`, which only the CLI uses, so a deny for it follows the
  allow. The directories STATE, `STATE/sock` and SECRETS themselves are allowed
  to be listed and given a mode (`STATE/sock` also to be made), since the
  daemon `chmod`s them and fsyncs them. In STATE: `state.sqlite` with `-wal`,
  `-shm` and `-journal`, `sock/github-<hex and dashes>.sock` and `admin.sock`.
  `SECRETS/proxy-url` is read-only, and `STATE/ca.pem` is the CLI's alone.
  A new file that the daemon makes in SECRETS or STATE needs a rule in the
  profile and a case in the tests that match the code's names against the
  profile (the tests in `gateway/control.test.ts` whose titles start with
  `the profile`), or it fails in production with EPERM that no Linux CI run
  shows. The CLI is not sandboxed, so a file that only it uses needs no rule,
  and a name that only fits the record pattern needs a deny. Unreadable files
  give EPERM and nothing in the system log (macOS 27 records no sandbox
  denials), so find the rule that a failure needs by removing candidates from a
  copy of the profile and running a scratch daemon under `/usr/bin/sandbox-exec`
  with `COG_ROOT` in a short `/tmp` directory; the Bash tool's own sandbox
  forbids `sandbox-exec`, Unix sockets and process inspection.
  The profile reads links with `(allow file-read-metadata (vnode-type SYMLINK))`
  because the daemon opens `~/.local/state/cog`, `~/.config/secrets/cog` and
  the Fireworks key unresolved, and the kernel reads each link on the way; with
  no such rule a linked HOME, `~/.config`, `~/.local`, the state or secrets
  directory, or the key breaks the daemon. A version 1 profile allows
  some operations under `(deny default)`; the profile denies
  clone, NVRAM, IOKit properties and services, Darwin notification posting
  (and the lookup of `com.apple.system.notification_center`, which is what
  stops `notify_post`), `process-info*` except the daemon's own `pidinfo`, and
  `sysctl-read` of `kern.proc*`, which is what stops `KERN_PROCARGS2` and
  `KERN_PROC_ALL` from showing other processes' arguments, environment and
  list. Still allowed are, among others, `file-test-existence`, `file-lock`,
  `mach-bootstrap`, `mach-task-special-port*`, `necp-client-open`,
  `socket-ioctl`, `system-privilege`, `system-mac-syscall`,
  `process-codesigning`, `process-info-codesignature` (which `process-info*`
  does not cover) and the `syscall-*` operations; the profile cannot name
  a remote host, so port 443 anywhere and any DNS name stay open, and it cannot
  hide the daemon's own database, CA key and tokens from the daemon. The
  listeners are allowed only on `STATE/sock/github-<hex and dashes>.sock`,
  `STATE/admin.sock` and `(local tcp "localhost:17443")` for the proxy, outbound
  connections go to the admin socket, the VM sockets (for the proxy's pipe),
  port 443 and the resolver, and those to the Mac's own addresses are denied
  after the allow of port 443. `localhost` is the only local address that
  Seatbelt names besides `*`, and it also admits a bind of `127.0.0.1` or of
  every address, so the code's `::1` with `ipv6Only` is what keeps guests out.
  Before it unloads the running agent, `install.sh` runs the staged binary's
  `help` under the staged profile from `/`. A change to the profile or to the
  paths it names needs the matching change in `install.sh` and the README.
- `guest/throwaway.sh` requires `--claude-settings FILE`, since cog has no
  `.claude/settings.json`; the tests use `tests/fixtures/claude-settings.json`.
- `lima/dev.yaml` installs Docker Engine from Docker's apt repository and runs
  it only in rootless mode. The isolation depends on that: the filter's rejects
  are in the output chain, which a routed packet never passes, and a rootless
  container's connection is one that an unprivileged process (RootlessKit, with
  the `gvisor-tap-vsock` driver) opens in the VM's namespace. The forward chain
  rejects everything (`policy drop` and a final `reject`), so a rootful runtime
  that an agent installs with `sudo` has no network instead of a way around the
  filter; a change that makes the guest route (a rootful bridge, `ip_forward`)
  needs the output chain's rejects in the forward chain first. The system units
  are masked before the packages are installed, because their postinst starts
  them, and a mask that `systemctl` made is one that `deb-systemd-helper unmask`
  leaves alone. `/etc/systemd/user/docker.service.d/cog.conf` names the network
  driver, since `dockerd-rootless.sh` prefers `slirp4netns` and `pasta` when
  either is installed, and replaces `ExecStart` to add `--dns 192.168.5.2`:
  Docker's embedded resolver, which every network but the default bridge uses,
  otherwise asks systemd-resolved, which answers from `/etc/hosts`, and a name
  that `setup-github-gateway` or `setup-model-gateway` maps to `127.0.0.1` is
  then the container itself. The `ExecStart` there must follow the one that
  `dockerd-rootless-setuptool.sh` writes. The launcher's
  default `--disable-host-loopback` is what keeps a bridge container from the
  relay on `127.0.0.1:443`; `--network host` is the VM's own namespace (the
  launcher's `--detach-netns`), which reaches it. Lima's own boot script
  (`20-rootless-base.sh`, which runs whatever `containerd` says) delegates
  every cgroup controller to the user manager (`user@.service.d/lima.conf`),
  gives the user its subuid and subgid ranges, enables lingering and sets
  `ip_unprivileged_port_start` to 0, so the template sets none of them, and the
  readiness probe checks the two that nothing else would miss, with the driver,
  `--disable-host-loopback` and `--dns` in the running RootlessKit's arguments. The `mode: user` script runs
  on every boot of every clone, so it runs the setup tool only while the unit
  is not enabled. `/etc/environment` is read when an SSH connection opens, and
  Lima's connection to a new VM opens before the script writes it, so
  `DOCKER_HOST` is set from the next boot, which for a clone is its first, and
  the readiness probe relies on the CLI's `rootless` context instead.
  `networkOpts.hostLoopback: false` needs Lima 2.3.0 and does not affect the
  gateway's reverse socket forward.

## Secrets

No secret may reach an argument list, an environment, a log or a message,
except the Mac proxy's key in the environment of the Mac's Claude Code (below).
A credential held as a string is a `Secret` (`gateway/secret.ts`) from where
it is read, prompted for or parsed until its sink (a header, a request body,
a file write, a child's stdin, a hash or comparison), where `reveal()` is
called inline. Conversion to a string gives `[redacted]`, `toJSON` throws, so
a record is saved or sent by building a plain object with `reveal()`, and the
type-checked lint rules refuse a `Secret` in a template literal, a `+` or a
spread. Durable Object storage drops the value and an RPC reply that holds one
fails with `DataCloneError`, so `cloudflare/` reveals before it stores or
replies and wraps again on load or receipt. Placeholders (`cog`, the Codex
placeholder login) and identifiers (account IDs, key IDs, fingerprints) stay
strings. `assert.deepEqual` cannot see a `Secret`'s value and passes for any
two, so a test compares `reveal()`.
The placeholder Codex login (`codexPlaceholderLogin` in `gateway/models.ts`:
the placeholder credential as access token, `cog` as refresh token, no account
ID) goes to `guest/setup-secrets CODEX_AUTH` on stdin, and so do the
placeholder `cog` for Claude and, when the Mac has a Fireworks key file, for
Fireworks; a Lima guest holds no real Claude, Codex or Fireworks token. The
gateway reads the Fireworks key on the Mac for each credentialed request, and
`cog new` never opens the file and learns its state from the gateway.
The CA goes to `setup-github-gateway`'s stdin. `cog new` needs a usable Claude
pool, checked before the clone, unless `--no-claude`. `cog account add
claude` reads a pool token with the no-echo prompt and creates the file
exclusively with mode 600 by a dot-named temporary and a link, so the loader
never sees a partial entry. `writeAccount` runs that write inside
`holdingSignals`, which records SIGHUP, SIGINT and SIGTERM and removes its
handlers in a `finally`; a signal that arrived ends the command with
`Interrupted(129|130|143)` after the write, over any write error and without the
gateway reload. A failure to unlink the temporary after the link (ENOENT is
none) is not a failed write: the entry is complete, so `writeEntry` says that
the token is saved and names the temporary, and the gateway is not asked to
reload. The shared reload helpers keep two failures apart, both exit 1: a failed
`sync()` says the gateway could not reload the change, and a failed `pool()` (or
`codex()`) after a good sync says it was saved and reloaded but the state could
not be read. `add`, `rm` and `rename` call `removeStrayTemporaries`, which
deletes regular files named `.NAME.<12 hex>` over 60 seconds old without reading
them (`rm` skips the name it was given); the loader already skips every dot
name. `rm` and `rename`, like `add`, refuse a pool location that is not a real
directory. `cog new` upgrades the agents before it installs any secret.
Rollback starts after a successful clone and ends before opening the interactive
shell. A setup failure or signal in that interval disables the registration and
deletes the VM. `run()` throws `Interrupted` for a signal even when the child
ended on its own, and `runStatus` puts the child's exit status in
`Interrupted.childStatus`. A clone that ended with status 0 counts as
successful whatever `Interrupted` says, since `limactl clone` fails on a name
that exists, and gets the same rollback. A clone that failed, that the signal
killed or that never started is never rolled back: a VM under the name may be
another process's, and the partial copy that a killed clone leaves has no
`lima.yaml`, which `limactl delete --force` refuses to delete. When a signal
ends `cog new` while `limactl clone` runs, and the directory under `LIMA_HOME`
(default `~/.lima` under the configured `HOME`) holds no `lima.yaml`, `cog`
prints a note naming it and the `rm -rf` of it, quoted for a shell, so that the
user removes it by hand. A directory that cannot be examined gets a note that
says so, not an error that replaces the interruption. `cog` never deletes it,
and until then `cog new` says that the name exists, since `lima.exists` finds
the name in `limactl list -q`, which lists such a directory. A clone that fails
with no signal, or that a signal reaches before `limactl` starts, prints no
note. A `limactl list` failure (a `LIMA_HOME` that is a file or cannot be read)
shows limactl's own message on stderr and throws `CommandFailed` instead of
reading as absent. The staged dotfiles tree, its history and `guest/` are
scanned with gitleaks before anything enters a guest. Every `limactl` call reads
`/dev/null` unless a pipe or file is meant for it, or it is the final shell, so
that none swallows what was typed for the shell; `tests/test_cog.zsh` holds a
line in cog's stdin and checks that only the final shell reads it.
`cog base` never reads cog's stdin, including during staging.
The proxy URL holds a key. cog writes it with `writeSecretFile` and never
prints it, passes it or puts it in an environment. dotfiles' `c` exports it as
`HTTPS_PROXY` to the Mac's Claude Code, whose children outside its sandbox
inherit it: that is the one cog secret in an environment, because a client
takes a proxy credential in no other way. The key keeps other users of the Mac
out and nothing more; the bind to `::1` is what keeps guests out.
`cog new` ends, when Claude, Fireworks or Codex is wired, with `sh -c 'exec zsh
-i -c "$1" 2>/dev/null' sh SCRIPT` through `lima.shellOutput`, with stdin from
`/dev/null`. The one-line script starts with a bare `print`, which ends any
partial line that the startup files left on stdout, and then prints only the
words `ca` (`NODE_EXTRA_CA_CERTS` is not exported, or does not name a readable
file that is the same inode as `/etc/ssl/certs/ca-certificates.crt`), `token`
(`CLAUDE_CODE_OAUTH_TOKEN` is not exported, or is not `cog`; this clause is
left out with `--no-claude`) and `done`; no value leaves the guest. With only
Codex wired the script holds `ca` alone, which Codex's client does not read (it
reads `CODEX_CA_CERTIFICATE`, then `SSL_CERT_FILE`), and the Codex-only cases in
`cog/lifecycle.test.ts` and `tests/test_cog.zsh` pin that the check still runs.
A missing `done` or a failing `limactl` is a `CogError`, which the rollback
handles by disabling and deleting the VM. Only a missing `done` blames the
dotfiles; a failing `limactl` (the connection to the VM dropped, say) says so
with its status, since it shows nothing about them. The `2>/dev/null` belongs on
the `exec`, since zsh's startup noise comes before the script runs.

No login that the gateway holds goes into a guest, and `cog new` never reads
the Mac's `~/.codex/auth.json`. The gateway holds the tokens in
`SECRETS/codex-pool/`; `cog account add codex` never passes them in an argument
or an environment (the login's environment is exactly four variables, and
`CODEX_HOME` is a throwaway directory, never `~/.codex`) and never prints them,
and the store never puts a token, an account ID or the provider's error text in
a log, audit row, admin answer or message.

Tailscale enrollment uses a dedicated Mac OAuth client with `auth_keys` write
access for `tag:cog` join keys and at least `devices:core:read` to verify SSH.
Automatic cleanup requires `devices:core` write access, which permits deleting
devices with other tags (see the README's "Connect from your phone"). Only a
one-use auth key enters a clone, on stdin. The base masks tailscaled. The
gateway database records the auth key ID and stable node ID by instance UUID
so cleanup works after a VM stops or is deleted. The SSH rule lives in
`shields/tailscale-config`.

## Contract with dotfiles

dotfiles reads the two markers and the shape of the settings that cog writes,
and cog reads dotfiles' `provision.sh`, `.claude/settings.json`,
`tools/configure_codex.py` and `~/.codex/rules/no-push.rules`. The README's "The
contract with dotfiles" lists them, and dotfiles' README states the same.
Model access in a Lima guest also relies on dotfiles' `.zshenv` (the CA bundle
variables where the gateway marker exists), `.zshrc` (the export of
`CLAUDE_CODE_OAUTH_TOKEN` from its secrets file) and `cg` (the bearer token
from `FIREWORKS_API_KEY`), so a change to where cog writes the placeholder
needs the same change there. `cog new`'s shell check reads two of them: the
`.zshenv` must export `NODE_EXTRA_CA_CERTS` as
`/etc/ssl/certs/ca-certificates.crt` and the `.zshrc` must export
`CLAUDE_CODE_OAUTH_TOKEN` as the placeholder `cog`, so a change to either
needs the same change in `cog/commands/new.ts`. For Codex, cog appends
`[features]` with `apps = false` and `plugins = false` to
`/etc/codex/requirements.toml`, which Codex reads above the
`~/.codex/config.toml` that dotfiles writes, so dotfiles cannot turn those two
features on in a gateway guest, and `setup-model-gateway codex` refuses a
requirements file that already has another `[features]` table.
Renaming a marker, changing what a marker holds (`cog-gateway` is a VM
UUID or `cloudflare`), or changing what `throwaway.sh` and
`configure-github-access.sh` require of the settings file (a non-empty
`permissions.deny`, a `PreToolUse` hook
containing `git_guard.py`, the five `git push` deny rules, at least one of which
must be present) needs the same change in dotfiles. Which dotfiles files read
the markers is up to dotfiles: cog keeps no list of them and checks none. The
`cog/UUID/*` branch names come from dotfiles' `wt`.
On the Mac, dotfiles' `c` reads `SECRETS/proxy-url`, `STATE/ca.pem` and the
first word of `cog proxy status` (`listening`), and exports the placeholder
`cog`; a change to any of the four needs the same change there. Dotfiles' status
line reads `GET /__cog__/pool` (the JSON shape in the README). It takes a
session as pooled on the Mac when the proxy variable has the shape that `cog
proxy enable` writes (`http://cog:KEY@[::1]:PORT`), and then trusts
`STATE/ca.pem`, and on Linux when `/etc/cog-gateway` exists and the token file
holds the placeholder. A change to the path, the shape of the answer or of the
URL, the CA copy's place or the marker needs the same change there.

## Tests

- `make test-zsh` compiles a native executable for `tests/test_cog.zsh` with
  both Bun autoload flags disabled. It embeds a test-only stager wrapper to
  inject failures without exposing that control in the shipping binary. The
  suite runs `cog gateway serve` in a per-case `COG_ROOT` under `/tmp` because
  the gateway refuses socket paths over 100 bytes. It issues a common test CA,
  seeds fake authorizations and reads gateway state via `tests/gateway_state.ts`.
  The stubs record argv, environment and stdin in isolated fixture environments.
  Tests cover umasks 000, 022 and 077, signals at the cleanup stages of `new`
  and `base`, and the daemon's disabling of a registration outside `STATE/sock`
  with `cog rm` still deleting that VM. The
  limactl stub answers the guest shell check with `LIMA_STUB_GUEST_CHECK`;
  the cases cover its success, each missing export, empty output and a failing
  call, with rollback and no secret in any output. In each Fireworks case the
  daemon, not a stub, looks for the key file under that case's `HOME` and
  answers `cog new`'s question about its state.
  In each case the daemon has a fake record in `secrets/codex-pool/` as
  `CODEX_SEED` says (`usable`, the default, `unusable`, `spent` or `none`), and
  the fake tokens join the leak checks; the `CODEX_AUTH` stdin must equal
  `tests/gateway_state.ts codex-login` apart from the time, which must be the
  clock's. Each case's `HOME` also holds a `~/.codex/auth.json` with the same
  fake tokens, which `cog new` must neither read nor send.
  The suite drops each `PATH` directory that holds a `herdr-core`, so that no
  case reaches the Mac's Herdr, and only its Herdr cases put the
  `$TMPBASE/herdr` stub first. The `~/.local/bin` that cog looks in next is
  under each case's own `HOME`, where two cases link the stub.
  `tests/test_setup_secrets.zsh` runs in temporary guest homes, and checks that
  a `CODEX_AUTH` value that is not a JSON object is refused without being
  echoed.
- `tests/test_lima_dev_yaml.py` reads `lima/dev.yaml` through
  `limactl template yq`, which expands `{{.UID}}` and `{{.User}}` to the
  caller's and puts the Debian image template's own `system` script first, so
  the tests pick a script by what it contains and read the template variables
  from the file's text. To see the template work, start a VM from it under a
  scratch `LIMA_HOME` with a short path
  (`limactl start --tty=false --name=NAME lima/dev.yaml`), which the Bash
  tool's sandbox forbids; the checks are in the README's "Checks to run once
  with real credentials", and a clone of it after
  `sudo truncate -s 0 /etc/machine-id` and `limactl stop` is what `cog new`
  starts from.
- `tests/test_setup_model_gateway.py` runs the guest script with `/etc/` in its
  text rewritten to a temporary directory and an `id` shim for root. Its
  `features_state` cases take Python's `tomllib` as the oracle for whether a
  top-level `features` exists.
- `tests/test_install.py` gives the installer a temporary home and substitutes
  launchctl, Bun, plutil and sandbox-exec. The sandbox-exec stub checks the
  working directory, the profile's content and the parameters, and the
  launchctl stub's `bootstrap` checks that the profile and executable that the
  plist names are in place. The tests cover the plist, the profile's
  installation and its parameter set, link resolution (the Fireworks key, the
  parents of the share, state and secrets directories, and HOME), refusal of
  control characters and link loops, directory modes, a slow unload, a failing
  validation and uninstall. Its rollback cases make one build unhealthy (the
  `health` stub fails when `unhealthy-BUILD` exists, BUILD being the label the
  `bun build` stub read from a `build` file), make `bootstrap` or `bootout`
  fail once or signal the installer during `bootout`, and check the restored
  files byte for byte, a first install, an unhealthy
  predecessor, a leftover `.previous` and an install killed with SIGKILL,
  which `--uninstall` must clean up; no test sends SIGQUIT, which ends the
  Mac's bash 3.2 but which CI's bash 5 ignores. The stub scripts run
  under `/bin/bash` 3.2 on a Mac, where `set -e` ignores a failing `[[ ]]`, so
  each guard ends in `|| exit 1`.
  The `health` stub also answers with no agent loaded while a `stray` file
  exists, as a gateway that launchd did not start does, and a first install and
  a reinstall must then stop at the first probe, before `bootstrap`, with
  nothing replaced.
  It also reads the profile's text, since CI cannot run it: it starts from
  `(deny default)` and `system.sb`, a list pins every allow, no rule grants all
  of STATE or SECRETS, the deny for `tailscale-oauth.json` follows the
  authorization-record allow, `claude-pool` is read-only, `codex-pool` is
  granted by three rules by name and never a subpath, `file-link` is allowed
  only for its records and after the general deny, and the process, NVRAM,
  IOKit, notification and local-address denies are present and ordered.
- `gateway/codex.test.ts` runs the store with a controlled clock, a stub token
  endpoint and a temporary directory, and makes `unlinkSync` fail through
  `mock.module` on `node:fs` to reach the failures of a rename.
  `gateway/models.test.ts` has the Codex rules as tables, and the Codex section
  of `gateway/server.test.ts` runs the gateway against stub upstreams, its
  `startCodex` helper always pointing the revoke endpoint at a local stub so
  that no test can reach `auth.openai.com`, and able to hold the token
  endpoint's answer for the tests of the revoked check after a lend and of
  `stop()` waiting for a refresh. The test of the profile against the store's
  real file names, in `gateway/control.test.ts`, records the paths that the
  store passes to `openSync`, `renameSync`, `linkSync` and `unlinkSync`, through
  `mock.module` on `node:fs`, since a watcher misses a name that exists for a
  moment. `cog/account.test.ts` runs `add codex` with a stub `codex`, a Bun
  script on `PATH` that records the environment it received.
- `cog/logs.test.ts` drives `cog logs --follow` through the `pause` and `emit`
  options of `logs()`. A row printed before it finished (no `duration_ms`) is
  printed again once it has, found each tick by one `json_each` statement
  (`State.logsById`) even when newer rows pushed it out of the 100-row window;
  one that never finishes costs its id in memory and a place in that statement.
- `gateway/*.test.ts` and `cloudflare/*.test.ts` cover the policy, token
  refresh, live grants, audit and the HTTPS Unix socket. `cog/*.test.ts` cover
  the CLI and foundation modules, including a real `gateway serve` that disables
  older registrations, clears stale sockets and removes its own, one that is
  signalled while it issues the certificates, one that starts the Mac's proxy
  from its URL file on the port that `COG_PROXY_PORT` names, and
  `cog/account.test.ts` signals `cog account add` and `rename` through a hook in
  the write; the no-echo prompt runs under a pseudo-terminal and needs `stty`.
- `gateway/cert.test.ts` checks strict verification and the identifiers on
  both OpenSSL 3 and LibreSSL; a real TLS handshake from Python is not tested.
  `gateway/server.test.ts` counts connections per keep-alive agent, one host
  for each, since Bun's `https.Agent` keys sockets by servername.
- `gateway/proxy.test.ts` covers the parser, the credential check and a
  `ConnectProxy` against TCP and Unix-socket stubs; the proxy section at the end
  of `gateway/server.test.ts` covers the gateway with it (the `mac` instance,
  `/proxy`, reconciling at a sync and by the minute timer, shutdown with tunnels
  open), and `cog/proxy.test.ts` runs the real CLI against an in-process
  gateway. Each takes a free port on `::1` and never 17443. `onFailure`, for a
  listener that fails after it began to listen, has no test.
- No automated test runs the real profile, which needs macOS. For the proxy
  rules, run a scratch daemon as described above without `COG_PROXY_PORT`
  (the profile's port is literal), `cog proxy enable` against it, and check a
  request to `https://api.anthropic.com/__cog__/health` and one to another
  host through it.
- No automated test covers a live launchd install, real GitHub authorization,
  network isolation and the relay in a VM, live Tailscale enrollment, a
  Herdr phone connection or a real `herdr-core machine add`, agent behavior
  under the installed
  managed settings, a Wrangler deploy (the R2 bucket creation in `deploy.sh`
  included) or a build of the agent image. Nor does one run
  `guest/list-sessions.sh`: the session fixtures fake its output, so a change to
  it needs a run in a real guest or against GNU `find` and `jq`.
