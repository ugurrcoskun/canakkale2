"""Çanakkale otobüs çizelgelerini ve yemek menülerini günceller."""

import argparse
from calendar import monthrange
from datetime import date, datetime, timedelta
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
import re
from statistics import median
from tempfile import NamedTemporaryFile
from unicodedata import normalize
from urllib.parse import unquote, urljoin, urlsplit
from zoneinfo import ZoneInfo

import requests
from bs4 import BeautifulSoup

ISTANBUL_TZ = ZoneInfo("Europe/Istanbul")
BUS_URL = "https://ulasim.canakkale.bel.tr/hatlar"
OSEM_URL = "https://yemek.comu.edu.tr/"
OSEM_MONTHLY_URL = "https://sks.comu.edu.tr/tr/sayfa/yemek-listesi-65.html"
KYK_URL = "https://yurtmenu.net/canakkale"
BUS_FILE = Path("data/links.json")
BUS_PDF_DIR = BUS_FILE.parent / "otobus-pdf"
STOP_FILE = BUS_FILE.parent / "otobus-duraklar.json"
MEAL_FILE = Path("data/yemek.json")
BUS_DAYS = {"hafta içi": "haftaici", "hafta sonu": "haftasonu", "cuma": "cuma"}
BUS_PDF_DAYS = {"haftaici": "hafta_ici", "haftasonu": "hafta_sonu", "cuma": "cuma"}
KYK_MEALS = {"sabah": "breakfast", "aksam": "dinner"}

TR_MONTHS = (
    "Ocak", "Şubat", "Mart", "Nisan", "Mayıs", "Haziran", "Temmuz", "Ağustos",
    "Eylül", "Ekim", "Kasım", "Aralık",
)
TR_WEEKDAYS = (
    "Pazartesi", "Salı", "Çarşamba", "Perşembe", "Cuma", "Cumartesi", "Pazar",
)
MONTH_NUMBERS = {name.casefold(): i for i, name in enumerate(TR_MONTHS, 1)}


def normalize_text(text: str) -> str:
    return " ".join(text.split())


def fetch(url: str) -> requests.Response:
    response = requests.get(url, timeout=(8, 20))
    response.raise_for_status()
    return response


def fetch_html(url: str) -> str:
    return fetch(url).text


def read_json(path: Path) -> dict:
    if not path.exists():
        return {}
    return json.loads(path.read_text(encoding="utf-8"))


def write_file(path: Path, content: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    file = NamedTemporaryFile(dir=path.parent, delete=False)
    temp_path = Path(file.name)
    try:
        with file:
            file.write(content)
        temp_path.replace(path)
    finally:
        temp_path.unlink(missing_ok=True)
    print(f"{path} güncellendi.")


def write_json(path: Path, payload: dict) -> None:
    write_file(path, (json.dumps(payload, ensure_ascii=False, indent=2) + "\n").encode("utf-8"))


def format_tr_date(day: date) -> str:
    return f"{day.day} {TR_MONTHS[day.month - 1]} {day.year}, {TR_WEEKDAYS[day.weekday()]}"


def parse_tr_menu_date(text: str) -> date:
    match = re.search(r"\b(\d{1,2})\s+([^\s,]+)\s+(\d{4})\b", text)
    if match:
        day, month, year = match.groups()
        if month.casefold() in MONTH_NUMBERS:
            return date(int(year), MONTH_NUMBERS[month.casefold()], int(day))
    raise ValueError(f"Menü tarihi okunamadı: {text}")


def parse_bus_routes(html: str) -> list[dict]:
    soup = BeautifulSoup(html, "html.parser")
    routes = {}
    for link in soup.select("main a[href]"):
        url = urlsplit(urljoin(BUS_URL, link["href"]))
        if (url.scheme, url.netloc) != ("https", urlsplit(BUS_URL).netloc):
            continue
        if not re.fullmatch(r"/hatlar/[a-z0-9-]+/?", url.path):
            continue

        paragraphs = link.find_all("p")
        badges = link.find_all("span")
        if not paragraphs or not badges:
            continue
        code = normalize_text(badges[0].get_text(" ", strip=True))
        name = normalize_text(paragraphs[0].get_text(" ", strip=True))
        if not code or not name:
            continue
        days = []
        for badge in badges[1:]:
            day_label = normalize_text(badge.get_text(" ", strip=True)).casefold().replace("\u0307", "")
            day_label = day_label.partition(" (")[0]
            if day_label in BUS_DAYS:
                days.append(BUS_DAYS[day_label])
        routes[url.path.rstrip("/")] = {
            "code": code,
            "name": name,
            "stops": normalize_text(paragraphs[1].get_text(" ", strip=True)) if len(paragraphs) > 1 else "",
            "days": days,
            "url": url.geturl(),
        }
    if not routes:
        raise ValueError("Belediye sayfasında otobüs hattı bulunamadı.")
    return list(routes.values())


def bus_pdf_fingerprint(content: bytes) -> str:
    import pypdfium2

    if not content.startswith(b"%PDF-"):
        raise ValueError("Yanıt PDF biçiminde değil.")

    # Belediye her istekte üretim zamanını değiştiriyor. Çizelgenin içeriğini karşılaştır.
    digest = sha256()
    with pypdfium2.PdfDocument(content) as pdf:
        if not len(pdf):
            raise ValueError("Çizelge PDF’si boş.")
        for page in pdf:
            text = page.get_textpage()
            bitmap = page.render(scale=1)
            try:
                digest.update(f"{bitmap.width}x{bitmap.height}:".encode())
                digest.update(bitmap.buffer)
                digest.update(text.get_text_bounded().encode())
            finally:
                bitmap.close()
                text.close()
                page.close()
    return digest.hexdigest()[:16]


def fetch_bus(session: requests.Session, url: str) -> requests.Response:
    try:
        response = session.get(url, timeout=(8, 20))
    except (requests.ConnectionError, requests.Timeout):
        response = session.get(url, timeout=(8, 20))
    response.raise_for_status()
    return response


def download_bus_pdf(session: requests.Session, url: str) -> bytes | None:
    try:
        response = fetch_bus(session, url)
        origin = urlsplit(response.url)
        if (origin.scheme, origin.netloc) != ("https", urlsplit(BUS_URL).netloc):
            raise ValueError("Çizelge belediyenin adresinden gelmedi.")
        return response.content
    except (requests.RequestException, ValueError) as error:
        print(f"Uyarı: {url} alınamadı ({error}).")
        return None


def update_bus() -> None:
    with requests.Session() as session:
        routes = parse_bus_routes(fetch_bus(session, BUS_URL).text)
        cache_bus_pdfs(session, routes)


def update_stops() -> None:
    from transit import collect_network

    routes = read_json(BUS_FILE).get("routes", [])
    previous = read_json(STOP_FILE)
    with requests.Session() as session:
        current = collect_network(routes, lambda url: fetch_bus(session, url), previous)
    if current == previous:
        print("Durak tarifelerinde değişiklik yok.")
    else:
        content = json.dumps(current, ensure_ascii=False, separators=(",", ":")) + "\n"
        write_file(STOP_FILE, content.encode("utf-8"))


def cache_bus_pdfs(session: requests.Session, routes: list[dict]) -> None:
    import pypdfium2

    previous = read_json(BUS_FILE)
    saved_routes = {route["url"]: route for route in previous.get("routes", [])}
    schedules = []
    for route in routes:
        path = urlsplit(route["url"]).path.rstrip("/")
        route["pdfPreviews"] = {}
        for day in route["days"]:
            filename = f"{path.rsplit('/', 1)[-1]}-{day}.pdf"
            pdf_url = urljoin(BUS_URL, f"{path}/cizelge?gun={BUS_PDF_DAYS[day]}")
            schedules.append((route, day, filename, pdf_url))

    if not schedules:
        raise ValueError("Belediye hat listesinde günlü sefer çizelgesi bulunamadı.")

    active_files = set()
    for route, day, filename, url in schedules:
        path = BUS_PDF_DIR / filename
        saved = saved_routes.get(route["url"], {}).get("pdfPreviews", {}).get(day)
        fingerprint = saved if path.is_file() else None
        content = download_bus_pdf(session, url)
        if content is not None:
            try:
                updated = bus_pdf_fingerprint(content)
            except (ValueError, pypdfium2.PdfiumError) as error:
                print(f"Uyarı: {url} okunamadı ({error}).")
            else:
                if updated != fingerprint:
                    write_file(path, content)
                fingerprint = updated
        if fingerprint:
            route["pdfPreviews"][day] = fingerprint
            active_files.add(path)

    if not active_files:
        raise ValueError("Önizleme için geçerli çizelge PDF’si bulunamadı.")
    payload = {"routes": routes}
    if payload != previous:
        write_json(BUS_FILE, payload)
    else:
        print("Otobüs hatlarında ve çizelgelerde değişiklik yok.")
    for stale_pdf in BUS_PDF_DIR.glob("*.pdf"):
        if stale_pdf not in active_files and re.fullmatch(r"[a-z0-9-]+-(haftaici|haftasonu|cuma)\.pdf", stale_pdf.name):
            stale_pdf.unlink()


def parse_osem_menu(html: str) -> dict:
    script_data = re.search(r"\bwindow\.foods\s*=\s*", html)
    if script_data:
        entries, _ = json.JSONDecoder().raw_decode(html, script_data.end())
    else:
        legacy_data = re.search(r"\blet\s+response\s*=\s*", html)
        if not legacy_data:
            raise ValueError("ÇOMÜ menü verisi bulunamadı.")
        response, _ = json.JSONDecoder().raw_decode(html, legacy_data.end())
        entries = response["data"]

    if not isinstance(entries, list):
        raise ValueError("ÇOMÜ menü listesi okunamadı.")

    days = {}
    for entry in entries:
        if not isinstance(entry, dict) or not isinstance(entry.get("foodName"), list):
            continue
        try:
            day = datetime.fromisoformat(entry.get("startDate", "")).date()
        except (TypeError, ValueError):
            continue
        items = [normalize_text(item) for item in entry.get("foodName", []) if isinstance(item, str) and item.strip()]
        if items:
            days[day.isoformat()] = {"date": format_tr_date(day), "items": items}
    if not days:
        raise ValueError("ÇOMÜ kaynağında tarihli yemek kaydı bulunamadı.")
    return days


def find_osem_pdf(html: str, today: date) -> str:
    soup = BeautifulSoup(html, "html.parser")
    month = TR_MONTHS[today.month - 1]
    month_key = normalize("NFKD", month.replace("ı", "i")).encode("ascii", "ignore").decode().lower()
    for link in soup.select("a[href]"):
        url = urlsplit(urljoin(OSEM_MONTHLY_URL, link["href"]))
        if (url.scheme, url.hostname) != ("https", "cdn.comu.edu.tr"):
            continue
        path = unquote(url.path)
        if not path.casefold().endswith(".pdf") or "/cms/sks/files/" not in path:
            continue
        name = path.replace("ı", "i").replace("İ", "I")
        name = normalize("NFKD", name).encode("ascii", "ignore").decode().lower()
        if re.search(rf"(?<![a-z]){month_key}[-_ ]+{today.year}(?!\d)", name) and "vegan" not in name:
            return url.geturl()
    raise ValueError(f"{month} {today.year} için ÇOMÜ aylık menü PDF’si bulunamadı.")


def parse_osem_pdf(content: bytes, today: date) -> dict:
    import pdfplumber
    from pdfminer.pdfexceptions import PDFException

    menus = {}
    last_day = monthrange(today.year, today.month)[1]
    try:
        with pdfplumber.open(BytesIO(content)) as pdf:
            for page in pdf.pages:
                date_words = [
                    word for word in page.extract_words()
                    if re.fullmatch(r"\d{2}\.\d{2}\.\d{4}", word["text"])
                ]
                rows = pdfplumber.utils.cluster_objects(date_words, "top", tolerance=6)
                tops = [min(word["top"] for word in row) for row in rows]
                gaps = [next_top - top for top, next_top in zip(tops, tops[1:])]
                row_height = median(gaps) if gaps else page.height
                for index, row in enumerate(rows):
                    row = sorted(row, key=lambda word: word["x0"])
                    centers = [(word["x0"] + word["x1"]) / 2 for word in row]
                    edges = [page.bbox[0], *[(a + b) / 2 for a, b in zip(centers, centers[1:])], page.bbox[2]]
                    bottom = tops[index + 1] if index + 1 < len(tops) else min(tops[index] + row_height, page.bbox[3])
                    for column, word in enumerate(row):
                        day = datetime.strptime(word["text"], "%d.%m.%Y").date()
                        if (day.year, day.month) != (today.year, today.month):
                            continue
                        cell = page.crop((edges[column], word["bottom"] + 1, edges[column + 1], bottom))
                        text = normalize_text(cell.extract_text())
                        # Kalori parantezleri, aynı kutudaki yemekleri ayırır.
                        start = 0
                        items = []
                        for calorie in re.finditer(r"\(\s*\d+(?:[.,]\d+)?\s*\)", text):
                            item = text[start:calorie.end()].strip()
                            if any(character.isalpha() for character in item):
                                items.append(item)
                            start = calorie.end()
                        if items:
                            menus[day.isoformat()] = {"date": format_tr_date(day), "items": items}
    except PDFException as error:
        raise ValueError("ÇOMÜ aylık menü PDF’si okunamadı.") from error

    # Geçerli bir aylık dosyada ayın her iki ucunda da yemek kaydı beklenir.
    if not menus or int(min(menus)[-2:]) > 7 or int(max(menus)[-2:]) < last_day - 6:
        raise ValueError("ÇOMÜ PDF’sinde ayın tamamına yayılan menüler bulunamadı.")
    return menus


def scrape_osem_menu(today: date) -> tuple[dict, str, bool]:
    url = OSEM_URL
    monthly_days = {}
    try:
        pdf_url = find_osem_pdf(fetch_html(OSEM_MONTHLY_URL), today)
        monthly_days = parse_osem_pdf(fetch(pdf_url).content, today)
        url = pdf_url
    except (requests.RequestException, ValueError) as error:
        print(f"Uyarı: ÖSEM aylık menüsü alınamadı ({error}).")

    try:
        daily = parse_osem_menu(fetch_html(OSEM_URL))
    except (requests.RequestException, ValueError, KeyError, TypeError):
        if not monthly_days:
            raise
        daily = {}
        print("Uyarı: ÖSEM günlük sayfası okunamadı. Aylık PDF kullanılıyor.")

    return {**monthly_days, **daily}, url, bool(monthly_days)


def parse_kyk_day(html: str, day: date) -> dict | None:
    soup = BeautifulSoup(html, "html.parser")
    date_tag = soup.select_one("#menu-date")
    if not date_tag or parse_tr_menu_date(date_tag.get_text(" ", strip=True)) != day:
        raise ValueError("Yurt Menü istenen tarihi döndürmedi.")

    date_text = format_tr_date(day)
    result = {"date": date_text}
    for key, meal_id in KYK_MEALS.items():
        menu = soup.select_one(f"#{meal_id}-menu")
        if not menu:
            raise ValueError(f"Yurt Menü öğün listesi okunamadı: {meal_id}")
        items = [normalize_text(item.get_text(" ", strip=True)) for item in menu.select(".menu-item-name")]
        menu_text = normalize_text(menu.get_text(" ", strip=True)).casefold()
        if not items and menu_text and not menu_text.startswith("veri yok"):
            raise ValueError(f"Yurt Menü öğün biçimi okunamadı: {meal_id}")
        items = [item for item in items if item and not item.casefold().startswith("veri yok")]
        calories = soup.select_one(f"#{meal_id}-card .menu-card-meta")
        result[key] = {
            "date": date_text,
            "items": items,
            "calories": normalize_text(calories.get_text(" ", strip=True)) if calories and items else "",
        }

    if any(result[key]["items"] for key in KYK_MEALS):
        return result
    return None


def month_dates(today: date) -> list[date]:
    return [today.replace(day=number) for number in range(1, monthrange(today.year, today.month)[1] + 1)]


def has_kyk_meals(menu: dict) -> bool:
    return all(menu.get(key, {}).get("items") for key in KYK_MEALS)


def scrape_kyk_menu(today: date, saved_days: dict, force: bool = False) -> dict:
    days = saved_days.copy()
    failures = 0
    for day in month_dates(today):
        iso = day.isoformat()
        saved = days.get(iso, {})
        if not force and has_kyk_meals(saved):
            continue
        try:
            menu = parse_kyk_day(fetch_html(f"{KYK_URL}?date={iso}"), day)
        except (requests.RequestException, ValueError) as error:
            print(f"Uyarı: KYK {iso} güncellenemedi ({error}).")
            failures += 1
            if failures == 3 and days == saved_days:
                raise ValueError("Yurt Menü’den art arda geçerli kayıt alınamadı.") from error
            continue
        failures = 0
        if menu:
            if not force:
                for key in KYK_MEALS:
                    if not menu[key]["items"] and saved.get(key, {}).get("items"):
                        menu[key] = saved[key]
            days[iso] = menu
        elif force:
            days.pop(iso, None)
    return days


def menu_source(url: str, today: date, days: dict, kyk: bool = False, complete: bool = False) -> dict:
    # Güncel ay ve önceki iki ayı arşivde tut.
    previous_month_end = today.replace(day=1) - timedelta(days=1)
    archive_start = (previous_month_end.replace(day=1) - timedelta(days=1)).replace(day=1)
    days = {day: days[day] for day in sorted(days) if day >= archive_start.isoformat()}
    current = days.get(today.isoformat(), {})
    if kyk:
        snapshot = {
            key: current.get(key, {"date": "", "items": [], "calories": ""})
            for key in KYK_MEALS
        }
    else:
        snapshot = {"items": current.get("items", [])}

    return {
        "sourceUrl": url,
        "date": current.get("date", ""),
        **snapshot,
        "monthly": {"yearMonth": today.isoformat()[:7], "complete": complete, "days": days},
    }


def update_meals(now: datetime, force: bool = False) -> None:
    today = now.date()
    existing = read_json(MEAL_FILE)
    payload = {key: existing[key] for key in ("osem", "kyk") if key in existing}
    failures = 0
    for key, url in (("osem", OSEM_URL), ("kyk", KYK_URL)):
        saved = payload.get(key, {})
        monthly = saved.get("monthly", {})
        saved_days = monthly.get("days", {})
        if key == "osem":
            complete = monthly.get("yearMonth") == today.isoformat()[:7] and monthly.get("complete") is True
        else:
            complete = all(has_kyk_meals(saved_days.get(day.isoformat(), {})) for day in month_dates(today))
        if complete and not force:
            print(f"{key.upper()} bu ay için hazır.")
            continue

        try:
            if key == "osem":
                new_days, source_url, monthly_pdf_found = scrape_osem_menu(today)
                days = {**saved_days, **new_days}
                if monthly_pdf_found or not complete:
                    url = source_url
                else:
                    url = saved["sourceUrl"]
                complete = complete or monthly_pdf_found
            else:
                days = scrape_kyk_menu(today, saved_days, force=force)
                complete = all(has_kyk_meals(days.get(day.isoformat(), {})) for day in month_dates(today))
            payload[key] = menu_source(url, today, days, kyk=key == "kyk", complete=complete)
            print(f"{key.upper()} aylık menüsü {'hazır' if complete else 'kısmen alındı veya henüz yayımlanmadı'}.")
        except (requests.RequestException, ValueError, KeyError, TypeError) as error:
            failures += 1
            print(f"Uyarı: {key.upper()} kaynağı güncellenemedi ({error}).")

    if failures == 2:
        raise SystemExit("Her iki yemek kaynağı da okunamadı. Kayıtlı menüler korundu.")

    if payload != {key: value for key, value in existing.items() if key != "generatedAt"}:
        write_json(MEAL_FILE, {"generatedAt": now.isoformat(), **payload})
    else:
        print("Yemek menülerinde değişiklik yok.")


def main(target: str = "all", force: bool = False) -> None:
    if target in ("all", "bus"):
        update_bus()

    if target in ("all", "stops"):
        update_stops()

    if target in ("all", "meal"):
        update_meals(datetime.now(ISTANBUL_TZ), force=force)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Çanakkale veri toplayıcı")
    parser.add_argument("--target", choices=("all", "bus", "meal", "stops"), default="all")
    parser.add_argument("--force", action="store_true", help="Kayıtlı aylık menüleri de yeniden kontrol et.")
    arguments = parser.parse_args()
    main(arguments.target, arguments.force)
