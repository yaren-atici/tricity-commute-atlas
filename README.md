

https://github.com/user-attachments/assets/beba7d61-e4b9-48cb-93ad-3a874c27ae8a


# Tricity Commute Atlas

You need to be at Olivia Centre or on Sopot Pier at 08:30. When do you have to leave? This site answers that for every bus, tram and SKM stop in Gdańsk, Gdynia and Sopot, using the real timetables.

Live site: https://yaren-atici.github.io/tricity-commute-atlas/

## How it works

A GitHub Action that I start by hand downloads the public GTFS timetables of ZTM Gdańsk, ZKM Gdynia and SKM and uploads them to Databricks Free Edition. There they go through three notebooks:

- bronze: the raw files loaded into Delta tables
- silver: the three operators joined into one network for one normal Wednesday (school breaks are skipped)
- gold: a backwards Connection Scan Algorithm finds the latest time you can leave each stop and still arrive by 08:30. Walking between close stops counts, and you need 2 minutes to get on.

Gold writes one JSON file, and a static site on GitHub Pages reads it.

## Data quality

Silver has 13 checks (broken coordinates, unknown stops, trips that go back in time, ...) and gold has 8 (no negative times, nothing faster than 90 km/h door to door, the stop next to a place has to be quick, ...). If a check fails, the notebook stops and prints example rows. Gold does not run until silver passes, and every result goes into a `dq_history` table, so a feed that suddenly has a lot fewer trips gets noticed.

## Why not Azure SQL

I planned to serve the gold layer from Azure SQL Database. The free offer is not available in the regions my Azure for Students subscription allows (I tried Austria East, Spain Central and Belgium Central), and this project has one rule: everything stays free. So the site reads one JSON file instead, which is plenty for about 11,000 rows.

## Tests

`pytest` checks the scripts and the site data on every push: broken downloads, missing secrets, an http host, travel times outside the morning window, the same stop twice and stops outside Tricity.

## Built with

Python, PySpark, Delta Lake, pytest, Databricks Free Edition, GitHub Actions, GitHub Pages, MapLibre GL, three.js and OpenFreeMap. Everything is free.

## Data

- Timetables of ZTM Gdańsk, Open Gdańsk data portal, CC BY
- Timetables of ZKM Gdynia, Gdynia open data, CC BY
- Timetables of SKM Trójmiasto, bip.skm.pkp.pl/otwarte-dane
- Map: OpenFreeMap, map data and district names © OpenStreetMap contributors (ODbL)

A student project by Yaren, not connected to any of the operators.
