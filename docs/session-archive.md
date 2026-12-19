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

# Session archive

`cog sessions` keeps the Claude Code and Codex transcripts of your Lima VMs, so
that you can analyse productivity and allocate token spend to repositories (one
project per session). Each transcript is encrypted on the Mac with age (X25519)
and stored in the private Cloudflare R2 bucket `cog-sessions`, which only cog's
Worker reaches, with the admin token that `cog cloud` already uses. Cloudflare
sees the contents only as ciphertext; the object keys, sizes and upload times
are in the clear, and a key holds the guest path, in which Claude Code encodes
the working directory, so it names the repository. The archive needs the Worker
deployed by `cloudflare/deploy.sh`, which creates the bucket if it is missing,
and `cog cloud config`.

Transcripts hold whatever the agent read or ran, secrets included. They are not
scanned. Cloudflare containers are not covered yet; the key format reserves
`cloudflare/` for them.

Create the key once with `cog sessions key new`. It stores the age identity in
your login keychain (service `dev.msrl.cog.sessions`, account `age-identity`),
writes the public recipient to `~/.config/cog/sessions-recipient` and prints the
recipient. Then save the identity in your password manager, since without it the
archive cannot be read:

```sh
security find-generic-password -s dev.msrl.cog.sessions -a age-identity -w | pbcopy
```

The archive is on exactly when the recipient file exists. To restore the key on
another Mac, or after losing the keychain, run `cog sessions key import` and
paste the identity at the no-echo prompt; it stores it in the keychain and
writes the recipient file. It refuses to replace a different key unless given
`--replace`. `cog sessions key show` prints the recipient.

- `cog sessions pull [NAME...] [--if-configured]` saves the running VMs that the
  gateway knows, or the named ones. For each file in a VM's `~/.claude/projects`
  and `~/.codex/sessions` whose size changed, it uploads the content up to the
  last newline, since a transcript may end in a line that is still being
  written. A grown transcript replaces its object; one that shrank keeps it and
  goes to `lima/INSTANCE-UUID/versions/TIME/PATH.age` instead, so that nothing
  archived is lost. Stopped VMs are skipped and never started. It exits 1 if any
  VM failed, after trying the others. `--if-configured` exits 0 and does nothing
  when there is no key. A VM gets 10 minutes of reads and uploads in a pull, so
  a large backlog is saved over several pulls: the pull fails for that VM with
  the count of transcripts left, and the next one goes on.
- `cog sessions status` shows the recipient, the last attempt and success and
  each VM's last result.
- `cog sessions fetch DIR` downloads the objects whose etag changed, decrypts
  them with the keychain identity and writes the transcripts under `DIR`, in
  directories of mode 700 and files of mode 600. A missing `DIR` is made with
  mode 700, and an existing one must already be closed to other users
  (`chmod 700 DIR`) and is never changed. An object that cannot be placed,
  because an agent named one transcript as the directory of another or gave it a
  name that is too long to write, is left out: the rest is fetched, and then it
  fails with the count and the first key.

The installer's LaunchAgent `dev.msrl.cog.sessions` runs `pull --if-configured`
every 15 minutes. `cog ls` prints a line on standard error when no pull has
succeeded for 45 minutes, and fails after the list when the archive's status
file is damaged. `cog rm NAME` first pulls that VM and refuses to delete it if
the pull fails or the VM is stopped; `cog rm --discard-sessions NAME` deletes
without saving. A transcript over 100 MiB cannot be stored: the pull saves the
rest of the VM and then fails for it, until that file is gone, so `cog rm` of
the VM needs `--discard-sessions`. A transcript whose path holds a character
other than letters, digits and `._@+=,-` is handled the same way.

Objects are `lima/INSTANCE-UUID/PATH.age`, where PATH is relative to the VM's
home, and `lima/INSTANCE-UUID/sessions.json.age`, a manifest that maps each
session id to `{agent, cwd, repository, source}`. `repository` is
`host/owner/repo`, with the host in lower case and the owner and repository
spelled as the remote spells them, from the clone's `origin` (userinfo dropped,
so a token in the URL is never stored) or, failing that, from a working
directory under `.../src/github.com/OWNER/REPO` (`source` is `origin` or
`path`). To analyse, run `cog sessions fetch DIR` and point a tool such as
ccusage at the transcripts, joining on the manifest. A compressed Codex rollout
(`.jsonl.zst`) is saved whole; in a guest without `zstd` its session has no
working directory or repository.

Replacing the key (`key import --replace` with another identity, or `key new`
after removing both the recipient file and the keychain item) makes the next
pull send every transcript and the manifest of the running VMs again under the
new key. The objects of VMs that no longer exist stay readable only with their
old key, and cog cannot delete them: `fetch` stops at the first object that it
cannot decrypt and names it, so remove those objects in the Cloudflare
dashboard.
