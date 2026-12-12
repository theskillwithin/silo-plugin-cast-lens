// Dialogue search: reading a subtitle track and finding lines in it.
// Pure functions, so they run the same in the page and under node:test.

// Tracks that are pictures of text, which cannot be searched.
const IMAGE_CODECS = new Set([
  "pgs",
  "pgssub",
  "hdmv_pgs_subtitle",
  "dvd_subtitle",
  "dvdsub",
  "vobsub",
  "dvb_subtitle",
  "dvbsub",
  "dvb_teletext",
  "xsub",
]);

// The tracks of a playback plan's subtitle inventory that can be searched,
// each with the address of its whole text as WebVTT.
export function searchableTracks(inventory) {
  const tracks = [];
  for (const item of inventory || []) {
    if (!item || !item.url || item.delivery !== "sidecar") continue;
    if (IMAGE_CODECS.has(String(item.codec || "").toLowerCase())) continue;
    tracks.push({
      id: item.track_id || String(item.combined_index),
      label: trackLabel(item),
      language: String(item.language || "").toLowerCase(),
      forced: Boolean(item.forced),
      url: vttUrl(item.url),
    });
  }
  return tracks;
}

function trackLabel(item) {
  const parts = [item.label || item.language || "Subtitles"];
  if (item.label && item.language && !item.label.toLowerCase().includes(item.language.toLowerCase())) {
    parts.push(`(${item.language})`);
  }
  if (item.forced) parts.push("forced");
  if (item.hearing_impaired) parts.push("SDH");
  return parts.join(" ");
}

// The plan gives each track's address in the format the player wants (.srt,
// .ass, .vtt), relative to the API. Ask for the same track as WebVTT.
export function vttUrl(url) {
  const [path, query = ""] = String(url).split("?");
  const params = new URLSearchParams(query);
  params.delete("original"); // "the file as it is", which only .srt takes
  const rest = params.toString();
  const base = path.startsWith("/api/") ? path : `/api/v2${path.startsWith("/") ? "" : "/"}${path}`;
  return `${base.replace(/\.(srt|ass|ssa|vtt)$/i, "")}.vtt${rest ? `?${rest}` : ""}`;
}

// Which track to search first: the one being shown, else one in the viewer's
// language that is not a forced (signs only) track, else the first.
export function preferredTrack(tracks, selectedId, languages = []) {
  if (!tracks.length) return -1;
  const shown = tracks.findIndex((track) => track.id === selectedId);
  if (shown >= 0) return shown;
  const short = (code) => String(code).toLowerCase().slice(0, 2);
  for (const language of languages) {
    const match = tracks.findIndex((track) => !track.forced && track.language && short(track.language) === short(language));
    if (match >= 0) return match;
  }
  const full = tracks.findIndex((track) => !track.forced);
  return full >= 0 ? full : 0;
}

const ENTITIES = { amp: "&", lt: "<", gt: ">", nbsp: " ", quot: '"', apos: "'", lrm: "", rlm: "" };

function seconds(hours, minutes, secs, fraction) {
  return (Number(hours) || 0) * 3600 + Number(minutes) * 60 + Number(secs) + Number(`0.${fraction || 0}`);
}

const TIMING = /(?:(\d+):)?(\d{1,2}):(\d{2})(?:[.,](\d{1,3}))?\s*-->\s*(?:(\d+):)?(\d{1,2}):(\d{2})(?:[.,](\d{1,3}))?/;

// Reads WebVTT or SubRip text into [{start, end, text}], in order. Markup
// and positioning are dropped, and a line shown twice in a row is kept once.
export function parseCues(source) {
  const cues = [];
  for (const block of String(source).replace(/\r\n?/g, "\n").split(/\n{2,}/)) {
    const lines = block.split("\n");
    const at = lines.findIndex((line) => line.includes("-->"));
    if (at < 0) continue;
    const timing = lines[at].match(TIMING);
    if (!timing) continue;
    const text = lines
      .slice(at + 1)
      .join(" ")
      .replace(/<[^>]*>/g, "") // <i>, <c.colour>, <00:01.000>
      .replace(/\{[^}]*\}/g, "") // {\an8} and other ASS overrides
      .replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (whole, name) => {
        if (name[0] !== "#") return name.toLowerCase() in ENTITIES ? ENTITIES[name.toLowerCase()] : whole;
        const code = name[1].toLowerCase() === "x" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
        return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
      })
      .replace(/\s+/g, " ")
      .trim();
    if (!text) continue;
    const start = seconds(timing[1], timing[2], timing[3], timing[4]);
    const end = seconds(timing[5], timing[6], timing[7], timing[8]);
    cues.push({ start, end: Math.max(end, start), text });
  }
  cues.sort((a, b) => a.start - b.start);
  const kept = [];
  for (const cue of cues) {
    const last = kept[kept.length - 1];
    if (last && last.text === cue.text && cue.start - last.end < 0.5) {
      last.end = Math.max(last.end, cue.end);
    } else {
      kept.push(cue);
    }
  }
  return kept;
}

// Lower case, without accents or punctuation, single spaces: so "Megève?"
// is found by "megeve".
export function fold(text) {
  return String(text)
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

// The cues that match a query, best first: the exact phrase, then a phrase
// that runs across two consecutive cues, then every word in any order.
// Returns indexes into cues, in the film's order within each group.
export function searchCues(cues, query, limit = 100) {
  const wanted = fold(query);
  if (!wanted) return [];
  const folded = cues.map((cue) => fold(cue.text));
  const words = wanted.split(" ");
  const phrase = [];
  const across = [];
  const loose = [];
  for (let i = 0; i < cues.length; i++) {
    if (folded[i].includes(wanted)) {
      phrase.push(i);
    } else if (i + 1 < cues.length && !folded[i + 1].includes(wanted) && `${folded[i]} ${folded[i + 1]}`.includes(wanted)) {
      across.push(i);
    } else if (words.length > 1 && words.every((word) => folded[i].includes(word))) {
      loose.push(i);
    }
  }
  return [...phrase, ...across, ...loose].slice(0, limit);
}

// The cues around a moment, for showing what was just said: indexes from a
// few lines before it to some after.
export function cuesAround(cues, time, before = 6, after = 40) {
  let at = cues.findIndex((cue) => cue.end >= time);
  if (at < 0) at = cues.length;
  const from = Math.max(0, at - before);
  const indexes = [];
  for (let i = from; i < Math.min(cues.length, at + after); i++) indexes.push(i);
  return indexes;
}

// The parts of a line to show, with the query's words marked:
// [{text, hit}]. Works on the line as written, so accents and case stay.
export function highlight(text, query) {
  const words = fold(query).split(" ").filter(Boolean);
  if (!words.length) return [{ text, hit: false }];
  // A folded letter matches itself with or without an accent.
  const letters = (word) => [...word].map((ch) => `${ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\p{M}*`).join("");
  const plain = text.normalize("NFD");
  // Mark the phrase where the line has it, else each of its words.
  const phrase = words.map(letters).join("[^\\p{L}\\p{N}]+");
  const pattern = new RegExp(phrase, "iu").test(plain) ? phrase : words.map(letters).join("|");
  const parts = [];
  const finder = new RegExp(pattern, "giu");
  let from = 0;
  for (let match = finder.exec(plain); match; match = finder.exec(plain)) {
    if (!match[0]) {
      finder.lastIndex++;
      continue;
    }
    if (match.index > from) parts.push({ text: plain.slice(from, match.index).normalize("NFC"), hit: false });
    parts.push({ text: match[0].normalize("NFC"), hit: true });
    from = match.index + match[0].length;
  }
  if (from < plain.length) parts.push({ text: plain.slice(from).normalize("NFC"), hit: false });
  return parts;
}

// 75 -> "1:15", 3725 -> "1:02:05".
export function clock(time) {
  const total = Math.max(0, Math.floor(time));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

// Where on the player's seek bar to press to land on a time: the whole
// pixel whose time is the latest one not after the target, so a jump never
// overshoots a line. bar is {left, width} in CSS pixels; the answer is a
// clientX, which mouse events carry as a whole number.
export function seekBarX(bar, duration, time) {
  const first = Math.ceil(bar.left);
  if (!(duration > 0) || !(bar.width > 0)) return first;
  const fraction = Math.max(0, Math.min(1, time / duration));
  return Math.max(first, Math.floor(bar.left + fraction * bar.width));
}

// The time the seek bar gives for a press at clientX (what the player
// computes), to know how close seekBarX will land.
export function seekBarTime(bar, duration, clientX) {
  if (!(bar.width > 0)) return 0;
  return Math.max(0, Math.min(1, (clientX - bar.left) / bar.width)) * duration;
}
