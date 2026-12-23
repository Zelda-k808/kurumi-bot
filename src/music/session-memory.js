/* Lightweight live memory of music/voice — in-process, throttled file persist. */

const fs = require("fs");
const path = require("path");

const STORE_PATH = path.join(__dirname, "..", "..", "data", "music-sessions.json");
const PERSIST_MS = 2000;
const MAX_QUEUE = 40;

/** @type {Map<string, object>} */
const sessions = new Map();
let persistTimer = null;
let loaded = false;

function load() {
  if (loaded) return;
  loaded = true;
  try {
    const raw = fs.readFileSync(STORE_PATH, "utf8");
    const obj = JSON.parse(raw);
    if (obj && typeof obj === "object") {
      for (const [gid, snap] of Object.entries(obj)) {
        if (snap && typeof snap === "object") sessions.set(gid, snap);
      }
    }
  } catch (_) {}
}

function persistSoon() {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    try {
      const dir = path.dirname(STORE_PATH);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const obj = Object.fromEntries(sessions);
      fs.writeFileSync(STORE_PATH, JSON.stringify(obj), "utf8");
    } catch (err) {
      console.warn("[music] session persist failed:", err.message || err);
    }
  }, PERSIST_MS);
}

function slimTrack(t) {
  if (!t) return null;
  return {
    encoded: t.encoded,
    title: t.title,
    author: t.author,
    duration: t.duration,
    uri: t.uri,
    artworkUrl: t.artworkUrl,
    sourceName: t.sourceName,
    isStream: t.isStream,
    requesterId: t.requesterId,
    requesterName: t.requesterName,
  };
}

/**
 * @param {import("./queue-manager").GuildQueue} q
 * @param {string} event
 * @param {object} [extra]
 */
function remember(q, event, extra = {}) {
  if (!q) return;
  load();
  const snap = {
    guildId: q.guildId,
    textChannelId: q.textChannelId,
    voiceChannelId: q.voiceChannelId,
    volume: q.volume,
    paused: q.paused,
    loop: q.loop,
    stay247: q.stay247,
    lastPositionMs: q.lastPositionMs || 0,
    current: slimTrack(q.current),
    previous: slimTrack(q.previous),
    tracks: (q.tracks || []).slice(0, MAX_QUEUE).map(slimTrack),
    lastEvent: event,
    lastEventAt: Date.now(),
    ...extra,
  };
  sessions.set(q.guildId, snap);
  persistSoon();
}

function get(guildId) {
  load();
  return sessions.get(guildId) || null;
}

function clear(guildId) {
  load();
  sessions.delete(guildId);
  persistSoon();
}

/**
 * Returns all saved sessions that had an active track — useful for startup restore.
 * Marks each returned session with restoreAttemptAt so we don't restore twice.
 * @returns {object[]}
 */
function restoreAll() {
  load();
  const results = [];
  for (const [guildId, snap] of sessions) {
    if (!snap.current?.encoded) continue;
    // Only attempt restore once per boot
    if (snap._restoredThisBoot) continue;
    snap._restoredThisBoot = true;
    snap.lastEvent = "pre_restore";
    results.push({ guildId, snap });
  }
  return results;
}

function ago(ms) {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 5) return "just now";
  if (s < 60) return `${s}s ago`;
  return `${Math.round(s / 60)}m ago`;
}

function chatLine(guildId) {
  const s = get(guildId);
  if (!s || !s.lastEvent) return "";
  const parts = [`Live session: last voice event was "${s.lastEvent}" (${ago(s.lastEventAt)}).`];
  if (s.current?.title) {
    const pos = Math.floor((s.lastPositionMs || 0) / 1000);
    parts.push(`Playing "${s.current.title}" around ${pos}s.`);
  }
  if (s.voiceChannelId) parts.push("I have a remembered voice channel to return to.");
  const queued = s.tracks?.length || 0;
  if (queued) parts.push(`Queue still holds ${queued} more track(s).`);
  return parts.join(" ");
}

module.exports = { remember, get, clear, chatLine, load, restoreAll };
