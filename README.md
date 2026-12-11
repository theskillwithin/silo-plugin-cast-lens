# Cast Lens

A plugin for the [Silo](https://siloserver.org) media server. Pause a film or
episode in the Silo web player and it outlines the actors it recognises on
screen and lists them beside the picture. Select one for their biography,
dates and the other titles of theirs in your library.

**[Download the latest release](https://github.com/theskillwithin/silo-plugin-cast-lens/releases/latest)**

![A paused scene with two actors outlined and listed](docs/on-screen.png)

![The detail panel for one actor: biography, dates and other titles in the library](docs/detail.png)

Recognition runs entirely in your browser. It works in the web player only.

## How it works

Silo plugins run on the server and have no way to add anything to the player.
So the plugin serves a small launcher page that shows the normal Silo web app
inside a frame and loads one extra script into it. The app itself is not
modified, and opening Silo at its usual address gives you Silo without the
overlay.

When the video is paused the script:

1. copies the paused picture;
2. finds the faces in it and turns each into an identity vector, using two
   small neural networks that run in your browser (WebAssembly, in a worker);
3. compares them with the same vectors computed from the cast photos Silo
   already has for the title, and names the faces that clearly match one cast
   member.

Nothing is sent anywhere: the picture never leaves the browser, and the only
requests are to your own Silo server and to wherever its cast photos are
hosted. Vectors for cast photos are cached in the browser (IndexedDB).

## Install

1. Download `cast-lens-<version>-linux-amd64.zip` from the
   [latest release](https://github.com/theskillwithin/silo-plugin-cast-lens/releases/latest). Take the `arm64` file if your Silo
   server runs on an ARM machine.
2. In Silo, open **Admin > Integrations > Plugins > Catalog > Install from a
   file**, choose the zip as it is (do not unpack it) and upload. It appears
   under **Installed** as *Unverified*, which is what Silo calls any plugin
   installed from a file.

There are no settings. To update, upload a newer zip the same way.

## Use

Open **Cast Lens** from the sidebar (under **Apps**). You land on the same Silo
you know, at an address ending in `/app#/`. Bookmark that page and use it in
place of the plain Silo address. Then play something and pause.

- The first pause after opening the page takes a few seconds while the models
  (about 31 MB, cached afterwards) load. After that a result appears roughly
  half a second after you pause.
- Click a name or an outlined face for details. **Esc** goes back, the **×**
  hides the panel until the next pause, and **Space** resumes as usual.

## Limits

- **Web player only.** The Apple, Android and Roku apps cannot be extended by
  a plugin.
- **Only the title's cast can be named**, and only those with a photo. For an
  episode that is its guest cast plus the series cast. With TMDB metadata the
  photos are there already.
- **It is one photo per actor.** Faces that are small (under about 28 px),
  turned well away, heavily made up or decades younger or older than the photo
  are often left unnamed. The matching is deliberately cautious: it would
  rather say nothing than name the wrong person. `DEFAULTS` at the top of
  `assets/face.mjs` holds the thresholds.
- If your streams or cast photos are served from a different address than
  the web app (a separate transcode node, an image CDN) without CORS headers,
  the browser will not let a script read them, and nothing is shown.
- A face low in the picture, where the player's seek bar and buttons are, is
  named but cannot be clicked; use the list beside the picture instead.
- A sign-in provider that refuses to be shown inside a frame (some OIDC
  providers) cannot be used from the launcher page. Sign in at the plain Silo
  address first; the session carries over.

## Build

Needs Go 1.26+, Node with npm, `curl`, `sha256sum`, `zip` and `unzip`.

```sh
./scripts/build.sh          # dist/cast-lens-<version>-linux-{amd64,arm64}.zip
./scripts/build.sh amd64    # one architecture
```

The script downloads the browser runtime (onnxruntime-web, from npm) and the
models, checks the models' checksums, lists every file under `assets/` in the
manifest and packs the archive Silo expects: `plugin`, `manifest.json` and
`assets/`.

Run the build once before the tests: it writes `manifest.json`, which the Go
code embeds, and fetches the models.

```sh
npm test                    # matching and geometry
go test ./...               # the plugin's routes and manifest
node test/recognize.mjs <portraits-dir> <frames-dir>   # try it on your own stills
```

Layout:

| Path | What it is |
| --- | --- |
| `main.go` | The plugin: serves the launcher page. |
| `web/shell.html` | The launcher page that frames Silo and loads the overlay. |
| `assets/castlens.js` | The overlay: pause handling, drawing, the detail panel. |
| `assets/worker.mjs` | Runs the models off the main thread; caches portrait vectors. |
| `assets/face.mjs` | Detection, alignment, recognition and matching. |

## Bundled components

The archive contains two things this repository does not:

- **onnxruntime-web** (MIT licence), the WebAssembly runtime for the models.
- **InsightFace `buffalo_sc` models** (SCRFD-500MF detector, MobileFaceNet
  recogniser). InsightFace publishes these weights for **non-commercial
  research use only**. That covers running this at home; it does not cover a
  commercial service. To use other models, replace the two `.onnx` files and
  the pre- and post-processing in `assets/face.mjs`.
