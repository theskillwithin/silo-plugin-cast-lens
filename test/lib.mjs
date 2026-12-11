// Shared helpers for the Node tests: image decoding through ffmpeg and model
// loading through onnxruntime-node (same API as the browser build).
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createEngine } from "../assets/face.mjs";

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));

export function loadImage(file) {
  const probe = execFileSync("ffprobe", [
    "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", file,
  ]).toString().trim().split(",");
  const width = Number(probe[0]);
  const height = Number(probe[1]);
  const data = execFileSync("ffmpeg", ["-v", "error", "-i", file, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgba", "-"], {
    maxBuffer: width * height * 4 + 1024,
  });
  return { data: new Uint8ClampedArray(data.buffer, data.byteOffset, data.length), width, height };
}

export async function loadEngine(options) {
  const ort = require("onnxruntime-node");
  const models = process.env.CASTLENS_MODELS || path.join(here, "..", "assets", "models");
  const quiet = { logSeverityLevel: 3 };
  const det = await ort.InferenceSession.create(path.join(models, "det_500m.onnx"), quiet);
  const rec = await ort.InferenceSession.create(path.join(models, "w600k_mbf.onnx"), quiet);
  return createEngine(ort, det, rec, options);
}
