# Cast Lens

A plugin for the [Silo](https://siloserver.org) media server. Pause a film or
episode in the Silo web player and it outlines the actors it recognises on
screen and lists them beside the picture. Select one for their biography,
dates and the other titles of theirs in your library.

**[Download the latest release](https://github.com/theskillwithin/silo-plugin-cast-lens/releases/latest)**

![A paused scene with two actors outlined and listed](docs/on-screen.png)

![The detail panel for one actor: biography, dates and other titles in the library](docs/detail.png)

Recognition runs entirely in your browser. It works in the web player only.

It also adds four buttons to the player, for while you watch:

- **Dialogue search**: find a line in the subtitles and jump to it.
- **Clips**: record up to a minute of the title to a video file to share.
- **Volume boost**: 150%, 200% or 300% for quiet films.
- **Music**: name the song that is playing.

Each of these, and the naming of actors, has its own switch in the plugin's
[settings](#settings), so you can keep only the ones you want.

And for the computer you watch on, a small helper turns the
[night light off during playback](#night-light).

![Searching the dialogue for a phrase, with the matching lines listed](docs/dialogue.png)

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

Recognition sends nothing anywhere: the picture never leaves the browser, and
the only requests are to your own Silo server and to wherever its cast photos
are hosted. Vectors for cast photos are cached in the browser (IndexedDB).

## Install

1. Download `cast-lens-<version>-linux-amd64.zip` from the
   [latest release](https://github.com/theskillwithin/silo-plugin-cast-lens/releases/latest). Take the `arm64` file if your Silo
   server runs on an ARM machine.
2. In Silo, open **Admin > Integrations > Plugins > Catalog > Install from a
   file**, choose the zip as it is (do not unpack it) and upload. It appears
   under **Installed** as *Unverified*, which is what Silo calls any plugin
   installed from a file.

To update, upload a newer zip the same way. Settings are kept.

### Settings

Every feature has a switch. Open **Admin > Integrations > Plugins > Cast
Lens**, change the switches and press **Save config**. A change shows the
next time the Cast Lens page is loaded.

![The plugin's settings page with a switch for each feature, two of them off](docs/settings.png)

- **Player features**: naming actors on pause, dialogue search, clips and the
  volume boost. All four start on. A button that is switched off is not shown.
- **Music identification**: naming songs starts off, and its button appears
  once **Identify music** is switched on. See [Music](#music) for what it
  sends and where.

## Use

Open **Cast Lens** from the sidebar (under **Apps**). You land on the same Silo
you know, at an address ending in `/app#/`. Bookmark that page and use it in
place of the plain Silo address. Then play something and pause.

- The first pause after opening the page takes a few seconds while the models
  (about 31 MB, cached afterwards) load. After that a result appears roughly
  half a second after you pause.
- Click a name or an outlined face for details. **Esc** goes back, the **×**
  hides the panel until the next pause, and **Space** resumes as usual.

## The player buttons

They sit in the top right corner of the player and appear and fade with the
player's own controls. **Esc** closes an open panel.

### Dialogue search

Type a word or a phrase. The matching lines of the subtitle track are listed
with their times; click one (or press **Enter** for the first) and the player
jumps to half a second before it. With nothing typed it lists the lines around
the current moment. If the title has several text tracks, pick one at the top.

It reads the subtitle tracks Silo already offers for the title, so it needs
subtitles stored as text (SRT, ASS, WebVTT, or text tracks inside the file).
Subtitles stored as pictures (PGS, VobSub) cannot be searched.

### Clips

![The clip panel with a finished clip ready to download](docs/clip.png)

Set a start and an end (it begins with the last fifteen seconds), then
**Record**. The player plays that stretch again while your browser records the
picture and the sound, then returns to where you were. The result can be
downloaded, or shared with the system's share sheet where the browser has one.

- A clip takes as long to make as it is long, and is at most 60 seconds.
- It is recorded at the size the player is showing, so go full screen first
  for the sharpest result. Subtitles and the player's controls are not in it.
- The format is whatever your browser can record: MP4 (H.264) in current
  Chrome, otherwise WebM.
- Nothing is uploaded and the server does no work: the clip exists only in
  your browser until you save it.

### Volume boost

Each press steps through 150%, 200%, 300% and off. A limiter keeps a boosted
soundtrack from crackling. The level is remembered by the browser and applied
to the next title too.

### Music

![The music panel naming the song that is playing](docs/music.png)

Press the button while the music is playing. Your browser records about nine
seconds of the soundtrack and the plugin passes it to
[AudD](https://audd.io), a music recognition service, which answers with the
title, artist and album.

This is the one feature that sends anything outside your network, so it is
off, and its button hidden, until an administrator turns it on in the
plugin's [settings](#settings). Then, each
time someone presses the button, that recording (sound only, about 100 kB)
goes from your Silo server to `api.audd.io`. Nothing is sent otherwise. AudD
answers a small number of requests without an account; for regular use, get
an API token at audd.io and paste it into the plugin's settings.

It works best when the music is clear of dialogue.

## Night light

Warm screen colours at night are good for reading and bad for films. A web
page has no way to change them, so this part is not in the plugin: it is a
small script for the computer you watch on,
[`desktop/silo-night-light`](desktop/silo-night-light). It is for Linux
desktops running Hyprland with hyprsunset as the night light, which is what
[Omarchy](https://omarchy.org) has. There is no equivalent here for Night
Shift on a Mac or Night light on Windows.

While a browser is playing something in Silo it turns the night light off, and
a few seconds after you pause or stop it turns it back on at the temperature
it had. A night light that is already off is left alone.

To use it, copy the script somewhere, make it executable and start it with
your session. On Omarchy that is one line in `~/.config/hypr/autostart.lua`:

```lua
o.launch_on_start("/path/to/silo-night-light")
```

It recognises Silo by the page title, which ends in "Silo". If you have
renamed your server, set `SILO_NIGHT_LIGHT_TITLE` to a pattern that matches
its titles. The other settings are described at the top of the script.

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
- **Sound from another address.** Boost, clips and music need to process the
  title's sound. If your streams come from a different address than the web
  app without CORS headers, the browser keeps the sound out of reach and
  those three say so.
- The player buttons were tested in Chrome only. Clips need a browser that
  can record from a playing video, which not every browser can.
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
npm test                    # matching, geometry, subtitle search, the night light helper
go test ./...               # the plugin's routes, manifest, switches and music lookup
node test/recognize.mjs <portraits-dir> <frames-dir>   # try it on your own stills
```

Layout:

| Path | What it is |
| --- | --- |
| `main.go` | The plugin: serves the launcher page. |
| `features.go` | The administrator's switches for each feature. |
| `music.go` | Passes a recording to AudD and returns the song. |
| `web/shell.html` | The launcher page that frames Silo and loads the scripts. |
| `assets/castlens.js` | The overlay: pause handling, drawing, the detail panel. |
| `assets/extras.js` | The player buttons: dialogue search, clips, boost, music. |
| `assets/dialogue.mjs` | Subtitle parsing and search. |
| `assets/worker.mjs` | Runs the models off the main thread; caches portrait vectors. |
| `assets/face.mjs` | Detection, alignment, recognition and matching. |
| `desktop/silo-night-light` | The night light helper for Hyprland desktops. |

## Bundled components

The archive contains two things this repository does not:

- **onnxruntime-web** (MIT licence), the WebAssembly runtime for the models.
- **InsightFace `buffalo_sc` models** (SCRFD-500MF detector, MobileFaceNet
  recogniser). InsightFace publishes these weights for **non-commercial
  research use only**. That covers running this at home; it does not cover a
  commercial service. To use other models, replace the two `.onnx` files and
  the pre- and post-processing in `assets/face.mjs`.
