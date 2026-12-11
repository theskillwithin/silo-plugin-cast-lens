// Tries the recognition pipeline on your own pictures, outside the browser.
//
//   node test/recognize.mjs <portraits-dir> <frames-dir>
//
// portraits-dir holds one photo per person, named after them (cary-grant.jpg).
// frames-dir holds video stills. Prints who was recognised in each still and
// the three closest people for every face, to help judge the thresholds.
// Needs ffmpeg and the models (run ./scripts/build.sh once to fetch them).
import fs from "node:fs";
import path from "node:path";
import { cosine, matchFaces } from "../assets/face.mjs";
import { loadEngine, loadImage } from "./lib.mjs";

const [portraitsDir, framesDir] = process.argv.slice(2);
if (!portraitsDir || !framesDir) {
  console.error("usage: node test/recognize.mjs <portraits-dir> <frames-dir>");
  process.exit(2);
}

const engine = await loadEngine();
const gallery = [];
for (const file of fs.readdirSync(portraitsDir).sort()) {
  const embedding = await engine.embedPortrait(loadImage(path.join(portraitsDir, file)));
  console.log(`portrait ${file}: ${embedding ? "ok" : "no face found"}`);
  if (embedding) gallery.push({ id: path.parse(file).name, embedding });
}

for (const file of fs.readdirSync(framesDir).sort()) {
  const image = loadImage(path.join(framesDir, file));
  const started = performance.now();
  const faces = await engine.analyzeFrame(image);
  const matches = matchFaces(faces, gallery);
  console.log(`\n${file}: ${faces.length} faces, ${Math.round(performance.now() - started)} ms`);
  faces.forEach((face, i) => {
    const closest = gallery
      .map((person) => [person.id, cosine(face.embedding, person.embedding)])
      .sort((p, q) => q[1] - p[1])
      .slice(0, 3)
      .map(([id, sim]) => `${id} ${sim.toFixed(2)}`)
      .join(", ");
    const width = Math.round(face.box[2] - face.box[0]);
    console.log(`  ${width}px face at x=${Math.round(face.box[0])}: ${matches[i] ? matches[i].id : "unnamed"}  (${closest})`);
  });
}
