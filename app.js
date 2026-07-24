"use strict";

/* ================= State ================= */

const TIME_SIGS = [
  [2, 4], [3, 4], [4, 4], [5, 4], [6, 8], [7, 8], [9, 8], [12, 8], [2, 2], [3, 8],
];

// Offsets within one beat (fractions of a beat) for each subdivision mode.
const SUBDIVS = {
  quarter:   [0],
  eighth:    [0, 0.5],
  dotted:    [0, 0.75],          // dotted-eighth + sixteenth
  triplet:   [0, 1 / 3, 2 / 3],
  sixteenth: [0, 0.25, 0.5, 0.75],
};

const state = {
  bpm: 120,
  sigIndex: 2,          // 4/4
  subdiv: "quarter",
  accent: true,
  sound: "wood",
  volume: 0.8,
};

const MIN_BPM = 20, MAX_BPM = 300;

function loadState() {
  try {
    const saved = JSON.parse(localStorage.getItem("metronome-settings"));
    if (!saved) return;
    if (saved.bpm >= MIN_BPM && saved.bpm <= MAX_BPM) state.bpm = saved.bpm;
    if (saved.sigIndex >= 0 && saved.sigIndex < TIME_SIGS.length) state.sigIndex = saved.sigIndex;
    if (SUBDIVS[saved.subdiv]) state.subdiv = saved.subdiv;
    if (typeof saved.accent === "boolean") state.accent = saved.accent;
    if (["wood", "clear", "ring"].includes(saved.sound)) state.sound = saved.sound;
    if (saved.volume >= 0 && saved.volume <= 1) state.volume = saved.volume;
  } catch (e) { /* corrupted storage — use defaults */ }
}

function saveState() {
  localStorage.setItem("metronome-settings", JSON.stringify(state));
}

/* ================= Audio engine ================= */

let ctx = null;
let masterGain = null;
let noiseBuffer = null;

let playing = false;
let schedulerTimer = null;

const LOOKAHEAD_MS = 25;      // how often the scheduler wakes up
const SCHEDULE_AHEAD = 0.12;  // how far ahead to schedule audio (seconds)

// Scheduler position
let currentBeat = 0;      // 0-based beat within the bar
let currentSub = 0;       // index into SUBDIVS[state.subdiv]
let beatStartTime = 0;    // audio-clock time of the current beat's start

// For animation: beats that have been scheduled but not yet drawn
let drawQueue = [];       // { time, beat, count }
let beatCounter = 0;      // monotonically increasing beat count (for pendulum parity)

function secondsPerBeat() {
  return 60.0 / state.bpm;
}

function numBeats() {
  // Compound meters (6/8, 9/8, 12/8) are felt in dotted-quarter beats:
  // 2, 3, and 4 per measure. 3/8 stays simple triple (3 fast beats).
  const [num, den] = TIME_SIGS[state.sigIndex];
  if (den === 8 && num > 3 && num % 3 === 0) return num / 3;
  return num;
}

function ensureAudio() {
  if (!ctx) {
    ctx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: "interactive" });
    masterGain = ctx.createGain();
    masterGain.gain.value = state.volume;
    masterGain.connect(ctx.destination);
    // White-noise buffer for the wood sound
    const len = Math.floor(ctx.sampleRate * 0.1);
    noiseBuffer = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = noiseBuffer.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
  }
  if (ctx.state === "suspended") ctx.resume();
}

/* ---- Synthesized voices ----
   Each takes (time, level, accented). Accented notes are pitched up and louder. */

function envGain(time, peak, decay) {
  const g = ctx.createGain();
  g.gain.setValueAtTime(peak, time);
  g.gain.exponentialRampToValueAtTime(0.001, time + decay);
  g.connect(masterGain);
  return g;
}

function playWood(time, level, accented) {
  // Filtered noise burst
  const noise = ctx.createBufferSource();
  noise.buffer = noiseBuffer;
  const bp = ctx.createBiquadFilter();
  bp.type = "bandpass";
  bp.frequency.value = accented ? 2200 : 1600;
  bp.Q.value = 9;
  const ng = envGain(time, level * 1.4, 0.06);
  noise.connect(bp).connect(ng);
  noise.start(time);
  noise.stop(time + 0.08);
  // Tonal knock underneath
  const osc = ctx.createOscillator();
  osc.type = "sine";
  osc.frequency.setValueAtTime(accented ? 1050 : 780, time);
  osc.frequency.exponentialRampToValueAtTime(accented ? 700 : 520, time + 0.035);
  const og = envGain(time, level * 0.9, 0.05);
  osc.connect(og);
  osc.start(time);
  osc.stop(time + 0.07);
}

function playClear(time, level, accented) {
  const osc = ctx.createOscillator();
  osc.type = "triangle";
  osc.frequency.value = accented ? 1568 : 1046; // G6 : C6
  const g = envGain(time, level * 1.1, 0.05);
  osc.connect(g);
  osc.start(time);
  osc.stop(time + 0.07);
  // Tiny attack transient so it cuts through
  const click = ctx.createOscillator();
  click.type = "sine";
  click.frequency.value = accented ? 3136 : 2093;
  const cg = envGain(time, level * 0.35, 0.015);
  click.connect(cg);
  click.start(time);
  click.stop(time + 0.03);
}

function playRing(time, level, accented) {
  // Bell: fundamental + inharmonic partial, longer decay
  const f0 = accented ? 1174 : 880; // D6 : A5
  const partials = [
    [1.0, 1.0, 0.4],
    [2.756, 0.45, 0.25],
    [5.404, 0.15, 0.12],
  ];
  for (const [ratio, amp, decay] of partials) {
    const osc = ctx.createOscillator();
    osc.type = "sine";
    osc.frequency.value = f0 * ratio;
    const g = envGain(time, level * amp * 0.8, decay);
    osc.connect(g);
    osc.start(time);
    osc.stop(time + decay + 0.05);
  }
}

const VOICES = { wood: playWood, clear: playClear, ring: playRing };

function scheduleNote(beat, sub, time) {
  const isDownbeat = sub === 0;
  const accented = state.accent && beat === 0 && isDownbeat;
  const level = isDownbeat ? 1.0 : 0.45; // subdivision clicks are quieter
  VOICES[state.sound](time, level, accented);
  if (isDownbeat) {
    drawQueue.push({ time, beat, count: beatCounter });
    beatCounter++;
  }
}

function advance() {
  const pattern = SUBDIVS[state.subdiv];
  currentSub++;
  if (currentSub >= pattern.length) {
    currentSub = 0;
    currentBeat = (currentBeat + 1) % numBeats();
    beatStartTime += secondsPerBeat();
  }
}

function nextNoteTime() {
  return beatStartTime + SUBDIVS[state.subdiv][currentSub] * secondsPerBeat();
}

function schedulerTick() {
  while (nextNoteTime() < ctx.currentTime + SCHEDULE_AHEAD) {
    scheduleNote(currentBeat, currentSub, nextNoteTime());
    advance();
  }
}

function start() {
  ensureAudio();
  playing = true;
  currentBeat = 0;
  currentSub = 0;
  beatCounter = 0;
  drawQueue = [];
  beatStartTime = ctx.currentTime + 0.08;
  schedulerTick();
  schedulerTimer = setInterval(schedulerTick, LOOKAHEAD_MS);
  requestWakeLock();
  updatePlayButton();
}

function stop() {
  playing = false;
  clearInterval(schedulerTimer);
  drawQueue = [];
  lastDrawnBeat = null;
  clearDots();
  releaseWakeLock();
  updatePlayButton();
}

/* Restart timing cleanly when tempo/signature/subdivision changes mid-play. */
function retime() {
  if (!playing || !ctx) return;
  clearInterval(schedulerTimer);
  currentBeat = 0;
  currentSub = 0;
  drawQueue = [];
  beatStartTime = ctx.currentTime + 0.06;
  schedulerTick();
  schedulerTimer = setInterval(schedulerTick, LOOKAHEAD_MS);
}

/* ================= Wake lock ================= */

let wakeLock = null;

async function requestWakeLock() {
  try {
    if ("wakeLock" in navigator) wakeLock = await navigator.wakeLock.request("screen");
  } catch (e) { /* not critical */ }
}

function releaseWakeLock() {
  if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && playing) requestWakeLock();
});

/* ================= UI: elements ================= */

const $ = (id) => document.getElementById(id);

const bpmDisplay = $("bpm-display");
const tempoName = $("tempo-name");
const armEl = $("arm");
const dotsRow = $("dots-row");
const playBtn = $("play-btn");
const playIcon = $("play-icon");
const stopIcon = $("stop-icon");

/* ================= UI: tempo ================= */

const TEMPO_NAMES = [
  [40, "Grave"], [60, "Largo"], [66, "Adagio"], [76, "Andante"],
  [108, "Moderato"], [120, "Allegretto"], [156, "Allegro"],
  [176, "Vivace"], [200, "Presto"], [301, "Prestissimo"],
];

function tempoNameFor(bpm) {
  for (const [max, name] of TEMPO_NAMES) if (bpm < max) return name;
  return "Prestissimo";
}

function setBpm(v) {
  state.bpm = Math.min(MAX_BPM, Math.max(MIN_BPM, Math.round(v)));
  bpmDisplay.textContent = state.bpm;
  tempoName.textContent = tempoNameFor(state.bpm);
  saveState();
  retime();
}

// +/- buttons with press-and-hold repeat
function holdable(el, step) {
  let t1 = null, t2 = null;
  const fire = () => setBpm(state.bpm + step);
  const down = (e) => {
    e.preventDefault();
    fire();
    t1 = setTimeout(() => { t2 = setInterval(fire, 60); }, 450);
  };
  const up = () => { clearTimeout(t1); clearInterval(t2); };
  el.addEventListener("pointerdown", down);
  el.addEventListener("pointerup", up);
  el.addEventListener("pointercancel", up);
  el.addEventListener("pointerleave", up);
}

holdable($("bpm-minus"), -1);
holdable($("bpm-plus"), +1);

/* Numeric entry modal */
const modal = $("bpm-modal");
const bpmInput = $("bpm-input");

bpmDisplay.addEventListener("click", () => {
  bpmInput.value = state.bpm;
  modal.classList.remove("hidden");
  bpmInput.focus();
  bpmInput.select();
});

function closeModal() { modal.classList.add("hidden"); }

$("bpm-ok").addEventListener("click", () => {
  const v = parseInt(bpmInput.value, 10);
  if (!isNaN(v)) setBpm(v);
  closeModal();
});
$("bpm-cancel").addEventListener("click", closeModal);
modal.addEventListener("click", (e) => { if (e.target === modal) closeModal(); });
bpmInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") $("bpm-ok").click();
});

/* Tap tempo */
let tapTimes = [];

$("tap-btn").addEventListener("pointerdown", (e) => {
  e.preventDefault();
  const now = performance.now();
  if (tapTimes.length && now - tapTimes[tapTimes.length - 1] > 2000) tapTimes = [];
  tapTimes.push(now);
  if (tapTimes.length > 5) tapTimes.shift();
  if (tapTimes.length >= 2) {
    const intervals = [];
    for (let i = 1; i < tapTimes.length; i++) intervals.push(tapTimes[i] - tapTimes[i - 1]);
    const avg = intervals.reduce((a, b) => a + b, 0) / intervals.length;
    setBpm(60000 / avg);
  }
});

/* ================= UI: transport ================= */

function updatePlayButton() {
  playIcon.classList.toggle("hidden", playing);
  stopIcon.classList.toggle("hidden", !playing);
}

playBtn.addEventListener("click", () => {
  if (playing) stop(); else start();
});

$("accent-check").addEventListener("change", (e) => {
  state.accent = e.target.checked;
  saveState();
  buildDots();
});

/* ================= UI: settings chips ================= */

function selectChip(row, matchFn) {
  row.querySelectorAll(".chip").forEach((c) => c.classList.toggle("selected", matchFn(c)));
}

// Time signatures
const timesigRow = $("timesig-row");
TIME_SIGS.forEach(([num, den], i) => {
  const b = document.createElement("button");
  b.className = "chip timesig";
  b.textContent = `${num}/${den}`;
  b.dataset.index = i;
  b.addEventListener("click", () => {
    state.sigIndex = i;
    saveState();
    selectChip(timesigRow, (c) => +c.dataset.index === i);
    buildDots();
    retime();
  });
  timesigRow.appendChild(b);
});

// Subdivisions
const subdivRow = $("subdiv-row");
subdivRow.querySelectorAll(".subdiv").forEach((b) => {
  b.addEventListener("click", () => {
    state.subdiv = b.dataset.subdiv;
    saveState();
    selectChip(subdivRow, (c) => c.dataset.subdiv === state.subdiv);
    retime();
  });
});

// Sounds — preview the sound when picked (if not playing)
const soundRow = $("sound-row");
soundRow.querySelectorAll(".sound").forEach((b) => {
  b.addEventListener("click", () => {
    state.sound = b.dataset.sound;
    saveState();
    selectChip(soundRow, (c) => c.dataset.sound === state.sound);
    if (!playing) {
      ensureAudio();
      VOICES[state.sound](ctx.currentTime + 0.02, 1.0, false);
    }
  });
});

// Volume
$("volume").addEventListener("input", (e) => {
  state.volume = e.target.value / 100;
  if (masterGain) masterGain.gain.value = state.volume;
  saveState();
});

/* ================= UI: beat dots ================= */

let dotEls = [];

function buildDots() {
  dotsRow.innerHTML = "";
  dotEls = [];
  const n = numBeats();
  for (let i = 0; i < n; i++) {
    const d = document.createElement("div");
    d.className = "dot" + (i === 0 && state.accent ? " accented" : "");
    dotsRow.appendChild(d);
    dotEls.push(d);
  }
}

function clearDots() {
  dotEls.forEach((d) => d.classList.remove("hit"));
}

/* ================= Animation loop ================= */

const MAX_ANGLE = 28; // degrees
let lastBeatRef = null;   // { time, count } of the most recent beat
let lastDrawnBeat = null;

function animate() {
  if (playing && ctx) {
    const now = ctx.currentTime;

    // Consume scheduled beats whose time has arrived
    while (drawQueue.length && drawQueue[0].time <= now) {
      const ev = drawQueue.shift();
      lastBeatRef = ev;
      if (lastDrawnBeat !== null && dotEls[lastDrawnBeat]) {
        dotEls[lastDrawnBeat].classList.remove("hit");
      }
      if (dotEls[ev.beat]) dotEls[ev.beat].classList.add("hit");
      lastDrawnBeat = ev.beat;
    }

    // Pendulum: cosine ping-pong, extremes land exactly on beats
    if (lastBeatRef) {
      const phase = (now - lastBeatRef.time) / secondsPerBeat();
      const total = lastBeatRef.count + Math.min(phase, 1);
      const angle = MAX_ANGLE * Math.cos(Math.PI * total);
      armEl.setAttribute("transform", `rotate(${angle} 100 160)`);
    }
  } else {
    armEl.setAttribute("transform", "rotate(0 100 160)");
    lastBeatRef = null;
  }
  requestAnimationFrame(animate);
}

/* ================= Init ================= */

loadState();
bpmDisplay.textContent = state.bpm;
tempoName.textContent = tempoNameFor(state.bpm);
$("accent-check").checked = state.accent;
$("volume").value = Math.round(state.volume * 100);
selectChip(timesigRow, (c) => +c.dataset.index === state.sigIndex);
selectChip(subdivRow, (c) => c.dataset.subdiv === state.subdiv);
selectChip(soundRow, (c) => c.dataset.sound === state.sound);
buildDots();
requestAnimationFrame(animate);

/* Service worker */
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("sw.js").catch(() => {});
  });
}
