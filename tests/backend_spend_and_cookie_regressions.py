"""Paid requests have a ceiling, and a reader's site cookies stay with their site."""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import httpx

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "backend"))

import scrapers_core as core


class ZyteBudget(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.file = os.path.join(self.folder.name, "spend.json")
        patch = mock.patch.object(core, "ZYTE_SPEND_FILE", self.file)
        patch.start()
        self.addCleanup(patch.stop)
        self.addCleanup(self.folder.cleanup)
        self.restart()
        self.addCleanup(self.restart)

    @staticmethod
    def restart():
        core._zyte_day, core._zyte_spent, core._zyte_recorded = "", 0, 0

    def spend_all(self, browser=False):
        count = 0
        try:
            while True:
                core.spend_zyte_request(browser=browser)
                count += 1
        except core.ZyteBudgetSpent:
            return count

    def test_the_default_is_two_dollars_a_day_at_the_dearest_price(self):
        self.assertEqual(core.ZYTE_DAILY_BUDGET_MICROUSD, 2_000_000)
        http = self.spend_all()
        self.assertLessEqual(http * core.ZYTE_HTTP_MICROUSD, 2_000_000)
        self.assertEqual(http, 1574)
        os.remove(self.file)
        self.restart()
        self.assertEqual(self.spend_all(browser=True), 124)

    def test_a_restart_does_not_give_the_money_back(self):
        total = 0
        for _ in range(40):
            for _ in range(100):
                try:
                    core.spend_zyte_request()
                    total += 1
                except core.ZyteBudgetSpent:
                    break
            self.restart()
        self.assertLessEqual(total * core.ZYTE_HTTP_MICROUSD, 2_000_000)
        self.assertGreater(total, 1000, "over-counting is bounded")

    def test_yesterdays_spending_is_not_todays(self):
        Path(self.file).write_text(json.dumps({"day": "2000-01-01", "microusd": 2_000_000}), encoding="utf-8")
        core.spend_zyte_request()

    def test_an_unreadable_record_stops_spending(self):
        Path(self.file).write_text("{", encoding="utf-8")
        with self.assertRaises(core.ZyteBudgetSpent):
            core.spend_zyte_request()

    async def test_no_request_is_made_once_it_is_spent(self):
        calls = []
        client = httpx.AsyncClient(transport=httpx.MockTransport(lambda r: calls.append(r) or httpx.Response(200)))
        with mock.patch.object(core, "ZYTE_DAILY_BUDGET_MICROUSD", 0):
            with self.assertRaises(core.ZyteBudgetSpent):
                await core._zyte_request(client, "k", {}, 5)
        self.assertEqual(calls, [])

    async def test_a_browser_fetch_is_charged_as_one(self):
        client = httpx.AsyncClient(transport=httpx.MockTransport(lambda r: httpx.Response(200, json={})))
        await core._zyte_request(client, "k", {"browserHtml": True}, 5)
        self.assertEqual(core._zyte_spent, core.ZYTE_BROWSER_MICROUSD)

    async def test_a_spent_budget_falls_back_instead_of_failing(self):
        with mock.patch.object(core, "ZYTE_DAILY_BUDGET_MICROUSD", 0), \
                mock.patch.dict(core.os.environ, {"ZYTE_API_KEY": "k"}), \
                mock.patch.object(core, "assert_public_url"):
            self.assertIsNone(await core.zyte_fetch("https://archiveofourown.org/works/1"))
            self.assertIsNone(await core.zyte_fetch_binary("https://archiveofourown.org/works/1"))

    def test_every_zyte_call_is_counted(self):
        app = (ROOT / "backend" / "app.py").read_text(encoding="utf-8")
        self.assertEqual(app.count("api.zyte.com"), app.count("            spend_zyte_request("))
        self.assertEqual(app.count("spend_zyte_request(browser=True)"), 1)


class CuratedPaths(unittest.TestCase):
    def test_only_names_in_the_folder_are_served(self):
        import app
        with tempfile.TemporaryDirectory() as folder, mock.patch.object(app, "CURATED_DIR", Path(folder)):
            (Path(folder) / "a story.pdf").write_bytes(b"x")
            self.assertEqual(app._safe_curated_pdf_path("a story.pdf").name, "a story.pdf")
            for name, code in (("..", 400), ("../x", 400), ("..\\x", 400), ("", 400), ("b.pdf", 404), ("%2e%2e", 404)):
                with self.assertRaises(app.HTTPException) as caught:
                    app._safe_curated_pdf_path(name)
                self.assertEqual(caught.exception.status_code, code, name)


class SiteCookies(unittest.IsolatedAsyncioTestCase):
    async def test_cookies_do_not_follow_a_redirect_to_another_site(self):
        seen = {}

        def handler(request):
            seen[request.url.host] = request.headers.get("cookie")
            if request.url.host == "www.furaffinity.net":
                return httpx.Response(302, headers={"location": "https://other.example/"})
            return httpx.Response(200, text="<p>hello</p>")

        client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        with mock.patch.object(core, "make_client", lambda **_: client), \
                mock.patch.object(core, "proxy_fetch", mock.AsyncMock(return_value=None)), \
                mock.patch.object(core, "assert_public_url"), \
                mock.patch.object(core, "_assert_public_connected_peer"):
            await core.fetch("https://www.furaffinity.net/view/1/", extra_cookies={"a": "SECRET"})
        self.assertEqual(seen["www.furaffinity.net"], "a=SECRET")
        self.assertIsNone(seen["other.example"])


if __name__ == "__main__":
    unittest.main()
