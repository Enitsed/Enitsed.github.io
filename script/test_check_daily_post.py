from contextlib import redirect_stdout
from datetime import datetime, timezone
from io import StringIO
import json
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch

import check_daily_post as monitor


DAY = "2026-12-26"
POST = monitor.Post(DAY, "example-post")
DATE_RANGE = "2026-12-20 through 2026-12-26 KST"


def index(*posts):
    return json.dumps([{"date": post.day, "url": post.path} for post in posts]).encode()


def html(post):
    return (
        f'<link href="{monitor.SITE}{post.path}" rel="canonical">'
        '<article class="post section">Example</article>'
    ).encode()


class PublicationTests(unittest.TestCase):
    def test_kst_day_boundary_and_publish_hour(self):
        cases = [
            (datetime(2026, 12, 25, 14, 59, tzinfo=timezone.utc), "2026-12-25"),
            (datetime(2026, 12, 25, 15, 0, tzinfo=timezone.utc), "2026-12-25"),
            (datetime(2026, 12, 25, 22, 59, tzinfo=timezone.utc), "2026-12-25"),
            (datetime(2026, 12, 25, 23, 0, tzinfo=timezone.utc), DAY),
            (datetime(2026, 12, 26, 0, 37, tzinfo=timezone.utc), DAY),
        ]
        for instant, last in cases:
            with self.subTest(instant=instant):
                days = monitor.expected_days(instant)
                self.assertEqual(len(days), 7)
                self.assertEqual(days[-1], last)
        self.assertEqual(days[0], "2026-12-20")

    def test_read_tracked_post_files_from_git_tree(self):
        listing = (
            b"100644 blob hash\t_posts/2026-12-26-example-post.md\0"
            b"100644 blob hash\t_posts/2026-12-25-another.md\0"
            b"100644 blob hash\t_posts/2026-12-26-feed[1].md\0"
            b"120000 blob hash\t_posts/2026-12-26-link.md\0"
            b"100644 blob hash\t_posts/subfolder/2026-12-26-example.md\0"
        )
        with patch.object(monitor.subprocess, "run", return_value=Mock(stdout=listing)) as run:
            self.assertEqual(monitor.read_master_posts([DAY]), [POST])
        self.assertEqual(run.call_args.args[0], ["git", "ls-tree", "-rz", "HEAD", "--", "_posts"])

    def test_all_posts_on_same_day_are_checked(self):
        second = monitor.Post(DAY, "second-post")
        responses = {monitor.INDEX_PATH: index(POST, second), POST.path: html(POST), second.path: html(second)}
        self.assertEqual(monitor.check_public([POST, second], DATE_RANGE, responses.__getitem__), [])

    def test_wrong_index_date_and_soft_404_are_separate_failures(self):
        wrong_date = monitor.Post("2026-12-25", POST.slug)
        responses = {monitor.INDEX_PATH: index(wrong_date), POST.path: b"<article>Not found</article>"}
        failures = monitor.check_public([POST], DATE_RANGE, responses.__getitem__)
        self.assertEqual(len(failures), 2)
        self.assertIn("Search index missing", failures[0])
        self.assertIn("HTTP 200 without the Jekyll post article", failures[1])

    def test_wrong_canonical_is_detected(self):
        wrong_page = monitor.Post(DAY, "different-post")
        with self.assertRaisesRegex(monitor.PublicCheckError, "expected canonical URL"):
            monitor.verify_page(POST, lambda path: html(wrong_page))

    def test_stale_index_and_missing_page_can_recover(self):
        fetch = Mock(side_effect=[index(), monitor.PublicCheckError("HTTP 404"), index(POST), html(POST)])
        sleep = Mock()
        with redirect_stdout(StringIO()):
            self.assertEqual(monitor.retry_public([POST], DATE_RANGE, fetch, sleep), [])
        sleep.assert_called_once_with(30)

    def test_retries_stop_and_preserve_final_distinct_failures(self):
        fetch = Mock(side_effect=[b"invalid json", monitor.PublicCheckError("network request timed out")] * 3)
        sleep = Mock()
        with redirect_stdout(StringIO()):
            failures = monitor.retry_public([POST], DATE_RANGE, fetch, sleep)
        self.assertEqual(fetch.call_count, 6)
        self.assertEqual([call.args[0] for call in sleep.call_args_list], [30, 60])
        self.assertIn("invalid JSON", failures[0])
        self.assertIn("network request timed out", failures[1])

    def test_fetch_does_not_follow_redirect_or_render_response_data(self):
        with patch.object(monitor.subprocess, "run") as run:
            run.return_value = subprocess.CompletedProcess([], 0, b"::error::external body\n302", b"")
            with self.assertRaisesRegex(monitor.PublicCheckError, r"^HTTP 302$"):
                monitor.fetch(POST.path)
            args = run.call_args.args[0]
            self.assertEqual(args[:2], ["curl", "--disable"])
            self.assertEqual(args[-1], monitor.SITE + POST.path)
            self.assertNotIn("--location", args)
            with self.assertRaisesRegex(monitor.PublicCheckError, "unexpected public path"):
                monitor.fetch("//elsewhere.example/blog/example-post/")
            run.assert_called_once()

    def test_missing_master_day_fails_and_writes_actions_summary(self):
        with TemporaryDirectory() as directory:
            summary = Path(directory) / "summary.md"
            with (
                patch.dict(os.environ, {"GITHUB_STEP_SUMMARY": str(summary)}),
                patch.object(monitor, "expected_days", return_value=["2026-12-25", DAY]),
                patch.object(monitor, "read_master_posts", return_value=[POST]),
                patch.object(monitor, "retry_public", return_value=[]),
                redirect_stdout(StringIO()) as output,
            ):
                self.assertEqual(monitor.main(), 1)
            self.assertIn("::error::2026-12-25 KST — No daily post tracked in master", output.getvalue())
            self.assertIn("2026-12-25 KST — No daily post tracked in master", summary.read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()
