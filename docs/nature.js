import { MercatorCoordinate } from "https://cdn.jsdelivr.net/npm/maplibre-gl@6.23.0/dist/maplibre-gl.mjs";

const THREE_URL = "https://cdn.jsdelivr.net/npm/three@0.187.0/build/three.module.js";
const calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

const TREES_FROM_ZOOM = 12.5;
const TREE_SPACING = 70;
const MAX_TREES = 7000;

let map = null;
let frame = 0;
let mapOnScreen = true;
let THREE = null;
let trees = null;
let lastView = "";

function randomFor(a, b) {
  const n = Math.sin(a * 12.9898 + b * 78.233) * 43758.5453;
  return n - Math.floor(n);
}

function addFoam() {
  if (!map.getSource("openmaptiles")) return;
  map.addLayer({
    id: "foam",
    type: "line",
    source: "openmaptiles",
    "source-layer": "water",
    filter: ["==", ["get", "class"], "ocean"],
    minzoom: 10,
    paint: {
      "line-color": "#ffffff",
      "line-width": ["interpolate", ["linear"], ["zoom"], 10, 1.5, 14, 6],
      "line-blur": ["interpolate", ["linear"], ["zoom"], 10, 1, 14, 3],
      "line-opacity": 0.8,
    },
  }, map.getLayer("waterway") ? "waterway" : undefined);
}

function moveFoam() {
  if (!mapOnScreen || document.hidden || !map.getLayer("foam")) return;
  frame = (frame + 1) % 40;
  const opacity = 0.7 + 0.2 * Math.sin((frame / 40) * 6.28);
  map.setPaintProperty("foam", "line-opacity", Number(opacity.toFixed(2)));
}

function isInside(x, y, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i];
    const b = ring[j];
    if ((a[1] > y) !== (b[1] > y) && x < ((b[0] - a[0]) * (y - a[1])) / (b[1] - a[1]) + a[0]) {
      inside = !inside;
    }
  }
  return inside;
}

function isInForest(x, y, polygon) {
  if (!isInside(x, y, polygon[0])) return false;
  for (let i = 1; i < polygon.length; i++) {
    if (isInside(x, y, polygon[i])) return false;
  }
  return true;
}

function findTreeSpots() {
  const forests = map.querySourceFeatures("openmaptiles", {
    sourceLayer: "landcover",
    filter: ["==", ["get", "class"], "wood"],
  });
  const view = map.getBounds();
  const stepLat = TREE_SPACING / 111320;
  const stepLon = stepLat / Math.cos((map.getCenter().lat * Math.PI) / 180);
  const done = new Set();
  const spots = [];

  for (const forest of forests) {
    let polygons = forest.geometry.coordinates;
    if (forest.geometry.type === "Polygon") polygons = [polygons];

    for (const polygon of polygons) {
      const lons = polygon[0].map((p) => p[0]);
      const lats = polygon[0].map((p) => p[1]);
      const west = Math.max(Math.min(...lons), view.getWest());
      const east = Math.min(Math.max(...lons), view.getEast());
      const south = Math.max(Math.min(...lats), view.getSouth());
      const north = Math.min(Math.max(...lats), view.getNorth());

      for (let i = Math.floor(west / stepLon); i <= east / stepLon; i++) {
        for (let j = Math.floor(south / stepLat); j <= north / stepLat; j++) {
          const key = i + "_" + j;
          if (done.has(key)) continue;
          const lon = (i + randomFor(i, j)) * stepLon;
          const lat = (j + randomFor(j, i)) * stepLat;
          if (!isInForest(lon, lat, polygon)) continue;
          done.add(key);
          spots.push({ lon: lon, lat: lat, size: randomFor(i + 7, j + 3) });
          if (spots.length >= MAX_TREES) return spots;
        }
      }
    }
  }
  return spots;
}

function makeTrees() {
  const origin = MercatorCoordinate.fromLngLat([18.56, 54.44], 0);
  const metre = origin.meterInMercatorCoordinateUnits();
  const greens = [0x2f6a3e, 0x3b7a47, 0x26583a, 0x4c8a52];
  let camera, scene, renderer, crowns, trunks;

  return {
    id: "trees",
    type: "custom",
    renderingMode: "3d",

    onAdd(theMap, gl) {
      camera = new THREE.Camera();
      scene = new THREE.Scene();
      const sun = new THREE.DirectionalLight(0xffffff, 1.6);
      sun.position.set(-60, 120, -40);
      scene.add(sun);
      scene.add(new THREE.AmbientLight(0xffffff, 1.4));

      const cone = new THREE.ConeGeometry(9, 30, 7);
      cone.translate(0, 21, 0);
      const stick = new THREE.CylinderGeometry(1.6, 2, 7, 5);
      stick.translate(0, 3.5, 0);

      crowns = new THREE.InstancedMesh(cone, new THREE.MeshLambertMaterial({ side: THREE.DoubleSide }), MAX_TREES);
      trunks = new THREE.InstancedMesh(stick, new THREE.MeshLambertMaterial({ color: 0x6b5a45, side: THREE.DoubleSide }), MAX_TREES);
      crowns.count = 0;
      trunks.count = 0;
      crowns.frustumCulled = false;
      trunks.frustumCulled = false;
      scene.add(crowns, trunks);

      renderer = new THREE.WebGLRenderer({ canvas: theMap.getCanvas(), context: gl, antialias: true });
      renderer.autoClear = false;
    },

    setSpots(spots) {
      const matrix = new THREE.Matrix4();
      const color = new THREE.Color();
      spots.forEach((spot, i) => {
        const point = MercatorCoordinate.fromLngLat([spot.lon, spot.lat], 0);
        const x = (point.x - origin.x) / metre;
        const z = (point.y - origin.y) / metre;
        const size = 0.75 + spot.size * 0.6;
        matrix.makeRotationY(spot.size * 6.28);
        matrix.scale(new THREE.Vector3(size, size, size));
        matrix.setPosition(x, 0, z);
        crowns.setMatrixAt(i, matrix);
        trunks.setMatrixAt(i, matrix);
        crowns.setColorAt(i, color.setHex(greens[i % greens.length]));
      });
      crowns.count = spots.length;
      trunks.count = spots.length;
      crowns.instanceMatrix.needsUpdate = true;
      trunks.instanceMatrix.needsUpdate = true;
      if (crowns.instanceColor) crowns.instanceColor.needsUpdate = true;
    },

    render(gl, args) {
      if (map.getZoom() < TREES_FROM_ZOOM || crowns.count === 0) return;
      const place = new THREE.Matrix4()
        .makeTranslation(origin.x, origin.y, origin.z)
        .scale(new THREE.Vector3(metre, -metre, metre))
        .multiply(new THREE.Matrix4().makeRotationX(Math.PI / 2));
      camera.projectionMatrix = new THREE.Matrix4().fromArray(args.defaultProjectionData.mainMatrix).multiply(place);
      renderer.resetState();
      renderer.render(scene, camera);
    },
  };
}

async function updateTrees() {
  if (map.getZoom() < TREES_FROM_ZOOM || !map.getSource("openmaptiles")) return;
  if (!THREE) THREE = await import(THREE_URL);
  if (!trees) {
    trees = makeTrees();
    map.addLayer(trees, map.getLayer("cells") ? "cells" : undefined);
  }
  const b = map.getBounds();
  const view = [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()].map((v) => v.toFixed(3)).join(",");
  if (view === lastView) return;
  lastView = view;
  trees.setSpots(findTreeSpots());
  map.triggerRepaint();
}

export function addNature(theMap) {
  map = theMap;
  addFoam();

  if ("IntersectionObserver" in window) {
    new IntersectionObserver((entries) => {
      mapOnScreen = entries[0].isIntersecting;
    }).observe(map.getContainer());
  }
  if (!calm) setInterval(moveFoam, 200);

  let wait = null;
  const later = (ms) => {
    clearTimeout(wait);
    wait = setTimeout(() => updateTrees().catch((err) => console.error(err)), ms);
  };
  map.on("moveend", () => later(150));
  map.on("sourcedata", (e) => {
    if (e.sourceId === "openmaptiles" && e.isSourceLoaded && map.getZoom() >= TREES_FROM_ZOOM) {
      lastView = "";
      later(300);
    }
  });
}
