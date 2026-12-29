/* ───────────── FM Analytics, Live Now Playing, Metadata & Social Engine ─────────────
 * Clean, focused .fmbot engine:
 *   - Live Now Playing across Spotify Live → Kurumi VC / Other Bot / Presence → Last.fm → DB
 *   - Rich Artist / Album / Track details via Spotify + MusicBrainz + Wikipedia + iTunes + Last.fm
 *   - Paginated Lyrics via LRCLIB
 *   - Exact play counts (track / artist / album / total), WhoKnows, Crowns, Taste
 *   - Zero leaked OAuth links anywhere in public embeds
 */

const { EmbedBuilder, ButtonBuilder, ButtonStyle } = require("discord.js");
const fmDb = require("./db");
const lastfm = require("./lastfm-client");
const spotify = require("./spotify-client");
const metadata = require("./metadata-client");
const scrobbler = require("./scrobbler");
const {
  normalizeKey,
  parsePeriod,
  fmtNum,
  fmtMs,
  fmtListeningTime,
  discordRelTime,
  discordDate,
  bar,
  trunc,
  safeUrl,
  safeLinkButton,
  spotifySearchUrl,
  lastfmTrackUrl,
  makeEmbed,
  makeButtonRows,
  sourceLabel,
} = require("./utils");

const ACCENT = 0xd51007;      // Last.fm crimson
const SPOTIFY_GREEN = 0x1db954;
const CROWN_GOLD = 0xf5b301;
const TASTE_PURPLE = 0x9b59b6;
const SUCCESS_GREEN = 0x22c55e;
const INFO_BLUE = 0x0ea5e9;
const WARN_AMBER = 0xf59e0b;

const CROWN_MIN_PLAYS = 10;

/** Encode a string as base64url guaranteed to fit under maxLen chars without corrupting UTF-8. */
function safeB64(input, maxLen = 64) {
  let s = String(input || "");
  while (s.length > 0) {
    const enc = Buffer.from(s, "utf8").toString("base64url");
    if (enc.length <= maxLen) return enc;
    s = s.slice(0, -1);
  }
  return "";
}

/* ───────────── Helper: Live track across Spotify → VC/Other Bot/Presence → Last.fm → DB ───────────── */

async function getNowPlayingInfo(userId) {
  const u = await fmDb.getFmUser(userId);
  let current = null;
  let source = null;
  let totalScrobbles = 0;

  // 1. Live Spotify currently playing (if linked & configured)
  if (u?.spotify_refresh_token && spotify.isConfigured()) {
    try {
      const sp = await spotify.getCurrentlyPlaying(userId);
      if (sp && sp.track) {
        current = {
          artist: sp.artist,
          track: sp.track,
          album: sp.album || "",
          imageUrl: sp.imageUrl || null,
          url: sp.url || null,
          spotifyUrl: sp.url || null,
          nowPlaying: sp.isPlaying,
          loved: false,
          playedAt: Math.floor(Date.now() / 1000),
          progressMs: sp.progressMs || 0,
          durationMs: sp.durationMs || 0,
        };
        source = sp.isPlaying ? "Spotify Live" : "Spotify Paused";
      }
    } catch (_) {}
  }

  // 2. Live cache from Kurumi VC / Other Music Bots / Discord Presence
  if (!current) {
    const cached = scrobbler.getLiveTrackFromCache(userId);
    if (cached && cached.nowPlaying) {
      current = {
        artist: cached.artist,
        track: cached.track,
        album: cached.album || "",
        imageUrl: cached.imageUrl || null,
        url: cached.url || null,
        spotifyUrl: cached.spotifyUrl || null,
        nowPlaying: true,
        loved: false,
        playedAt: Math.floor(cached.updatedAt / 1000),
        progressMs: cached.progressMs || 0,
        durationMs: cached.durationMs || 0,
      };
      source = cached.source || "Live";
    }
  }

  // 3. Last.fm recent track (if linked & configured)
  if (!current && u?.lastfm_username && lastfm.isConfigured()) {
    try {
      const rt = await lastfm.getRecentTracks(u.lastfm_username, { limit: 1 });
      if (rt.tracks.length > 0) {
        const t = rt.tracks[0];
        current = {
          artist: t.artist,
          track: t.track,
          album: t.album || "",
          imageUrl: t.imageUrl || null,
          url: t.url || lastfmTrackUrl(t.artist, t.track),
          spotifyUrl: null,
          nowPlaying: t.nowPlaying,
          loved: t.loved,
          playedAt: t.playedAt,
        };
        source = "Last.fm";
        totalScrobbles = rt.attr.total || 0;
      }
    } catch (_) {}
  }

  // 4. Latest recorded scrobble in local/Turso DB
  const localLatest = await fmDb.getLatestScrobble(userId);
  const localCounts = await fmDb.getScrobbleCounts(userId);
  if (!current && localLatest) {
    current = {
      artist: localLatest.artist,
      track: localLatest.track,
      album: localLatest.album || "",
      imageUrl: localLatest.image_url || null,
      url: localLatest.uri || lastfmTrackUrl(localLatest.artist, localLatest.track),
      spotifyUrl: localLatest.uri && localLatest.uri.includes("open.spotify.com") ? localLatest.uri : null,
      nowPlaying: false,
      loved: !!localLatest.loved,
      playedAt: Number(localLatest.played_at || 0),
    };
    source = sourceLabel(localLatest.source);
  }

  if (!totalScrobbles) totalScrobbles = Number(localCounts?.plays || 0);
  else totalScrobbles = Math.max(totalScrobbles, Number(localCounts?.plays || 0));

  let trackPlays = 0;
  let artistPlays = 0;
  let albumPlays = 0;

  if (current) {
    const [ts, as, albs] = await Promise.all([
      fmDb.getTrackUserStats(userId, current.artist, current.track),
      fmDb.getArtistUserStats(userId, current.artist),
      current.album ? fmDb.getAlbumUserStats(userId, current.artist, current.album) : Promise.resolve(null),
    ]);
    trackPlays = Number(ts?.plays || 0);
    artistPlays = Number(as?.plays || 0);
    albumPlays = Number(albs?.plays || 0);
    if (!current.loved && ts?.loved) current.loved = true;
    if (!current.imageUrl && ts?.image_url) current.imageUrl = ts.image_url;

    if ((trackPlays === 0 || !current.imageUrl) && u?.lastfm_username && lastfm.isConfigured()) {
      try {
        const ti = await lastfm.getTrackInfo(current.artist, current.track, u.lastfm_username);
        if (ti) {
          if (trackPlays === 0 && ti.userPlaycount !== null) trackPlays = ti.userPlaycount;
          if (!current.loved && ti.userLoved) current.loved = true;
          if (!current.imageUrl && ti.imageUrl) current.imageUrl = ti.imageUrl;
        }
      } catch (_) {}
    }
  }

  return { user: u, current, source, totalScrobbles, trackPlays, artistPlays, albumPlays };
}

/* ───────────── /fm (Live Now Playing + Play Counts) ───────────── */

async function buildFmPayload(discordUser, fmUserId) {
  const { user, current, source, totalScrobbles, trackPlays, artistPlays, albumPlays } = await getNowPlayingInfo(fmUserId);

  if (!current) {
    const embed = makeEmbed({
      color: WARN_AMBER,
      author: { name: discordUser.username, iconURL: discordUser.displayAvatarURL() },
      title: "No Listening History Yet",
      description:
        "Connect an account or play music in a voice channel to start recording:\n\n" +
        "• **Spotify (Live)** — `/connect spotify` *(private link)*\n" +
        "• **Last.fm** — `/connect lastfm`\n" +
        "• **VC Music** — Play anything with Kurumi or another music bot in VC!\n" +
        "• **History Import** — `/import lastfm`, `/import spotify`, `/import applemusic`, `/import fmbot`",
    });
    return { embeds: [embed] };
  }

  const heart = current.loved ? " ❤️" : "";
  const statusTag = current.nowPlaying ? "🟢 Live Now Playing" : "Last Played";
  const albumLine = current.album ? ` • *${trunc(current.album, 50)}*` : "";
  const progressLine =
    current.nowPlaying && current.durationMs > 0
      ? `\n\`${fmtMs(current.progressMs)} ${bar(current.progressMs, current.durationMs, 14)} ${fmtMs(current.durationMs)}\``
      : "";

  const statsLine =
    `\n\n**Track Plays:** ${fmtNum(trackPlays || (current.nowPlaying ? 0 : 1))} · ` +
    `**Artist Plays:** ${fmtNum(artistPlays)}` +
    (current.album && albumPlays > 0 ? ` · **Album Plays:** ${fmtNum(albumPlays)}` : "");

  const embed = new EmbedBuilder()
    .setColor(current.nowPlaying ? SPOTIFY_GREEN : ACCENT)
    .setAuthor({
      name: `${statusTag} — ${discordUser.username}${user?.spotify_display_name && /spotify/i.test(source || "") ? ` (${user.spotify_display_name})` : user?.lastfm_username ? ` (${user.lastfm_username})` : ""}`,
      iconURL: discordUser.displayAvatarURL(),
    })
    .setDescription(
      `### **${trunc(current.track, 64)}**${heart}\n` +
      `**${trunc(current.artist, 48)}**${albumLine}` +
      progressLine +
      statsLine
    )
    .setFooter({ text: `${fmtNum(totalScrobbles)} total plays • via ${source}` });

  if (current.imageUrl && safeUrl(current.imageUrl)) {
    embed.setThumbnail(current.imageUrl);
  }
  if (!current.nowPlaying && current.playedAt > 0) {
    embed.setTimestamp(current.playedAt * 1000);
  }

  const wkArtistB64 = safeB64(current.artist, 60);
  const trackMetaB64 = safeB64(`${current.artist}|${current.track}`, 64);

  const buttons = [
    new ButtonBuilder()
      .setCustomId(`fm:refresh_fm:${fmUserId}`)
      .setEmoji("🔄")
      .setLabel("Refresh")
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`fm:lyrics_for:${trackMetaB64}`)
      .setEmoji("🎤")
      .setLabel("Lyrics")
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`fm:artist_for:${wkArtistB64}`)
      .setEmoji("👤")
      .setLabel("Artist")
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`fm:love:${fmUserId}`)
      .setEmoji("❤️")
      .setStyle(current.loved ? ButtonStyle.Danger : ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`fm:wk_artist:${wkArtistB64}`)
      .setEmoji("👥")
      .setLabel("WK")
      .setStyle(ButtonStyle.Primary),
  ];

  return { embeds: [embed], components: makeButtonRows(buttons) };
}

/* ───────────── /recent ───────────── */

async function buildRecentPayload(discordUser, userId, { limit = 10, filter = null } = {}) {
  const safeLimit = Math.min(20, Math.max(1, limit));
  const u = await fmDb.getFmUser(userId);
  let rows = await fmDb.getRecentScrobbles(userId, safeLimit, filter);

  if (!rows.length && !filter && u?.lastfm_username && lastfm.isConfigured()) {
    try {
      const rt = await lastfm.getRecentTracks(u.lastfm_username, { limit: safeLimit });
      rows = rt.tracks.map((t) => ({
        artist: t.artist,
        track: t.track,
        album: t.album,
        played_at: t.playedAt,
        nowPlaying: t.nowPlaying,
        loved: t.loved ? 1 : 0,
        source: "lastfm",
      }));
    } catch (_) {}
  }

  const embed = new EmbedBuilder()
    .setColor(ACCENT)
    .setAuthor({
      name: `Recent History — ${discordUser.username}${filter ? ` (filter: ${filter})` : ""}`,
      iconURL: discordUser.displayAvatarURL(),
    });

  if (!rows.length) {
    embed.setDescription(filter ? `No plays matched **${filter}**.` : "No listening history recorded yet.");
    return { embeds: [embed] };
  }

  const lines = rows.map((r) => {
    const time = r.nowPlaying ? "🟢 now" : discordRelTime(r.played_at);
    const heart = r.loved ? " ❤️" : "";
    const srcTag = r.source === "other_bot" ? " `[bot]`" : r.source === "bot" ? " `[vc]`" : r.source === "spotify_live" || r.source === "spotify_poll" ? " `[sp]`" : "";
    return `• **${trunc(r.track, 38)}** — ${trunc(r.artist, 28)}${heart}${srcTag} · ${time}`;
  });
  embed.setDescription(lines.join("\n"));
  const counts = await fmDb.getScrobbleCounts(userId);
  embed.setFooter({ text: `${rows.length} shown • ${fmtNum(counts?.plays || 0)} total recorded plays • [sp] Spotify [vc] Kurumi [bot] Other Bot` });

  const btns = [
    new ButtonBuilder().setCustomId(`fm:refresh_recent:${userId}`).setLabel("Refresh").setEmoji("🔄").setStyle(ButtonStyle.Secondary),
  ];

  return { embeds: [embed], components: makeButtonRows(btns) };
}

/* ───────────── /profile ───────────── */

async function buildProfilePayload(client, guildId, discordUser, userId) {
  const u = await fmDb.getFmUser(userId);
  const counts = await fmDb.getScrobbleCounts(userId);
  const sources = await fmDb.getSourceBreakdown(userId);
  const crownCount = guildId ? await fmDb.getCrownCount(guildId, userId) : 0;
  const topArtists = await fmDb.getTopArtists(userId, 0, 5);

  let lfmInfo = null;
  if (u?.lastfm_username && lastfm.isConfigured()) {
    try { lfmInfo = await lastfm.getUserInfo(u.lastfm_username); } catch (_) {}
  }

  const embed = new EmbedBuilder()
    .setColor(ACCENT)
    .setAuthor({ name: `${discordUser.username}'s Music Profile`, iconURL: discordUser.displayAvatarURL() })
    .setThumbnail(lfmInfo?.imageUrl || discordUser.displayAvatarURL());

  const totalPlays = Math.max(Number(counts?.plays || 0), Number(lfmInfo?.playcount || 0));
  embed.addFields(
    {
      name: "Listening Stats",
      value:
        `Total Plays: **${fmtNum(totalPlays)}**\n` +
        `Artists: **${fmtNum(Math.max(counts?.artists || 0, lfmInfo?.artistCount || 0))}** · ` +
        `Albums: **${fmtNum(Math.max(counts?.albums || 0, lfmInfo?.albumCount || 0))}** · ` +
        `Tracks: **${fmtNum(Math.max(counts?.tracks || 0, lfmInfo?.trackCount || 0))}**\n` +
        (Number(counts?.total_ms || 0) > 0 ? `Listening Time: **${fmtListeningTime(counts.total_ms)}**\n` : "") +
        (guildId ? `Server Crowns: **👑 ${fmtNum(crownCount)}**\n` : "") +
        (counts?.first_played ? `First Play: ${discordDate(counts.first_played)}` : ""),
      inline: false,
    },
    {
      name: "Connected Accounts",
      value:
        `Spotify: ${u?.spotify_refresh_token ? `✅ **${u.spotify_display_name || "Connected"}**${u.spotify_poll_enabled ? " *(live scrobbling ON)*" : " *(paused)*"}` : "❌ Not linked (`/connect spotify`)"}\n` +
        `Last.fm: ${u?.lastfm_username ? `✅ **${u.lastfm_username}**${u.lastfm_session_key ? " *(scrobbling ON)*" : " *(read-only)*"}` : "❌ Not linked"}\n` +
        `ListenBrainz: ${u?.listenbrainz_username ? `✅ **${u.listenbrainz_username}**` : "❌ Not linked"}\n` +
        `VC & Other-Bot Tracking: **${!u || u.bot_scrobbling ? "ON" : "OFF"}**`,
      inline: false,
    }
  );

  if (sources.length) {
    embed.addFields({
      name: "Plays by Source",
      value: sources.map((s) => `• ${sourceLabel(s.source)}: **${fmtNum(s.plays)}**`).join("\n"),
      inline: true,
    });
  }

  if (topArtists.length) {
    embed.addFields({
      name: "Top Artists",
      value: topArtists.map((a, i) => `${i + 1}. **${trunc(a.name, 26)}** (${fmtNum(a.plays)})`).join("\n"),
      inline: true,
    });
  }

  return { embeds: [embed] };
}

/* ───────────── /top overview & /top artists|albums|tracks ───────────── */

async function buildOverviewPayload(discordUser, userId, periodRaw = "7day") {
  const period = parsePeriod(periodRaw);
  const since = period.seconds > 0 ? Math.floor(Date.now() / 1000) - period.seconds : 0;
  const [counts, artists, albums, tracks] = await Promise.all([
    fmDb.getScrobbleCounts(userId, since),
    fmDb.getTopArtists(userId, since, 5),
    fmDb.getTopAlbums(userId, since, 5),
    fmDb.getTopTracks(userId, since, 5),
  ]);

  const embed = new EmbedBuilder()
    .setColor(ACCENT)
    .setAuthor({ name: `Overview (${period.label}) — ${discordUser.username}`, iconURL: discordUser.displayAvatarURL() })
    .setDescription(
      `**${fmtNum(counts?.plays || 0)}** plays · **${fmtNum(counts?.artists || 0)}** artists · **${fmtNum(counts?.albums || 0)}** albums · **${fmtNum(counts?.tracks || 0)}** tracks` +
      (Number(counts?.total_ms || 0) > 0 ? ` · **${fmtListeningTime(counts.total_ms)}**` : "")
    );

  if (artists.length) {
    embed.addFields({
      name: "Top Artists",
      value: artists.map((a, i) => `${i + 1}. **${trunc(a.name, 28)}** (${fmtNum(a.plays)})`).join("\n"),
      inline: true,
    });
  }
  if (tracks.length) {
    embed.addFields({
      name: "Top Tracks",
      value: tracks.map((t, i) => `${i + 1}. **${trunc(t.name, 24)}** — ${trunc(t.artist, 18)} (${fmtNum(t.plays)})`).join("\n"),
      inline: true,
    });
  }
  if (albums.length) {
    embed.addFields({
      name: "Top Albums",
      value: albums.map((a, i) => `${i + 1}. **${trunc(a.name, 26)}** — ${trunc(a.artist, 18)} (${fmtNum(a.plays)})`).join("\n"),
      inline: false,
    });
  }
  if (!artists.length && !tracks.length) {
    embed.setDescription("No recorded plays for this period yet.");
  }
  return { embeds: [embed] };
}

async function buildTopPayload(discordUser, userId, kind, periodRaw = "overall", limit = 10, artistFilter = null) {
  const period = parsePeriod(periodRaw);
  const since = period.seconds > 0 ? Math.floor(Date.now() / 1000) - period.seconds : 0;
  const u = await fmDb.getFmUser(userId);
  const safeLimit = Math.min(25, Math.max(1, limit));

  let rows = [];
  if (kind === "artists") rows = await fmDb.getTopArtists(userId, since, safeLimit);
  else if (kind === "albums") rows = await fmDb.getTopAlbums(userId, since, safeLimit, artistFilter);
  else rows = await fmDb.getTopTracks(userId, since, safeLimit, artistFilter);

  if (!rows.length && !artistFilter && u?.lastfm_username && lastfm.isConfigured()) {
    try {
      if (kind === "artists") rows = await lastfm.getTopArtists(u.lastfm_username, period.lastfmPeriod, safeLimit);
      else if (kind === "albums") rows = await lastfm.getTopAlbums(u.lastfm_username, period.lastfmPeriod, safeLimit);
      else rows = await lastfm.getTopTracks(u.lastfm_username, period.lastfmPeriod, safeLimit);
    } catch (_) {}
  }

  const label = kind === "artists" ? "Top Artists" : kind === "albums" ? "Top Albums" : "Top Tracks";
  const titleSuffix = artistFilter ? ` — ${artistFilter}` : "";
  const embed = new EmbedBuilder()
    .setColor(ACCENT)
    .setAuthor({
      name: `${label}${titleSuffix} (${period.label}) — ${discordUser.username}`,
      iconURL: discordUser.displayAvatarURL(),
    });

  if (!rows.length) {
    embed.setDescription("No listening data found for this period.");
    return { embeds: [embed] };
  }

  const maxPlays = Math.max(1, ...rows.map((r) => Number(r.plays || 0)));
  const lines = rows.map((r, i) => {
    const graph = `\`${bar(r.plays, maxPlays, 8)}\``;
    if (kind === "artists") {
      return `\`${String(i + 1).padStart(2, " ")}.\` **${trunc(r.name, 30)}** ${graph} **${fmtNum(r.plays)}**`;
    }
    return `\`${String(i + 1).padStart(2, " ")}.\` **${trunc(r.name, 26)}** — ${trunc(r.artist, 18)} ${graph} **${fmtNum(r.plays)}**`;
  });

  embed.setDescription(lines.join("\n"));
  if (rows[0]?.imageUrl || rows[0]?.image_url) {
    const img = rows[0].imageUrl || rows[0].image_url;
    if (safeUrl(img)) embed.setThumbnail(img);
  }
  embed.setFooter({ text: `Period: ${period.label}` });
  return { embeds: [embed] };
}

/* ───────────── /artist (Rich Singer Details) ───────────── */

async function buildArtistPayload(discordUser, userId, guildId, artistQuery) {
  let targetArtist = artistQuery;
  if (!targetArtist) {
    const np = await getNowPlayingInfo(userId);
    targetArtist = np.current?.artist;
  }
  if (!targetArtist) {
    return { embeds: [makeEmbed({ color: WARN_AMBER, title: "Artist Required", description: "Specify a singer/artist name or play a song first." })] };
  }

  const u = await fmDb.getFmUser(userId);
  const [local, meta] = await Promise.all([
    fmDb.getArtistUserStats(userId, targetArtist),
    metadata.getArtistMetadata(targetArtist, { userId, lastfmUsername: u?.lastfm_username || null }),
  ]);

  const name = meta?.name || local?.name || targetArtist;
  const plays = Math.max(Number(local?.plays || 0), Number(meta?.userPlaycountFromLastfm || 0));
  const crown = guildId ? await fmDb.getCrown(guildId, name) : null;

  const embed = new EmbedBuilder()
    .setColor(SPOTIFY_GREEN)
    .setTitle(name)
    .setAuthor({ name: `Singer / Artist Details — ${discordUser.username}`, iconURL: discordUser.displayAvatarURL() });

  const thumb = meta?.imageUrl || local?.image_url;
  if (thumb && safeUrl(thumb)) embed.setThumbnail(thumb);

  const infoLines = [];
  if (meta?.shortDescription) infoLines.push(`*${trunc(meta.shortDescription, 120)}*`);
  if (meta?.bio) infoLines.push(trunc(meta.bio, 500));

  const statsLines = [`**Your Plays:** ${fmtNum(plays)}`];
  if (local?.first_played) statsLines.push(`**First Heard:** ${discordDate(local.first_played)}`);
  if (local?.last_played) statsLines.push(`**Last Played:** ${discordRelTime(local.last_played)}`);
  if (Number(local?.total_ms || 0) > 0) statsLines.push(`**Time Listened:** ${fmtListeningTime(local.total_ms)}`);
  if (crown) statsLines.push(`👑 **Server Crown:** <@${crown.user_id}> (${fmtNum(crown.playcount)} plays)`);

  const profileLines = [];
  if (meta?.type) profileLines.push(`**Type:** ${meta.type}`);
  if (meta?.country) profileLines.push(`**Origin:** ${meta.country}`);
  if (meta?.beginDate) profileLines.push(`**Active:** ${meta.beginDate}${meta.endDate ? ` – ${meta.endDate}` : " – present"}`);
  if (meta?.followers > 0) profileLines.push(`**Spotify Followers:** ${fmtNum(meta.followers)}`);
  if (meta?.popularity > 0) profileLines.push(`**Popularity:** ${meta.popularity}/100`);
  if (meta?.listeners > 0) profileLines.push(`**Last.fm Listeners:** ${fmtNum(meta.listeners)}`);
  if (meta?.globalPlays > 0) profileLines.push(`**Global Plays:** ${fmtNum(meta.globalPlays)}`);

  embed.setDescription(infoLines.join("\n\n") || `Details for **${name}**.`);

  embed.addFields(
    { name: "Your Stats", value: statsLines.join("\n"), inline: true },
    ...(profileLines.length ? [{ name: "Artist Info", value: profileLines.join("\n"), inline: true }] : [])
  );

  if (meta?.genres?.length) {
    embed.addFields({ name: "Genres", value: meta.genres.join(" · "), inline: false });
  }
  if (local?.topTracks?.length) {
    embed.addFields({
      name: "Your Top Songs",
      value: local.topTracks.map((t, i) => `${i + 1}. **${trunc(t.name, 26)}** (${fmtNum(t.plays)})`).join("\n"),
      inline: true,
    });
  }
  if (meta?.topTracks?.length) {
    embed.addFields({
      name: "Popular on Spotify",
      value: meta.topTracks.map((t, i) => `${i + 1}. **${trunc(t.name, 26)}**${t.durationMs ? ` \`${fmtMs(t.durationMs)}\`` : ""}`).join("\n"),
      inline: true,
    });
  }
  if (meta?.similar?.length) {
    embed.addFields({ name: "Similar Artists", value: meta.similar.join(", "), inline: false });
  }

  const wkArtistB64 = safeB64(name, 60);
  const btns = [
    new ButtonBuilder().setCustomId(`fm:wk_artist:${wkArtistB64}`).setLabel("WhoKnows").setEmoji("👥").setStyle(ButtonStyle.Primary),
    safeLinkButton("Spotify", meta?.spotifyUrl || spotifySearchUrl(name, "artist"), "🟢"),
  ];
  if (meta?.wikipediaUrl) btns.push(safeLinkButton("Wikipedia", meta.wikipediaUrl, "📖"));

  return { embeds: [embed], components: makeButtonRows(btns) };
}

/* ───────────── /album (Rich Album Details) ───────────── */

async function buildAlbumPayload(discordUser, userId, query) {
  let artist = null;
  let album = query;
  if (!album) {
    const np = await getNowPlayingInfo(userId);
    artist = np.current?.artist;
    album = np.current?.album;
  } else if (query.includes("|")) {
    [artist, album] = query.split("|").map((x) => x.trim());
  } else if (query.includes(" - ")) {
    [artist, album] = query.split(" - ").map((x) => x.trim());
  }
  if (!album) {
    return { embeds: [makeEmbed({ color: WARN_AMBER, title: "Album Required", description: "Usage: `/album query: Artist | Album` or play a song first." })] };
  }

  const u = await fmDb.getFmUser(userId);
  const local = await fmDb.getAlbumUserStats(userId, artist, album);
  const resolvedArtist = artist || local?.artist;
  const meta = await metadata.getAlbumMetadata(resolvedArtist, album, { userId, lastfmUsername: u?.lastfm_username || null });

  const name = meta?.name || local?.name || album;
  const artistName = meta?.artist || local?.artist || artist || "Unknown Artist";
  const plays = Math.max(Number(local?.plays || 0), Number(meta?.userPlaycountFromLastfm || 0));

  const embed = new EmbedBuilder()
    .setColor(ACCENT)
    .setTitle(name)
    .setAuthor({ name: `${artistName} — Album Details`, iconURL: discordUser.displayAvatarURL() });

  const thumb = meta?.imageUrl || local?.image_url;
  if (thumb && safeUrl(thumb)) embed.setThumbnail(thumb);

  const bits = [`**Your Plays:** ${fmtNum(plays)}`];
  if (meta?.releaseDate) bits.push(`**Released:** ${meta.releaseDate}`);
  if (meta?.totalTracks > 0) bits.push(`**Tracks:** ${meta.totalTracks}`);
  if (meta?.label) bits.push(`**Label:** ${meta.label}`);
  if (meta?.popularity > 0) bits.push(`**Popularity:** ${meta.popularity}/100`);
  if (local?.first_played) bits.push(`**First Played:** ${discordDate(local.first_played)}`);
  if (local?.last_played) bits.push(`**Last Played:** ${discordRelTime(local.last_played)}`);
  if (meta?.listeners > 0) bits.push(`**Global Listeners:** ${fmtNum(meta.listeners)}`);
  embed.setDescription(bits.join("\n"));

  if (local?.tracks?.length) {
    embed.addFields({
      name: "Your Most Played Tracks",
      value: local.tracks.slice(0, 8).map((t, i) => `${i + 1}. **${trunc(t.name, 30)}** (${fmtNum(t.plays)})`).join("\n"),
      inline: true,
    });
  }
  if (meta?.tracks?.length) {
    const shown = meta.tracks.slice(0, 12);
    embed.addFields({
      name: `Tracklist${meta.tracks.length > 12 ? ` (1–12 of ${meta.tracks.length})` : ""}`,
      value: shown.map((t) => `\`${String(t.number).padStart(2, " ")}.\` ${trunc(t.name, 30)}${t.durationMs ? ` \`${fmtMs(t.durationMs)}\`` : ""}`).join("\n"),
      inline: true,
    });
  }
  if (meta?.tags?.length) {
    embed.addFields({ name: "Genres / Tags", value: meta.tags.join(" · "), inline: false });
  }

  const btns = [
    safeLinkButton("Spotify", meta?.spotifyUrl || spotifySearchUrl(`${artistName} ${name}`, "album"), "🟢"),
  ];
  return { embeds: [embed], components: makeButtonRows(btns) };
}

/* ───────────── /track (Rich Song Details) ───────────── */

async function buildTrackPayload(discordUser, userId, query) {
  let artist = null;
  let track = query;
  if (!track) {
    const np = await getNowPlayingInfo(userId);
    artist = np.current?.artist;
    track = np.current?.track;
  } else if (query.includes("|")) {
    [artist, track] = query.split("|").map((x) => x.trim());
  } else if (query.includes(" - ")) {
    [artist, track] = query.split(" - ").map((x) => x.trim());
  }
  if (!track) {
    return { embeds: [makeEmbed({ color: WARN_AMBER, title: "Song Required", description: "Usage: `/track query: Artist | Track` or play a song first." })] };
  }

  const u = await fmDb.getFmUser(userId);
  const local = await fmDb.getTrackUserStats(userId, artist, track);
  const resolvedArtist = artist || local?.artist;
  const meta = await metadata.getTrackMetadata(resolvedArtist, track, { userId, lastfmUsername: u?.lastfm_username || null });

  const name = meta?.name || local?.name || track;
  const artistName = meta?.artist || local?.artist || artist || "Unknown Artist";
  const plays = Math.max(Number(local?.plays || 0), Number(meta?.userPlaycountFromLastfm || 0));
  const loved = !!(local?.loved || meta?.userLovedFromLastfm);

  const embed = new EmbedBuilder()
    .setColor(SPOTIFY_GREEN)
    .setTitle(`${name}${loved ? " ❤️" : ""}${meta?.explicit ? " 🅴" : ""}`)
    .setAuthor({ name: `${artistName} — Song Details`, iconURL: discordUser.displayAvatarURL() });

  const thumb = meta?.imageUrl || local?.image_url;
  if (thumb && safeUrl(thumb)) embed.setThumbnail(thumb);

  const bits = [`**Artist:** ${artistName}`];
  if (meta?.album || local?.album) bits.push(`**Album:** *${meta?.album || local?.album}*`);
  if (meta?.durationMs) bits.push(`**Duration:** ${fmtMs(meta.durationMs)}`);
  if (meta?.releaseDate) bits.push(`**Release Date:** ${meta.releaseDate}`);
  if (meta?.trackNumber > 0) bits.push(`**Track #:** ${meta.trackNumber}${meta.totalTracks ? ` / ${meta.totalTracks}` : ""}`);
  if (meta?.label) bits.push(`**Label:** ${meta.label}`);
  if (meta?.popularity > 0) bits.push(`**Spotify Popularity:** ${meta.popularity}/100`);

  const userBits = [`**Your Plays:** ${fmtNum(plays)}`];
  if (local?.first_played) userBits.push(`**First Played:** ${discordDate(local.first_played)}`);
  if (local?.last_played) userBits.push(`**Last Played:** ${discordRelTime(local.last_played)}`);
  if (meta?.listeners > 0) userBits.push(`**Global Listeners:** ${fmtNum(meta.listeners)}`);
  if (meta?.globalPlays > 0) userBits.push(`**Global Plays:** ${fmtNum(meta.globalPlays)}`);

  embed.addFields(
    { name: "Song Info", value: bits.join("\n"), inline: true },
    { name: "Stats", value: userBits.join("\n"), inline: true }
  );
  if (meta?.tags?.length) {
    embed.addFields({ name: "Genres / Tags", value: meta.tags.join(" · "), inline: false });
  }

  const artistB64 = safeB64(artistName, 60);
  const trackB64 = safeB64(`${artistName}|${name}`, 64);
  const btns = [
    new ButtonBuilder().setCustomId(`fm:lyrics_for:${trackB64}`).setLabel("Lyrics").setEmoji("🎤").setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId(`fm:artist_for:${artistB64}`).setLabel("Artist").setEmoji("👤").setStyle(ButtonStyle.Secondary),
    safeLinkButton("Spotify", meta?.spotifyUrl || spotifySearchUrl(`${artistName} ${name}`, "track"), "🟢"),
  ];
  return { embeds: [embed], components: makeButtonRows(btns) };
}

/* ───────────── /lyrics (Paginated, Live VC + Spotify + Search) ───────────── */

/** Cache lyrics pages briefly for pagination buttons */
const lyricsCache = new Map();

function buildLyricsPagePayload(cacheId, pageIdx = 0) {
  const entry = lyricsCache.get(cacheId);
  if (!entry) {
    return { embeds: [makeEmbed({ color: WARN_AMBER, title: "Lyrics Expired", description: "Run `/lyrics` again to view lyrics." })] };
  }
  const total = entry.pages.length;
  const idx = Math.max(0, Math.min(total - 1, pageIdx));

  const embed = new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle(`🎤 ${entry.title}`)
    .setAuthor({ name: entry.artist })
    .setDescription(entry.pages[idx])
    .setFooter({ text: `Page ${idx + 1}/${total} • Powered by LRCLIB${entry.synced ? " (synced source)" : ""}` });

  const btns = [];
  if (total > 1) {
    btns.push(
      new ButtonBuilder().setCustomId(`fm:lypage:${cacheId}:${idx - 1}`).setEmoji("◀").setStyle(ButtonStyle.Secondary).setDisabled(idx === 0),
      new ButtonBuilder().setCustomId(`fm:lypage:${cacheId}:${idx + 1}`).setEmoji("▶").setStyle(ButtonStyle.Secondary).setDisabled(idx >= total - 1)
    );
  }
  return { embeds: [embed], components: btns.length ? makeButtonRows(btns) : [] };
}

async function buildLyricsPayload(userId, query = null, guildQueue = null) {
  let title = null;
  let artist = null;

  if (query && query.trim()) {
    if (query.includes("|")) {
      const parts = query.split("|").map((x) => x.trim());
      artist = parts[0];
      title = parts[1];
    } else if (query.includes(" - ")) {
      const parts = query.split(" - ").map((x) => x.trim());
      artist = parts[0];
      title = parts[1];
    } else {
      title = query.trim();
    }
  } else if (guildQueue?.current) {
    title = guildQueue.current.title;
    artist = guildQueue.current.author || null;
  } else {
    const np = await getNowPlayingInfo(userId);
    if (np.current) {
      title = np.current.track;
      artist = np.current.artist;
    }
  }

  if (!title) {
    return { embeds: [makeEmbed({ color: WARN_AMBER, title: "No Song Found", description: "Play a song on Spotify/VC or pass a song name: `/lyrics query: Blinding Lights`." })] };
  }

  const res = await metadata.getLyrics(title, artist);
  if (!res) {
    return { embeds: [makeEmbed({ color: WARN_AMBER, title: "Lyrics Not Found", description: `No lyrics found for **${title}**${artist ? ` by **${artist}**` : ""}.` })] };
  }

  const pages = metadata.paginateLyrics(res.lyrics, 3600);
  const cacheId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  lyricsCache.set(cacheId, { title: res.title, artist: res.artist, pages, synced: res.synced });
  // Prune old cache entries
  if (lyricsCache.size > 100) {
    const oldest = lyricsCache.keys().next().value;
    if (oldest) lyricsCache.delete(oldest);
  }
  return buildLyricsPagePayload(cacheId, 0);
}

/* ───────────── WhoKnows / Crowns / Taste ───────────── */

async function getGuildMemberIds(guild) {
  if (!guild) return null;
  try {
    if (guild.members.cache.size < 2 && guild.memberCount < 1000) {
      await guild.members.fetch({ time: 3000 }).catch(() => {});
    }
  } catch (_) {}
  const linked = await fmDb.getAllLinkedUsers();
  const inGuild = [];
  for (const row of linked) {
    if (guild.members.cache.has(row.user_id)) inGuild.push(row.user_id);
  }
  return inGuild.length ? inGuild : Array.from(guild.members.cache.keys());
}

async function buildWhoKnowsPayload(guild, userId, kind, query, isGlobal = false) {
  let targetQuery = query;
  let targetArtist = null;

  if (!targetQuery) {
    const np = await getNowPlayingInfo(userId);
    if (!np.current) {
      return { embeds: [makeEmbed({ color: WARN_AMBER, title: "Nothing Found", description: "Specify a name or play/connect a song first." })] };
    }
    if (kind === "artist") targetQuery = np.current.artist;
    else if (kind === "album") { targetArtist = np.current.artist; targetQuery = np.current.album; }
    else { targetArtist = np.current.artist; targetQuery = np.current.track; }
  } else if (kind !== "artist" && targetQuery.includes("|")) {
    [targetArtist, targetQuery] = targetQuery.split("|").map((x) => x.trim());
  }

  if (!targetQuery) {
    return { embeds: [makeEmbed({ color: WARN_AMBER, title: "Missing Name", description: `No ${kind} name found to look up.` })] };
  }

  const memberIds = isGlobal ? null : await getGuildMemberIds(guild);
  let rows = [];
  if (kind === "artist") rows = await fmDb.getWhoKnowsArtist(targetQuery, memberIds, 15);
  else if (kind === "album") rows = await fmDb.getWhoKnowsAlbum(targetQuery, targetArtist, memberIds, 15);
  else rows = await fmDb.getWhoKnowsTrack(targetQuery, targetArtist, memberIds, 15);

  const scope = isGlobal ? "Global" : (guild?.name || "Server");
  const title = kind === "artist"
    ? `${scope} WhoKnows: ${targetQuery}`
    : kind === "album"
      ? `${scope} WhoKnows Album: ${targetQuery}`
      : `${scope} WhoKnows Track: ${targetQuery}`;

  const embed = new EmbedBuilder().setColor(ACCENT).setTitle(title);

  if (!rows.length) {
    embed.setDescription(`Nobody ${isGlobal ? "globally" : "in this server"} has recorded plays for **${targetQuery}** yet.`);
    return { embeds: [embed] };
  }

  let crownNote = "";
  if (!isGlobal && kind === "artist" && guild && rows[0].plays >= CROWN_MIN_PLAYS) {
    const existing = await fmDb.getCrown(guild.id, rows[0].artist || targetQuery);
    if (!existing || rows[0].user_id !== existing.user_id || rows[0].plays !== existing.playcount) {
      await fmDb.setCrown(guild.id, rows[0].artist || targetQuery, rows[0].user_id, Number(rows[0].plays));
      if (!existing) crownNote = `\n\n👑 <@${rows[0].user_id}> claimed the crown for **${rows[0].artist || targetQuery}**!`;
      else if (existing.user_id !== rows[0].user_id) crownNote = `\n\n👑 <@${rows[0].user_id}> stole the crown from <@${existing.user_id}>!`;
    }
  }

  const lines = rows.map((r, i) => {
    const medal = i === 0 && !isGlobal && kind === "artist" && r.plays >= CROWN_MIN_PLAYS ? "👑" : `\`${i + 1}.\``;
    const you = r.user_id === userId ? " **(you)**" : "";
    return `${medal} <@${r.user_id}>${you} — **${fmtNum(r.plays)}** ${Number(r.plays) === 1 ? "play" : "plays"}`;
  });

  const totalPlays = rows.reduce((s, r) => s + Number(r.plays || 0), 0);
  embed.setDescription(lines.join("\n") + crownNote);
  embed.setFooter({ text: `${rows.length} listeners • ${fmtNum(totalPlays)} combined plays` });
  return { embeds: [embed] };
}

async function buildCrownCheckPayload(guild, userId, artistQuery) {
  return buildWhoKnowsPayload(guild, userId, "artist", artistQuery, false);
}

async function buildUserCrownsPayload(guild, discordUser, userId) {
  const rows = await fmDb.getUserCrowns(guild.id, userId, 25);
  const embed = new EmbedBuilder()
    .setColor(CROWN_GOLD)
    .setAuthor({ name: `👑 Crowns — ${discordUser.username} (${guild.name})`, iconURL: discordUser.displayAvatarURL() });
  if (!rows.length) {
    embed.setDescription(`No crowns yet! Reach top plays (min **${CROWN_MIN_PLAYS}**) and run \`/crown check\`.`);
    return { embeds: [embed] };
  }
  embed.setDescription(
    rows.map((r, i) => `\`${i + 1}.\` **${trunc(r.artist_name, 36)}** — **${fmtNum(r.playcount)}** plays`).join("\n")
  );
  return { embeds: [embed] };
}

async function buildCrownLeaderboardPayload(guild) {
  const rows = await fmDb.getCrownLeaderboard(guild.id, 15);
  const embed = new EmbedBuilder()
    .setColor(CROWN_GOLD)
    .setTitle(`👑 Crown Leaderboard — ${guild.name}`);
  if (!rows.length) {
    embed.setDescription("No crowns claimed yet! Run `/whoknows artist` or `/crown check` to start.");
    return { embeds: [embed] };
  }
  embed.setDescription(
    rows.map((r, i) => `\`${i + 1}.\` <@${r.user_id}> — **${fmtNum(r.crowns)}** crowns (${fmtNum(r.total_plays)} plays)`).join("\n")
  );
  return { embeds: [embed] };
}

async function buildTastePayload(userA, userB, periodRaw = "overall") {
  const period = parsePeriod(periodRaw);
  const since = period.seconds > 0 ? Math.floor(Date.now() / 1000) - period.seconds : 0;
  const [mapA, mapB] = await Promise.all([
    fmDb.getUserArtistMap(userA.id, since, 500),
    fmDb.getUserArtistMap(userB.id, since, 500),
  ]);

  if (!mapA.size || !mapB.size) {
    return {
      embeds: [makeEmbed({ color: WARN_AMBER, title: "Not Enough Data", description: "Both users need recorded listening history to compare taste!" })],
    };
  }

  const shared = [];
  let sumMin = 0;
  let sumA = 0;
  let sumB = 0;

  for (const [, a] of mapA) sumA += a.plays;
  for (const [, b] of mapB) sumB += b.plays;

  for (const [k, a] of mapA) {
    const b = mapB.get(k);
    if (b) {
      shared.push({ name: a.name, a: a.plays, b: b.plays });
      sumMin += Math.min(a.plays, b.plays);
    }
  }

  shared.sort((x, y) => Math.min(y.a, y.b) - Math.min(x.a, x.b));
  const denom = Math.max(1, Math.min(sumA, sumB));
  const score = Math.min(100, Math.round((sumMin / denom) * 100));
  const verdict =
    score >= 80 ? "Super Soulmates"
      : score >= 60 ? "Very High"
        : score >= 40 ? "High"
          : score >= 25 ? "Medium"
            : score >= 10 ? "Low"
              : "Opposite Worlds";

  const embed = new EmbedBuilder()
    .setColor(TASTE_PURPLE)
    .setTitle(`Taste Match: ${userA.username} × ${userB.username}`)
    .setDescription(
      `**${score}%** compatibility — **${verdict}** (${period.label})\n` +
      `\`${bar(score, 100, 16)}\`\n\n` +
      `Shared artists: **${fmtNum(shared.length)}**`
    );

  if (shared.length) {
    embed.addFields({
      name: "Top Shared Artists",
      value: shared.slice(0, 10).map((s) => `• **${trunc(s.name, 26)}** — ${fmtNum(s.a)} vs ${fmtNum(s.b)}`).join("\n"),
    });
  }
  return { embeds: [embed] };
}

/* ───────────── Import Status ───────────── */

async function buildImportDebugPayload(discordUser, userId) {
  const [counts, sources, logs, recentFiles] = await Promise.all([
    fmDb.getScrobbleCounts(userId),
    fmDb.getSourceBreakdown(userId),
    fmDb.getImportLogs(userId, 6),
    fmDb.countRecentFileImports(userId, 86400),
  ]);

  const embed = new EmbedBuilder()
    .setColor(INFO_BLUE)
    .setAuthor({ name: `History & Import Status — ${discordUser.username}`, iconURL: discordUser.displayAvatarURL() })
    .setDescription(
      `Total recorded plays: **${fmtNum(counts?.plays || 0)}**\n` +
      `First play: ${counts?.first_played ? discordDate(counts.first_played) : "none"}\n` +
      `Latest play: ${counts?.last_played ? discordRelTime(counts.last_played) : "none"}\n` +
      `File imports used (24h): **${recentFiles} / 2**`
    );

  if (sources.length) {
    embed.addFields({
      name: "Plays by Source",
      value: sources.map((s) => `• ${sourceLabel(s.source)} (\`${s.source}\`): **${fmtNum(s.plays)}**`).join("\n"),
    });
  }
  if (logs.length) {
    embed.addFields({
      name: "Recent Import Jobs",
      value: logs.map((l) =>
        `\`#${l.id}\` **${l.source}** (${l.status}) — +${fmtNum(l.imported_count)} / ${fmtNum(l.skipped_count)} skipped ${discordRelTime(l.created_at)}` +
        (l.error ? `\n  ↳ *${trunc(l.error, 80)}*` : "")
      ).join("\n"),
    });
  }
  return { embeds: [embed] };
}

/* ───────────── Clean Help Embed ───────────── */

function buildHelpPayload() {
  const embed = new EmbedBuilder()
    .setColor(ACCENT)
    .setTitle("🎵 Kurumi Music Scrobbler — Commands")
    .setDescription(
      "**Live & History**\n" +
      "`/fm [@user]` (`kuru fm`) — Live now playing, play counts, lyrics & artist buttons\n" +
      "`/recent [user] [filter]` (`kuru recent`) — Recent listening history\n" +
      "`/profile [@user]` (`kuru profile`) — Profile, stats & connected accounts\n" +
      "`/top <artists|albums|tracks|overview>` (`kuru ta / talb / tt`) — Top charts\n\n" +
      "**Song, Singer & Lyrics**\n" +
      "`/artist [name]` (`kuru artist`) — Full singer bio, origin, genres, top songs & plays\n" +
      "`/track [query]` (`kuru track`) — Full song info, release date, duration & plays\n" +
      "`/album [query]` (`kuru album`) — Album info, tracklist & plays\n" +
      "`/lyrics [query]` (`kuru lyrics`) — Lyrics for live VC/Spotify song or search\n\n" +
      "**Social**\n" +
      "`/whoknows <artist|album|track|global>` (`kuru wk`) — Listener leaderboard\n" +
      "`/crown <check|list|leaderboard>` (`kuru crown / crowns`) — Server artist crowns\n" +
      "`/taste @user` (`kuru taste`) — Music taste match %\n\n" +
      "**Accounts & Imports**\n" +
      "`/connect <spotify|lastfm|listenbrainz|autoscrobble|status|logout>` — Connect or manage accounts\n" +
      "`/remote <panel|play|pause|skip|previous|queue>` — Spotify Remote controls\n" +
      "`/import <lastfm|sync|listenbrainz|spotify|applemusic|fmbot|status|delete>` — Verified history import (anti-fake checked)"
    )
    .setFooter({ text: "Auto-tracks Spotify, Kurumi VC & other music bots in VC." });

  return { embeds: [embed] };
}

module.exports = {
  ACCENT,
  SPOTIFY_GREEN,
  CROWN_GOLD,
  TASTE_PURPLE,
  SUCCESS_GREEN,
  INFO_BLUE,
  WARN_AMBER,
  CROWN_MIN_PLAYS,
  getNowPlayingInfo,
  buildFmPayload,
  buildRecentPayload,
  buildProfilePayload,
  buildOverviewPayload,
  buildTopPayload,
  buildArtistPayload,
  buildAlbumPayload,
  buildTrackPayload,
  buildLyricsPayload,
  buildLyricsPagePayload,
  getGuildMemberIds,
  buildWhoKnowsPayload,
  buildCrownCheckPayload,
  buildUserCrownsPayload,
  buildCrownLeaderboardPayload,
  buildTastePayload,
  buildImportDebugPayload,
  buildHelpPayload,
};
