// Cast Lens worker: runs the face models off the main thread.
//
// Messages in:
//   {type: "gallery", key, people: [{id, photoUrl}]}   learn the cast of a title
//   {type: "frame", key, job, bitmap}                  identify faces in a frame
// Messages out:
//   {type: "gallery", key, known, total}
//   {type: "result", job, width, height, faces: [{box, id, similarity}], ms}
//   {type: "error", job?, message}

const base = new URL(".", import.meta.url).href;
// The page loads this worker as worker.mjs?v=<plugin version>. Every file it
// pulls in carries the same suffix, so an updated plugin is never mixed with
// files the browser cached from the previous one.
const version = self.location.search;

// Loaded on demand rather than with import statements, both to carry the
// version suffix and so the message handler below is in place immediately.
let modulesPromise = null;
function modules() {
  modulesPromise ??= (async () => {
    const [ort, face] = await Promise.all([
      import(`./ort/ort.wasm.min.mjs${version}`),
      import(`./face.mjs${version}`),
    ]);
    ort.env.wasm.wasmPaths = {
      mjs: `${base}ort/ort-wasm-simd-threaded.mjs${version}`,
      wasm: `${base}ort/ort-wasm-simd-threaded.wasm${version}`,
    };
    // Threads need cross-origin isolation, which the Silo page does not have.
    ort.env.wasm.numThreads = 1;
    ort.env.logLevel = "error";
    return { ort, face };
  })();
  modulesPromise.catch(() => {
    modulesPromise = null;
  });
  return modulesPromise;
}

let enginePromise = null;
function engine() {
  enginePromise ??= (async () => {
    const { ort, face } = await modules();
    // The detector is exported with the output sizes of a 640x640 input and
    // warns on every run at any other size; only errors are worth logging.
    const options = { executionProviders: ["wasm"], graphOptimizationLevel: "all", logSeverityLevel: 3 };
    const [det, rec] = await Promise.all([
      ort.InferenceSession.create(`${base}models/det_500m.onnx${version}`, options),
      ort.InferenceSession.create(`${base}models/w600k_mbf.onnx${version}`, options),
    ]);
    return face.createEngine(ort, det, rec);
  })();
  enginePromise.catch(() => {
    enginePromise = null;
  });
  return enginePromise;
}

// Model runs are queued one at a time: a session cannot run two at once.
let queue = Promise.resolve();
function serial(task) {
  const run = queue.then(task, task);
  queue = run.catch(() => {});
  return run;
}

function toImageData(bitmap, maxSide) {
  const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(bitmap, 0, 0, width, height);
  return ctx.getImageData(0, 0, width, height);
}

// --- embedding cache (IndexedDB) -------------------------------------------

let dbPromise = null;
function db() {
  dbPromise ??= new Promise((resolve) => {
    try {
      const open = indexedDB.open("castlens", 1);
      open.onupgradeneeded = () => open.result.createObjectStore("portraits");
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

async function cacheGet(key) {
  const d = await db();
  if (!d) return undefined;
  return new Promise((resolve) => {
    const request = d.transaction("portraits").objectStore("portraits").get(key);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve(undefined);
  });
}

async function cachePut(key, value) {
  const d = await db();
  if (!d) return;
  try {
    d.transaction("portraits", "readwrite").objectStore("portraits").put(value, key);
  } catch {
    // The cache is an optimisation; a failed write only costs a recompute.
  }
}

// --- gallery ---------------------------------------------------------------

// key -> Promise<[{id, embedding}]>
const galleries = new Map();

// A person's photo URL is signed and changes with every response; the path
// is what identifies the picture.
function portraitKey(person, modelTag) {
  let path = person.photoUrl;
  try {
    path = new URL(person.photoUrl, base).pathname;
  } catch {
    // keep the raw value
  }
  return `${modelTag}|${person.id}|${path}`;
}

async function portraitEmbedding(person) {
  const { face } = await modules();
  const key = portraitKey(person, face.MODEL_TAG);
  const cached = await cacheGet(key);
  if (cached !== undefined) return cached.embedding;
  let embedding = null;
  try {
    const response = await fetch(person.photoUrl, { credentials: "same-origin" });
    if (!response.ok) return null; // not cached: the link may simply have expired
    const bitmap = await createImageBitmap(await response.blob());
    const image = toImageData(bitmap, 640);
    bitmap.close();
    const e = await engine();
    embedding = await serial(() => e.embedPortrait(image));
  } catch {
    return null;
  }
  await cachePut(key, { embedding });
  return embedding;
}

function buildGallery(key, people) {
  const promise = (async () => {
    const known = [];
    for (const person of people) {
      const embedding = await portraitEmbedding(person);
      if (embedding) known.push({ id: person.id, embedding });
    }
    postMessage({ type: "gallery", key, known: known.length, total: people.length });
    return known;
  })();
  galleries.set(key, promise);
  // Keep only the most recent few titles in memory.
  while (galleries.size > 4) galleries.delete(galleries.keys().next().value);
  return promise;
}

async function identify({ key, job, bitmap }) {
  const started = performance.now();
  const image = toImageData(bitmap, 1920);
  bitmap.close();
  const e = await engine();
  const faces = await serial(() => e.analyzeFrame(image));
  const gallery = (await galleries.get(key)) ?? [];
  const matches = (await modules()).face.matchFaces(faces, gallery);
  postMessage({
    type: "result",
    job,
    width: image.width,
    height: image.height,
    faces: faces.map((face, i) => ({
      box: face.box,
      id: matches[i]?.id ?? null,
      similarity: matches[i]?.similarity ?? 0,
    })),
    ms: Math.round(performance.now() - started),
  });
}

self.onmessage = (event) => {
  const message = event.data;
  if (message.type === "gallery") {
    buildGallery(message.key, message.people).catch((error) => {
      postMessage({ type: "error", message: String(error?.message ?? error) });
    });
  } else if (message.type === "frame") {
    identify(message).catch((error) => {
      postMessage({ type: "error", job: message.job, message: String(error?.message ?? error) });
    });
  } else if (message.type === "warm") {
    engine().catch(() => {});
  }
};
