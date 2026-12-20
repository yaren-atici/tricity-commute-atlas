// the living parts of the map: moving light on the sea, foam on the shore,
// sand on the beaches and small 3D trees in the forests that sway in the wind

import { MercatorCoordinate } from "https://cdn.jsdelivr.net/npm/maplibre-gl@6.23.0/dist/maplibre-gl.mjs";

const THREE_URL = "https://cdn.jsdelivr.net/npm/three@0.187.0/build/three.module.js";

const calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

const SEA = [47, 143, 208];
const TREES_FROM_ZOOM = 12.5;
const TREE_SPACING = 70;   // metres between trees in a forest
const MAX_TREES = 7000;

let map = null;
let frame = 0;
let timer = null;
let mapOnScreen = true;

// ---------- small canvas patterns ----------

// a sea tile with a few soft light streaks, the streaks move a bit in every frame
function seaFrame(size, step, steps) {
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "rgb(" + SEA.join(",") + ")";
  ctx.fillRect(0, 0, size, size);
  // same streaks every time, only their place changes, so the loop is smooth
  let seed = 7;
  const random = () => {
    seed = (seed * 9301 + 49297) % 233280;
    return seed / 233280;
  };
  for (let i = 0; i < 4; i++) {
    const x = random() * size;
    const y = random() * size;
    const length = 10 + random() * 18;
    const phase = random() * Math.PI * 2;
    // each streak fades in and out at its own time, never all together
    const shine = 0.03 + 0.1 * Math.max(0, Math.sin(phase + (step / steps) * Math.PI * 2));
    const dx = (step / steps) * size * 0.15;
    ctx.strokeStyle = "rgba(255,255,255," + shine.toFixed(3) + ")";
    ctx.lineWidth = 1.5;
    ctx.lineCap = "round";
    // draw it 3 times so the streak wraps over the tile edge without a cut
    for (const shift of [-size, 0, size]) {
      ctx.beginPath();
      ctx.moveTo(((x + dx) % size) + shift, y);
      ctx.lineTo(((x + dx) % size) + shift + length, y + 1);
      ctx.stroke();
    }
  }
  return ctx.getImageData(0, 0, size, size);
}

// light sand with tiny darker grains
function sandTile(size) {
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#efe2bf";
  ctx.fillRect(0, 0, size, size);
  let seed = 3;
  for (let i = 0; i < 90; i++) {
    seed = (seed * 9301 + 49297) % 233280;
    const x = (seed / 233280) * size;
    seed = (seed * 9301 + 49297) % 233280;
    const y = (seed / 233280) * size;
    ctx.fillStyle = i % 3 ? "rgba(166,140,92,0.25)" : "rgba(255,255,255,0.5)";
    ctx.fillRect(x, y, 1, 1);
  }
  return ctx.getImageData(0, 0, size, size);
}

// ---------- sea, foam and sand ----------

const SEA_STEPS = 8;

function addSeaAndSand() {
  for (let i = 0; i < SEA_STEPS; i++) {
    map.addImage("sea-" + i, seaFrame(256, i, SEA_STEPS));
  }
  map.addImage("sand-grain", sandTile(32));

  if (map.getLayer("water") && !calm) {
    map.setPaintProperty("water", "fill-pattern", "sea-0");
  }
  if (map.getLayer("sand")) {
    map.setPaintProperty("sand", "fill-pattern", "sand-grain");
  }

  // thin white line where the sea meets the land
  if (map.getSource("openmaptiles")) {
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
    }, map.getLayer("waterway") ? "waterway" : undefined); // right on top of the sea
  }
}

// every 160 ms: the next sea picture and the foam breathes a little
function tick() {
  if (!mapOnScreen || document.hidden) return;
  frame = (frame + 1) % SEA_STEPS;
  if (map.getLayer("water")) map.setPaintProperty("water", "fill-pattern", "sea-" + frame);
  if (map.getLayer("foam")) {
    const breath = 0.7 + 0.2 * Math.sin((frame / SEA_STEPS) * Math.PI * 2);
    map.setPaintProperty("foam", "line-opacity", Number(breath.toFixed(2)));
  }
}

// ---------- trees ----------

let THREE = null;
let treeLayer = null;
let lastKey = "";

// a stable random number for a grid cell, so the same forest always gets the same trees
function cellRandom(ix, iy, salt) {
  let h = ix * 374761393 + iy * 668265263 + salt * 2147483647;
  h = (h ^ (h >>> 13)) * 1274126177;
  h = h ^ (h >>> 16);
  return (h >>> 0) / 4294967295;
}

function insideRing(x, y, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0], yi = ring[i][1], xj = ring[j][0], yj = ring[j][1];
    if (((yi > y) !== (yj > y)) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function insidePolygon(x, y, polygon) {
  if (!insideRing(x, y, polygon[0])) return false;
  for (let i = 1; i < polygon.length; i++) {
    if (insideRing(x, y, polygon[i])) return false; // a hole, for example a clearing
  }
  return true;
}

// tree spots inside the forests that are loaded on screen now
function forestSpots() {
  const forests = map.querySourceFeatures("openmaptiles", {
    sourceLayer: "landcover",
    filter: ["==", ["get", "class"], "wood"],
  });
  const view = map.getBounds();
  const lat = map.getCenter().lat;
  const stepLat = TREE_SPACING / 111320;
  const stepLon = TREE_SPACING / (111320 * Math.cos((lat * Math.PI) / 180));
  const seen = new Set();
  const spots = [];

  for (const forest of forests) {
    const polygons = forest.geometry.type === "Polygon" ? [forest.geometry.coordinates] : forest.geometry.coordinates;
    for (const polygon of polygons) {
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const [x, y] of polygon[0]) {
        minX = Math.min(minX, x); maxX = Math.max(maxX, x);
        minY = Math.min(minY, y); maxY = Math.max(maxY, y);
      }
      // only the part of the forest that is on screen
      minX = Math.max(minX, view.getWest()); maxX = Math.min(maxX, view.getEast());
      minY = Math.max(minY, view.getSouth()); maxY = Math.min(maxY, view.getNorth());
      if (minX > maxX || minY > maxY) continue;

      for (let ix = Math.floor(minX / stepLon); ix <= Math.ceil(maxX / stepLon); ix++) {
        for (let iy = Math.floor(minY / stepLat); iy <= Math.ceil(maxY / stepLat); iy++) {
          const key = ix + "_" + iy;
          if (seen.has(key)) continue; // tiles overlap a little at their edges
          const x = (ix + cellRandom(ix, iy, 1)) * stepLon;
          const y = (iy + cellRandom(ix, iy, 2)) * stepLat;
          if (!insidePolygon(x, y, polygon)) continue;
          seen.add(key);
          spots.push({ x: x, y: y, r: cellRandom(ix, iy, 3) });
          if (spots.length >= MAX_TREES) return spots;
        }
      }
    }
  }
  return spots;
}

function makeTreeLayer() {
  const origin = MercatorCoordinate.fromLngLat([18.56, 54.44], 0);
  const metre = origin.meterInMercatorCoordinateUnits();
  let camera, scene, renderer, crowns, trunks, swayTime;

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

      // a tree is a cone on a short trunk, the same simple shapes as the towers
      const crownShape = new THREE.ConeGeometry(9, 30, 7);
      crownShape.translate(0, 21, 0);
      const trunkShape = new THREE.CylinderGeometry(1.6, 2, 7, 5);
      trunkShape.translate(0, 3.5, 0);

      swayTime = { value: 0 };
      // the map's world is mirrored compared to three.js, so draw both sides of every face
      const crownMaterial = new THREE.MeshLambertMaterial({ color: 0xffffff, side: THREE.DoubleSide });
      // the top of the crown moves a little, every tree a bit differently
      crownMaterial.onBeforeCompile = (shader) => {
        shader.uniforms.uTime = swayTime;
        shader.vertexShader = "uniform float uTime;\n" + shader.vertexShader.replace(
          "#include <begin_vertex>",
          "#include <begin_vertex>\n" +
          "float phase = instanceMatrix[3][0] * 0.05 + instanceMatrix[3][2] * 0.07;\n" +
          "float bend = max(position.y - 12.0, 0.0) / 24.0;\n" +
          "transformed.x += sin(uTime * 1.2 + phase) * 1.4 * bend;\n" +
          "transformed.z += cos(uTime * 0.9 + phase) * 0.9 * bend;"
        );
      };
      crowns = new THREE.InstancedMesh(crownShape, crownMaterial, MAX_TREES);
      trunks = new THREE.InstancedMesh(trunkShape, new THREE.MeshLambertMaterial({ color: 0x6b5a45, side: THREE.DoubleSide }), MAX_TREES);
      crowns.count = 0;
      trunks.count = 0;
      crowns.frustumCulled = false;
      trunks.frustumCulled = false;
      scene.add(crowns, trunks);

      renderer = new THREE.WebGLRenderer({ canvas: theMap.getCanvas(), context: gl, antialias: true });
      renderer.autoClear = false;
    },

    // put the trees for the forests on screen into the two meshes
    setSpots(spots) {
      const matrix = new THREE.Matrix4();
      const scale = new THREE.Vector3();
      const turn = new THREE.Quaternion();
      const up = new THREE.Vector3(0, 1, 0);
      const color = new THREE.Color();
      const greens = [0x2f6a3e, 0x3b7a47, 0x26583a, 0x4c8a52];
      spots.forEach((spot, i) => {
        const m = MercatorCoordinate.fromLngLat([spot.x, spot.y], 0);
        const east = (m.x - origin.x) / metre;
        const south = (m.y - origin.y) / metre;
        const size = 0.75 + spot.r * 0.6;
        scale.set(size, size * (0.9 + spot.r * 0.3), size);
        turn.setFromAxisAngle(up, spot.r * 6.28);
        matrix.compose(new THREE.Vector3(east, 0, south), turn, scale);
        crowns.setMatrixAt(i, matrix);
        trunks.setMatrixAt(i, matrix);
        crowns.setColorAt(i, color.setHex(greens[Math.floor(spot.r * greens.length) % greens.length]));
      });
      crowns.count = spots.length;
      trunks.count = spots.length;
      crowns.instanceMatrix.needsUpdate = true;
      trunks.instanceMatrix.needsUpdate = true;
      if (crowns.instanceColor) crowns.instanceColor.needsUpdate = true;
    },

    render(gl, args) {
      if (map.getZoom() < TREES_FROM_ZOOM || crowns.count === 0) return;
      swayTime.value = calm ? 0 : performance.now() / 1000;
      // three.js y is up, the map's z is up and its y points south
      const placed = new THREE.Matrix4()
        .makeTranslation(origin.x, origin.y, origin.z)
        .scale(new THREE.Vector3(metre, -metre, metre))
        .multiply(new THREE.Matrix4().makeRotationX(Math.PI / 2));
      camera.projectionMatrix = new THREE.Matrix4().fromArray(args.defaultProjectionData.mainMatrix).multiply(placed);
      renderer.resetState();
      renderer.render(scene, camera);
      if (!calm && mapOnScreen) map.triggerRepaint();
    },
  };
}

async function updateTrees() {
  if (map.getZoom() < TREES_FROM_ZOOM || !map.getSource("openmaptiles")) return;
  if (!THREE) {
    THREE = await import(THREE_URL);
  }
  if (!treeLayer) {
    treeLayer = makeTreeLayer();
    // under the towers and the labels
    map.addLayer(treeLayer, map.getLayer("cells") ? "cells" : undefined);
  }
  const b = map.getBounds();
  const key = [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()].map((v) => v.toFixed(3)).join(",");
  if (key === lastKey) return;
  lastKey = key;
  treeLayer.setSpots(forestSpots());
  map.triggerRepaint();
}

// ---------- start ----------

export function addNature(theMap) {
  map = theMap;
  addSeaAndSand();

  // stop the moving sea when the map is not on screen
  if ("IntersectionObserver" in window) {
    new IntersectionObserver((entries) => {
      mapOnScreen = entries[0].isIntersecting;
      if (mapOnScreen && treeLayer) map.triggerRepaint();
    }).observe(map.getContainer());
  }
  if (!calm) timer = setInterval(tick, 160);

  let waiting = null;
  map.on("moveend", () => {
    clearTimeout(waiting);
    waiting = setTimeout(() => updateTrees().catch((err) => console.error(err)), 150);
  });
  map.on("sourcedata", (e) => {
    if (e.sourceId === "openmaptiles" && e.isSourceLoaded && map.getZoom() >= TREES_FROM_ZOOM) {
      lastKey = "";
      clearTimeout(waiting);
      waiting = setTimeout(() => updateTrees().catch((err) => console.error(err)), 300);
    }
  });
}
