import { Map, NavigationControl } from "https://cdn.jsdelivr.net/npm/maplibre-gl@6.23.0/dist/maplibre-gl.mjs";

const DATA_URL = "data/travel_times.json";
const ARRIVE_BY = 8 * 60 + 30; // 08:30 in minutes after midnight

// short names for the buttons, the json has the long ones
const LABELS = {
  olivia_centre: "Olivia Centre",
  gdynia_waterfront: "Gdynia Waterfront",
  sopot_pier: "Sopot Pier",
  brzezno_pier: "Brzeźno Pier",
};

const OPERATORS = {
  ztm_gdansk: "ZTM Gdańsk",
  zkm_gdynia: "ZKM Gdynia",
  skm_trojmiasto: "SKM",
};

// minutes -> dot color, darker means faster
const STEPS = [
  { upTo: 15, color: "#1d1b17" },
  { upTo: 30, color: "#3f3b33" },
  { upTo: 45, color: "#6a6558" },
  { upTo: 60, color: "#958f80" },
  { upTo: 90, color: "#bdb7a8" },
  { upTo: null, color: "#dcd7cb" },
];

const SEA = "#2f8fd0";
const SEA_DEEP = "#0b6fb0";

let destinations = [];
let stops = {};          // stop_uid -> { name, operator, lat, lon, times: { destination_id: minutes } }
let current = "olivia_centre";
let selected = null;
let map = null;
let mapReady = false;

// ---------- small helpers ----------

function leaveBy(minutes) {
  const total = Math.floor(ARRIVE_BY - minutes); // round down, being a bit early is fine
  const h = Math.floor(total / 60);
  const m = total % 60;
  return String(h).padStart(2, "0") + ":" + String(m).padStart(2, "0");
}

function roundMin(minutes) {
  return Math.round(minutes);
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

function destName(id) {
  return LABELS[id] || id;
}

// strip Polish letters so "grabowek" finds "Grabówek"
function plain(text) {
  return text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/ł/g, "l");
}

// ---------- data ----------

async function loadData() {
  const response = await fetch(DATA_URL);
  if (!response.ok) throw new Error("could not load " + DATA_URL);
  const data = await response.json();

  destinations = data.destinations;
  for (const row of data.stops) {
    if (!stops[row.stop_uid]) {
      stops[row.stop_uid] = {
        id: row.stop_uid,
        name: row.stop_name,
        operator: OPERATORS[row.stop_uid.split(":")[0]] || "",
        lat: row.lat,
        lon: row.lon,
        times: {},
      };
    }
    stops[row.stop_uid].times[row.destination_id] = row.minutes;
  }

  document.getElementById("service-day").textContent = "Wednesday " + data.service_day;
  document.getElementById("downloaded").textContent = data.downloaded;
}

function stopsAsGeoJSON() {
  const features = [];
  for (const stop of Object.values(stops)) {
    const minutes = stop.times[current];
    if (minutes === undefined) continue;
    features.push({
      type: "Feature",
      id: features.length,
      geometry: { type: "Point", coordinates: [stop.lon, stop.lat] },
      properties: { id: stop.id, minutes: minutes },
    });
  }
  return { type: "FeatureCollection", features: features };
}

function destinationsAsGeoJSON() {
  return {
    type: "FeatureCollection",
    features: destinations.map((d) => ({
      type: "Feature",
      geometry: { type: "Point", coordinates: [d.lon, d.lat] },
      properties: { id: d.id, label: destName(d.id), active: d.id === current },
    })),
  };
}

// ---------- page parts ----------

function drawButtons() {
  const box = document.getElementById("dest-buttons");
  box.innerHTML = "";
  for (const d of destinations) {
    const button = document.createElement("button");
    button.type = "button";
    button.setAttribute("role", "radio");
    button.setAttribute("aria-checked", d.id === current ? "true" : "false");
    button.textContent = destName(d.id);
    const kind = document.createElement("span");
    kind.className = "kind";
    kind.textContent = d.kind === "beach" ? "beach" : "offices";
    button.appendChild(kind);
    button.addEventListener("click", () => chooseDestination(d.id));
    box.appendChild(button);
  }
}

function drawStats() {
  const minutes = Object.values(stops)
    .map((s) => s.times[current])
    .filter((m) => m !== undefined);

  const count = document.getElementById("stat-count");
  const med = document.getElementById("stat-median");
  const fast = document.getElementById("stat-30");

  count.textContent = minutes.length.toLocaleString("en-GB");
  med.textContent = roundMin(median(minutes)) + " min";
  fast.textContent = minutes.filter((m) => m <= 30).length.toLocaleString("en-GB");

  for (const el of [count, med, fast]) el.classList.remove("skeleton");
}

function drawLegend() {
  const legend = document.getElementById("legend");
  let html = '<div class="legend-title">Minutes before 08:30</div><div class="legend-row">';
  let from = 0;
  for (const step of STEPS) {
    const text = step.upTo === null ? from + "+" : from + "-" + step.upTo;
    html += '<div class="legend-item"><span class="legend-swatch" style="background:' + step.color + '"></span><span>' + text + "</span></div>";
    from = step.upTo;
  }
  legend.innerHTML = html + "</div>";
}

function drawPanel() {
  const empty = document.getElementById("panel-empty");
  const box = document.getElementById("panel-stop");
  if (!selected) {
    empty.hidden = false;
    box.hidden = true;
    return;
  }
  const stop = stops[selected];
  empty.hidden = true;
  box.hidden = false;

  document.getElementById("panel-name").textContent = stop.name;
  document.getElementById("panel-operator").textContent = stop.operator + " stop";
  document.getElementById("panel-dest").textContent = destName(current);

  const mine = stop.times[current];
  document.getElementById("panel-leave").textContent = mine === undefined ? "not possible" : leaveBy(mine);

  const body = document.getElementById("panel-table");
  body.innerHTML = "";
  for (const d of destinations) {
    const minutes = stop.times[d.id];
    const row = document.createElement("tr");
    if (d.id === current) row.className = "current";
    const cells = [
      destName(d.id),
      minutes === undefined ? "too far" : roundMin(minutes),
      minutes === undefined ? "" : leaveBy(minutes),
    ];
    for (const text of cells) {
      const td = document.createElement("td");
      td.textContent = text;
      row.appendChild(td);
    }
    body.appendChild(row);
  }
}

// ---------- map ----------

function colorExpression() {
  const expr = ["step", ["get", "minutes"], STEPS[0].color];
  for (let i = 0; i < STEPS.length - 1; i++) {
    expr.push(STEPS[i].upTo, STEPS[i + 1].color);
  }
  return expr;
}

function makeSeaBright() {
  // the sea is the only color on the page, so make it stand out
  if (map.getLayer("water")) {
    map.setPaintProperty("water", "fill-color", SEA);
  }
  if (map.getLayer("waterway")) {
    map.setPaintProperty("waterway", "line-color", SEA);
  }
  for (const id of ["water_name_point_label", "water_name_line_label", "waterway_line_label"]) {
    if (map.getLayer(id)) {
      map.setPaintProperty(id, "text-color", "#eaf4fb");
      map.setPaintProperty(id, "text-halo-color", SEA_DEEP);
    }
  }
}

function startMap() {
  map = new Map({
    container: "map",
    style: "https://tiles.openfreemap.org/styles/positron",
    center: [18.57, 54.43],
    zoom: 10.4,
    minZoom: 9,
    maxZoom: 17,
    attributionControl: { compact: true },
  });
  map.addControl(new NavigationControl({ showCompass: false }), "top-right");

  map.on("load", () => {
    makeSeaBright();

    map.addSource("stops", { type: "geojson", data: stopsAsGeoJSON() });
    map.addLayer({
      id: "stops",
      type: "circle",
      source: "stops",
      paint: {
        "circle-color": colorExpression(),
        "circle-radius": ["interpolate", ["linear"], ["zoom"], 9, 2, 12, 4, 15, 7],
        "circle-stroke-width": ["interpolate", ["linear"], ["zoom"], 9, 0, 12, 0.5],
        "circle-stroke-color": "#f6f4ef",
      },
    });
    map.addLayer({
      id: "stop-selected",
      type: "circle",
      source: "stops",
      filter: ["==", ["get", "id"], ""],
      paint: {
        "circle-radius": ["interpolate", ["linear"], ["zoom"], 9, 6, 15, 11],
        "circle-color": "rgba(0,0,0,0)",
        "circle-stroke-width": 3,
        "circle-stroke-color": SEA_DEEP,
      },
    });

    map.addSource("places", { type: "geojson", data: destinationsAsGeoJSON() });
    map.addLayer({
      id: "places",
      type: "circle",
      source: "places",
      paint: {
        "circle-radius": ["case", ["get", "active"], 9, 6],
        "circle-color": ["case", ["get", "active"], SEA_DEEP, "#f6f4ef"],
        "circle-stroke-width": 2,
        "circle-stroke-color": SEA_DEEP,
      },
    });
    map.addLayer({
      id: "places-label",
      type: "symbol",
      source: "places",
      layout: {
        "text-field": ["get", "label"],
        "text-font": ["Noto Sans Bold"],
        "text-size": 13,
        "text-offset": [0, 1.3],
        "text-anchor": "top",
      },
      paint: {
        "text-color": "#23211c",
        "text-halo-color": "#f6f4ef",
        "text-halo-width": 2,
      },
    });

    map.on("click", "stops", (e) => {
      if (e.features.length) selectStop(e.features[0].properties.id, false);
    });
    map.on("mouseenter", "stops", () => { map.getCanvas().style.cursor = "pointer"; });
    map.on("mouseleave", "stops", () => { map.getCanvas().style.cursor = ""; });

    mapReady = true;
  });
}

function refreshMap() {
  if (!mapReady) return;
  map.getSource("stops").setData(stopsAsGeoJSON());
  map.getSource("places").setData(destinationsAsGeoJSON());
  map.setFilter("stop-selected", ["==", ["get", "id"], selected || ""]);
}

// ---------- actions ----------

function chooseDestination(id) {
  current = id;
  drawButtons();
  drawStats();
  drawPanel();
  refreshMap();
}

function selectStop(id, flyThere) {
  selected = id;
  drawPanel();
  refreshMap();
  if (flyThere && mapReady) {
    const stop = stops[id];
    map.flyTo({ center: [stop.lon, stop.lat], zoom: 15, speed: 1.4 });
  }
}

// ---------- search ----------

function setupSearch() {
  const input = document.getElementById("search-input");
  const list = document.getElementById("search-results");
  const all = Object.values(stops).sort((a, b) => a.name.localeCompare(b.name, "pl"));
  input.disabled = false;

  input.addEventListener("input", () => {
    const query = plain(input.value.trim());
    list.innerHTML = "";
    if (query.length < 2) {
      list.hidden = true;
      return;
    }
    const found = all.filter((s) => plain(s.name).includes(query)).slice(0, 12);
    if (found.length === 0) {
      list.innerHTML = '<li class="none">No stop with that name</li>';
    }
    for (const stop of found) {
      const li = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      const name = document.createElement("span");
      name.textContent = stop.name;
      const op = document.createElement("span");
      op.className = "op";
      op.textContent = stop.operator;
      button.append(name, op);
      button.addEventListener("click", () => {
        list.hidden = true;
        input.value = stop.name;
        selectStop(stop.id, true);
      });
      li.appendChild(button);
      list.appendChild(li);
    }
    list.hidden = false;
  });

  input.addEventListener("keydown", (e) => {
    if (e.key === "Escape") list.hidden = true;
    if (e.key === "Enter") {
      const first = list.querySelector("button");
      if (first) first.click();
    }
  });

  document.addEventListener("click", (e) => {
    if (!e.target.closest(".search")) list.hidden = true;
  });
}

// ---------- start ----------

async function start() {
  drawLegend();
  startMap();
  try {
    await loadData();
  } catch (err) {
    console.error(err);
    document.getElementById("load-error").hidden = false;
    document.getElementById("panel-empty").hidden = true;
    return;
  }
  drawButtons();
  drawStats();
  setupSearch();
  if (mapReady) refreshMap();
  else map.once("load", refreshMap);
}

start();
