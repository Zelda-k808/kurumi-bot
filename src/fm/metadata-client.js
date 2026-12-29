/* ───────────── Unified Music Metadata & Lyrics Client ─────────────
 * Combines multiple sources so singer details, song details, album info,
 * and lyrics ALWAYS work cleanly — even without a Last.fm API key:
 *   1. Spotify API (followers, genres, popularity, release date, explicit, tracklist)
 *   2. MusicBrainz (origin/country, type, active years, tags — free, no key)
 *   3. Wikipedia REST summary (singer bio — free, no key)
 *   4. iTunes Search API (fallback artwork, release date, genre — free, no key)
 *   5. Last.fm API (bonus global listeners/plays/similar if configured)
 *   6. LRCLIB (free plain/synced lyrics via existing src/music/lyrics-client.js)
 */

const spotify = require("./spotify-client");
const lastfm = require("./lastfm-client");
const lyricsClient = require("../music/lyrics-client");

const UA = "KurumiBot/2.0 (Discord Music Scrobbler)";
const CACHE_TTL_MS = 30 * 60 * 1000;
const cache = new Map();

function cacheGet(key) {
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() > hit.expiresAt) {
    cache.delete(key);
    return null;
  }
  return hit.value;
}

function cacheSet(key, value, ttlMs = CACHE_TTL_MS) {
  if (cache.size > 500) {
    const firstKey = cache.keys().next().value;
    if (firstKey) cache.delete(firstKey);
  }
  cache.set(key, { value, expiresAt: Date.now() + ttlMs });
}

async function fetchJson(url, timeoutMs = 6000) {
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": UA, Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch (_) {
    return null;
  }
}

/* ───────────── Free Public Helpers ───────────── */

async function fetchWikipediaBio(artistName) {
  const q = encodeURIComponent(String(artistName || "").trim());
  if (!q) return null;
  // Search first so we pick the right music article instead of random disambiguation
  const search = await fetchJson(
    `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(`${artistName} singer OR musician OR band`)}&srlimit=3&format=json`
  );
  const title = search?.query?.search?.[0]?.title;
  if (!title) return null;

  const summary = await fetchJson(
    `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title.replace(/ /g, "_"))}`
  );
  if (!summary || summary.type === "disambiguation" || !summary.extract) return null;

  // Verify the article is actually relevant to the artist name
  const hay = `${summary.title} ${summary.description || ""}`.toLowerCase();
  const needle = artistName.toLowerCase().trim();
  const descOk = /(singer|musician|rapper|songwriter|band|duo|group|producer|composer|dj|vocalist|artist|record|music)/i.test(
    `${summary.description || ""} ${summary.extract.slice(0, 180)}`
  );
  if (!descOk && !hay.includes(needle)) return null;

  return {
    bio: summary.extract.slice(0, 650).trim(),
    url: summary.content_urls?.desktop?.page || null,
    imageUrl: summary.thumbnail?.source || null,
    description: summary.description || null,
  };
}

async function fetchMusicBrainzArtist(artistName) {
  const q = encodeURIComponent(`artist:"${String(artistName || "").replace(/"/g, "")}"`);
  const data = await fetchJson(`https://musicbrainz.org/ws/2/artist/?query=${q}&fmt=json&limit=1`);
  const a = data?.artists?.[0];
  if (!a) return null;
  const tags = (a.tags || [])
    .sort((x, y) => (y.count || 0) - (x.count || 0))
    .slice(0, 5)
    .map((t) => t.name);
  return {
    name: a.name,
    type: a.type || null, // Person, Group, etc.
    country: a.area?.name || a.country || null,
    beginDate: a["life-span"]?.begin || null,
    endDate: a["life-span"]?.ended ? (a["life-span"]?.end || "ended") : null,
    disambiguation: a.disambiguation || null,
    tags,
  };
}

async function fetchItunesTrack(query) {
  const data = await fetchJson(
    `https://itunes.apple.com/search?term=${encodeURIComponent(query)}&entity=song&limit=1`
  );
  const t = data?.results?.[0];
  if (!t) return null;
  return {
    name: t.trackName,
    artist: t.artistName,
    album: t.collectionName || "",
    genre: t.primaryGenreName || "",
    releaseDate: t.releaseDate ? String(t.releaseDate).slice(0, 10) : "",
    durationMs: Number(t.trackTimeMillis || 0),
    explicit: t.trackExplicitness === "explicit",
    imageUrl: t.artworkUrl100 ? t.artworkUrl100.replace("100x100bb", "600x600bb") : null,
    url: t.trackViewUrl || null,
  };
}

/* ───────────── Rich Artist (Singer) Details ───────────── */

async function getArtistMetadata(artistName, { userId = null, lastfmUsername = null } = {}) {
  const cleanName = String(artistName || "").trim();
  if (!cleanName) return null;

  const key = `artist:${cleanName.toLowerCase()}`;
  const cached = cacheGet(key);
  if (cached) return cached;

  const primaryName = cleanName.split(/,\s*/)[0].trim() || cleanName;

  const [spSearch, lfmInfo, mbInfo, wikiInfo] = await Promise.all([
    spotify.isConfigured()
      ? spotify.search(primaryName, "artist", 1, userId).catch(() => [])
      : Promise.resolve([]),
    lastfm.isConfigured()
      ? lastfm.getArtistInfo(primaryName, lastfmUsername).catch(() => null)
      : Promise.resolve(null),
    fetchMusicBrainzArtist(primaryName),
    fetchWikipediaBio(primaryName),
  ]);

  let spDetails = null;
  if (spSearch?.[0]?.id) {
    spDetails = await spotify.getArtistDetails(spSearch[0].id, userId).catch(() => null);
  }
  const spBasic = spDetails || spSearch?.[0] || null;

  const genres = Array.from(new Set([
    ...(spBasic?.genres || []),
    ...(lfmInfo?.tags || []),
    ...(mbInfo?.tags || []),
  ])).filter((g) => g && g.toLowerCase() !== "seen live").slice(0, 6);

  const result = {
    name: spBasic?.name || lfmInfo?.name || mbInfo?.name || primaryName,
    imageUrl: spBasic?.imageUrl || lfmInfo?.imageUrl || wikiInfo?.imageUrl || null,
    spotifyUrl: spBasic?.url || null,
    lastfmUrl: lfmInfo?.url || null,
    wikipediaUrl: wikiInfo?.url || null,
    bio: wikiInfo?.bio || lfmInfo?.bio || null,
    shortDescription: wikiInfo?.description || mbInfo?.disambiguation || null,
    type: mbInfo?.type || null,
    country: mbInfo?.country || null,
    beginDate: mbInfo?.beginDate || null,
    endDate: mbInfo?.endDate || null,
    followers: Number(spBasic?.followers || 0),
    popularity: Number(spBasic?.popularity || 0),
    listeners: Number(lfmInfo?.listeners || 0),
    globalPlays: Number(lfmInfo?.playcount || 0),
    userPlaycountFromLastfm: lfmInfo?.userPlaycount ?? null,
    genres,
    similar: lfmInfo?.similar || [],
    topTracks: spDetails?.topTracks || [],
  };

  cacheSet(key, result);
  return result;
}

/* ───────────── Rich Track (Song) Details ───────────── */

async function getTrackMetadata(artistName, trackName, { userId = null, lastfmUsername = null } = {}) {
  const cleanTrack = String(trackName || "").trim();
  const cleanArtist = String(artistName || "").trim();
  if (!cleanTrack) return null;

  const key = `track:${cleanArtist.toLowerCase()}|${cleanTrack.toLowerCase()}`;
  const cached = cacheGet(key);
  if (cached) return cached;

  const query = cleanArtist ? `${cleanArtist} ${cleanTrack}` : cleanTrack;

  const [spSearch, lfmInfo, itunesInfo] = await Promise.all([
    spotify.isConfigured()
      ? spotify.search(query, "track", 1, userId).catch(() => [])
      : Promise.resolve([]),
    cleanArtist && lastfm.isConfigured()
      ? lastfm.getTrackInfo(cleanArtist, cleanTrack, lastfmUsername).catch(() => null)
      : Promise.resolve(null),
    fetchItunesTrack(query),
  ]);

  const sp = spSearch?.[0] || null;
  let albumMeta = null;
  if (sp?.albumId && spotify.isConfigured()) {
    albumMeta = await spotify.getAlbumDetails(sp.albumId, userId).catch(() => null);
  }

  const result = {
    name: sp?.name || lfmInfo?.name || itunesInfo?.name || cleanTrack,
    artist: sp?.artist || lfmInfo?.artist || itunesInfo?.artist || cleanArtist || "Unknown Artist",
    album: sp?.album || lfmInfo?.album || itunesInfo?.album || "",
    releaseDate: sp?.releaseDate || albumMeta?.releaseDate || itunesInfo?.releaseDate || "",
    label: albumMeta?.label || "",
    durationMs: Number(sp?.durationMs || lfmInfo?.durationMs || itunesInfo?.durationMs || 0),
    explicit: sp ? !!sp.explicit : !!itunesInfo?.explicit,
    popularity: Number(sp?.popularity || 0),
    trackNumber: Number(sp?.trackNumber || 0),
    totalTracks: Number(albumMeta?.totalTracks || 0),
    listeners: Number(lfmInfo?.listeners || 0),
    globalPlays: Number(lfmInfo?.playcount || 0),
    userPlaycountFromLastfm: lfmInfo?.userPlaycount ?? null,
    userLovedFromLastfm: !!lfmInfo?.userLoved,
    tags: Array.from(new Set([
      ...(lfmInfo?.tags || []),
      ...(itunesInfo?.genre ? [itunesInfo.genre] : []),
    ])).slice(0, 6),
    imageUrl: sp?.imageUrl || lfmInfo?.imageUrl || itunesInfo?.imageUrl || null,
    spotifyUrl: sp?.url || null,
    lastfmUrl: lfmInfo?.url || null,
    appleUrl: itunesInfo?.url || null,
  };

  cacheSet(key, result);
  return result;
}

/* ───────────── Rich Album Details ───────────── */

async function getAlbumMetadata(artistName, albumName, { userId = null, lastfmUsername = null } = {}) {
  const cleanAlbum = String(albumName || "").trim();
  const cleanArtist = String(artistName || "").trim();
  if (!cleanAlbum) return null;

  const key = `album:${cleanArtist.toLowerCase()}|${cleanAlbum.toLowerCase()}`;
  const cached = cacheGet(key);
  if (cached) return cached;

  const query = cleanArtist ? `${cleanArtist} ${cleanAlbum}` : cleanAlbum;

  const [spSearch, lfmInfo] = await Promise.all([
    spotify.isConfigured()
      ? spotify.search(query, "album", 1, userId).catch(() => [])
      : Promise.resolve([]),
    cleanArtist && lastfm.isConfigured()
      ? lastfm.getAlbumInfo(cleanArtist, cleanAlbum, lastfmUsername).catch(() => null)
      : Promise.resolve(null),
  ]);

  let spDetails = null;
  if (spSearch?.[0]?.id && spotify.isConfigured()) {
    spDetails = await spotify.getAlbumDetails(spSearch[0].id, userId).catch(() => null);
  }
  const sp = spDetails || spSearch?.[0] || null;

  const result = {
    name: sp?.name || lfmInfo?.name || cleanAlbum,
    artist: sp?.artist || lfmInfo?.artist || cleanArtist || "Unknown Artist",
    albumType: sp?.albumType || null,
    releaseDate: sp?.releaseDate || "",
    label: sp?.label || "",
    popularity: Number(sp?.popularity || 0),
    totalTracks: Number(sp?.totalTracks || lfmInfo?.tracks?.length || 0),
    listeners: Number(lfmInfo?.listeners || 0),
    globalPlays: Number(lfmInfo?.playcount || 0),
    userPlaycountFromLastfm: lfmInfo?.userPlaycount ?? null,
    tags: (lfmInfo?.tags || []).slice(0, 6),
    imageUrl: sp?.imageUrl || lfmInfo?.imageUrl || null,
    spotifyUrl: sp?.url || null,
    lastfmUrl: lfmInfo?.url || null,
    tracks: spDetails?.tracks?.length
      ? spDetails.tracks
      : (lfmInfo?.tracks || []).map((name, idx) => ({ number: idx + 1, name, durationMs: 0 })),
  };

  cacheSet(key, result);
  return result;
}

/* ───────────── Lyrics Wrapper (LRCLIB) ───────────── */

async function getLyrics(title, artist = null) {
  const cleanTitle = String(title || "").trim();
  const cleanArtist = artist ? String(artist).split(/,\s*/)[0].trim() : null;
  if (!cleanTitle) return null;

  const key = `lyrics:${(cleanArtist || "").toLowerCase()}|${cleanTitle.toLowerCase()}`;
  const cached = cacheGet(key);
  if (cached) return cached;

  const res = await lyricsClient.searchLyrics(cleanTitle, cleanArtist);
  if (res) cacheSet(key, res, 60 * 60 * 1000);
  return res;
}

function paginateLyrics(text, maxLen = 3600) {
  return lyricsClient.paginateLyrics(text, maxLen);
}

module.exports = {
  getArtistMetadata,
  getTrackMetadata,
  getAlbumMetadata,
  getLyrics,
  paginateLyrics,
};
