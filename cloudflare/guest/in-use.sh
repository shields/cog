#!/bin/bash

# Copyright © 2026 Michael Shields
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

# Exit status 0 means in use, 10 idle, and anything else that the check failed,
# which the Worker must not read as idle. A terminal's access time moves when
# what runs in it reads input, as for w's idle time; its modification time is
# left out, since a status line that redraws itself writes to an idle terminal.

set -uo pipefail

terminals=${1:-/dev/pts}
load=${2:-/proc/loadavg}

typed=$(find "$terminals" -mindepth 1 -maxdepth 1 -name '[0-9]*' -amin -10 -print -quit) || exit 2
[[ -z $typed ]] || exit 0
read -r _ five _ <"$load" || exit 2
[[ $five =~ ^[0-9]+(\.[0-9]+)?$ ]] || exit 2
awk -v five="$five" 'BEGIN { exit (five >= 0.5 ? 0 : 10) }'
case $? in
0) exit 0 ;;
10) exit 10 ;;
*) exit 2 ;;
esac
