// Runs desktop/silo-night-light against stand-ins for hyprctl and busctl.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const HELPER = fileURLToPath(new URL("../desktop/silo-night-light", import.meta.url));

// hyprctl: keeps the temperature in a file; no file means hyprsunset is not running.
const HYPRCTL = `#!/usr/bin/env bash
[ "$1" = hyprsunset ] || exit 1
[ -f "$FAKE/temperature" ] || { echo "Couldn't connect to .hyprsunset.sock. (3)"; exit 1; }
case "$2" in
  temperature) if [ -n "\${3:-}" ]; then echo "$3" > "$FAKE/temperature"; echo "temperature $3" >> "$FAKE/calls"; echo ok; else cat "$FAKE/temperature"; fi ;;
  identity) echo identity >> "$FAKE/calls"; echo ok ;;
esac
`;

// busctl: one line per player in a file: "<name>|<status>|<title>".
const BUSCTL = `#!/usr/bin/env bash
[ "$1" = --user ] && shift
players="$FAKE/players"
[ -f "$players" ] || exit 0
case "$1" in
  list) cut -d'|' -f1 "$players" | sed 's/$/ 1234 chrome user :1.50 - - -/'; echo "org.freedesktop.DBus 1 systemd user - - - -" ;;
  get-property)
    line=$(grep -F "$2|" "$players") || exit 1
    IFS='|' read -r _ status title <<< "$line"
    case "$5" in
      PlaybackStatus) echo "s \\"$status\\"" ;;
      Metadata) echo "a{sv} 3 \\"mpris:trackid\\" o \\"/org/chromium/MediaPlayer2/TrackList/Track1\\" \\"xesam:title\\" s \\"$title\\" \\"xesam:artist\\" as 1 \\"\\"" ;;
    esac ;;
esac
`;

async function withHelper(env, body) {
  const fake = fs.mkdtempSync(path.join(os.tmpdir(), "night-light-"));
  fs.writeFileSync(path.join(fake, "hyprctl"), HYPRCTL, { mode: 0o755 });
  fs.writeFileSync(path.join(fake, "busctl"), BUSCTL, { mode: 0o755 });
  const file = (name) => path.join(fake, name);
  const desk = {
    light: (kelvin) => (kelvin === null ? fs.rmSync(file("temperature"), { force: true }) : fs.writeFileSync(file("temperature"), `${kelvin}\n`)),
    players: (...lines) => fs.writeFileSync(file("players"), lines.map((line) => `${line}\n`).join("")),
    temperature: () => Number(fs.readFileSync(file("temperature"), "utf8")),
    calls: () => (fs.existsSync(file("calls")) ? fs.readFileSync(file("calls"), "utf8").trim().split("\n") : []),
    // Long enough for several looks and for the grace period to pass.
    settle: () => new Promise((resolve) => setTimeout(resolve, 700)),
  };
  const child = spawn("bash", [HELPER], {
    env: { PATH: `${fake}:/usr/bin:/bin`, FAKE: fake, SILO_NIGHT_LIGHT_INTERVAL: "0.05", SILO_NIGHT_LIGHT_GRACE: "0", ...env },
    stdio: "ignore",
  });
  desk.stop = () => new Promise((resolve) => (child.exitCode !== null ? resolve() : (child.once("exit", resolve), child.kill("SIGTERM"))));
  try {
    await body(desk);
  } finally {
    await desk.stop();
    fs.rmSync(fake, { recursive: true, force: true });
  }
}

const SILO = "org.mpris.MediaPlayer2.chromium.instance1";
const OTHER = "org.mpris.MediaPlayer2.chromium.instance2";

test("turns the night light off while Silo plays and puts it back afterwards", () =>
  withHelper({}, async (desk) => {
    desk.light(4000);
    desk.players(`${SILO}|Paused|Charade · Silo`);
    await desk.settle();
    assert.equal(desk.temperature(), 4000, "a paused title leaves the light alone");
    assert.deepEqual(desk.calls(), []);

    desk.players(`${SILO}|Playing|Charade · Silo`);
    await desk.settle();
    assert.equal(desk.temperature(), 6500);
    assert.deepEqual(desk.calls(), ["temperature 6500", "identity"], "turned off once, not on every look");

    desk.players(`${SILO}|Paused|Charade · Silo`);
    await desk.settle();
    assert.equal(desk.temperature(), 4000, "back to the temperature it had");
  }));

test("ignores what other pages and players are playing", () =>
  withHelper({}, async (desk) => {
    desk.light(4000);
    desk.players(`${OTHER}|Playing|Some Song - A Music Site`, `${SILO}|Stopped|`);
    await desk.settle();
    assert.equal(desk.temperature(), 4000);
    assert.deepEqual(desk.calls(), []);
  }));

test("finds Silo among several players", () =>
  withHelper({}, async (desk) => {
    desk.light(3500);
    desk.players(`${OTHER}|Playing|Some Song - A Music Site`, `${SILO}|Playing|Roman Holiday · Silo`);
    await desk.settle();
    assert.equal(desk.temperature(), 6500);
  }));

test("matches the title it is told to", () =>
  withHelper({ SILO_NIGHT_LIGHT_TITLE: "· Home Cinema$" }, async (desk) => {
    desk.light(4000);
    desk.players(`${SILO}|Playing|Charade · Silo`);
    await desk.settle();
    assert.equal(desk.temperature(), 4000);
    desk.players(`${SILO}|Playing|Charade · Home Cinema`);
    await desk.settle();
    assert.equal(desk.temperature(), 6500);
  }));

test("leaves a night light that is off, or not running, alone", () =>
  withHelper({}, async (desk) => {
    desk.light(6500);
    desk.players(`${SILO}|Playing|Charade · Silo`);
    await desk.settle();
    assert.deepEqual(desk.calls(), []);
    desk.light(null);
    await desk.settle();
    assert.deepEqual(desk.calls(), []);
  }));

test("keeps a night light the user turned back on themselves", () =>
  withHelper({ SILO_NIGHT_LIGHT_GRACE: "1" }, async (desk) => {
    desk.light(4000);
    desk.players(`${SILO}|Playing|Charade · Silo`);
    await desk.settle();
    assert.equal(desk.temperature(), 6500);
    desk.players(`${SILO}|Paused|Charade · Silo`);
    desk.light(3000); // set by hand before the helper puts its own back
    await new Promise((resolve) => setTimeout(resolve, 1600));
    assert.equal(desk.temperature(), 3000);
  }));

test("waits out a short stop before putting the light back", () =>
  withHelper({ SILO_NIGHT_LIGHT_GRACE: "2" }, async (desk) => {
    desk.light(4000);
    desk.players(`${SILO}|Playing|Charade · Silo`);
    await desk.settle();
    desk.players(`${SILO}|Paused|Charade · Silo`);
    await desk.settle();
    assert.equal(desk.temperature(), 6500, "still off inside the grace period");
    await new Promise((resolve) => setTimeout(resolve, 2200));
    assert.equal(desk.temperature(), 4000);
  }));

test("puts the light back when it is stopped mid-film", () =>
  withHelper({}, async (desk) => {
    desk.light(4000);
    desk.players(`${SILO}|Playing|Charade · Silo`);
    await desk.settle();
    assert.equal(desk.temperature(), 6500);
    await desk.stop();
    assert.equal(desk.temperature(), 4000);
  }));
