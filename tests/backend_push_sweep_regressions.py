"""New-chapter alerts: one reader's list must not use up everyone's checks."""
import asyncio
import json
import os
import sys
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "backend"))

import app


def work(n):
    return f"https://archiveofourown.org/works/{n}"


def stories(start, count, published=1):
    return [{"title": f"s{n}", "url": work(n), "story_key": "", "published_chapters": published,
             "update_subscribed": True} for n in range(start, start + count)]


class PushSweep(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        app._last_checked_at.clear()
        app._db_conn = await app.init_db_async(":memory:")

    async def asyncTearDown(self):
        await app._db_conn.close()
        app._db_conn = None
        app._last_checked_at.clear()

    async def add(self, user_id, library):
        await app._db_conn.execute("INSERT INTO subscriptions (user_id, subscription_json, created_at) VALUES (?, '{}', 0)", (user_id,))
        await app._db_conn.execute("INSERT INTO user_state VALUES (?, ?, 0, 0)", (user_id, json.dumps({"library": library})))
        await app._db_conn.commit()

    async def sweep(self, count=1):
        looked, pushed = [], []

        async def lookup(url):
            looked.append(url)
            await asyncio.sleep(0)
            if isinstance(count, Exception):
                raise count
            return count

        async def push(user_id, _sub, _title, url, *_rest):
            pushed.append((user_id, url))
            return True

        with mock.patch.object(app, "_ao3_chapter_count_via_proxy", lookup), \
                mock.patch.object(app, "_send_new_chapter_push", push):
            result = await app._run_chapter_sync_sweep()
        return result, looked, pushed

    async def test_a_long_list_does_not_starve_the_readers_after_it(self):
        await self.add("a", stories(1, 150))
        await self.add("b", stories(1000, 1))
        result, looked, _ = await self.sweep()
        self.assertEqual(result["checked"], app.SYNC_MAX_STORIES_PER_SWEEP)
        self.assertIn(work(1000), looked)

    async def test_every_story_comes_round(self):
        await self.add("a", stories(1, 120))
        seen = set()
        for _ in range(3):
            _, looked, _ = await self.sweep()
            seen.update(looked)
        self.assertEqual(len(seen), 120)

    async def test_more_readers_than_checks_all_get_a_turn(self):
        for n in range(80):
            await self.add(f"u{n}", stories(n * 10, 1))
        seen = set()
        for _ in range(2):
            _, looked, _ = await self.sweep()
            seen.update(looked)
        self.assertEqual(len(seen), 80)

    async def test_a_story_two_readers_follow_is_looked_up_once_and_both_are_told(self):
        await self.add("a", stories(5, 1))
        await self.add("b", stories(5, 1))
        _, looked, pushed = await self.sweep(count=3)
        self.assertEqual(looked, [work(5)])
        self.assertEqual(sorted(pushed), [("a", work(5)), ("b", work(5))])
        _, _, again = await self.sweep(count=3)
        self.assertEqual(again, [], "the new count is stored")

    async def test_failed_lookups_count_towards_the_limit(self):
        await self.add("a", stories(1, 120))
        result, looked, _ = await self.sweep(count=RuntimeError("down"))
        self.assertEqual(len(looked), app.SYNC_MAX_STORIES_PER_SWEEP)
        self.assertEqual(result["pushes_queued"], 0)

    async def test_a_bot_shield_stops_the_sweep(self):
        await self.add("a", stories(1, 10))
        result, looked, _ = await self.sweep(count=app.CloudflareBlocked(work(1), "x"))
        self.assertTrue(result["cloudflare_aborted"])
        self.assertEqual(len(looked), 1)

    async def test_damaged_rows_are_skipped(self):
        await self.add("a", "nonsense")
        await self.add("b", [None, {"url": 5}, {"url": "https://example.com", "update_subscribed": True}] + stories(1, 1))
        _, looked, _ = await self.sweep()
        self.assertEqual(looked, [work(1)])


class PushProfile(unittest.TestCase):
    def test_the_stored_list_is_capped(self):
        library = [{"updateSubscribed": True, "title": "x" * 900, "url": work(n), "publishedChapters": 1} for n in range(5000)]
        kept = app._sanitize_push_profile({"library": library})
        self.assertEqual(len(kept["library"]), app.MAX_PUSH_STORIES)
        self.assertLess(len(json.dumps(kept)), 400_000)

    def test_damaged_input_is_not_an_error(self):
        self.assertIsNone(app._sanitize_push_profile({"library": "x"}))
        self.assertIsNone(app._sanitize_push_profile({"library": [{"updateSubscribed": True, "url": work(1), "publishedChapters": "many"}]}))


if __name__ == "__main__":
    unittest.main()
