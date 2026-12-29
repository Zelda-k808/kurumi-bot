/* ───────────── FM Database Layer (Turso / libSQL + SQLite compatible) ───────────── */

const { normalizeKey, makeDedupeKey } = require("./utils");

let client = null;

/** Initialize FM tables using the shared @libsql/client from src/database.js */
async function init(libsqlClient) {
  client = libsqlClient;

  await client.batch([
    `CREATE TABLE IF NOT EXISTS fm_users (
      user_id                 TEXT PRIMARY KEY,
      lastfm_username         TEXT,
      lastfm_session_key      TEXT,
      fm_mode                 TEXT DEFAULT 'embed',
      bot_scrobbling          INTEGER DEFAULT 1,
      privacy                 TEXT DEFAULT 'public',
      discogs_username        TEXT,
      discogs_token           TEXT,
      apple_music_label       TEXT,
      spotify_access_token    TEXT,
      spotify_refresh_token   TEXT,
      spotify_expires_at      INTEGER DEFAULT 0,
      spotify_display_name    TEXT,
      spotify_id              TEXT,
      spotify_poll_enabled    INTEGER DEFAULT 0,
      spotify_last_played_at  INTEGER DEFAULT 0,
      listenbrainz_username   TEXT,
      listenbrainz_token      TEXT,
      last_sync_at            INTEGER DEFAULT 0,
      total_imported          INTEGER DEFAULT 0,
      created_at              INTEGER DEFAULT (unixepoch()),
      updated_at              INTEGER DEFAULT (unixepoch())
    )`,

    `CREATE TABLE IF NOT EXISTS fm_scrobbles (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id     TEXT NOT NULL,
      guild_id    TEXT,
      artist      TEXT NOT NULL,
      artist_key  TEXT NOT NULL,
      track       TEXT NOT NULL,
      track_key   TEXT NOT NULL,
      album       TEXT DEFAULT '',
      album_key   TEXT DEFAULT '',
      source      TEXT NOT NULL DEFAULT 'bot',
      duration_ms INTEGER DEFAULT 0,
      ms_played   INTEGER DEFAULT 0,
      loved       INTEGER DEFAULT 0,
      image_url   TEXT,
      uri         TEXT,
      played_at   INTEGER NOT NULL,
      dedupe_key  TEXT NOT NULL
    )`,

    `CREATE UNIQUE INDEX IF NOT EXISTS idx_fm_scrobbles_dedupe
      ON fm_scrobbles (user_id, dedupe_key)`,
    `CREATE INDEX IF NOT EXISTS idx_fm_scrobbles_user_time
      ON fm_scrobbles (user_id, played_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_fm_scrobbles_artist
      ON fm_scrobbles (artist_key, user_id)`,
    `CREATE INDEX IF NOT EXISTS idx_fm_scrobbles_album
      ON fm_scrobbles (artist_key, album_key, user_id)`,
    `CREATE INDEX IF NOT EXISTS idx_fm_scrobbles_track
      ON fm_scrobbles (artist_key, track_key, user_id)`,
    `CREATE INDEX IF NOT EXISTS idx_fm_scrobbles_user_source
      ON fm_scrobbles (user_id, source)`,

    `CREATE TABLE IF NOT EXISTS fm_crowns (
      guild_id    TEXT NOT NULL,
      artist_key  TEXT NOT NULL,
      artist_name TEXT NOT NULL,
      user_id     TEXT NOT NULL,
      playcount   INTEGER NOT NULL,
      claimed_at  INTEGER DEFAULT (unixepoch()),
      PRIMARY KEY (guild_id, artist_key)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_fm_crowns_guild_user
      ON fm_crowns (guild_id, user_id)`,

    `CREATE TABLE IF NOT EXISTS fm_friends (
      user_id         TEXT NOT NULL,
      label           TEXT NOT NULL,
      friend_id       TEXT,
      lastfm_username TEXT,
      created_at      INTEGER DEFAULT (unixepoch()),
      PRIMARY KEY (user_id, label)
    )`,

    `CREATE TABLE IF NOT EXISTS fm_imports (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id         TEXT NOT NULL,
      source          TEXT NOT NULL,
      status          TEXT NOT NULL DEFAULT 'running',
      imported_count  INTEGER DEFAULT 0,
      skipped_count   INTEGER DEFAULT 0,
      total_seen      INTEGER DEFAULT 0,
      file_name       TEXT,
      error           TEXT,
      created_at      INTEGER DEFAULT (unixepoch()),
      finished_at     INTEGER
    )`,

    `CREATE TABLE IF NOT EXISTS fm_oauth_states (
      state       TEXT PRIMARY KEY,
      user_id     TEXT NOT NULL,
      provider    TEXT NOT NULL,
      meta        TEXT,
      created_at  INTEGER DEFAULT (unixepoch())
    )`,

    `CREATE TABLE IF NOT EXISTS fm_featured (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      guild_id    TEXT NOT NULL,
      user_id     TEXT NOT NULL,
      artist      TEXT NOT NULL,
      track       TEXT NOT NULL,
      album       TEXT DEFAULT '',
      image_url   TEXT,
      featured_at INTEGER DEFAULT (unixepoch())
    )`,
    `CREATE INDEX IF NOT EXISTS idx_fm_featured_guild
      ON fm_featured (guild_id, featured_at DESC)`,
  ], "write");
}

function isInitialized() {
  return Boolean(client);
}

function assertClient() {
  if (!client) throw new Error("fmDb not initialized");
  return client;
}

async function run(sql, args = []) {
  return assertClient().execute({ sql, args });
}

async function get(sql, args = []) {
  const rs = await assertClient().execute({ sql, args });
  return rs.rows[0] || null;
}

async function all(sql, args = []) {
  const rs = await assertClient().execute({ sql, args });
  return rs.rows;
}

/* ───────────── Users ───────────── */

async function ensureFmUser(userId) {
  await run(`INSERT OR IGNORE INTO fm_users (user_id) VALUES (?)`, [userId]);
}

async function getFmUser(userId) {
  return get(`SELECT * FROM fm_users WHERE user_id = ?`, [userId]);
}

async function getFmUserByLastfm(username) {
  return get(
    `SELECT * FROM fm_users WHERE LOWER(lastfm_username) = LOWER(?) LIMIT 1`,
    [String(username || "").trim()]
  );
}

const ALLOWED_USER_COLS = new Set([
  "lastfm_username", "lastfm_session_key", "fm_mode", "bot_scrobbling", "privacy",
  "discogs_username", "discogs_token", "apple_music_label",
  "spotify_access_token", "spotify_refresh_token", "spotify_expires_at",
  "spotify_display_name", "spotify_id", "spotify_poll_enabled", "spotify_last_played_at",
  "listenbrainz_username", "listenbrainz_token", "last_sync_at", "total_imported",
]);

async function updateFmUser(userId, patch) {
  await ensureFmUser(userId);
  const keys = Object.keys(patch).filter((k) => ALLOWED_USER_COLS.has(k));
  if (!keys.length) return;
  const sets = keys.map((k) => `${k} = ?`);
  sets.push("updated_at = unixepoch()");
  const args = keys.map((k) => (patch[k] === undefined ? null : patch[k]));
  args.push(userId);
  await run(`UPDATE fm_users SET ${sets.join(", ")} WHERE user_id = ?`, args);
}

async function getSpotifyPollingUsers() {
  return all(
    `SELECT * FROM fm_users WHERE spotify_poll_enabled = 1 AND spotify_refresh_token IS NOT NULL`
  );
}

async function getAllLinkedUsers() {
  return all(
    `SELECT user_id, lastfm_username, spotify_display_name, listenbrainz_username, discogs_username, apple_music_label, bot_scrobbling, fm_mode
     FROM fm_users`
  );
}

/* ───────────── OAuth States ───────────── */

async function createOAuthState(state, userId, provider, meta = null) {
  await run(
    `INSERT INTO fm_oauth_states (state, user_id, provider, meta) VALUES (?, ?, ?, ?)`,
    [state, userId, provider, meta ? JSON.stringify(meta) : null]
  );
}

async function consumeOAuthState(state, provider) {
  const row = await get(
    `SELECT * FROM fm_oauth_states WHERE state = ? AND provider = ?`,
    [state, provider]
  );
  if (!row) return null;
  // Single-use: delete immediately before validating TTL
  const del = await run(`DELETE FROM fm_oauth_states WHERE state = ? AND provider = ?`, [state, provider]);
  if (Number(del.rowsAffected || 0) === 0) return null;
  // Expire states older than 10 minutes (tighter security for public bot)
  const now = Math.floor(Date.now() / 1000);
  if (now - Number(row.created_at || 0) > 600) return null;
  return {
    ...row,
    meta: row.meta ? JSON.parse(row.meta) : null,
  };
}

async function cleanupExpiredOAuthStates() {
  const cutoff = Math.floor(Date.now() / 1000) - 600;
  await run(`DELETE FROM fm_oauth_states WHERE created_at < ?`, [cutoff]);
}

/* ───────────── Scrobbles ───────────── */

/**
 * Insert a single scrobble (deduplicated). Returns true if inserted, false if duplicate.
 */
async function addScrobble(entry) {
  const playedAt = Math.floor(Number(entry.playedAt || Date.now() / 1000));
  const artist = String(entry.artist || "").trim();
  const track = String(entry.track || "").trim();
  const album = String(entry.album || "").trim();
  if (!artist || !track || !entry.userId) return false;

  const artistKey = normalizeKey(artist);
  const trackKey = normalizeKey(track);
  const albumKey = normalizeKey(album);
  const dedupeKey = makeDedupeKey(artist, track, playedAt);

  const rs = await run(
    `INSERT OR IGNORE INTO fm_scrobbles
      (user_id, guild_id, artist, artist_key, track, track_key, album, album_key, source, duration_ms, ms_played, loved, image_url, uri, played_at, dedupe_key)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      entry.userId,
      entry.guildId || null,
      artist,
      artistKey,
      track,
      trackKey,
      album,
      albumKey,
      entry.source || "bot",
      Math.max(0, Math.floor(Number(entry.durationMs || 0))),
      Math.max(0, Math.floor(Number(entry.msPlayed || 0))),
      entry.loved ? 1 : 0,
      entry.imageUrl || null,
      entry.uri || null,
      playedAt,
      dedupeKey,
    ]
  );
  return Number(rs.rowsAffected || 0) > 0;
}

/**
 * Batch-insert scrobbles with deduplication (much faster for imports of 1k–100k plays).
 * @returns {Promise<{ inserted: number, skipped: number }>}
 */
async function addScrobblesBatch(entries, batchSize = 200) {
  const c = assertClient();
  let inserted = 0;
  let skipped = 0;

  const sql = `INSERT OR IGNORE INTO fm_scrobbles
    (user_id, guild_id, artist, artist_key, track, track_key, album, album_key, source, duration_ms, ms_played, loved, image_url, uri, played_at, dedupe_key)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

  for (let i = 0; i < entries.length; i += batchSize) {
    const slice = entries.slice(i, i + batchSize);
    const stmts = [];
    for (const e of slice) {
      const artist = String(e.artist || "").trim();
      const track = String(e.track || "").trim();
      const album = String(e.album || "").trim();
      const playedAt = Math.floor(Number(e.playedAt || 0));
      if (!e.userId || !artist || !track || playedAt <= 0) {
        skipped++;
        continue;
      }
      stmts.push({
        sql,
        args: [
          e.userId,
          e.guildId || null,
          artist,
          normalizeKey(artist),
          track,
          normalizeKey(track),
          album,
          normalizeKey(album),
          e.source || "import",
          Math.max(0, Math.floor(Number(e.durationMs || 0))),
          Math.max(0, Math.floor(Number(e.msPlayed || 0))),
          e.loved ? 1 : 0,
          e.imageUrl || null,
          e.uri || null,
          playedAt,
          makeDedupeKey(artist, track, playedAt),
        ],
      });
    }
    if (!stmts.length) continue;
    const results = await c.batch(stmts, "write");
    for (const r of results) {
      if (Number(r.rowsAffected || 0) > 0) inserted++;
      else skipped++;
    }
  }
  return { inserted, skipped };
}

async function getRecentScrobbles(userId, limit = 10, filter = null) {
  if (filter && filter.trim()) {
    const like = `%${normalizeKey(filter)}%`;
    return all(
      `SELECT * FROM fm_scrobbles
       WHERE user_id = ? AND (artist_key LIKE ? OR track_key LIKE ? OR album_key LIKE ?)
       ORDER BY played_at DESC LIMIT ?`,
      [userId, like, like, like, limit]
    );
  }
  return all(
    `SELECT * FROM fm_scrobbles WHERE user_id = ? ORDER BY played_at DESC LIMIT ?`,
    [userId, limit]
  );
}

async function getLatestScrobble(userId) {
  return get(
    `SELECT * FROM fm_scrobbles WHERE user_id = ? ORDER BY played_at DESC LIMIT 1`,
    [userId]
  );
}

async function searchScrobbles(userId, query, limit = 15) {
  const like = `%${normalizeKey(query)}%`;
  return all(
    `SELECT artist, track, album, COUNT(*) AS plays, MAX(played_at) AS last_played, MIN(played_at) AS first_played
     FROM fm_scrobbles
     WHERE user_id = ? AND (artist_key LIKE ? OR track_key LIKE ? OR album_key LIKE ?)
     GROUP BY artist_key, track_key
     ORDER BY plays DESC, last_played DESC
     LIMIT ?`,
    [userId, like, like, like, limit]
  );
}

async function setTrackLoved(userId, artist, track, loved) {
  const rs = await run(
    `UPDATE fm_scrobbles SET loved = ? WHERE user_id = ? AND artist_key = ? AND track_key = ?`,
    [loved ? 1 : 0, userId, normalizeKey(artist), normalizeKey(track)]
  );
  return Number(rs.rowsAffected || 0);
}

async function getScrobbleCounts(userId, sinceUnix = 0) {
  if (sinceUnix > 0) {
    return get(
      `SELECT COUNT(*) AS plays,
              COUNT(DISTINCT artist_key) AS artists,
              COUNT(DISTINCT CASE WHEN album_key != '' THEN artist_key || '|' || album_key END) AS albums,
              COUNT(DISTINCT artist_key || '|' || track_key) AS tracks,
              SUM(CASE WHEN ms_played > 0 THEN ms_played ELSE duration_ms END) AS total_ms,
              MIN(played_at) AS first_played,
              MAX(played_at) AS last_played
       FROM fm_scrobbles WHERE user_id = ? AND played_at >= ?`,
      [userId, sinceUnix]
    );
  }
  return get(
    `SELECT COUNT(*) AS plays,
            COUNT(DISTINCT artist_key) AS artists,
            COUNT(DISTINCT CASE WHEN album_key != '' THEN artist_key || '|' || album_key END) AS albums,
            COUNT(DISTINCT artist_key || '|' || track_key) AS tracks,
            SUM(CASE WHEN ms_played > 0 THEN ms_played ELSE duration_ms END) AS total_ms,
            MIN(played_at) AS first_played,
            MAX(played_at) AS last_played
     FROM fm_scrobbles WHERE user_id = ?`,
    [userId]
  );
}

async function getSourceBreakdown(userId) {
  return all(
    `SELECT source, COUNT(*) AS plays, MIN(played_at) AS first_played, MAX(played_at) AS last_played
     FROM fm_scrobbles WHERE user_id = ?
     GROUP BY source ORDER BY plays DESC`,
    [userId]
  );
}

async function getTopArtists(userId, sinceUnix = 0, limit = 15) {
  if (sinceUnix > 0) {
    return all(
      `SELECT MAX(artist) AS name, artist_key AS key, COUNT(*) AS plays,
              MAX(image_url) AS image_url, MIN(played_at) AS first_played, MAX(played_at) AS last_played
       FROM fm_scrobbles WHERE user_id = ? AND played_at >= ?
       GROUP BY artist_key ORDER BY plays DESC, last_played DESC LIMIT ?`,
      [userId, sinceUnix, limit]
    );
  }
  return all(
    `SELECT MAX(artist) AS name, artist_key AS key, COUNT(*) AS plays,
            MAX(image_url) AS image_url, MIN(played_at) AS first_played, MAX(played_at) AS last_played
     FROM fm_scrobbles WHERE user_id = ?
     GROUP BY artist_key ORDER BY plays DESC, last_played DESC LIMIT ?`,
    [userId, limit]
  );
}

async function getTopAlbums(userId, sinceUnix = 0, limit = 15, artistFilter = null) {
  const args = [userId];
  let where = `user_id = ? AND album_key != ''`;
  if (sinceUnix > 0) {
    where += ` AND played_at >= ?`;
    args.push(sinceUnix);
  }
  if (artistFilter) {
    where += ` AND artist_key = ?`;
    args.push(normalizeKey(artistFilter));
  }
  args.push(limit);
  return all(
    `SELECT MAX(artist) AS artist, MAX(album) AS name, artist_key, album_key, COUNT(*) AS plays,
            MAX(image_url) AS image_url, MIN(played_at) AS first_played, MAX(played_at) AS last_played
     FROM fm_scrobbles WHERE ${where}
     GROUP BY artist_key, album_key ORDER BY plays DESC, last_played DESC LIMIT ?`,
    args
  );
}

async function getTopTracks(userId, sinceUnix = 0, limit = 15, artistFilter = null) {
  const args = [userId];
  let where = `user_id = ?`;
  if (sinceUnix > 0) {
    where += ` AND played_at >= ?`;
    args.push(sinceUnix);
  }
  if (artistFilter) {
    where += ` AND artist_key = ?`;
    args.push(normalizeKey(artistFilter));
  }
  args.push(limit);
  return all(
    `SELECT MAX(artist) AS artist, MAX(track) AS name, MAX(album) AS album,
            artist_key, track_key, COUNT(*) AS plays, MAX(loved) AS loved,
            MAX(image_url) AS image_url, MIN(played_at) AS first_played, MAX(played_at) AS last_played
     FROM fm_scrobbles WHERE ${where}
     GROUP BY artist_key, track_key ORDER BY plays DESC, last_played DESC LIMIT ?`,
    args
  );
}

async function getArtistUserStats(userId, artistName) {
  const ak = normalizeKey(artistName);
  const summary = await get(
    `SELECT MAX(artist) AS name, COUNT(*) AS plays,
            MIN(played_at) AS first_played, MAX(played_at) AS last_played,
            SUM(CASE WHEN ms_played > 0 THEN ms_played ELSE duration_ms END) AS total_ms,
            MAX(image_url) AS image_url
     FROM fm_scrobbles WHERE user_id = ? AND artist_key = ?`,
    [userId, ak]
  );
  if (!summary || !summary.plays) return null;
  const topTracks = await all(
    `SELECT MAX(track) AS name, COUNT(*) AS plays FROM fm_scrobbles
     WHERE user_id = ? AND artist_key = ?
     GROUP BY track_key ORDER BY plays DESC LIMIT 5`,
    [userId, ak]
  );
  const topAlbums = await all(
    `SELECT MAX(album) AS name, COUNT(*) AS plays FROM fm_scrobbles
     WHERE user_id = ? AND artist_key = ? AND album_key != ''
     GROUP BY album_key ORDER BY plays DESC LIMIT 5`,
    [userId, ak]
  );
  return { ...summary, topTracks, topAlbums };
}

async function getAlbumUserStats(userId, artistName, albumName) {
  const args = [userId];
  let where = `user_id = ? AND album_key = ?`;
  args.push(normalizeKey(albumName));
  if (artistName) {
    where += ` AND artist_key = ?`;
    args.push(normalizeKey(artistName));
  }
  const summary = await get(
    `SELECT MAX(artist) AS artist, MAX(album) AS name, artist_key, album_key, COUNT(*) AS plays,
            MIN(played_at) AS first_played, MAX(played_at) AS last_played,
            MAX(image_url) AS image_url
     FROM fm_scrobbles WHERE ${where}`,
    args
  );
  if (!summary || !summary.plays) return null;
  const tracks = await all(
    `SELECT MAX(track) AS name, COUNT(*) AS plays FROM fm_scrobbles
     WHERE user_id = ? AND artist_key = ? AND album_key = ?
     GROUP BY track_key ORDER BY plays DESC LIMIT 10`,
    [userId, summary.artist_key, summary.album_key]
  );
  return { ...summary, tracks };
}

async function getTrackUserStats(userId, artistName, trackName) {
  const args = [userId, normalizeKey(trackName)];
  let where = `user_id = ? AND track_key = ?`;
  if (artistName) {
    where += ` AND artist_key = ?`;
    args.push(normalizeKey(artistName));
  }
  const summary = await get(
    `SELECT MAX(artist) AS artist, MAX(track) AS name, MAX(album) AS album,
            COUNT(*) AS plays, MAX(loved) AS loved,
            MIN(played_at) AS first_played, MAX(played_at) AS last_played,
            MAX(image_url) AS image_url
     FROM fm_scrobbles WHERE ${where}`,
    args
  );
  return summary && summary.plays ? summary : null;
}

/* ───────────── WhoKnows / Global Leaderboards ───────────── */

async function getWhoKnowsArtist(artistName, memberIds = null, limit = 15) {
  const ak = normalizeKey(artistName);
  if (Array.isArray(memberIds) && memberIds.length > 0) {
    const placeholders = memberIds.map(() => "?").join(",");
    return all(
      `SELECT user_id, MAX(artist) AS artist, COUNT(*) AS plays
       FROM fm_scrobbles
       WHERE artist_key = ? AND user_id IN (${placeholders})
       GROUP BY user_id ORDER BY plays DESC LIMIT ?`,
      [ak, ...memberIds, limit]
    );
  }
  return all(
    `SELECT user_id, MAX(artist) AS artist, COUNT(*) AS plays
     FROM fm_scrobbles WHERE artist_key = ?
     GROUP BY user_id ORDER BY plays DESC LIMIT ?`,
    [ak, limit]
  );
}

async function getWhoKnowsAlbum(albumName, artistName = null, memberIds = null, limit = 15) {
  const args = [normalizeKey(albumName)];
  let where = `album_key = ?`;
  if (artistName) {
    where += ` AND artist_key = ?`;
    args.push(normalizeKey(artistName));
  }
  if (Array.isArray(memberIds) && memberIds.length > 0) {
    where += ` AND user_id IN (${memberIds.map(() => "?").join(",")})`;
    args.push(...memberIds);
  }
  args.push(limit);
  return all(
    `SELECT user_id, MAX(artist) AS artist, MAX(album) AS album, COUNT(*) AS plays
     FROM fm_scrobbles WHERE ${where}
     GROUP BY user_id ORDER BY plays DESC LIMIT ?`,
    args
  );
}

async function getWhoKnowsTrack(trackName, artistName = null, memberIds = null, limit = 15) {
  const args = [normalizeKey(trackName)];
  let where = `track_key = ?`;
  if (artistName) {
    where += ` AND artist_key = ?`;
    args.push(normalizeKey(artistName));
  }
  if (Array.isArray(memberIds) && memberIds.length > 0) {
    where += ` AND user_id IN (${memberIds.map(() => "?").join(",")})`;
    args.push(...memberIds);
  }
  args.push(limit);
  return all(
    `SELECT user_id, MAX(artist) AS artist, MAX(track) AS track, COUNT(*) AS plays
     FROM fm_scrobbles WHERE ${where}
     GROUP BY user_id ORDER BY plays DESC LIMIT ?`,
    args
  );
}

/* ───────────── Crowns ───────────── */

async function getCrown(guildId, artistName) {
  return get(
    `SELECT * FROM fm_crowns WHERE guild_id = ? AND artist_key = ?`,
    [guildId, normalizeKey(artistName)]
  );
}

async function setCrown(guildId, artistName, userId, playcount) {
  await run(
    `INSERT INTO fm_crowns (guild_id, artist_key, artist_name, user_id, playcount, claimed_at)
     VALUES (?, ?, ?, ?, ?, unixepoch())
     ON CONFLICT(guild_id, artist_key) DO UPDATE SET
       artist_name = excluded.artist_name,
       user_id = excluded.user_id,
       playcount = excluded.playcount,
       claimed_at = excluded.claimed_at`,
    [guildId, normalizeKey(artistName), artistName, userId, playcount]
  );
}

async function getUserCrowns(guildId, userId, limit = 25) {
  return all(
    `SELECT * FROM fm_crowns WHERE guild_id = ? AND user_id = ? ORDER BY playcount DESC LIMIT ?`,
    [guildId, userId, limit]
  );
}

async function getCrownCount(guildId, userId) {
  const row = await get(
    `SELECT COUNT(*) AS c FROM fm_crowns WHERE guild_id = ? AND user_id = ?`,
    [guildId, userId]
  );
  return Number(row?.c || 0);
}

async function getCrownLeaderboard(guildId, limit = 15) {
  return all(
    `SELECT user_id, COUNT(*) AS crowns, SUM(playcount) AS total_plays
     FROM fm_crowns WHERE guild_id = ?
     GROUP BY user_id ORDER BY crowns DESC, total_plays DESC LIMIT ?`,
    [guildId, limit]
  );
}

/* ───────────── Friends ───────────── */

async function addFriend(userId, label, friendId = null, lastfmUsername = null) {
  await run(
    `INSERT INTO fm_friends (user_id, label, friend_id, lastfm_username)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id, label) DO UPDATE SET
       friend_id = COALESCE(excluded.friend_id, fm_friends.friend_id),
       lastfm_username = COALESCE(excluded.lastfm_username, fm_friends.lastfm_username)`,
    [userId, label.toLowerCase(), friendId, lastfmUsername]
  );
}

async function removeFriend(userId, labelOrId) {
  const rs = await run(
    `DELETE FROM fm_friends WHERE user_id = ? AND (LOWER(label) = LOWER(?) OR friend_id = ? OR LOWER(lastfm_username) = LOWER(?))`,
    [userId, labelOrId, labelOrId, labelOrId]
  );
  return Number(rs.rowsAffected || 0);
}

async function getFriends(userId) {
  return all(`SELECT * FROM fm_friends WHERE user_id = ? ORDER BY created_at DESC`, [userId]);
}

/* ───────────── Discoveries / Streaks / Gaps ───────────── */

async function getRecentDiscoveries(userId, sinceUnix = 0, limit = 15) {
  return all(
    `SELECT MAX(artist) AS artist, COUNT(*) AS plays, MIN(played_at) AS first_played
     FROM fm_scrobbles WHERE user_id = ?
     GROUP BY artist_key
     HAVING MIN(played_at) >= ?
     ORDER BY first_played DESC LIMIT ?`,
    [userId, sinceUnix, limit]
  );
}

async function getPlayTimestamps(userId, artistName = null, limit = 50000) {
  if (artistName) {
    return all(
      `SELECT played_at FROM fm_scrobbles WHERE user_id = ? AND artist_key = ? ORDER BY played_at ASC LIMIT ?`,
      [userId, normalizeKey(artistName), limit]
    );
  }
  return all(
    `SELECT played_at FROM fm_scrobbles WHERE user_id = ? ORDER BY played_at ASC LIMIT ?`,
    [userId, limit]
  );
}

async function getRandomScrobble(guildMemberIds = null) {
  if (Array.isArray(guildMemberIds) && guildMemberIds.length > 0) {
    const ph = guildMemberIds.map(() => "?").join(",");
    return get(
      `SELECT user_id, artist, track, album, image_url, played_at
       FROM fm_scrobbles WHERE user_id IN (${ph})
       ORDER BY RANDOM() LIMIT 1`,
      guildMemberIds
    );
  }
  return get(
    `SELECT user_id, artist, track, album, image_url, played_at
     FROM fm_scrobbles ORDER BY RANDOM() LIMIT 1`
  );
}

/* ───────────── Featured Log ───────────── */

async function logFeatured(guildId, entry) {
  await run(
    `INSERT INTO fm_featured (guild_id, user_id, artist, track, album, image_url)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [guildId, entry.userId, entry.artist, entry.track, entry.album || "", entry.imageUrl || null]
  );
}

async function getFeaturedLog(guildId, limit = 10) {
  return all(
    `SELECT * FROM fm_featured WHERE guild_id = ? ORDER BY featured_at DESC LIMIT ?`,
    [guildId, limit]
  );
}

/* ───────────── Imports & Modify ───────────── */

async function createImportLog(userId, source, fileName = null) {
  const rs = await run(
    `INSERT INTO fm_imports (user_id, source, status, file_name) VALUES (?, ?, 'running', ?)`,
    [userId, source, fileName]
  );
  return Number(rs.lastInsertRowid || 0);
}

async function finishImportLog(importId, stats) {
  await run(
    `UPDATE fm_imports
     SET status = ?, imported_count = ?, skipped_count = ?, total_seen = ?, error = ?, finished_at = unixepoch()
     WHERE id = ?`,
    [
      stats.status || "done",
      stats.imported || 0,
      stats.skipped || 0,
      stats.total || 0,
      stats.error || null,
      importId,
    ]
  );
}

async function getImportLogs(userId, limit = 10) {
  return all(
    `SELECT * FROM fm_imports WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`,
    [userId, limit]
  );
}

async function countRecentFileImports(userId, windowSec = 86400) {
  const since = Math.floor(Date.now() / 1000) - windowSec;
  const row = await get(
    `SELECT COUNT(*) AS c FROM fm_imports
     WHERE user_id = ? AND created_at >= ?
       AND source IN ('file', 'spotify', 'applemusic', 'fmbot', 'csv', 'json')
       AND status IN ('running', 'done')`,
    [userId, since]
  );
  return Number(row?.c || 0);
}

async function deleteScrobblesBySource(userId, source) {
  const rs = await run(
    `DELETE FROM fm_scrobbles WHERE user_id = ? AND source = ?`,
    [userId, source]
  );
  return Number(rs.rowsAffected || 0);
}

async function deleteScrobblesByArtist(userId, artistName) {
  const rs = await run(
    `DELETE FROM fm_scrobbles WHERE user_id = ? AND artist_key = ?`,
    [userId, normalizeKey(artistName)]
  );
  return Number(rs.rowsAffected || 0);
}

async function renameScrobbleArtist(userId, oldName, newName) {
  const rs = await run(
    `UPDATE fm_scrobbles SET artist = ?, artist_key = ? WHERE user_id = ? AND artist_key = ?`,
    [newName.trim(), normalizeKey(newName), userId, normalizeKey(oldName)]
  );
  return Number(rs.rowsAffected || 0);
}

async function deleteAllUserScrobbles(userId) {
  const rs = await run(`DELETE FROM fm_scrobbles WHERE user_id = ?`, [userId]);
  return Number(rs.rowsAffected || 0);
}

/** Get user's entire top artists map for taste comparison (artist_key -> { name, plays }) */
async function getUserArtistMap(userId, sinceUnix = 0, limit = 500) {
  const rows = await getTopArtists(userId, sinceUnix, limit);
  const map = new Map();
  for (const r of rows) {
    map.set(r.key, { name: r.name, plays: Number(r.plays || 0) });
  }
  return map;
}

/** Count distinct guild artists/tracks for jumble/pixel games */
async function getPopularEntities(memberIds, kind = "artist", limit = 100) {
  const ph = memberIds?.length ? memberIds.map(() => "?").join(",") : null;
  const where = ph ? `WHERE user_id IN (${ph})` : "";
  const args = ph ? [...memberIds, limit] : [limit];
  if (kind === "track") {
    return all(
      `SELECT MAX(artist) AS artist, MAX(track) AS name, COUNT(*) AS plays, MAX(image_url) AS image_url
       FROM fm_scrobbles ${where}
       GROUP BY artist_key, track_key ORDER BY plays DESC LIMIT ?`,
      args
    );
  }
  if (kind === "album") {
    const albWhere = ph ? `WHERE user_id IN (${ph}) AND album_key != ''` : `WHERE album_key != ''`;
    return all(
      `SELECT MAX(artist) AS artist, MAX(album) AS name, COUNT(*) AS plays, MAX(image_url) AS image_url
       FROM fm_scrobbles ${albWhere}
       GROUP BY artist_key, album_key ORDER BY plays DESC LIMIT ?`,
      args
    );
  }
  return all(
    `SELECT MAX(artist) AS name, COUNT(*) AS plays, MAX(image_url) AS image_url
     FROM fm_scrobbles ${where}
     GROUP BY artist_key ORDER BY plays DESC LIMIT ?`,
    args
  );
}

module.exports = {
  init,
  isInitialized,
  ensureFmUser,
  getFmUser,
  getFmUserByLastfm,
  updateFmUser,
  getSpotifyPollingUsers,
  getAllLinkedUsers,
  createOAuthState,
  consumeOAuthState,
  cleanupExpiredOAuthStates,
  addScrobble,
  addScrobblesBatch,
  getRecentScrobbles,
  getLatestScrobble,
  searchScrobbles,
  setTrackLoved,
  getScrobbleCounts,
  getSourceBreakdown,
  getTopArtists,
  getTopAlbums,
  getTopTracks,
  getArtistUserStats,
  getAlbumUserStats,
  getTrackUserStats,
  getWhoKnowsArtist,
  getWhoKnowsAlbum,
  getWhoKnowsTrack,
  getCrown,
  setCrown,
  getUserCrowns,
  getCrownCount,
  getCrownLeaderboard,
  addFriend,
  removeFriend,
  getFriends,
  getRecentDiscoveries,
  getPlayTimestamps,
  getRandomScrobble,
  logFeatured,
  getFeaturedLog,
  createImportLog,
  finishImportLog,
  getImportLogs,
  countRecentFileImports,
  deleteScrobblesBySource,
  deleteScrobblesByArtist,
  renameScrobbleArtist,
  deleteAllUserScrobbles,
  getUserArtistMap,
  getPopularEntities,
};
