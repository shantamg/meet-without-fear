#!/usr/bin/env python3
"""Offline tests for the bot's housekeeping scripts.

clear-stale-locks.sh and bot-health-check.sh remove nothing git-related and
nothing broad: the only removal left is of one regular file of the bot's own
(a lock, a heartbeat, a waiting-human marker). cleanup-caches.sh is gone.

Each test builds a throwaway git repository inside a temporary folder and runs
a script against it with an environment built from scratch (nothing inherited
but PATH). `git`, `gh`, `rm`, `find`, `pkill` and `curl` are replaced on PATH
by spies that record every call. `rm` runs for real only on paths inside the
fixture; `find` only inside the fixture or, read-only, on /tmp (the health
check counts the bot's temp files there). `kill` is a shell builtin and cannot
be replaced: the fixtures only ever name process ids that are already dead, or
this test process in a lock too young to be acted on. Nothing is created
outside the temporary folder.

Set CLEAR_STALE_LOCKS_SCRIPT to run the same tests against another copy of the
scripts folder.
"""
import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile
import time
import unittest
from pathlib import Path

SCRIPT = Path(
    os.environ.get("CLEAR_STALE_LOCKS_SCRIPT")
    or Path(__file__).resolve().parent.parent / "clear-stale-locks.sh"
)
REAL_GIT = shutil.which("git")
REAL_RM = shutil.which("rm")
REAL_FIND = shutil.which("find")
SEP = "\x1f"

GIT_SPY = r"""#!/bin/bash
( IFS=$'\x1f'; printf 'git\x1f%s\n' "$*" ) >> "$SPY_LOG"
exec "$REAL_GIT" "$@"
"""

# `gh api .../issues/<n>/comments...` prints the file set by set_comments(n);
# every other call prints nothing.
GH_SPY = r"""#!/bin/bash
( IFS=$'\x1f'; printf 'gh\x1f%s\n' "$*" ) >> "$SPY_LOG"
if [ "$1" = "api" ]; then
  n=$(printf '%s' "$2" | sed -n 's#.*/issues/\([0-9]*\)/comments.*#\1#p')
  [ -n "$n" ] && [ -f "$GH_FAKE_DIR/comments-$n.json" ] && cat "$GH_FAKE_DIR/comments-$n.json"
fi
exit 0
"""

# Records the call with every ./name made absolute against the (physical)
# working folder, runs the optional hook, then runs the real rm only if every
# path is in the fixture.
RM_SPY = r"""#!/bin/bash
here=$(pwd -P)
abs=()
for a in "$@"; do
  case "$a" in ./*) abs+=("$here/${a#./}") ;; *) abs+=("$a") ;; esac
done
( IFS=$'\x1f'; printf 'rm\x1f%s\n' "${abs[*]}" ) >> "$SPY_LOG"
if [ -n "$RM_SPY_HOOK" ]; then eval "$RM_SPY_HOOK"; fi
for a in "${abs[@]}"; do
  case "$a" in
    -*|"$SPY_ROOT"/*) ;;
    *) exit 0 ;;
  esac
done
exec "$REAL_RM" "$@"
"""

CURL_SPY = r"""#!/bin/bash
( IFS=$'\x1f'; printf 'curl\x1f%s\n' "$1" ) >> "$SPY_LOG"
# The payload has newlines: keep the full arguments, NUL-separated, in a file.
printf '%s\0' "$@" > "$SPY_DIR/curl-args-$$"
exit 0
"""

# Logs and does nothing: for tools the other two scripts call that must not
# reach the real machine (package caches, journal, apt, systemd).
NOOP_SPY = r"""#!/bin/bash
( IFS=$'\x1f'; printf '%s\x1f%s\n' "$(basename "$0")" "$*" ) >> "$SPY_LOG"
exit 0
"""

# Runs the real find, except on an absolute start folder outside the fixture
# (/tmp itself is allowed: the script only looks there for its own prefix).
FIND_SPY = r"""#!/bin/bash
( IFS=$'\x1f'; printf 'find\x1f%s\n' "$*" ) >> "$SPY_LOG"
case "$1" in
  "$SPY_ROOT"/*|/tmp) exec "$REAL_FIND" "$@" ;;
  /*) exit 0 ;;
esac
exec "$REAL_FIND" "$@"
"""


class CleanupFixture(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="cslt-")).resolve()
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.prefix = f"cslt-test-{os.getpid()}-{time.monotonic_ns()}"

        self.repo = self.tmp / "repo"
        self.desks = self.tmp / "desks"
        self.desk_wt = self.desks / "d1" / "worktrees"
        self.bot = self.tmp / "bot"
        self.other = self.tmp / "other"
        self.state = self.tmp / "state"
        self.spy_dir = self.tmp / "spy"
        self.gh_dir = self.tmp / "gh"
        self.spy_log = self.tmp / "calls.log"
        bin_dir = self.tmp / "bin"
        for d in (self.desk_wt, self.bot, self.other, self.state, self.spy_dir,
                  self.gh_dir, bin_dir, self.tmp / "logs", self.tmp / "home",
                  self.state / "claims", self.state / "heartbeats",
                  self.tmp / "locks"):
            d.mkdir(parents=True)
        spies = [("git", GIT_SPY), ("gh", GH_SPY), ("rm", RM_SPY), ("curl", CURL_SPY), ("find", FIND_SPY)]
        spies += [(n, NOOP_SPY) for n in ("npm", "pip", "sudo", "journalctl", "apt", "systemctl", "dmesg", "pkill")]
        for name, body in spies:
            (bin_dir / name).write_text(body)
            (bin_dir / name).chmod(0o755)
        (self.tmp / "gitconfig").write_text("")

        self.env = {
            "PATH": f"{bin_dir}:{os.environ['PATH']}",
            "HOME": str(self.tmp / "home"),
            "BOT_HOME": str(self.tmp / "bot-home"),
            "BOT_LOG_DIR": str(self.tmp / "logs"),
            "BOT_STATE_DIR": str(self.state),
            "BOT_QUEUE_DIR": str(self.tmp / "queue"),
            "BOT_SCRIPTS_DIR": str(self.tmp / "no-scripts"),
            "REPO_ROOT": str(self.repo),
            "LOCK_PREFIX": str(self.tmp / "locks" / self.prefix),
            "SLACK_BOT_TOKEN": "",
            "GITHUB_REPO": "example/fixture",
            "GIT_CONFIG_GLOBAL": str(self.tmp / "gitconfig"),
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@example.invalid",
            "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@example.invalid",
            "REAL_GIT": REAL_GIT, "REAL_RM": REAL_RM, "REAL_FIND": REAL_FIND,
            "SPY_ROOT": str(self.tmp),
            "SPY_LOG": str(self.spy_log), "SPY_DIR": str(self.spy_dir),
            "GH_FAKE_DIR": str(self.gh_dir),
        }
        self.repo.mkdir()
        self.git("init", "-q", "-b", "main")
        (self.repo / "f.txt").write_text("x\n")
        self.git("add", "f.txt")
        self.git("commit", "-q", "-m", "init")

    # ── fixture helpers (real git, not recorded by the spies) ──────────────
    def git(self, *args, cwd=None):
        return subprocess.run(
            [REAL_GIT, *args], cwd=cwd or self.repo, env=self.env,
            text=True, capture_output=True, check=True,
        ).stdout

    def add_worktree(self, path, branch, age_hours=0.0):
        path = Path(path)
        path.parent.mkdir(parents=True, exist_ok=True)
        self.git("worktree", "add", "-q", "-b", branch, str(path))
        if age_hours:
            self.set_age(path, age_hours)
        return path

    def set_age(self, path, hours):
        t = time.time() - hours * 3600
        os.utime(path, (t, t))

    def add_branch(self, branch):
        self.git("branch", branch)

    def set_comments(self, issue, comments):
        (self.gh_dir / f"comments-{issue}.json").write_text(json.dumps(comments))

    def dead_pid(self):
        p = subprocess.Popen(["true"])
        p.wait()
        return p.pid

    def loose_ref(self, branch, age_hours=0.0):
        """Create a branch and return its loose ref file, optionally aged."""
        self.git("branch", branch)
        ref = self.repo / ".git" / "refs" / "heads" / branch
        self.assertTrue(ref.is_file())
        if age_hours:
            self.set_age(ref, age_hours)
        return ref

    def add_branch(self, branch):
        self.git("branch", branch)

    def set_comments(self, issue, comments):
        (self.gh_dir / f"comments-{issue}.json").write_text(json.dumps(comments))

    def dead_pid(self):
        p = subprocess.Popen(["true"])
        p.wait()
        return p.pid

    def loose_ref(self, branch, age_hours=0.0):
        """Create a branch and return its loose ref file, optionally aged."""
        self.git("branch", branch)
        ref = self.repo / ".git" / "refs" / "heads" / branch
        self.assertTrue(ref.is_file())
        if age_hours:
            self.set_age(ref, age_hours)
        return ref

    def stub_config_copy(self, name="clear-stale-locks.sh"):
        """A copy of a script beside a config.sh that sets no defaults, so a
        setting given as empty stays empty."""
        d = self.tmp / "stub-scripts"
        (d / "lib").mkdir(parents=True, exist_ok=True)
        shutil.copy(SCRIPT.parent / name, d / name)
        (d / "lib" / "config.sh").write_text("# stub: every setting comes from the environment as given\n")
        return d / name

    PIN_LINES = {
        "PIN_LOCK_PREFIX": "/tmp/slam-bot",
        "PIN_HEARTBEAT_DIR": "/opt/slam-bot/state/heartbeats",
        "PIN_CLAIMS_DIR": "/opt/slam-bot/state/claims",
    }

    def pins(self):
        """Where the fixture keeps what production keeps at the pinned places."""
        return {
            "PIN_LOCK_PREFIX": str(self.tmp / "locks" / self.prefix),
            "PIN_HEARTBEAT_DIR": str(self.state / "heartbeats"),
            "PIN_CLAIMS_DIR": str(self.state / "claims"),
        }

    def pinned_copy(self, config="real"):
        """A copy of clear-stale-locks.sh whose three pinned literals name the
        fixture's folders. This is the only way the tests move the pins: the
        script reads them from nowhere, so the text itself is rewritten, and
        the copy must differ from the real file in exactly those three lines.
        A script from before the pins existed is returned as it is."""
        d = self.tmp / f"pinned-scripts-{config}"
        if (d / "clear-stale-locks.sh").exists():
            return d / "clear-stale-locks.sh"
        real = SCRIPT.read_text().splitlines(keepends=True)
        if not any(l.startswith("readonly PIN_") for l in real):
            return SCRIPT
        out, changed = [], 0
        for line in real:
            for name, literal in self.PIN_LINES.items():
                if line == f'readonly {name}="{literal}"\n':
                    line = f'readonly {name}="{self.pins()[name]}"\n'
                    changed += 1
            out.append(line)
        self.assertEqual(changed, 3, "the three pinned literal lines were not found as written")
        self.assertEqual(sum(a != b for a, b in zip(real, out)), 3)
        (d / "lib").mkdir(parents=True)
        (d / "clear-stale-locks.sh").write_text("".join(out))
        if config == "real":
            shutil.copy(SCRIPT.parent / "lib" / "config.sh", d / "lib" / "config.sh")
        elif config == "stub":
            (d / "lib" / "config.sh").write_text("# stub: every setting comes from the environment as given\n")
        return d / "clear-stale-locks.sh"

    def run_cleanup(self, cwd=None, script=SCRIPT, expect=0):
        """Run a script in the fixture. clear-stale-locks.sh itself is run as
        its pinned copy. expect=None accepts any exit status."""
        if script == SCRIPT:
            script = self.pinned_copy()
        self.spy_log.write_text("")
        proc = subprocess.run(
            ["bash", str(script)], cwd=cwd or self.tmp, env=self.env,
            text=True, capture_output=True, timeout=120,
        )
        if expect is not None:
            self.assertEqual(proc.returncode, expect, proc.stderr)
        return proc

    def calls(self, tool):
        out = []
        for line in self.spy_log.read_text().splitlines():
            parts = line.split(SEP)
            if parts[0] == tool:
                out.append(parts[1:])
        return out

    def git_mutations(self):
        """Every destructive git call a script made."""
        found = []
        for args in self.calls("git"):
            text = " ".join(args)
            if " ".join(args[:2]) in ("worktree remove", "worktree prune", "worktree move") or "gc" in args:
                found.append("git " + text)
            elif args[:1] == ["branch"] and any(a in ("-D", "-d", "--delete", "-m", "-M") for a in args):
                found.append("git " + text)
            elif args[:1] in (["update-ref"], ["prune"], ["reflog"]):
                found.append("git " + text)
        return found

    def rm_targets(self):
        """Every path any rm call named, in order."""
        return [a for args in self.calls("rm") for a in args if not a.startswith("-")]

    def assert_rm_only_single_files(self):
        for args in self.calls("rm"):
            self.assertEqual(args[:2], ["-f", "--"], args)
            self.assertEqual(len(args), 3, args)
        for args in self.calls("find"):
            self.assertNotIn("-delete", args)
            self.assertNotIn("-exec", [a for a in args if a == "-exec" and "rm" in args])

    def branches(self):
        return set(self.git("for-each-ref", "--format=%(refname:short)", "refs/heads/").split())

    def recorded_paths(self):
        return [
            line[len("worktree "):]
            for line in self.git("worktree", "list", "--porcelain").splitlines()
            if line.startswith("worktree ")
        ]


class GitIsLeftAlone(CleanupFixture):
    def _everything(self):
        self.kept = [
            self.add_worktree(self.bot / "slam-worktree-merged", "feat/bot-merged", age_hours=30),
            self.add_worktree(self.desk_wt / "old", "fix/desk-old", age_hours=30),
            self.add_worktree(self.repo / ".claude" / "worktrees" / "agent-old", "worktree-agent-old", age_hours=72),
        ]
        missing = self.add_worktree(self.bot / "slam-worktree-killed", "feat/bot-killed")
        shutil.rmtree(missing)
        self.add_branch("bot/leftover")
        self.add_branch("feat/general-pr-123-20261220-101500")

    def test_worktrees_branches_and_records_survive_two_passes_of_both_scripts(self):
        self._everything()
        branches, records = self.branches(), self.recorded_paths()
        for name in ("clear-stale-locks.sh", "bot-health-check.sh"):
            for n in (1, 2):
                with self.subTest(script=name, run=n):
                    self.run_cleanup(script=SCRIPT.parent / name)
                    self.assertEqual(self.calls("git"), [])
                    self.assertEqual(self.calls("gh"), [])
                    self.assertEqual(self.rm_targets(), [])
                    self.assertEqual(self.branches(), branches)
                    self.assertEqual(self.recorded_paths(), records)
                    for wt in self.kept:
                        self.assertTrue((wt / "f.txt").is_file(), wt)


class SixReproducedLosses(CleanupFixture):
    """Review 3's reproductions. Each fails on 55a3b49c."""

    DEAD = "99999999"   # above the kernel's pid limit: never a live process

    def _worktree_with_draft(self, path, branch):
        wt = self.add_worktree(path, branch, age_hours=3)
        (wt / "draft.txt").write_text("unsaved\n")
        return wt

    def assert_worktree_intact(self, wt, branch):
        self.assertTrue((wt / "draft.txt").is_file(), f"{wt} lost its draft")
        self.assertTrue((wt / "f.txt").is_file(), f"{wt} was emptied")
        self.assertIn(str(wt), self.recorded_paths())
        self.assertIn(branch, self.branches())
        self.git("status", "--short", cwd=wt)

    def test_loss_1_active_folder_through_a_link_holding_a_registered_worktree(self):
        hold = self.tmp / "hold"
        wt = self._worktree_with_draft(hold / f"agent-{self.DEAD}", "desk/agent-work")
        link = self.tmp / "active-link"
        link.symlink_to(hold)
        self.env["ACTIVE_DIR"] = str(link)
        self.run_cleanup()
        self.assert_worktree_intact(wt, "desk/agent-work")

    def test_loss_1_active_folder_through_a_link_to_the_registrations(self):
        wt = self._worktree_with_draft(self.desk_wt / f"agent-{self.DEAD}", "desk/agent-reg")
        admin = self.repo / ".git" / "worktrees"
        self.assertTrue((admin / f"agent-{self.DEAD}").is_dir())
        link = self.tmp / "active-link"
        link.symlink_to(admin)
        self.env["ACTIVE_DIR"] = str(link)
        self.run_cleanup()
        self.assert_worktree_intact(wt, "desk/agent-reg")

    def test_loss_2_archived_agent_worktree(self):
        active = self.tmp / "active"
        self.env["ACTIVE_DIR"] = str(active)
        wt = self._worktree_with_draft(active / "_archived" / "agent-123-20261221", "desk/archived-work")
        self.set_age(wt, 3)
        self.run_cleanup()
        self.assert_worktree_intact(wt, "desk/archived-work")

    def test_loss_3_stage_output_link_into_refs(self):
        self.loose_ref(f"agent-{self.DEAD}")
        active = self.tmp / "active"
        agent = active / f"agent-{self.DEAD}"
        agent.mkdir(parents=True)
        (agent / "route.json").write_text(json.dumps({"workspace": "ws", "stage": "st"}))
        workspaces = self.tmp / "workspaces"
        (workspaces / "ws" / "stages" / "st").mkdir(parents=True)
        (workspaces / "ws" / "stages" / "st" / "output").symlink_to(self.repo / ".git" / "refs" / "heads")
        self.env["ACTIVE_DIR"] = str(active)
        self.env["WORKSPACES_DIR"] = str(workspaces)
        self.run_cleanup()
        self.assertIn(f"agent-{self.DEAD}", self.branches())

    def test_loss_4_lock_prefix_with_a_space(self):
        self.loose_ref("held", age_hours=1)
        self.env["LOCK_PREFIX"] = f"{self.repo}/.git/refs/heads/held {self.prefix}"
        self.run_cleanup(expect=None)
        self.assertIn("held", self.branches())
        self.assertEqual(self.rm_targets(), [])

    def test_loss_5_claims_folder_overlapping_refs(self):
        self.loose_ref("claimed-1.txt", age_hours=30)
        self.loose_ref("waiting-human-old.txt", age_hours=8 * 24)
        self.env["CLAIMS_DIR"] = str(self.repo / ".git" / "refs" / "heads")
        self.run_cleanup(expect=None)
        self.assertLessEqual({"claimed-1.txt", "waiting-human-old.txt"}, self.branches())
        self.assertEqual(self.rm_targets(), [])

    def test_loss_5_log_folder_overlapping_refs(self):
        self.loose_ref("review-pr-42.log", age_hours=9 * 24)
        self.env["BOT_LOG_DIR"] = str(self.repo / ".git" / "refs" / "heads")
        self.run_cleanup(script=SCRIPT.parent / "bot-health-check.sh")
        self.assertIn("review-pr-42.log", self.branches())
        self.assertEqual(self.rm_targets(), [])

    def test_loss_6_cache_folder_through_a_link_holding_a_worktree(self):
        hold = self.tmp / "cache-target"
        wt = self._worktree_with_draft(hold / "pnpm", "desk/pnpm-work")
        (Path(self.env["HOME"]) / ".cache").symlink_to(hold)
        script = SCRIPT.parent / "cleanup-caches.sh"
        if script.exists():
            self.run_cleanup(script=script)
        self.assert_worktree_intact(wt, "desk/pnpm-work")


class KeptSingleFileRemovals(CleanupFixture):
    """The three removals that stay: lock, heartbeat, waiting-human marker."""

    def setUp(self):
        super().setUp()
        self.heartbeats = self.state / "heartbeats"
        self.claims = self.state / "claims"
        self.lock_prefix = self.env["LOCK_PREFIX"]
        self.elsewhere = self.tmp / "elsewhere"
        self.elsewhere.mkdir()

    def _lock(self, slug):
        return Path(f"{self.lock_prefix}-{slug}.lock")

    # ── locks ──────────────────────────────────────────────────────────────
    def test_stale_lock_and_its_heartbeat_are_removed(self):
        pid = self.dead_pid()
        lock = self._lock("job")
        lock.write_text(str(pid))
        hb = self.heartbeats / f"heartbeat-{pid}.txt"
        hb.write_text("")
        live = self._lock("live")
        live.write_text(str(os.getpid()))
        self.run_cleanup()
        self.assertFalse(lock.exists())
        self.assertFalse(hb.exists())
        self.assertTrue(live.exists())
        self.assertEqual(sorted(self.rm_targets()), sorted([str(lock), str(hb)]))
        self.assert_rm_only_single_files()

    def test_orphan_lock_without_pid_is_removed_once_old(self):
        old = self._lock("legacy")
        old.write_text("")
        self.set_age(old, 1)
        new = self._lock("fresh")
        new.write_text("")
        self.run_cleanup()
        self.assertFalse(old.exists())
        self.assertTrue(new.exists())

    def assert_left_with_warning(self, proc, *names):
        self.assertEqual(proc.returncode, 1, proc.stderr)
        for name in names:
            self.assertIn(f"NOT removed, left in place: {name}", proc.stderr)
        self.assertIn("NOT cleared in this run", proc.stderr)
        log = (self.tmp / "logs" / "lock-cleanup.log").read_text()
        self.assertIn("WARNING: NOT removed", log)
        self.assertNotRegex(log, r"\] (Removed|Auto-cleared)")

    def test_link_at_a_lock_path_is_left_and_so_is_its_target(self):
        target = self.elsewhere / "someone-elses.txt"
        target.write_text(str(self.dead_pid()))
        self.set_age(target, 1)
        lock = self._lock("linked")
        lock.symlink_to(target)
        proc = self.run_cleanup(expect=1)
        self.assertTrue(lock.is_symlink())
        self.assertTrue(target.is_file())
        self.assertEqual(self.rm_targets(), [])
        self.assert_left_with_warning(proc, f"lock '{lock.name}' (not a regular file)")

    def test_folder_at_a_lock_path_is_left(self):
        lock = self._lock("folder")
        lock.mkdir()
        (lock / "inside.txt").write_text("x")
        self.set_age(lock, 1)
        proc = self.run_cleanup(expect=1)
        self.assertTrue((lock / "inside.txt").is_file())
        self.assertEqual(self.rm_targets(), [])
        self.assert_left_with_warning(proc, f"lock '{lock.name}' (not a regular file)")

    # ── heartbeats ─────────────────────────────────────────────────────────
    def test_stale_heartbeat_without_a_lock_is_removed(self):
        hb = self.heartbeats / f"heartbeat-{self.dead_pid()}.txt"
        hb.write_text("")
        mine = self.heartbeats / f"heartbeat-{os.getpid()}.txt"
        mine.write_text("")
        self.run_cleanup()
        self.assertFalse(hb.exists())
        self.assertTrue(mine.exists())
        self.assertEqual(self.rm_targets(), [str(hb)])

    def test_link_or_folder_at_a_heartbeat_path_is_left(self):
        target = self.elsewhere / "target.txt"
        target.write_text("x")
        link = self.heartbeats / f"heartbeat-{self.dead_pid()}.txt"
        link.symlink_to(target)
        folder = self.heartbeats / f"heartbeat-{self.dead_pid() + 100000000}.txt"
        folder.mkdir()
        (folder / "inside.txt").write_text("x")
        # A dead process's lock also names the linked heartbeat.
        pid = link.name[len("heartbeat-"):-len(".txt")]
        self._lock("job").write_text(pid)
        proc = self.run_cleanup(expect=1)
        self.assertTrue(link.is_symlink())
        self.assertTrue(target.is_file())
        self.assertTrue((folder / "inside.txt").is_file())
        self.assertEqual(self.rm_targets(), [str(self._lock("job"))])
        self.assertIn(f"NOT removed, left in place: heartbeat '{link.name}' (not a regular file)", proc.stderr)
        self.assertIn(f"NOT removed, left in place: heartbeat '{folder.name}' (not a regular file)", proc.stderr)

    # ── waiting-human marker ───────────────────────────────────────────────
    def _human_reply(self, issue):
        self.set_comments(issue, [{"user": {"login": "a-human"}, "created_at": "2099-01-01T00:00:00Z"}])

    def test_marker_is_removed_after_a_human_reply_and_kept_without_one(self):
        answered = self.claims / "waiting-human-7.txt"
        answered.write_text("")
        waiting = self.claims / "waiting-human-8.txt"
        waiting.write_text("")
        self.set_age(waiting, 9 * 24)
        claim = self.claims / "claimed-C1-1.txt"
        claim.write_text("")
        self.set_age(claim, 30)
        self._human_reply(7)
        self.run_cleanup()
        self.assertFalse(answered.exists())
        self.assertTrue(waiting.exists(), "a marker with no reply was removed by age")
        self.assertTrue(claim.exists(), "a claim file was removed by age")
        self.assertEqual(self.rm_targets(), [str(answered)])
        self.assert_rm_only_single_files()

    def test_link_or_folder_at_a_marker_path_is_left(self):
        target = self.elsewhere / "target.txt"
        target.write_text("x")
        (self.claims / "waiting-human-7.txt").symlink_to(target)
        folder = self.claims / "waiting-human-8.txt"
        folder.mkdir()
        (folder / "inside.txt").write_text("x")
        self._human_reply(7)
        self._human_reply(8)
        proc = self.run_cleanup(expect=1)
        self.assert_left_with_warning(proc, "marker 'waiting-human-7.txt' (not a regular file)",
                                      "marker 'waiting-human-8.txt' (not a regular file)")
        self.assertTrue((self.claims / "waiting-human-7.txt").is_symlink())
        self.assertTrue(target.is_file())
        self.assertTrue((folder / "inside.txt").is_file())
        self.assertEqual(self.rm_targets(), [])

    def test_live_lock_with_a_fresh_heartbeat_is_left(self):
        # A child of the test stands in for an agent: old enough to be looked
        # at (6 minutes), under the hard cap, with a heartbeat just written.
        child = subprocess.Popen(["sleep", "300"])
        self.addCleanup(child.wait)
        self.addCleanup(child.kill)
        lock = self._lock("live")
        lock.write_text(str(child.pid))
        self.set_age(lock, 0.1)
        hb = self.heartbeats / f"heartbeat-{child.pid}.txt"
        hb.write_text("")
        proc = self.run_cleanup()
        self.assertTrue(lock.is_file())
        self.assertTrue(hb.is_file())
        self.assertIsNone(child.poll(), "the live process was killed")
        self.assertEqual(self.rm_targets(), [])
        self.assertEqual(proc.stderr, "")


class PinnedLocations(CleanupFixture):
    """Ruling C: the script removes only in the three pinned places, and only
    when the configuration names exactly those places."""

    DEAD = "99999999"

    def setUp(self):
        super().setUp()
        self.heartbeats = self.state / "heartbeats"
        self.claims = self.state / "claims"
        self.refs = self.repo / ".git" / "refs" / "heads"
        self.set_comments(7, [{"user": {"login": "a-human"}, "created_at": "2099-01-01T00:00:00Z"}])

    def _stale_set(self):
        """A stale lock, heartbeat and answered marker in the pinned places."""
        lock = Path(f"{self.pins()['PIN_LOCK_PREFIX']}-job.lock")
        lock.write_text("")
        self.set_age(lock, 1)
        hb = self.heartbeats / f"heartbeat-{self.DEAD}.txt"
        hb.write_text("")
        marker = self.claims / "waiting-human-7.txt"
        marker.write_text("")
        return [lock, hb, marker]

    def assert_refused(self, proc, setting):
        self.assertEqual(proc.returncode, 3, proc.stderr)
        self.assertIn("configuration differs from the pinned locations", proc.stderr)
        self.assertIn(setting, proc.stderr)
        self.assertIn("nothing was removed", proc.stderr)
        self.assertEqual(self.rm_targets(), [])
        self.assertEqual(self.calls("gh"), [])

    # ── redirected configuration ───────────────────────────────────────────
    def test_setting_pointed_into_refs_removes_nothing_and_fails(self):
        cases = {
            "LOCK_PREFIX": (str(self.refs / "slam"), "slam-job.lock"),
            "HEARTBEAT_DIR": (str(self.refs), f"heartbeat-{self.DEAD}.txt"),
            "CLAIMS_DIR": (str(self.refs), "waiting-human-7.txt"),
        }
        self.env["SLACK_BOT_TOKEN"] = "xoxb-fixture"
        self.env["BOT_OPS_CHANNEL_ID"] = "C0FIXTURE"
        base = dict(self.env)
        for setting, (value, branch) in cases.items():
            with self.subTest(setting=setting):
                # git refuses a branch name ending in .lock, so the entry is
                # written as a ref file by hand; all three are checked as files.
                ref = self.refs / branch
                ref.write_text(self.git("rev-parse", "HEAD"))
                self.set_age(ref, 30)
                stale = self._stale_set()
                self.env = dict(base, **{setting: value})
                proc = self.run_cleanup(expect=3)
                self.assert_refused(proc, f"{setting} is '{value}'")
                self.assertTrue(ref.is_file(), f"{ref} was removed")
                if not branch.endswith(".lock"):
                    self.assertIn(branch, self.branches())
                for f in stale:
                    self.assertTrue(f.is_file(), f)
                self.assertIn("WARNING: configuration differs", (self.tmp / "logs" / "lock-cleanup.log").read_text())
                self.assertEqual(len(self.calls("curl")), 1, "no alert was sent")

    def test_empty_setting_removes_nothing_and_fails(self):
        script = self.pinned_copy(config="stub")
        full = dict(self.env, LOCK_PREFIX=self.pins()["PIN_LOCK_PREFIX"], HEARTBEAT_DIR=str(self.heartbeats),
                    CLAIMS_DIR=str(self.claims), IDLE_THRESHOLD_MIN="5", TRIAGE_MIN_AGE="10", HARD_CAP_MIN="45",
                    BOT_NAME="bot")
        stale = self._stale_set()
        for setting in ("LOCK_PREFIX", "HEARTBEAT_DIR", "CLAIMS_DIR"):
            with self.subTest(empty=setting):
                self.env = dict(full, **{setting: ""})
                self.assert_refused(self.run_cleanup(script=script, expect=3), f"{setting} is ''")
            with self.subTest(unset=setting):
                self.env = {k: v for k, v in full.items() if k != setting}
                self.assert_refused(self.run_cleanup(script=script, expect=3), f"{setting} is ''")
        for f in stale:
            self.assertTrue(f.is_file(), f)
        # Control: the same copy with every setting right does remove them.
        self.env = full
        self.run_cleanup(script=script)
        for f in stale:
            self.assertFalse(f.exists(), f)

    def test_missing_config_file_removes_nothing_and_fails(self):
        script = self.pinned_copy(config="none")
        self.env.update(LOCK_PREFIX=self.pins()["PIN_LOCK_PREFIX"], HEARTBEAT_DIR=str(self.heartbeats),
                        CLAIMS_DIR=str(self.claims))
        stale = self._stale_set()
        proc = self.run_cleanup(script=script, expect=3)
        self.assert_refused(proc, "lib/config.sh could not be read")
        for f in stale:
            self.assertTrue(f.is_file(), f)

    def test_the_real_script_refuses_a_configuration_that_is_not_production(self):
        """The file as committed, pins untouched, in a fixture whose settings
        name the fixture's folders: it must not fall back to either set."""
        if not any(l.startswith("readonly PIN_") for l in SCRIPT.read_text().splitlines()):
            self.fail("the script has no pinned locations")
        self.env.update(LOCK_PREFIX=self.pins()["PIN_LOCK_PREFIX"], HEARTBEAT_DIR=str(self.heartbeats),
                        CLAIMS_DIR=str(self.claims))
        stale = self._stale_set()
        d = self.tmp / "real-scripts"
        (d / "lib").mkdir(parents=True)
        shutil.copy(SCRIPT, d / "clear-stale-locks.sh")
        shutil.copy(SCRIPT.parent / "lib" / "config.sh", d / "lib" / "config.sh")
        proc = self.run_cleanup(script=d / "clear-stale-locks.sh", expect=3)
        self.assert_refused(proc, "pinned '/tmp/slam-bot'")
        for f in stale:
            self.assertTrue(f.is_file(), f)
        self.assertEqual(self.calls("find"), [])

    def test_pins_cannot_be_moved_by_the_environment_or_the_config_file(self):
        script = self.pinned_copy(config="stub")
        if script == SCRIPT:
            self.fail("the script has no pinned locations")   # never write beside the script under test
        (script.parent / "lib" / "config.sh").write_text(
            f'PIN_HEARTBEAT_DIR="{self.refs}"\nHEARTBEAT_DIR="{self.refs}"\n'
            'LOCK_PREFIX="$WANT_LOCK_PREFIX"\nCLAIMS_DIR="$WANT_CLAIMS_DIR"\n')
        self.loose_ref(f"heartbeat-{self.DEAD}.txt", age_hours=30)
        self.env.update(PIN_HEARTBEAT_DIR=str(self.refs), WANT_LOCK_PREFIX=self.pins()["PIN_LOCK_PREFIX"],
                        WANT_CLAIMS_DIR=str(self.claims))
        proc = self.run_cleanup(script=script, expect=3)
        self.assert_refused(proc, f"HEARTBEAT_DIR is '{self.refs}'")
        self.assertIn(f"heartbeat-{self.DEAD}.txt", self.branches())

    # ── links in the pinned path ───────────────────────────────────────────
    def _replace_with_link(self, folder, holding):
        """Move the folder aside, fill it, and put a link to it at its path."""
        away = self.tmp / "away" / folder.name
        away.parent.mkdir(exist_ok=True)
        shutil.move(str(folder), str(away))
        folder.symlink_to(away)
        files = []
        for name, text, age in holding:
            f = away / name
            f.write_text(text)
            if age:
                self.set_age(f, age)
            files.append(f)
        return files

    def test_pinned_parent_replaced_by_a_link_removes_nothing(self):
        cases = {
            "locks": (self.tmp / "locks", [(f"{self.prefix}-job.lock", "", 1)], "lock"),
            "heartbeats": (self.heartbeats, [(f"heartbeat-{self.DEAD}.txt", "", 0)], "heartbeat"),
            "claims": (self.claims, [("waiting-human-7.txt", "", 0)], "marker"),
        }
        for label, (folder, holding, kind) in cases.items():
            with self.subTest(parent=label):
                files = self._replace_with_link(folder, holding)
                proc = self.run_cleanup(expect=1)
                for f in files:
                    self.assertTrue(f.is_file(), f)
                    self.assertIn(f"NOT removed, left in place: {kind} '{f.name}'", proc.stderr)
                self.assertIn("reached through a link", proc.stderr)
                self.assertEqual(self.rm_targets(), [])
                self.assertNotRegex((self.tmp / "logs" / "lock-cleanup.log").read_text(), r"\] (Removed|Auto-cleared)")
                folder.unlink()
                shutil.move(str(self.tmp / "away" / folder.name), str(folder))
                for f in holding:
                    (folder / f[0]).unlink()

    def test_link_at_an_upper_part_of_the_pinned_path_removes_nothing(self):
        files = self._replace_with_link(self.state, [])
        hb = self.heartbeats / f"heartbeat-{self.DEAD}.txt"
        hb.write_text("")
        marker = self.claims / "waiting-human-7.txt"
        marker.write_text("")
        proc = self.run_cleanup(expect=1)
        self.assertTrue(hb.is_file())
        self.assertTrue(marker.is_file())
        self.assertEqual(self.rm_targets(), [])
        self.assertEqual(proc.stderr.count("reached through a link"), 2)

    def test_name_outside_the_bots_pattern_is_left(self):
        odd = [self.heartbeats / "heartbeat-12x.txt", self.heartbeats / "heartbeat-.txt",
               self.claims / "waiting-human-abc.txt", self.claims / "waiting-human-7.txt.bak",
               self.claims / "claimed-C1-1.txt", self.claims / "cooldown-7.txt",
               self.tmp / "locks" / f"{self.prefix}-gh-count-1", self.tmp / "locks" / "other-job.lock"]
        for f in odd:
            f.write_text("")
            self.set_age(f, 30)
        self.set_comments("abc", [{"user": {"login": "a-human"}, "created_at": "2099-01-01T00:00:00Z"}])
        self.run_cleanup(expect=None)
        for f in odd:
            self.assertTrue(f.is_file(), f)
        self.assertEqual(self.rm_targets(), [])

    # ── the folder is held through the removal ─────────────────────────────
    def test_parent_swapped_between_check_and_removal_cannot_redirect_it(self):
        hb = self.heartbeats / f"heartbeat-{self.DEAD}.txt"
        hb.write_text("held")
        decoy = self.tmp / "decoy"
        decoy.mkdir()
        (decoy / hb.name).write_text("someone else's")
        held = self.tmp / "held"
        # Run by the rm spy after every check has passed and before the real rm.
        self.env["RM_SPY_HOOK"] = f'mv "{self.heartbeats}" "{held}" && mv "{decoy}" "{self.heartbeats}"'
        self.run_cleanup()
        self.assertEqual(self.rm_targets(), [str(hb)])
        self.assertEqual((self.heartbeats / hb.name).read_text(), "someone else's")
        self.assertFalse((held / hb.name).exists(), "the removal did not act in the folder it held")

    def test_failed_rm_is_not_reported_as_cleared(self):
        stale = self._stale_set()
        self.env["RM_SPY_HOOK"] = "exit 1"
        proc = self.run_cleanup(expect=1)
        for f in stale:
            self.assertTrue(f.is_file(), f)
            self.assertIn(f"'{f.name}' (rm failed)", proc.stderr)
        self.assertIn("3 stale file(s) were found and NOT cleared", proc.stderr)
        log = (self.tmp / "logs" / "lock-cleanup.log").read_text()
        self.assertNotRegex(log, r"\] (Removed|Auto-cleared)")
        self.assertEqual(log.count("WARNING: NOT removed"), 3)

    def test_valid_stale_files_in_the_pinned_places_are_removed(self):
        stale = self._stale_set()
        proc = self.run_cleanup()
        for f in stale:
            self.assertFalse(f.exists(), f)
        self.assertEqual(sorted(self.rm_targets()), sorted(str(f) for f in stale))
        self.assert_rm_only_single_files()
        self.assertEqual(proc.stderr, "")
        log = (self.tmp / "logs" / "lock-cleanup.log").read_text()
        self.assertIn("Removed orphan lock for job", log)
        self.assertIn("Auto-cleared waiting-human-7", log)


class NothingElseIsRemoved(CleanupFixture):
    def test_agent_archive_state_and_claim_folders_are_left(self):
        active = self.tmp / "active"
        self.env["ACTIVE_DIR"] = str(active)
        agent = active / f"agent-{self.dead_pid()}"
        agent.mkdir(parents=True)
        (agent / "meta.json").write_text("{}")
        archived = active / "_archived" / "agent-1"
        archived.mkdir(parents=True)
        self.set_age(archived, 3)
        legacy = self.state / "pmf1-claims"
        legacy.mkdir()
        claim = self.state / "claims" / "claimed-C1-1.txt"
        claim.write_text("")
        self.set_age(claim, 30)
        for n in (1, 2):
            with self.subTest(run=n):
                self.run_cleanup()
                self.assertEqual(self.rm_targets(), [])
                self.assert_rm_only_single_files()
                for path in (agent / "meta.json", archived, legacy, claim):
                    self.assertTrue(path.exists(), path)


MAIN_HEALTH = Path(__file__).resolve().parent / "fixtures" / "bot-health-check.main-321365d3.sh.txt"
MAIN_HEALTH_BLOB = "233b83fb"   # git's id of bot-health-check.sh at main 321365d3

# Fixed answers, so that two runs seconds apart can be compared character for character.
FIXED_TOOLS = {
    "free": "printf '%s\\n' '       total used free' 'Mem:   8000 2000 6000'",
    "df": "printf '%s\\n' 'Filesystem Size Used Avail Use% Mounted' '/dev/root 58G 30G 28G 52% /'",
    "ps": "exit 0",
    "swapon": "echo swap",
}


class HealthReport(CleanupFixture):
    HEALTH = SCRIPT.parent / "bot-health-check.sh"

    def _payload(self):
        sent = sorted(self.spy_dir.glob("curl-args-*"))
        self.assertEqual(len(sent), 1, "the health report was not sent exactly once")
        args = sent[0].read_bytes().decode().split("\0")
        sent[0].unlink()
        return args[args.index("-d") + 1]

    def _report(self):
        return json.loads(self._payload())["text"]

    # ── the same report as main ────────────────────────────────────────────
    def _main_script(self):
        data = MAIN_HEALTH.read_bytes()
        blob = hashlib.sha1(b"blob %d\0" % len(data) + data).hexdigest()
        self.assertTrue(blob.startswith(MAIN_HEALTH_BLOB), "the copy of main's script was edited")
        d = self.tmp / "main-scripts"
        (d / "lib").mkdir(parents=True)
        (d / "bot-health-check.sh").write_bytes(data)
        shutil.copy(SCRIPT.parent / "lib" / "config.sh", d / "lib" / "config.sh")
        return d / "bot-health-check.sh"

    def _layouts(self):
        logs, claims = self.tmp / "logs", self.state / "claims"

        def ordinary():
            for n in ("check-github.log", "git-pull.log", "dm-reply-1.log", "review-pr-2.log", "old.log.1.gz"):
                (logs / n).write_text("line\n" * 50)
            (logs / "sub").mkdir()
            (logs / "sub" / "nested.log").write_text("x" * 9000)
            for n in ("claimed-C1-1.txt", "claimed-gh-2.txt", "waiting-human-3.txt", "cooldown-4.txt"):
                (claims / n).write_text("")
            (claims / "deep").mkdir()
            (claims / "deep" / "claimed-deep.txt").write_text("")

        def empty():
            pass

        def many():
            for n in range(700):
                (logs / f"ws-bug-fix-issue-{n}.log").write_text("x" * (n % 7 * 1000))
            for n in range(520):
                (claims / f"claimed-C1-{n}.txt").write_text("")

        def spaces():
            for n in ("a b.log", " leading.log", "trailing .log", "tab\there.log"):
                (logs / n).write_text("x" * 5000)
            for n in ("claimed-a b.txt", "claimed- .txt", "not claimed.txt"):
                (claims / n).write_text("")

        return {"ordinary": ordinary, "empty": empty, "many files": many, "names with spaces": spaces}

    def _run_and_read(self, script):
        proc = self.run_cleanup(script=script)
        payload = self._payload()
        log = (self.tmp / "logs" / "bot-health-check.log").read_text()
        log = re.sub(r"(?m)^\[[^\]]*\] ", "", log)   # the date stamp at the start of each line
        return {"payload": payload, "log": log, "stderr": proc.stderr, "curl": self.calls("curl")}

    def test_report_and_payload_are_the_same_as_main_on_identical_folders(self):
        main = self._main_script()
        bin_dir = Path(self.env["PATH"].split(":")[0])
        for name, body in FIXED_TOOLS.items():
            (bin_dir / name).write_text("#!/bin/bash\n" + body + "\n")
            (bin_dir / name).chmod(0o755)
        logs = self.tmp / "logs"
        saved = self.tmp / "saved"
        for label, build in self._layouts().items():
            with self.subTest(layout=label):
                for d in (logs, self.state):
                    shutil.rmtree(d)
                (self.state / "claims").mkdir(parents=True)
                logs.mkdir()
                build()
                if saved.exists():
                    shutil.rmtree(saved)
                shutil.copytree(logs, saved / "logs", symlinks=True)
                shutil.copytree(self.state, saved / "state", symlinks=True)
                seen = {}
                for who, script in (("main", main), ("head", self.HEALTH)):
                    for d, name in ((logs, "logs"), (self.state, "state")):
                        shutil.rmtree(d)
                        shutil.copytree(saved / name, d, symlinks=True)
                    seen[who] = self._run_and_read(script)
                text = json.loads(seen["main"]["payload"])["text"]
                self.assertRegex(text, r"Logs: \S+ \(\d+ files\) \| Claims: \d+$")
                if label == "many files":
                    self.assertIn("Claim directory growing large: 520 files", text)
                    self.assertIn("Logs: ", text)
                self.assertEqual(seen["head"], seen["main"])

    # ── the three differences from main ────────────────────────────────────
    def test_nothing_is_deleted(self):
        logs = self.tmp / "logs"
        old = [logs / "dm-reply-1.log", logs / "review-pr-2.log", logs / "x.log.gz"]
        for f in old:
            f.write_text("x")
            self.set_age(f, 20 * 24)
        self.run_cleanup(script=self.HEALTH)
        self._report()
        for f in old:
            self.assertTrue(f.is_file(), f)
        self.assertEqual(self.rm_targets(), [])
        self.assertEqual(self.calls("git"), [])
        self.assert_rm_only_single_files()
        self.assertIn("=== Bot health check complete ===", (logs / "bot-health-check.log").read_text())

    def test_missing_claims_folder_is_reported_and_the_check_completes(self):
        shutil.rmtree(self.state / "claims")
        self.run_cleanup(script=self.HEALTH)
        self.assertRegex(self._report(), r"\| Claims: missing$")
        self.assertFalse((self.state / "claims").exists())
        log = (self.tmp / "logs" / "bot-health-check.log").read_text()
        self.assertIn("Claim files: missing", log)
        self.assertIn("=== Bot health check complete ===", log)

    def test_missing_state_folder_does_not_end_the_check(self):
        shutil.rmtree(self.state)
        self.run_cleanup(script=self.HEALTH)
        self.assertRegex(self._report(), r"\| Claims: missing$")

    def test_missing_log_folder_is_reported_and_the_check_completes(self):
        logs = self.tmp / "logs"
        shutil.rmtree(logs)
        proc = self.run_cleanup(script=self.HEALTH)
        text = self._report()
        self.assertEqual(text.count(f"Log folder missing: {logs}"), 1)
        self.assertIn("Logs: missing (0 files)", text)
        self.assertEqual(proc.stderr.count(f"log folder missing: {logs}"), 1)
        self.assertFalse(logs.exists(), "the script created the log folder")
        self.assertEqual(self.rm_targets(), [])

    @unittest.skipIf(os.geteuid() == 0, "root can write anywhere")
    def test_failed_log_write_is_said_once_on_stderr_and_in_the_report(self):
        logs = self.tmp / "logs"
        health_log = logs / "bot-health-check.log"
        for label in ("read-only folder", "read-only file"):
            with self.subTest(case=label):
                if label == "read-only folder":
                    logs.chmod(0o555)
                    self.addCleanup(logs.chmod, 0o755)
                else:
                    logs.chmod(0o755)
                    health_log.write_text("")
                    health_log.chmod(0o444)
                proc = self.run_cleanup(script=self.HEALTH)
                text = self._report()
                self.assertEqual(text.count(f"Log not writable: {health_log}"), 1, text)
                self.assertEqual(proc.stderr.count(f"log not writable: {health_log}"), 1, proc.stderr)
                self.assertEqual(health_log.read_text() if health_log.exists() else "", "")
                self.assertEqual(oct(logs.stat().st_mode & 0o777), "0o555" if label == "read-only folder" else "0o755")

    def test_no_warning_when_the_log_is_written(self):
        proc = self.run_cleanup(script=self.HEALTH)
        self.assertNotIn("not writable", self._report())
        self.assertEqual(proc.stderr, "")


class StaticChecks(unittest.TestCase):
    KEPT = '    rm -f -- "./$NAME" || exit 25'

    def _code(self, name):
        path = SCRIPT.parent / name
        return [l for l in path.read_text().splitlines() if not l.lstrip().startswith("#")]

    def test_cache_script_is_gone(self):
        self.assertFalse((SCRIPT.parent / "cleanup-caches.sh").exists())

    def test_no_broad_removal_and_every_rm_has_the_kept_shape(self):
        for name in ("clear-stale-locks.sh", "bot-health-check.sh", "cleanup-caches.sh"):
            if not (SCRIPT.parent / name).exists():
                continue
            code = self._code(name)
            text = "\n".join(code)
            for needle in ("rm -r", "rm -fr", "rm -R", "-exec rm", "-delete", "rmdir", "unlink", "shred",
                           "worktree remove", "worktree prune", "branch -D", "branch -d"):
                with self.subTest(script=name, needle=needle):
                    self.assertNotIn(needle, text)
            with self.subTest(script=name, check="rm shape"):
                rm_lines = [l for l in code if re.search(r"(^|[\s;&|(])rm(\s|$)", l)]
                self.assertEqual([l for l in rm_lines if l != self.KEPT], [])
            with self.subTest(script=name, check="no git"):
                self.assertFalse([l for l in code if re.search(r"(^|[\s;&|(])git\s", l)])

    def test_the_one_rm_sits_behind_the_held_folder_and_regular_file_checks(self):
        code = self._code("clear-stale-locks.sh")
        self.assertEqual(code.count(self.KEPT), 1)
        i = code.index(self.KEPT)
        self.assertEqual(code[i - 7:i + 3], [
            "  (",
            '    cd -P -- "$DIR" 2>/dev/null || exit 20',
            '    [ "$(pwd -P)" = "$DIR" ] || exit 21',
            '    all_real_folders "$DIR" || exit 22',
            '    [ . -ef "$DIR" ] || exit 23',
            'if [ ! -e "./$NAME" ] && [ ! -L "./$NAME" ]; then exit 1; fi'.rjust(64),
            '    [ -f "./$NAME" ] && [ ! -L "./$NAME" ] || exit 24',
            self.KEPT,
            '    [ ! -e "./$NAME" ] && [ ! -L "./$NAME" ] || exit 26',
            "  )",
        ])
        self.assertNotIn(self.KEPT, self._code("bot-health-check.sh"))

    def test_pinned_locations_are_literals_set_once_before_the_config_is_read(self):
        code = self._code("clear-stale-locks.sh")
        pins = [l for l in code if re.search(r"\bPIN_(LOCK_PREFIX|HEARTBEAT_DIR|CLAIMS_DIR)=", l)]
        self.assertEqual(pins, [
            'readonly PIN_LOCK_PREFIX="/tmp/slam-bot"',
            'readonly PIN_HEARTBEAT_DIR="/opt/slam-bot/state/heartbeats"',
            'readonly PIN_CLAIMS_DIR="/opt/slam-bot/state/claims"',
        ])
        source = next(i for i, l in enumerate(code) if "lib/config.sh" in l and "source" in l)
        self.assertLess(code.index(pins[-1]), source)
        check = next(i for i, l in enumerate(code) if l.startswith('if [ -n "$MISMATCH" ]'))
        first_loop = next(i for i, l in enumerate(code) if l.startswith("for LOCK in"))
        self.assertLess(source, check)
        self.assertLess(check, first_loop)

    def test_lock_prefix_is_quoted_wherever_it_is_used(self):
        for line in self._code("clear-stale-locks.sh"):
            for m in re.finditer(r"\$\{?LOCK_PREFIX", line):
                before = line[:m.start()]
                self.assertEqual(before.count('"') % 2, 1, line)


if __name__ == "__main__":
    unittest.main()
