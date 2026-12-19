import { Map, NavigationControl } from "https://cdn.jsdelivr.net/npm/maplibre-gl@6.23.0/dist/maplibre-gl.mjs";

const DATA_URL = "data/travel_times.json";
const DISTRICTS_URL = "data/districts.json";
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

// minute groups for the colors
const STEPS = [15, 30, 45, 60, 90, null];

// three color themes, each goes from fast (first) to slow (last)
const THEMES = {
  baltic: {
    label: "Baltic",
    ramp: ["#0b2545", "#134074", "#1f6f8b", "#3f9ca6", "#9ccbbf", "#ece2c6"],
    pick: "#e07a2e",
    hover: "#f2b27a",
    sea: "#2f8fd0",
    seaDeep: "#0b6fb0",
  },
  sunrise: {
    label: "Sunrise",
    ramp: ["#4a0f24", "#7f1d2d", "#b4372d", "#dc6a2f", "#f0a865", "#f6dfbd"],
    pick: "#0b6fb0",
    hover: "#8fc1e6",
    sea: "#3a8fcb",
    seaDeep: "#0b5f99",
  },
  forest: {
    label: "Forest and sea",
    ramp: ["#0f2e1d", "#1c4a2e", "#2f6a3e", "#5b8a55", "#9db98a", "#e2e5d4"],
    pick: "#0b6fb0",
    hover: "#8fc1e6",
    sea: "#2f8fd0",
    seaDeep: "#0b6fb0",
  },
};

// the land around the towers, the same for every theme
const WOOD = "#cfe0c3";
const PARK = "#d9e7cc";
const SAND = "#efe2bf";
const RAIL = "#2b2925";

// short facts about the four places (sources: Wikipedia and the operators of the places)
const FACTS = {
  olivia_centre: "The biggest business park in northern Poland, with Olivia Star, the tallest building in the north.",
  gdynia_waterfront: "New offices on the harbour, right next to Sea Towers.",
  sopot_pier: "511.5 m long, the longest wooden pier in Europe.",
  brzezno_pier: "A quieter 136 m pier on the Gdańsk beach.",
};

// the city is cut into squares of about 450 m for the 3D view
const CELL_LAT = 0.004;
const CELL_LON = 0.0068;
// a square gets taller the faster you reach the place: 0 min = 2.5 km, 120 min or more = flat.
// squared, so the fast areas stand out and the slow ones stay low
const TALLEST = 2500;
const SLOWEST = 120;

// where the camera goes for each place (bearing turns the map a bit so the towers look 3D)
const CAMERA = {
  olivia_centre: { center: [18.565, 54.40], zoom: 10.9, bearing: -24 },
  gdynia_waterfront: { center: [18.52, 54.48], zoom: 10.7, bearing: 18 },
  sopot_pier: { center: [18.56, 54.43], zoom: 10.8, bearing: -12 },
  brzezno_pier: { center: [18.60, 54.39], zoom: 10.9, bearing: -32 },
};

const calmMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

let destinations = [];
let stops = {};          // stop_uid -> { name, operator, lat, lon, times: { destination_id: minutes } }
let cells = [];          // squares for the 3D view
let current = "olivia_centre";
let shown = "olivia_centre"; // which place the towers show right now (changes during the animation)
let selected = null;
let view = "3d";
let map = null;
let mapReady = false;
let hoveredStop = null;
let hoveredCell = null;
let animation = null;
let districts = [];
let theme = "baltic";
try {
  const saved = localStorage.getItem("atlas-theme");
  if (saved && THEMES[saved]) theme = saved;
} catch (err) {
  // storage can be blocked, then we just use the default
}

// ---------- small helpers ----------

function leaveBy(minutes) {
  const total = Math.floor(ARRIVE_BY - minutes); // round down, being a bit early is fine
  const h = Math.floor(total / 60);
  const m = total % 60;
  return String(h).padStart(2, "0") + ":" + String(m).padStart(2, "0");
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

// metres between two points, good enough for a city
function metres(lat1, lon1, lat2, lon2) {
  const dy = (lat2 - lat1) * 111320;
  const dx = (lon2 - lon1) * 111320 * Math.cos(lat1 * Math.PI / 180);
  return Math.sqrt(dx * dx + dy * dy);
}

function towerHeight(minutes) {
  if (minutes === undefined) return 0;
  const share = Math.max(0, (SLOWEST - minutes) / SLOWEST);
  return Math.max(40, share * share * TALLEST);
}

function easeInOut(t) {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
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
  buildCells();

  try {
    const res = await fetch(DISTRICTS_URL);
    if (res.ok) districts = (await res.json()).districts;
  } catch (err) {
    console.error(err);
  }
  giveStopsADistrict();
}

// every stop belongs to the closest district point (up to 2.5 km away)
function giveStopsADistrict() {
  for (const stop of Object.values(stops)) {
    let best = null;
    let bestDist = 2500;
    for (const d of districts) {
      const dist = metres(stop.lat, stop.lon, d.lat, d.lon);
      if (dist < bestDist) {
        bestDist = dist;
        best = d;
      }
    }
    stop.district = best;
  }
}

// put every stop in its square and keep the fastest time per place
function buildCells() {
  const byKey = {};
  for (const stop of Object.values(stops)) {
    const row = Math.floor(stop.lat / CELL_LAT);
    const col = Math.floor(stop.lon / CELL_LON);
    const key = row + "_" + col;
    if (!byKey[key]) byKey[key] = { row: row, col: col, stops: [], best: {} };
    const cell = byKey[key];
    cell.stops.push(stop.id);
    for (const [dest, minutes] of Object.entries(stop.times)) {
      if (cell.best[dest] === undefined || minutes < cell.best[dest]) cell.best[dest] = minutes;
    }
  }
  cells = Object.values(byKey);
}

function cellsAsGeoJSON() {
  const gap = 0.12; // small gap so the squares look like separate towers
  return {
    type: "FeatureCollection",
    features: cells.map((cell, i) => {
      const south = (cell.row + gap) * CELL_LAT;
      const north = (cell.row + 1 - gap) * CELL_LAT;
      const west = (cell.col + gap) * CELL_LON;
      const east = (cell.col + 1 - gap) * CELL_LON;
      const props = { index: i };
      for (const d of destinations) {
        const minutes = cell.best[d.id];
        props["h_" + d.id] = towerHeight(minutes);
        props["m_" + d.id] = minutes === undefined ? 999 : minutes;
      }
      return {
        type: "Feature",
        id: i,
        geometry: { type: "Polygon", coordinates: [[[west, south], [east, south], [east, north], [west, north], [west, south]]] },
        properties: props,
      };
    }),
  };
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

function drawViewButtons() {
  for (const button of document.querySelectorAll("#view-buttons button")) {
    button.setAttribute("aria-checked", button.dataset.view === view ? "true" : "false");
  }
}

// counts up from the old number to the new one
function countTo(el, target, suffix) {
  const start = Number(el.dataset.value || 0);
  el.dataset.value = target;
  el.classList.remove("skeleton");
  if (calmMotion || start === target) {
    el.textContent = target.toLocaleString("en-GB") + suffix;
    return;
  }
  const began = performance.now();
  function step(now) {
    const t = Math.min(1, (now - began) / 700);
    const value = Math.round(start + (target - start) * easeInOut(t));
    el.textContent = value.toLocaleString("en-GB") + suffix;
    if (t < 1) requestAnimationFrame(step);
  }
  requestAnimationFrame(step);
}

function drawStats() {
  const minutes = Object.values(stops)
    .map((s) => s.times[current])
    .filter((m) => m !== undefined);

  countTo(document.getElementById("stat-count"), minutes.length, "");
  countTo(document.getElementById("stat-median"), Math.round(median(minutes)), " min");
  countTo(document.getElementById("stat-30"), minutes.filter((m) => m <= 30).length, "");
}

function drawLegend() {
  const legend = document.getElementById("legend");
  let html = '<div class="legend-title">Minutes before 08:30</div><div class="legend-row">';
  let from = 0;
  const ramp = THEMES[theme].ramp;
  for (let i = 0; i < STEPS.length; i++) {
    const upTo = STEPS[i];
    const text = upTo === null ? from + "+" : from + "-" + upTo;
    html += '<div class="legend-item"><span class="legend-swatch" style="background:' + ramp[i] + '"></span><span>' + text + "</span></div>";
    from = upTo;
  }
  html += '</div><div class="legend-note" id="legend-note">' + (view === "3d" ? "Taller and darker means faster" : "Darker dots are faster") + "</div>";
  legend.innerHTML = html;
}

function drawStatus(text) {
  document.getElementById("map-status").textContent = text;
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
  box.classList.remove("fade-in");
  void box.offsetWidth; // restart the fade
  box.classList.add("fade-in");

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
      minutes === undefined ? "too far" : Math.round(minutes),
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

// one line about the chosen place: a fact, the closest SKM station and how many stops are quick
function drawPlaceInfo() {
  const place = destinations.find((d) => d.id === current);
  let station = null;
  let stationDist = Infinity;
  for (const stop of Object.values(stops)) {
    if (stop.operator !== "SKM") continue;
    const dist = metres(place.lat, place.lon, stop.lat, stop.lon);
    if (dist < stationDist) {
      stationDist = dist;
      station = stop;
    }
  }
  const walk = Math.round(stationDist * 1.3 / 1.25 / 60);
  document.getElementById("place-fact").textContent = FACTS[current] || "";
  document.getElementById("place-station").textContent = station
    ? "Closest SKM station: " + station.name + ", about " + walk + " min on foot."
    : "";
}

// districts with the shortest typical time (median of their stops)
function drawDistricts() {
  const byName = {};
  for (const stop of Object.values(stops)) {
    const minutes = stop.times[current];
    if (!stop.district || minutes === undefined) continue;
    const key = stop.district.city + " " + stop.district.name;
    if (!byName[key]) byName[key] = { district: stop.district, minutes: [] };
    byName[key].minutes.push(minutes);
  }
  const ranked = Object.values(byName)
    .filter((d) => d.minutes.length >= 3) // too few stops says nothing
    .map((d) => ({ district: d.district, median: median(d.minutes), count: d.minutes.length }))
    .sort((a, b) => a.median - b.median)
    .slice(0, 5);

  document.getElementById("districts-dest").textContent = destName(current);
  const list = document.getElementById("districts-list");
  list.innerHTML = "";
  ranked.forEach((item, i) => {
    const li = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    const rank = document.createElement("span");
    rank.className = "rank";
    rank.textContent = i + 1;
    const name = document.createElement("span");
    name.className = "district-name";
    name.textContent = item.district.name;
    const city = document.createElement("span");
    city.className = "district-city";
    city.textContent = item.district.city;
    name.appendChild(city);
    const time = document.createElement("span");
    time.className = "district-time";
    time.textContent = Math.round(item.median) + " min";
    button.append(rank, name, time);
    button.addEventListener("click", () => flyToDistrict(item.district));
    li.appendChild(button);
    list.appendChild(li);
  });
}

function drawThemeButtons() {
  for (const button of document.querySelectorAll("#theme-buttons button")) {
    button.setAttribute("aria-checked", button.dataset.theme === theme ? "true" : "false");
  }
  document.documentElement.style.setProperty("--pick", THEMES[theme].pick);
}

// ---------- map ----------

function colorExpression(valueExpr) {
  const ramp = THEMES[theme].ramp;
  const expr = ["step", valueExpr, ramp[0]];
  for (let i = 0; i < STEPS.length - 1; i++) {
    expr.push(STEPS[i], ramp[i + 1]);
  }
  return expr;
}

// towers get lower when you zoom in, so you can look between them
function byZoom(expr) {
  return ["interpolate", ["linear"], ["zoom"], 11, expr, 13, ["*", expr, 0.25], 15, ["*", expr, 0.06]];
}

// height while moving from one place to another: from * (1 - t) + to * t
function heightExpression(from, to, t) {
  return byZoom(["+", ["*", ["get", "h_" + from], 1 - t], ["*", ["get", "h_" + to], t]]);
}

function cellColor(dest) {
  return [
    "case",
    ["boolean", ["feature-state", "selected"], false], THEMES[theme].pick,
    ["boolean", ["feature-state", "hover"], false], THEMES[theme].hover,
    colorExpression(["get", "m_" + dest]),
  ];
}

function paintSea() {
  const t = THEMES[theme];
  if (map.getLayer("water")) map.setPaintProperty("water", "fill-color", t.sea);
  if (map.getLayer("waterway")) map.setPaintProperty("waterway", "line-color", t.sea);
  for (const id of ["water_name_point_label", "water_name_line_label", "waterway_line_label"]) {
    if (map.getLayer(id)) {
      map.setPaintProperty(id, "text-color", "#eaf4fb");
      map.setPaintProperty(id, "text-halo-color", t.seaDeep);
    }
  }
}

// forests green, parks a lighter green, beaches sand, so the shape of the city shows
function paintLand() {
  if (map.getLayer("landcover_wood")) {
    map.setPaintProperty("landcover_wood", "fill-color", WOOD);
    map.setPaintProperty("landcover_wood", "fill-opacity", 1);
  }
  if (map.getLayer("park")) {
    map.setPaintProperty("park", "fill-color", PARK);
    map.setPaintProperty("park", "fill-opacity", 1);
  }
  if (map.getSource("openmaptiles")) {
    map.addLayer({
      id: "sand",
      type: "fill",
      source: "openmaptiles",
      "source-layer": "landcover",
      filter: ["==", ["get", "class"], "sand"],
      paint: { "fill-color": SAND },
    }, map.getLayer("water") ? "water" : undefined);
  }
}

// train lines on top of the base map, SKM stations as white rings
function addRail() {
  if (!map.getSource("openmaptiles")) return;
  const railFilter = ["all", ["==", ["get", "class"], "rail"], ["!", ["has", "service"]]];
  map.addLayer({
    id: "rail-casing",
    type: "line",
    source: "openmaptiles",
    "source-layer": "transportation",
    filter: railFilter,
    paint: {
      "line-color": "#f6f4ef",
      "line-width": ["interpolate", ["linear"], ["zoom"], 9, 2.5, 14, 6],
    },
  });
  map.addLayer({
    id: "rail",
    type: "line",
    source: "openmaptiles",
    "source-layer": "transportation",
    filter: railFilter,
    paint: {
      "line-color": RAIL,
      "line-width": ["interpolate", ["linear"], ["zoom"], 9, 1, 14, 3],
    },
  });
}

function addBuildings() {
  // the flat buildings of the map become low 3D blocks when you zoom in
  if (!map.getSource("openmaptiles")) return;
  map.addLayer({
    id: "buildings-3d",
    type: "fill-extrusion",
    source: "openmaptiles",
    "source-layer": "building",
    minzoom: 14,
    paint: {
      "fill-extrusion-color": "#e3dfd5",
      "fill-extrusion-height": ["coalesce", ["get", "render_height"], 8],
      "fill-extrusion-base": ["coalesce", ["get", "render_min_height"], 0],
      "fill-extrusion-opacity": ["interpolate", ["linear"], ["zoom"], 14, 0, 15, 0.85],
    },
  });
}

function startMap() {
  map = new Map({
    container: "map",
    style: "https://tiles.openfreemap.org/styles/positron",
    // start a bit out over the bay, the intro flight moves in
    center: [18.70, 54.47],
    zoom: 9.6,
    pitch: 0,
    bearing: 0,
    minZoom: 9,
    maxZoom: 17.5,
    maxPitch: 70,
    attributionControl: { compact: true },
  });
  map.addControl(new NavigationControl({ visualizePitch: true }), "top-right");

  map.on("load", () => {
    paintSea();
    paintLand();
    addRail();
    addBuildings();

    map.addSource("cells", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
    map.addLayer({
      id: "cells",
      type: "fill-extrusion",
      source: "cells",
      paint: {
        "fill-extrusion-color": cellColor(current),
        "fill-extrusion-height": 0,
        "fill-extrusion-opacity": ["interpolate", ["linear"], ["zoom"], 12, 0.92, 15, 0.6],
        "fill-extrusion-vertical-gradient": true,
      },
    });

    map.addSource("stops", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
    map.addLayer({
      id: "stops",
      type: "circle",
      source: "stops",
      layout: { visibility: "none" },
      paint: {
        "circle-color": colorExpression(["get", "minutes"]),
        "circle-radius": [
          "interpolate", ["linear"], ["zoom"],
          9, ["case", ["boolean", ["feature-state", "hover"], false], 6, 2],
          12, ["case", ["boolean", ["feature-state", "hover"], false], 9, 4],
          15, ["case", ["boolean", ["feature-state", "hover"], false], 12, 7],
        ],
        "circle-radius-transition": { duration: 200 },
        "circle-stroke-width": ["case", ["boolean", ["feature-state", "hover"], false], 2, 0.5],
        "circle-stroke-color": ["case", ["boolean", ["feature-state", "hover"], false], THEMES[theme].pick, "#f6f4ef"],
      },
    });
    map.addLayer({
      id: "stop-selected",
      type: "circle",
      source: "stops",
      filter: ["==", ["get", "id"], ""],
      layout: { visibility: "none" },
      paint: {
        "circle-radius": ["interpolate", ["linear"], ["zoom"], 9, 6, 15, 11],
        "circle-color": "rgba(0,0,0,0)",
        "circle-stroke-width": 3,
        "circle-stroke-color": THEMES[theme].pick,
      },
    });

    map.addSource("stations", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
    map.addLayer({
      id: "stations",
      type: "circle",
      source: "stations",
      paint: {
        "circle-radius": ["interpolate", ["linear"], ["zoom"], 9, 2.5, 14, 6],
        "circle-color": "#f6f4ef",
        "circle-stroke-color": RAIL,
        "circle-stroke-width": ["interpolate", ["linear"], ["zoom"], 9, 1.2, 14, 2.5],
        "circle-pitch-alignment": "map",
      },
    });

    map.addSource("districts", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
    map.addLayer({
      id: "districts",
      type: "symbol",
      source: "districts",
      minzoom: 10.3,
      layout: {
        "text-field": ["get", "name"],
        "text-font": ["Noto Sans Regular"],
        "text-size": ["interpolate", ["linear"], ["zoom"], 10.3, 10, 13, 14],
        "text-transform": "uppercase",
        "text-letter-spacing": 0.08,
        "text-max-width": 8,
        "text-padding": 4,
      },
      paint: {
        "text-color": "#3b3833",
        "text-halo-color": "rgba(246, 244, 239, 0.9)",
        "text-halo-width": 1.6,
        "text-opacity": ["interpolate", ["linear"], ["zoom"], 10.3, 0, 10.8, 1],
      },
    });

    map.addSource("places", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
    map.addLayer({
      id: "places",
      type: "circle",
      source: "places",
      paint: {
        "circle-radius": ["case", ["get", "active"], 9, 6],
        "circle-color": ["case", ["get", "active"], THEMES[theme].seaDeep, "#f6f4ef"],
        "circle-stroke-width": 2,
        "circle-stroke-color": THEMES[theme].seaDeep,
        "circle-pitch-alignment": "map",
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

    // clicks
    map.on("click", "stops", (e) => {
      if (e.features.length) selectStop(e.features[0].properties.id, false);
    });
    map.on("click", "cells", (e) => {
      if (!e.features.length) return;
      const cell = cells[e.features[0].properties.index];
      // pick the fastest stop inside the square
      let best = null;
      for (const id of cell.stops) {
        const m = stops[id].times[current];
        if (m !== undefined && (best === null || m < stops[best].times[current])) best = id;
      }
      if (best) selectStop(best, false);
    });

    // hover
    map.on("mousemove", "stops", (e) => {
      const f = e.features[0];
      setHoverStop(f.id);
      const stop = stops[f.properties.id];
      drawStatus(stop.name + ", " + Math.round(f.properties.minutes) + " min to " + destName(current));
      map.getCanvas().style.cursor = "pointer";
    });
    map.on("mouseleave", "stops", () => {
      setHoverStop(null);
      drawStatus("");
      map.getCanvas().style.cursor = "";
    });
    map.on("mousemove", "cells", (e) => {
      const f = e.features[0];
      setHoverCell(f.id);
      const cell = cells[f.properties.index];
      const best = cell.best[current];
      drawStatus(best === undefined
        ? "No stop here reaches " + destName(current) + " by 08:30"
        : cell.stops.length + (cell.stops.length === 1 ? " stop" : " stops") + " here, fastest " + Math.round(best) + " min to " + destName(current));
      map.getCanvas().style.cursor = "pointer";
    });
    map.on("mouseleave", "cells", () => {
      setHoverCell(null);
      drawStatus("");
      map.getCanvas().style.cursor = "";
    });

    mapReady = true;
  });
}

function setHoverStop(id) {
  if (hoveredStop !== null) map.setFeatureState({ source: "stops", id: hoveredStop }, { hover: false });
  hoveredStop = id;
  if (id !== null) map.setFeatureState({ source: "stops", id: id }, { hover: true });
}

function setHoverCell(id) {
  if (hoveredCell !== null) map.setFeatureState({ source: "cells", id: hoveredCell }, { hover: false });
  hoveredCell = id;
  if (id !== null) map.setFeatureState({ source: "cells", id: id }, { hover: true });
}

function markSelectedCell() {
  for (let i = 0; i < cells.length; i++) {
    const on = selected !== null && cells[i].stops.includes(selected);
    map.setFeatureState({ source: "cells", id: i }, { selected: on });
  }
}

// grows the towers from one place to another
function animateTowers(from, to, duration, done) {
  if (animation) cancelAnimationFrame(animation);
  map.setPaintProperty("cells", "fill-extrusion-color", cellColor(to));
  if (calmMotion) {
    map.setPaintProperty("cells", "fill-extrusion-height", heightExpression(to, to, 1));
    shown = to;
    if (done) done();
    return;
  }
  const began = performance.now();
  function step(now) {
    const t = Math.min(1, (now - began) / duration);
    const k = easeInOut(t);
    if (from === null) {
      // first time: rise from the ground
      map.setPaintProperty("cells", "fill-extrusion-height", byZoom(["*", ["get", "h_" + to], k]));
    } else {
      map.setPaintProperty("cells", "fill-extrusion-height", heightExpression(from, to, k));
    }
    if (t < 1) {
      animation = requestAnimationFrame(step);
    } else {
      animation = null;
      shown = to;
      if (done) done();
    }
  }
  animation = requestAnimationFrame(step);
}

function moveCamera(dest, slow) {
  const cam = CAMERA[dest];
  const target = {
    center: cam.center,
    zoom: view === "3d" ? cam.zoom : cam.zoom + 0.2,
    pitch: view === "3d" ? 52 : 0,
    bearing: view === "3d" ? cam.bearing : 0,
  };
  if (calmMotion) map.jumpTo(target);
  else map.flyTo({ ...target, duration: slow ? 3200 : 1800, essential: false, curve: 1.3 });
}

function showView() {
  const is3d = view === "3d";
  map.setLayoutProperty("cells", "visibility", is3d ? "visible" : "none");
  map.setLayoutProperty("stops", "visibility", is3d ? "none" : "visible");
  map.setLayoutProperty("stop-selected", "visibility", is3d ? "none" : "visible");
  document.getElementById("legend-note").textContent = is3d ? "Taller and darker means faster" : "Darker dots are faster";
  drawStatus("");
}

function refreshMap() {
  if (!mapReady) return;
  map.getSource("stops").setData(stopsAsGeoJSON());
  map.getSource("places").setData(destinationsAsGeoJSON());
  map.setFilter("stop-selected", ["==", ["get", "id"], selected || ""]);
  hoveredStop = null;
}

function stationsAsGeoJSON() {
  const features = [];
  for (const stop of Object.values(stops)) {
    if (stop.operator !== "SKM") continue;
    features.push({ type: "Feature", geometry: { type: "Point", coordinates: [stop.lon, stop.lat] }, properties: { name: stop.name } });
  }
  return { type: "FeatureCollection", features: features };
}

function districtsAsGeoJSON() {
  return {
    type: "FeatureCollection",
    features: districts.map((d) => ({
      type: "Feature",
      geometry: { type: "Point", coordinates: [d.lon, d.lat] },
      properties: { name: d.name },
    })),
  };
}

function firstShow() {
  map.getSource("stations").setData(stationsAsGeoJSON());
  map.getSource("districts").setData(districtsAsGeoJSON());
  map.getSource("cells").setData(cellsAsGeoJSON());
  refreshMap();
  showView();
  moveCamera(current, true);
  animateTowers(null, current, 2600);
}

// ---------- actions ----------

function chooseDestination(id) {
  if (id === current) return;
  const from = shown;
  current = id;
  drawButtons();
  drawStats();
  drawPanel();
  drawPlaceInfo();
  drawDistricts();
  if (!mapReady) return;
  refreshMap();
  moveCamera(id, false);
  animateTowers(from, id, 1400);
}

function chooseTheme(name) {
  if (name === theme) return;
  theme = name;
  try {
    localStorage.setItem("atlas-theme", name);
  } catch (err) {
    // not saved, no problem
  }
  drawThemeButtons();
  drawLegend();
  if (!mapReady) return;
  const t = THEMES[theme];
  paintSea();
  map.setPaintProperty("cells", "fill-extrusion-color", cellColor(current));
  map.setPaintProperty("stops", "circle-color", colorExpression(["get", "minutes"]));
  map.setPaintProperty("stops", "circle-stroke-color", ["case", ["boolean", ["feature-state", "hover"], false], t.pick, "#f6f4ef"]);
  map.setPaintProperty("stop-selected", "circle-stroke-color", t.pick);
  map.setPaintProperty("places", "circle-color", ["case", ["get", "active"], t.seaDeep, "#f6f4ef"]);
  map.setPaintProperty("places", "circle-stroke-color", t.seaDeep);
}

function flyToDistrict(d) {
  const target = { center: [d.lon, d.lat], zoom: 13, pitch: view === "3d" ? 55 : 0 };
  if (calmMotion || !mapReady) {
    if (mapReady) map.jumpTo(target);
    return;
  }
  map.flyTo({ ...target, duration: 1600 });
}

function chooseView(v) {
  if (v === view) return;
  view = v;
  drawViewButtons();
  if (!mapReady) return;
  showView();
  moveCamera(current, false);
}

function selectStop(id, flyThere) {
  selected = id;
  drawPanel();
  if (!mapReady) return;
  refreshMap();
  markSelectedCell();
  if (flyThere) {
    const stop = stops[id];
    const target = { center: [stop.lon, stop.lat], zoom: 15, pitch: view === "3d" ? 55 : 0 };
    if (calmMotion) map.jumpTo(target);
    else map.flyTo({ ...target, speed: 1.2 });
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
  drawViewButtons();
  drawThemeButtons();
  for (const button of document.querySelectorAll("#view-buttons button")) {
    button.addEventListener("click", () => chooseView(button.dataset.view));
  }
  for (const button of document.querySelectorAll("#theme-buttons button")) {
    button.addEventListener("click", () => chooseTheme(button.dataset.theme));
  }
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
  drawPlaceInfo();
  drawDistricts();
  setupSearch();
  if (mapReady) firstShow();
  else map.once("load", firstShow);
}

start();
