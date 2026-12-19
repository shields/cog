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

# Other secrets

Every secret that goes to a guest travels over stdin to
`/usr/local/lib/cog/setup-secrets NAME`, in the guest, and never in an argument
list, an environment or a message.

Claude Code and Codex are described in [Claude Code](claude-code.md) and
[The Codex accounts](codex.md); this page covers the rest.

## The rest

- `~/.config/secrets/FIREWORKS_API_KEY`, the key `cg` uses, stays on the Mac.
  When the file exists, `cog new` wires `api.fireworks.ai` to the gateway in the
  VM, probes it, and writes only the placeholder `cog` to the same path in the
  VM, so `cg` sends `Bearer cog` and the gateway replaces it with the key on the
  Mac. `cog new` never opens or asks for the file. It asks the gateway, which
  reads the file as it does for a request, and fails before it makes the VM when
  the file is not a regular file, empty, unreadable, larger than 4096 bytes, or
  not one word of visible ASCII; the message names the file and never quotes the
  content. The gateway can read only the path that `./install.sh` resolved, so
  when the file or the link's target has moved since the install, the message
  says to run `./install.sh` again. A gateway from an older install cannot
  answer, and `cog new` then says to run `./install.sh`. The gateway reads the
  file for each request that carries the placeholder, so replacing the key on
  the Mac takes effect at the next request, with no restart and no sync. While
  the file is missing or unusable, those requests get a 503 (the daemon writes
  the reason to its stderr once for each change, and nothing for a missing
  file), and the Claude pool and GitHub are unaffected. A request with no
  credential goes through as sent. A base built before `setup-model-gateway`
  knew `fireworks` makes `cog new` fail and delete the VM until `cog base`
  rebuilds the base.
- Codex's login is not copied: see [Codex in a VM](codex.md#codex-in-a-vm).
