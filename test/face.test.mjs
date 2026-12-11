import assert from "node:assert/strict";
import test from "node:test";
import { matchFaces, similarityTransform } from "../assets/face.mjs";

function unit(...values) {
  const norm = Math.hypot(...values);
  return Float32Array.from(values.map((v) => v / norm));
}

test("similarityTransform recovers rotation, scale and shift", () => {
  const angle = 0.4;
  const scale = 1.7;
  const a = scale * Math.cos(angle);
  const b = scale * Math.sin(angle);
  const src = [[0, 0], [10, 0], [5, 8], [2, 14], [9, 13]];
  const dst = src.map(([x, y]) => [a * x - b * y + 30, b * x + a * y - 12]);
  const [ra, rb, tx, ty] = similarityTransform(src, dst);
  assert.ok(Math.abs(ra - a) < 1e-9 && Math.abs(rb - b) < 1e-9);
  assert.ok(Math.abs(tx - 30) < 1e-9 && Math.abs(ty + 12) < 1e-9);
});

test("similarityTransform refuses points that all coincide", () => {
  assert.equal(similarityTransform([[1, 1], [1, 1]], [[0, 0], [5, 5]]), null);
});

const gallery = [
  { id: "ann", embedding: unit(1, 0, 0) },
  { id: "bob", embedding: unit(0, 1, 0) },
];

test("a clear match is named and a stranger is not", () => {
  const faces = [{ embedding: unit(0.9, 0.1, 0.3) }, { embedding: unit(0.05, 0.1, 1) }];
  const result = matchFaces(faces, gallery);
  assert.equal(result[0].id, "ann");
  assert.equal(result[1], null);
});

test("a face that resembles two people about equally stays unnamed", () => {
  const result = matchFaces([{ embedding: unit(0.5, 0.48, 0.72) }], gallery);
  assert.equal(result[0], null);
});

test("one person is never given to two faces", () => {
  const faces = [{ embedding: unit(1, 0.05, 0.2) }, { embedding: unit(0.8, 0.1, 0.6) }];
  const result = matchFaces(faces, gallery);
  assert.equal(result[0].id, "ann");
  assert.equal(result[1], null);
});

test("a face whose best candidate is taken does not fall back to a weaker one", () => {
  // Both faces favour ann; the second also clears the threshold for bob,
  // but only as its runner-up, which is not evidence that it is bob.
  const faces = [{ embedding: unit(1, 0, 0.1) }, { embedding: unit(0.8, 0.45, 0.3) }];
  const result = matchFaces(faces, gallery);
  assert.equal(result[0].id, "ann");
  assert.equal(result[1], null);
});

test("a person credited twice with the same portrait is still named", () => {
  const twice = [...gallery, { id: "ann-again", embedding: unit(1, 0, 0.01) }];
  const result = matchFaces([{ embedding: unit(0.9, 0.1, 0.3) }], twice);
  assert.ok(result[0] && result[0].id.startsWith("ann"));
});

test("an empty gallery names nobody", () => {
  assert.deepEqual(matchFaces([{ embedding: unit(1, 0, 0) }], []), [null]);
});
