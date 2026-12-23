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

.DEFAULT_GOAL := build

# package.json pins Bun as its platform builds. Recipes run this machine's as
# $(BUN) because GNU Make 3.81, which macOS ships, finds a recipe's command on
# the PATH it started with; the scripts that recipes run get the exported PATH.
BUN_BUILD := bun-$(shell uname -sm | LC_ALL=C tr 'A-Z ' 'a-z-' | sed 's/arm64/aarch64/; s/x86_64/x64/')
BUN := $(CURDIR)/node_modules/@oven/$(BUN_BUILD)/bin/bun
BUN_VERSION := $(or $(shell sed -n 's/.*"@oven\/$(BUN_BUILD)":[[:space:]]*"\([^"]*\)".*/\1/p' package.json),none)
export PATH := $(dir $(BUN)):$(PATH)

# Every target that runs Bun depends on bun-install, which runs on every make:
# bun install finds what is out of date and changes nothing otherwise. bun.lock
# is a prerequisite because, with no lockfile, bun install --frozen-lockfile
# installs whatever it resolves and succeeds. CI bootstraps from packageManager,
# so it must equal the pinned version. The install runs the pinned build when it
# is current and otherwise a Bun from outside node_modules, since the build it
# replaces may be broken or too old to read bun.lock. Its report goes to stderr
# so that stdout carries only the output of the targets that depend on it. bun
# install only warns when a download fails and keeps an older build, so the
# version is checked afterwards. The recipe deletes nothing in node_modules,
# since another make's install may be writing the build.
.PHONY: bun-install
bun-install: bun.lock
	@grep -q '"packageManager":[[:space:]]*"bun@$(BUN_VERSION)"' package.json || { echo "package.json must pin @oven/$(BUN_BUILD) and set packageManager to bun@ that version." >&2; exit 1; }
	@if test "$$($(BUN) --version 2>/dev/null)" = "$(BUN_VERSION)"; then $(BUN) install --frozen-lockfile >&2; else PATH='$(subst ','\'',$(subst $(dir $(BUN)):,,$(PATH)))' bun install --frozen-lockfile >&2; fi
	@test "$$($(BUN) --version 2>/dev/null)" = "$(BUN_VERSION)" || { echo "bun install did not install Bun $(BUN_VERSION) at $(BUN). Remove node_modules/@oven/$(BUN_BUILD)/package.json and run make again; if that fails, run bun pm cache rm first." >&2; exit 1; }


.PHONY: setup ci-tools build install test test-bun test-zsh test-python lint lint-ts lint-python lint-shell fmt fmt-check

# Shell scripts to lint and format with shellcheck and shfmt. zsh files
# (tests/*.zsh) are excluded because neither tool supports zsh.
SHELL_SOURCES = \
	install.sh \
	cloudflare/context.sh \
	cloudflare/deploy.sh \
	cloudflare/guest/entrypoint.sh \
	cloudflare/guest/in-use.sh \
	guest/configure-github-access.sh \
	guest/github-gateway-credential \
	guest/install-push-instructions.sh \
	guest/list-sessions.sh \
	guest/reset-identity.sh \
	guest/setup-github-gateway \
	guest/setup-model-gateway \
	guest/setup-secrets \
	guest/throwaway.sh \
	tools/install_ci_tools.sh \
	tools/stage_tree.sh

build: bun-install
	$(BUN) check
	$(BUN) check -p cloudflare/tsconfig.json
	$(BUN) compile --no-script --no-compile-autoload-dotenv --no-compile-autoload-bunfig cog/main.ts --outfile build/cog

install:
	./install.sh

setup: bun-install
	uv sync --locked

ci-tools:
	tools/install_ci_tools.sh

test: test-bun test-zsh test-python

test-bun: bun-install
	$(BUN) test cog/*.test.ts gateway/*.test.ts cloudflare/*.test.ts

test-zsh: bun-install
	zsh tests/test_cog.zsh
	zsh tests/test_setup_secrets.zsh

test-python:
	uv run pytest

lint: actions-lock-verify-local fmt-check lint-ts lint-python lint-shell

lint-ts: bun-install
	$(BUN) run eslint .

lint-python:
	uv run ruff check
	uv run ty check
	basedpyright

lint-shell:
	shellcheck --exclude=SC1091 $(SHELL_SOURCES)

fmt-check: bun-install
	$(BUN) fmt --check
	uv run ruff format --check
	shfmt -i 4 -d $(SHELL_SOURCES)

fmt: bun-install
	$(BUN) fmt
	uv run ruff format
	shfmt -i 4 -w $(SHELL_SOURCES)

.PHONY: actions-lock-install actions-lock actions-lock-verify-local actions-lock-verify

# `gh extension install` leaves an installed extension unchanged, and `--force`
# upgrades an out-of-date one to the latest release, unpinned. Remove it first.
actions-lock-install:
	installed=$$(gh extension list) && \
		if printf '%s\n' "$$installed" | grep -q '^gh actions-lock[[:space:]]'; then gh extension remove actions-lock; fi
	gh extension install github/gh-actions-lock --pin v0.5.1

actions-lock:
	gh actions-lock --no-interactive

actions-lock-verify-local:
	gh actions-lock --verify-local

actions-lock-verify:
	gh actions-lock --verify
