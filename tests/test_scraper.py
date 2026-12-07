from datetime import date, datetime
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

import requests

import scraper


DATE = date(2026, 12, 7)
OSEM_ENTRY = {"startDate": "2026-12-07 11:30:00", "foodName": ["  Çorba (194)  "]}
KYK_TEST_PAGE = """
<p id="menu-date">Pazartesi, 7 Aralık 2026</p>
<article id="breakfast-card">
  <ul id="breakfast-menu"><li class="menu-item-name">Veri yok.</li></ul>
</article>
<article id="dinner-card">
  <span class="menu-card-meta">950 kcal</span>
  <ul id="dinner-menu"><li><span class="menu-item-name">Kuru Fasulye</span></li></ul>
</article>
"""


class MenuParsingTests(TestCase):
    def test_current_and_legacy_osem_formats(self):
        for script in (
            f"window.foods = {json.dumps([OSEM_ENTRY])};",
            f"let response = {json.dumps({'data': [OSEM_ENTRY]})};",
        ):
            with self.subTest(script=script):
                days = scraper.parse_osem_menu(f"<script>{script}</script>")
                self.assertEqual(days[DATE.isoformat()]["items"], ["Çorba (194)"])

    def test_unrecognized_or_empty_osem_is_a_failure(self):
        for html in ("<h1>Bakım</h1>", "<script>window.foods = [];</script>"):
            with self.subTest(html=html), self.assertRaises(ValueError):
                scraper.parse_osem_menu(html)

    def test_osem_pdf_link_matches_month_and_standard_menu(self):
        cdn = "https://cdn.comu.edu.tr/cms/sks/files/"
        standard = cdn + "32096_aral%C4%B1k-2026-yemek-menusu.pdf"
        html = f"""
        <a href="{cdn}02131_aralik-2026-vegan-yemek-menusu.pdf">Vegan menü</a>
        <a href="{cdn}aralik-2025-yemek-menusu.pdf">Geçen yıl</a>
        <a href="{standard}">Bu ay</a>
        """
        self.assertEqual(scraper.find_osem_pdf(html, DATE), standard)
        with self.assertRaisesRegex(ValueError, "Ocak 2027"):
            scraper.find_osem_pdf(html, date(2027, 1, 1))

    def test_osem_daily_page_updates_matching_dates_without_dropping_rest_of_month(self):
        pdf_url = "https://cdn.comu.edu.tr/cms/sks/files/aralik-2026-yemek-menusu.pdf"
        pdf_days = {"2026-12-07": {"items": ["Eski"]}, "2026-12-31": {"items": ["Son gün"]}}
        with (
            patch.object(scraper, "fetch_html", side_effect=[
                f'<a href="{pdf_url}">İndir</a>', f"window.foods={json.dumps([OSEM_ENTRY])}",
            ]),
            patch.object(scraper, "fetch"),
            patch.object(scraper, "parse_osem_pdf", return_value=pdf_days),
        ):
            days, source, complete = scraper.scrape_osem_menu(DATE)
        self.assertEqual(days["2026-12-07"]["items"], ["Çorba (194)"])
        self.assertEqual(days["2026-12-31"]["items"], ["Son gün"])
        self.assertEqual(source, pdf_url)
        self.assertTrue(complete)

    def test_kyk_accepts_dinner_without_breakfast(self):
        menu = scraper.parse_kyk_day(KYK_TEST_PAGE, DATE)
        self.assertEqual(menu["sabah"]["items"], [])
        self.assertEqual(menu["aksam"]["items"], ["Kuru Fasulye"])
        self.assertEqual(menu["aksam"]["calories"], "950 kcal")

    def test_kyk_checks_date_and_distinguishes_empty_days(self):
        with self.assertRaisesRegex(ValueError, "istenen tarihi"):
            scraper.parse_kyk_day(KYK_TEST_PAGE, DATE.replace(day=8))
        empty_day = KYK_TEST_PAGE.replace("Kuru Fasulye", "Veri yok.")
        self.assertIsNone(scraper.parse_kyk_day(empty_day, DATE))

    def test_another_day_is_never_used_for_the_today_snapshot(self):
        days = {"2026-10-01": {"items": ["Arşiv"]}, "2026-12-06": {"items": ["Dün"]}}
        result = scraper.menu_source(scraper.OSEM_URL, DATE, days)
        self.assertEqual(result["items"], [])
        self.assertEqual(result["monthly"]["days"], days)

        result = scraper.menu_source(scraper.KYK_URL, DATE, days, kyk=True)
        self.assertEqual(result["sabah"]["items"], [])
        self.assertEqual(result["aksam"]["items"], [])


class SourceUpdateTests(TestCase):
    def test_forced_kyk_keeps_saved_days_whose_fetch_failed(self):
        saved_days = {"2026-12-06": {"date": "Altı"}, "2026-12-07": {"date": "Yedi"}}

        def fetch(url):
            if url.endswith("2026-12-06"):
                raise requests.Timeout
            return url.split("=")[-1]

        def parse(iso, day):
            self.assertEqual(iso, day.isoformat())
            return {"date": "Sekiz"} if day.day == 8 else None

        with patch.object(scraper, "fetch_html", side_effect=fetch), patch.object(scraper, "parse_kyk_day", side_effect=parse):
            days = scraper.scrape_kyk_menu(DATE, saved_days, force=True)
        self.assertEqual(days, {"2026-12-06": saved_days["2026-12-06"], "2026-12-08": {"date": "Sekiz"}})

    def test_kyk_retry_only_requests_incomplete_days_and_preserves_saved_meals(self):
        breakfast = {"items": ["Peynir"]}
        dinner = {"items": ["Pilav"]}
        full = {"sabah": breakfast, "aksam": dinner}
        saved_days = {day.isoformat(): full for day in scraper.month_dates(DATE)}
        saved_days["2026-12-07"] = {"sabah": breakfast, "aksam": {"items": []}}
        with (
            patch.object(scraper, "fetch_html") as fetch,
            patch.object(scraper, "parse_kyk_day", return_value={"sabah": {"items": []}, "aksam": dinner}),
        ):
            result = scraper.scrape_kyk_menu(DATE, saved_days)
        fetch.assert_called_once_with(scraper.KYK_URL + "?date=2026-12-07")
        self.assertEqual(result["2026-12-07"], full)

    def test_ready_sources_are_skipped_and_next_month_is_fetched(self):
        now = datetime(2026, 12, 7, tzinfo=scraper.ISTANBUL_TZ)
        full = {"sabah": {"items": ["Peynir"]}, "aksam": {"items": ["Pilav"]}}
        existing = {
            "osem": scraper.menu_source(scraper.OSEM_MONTHLY_URL, DATE, {}, complete=True),
            "kyk": scraper.menu_source(
                scraper.KYK_URL, DATE, {day.isoformat(): full for day in scraper.month_dates(DATE)},
                kyk=True, complete=True,
            ),
        }
        with TemporaryDirectory() as directory:
            path = Path(directory) / "yemek.json"
            path.write_text(json.dumps(existing), encoding="utf-8")
            with (
                patch.object(scraper, "MEAL_FILE", path),
                patch.object(scraper, "scrape_osem_menu", return_value=({}, scraper.OSEM_URL, False)) as osem,
                patch.object(scraper, "scrape_kyk_menu", return_value={}) as kyk,
            ):
                scraper.update_meals(now)
                osem.assert_not_called()
                kyk.assert_not_called()
                self.assertEqual(json.loads(path.read_text()), existing)
                scraper.update_meals(now.replace(year=2027, month=1, day=1))
                osem.assert_called_once_with(date(2027, 1, 1))
                self.assertEqual(kyk.call_args.args[0], date(2027, 1, 1))

    def test_partial_osem_is_retried_while_ready_kyk_is_skipped(self):
        now = datetime(2026, 12, 7, tzinfo=scraper.ISTANBUL_TZ)
        full = {"sabah": {"items": ["Peynir"]}, "aksam": {"items": ["Pilav"]}}
        existing = {
            "osem": scraper.menu_source(scraper.OSEM_URL, DATE, {"2026-12-01": {"items": ["Öğle"]}}),
            "kyk": scraper.menu_source(
                scraper.KYK_URL, DATE, {day.isoformat(): full for day in scraper.month_dates(DATE)}, kyk=True,
            ),
        }
        with TemporaryDirectory() as directory:
            path = Path(directory) / "yemek.json"
            path.write_text(json.dumps(existing), encoding="utf-8")
            with (
                patch.object(scraper, "MEAL_FILE", path),
                patch.object(scraper, "scrape_osem_menu", return_value=(
                    {"2026-12-31": {"items": ["Son gün"]}}, scraper.OSEM_MONTHLY_URL, True,
                )) as osem,
                patch.object(scraper, "scrape_kyk_menu") as kyk,
            ):
                scraper.update_meals(now)
                scraper.update_meals(now.replace(hour=6))
                self.assertEqual(osem.call_count, 1)
                kyk.assert_not_called()
            saved = json.loads(path.read_text())
            self.assertTrue(saved["osem"]["monthly"]["complete"])
            self.assertEqual(list(saved["osem"]["monthly"]["days"]), ["2026-12-01", "2026-12-31"])

    def test_one_failed_source_does_not_block_the_other(self):
        with TemporaryDirectory() as directory:
            path = Path(directory) / "yemek.json"
            saved_kyk = {
                "sourceUrl": scraper.KYK_URL,
                "monthly": {"days": {"2026-12-07": {"aksam": {"items": ["Pilav"]}}}},
            }
            path.write_text(json.dumps({"kyk": saved_kyk}), encoding="utf-8")
            now = datetime(2026, 12, 7, 9, tzinfo=scraper.ISTANBUL_TZ)
            with (
                patch.object(scraper, "MEAL_FILE", path),
                patch.object(scraper, "fetch_html", return_value=f"window.foods={json.dumps([OSEM_ENTRY])}"),
                patch.object(scraper, "scrape_kyk_menu", side_effect=requests.Timeout),
            ):
                scraper.update_meals(now)
                first_run = json.loads(path.read_text())
                self.assertEqual(first_run["kyk"], saved_kyk)
                self.assertEqual(first_run["osem"]["items"], ["Çorba (194)"])

                scraper.update_meals(now.replace(hour=10))
                self.assertEqual(json.loads(path.read_text()), first_run)

    def test_source_failures_preserve_existing_data(self):
        with TemporaryDirectory() as directory:
            path = Path(directory) / "yemek.json"
            path.write_text("{}", encoding="utf-8")
            now = datetime(2026, 12, 7, tzinfo=scraper.ISTANBUL_TZ)
            with (
                patch.object(scraper, "MEAL_FILE", path),
                patch.object(scraper, "fetch_html", side_effect=requests.Timeout),
                self.assertRaises(SystemExit),
            ):
                scraper.update_meals(now)
            self.assertEqual(path.read_text(), "{}")


class BusParsingTests(TestCase):
    def test_keeps_route_codes_stops_and_schedule_days(self):
        html = """
        <main>
          <a href="/hatlar/c1">
            <span>Ç1</span><p>Gazi Meclisi – Kampüs</p><p>İskele · Kampüs</p>
            <span>Hafta içi</span><span>Hafta sonu</span>
          </a>
          <a href="https://example.org/hatlar/c2"><span>Ç2</span><p>Diğer</p></a>
          <a href="/hatlar/ogr1"><span>OGR1</span><p>Kepez – Okul</p><p></p></a>
        </main>
        """
        routes = scraper.parse_bus_routes(html)
        self.assertEqual(routes, [
            {
                "code": "Ç1", "name": "Gazi Meclisi – Kampüs", "stops": "İskele · Kampüs",
                "days": ["haftaici", "haftasonu"], "url": scraper.BUS_URL + "/c1",
            },
            {
                "code": "OGR1", "name": "Kepez – Okul", "stops": "",
                "days": [], "url": scraper.BUS_URL + "/ogr1",
            },
        ])

    def test_empty_route_page_cannot_replace_saved_routes(self):
        with self.assertRaisesRegex(ValueError, "otobüs hattı bulunamadı"):
            scraper.parse_bus_routes("<main><a href='/hatlar'>Hatlar</a></main>")

    def test_bus_recognizes_separate_friday_schedules(self):
        html = """
        <main><a href="/hatlar/c11k"><span>Ç11K</span><p>Kepez – Esenler</p>
        <span>Hafta İçi (Pzt–Per)</span><span>Hafta Sonu</span><span>CUMA</span></a></main>
        """
        self.assertEqual(scraper.parse_bus_routes(html)[0]["days"], ["haftaici", "haftasonu", "cuma"])

    def test_bus_publishes_pdfs_and_keeps_cached_copies_when_source_fails(self):
        html = """
        <main><a href="/hatlar/c1"><span>Ç1</span><p>Kampüs</p>
        <span>Hafta içi</span><span>Hafta sonu</span></a></main>
        """
        with TemporaryDirectory() as directory:
            file = Path(directory) / "links.json"
            pdf_dir = Path(directory) / "otobus-pdf"
            with (
                patch.object(scraper, "BUS_FILE", file),
                patch.object(scraper, "BUS_PDF_DIR", pdf_dir),
                patch.object(scraper, "fetch_bus") as fetch,
                patch.object(scraper, "download_bus_pdf") as download,
                patch.object(scraper, "bus_pdf_fingerprint", return_value="abc123def4567890"),
            ):
                fetch.return_value.text = html
                download.return_value = b"original PDF"
                scraper.update_bus()
                weekday = pdf_dir / "c1-haftaici.pdf"
                weekend = pdf_dir / "c1-haftasonu.pdf"
                first_data = file.read_bytes()
                previews = json.loads(first_data)["routes"][0]["pdfPreviews"]
                self.assertEqual(previews, dict.fromkeys(("haftaici", "haftasonu"), "abc123def4567890"))
                self.assertEqual(weekday.read_bytes(), b"original PDF")
                self.assertEqual(weekend.read_bytes(), b"original PDF")

                download.side_effect = [None, b"PDF with changed metadata only"]
                scraper.update_bus()
                self.assertEqual(file.read_bytes(), first_data)
                self.assertEqual(weekday.read_bytes(), b"original PDF")
                self.assertEqual(weekend.read_bytes(), b"original PDF")

    def test_bus_refuses_html_disguised_as_pdf(self):
        with self.assertRaisesRegex(ValueError, "PDF biçiminde değil"):
            scraper.bus_pdf_fingerprint("<html>Bulunamadı</html>".encode())
