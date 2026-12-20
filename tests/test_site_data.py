import json
from pathlib import Path

import pytest

DATA = Path(__file__).resolve().parent.parent / "docs" / "data"


@pytest.fixture(scope="module")
def travel():
    return json.loads((DATA / "travel_times.json").read_text(encoding="utf-8"))


@pytest.fixture(scope="module")
def districts():
    return json.loads((DATA / "districts.json").read_text(encoding="utf-8"))["districts"]


def test_there_are_four_places(travel):
    assert len(travel["destinations"]) == 4
    assert len({d["id"] for d in travel["destinations"]}) == 4


def test_every_row_points_to_a_known_place(travel):
    ids = {d["id"] for d in travel["destinations"]}
    assert all(row["destination_id"] in ids for row in travel["stops"])


def test_minutes_are_inside_the_morning_window(travel):
    assert all(0 <= row["minutes"] <= 180 for row in travel["stops"])


def test_no_stop_twice_for_the_same_place(travel):
    keys = [(row["stop_uid"], row["destination_id"]) for row in travel["stops"]]
    assert len(keys) == len(set(keys))


def test_stops_are_in_tricity(travel):
    for row in travel["stops"]:
        assert 54.20 <= row["lat"] <= 54.70
        assert 18.15 <= row["lon"] <= 18.95


def test_stop_names_are_not_empty(travel):
    assert all(row["stop_name"].strip() for row in travel["stops"])


def test_each_place_has_most_stops(travel):
    stops = {row["stop_uid"] for row in travel["stops"]}
    for place in travel["destinations"]:
        reached = sum(1 for row in travel["stops"] if row["destination_id"] == place["id"])
        assert reached >= 0.9 * len(stops)


def test_districts_have_names_and_coordinates(districts):
    assert len(districts) > 0
    for d in districts:
        assert d["name"].strip() and d["city"] in {"Gdańsk", "Gdynia", "Sopot"}
        assert 54.20 <= d["lat"] <= 54.70 and 18.15 <= d["lon"] <= 18.95
