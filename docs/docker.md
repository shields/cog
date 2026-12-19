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

# Docker in a VM

A Lima VM has Docker Engine with the Compose and buildx plugins, running in
rootless mode as the VM's user. `/etc/environment` sets `DOCKER_HOST` to the
user's socket, `/run/user/UID/docker.sock`, for clients that do not read the
`rootless` context that the CLI uses; nothing listens on
`/var/run/docker.sock`. The daemon starts at boot and keeps running with no
session open. The Cloudflare container has no Docker.

Rootless mode is what keeps the egress filter described in
[What is isolated](isolation.md) in force for containers. A container's
connection leaves the VM as a connection of an unprivileged process, through the
same output chain as every other process: a container reaches the internet and
Lima's DNS, and not the Mac or the private ranges.

- A container on a bridge network, the default one or one that Compose makes,
  and a `RUN` step of a build have their own loopback and `/etc/hosts`. They
  do not see the relay on `127.0.0.1:443`, the mappings of `github.com` and
  the model hosts, or the gateway's CA, so `github.com` there is the real one,
  with no credential. The daemon sends their DNS queries to Lima's resolver
  and not to the VM's, which would answer with the mappings.
- A container with `--network host` is in the VM's own network namespace. It
  reaches the relay and gets the mappings, as any process in the VM does, but
  not the CA.
- A container reaches a service in the VM that listens on every address, such
  as sshd, at the VM's address.
- A container's address cannot be reached from the VM. Publish a port: any
  port may be published, since the VM lets every user bind those below 1024.
- Only arm64 images run. The VM has no emulator for another architecture.
- Docker Hub counts anonymous pulls by address, so every VM behind the Mac
  shares one limit.

A base built before `lima/dev.yaml` installed Docker has none, and neither do
its clones, until `cog base` rebuilds it.
