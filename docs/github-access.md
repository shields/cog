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

# GitHub access

The gateway is a daemon on the Mac, `cog gateway serve`. It holds the GitHub App
access and refresh tokens under `~/.config/secrets/cog/` and its state and admin
socket under `~/.local/state/cog/`. A Lima guest receives only a public CA
certificate and an immutable VM ID, never a GitHub token. The gateway's own
certificate is valid for a year and is replaced once half of that is left;
guests trust the CA, so they do not notice. A VM made before the CA carried the
key identifiers that Python 3.13 and later require trusts the old CA and fails
to verify the gateway: run `cog rm NAME` and make it again with `cog new`. A CA
that openssl cannot read is an error that names the files to remove, never a
reason to replace it.

If anything accepts connections on the admin socket, whatever it answers,
`cog gateway serve` exits with `a gateway is already running` and changes
nothing, so a second run by hand cannot cut the LaunchAgent's daemon off from
its sockets. A missing socket file, one that nothing listens on, or a gateway
that has stopped accepting for long enough to fill its queue of waiting
connections lets it start. Any other error from the connection is reported and
also stops it, among them ENOTSOCK from a leftover file that is not a socket,
which stays until you remove it.

A guest's HTTPS requests for `github.com` and `api.github.com` go to a relay on
`127.0.0.1:443` in the guest, which sends them through the per-VM Unix socket
`/tmp/cog-github.sock` (a reverse forward) to the Mac, where the gateway listens
on `~/.local/state/cog/sock/github-UUID.sock`. The gateway chooses the
repository's token after checking the current grant and request. It refreshes
tokens on demand; a refresh failure denies the request. The guest's git
credential helper (`/usr/local/lib/cog/github-gateway-credential`) and
`GH_TOKEN` use a fixed dummy value, `cog`, that the gateway discards.

`cog new NAME --repo OWNER/REPO` starts the VM with read-only GitHub access. For
a public repository, including `shields/cog` and `shields/dotfiles`, it uses
anonymous reads and creates no grant. For a private repository, it authorizes on
the Mac if necessary and grants the VM read-only access. It clones the
repository over HTTPS into `~/src/github.com/OWNER/REPO` and opens a shell
there. For `shields/dotfiles`, it reuses the base checkout, including local
changes. By default, `cog new` infers the repository from the current checkout's
GitHub `origin`. Use `--no-repo` to skip repository selection.

To enable pushes to `cog/VM-ID/*` and [pull requests](#pull-requests) from those
branches, run `cog grant NAME OWNER/REPO` on the Mac. The default profile is
`cog`. Use `--profile read` for a read-only grant. Omit `OWNER/REPO` to use the
current checkout's GitHub origin.
`COG_GITHUB_CLIENT_ID`, `COG_GITHUB_WEB_URL` and `COG_GITHUB_API_URL` configure
GitHub App authorization. Cog also uses the API URL to check anonymous access
and the web URL to recognize an origin and build the clone URL. The gateway
always sends a VM's requests to `github.com` and `api.github.com`, so a token
issued by another server would be sent to GitHub. The Cloudflare commands ignore
all three variables. `cog cloud authorize` uses the built-in client ID, and the
Worker uses `GITHUB_CLIENT_ID` from `cloudflare/wrangler.jsonc`.

Public repositories, including those under `github.com/shields`, are readable
without a grant, even in a VM created with `--no-repo`. Git clone/fetch and
repository REST GET/HEAD requests use anonymous access when the repository has
no grant. Repository web pages and downloads always use anonymous access. The
gateway strips guest credentials and cookies, and GitHub denies anonymous reads
of private repositories. Anonymous API reads use GitHub's unauthenticated rate
limits.

Granted repositories use their token for Git and REST reads. The `cog` profile
also permits pushes to the VM's namespace `cog/VM-ID/*`, including force pushes,
and the opening of a pull request from a branch there (see
[Pull requests](#pull-requests)). The gateway checks every ref update before
forwarding a push; deletions and push options are denied. GraphQL queries still
require exactly one granted repository because GitHub requires authentication.
The `/user` identity read uses a granted repository token. Every other GitHub
API write, cross-repository GraphQL queries, search queries and other unlisted
operations are denied. `gh pr list` with search filters may therefore fail;
basic repository and PR reads work through the supported routes. GitHub's REST
pagination links name the repository by numeric ID; the gateway rewrites them to
`/repos/OWNER/REPO`, so each page is checked like the first. Other requests by
repository ID are denied, including GitHub's redirect from a renamed or
transferred repository's old name, so use its current name. There is no approval
queue.

Lima and Cloudflare share two built-in profiles. `read` grants reads, and `cog`
also grants pushes to `cog/VM-ID/*` and pull requests from those branches.
Grants store these capabilities in the policy, where `pushCogBranches: true`
allows both the pushes and the pull requests, whenever the grant was made. If
you set `COG_PROFILES` for Lima, unset it before running `cog grant` and choose
the intended profile on the command line.

Use these commands on the Mac to change a running VM immediately:

```
cog show NAME
cog grant NAME OWNER/REPO [OWNER/REPO ...] --profile read|cog
cog revoke NAME OWNER/REPO
cog edit NAME
cog logs NAME|VM-ID [--follow|--all]
cog authorize OWNER/REPO
```

`edit` opens the full YAML policy in `$VISUAL`, `$EDITOR` or `vi`; it rejects a
stale revision. Adding a repository runs the GitHub authorization on the Mac
before applying the edit. When `cog grant` needs GitHub authorization, it copies
the user code to the Mac clipboard and opens the verification URL in your
browser. Paste the code there to authorize the repository. The same profile
applies to every repository in the command. The gateway saves them together
after authorization succeeds for all of them. The gateway reads grants for every
request, so changes take effect without a VM restart. `cog rm` disables access
before deleting the VM. A new VM with the same display name receives a new ID
and no old grants. `cog logs VM-ID` can inspect a deleted VM's retained history.
The gateway also has `cog gateway health`.

The GitHub App uses device flow with expiring user tokens and no private key.
For your own app, grant repository Contents and Pull requests read/write, and
Actions, Checks and Commit statuses read. With Pull requests read only,
everything but the opening of a pull request works. After a change to an app's
permissions, the owner of each installation approves it at GitHub before it
takes effect. The gateway allows no other pull request write, whatever the
app's permissions. The default public client ID is
`Iv23lim5x4MdkNNgv28z`; set `COG_GITHUB_CLIENT_ID` for your own app. The Mac's
`gh` login reads the repository ID; the device flow requests that
`repository_id` to scope the app token, and the gateway verifies that token can
read the intended repository. The token reaches only repositories where the app
is installed, so a repository whose owner has not installed it, or whose
installation leaves it out, cannot be granted, and neither can a security
advisory's temporary private fork, which GitHub closes to every app; GitHub
answers `repository_not_found` after the code is entered, and cog names the
causes to check. The device code and URL are printed on the Mac for you to
complete. To replace an expired or revoked authorization, run
`cog authorize OWNER/REPO` on the Mac; policy grants remain in place. Revoking
the app authorization at GitHub invalidates all its tokens. The gateway keeps
the rotating refresh tokens on the Mac and never sends them to a VM.

Every request decision is logged with VM ID, repository, operation, permitted
refs, policy revision, result, upstream status and duration, and with the
request's method and path. The path is the request target as the guest wrote it,
cut at the first `?` or `#` and at 1024 characters, with `?` in place of any
character outside visible ASCII; a row that an earlier build wrote has `null`
for both. The path alone can mislead: its `..` segments are not resolved, the
cut can drop the part that names the endpoint, and a request refused for its
query shows the path of one that is allowed. The repository and operation are
the gateway's own reading of the request. Headers, bodies and query strings are
not logged. Policy changes are separately audited with the actor and old/new
revision. Request logs are kept for 30 days and policy events for one year;
requests fail closed if the audit database cannot be written. A request that the
HTTP server refuses for its request line or headers, such as a malformed one,
has no row. The instance server answers two others with no row:
`GET /__cog__/pool` (see [The contract with dotfiles](dotfiles-contract.md)),
which a status line asks for every half minute, and an `Upgrade` request to
`chatgpt.com`, which gets a 426.

`cog logs NAME --follow` streams recent entries, and `--all` prints the
retained history. With `--follow`, a request still in flight is printed with
outcome `unknown` and printed again, with its outcome, upstream status and
duration, when it finishes.

When the gateway answers a request with a refusal or a failure before it has
received the whole body, it closes that connection after the answer, so a client
that keeps connections alive opens a new one for its next request. A request
with no body, or whose body the gateway read to the end, keeps its connection. A
request pipelined behind a refused one is not answered; the client sends it
again.

## Pull requests

With the `cog` profile, a VM may open a pull request from one of its own
branches. The gateway accepts `POST /repos/OWNER/REPO/pulls` on
`api.github.com` with a JSON object of `title`, `head`, `base` and, if wanted,
`body` and `draft`. `head` must be a branch in `cog/VM-ID/`, and `base` a
branch outside `cog/`, so that no VM can push to it. Any other member, such as
`head_repo`, `issue` or `maintainer_can_modify`, is refused. The gateway sends
GitHub a body that it builds from those five members, never the guest's bytes.
The audit row of a request whose body passes these checks has the operation
`pull.create` and the head among its refs. The row of one refused for its body
has the operation `unknown`, no repository and no refs; its reason says why.

`gh pr create` sends a GraphQL mutation, which the gateway refuses, and the
agent policies refuse `gh api` writes, so the instructions that both backends
install give the agents a `curl` command. The instructions are part of the
base and of the Cloudflare image, so a VM has those of the base or image that
it was made from. After an upgrade of cog, run `cog base` again, and deploy
without `--worker-only`, which reuses the image.

The gateway refuses every request to change, comment on, close or merge a pull
request, or to turn on auto-merge. A VM can still cause one to be closed: GitHub
closes a pull request when a force push leaves its branch with no commits that
the base lacks.

A pull request adds this to what a pushed branch already allows:

- GitHub records you as its author, because the token is yours. The title and
  the body are the agent's text under your name, and GitHub notifies the
  repository's watchers and the people the body mentions. You can close it but
  not delete it. GitHub does not let an author approve their own pull request,
  so a repository that requires an approval needs another reviewer for it.
- The workflows that a pull request triggers run for it as for any pull
  request from a branch of the repository and not from a fork: with the
  repository's secrets, and with a `GITHUB_TOKEN` that can write if the
  repository's settings or the workflow let it, so that what runs there can do
  what the gateway refuses, such as merging. Those that `pull_request` triggers
  run the agent's code, and a workflow that puts the title, the body or the
  head's name in a script runs the agent's text. A workflow or bot that trusts
  pull requests by you, or from a branch of the repository, trusts this one too.
  Look at all of these before granting the `cog` profile.
- If you turn on auto-merge for it, what the VM pushes to the head afterwards
  merges once the required checks pass, with no second look: GitHub keeps
  auto-merge on for a push made with write access, and the VM's pushes carry
  yours. Run `cog rm` (`cog cloud rm` on Cloudflare) before you read the
  commits, or merge the commit that you read with
  `gh pr merge --match-head-commit SHA`. `cog revoke` is not enough, since a
  push that is already uploading still finishes. If the base has a merge queue,
  run that `gh` command only after the required checks pass, since before that
  it turns on auto-merge.
- A VM can open any number of them, up to GitHub's rate limits on your
  account.
