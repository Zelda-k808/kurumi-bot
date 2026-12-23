/* ───────────── Last.fm API Client (Read + OAuth + Scrobble + Love) ───────────── */

const crypto = require("crypto");

const API_BASE = "https://ws.audioscrobbler.com/2.0/";

function getApiKey() {
  return (process.env.LASTFM_API_KEY || "").trim();
}

function getApiSecret() {
  return (process.env.LASTFM_API_SECRET || "").trim();
}

function isConfigured() {
  return Boolean(getApiKey());
}

function isWriteConfigured() {
  return Boolean(getApiKey() && getApiSecret());
}

/**
 * Compute Last.fm api_sig (MD5 of alphabetically sorted key+value pairs + secret).
 * Per Last.fm docs: exclude `format` and `callback` parameters.
 */
function signParams(params) {
  const secret = getApiSecret();
  if (!secret) throw new Error("LASTFM_API_SECRET is not configured.");
  const keys = Object.keys(params)
    .filter((k) => k !== "format" && k !== "callback" && params[k] !== undefined && params[k] !== null)
    .sort();
  const base = keys.map((k) => `${k}${params[k]}`).join("") + secret;
  return crypto.createHash("md5").update(base, "utf8").digest("hex");
}

function pickImage(images) {
  if (!Array.isArray(images)) return null;
  const order = ["mega", "extralarge", "large", "medium", "small"];
  for (const size of order) {
    const found = images.find((i) => i.size === size && i["#text"]);
    if (found && found["#text"] && !found["#text"].includes("2a96cbd8b46e442fc41c2b86b821562f")) {
      return found["#text"];
    }
  }
  return null;
}

async function apiGet(params) {
  const key = getApiKey();
  if (!key) throw new Error("Last.fm API key is not configured (set LASTFM_API_KEY in .env).");

  const qs = new URLSearchParams({
    ...params,
    api_key: key,
    format: "json",
  });
  const res = await fetch(`${API_BASE}?${qs.toString()}`, {
    headers: { "User-Agent": "KurumiBot/1.0" },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) {
    const msg = data.message || `HTTP ${res.status}`;
    const err = new Error(`Last.fm error: ${msg}`);
    err.code = data.error || res.status;
    throw err;
  }
  return data;
}

async function apiSignedPost(params) {
  const key = getApiKey();
  if (!key || !getApiSecret()) {
    throw new Error("Last.fm write API not configured (set LASTFM_API_KEY and LASTFM_API_SECRET in .env).");
  }
  const full = { ...params, api_key: key };
  const sig = signParams(full);
  const body = new URLSearchParams({ ...full, api_sig: sig, format: "json" });

  const res = await fetch(API_BASE, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": "KurumiBot/1.0",
    },
    body: body.toString(),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) {
    const msg = data.message || `HTTP ${res.status}`;
    const err = new Error(`Last.fm error: ${msg}`);
    err.code = data.error || res.status;
    throw err;
  }
  return data;
}

/* ───────────── Auth ───────────── */

function getAuthUrl(callbackUrl = null) {
  const key = getApiKey();
  if (!key) return null;
  let url = `https://www.last.fm/api/auth/?api_key=${encodeURIComponent(key)}`;
  if (callbackUrl) url += `&cb=${encodeURIComponent(callbackUrl)}`;
  return url;
}

async function getToken() {
  const data = await apiSignedPost({ method: "auth.getToken" });
  return data.token;
}

function getTokenAuthUrl(token) {
  const key = getApiKey();
  if (!key || !token) return null;
  return `https://www.last.fm/api/auth/?api_key=${encodeURIComponent(key)}&token=${encodeURIComponent(token)}`;
}

async function getSession(token) {
  const data = await apiSignedPost({ method: "auth.getSession", token });
  if (!data.session?.key) throw new Error("Failed to get Last.fm session key.");
  return { name: data.session.name, key: data.session.key };
}

/* ───────────── Read Endpoints ───────────── */

async function getUserInfo(username) {
  const data = await apiGet({ method: "user.getInfo", user: username });
  const u = data.user;
  if (!u) return null;
  return {
    name: u.name,
    realname: u.realname || "",
    url: u.url,
    country: u.country || "",
    playcount: Number(u.playcount || 0),
    artistCount: Number(u.artist_count || 0),
    albumCount: Number(u.album_count || 0),
    trackCount: Number(u.track_count || 0),
    registered: Number(u.registered?.unixtime || 0),
    imageUrl: pickImage(u.image),
  };
}

async function getRecentTracks(username, opts = {}) {
  const params = {
    method: "user.getRecentTracks",
    user: username,
    limit: String(Math.min(200, Math.max(1, opts.limit || 50))),
    page: String(Math.max(1, opts.page || 1)),
    extended: opts.extended ? "1" : "0",
  };
  if (opts.from) params.from = String(Math.floor(opts.from));
  if (opts.to) params.to = String(Math.floor(opts.to));

  const data = await apiGet(params);
  const rt = data.recenttracks;
  if (!rt) return { tracks: [], attr: { total: 0, page: 1, totalPages: 1 } };

  const rawList = Array.isArray(rt.track) ? rt.track : rt.track ? [rt.track] : [];
  const tracks = rawList.map((t) => ({
    artist: typeof t.artist === "string" ? t.artist : (t.artist?.["#text"] || t.artist?.name || "Unknown"),
    track: t.name || "Unknown",
    album: t.album?.["#text"] || "",
    url: t.url || null,
    imageUrl: pickImage(t.image),
    loved: t.loved === "1",
    nowPlaying: t["@attr"]?.nowplaying === "true",
    playedAt: Number(t.date?.uts || 0),
  }));

  const attr = rt["@attr"] || {};
  return {
    tracks,
    attr: {
      total: Number(attr.total || tracks.length),
      page: Number(attr.page || 1),
      totalPages: Number(attr.totalPages || 1),
    },
  };
}

async function getTopArtists(username, period = "overall", limit = 15) {
  const data = await apiGet({
    method: "user.getTopArtists",
    user: username,
    period,
    limit: String(limit),
  });
  const list = data.topartists?.artist || [];
  return (Array.isArray(list) ? list : [list]).map((a) => ({
    name: a.name,
    plays: Number(a.playcount || 0),
    url: a.url,
    imageUrl: pickImage(a.image),
  }));
}

async function getTopAlbums(username, period = "overall", limit = 15) {
  const data = await apiGet({
    method: "user.getTopAlbums",
    user: username,
    period,
    limit: String(limit),
  });
  const list = data.topalbums?.album || [];
  return (Array.isArray(list) ? list : [list]).map((a) => ({
    name: a.name,
    artist: a.artist?.name || "",
    plays: Number(a.playcount || 0),
    url: a.url,
    imageUrl: pickImage(a.image),
  }));
}

async function getTopTracks(username, period = "overall", limit = 15) {
  const data = await apiGet({
    method: "user.getTopTracks",
    user: username,
    period,
    limit: String(limit),
  });
  const list = data.toptracks?.track || [];
  return (Array.isArray(list) ? list : [list]).map((t) => ({
    name: t.name,
    artist: t.artist?.name || "",
    plays: Number(t.playcount || 0),
    url: t.url,
    imageUrl: pickImage(t.image),
  }));
}

async function getArtistInfo(artist, username = null) {
  const params = { method: "artist.getInfo", artist, autocorrect: "1" };
  if (username) params.username = username;
  const data = await apiGet(params);
  const a = data.artist;
  if (!a) return null;
  const bio = (a.bio?.summary || "").replace(/<a[^>]*>.*?<\/a>/gi, "").trim();
  return {
    name: a.name,
    url: a.url,
    listeners: Number(a.stats?.listeners || 0),
    playcount: Number(a.stats?.playcount || 0),
    userPlaycount: a.stats?.userplaycount !== undefined ? Number(a.stats.userplaycount) : null,
    tags: (a.tags?.tag || []).map((t) => t.name).filter(Boolean),
    bio: bio.slice(0, 500),
    similar: (a.similar?.artist || []).map((s) => s.name).slice(0, 5),
    imageUrl: pickImage(a.image),
  };
}

async function getAlbumInfo(artist, album, username = null) {
  const params = { method: "album.getInfo", artist, album, autocorrect: "1" };
  if (username) params.username = username;
  const data = await apiGet(params);
  const a = data.album;
  if (!a) return null;
  const rawTracks = a.tracks?.track || [];
  return {
    name: a.name,
    artist: a.artist,
    url: a.url,
    listeners: Number(a.listeners || 0),
    playcount: Number(a.playcount || 0),
    userPlaycount: a.userplaycount !== undefined ? Number(a.userplaycount) : null,
    tags: (a.tags?.tag || []).map((t) => t.name).filter(Boolean),
    tracks: (Array.isArray(rawTracks) ? rawTracks : [rawTracks]).map((t) => t.name),
    imageUrl: pickImage(a.image),
  };
}

async function getTrackInfo(artist, track, username = null) {
  const params = { method: "track.getInfo", artist, track, autocorrect: "1" };
  if (username) params.username = username;
  const data = await apiGet(params);
  const t = data.track;
  if (!t) return null;
  return {
    name: t.name,
    artist: t.artist?.name || artist,
    album: t.album?.title || "",
    url: t.url,
    durationMs: Number(t.duration || 0),
    listeners: Number(t.listeners || 0),
    playcount: Number(t.playcount || 0),
    userPlaycount: t.userplaycount !== undefined ? Number(t.userplaycount) : null,
    userLoved: t.userloved === "1",
    tags: (t.toptags?.tag || []).map((g) => g.name).filter(Boolean),
    imageUrl: pickImage(t.album?.image),
  };
}

async function getFriends(username, limit = 25) {
  const data = await apiGet({ method: "user.getFriends", user: username, limit: String(limit) });
  const list = data.friends?.user || [];
  return (Array.isArray(list) ? list : [list]).map((u) => ({
    name: u.name,
    url: u.url,
    playcount: Number(u.playcount || 0),
  }));
}

/* ───────────── Write Endpoints (Scrobble / Now Playing / Love) ───────────── */

async function scrobble({ artist, track, album = "", timestamp = null, durationSec = 0, sk }) {
  if (!sk) throw new Error("No Last.fm session key — connect with `kuru login` first.");
  const params = {
    method: "track.scrobble",
    "artist[0]": artist,
    "track[0]": track,
    "timestamp[0]": String(Math.floor(timestamp || Date.now() / 1000)),
    sk,
  };
  if (album) params["album[0]"] = album;
  if (durationSec > 0) params["duration[0]"] = String(Math.floor(durationSec));
  return apiSignedPost(params);
}

async function updateNowPlaying({ artist, track, album = "", durationSec = 0, sk }) {
  if (!sk) return null;
  const params = {
    method: "track.updateNowPlaying",
    artist,
    track,
    sk,
  };
  if (album) params.album = album;
  if (durationSec > 0) params.duration = String(Math.floor(durationSec));
  return apiSignedPost(params);
}

async function loveTrack({ artist, track, sk }) {
  if (!sk) throw new Error("No Last.fm session key — connect with `kuru login` first.");
  return apiSignedPost({ method: "track.love", artist, track, sk });
}

async function unloveTrack({ artist, track, sk }) {
  if (!sk) throw new Error("No Last.fm session key — connect with `kuru login` first.");
  return apiSignedPost({ method: "track.unlove", artist, track, sk });
}

module.exports = {
  isConfigured,
  isWriteConfigured,
  getAuthUrl,
  getToken,
  getTokenAuthUrl,
  getSession,
  getUserInfo,
  getRecentTracks,
  getTopArtists,
  getTopAlbums,
  getTopTracks,
  getArtistInfo,
  getAlbumInfo,
  getTrackInfo,
  getFriends,
  scrobble,
  updateNowPlaying,
  loveTrack,
  unloveTrack,
};
