/* ───────────── Universal Music History Importer ─────────────
 * Supports:
 *  - Last.fm live API history import (full & incremental sync)
 *  - ListenBrainz live API history import
 *  - .fmbot JSON / CSV exports
 *  - Spotify Extended Streaming History (JSON or ZIP)
 *  - Apple Music Play Activity / Daily Tracks (CSV, JSON, or ZIP)
 *  - Generic Last.fm CSV / JSON exports (lastfm-to-csv, lastfmstats, etc.)
 *
 * Uses pure Node.js built-ins (zlib) — zero native dependencies.
 */

const zlib = require("zlib");
const fmDb = require("./db");
const lastfm = require("./lastfm-client");
const external = require("./external-accounts");
const { parseAnyTimestamp } = require("./utils");

const MIN_SPOTIFY_MS = 30_000; // Skip tracks played under 30s (same as Spotify/Last.fm)
const MAX_ZIP_ENTRY_BYTES = 80 * 1024 * 1024; // Safety guard

/* ───────────── Minimal pure-JS ZIP reader (method 0 & 8) ───────────── */

function extractZipFiles(buf) {
  const files = [];
  // Find End of Central Directory signature (0x06054b50) from the tail
  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) return files;

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  let cdOffset = buf.readUInt32LE(eocdOffset + 16);

  for (let i = 0; i < totalEntries && cdOffset + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(cdOffset) !== 0x02014b50) break;
    const method = buf.readUInt16LE(cdOffset + 10);
    const compSize = buf.readUInt32LE(cdOffset + 20);
    const uncompSize = buf.readUInt32LE(cdOffset + 24);
    const nameLen = buf.readUInt16LE(cdOffset + 28);
    const extraLen = buf.readUInt16LE(cdOffset + 30);
    const commentLen = buf.readUInt16LE(cdOffset + 32);
    const localHeaderOffset = buf.readUInt32LE(cdOffset + 42);
    const name = buf.toString("utf8", cdOffset + 46, cdOffset + 46 + nameLen);

    cdOffset += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith("/") || uncompSize > MAX_ZIP_ENTRY_BYTES) continue;
    if (!/\.(json|csv|tsv|txt)$/i.test(name)) continue;

    if (localHeaderOffset + 30 > buf.length) continue;
    if (buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) continue;
    const lNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
    const compSlice = buf.subarray(dataStart, dataStart + compSize);

    try {
      let content = null;
      if (method === 0) content = compSlice;
      else if (method === 8) content = zlib.inflateRawSync(compSlice);
      if (content) files.push({ name, text: content.toString("utf8") });
    } catch (_) {
      // Skip unreadable entry
    }
  }
  return files;
}

/* ───────────── CSV parser (RFC 4180 quotes-aware) ───────────── */

function parseCsvRows(text) {
  const clean = text.replace(/^\uFEFF/, ""); // strip UTF-8 BOM
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;

  // Auto-detect delimiter from first line (comma vs tab vs semicolon)
  const firstLine = clean.split(/\r?\n/, 1)[0] || "";
  let delim = ",";
  const tabCount = (firstLine.match(/\t/g) || []).length;
  const commaCount = (firstLine.match(/,/g) || []).length;
  const semiCount = (firstLine.match(/;/g) || []).length;
  if (tabCount > commaCount && tabCount > semiCount) delim = "\t";
  else if (semiCount > commaCount && semiCount > tabCount) delim = ";";

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delim) {
      row.push(field);
      field = "";
    } else if (ch === "\n") {
      row.push(field);
      if (row.some((c) => c.trim().length > 0)) rows.push(row);
      row = [];
      field = "";
    } else if (ch === "\r") {
      // ignore
    } else {
      field += ch;
    }
  }
  row.push(field);
  if (row.some((c) => c.trim().length > 0)) rows.push(row);
  return rows;
}

/* ───────────── Record parsers (auto-detect format) ───────────── */

function parseJsonRecords(text, userId, guildId, hintSource = "auto") {
  let data;
  try {
    data = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (err) {
    throw new Error(`Invalid JSON file: ${err.message}`);
  }

  // Unwrap wrapper objects (.fmbot / lastfmstats / custom exports)
  let items = null;
  if (Array.isArray(data)) items = data;
  else if (Array.isArray(data.scrobbles)) items = data.scrobbles;
  else if (Array.isArray(data.plays)) items = data.plays;
  else if (Array.isArray(data.tracks)) items = data.tracks;
  else if (Array.isArray(data.history)) items = data.history;
  else if (Array.isArray(data.recenttracks?.track)) items = data.recenttracks.track;
  else if (Array.isArray(data.items)) items = data.items;
  else if (Array.isArray(data.data)) items = data.data;

  if (!items) throw new Error("Unrecognized JSON structure — expected an array of plays/scrobbles.");

  const entries = [];
  let detectedSource = hintSource === "auto" ? "json" : hintSource;

  for (const it of items) {
    if (!it || typeof it !== "object") continue;

    // 1. Spotify Extended Streaming History (`master_metadata_track_name`)
    if ("master_metadata_track_name" in it || ("ts" in it && "ms_played" in it)) {
      if (detectedSource === "json" || hintSource === "auto") detectedSource = "spotify";
      const track = it.master_metadata_track_name || it.trackName;
      const artist = it.master_metadata_album_artist_name || it.artistName;
      const album = it.master_metadata_album_album_name || "";
      const msPlayed = Number(it.ms_played ?? it.msPlayed ?? 0);
      const playedAt = parseAnyTimestamp(it.ts || it.endTime);
      if (!track || !artist || playedAt <= 0 || msPlayed < MIN_SPOTIFY_MS) continue;
      entries.push({
        userId, guildId,
        artist, track, album,
        msPlayed,
        playedAt,
        uri: it.spotify_track_uri || null,
        source: hintSource === "auto" ? "spotify" : hintSource,
      });
      continue;
    }

    // 2. Spotify Account Data basic streaming history (`endTime`, `artistName`, `trackName`, `msPlayed`)
    if ("artistName" in it && "trackName" in it && "endTime" in it) {
      if (detectedSource === "json" || hintSource === "auto") detectedSource = "spotify";
      const msPlayed = Number(it.msPlayed || 0);
      const playedAt = parseAnyTimestamp(it.endTime);
      if (msPlayed < MIN_SPOTIFY_MS || playedAt <= 0) continue;
      entries.push({
        userId, guildId,
        artist: it.artistName,
        track: it.trackName,
        album: "",
        msPlayed,
        playedAt,
        source: hintSource === "auto" ? "spotify" : hintSource,
      });
      continue;
    }

    // 3. Apple Music JSON export
    if ("Song Name" in it || ("trackDescription" in it && "eventStartTimestamp" in it)) {
      if (detectedSource === "json" || hintSource === "auto") detectedSource = "applemusic";
      const track = it["Song Name"] || it.trackName || "";
      const artist = it["Artist Name"] || it.artistName || "";
      const album = it["Container Name"] || it["Album Name"] || it.albumName || "";
      const msPlayed = Number(it["Play Duration Milliseconds"] || it.playDurationMilliseconds || 0);
      const playedAt = parseAnyTimestamp(it["Event Start Timestamp"] || it["Event End Timestamp"] || it.eventStartTimestamp || it["Date Played"]);
      if (!track || !artist || playedAt <= 0) continue;
      if (msPlayed > 0 && msPlayed < 20_000) continue;
      entries.push({
        userId, guildId,
        artist, track, album,
        msPlayed,
        playedAt,
        source: hintSource === "auto" ? "applemusic" : hintSource,
      });
      continue;
    }

    // 4. .fmbot / Last.fm / generic JSON export
    const artist =
      typeof it.artist === "string" ? it.artist
        : (it.artist?.["#text"] || it.artist?.name || it.artistName || it.Artist || it.artist_name || "");
    const track =
      it.track?.name || (typeof it.track === "string" ? it.track : "") ||
      it.trackName || it.name || it.Name || it.Track || it.title || it.track_name || "";
    const album =
      typeof it.album === "string" ? it.album
        : (it.album?.["#text"] || it.album?.name || it.albumName || it.Album || it.album_name || "");
    const rawTs =
      it.timePlayed || it.time_played || it.playedAt || it.played_at ||
      it.timestamp || it.Timestamp || it.date?.uts || it.uts || it.date || it.ts || it.listened_at;
    const playedAt = parseAnyTimestamp(rawTs);
    const msPlayed = Number(it.msPlayed || it.ms_played || it.durationMs || it.duration_ms || 0);
    const loved = it.loved === "1" || it.loved === true || it.loved === 1;

    if (!artist || !track || playedAt <= 0) continue;
    if (detectedSource === "json" && ("timePlayed" in it || "albumName" in it)) {
      detectedSource = "fmbot";
    }
    entries.push({
      userId, guildId,
      artist: String(artist),
      track: String(track),
      album: String(album || ""),
      msPlayed,
      loved,
      playedAt,
      source: hintSource === "auto" ? detectedSource : hintSource,
    });
  }

  return { entries, source: detectedSource };
}

function parseCsvRecords(text, userId, guildId, hintSource = "auto") {
  const rows = parseCsvRows(text);
  if (!rows.length) throw new Error("Empty CSV file.");

  const rawHeader = rows[0].map((h) => h.trim().toLowerCase());
  const hasHeader = rawHeader.some((h) =>
    /(artist|track|song|album|date|time|timestamp|uts|play)/.test(h)
  );

  let entries = [];
  let detectedSource = hintSource === "auto" ? "csv" : hintSource;

  if (!hasHeader && rows[0].length >= 4) {
    // Classic headerless lastfm-to-csv: artist, album, track, date
    for (const r of rows) {
      const [artist, album, track, dateStr] = r;
      const playedAt = parseAnyTimestamp(dateStr);
      if (!artist || !track || playedAt <= 0) continue;
      entries.push({
        userId, guildId,
        artist: artist.trim(),
        album: (album || "").trim(),
        track: track.trim(),
        playedAt,
        source: hintSource === "auto" ? "lastfm" : hintSource,
      });
    }
    return { entries, source: hintSource === "auto" ? "lastfm" : hintSource };
  }

  const col = (...candidates) => {
    for (const c of candidates) {
      const idx = rawHeader.findIndex((h) => h === c || h.includes(c));
      if (idx !== -1) return idx;
    }
    return -1;
  };

  const iArtist = col("artist name", "artist_name", "artist", "content name");
  const iTrack = col("song name", "track name", "track_name", "track", "title", "song");
  const iAlbum = col("container name", "album name", "album_name", "album", "release");
  const iTime = col("event start timestamp", "event end timestamp", "time played", "timeplayed", "played_at", "timestamp", "uts", "date played", "date", "ts");
  const iDur = col("play duration milliseconds", "ms_played", "msplayed", "duration_ms", "duration");
  const iLoved = col("loved", "favorite", "liked");

  if (rawHeader.some((h) => h.includes("event start timestamp") || h.includes("apple music") || h.includes("play duration milliseconds"))) {
    if (hintSource === "auto") detectedSource = "applemusic";
  } else if (rawHeader.some((h) => h.includes("timeplayed") || h.includes("fmbot"))) {
    if (hintSource === "auto") detectedSource = "fmbot";
  }

  if (iArtist === -1 || iTrack === -1 || iTime === -1) {
    throw new Error(
      `Could not detect required columns (artist, track, timestamp). Found headers: ${rawHeader.slice(0, 10).join(", ")}`
    );
  }

  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    const artist = (r[iArtist] || "").trim();
    const track = (r[iTrack] || "").trim();
    const album = iAlbum !== -1 ? (r[iAlbum] || "").trim() : "";
    const playedAt = parseAnyTimestamp(r[iTime]);
    const msPlayed = iDur !== -1 ? Number(r[iDur] || 0) : 0;
    const loved = iLoved !== -1 ? /^(1|true|yes)$/i.test((r[iLoved] || "").trim()) : false;
    if (!artist || !track || playedAt <= 0) continue;
    entries.push({
      userId, guildId,
      artist, track, album,
      msPlayed: Number.isFinite(msPlayed) ? msPlayed : 0,
      loved,
      playedAt,
      source: detectedSource,
    });
  }

  return { entries, source: detectedSource };
}

/* ───────────── Public Importers ───────────── */

/**
 * Import from a Discord attachment Buffer (JSON, CSV, TSV, TXT, or ZIP archive).
 */
async function importFromBuffer(userId, guildId, buffer, fileName, hintSource = "auto") {
  const lower = String(fileName || "").toLowerCase();
  const importId = await fmDb.createImportLog(userId, hintSource === "auto" ? "file" : hintSource, fileName);

  try {
    let allEntries = [];
    let resolvedSource = hintSource === "auto" ? "file" : hintSource;

    if (lower.endsWith(".zip")) {
      const files = extractZipFiles(buffer);
      if (!files.length) throw new Error("No JSON/CSV history files found inside this ZIP archive.");
      for (const f of files) {
        try {
          const parsed = f.name.toLowerCase().endsWith(".json")
            ? parseJsonRecords(f.text, userId, guildId, hintSource)
            : parseCsvRecords(f.text, userId, guildId, hintSource);
          allEntries.push(...parsed.entries);
          if (hintSource === "auto" && parsed.source) resolvedSource = parsed.source;
        } catch (_) {
          // Skip non-history files (e.g. playlists/settings inside Spotify ZIP)
        }
      }
      if (!allEntries.length) {
        throw new Error("ZIP archive contained JSON/CSV files, but no recognizable play history entries.");
      }
    } else {
      const text = buffer.toString("utf8");
      const trimmed = text.trimStart();
      const parsed = lower.endsWith(".json") || trimmed.startsWith("[") || trimmed.startsWith("{")
        ? parseJsonRecords(text, userId, guildId, hintSource)
        : parseCsvRecords(text, userId, guildId, hintSource);
      allEntries = parsed.entries;
      resolvedSource = parsed.source;
    }

    if (!allEntries.length) {
      await fmDb.finishImportLog(importId, { status: "done", imported: 0, skipped: 0, total: 0 });
      return { importId, source: resolvedSource, total: 0, imported: 0, skipped: 0 };
    }

    const { inserted, skipped } = await fmDb.addScrobblesBatch(allEntries);
    await fmDb.finishImportLog(importId, {
      status: "done",
      imported: inserted,
      skipped,
      total: allEntries.length,
    });

    const user = await fmDb.getFmUser(userId);
    await fmDb.updateFmUser(userId, {
      total_imported: Number(user?.total_imported || 0) + inserted,
      ...(resolvedSource === "applemusic" && !user?.apple_music_label
        ? { apple_music_label: `Imported (${fileName})` }
        : {}),
    });

    return {
      importId,
      source: resolvedSource,
      total: allEntries.length,
      imported: inserted,
      skipped,
    };
  } catch (err) {
    await fmDb.finishImportLog(importId, { status: "failed", error: String(err.message || err) });
    throw err;
  }
}

/**
 * Import listening history directly from Last.fm API.
 * Supports incremental sync (`sinceUnix`) and `maxPages` safety cap (200 scrobbles/page).
 */
async function importFromLastfm(userId, guildId, username, opts = {}) {
  const maxPages = Math.min(opts.maxPages || 50, 250); // up to 50,000 plays per run
  const sinceUnix = opts.sinceUnix || 0;
  const onProgress = typeof opts.onProgress === "function" ? opts.onProgress : null;

  const importId = await fmDb.createImportLog(userId, "lastfm", `lastfm:${username}`);
  let totalSeen = 0;
  let totalInserted = 0;
  let totalSkipped = 0;
  let latestTs = 0;
  let totalPages = 1;

  try {
    for (let page = 1; page <= maxPages; page++) {
      const res = await lastfm.getRecentTracks(username, {
        limit: 200,
        page,
        from: sinceUnix > 0 ? sinceUnix + 1 : undefined,
      });

      totalPages = Math.max(1, res.attr.totalPages || 1);
      const batch = res.tracks
        .filter((t) => !t.nowPlaying && t.playedAt > 0)
        .map((t) => ({
          userId,
          guildId,
          artist: t.artist,
          track: t.track,
          album: t.album,
          imageUrl: t.imageUrl,
          uri: t.url,
          loved: t.loved,
          playedAt: t.playedAt,
          source: "lastfm",
        }));

      if (batch.length > 0) {
        for (const b of batch) {
          if (b.playedAt > latestTs) latestTs = b.playedAt;
        }
        const { inserted, skipped } = await fmDb.addScrobblesBatch(batch);
        totalInserted += inserted;
        totalSkipped += skipped;
        totalSeen += batch.length;
      }

      if (onProgress && (page === 1 || page % 5 === 0 || page === totalPages || page === maxPages)) {
        await onProgress({ page, totalPages: Math.min(totalPages, maxPages), realTotalPages: totalPages, inserted: totalInserted, skipped: totalSkipped, seen: totalSeen });
      }

      if (page >= totalPages || res.tracks.length === 0) break;

      // Polite Last.fm rate-limit delay (~4 req/sec)
      await new Promise((r) => setTimeout(r, 240));
    }

    await fmDb.finishImportLog(importId, {
      status: "done",
      imported: totalInserted,
      skipped: totalSkipped,
      total: totalSeen,
    });

    const user = await fmDb.getFmUser(userId);
    const patch = {
      total_imported: Number(user?.total_imported || 0) + totalInserted,
    };
    if (latestTs > Number(user?.last_sync_at || 0)) {
      patch.last_sync_at = latestTs;
    }
    if (!user?.lastfm_username) {
      patch.lastfm_username = username;
    }
    await fmDb.updateFmUser(userId, patch);

    return {
      importId,
      source: "lastfm",
      username,
      total: totalSeen,
      imported: totalInserted,
      skipped: totalSkipped,
      totalPages,
      capped: totalPages > maxPages,
    };
  } catch (err) {
    await fmDb.finishImportLog(importId, {
      status: "failed",
      imported: totalInserted,
      skipped: totalSkipped,
      total: totalSeen,
      error: String(err.message || err),
    });
    throw err;
  }
}

/**
 * Import listening history directly from ListenBrainz API (free, no key needed).
 */
async function importFromListenBrainz(userId, guildId, username, opts = {}) {
  const maxPages = Math.min(opts.maxPages || 20, 100); // 100 listens/page
  const importId = await fmDb.createImportLog(userId, "listenbrainz", `listenbrainz:${username}`);
  let maxTs = undefined;
  let totalSeen = 0;
  let totalInserted = 0;
  let totalSkipped = 0;

  try {
    for (let page = 1; page <= maxPages; page++) {
      const listens = await external.lbGetUserListens(username, { count: 100, maxTs });
      if (!listens.length) break;

      const batch = listens.map((l) => ({
        userId,
        guildId,
        artist: l.artist,
        track: l.track,
        album: l.album,
        durationMs: l.durationMs,
        playedAt: l.playedAt,
        source: "listenbrainz",
      }));
      const { inserted, skipped } = await fmDb.addScrobblesBatch(batch);
      totalInserted += inserted;
      totalSkipped += skipped;
      totalSeen += batch.length;

      const oldest = Math.min(...listens.map((l) => l.playedAt));
      if (!Number.isFinite(oldest) || oldest <= 0) break;
      maxTs = oldest - 1;

      if (listens.length < 100) break;
      await new Promise((r) => setTimeout(r, 250));
    }

    await fmDb.finishImportLog(importId, {
      status: "done",
      imported: totalInserted,
      skipped: totalSkipped,
      total: totalSeen,
    });
    await fmDb.updateFmUser(userId, { listenbrainz_username: username });

    return {
      importId,
      source: "listenbrainz",
      username,
      total: totalSeen,
      imported: totalInserted,
      skipped: totalSkipped,
    };
  } catch (err) {
    await fmDb.finishImportLog(importId, { status: "failed", error: String(err.message || err) });
    throw err;
  }
}

module.exports = {
  extractZipFiles,
  parseCsvRows,
  parseJsonRecords,
  parseCsvRecords,
  importFromBuffer,
  importFromLastfm,
  importFromListenBrainz,
};
