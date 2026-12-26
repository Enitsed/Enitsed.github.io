"""Check the recent daily posts in master and on the public Jekyll site."""

from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from html.parser import HTMLParser
import json
import os
from pathlib import Path
import re
import subprocess
import time


KST = timezone(timedelta(hours=9), "KST")
WINDOW_DAYS = 7
PUBLISH_HOUR_KST = 8
RETRY_DELAYS = (30, 60)
SITE = "https://enitsed.github.io"
INDEX_PATH = "/blog/search.json"
# Source filenames and /blog/:title/ in _config.yml define the expected public URLs.
SLUG = r"[a-z0-9]+(?:-[a-z0-9]+)*"
POST_FILE = re.compile(rf"_posts/([0-9]{{4}}-[0-9]{{2}}-[0-9]{{2}})-({SLUG})\.md")
POST_PATH = re.compile(rf"/blog/{SLUG}/")


@dataclass(frozen=True)
class Post:
    day: str
    slug: str

    @property
    def path(self):
        return f"/blog/{self.slug}/"


class PublicCheckError(Exception):
    pass


def expected_days(now):
    local = now.astimezone(KST)
    last = local.date()
    if local.hour < PUBLISH_HOUR_KST:
        last -= timedelta(days=1)
    return [(last - timedelta(days=offset)).isoformat() for offset in reversed(range(WINDOW_DAYS))]


def read_master_posts(days):
    tree = subprocess.run(
        ["git", "ls-tree", "-rz", "HEAD", "--", "_posts"],
        cwd=Path(__file__).resolve().parent.parent,
        capture_output=True, check=True, timeout=10,
    ).stdout
    posts = []
    for entry in tree.split(b"\0"):
        metadata, _, name = entry.partition(b"\t")
        if not metadata.startswith((b"100644 blob ", b"100755 blob ")):
            continue
        match = POST_FILE.fullmatch(name.decode("utf-8", "replace"))
        if match and match[1] in days:
            posts.append(Post(*match.groups()))
    return posts


def fetch(path):
    if path != INDEX_PATH and not POST_PATH.fullmatch(path):
        raise PublicCheckError("unexpected public path")
    try:
        # Disable curlrc and do not follow redirects. Only fetch fixed-origin HTTPS paths.
        response = subprocess.run(
            ["curl", "--disable", "--silent", "--show-error", "--proto", "=https",
             "--connect-timeout", "5", "--max-time", "10", "--max-filesize", "2000000",
             "--header", "Cache-Control: no-cache", "--write-out", "\n%{http_code}", SITE + path],
            capture_output=True, timeout=12,
        )
    except subprocess.TimeoutExpired:
        raise PublicCheckError("network request timed out") from None
    except OSError:
        raise PublicCheckError("could not start curl") from None

    if response.returncode == 63:
        raise PublicCheckError("response exceeds 2 MB")
    if response.returncode == 28:
        raise PublicCheckError("network request timed out")
    if response.returncode:
        raise PublicCheckError(f"network request failed (curl exit {response.returncode})")
    body, _, status = response.stdout.rpartition(b"\n")
    if not re.fullmatch(rb"[1-5][0-9]{2}", status):
        raise PublicCheckError("no valid HTTP status")
    if status != b"200":
        raise PublicCheckError(f"HTTP {status.decode('ascii')}")
    return body


def published_entries(fetch_page):
    try:
        index = json.loads(fetch_page(INDEX_PATH))
    except (ValueError, RecursionError):
        raise PublicCheckError("invalid JSON") from None
    if not isinstance(index, list) or any(
        not isinstance(entry, dict)
        or not isinstance(entry.get("date"), str)
        or not isinstance(entry.get("url"), str)
        for entry in index
    ):
        raise PublicCheckError("invalid search index entries")
    return {(entry["date"], entry["url"]) for entry in index}


class PostPage(HTMLParser):
    def __init__(self):
        super().__init__()
        self.has_article = False
        self.canonicals = []

    def handle_starttag(self, tag, attrs):
        attributes = dict(attrs)
        if tag == "article" and "post" in (attributes.get("class") or "").split():
            self.has_article = True
        if tag == "link" and "canonical" in (attributes.get("rel") or "").lower().split():
            self.canonicals.append(attributes.get("href"))


def verify_page(post, fetch_page):
    html = fetch_page(post.path)
    page = PostPage()
    try:
        page.feed(html.decode("utf-8"))
        page.close()
    except (ValueError, AssertionError, RecursionError):
        raise PublicCheckError("invalid post HTML") from None
    if not page.has_article:
        raise PublicCheckError("HTTP 200 without the Jekyll post article")
    if page.canonicals != [SITE + post.path]:
        raise PublicCheckError("HTTP 200 without the expected canonical URL")


def check_public(posts, date_range, fetch_page):
    failures = []
    try:
        entries = published_entries(fetch_page)
    except PublicCheckError as error:
        entries = None
        failures.append(f"{date_range} — Search index {INDEX_PATH} unavailable: {error}")
    for post in posts:
        if entries is not None and (post.day, post.path) not in entries:
            failures.append(f"{post.day} KST — Search index missing the date and URL pair for {post.path}")
        try:
            verify_page(post, fetch_page)
        except PublicCheckError as error:
            failures.append(f"{post.day} KST — Published page {post.path}: {error}")
    return failures


def retry_public(posts, date_range, fetch_page=fetch, sleep=time.sleep):
    for delay in (*RETRY_DELAYS, 0):
        failures = check_public(posts, date_range, fetch_page)
        if not failures or not delay:
            return failures
        print(f"{len(failures)} public check(s) failed. Retrying in {delay} seconds.", flush=True)
        sleep(delay)


def report(date_range, posts, failures):
    heading = f"Daily publication check for {date_range}"
    result = (
        f"Found {len(posts)} tracked post(s) in master. See failures below."
        if failures else
        f"Verified {len(posts)} tracked post(s) in master, the search index, and their public pages."
    )
    print(f"{heading}\n{result}")
    for failure in failures:
        print(f"::error::{failure}")
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        details = "".join(f"\n- {failure}" for failure in failures)
        with Path(summary).open("a", encoding="utf-8") as stream:
            stream.write(f"## {heading}\n\n{result}\n{details}\n")
    return int(bool(failures))


def main():
    days = expected_days(datetime.now(timezone.utc))
    date_range = f"{days[0]} through {days[-1]} KST"
    try:
        posts = read_master_posts(days)
    except (OSError, subprocess.SubprocessError):
        return report(date_range, [], [f"{date_range} — Could not read the master Git tree"])
    present = {post.day for post in posts}
    failures = [f"{day} KST — No daily post tracked in master" for day in days if day not in present]
    if posts:
        failures.extend(retry_public(posts, date_range))
    return report(date_range, posts, failures)


if __name__ == "__main__":
    raise SystemExit(main())
