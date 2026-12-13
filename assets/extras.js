// Player extras. Runs inside the Silo web app's own page, after castlens.js.
//
// Adds four buttons to the top right corner of the player:
//   dialogue  find a line in the subtitles and jump to it
//   clip      record a stretch of the title to a video file
//   boost     make the sound louder than the player's own volume goes
//   music     name the song that is playing
// The administrator chooses which of them appear.
(async () => {
  "use strict";
  const lens = window.__castLens;
  if (!lens || !lens.request || window.__castLensExtras) return;
  window.__castLensExtras = true;

  // A launcher page that says nothing has every button.
  const on = { dialogue: true, clips: true, boost: true, music: true, ...window.__castLensFeatures };
  if (!on.dialogue && !on.clips && !on.boost && !on.music) return;

  const PLUGIN = new URL("..", lens.base).href; // the plugin's own routes
  const MAX_CLIP_SECONDS = 60;
  const LISTEN_MS = 9000; // how long a song is listened to
  const BOOST_LEVELS = [1, 1.5, 2, 3];
  const BOOST_KEY = "castlens.boost";
  const log = lens.log;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const dialogue = await import(lens.base + "dialogue.mjs" + lens.version);

  // --- the player ------------------------------------------------------------

  let video = null; // the player's <video> while a title is open
  let host = null;
  let bar = null; // the buttons
  let slot = null; // where the open panel goes
  let toast = null;
  const ui = { panel: null, hovering: false }; // panel: "dialogue" | "clip" | "music" | null

  function findVideo() {
    if (lens.watchId() === null) return null;
    return document.querySelector(".player-container video") || document.querySelector("video");
  }

  // The player's seek bar is the one place the page states the position in
  // the title and its length. The <video>'s own clock can differ: a stream
  // that the server starts part-way through counts from near zero.
  const seekBar = () => document.querySelector("[data-player-seek-slider]");

  function seekBarNumber(name) {
    const element = seekBar();
    const value = element ? Number(element.getAttribute(name)) : NaN;
    return Number.isFinite(value) ? value : null;
  }

  // Title time minus video.currentTime, learned by comparing the two after
  // the player has redrawn for a time update. The middle of the last few
  // readings, so one taken mid-seek does not count.
  let offsets = [];
  function offset() {
    if (!offsets.length) return 0;
    const sorted = [...offsets].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
  }

  function noteOffset(event) {
    const target = event.target;
    if (target !== video || target.seeking) return;
    const at = target.currentTime;
    setTimeout(() => {
      if (target !== video || target.seeking) return;
      const shown = seekBarNumber("aria-valuenow");
      if (shown === null) return;
      offsets.push(shown - at);
      if (offsets.length > 5) offsets.shift();
    }, 80);
  }

  const forgetOffset = () => (offsets = []);
  const titleTime = () => (video ? video.currentTime + offset() : 0);

  function inRanges(ranges, time) {
    for (let i = 0; i < ranges.length; i++) {
      if (time >= ranges.start(i) - 0.05 && time <= ranges.end(i) + 0.05) return true;
    }
    return false;
  }

  async function until(condition, timeoutMs) {
    for (let waited = 0; waited < timeoutMs; waited += 50) {
      if (condition()) return true;
      await sleep(50);
    }
    return condition();
  }

  // Moves the player to a time in the title. It presses the player's own
  // seek bar, so a stream that has to be restarted from there is, then sets
  // the exact moment, which a press (several seconds a pixel) cannot.
  async function seekTo(time) {
    const target = video;
    if (!target) return;
    const wanted = Math.max(0, time);
    const element = seekBar();
    const duration = seekBarNumber("aria-valuemax");
    if (element && duration) {
      const box = element.getBoundingClientRect();
      const x = dialogue.seekBarX(box, duration, wanted);
      const lands = dialogue.seekBarTime(box, duration, x);
      const at = { bubbles: true, cancelable: true, clientX: x, clientY: Math.round(box.top + box.height / 2), button: 0 };
      element.dispatchEvent(new MouseEvent("mousedown", at));
      document.dispatchEvent(new MouseEvent("mouseup", at));
      await sleep(120);
      await until(() => {
        const shown = seekBarNumber("aria-valuenow");
        return !target.seeking && target.readyState >= 2 && shown !== null && Math.abs(shown - lands) < 3;
      }, 12000);
      await sleep(160); // one reading of the offset on the stream as it now is
    }
    if (target !== video) return;
    const local = wanted - offset();
    if (Math.abs(target.currentTime - local) > 0.2 && (inRanges(target.seekable, local) || !element)) {
      target.currentTime = local;
      await sleep(30);
      await until(() => !target.seeking, 6000);
    }
  }

  // --- sound -------------------------------------------------------------------
  // Boost, clips and music all need the sound of what is playing as an audio
  // graph of their own: a gain stage to boost it and a branch to record from.
  //
  // Silo plays a title one of two ways. Usually the <video> plays it, and its
  // sound is wired into a graph here. Once a <video> is wired in, its sound
  // only comes out through the graph, so that is done when one of the three
  // is first used, not before. For formats the browser cannot play, Silo's
  // software decoder plays the sound through a graph of its own; the launcher
  // page notes where that graph meets the speakers, and the gain stage is
  // put in there.

  const audio = { context: null, graphs: new WeakMap() };
  const outputs = window.__castLensOutputs || []; // [{from, to}]: connections to the speakers, by anyone
  const ownNodes = new WeakSet();

  // Where the software decoder's sound meets the speakers, if it is playing.
  function decoderOutput() {
    for (let i = outputs.length - 1; i >= 0; i--) {
      const { from, to } = outputs[i];
      if (!ownNodes.has(from) && to.context.state !== "closed") return outputs[i];
    }
    return null;
  }

  // The key a title's graph is kept under: the node its sound comes from in
  // the software decoder, else the <video>. Null when there is no sound to
  // reach.
  function soundKey(target) {
    if (!lens.softwarePicture(target)) return target;
    const output = decoderOutput();
    return output ? output.from : null;
  }

  // Why the sound of this <video> cannot be reached, or null if it can.
  function soundBlocked(target) {
    if (lens.softwarePicture(target)) {
      return decoderOutput() ? null : "The sound of this title could not be reached. Reload the page and try again.";
    }
    try {
      const source = new URL(target.currentSrc || target.src, location.href);
      if (/^https?:$/.test(source.protocol) && source.origin !== location.origin && !target.crossOrigin) {
        return "This title is streamed from another address, so the browser keeps its sound out of reach.";
      }
    } catch {
      // no usable address: let the browser decide
    }
    return null;
  }

  // gain -> limiter -> speakers, in the given context, fed by source.
  function buildGraph(context, source) {
    const gain = context.createGain();
    // Catches the peaks a boost pushes past full scale, which would crackle.
    // It mixes down to stereo, so surround output goes without it.
    const limiter = context.destination.channelCount > 2 ? null : context.createDynamicsCompressor();
    if (limiter) {
      limiter.threshold.value = -3;
      limiter.knee.value = 0;
      limiter.ratio.value = 20;
      limiter.attack.value = 0.003;
      limiter.release.value = 0.25;
      ownNodes.add(limiter);
      limiter.connect(context.destination);
    }
    ownNodes.add(gain);
    source.connect(gain);
    const graph = { context, source, gain, limiter, level: 0 };
    setLevel(graph, 1);
    return graph;
  }

  async function graphFor(target) {
    const blocked = soundBlocked(target);
    if (blocked) throw new Error(blocked);
    const key = soundKey(target);
    let graph = audio.graphs.get(key);
    if (graph) return graph;

    if (key !== target) {
      // The software decoder: take its sound off the speakers and put the
      // gain stage in between. It disconnects everything itself when done.
      const { from, to } = decoderOutput();
      graph = buildGraph(to.context, from);
      from.disconnect(to);
    } else {
      if (!audio.context) {
        audio.context = new AudioContext();
        audio.context.addEventListener("statechange", () => {
          if (audio.context.state !== "running") audio.context.resume().catch(() => {});
        });
      }
      const context = audio.context;
      if (context.state !== "running") await Promise.race([context.resume().catch(() => {}), sleep(1500)]);
      // Wiring the <video> into a graph that is not running would silence it.
      if (context.state !== "running") throw new Error("The browser has not let this page process sound yet. Click the player, then try again.");
      graph = audio.graphs.get(target) || buildGraph(context, context.createMediaElementSource(target));
    }
    audio.graphs.set(key, graph);
    return graph;
  }

  function setLevel(graph, level) {
    if (graph.level === level) return;
    graph.gain.disconnect();
    // At normal volume the sound goes straight through, untouched.
    graph.gain.connect(level > 1 && graph.limiter ? graph.limiter : graph.context.destination);
    graph.gain.gain.setTargetAtTime(level, graph.context.currentTime, 0.03);
    graph.level = level;
  }

  // A branch off the sound before the boost, to record from.
  function tapSound(graph) {
    const tap = graph.context.createMediaStreamDestination();
    graph.source.connect(tap);
    return {
      stream: tap.stream,
      close() {
        try {
          graph.source.disconnect(tap);
        } catch {
          // already disconnected: the software decoder does that when its title closes
        }
      },
    };
  }

  // The picture as a stream to record: the software decoder's canvas when it
  // is playing, else the <video>.
  function pictureStream(target) {
    const software = lens.softwarePicture(target);
    const from = software || target;
    if (software && !(software instanceof HTMLCanvasElement)) return null;
    try {
      return from.captureStream ? from.captureStream() : null;
    } catch {
      return null; // a picture the browser will not let a page copy
    }
  }

  // --- volume boost ----------------------------------------------------------

  // With the button switched off, a boost left on earlier does not apply.
  let boost = on.boost ? Number(localStorage.getItem(BOOST_KEY)) : 1;
  if (!BOOST_LEVELS.includes(boost)) boost = 1;

  async function applyBoost(announce) {
    const target = video;
    if (!target) return;
    if (boost === 1 && !audio.graphs.has(soundKey(target))) {
      renderBar();
      return;
    }
    try {
      setLevel(await graphFor(target), boost);
      if (announce) note(boost === 1 ? "Volume boost off" : `Volume boost ${Math.round(boost * 100)}%`);
    } catch (error) {
      if (announce) {
        boost = 1;
        localStorage.setItem(BOOST_KEY, "1");
        note(error.message);
      }
    }
    renderBar();
  }

  function cycleBoost() {
    boost = BOOST_LEVELS[(BOOST_LEVELS.indexOf(boost) + 1) % BOOST_LEVELS.length];
    localStorage.setItem(BOOST_KEY, String(boost));
    applyBoost(true);
  }

  // A boost left on from last time is put back once the browser allows
  // sound processing, which it does after the first click or key press.
  function restoreBoost() {
    if (boost === 1 || !video) return;
    const key = soundKey(video);
    if (!key || audio.graphs.has(key)) return;
    // The software decoder's sound is already running; a <video>'s needs
    // the browser's leave to be processed.
    const allowed = key !== video || (audio.context && audio.context.state === "running") || (navigator.userActivation && navigator.userActivation.hasBeenActive);
    if (allowed) applyBoost(false);
  }

  // --- drawing ---------------------------------------------------------------

  const STYLE = `
    :host { all: initial; position: absolute; inset: 0; z-index: 61; pointer-events: none;
      font-family: inherit; color: #fff; font-size: 14px; line-height: 1.35; -webkit-font-smoothing: antialiased; }
    * { box-sizing: border-box; }
    button { font: inherit; color: inherit; background: none; border: 0; padding: 0; margin: 0; cursor: pointer; text-align: left; }
    .bar { position: absolute; top: 20px; right: 24px; display: flex; gap: 8px; opacity: 0; transition: opacity .2s; }
    .bar.shown { opacity: 1; }
    .bar.shown .tool { pointer-events: auto; }
    .tool { position: relative; height: 40px; min-width: 40px; padding: 0 11px; border-radius: 999px; display: flex; align-items: center; justify-content: center; gap: 6px;
      background: rgba(14,14,16,.6); backdrop-filter: blur(14px); border: 1px solid rgba(255,255,255,.14); color: rgba(255,255,255,.86);
      font-size: 12.5px; font-weight: 600; transition: background .15s, color .15s; }
    .tool:hover { background: rgba(40,40,44,.8); color: #fff; }
    .tool.on { background: rgba(255,255,255,.92); color: #111; border-color: transparent; }
    .tool svg { width: 18px; height: 18px; flex: none; }
    .toast { position: absolute; top: 70px; right: 24px; max-width: min(340px, 70%); padding: 8px 14px; border-radius: 12px;
      background: rgba(14,14,16,.78); backdrop-filter: blur(14px); border: 1px solid rgba(255,255,255,.12); font-size: 13px; animation: fade .2s both; }
    .dock { position: absolute; top: 72px; bottom: max(150px, 19%); right: 24px; width: min(360px, 62%); display: flex; align-items: flex-start; }
    .panel { width: 100%; max-height: 100%; display: flex; flex-direction: column; pointer-events: auto;
      background: rgba(14,14,16,.78); backdrop-filter: blur(22px) saturate(1.2); border: 1px solid rgba(255,255,255,.12);
      border-radius: 16px; box-shadow: 0 18px 50px rgba(0,0,0,.45); overflow: hidden; animation: slide .2s ease-out both; }
    .head { display: flex; align-items: center; gap: 8px; padding: 12px 12px 8px 16px; }
    .head h2 { flex: 1; margin: 0; font-size: 11px; font-weight: 600; letter-spacing: .09em; text-transform: uppercase; color: rgba(255,255,255,.62); }
    .icon { width: 28px; height: 28px; border-radius: 50%; display: grid; place-items: center; color: rgba(255,255,255,.7); }
    .icon:hover { background: rgba(255,255,255,.12); color: #fff; }
    .icon svg { width: 14px; height: 14px; }
    .body { padding: 0 16px 16px; overflow-y: auto; }
    .muted { color: rgba(255,255,255,.6); font-size: 13px; }
    select, input[type=text] { font: inherit; color: #fff; background: rgba(255,255,255,.1); border: 1px solid rgba(255,255,255,.14); border-radius: 10px; outline: none; }
    select { padding: 3px 6px; font-size: 12px; max-width: 150px; }
    select option { color: #111; }
    input[type=text] { width: 100%; padding: 9px 12px; }
    input[type=text]:focus { border-color: rgba(255,255,255,.5); }
    input[type=text]::placeholder { color: rgba(255,255,255,.45); }
    .find { padding: 0 12px 8px; }
    .count { padding: 0 16px 6px; font-size: 12px; color: rgba(255,255,255,.55); }
    .lines { overflow-y: auto; padding: 0 8px 8px; }
    .line { display: flex; gap: 10px; width: 100%; padding: 7px 8px; border-radius: 10px; align-items: baseline; }
    .line:hover { background: rgba(255,255,255,.1); }
    .line.now { background: rgba(255,255,255,.07); }
    .line time { flex: none; min-width: 44px; font-variant-numeric: tabular-nums; font-size: 12px; color: rgba(255,255,255,.55); }
    .line span { min-width: 0; font-size: 13.5px; overflow-wrap: anywhere; }
    mark { background: rgba(255,214,102,.9); color: #111; border-radius: 3px; padding: 0 1px; }
    .field { display: flex; align-items: center; gap: 6px; padding: 5px 0; }
    .field .what { width: 44px; color: rgba(255,255,255,.62); font-size: 12.5px; }
    .field .when { flex: 1; font-variant-numeric: tabular-nums; font-size: 15px; font-weight: 600; }
    .chip { padding: 4px 10px; border-radius: 999px; background: rgba(255,255,255,.12); font-size: 12px; font-weight: 600; }
    .chip:hover { background: rgba(255,255,255,.22); }
    .go { display: inline-flex; align-items: center; justify-content: center; gap: 6px; margin-top: 12px; padding: 9px 16px; border-radius: 999px;
      background: #fff; color: #111; font-weight: 600; font-size: 13px; }
    a.go { text-decoration: none; }
    .go:hover { background: rgba(255,255,255,.86); }
    .go.plain { background: rgba(255,255,255,.14); color: #fff; }
    .go.plain:hover { background: rgba(255,255,255,.24); }
    .go[disabled] { opacity: .45; cursor: default; }
    .row { display: flex; flex-wrap: wrap; gap: 8px; }
    .meter { height: 6px; border-radius: 3px; background: rgba(255,255,255,.14); overflow: hidden; margin: 12px 0 8px; }
    .meter i { display: block; height: 100%; width: 0; background: #fff; border-radius: 3px; transition: width .1s linear; }
    .meter.red i { background: #ff5b4f; }
    .preview { display: block; width: 100%; border-radius: 10px; background: #000; margin-bottom: 8px; }
    .song { font-size: 17px; font-weight: 600; }
    .by { color: rgba(255,255,255,.8); margin-top: 2px; }
    .ears { display: flex; align-items: center; gap: 10px; }
    .pulse { width: 12px; height: 12px; border-radius: 50%; background: #fff; animation: pulse 1s ease-in-out infinite; }
    .panel.still { animation: none; }
    @keyframes slide { from { opacity: 0; transform: translateY(-8px); } }
    @keyframes fade { from { opacity: 0; } }
    @keyframes pulse { 50% { transform: scale(.55); opacity: .5; } }
    @media (prefers-reduced-motion: reduce) { .panel, .toast, .pulse { animation: none; } }
  `;

  const stroke = (paths) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;
  const ICON = {
    dialogue: stroke('<circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/>'),
    clip: stroke('<circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M20 4L8.1 15.9M14.5 14.5L20 20M8.1 8.1L12 12"/>'),
    boost: stroke('<path d="M11 5L6 9H2v6h4l5 4z"/><path d="M15.5 8.5a5 5 0 010 7M19 5a10 10 0 010 14"/>'),
    music: stroke('<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>'),
    close: stroke('<path d="M5 5l14 14M19 5L5 19"/>'),
  };

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function button(className, label, onClick, icon) {
    const node = el("button", className);
    node.type = "button";
    if (icon) {
      node.innerHTML = ICON[icon];
      node.title = label;
      node.setAttribute("aria-label", label);
    } else {
      node.textContent = label;
    }
    node.addEventListener("click", onClick);
    return node;
  }

  function mount() {
    host = el("div");
    host.setAttribute("data-cast-lens-extras", "");
    const shadow = host.attachShadow({ mode: "open" });
    shadow.append(el("style", null, STYLE));
    bar = el("div", "bar");
    // The player hides its controls when the mouse rests. These must not
    // fade out from under a mouse resting on them, or its next click would
    // land on the film.
    ui.hovering = false;
    bar.addEventListener("pointerenter", () => (ui.hovering = true));
    bar.addEventListener("pointerleave", () => (ui.hovering = false));
    slot = el("div", "dock");
    shadow.append(bar, slot);
    // Clicks and keys inside these controls must not reach the player, which
    // would take them as play/pause, seek or full screen.
    for (const type of ["click", "dblclick", "mousedown", "mouseup", "pointerdown", "pointerup", "touchstart", "touchend", "wheel", "contextmenu", "keydown", "keyup", "keypress"]) {
      host.addEventListener(type, (event) => event.stopPropagation());
    }
    // Pressing a button leaves keyboard focus with the player, so Space
    // still resumes playback; a text box or the clip preview may take it.
    host.addEventListener("mousedown", (event) => {
      const pressed = event.composedPath()[0];
      if (!(pressed instanceof Element && pressed.closest("input, select, video"))) event.preventDefault();
    });
    renderBar();
  }

  function renderBar() {
    if (!bar) return;
    const tools = [];
    const panelTool = (name, label) => {
      const tool = button("tool", label, () => openPanel(name), name);
      tool.classList.toggle("on", ui.panel === name);
      tools.push(tool);
    };
    if (on.dialogue) panelTool("dialogue", "Search the dialogue");
    if (on.clips) panelTool("clip", "Make a clip");
    if (on.boost) {
      const tool = button("tool", boost === 1 ? "Boost the volume" : `Volume boost ${Math.round(boost * 100)}%: press for the next level`, cycleBoost, "boost");
      if (boost !== 1) {
        tool.classList.add("on");
        tool.append(el("span", null, `${Math.round(boost * 100)}%`));
      }
      tools.push(tool);
    }
    if (on.music) panelTool("music", "Name the song that is playing");
    bar.replaceChildren(...tools);
  }

  let toastTimer = 0;
  function note(message) {
    if (!host) return;
    clearTimeout(toastTimer);
    if (toast) toast.remove();
    toast = el("div", "toast", message);
    host.shadowRoot.append(toast);
    toastTimer = setTimeout(() => toast && toast.remove(), 4500);
  }

  function panelFrame(title, extra) {
    const panel = el("div", "panel");
    // Slides in when it opens, not each time its contents are redrawn.
    if (slot.firstElementChild) panel.classList.add("still");
    const head = el("div", "head");
    head.append(el("h2", null, title));
    if (extra) head.append(extra);
    head.append(button("icon", "Close", closePanel, "close"));
    panel.append(head);
    return panel;
  }

  function openPanel(name) {
    if (!video) return;
    if (ui.panel === name) return closePanel();
    if (ui.panel) leavePanel();
    ui.panel = name;
    lens.hold(true);
    if (toast) toast.remove();
    renderBar();
    if (name === "dialogue") openDialogue();
    else if (name === "clip") openClip();
    else if (name === "music") openMusic();
  }

  // What has to stop when a panel goes away.
  function leavePanel() {
    if (ui.panel === "clip") leaveClip();
    if (ui.panel === "music") music.run = null;
  }

  function closePanel() {
    if (!ui.panel) return;
    leavePanel();
    ui.panel = null;
    lens.hold(false);
    if (slot) slot.replaceChildren();
    renderBar();
    // Hand the keyboard back to the player.
    const active = host && host.shadowRoot.activeElement;
    if (active) active.blur();
  }

  // --- dialogue search -------------------------------------------------------

  const lines = { key: null, tracks: [], track: -1, cues: new Map(), query: "" };

  // The subtitle tracks of what is playing, from the player's own plan.
  function readTracks() {
    const { plan, sessionId } = lens.playback;
    const key = plan ? `${sessionId}:${plan.effective_media_file_id}:${plan.subtitle && plan.subtitle.inventory ? plan.subtitle.inventory.length : 0}` : null;
    if (key === lines.key) return;
    lines.key = key;
    lines.cues = new Map();
    lines.tracks = plan && plan.subtitle ? dialogue.searchableTracks(plan.subtitle.inventory) : [];
    lines.track = dialogue.preferredTrack(lines.tracks, plan && plan.subtitle ? plan.subtitle.track_id : undefined, navigator.languages || []);
  }

  function loadCues(track) {
    if (lines.cues.has(track.id)) return;
    const key = lines.key;
    const loading = lens
      .request(track.url, { headers: { accept: "text/vtt" } })
      .then((response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response.text();
      })
      .then(
        (text) => dialogue.parseCues(text),
        (error) => {
          log("subtitles unavailable", error);
          return null;
        },
      )
      .then((cues) => {
        if (lines.key !== key) return;
        lines.cues.set(track.id, cues || "failed");
        if (ui.panel === "dialogue") drawLines();
      });
    lines.cues.set(track.id, loading);
  }

  function openDialogue() {
    readTracks();
    const picker = el("select");
    picker.setAttribute("aria-label", "Subtitle track");
    lines.tracks.forEach((track, index) => {
      const option = el("option", null, track.label);
      option.value = String(index);
      option.selected = index === lines.track;
      picker.append(option);
    });
    picker.addEventListener("change", () => {
      lines.track = Number(picker.value);
      drawLines();
    });
    const panel = panelFrame("Dialogue", lines.tracks.length > 1 ? picker : null);
    const find = el("div", "find");
    const input = el("input");
    input.type = "text";
    input.placeholder = "Search the dialogue";
    input.setAttribute("aria-label", "Search the dialogue");
    input.value = lines.query;
    input.spellcheck = false;
    input.autocomplete = "off";
    input.addEventListener("input", () => {
      lines.query = input.value;
      drawLines();
    });
    input.addEventListener("keydown", (event) => {
      if (event.key !== "Enter") return;
      const first = panel.querySelector(".line");
      if (first) first.click();
    });
    find.append(input);
    panel.append(find, el("div", "count"), el("div", "lines"));
    slot.replaceChildren(panel);
    drawLines();
    input.focus();
    input.select();
  }

  function drawLines() {
    const count = slot.querySelector(".count");
    const list = slot.querySelector(".lines");
    if (!count || !list) return;
    list.replaceChildren();
    const track = lines.tracks[lines.track];
    if (!track) {
      count.textContent = lens.playback.plan
        ? "This title has no subtitles as text. Subtitles stored as pictures cannot be searched."
        : "The subtitles are not known yet. Close this and try again in a moment.";
      return;
    }
    loadCues(track);
    const cues = lines.cues.get(track.id);
    if (cues instanceof Promise) {
      count.textContent = "Loading the subtitles…";
      return;
    }
    if (cues === "failed") {
      count.textContent = "The subtitles could not be loaded.";
      const again = button("chip", "Try again", () => {
        lines.cues.delete(track.id);
        drawLines();
      });
      list.append(again);
      return;
    }
    const now = titleTime();
    const searching = dialogue.fold(lines.query) !== "";
    const found = searching ? dialogue.searchCues(cues, lines.query, 200) : dialogue.cuesAround(cues, now);
    if (searching) {
      count.textContent = found.length === 0 ? "No line matches." : found.length === 200 ? "The first 200 lines that match" : `${found.length} ${found.length === 1 ? "line" : "lines"}`;
    } else {
      count.textContent = cues.length ? "Around now" : "This track has no lines.";
    }
    for (const index of found) {
      const cue = cues[index];
      const row = el("button", "line");
      row.type = "button";
      if (!searching && now >= cue.start && now <= cue.end) row.classList.add("now");
      const text = el("span");
      for (const part of dialogue.highlight(cue.text, lines.query)) {
        text.append(part.hit ? el("mark", null, part.text) : document.createTextNode(part.text));
      }
      row.append(el("time", null, dialogue.clock(cue.start)), text);
      row.addEventListener("click", () => jumpTo(cue));
      list.append(row);
    }
  }

  async function jumpTo(cue) {
    const target = video;
    if (!target) return;
    // Land just before the line so its first word is heard.
    await seekTo(cue.start - 0.5);
    if (target === video) target.play().catch(() => {});
  }

  // --- clips -----------------------------------------------------------------
  // A clip is recorded from the player as it plays the stretch again: the
  // browser encodes the picture it shows and the sound it makes.

  // Most widely playable first: H.264 with AAC, which Chrome can record on
  // Windows and macOS; H.264 with Opus, which it can on Linux; then WebM.
  const CLIP_TYPES = [
    'video/mp4;codecs="avc1.640028,mp4a.40.2"',
    'video/mp4;codecs="avc1.42E01E,mp4a.40.2"',
    'video/mp4;codecs="avc1.640028,opus"',
    'video/mp4;codecs="avc1.42E01E,opus"',
    'video/webm;codecs="vp9,opus"',
    'video/webm;codecs="vp8,opus"',
    "video/webm",
    "video/mp4",
  ];
  const clip = { start: null, end: null, phase: "edit", job: null, file: null, url: null, message: "" };

  function openClip() {
    if (clip.phase !== "done" && !clip.job) {
      clip.phase = "edit";
      clip.message = "";
      if (clip.start === null) {
        // Start with the fifteen seconds that have just played.
        const now = titleTime();
        clip.start = Math.max(0, now - 15);
        clip.end = Math.max(now, clip.start + 15);
      }
    }
    drawClip();
  }

  function leaveClip() {
    if (clip.job) clip.job.cancelled = true;
  }

  function dropClip() {
    if (clip.url) URL.revokeObjectURL(clip.url);
    clip.file = clip.url = null;
    clip.start = clip.end = null;
    clip.phase = "edit";
  }

  function nudge(which, by, toNow) {
    const length = seekBarNumber("aria-valuemax") || Infinity;
    let value = toNow ? titleTime() : clip[which] + by;
    value = Math.max(0, Math.min(length, value));
    clip[which] = value;
    // Keep the other end at least a second away and at most a clip apart.
    if (which === "start") clip.end = Math.min(Math.max(clip.end, value + 1), value + MAX_CLIP_SECONDS);
    else clip.start = Math.max(Math.min(clip.start, value - 1), value - MAX_CLIP_SECONDS, 0);
    drawClip();
  }

  const tenths = (time) => `${dialogue.clock(time)}.${Math.floor((time % 1) * 10)}`;

  function drawClip() {
    const panel = panelFrame("Clip");
    const body = el("div", "body");
    if (clip.phase === "edit") {
      for (const [which, label] of [["start", "Start"], ["end", "End"]]) {
        const field = el("div", "field");
        field.append(
          el("span", "what", label),
          el("span", "when", tenths(clip[which])),
          button("chip", "−1 s", () => nudge(which, -1)),
          button("chip", "+1 s", () => nudge(which, 1)),
          button("chip", "Now", () => nudge(which, 0, true)),
        );
        body.append(field);
      }
      const length = clip.end - clip.start;
      const record = button("go", `Record ${Math.round(length)} s clip`, recordClip);
      body.append(
        el("div", "muted", `The player plays this stretch again while it is recorded, then goes back to where you were. Up to ${MAX_CLIP_SECONDS} seconds.`),
        record,
      );
      if (clip.message) body.append(el("div", "muted", clip.message));
    } else if (clip.phase === "recording") {
      const meter = el("div", "meter red");
      meter.append(el("i"));
      body.append(el("div", null, "Recording…"), meter, el("div", "muted", "Leave the player alone until it finishes."), button("go plain", "Cancel", () => (clip.job.cancelled = true)));
    } else {
      const preview = el("video", "preview");
      preview.src = clip.url;
      preview.controls = true;
      preview.playsInline = true;
      const megabytes = (clip.file.size / 1048576).toFixed(1);
      const row = el("div", "row");
      const save = el("a", "go", "Download");
      save.href = clip.url;
      save.download = clip.file.name;
      row.append(save);
      if (navigator.canShare && navigator.canShare({ files: [clip.file] })) {
        row.append(button("go plain", "Share…", () => navigator.share({ files: [clip.file], title: clip.file.name }).catch(() => {})));
      }
      row.append(
        button("go plain", "New clip", () => {
          dropClip();
          openClip();
        }),
      );
      body.append(preview, el("div", "muted", `${clip.file.name} · ${megabytes} MB${clip.message ? ` · ${clip.message}` : ""}`), row);
    }
    panel.append(body);
    slot.replaceChildren(panel);
  }

  function clipName(start, end, type) {
    const title = (document.title || "Clip").replace(/\s*[-–—|·•]\s*Silo\s*$/i, "").replace(/[\\/:*?"<>|]+/g, " ").trim() || "Clip";
    const stamp = (time) => dialogue.clock(time).replace(/:/g, ".");
    return `${title} ${stamp(start)}-${stamp(end)}.${type.startsWith("video/mp4") ? "mp4" : "webm"}`;
  }

  async function recordClip() {
    if (clip.job) return;
    const job = (clip.job = { cancelled: false });
    const target = video;
    const { start, end } = clip;
    const type = window.MediaRecorder ? CLIP_TYPES.find((candidate) => MediaRecorder.isTypeSupported(candidate)) : null;
    const capture = pictureStream(target);
    let graph;
    try {
      if (!type || !capture || !capture.getVideoTracks().length) throw new Error("This browser cannot record from the player.");
      graph = await graphFor(target);
    } catch (error) {
      if (capture) for (const track of capture.getTracks()) track.stop();
      clip.job = null;
      clip.message = error.message;
      return drawClip();
    }
    const wasPaused = target.paused;
    const back = titleTime();
    clip.phase = "recording";
    clip.message = "";
    drawClip();
    let sound = null;
    let deadline = null;
    let recorded = null;
    let cutShort = "";
    try {
      sound = tapSound(graph);
      target.pause();
      await seekTo(start);
      if (job.cancelled || target !== video) throw new Error("cancelled");
      const stream = new MediaStream([...capture.getVideoTracks(), ...sound.stream.getAudioTracks()]);
      const height = capture.getVideoTracks()[0].getSettings().height || target.videoHeight || 720;
      const recorder = new MediaRecorder(stream, {
        mimeType: type,
        videoBitsPerSecond: height <= 480 ? 2500000 : height <= 720 ? 5000000 : height <= 1080 ? 8000000 : 12000000,
        audioBitsPerSecond: 128000,
      });
      const chunks = [];
      recorder.addEventListener("dataavailable", (event) => event.data.size && chunks.push(event.data));
      const stopped = new Promise((resolve) => recorder.addEventListener("stop", resolve));
      // The recording runs in real time, so a stream that stalls or plays
      // slowly must not stretch it: it ends not far past the stretch's own
      // length, and never past the longest clip, whatever playback does.
      const patience = Math.min((end - start) * 1.5 + 5, MAX_CLIP_SECONDS) * 1000;
      recorder.start(500);
      deadline = setTimeout(() => recorder.state !== "inactive" && recorder.stop(), patience);
      await Promise.race([target.play(), stopped]);
      for (;;) {
        await sleep(40);
        if (job.cancelled || target !== video) break;
        const at = titleTime();
        const meter = slot.querySelector(".meter i");
        if (meter) meter.style.width = `${Math.max(0, Math.min(1, (at - start) / (end - start))) * 100}%`;
        if (at >= end || target.ended) break;
        if (target.paused && !target.seeking) {
          cutShort = "stopped early because playback was paused";
          break;
        }
        if (recorder.state === "inactive") {
          if (at < end - 0.5) cutShort = "stopped early because playback fell behind";
          break;
        }
      }
      const reached = titleTime();
      if (recorder.state !== "inactive") recorder.stop();
      await stopped;
      if (!job.cancelled && target === video && chunks.length && reached - start >= 1) {
        const stop = Math.min(end, reached);
        recorded = new File(chunks, clipName(start, stop, type), { type: type.split(";")[0] });
      }
    } catch (error) {
      if (error.message !== "cancelled") {
        log("clip failed", error);
        clip.message = "The clip could not be recorded.";
      }
    } finally {
      clearTimeout(deadline);
      if (sound) sound.close();
      for (const track of capture.getTracks()) track.stop();
      try {
        if (target === video) {
          target.pause();
          await seekTo(back);
          if (!wasPaused && target === video) target.play().catch(() => {});
        }
      } finally {
        clip.job = null;
      }
    }
    if (recorded) {
      if (clip.url) URL.revokeObjectURL(clip.url);
      clip.file = recorded;
      clip.url = URL.createObjectURL(recorded);
      clip.phase = "done";
      clip.message = cutShort;
    } else {
      clip.phase = "edit";
      if (!clip.message && !job.cancelled) clip.message = cutShort ? `Nothing was kept: it ${cutShort}.` : "Nothing was recorded.";
    }
    if (ui.panel === "clip") drawClip();
  }

  // --- music -----------------------------------------------------------------

  const AUDIO_TYPES = ['audio/webm;codecs="opus"', "audio/webm", 'audio/ogg;codecs="opus"', "audio/mp4"];
  const music = { run: null };

  function drawMusic(...content) {
    const panel = panelFrame("Music");
    const body = el("div", "body");
    body.append(...content);
    panel.append(body);
    slot.replaceChildren(panel);
  }

  const again = () => button("go plain", "Listen again", openMusic);

  async function openMusic() {
    const target = video;
    const run = (music.run = {});
    const live = () => music.run === run && ui.panel === "music" && target === video;
    drawMusic(el("div", "muted", "Checking…"));
    try {
      const status = await lens.request(PLUGIN + "music", { headers: { accept: "application/json" } });
      if (!status.ok) throw new Error(`HTTP ${status.status}`);
      const { enabled } = await status.json();
      if (!live()) return;
      if (!enabled) {
        return drawMusic(el("div", null, "Naming songs is turned off."), el("div", "muted", "An administrator can turn it on in the Cast Lens plugin's settings. It sends about ten seconds of the sound to audd.io."));
      }
      if (target.paused) return drawMusic(el("div", null, "Play the part with the music, then press the button again."), again());
      if (target.muted || target.volume === 0) return drawMusic(el("div", null, "Unmute the player first: it hears what you hear."), again());
      const type = window.MediaRecorder ? AUDIO_TYPES.find((candidate) => MediaRecorder.isTypeSupported(candidate)) : null;
      if (!type) throw new Error("This browser cannot record from the player.");
      const graph = await graphFor(target);
      if (!live()) return;

      const ears = el("div", "ears");
      ears.append(el("div", "pulse"), el("div", null, "Listening…"));
      const meter = el("div", "meter");
      meter.append(el("i"));
      drawMusic(ears, meter);
      const sound = tapSound(graph);
      const recorder = new MediaRecorder(sound.stream, { mimeType: type, audioBitsPerSecond: 96000 });
      const chunks = [];
      recorder.addEventListener("dataavailable", (event) => event.data.size && chunks.push(event.data));
      const stopped = new Promise((resolve) => recorder.addEventListener("stop", resolve));
      recorder.start();
      const began = performance.now();
      let heard = true;
      while (performance.now() - began < LISTEN_MS) {
        await sleep(100);
        meter.firstChild.style.width = `${Math.min(1, (performance.now() - began) / LISTEN_MS) * 100}%`;
        if (!live() || target.paused) {
          heard = false;
          break;
        }
      }
      recorder.stop();
      await stopped;
      sound.close();
      if (!live()) return;
      if (!heard) return drawMusic(el("div", null, "Playback stopped before it had heard enough."), again());

      drawMusic(el("div", "muted", "Looking it up…"));
      const sample = new Blob(chunks, { type: type.split(";")[0] });
      const response = await lens.request(PLUGIN + "identify", { method: "POST", headers: { "content-type": sample.type, accept: "application/json" }, body: sample });
      const answer = await response.json();
      if (!live()) return;
      if (answer.status === "match" && answer.song) {
        const song = answer.song;
        const year = (song.release_date || "").slice(0, 4);
        const content = [el("div", "song", song.title), el("div", "by", song.artist)];
        if (song.album || year) content.push(el("div", "muted", [song.album, year].filter(Boolean).join(" · ")));
        const row = el("div", "row");
        if (/^https:\/\//.test(song.link || "")) row.append(button("go", "Open", () => window.open(song.link, "_blank", "noopener")));
        row.append(again());
        content.push(row);
        return drawMusic(...content);
      }
      if (answer.status === "none") return drawMusic(el("div", null, "No song was recognised."), el("div", "muted", "It works best while the music is clear of dialogue."), again());
      if (answer.status === "off") return drawMusic(el("div", null, "Naming songs is turned off."));
      throw new Error(answer.message || `HTTP ${response.status}`);
    } catch (error) {
      log("music failed", error);
      if (live()) drawMusic(el("div", null, "That did not work."), el("div", "muted", error.message), again());
    }
  }

  // --- following the player ----------------------------------------------------

  function attach(found) {
    if (video) {
      video.removeEventListener("timeupdate", noteOffset);
      video.removeEventListener("seeked", noteOffset);
      video.removeEventListener("emptied", forgetOffset);
      video.removeEventListener("playing", restoreBoost);
    }
    if (ui.panel) closePanel();
    if (host) host.remove();
    host = bar = slot = toast = null;
    if (clip.job) clip.job.cancelled = true;
    video = found;
    forgetOffset();
    if (!video) return;
    video.addEventListener("timeupdate", noteOffset);
    video.addEventListener("seeked", noteOffset);
    video.addEventListener("emptied", forgetOffset);
    video.addEventListener("playing", restoreBoost);
    mount();
    restoreBoost();
  }

  let watching = null;
  setInterval(() => {
    const found = findVideo();
    if (found !== video) attach(found);
    if (!video) return;
    // Another title in the same player: its clip and its subtitles are new.
    const title = lens.watchId();
    if (title !== watching) {
      watching = title;
      if (ui.panel) closePanel();
      dropClip();
      lines.query = "";
    }
    if (host.parentElement !== video.parentElement) video.parentElement.append(host);
    // The software decoder's sound appears a moment after its title starts.
    if (lens.softwarePicture(video)) restoreBoost();
    // Show the buttons when the player shows its own controls.
    const controls = document.querySelector(".player-controls");
    const visible = !controls || !controls.classList.contains("opacity-0") || video.paused;
    bar.classList.toggle("shown", visible || ui.hovering || ui.panel !== null);
  }, 250);

  for (const type of ["pointerdown", "keydown"]) document.addEventListener(type, () => setTimeout(restoreBoost, 0), true);
  // Moving the mouse brings the player's controls back at once; the buttons
  // come with them rather than a moment later, when a click might already
  // be on its way to where one will be.
  document.addEventListener("mousemove", () => bar && bar.classList.add("shown"), true);
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Escape" || !ui.panel) return;
      event.stopPropagation();
      event.preventDefault();
      closePanel();
    },
    true,
  );
})();
