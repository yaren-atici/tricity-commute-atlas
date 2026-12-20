// small motion helpers for the page: a split-flap board, rolling numbers,
// a 3D card flip and sections that tilt into place while scrolling

const calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

// letters the flaps go through on their way to the right one
const FLAP_CHARS = " ABCDEFGHIJKLMNOPRSTUWYZ0123456789:";

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------- split-flap board ----------

function makeCell() {
  const cell = document.createElement("span");
  cell.className = "flap";
  cell.innerHTML =
    '<span class="flap-half flap-top"><span class="flap-char"></span></span>' +
    '<span class="flap-half flap-bottom"><span class="flap-char"></span></span>' +
    '<span class="flap-leaf">' +
    '<span class="flap-half flap-leaf-front"><span class="flap-char"></span></span>' +
    '<span class="flap-half flap-leaf-back"><span class="flap-char"></span></span>' +
    "</span>";
  cell.dataset.char = " ";
  return cell;
}

function setChar(part, ch) {
  part.querySelector(".flap-char").textContent = ch === " " ? "\u00a0" : ch;
}

function showChar(cell, ch) {
  for (const part of cell.querySelectorAll(".flap-half")) setChar(part, ch);
  cell.dataset.char = ch;
}

// one flip: the top half falls down and shows the next letter
async function flipOnce(cell, next) {
  const old = cell.dataset.char;
  const top = cell.querySelector(".flap-top");
  const bottom = cell.querySelector(".flap-bottom");
  const leaf = cell.querySelector(".flap-leaf");
  setChar(top, next);
  setChar(bottom, old);
  setChar(cell.querySelector(".flap-leaf-front"), old);
  setChar(cell.querySelector(".flap-leaf-back"), next);
  leaf.style.visibility = "visible";
  cell.running = leaf.animate(
    [{ transform: "rotateX(0deg)" }, { transform: "rotateX(-180deg)" }],
    { duration: 120, easing: "cubic-bezier(.45,.05,.55,.95)" }
  ).finished;
  await cell.running;
  cell.running = null;
  leaf.style.visibility = "hidden";
  setChar(bottom, next);
  cell.dataset.char = next;
}

async function flipTo(cell, target, delay) {
  // if the board changes again before this one is done, only the newest text counts
  cell.goal = target;
  if (calm) {
    showChar(cell, target);
    return;
  }
  await wait(delay);
  if (cell.running) await cell.running;
  if (cell.goal !== target || cell.dataset.char === target) return;
  // a few letters on the way, like a real board, then the right one
  const steps = 2 + Math.floor(Math.random() * 4);
  for (let i = 0; i < steps; i++) {
    if (cell.goal !== target) return;
    const random = FLAP_CHARS[Math.floor(Math.random() * FLAP_CHARS.length)];
    await flipOnce(cell, random);
  }
  if (cell.goal === target) await flipOnce(cell, target);
}

export function makeBoard(el, rows, width) {
  el.innerHTML = "";
  const board = { rows: [], width: width };
  for (let r = 0; r < rows; r++) {
    const row = document.createElement("div");
    row.className = "board-row";
    const cells = [];
    for (let i = 0; i < width; i++) {
      const cell = makeCell();
      showChar(cell, " ");
      row.appendChild(cell);
      cells.push(cell);
    }
    el.appendChild(row);
    board.rows.push(cells);
  }
  return board;
}

// Polish letters are shown without their marks, real boards don't have them either
function boardText(text, width) {
  const clean = text
    .toUpperCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/Ł/g, "L")
    .replace(/[^A-Z0-9: ]/g, " ");
  return clean.slice(0, width).padEnd(width, " ");
}

export function setBoardRow(board, index, text) {
  const target = boardText(text, board.width);
  const cells = board.rows[index];
  cells.forEach((cell, i) => flipTo(cell, target[i], i * 35));
}

// ---------- rolling numbers ----------

export function setOdometer(el, text) {
  el.classList.remove("skeleton");
  const old = el.dataset.text || "";
  // rebuild when the shape changes (for example 331 -> 2,808)
  if (old.length !== text.length || el.querySelector(".odo") === null) {
    el.innerHTML = "";
    const spoken = document.createElement("span");
    spoken.className = "sr-only";
    el.appendChild(spoken);
    for (const ch of text) {
      if (/[0-9]/.test(ch)) {
        const col = document.createElement("span");
        col.className = "odo";
        col.setAttribute("aria-hidden", "true");
        const strip = document.createElement("span");
        strip.className = "odo-strip";
        for (let d = 0; d <= 9; d++) {
          const digit = document.createElement("span");
          digit.textContent = d;
          strip.appendChild(digit);
        }
        col.appendChild(strip);
        el.appendChild(col);
      } else {
        const plain = document.createElement("span");
        plain.setAttribute("aria-hidden", "true");
        plain.textContent = ch === " " ? "\u00a0" : ch;
        el.appendChild(plain);
      }
    }
    // start from zero so the first time also rolls
    void el.offsetWidth;
  }
  el.querySelector(".sr-only").textContent = text;
  let i = 0;
  for (const child of el.children) {
    if (child.classList.contains("sr-only")) continue;
    const ch = text[i];
    if (child.classList.contains("odo")) {
      child.firstChild.style.transform = "translateY(calc(-" + Number(ch) + " * 1.1em))";
    }
    i++;
  }
  el.dataset.text = text;
}

// ---------- 3D card flip ----------

export function flipIn(el) {
  if (calm) return;
  el.animate(
    [
      { transform: "perspective(900px) rotateY(-75deg)", opacity: 0 },
      { transform: "perspective(900px) rotateY(0deg)", opacity: 1 },
    ],
    { duration: 520, easing: "cubic-bezier(.2,.7,.2,1)" }
  );
}

// ---------- sections tilt into place while scrolling ----------

export function setupReveal() {
  const items = document.querySelectorAll(".reveal");
  if (calm || !("IntersectionObserver" in window)) {
    for (const item of items) item.classList.add("shown");
    return;
  }
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          entry.target.classList.add("shown");
          observer.unobserve(entry.target);
        }
      }
    },
    // starts when the top of the section is 15% above the bottom of the screen, works for very tall sections too
    { threshold: 0, rootMargin: "0px 0px -15% 0px" }
  );
  for (const item of items) observer.observe(item);
}

// ---------- the board leans a little toward the mouse ----------

export function tiltWithMouse(el, maxDeg) {
  if (calm) return;
  el.addEventListener("mousemove", (e) => {
    const box = el.getBoundingClientRect();
    const x = (e.clientX - box.left) / box.width - 0.5;
    const y = (e.clientY - box.top) / box.height - 0.5;
    el.style.transform = "perspective(1000px) rotateX(" + (-y * maxDeg) + "deg) rotateY(" + (x * maxDeg) + "deg)";
  });
  el.addEventListener("mouseleave", () => {
    el.style.transform = "";
  });
}
