# Databricks notebook source
# MAGIC %md
# MAGIC # 02 Silver
# MAGIC Cleans the bronze tables and joins the three operators into one network:
# MAGIC - ids get the operator name in front (stop 1 in Gdansk and stop 1 in Gdynia are different stops)
# MAGIC - coordinates become numbers, times become seconds after midnight (GTFS allows 25:10:00 for late trips)
# MAGIC - only trips that run on one normal weekday are kept, the same day for all three operators
# MAGIC   (school breaks and holidays are skipped, many school trips don't run then)
# MAGIC
# MAGIC Data quality checks run at the end and stop the notebook if something looks wrong.
# MAGIC Gold only runs after they pass, and every result is saved in `dq_history`.

# COMMAND ----------

from datetime import date, datetime, timedelta
from pyspark.sql import functions as F

SCHEMA = "workspace.commute_atlas"
spark.sql("DROP TABLE IF EXISTS " + SCHEMA + ".silver_service_day")

# a stop outside Poland means a broken coordinate (for example 0, 0)
POLAND_LAT = (49.0, 55.0)
POLAND_LON = (14.0, 24.2)

# the area the map shows, from Wejherowo to Pruszcz Gdanski.
# SKM trains also go much further (Slupsk, Elblag, Ilawa), those stops stay in the
# network for the travel times but are not shown on the map
TRICITY_LAT = (54.20, 54.70)
TRICITY_LON = (18.15, 18.95)

# days that are not a normal working day for schools in Pomorskie (school year 2026/2027,
# from the calendar of the Ministry of Education). Add the next school year here when it is out
NOT_NORMAL = [
    ("2026-12-23", "2027-01-06"),  # winter break, New Year and Epiphany
    ("2027-02-01", "2027-02-14"),  # winter holidays in Pomorskie
    ("2027-03-25", "2027-03-30"),  # Easter break
    ("2027-06-26", "2027-08-31"),  # summer holidays
]


def is_normal_day(day):
    text = day.isoformat()
    return not any(start <= text <= end for start, end in NOT_NORMAL)


def uid(feed_col, id_col):
    return F.concat_ws(":", F.col(feed_col), F.trim(F.col(id_col)))


def to_seconds(col_name):
    # "6:05:00" or "25:10:00" -> seconds after midnight
    parts = F.split(F.trim(F.col(col_name)), ":")
    return (parts.getItem(0).cast("int") * 3600
            + parts.getItem(1).cast("int") * 60
            + parts.getItem(2).cast("int"))

# COMMAND ----------

# MAGIC %md
# MAGIC ## Pick the day
# MAGIC The first normal Wednesday (no school break or holiday) after the newest download
# MAGIC on which all three operators have trips.

# COMMAND ----------

calendar = spark.table(SCHEMA + ".bronze_calendar")
calendar_dates = spark.table(SCHEMA + ".bronze_calendar_dates")
bronze_trips = spark.table(SCHEMA + ".bronze_trips")
feeds = [r.feed for r in bronze_trips.select("feed").distinct().collect()]


def services_on(day):
    # services from calendar.txt that run on this weekday and date range
    weekday = day.strftime("%A").lower()
    day_str = day.strftime("%Y%m%d")
    regular = (calendar
               .where((F.col("start_date") <= day_str) & (F.col("end_date") >= day_str))
               .where(F.col(weekday) == "1")
               .select("feed", "service_id"))
    # exceptions: 1 = added on this date, 2 = removed on this date
    added = (calendar_dates.where((F.col("date") == day_str) & (F.col("exception_type") == "1"))
             .select("feed", "service_id"))
    removed = (calendar_dates.where((F.col("date") == day_str) & (F.col("exception_type") == "2"))
               .select("feed", "service_id"))
    return regular.union(added).distinct().join(removed, ["feed", "service_id"], "left_anti")


newest = max(r.snapshot_date for r in bronze_trips.select("snapshot_date").distinct().collect())
day = datetime.strptime(newest, "%Y-%m-%d").date() + timedelta(days=1)
chosen = None
for _ in range(42):
    if day.weekday() == 2 and is_normal_day(day):
        # an operator counts only if it has real trips on that day, not just a calendar entry
        running = set(r.feed for r in bronze_trips.join(services_on(day), ["feed", "service_id"])
                      .select("feed").distinct().collect())
        if all(f in running for f in feeds):
            chosen = day
            break
    day = day + timedelta(days=1)

if chosen is None:
    raise Exception("no normal Wednesday in the next 6 weeks where all operators run, "
                    "download newer timetables after the break and run again")
print("service day:", chosen)
services = services_on(chosen)

# COMMAND ----------

bronze_stops = spark.table(SCHEMA + ".bronze_stops")
# not every operator fills these two optional columns
for optional in ["location_type", "parent_station"]:
    if optional not in bronze_stops.columns:
        bronze_stops = bronze_stops.withColumn(optional, F.lit(None).cast("string"))

stops = (bronze_stops
         .select(uid("feed", "stop_id").alias("stop_uid"),
                 # SKM writes some big stations in capitals (GDANSK WRZESZCZ), make them look like the rest
                 F.when(F.trim("stop_name") == F.upper(F.trim("stop_name")), F.initcap(F.trim("stop_name")))
                  .otherwise(F.trim("stop_name")).alias("stop_name"),
                 F.col("stop_lat").cast("double").alias("lat"),
                 F.col("stop_lon").cast("double").alias("lon"),
                 F.coalesce(F.col("location_type").cast("int"), F.lit(0)).alias("location_type"),
                 F.when(F.trim("parent_station") != "", uid("feed", "parent_station")).alias("parent_uid"),
                 "feed", "snapshot_date")
         .withColumn("in_tricity", F.col("lat").between(*TRICITY_LAT) & F.col("lon").between(*TRICITY_LON)))

routes = (spark.table(SCHEMA + ".bronze_routes")
          .select(uid("feed", "route_id").alias("route_uid"),
                  F.trim("route_short_name").alias("route_name"),
                  F.col("route_type").cast("int").alias("route_type"),
                  "feed"))

trips = (spark.table(SCHEMA + ".bronze_trips")
         .join(services, ["feed", "service_id"])
         .select(uid("feed", "trip_id").alias("trip_uid"),
                 uid("feed", "route_id").alias("route_uid"),
                 "feed"))

stop_times = (spark.table(SCHEMA + ".bronze_stop_times")
              .select(uid("feed", "trip_id").alias("trip_uid"),
                      uid("feed", "stop_id").alias("stop_uid"),
                      F.col("stop_sequence").cast("int").alias("stop_sequence"),
                      to_seconds("arrival_time").alias("arrival_sec"),
                      to_seconds("departure_time").alias("departure_sec"))
              .join(trips.select("trip_uid"), "trip_uid"))

# COMMAND ----------

stops.write.mode("overwrite").option("overwriteSchema", True).saveAsTable(SCHEMA + ".silver_stops")
routes.write.mode("overwrite").option("overwriteSchema", True).saveAsTable(SCHEMA + ".silver_routes")
trips.write.mode("overwrite").option("overwriteSchema", True).saveAsTable(SCHEMA + ".silver_trips")
stop_times.write.mode("overwrite").option("overwriteSchema", True).saveAsTable(SCHEMA + ".silver_stop_times")

# COMMAND ----------

# MAGIC %md
# MAGIC ## Data quality checks

# COMMAND ----------

from pyspark.sql.window import Window

stops = spark.table(SCHEMA + ".silver_stops")
stop_times = spark.table(SCHEMA + ".silver_stop_times")
trips = spark.table(SCHEMA + ".silver_trips")
routes = spark.table(SCHEMA + ".silver_routes")

# every stop of a trip next to the stop that comes after it
w = Window.partitionBy("trip_uid").orderBy("stop_sequence")
legs = (stop_times
        .withColumn("next_stop", F.lead("stop_uid").over(w))
        .withColumn("next_arrival", F.lead("arrival_sec").over(w))
        .where(F.col("next_stop").isNotNull())
        .join(stops.select(F.col("stop_uid"), F.col("lat").alias("lat1"), F.col("lon").alias("lon1")), "stop_uid")
        .join(stops.select(F.col("stop_uid").alias("next_stop"), F.col("lat").alias("lat2"), F.col("lon").alias("lon2")), "next_stop")
        .withColumn("km", F.sqrt(F.pow((F.col("lat2") - F.col("lat1")) * 111.32, 2)
                                 + F.pow((F.col("lon2") - F.col("lon1")) * 111.32 * F.cos(F.radians("lat1")), 2)))
        .withColumn("seconds", F.col("next_arrival") - F.col("departure_sec")))

stops_per_trip = stop_times.groupBy("trip_uid").count()

bad_rows = {
    "stops without coordinates": stops.where(F.col("lat").isNull() | F.col("lon").isNull()),
    "stops outside Poland": stops.where(~F.col("lat").between(*POLAND_LAT) | ~F.col("lon").between(*POLAND_LON)),
    "duplicate stop ids": stops.groupBy("stop_uid").count().where(F.col("count") > 1),
    "duplicate trip ids": trips.groupBy("trip_uid").count().where(F.col("count") > 1),
    "trips with an unknown route": trips.join(routes, "route_uid", "left_anti"),
    "trips with less than 2 stops": trips.join(stops_per_trip, "trip_uid", "left")
                                         .where(F.coalesce(F.col("count"), F.lit(0)) < 2),
    "stop times with a broken time": stop_times.where(F.col("arrival_sec").isNull() | F.col("departure_sec").isNull()),
    "stop times with a broken sequence": stop_times.where(F.col("stop_sequence").isNull()),
    "same stop number twice in a trip": stop_times.groupBy("trip_uid", "stop_sequence").count().where(F.col("count") > 1),
    "times after 48:00": stop_times.where((F.col("arrival_sec") > 48 * 3600) | (F.col("departure_sec") > 48 * 3600)),
    "stop times at an unknown stop": stop_times.join(stops, "stop_uid", "left_anti"),
    "departures before arrivals": stop_times.where(F.col("departure_sec") < F.col("arrival_sec")),
    # the next stop can not be reached before leaving the one before it
    "trips that go back in time": legs.where(F.col("seconds") < 0),
}
checks = {name: df.count() for name, df in bad_rows.items()}
for name, value in checks.items():
    print(name.ljust(34), value)

# warnings only: timetables round to whole minutes, so a short hop can look very fast.
# a lot of these would mean wrong coordinates
too_fast = legs.where((F.col("seconds") > 0) & (F.col("km") / (F.col("seconds") / 3600) > 160))
print()
print("warning, hops faster than 160 km/h:", too_fast.count(), "of", legs.count())
too_fast.select("trip_uid", "stop_uid", "next_stop", F.round("km", 2).alias("km"), "seconds").show(5, truncate=False)

print()
print("trips on", chosen)
trips.groupBy("feed").count().orderBy("feed").show()
print("stops inside the map area")
stops.groupBy("feed", "in_tricity").count().orderBy("feed", "in_tricity").show()
print("stops by type (0 = stop or platform, 1 = station)")
stops.groupBy("feed", "location_type").count().orderBy("feed", "location_type").show()

trip_counts = {r.feed: r["count"] for r in trips.groupBy("feed").count().collect()}
history = SCHEMA + ".dq_history"
fewer_trips = []
if spark.catalog.tableExists(history):
    last_run = spark.table(history).where(F.col("layer") == "silver").agg(F.max("run_at")).first()[0]
    before = {r.name: r.value for r in spark.table(history).where(F.col("run_at") == last_run).collect()}
    for feed, count in trip_counts.items():
        old = before.get("trips " + feed)
        if old and count < 0.7 * old:
            fewer_trips.append(feed + " " + str(old) + " -> " + str(count))
if fewer_trips:
    print("warning, a lot fewer trips than last time:", ", ".join(fewer_trips))

run_at = datetime.now()
results = [(run_at, str(chosen), "silver", name, int(value)) for name, value in checks.items()]
results += [(run_at, str(chosen), "silver", "trips " + feed, int(count)) for feed, count in trip_counts.items()]
spark.createDataFrame(results, "run_at timestamp, service_day string, layer string, name string, value long") \
    .write.mode("append").saveAsTable(history)

problems = [name for name, value in checks.items() if value > 0]
for name in problems:
    print()
    print("examples for:", name)
    bad_rows[name].show(5, truncate=False)
if problems:
    raise Exception("data quality checks failed: " + ", ".join(problems))

spark.createDataFrame([(str(chosen),)], "service_day string") \
    .write.mode("overwrite").saveAsTable(SCHEMA + ".silver_service_day")
print("checks passed, gold can run")
