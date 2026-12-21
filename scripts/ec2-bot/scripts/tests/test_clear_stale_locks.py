#!/usr/bin/env python3
"""Offline tests: the bot's cleanup scripts leave git worktrees, their folders,
their registrations and every branch alone.

Covers clear-stale-locks.sh, cleanup-caches.sh and bot-health-check.sh. Each
test builds a throwaway git repository with worktrees inside a temporary
folder and runs a script against it. `git`, `gh`, `rm`, `find` and `curl` are
replaced on PATH by spies that record every call (git and rm then run the real
tool; find runs only inside the fixture or on /tmp), and the tools that would
reach the real machine (npm, pip, sudo, journalctl, apt, systemctl, dmesg) by
stand-ins that only record. No network, no real `gh`. The only things created
outside the temporary folder are entries in /tmp under a unique per-test
prefix, removed after each test.

Set CLEAR_STALE_LOCKS_SCRIPT to run the same tests against another copy of the
scripts folder.
"""
import glob
import os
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

# Answers like the real tool for the two calls the old cleanup made: the rate
# limit, and `pr list --head <branch>` with the state set by set_pr().
GH_SPY = r"""#!/bin/bash
( IFS=$'\x1f'; printf 'gh\x1f%s\n' "$*" ) >> "$SPY_LOG"
if [ "$1" = "api" ]; then echo 5000; exit 0; fi
head=""
while [ $# -gt 0 ]; do
  [ "$1" = "--head" ] && head="$2"
  shift
done
key="$GH_FAKE_DIR/$(printf '%s' "$head" | tr '/' '%')"
[ -f "$key" ] && cat "$key"
exit 0
"""

RM_SPY = r"""#!/bin/bash
( IFS=$'\x1f'; printf 'rm\x1f%s\n' "$*" ) >> "$SPY_LOG"
exec "$REAL_RM" "$@"
"""

CURL_SPY = r"""#!/bin/bash
( IFS=$'\x1f'; printf 'curl\x1f%s\n' "$*" ) >> "$SPY_LOG"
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
        self.addCleanup(self._remove_tmp_markers)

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
        spies += [(n, NOOP_SPY) for n in ("npm", "pip", "sudo", "journalctl", "apt", "systemctl", "dmesg")]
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
            "DESK_WORKTREE_ROOT": str(self.desks),
            "BOT_WORKTREE_GLOBS": f"{self.bot}/slam-worktree-*",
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

    def _remove_tmp_markers(self):
        for p in glob.glob(f"/tmp/{self.prefix}-*"):
            if os.path.isdir(p) and not os.path.islink(p):
                shutil.rmtree(p, ignore_errors=True)
            else:
                os.unlink(p)

    # ── fixture helpers (real git, not recorded by the spies) ──────────────
    def git(self, *args, cwd=None):
        return subprocess.run(
            [REAL_GIT, *args], cwd=cwd or self.repo, env=self.env,
            text=True, capture_output=True, check=True,
        ).stdout

    def add_worktree(self, path, branch, age_hours=0.0, pr=None):
        path = Path(path)
        path.parent.mkdir(parents=True, exist_ok=True)
        self.git("worktree", "add", "-q", "-b", branch, str(path))
        if age_hours:
            self.set_age(path, age_hours)
        if pr:
            self.set_pr(branch, pr)
        return path

    def set_age(self, path, hours):
        t = time.time() - hours * 3600
        os.utime(path, (t, t))

    def add_branch(self, branch, pr=None):
        self.git("branch", branch)
        if pr:
            self.set_pr(branch, pr)

    def set_pr(self, branch, state):
        (self.gh_dir / branch.replace("/", "%")).write_text(state)

    # ── run and inspect ────────────────────────────────────────────────────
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

    def mutations(self):
        """Every destructive call the script made on git or on a worktree folder."""
        found = []
        for args in self.calls("git"):
            text = " ".join(args)
            if " ".join(args[:2]) in ("worktree remove", "worktree prune", "worktree move"):
                found.append("git " + text)
            elif args[:1] == ["branch"] and any(a in ("-D", "-d", "--delete", "-m", "-M") for a in args):
                found.append("git " + text)
            elif args[:1] in (["update-ref"], ["prune"], ["reflog"]):
                found.append("git " + text)
            elif "gc" in args:
                found.append("git " + text)
        roots = (self.repo, self.desks, self.bot, self.other, f"/tmp/{self.prefix}-worktree")
        for args in self.calls("rm"):
            for a in args:
                if not a.startswith("-") and any(a.startswith(str(r)) for r in roots):
                    found.append(f"rm {a}")
        for args in self.calls("find"):
            if "-delete" in args and any(str(a).startswith(str(r)) for a in args[:1] for r in roots):
                found.append("find " + " ".join(args))
        return sorted(found)

    def branches(self):
        return set(self.git("for-each-ref", "--format=%(refname:short)", "refs/heads/").split())

    def recorded_paths(self):
        return [
            line[len("worktree "):]
            for line in self.git("worktree", "list", "--porcelain").splitlines()
            if line.startswith("worktree ")
        ]


class ClearStaleLocksLeavesGitAlone(CleanupFixture):
    def _everything(self):
        """Bot-owned controls the old script removed, plus desk and other items."""
        self.kept = [
            self.add_worktree(self.bot / "slam-worktree-merged", "feat/bot-merged", age_hours=3, pr="MERGED"),
            self.add_worktree(self.bot / "slam-worktree-closed", "feat/bot-closed", age_hours=30, pr="CLOSED"),
            self.add_worktree(self.bot / "slam-worktree-old", "fix/bot-old", age_hours=30),
            self.add_worktree(self.desk_wt / "closed", "fix/desk-closed", age_hours=30, pr="CLOSED"),
            self.add_worktree(self.desk_wt / "old", "fix/desk-old", age_hours=30),
            self.add_worktree(self.other / "someone", "chore/someone", age_hours=30, pr="MERGED"),
        ]
        self.missing = self.add_worktree(self.bot / "slam-worktree-killed", "feat/bot-killed")
        shutil.rmtree(self.missing)
        self.add_branch("bot/leftover")
        self.add_branch("feat/general-pr-123-20261220-101500", pr="MERGED")
        self.add_branch("fix/orphan", pr="CLOSED")
        self.stale_tmp = Path(f"/tmp/{self.prefix}-worktree-stale")
        self.stale_tmp.mkdir()
        (self.stale_tmp / "junk").write_text("x")
        t = time.time() - 3600
        os.utime(self.stale_tmp, (t, t))

    def test_bot_and_desk_worktrees_branches_and_records_survive_two_passes(self):
        self._everything()
        branches = self.branches()
        records = self.recorded_paths()
        self.assertEqual(len(branches), 11)
        self.assertEqual(len(records), 8)
        for n in (1, 2):
            with self.subTest(run=n):
                self.run_cleanup()
                self.assertEqual(self.mutations(), [])
                self.assertEqual(self.calls("gh"), [])
                self.assertEqual(self.branches(), branches)
                self.assertEqual(self.recorded_paths(), records)
                for wt in self.kept:
                    self.assertTrue((wt / "f.txt").is_file(), wt)
                self.assertTrue((self.stale_tmp / "junk").is_file())

    def test_no_git_command_at_all_and_no_marker_or_lock_left_in_tmp(self):
        self._everything()
        self.run_cleanup()
        self.assertEqual(self.calls("git"), [])
        self.assertEqual(
            sorted(glob.glob(f"/tmp/{self.prefix}-*")), [str(self.stale_tmp)],
        )

    def test_unrelated_cleanup_still_happens(self):
        dead = subprocess.Popen(["true"])
        dead.wait()
        lock = Path(self.env["LOCK_PREFIX"] + "-some-job.lock")
        lock.write_text(str(dead.pid))
        live_lock = Path(self.env["LOCK_PREFIX"] + "-live-job.lock")
        live_lock.write_text(str(os.getpid()))
        active = self.tmp / "active"
        self.env["ACTIVE_DIR"] = str(active)
        agent = active / f"agent-{dead.pid}"
        agent.mkdir(parents=True)
        archived = active / "_archived" / "agent-1"
        archived.mkdir(parents=True)
        t = time.time() - 2 * 3600
        os.utime(archived, (t, t))
        claims = self.state / "claims"
        old_claim = claims / "claimed-1.txt"
        old_claim.write_text("")
        t = time.time() - 25 * 3600
        os.utime(old_claim, (t, t))
        new_claim = claims / "claimed-2.txt"
        new_claim.write_text("")
        heartbeat = self.state / "heartbeats" / f"heartbeat-{dead.pid}.txt"
        heartbeat.parent.mkdir(exist_ok=True)
        heartbeat.write_text("")

        self.run_cleanup()

        self.assertFalse(lock.exists(), "stale lock of a dead process was kept")
        self.assertTrue(live_lock.exists())
        self.assertFalse(agent.exists(), "agent folder of a dead process was kept")
        self.assertFalse(archived.exists(), "expired archived agent folder was kept")
        self.assertFalse(old_claim.exists(), "day-old claim file was kept")
        self.assertTrue(new_claim.exists())
        self.assertFalse(heartbeat.exists())
        self.assertIn("Removed stale lock for some-job", (self.tmp / "logs" / "lock-cleanup.log").read_text())


class CleanupCachesLeavesGitAlone(CleanupFixture):
    def _fixture_a_gc_would_damage(self):
        """A repository where every gc expiry has already passed."""
        for key in ("gc.worktreePruneExpire", "gc.pruneExpire", "gc.reflogExpire", "gc.reflogExpireUnreachable"):
            self.git("config", key, "now")
        self.missing = self.add_worktree(self.desk_wt / "gone", "fix/desk-gone")
        shutil.rmtree(self.missing)
        # A commit only the reflog remembers, and one nothing refers to.
        (self.repo / "f.txt").write_text("draft\n")
        self.git("commit", "-q", "-am", "draft")
        self.reflog_only = self.git("rev-parse", "HEAD").strip()
        self.git("reset", "-q", "--hard", "HEAD~1")
        self.unreachable = self.git("commit-tree", "-m", "loose", "HEAD^{tree}", "-p", "HEAD").strip()
        self.reflog = self.git("reflog", "show", "main")
        self.assertIn(self.reflog_only[:7], self.reflog)

    def _has_object(self, sha):
        return subprocess.run(
            [REAL_GIT, "cat-file", "-e", sha], cwd=self.repo, env=self.env, capture_output=True,
        ).returncode == 0

    def test_runs_no_git_command_and_everything_a_gc_would_drop_survives(self):
        self._fixture_a_gc_would_damage()
        branches = self.branches()
        for n in (1, 2):
            with self.subTest(run=n):
                self.run_cleanup(script=SCRIPT.parent / "cleanup-caches.sh")
                self.assertEqual(self.calls("git"), [])
                self.assertEqual(self.calls("gh"), [])
                self.assertEqual(self.mutations(), [])
                self.assertIn(str(self.missing), self.recorded_paths())
                self.assertTrue(self._has_object(self.unreachable), "unreachable commit was pruned")
                self.assertTrue(self._has_object(self.reflog_only), "reflog-only commit was pruned")
                self.assertEqual(self.git("reflog", "show", "main"), self.reflog)
                self.assertEqual(self.branches(), branches)

    def test_control_a_gc_drops_all_three(self):
        # Shows the fixture bites: a plain gc loses the registration, the
        # unreachable commit and the reflog entry.
        self._fixture_a_gc_would_damage()
        self.git("gc")
        self.assertNotIn(str(self.missing), self.recorded_paths())
        self.assertFalse(self._has_object(self.unreachable))
        self.assertNotEqual(self.git("reflog", "show", "main"), self.reflog)

    def test_unrelated_cache_cleanup_still_happens(self):
        cache = Path(self.env["HOME"]) / ".cache" / "pnpm"
        cache.mkdir(parents=True)
        (cache / "blob").write_text("x")
        proc = self.run_cleanup(script=SCRIPT.parent / "cleanup-caches.sh")
        self.assertFalse(cache.exists())
        self.assertTrue(proc.stdout.strip().isdigit())
        self.assertIn("Cleanup complete", (self.tmp / "logs" / "cleanup-caches.log").read_text())


class HealthCheckLeavesGitAlone(CleanupFixture):
    def test_agent_worktrees_folders_and_records_survive_two_passes(self):
        parent = self.repo / ".claude" / "worktrees"
        old = self.add_worktree(parent / "agent-old", "worktree-agent-old", age_hours=72)
        spaced = self.add_worktree(parent / "agent with space", "worktree-agent-space", age_hours=72)
        unregistered = parent / "not-registered"
        unregistered.mkdir()
        (unregistered / "notes.txt").write_text("x")
        self.set_age(unregistered, 72)
        gone = self.add_worktree(self.desk_wt / "gone", "fix/desk-gone")
        shutil.rmtree(gone)
        records = self.recorded_paths()
        branches = self.branches()
        for n in (1, 2):
            with self.subTest(run=n):
                self.run_cleanup(script=SCRIPT.parent / "bot-health-check.sh")
                self.assertEqual(self.mutations(), [])
                self.assertEqual(self.calls("git"), [])
                self.assertEqual(self.calls("gh"), [])
                self.assertEqual(self.recorded_paths(), records)
                self.assertEqual(self.branches(), branches)
                self.assertTrue((old / "f.txt").is_file())
                self.assertTrue((spaced / "f.txt").is_file())
                self.assertTrue((unregistered / "notes.txt").is_file())

    def test_unrelated_health_work_still_happens(self):
        logs = self.tmp / "logs"
        old_log = logs / "dm-reply-1.log"
        old_log.write_text("x")
        t = time.time() - 8 * 86400
        os.utime(old_log, (t, t))
        self.run_cleanup(script=SCRIPT.parent / "bot-health-check.sh")
        self.assertFalse(old_log.exists(), "week-old per-message log was kept")
        text = (logs / "bot-health-check.log").read_text()
        self.assertIn("=== Bot health check complete ===", text)
        self.assertEqual(len(self.calls("curl")), 1, "the health report was not sent")


class ScriptsContainNoDestructiveGitCommand(unittest.TestCase):
    def test_static_check(self):
        for name in ("clear-stale-locks.sh", "cleanup-caches.sh", "bot-health-check.sh"):
            text = (SCRIPT.parent / name).read_text()
            for needle in ("worktree remove", "worktree prune", "branch -D", "branch -d"):
                with self.subTest(script=name, needle=needle):
                    self.assertNotIn(needle, text)
            code = [line for line in text.splitlines() if not line.lstrip().startswith("#")]
            with self.subTest(script=name, needle="git"):
                self.assertFalse([line for line in code if "git " in line and "github" not in line.lower()], name)


if __name__ == "__main__":
    unittest.main()
