import io
import sys
import zipfile
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))

import upload_gtfs


def make_zip(names):
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as z:
        for name in names:
            z.writestr(name, "x\n")
    return buffer.getvalue()


def test_good_gtfs_passes():
    data = make_zip(["stops.txt", "routes.txt", "trips.txt", "stop_times.txt", "calendar.txt"])
    assert upload_gtfs.check_gtfs(data) is None


def test_html_error_page_is_not_a_zip():
    assert upload_gtfs.check_gtfs(b"<html>503 Service Unavailable</html>") == "not a zip file"


def test_empty_download_is_not_a_zip():
    assert upload_gtfs.check_gtfs(b"") == "not a zip file"


def test_zip_without_stop_times_is_rejected():
    data = make_zip(["stops.txt", "routes.txt", "trips.txt"])
    assert upload_gtfs.check_gtfs(data) == "missing stop_times.txt"


def test_upload_stops_without_secrets(monkeypatch):
    monkeypatch.delenv("DATABRICKS_HOST", raising=False)
    monkeypatch.delenv("DATABRICKS_TOKEN", raising=False)
    with pytest.raises(SystemExit):
        upload_gtfs.main()


def test_upload_refuses_plain_http(monkeypatch):
    monkeypatch.setenv("DATABRICKS_HOST", "http://example.com")
    monkeypatch.setenv("DATABRICKS_TOKEN", "not-a-real-token")
    with pytest.raises(SystemExit):
        upload_gtfs.main()
