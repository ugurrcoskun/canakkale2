"""Belediyenin tarifelerini durak bazında kullanılabilir hâle getirir."""

import json
import re
from unicodedata import normalize
from urllib.parse import urlsplit

from bs4 import BeautifulSoup

ORIGIN = "https://ulasim.canakkale.bel.tr"

STOP_ALIASES = {
    "ardesyurt": "ardesyurdu",
    "dardanos": "comudardanos",
    "dardanosyerleske": "comudardanos",
    "huseyinelbiyurt": "elbikyk",
    "huseyinelbiyurdu": "elbikyk",
    "kepez144toki": "kepeztoki",
    "park17evleri": "park17",
    "ssk": "eskissk",
}


def stop_key(name: str) -> str:
    name = normalize("NFKD", name.casefold().replace("ı", "i")).encode("ascii", "ignore").decode()
    name = re.sub(r"(?:\s+(?:kalkis|varis|duragi|hareket))+\s*$", "", name).strip()
    key = re.sub(r"[^a-z0-9]+", "", name)
    return STOP_ALIASES.get(key, key)


def parse_timetable(html: str) -> tuple[list, list]:
    """Sayfanın tarayıcıya gönderdiği tarifeyi JavaScript çalıştırmadan okur."""
    decoder = json.JSONDecoder()
    parts = []
    for script in BeautifulSoup(html, "html.parser").find_all("script", src=False):
        text = script.string or ""
        marker = text.find("self.__next_f.push(")
        if marker < 0:
            continue
        try:
            chunk, _ = decoder.raw_decode(text, marker + len("self.__next_f.push("))
        except ValueError:
            continue
        if isinstance(chunk, list) and len(chunk) > 1 and chunk[0] == 1 and isinstance(chunk[1], str):
            parts.append(chunk[1])

    stream = "".join(parts)
    for match in re.finditer(r'\{\s*"tablolar"\s*:', stream):
        try:
            data, _ = decoder.raw_decode(stream, match.start())
        except ValueError:
            continue
        if isinstance(data.get("tablolar"), list) and isinstance(data.get("tipler"), list):
            return data["tablolar"], data["tipler"]
    return [], []


def minute_of_day(value) -> int | None:
    result = re.fullmatch(r"\s*(\d{1,2})[:.](\d{2})\s*", value) if isinstance(value, str) else None
    if result:
        hour, minute = map(int, result.groups())
        if hour <= 29 and minute < 60:
            return hour * 60 + minute
    return None


def format_trips(seferler: list, column_count: int) -> list:
    trips = []
    service_offset = 0
    previous_start = None
    for row in seferler:
        times = [minute_of_day(value) for value in row["saatler"][:column_count]]
        times.extend([None] * (column_count - len(times)))
        start = next((time for time in times if time is not None), None)
        if start is None:
            continue
        if previous_start is not None and start < 5 * 60 and previous_start >= 18 * 60:
            service_offset = 1440
        previous_start = start

        last = None
        offset = service_offset
        for index, time in enumerate(times):
            if time is None:
                continue
            absolute = time if time >= 1440 else time + offset
            if last is not None and absolute < last:
                if last - absolute > 12 * 60:
                    offset += 1440
                    absolute += 1440
                else:
                    times[index] = None
                    continue
            times[index] = absolute
            last = times[index]
        trips.append({"times": times, "note": row.get("not", "").strip()})
    return trips


def directions_from_map(payload: dict) -> list:
    directions = []
    for row in payload.get("yonler", []):
        stops = [
            {"id": "p:" + str(stop["id"]), "name": stop["ad"], "point": [stop["lat"], stop["lng"]]}
            for stop in row["duraklar"]
            if stop.get("id") and stop.get("ad")
        ]
        if len(stops) < 2:
            continue
        directions.append({
            "id": str(row["yon"]),
            "name": row["baslik"],
            "stops": stops,
            "shape": row["cizgi"] if len(row["cizgi"]) >= 2 else [stop["point"] for stop in stops],
        })
    return directions


def map_columns(columns: list, directions: list) -> tuple[dict | None, list]:
    matches = []
    for direction in directions:
        names = [stop_key(stop["name"]) for stop in direction["stops"]]
        indexes = []
        start = 0
        for column in columns:
            key = stop_key(column)
            position = next((index for index in range(start, len(names)) if names[index] == key), None)
            if position is not None:
                start = position + 1
            indexes.append(position)
        count = sum(index is not None for index in indexes)
        score = count + 2 * (indexes[0] == 0) + 2 * (indexes[-1] == len(names) - 1)
        if count >= 2:
            matches.append((score, direction, indexes))

    matches.sort(key=lambda match: match[0], reverse=True)
    if not matches or (len(matches) > 1 and matches[0][0] == matches[1][0]):
        return None, [None] * len(columns)
    return matches[0][1], matches[0][2]


def timetable_boards(tables: list, types: list, directions: list) -> list:
    days = {entry["kod"]: entry for entry in types if isinstance(entry.get("gunler"), list)}
    boards = []
    for table in tables:
        columns = table.get("duraklar", [])
        service = days.get(table["gun"])
        if not columns or not service:
            continue
        direction, indexes = map_columns(columns, directions)
        trips = format_trips(table["seferler"], len(columns))
        if not trips:
            continue
        boards.append({
            "type": table["gun"],
            "weekdays": service["gunler"],
            "priority": service.get("sira", 0),
            "direction": direction["id"] if direction else None,
            "variant": table["yon"],
            "destination": re.sub(r"\s+Varış\s*$", "", columns[-1], flags=re.I),
            "columns": [
                {
                    "id": direction["stops"][index]["id"] if index is not None else "t:" + stop_key(label),
                    "name": label,
                    "index": index,
                    "arrivalOnly": column_number == len(columns) - 1 and label.lower().endswith("varış"),
                }
                for column_number, (label, index) in enumerate(zip(columns, indexes))
            ],
            "trips": trips,
        })
    return boards


def collect_network(routes: list, fetch, previous: dict) -> dict:
    """Başarılı hatları tazeler, erişilemeyen hatların son verisini korur."""
    output = {}
    previous_routes = previous.get("routes", {})
    for route in routes:
        url = route["url"]
        parsed = urlsplit(url)
        slug = parsed.path.rstrip("/").split("/")[-1]
        if (parsed.scheme, parsed.netloc) != ("https", urlsplit(ORIGIN).netloc) or not re.fullmatch(r"[a-z0-9-]+", slug):
            continue

        saved = previous_routes.get(slug, {})
        directions = saved.get("directions", [])
        boards = saved.get("boards", [])
        try:
            directions = directions_from_map(fetch(f"{ORIGIN}/api/hatlar/{slug}/harita").json())
        except (OSError, ValueError, KeyError) as error:
            print(f"Uyarı: {slug} durak sırası alınamadı ({error}).")

        try:
            latest_boards = timetable_boards(*parse_timetable(fetch(url).text), directions)
            if boards and not latest_boards:
                raise ValueError("Tarife sayfası boş döndü.")
            boards = latest_boards
        except (OSError, ValueError, KeyError) as error:
            print(f"Uyarı: {slug} tarifesi alınamadı ({error}).")
            # Eski tablo indeksleri ancak kaydedildikleri durak sırasıyla anlamlıdır.
            if boards:
                directions = saved["directions"]

        if directions or boards:
            print(f"{slug}: {len(directions)} yön, {len(boards)} tarife")
            output[slug] = {"code": route["code"], "url": url, "directions": directions, "boards": boards}

    if not output or not any(route["boards"] for route in output.values()):
        raise ValueError("Yayımlanmış durak tarifesi bulunamadı.")
    return {"routes": output}
