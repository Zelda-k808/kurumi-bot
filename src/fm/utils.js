/* ───────────── FM Utilities: normalization, formatting, period parsing ───────────── */

/**
 * Normalize an artist, track, or album name for case-insensitive grouping.
 * Keeps Unicode letters/numbers, strips extra whitespace and punctuation noise.
 */
function normalizeKey(str) {
  return String(str || "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2010-\u2015]/g, "-")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Build a deterministic dedupe key using a 60-second time bucket so importing
 * overlapping Last.fm / Spotify / .fmbot / Apple Music histories never duplicates plays.
 */
function makeDedupeKey(artist, track, playedAtSec) {
  const ak = normalizeKey(artist);
  const tk = normalizeKey(track);
  const bucket = Math.floor(Number(playedAtSec || 0) / 60);
  return `${ak}|${tk}|${bucket}`;
}

/**
 * Parse a user-supplied time period string into { key, label, seconds, lastfmPeriod }.
 */
function parsePeriod(input) {
  const raw = String(input || "").toLowerCase().trim().replace(/\s+/g, "");
  const map = [
    { match: /^(7d|7day|7days|w|1w|week|weekly)$/, key: "7day", label: "Last 7 Days", seconds: 7 * 86400, lastfmPeriod: "7day" },
    { match: /^(30d|1m|1month|month|monthly|m)$/, key: "1month", label: "Last 30 Days", seconds: 30 * 86400, lastfmPeriod: "1month" },
    { match: /^(90d|3m|3month|3months|quarter|q)$/, key: "3month", label: "Last 3 Months", seconds: 90 * 86400, lastfmPeriod: "3month" },
    { match: /^(180d|6m|6month|6months|half|halfyear)$/, key: "6month", label: "Last 6 Months", seconds: 180 * 86400, lastfmPeriod: "6month" },
    { match: /^(365d|12m|12month|12months|1y|y|year|yearly)$/, key: "12month", label: "Last 12 Months", seconds: 365 * 86400, lastfmPeriod: "12month" },
    { match: /^(all|alltime|overall|lifetime|a|ever)$/, key: "overall", label: "All Time", seconds: 0, lastfmPeriod: "overall" },
  ];
  for (const item of map) {
    if (item.match.test(raw)) return item;
  }
  return map[5]; // default overall
}

/** Format integer with commas: 12345 -> "12,345" */
function fmtNum(n) {
  const v = Number(n || 0);
  return Number.isFinite(v) ? v.toLocaleString("en-US") : "0";
}

/** Format duration in milliseconds to "3:45" or "1:02:10" */
function fmtMs(ms) {
  const totalSec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return `${m}:${String(s).padStart(2, "0")}`;
}

/** Format listening hours/minutes from milliseconds. */
function fmtListeningTime(ms) {
  const totalMin = Math.max(0, Math.floor((Number(ms) || 0) / 60000));
  if (totalMin < 60) return `${totalMin}m`;
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h < 48) return `${h}h ${m}m`;
  const d = Math.floor(h / 24);
  const rh = h % 24;
  return `${d}d ${rh}h`;
}

/** Relative Discord timestamp `<t:unix:R>` */
function discordRelTime(unixSec) {
  const t = Math.floor(Number(unixSec) || 0);
  return t > 0 ? `<t:${t}:R>` : "unknown";
}

/** Full Discord date `<t:unix:D>` */
function discordDate(unixSec) {
  const t = Math.floor(Number(unixSec) || 0);
  return t > 0 ? `<t:${t}:D>` : "unknown";
}

/** Render a compact Unicode bar of width `len` for value/max. */
function bar(value, max, len = 10) {
  const safeMax = Math.max(1, Number(max) || 1);
  const ratio = Math.max(0, Math.min(1, (Number(value) || 0) / safeMax));
  const filled = Math.round(ratio * len);
  return "█".repeat(filled) + "░".repeat(len - filled);
}

/** Truncate text safely for Discord embeds/fields. */
function trunc(str, maxLen = 60) {
  const s = String(str || "");
  if (s.length <= maxLen) return s;
  return s.slice(0, Math.max(1, maxLen - 1)) + "…";
}

/** Clean track title parsed from YouTube/Lavalink noise when auto-scrobbling. */
function cleanTrackMetadata(rawTitle, rawAuthor) {
  let title = String(rawTitle || "").trim();
  let artist = String(rawAuthor || "").trim();

  // Strip common YouTube channel suffixes like " - Topic", "VEVO", "Official"
  artist = artist
    .replace(/\s*-\s*topic$/i, "")
    .replace(/\s*official(\s*(channel|music|audio|artist))?$/i, "")
    .replace(/vevo$/i, "")
    .trim();

  // If title itself is "Artist - Track (Official Video)", split it when artist looks generic
  const cleanedTitle = title
    .replace(/\s*[\(\[](official\s*(music\s*)?video|official\s*audio|lyric\s*video|lyrics?|mv|hd|4k|hq|visualizer|audio)[\)\]]/gi, "")
    .replace(/\s*\|.*$/, "")
    .trim();

  const dashMatch = cleanedTitle.match(/^(.+?)\s+[-–—]\s+(.+)$/);
  if (dashMatch) {
    const [, left, right] = dashMatch;
    // Prefer split if raw author is blank, generic, or matches left (ignoring spaces for VEVO channel names)
    const aNorm = normalizeKey(artist);
    const lNorm = normalizeKey(left);
    const aCompact = aNorm.replace(/\s+/g, "");
    const lCompact = lNorm.replace(/\s+/g, "");
    if (!artist || aNorm === "unknown" || aNorm === "various artists" || aCompact.includes(lCompact) || lCompact.includes(aCompact) || artist.length > 35) {
      artist = left.trim();
      title = right.trim();
    } else {
      title = cleanedTitle;
    }
  } else {
    title = cleanedTitle;
  }

  return {
    artist: artist || "Unknown Artist",
    track: title || rawTitle || "Unknown Track",
  };
}

/** Escape markdown links safely. */
function safeUrl(u) {
  if (!u || typeof u !== "string") return null;
  if (!/^https?:\/\//i.test(u)) return null;
  return u.replace(/[()<>]/g, (ch) => encodeURIComponent(ch));
}

/** Format a Last.fm / Spotify search URL for a track/artist. */
function lastfmArtistUrl(artist) {
  return `https://www.last.fm/music/${encodeURIComponent(artist || "")}`;
}

function lastfmTrackUrl(artist, track) {
  return `https://www.last.fm/music/${encodeURIComponent(artist || "")}/_/${encodeURIComponent(track || "")}`;
}

function lastfmAlbumUrl(artist, album) {
  return `https://www.last.fm/music/${encodeURIComponent(artist || "")}/${encodeURIComponent(album || "")}`;
}

/** Extract user ID from mention `<@123456>` or raw snowflake. */
function parseUserId(token) {
  if (!token) return null;
  const m = String(token).match(/^<@!?(\d{17,20})>$/) || String(token).match(/^(\d{17,20})$/);
  return m ? m[1] : null;
}

/** Split an "Artist | Track | Album" or "Artist - Track" string. */
function parseArtistTrackInput(raw) {
  const s = String(raw || "").trim();
  if (!s) return null;
  if (s.includes("|")) {
    const parts = s.split("|").map((x) => x.trim()).filter(Boolean);
    if (parts.length < 2) return null;
    return { artist: parts[0], track: parts[1], album: parts[2] || "" };
  }
  const dash = s.match(/^(.+?)\s+[-–—]\s+(.+)$/);
  if (dash) {
    return { artist: dash[1].trim(), track: dash[2].trim(), album: "" };
  }
  return null;
}

/** Parse a "YYYY-MM-DD" or ISO date or unix timestamp string to unix seconds. */
function parseAnyTimestamp(val) {
  if (val === null || val === undefined || val === "") return 0;
  if (typeof val === "number" && Number.isFinite(val)) {
    // Heuristic: > 1e12 is milliseconds
    return val > 1e12 ? Math.floor(val / 1000) : Math.floor(val);
  }
  const s = String(val).trim();
  if (/^\d{10}$/.test(s)) return parseInt(s, 10);
  if (/^\d{13}$/.test(s)) return Math.floor(parseInt(s, 10) / 1000);
  const parsed = Date.parse(s);
  if (Number.isFinite(parsed)) return Math.floor(parsed / 1000);
  return 0;
}

/** Pretty source label. */
function sourceLabel(src) {
  const labels = {
    bot: "Kurumi VC",
    other_bot: "Other Music Bot",
    lastfm: "Last.fm",
    fmbot: ".fmbot Export",
    spotify: "Spotify Import",
    spotify_live: "Spotify Live",
    spotify_poll: "Spotify Live",
    presence: "Discord Presence",
    applemusic: "Apple Music",
    listenbrainz: "ListenBrainz",
    csv: "CSV Import",
    json: "JSON Import",
  };
  return labels[src] || src || "Unknown";
}

/** Create a validated Discord Link button (returns null if URL is invalid). */
function safeLinkButton(label, url, emoji = null) {
  const safe = safeUrl(url);
  if (!safe || safe.length > 512) return null;
  try {
    const u = new URL(safe);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  } catch (_) {
    return null;
  }
  const { ButtonBuilder, ButtonStyle } = require("discord.js");
  const btn = new ButtonBuilder()
    .setStyle(ButtonStyle.Link)
    .setLabel(trunc(label, 80))
    .setURL(safe);
  if (emoji) btn.setEmoji(emoji);
  return btn;
}

/** Build a clean Spotify search URL (always works, even without API keys). */
function spotifySearchUrl(query, type = "track") {
  const clean = encodeURIComponent(String(query || "").trim());
  const validType = ["track", "album", "artist", "playlist"].includes(type) ? type : "track";
  return `https://open.spotify.com/search/${clean}/${validType}s`;
}

/** Build an Apple Music search URL. */
function appleMusicSearchUrl(query) {
  return `https://music.apple.com/search?term=${encodeURIComponent(String(query || "").trim())}`;
}

/** Build a YouTube Music search URL. */
function ytMusicSearchUrl(query) {
  return `https://music.youtube.com/search?q=${encodeURIComponent(String(query || "").trim())}`;
}

/** Build a standard status/error embed with optional link buttons. */
function makeEmbed({ title = null, description = "", color = 0xd51007, footer = null, author = null, thumbnail = null, fields = null, timestamp = null } = {}) {
  const { EmbedBuilder } = require("discord.js");
  const e = new EmbedBuilder().setColor(color);
  if (title) e.setTitle(trunc(title, 256));
  if (description) e.setDescription(trunc(description, 4096));
  if (footer) e.setFooter(typeof footer === "string" ? { text: trunc(footer, 2048) } : footer);
  if (author) e.setAuthor(author);
  if (thumbnail && safeUrl(thumbnail)) e.setThumbnail(thumbnail);
  if (Array.isArray(fields) && fields.length) e.addFields(fields);
  if (timestamp) e.setTimestamp(timestamp);
  return e;
}

/** Build ActionRow(s) from a list of buttons (filters nulls, chunks at 5 per row, max 5 rows). */
function makeButtonRows(buttons) {
  const { ActionRowBuilder } = require("discord.js");
  const valid = (buttons || []).filter(Boolean).slice(0, 25);
  const rows = [];
  for (let i = 0; i < valid.length; i += 5) {
    rows.push(new ActionRowBuilder().addComponents(...valid.slice(i, i + 5)));
  }
  return rows;
}

/** Build a Last.fm user profile URL. */
function lastfmUserUrl(username) {
  return `https://www.last.fm/user/${encodeURIComponent(String(username || "").trim())}`;
}

/** Build a Discogs user profile URL. */
function discogsUserUrl(username) {
  return `https://www.discogs.com/user/${encodeURIComponent(String(username || "").trim())}`;
}

/** Build a ListenBrainz user profile URL. */
function listenbrainzUserUrl(username) {
  return `https://listenbrainz.org/user/${encodeURIComponent(String(username || "").trim())}`;
}

module.exports = {
  normalizeKey,
  makeDedupeKey,
  parsePeriod,
  fmtNum,
  fmtMs,
  fmtListeningTime,
  discordRelTime,
  discordDate,
  bar,
  trunc,
  cleanTrackMetadata,
  safeUrl,
  safeLinkButton,
  spotifySearchUrl,
  appleMusicSearchUrl,
  ytMusicSearchUrl,
  makeEmbed,
  makeButtonRows,
  lastfmUserUrl,
  lastfmArtistUrl,
  lastfmTrackUrl,
  lastfmAlbumUrl,
  discogsUserUrl,
  listenbrainzUserUrl,
  parseUserId,
  parseArtistTrackInput,
  parseAnyTimestamp,
  sourceLabel,
};
