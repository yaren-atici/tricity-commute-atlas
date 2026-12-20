import { Map, NavigationControl } from "https://cdn.jsdelivr.net/npm/maplibre-gl@6.23.0/dist/maplibre-gl.mjs";
import { makeBoard, setBoardRow, setOdometer, flipIn, setupReveal, tiltWithMouse } from "./effects.js?v=13";
import { addNature } from "./nature.js?v=13";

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

// colors from fast (first) to slow (last): deep forest green to light grey, the sea stays blue
const THEME = {
  ramp: ["#0f2e1d", "#1c4a2e", "#2f6a3e", "#5b8a55", "#9db98a", "#e2e5d4"],
  pick: "#0b6fb0",
  hover: "#8fc1e6",
  sea: "#2f8fd0",
  seaDeep: "#0b6fb0",
};

// the land around the towers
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
let board = null;
let loaded = null;
let districts = [];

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
  loaded = data;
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
  const pill = box.querySelector(".pill") || document.createElement("span");
  pill.className = "pill";
  pill.setAttribute("aria-hidden", "true");
  box.innerHTML = "";
  box.appendChild(pill);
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
  movePill();
}

function movePill() {
  const box = document.getElementById("dest-buttons");
  const pill = box.querySelector(".pill");
  const on = box.querySelector('[aria-checked="true"]');
  if (!pill || !on) return;
  const first = pill.style.width === "";
  if (first || calmMotion) pill.style.transition = "none";
  pill.style.width = on.offsetWidth + "px";
  pill.style.height = on.offsetHeight + "px";
  pill.style.transform = "translate(" + on.offsetLeft + "px, " + on.offsetTop + "px)";
  if (first || calmMotion) {
    void pill.offsetWidth;
    pill.style.transition = "";
  }
}

function drawViewButtons() {
  for (const button of document.querySelectorAll("#view-buttons button")) {
    button.setAttribute("aria-checked", button.dataset.view === view ? "true" : "false");
  }
}

function drawStats() {
  const minutes = Object.values(stops)
    .map((s) => s.times[current])
    .filter((m) => m !== undefined);

  setOdometer(document.getElementById("stat-count"), minutes.length.toLocaleString("en-GB"));
  setOdometer(document.getElementById("stat-median"), Math.round(median(minutes)) + " min");
  setOdometer(document.getElementById("stat-30"), minutes.filter((m) => m <= 30).length.toLocaleString("en-GB"));
  drawBoard();
}

// the departure board at the top: from where, to where, and when to leave
function drawBoard() {
  if (!board) return;
  const minutes = Object.values(stops).map((s) => s.times[current]).filter((m) => m !== undefined);
  const el = document.getElementById("board");
  if (selected) {
    const stop = stops[selected];
    const mine = stop.times[current];
    el.setAttribute("aria-label", "From " + stop.name + " to " + destName(current) + ": " +
      (mine === undefined ? "no connection" : "leave at " + leaveBy(mine) + ", arrive at 08:30"));
    setBoardRow(board, 0, "FROM " + stop.name);
    setBoardRow(board, 1, "TO " + destName(current));
    setBoardRow(board, 2, mine === undefined ? "NO CONNECTION" : "LEAVE " + leaveBy(mine) + " ARR 8:30");
  } else {
    el.setAttribute("aria-label", "To " + destName(current) + ", typical time " + Math.round(median(minutes)) + " minutes");
    setBoardRow(board, 0, "FROM ANY STOP");
    setBoardRow(board, 1, "TO " + destName(current));
    setBoardRow(board, 2, "MEDIAN " + Math.round(median(minutes)) + " MIN");
  }
}

function drawLegend() {
  const legend = document.getElementById("legend");
  let html = '<div class="legend-title">Minutes before 08:30</div><div class="legend-row">';
  let from = 0;
  const ramp = THEME.ramp;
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
  flipIn(box);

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

// median time per district for the chosen place (districts with fewer than 3 stops are left out)
function districtStats() {
  const byName = {};
  for (const stop of Object.values(stops)) {
    const minutes = stop.times[current];
    if (!stop.district || minutes === undefined) continue;
    const key = stop.district.city + " " + stop.district.name;
    if (!byName[key]) byName[key] = { key: key, district: stop.district, minutes: [], fastest: stop };
    const item = byName[key];
    item.minutes.push(minutes);
    if (minutes < item.fastest.times[current]) item.fastest = stop;
  }
  return Object.values(byName)
    .filter((d) => d.minutes.length >= 3)
    .map((d) => ({
      key: d.key,
      district: d.district,
      median: median(d.minutes),
      best: d.fastest.times[current],
      fastest: d.fastest,
      count: d.minutes.length,
    }));
}

// the top 5 in the side panel
function drawDistricts() {
  const ranked = districtStats().sort((a, b) => a.median - b.median).slice(0, 5);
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
  drawTable(true);
}

// ---------- the sortable table of all districts ----------

const table = { key: "median", up: true, filter: "", all: false };
const SHORT_TABLE = 12;

const SORTERS = {
  name: (a, b) => a.district.name.localeCompare(b.district.name, "pl"),
  city: (a, b) => a.district.city.localeCompare(b.district.city, "pl") || a.district.name.localeCompare(b.district.name, "pl"),
  count: (a, b) => a.count - b.count,
  median: (a, b) => a.median - b.median,
  best: (a, b) => a.best - b.best,
};

function sortedRows() {
  const query = plain(table.filter.trim());
  const rows = districtStats().filter((d) => !query || plain(d.district.name + " " + d.district.city).includes(query));
  rows.sort(SORTERS[table.key]);
  if (!table.up) rows.reverse();
  return rows;
}

function makeRow(item, longest) {
  const tr = document.createElement("tr");
  tr.dataset.key = item.key;
  // a unique name lets the browser slide the row to its new place when sorting
  tr.style.viewTransitionName = "row-" + item.key.replace(/[^a-zA-Z0-9]/g, "") + "-" + item.district.lon.toFixed(3).replace(".", "");

  const name = document.createElement("th");
  name.scope = "row";
  const go = document.createElement("button");
  go.type = "button";
  go.className = "row-link";
  go.textContent = item.district.name;
  go.addEventListener("click", () => {
    document.getElementById("map").scrollIntoView({ behavior: calmMotion ? "auto" : "smooth", block: "center" });
    flyToDistrict(item.district);
  });
  name.appendChild(go);

  const city = document.createElement("td");
  city.textContent = item.district.city;
  const count = document.createElement("td");
  count.className = "num";
  count.textContent = item.count;
  const best = document.createElement("td");
  best.className = "num";
  best.textContent = Math.round(item.best) + " min";
  best.title = "Fastest stop: " + item.fastest.name;

  const med = document.createElement("td");
  med.className = "num bar-cell";
  const line = document.createElement("div");
  line.className = "bar-line";
  const track = document.createElement("span");
  track.className = "bar-track";
  const bar = document.createElement("span");
  bar.className = "bar";
  bar.style.width = Math.max(4, (item.median / longest) * 100) + "%";
  track.appendChild(bar);
  const value = document.createElement("span");
  value.className = "bar-value";
  value.textContent = Math.round(item.median) + " min";
  line.append(track, value);
  med.appendChild(line);

  tr.append(name, city, count, best, med);
  return tr;
}

function drawTable(animate) {
  const body = document.getElementById("district-rows");
  if (!body) return;
  const rows = sortedRows();
  const longest = Math.max(1, ...districtStats().map((d) => d.median));
  document.getElementById("table-dest").textContent = destName(current);

  const shown = table.all || table.filter ? rows : rows.slice(0, SHORT_TABLE);
  const update = () => {
    body.innerHTML = "";
    for (const item of shown) body.appendChild(makeRow(item, longest));
    document.getElementById("table-empty").hidden = rows.length > 0;
    const more = document.getElementById("table-more");
    more.hidden = table.all || table.filter || rows.length <= SHORT_TABLE;
    more.textContent = "Show all " + rows.length + " districts";
  };
  // slide the rows into their new order where the browser can do it
  if (animate && !calmMotion && document.startViewTransition && body.children.length) {
    const move = document.startViewTransition(update);
    // a new click while one is running skips the old one, that is fine
    move.finished.catch(() => {});
    move.ready.catch(() => {});
  } else {
    update();
  }

  for (const th of document.querySelectorAll("#district-table thead th")) {
    if (th.dataset.sort === table.key) th.setAttribute("aria-sort", table.up ? "ascending" : "descending");
    else th.removeAttribute("aria-sort");
  }
  document.getElementById("table-status").textContent =
    rows.length + " districts, sorted by " + document.querySelector('[data-sort="' + table.key + '"] button').textContent.trim() + (table.up ? ", low to high" : ", high to low");
}

function setupTable() {
  for (const th of document.querySelectorAll("#district-table thead th[data-sort]")) {
    th.querySelector("button").addEventListener("click", () => {
      const key = th.dataset.sort;
      if (table.key === key) table.up = !table.up;
      else {
        table.key = key;
        table.up = true;
      }
      drawTable(true);
    });
  }
  document.getElementById("table-more").addEventListener("click", () => {
    table.all = true;
    drawTable(false);
  });
  document.getElementById("table-filter").addEventListener("input", (e) => {
    table.filter = e.target.value;
    drawTable(false);
  });
}

// the pipeline numbers at the bottom come from the data file
function drawPipeline(data) {
  const rows = data.stops.length;
  const stopsShown = Object.keys(stops).length;
  document.getElementById("pipe-rows").textContent = rows.toLocaleString("en-GB");
  document.getElementById("pipe-stops").textContent = stopsShown.toLocaleString("en-GB");
  document.getElementById("pipe-districts").textContent = districts.length;
  const day = new Date(data.service_day + "T12:00:00");
  document.getElementById("pipe-day").textContent = day.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
}

// ---------- map ----------

function colorExpression(valueExpr) {
  const ramp = THEME.ramp;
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
    ["boolean", ["feature-state", "selected"], false], THEME.pick,
    ["boolean", ["feature-state", "hover"], false], THEME.hover,
    colorExpression(["get", "m_" + dest]),
  ];
}

function paintSea() {
  const t = THEME;
  if (map.getLayer("water")) map.setPaintProperty("water", "fill-color", t.sea);
  if (map.getLayer("waterway")) map.setPaintProperty("waterway", "line-color", t.sea);
  for (const id of ["water_name_point_label", "water_name_line_label", "waterway_line_label"]) {
    if (map.getLayer(id)) {
      map.setPaintProperty(id, "text-color", "#eaf4fb");
      map.setPaintProperty(id, "text-halo-color", t.seaDeep);
    }
  }
}

// warm paper land, white streets with a soft edge, quiet labels
function paintCity() {
  const paint = (id, prop, value) => {
    if (map.getLayer(id)) map.setPaintProperty(id, prop, value);
  };
  paint("background", "background-color", "#f1eee6");
  paint("landuse_residential", "fill-color", "#ebe7dc");
  paint("building", "fill-color", "#e2ddd0");
  paint("highway_path", "line-color", "#e3ddcf");
  paint("highway_minor", "line-color", "#ffffff");
  paint("highway_major_casing", "line-color", "#d9d2c3");
  paint("highway_major_inner", "line-color", "#ffffff");
  paint("highway_major_subtle", "line-color", "#ddd6c7");
  paint("highway_motorway_casing", "line-color", "#cfc3a8");
  paint("highway_motorway_inner", "line-color", "#fbf6ea");
  paint("highway_motorway_subtle", "line-color", "#d8cfbb");
  paint("highway_motorway_bridge_casing", "line-color", "#cfc3a8");
  paint("highway_motorway_bridge_inner", "line-color", "#fbf6ea");
  for (const id of ["highway-name-minor", "highway-name-major", "highway-name-path"]) {
    paint(id, "text-color", "#7a7466");
    paint(id, "text-halo-color", "#f1eee6");
  }
  // our own district names and rail lines replace these
  for (const id of ["label_other", "railway", "railway_dashline", "railway_transit", "railway_transit_dashline", "railway_service", "railway_service_dashline"]) {
    if (map.getLayer(id)) map.setLayoutProperty(id, "visibility", "none");
  }
  // soft light from the north west, so the towers get a light and a dark side
  map.setLight({ anchor: "map", position: [1.4, 300, 45], color: "#ffffff", intensity: 0.38 });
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
    minzoom: 13,
    paint: {
      "fill-extrusion-color": "#e6e0d2",
      "fill-extrusion-height": ["interpolate", ["linear"], ["zoom"], 13, 0, 14.5, ["coalesce", ["get", "render_height"], 8]],
      "fill-extrusion-base": ["coalesce", ["get", "render_min_height"], 0],
      "fill-extrusion-opacity": 0.9,
      "fill-extrusion-vertical-gradient": true,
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
    // phones with 3x screens draw a lot of pixels for nothing, 2 is sharp enough
    pixelRatio: Math.min(window.devicePixelRatio || 1, 2),
    attributionControl: { compact: true },
  });
  map.addControl(new NavigationControl({ visualizePitch: true }), "top-right");

  map.on("load", () => {
    paintSea();
    paintCity();
    paintLand();
    // a pale sky and a light haze, so the far towers fade like on a real coast
    map.setSky({
      "sky-color": "#bcd6e6",
      "horizon-color": "#eef2ee",
      "fog-color": "#eef2ee",
      "sky-horizon-blend": 0.7,
      "horizon-fog-blend": 0.6,
      "fog-ground-blend": 0.75,
    });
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
        "circle-stroke-color": ["case", ["boolean", ["feature-state", "hover"], false], THEME.pick, "#f6f4ef"],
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
        "circle-stroke-color": THEME.pick,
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
        "circle-color": ["case", ["get", "active"], THEME.seaDeep, "#f6f4ef"],
        "circle-stroke-width": 2,
        "circle-stroke-color": THEME.seaDeep,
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

    // moving sea, foam, sand and trees
    addNature(map);

    mapReady = true;
  });

  // the graphics card can drop the map (many tabs, a sleeping laptop). MapLibre rebuilds it,
  // we just tell the user what is going on
  map.on("webglcontextlost", () => showMapNote("The map is paused by the browser. It comes back by itself, or reload the page."));
  map.on("webglcontextrestored", () => showMapNote(""));
}

function showMapNote(text) {
  const note = document.getElementById("map-note");
  note.textContent = text;
  note.hidden = text === "";
}

// some old phones and locked down computers can't draw 3D maps at all
function canDrawMaps() {
  try {
    const canvas = document.createElement("canvas");
    return !!(canvas.getContext("webgl2") || canvas.getContext("webgl"));
  } catch (err) {
    return false;
  }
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
  map.removeFeatureState({ source: "stops" });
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

function chooseDestination(id, moveTheCamera = true) {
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
  if (moveTheCamera) moveCamera(id, false);
  animateTowers(from, id, 1400);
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
  drawBoard();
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

// ---------- the tour: scrolling moves the camera ----------

// one camera position per chapter, scrolling goes smoothly from one to the next
const OVERVIEW = { center: [18.56, 54.45], zoom: 10.1, pitch: 40, bearing: -8 };
let chapters = [];
let tourChapter = -1;
let tourFrame = null;

function cameraFor(chapter) {
  const dest = chapter.dataset.dest;
  if (!dest) return OVERVIEW;
  const cam = CAMERA[dest];
  return { center: cam.center, zoom: cam.zoom + 0.5, pitch: 56, bearing: cam.bearing };
}

function mix(a, b, t) {
  return a + (b - a) * t;
}

// turn the shorter way round, -170 to 170 is 20 degrees, not 340
function mixAngle(a, b, t) {
  let diff = ((b - a + 540) % 360) - 180;
  return a + diff * t;
}

function updateTour() {
  tourFrame = null;
  if (!mapReady || chapters.length === 0) return;
  const middle = window.scrollY + window.innerHeight * 0.5;
  const marks = chapters.map((c) => {
    const box = c.getBoundingClientRect();
    return window.scrollY + box.top + box.height / 2;
  });
  // only steer the camera while the chapters are on screen
  const first = chapters[0].getBoundingClientRect();
  const last = chapters[chapters.length - 1].getBoundingClientRect();
  if (first.top > window.innerHeight || last.bottom < 0) return;

  let index = 0;
  let t = 0;
  if (middle <= marks[0]) {
    index = 0;
  } else if (middle >= marks[marks.length - 1]) {
    index = marks.length - 1;
  } else {
    while (middle > marks[index + 1]) index++;
    t = (middle - marks[index]) / (marks[index + 1] - marks[index]);
  }
  const from = cameraFor(chapters[index]);
  const to = cameraFor(chapters[Math.min(index + 1, chapters.length - 1)]);
  const k = calmMotion ? Math.round(t) : easeInOut(t);
  map.jumpTo({
    center: [mix(from.center[0], to.center[0], k), mix(from.center[1], to.center[1], k)],
    zoom: mix(from.zoom, to.zoom, k),
    pitch: mix(from.pitch, to.pitch, k),
    bearing: mixAngle(from.bearing, to.bearing, k),
  });

  // the chapter closest to the middle of the screen picks the place
  const active = t > 0.5 ? Math.min(index + 1, chapters.length - 1) : index;
  if (active !== tourChapter) {
    tourChapter = active;
    chapters.forEach((c, i) => c.classList.toggle("active", i === active));
    const dest = chapters[active].dataset.dest;
    if (dest) chooseDestination(dest, false);
  }
}

function setupTour() {
  chapters = [...document.querySelectorAll(".chapter")];
  window.addEventListener("scroll", () => {
    if (tourFrame === null) tourFrame = requestAnimationFrame(updateTour);
  }, { passive: true });
  window.addEventListener("resize", () => {
    if (tourFrame === null) tourFrame = requestAnimationFrame(updateTour);
  });
}

// live numbers inside the chapter texts
function drawTourNumbers() {
  for (const el of document.querySelectorAll("[data-tour-median]")) {
    const dest = el.dataset.tourMedian;
    const minutes = Object.values(stops).map((s) => s.times[dest]).filter((m) => m !== undefined);
    el.textContent = Math.round(median(minutes)) + " min";
  }
  for (const el of document.querySelectorAll("[data-tour-fast]")) {
    const dest = el.dataset.tourFast;
    const count = Object.values(stops).filter((s) => s.times[dest] !== undefined && s.times[dest] <= 30).length;
    el.textContent = count.toLocaleString("en-GB");
  }
  const total = document.querySelector("[data-tour-stops]");
  if (total) total.textContent = Object.keys(stops).length.toLocaleString("en-GB");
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
  board = makeBoard(document.getElementById("board"), 3, 20);
  tiltWithMouse(document.getElementById("board"), 8);
  window.addEventListener("resize", movePill);
  if (document.fonts) document.fonts.ready.then(movePill);
  setupReveal();
  drawLegend();
  drawViewButtons();
  for (const button of document.querySelectorAll("#view-buttons button")) {
    button.addEventListener("click", () => chooseView(button.dataset.view));
  }
  const mapsWork = canDrawMaps();
  if (mapsWork) {
    startMap();
  } else {
    document.querySelector(".map-box").classList.add("no-map");
    showMapNote("This browser can't draw the 3D map. The board, the numbers and the district table below still work.");
  }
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
  setupTable();
  drawTourNumbers();
  drawDistricts();
  drawPipeline(loaded);
  setupSearch();
  setupTour();
  if (!map) return;
  if (mapReady) firstShow();
  else map.once("load", firstShow);
}

start();
