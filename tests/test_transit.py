import json
from unittest import TestCase

from transit import format_trips, map_columns, parse_timetable, timetable_boards


class TransitDataTests(TestCase):
    def test_reads_timetable_props_without_executing_the_page(self):
        table = {"gun": "hafta_ici", "yon": "gidis", "duraklar": ["Kampüs"], "seferler": [{"saatler": ["07:30"]}]}
        service = {"kod": "hafta_ici", "gunler": [1, 2, 3, 4, 5]}
        props = json.dumps({"tablolar": [table], "tipler": [service]}, ensure_ascii=False)
        script = json.dumps([1, "32:" + props], ensure_ascii=False)
        self.assertEqual(parse_timetable(f"<script>self.__next_f.push({script})</script>"), ([table], [service]))

    def test_preserves_first_departure_and_rolls_midnight_into_next_day(self):
        trips = format_trips(
            [{"saatler": ["23:35", "00:05"]}, {"saatler": ["00:15", "24:45"]}],
            column_count=2,
        )
        self.assertEqual([trip["times"] for trip in trips], [[1415, 1445], [1455, 1485]])

    def test_uses_timepoint_order_instead_of_assuming_numeric_direction_id(self):
        forward = {"id": "1", "stops": [{"id": "p:1", "name": "Gazimeclisi"}, {"id": "p:2", "name": "Elbi KYK"}]}
        reverse = {"id": "0", "stops": list(reversed(forward["stops"]))}
        columns = ["Gazi Meclisi Kalkış", "Hüseyin Elbi Yurt Varış"]
        direction, indexes = map_columns(columns, [reverse, forward])
        self.assertEqual(direction["id"], "1")
        self.assertEqual(indexes, [0, 1])

    def test_retains_published_time_when_no_map_is_available(self):
        boards = timetable_boards(
            [{"gun": "cuma", "yon": "gidis", "duraklar": ["Kampüs", "İskele Varış"],
              "seferler": [{"saatler": ["14:00", "14:25"]}]}],
            [{"kod": "cuma", "gunler": [5]}],
            [],
        )
        self.assertIsNone(boards[0]["direction"])
        self.assertEqual(boards[0]["columns"][0]["id"], "t:kampus")
        self.assertTrue(boards[0]["columns"][1]["arrivalOnly"])
