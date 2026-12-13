// Cast Lens overlay. Runs inside the Silo web app's own page.
//
// When the player is paused it grabs the picture, has the worker find and
// identify the faces against the title's cast, then outlines each recognised
// face and lists the actors beside the picture. Selecting one opens a panel
// with their biography and their other titles in the library.
(() => {
  "use strict";
  if (window.__castLens) return;
  // Filled in at the end of this file with what extras.js shares with it.
  window.__castLens = {};

  const BASE = new URL(".", document.currentScript.src).href;
  // "?v=<plugin version>", passed on so the worker's files match this script.
  const VERSION = new URL(document.currentScript.src).search;
  const PAUSE_SETTLE_MS = 350;
  const MAX_CAST = 60;
  const CONTROLS_PX = 110; // height of the player's seek bar and buttons along the bottom
  const TAG_PX = 40; // room a name takes beside its face
  const log = (...args) => console.debug("[cast-lens]", ...args);
  // The administrator can switch the naming of actors off and keep the rest.
  const NAMING = (window.__castLensFeatures || {}).actors !== false;

  // --- talking to the Silo API ---------------------------------------------
  // The app keeps its access token in memory, so the overlay learns the
  // request headers by watching the app's own API calls go by.

  const auth = {};
  let authSeen;
  const authReady = new Promise((resolve) => (authSeen = resolve));
  const WANTED = ["authorization", "x-profile-id", "x-profile-token", "accept-language", "x-silo-device-id"];

  function readHeaders(headers) {
    const found = {};
    if (!headers) return found;
    const entries =
      headers instanceof Headers ? headers.entries() : Array.isArray(headers) ? headers : Object.entries(headers);
    for (const [name, value] of entries) {
      const lower = String(name).toLowerCase();
      if (WANTED.includes(lower)) found[lower] = String(value);
    }
    return found;
  }

  // The player asks the server how to play a title and gets back a plan: the
  // session, the file, where its subtitles are. The latest one is kept here.
  const playback = { sessionId: null, plan: null };
  const PLAN_PATH = /^\/api\/v2\/playback\/(start|[^/]+\/replan)$/;

  function notePlan(decision) {
    const plan = decision && decision.playback_plan;
    if (!plan) return;
    playback.plan = plan;
    playback.sessionId = decision.session_id || plan.session_id || playback.sessionId;
  }

  // Learns the credentials from one of the app's requests. True when the
  // request is one whose answer is a plan.
  function noteCall(input, init) {
    try {
      const url = new URL(input instanceof Request ? input.url : String(input), location.href);
      if (url.origin === location.origin && url.pathname.startsWith("/api/v2/")) {
        const found = {
          ...(input instanceof Request ? readHeaders(input.headers) : {}),
          ...readHeaders(init && init.headers),
        };
        if (found.authorization) {
          for (const name of WANTED) delete auth[name];
          Object.assign(auth, found);
          authSeen();
        }
      }
      return PLAN_PATH.test(url.pathname);
    } catch {
      return false; // never let the observer break the app's request
    }
  }

  const nativeFetch = window.fetch;
  window.fetch = function (input, init) {
    const plans = noteCall(input, init);
    const answer = nativeFetch.apply(this, arguments);
    if (plans) {
      answer
        .then((response) => response.clone().json())
        .then(notePlan)
        .catch(() => {});
    }
    return answer;
  };

  // A page loaded straight onto a title makes its first requests, the one
  // for its plan among them, before this script is in. The launcher page
  // keeps the last of those requests and the plans until it is.
  const early = window.__castLensEarly;
  window.__castLensEarly = null;
  if (early) {
    for (const [input, init] of early.calls) noteCall(input, init);
    for (const plan of early.plans) plan.then(notePlan);
  }

  // A request to the server as the signed-in user. It resolves to the
  // response whatever its status, after one more try if the token had expired.
  async function request(path, init = {}) {
    await authReady;
    for (let attempt = 0; ; attempt++) {
      const sent = auth.authorization;
      const response = await nativeFetch(path, { ...init, headers: { ...auth, ...init.headers } });
      if (response.status !== 401 || attempt > 0) return response;
      // The token expired; the app refreshes it on its next call.
      for (let waited = 0; waited < 8000 && auth.authorization === sent; waited += 250) {
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
  }

  async function api(path) {
    const response = await request(path, { headers: { accept: "application/json" } });
    if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
    return response.json();
  }

  // --- worker ---------------------------------------------------------------

  let worker = null;
  function getWorker() {
    if (!worker) {
      const created = new Worker(BASE + "worker.mjs" + VERSION, { type: "module" });
      created.onmessage = (event) => onWorkerMessage(event.data);
      created.onerror = (event) => {
        // Its script failed to load, or it died. Drop it so the next pause
        // starts a fresh one, which has to be told the cast again.
        log("worker failed", event.message);
        created.terminate();
        if (worker !== created) return;
        worker = null;
        state.galleryNeeded = true;
        if (state.job) cancel();
      };
      worker = created;
    }
    return worker;
  }

  // --- what is playing ------------------------------------------------------

  const state = {
    itemId: null,
    seriesId: null, // the series, when the item is an episode
    cast: new Map(), // person_id -> credit
    castReady: Promise.resolve(), // settles when loading the cast is over
    galleryNeeded: false, // the worker must be sent the cast before a frame
    job: 0, // the frame request whose answer is wanted; 0 = none
    video: null,
    result: null,
    selected: null, // person_id shown in the detail view
    dismissed: false,
    held: false, // another panel has the player; do not name anyone
  };
  let jobCounter = 0;
  let settleTimer = 0;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function currentWatchId() {
    const match = location.pathname.match(/^\/watch\/([^/]+)/);
    return match ? decodeURIComponent(match[1]) : null;
  }

  function sendGallery() {
    state.galleryNeeded = false;
    getWorker().postMessage({
      type: "gallery",
      key: state.itemId,
      people: [...state.cast.values()].map((credit) => ({ id: credit.person_id, photoUrl: credit.photo_url })),
    });
  }

  // Fetches the title's cast and hands it to the worker. It returns when that
  // is done or has failed three times, never throwing, so a pause that was
  // waiting for the cast can go ahead either way.
  async function loadCast(itemId) {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await sleep(2000 * attempt);
      if (state.itemId !== itemId) return;
      try {
        const item = await api(`/api/v2/catalog/items/${encodeURIComponent(itemId)}`);
        let credits = item.cast || [];
        const seriesId = item.series_id && item.series_id !== itemId ? item.series_id : null;
        if (seriesId) {
          // An episode lists its guests; the regulars are on the series.
          try {
            const series = await api(`/api/v2/catalog/items/${encodeURIComponent(seriesId)}`);
            credits = credits.concat(series.cast || []);
          } catch (error) {
            log("series cast unavailable", error);
          }
        }
        if (state.itemId !== itemId) return;
        const cast = new Map();
        for (const credit of credits) {
          if (credit.person_id && credit.photo_url && !cast.has(credit.person_id)) cast.set(credit.person_id, credit);
          if (cast.size >= MAX_CAST) break;
        }
        state.cast = cast;
        state.seriesId = seriesId;
        sendGallery();
        log(`cast loaded: ${cast.size} people with photos`);
        return;
      } catch (error) {
        log("cast unavailable", error);
      }
    }
  }

  // With naming off no title is ever taken up, so a pause finds nothing to do.
  setInterval(() => {
    const itemId = NAMING ? currentWatchId() : null;
    if (itemId === state.itemId) return;
    state.itemId = itemId;
    state.seriesId = null;
    state.cast = new Map();
    state.galleryNeeded = false;
    cancel();
    if (itemId) {
      getWorker().postMessage({ type: "warm" });
      state.castReady = loadCast(itemId);
    }
  }, 500);

  // --- pause handling -------------------------------------------------------
  // Media events do not bubble, but a capturing listener on the document
  // still sees them, whichever <video> the player mounts.

  function cancel() {
    clearTimeout(settleTimer);
    state.job = 0;
    state.result = null;
    state.selected = null;
    state.dismissed = false;
    render();
  }

  function schedule(video) {
    clearTimeout(settleTimer);
    settleTimer = setTimeout(() => analyze(video), PAUSE_SETTLE_MS);
  }

  // What to copy the picture from. Silo normally plays through the <video>.
  // For formats the browser cannot play it decodes in software and paints on
  // canvases in a box placed just before the video, which then has no picture
  // of its own (though it still reports a size). That box is hidden unless
  // the software decoder is in use.
  function softwarePicture(video) {
    const box = video.previousElementSibling;
    if (!box || box.getAttribute("aria-hidden") !== "true" || getComputedStyle(box).display === "none") return null;
    // Of its canvases, the one being shown holds the picture.
    return [...box.querySelectorAll("canvas")].find((canvas) => canvas.width > 0 && canvas.style.display !== "none") || box;
  }

  function pictureSource(video) {
    const software = softwarePicture(video);
    if (software) return software instanceof HTMLCanvasElement ? software : null;
    return video.videoWidth > 0 && video.readyState >= 2 ? video : null;
  }

  async function analyze(video) {
    if (state.held || !state.itemId || !video.isConnected || !video.paused || video.seeking || video.ended) return;
    const source = pictureSource(video);
    if (!source) return;
    const job = ++jobCounter;
    state.job = job;
    state.video = video;
    state.result = null;
    state.selected = null;
    state.dismissed = false;
    render();
    try {
      const bitmap = await createImageBitmap(source);
      // A pause in a title's first moments can get here before its cast has.
      await state.castReady;
      if (state.job !== job) return bitmap.close();
      if (state.galleryNeeded) sendGallery();
      getWorker().postMessage({ type: "frame", key: state.itemId, job, bitmap }, [bitmap]);
    } catch (error) {
      // A picture served from another origin without CORS cannot be read.
      log("frame capture failed", error);
      if (state.job === job) cancel();
    }
  }

  function onWorkerMessage(message) {
    if (message.type === "result") {
      if (message.job !== state.job) return;
      log(`frame analysed in ${message.ms} ms: ${message.faces.length} faces`);
      state.result = message;
      render("result");
    } else if (message.type === "gallery") {
      log(`portraits ready: ${message.known} of ${message.total}, ${message.failed} failed`);
      // Some photos could not be fetched or the models did not load: have
      // the cast sent again before the next frame. What worked is cached.
      if (message.failed && message.key === state.itemId) state.galleryNeeded = true;
    } else if (message.type === "error") {
      log("worker error", message.message);
      if (message.job && message.job === state.job) cancel();
    }
  }

  const isPlayerVideo = (target) => target instanceof HTMLVideoElement && currentWatchId() !== null;
  document.addEventListener("pause", (event) => isPlayerVideo(event.target) && schedule(event.target), true);
  document.addEventListener("seeked", (event) => isPlayerVideo(event.target) && event.target.paused && schedule(event.target), true);
  for (const type of ["play", "playing", "seeking", "emptied"]) {
    document.addEventListener(type, (event) => event.target instanceof HTMLVideoElement && event.target === (state.video || event.target) && cancel(), true);
  }
  document.addEventListener(
    "keydown",
    (event) => {
      // Escape closes the detail panel, if one is open, instead of reaching the player.
      if (event.key === "Escape" && state.selected && host) {
        event.stopPropagation();
        event.preventDefault();
        select(null);
      }
    },
    true,
  );

  // --- person details -------------------------------------------------------

  // person_id -> Promise while loading, {person, titles, pending} once
  // loaded, {failed: true} when loading failed
  const people = new Map();
  const personPath = (personId) => `/api/v2/catalog/people/${encodeURIComponent(personId)}`;

  // The first time anyone looks at a person, Silo answers with the little it
  // has and fetches the biography in the background. Ask again a few times.
  async function awaitBiography(personId, value) {
    for (let attempt = 0; attempt < 3 && !value.person.bio; attempt++) {
      await sleep(2000);
      if (people.get(personId) !== value) return;
      try {
        value.person = await api(personPath(personId));
      } catch {
        break;
      }
    }
    value.pending = false;
    if (state.selected === personId) render();
  }

  function loadPerson(personId) {
    const known = people.get(personId);
    if (known && !known.failed) return;
    const promise = Promise.all([
      api(personPath(personId)),
      api(`/api/v2/catalog?source=person&person_id=${encodeURIComponent(personId)}&limit=18&poster_width=240&skip_total=true`).catch(() => ({ items: [] })),
    ]).then(
      ([person, titles]) => {
        const value = { person, titles: titles.items || [], pending: !person.bio };
        people.set(personId, value);
        if (value.pending) awaitBiography(personId, value);
      },
      (error) => {
        log("person unavailable", error);
        people.set(personId, { failed: true });
      },
    ).then(() => {
      if (state.selected === personId) render();
    });
    people.set(personId, promise);
  }

  // --- drawing --------------------------------------------------------------

  const STYLE = `
    :host { all: initial; position: absolute; inset: 0; z-index: 60; pointer-events: none;
      font-family: inherit; color: #fff; font-size: 14px; line-height: 1.35; -webkit-font-smoothing: antialiased; }
    * { box-sizing: border-box; }
    button { font: inherit; color: inherit; background: none; border: 0; padding: 0; margin: 0; cursor: pointer; text-align: left; }
    .stage { position: absolute; }
    .face { position: absolute; pointer-events: auto; border-radius: 12px;
      border: 1.5px solid rgba(255,255,255,.85); box-shadow: 0 0 0 1px rgba(0,0,0,.35), inset 0 0 0 1px rgba(0,0,0,.2);
      transition: border-color .15s, box-shadow .15s; animation: pop .22s ease-out both; }
    .face.hot, .face:hover { border-color: #fff; box-shadow: 0 0 0 1px rgba(0,0,0,.4), 0 0 0 4px rgba(255,255,255,.22); }
    /* A face down among the player's controls leaves their clicks alone. */
    .face.under { pointer-events: none; }
    .face.above .tag { top: auto; bottom: calc(100% + 8px); }
    /* A redraw of what is already showing does not replay the entrance. */
    .still .face, .still-faces .face, .still .panel { animation: none; }
    .tag { position: absolute; left: 50%; top: calc(100% + 8px); transform: translateX(-50%); white-space: nowrap;
      padding: 4px 10px; border-radius: 999px; background: rgba(12,12,14,.78); backdrop-filter: blur(12px);
      border: 1px solid rgba(255,255,255,.14); font-size: 12.5px; font-weight: 600; letter-spacing: .01em; }
    /* The dock keeps the panel clear of the player's top buttons and its
       seek bar and transport controls along the bottom. */
    .dock { position: absolute; top: 84px; bottom: max(150px, 19%); right: 24px; width: min(300px, 44%);
      display: flex; align-items: center; --from: 12px; }
    .dock.left { right: auto; left: 24px; --from: -12px; }
    .dock.wide { width: min(360px, 60%); }
    .panel { width: 100%; max-height: 100%; display: flex; flex-direction: column; pointer-events: auto;
      background: rgba(14,14,16,.74); backdrop-filter: blur(22px) saturate(1.2); border: 1px solid rgba(255,255,255,.12);
      border-radius: 16px; box-shadow: 0 18px 50px rgba(0,0,0,.45); overflow: hidden; animation: slide .24s ease-out both; }
    .head { display: flex; align-items: center; gap: 8px; padding: 12px 12px 8px 16px; }
    .head h2 { flex: 1; margin: 0; font-size: 11px; font-weight: 600; letter-spacing: .09em; text-transform: uppercase; color: rgba(255,255,255,.62); }
    .icon { width: 28px; height: 28px; border-radius: 50%; display: grid; place-items: center; color: rgba(255,255,255,.7); }
    .icon:hover { background: rgba(255,255,255,.12); color: #fff; }
    .icon svg { width: 14px; height: 14px; }
    .list { overflow-y: auto; padding: 0 8px 8px; }
    .row { display: flex; align-items: center; gap: 12px; width: 100%; padding: 8px; border-radius: 12px; }
    .row:hover, .row.hot { background: rgba(255,255,255,.1); }
    .photo { flex: none; width: 46px; height: 46px; border-radius: 50%; object-fit: cover; object-position: 50% 20%; background: rgba(255,255,255,.08); }
    .who { min-width: 0; flex: 1; }
    .name { font-weight: 600; font-size: 14.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .role { color: rgba(255,255,255,.62); font-size: 12.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .chev { flex: none; color: rgba(255,255,255,.4); }
    .chev svg { width: 14px; height: 14px; display: block; }
    .detail { overflow-y: auto; padding: 0 16px 16px; }
    .hero { display: flex; gap: 14px; align-items: center; margin-bottom: 14px; }
    .hero .photo { width: 84px; height: 84px; border-radius: 14px; }
    .hero .name { font-size: 18px; white-space: normal; }
    .hero .role { white-space: normal; }
    .facts { color: rgba(255,255,255,.62); font-size: 12.5px; margin-top: 4px; }
    .bio { color: rgba(255,255,255,.86); font-size: 13.5px; margin: 0 0 6px; white-space: pre-line; }
    .bio.clamp { display: -webkit-box; -webkit-line-clamp: 7; -webkit-box-orient: vertical; overflow: hidden; }
    .more { color: rgba(255,255,255,.7); font-size: 12.5px; font-weight: 600; text-decoration: underline; text-underline-offset: 3px; }
    .more:hover { color: #fff; }
    h3 { margin: 16px 0 8px; font-size: 11px; font-weight: 600; letter-spacing: .09em; text-transform: uppercase; color: rgba(255,255,255,.62); }
    .titles { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; }
    .title { display: block; }
    .title img, .title .blank { width: 100%; aspect-ratio: 2 / 3; border-radius: 8px; object-fit: cover; background: rgba(255,255,255,.08); display: block; }
    .title span { display: block; margin-top: 4px; font-size: 11px; color: rgba(255,255,255,.7); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .title:hover img { outline: 2px solid rgba(255,255,255,.8); outline-offset: 1px; }
    .open { display: inline-flex; align-items: center; gap: 6px; margin-top: 16px; padding: 8px 14px; border-radius: 999px;
      background: rgba(255,255,255,.14); font-weight: 600; font-size: 13px; }
    .open:hover { background: rgba(255,255,255,.24); }
    .muted { color: rgba(255,255,255,.55); font-size: 13px; padding: 4px 0 8px; }
    .retry { margin-top: 0; }
    .busy { position: absolute; right: 24px; top: 76px; display: flex; align-items: center; gap: 8px; padding: 7px 12px;
      border-radius: 999px; background: rgba(14,14,16,.7); backdrop-filter: blur(14px); border: 1px solid rgba(255,255,255,.12);
      font-size: 12.5px; color: rgba(255,255,255,.8); animation: fade .2s .6s both; }
    .spin { width: 12px; height: 12px; border-radius: 50%; border: 2px solid rgba(255,255,255,.25); border-top-color: #fff; animation: spin .8s linear infinite; }
    @keyframes pop { from { opacity: 0; transform: scale(1.06); } }
    @keyframes slide { from { opacity: 0; transform: translateX(var(--from)); } }
    @keyframes fade { from { opacity: 0; } }
    @keyframes spin { to { transform: rotate(360deg); } }
    @media (prefers-reduced-motion: reduce) { .face, .panel, .busy { animation: none; } }
  `;

  const ICON = {
    close: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M3.5 3.5l9 9M12.5 3.5l-9 9"/></svg>',
    back: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M10 3L5 8l5 5"/></svg>',
    chevron: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3l5 5-5 5"/></svg>',
  };

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function iconButton(name, label, onClick) {
    const button = el("button", "icon");
    button.type = "button";
    button.innerHTML = ICON[name];
    button.title = label;
    button.setAttribute("aria-label", label);
    button.addEventListener("click", onClick);
    return button;
  }

  let host = null;
  let root = null;
  let resizeObserver = null;
  let drawnCompact = false;

  // In a small player there is no room for the list beside the picture; the
  // names on the faces do the same job, and a panel opens only for details.
  const isCompact = () => Boolean(host) && host.clientWidth < 900;

  function mount(video) {
    const parent = video.parentElement;
    if (host && host.parentElement === parent) return;
    unmount();
    host = el("div");
    host.setAttribute("data-cast-lens", "");
    const shadow = host.attachShadow({ mode: "open" });
    shadow.append(el("style", null, STYLE));
    root = el("div");
    shadow.append(root);
    // Clicks inside the overlay must not reach the player, which would
    // treat them as play/pause. Keys are left alone so its shortcuts work.
    for (const type of ["click", "dblclick", "mousedown", "mouseup", "pointerdown", "pointerup", "touchstart", "touchend", "wheel", "contextmenu"]) {
      host.addEventListener(type, (event) => event.stopPropagation());
    }
    // Keep keyboard focus on the player so Space still resumes playback.
    host.addEventListener("mousedown", (event) => event.preventDefault());
    parent.append(host);
    resizeObserver = new ResizeObserver(() => {
      if (isCompact() !== drawnCompact) render();
      else placeStage();
    });
    resizeObserver.observe(parent);
  }

  function unmount() {
    if (resizeObserver) resizeObserver.disconnect();
    resizeObserver = null;
    if (host) host.remove();
    host = root = null;
  }

  // Where the picture actually is inside the player, allowing for the bars
  // of object-fit: contain and the cropping of object-fit: cover.
  function pictureRect() {
    const video = state.video;
    const outer = host.getBoundingClientRect();
    const software = softwarePicture(video);
    if (software) {
      // The software decoder's canvas is stretched over the whole player
      // with any bars painted into it, so the captured frame maps onto it.
      const box = software.getBoundingClientRect();
      if (!box.width || !box.height) return null;
      return { left: box.left - outer.left, top: box.top - outer.top, width: box.width, height: box.height };
    }
    const box = video.getBoundingClientRect();
    const w = video.videoWidth;
    const h = video.videoHeight;
    if (!w || !h || !box.width || !box.height) return null;
    const cover = getComputedStyle(video).objectFit === "cover";
    const scale = cover ? Math.max(box.width / w, box.height / h) : Math.min(box.width / w, box.height / h);
    const width = w * scale;
    const height = h * scale;
    return {
      left: box.left - outer.left + (box.width - width) / 2,
      top: box.top - outer.top + (box.height - height) / 2,
      width,
      height,
    };
  }

  function placeStage() {
    if (!root) return;
    const stage = root.querySelector(".stage");
    if (!stage) return;
    const rect = pictureRect();
    if (!rect) return;
    Object.assign(stage.style, {
      left: `${rect.left}px`,
      top: `${rect.top}px`,
      width: `${rect.width}px`,
      height: `${rect.height}px`,
    });
    const bounds = host.getBoundingClientRect();
    // The overlay sits over the player's seek bar and buttons. A face that
    // low is still named, above itself, but is not there to be clicked.
    const floor = bounds.bottom - CONTROLS_PX;
    for (const marker of stage.querySelectorAll(".face")) {
      const box = marker.getBoundingClientRect();
      marker.classList.toggle("under", (box.top + box.bottom) / 2 > floor);
      marker.classList.toggle("above", box.bottom + TAG_PX > floor && box.top - TAG_PX > bounds.top);
    }
    // Keep the name of a face near the edge of the picture inside the player.
    for (const tag of stage.querySelectorAll(".tag")) {
      tag.style.transform = "";
      const box = tag.getBoundingClientRect();
      const shift = Math.max(bounds.left + 8 - box.left, 0) + Math.min(bounds.right - 8 - box.right, 0);
      if (shift) tag.style.transform = `translateX(calc(-50% + ${shift}px))`;
    }
  }

  function highlight(personId, on) {
    if (!root) return;
    for (const node of root.querySelectorAll("[data-person]")) {
      if (node.dataset.person === personId) node.classList.toggle("hot", on);
    }
  }

  let bioOpen = false; // "Read more" was pressed for the person shown

  function select(personId) {
    state.selected = personId;
    bioOpen = false;
    if (personId) loadPerson(personId);
    render("panel");
  }

  function years(from, to) {
    const a = new Date(from);
    const b = to ? new Date(to) : new Date();
    if (Number.isNaN(a.getTime()) || Number.isNaN(b.getTime())) return null;
    let age = b.getUTCFullYear() - a.getUTCFullYear();
    if (b.getUTCMonth() < a.getUTCMonth() || (b.getUTCMonth() === a.getUTCMonth() && b.getUTCDate() < a.getUTCDate())) age--;
    return age;
  }

  function formatDate(value) {
    const date = new Date(value + "T00:00:00Z");
    if (Number.isNaN(date.getTime())) return value;
    return date.toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });
  }

  function openInNewTab(path) {
    window.open(new URL(path, location.origin).href, "_blank", "noopener");
  }

  function listView(found) {
    const panel = el("div", "panel");
    const head = el("div", "head");
    head.append(el("h2", null, "On screen"));
    head.append(
      iconButton("close", "Hide", () => {
        state.dismissed = true;
        render();
      }),
    );
    const list = el("div", "list");
    for (const { credit } of found) {
      const row = el("button", "row");
      row.type = "button";
      row.dataset.person = credit.person_id;
      const photo = el("img", "photo");
      photo.src = credit.photo_url;
      photo.alt = "";
      const who = el("div", "who");
      who.append(el("div", "name", credit.name));
      if (credit.character) who.append(el("div", "role", credit.character));
      const chevron = el("span", "chev");
      chevron.innerHTML = ICON.chevron;
      row.append(photo, who, chevron);
      row.addEventListener("click", () => select(credit.person_id));
      row.addEventListener("mouseenter", () => highlight(credit.person_id, true));
      row.addEventListener("mouseleave", () => highlight(credit.person_id, false));
      list.append(row);
    }
    panel.append(head, list);
    return panel;
  }

  // withList: the list of everyone on screen is there to go back to.
  function detailView(credit, withList) {
    const panel = el("div", "panel");
    const head = el("div", "head");
    if (withList) head.append(iconButton("back", "Back to everyone on screen", () => select(null)));
    head.append(el("h2", null, "Cast"));
    head.append(
      iconButton("close", "Close", () => {
        // With no list behind it, closing returns to the names on the faces.
        if (drawnCompact) return select(null);
        state.selected = null;
        state.dismissed = true;
        render();
      }),
    );

    const body = el("div", "detail");
    const loaded = people.get(credit.person_id);
    const failed = Boolean(loaded && loaded.failed);
    const data = loaded && !(loaded instanceof Promise) && !failed ? loaded : null;
    const person = data ? data.person : null;

    const hero = el("div", "hero");
    const photo = el("img", "photo");
    photo.src = credit.photo_url || (person && person.photo_url) || "";
    photo.alt = "";
    const who = el("div", "who");
    who.append(el("div", "name", credit.name));
    if (credit.character) who.append(el("div", "role", `as ${credit.character}`));
    if (person) {
      const facts = [];
      if (person.birth_date) {
        const age = years(person.birth_date, person.death_date);
        if (person.death_date) {
          facts.push(`${formatDate(person.birth_date)} – ${formatDate(person.death_date)}${age != null ? ` (aged ${age})` : ""}`);
        } else {
          facts.push(`Born ${formatDate(person.birth_date)}${age != null ? ` (age ${age})` : ""}`);
        }
      }
      if (person.birthplace) facts.push(person.birthplace);
      for (const fact of facts) who.append(el("div", "facts", fact));
    }
    hero.append(photo, who);
    body.append(hero);

    if (failed) {
      body.append(el("div", "muted", "Their details could not be loaded."));
      const retry = el("button", "open retry", "Try again");
      retry.type = "button";
      retry.addEventListener("click", () => {
        loadPerson(credit.person_id);
        render();
      });
      body.append(retry);
    } else if (!data) {
      body.append(el("div", "muted", "Loading…"));
    } else {
      if (person.bio) {
        const bio = el("p", bioOpen ? "bio" : "bio clamp", person.bio);
        body.append(bio);
        if (person.bio.length > 420) {
          const more = el("button", "more", bioOpen ? "Show less" : "Read more");
          more.type = "button";
          more.addEventListener("click", () => {
            bioOpen = !bioOpen;
            bio.classList.toggle("clamp", !bioOpen);
            more.textContent = bioOpen ? "Show less" : "Read more";
          });
          body.append(more);
        }
      } else {
        body.append(el("div", "muted", data.pending ? "Loading biography…" : "No biography available."));
      }

      // Not the title being watched, nor the series it is an episode of.
      const watching = [state.itemId, state.seriesId];
      const others = data.titles.filter((title) => !watching.includes(title.content_id)).slice(0, 8);
      if (others.length) {
        body.append(el("h3", null, "Also in your library"));
        const grid = el("div", "titles");
        for (const title of others) {
          const tile = el("button", "title");
          tile.type = "button";
          tile.title = title.year ? `${title.title} (${title.year})` : title.title;
          if (title.poster_url) {
            const poster = el("img");
            poster.src = title.poster_url;
            poster.alt = "";
            poster.loading = "lazy";
            tile.append(poster);
          } else {
            tile.append(el("div", "blank"));
          }
          tile.append(el("span", null, title.title));
          tile.addEventListener("click", () => openInNewTab(`/item/${encodeURIComponent(title.content_id)}`));
          grid.append(tile);
        }
        body.append(grid);
      }

      const open = el("button", "open", "Open full profile");
      open.type = "button";
      open.addEventListener("click", () => openInNewTab(`/person/${encodeURIComponent(credit.person_id)}`));
      body.append(open);
    }

    panel.append(head, body);
    return panel;
  }

  // The panel goes on whichever side hides less of the given faces.
  function dockSide(found, width) {
    const band = host.clientWidth < 900 ? 0.45 : 0.3; // about the share of the width the panel covers
    let left = 0;
    let right = 0;
    for (const { face } of found) {
      const x1 = face.box[0] / width;
      const x2 = face.box[2] / width;
      left += Math.max(0, Math.min(x2, band) - Math.max(x1, 0));
      right += Math.max(0, Math.min(x2, 1) - Math.max(x1, 1 - band));
    }
    return left < right ? "left" : "right";
  }

  // reason: "result" when the faces are new, "panel" when the panel is; a
  // redraw for any other reason changes what is shown without re-animating.
  function render(reason) {
    const video = state.video;
    const active = state.job !== 0 && video && video.isConnected && !state.dismissed;
    if (!active) {
      unmount();
      return;
    }
    mount(video);
    const previous = root.querySelector(".detail");
    const scrolled = previous && !reason ? previous.scrollTop : 0;
    root.replaceChildren();
    root.className = reason === "result" ? "" : reason === "panel" ? "still-faces" : "still";

    if (!state.result) {
      const busy = el("div", "busy");
      busy.append(el("div", "spin"), el("span", null, "Identifying cast…"));
      root.append(busy);
      return;
    }

    const { faces, width, height } = state.result;
    const found = faces
      .filter((face) => face.id && state.cast.has(face.id))
      .map((face) => ({ face, credit: state.cast.get(face.id) }));
    if (!found.length) return;

    const stage = el("div", "stage");
    for (const { face, credit } of found) {
      const [x1, y1, x2, y2] = face.box;
      // Give the outline a little air around the detected face.
      const padX = (x2 - x1) * 0.12;
      const padY = (y2 - y1) * 0.12;
      const marker = el("button", "face");
      marker.type = "button";
      marker.dataset.person = credit.person_id;
      marker.setAttribute("aria-label", credit.name);
      Object.assign(marker.style, {
        left: `${((x1 - padX) / width) * 100}%`,
        top: `${((y1 - padY) / height) * 100}%`,
        width: `${((x2 - x1 + 2 * padX) / width) * 100}%`,
        height: `${((y2 - y1 + 2 * padY) / height) * 100}%`,
      });
      marker.append(el("span", "tag", credit.name));
      marker.addEventListener("click", () => select(credit.person_id));
      marker.addEventListener("mouseenter", () => highlight(credit.person_id, true));
      marker.addEventListener("mouseleave", () => highlight(credit.person_id, false));
      stage.append(marker);
    }
    root.append(stage);
    placeStage();

    const selected = state.selected && found.find((entry) => entry.credit.person_id === state.selected);
    drawnCompact = isCompact();
    if (selected) {
      const dock = el("div", `dock wide ${dockSide([selected], width)}`);
      dock.append(detailView(selected.credit, found.length > 1 && !drawnCompact));
      root.append(dock);
      if (scrolled) dock.querySelector(".detail").scrollTop = scrolled;
    } else if (!drawnCompact) {
      const dock = el("div", `dock ${dockSide(found, width)}`);
      dock.append(listView(found));
      root.append(dock);
    }
  }

  // --- shared with extras.js -------------------------------------------------

  Object.assign(window.__castLens, {
    base: BASE,
    version: VERSION,
    log,
    request,
    watchId: currentWatchId,
    playback,
    softwarePicture,
    // While another panel is open over the player, pausing names no one.
    hold(on) {
      state.held = Boolean(on);
      if (state.held) cancel();
    },
  });
})();
