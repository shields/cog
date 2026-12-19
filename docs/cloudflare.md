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

# Cloudflare containers

`cloudflare/deploy.sh [--worker-only] [--dotfiles DIR]` stages this checkout,
scans it for secrets, builds the agent image from a dotfiles checkout chosen the
way `cog base` chooses it, deploys the Worker `cog-agent`, and installs a
randomly generated admin secret kept in
`~/.config/secrets/cog/cloudflare-admin-token`. It adds this Mac's
`~/.ssh/id_ed25519.pub` to the staged Wrangler configuration for SSH access,
and needs `git`, `tar`, `bun`, `jq`, `openssl` and `gitleaks` 8.19 or newer.
Unless it is given `--worker-only`, Wrangler also builds the image, so Docker
must be installed and running. With `--worker-only` the existing image is reused
without building it or rolling out containers, and `--dotfiles` is an error.
The Worker binds the R2 bucket of the [session archive](session-archive.md), so
every deploy needs R2 enabled on the account; `deploy.sh` creates the bucket
`cog-sessions` when it is missing.

Deploy with `deploy.sh`, not `wrangler deploy`: `cloudflare/wrangler.jsonc`
cannot build the image by itself, and `deploy.sh` points it at the build context
that `cloudflare/context.sh` assembles.

The Worker URL appears in Wrangler's deployment output. Save it once with
`cog cloud config https://NAME.SUBDOMAIN.workers.dev`, which writes
`~/.config/cog/cloudflare-url`. `cog cloud` can run outside the checkout. It
accepts only a bare HTTPS origin and sends the admin token from its file in the
Authorization header, without following redirects.

```sh
cog cloud authorize OWNER/REPO
cog cloud new NAME
cog cloud grant VM-ID OWNER/REPO [--profile read|cog]
cog cloud start VM-ID
cog cloud show VM-ID
cog cloud logs VM-ID
cog cloud events VM-ID
cog cloud revoke VM-ID OWNER/REPO
cog cloud rm VM-ID
cog cloud list
```

`authorize` starts a separate GitHub App device flow for the cloud authority; it
does not save that authorization on the Mac. A grant uses the built-in `read`
and `cog` profiles and defaults to `cog`. A revision check prevents overwriting
another policy edit. Grants and revocations take effect for the next GitHub
request without restarting the VM. `list` shows registered VM IDs, and `rm`
disables the VM and stops its container.

To find a running container and connect, run Wrangler from the checkout after
`make setup`:

```sh
bunx wrangler containers list --json --config cloudflare/wrangler.jsonc
bunx wrangler containers instances APPLICATION-ID --json --config cloudflare/wrangler.jsonc
bunx wrangler containers ssh CONTAINER-ID --config cloudflare/wrangler.jsonc
```

After connecting, clone a granted repository with Git and log in to the agents
in the disposable VM as needed.

## What the container holds

The VM receives only a dummy GitHub credential. Its outbound HTTP and HTTPS
requests pass through the Worker, which checks GitHub operations against the
current VM grants and supplies the repository's short-lived token. A GitHub
request goes to exactly the URL that was checked. A request whose URL does not
parse is denied and logged. The refresh token stays in Durable Object storage.

GitHub access logs record the VM, repository, operation, refs, decision, policy
revision, upstream status, and duration without credentials; policy events
record before and after grants. Access logs are retained for 30 days and policy
events for 365 days.

The Worker refuses a WebSocket upgrade to `chatgpt.com` with 426, as the Mac's
gateway does, so that Codex sends each turn as an HTTP request.

## When a container stops

The container's filesystem is disposable: a stop is immediate, with no graceful
shutdown, and the filesystem goes with it. An instance has 4 vCPU, 12 GiB of
memory and 20 GB of disk.

The Worker stops a container after an hour of no use. It counts as use when
someone typed in any terminal in the last ten minutes, when the five-minute load
average is at least 0.5, or when an agent in the container made a model call
(`POST https://api.anthropic.com/v1/messages` or
`POST https://chatgpt.com/backend-api/codex/responses`). Other traffic does not
count, since an idle agent still sends telemetry. If the check itself fails, it
shows neither use nor idleness, and that container gets six hours instead.

Whatever the use, a container is stopped 20 hours after it started, since
anything running in it can look like use. `cog cloud start` starts it again.
`cog cloud start` of a running VM counts as use but does not restart the 20
hours.
