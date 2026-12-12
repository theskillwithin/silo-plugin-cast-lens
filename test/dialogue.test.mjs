import test from "node:test";
import assert from "node:assert/strict";
import {
  clock,
  cuesAround,
  fold,
  highlight,
  parseCues,
  preferredTrack,
  searchableTracks,
  searchCues,
  seekBarTime,
  seekBarX,
  vttUrl,
} from "../assets/dialogue.mjs";

const VTT = `WEBVTT

NOTE made for a test

1
00:00:06.000 --> 00:00:09.000 line:85% align:center
<i>Excuse me</i>, is anyone sitting here?

00:22.500 --> 00:26.000
Until one of them dies,
I couldn't possibly meet anyone else.

01:02:03.250 --> 01:02:05.000
{\\an8}Meet me in Megève &amp; come alone&#33;&nbsp;
`;

const SRT = `1\r\n00:00:01,000 --> 00:00:02,500\r\nHello there.\r\n\r\n2\r\n00:00:02,600 --> 00:00:04,000\r\nHello there.\r\n\r\n3\r\n00:01:00,000 --> 00:01:02,000\r\n<font color="#fff">General Kenobi!</font>\r\n\r\n4\r\n00:01:05,000 --> 00:01:06,000\r\n\r\n`;

test("parseCues reads WebVTT: timings with and without hours, settings, markup, entities", () => {
  const cues = parseCues(VTT);
  assert.deepEqual(
    cues.map((cue) => [cue.start, cue.end, cue.text]),
    [
      [6, 9, "Excuse me, is anyone sitting here?"],
      [22.5, 26, "Until one of them dies, I couldn't possibly meet anyone else."],
      [3723.25, 3725, "Meet me in Megève & come alone!"],
    ],
  );
});

test("parseCues reads SubRip, merges a line repeated back to back, drops empty cues", () => {
  const cues = parseCues(SRT);
  assert.deepEqual(
    cues.map((cue) => [cue.start, cue.end, cue.text]),
    [
      [1, 4, "Hello there."],
      [60, 62, "General Kenobi!"],
    ],
  );
});

test("parseCues orders cues by time and survives junk", () => {
  const cues = parseCues("WEBVTT\n\n00:10.000 --> 00:11.000\nlater\n\nnot a cue --> at all\n\n00:01.000 --> 00:02.000\nsooner\n");
  assert.deepEqual(cues.map((cue) => cue.text), ["sooner", "later"]);
  assert.deepEqual(parseCues(""), []);
});

test("fold ignores case, accents and punctuation", () => {
  assert.equal(fold("  Megève?!  It's—fine. "), "megeve it s fine");
});

const CUES = [
  { start: 6, end: 9, text: "Excuse me, is anyone sitting here?" },
  { start: 22, end: 26, text: "Until one of them dies," },
  { start: 26, end: 29, text: "I couldn't possibly meet anyone else." },
  { start: 40, end: 43, text: "Do we know each other?" },
  { start: 55, end: 58, text: "How would I know? Anyone would." },
  { start: 70, end: 73, text: "Le train pour Megève part à minuit." },
];

test("searchCues finds a phrase whatever its case, accents or punctuation", () => {
  assert.deepEqual(searchCues(CUES, "ANYONE sitting"), [0]);
  assert.deepEqual(searchCues(CUES, "megeve"), [5]);
  assert.deepEqual(searchCues(CUES, "couldn't possibly"), [2]);
  assert.deepEqual(searchCues(CUES, "  "), []);
  assert.deepEqual(searchCues(CUES, "zebra"), []);
});

test("searchCues finds a phrase that runs across two cues, at the first of them", () => {
  assert.deepEqual(searchCues(CUES, "dies I couldn't"), [1]);
});

test("searchCues ranks the exact phrase before the same words in another order", () => {
  // "anyone would" is a phrase in cue 4; "would anyone" only has both words there.
  assert.deepEqual(searchCues(CUES, "anyone would"), [4]);
  assert.deepEqual(searchCues(CUES, "would anyone"), [4]);
  assert.deepEqual(searchCues(CUES, "anyone"), [0, 2, 4]);
  assert.deepEqual(searchCues(CUES, "anyone", 2), [0, 2]);
});

test("cuesAround starts a few lines before the moment", () => {
  assert.deepEqual(cuesAround(CUES, 41, 2, 2), [1, 2, 3, 4]);
  assert.deepEqual(cuesAround(CUES, 0, 2, 3), [0, 1, 2]);
  assert.deepEqual(cuesAround(CUES, 500, 2, 3), [4, 5]);
  assert.deepEqual(cuesAround([], 10), []);
});

test("highlight marks the query's words in the line as written", () => {
  assert.deepEqual(highlight("Le train pour Megève part.", "megeve TRAIN"), [
    { text: "Le ", hit: false },
    { text: "train", hit: true },
    { text: " pour ", hit: false },
    { text: "Megève", hit: true },
    { text: " part.", hit: false },
  ]);
  assert.deepEqual(highlight("Then where did the money go?", "the money"), [
    { text: "Then where did ", hit: false },
    { text: "the money", hit: true },
    { text: " go?", hit: false },
  ]);
  assert.deepEqual(highlight("Nothing here", ""), [{ text: "Nothing here", hit: false }]);
  assert.deepEqual(highlight("a+b (c)", "a+b"), [
    { text: "a+b", hit: true },
    { text: " (c)", hit: false },
  ]);
  assert.deepEqual(highlight("b, then a", "a b"), [
    { text: "b", hit: true },
    { text: ", then ", hit: false },
    { text: "a", hit: true },
  ]);
});

test("clock formats with hours only when there are any", () => {
  assert.equal(clock(0), "0:00");
  assert.equal(clock(75.9), "1:15");
  assert.equal(clock(3725), "1:02:05");
  assert.equal(clock(-3), "0:00");
});

test("vttUrl asks for any track as WebVTT under the API", () => {
  assert.equal(vttUrl("/stream/abc/subtitles/0.srt?file_id=8&original=1"), "/api/v2/stream/abc/subtitles/0.vtt?file_id=8");
  assert.equal(vttUrl("/stream/abc/subtitles/3.ass?file_id=8&downloaded_subtitle_id=5"), "/api/v2/stream/abc/subtitles/3.vtt?file_id=8&downloaded_subtitle_id=5");
  assert.equal(vttUrl("/api/v2/stream/abc/subtitles/1.vtt?file_id=8"), "/api/v2/stream/abc/subtitles/1.vtt?file_id=8");
  assert.equal(vttUrl("/stream/abc/subtitles/2?file_id=8"), "/api/v2/stream/abc/subtitles/2.vtt?file_id=8");
});

const INVENTORY = [
  { track_id: "ext-0", combined_index: 0, source: "external", codec: "srt", language: "en", label: "English", delivery: "sidecar", url: "/stream/s/subtitles/0.srt?file_id=1&original=1", forced: false },
  { track_id: "emb-1", combined_index: 1, source: "embedded", codec: "hdmv_pgs_subtitle", language: "en", delivery: "sidecar", url: "/stream/s/subtitles/1.sup?file_id=1", forced: false },
  { track_id: "emb-2", combined_index: 2, source: "embedded", codec: "dvd_subtitle", language: "fr", delivery: "burn_in_only", forced: false },
  { track_id: "emb-3", combined_index: 3, source: "embedded", codec: "ass", language: "fr", label: "Signs", delivery: "sidecar", url: "/stream/s/subtitles/3.ass?file_id=1", forced: true },
  { track_id: "emb-4", combined_index: 4, source: "embedded", codec: "subrip", language: "fr", delivery: "sidecar", url: "/stream/s/subtitles/4.vtt?file_id=1", forced: false, hearing_impaired: true },
];

test("searchableTracks keeps text tracks that have an address", () => {
  const tracks = searchableTracks(INVENTORY);
  assert.deepEqual(
    tracks.map((track) => [track.id, track.label, track.url]),
    [
      ["ext-0", "English", "/api/v2/stream/s/subtitles/0.vtt?file_id=1"],
      ["emb-3", "Signs (fr) forced", "/api/v2/stream/s/subtitles/3.vtt?file_id=1"],
      ["emb-4", "fr SDH", "/api/v2/stream/s/subtitles/4.vtt?file_id=1"],
    ],
  );
  assert.deepEqual(searchableTracks(undefined), []);
});

test("preferredTrack: the one shown, else the viewer's language, else the first full track", () => {
  const tracks = searchableTracks(INVENTORY);
  assert.equal(preferredTrack(tracks, "emb-4", ["en-US"]), 2);
  assert.equal(preferredTrack(tracks, undefined, ["fr-FR", "en"]), 2, "the forced French track is passed over");
  assert.equal(preferredTrack(tracks, "emb-1", ["de"]), 0);
  assert.equal(preferredTrack(tracks.slice(1, 2), undefined, ["de"]), 0, "a forced track is better than none");
  assert.equal(preferredTrack([], undefined, ["en"]), -1);
});

test("seekBarX presses the last whole pixel that is not after the target", () => {
  const bar = { left: 39.5, width: 1361 };
  const duration = 6780; // 1 h 53 min: about five seconds a pixel
  for (const target of [0, 1, 17.3, 1020, 3390, 6779, 6780]) {
    const x = seekBarX(bar, duration, target);
    assert.ok(Number.isInteger(x), "a whole pixel");
    const lands = seekBarTime(bar, duration, x);
    assert.ok(lands <= target + 1e-9 || x === Math.ceil(bar.left), `press at ${x} lands on ${lands}, after ${target}`);
    assert.ok(target - lands < duration / bar.width + 1e-9 || x === Math.ceil(bar.left), `press at ${x} lands on ${lands}, more than a pixel before ${target}`);
  }
  assert.equal(seekBarX(bar, 0, 10), 40);
  assert.equal(seekBarX(bar, duration, -5), 40);
});
