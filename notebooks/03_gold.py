# Databricks notebook source
# MAGIC %md
# MAGIC # 03 Gold
# MAGIC For every stop: how late can you leave and still arrive at each destination by 08:30?
# MAGIC
# MAGIC It uses the Connection Scan Algorithm, run backwards from the destination:
# MAGIC every pair of stops a vehicle drives between is one "connection", and going through
# MAGIC them from the latest to the earliest tells the latest time you need to be at each stop.
# MAGIC Walking between stops that are close to each other is allowed, and every time you get on
# MAGIC a vehicle you need to be at the stop 2 minutes early.

# COMMAND ----------

import json
import math
from datetime import datetime
from pyspark.sql import functions as F
from pyspark.sql.window import Window

SCHEMA = "workspace.commute_atlas"
EXPORT = "/Volumes/workspace/commute_atlas/raw/_export"

ARRIVE_BY = 8 * 3600 + 30 * 60      # 08:30
EARLIEST = 5 * 3600 + 30 * 60       # look at trips from 05:30
BOARD_BUFFER = 120                  # be at the stop 2 minutes before you get on
WALK_SPEED = 1.25                   # metres per second, about 4.5 km/h
DETOUR = 1.3                        # streets are not straight lines
MAX_WALK_BETWEEN_STOPS = 400        # metres
MAX_WALK_TO_DESTINATION = 1500      # metres, if walking all the way is faster than a bus, walking wins

# coordinates checked against Wikipedia and other sources (see README)
DESTINATIONS = [
    ("olivia_centre", "Olivia Centre, Oliwa", "office", 54.4037, 18.5706),
    ("gdynia_waterfront", "Gdynia Waterfront", "office", 54.52167, 18.54889),
    ("sopot_pier", "Sopot Pier", "beach", 54.447778, 18.576111),
    ("brzezno_pier", "Brzeźno Pier", "beach", 54.414108, 18.624922),
]

# COMMAND ----------

def distance_m(lat1, lon1, lat2, lon2):
    # haversine distance in metres
    r = 6371000
    p1 = math.radians(lat1)
    p2 = math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(math.sqrt(a))


def walk_seconds(metres):
    return int(metres * DETOUR / WALK_SPEED)

# COMMAND ----------

if not spark.catalog.tableExists(SCHEMA + ".silver_service_day"):
    raise Exception("silver did not pass its checks, run 02 again first")
service_day = spark.table(SCHEMA + ".silver_service_day").first().service_day

stops = spark.table(SCHEMA + ".silver_stops").select("stop_uid", "stop_name", "lat", "lon", "in_tricity", "feed").toPandas()
print(len(stops), "stops")

same_stop = set()
kept = {}
for row in stops[stops.in_tricity == True].sort_values("stop_uid").itertuples():
    twin = [k for k in kept.get(row.stop_name, []) if distance_m(row.lat, row.lon, k.lat, k.lon) < 10]
    if twin:
        same_stop.add(row.stop_uid)
    else:
        kept.setdefault(row.stop_name, []).append(row)
print(len(same_stop), "stops are in two timetables, they are shown once")

# connections: from one stop of a trip to the next one
w = Window.partitionBy("trip_uid").orderBy("stop_sequence")
connections = (spark.table(SCHEMA + ".silver_stop_times")
               .withColumn("next_stop", F.lead("stop_uid").over(w))
               .withColumn("next_arrival", F.lead("arrival_sec").over(w))
               .where(F.col("next_stop").isNotNull())
               .where((F.col("departure_sec") >= EARLIEST) & (F.col("next_arrival") <= ARRIVE_BY))
               .select("trip_uid", "stop_sequence", F.col("stop_uid").alias("from_stop"), F.col("departure_sec").alias("dep"),
                       F.col("next_stop").alias("to_stop"), F.col("next_arrival").alias("arr"))
               # latest first; stop_sequence keeps the order right when times are equal
               .orderBy(F.col("dep").desc(), F.col("arr").desc(), F.col("stop_sequence").desc())
               .toPandas())
print(len(connections), "connections between 05:30 and 08:30")

# COMMAND ----------

# walking links between stops that are close, found with a simple grid so we
# don't compare every stop with every other stop
cell = 0.005
grid = {}
for row in stops.itertuples():
    key = (int(row.lat / cell), int(row.lon / cell))
    grid.setdefault(key, []).append(row)

footpaths = {}  # stop -> list of (neighbour, seconds)
for row in stops.itertuples():
    ky, kx = int(row.lat / cell), int(row.lon / cell)
    for dy in (-1, 0, 1):
        for dx in (-1, 0, 1):
            for other in grid.get((ky + dy, kx + dx), []):
                if other.stop_uid == row.stop_uid:
                    continue
                d = distance_m(row.lat, row.lon, other.lat, other.lon)
                if d <= MAX_WALK_BETWEEN_STOPS:
                    footpaths.setdefault(row.stop_uid, []).append((other.stop_uid, walk_seconds(d)))
print(sum(len(v) for v in footpaths.values()), "walking links")

# COMMAND ----------

def latest_times(dest_lat, dest_lon):
    # latest time you need to be at each stop to reach the destination by ARRIVE_BY
    need = {}

    def set_need(stop, t):
        if t > need.get(stop, -1):
            need[stop] = t
            for other, secs in footpaths.get(stop, []):
                if t - secs > need.get(other, -1):
                    need[other] = t - secs

    for row in stops.itertuples():
        d = distance_m(row.lat, row.lon, dest_lat, dest_lon)
        if d <= MAX_WALK_TO_DESTINATION:
            set_need(row.stop_uid, ARRIVE_BY - walk_seconds(d))

    on_good_trip = set()
    for c in connections.itertuples():
        if c.trip_uid in on_good_trip or c.arr <= need.get(c.to_stop, -1):
            on_good_trip.add(c.trip_uid)
            set_need(c.from_stop, c.dep - BOARD_BUFFER)
    return need

# COMMAND ----------

rows = []
for dest_id, dest_name, kind, lat, lon in DESTINATIONS:
    need = latest_times(lat, lon)
    reached = 0
    for row in stops.itertuples():
        if not row.in_tricity or row.stop_uid in same_stop or row.stop_uid not in need:
            continue
        reached += 1
        rows.append((row.stop_uid, row.stop_name, float(row.lat), float(row.lon), row.feed,
                     dest_id, dest_name, kind, int(need[row.stop_uid]),
                     round((ARRIVE_BY - need[row.stop_uid]) / 60, 1)))
    print(dest_name.ljust(24), reached, "stops can make it by 08:30")

gold = spark.createDataFrame(rows, "stop_uid string, stop_name string, lat double, lon double, feed string, "
                                   "destination_id string, destination string, kind string, "
                                   "leave_stop_sec int, minutes double")
gold.write.mode("overwrite").option("overwriteSchema", True).saveAsTable(SCHEMA + ".gold_travel_times")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Checks and export for the website

# COMMAND ----------

gold = spark.table(SCHEMA + ".gold_travel_times")
tricity_stops = stops[(stops.in_tricity == True) & ~stops.stop_uid.isin(same_stop)]

# straight line from each stop to its destination, nothing in the city goes faster than 90 km/h door to door
dest_points = {d[0]: (d[3], d[4]) for d in DESTINATIONS}
impossible = []
for row in gold.select("stop_name", "lat", "lon", "destination_id", "minutes").collect():
    lat, lon = dest_points[row.destination_id]
    km = distance_m(row.lat, row.lon, lat, lon) / 1000
    if row.minutes > 0 and km / (row.minutes / 60) > 90:
        impossible.append((row.stop_name, row.destination_id, row.minutes, round(km, 1)))

# a stop right next to the place has to be quick
far_from_close = []
for dest_id, (lat, lon) in dest_points.items():
    nearest = min(tricity_stops.itertuples(), key=lambda r: distance_m(r.lat, r.lon, lat, lon))
    found = gold.where((F.col("stop_uid") == nearest.stop_uid) & (F.col("destination_id") == dest_id)).collect()
    if not found or found[0].minutes > 20:
        far_from_close.append((dest_id, nearest.stop_name))

reached = gold.groupBy("destination_id").count().collect()
low_coverage = [(r.destination_id, r["count"]) for r in reached if r["count"] < 0.9 * len(tricity_stops)]
missing = [d[0] for d in DESTINATIONS if d[0] not in [r.destination_id for r in reached]]

examples = {
    "negative travel times": gold.where(F.col("minutes") < 0).select("stop_name", "destination_id", "minutes").take(5),
    "times longer than the window": gold.where(F.col("minutes") > (ARRIVE_BY - EARLIEST) / 60)
                                        .select("stop_name", "destination_id", "minutes").take(5),
    "destinations with no stops": missing,
    "places under 90% of the stops": low_coverage,
    "places whose closest stop is slow": far_from_close,
    "faster than 90 km/h door to door": impossible,
    "duplicate rows": gold.groupBy("stop_uid", "destination_id").count().where(F.col("count") > 1).take(5),
    "same stop shown twice": gold.groupBy("destination_id", "stop_name", F.round("lat", 4), F.round("lon", 4))
                                 .count().where(F.col("count") > 1).take(5),
}
checks = {
    "negative travel times": gold.where(F.col("minutes") < 0).count(),
    "times longer than the window": gold.where(F.col("minutes") > (ARRIVE_BY - EARLIEST) / 60).count(),
    "destinations with no stops": len(missing),
    "places under 90% of the stops": len(low_coverage),
    "places whose closest stop is slow": len(far_from_close),
    "faster than 90 km/h door to door": len(impossible),
    "duplicate rows": gold.count() - gold.select("stop_uid", "destination_id").distinct().count(),
    "same stop shown twice": gold.groupBy("destination_id", "stop_name", F.round("lat", 4), F.round("lon", 4))
                                .count().where(F.col("count") > 1).count(),
}
for name, value in checks.items():
    print(name.ljust(34), value)

run_at = datetime.now()
results = [(run_at, service_day, "gold", name, int(value)) for name, value in checks.items()]
results += [(run_at, service_day, "gold", "stops to " + r.destination_id, int(r["count"])) for r in reached]
spark.createDataFrame(results, "run_at timestamp, service_day string, layer string, name string, value long") \
    .write.mode("append").saveAsTable(SCHEMA + ".dq_history")

problems = [name for name, value in checks.items() if value > 0]
for name in problems:
    print()
    print("examples for:", name)
    for example in examples[name][:5]:
        print("  ", example)
if problems:
    raise Exception("gold checks failed: " + ", ".join(problems))

gold.groupBy("destination").agg(F.count("*").alias("stops"),
                                F.round(F.percentile_approx("minutes", 0.5), 1).alias("median_min"),
                                F.max("minutes").alias("max_min")).orderBy("destination").show(truncate=False)

snapshot = spark.table(SCHEMA + ".silver_stops").agg(F.max("snapshot_date")).first()[0]
export = {
    "service_day": service_day,
    "downloaded": str(snapshot),
    "arrive_by": "08:30",
    "destinations": [{"id": d[0], "name": d[1], "kind": d[2], "lat": d[3], "lon": d[4]} for d in DESTINATIONS],
    "stops": [r.asDict() for r in gold.select("stop_uid", "stop_name", "lat", "lon", "destination_id", "minutes").collect()],
}
if len(export["stops"]) != gold.count():
    raise Exception("export lost rows")
dbutils.fs.mkdirs(EXPORT)
with open(EXPORT + "/travel_times.json", "w") as f:
    json.dump(export, f)
print("exported", len(export["stops"]), "rows")
