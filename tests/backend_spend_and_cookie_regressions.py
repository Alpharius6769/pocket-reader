"""Paid requests have a ceiling, and a reader's site cookies stay with their site."""
import sys
import unittest
from pathlib import Path
from unittest import mock

import httpx

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "backend"))

import scrapers_core as core


class ZyteBudget(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        core._zyte_day, core._zyte_used = "", 0

    tearDown = setUp

    def test_the_limit_holds_and_a_new_day_resets_it(self):
        with mock.patch.object(core, "ZYTE_DAILY_LIMIT", 3):
            for _ in range(3):
                core.spend_zyte_request()
            with self.assertRaises(core.ZyteBudgetSpent):
                core.spend_zyte_request()
            core._zyte_day = "2000-01-01"
            core.spend_zyte_request()

    async def test_no_request_is_made_once_it_is_spent(self):
        calls = []
        client = httpx.AsyncClient(transport=httpx.MockTransport(lambda r: calls.append(r) or httpx.Response(200)))
        with mock.patch.object(core, "ZYTE_DAILY_LIMIT", 0):
            with self.assertRaises(core.ZyteBudgetSpent):
                await core._zyte_request(client, "k", {}, 5)
        self.assertEqual(calls, [])

    async def test_a_spent_budget_falls_back_instead_of_failing(self):
        with mock.patch.object(core, "ZYTE_DAILY_LIMIT", 0), \
                mock.patch.dict(core.os.environ, {"ZYTE_API_KEY": "k"}), \
                mock.patch.object(core, "assert_public_url"):
            self.assertIsNone(await core.zyte_fetch("https://archiveofourown.org/works/1"))
            self.assertIsNone(await core.zyte_fetch_binary("https://archiveofourown.org/works/1"))

    def test_every_zyte_call_is_counted(self):
        app = (ROOT / "backend" / "app.py").read_text(encoding="utf-8")
        self.assertEqual(app.count("api.zyte.com"), app.count("            spend_zyte_request()"))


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
