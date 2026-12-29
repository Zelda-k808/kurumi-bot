/* ───────────── Live Multi-Source Scrobbler ─────────────
 * Records listening history immediately & accurately across:
 *   1. Connected Spotify accounts (fast 25s live currently-playing + recently-played sync)
 *   2. Kurumi's own VC music playback (requester + everyone in the VC)
 *   3. Other Discord music bots in the same VC (via other-bot-tracker.js)
 *   4. Optional Discord Rich Presence (only if USE_PRESENCE_INTENT=1 is enabled)
 *   5. Forwards scrobbles to Last.fm / ListenBrainz if the user connected them
 */

const fmDb = require("./db");
const lastfm = require("./lastfm-client");
const spotify = require("./spotify-client");
const external = require("./external-accounts");
const { cleanTrackMetadata, normalizeKey } = require("./utils");

let pollTimer = null;
let pollInFlight = false;
let spotifyBackoffUntil = 0;
let pollTickCount = 0;

const POLL_INTERVAL_MS = 25_000; // Check live Spotify playback every 25s
const RECENTLY_PLAYED_EVERY_TICKS = 5; // Also reconcile recently-played every ~2 minutes
const MIN_SCROBBLE_MS = 30_000; // Same threshold as Spotify & Last.fm

/** userId -> { artist, track, album, imageUrl, url, progressMs, durationMs, source, updatedAt, trackKey, scrobbled } */
const liveCache = new Map();
/** userId -> { trackKey, atSec } (prevents live + recently-played double-counts) */
const recentScrobbleGuard = new Map();
/** userId -> { trackKey, artist, track, album, startedAtMs, scrobbled, source } (presence tracker) */
const presenceSessions = new Map();

function trackKeyOf(artist, track) {
  return `${normalizeKey(artist)}|${normalizeKey(track)}`;
}

function isRecentlyScrobbled(userId, artist, track, windowSec = 150) {
  const g = recentScrobbleGuard.get(userId);
  if (!g) return false;
  const key = trackKeyOf(artist, track);
  const nowSec = Math.floor(Date.now() / 1000);
  return g.trackKey === key && nowSec - g.atSec < windowSec;
}

function markRecentlyScrobbled(userId, artist, track, atSec = null) {
  recentScrobbleGuard.set(userId, {
    trackKey: trackKeyOf(artist, track),
    atSec: atSec || Math.floor(Date.now() / 1000),
  });
}

function getLiveTrackFromCache(userId) {
  const entry = liveCache.get(userId);
  if (!entry) return null;
  // Expire cached live state after 6 minutes if not refreshed
  if (Date.now() - entry.updatedAt > 6 * 60 * 1000) {
    liveCache.delete(userId);
    return null;
  }
  return entry;
}

function setLiveTrackCache(userId, data) {
  liveCache.set(userId, { ...data, updatedAt: Date.now() });
}

/**
 * Core scrobble writer — deduplicates into DB and forwards to Last.fm / ListenBrainz.
 */
async function scrobbleForUser({
  userId,
  guildId = null,
  artist,
  track,
  album = "",
  durationMs = 0,
  msPlayed = 0,
  imageUrl = null,
  uri = null,
  playedAt = null,
  source = "bot",
  skipLocal = false,
}) {
  const ts = Math.floor(playedAt || Date.now() / 1000);
  const results = { local: false, lastfm: false, listenbrainz: false, errors: [] };

  if (!artist || !track || !userId) return results;

  if (!skipLocal) {
    try {
      results.local = await fmDb.addScrobble({
        userId,
        guildId,
        artist,
        track,
        album,
        durationMs,
        msPlayed,
        imageUrl,
        uri,
        playedAt: ts,
        source,
      });
      if (results.local) markRecentlyScrobbled(userId, artist, track, ts);
    } catch (err) {
      results.errors.push(`DB: ${err.message}`);
    }
  }

  const u = await fmDb.getFmUser(userId);
  if (!u) return results;

  // Forward to Last.fm if authorized
  if (u.lastfm_session_key && lastfm.isWriteConfigured()) {
    try {
      await lastfm.scrobble({
        artist,
        track,
        album,
        timestamp: ts,
        durationSec: durationMs > 0 ? Math.floor(durationMs / 1000) : 0,
        sk: u.lastfm_session_key,
      });
      results.lastfm = true;
    } catch (err) {
      results.errors.push(`Last.fm: ${err.message}`);
    }
  }

  // Forward to ListenBrainz if authorized
  if (u.listenbrainz_token) {
    try {
      await external.lbSubmitListen(u.listenbrainz_token, {
        artist,
        track,
        album,
        playedAt: ts,
        durationMs,
      });
      results.listenbrainz = true;
    } catch (err) {
      results.errors.push(`ListenBrainz: ${err.message}`);
    }
  }

  return results;
}

/**
 * Helper: collect requester + all non-bot humans in the voice channel.
 */
function collectVcRecipients(client, guildId, voiceChannelId, requesterId = null) {
  const recipients = new Set();
  if (requesterId && requesterId !== "autoplay") recipients.add(requesterId);
  if (client && voiceChannelId) {
    const guild = client.guilds.cache.get(guildId);
    const vc = guild?.channels.cache.get(voiceChannelId);
    if (vc?.members) {
      for (const [mid, member] of vc.members) {
        if (!member.user?.bot) recipients.add(mid);
      }
    }
  }
  return recipients;
}

/**
 * Called by Kurumi's Lavalink queue-manager when a track starts playing in VC.
 */
async function onBotTrackPlay(client, guildId, voiceChannelId, rawTrack) {
  if (!rawTrack || !rawTrack.title) return;
  try {
    const { artist, track } = cleanTrackMetadata(rawTrack.title, rawTrack.author);
    const durationMs = Number(rawTrack.duration || 0);
    const imageUrl = rawTrack.thumbnail || rawTrack.artworkUrl || null;
    const uri = rawTrack.uri || null;
    const album = rawTrack.album || "";

    const recipients = collectVcRecipients(client, guildId, voiceChannelId, rawTrack.requesterId);
    const nowSec = Math.floor(Date.now() / 1000);

    for (const userId of recipients) {
      const u = await fmDb.getFmUser(userId);
      if (u && Number(u.bot_scrobbling) === 0) continue;

      // Guard against duplicate triggers (e.g. reconnect/resume of same track)
      if (isRecentlyScrobbled(userId, artist, track, 90)) continue;

      setLiveTrackCache(userId, {
        artist,
        track,
        album,
        imageUrl,
        url: uri,
        spotifyUrl: uri && uri.includes("open.spotify.com") ? uri : null,
        progressMs: 0,
        durationMs,
        nowPlaying: true,
        source: "Kurumi VC",
        trackKey: trackKeyOf(artist, track),
      });

      if (u?.lastfm_session_key && lastfm.isWriteConfigured()) {
        lastfm.updateNowPlaying({
          artist,
          track,
          album,
          durationSec: durationMs > 0 ? Math.floor(durationMs / 1000) : 0,
          sk: u.lastfm_session_key,
        }).catch(() => {});
      }

      await scrobbleForUser({
        userId,
        guildId,
        artist,
        track,
        album,
        durationMs,
        msPlayed: durationMs,
        imageUrl,
        uri,
        playedAt: nowSec,
        source: "bot",
      });
    }
  } catch (err) {
    console.warn("[fm scrobbler] bot track error:", err.message || err);
  }
}

/**
 * Called by other-bot-tracker when another Discord music bot starts playing a song in VC.
 */
async function onOtherBotPlay(client, guildId, voiceChannelId, parsed) {
  if (!parsed?.artist || !parsed?.track) return;
  try {
    const recipients = collectVcRecipients(client, guildId, voiceChannelId, parsed.requesterId);
    const nowSec = Math.floor(Date.now() / 1000);

    for (const userId of recipients) {
      const u = await fmDb.getFmUser(userId);
      if (u && Number(u.bot_scrobbling) === 0) continue;
      if (isRecentlyScrobbled(userId, parsed.artist, parsed.track, 120)) continue;

      setLiveTrackCache(userId, {
        artist: parsed.artist,
        track: parsed.track,
        album: parsed.album || "",
        imageUrl: parsed.imageUrl || null,
        url: parsed.uri || null,
        spotifyUrl: parsed.uri && parsed.uri.includes("open.spotify.com") ? parsed.uri : null,
        progressMs: 0,
        durationMs: 0,
        nowPlaying: true,
        source: parsed.botName ? `${parsed.botName} (VC)` : "Other Music Bot",
        trackKey: trackKeyOf(parsed.artist, parsed.track),
      });

      await scrobbleForUser({
        userId,
        guildId,
        artist: parsed.artist,
        track: parsed.track,
        album: parsed.album || "",
        imageUrl: parsed.imageUrl || null,
        uri: parsed.uri || null,
        playedAt: nowSec,
        source: "other_bot",
      });
    }
  } catch (err) {
    console.warn("[fm scrobbler] other-bot track error:", err.message || err);
  }
}

/**
 * Optional Discord Rich Presence handler (works when USE_PRESENCE_INTENT=1).
 * Tracks Spotify / Apple Music / YouTube Music / Cider activities live.
 */
async function handlePresenceUpdate(oldPresence, newPresence) {
  try {
    const userId = newPresence?.userId;
    if (!userId || newPresence.user?.bot) return;

    const listening = (newPresence.activities || []).find(
      (a) => a.type === 2 || /spotify|apple music|youtube music|tidal|cider/i.test(a.name || "")
    );

    const prev = presenceSessions.get(userId);

    if (!listening) {
      presenceSessions.delete(userId);
      return;
    }

    const track = String(listening.details || "").trim();
    const artist = String(listening.state || "").replace(/;\s*/g, ", ").trim();
    if (!track || !artist) return;

    const album = String(listening.assets?.largeText || "").trim();
    const key = trackKeyOf(artist, track);
    const nowMs = Date.now();
    const durationMs =
      listening.timestamps?.start && listening.timestamps?.end
        ? Math.max(0, listening.timestamps.end - listening.timestamps.start)
        : 0;
    const progressMs = listening.timestamps?.start ? Math.max(0, nowMs - listening.timestamps.start) : 0;

    setLiveTrackCache(userId, {
      artist,
      track,
      album,
      imageUrl: null,
      url: listening.syncId ? `https://open.spotify.com/track/${listening.syncId}` : null,
      spotifyUrl: listening.syncId ? `https://open.spotify.com/track/${listening.syncId}` : null,
      progressMs,
      durationMs,
      nowPlaying: true,
      source: `${listening.name || "Discord"} Live`,
      trackKey: key,
    });

    const u = await fmDb.getFmUser(userId);
    if (!u || Number(u.bot_scrobbling) === 0) return;
    // Skip scrobbling Spotify presence if user already has Spotify OAuth polling (avoids duplicate/race)
    if (/spotify/i.test(listening.name || "") && u.spotify_refresh_token && u.spotify_poll_enabled) {
      return;
    }

    if (!prev || prev.trackKey !== key) {
      presenceSessions.set(userId, { trackKey: key, artist, track, album, startedAtMs: nowMs, scrobbled: false });
      return;
    }

    if (!prev.scrobbled && nowMs - prev.startedAtMs >= MIN_SCROBBLE_MS) {
      prev.scrobbled = true;
      if (!isRecentlyScrobbled(userId, artist, track, 150)) {
        await scrobbleForUser({
          userId,
          artist,
          track,
          album,
          durationMs,
          msPlayed: nowMs - prev.startedAtMs,
          uri: listening.syncId ? `https://open.spotify.com/track/${listening.syncId}` : null,
          playedAt: Math.floor(prev.startedAtMs / 1000),
          source: "presence",
        });
      }
    }
  } catch (_) {}
}

/**
 * Immediately seed a user's last 50 Spotify tracks when they connect their account.
 */
async function seedSpotifyRecent(userId) {
  if (!spotify.isConfigured()) return { imported: 0, skipped: 0 };
  const items = await spotify.getRecentlyPlayed(userId, 0, 50);
  if (!items.length) return { imported: 0, skipped: 0 };

  items.sort((a, b) => a.playedAtMs - b.playedAtMs);
  const batch = items.map((it) => ({
    userId,
    artist: it.artist,
    track: it.track,
    album: it.album,
    durationMs: it.durationMs,
    msPlayed: it.durationMs,
    imageUrl: it.imageUrl,
    uri: it.uri,
    playedAt: it.playedAt,
    source: "spotify_live",
  }));

  const { inserted, skipped } = await fmDb.addScrobblesBatch(batch);
  const newestMs = Math.max(...items.map((x) => x.playedAtMs));
  await fmDb.updateFmUser(userId, {
    spotify_poll_enabled: 1,
    spotify_last_played_at: newestMs,
  });
  return { imported: inserted, skipped };
}

/**
 * Fast live Spotify poller — detects songs AS SOON as they play (records once
 * user listens ≥30s or ≥50% of track length) AND reconciles recently-played.
 */
async function pollSpotifyUsers() {
  if (!spotify.isConfigured()) return;
  if (pollInFlight) return;
  if (Date.now() < spotifyBackoffUntil) return;

  pollInFlight = true;
  pollTickCount += 1;
  const doRecentlyPlayed = pollTickCount % RECENTLY_PLAYED_EVERY_TICKS === 0;

  try {
    const users = await fmDb.getSpotifyPollingUsers().catch(() => []);
    for (const u of users) {
      if (Date.now() < spotifyBackoffUntil) break;

      try {
        // 1. Live currently-playing check (immediate detection!)
        const cp = await spotify.getCurrentlyPlaying(u.user_id);
        if (cp && cp.track && cp.artist) {
          const key = trackKeyOf(cp.artist, cp.track);
          const prevLive = liveCache.get(u.user_id);
          const sameTrack = prevLive?.trackKey === key;
          const thresholdMs = cp.durationMs > 0 ? Math.min(MIN_SCROBBLE_MS, Math.floor(cp.durationMs * 0.5)) : MIN_SCROBBLE_MS;
          const alreadyScrobbled = sameTrack && prevLive.scrobbled;

          setLiveTrackCache(u.user_id, {
            artist: cp.artist,
            track: cp.track,
            album: cp.album,
            imageUrl: cp.imageUrl,
            url: cp.url,
            spotifyUrl: cp.url,
            progressMs: cp.progressMs,
            durationMs: cp.durationMs,
            nowPlaying: cp.isPlaying,
            source: cp.isPlaying ? "Spotify Live" : "Spotify Paused",
            trackKey: key,
            scrobbled: alreadyScrobbled,
          });

          if (cp.isPlaying && !alreadyScrobbled && cp.progressMs >= thresholdMs) {
            const startedAtSec = Math.floor((Date.now() - cp.progressMs) / 1000);
            if (!isRecentlyScrobbled(u.user_id, cp.artist, cp.track, 150)) {
              const res = await scrobbleForUser({
                userId: u.user_id,
                artist: cp.artist,
                track: cp.track,
                album: cp.album,
                durationMs: cp.durationMs,
                msPlayed: cp.progressMs,
                imageUrl: cp.imageUrl,
                uri: cp.url || cp.uri,
                playedAt: startedAtSec,
                source: "spotify_live",
              });
              if (res.local) {
                const entry = liveCache.get(u.user_id);
                if (entry) entry.scrobbled = true;
              }
            } else {
              const entry = liveCache.get(u.user_id);
              if (entry) entry.scrobbled = true;
            }
          }
        }

        // 2. Periodically reconcile /me/player/recently-played for any skipped/short-gap tracks
        if (doRecentlyPlayed) {
          const afterMs = Number(u.spotify_last_played_at || 0);
          const items = await spotify.getRecentlyPlayed(u.user_id, afterMs > 0 ? afterMs : undefined, 25);
          if (items.length) {
            items.sort((a, b) => a.playedAtMs - b.playedAtMs);
            let newestMs = afterMs;
            for (const it of items) {
              if (it.playedAtMs <= afterMs) continue;
              if (it.playedAtMs > newestMs) newestMs = it.playedAtMs;
              // Skip if we just live-scrobbled this exact track within 3 minutes
              if (isRecentlyScrobbled(u.user_id, it.artist, it.track, 180)) continue;
              await scrobbleForUser({
                userId: u.user_id,
                artist: it.artist,
                track: it.track,
                album: it.album,
                durationMs: it.durationMs,
                msPlayed: it.durationMs,
                imageUrl: it.imageUrl,
                uri: it.uri,
                playedAt: it.playedAt,
                source: "spotify_live",
              });
            }
            if (newestMs > afterMs) {
              await fmDb.updateFmUser(u.user_id, { spotify_last_played_at: newestMs });
            }
          }
        }
      } catch (err) {
        if (err.status === 429) {
          spotifyBackoffUntil = Date.now() + 60_000;
          console.warn("[fm spotify poll] rate limited (429) — backing off 60s");
          break;
        }
        // Only log unexpected errors (ignore revoked token spam after disabling)
        if (err.status === 401 || /invalid_grant|revoked/i.test(String(err.message || ""))) {
          console.warn(`[fm spotify poll] token expired/revoked for ${u.user_id} — pausing poll`);
          await fmDb.updateFmUser(u.user_id, { spotify_poll_enabled: 0 }).catch(() => {});
        } else {
          console.warn(`[fm spotify poll] ${u.user_id}:`, err.message || err);
        }
      }
    }
  } finally {
    pollInFlight = false;
  }
}

function startSpotifyPolling() {
  if (pollTimer) clearInterval(pollTimer);
  if (!spotify.isConfigured()) return;
  pollTimer = setInterval(() => {
    pollSpotifyUsers().catch(() => {});
  }, POLL_INTERVAL_MS);
  if (typeof pollTimer.unref === "function") pollTimer.unref();
  // Kick off an initial poll 5 seconds after startup
  const boot = setTimeout(() => pollSpotifyUsers().catch(() => {}), 5000);
  if (typeof boot.unref === "function") boot.unref();
}

module.exports = {
  scrobbleForUser,
  onBotTrackPlay,
  onOtherBotPlay,
  handlePresenceUpdate,
  getLiveTrackFromCache,
  seedSpotifyRecent,
  pollSpotifyUsers,
  startSpotifyPolling,
};
