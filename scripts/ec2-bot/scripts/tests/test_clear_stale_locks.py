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

# Records the call, then runs the real rm only if every path is in the fixture.
RM_SPY = r"""#!/bin/bash
( IFS=$'\x1f'; printf 'rm\x1f%s\n' "$*" ) >> "$SPY_LOG"
for a in "$@"; do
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
                  self.state / "claims",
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

    def stub_config_copy(self, name="clear-stale-locks.sh"):
        """A copy of a script beside a config.sh that sets no defaults, so a
        setting given as empty stays empty."""
        d = self.tmp / "stub-scripts"
        (d / "lib").mkdir(parents=True, exist_ok=True)
        shutil.copy(SCRIPT.parent / name, d / name)
        (d / "lib" / "config.sh").write_text("# stub: every setting comes from the environment as given\n")
        return d / name

    def run_cleanup(self, cwd=None, script=SCRIPT):
        self.spy_log.write_text("")
        proc = subprocess.run(
            ["bash", str(script)], cwd=cwd or self.tmp, env=self.env,
            text=True, capture_output=True, timeout=120,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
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
        self.run_cleanup()
        self.assertIn("held", self.branches())
        self.assertEqual(self.rm_targets(), [])

    def test_loss_5_claims_folder_overlapping_refs(self):
        self.loose_ref("claimed-1.txt", age_hours=30)
        self.loose_ref("waiting-human-old.txt", age_hours=8 * 24)
        self.env["CLAIMS_DIR"] = str(self.repo / ".git" / "refs" / "heads")
        self.run_cleanup()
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
        self.heartbeats.mkdir()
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

    def test_link_at_a_lock_path_is_left_and_so_is_its_target(self):
        target = self.elsewhere / "someone-elses.txt"
        target.write_text(str(self.dead_pid()))
        self.set_age(target, 1)
        lock = self._lock("linked")
        lock.symlink_to(target)
        self.run_cleanup()
        self.assertTrue(lock.is_symlink())
        self.assertTrue(target.is_file())
        self.assertEqual(self.rm_targets(), [])

    def test_folder_at_a_lock_path_is_left(self):
        lock = self._lock("folder")
        lock.mkdir()
        (lock / "inside.txt").write_text("x")
        self.set_age(lock, 1)
        self.run_cleanup()
        self.assertTrue((lock / "inside.txt").is_file())
        self.assertEqual(self.rm_targets(), [])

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
        self.run_cleanup()
        self.assertTrue(link.is_symlink())
        self.assertTrue(target.is_file())
        self.assertTrue((folder / "inside.txt").is_file())
        self.assertEqual(self.rm_targets(), [str(self._lock("job"))])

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
        self.run_cleanup()
        self.assertTrue((self.claims / "waiting-human-7.txt").is_symlink())
        self.assertTrue(target.is_file())
        self.assertTrue((folder / "inside.txt").is_file())
        self.assertEqual(self.rm_targets(), [])

    # ── empty settings ─────────────────────────────────────────────────────
    def test_nothing_is_removed_when_a_setting_is_empty(self):
        script = self.stub_config_copy()
        pid = self.dead_pid()
        base = dict(self.env, LOGFILE="", IDLE_THRESHOLD_MIN="5", TRIAGE_MIN_AGE="10", HARD_CAP_MIN="45",
                    HEARTBEAT_DIR=str(self.heartbeats), CLAIMS_DIR=str(self.claims), ACTIVE_DIR="",
                    WORKSPACES_DIR="", BOT_NAME="bot")
        cwd = self.tmp / "cwd"
        cwd.mkdir()
        (cwd / "-job.lock").write_text(str(pid))
        (cwd / f"heartbeat-{pid}.txt").write_text("")
        (cwd / "waiting-human-7.txt").write_text("")
        self._human_reply(7)
        for empty in ("LOCK_PREFIX", "HEARTBEAT_DIR", "CLAIMS_DIR"):
            with self.subTest(empty=empty):
                self.env = dict(base, **{empty: ""})
                lock = self._lock("job")
                if empty != "LOCK_PREFIX":
                    lock.write_text(str(pid))
                self.run_cleanup(cwd=cwd, script=script)
                targets = self.rm_targets()
                self.assertTrue(all(t.startswith(str(self.tmp / "locks")) for t in targets), targets)
                if empty == "HEARTBEAT_DIR":
                    self.assertEqual(targets, [str(lock)])
                for name in ("-job.lock", f"heartbeat-{pid}.txt", "waiting-human-7.txt"):
                    self.assertTrue((cwd / name).is_file(), name)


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


class HealthReport(CleanupFixture):
    def _report(self):
        sent = sorted(self.spy_dir.glob("curl-args-*"))
        self.assertEqual(len(sent), 1, "the health report was not sent exactly once")
        args = sent[0].read_bytes().decode().split("\0")
        sent[0].unlink()
        return json.loads(args[args.index("-d") + 1])["text"]

    def test_report_is_sent_with_the_numbers_for_what_accumulates(self):
        active = self.tmp / "active"
        self.env["ACTIVE_DIR"] = str(active)
        for name in ("agent-1", "agent-2", "_archived/agent-3"):
            (active / name).mkdir(parents=True)
            (active / name / "stream.log").write_text("x" * 5000)
        (active / "README.md").write_text("x")
        for name in ("claimed-a.txt", "claimed-b.txt", "waiting-human-1.txt"):
            (self.state / "claims" / name).write_text("")
        old_log = self.tmp / "logs" / "dm-reply-1.log"
        old_log.write_text("x")
        self.set_age(old_log, 9 * 24)

        self.run_cleanup(script=SCRIPT.parent / "bot-health-check.sh")

        text = self._report()
        self.assertIn("Bot Health Check", text)
        self.assertRegex(text, r"Memory: \d+% \| Disk: \d+%")
        self.assertRegex(text, r"Agent folders: 2 entries, \d+K")
        self.assertRegex(text, r"Archived agents: 1 entries, \d+K")
        self.assertRegex(text, r"Claims folder: 3 entries, \d+K")
        self.assertRegex(text, r"State folder: 1 entries, \d+K")
        self.assertRegex(text, r"Bot temp files in /tmp: \d+ entries, \d+K")
        self.assertRegex(text, r"Log folder: \d+ entries, \d+K")
        self.assertTrue(old_log.is_file(), "an old log was deleted")
        self.assertEqual(self.rm_targets(), [])
        self.assert_rm_only_single_files()
        log = (self.tmp / "logs" / "bot-health-check.log").read_text()
        self.assertIn("Accumulating: Agent folders: 2 entries", log)
        self.assertIn("=== Bot health check complete ===", log)

    def test_missing_agent_folder_reads_missing(self):
        self.env["ACTIVE_DIR"] = str(self.tmp / "no-such-folder")
        self.run_cleanup(script=SCRIPT.parent / "bot-health-check.sh")
        text = self._report()
        self.assertIn("Agent folders: missing", text)
        self.assertIn("Archived agents: missing", text)

    def test_linked_root_counts_the_same_as_the_direct_path(self):
        real = self.tmp / "real-active"
        (real / "agent-1").mkdir(parents=True)
        (real / "agent-1" / "stream.log").write_text("x" * 5000)
        link = self.tmp / "active-link"
        link.symlink_to(real)
        seen = {}
        for label, path in (("direct", real), ("linked", link)):
            self.env["ACTIVE_DIR"] = str(path)
            self.run_cleanup(script=SCRIPT.parent / "bot-health-check.sh")
            seen[label] = re.search(r"Agent folders: ([^|]+) \|", self._report()).group(1)
        self.assertRegex(seen["direct"], r"^1 entries, [1-9]\d*K$")
        self.assertEqual(seen["linked"], seen["direct"])

    def test_links_inside_a_counted_folder_are_not_followed(self):
        big = self.tmp / "big-elsewhere"
        big.mkdir()
        (big / "blob").write_text("x" * 400000)
        (self.state / "claims" / "claimed-link.txt").symlink_to(big)
        self.run_cleanup(script=SCRIPT.parent / "bot-health-check.sh")
        entries, size = re.search(r"Claims folder: (\d+) entries, (\d+)K", self._report()).groups()
        self.assertEqual(entries, "1")
        self.assertLess(int(size), 100)

    def test_missing_claims_folder_is_reported_and_the_check_completes(self):
        shutil.rmtree(self.state / "claims")
        self.run_cleanup(script=SCRIPT.parent / "bot-health-check.sh")
        text = self._report()
        self.assertIn("Claims folder: missing", text)
        self.assertIn("Claims: missing", text)
        self.assertFalse((self.state / "claims").exists())
        self.assertIn("=== Bot health check complete ===", (self.tmp / "logs" / "bot-health-check.log").read_text())

    def test_missing_state_folder_is_reported_and_the_check_completes(self):
        shutil.rmtree(self.state)
        self.run_cleanup(script=SCRIPT.parent / "bot-health-check.sh")
        text = self._report()
        self.assertIn("State folder: missing", text)
        self.assertIn("Claims folder: missing", text)

    def test_missing_log_folder_is_reported_and_the_check_completes(self):
        logs = self.tmp / "logs"
        shutil.rmtree(logs)
        proc = self.run_cleanup(script=SCRIPT.parent / "bot-health-check.sh")
        text = self._report()
        self.assertIn(f"Log folder missing: {logs}", text)
        self.assertIn("Log folder: missing", text)
        self.assertEqual(text.count("Log folder missing"), 1)
        self.assertIn(f"log folder missing: {logs}", proc.stderr)
        self.assertFalse(logs.exists(), "the script created the log folder")
        self.assertEqual(self.rm_targets(), [])


    # ── one way of counting ────────────────────────────────────────────────
    def _fields(self, text):
        return {k: re.search(k + r": ([^|\n]+?)(?: \||\n|$)", text).group(1)
                for k in ("Logs", "Claims", "Log folder", "Claims folder")}

    def test_linked_log_and_claims_folders_count_the_same_as_direct(self):
        logs = self.tmp / "logs"
        (logs / "a.log").write_text("x" * 5000)
        (logs / "b.log").write_text("x" * 5000)
        (self.state / "claims" / "claimed-C123-123.456.txt").write_text("")
        health_log = logs / "bot-health-check.log"
        seen = {}
        for label in ("direct", "linked"):
            if label == "linked":
                for name, real in (("logs-link", logs), ("claims-link", self.state / "claims")):
                    (self.tmp / name).symlink_to(real)
                self.env["BOT_LOG_DIR"] = str(self.tmp / "logs-link")
                self.env["CLAIMS_DIR"] = str(self.tmp / "claims-link")
            health_log.write_text("")
            self.run_cleanup(script=SCRIPT.parent / "bot-health-check.sh")
            seen[label] = self._fields(self._report())
        self.assertRegex(seen["direct"]["Logs"], r"^3 entries, [1-9]\d*K$")
        self.assertEqual(seen["direct"]["Log folder"], seen["direct"]["Logs"])
        self.assertEqual(seen["direct"]["Claims"], "1")
        self.assertRegex(seen["direct"]["Claims folder"], r"^1 entries, ")
        self.assertEqual(seen["linked"], seen["direct"])

    def test_a_name_with_a_newline_counts_once(self):
        claims = self.state / "claims"
        (claims / "claimed-a\nb.txt").write_text("")
        (claims / "claimed-two words.txt").write_text("")
        self.run_cleanup(script=SCRIPT.parent / "bot-health-check.sh")
        fields = self._fields(self._report())
        self.assertEqual(fields["Claims"], "2")
        self.assertRegex(fields["Claims folder"], r"^2 entries, ")

    @unittest.skipIf(os.geteuid() == 0, "root can list any folder")
    def test_unreadable_folder_reads_unreadable(self):
        claims = self.state / "claims"
        (claims / "claimed-a.txt").write_text("")
        claims.chmod(0)
        self.addCleanup(claims.chmod, 0o755)
        self.run_cleanup(script=SCRIPT.parent / "bot-health-check.sh")
        fields = self._fields(self._report())
        self.assertEqual(fields["Claims"], "unreadable")
        self.assertEqual(fields["Claims folder"], "unreadable")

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
                proc = self.run_cleanup(script=SCRIPT.parent / "bot-health-check.sh")
                text = self._report()
                self.assertEqual(text.count(f"Log not writable: {health_log}"), 1, text)
                self.assertEqual(proc.stderr.count(f"log not writable: {health_log}"), 1, proc.stderr)
                self.assertEqual(health_log.read_text() if health_log.exists() else "", "")
                self.assertEqual(oct(logs.stat().st_mode & 0o777), "0o555" if label == "read-only folder" else "0o755")

    def test_no_warning_when_the_log_is_written(self):
        proc = self.run_cleanup(script=SCRIPT.parent / "bot-health-check.sh")
        self.assertNotIn("not writable", self._report())
        self.assertNotIn("not writable", proc.stderr)


class StaticChecks(unittest.TestCase):
    KEPT = '  rm -f -- "$2"'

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

    def test_the_one_rm_sits_behind_the_regular_file_and_empty_checks(self):
        code = self._code("clear-stale-locks.sh")
        self.assertEqual(code.count(self.KEPT), 1)
        i = code.index(self.KEPT)
        self.assertEqual(code[i - 3:i + 2], [
            "remove_bot_file() {",
            '  [ -n "$1" ] && [ -n "$2" ] || return 0',
            '  [ -f "$2" ] && [ ! -L "$2" ] || return 0',
            self.KEPT,
            "}",
        ])
        self.assertNotIn(self.KEPT, self._code("bot-health-check.sh"))

    def test_lock_prefix_is_quoted_wherever_it_is_used(self):
        for line in self._code("clear-stale-locks.sh"):
            for m in re.finditer(r"\$\{?LOCK_PREFIX", line):
                before = line[:m.start()]
                self.assertEqual(before.count('"') % 2, 1, line)


if __name__ == "__main__":
    unittest.main()
