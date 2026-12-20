# Databricks notebook source
# MAGIC %md
# MAGIC # 01 Bronze
# MAGIC Takes the newest GTFS zip of each operator from the raw volume, unzips it
# MAGIC and loads every table as it is (all columns as text) into bronze Delta tables.
# MAGIC Each row keeps the operator name and the date the file was downloaded.

# COMMAND ----------

import os
import zipfile

RAW = "/Volumes/workspace/commute_atlas/raw"
SCHEMA = "workspace.commute_atlas"
FEEDS = ["ztm_gdansk", "zkm_gdynia", "skm_trojmiasto"]
TABLES = ["agency", "stops", "routes", "trips", "stop_times", "calendar", "calendar_dates"]

# COMMAND ----------

def newest_zip(feed):
    files = sorted(f for f in os.listdir(RAW + "/" + feed) if f.endswith(".zip"))
    if not files:
        raise Exception("no zip file for " + feed)
    return files[-1]


def unzip(feed, file_name):
    snapshot_date = file_name.replace(".zip", "")
    target = RAW + "/_extracted/" + feed + "/" + snapshot_date
    if not os.path.exists(target):
        os.makedirs(target)
        with zipfile.ZipFile(RAW + "/" + feed + "/" + file_name) as z:
            z.extractall(target)
    return target, snapshot_date

# COMMAND ----------

from pyspark.sql import functions as F

frames = {table: [] for table in TABLES}

for feed in FEEDS:
    folder, snapshot_date = unzip(feed, newest_zip(feed))
    print(feed, snapshot_date, sorted(os.listdir(folder)))

    frequencies = folder + "/frequencies.txt"
    if os.path.exists(frequencies) and len(open(frequencies).readlines()) > 1:
        raise Exception(feed + " uses frequencies.txt, those trips would be lost")

    for table in TABLES:
        path = folder + "/" + table + ".txt"
        if not os.path.exists(path):
            print("  no", table)
            continue
        df = spark.read.option("header", True).option("inferSchema", False).csv(path)
        # some files start with a BOM, which ends up in the first column name
        for col in df.columns:
            clean = col.replace("\ufeff", "").strip()
            if clean != col:
                df = df.withColumnRenamed(col, clean)
        df = df.withColumn("feed", F.lit(feed)).withColumn("snapshot_date", F.lit(snapshot_date))
        frames[table].append(df)

# COMMAND ----------

for table, dfs in frames.items():
    if not dfs:
        print("skipped", table)
        continue
    result = dfs[0]
    for df in dfs[1:]:
        result = result.unionByName(df, allowMissingColumns=True)
    (result.write.mode("overwrite")
        .option("overwriteSchema", True)
        .saveAsTable(SCHEMA + ".bronze_" + table))
    print("bronze_" + table, result.count(), "rows")

# COMMAND ----------

# MAGIC %sql
# MAGIC SELECT feed, count(*) AS stops FROM workspace.commute_atlas.bronze_stops GROUP BY feed ORDER BY feed
