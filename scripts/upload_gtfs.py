# Downloads the public transport timetables (GTFS) of Gdansk, Gdynia and SKM
# and uploads them to a Databricks volume.
# Databricks Free Edition can't reach these sites, so GitHub Actions
# downloads the files and sends them in.

import io
import os
import sys
import urllib.request
import zipfile
from datetime import date

FEEDS = {
    "ztm_gdansk": "https://ckan.multimediagdansk.pl/dataset/c24aa637-3619-4dc2-a171-a23eec8f2172/resource/30e783e4-2bec-4a7d-bb22-ee3e3b26ca96/download/gtfsgoogle.zip",
    "zkm_gdynia": "https://api.zdiz.gdynia.pl/pt/gtfs.zip",
    # SKM asks to download it after 04:00, when the daily update is done
    "skm_trojmiasto": "https://www.skm.pkp.pl/gtfs-mi-kpd.zip",
}

VOLUME = "/Volumes/workspace/commute_atlas/raw"


def download(url):
    request = urllib.request.Request(url, headers={"User-Agent": "tricity-commute-atlas"})
    with urllib.request.urlopen(request, timeout=120) as response:
        return response.read()


def check_gtfs(data):
    # a GTFS file is a zip with at least these tables inside
    if not zipfile.is_zipfile(io.BytesIO(data)):
        return "not a zip file"
    names = zipfile.ZipFile(io.BytesIO(data)).namelist()
    for needed in ["stops.txt", "routes.txt", "trips.txt", "stop_times.txt"]:
        if needed not in names:
            return "missing " + needed
    return None


def upload(host, token, path, data):
    url = host.rstrip("/") + "/api/2.0/fs/files" + path + "?overwrite=true"
    request = urllib.request.Request(url, data=data, method="PUT")
    request.add_header("Authorization", "Bearer " + token)
    request.add_header("Content-Type", "application/octet-stream")
    with urllib.request.urlopen(request, timeout=120) as response:
        return response.status


def main():
    host = os.environ.get("DATABRICKS_HOST", "")
    token = os.environ.get("DATABRICKS_TOKEN", "")
    if not host or not token:
        print("DATABRICKS_HOST or DATABRICKS_TOKEN is not set")
        sys.exit(1)
    # the token must never go over plain http
    if not host.startswith("https://"):
        print("DATABRICKS_HOST has to start with https://")
        sys.exit(1)

    today = date.today().isoformat()
    failed = False

    for name, url in FEEDS.items():
        print("Downloading", name)
        try:
            data = download(url)
        except Exception as error:
            # one operator being down should not stop the others
            print("  download failed:", error)
            failed = True
            continue
        problem = check_gtfs(data)
        if problem:
            print("  skipped:", problem)
            failed = True
            continue

        path = VOLUME + "/" + name + "/" + today + ".zip"
        status = upload(host, token, path, data)
        print("  uploaded", round(len(data) / 1024), "KB to", path, "status", status)

    if failed:
        sys.exit(1)


if __name__ == "__main__":
    main()
