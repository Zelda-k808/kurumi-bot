/* ───────────── FM Auto-Scrobbler (Kurumi Bot Music + Spotify Poll + Manual) ───────────── */

const fmDb = require("./db");
const lastfm = require("./lastfm-client");
const spotify = require("./spotify-client");
const external = require("./external-accounts");
const { cleanTrackMetadata } = require("./utils");

let pollTimer = null;
const POLL_INTERVAL_MS = 3 * 60 * 1000; // Poll opted-in Spotify users every 3 minutes

/**
 * Scrobble a track for a single user into the local DB and forward to any
 * connected external accounts (Last.fm session / ListenBrainz token).
 */
async function scrobbleForUser({ userId, guildId = null, artist, track, album = "", durationMs = 0, imageUrl = null, uri = null, playedAt = null, source = "manual", skipLocal = false }) {
  const ts = Math.floor(playedAt || Date.now() / 1000);
  const results = { local: false, lastfm: false, listenbrainz: false, errors: [] };

  if (!skipLocal) {
    try {
      results.local = await fmDb.addScrobble({
        userId,
        guildId,
        artist,
        track,
        album,
        durationMs,
        imageUrl,
        uri,
        playedAt: ts,
        source,
      });
    } catch (err) {
      results.errors.push(`DB: ${err.message}`);
    }
  }

  const u = await fmDb.getFmUser(userId);
  if (!u) return results;

  // Forward to Last.fm if user has authorized a session key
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

  // Forward to ListenBrainz if user saved a token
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
 * Called by Kurumi's Lavalink queue-manager when a track starts playing.
 * Scrobbles for the requester AND all human listeners in the voice channel
 * who have `bot_scrobbling` enabled (default ON for linked users).
 */
async function onBotTrackPlay(client, guildId, voiceChannelId, rawTrack) {
  if (!rawTrack || !rawTrack.title) return;
  try {
    const { artist, track } = cleanTrackMetadata(rawTrack.title, rawTrack.author);
    const durationMs = Number(rawTrack.duration || 0);
    const imageUrl = rawTrack.thumbnail || rawTrack.artworkUrl || null;
    const uri = rawTrack.uri || null;
    const album = rawTrack.album || "";

    const recipients = new Set();
    if (rawTrack.requesterId && rawTrack.requesterId !== "autoplay") {
      recipients.add(rawTrack.requesterId);
    }

    // Include everyone else in the voice channel (excluding bots)
    if (client && voiceChannelId) {
      const guild = client.guilds.cache.get(guildId);
      const vc = guild?.channels.cache.get(voiceChannelId);
      if (vc && vc.members) {
        for (const [mid, member] of vc.members) {
          if (!member.user?.bot) recipients.add(mid);
        }
      }
    }

    const nowSec = Math.floor(Date.now() / 1000);
    for (const userId of recipients) {
      const u = await fmDb.getFmUser(userId);
      // Respect opt-out; if user never created fm_users row, still record for requester so stats work out of the box!
      if (u && Number(u.bot_scrobbling) === 0) continue;
      if (!u && userId !== rawTrack.requesterId) continue;

      // Update Last.fm Now Playing status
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
 * Poll Spotify recently-played for all opted-in users so their Spotify plays
 * automatically scrobble into Kurumi's DB (and Last.fm / ListenBrainz if connected!).
 */
async function pollSpotifyUsers() {
  if (!spotify.isConfigured()) return;
  let users = [];
  try {
    users = await fmDb.getSpotifyPollingUsers();
  } catch (_) {
    return;
  }

  for (const u of users) {
    try {
      const afterMs = Number(u.spotify_last_played_at || 0);
      const items = await spotify.getRecentlyPlayed(u.user_id, afterMs > 0 ? afterMs : undefined, 50);
      if (!items.length) continue;

      // Sort chronologically oldest → newest
      items.sort((a, b) => a.playedAtMs - b.playedAtMs);
      let newestMs = afterMs;

      for (const it of items) {
        if (it.playedAtMs <= afterMs) continue;
        if (it.playedAtMs > newestMs) newestMs = it.playedAtMs;
        await scrobbleForUser({
          userId: u.user_id,
          artist: it.artist,
          track: it.track,
          album: it.album,
          durationMs: it.durationMs,
          imageUrl: it.imageUrl,
          uri: it.uri,
          playedAt: it.playedAt,
          source: "spotify_poll",
        });
      }

      if (newestMs > afterMs) {
        await fmDb.updateFmUser(u.user_id, { spotify_last_played_at: newestMs });
      }
    } catch (err) {
      console.warn(`[fm spotify poll] ${u.user_id}:`, err.message || err);
    }
  }
}

function startSpotifyPolling() {
  if (pollTimer) clearInterval(pollTimer);
  if (!spotify.isConfigured()) return;
  pollTimer = setInterval(() => {
    pollSpotifyUsers().catch(() => {});
  }, POLL_INTERVAL_MS);
  if (typeof pollTimer.unref === "function") pollTimer.unref();
}

module.exports = {
  scrobbleForUser,
  onBotTrackPlay,
  pollSpotifyUsers,
  startSpotifyPolling,
};
