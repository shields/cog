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

import os
import stat
import subprocess
import tomllib
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "guest/setup-model-gateway"
GITHUB = "127.0.0.1 github.com api.github.com # cog"
CLAUDE = "127.0.0.1 api.anthropic.com # cog"
FIREWORKS = "127.0.0.1 api.fireworks.ai # cog"
CODEX = "127.0.0.1 chatgpt.com # cog"
INSTRUCTIONS = (
    "additional_developer_instructions = '''\n"
    "Push to GitHub only branches named `cog/VM-ID/NAME`.\n"
    "Before every push, rebase your work.\n"
    "'''\n"
)
BLOCK = "[features]\napps = false\nplugins = false\n"
HOSTS = f"127.0.0.1 localhost\n{GITHUB}\n"


@pytest.fixture
def guest(tmp_path: Path) -> Path:
    (tmp_path / "etc/codex").mkdir(parents=True)
    _ = (tmp_path / "etc/hosts").write_text(HOSTS)
    requirements = tmp_path / "etc/codex/requirements.toml"
    _ = requirements.write_text(INSTRUCTIONS)
    requirements.chmod(0o644)
    lib = tmp_path / "lib"
    lib.mkdir()
    # A relative etc path confines the hosts file to the fixture.
    _ = (lib / SCRIPT.name).write_text(SCRIPT.read_text().replace("/etc/", "etc/"))
    shim = lib / "id"
    _ = shim.write_text('#!/bin/sh\n[ "$1" = -u ] && echo "$FAKE_UID"\n')
    shim.chmod(0o755)
    return tmp_path


def run(guest: Path, *args: str, uid: str = "0") -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["bash", "lib/setup-model-gateway", *args],
        cwd=guest,
        env={
            "PATH": f"{guest / 'lib'}:{os.environ['PATH']}",
            "FAKE_UID": uid,
        },
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )


def test_claude_adds_its_line_once_and_keeps_the_github_line(guest: Path) -> None:
    for _ in range(2):
        result = run(guest, "claude")
        assert result.returncode == 0, result.stderr
        assert (guest / "etc/hosts").read_text() == f"{HOSTS}{CLAUDE}\n"
    result = run(guest, "claude", "claude")
    assert result.returncode == 0, result.stderr
    assert (guest / "etc/hosts").read_text() == f"{HOSTS}{CLAUDE}\n"


def test_claude_starts_a_new_line_after_an_unterminated_hosts_file(
    guest: Path,
) -> None:
    _ = (guest / "etc/hosts").write_text("127.0.0.1 localhost")
    result = run(guest, "claude")
    assert result.returncode == 0, result.stderr
    assert (guest / "etc/hosts").read_text() == f"127.0.0.1 localhost\n{CLAUDE}\n"


def test_a_line_that_only_resembles_the_mapping_does_not_stand_in_for_it(
    guest: Path,
) -> None:
    lookalikes = (
        f"#{CLAUDE}\n{CLAUDE} extra\n {CLAUDE}\n{CLAUDE.replace('.', 'x', 3)}\n"
    )
    _ = (guest / "etc/hosts").write_text(f"{HOSTS}{lookalikes}")
    result = run(guest, "claude")
    assert result.returncode == 0, result.stderr
    assert (guest / "etc/hosts").read_text() == f"{HOSTS}{lookalikes}{CLAUDE}\n"


def test_a_missing_hosts_file_is_an_error_and_is_not_created(guest: Path) -> None:
    (guest / "etc/hosts").unlink()
    result = run(guest, "claude")
    assert result.returncode != 0
    assert result.stderr.startswith("setup-model-gateway: ")
    assert "cannot read" in result.stderr
    assert not (guest / "etc/hosts").exists()


@pytest.mark.parametrize(
    ("args", "uid", "message"),
    [
        ([], "0", "expected one or more model names"),
        (["gemini"], "0", "unknown model gemini"),
        (["claude", "gemini"], "0", "unknown model gemini"),
        (["claude"], "1000", "run as root"),
        (["claude"], "", "run as root"),
    ],
)
def test_refusals_change_nothing(
    guest: Path, args: list[str], uid: str, message: str
) -> None:
    result = run(guest, *args, uid=uid)
    assert result.returncode != 0
    assert result.stderr.startswith("setup-model-gateway: ")
    assert message in result.stderr
    assert (guest / "etc/hosts").read_text() == HOSTS


def test_fireworks_adds_its_line_once_alone_and_with_claude(guest: Path) -> None:
    for _ in range(2):
        result = run(guest, "fireworks")
        assert result.returncode == 0, result.stderr
        assert (guest / "etc/hosts").read_text() == f"{HOSTS}{FIREWORKS}\n"
    result = run(guest, "claude", "fireworks", "claude")
    assert result.returncode == 0, result.stderr
    assert (guest / "etc/hosts").read_text() == f"{HOSTS}{FIREWORKS}\n{CLAUDE}\n"


def test_both_models_in_one_run_add_both_lines_to_a_clean_file(guest: Path) -> None:
    result = run(guest, "claude", "fireworks")
    assert result.returncode == 0, result.stderr
    assert (guest / "etc/hosts").read_text() == f"{HOSTS}{CLAUDE}\n{FIREWORKS}\n"


def test_an_unknown_model_beside_fireworks_changes_nothing(guest: Path) -> None:
    result = run(guest, "fireworks", "gemini")
    assert result.returncode != 0
    assert "expected claude, fireworks or codex" in result.stderr
    assert (guest / "etc/hosts").read_text() == HOSTS


def requirements(guest: Path) -> Path:
    return guest / "etc/codex/requirements.toml"


def test_codex_adds_its_line_and_pins_the_two_features(guest: Path) -> None:
    result = run(guest, "codex")
    assert result.returncode == 0, result.stderr
    assert (guest / "etc/hosts").read_text() == f"{HOSTS}{CODEX}\n"
    text = requirements(guest).read_text()
    assert text == f"{INSTRUCTIONS}\n{BLOCK}"
    assert tomllib.loads(text) == {
        "additional_developer_instructions": tomllib.loads(INSTRUCTIONS)[
            "additional_developer_instructions"
        ],
        "features": {"apps": False, "plugins": False},
    }
    assert stat.S_IMODE(requirements(guest).stat().st_mode) == 0o644
    assert not [p for p in requirements(guest).parent.iterdir() if p.name[0] == "."]


def test_a_second_codex_run_changes_nothing(guest: Path) -> None:
    assert run(guest, "codex").returncode == 0
    before = (
        (guest / "etc/hosts").read_bytes(),
        requirements(guest).read_bytes(),
        requirements(guest).stat().st_ino,
    )
    result = run(guest, "codex", "claude", "codex")
    assert result.returncode == 0, result.stderr
    assert (guest / "etc/hosts").read_bytes() == before[0] + f"{CLAUDE}\n".encode()
    assert requirements(guest).read_bytes() == before[1]
    assert requirements(guest).stat().st_ino == before[2]


def test_codex_beside_the_other_words_adds_all_three_lines(guest: Path) -> None:
    result = run(guest, "claude", "fireworks", "codex")
    assert result.returncode == 0, result.stderr
    assert (guest / "etc/hosts").read_text() == (
        f"{HOSTS}{CLAUDE}\n{FIREWORKS}\n{CODEX}\n"
    )
    assert requirements(guest).read_text().endswith(f"\n{BLOCK}")


def test_claude_and_fireworks_leave_requirements_alone(guest: Path) -> None:
    (requirements(guest)).unlink()
    result = run(guest, "claude", "fireworks")
    assert result.returncode == 0, result.stderr
    assert not requirements(guest).exists()


def test_a_requirements_file_with_no_final_newline_is_pinned(guest: Path) -> None:
    _ = requirements(guest).write_text(INSTRUCTIONS.rstrip("\n"))
    result = run(guest, "codex")
    assert result.returncode == 0, result.stderr
    text = requirements(guest).read_text()
    assert text == f"{INSTRUCTIONS}\n{BLOCK}"
    assert tomllib.loads(text)["features"] == {"apps": False, "plugins": False}


def test_an_empty_requirements_file_is_pinned(guest: Path) -> None:
    _ = requirements(guest).write_text("")
    assert run(guest, "codex").returncode == 0
    assert tomllib.loads(requirements(guest).read_text())["features"] == {
        "apps": False,
        "plugins": False,
    }


def test_a_features_line_inside_a_multi_line_string_is_not_a_table(
    guest: Path,
) -> None:
    for delimiter in ("'''", '"""'):
        text = f"text = {delimiter}\nsee\n[features]\napps = true\n{delimiter}\n"
        _ = requirements(guest).write_text(text)
        result = run(guest, "codex")
        assert result.returncode == 0, result.stderr
        new = requirements(guest).read_text()
        assert new == f"{text}\n{BLOCK}"
        assert tomllib.loads(new)["features"] == {"apps": False, "plugins": False}


def test_a_string_that_closes_and_reopens_on_one_line_is_followed(
    guest: Path,
) -> None:
    text = "x = ['''a\n''', \"\"\"b\n[features]\n\"\"\"]\n"
    _ = requirements(guest).write_text(text)
    result = run(guest, "codex")
    assert result.returncode == 0, result.stderr
    assert tomllib.loads(requirements(guest).read_text())["features"] == {
        "apps": False,
        "plugins": False,
    }


def test_the_pin_is_recognised_wherever_it_sits_in_the_file(guest: Path) -> None:
    text = f"{INSTRUCTIONS}\n{BLOCK}\n[other]\nx = 1\n"
    _ = requirements(guest).write_text(text)
    result = run(guest, "codex")
    assert result.returncode == 0, result.stderr
    assert requirements(guest).read_text() == text


@pytest.mark.parametrize(
    "table",
    [
        "[features]\napps = true\nplugins = false\n",
        "[features]\napps = false\n",
        "[features]\nplugins = false\napps = false\n",
        "[features]\napps = false\nplugins = false\nother = 1\n",
        "[features]\n# note\napps = false\nplugins = false\n",
        "[features] # note\napps = false\nplugins = false\n",
        "[features] \napps = false\nplugins = false\n",
        " [features]\napps = false\nplugins = false\n",
        "[ features ]\napps = false\nplugins = false\n",
        "[features]\n[features]\n",
        "[features.sub]\nx = 1\n",
        "[[features]]\n",
        "[features]\n",
        "features = { apps = true }\n",
        "features.apps = true\n",
    ],
)
def test_a_foreign_features_table_is_an_error_that_changes_nothing(
    guest: Path, table: str
) -> None:
    text = f"{INSTRUCTIONS}\n{table}"
    _ = requirements(guest).write_text(text)
    result = run(guest, "claude", "codex")
    assert result.returncode != 0
    assert result.stderr.startswith("setup-model-gateway: ")
    assert "[features]" in result.stderr
    assert (guest / "etc/hosts").read_text() == HOSTS
    assert requirements(guest).read_text() == text
    assert sorted(p.name for p in requirements(guest).parent.iterdir()) == [
        "requirements.toml"
    ]


def test_an_unterminated_string_is_an_error_that_changes_nothing(guest: Path) -> None:
    text = "a = '''\nnever closed\n"
    _ = requirements(guest).write_text(text)
    result = run(guest, "codex")
    assert result.returncode != 0
    assert "unterminated" in result.stderr
    assert (guest / "etc/hosts").read_text() == HOSTS
    assert requirements(guest).read_text() == text


def test_a_missing_requirements_file_is_an_error_that_changes_nothing(
    guest: Path,
) -> None:
    requirements(guest).unlink()
    result = run(guest, "claude", "codex")
    assert result.returncode != 0
    assert result.stderr.startswith("setup-model-gateway: ")
    assert "cannot read" in result.stderr
    assert (guest / "etc/hosts").read_text() == HOSTS
    assert not requirements(guest).exists()


def test_an_unreadable_requirements_file_is_an_error_that_changes_nothing(
    guest: Path,
) -> None:
    requirements(guest).chmod(0)
    try:
        if os.access(requirements(guest), os.R_OK):
            pytest.fail("the test must run as a user that mode 000 locks out")
        result = run(guest, "codex")
    finally:
        requirements(guest).chmod(0o644)
    assert result.returncode != 0
    assert "cannot read" in result.stderr
    assert (guest / "etc/hosts").read_text() == HOSTS
    assert requirements(guest).read_text() == INSTRUCTIONS


def test_codex_refused_for_a_non_root_user_changes_nothing(guest: Path) -> None:
    result = run(guest, "codex", uid="1000")
    assert result.returncode != 0
    assert "run as root" in result.stderr
    assert requirements(guest).read_text() == INSTRUCTIONS


def test_the_pin_replaces_the_file_with_mode_644_whatever_the_old_mode(
    guest: Path,
) -> None:
    requirements(guest).chmod(0o600)
    assert run(guest, "codex").returncode == 0
    assert stat.S_IMODE(requirements(guest).stat().st_mode) == 0o644
    assert requirements(guest).stat().st_uid == os.getuid()


@pytest.mark.parametrize(
    "text",
    [
        'a = """x \\""" y\n"""\n',
        'a = """x \\"""\n"""\n',
        'a = """\\"""\n"""\n',
        "a = ['''x'''', '''y''']\n",
        "a = '''x''''\nb = 1\n",
        "a = '''x'''''\nb = 1\n",
        'a = """"x""""\nb = 1\n',
        'a = """x"""""\nb = 1\n',
        'a = ["""x"""", """y"""]\nb = 1\n',
        "a = ['''x'''', '''y''']\n[features]\napps = true\n",
        'a = """x \\""" y\n"""\n[features]\napps = true\nb = """\nz \\""" w\n"""\n',
        'a = """\\"""\n"""\n[features]\n[b] # """\n',
        'a = """\\\\"""\nb = 1\n',
        'a = """\\\\\\"""\n"""\nb = 1\n',
        '["features"]\napps = true\n',
        "['features']\napps = true\n",
        "# '''\n[features]\napps = true\n# '''\n",
        '# """\n[features]\napps = true\n# """\n',
        "a = '''x'''\n[features]\napps = true\n",
        "a = '''\nfoo'''\n[features]\napps = true\n",
        "x = ['''a\n''', \"\"\"b\n[features]\n\"\"\"]\n",
        'a = \'"""\'\n[features]\napps = true\n',
        "a = \"'''\"\n[features]\napps = true\n",
        "a = \"\\\"'''\"\n[features]\napps = true\n",
        "a = '# \"x'\n[features]\napps = true\n",
        'a = "x # \\"y"\n[features]\napps = true\n',
    ],
)
def test_the_scanner_finds_a_features_table_as_a_toml_parser_does(
    guest: Path, text: str
) -> None:
    has_features = "features" in tomllib.loads(text)
    _ = requirements(guest).write_text(text)
    result = run(guest, "codex")
    if has_features:
        assert result.returncode != 0
        assert "[features]" in result.stderr
        assert requirements(guest).read_text() == text
    else:
        assert result.returncode == 0, result.stderr
        assert tomllib.loads(requirements(guest).read_text())["features"] == {
            "apps": False,
            "plugins": False,
        }


def test_a_failure_after_the_temporary_file_exists_leaves_nothing_behind(
    guest: Path,
) -> None:
    (guest / "etc/hosts").chmod(0o444)
    try:
        if os.access(guest / "etc/hosts", os.W_OK):
            pytest.fail("the test must run as a user that mode 444 locks out")
        result = run(guest, "codex")
    finally:
        (guest / "etc/hosts").chmod(0o644)
    assert result.returncode != 0
    assert requirements(guest).read_text() == INSTRUCTIONS
    assert sorted(p.name for p in requirements(guest).parent.iterdir()) == [
        "requirements.toml"
    ]


def test_a_requirements_path_that_is_not_a_file_is_an_error_that_changes_nothing(
    guest: Path,
) -> None:
    requirements(guest).unlink()
    requirements(guest).mkdir()
    result = run(guest, "codex")
    assert result.returncode != 0
    assert "cannot read" in result.stderr
    assert (guest / "etc/hosts").read_text() == HOSTS


def test_a_pinned_file_with_crlf_line_ends_is_left_alone(guest: Path) -> None:
    text = f"{INSTRUCTIONS}\n{BLOCK}".replace("\n", "\r\n").encode()
    _ = requirements(guest).write_bytes(text)
    result = run(guest, "codex")
    assert result.returncode == 0, result.stderr
    assert requirements(guest).read_bytes() == text


@pytest.mark.parametrize(
    "table",
    [
        '["f\\u0065atures"]\napps = true\n',
        '[ "\\u0066eatures" ]\napps = true\n',
        '[["f\\u0065atures"]]\n',
        '"f\\u0065atures".apps = true\n',
        '"f\\u0065atures" = { apps = true }\n',
        '"fe\\x61tures".apps = true\n',
    ],
)
def test_a_features_name_spelled_with_an_escape_is_foreign(
    guest: Path, table: str
) -> None:
    text = f"{INSTRUCTIONS}\n{table}"
    _ = requirements(guest).write_text(text)
    result = run(guest, "codex")
    assert result.returncode != 0
    assert "[features]" in result.stderr
    assert requirements(guest).read_text() == text


def test_a_byte_order_mark_does_not_hide_a_features_table(guest: Path) -> None:
    text = "\ufeff[features]\napps = true\n"
    _ = requirements(guest).write_bytes(text.encode())
    result = run(guest, "codex")
    assert result.returncode != 0
    assert requirements(guest).read_bytes() == text.encode()
