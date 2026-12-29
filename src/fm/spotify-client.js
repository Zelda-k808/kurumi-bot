/* ───────────── Spotify Client (OAuth Remote + Search + Recently-Played Polling) ───────────── */

const fmDb = require("./db");

const AUTH_BASE = "https://accounts.spotify.com";
const API_BASE = "https://api.spotify.com/v1";

const SCOPES = [
  "user-read-playback-state",
  "user-modify-playback-state",
  "user-read-currently-playing",
  "user-read-recently-played",
  "user-library-read",
].join(" ");

let appToken = null;
let appTokenExpiresAt = 0;
let appSearchBlockedUntil = 0;

function getClientId() {
  return (process.env.SPOTIFY_CLIENT_ID || "").trim();
}

function getClientSecret() {
  return (process.env.SPOTIFY_CLIENT_SECRET || "").trim();
}

function getRedirectUri() {
  const explicit = (process.env.SPOTIFY_REDIRECT_URI || "").trim();
  if (explicit) return explicit;
  const base = (process.env.PUBLIC_BASE_URL || process.env.RENDER_EXTERNAL_URL || "").trim().replace(/\/+$/, "");
  if (base) return `${base}/oauth/spotify/callback`;
  const port = process.env.ACTIVE_HTTP_PORT || process.env.PORT || process.env.OAUTH_PORT || "3000";
  return `http://127.0.0.1:${port}/oauth/spotify/callback`;
}

function isConfigured() {
  return Boolean(getClientId() && getClientSecret());
}

function basicAuthHeader() {
  return "Basic " + Buffer.from(`${getClientId()}:${getClientSecret()}`).toString("base64");
}

function getAuthorizeUrl(state) {
  if (!isConfigured()) return null;
  const qs = new URLSearchParams({
    client_id: getClientId(),
    response_type: "code",
    redirect_uri: getRedirectUri(),
    scope: SCOPES,
    state,
    show_dialog: "true",
  });
  return `${AUTH_BASE}/authorize?${qs.toString()}`;
}

async function exchangeCode(code) {
  const res = await fetch(`${AUTH_BASE}/api/token`, {
    method: "POST",
    headers: {
      Authorization: basicAuthHeader(),
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: getRedirectUri(),
    }).toString(),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new Error(data.error_description || data.error || `Spotify token exchange failed (${res.status})`);
  }
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresAt: Math.floor(Date.now() / 1000) + Number(data.expires_in || 3600) - 60,
  };
}

async function refreshUserToken(userId, refreshToken) {
  const res = await fetch(`${AUTH_BASE}/api/token`, {
    method: "POST",
    headers: {
      Authorization: basicAuthHeader(),
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    }).toString(),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new Error(data.error_description || data.error || `Spotify token refresh failed (${res.status})`);
  }
  const expiresAt = Math.floor(Date.now() / 1000) + Number(data.expires_in || 3600) - 60;
  await fmDb.updateFmUser(userId, {
    spotify_access_token: data.access_token,
    spotify_expires_at: expiresAt,
    ...(data.refresh_token ? { spotify_refresh_token: data.refresh_token } : {}),
  });
  return data.access_token;
}

async function getUserAccessToken(userId) {
  const u = await fmDb.getFmUser(userId);
  if (!u || !u.spotify_refresh_token) {
    throw new Error("Spotify is not connected. Run `/fmaccount spotify` or `kuru remote` to link your account.");
  }
  const now = Math.floor(Date.now() / 1000);
  if (u.spotify_access_token && Number(u.spotify_expires_at || 0) > now) {
    return u.spotify_access_token;
  }
  return refreshUserToken(userId, u.spotify_refresh_token);
}

async function getAppAccessToken() {
  const now = Math.floor(Date.now() / 1000);
  if (appToken && appTokenExpiresAt > now) return appToken;
  const res = await fetch(`${AUTH_BASE}/api/token`, {
    method: "POST",
    headers: {
      Authorization: basicAuthHeader(),
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new Error(data.error_description || "Spotify app token failed");
  }
  appToken = data.access_token;
  appTokenExpiresAt = now + Number(data.expires_in || 3600) - 60;
  return appToken;
}

async function userFetch(userId, endpoint, opts = {}) {
  const token = await getUserAccessToken(userId);
  const res = await fetch(`${API_BASE}${endpoint}`, {
    ...opts,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(opts.body ? { "Content-Type": "application/json" } : {}),
      ...(opts.headers || {}),
    },
  });
  if (res.status === 204) return null;
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (_) {}
  if (!res.ok) {
    const msg = data?.error?.message || `Spotify API error (${res.status})`;
    const err = new Error(msg);
    err.status = res.status;
    err.reason = data?.error?.reason;
    throw err;
  }
  return data;
}

async function getMe(accessToken) {
  const res = await fetch(`${API_BASE}/me`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error?.message || `Spotify /me failed (${res.status})`);
  return {
    id: data.id,
    displayName: data.display_name || data.id,
    product: data.product || "free",
  };
}

/* ───────────── Search (works with app token OR user token) ───────────── */

async function search(query, type = "track", limit = 5, userId = null) {
  let token = null;
  if (userId) {
    try { token = await getUserAccessToken(userId); } catch (_) {}
  }
  if (!token) {
    if (Date.now() < appSearchBlockedUntil) {
      const err = new Error("Spotify search unavailable (403 — app owner Premium required).");
      err.status = 403;
      throw err;
    }
    token = await getAppAccessToken();
  }

  const qs = new URLSearchParams({ q: query, type, limit: String(limit) });
  const res = await fetch(`${API_BASE}/search?${qs.toString()}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const text = await res.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch (_) {}
  if (!res.ok) {
    if (res.status === 403 && /premium/i.test(text)) {
      appSearchBlockedUntil = Date.now() + 10 * 60 * 1000;
      console.warn("[spotify] 403: app owner requires Spotify Premium — using MusicBrainz/Wikipedia/iTunes fallback for 10m.");
    }
    const err = new Error(data.error?.message || text.slice(0, 180) || `Spotify search failed (${res.status})`);
    err.status = res.status;
    throw err;
  }

  if (type === "track") {
    return (data.tracks?.items || []).map((t) => ({
      id: t.id || null,
      name: t.name,
      artist: (t.artists || []).map((a) => a.name).join(", "),
      primaryArtist: t.artists?.[0]?.name || "",
      primaryArtistId: t.artists?.[0]?.id || null,
      album: t.album?.name || "",
      albumId: t.album?.id || null,
      releaseDate: t.album?.release_date || "",
      explicit: !!t.explicit,
      popularity: Number(t.popularity || 0),
      trackNumber: Number(t.track_number || 0),
      discNumber: Number(t.disc_number || 0),
      uri: t.uri,
      url: t.external_urls?.spotify || null,
      durationMs: t.duration_ms || 0,
      imageUrl: t.album?.images?.[0]?.url || null,
    }));
  }
  if (type === "album") {
    return (data.albums?.items || []).map((a) => ({
      id: a.id || null,
      name: a.name,
      artist: (a.artists || []).map((x) => x.name).join(", "),
      primaryArtistId: a.artists?.[0]?.id || null,
      albumType: a.album_type || "album",
      uri: a.uri,
      url: a.external_urls?.spotify || null,
      releaseDate: a.release_date || "",
      totalTracks: a.total_tracks || 0,
      imageUrl: a.images?.[0]?.url || null,
    }));
  }
  if (type === "artist") {
    return (data.artists?.items || []).map((a) => ({
      id: a.id || null,
      name: a.name,
      uri: a.uri,
      url: a.external_urls?.spotify || null,
      genres: a.genres || [],
      followers: a.followers?.total || 0,
      popularity: a.popularity || 0,
      imageUrl: a.images?.[0]?.url || null,
    }));
  }
  return [];
}

async function getArtistDetails(artistId, userId = null) {
  if (!artistId || !isConfigured()) return null;
  let token = null;
  if (userId) {
    try { token = await getUserAccessToken(userId); } catch (_) {}
  }
  if (!token) token = await getAppAccessToken();
  const headers = { Authorization: `Bearer ${token}` };

  const [artistRes, topRes] = await Promise.all([
    fetch(`${API_BASE}/artists/${encodeURIComponent(artistId)}`, { headers }),
    fetch(`${API_BASE}/artists/${encodeURIComponent(artistId)}/top-tracks?market=US`, { headers }).catch(() => null),
  ]);
  if (!artistRes.ok) return null;
  const a = await artistRes.json().catch(() => null);
  if (!a) return null;
  let topTracks = [];
  if (topRes && topRes.ok) {
    const td = await topRes.json().catch(() => ({}));
    topTracks = (td.tracks || []).slice(0, 5).map((t) => ({
      name: t.name,
      album: t.album?.name || "",
      durationMs: t.duration_ms || 0,
      url: t.external_urls?.spotify || null,
    }));
  }
  return {
    id: a.id,
    name: a.name,
    url: a.external_urls?.spotify || null,
    genres: a.genres || [],
    followers: Number(a.followers?.total || 0),
    popularity: Number(a.popularity || 0),
    imageUrl: a.images?.[0]?.url || null,
    topTracks,
  };
}

async function getAlbumDetails(albumId, userId = null) {
  if (!albumId || !isConfigured()) return null;
  let token = null;
  if (userId) {
    try { token = await getUserAccessToken(userId); } catch (_) {}
  }
  if (!token) token = await getAppAccessToken();
  const res = await fetch(`${API_BASE}/albums/${encodeURIComponent(albumId)}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) return null;
  const a = await res.json().catch(() => null);
  if (!a) return null;
  return {
    id: a.id,
    name: a.name,
    artist: (a.artists || []).map((x) => x.name).join(", "),
    albumType: a.album_type || "album",
    releaseDate: a.release_date || "",
    label: a.label || "",
    popularity: Number(a.popularity || 0),
    totalTracks: Number(a.total_tracks || 0),
    url: a.external_urls?.spotify || null,
    imageUrl: a.images?.[0]?.url || null,
    tracks: (a.tracks?.items || []).map((t) => ({
      number: t.track_number || 0,
      name: t.name,
      durationMs: t.duration_ms || 0,
      explicit: !!t.explicit,
    })),
  };
}

/* ───────────── Remote Playback Controls (Spotify Premium) ───────────── */

async function getPlaybackState(userId) {
  return userFetch(userId, "/me/player");
}

async function getCurrentlyPlaying(userId) {
  const data = await userFetch(userId, "/me/player/currently-playing");
  if (!data || !data.item) return null;
  const item = data.item;
  return {
    isPlaying: !!data.is_playing,
    progressMs: data.progress_ms || 0,
    durationMs: item.duration_ms || 0,
    track: item.name,
    artist: (item.artists || []).map((a) => a.name).join(", "),
    primaryArtist: item.artists?.[0]?.name || "",
    primaryArtistId: item.artists?.[0]?.id || null,
    album: item.album?.name || "",
    albumId: item.album?.id || null,
    releaseDate: item.album?.release_date || "",
    explicit: !!item.explicit,
    popularity: Number(item.popularity || 0),
    uri: item.uri,
    trackId: item.id || null,
    url: item.external_urls?.spotify || null,
    imageUrl: item.album?.images?.[0]?.url || null,
  };
}

async function getDevices(userId) {
  const data = await userFetch(userId, "/me/player/devices");
  return data?.devices || [];
}

async function play(userId, opts = {}) {
  const body = {};
  if (opts.uri) {
    if (opts.uri.includes(":track:")) body.uris = [opts.uri];
    else body.context_uri = opts.uri;
  }
  const q = opts.deviceId ? `?device_id=${encodeURIComponent(opts.deviceId)}` : "";
  await userFetch(userId, `/me/player/play${q}`, {
    method: "PUT",
    body: Object.keys(body).length ? JSON.stringify(body) : undefined,
  });
}

async function pause(userId) {
  await userFetch(userId, "/me/player/pause", { method: "PUT" });
}

async function skip(userId) {
  await userFetch(userId, "/me/player/next", { method: "POST" });
}

async function previous(userId) {
  await userFetch(userId, "/me/player/previous", { method: "POST" });
}

async function queueTrack(userId, uri) {
  await userFetch(userId, `/me/player/queue?uri=${encodeURIComponent(uri)}`, { method: "POST" });
}

async function getRecentlyPlayed(userId, afterMs = 0, limit = 50) {
  const qs = new URLSearchParams({ limit: String(Math.min(50, limit)) });
  if (afterMs > 0) qs.set("after", String(Math.floor(afterMs)));
  const data = await userFetch(userId, `/me/player/recently-played?${qs.toString()}`);
  return (data?.items || []).map((it) => ({
    track: it.track?.name || "",
    artist: (it.track?.artists || []).map((a) => a.name).join(", "),
    album: it.track?.album?.name || "",
    durationMs: it.track?.duration_ms || 0,
    uri: it.track?.external_urls?.spotify || it.track?.uri || null,
    imageUrl: it.track?.album?.images?.[0]?.url || null,
    playedAtMs: Date.parse(it.played_at) || 0,
    playedAt: Math.floor((Date.parse(it.played_at) || 0) / 1000),
  })).filter((x) => x.track && x.artist && x.playedAt > 0);
}

module.exports = {
  isConfigured,
  getRedirectUri,
  getAuthorizeUrl,
  exchangeCode,
  getUserAccessToken,
  getMe,
  search,
  getArtistDetails,
  getAlbumDetails,
  getPlaybackState,
  getCurrentlyPlaying,
  getDevices,
  play,
  pause,
  skip,
  previous,
  queueTrack,
  getRecentlyPlayed,
};
