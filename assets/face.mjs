// Face detection (SCRFD), alignment and recognition (ArcFace MobileFaceNet),
// plus matching against a small gallery of known people.
//
// Everything here works on plain RGBA buffers ({data, width, height}, the
// shape of an ImageData) and takes the onnxruntime module as an argument, so
// the same code runs in the browser worker and in the Node tests.

export const MODEL_TAG = "scrfd500m+w600k_mbf.v1";

const DET_STRIDES = [8, 16, 32];
const DET_ANCHORS = 2;
const REC_SIZE = 112;

// Where the five landmarks (eyes, nose, mouth corners) sit in the 112x112
// crop the recognition model was trained on.
const ARCFACE_TEMPLATE = [
  [38.2946, 51.6963],
  [73.5318, 51.5014],
  [56.0252, 71.7366],
  [41.5493, 92.3655],
  [70.7299, 92.2041],
];

export const DEFAULTS = {
  detLongSide: 960, // detection input, longest edge, rounded to 32
  detThreshold: 0.5,
  nmsIou: 0.4,
  maxFaces: 10, // faces recognised per frame, largest first
  minFacePx: 28, // smaller faces carry too little detail to identify
  accept: 0.3, // cosine similarity needed to name a face
  margin: 0.06, // lead required over the next most similar person
  samePerson: 0.85, // portraits this alike are one person credited twice
};

// --- image helpers ---------------------------------------------------------

// Box-filter downscale (or bilinear upscale) of an RGBA image into a float
// CHW tensor of the given padded size, normalised as (v - mean) / std. The
// picture sits at the top-left; the rest stays at the zero-pixel value.
function toPaddedTensor(image, drawW, drawH, padW, padH, mean, std) {
  const { data, width, height } = image;
  const plane = padW * padH;
  const out = new Float32Array(3 * plane).fill((0 - mean) / std);
  const sx = width / drawW;
  const sy = height / drawH;
  for (let y = 0; y < drawH; y++) {
    const y0 = Math.floor(y * sy);
    const y1 = Math.max(y0 + 1, Math.min(height, Math.floor((y + 1) * sy)));
    for (let x = 0; x < drawW; x++) {
      const x0 = Math.floor(x * sx);
      const x1 = Math.max(x0 + 1, Math.min(width, Math.floor((x + 1) * sx)));
      let r = 0;
      let g = 0;
      let b = 0;
      for (let yy = y0; yy < y1; yy++) {
        let p = (yy * width + x0) * 4;
        for (let xx = x0; xx < x1; xx++, p += 4) {
          r += data[p];
          g += data[p + 1];
          b += data[p + 2];
        }
      }
      const n = (y1 - y0) * (x1 - x0);
      const i = y * padW + x;
      out[i] = (r / n - mean) / std;
      out[plane + i] = (g / n - mean) / std;
      out[2 * plane + i] = (b / n - mean) / std;
    }
  }
  return out;
}

// Least-squares similarity transform (rotation, uniform scale, translation)
// taking the src points onto the dst points. Returns [a, b, tx, ty] for
//   x' = a*x - b*y + tx,  y' = b*x + a*y + ty
export function similarityTransform(src, dst) {
  const n = src.length;
  let msx = 0;
  let msy = 0;
  let mdx = 0;
  let mdy = 0;
  for (let i = 0; i < n; i++) {
    msx += src[i][0];
    msy += src[i][1];
    mdx += dst[i][0];
    mdy += dst[i][1];
  }
  msx /= n;
  msy /= n;
  mdx /= n;
  mdy /= n;
  let dot = 0;
  let cross = 0;
  let variance = 0;
  for (let i = 0; i < n; i++) {
    const px = src[i][0] - msx;
    const py = src[i][1] - msy;
    const qx = dst[i][0] - mdx;
    const qy = dst[i][1] - mdy;
    dot += px * qx + py * qy;
    cross += px * qy - py * qx;
    variance += px * px + py * py;
  }
  if (variance < 1e-9) return null;
  const a = dot / variance;
  const b = cross / variance;
  return [a, b, mdx - (a * msx - b * msy), mdy - (b * msx + a * msy)];
}

function sampleBilinear(data, width, height, x, y, out) {
  if (x < 0) x = 0;
  else if (x > width - 1) x = width - 1;
  if (y < 0) y = 0;
  else if (y > height - 1) y = height - 1;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const x1 = Math.min(x0 + 1, width - 1);
  const y1 = Math.min(y0 + 1, height - 1);
  const fx = x - x0;
  const fy = y - y0;
  const p00 = (y0 * width + x0) * 4;
  const p01 = (y0 * width + x1) * 4;
  const p10 = (y1 * width + x0) * 4;
  const p11 = (y1 * width + x1) * 4;
  for (let c = 0; c < 3; c++) {
    const top = data[p00 + c] * (1 - fx) + data[p01 + c] * fx;
    const bottom = data[p10 + c] * (1 - fx) + data[p11 + c] * fx;
    out[c] += top * (1 - fy) + bottom * fy;
  }
}

// Cuts the face out of the image, rotated and scaled so its landmarks land on
// the recognition template. Returns RGB floats, 112x112, HWC, 0..255.
export function alignFace(image, landmarks) {
  const m = similarityTransform(landmarks, ARCFACE_TEMPLATE);
  if (!m) return null;
  const [a, b, tx, ty] = m;
  const scale2 = a * a + b * b;
  if (scale2 < 1e-12) return null;
  // Inverse: source = R^T * (dst - t) / scale^2
  const ia = a / scale2;
  const ib = -b / scale2;
  // A large face shrinks a lot on its way to 112px; take several samples per
  // output pixel so that shrink averages instead of aliasing.
  const taps = Math.max(1, Math.min(4, Math.round(1 / Math.sqrt(scale2))));
  const out = new Float32Array(REC_SIZE * REC_SIZE * 3);
  const acc = [0, 0, 0];
  for (let y = 0; y < REC_SIZE; y++) {
    for (let x = 0; x < REC_SIZE; x++) {
      acc[0] = acc[1] = acc[2] = 0;
      for (let j = 0; j < taps; j++) {
        for (let i = 0; i < taps; i++) {
          const dx = x + (i + 0.5) / taps - 0.5 - tx;
          const dy = y + (j + 0.5) / taps - 0.5 - ty;
          sampleBilinear(image.data, image.width, image.height, ia * dx - ib * dy, ib * dx + ia * dy, acc);
        }
      }
      const o = (y * REC_SIZE + x) * 3;
      const n = taps * taps;
      out[o] = acc[0] / n;
      out[o + 1] = acc[1] / n;
      out[o + 2] = acc[2] / n;
    }
  }
  return out;
}

function iou(a, b) {
  const x1 = Math.max(a[0], b[0]);
  const y1 = Math.max(a[1], b[1]);
  const x2 = Math.min(a[2], b[2]);
  const y2 = Math.min(a[3], b[3]);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const union = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter;
  return union > 0 ? inter / union : 0;
}

function nonMaxSuppression(faces, threshold) {
  faces.sort((p, q) => q.score - p.score);
  const kept = [];
  for (const face of faces) {
    if (kept.every((k) => iou(k.box, face.box) <= threshold)) kept.push(face);
  }
  return kept;
}

export function cosine(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

function normalize(v) {
  let n = 0;
  for (let i = 0; i < v.length; i++) n += v[i] * v[i];
  n = Math.sqrt(n) || 1;
  for (let i = 0; i < v.length; i++) v[i] /= n;
  return v;
}

// --- engine ----------------------------------------------------------------

// ort: the onnxruntime module. det/rec: InferenceSession instances.
export function createEngine(ort, det, rec, options = {}) {
  const opt = { ...DEFAULTS, ...options };
  const detInput = det.inputNames[0];
  const recInput = rec.inputNames[0];

  // Finds faces. Boxes and landmarks come back in the image's own pixels.
  async function detect(image) {
    const longest = Math.max(image.width, image.height);
    const scale = Math.min(1, opt.detLongSide / longest);
    const drawW = Math.max(1, Math.round(image.width * scale));
    const drawH = Math.max(1, Math.round(image.height * scale));
    const padW = Math.ceil(drawW / 32) * 32;
    const padH = Math.ceil(drawH / 32) * 32;
    const input = toPaddedTensor(image, drawW, drawH, padW, padH, 127.5, 128);
    const result = await det.run({ [detInput]: new ort.Tensor("float32", input, [1, 3, padH, padW]) });
    const outputs = det.outputNames.map((name) => result[name].data);
    const kx = image.width / drawW;
    const ky = image.height / drawH;

    const faces = [];
    DET_STRIDES.forEach((stride, level) => {
      const scores = outputs[level];
      const boxes = outputs[level + 3];
      const points = outputs[level + 6];
      const gridW = padW / stride;
      const gridH = padH / stride;
      const count = gridW * gridH * DET_ANCHORS;
      for (let i = 0; i < count; i++) {
        const score = scores[i];
        if (score < opt.detThreshold) continue;
        const cell = Math.floor(i / DET_ANCHORS);
        const cx = (cell % gridW) * stride;
        const cy = Math.floor(cell / gridW) * stride;
        const box = [
          (cx - boxes[i * 4] * stride) * kx,
          (cy - boxes[i * 4 + 1] * stride) * ky,
          (cx + boxes[i * 4 + 2] * stride) * kx,
          (cy + boxes[i * 4 + 3] * stride) * ky,
        ];
        const landmarks = [];
        for (let k = 0; k < 5; k++) {
          landmarks.push([
            (cx + points[i * 10 + k * 2] * stride) * kx,
            (cy + points[i * 10 + k * 2 + 1] * stride) * ky,
          ]);
        }
        faces.push({ box, landmarks, score });
      }
    });
    return nonMaxSuppression(faces, opt.nmsIou);
  }

  async function runRec(aligned, flip) {
    const plane = REC_SIZE * REC_SIZE;
    const input = new Float32Array(3 * plane);
    for (let y = 0; y < REC_SIZE; y++) {
      for (let x = 0; x < REC_SIZE; x++) {
        const src = (y * REC_SIZE + (flip ? REC_SIZE - 1 - x : x)) * 3;
        const dst = y * REC_SIZE + x;
        input[dst] = (aligned[src] - 127.5) / 127.5;
        input[plane + dst] = (aligned[src + 1] - 127.5) / 127.5;
        input[2 * plane + dst] = (aligned[src + 2] - 127.5) / 127.5;
      }
    }
    const result = await rec.run({ [recInput]: new ort.Tensor("float32", input, [1, 3, REC_SIZE, REC_SIZE]) });
    return result[rec.outputNames[0]].data;
  }

  // A unit-length identity vector for one face. The face and its mirror image
  // are both embedded and summed, which steadies the result a little.
  async function embed(image, landmarks) {
    const aligned = alignFace(image, landmarks);
    if (!aligned) return null;
    const a = await runRec(aligned, false);
    const b = await runRec(aligned, true);
    const out = new Float32Array(a.length);
    for (let i = 0; i < a.length; i++) out[i] = a[i] + b[i];
    return normalize(out);
  }

  // The identity vector of the most prominent face in a portrait photo, or
  // null when no usable face is found.
  async function embedPortrait(image) {
    const faces = await detect(image);
    if (!faces.length) return null;
    const cx = image.width / 2;
    const cy = image.height / 2;
    let best = null;
    let bestRank = -Infinity;
    for (const face of faces) {
      const [x1, y1, x2, y2] = face.box;
      const size = Math.min(x2 - x1, y2 - y1);
      const offset = Math.hypot((x1 + x2) / 2 - cx, (y1 + y2) / 2 - cy);
      const rank = size - offset * 0.5;
      if (rank > bestRank) {
        bestRank = rank;
        best = face;
      }
    }
    return embed(image, best.landmarks);
  }

  // Detects and embeds the faces of a video frame, largest first.
  async function analyzeFrame(image) {
    const all = await detect(image);
    const usable = all
      .filter((f) => Math.min(f.box[2] - f.box[0], f.box[3] - f.box[1]) >= opt.minFacePx)
      .sort((p, q) => (q.box[2] - q.box[0]) * (q.box[3] - q.box[1]) - (p.box[2] - p.box[0]) * (p.box[3] - p.box[1]))
      .slice(0, opt.maxFaces);
    for (const face of usable) {
      face.embedding = await embed(image, face.landmarks);
    }
    return usable.filter((f) => f.embedding);
  }

  return { detect, embed, embedPortrait, analyzeFrame, options: opt };
}

// Names faces from a gallery of {id, embedding}. A face can only be named by
// the person it resembles most, and only if that resemblance clears the
// accept threshold and leads the next most similar person by a margin; a
// face that looks about equally like two cast members stays unnamed. Each
// person is given to at most one face, the one that resembles them most.
export function matchFaces(faces, gallery, options = {}) {
  const opt = { ...DEFAULTS, ...options };
  const candidates = [];
  faces.forEach((face, f) => {
    const sims = gallery.map((person) => cosine(face.embedding, person.embedding));
    let best = -1;
    sims.forEach((sim, g) => {
      if (best < 0 || sim > sims[best]) best = g;
    });
    if (best < 0 || sims[best] < opt.accept) return;
    // The runner-up is the closest *other* person. A second credit for the
    // same person (near-identical portrait) is not a rival.
    let runnerUp = -Infinity;
    sims.forEach((sim, g) => {
      if (g === best || sim <= runnerUp) return;
      if (cosine(gallery[g].embedding, gallery[best].embedding) >= opt.samePerson) return;
      runnerUp = sim;
    });
    if (sims[best] - runnerUp >= opt.margin) candidates.push({ f, g: best, sim: sims[best] });
  });
  candidates.sort((p, q) => q.sim - p.sim);

  const result = new Array(faces.length).fill(null);
  const taken = new Set();
  for (const { f, g, sim } of candidates) {
    if (taken.has(g)) continue;
    taken.add(g);
    result[f] = { id: gallery[g].id, similarity: sim };
  }
  return result;
}
