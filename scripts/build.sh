#!/usr/bin/env bash
# Builds the installable plugin archives in dist/.
#
#   ./scripts/build.sh            # linux/amd64 and linux/arm64
#   ./scripts/build.sh amd64      # one architecture
#
# Needs Go 1.26+, Node (for npm), curl, sha256sum, zip and unzip.
set -euo pipefail
cd "$(dirname "$0")/.."

ARCHES=("$@")
[ ${#ARCHES[@]} -eq 0 ] && ARCHES=(amd64 arm64)

# --- browser runtime and models (not kept in git) ---------------------------

[ -d node_modules/onnxruntime-web ] || npm install --no-audit --no-fund

mkdir -p assets/ort assets/models
for file in ort.wasm.min.mjs ort-wasm-simd-threaded.mjs ort-wasm-simd-threaded.wasm; do
  cp "node_modules/onnxruntime-web/dist/$file" "assets/ort/$file"
done

# InsightFace "buffalo_sc": SCRFD-500MF detector and MobileFaceNet recogniser.
# These weights are licensed for non-commercial research use only.
MODELS_URL="https://github.com/deepinsight/insightface/releases/download/v0.7/buffalo_sc.zip"
DET_SHA=5e4447f50245bbd7966bd6c0fa52938c61474a04ec7def48753668a9d8b4ea3a
REC_SHA=9cc6e4a75f0e2bf0b1aed94578f144d15175f357bdc05e815e5c4a02b319eb4f
check_models() {
  echo "$DET_SHA  assets/models/det_500m.onnx" | sha256sum --check --status &&
    echo "$REC_SHA  assets/models/w600k_mbf.onnx" | sha256sum --check --status
}
if ! check_models 2>/dev/null; then
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  curl -fsSL -o "$tmp/models.zip" "$MODELS_URL"
  unzip -q -o "$tmp/models.zip" det_500m.onnx w600k_mbf.onnx -d assets/models
  check_models || { echo "model checksum mismatch" >&2; exit 1; }
fi

# --- manifest ---------------------------------------------------------------
# Every file under assets/ must be listed for the server to serve it.

node - <<'NODE'
const fs = require("node:fs");
const path = require("node:path");
const types = { ".js": "text/javascript", ".mjs": "text/javascript", ".wasm": "application/wasm", ".onnx": "application/octet-stream" };
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
  e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]);
const manifest = JSON.parse(fs.readFileSync("manifest.template.json", "utf8"));
manifest.assets = walk("assets").sort().map((file) => {
  const type = types[path.extname(file)];
  if (!type) throw new Error(`no content type for ${file}`);
  return { path: file.split(path.sep).join("/"), content_type: type };
});
fs.writeFileSync("manifest.json", JSON.stringify(manifest, null, 2) + "\n");
NODE

# --- binaries and archives --------------------------------------------------

VERSION="$(node -p 'require("./manifest.json").version')"
rm -rf dist
mkdir -p dist
for arch in "${ARCHES[@]}"; do
  stage="dist/stage-$arch"
  mkdir -p "$stage"
  CGO_ENABLED=0 GOOS=linux GOARCH="$arch" go build -trimpath -ldflags "-s -w" -o "$stage/plugin" .
  # The archive's manifest carries the checksum of the binary beside it.
  sum="$(sha256sum "$stage/plugin" | cut -d' ' -f1)"
  sed "s/__CHECKSUM__/$sum/" manifest.json > "$stage/manifest.json"
  cp -r assets "$stage/assets"
  out="$PWD/dist/cast-lens-$VERSION-linux-$arch.zip"
  (cd "$stage" && zip -q -r -X "$out" plugin manifest.json assets)
  rm -rf "$stage"
  echo "built ${out#"$PWD"/} ($(du -h "$out" | cut -f1))"
done
