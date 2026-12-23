/* ───────────── FM Analytics, Social, Crowns & Discovery Engine ─────────────
 * Design (inspired by fmbot-discord/fmbot Builders):
 *  - EVERY output is a clean Discord Embed (zero plain-text responses)
 *  - ZERO markdown hyperlinks ([text](url)) and ZERO embed title URLs
 *  - External destinations are always exposed as ButtonStyle.Link buttons
 *  - All text prefix examples use `kuru` (never `.`)
 */

const { EmbedBuilder, ButtonBuilder, ButtonStyle } = require("discord.js");
const fmDb = require("./db");
const lastfm = require("./lastfm-client");
const spotify = require("./spotify-client");
const external = require("./external-accounts");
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
  appleMusicSearchUrl,
  lastfmUserUrl,
  lastfmArtistUrl,
  lastfmTrackUrl,
  lastfmAlbumUrl,
  discogsUserUrl,
  listenbrainzUserUrl,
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
const ICEBERG_CYAN = 0x38bdf8;
const FEATURED_GOLD = 0xeab308;
const STREAK_ORANGE = 0xf97316;
const GAP_INDIGO = 0x6366f1;
const DISCOGS_SLATE = 0x334155;
const WARN_AMBER = 0xf59e0b;

const CROWN_MIN_PLAYS = 10;

/* ───────────── Helper: current/latest track across Spotify → Last.fm → Local DB ───────────── */

async function getNowPlayingInfo(userId) {
  const u = await fmDb.getFmUser(userId);
  let current = null;
  let source = null;
  let totalScrobbles = 0;

  // 1. Live Spotify currently playing (if linked)
  if (u?.spotify_refresh_token && spotify.isConfigured()) {
    try {
      const sp = await spotify.getCurrentlyPlaying(userId);
      if (sp) {
        current = {
          artist: sp.artist,
          track: sp.track,
          album: sp.album,
          imageUrl: sp.imageUrl,
          url: sp.url,
          spotifyUrl: sp.url || null,
          nowPlaying: sp.isPlaying,
          loved: false,
          playedAt: Math.floor(Date.now() / 1000),
          progressMs: sp.progressMs,
          durationMs: sp.durationMs,
        };
        source = sp.isPlaying ? "Spotify Live" : "Spotify Paused";
      }
    } catch (_) {}
  }

  // 2. Last.fm recent track (if linked & configured)
  if (!current && u?.lastfm_username && lastfm.isConfigured()) {
    try {
      const rt = await lastfm.getRecentTracks(u.lastfm_username, { limit: 1 });
      if (rt.tracks.length > 0) {
        const t = rt.tracks[0];
        current = {
          artist: t.artist,
          track: t.track,
          album: t.album,
          imageUrl: t.imageUrl,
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

  // 3. Local DB latest scrobble (works with zero API keys!)
  const localLatest = await fmDb.getLatestScrobble(userId);
  const localCounts = await fmDb.getScrobbleCounts(userId);
  if (!current && localLatest) {
    current = {
      artist: localLatest.artist,
      track: localLatest.track,
      album: localLatest.album || "",
      imageUrl: localLatest.image_url,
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
  if (current) {
    const ts = await fmDb.getTrackUserStats(userId, current.artist, current.track);
    const as = await fmDb.getArtistUserStats(userId, current.artist);
    trackPlays = Number(ts?.plays || 0);
    artistPlays = Number(as?.plays || 0);
    if (!current.loved && ts?.loved) current.loved = true;

    if ((trackPlays === 0 || artistPlays === 0) && u?.lastfm_username && lastfm.isConfigured()) {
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

  return { user: u, current, source, totalScrobbles, trackPlays, artistPlays };
}

/* ───────────── kuru fm (Now Playing) ───────────── */

async function buildFmPayload(discordUser, fmUserId) {
  const { user, current, source, totalScrobbles, trackPlays, artistPlays } = await getNowPlayingInfo(fmUserId);

  if (!current) {
    const embed = makeEmbed({
      color: WARN_AMBER,
      author: { name: discordUser.username, iconURL: discordUser.displayAvatarURL() },
      title: "No Listening History Yet",
      description:
        "Connect an account or import your listening history to start tracking:\n\n" +
        "• **Last.fm** — `kuru login <username>` or `/fmaccount lastfm`\n" +
        "• **Spotify Remote** — `kuru remote` or `/fmaccount spotify`\n" +
        "• **Import History** — `/import lastfm`, `/import fmbot`, `/import spotify`, `/import applemusic`\n" +
        "• **Bot Music** — Play anything with `/play` (auto-scrobbles in VC!)",
    });
    const rows = makeButtonRows([
      new ButtonBuilder().setCustomId("fm:help:accounts").setLabel("Connect Accounts").setEmoji("🔗").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("fm:help:import").setLabel("Import History").setEmoji("📦").setStyle(ButtonStyle.Secondary),
      safeLinkButton("Last.fm", "https://www.last.fm/", "🎵"),
    ]);
    return { embeds: [embed], components: rows };
  }

  const mode = user?.fm_mode || "embed";
  const heart = current.loved ? " ❤️" : "";
  const statusTag = current.nowPlaying ? "Now Playing" : "Last Scrobble";
  const albumLine = current.album ? ` • *${trunc(current.album, 50)}*` : "";
  const progressLine =
    current.nowPlaying && current.durationMs > 0
      ? `\n\`${fmtMs(current.progressMs)} ${bar(current.progressMs, current.durationMs, 12)} ${fmtMs(current.durationMs)}\``
      : "";

  const statsBits = [];
  if (trackPlays > 0) statsBits.push(`${fmtNum(trackPlays)} track ${trackPlays === 1 ? "play" : "plays"}`);
  if (artistPlays > 0) statsBits.push(`${fmtNum(artistPlays)} artist ${artistPlays === 1 ? "play" : "plays"}`);
  statsBits.push(`${fmtNum(totalScrobbles)} total scrobbles`);

  const isCompact = mode === "text" || mode === "embedmini";
  const embed = new EmbedBuilder()
    .setColor(current.nowPlaying ? SPOTIFY_GREEN : ACCENT)
    .setAuthor({
      name: `${statusTag} — ${discordUser.username}${user?.lastfm_username ? ` (${user.lastfm_username})` : ""}`,
      iconURL: discordUser.displayAvatarURL(),
    })
    .setDescription(
      `**${trunc(current.track, 64)}**${heart}\n` +
      `**${trunc(current.artist, 48)}**${albumLine}` +
      progressLine
    );

  if (!isCompact && current.imageUrl && safeUrl(current.imageUrl)) {
    embed.setThumbnail(current.imageUrl);
  }

  const footerText = mode === "text" || mode === "embedmini"
    ? `${source} • ${fmtNum(totalScrobbles)} scrobbles`
    : `${statsBits.join(" • ")} • via ${source}`;
  embed.setFooter({ text: footerText });

  if (!current.nowPlaying && current.playedAt > 0) {
    embed.setTimestamp(current.playedAt * 1000);
  }

  const wkArtistB64 = Buffer.from(trunc(current.artist, 40)).toString("base64url").slice(0, 60);
  const trackQuery = `${current.artist} ${current.track}`;
  const actionButtons = [
    new ButtonBuilder()
      .setCustomId(`fm:love:${fmUserId}`)
      .setEmoji("❤️")
      .setLabel(current.loved ? "Loved" : "Love")
      .setStyle(current.loved ? ButtonStyle.Danger : ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(`fm:wk_artist:${wkArtistB64}`)
      .setEmoji("👥")
      .setLabel("WhoKnows")
      .setStyle(ButtonStyle.Primary),
    safeLinkButton("Spotify", current.spotifyUrl || spotifySearchUrl(trackQuery, "track"), "🟢"),
    safeLinkButton("Last.fm", current.url && current.url.includes("last.fm") ? current.url : lastfmTrackUrl(current.artist, current.track), "🔴"),
  ];
  if (!isCompact) {
    actionButtons.push(safeLinkButton("Apple Music", appleMusicSearchUrl(trackQuery), "🍎"));
  }

  return { embeds: [embed], components: makeButtonRows(actionButtons) };
}

/* ───────────── kuru recent ───────────── */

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
      name: `Recent Tracks — ${discordUser.username}${filter ? ` (filter: ${filter})` : ""}`,
      iconURL: discordUser.displayAvatarURL(),
    });

  if (!rows.length) {
    embed.setDescription(filter ? `No scrobbles matched **${filter}**.` : "No recent scrobbles found yet.");
    return { embeds: [embed] };
  }

  const lines = rows.map((r) => {
    const time = r.nowPlaying ? "🟢 now" : discordRelTime(r.played_at);
    const heart = r.loved ? " ❤️" : "";
    return `• **${trunc(r.track, 40)}** — ${trunc(r.artist, 30)}${heart} · ${time}`;
  });
  embed.setDescription(lines.join("\n"));
  const counts = await fmDb.getScrobbleCounts(userId);
  embed.setFooter({ text: `${rows.length} shown • ${fmtNum(counts?.plays || 0)} total stored scrobbles` });

  const btns = [];
  if (u?.lastfm_username) {
    btns.push(safeLinkButton("View on Last.fm", lastfmUserUrl(u.lastfm_username), "🔴"));
  }
  btns.push(new ButtonBuilder().setCustomId(`fm:refresh_recent:${userId}`).setLabel("Refresh").setEmoji("🔄").setStyle(ButtonStyle.Secondary));

  return { embeds: [embed], components: makeButtonRows(btns) };
}

/* ───────────── kuru search ───────────── */

async function buildSearchPayload(discordUser, userId, query) {
  const rows = await fmDb.searchScrobbles(userId, query, 15);
  const embed = new EmbedBuilder()
    .setColor(INFO_BLUE)
    .setAuthor({ name: `Library Search — "${trunc(query, 40)}"`, iconURL: discordUser.displayAvatarURL() });
  if (!rows.length) {
    embed.setDescription("No matching scrobbles found in your stored library.");
    return { embeds: [embed] };
  }
  const lines = rows.map((r, i) =>
    `\`${String(i + 1).padStart(2, " ")}.\` **${trunc(r.track, 38)}** — ${trunc(r.artist, 26)} · **${fmtNum(r.plays)}** plays · ${discordRelTime(r.last_played)}`
  );
  embed.setDescription(lines.join("\n"));
  embed.setFooter({ text: `${rows.length} match${rows.length === 1 ? "" : "es"}` });
  const btns = [
    safeLinkButton("Search Spotify", spotifySearchUrl(query, "track"), "🟢"),
    safeLinkButton("Search Apple Music", appleMusicSearchUrl(query), "🍎"),
  ];
  return { embeds: [embed], components: makeButtonRows(btns) };
}

/* ───────────── kuru profile ───────────── */

async function buildProfilePayload(client, guildId, discordUser, userId) {
  const u = await fmDb.getFmUser(userId);
  const counts = await fmDb.getScrobbleCounts(userId);
  const sources = await fmDb.getSourceBreakdown(userId);
  const crownCount = guildId ? await fmDb.getCrownCount(guildId, userId) : 0;
  const topArtists = await fmDb.getTopArtists(userId, 0, 3);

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
        `Total Scrobbles: **${fmtNum(totalPlays)}**\n` +
        `Stored in Bot: **${fmtNum(counts?.plays || 0)}**\n` +
        `Artists: **${fmtNum(Math.max(counts?.artists || 0, lfmInfo?.artistCount || 0))}** · ` +
        `Albums: **${fmtNum(Math.max(counts?.albums || 0, lfmInfo?.albumCount || 0))}** · ` +
        `Tracks: **${fmtNum(Math.max(counts?.tracks || 0, lfmInfo?.trackCount || 0))}**\n` +
        (Number(counts?.total_ms || 0) > 0 ? `Listening Time: **${fmtListeningTime(counts.total_ms)}**\n` : "") +
        (guildId ? `Server Crowns: **👑 ${fmtNum(crownCount)}**\n` : "") +
        (counts?.first_played ? `First Scrobble: ${discordDate(counts.first_played)}` : ""),
      inline: false,
    },
    {
      name: "Connected Accounts",
      value:
        `Last.fm: ${u?.lastfm_username ? `✅ **${u.lastfm_username}**${u.lastfm_session_key ? " *(scrobbling ON)*" : " *(read-only)*"}` : "❌ Not linked"}\n` +
        `Spotify: ${u?.spotify_display_name ? `✅ **${u.spotify_display_name}**${u.spotify_poll_enabled ? " *(live sync ON)*" : " *(remote)*"}` : "❌ Not linked"}\n` +
        `Apple Music: ${u?.apple_music_label ? `✅ **${u.apple_music_label}**` : "❌ Not imported"}\n` +
        `ListenBrainz: ${u?.listenbrainz_username ? `✅ **${u.listenbrainz_username}**${u.listenbrainz_token ? " *(scrobbling ON)*" : ""}` : "❌ Not linked"}\n` +
        `Discogs: ${u?.discogs_username ? `✅ **${u.discogs_username}**` : "❌ Not linked"}`,
      inline: false,
    }
  );

  if (sources.length) {
    embed.addFields({
      name: "Stored History by Source",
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

  embed.setFooter({
    text: `Mode: ${u?.fm_mode || "embed"} • Bot scrobbling: ${!u || u.bot_scrobbling ? "ON" : "OFF"}`,
  });

  const btns = [];
  if (u?.lastfm_username) btns.push(safeLinkButton("Last.fm Profile", lastfmUserUrl(u.lastfm_username), "🔴"));
  if (u?.listenbrainz_username) btns.push(safeLinkButton("ListenBrainz", listenbrainzUserUrl(u.listenbrainz_username), "🎧"));
  if (u?.discogs_username) btns.push(safeLinkButton("Discogs", discogsUserUrl(u.discogs_username), "💿"));
  btns.push(new ButtonBuilder().setCustomId("fm:help:accounts").setLabel("Manage Accounts").setEmoji("🔗").setStyle(ButtonStyle.Secondary));

  return { embeds: [embed], components: makeButtonRows(btns) };
}

/* ───────────── kuru overview ───────────── */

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
    embed.setDescription("No stored scrobbles for this period yet. Try importing history with `/import`!");
  }
  embed.setFooter({ text: "Switch period with: kuru overview 7d | 1m | 3m | 6m | 1y | all" });
  return { embeds: [embed] };
}

/* ───────────── Top Artists / Albums / Tracks / Charts ───────────── */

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
  embed.setFooter({ text: `Period: ${period.label} • Try 7d, 1m, 3m, 6m, 1y, all` });

  const btns = [];
  if (u?.lastfm_username) btns.push(safeLinkButton("Last.fm Library", lastfmUserUrl(u.lastfm_username) + "/library", "🔴"));
  if (rows[0]) {
    const topQuery = kind === "artists" ? rows[0].name : `${rows[0].artist} ${rows[0].name}`;
    const spType = kind === "artists" ? "artist" : kind === "albums" ? "album" : "track";
    btns.push(safeLinkButton("#1 on Spotify", spotifySearchUrl(topQuery, spType), "🟢"));
  }
  return { embeds: [embed], components: makeButtonRows(btns) };
}

/* ───────────── Artist / Album / Track Details ───────────── */

async function buildArtistPayload(discordUser, userId, guildId, artistQuery) {
  let targetArtist = artistQuery;
  if (!targetArtist) {
    const np = await getNowPlayingInfo(userId);
    targetArtist = np.current?.artist;
  }
  if (!targetArtist) {
    return { embeds: [makeEmbed({ color: WARN_AMBER, title: "Artist Required", description: "Specify an artist name (e.g. `kuru artist Taylor Swift`) or scrobble a track first." })] };
  }

  const u = await fmDb.getFmUser(userId);
  const local = await fmDb.getArtistUserStats(userId, targetArtist);
  let info = null;
  if (lastfm.isConfigured()) {
    try { info = await lastfm.getArtistInfo(targetArtist, u?.lastfm_username || null); } catch (_) {}
  }

  const name = info?.name || local?.name || targetArtist;
  const plays = Math.max(Number(local?.plays || 0), Number(info?.userPlaycount || 0));
  const crown = guildId ? await fmDb.getCrown(guildId, name) : null;

  const embed = new EmbedBuilder()
    .setColor(ACCENT)
    .setTitle(name)
    .setAuthor({ name: `Artist Stats — ${discordUser.username}`, iconURL: discordUser.displayAvatarURL() });

  const thumb = info?.imageUrl || local?.image_url;
  if (thumb && safeUrl(thumb)) embed.setThumbnail(thumb);

  const bits = [`Your Plays: **${fmtNum(plays)}**`];
  if (local?.first_played) bits.push(`Discovered: ${discordDate(local.first_played)}`);
  if (local?.last_played) bits.push(`Last Played: ${discordRelTime(local.last_played)}`);
  if (Number(local?.total_ms || 0) > 0) bits.push(`Time Listened: **${fmtListeningTime(local.total_ms)}**`);
  if (info?.listeners) bits.push(`Global Listeners: **${fmtNum(info.listeners)}**`);
  if (info?.playcount) bits.push(`Global Plays: **${fmtNum(info.playcount)}**`);
  if (crown) bits.push(`👑 Crown: <@${crown.user_id}> (**${fmtNum(crown.playcount)}** plays)`);

  embed.setDescription(bits.join("\n"));

  if (local?.topTracks?.length) {
    embed.addFields({
      name: "Your Top Tracks",
      value: local.topTracks.map((t, i) => `${i + 1}. **${trunc(t.name, 28)}** (${fmtNum(t.plays)})`).join("\n"),
      inline: true,
    });
  }
  if (local?.topAlbums?.length) {
    embed.addFields({
      name: "Your Top Albums",
      value: local.topAlbums.map((a, i) => `${i + 1}. **${trunc(a.name, 28)}** (${fmtNum(a.plays)})`).join("\n"),
      inline: true,
    });
  }
  if (info?.tags?.length) {
    embed.addFields({ name: "Genres / Tags", value: info.tags.slice(0, 6).join(" · "), inline: false });
  }
  if (info?.similar?.length) {
    embed.addFields({ name: "Similar Artists", value: info.similar.join(", "), inline: false });
  }
  if (info?.bio) {
    embed.setFooter({ text: trunc(info.bio, 180) });
  }

  const wkArtistB64 = Buffer.from(trunc(name, 40)).toString("base64url").slice(0, 60);
  const btns = [
    new ButtonBuilder().setCustomId(`fm:wk_artist:${wkArtistB64}`).setLabel("WhoKnows").setEmoji("👥").setStyle(ButtonStyle.Primary),
    safeLinkButton("Spotify", spotifySearchUrl(name, "artist"), "🟢"),
    safeLinkButton("Last.fm", info?.url || lastfmArtistUrl(name), "🔴"),
    safeLinkButton("Apple Music", appleMusicSearchUrl(name), "🍎"),
  ];
  return { embeds: [embed], components: makeButtonRows(btns) };
}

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
    return { embeds: [makeEmbed({ color: WARN_AMBER, title: "Album Required", description: "Usage: `kuru album Taylor Swift | Midnights` or `kuru album Midnights`." })] };
  }

  const u = await fmDb.getFmUser(userId);
  const local = await fmDb.getAlbumUserStats(userId, artist, album);
  let info = null;
  const resolvedArtist = artist || local?.artist;
  if (resolvedArtist && lastfm.isConfigured()) {
    try { info = await lastfm.getAlbumInfo(resolvedArtist, album, u?.lastfm_username || null); } catch (_) {}
  }

  const name = info?.name || local?.name || album;
  const artistName = info?.artist || local?.artist || artist || "Unknown Artist";
  const plays = Math.max(Number(local?.plays || 0), Number(info?.userPlaycount || 0));

  const embed = new EmbedBuilder()
    .setColor(ACCENT)
    .setTitle(`${name} — ${artistName}`)
    .setAuthor({ name: `Album Stats — ${discordUser.username}`, iconURL: discordUser.displayAvatarURL() });

  const thumb = info?.imageUrl || local?.image_url;
  if (thumb && safeUrl(thumb)) embed.setThumbnail(thumb);

  const bits = [`Your Plays: **${fmtNum(plays)}**`];
  if (local?.first_played) bits.push(`First Played: ${discordDate(local.first_played)}`);
  if (local?.last_played) bits.push(`Last Played: ${discordRelTime(local.last_played)}`);
  if (info?.listeners) bits.push(`Global Listeners: **${fmtNum(info.listeners)}**`);
  if (info?.playcount) bits.push(`Global Plays: **${fmtNum(info.playcount)}**`);
  embed.setDescription(bits.join("\n"));

  if (local?.tracks?.length) {
    embed.addFields({
      name: "Your Most Played Tracks",
      value: local.tracks.map((t, i) => `${i + 1}. **${trunc(t.name, 32)}** (${fmtNum(t.plays)})`).join("\n"),
    });
  }
  if (info?.tags?.length) {
    embed.addFields({ name: "Genres / Tags", value: info.tags.slice(0, 6).join(" · ") });
  }

  const btns = [
    safeLinkButton("Spotify", spotifySearchUrl(`${artistName} ${name}`, "album"), "🟢"),
    safeLinkButton("Last.fm", info?.url || lastfmAlbumUrl(artistName, name), "🔴"),
    safeLinkButton("Apple Music", appleMusicSearchUrl(`${artistName} ${name}`), "🍎"),
  ];
  return { embeds: [embed], components: makeButtonRows(btns) };
}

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
    return { embeds: [makeEmbed({ color: WARN_AMBER, title: "Track Required", description: "Usage: `kuru track The Weeknd | Blinding Lights`." })] };
  }

  const u = await fmDb.getFmUser(userId);
  const local = await fmDb.getTrackUserStats(userId, artist, track);
  const resolvedArtist = artist || local?.artist;
  let info = null;
  if (resolvedArtist && lastfm.isConfigured()) {
    try { info = await lastfm.getTrackInfo(resolvedArtist, track, u?.lastfm_username || null); } catch (_) {}
  }

  const name = info?.name || local?.name || track;
  const artistName = info?.artist || local?.artist || artist || "Unknown Artist";
  const plays = Math.max(Number(local?.plays || 0), Number(info?.userPlaycount || 0));
  const loved = !!(local?.loved || info?.userLoved);

  const embed = new EmbedBuilder()
    .setColor(ACCENT)
    .setTitle(`${name}${loved ? " ❤️" : ""}`)
    .setAuthor({ name: `${artistName} — Track Stats`, iconURL: discordUser.displayAvatarURL() });

  const thumb = info?.imageUrl || local?.image_url;
  if (thumb && safeUrl(thumb)) embed.setThumbnail(thumb);

  const bits = [`Your Plays: **${fmtNum(plays)}**`];
  if (info?.album || local?.album) bits.push(`Album: *${info?.album || local?.album}*`);
  if (info?.durationMs) bits.push(`Duration: **${fmtMs(info.durationMs)}**`);
  if (local?.first_played) bits.push(`First Played: ${discordDate(local.first_played)}`);
  if (local?.last_played) bits.push(`Last Played: ${discordRelTime(local.last_played)}`);
  if (info?.listeners) bits.push(`Global Listeners: **${fmtNum(info.listeners)}**`);
  if (info?.playcount) bits.push(`Global Plays: **${fmtNum(info.playcount)}**`);
  embed.setDescription(bits.join("\n"));

  if (info?.tags?.length) {
    embed.addFields({ name: "Tags", value: info.tags.slice(0, 6).join(" · ") });
  }

  const btns = [
    safeLinkButton("Spotify", spotifySearchUrl(`${artistName} ${name}`, "track"), "🟢"),
    safeLinkButton("Last.fm", info?.url || lastfmTrackUrl(artistName, name), "🔴"),
    safeLinkButton("Apple Music", appleMusicSearchUrl(`${artistName} ${name}`), "🍎"),
  ];
  return { embeds: [embed], components: makeButtonRows(btns) };
}

/* ───────────── WhoKnows / Global WhoKnows / Crowns ───────────── */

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
      return { embeds: [makeEmbed({ color: WARN_AMBER, title: "Nothing Found", description: "Specify a name (e.g. `kuru wk Taylor Swift`) or scrobble a track first." })] };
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
    embed.setDescription(
      `Nobody ${isGlobal ? "globally" : "in this server"} has stored scrobbles for **${targetQuery}** yet.\n` +
      `Import your history with \`/import lastfm\`, \`/import spotify\`, or \`/import fmbot\`!`
    );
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

  const searchQ = targetArtist ? `${targetArtist} ${targetQuery}` : targetQuery;
  const spType = kind === "artist" ? "artist" : kind === "album" ? "album" : "track";
  const btns = [
    safeLinkButton("Spotify", spotifySearchUrl(searchQ, spType), "🟢"),
    safeLinkButton("Last.fm", kind === "artist" ? lastfmArtistUrl(targetQuery) : kind === "album" ? lastfmAlbumUrl(targetArtist || "", targetQuery) : lastfmTrackUrl(targetArtist || "", targetQuery), "🔴"),
  ];
  return { embeds: [embed], components: makeButtonRows(btns) };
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
    embed.setDescription(`No crowns yet! Get the top playcount (min **${CROWN_MIN_PLAYS}** plays) and run \`kuru wk <artist>\` or \`kuru crown <artist>\`.`);
    return { embeds: [embed] };
  }
  embed.setDescription(
    rows.map((r, i) => `\`${i + 1}.\` **${trunc(r.artist_name, 36)}** — **${fmtNum(r.playcount)}** plays`).join("\n")
  );
  embed.setFooter({ text: `${rows.length} crown${rows.length === 1 ? "" : "s"} shown` });
  return { embeds: [embed] };
}

async function buildCrownLeaderboardPayload(guild) {
  const rows = await fmDb.getCrownLeaderboard(guild.id, 15);
  const embed = new EmbedBuilder()
    .setColor(CROWN_GOLD)
    .setTitle(`👑 Crown Leaderboard — ${guild.name}`);
  if (!rows.length) {
    embed.setDescription("No crowns claimed yet! Use `kuru crown <artist>` or `kuru wk <artist>` to start competing.");
    return { embeds: [embed] };
  }
  embed.setDescription(
    rows.map((r, i) => `\`${i + 1}.\` <@${r.user_id}> — **${fmtNum(r.crowns)}** crowns (${fmtNum(r.total_plays)} plays)`).join("\n")
  );
  return { embeds: [embed] };
}

/* ───────────── Taste / Affinity Comparison ───────────── */

async function buildTastePayload(userA, userB, periodRaw = "overall") {
  const period = parsePeriod(periodRaw);
  const since = period.seconds > 0 ? Math.floor(Date.now() / 1000) - period.seconds : 0;
  const [mapA, mapB] = await Promise.all([
    fmDb.getUserArtistMap(userA.id, since, 500),
    fmDb.getUserArtistMap(userB.id, since, 500),
  ]);

  if (!mapA.size || !mapB.size) {
    return {
      embeds: [makeEmbed({ color: WARN_AMBER, title: "Not Enough Data", description: "Both users need stored scrobbles to compare music taste! Import history with `/import` first." })],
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
      shared.push({ name: a.name, a: a.plays, b: b.plays, combined: a.plays + b.plays });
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
    .setTitle(`Taste Comparison: ${userA.username} × ${userB.username}`)
    .setDescription(
      `**${score}%** compatibility — **${verdict}** (${period.label})\n` +
      `\`${bar(score, 100, 16)}\`\n\n` +
      `Shared artists: **${fmtNum(shared.length)}**`
    );

  if (shared.length) {
    embed.addFields({
      name: "Top Shared Artists",
      value: shared
        .slice(0, 10)
        .map((s) => `• **${trunc(s.name, 26)}** — ${fmtNum(s.a)} vs ${fmtNum(s.b)}`)
        .join("\n"),
    });
  }
  return { embeds: [embed] };
}

/* ───────────── Fun / Discovery: Receipt, Iceberg, Discoveries, Gaps, Streaks ───────────── */

async function buildReceiptPayload(discordUser, userId, periodRaw = "1month") {
  const period = parsePeriod(periodRaw);
  const since = period.seconds > 0 ? Math.floor(Date.now() / 1000) - period.seconds : 0;
  const [tracks, counts] = await Promise.all([
    fmDb.getTopTracks(userId, since, 10),
    fmDb.getScrobbleCounts(userId, since),
  ]);

  if (!tracks.length) {
    return { embeds: [makeEmbed({ color: WARN_AMBER, title: "No Receipt Data", description: "No stored scrobbles for this period to print a receipt!" })] };
  }

  const lines = [
    "```",
    "         KURUMI RECORDS",
    "   ----------------------------",
    `   CUSTOMER: ${trunc(discordUser.username.toUpperCase(), 19)}`,
    `   PERIOD  : ${period.label.toUpperCase()}`,
    "   ----------------------------",
    "   QTY  ITEM              PLAYS",
  ];
  let total = 0;
  tracks.forEach((t, i) => {
    total += Number(t.plays || 0);
    const qty = String(i + 1).padStart(2, "0");
    const label = trunc(`${t.name} - ${t.artist}`, 18).padEnd(18, " ");
    const plays = String(t.plays).padStart(5, " ");
    lines.push(`   ${qty}   ${label} ${plays}`);
  });
  lines.push("   ----------------------------");
  lines.push(`   TOP 10 TOTAL           ${String(total).padStart(5, " ")}`);
  lines.push(`   ALL PERIOD PLAYS      ${String(counts?.plays || 0).padStart(6, " ")}`);
  lines.push("   ----------------------------");
  lines.push("     THANK YOU FOR LISTENING!");
  lines.push("```");

  const embed = new EmbedBuilder()
    .setColor(0x2b2d31)
    .setAuthor({ name: `🧾 Music Receipt — ${discordUser.username}`, iconURL: discordUser.displayAvatarURL() })
    .setDescription(lines.join("\n"))
    .setFooter({ text: `Period: ${period.label}` });

  return { embeds: [embed] };
}

async function buildIcebergPayload(discordUser, userId) {
  const artists = await fmDb.getTopArtists(userId, 0, 50);
  if (!artists.length) {
    return { embeds: [makeEmbed({ color: WARN_AMBER, title: "No Iceberg Data", description: "No stored scrobbles yet — import your history with `/import` first!" })] };
  }

  const tiers = [
    { name: "☀️ Sky (Most Played)", items: artists.slice(0, 6) },
    { name: "🌊 Surface", items: artists.slice(6, 14) },
    { name: "🐬 Shallow Water", items: artists.slice(14, 24) },
    { name: "🐙 Deep Water", items: artists.slice(24, 36) },
    { name: "🕳️ Abyss (Rare Finds)", items: artists.slice(36, 50) },
  ].filter((t) => t.items.length > 0);

  const embed = new EmbedBuilder()
    .setColor(ICEBERG_CYAN)
    .setAuthor({ name: `🧊 Artist Iceberg — ${discordUser.username}`, iconURL: discordUser.displayAvatarURL() });

  for (const tier of tiers) {
    embed.addFields({
      name: tier.name,
      value: tier.items.map((a) => `${trunc(a.name, 22)} (${a.plays})`).join(" • "),
    });
  }
  return { embeds: [embed] };
}

async function buildDiscoveriesPayload(discordUser, userId, periodRaw = "1month") {
  const period = parsePeriod(periodRaw);
  const since = period.seconds > 0 ? Math.floor(Date.now() / 1000) - period.seconds : 0;
  const rows = await fmDb.getRecentDiscoveries(userId, since, 15);
  const embed = new EmbedBuilder()
    .setColor(SUCCESS_GREEN)
    .setAuthor({ name: `🆕 New Artist Discoveries (${period.label}) — ${discordUser.username}`, iconURL: discordUser.displayAvatarURL() });
  if (!rows.length) {
    embed.setDescription("No new artist discoveries in this period.");
    return { embeds: [embed] };
  }
  embed.setDescription(
    rows.map((r, i) => `\`${i + 1}.\` **${trunc(r.artist, 30)}** — ${fmtNum(r.plays)} plays · first heard ${discordDate(r.first_played)}`).join("\n")
  );
  return { embeds: [embed] };
}

async function buildDiscoveryDatePayload(discordUser, userId, artistName) {
  if (!artistName) {
    const np = await getNowPlayingInfo(userId);
    artistName = np.current?.artist;
  }
  if (!artistName) {
    return { embeds: [makeEmbed({ color: WARN_AMBER, title: "Artist Required", description: "Usage: `kuru discoverydate <artist>`." })] };
  }
  const s = await fmDb.getArtistUserStats(userId, artistName);
  if (!s) {
    return { embeds: [makeEmbed({ color: WARN_AMBER, title: "Not Found", description: `No stored scrobbles for **${artistName}** yet.` })] };
  }
  const embed = new EmbedBuilder()
    .setColor(SUCCESS_GREEN)
    .setTitle(`Discovery Date: ${s.name}`)
    .setDescription(
      `First heard: ${discordDate(s.first_played)} (${discordRelTime(s.first_played)})\n` +
      `Last played: ${discordDate(s.last_played)} (${discordRelTime(s.last_played)})\n` +
      `Total plays: **${fmtNum(s.plays)}**`
    );
  const btns = [
    safeLinkButton("Spotify", spotifySearchUrl(s.name, "artist"), "🟢"),
    safeLinkButton("Last.fm", lastfmArtistUrl(s.name), "🔴"),
  ];
  return { embeds: [embed], components: makeButtonRows(btns) };
}

async function buildStreaksPayload(discordUser, userId) {
  const rows = await fmDb.getPlayTimestamps(userId, null, 50000);
  if (!rows.length) {
    return { embeds: [makeEmbed({ color: WARN_AMBER, title: "No Streak Data", description: "No stored scrobbles yet to compute streaks!" })] };
  }

  const days = Array.from(
    new Set(rows.map((r) => Math.floor(Number(r.played_at) / 86400)))
  ).sort((a, b) => a - b);

  let best = 1;
  let bestStart = days[0];
  let bestEnd = days[0];
  let cur = 1;
  let curStart = days[0];

  for (let i = 1; i < days.length; i++) {
    if (days[i] === days[i - 1] + 1) {
      cur++;
    } else {
      if (cur > best) { best = cur; bestStart = curStart; bestEnd = days[i - 1]; }
      cur = 1;
      curStart = days[i];
    }
  }
  if (cur > best) { best = cur; bestStart = curStart; bestEnd = days[days.length - 1]; }

  const today = Math.floor(Date.now() / 86400);
  const lastDay = days[days.length - 1];
  const currentStreak = today - lastDay <= 1 ? cur : 0;

  const embed = new EmbedBuilder()
    .setColor(STREAK_ORANGE)
    .setAuthor({ name: `🔥 Listening Streaks — ${discordUser.username}`, iconURL: discordUser.displayAvatarURL() })
    .setDescription(
      `Current Streak: **${currentStreak} day${currentStreak === 1 ? "" : "s"}**\n` +
      `Longest Streak: **${best} day${best === 1 ? "" : "s"}** (${discordDate(bestStart * 86400)} → ${discordDate(bestEnd * 86400)})\n` +
      `Total Active Days: **${fmtNum(days.length)}**`
    );
  return { embeds: [embed] };
}

async function buildGapsPayload(discordUser, userId, artistName = null) {
  const rows = await fmDb.getPlayTimestamps(userId, artistName, 50000);
  if (rows.length < 2) {
    return { embeds: [makeEmbed({ color: WARN_AMBER, title: "Not Enough Data", description: "Need at least 2 scrobbles to calculate gaps!" })] };
  }

  const gaps = [];
  for (let i = 1; i < rows.length; i++) {
    const diff = Number(rows[i].played_at) - Number(rows[i - 1].played_at);
    if (diff > 3600) gaps.push({ diff, from: Number(rows[i - 1].played_at), to: Number(rows[i].played_at) });
  }
  gaps.sort((a, b) => b.diff - a.diff);

  const top = gaps.slice(0, 8);
  const embed = new EmbedBuilder()
    .setColor(GAP_INDIGO)
    .setAuthor({
      name: `⏳ Longest Listening Gaps${artistName ? ` — ${artistName}` : ""} (${discordUser.username})`,
      iconURL: discordUser.displayAvatarURL(),
    });
  if (!top.length) {
    embed.setDescription("No significant listening gaps found!");
    return { embeds: [embed] };
  }
  embed.setDescription(
    top.map((g, i) => {
      const days = Math.floor(g.diff / 86400);
      const hrs = Math.floor((g.diff % 86400) / 3600);
      const dur = days > 0 ? `${days}d ${hrs}h` : `${hrs}h`;
      return `\`${i + 1}.\` **${dur}** — ${discordDate(g.from)} → ${discordDate(g.to)}`;
    }).join("\n")
  );
  return { embeds: [embed] };
}

/* ───────────── Genre / Discogs / Featured ───────────── */

async function buildGenrePayload(discordUser, userId, genreQuery) {
  const topArtists = await fmDb.getTopArtists(userId, 0, 15);
  if (!topArtists.length) {
    return { embeds: [makeEmbed({ color: WARN_AMBER, title: "No Genre Data", description: "No stored scrobbles yet — import your history first!" })] };
  }
  if (!lastfm.isConfigured()) {
    return {
      embeds: [makeEmbed({ color: WARN_AMBER, title: "Last.fm API Key Needed", description: "Genre lookup requires `LASTFM_API_KEY` in `.env`." })],
      components: makeButtonRows([safeLinkButton("Get Last.fm API Key", "https://www.last.fm/api/account/create", "🔑")]),
    };
  }

  const tagScores = new Map();
  for (const a of topArtists.slice(0, 10)) {
    try {
      const info = await lastfm.getArtistInfo(a.name);
      for (const tag of (info?.tags || []).slice(0, 4)) {
        const key = normalizeKey(tag);
        if (!key || key === "seen live") continue;
        tagScores.set(key, (tagScores.get(key) || 0) + Number(a.plays || 0));
      }
    } catch (_) {}
  }

  const sorted = Array.from(tagScores.entries()).sort((a, b) => b[1] - a[1]).slice(0, 12);
  const embed = new EmbedBuilder()
    .setColor(ACCENT)
    .setAuthor({ name: `🏷️ Top Genres — ${discordUser.username}`, iconURL: discordUser.displayAvatarURL() });

  if (genreQuery) {
    const score = tagScores.get(normalizeKey(genreQuery)) || 0;
    embed.setDescription(`Weighted plays matching **${genreQuery}**: **${fmtNum(score)}** (across top 10 artists)`);
  } else if (!sorted.length) {
    embed.setDescription("Could not retrieve genre tags from Last.fm.");
  } else {
    const max = sorted[0][1];
    embed.setDescription(sorted.map(([g, s], i) => `\`${i + 1}.\` **${g}** \`${bar(s, max, 8)}\` (${fmtNum(s)})`).join("\n"));
  }
  return { embeds: [embed] };
}

async function buildFeaturedPayload(guild, logNew = true) {
  const memberIds = await getGuildMemberIds(guild);
  const pick = await fmDb.getRandomScrobble(memberIds);
  if (!pick) {
    return { embeds: [makeEmbed({ color: WARN_AMBER, title: "No Scrobbles Yet", description: "No stored scrobbles yet in this server!" })] };
  }

  if (logNew && guild) {
    await fmDb.logFeatured(guild.id, {
      userId: pick.user_id,
      artist: pick.artist,
      track: pick.track,
      album: pick.album || "",
      imageUrl: pick.image_url,
    }).catch(() => {});
  }

  const embed = new EmbedBuilder()
    .setColor(FEATURED_GOLD)
    .setTitle("⭐ Featured Listener Pick")
    .setDescription(`Listener: <@${pick.user_id}>\nTrack: **${pick.track}**\nArtist: **${pick.artist}**${pick.album ? `\nAlbum: *${pick.album}*` : ""}`);
  if (pick.image_url && safeUrl(pick.image_url)) embed.setThumbnail(pick.image_url);

  const btns = [
    safeLinkButton("Spotify", spotifySearchUrl(`${pick.artist} ${pick.track}`, "track"), "🟢"),
    safeLinkButton("Last.fm", lastfmTrackUrl(pick.artist, pick.track), "🔴"),
  ];
  return { embeds: [embed], components: makeButtonRows(btns) };
}

async function buildFeaturedLogPayload(guild) {
  const rows = await fmDb.getFeaturedLog(guild.id, 10);
  const embed = new EmbedBuilder().setColor(FEATURED_GOLD).setTitle(`📜 Featured Log — ${guild.name}`);
  if (!rows.length) {
    embed.setDescription("No featured picks yet. Run `kuru featured`!");
    return { embeds: [embed] };
  }
  embed.setDescription(
    rows.map((r, i) => `\`${i + 1}.\` <@${r.user_id}> — **${trunc(r.track, 30)}** by ${trunc(r.artist, 24)} · ${discordRelTime(r.featured_at)}`).join("\n")
  );
  return { embeds: [embed] };
}

async function buildDiscogsPayload(discordUser, userId, overrideUsername = null) {
  const u = await fmDb.getFmUser(userId);
  const username = overrideUsername || u?.discogs_username;
  if (!username) {
    return {
      embeds: [makeEmbed({
        color: WARN_AMBER,
        title: "Discogs Not Linked",
        description: "Link your Discogs vinyl/CD collection with `/fmaccount discogs <username>` or `kuru discogs <username>`.",
      })],
      components: makeButtonRows([safeLinkButton("Open Discogs", "https://www.discogs.com/", "💿")]),
    };
  }
  const profile = await external.discogsGetProfile(username, u?.discogs_token);
  const col = await external.discogsGetCollection(username, u?.discogs_token, 8);
  const embed = new EmbedBuilder()
    .setColor(DISCOGS_SLATE)
    .setTitle(`💿 Discogs Collection — ${profile.username}`)
    .setDescription(
      `Collection: **${fmtNum(profile.numCollection)}** releases · Wantlist: **${fmtNum(profile.numWantlist)}**` +
      (col.releases.length
        ? "\n\n**Recently Added:**\n" + col.releases.map((r) => `• **${trunc(r.artist, 26)}** — *${trunc(r.title, 30)}*${r.year ? ` (${r.year})` : ""}${r.format ? ` \`${r.format}\`` : ""}`).join("\n")
        : "")
    );
  if (profile.avatarUrl && safeUrl(profile.avatarUrl)) embed.setThumbnail(profile.avatarUrl);
  return { embeds: [embed], components: makeButtonRows([safeLinkButton("View on Discogs", profile.profileUrl, "💿")]) };
}

/* ───────────── Friends ───────────── */

async function buildFriendsPayload(discordUser, userId) {
  const rows = await fmDb.getFriends(userId);
  const embed = new EmbedBuilder()
    .setColor(ACCENT)
    .setAuthor({ name: `👥 Music Friends — ${discordUser.username}`, iconURL: discordUser.displayAvatarURL() });
  if (!rows.length) {
    embed.setDescription("No friends added yet! Use `kuru addfriend @user` or `/friends add`.");
    return { embeds: [embed] };
  }
  const lines = rows.map((f, i) => {
    const who = f.friend_id ? `<@${f.friend_id}>` : f.label;
    const lfm = f.lastfm_username ? ` (\`${f.lastfm_username}\`)` : "";
    return `\`${i + 1}.\` ${who}${lfm}`;
  });
  embed.setDescription(lines.join("\n"));
  return { embeds: [embed] };
}

/* ───────────── Import Debug / Manage ───────────── */

async function buildImportDebugPayload(discordUser, userId) {
  const [counts, sources, logs, u] = await Promise.all([
    fmDb.getScrobbleCounts(userId),
    fmDb.getSourceBreakdown(userId),
    fmDb.getImportLogs(userId, 8),
    fmDb.getFmUser(userId),
  ]);

  const embed = new EmbedBuilder()
    .setColor(INFO_BLUE)
    .setAuthor({ name: `🛠️ Import & Scrobble Debug — ${discordUser.username}`, iconURL: discordUser.displayAvatarURL() })
    .setDescription(
      `Total stored scrobbles: **${fmtNum(counts?.plays || 0)}**\n` +
      `First scrobble: ${counts?.first_played ? discordDate(counts.first_played) : "none"}\n` +
      `Latest scrobble: ${counts?.last_played ? discordRelTime(counts.last_played) : "none"}\n` +
      `Last.fm sync cursor: ${u?.last_sync_at ? discordRelTime(u.last_sync_at) : "never"}`
    );

  if (sources.length) {
    embed.addFields({
      name: "By Source",
      value: sources.map((s) => `• \`${s.source}\` (${sourceLabel(s.source)}): **${fmtNum(s.plays)}** plays`).join("\n"),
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

/* ───────────── Interactive Help Menu (prefix: `kuru`) ───────────── */

const HELP_CATEGORIES = {
  home: {
    title: "🎵 Kurumi Music Stats, Scrobbling & .fmbot Commands",
    desc:
      "Works with **both** slash commands (`/fm`, `/import`, `/whoknows`, …) and the **`kuru`** prefix (`kuru fm`, `kuru wk`, `kuru taste`, …)!\n\n" +
      "Click a button below to browse each category:\n" +
      "• **Listening** — `kuru fm`, `kuru recent`, `kuru search`, `kuru plays`, `kuru overview`, `kuru profile`, `kuru mode`\n" +
      "• **Charts & Stats** — `kuru artist`, `kuru album`, `kuru track`, `kuru ta`, `kuru talb`, `kuru tt`, `kuru chart`\n" +
      "• **Social & Crowns** — `kuru wk`, `kuru wkalbum`, `kuru wktrack`, `kuru gwk`, `kuru taste`, `kuru crown`, `kuru crowns`\n" +
      "• **Accounts & Scrobble** — `kuru login`, `kuru scrobble`, `kuru love`, `kuru botscrobbling`, `kuru remote`, `kuru discogs`\n" +
      "• **Import & Fun** — `/import`, `kuru iceberg`, `kuru receipt`, `kuru streaks`, `kuru gaps`, `kuru discoveries`, `kuru jumble`",
  },
  listening: {
    title: "🎧 Listening Commands",
    desc:
      "`kuru fm [@user]` / `/fm` — Now playing or latest track (Spotify → Last.fm → Bot DB)\n" +
      "`kuru recent [filter]` / `/recent` — Recent listening history with optional search filter\n" +
      "`kuru search <query>` — Search your stored music library\n" +
      "`kuru plays` / `/top plays` — Play count & breakdown by source\n" +
      "`kuru overview [period]` / `/top overview` — Period overview (`7d`, `1m`, `3m`, `6m`, `1y`, `all`)\n" +
      "`kuru profile [@user]` / `/profile` — Full profile + all connected accounts\n" +
      "`kuru lastfm [@user]` — Button link to Last.fm profile\n" +
      "`kuru mode <embed|embedmini|text|textfull>` — Customize `kuru fm` layout",
  },
  stats: {
    title: "📊 Artist, Album, Track & Chart Commands",
    desc:
      "`kuru artist [name]` / `/artist` — Artist stats, discovery date, crown & top tracks\n" +
      "`kuru album [artist | album]` / `/album` — Album stats & top tracks\n" +
      "`kuru track [artist | track]` / `/track` — Track stats & loved status\n" +
      "`kuru topartists` (`kuru ta`) `[period]` / `/top artists` — Most-played artists\n" +
      "`kuru topalbums` (`kuru talb`) `[period]` / `/top albums` — Most-played albums\n" +
      "`kuru toptracks` (`kuru tt`) `[period]` / `/top tracks` — Most-played tracks\n" +
      "`kuru chart [period]` — Bar chart of top albums\n" +
      "`kuru artistchart <artist>` — Top albums for one artist",
  },
  social: {
    title: "👥 Social, Taste & Crowns",
    desc:
      "`kuru whoknows` (`kuru wk`) `[artist]` / `/whoknows artist` — Server artist leaderboard\n" +
      "`kuru wkalbum [album]` / `/whoknows album` — Server album leaderboard\n" +
      "`kuru wktrack [track]` / `/whoknows track` — Server track leaderboard\n" +
      "`kuru globalwhoknows` (`kuru gwk`) `[artist]` / `/whoknows global` — Global leaderboard\n" +
      "`kuru taste @user [period]` / `kuru affinity @user` / `/taste` — Taste compatibility\n" +
      "`kuru crown [artist]` / `/crown check` — Check or claim an artist crown (min 10 plays)\n" +
      "`kuru crowns [@user]` / `/crown list` — View claimed crowns\n" +
      "`kuru crownleaderboard` (`kuru crownlb`) / `/crown leaderboard` — Top crown holders\n" +
      "`kuru friends` · `kuru addfriend @user` · `kuru removefriend @user`",
  },
  accounts: {
    title: "🔗 Connected Accounts, Scrobbling & Spotify Remote",
    desc:
      "`kuru login [lastfm_username]` / `/fmaccount lastfm` — Link Last.fm (read or OAuth scrobble)\n" +
      "`kuru logout [service]` / `/fmaccount logout` — Disconnect an account\n" +
      "`kuru scrobble <artist> | <track> [| <album>]` — Manually scrobble a play\n" +
      "`kuru love` / `kuru unlove` `[artist | track]` — Love or unlove a track\n" +
      "`kuru botscrobbling [on|off]` — Auto-scrobble tracks played by Kurumi in VC\n" +
      "`kuru remote` / `/spotify remote` — Connect Spotify & control playback\n" +
      "`kuru spplay` · `kuru sppause` · `kuru spskip` · `kuru spqueue` — Spotify Remote controls\n" +
      "`kuru spotify` · `kuru spotifyalbum` · `kuru spotifyartist` — Spotify link buttons\n" +
      "`/fmaccount listenbrainz` — Connect ListenBrainz (scrobble & import)\n" +
      "`/fmaccount discogs` / `kuru discogs [user]` — Link vinyl/CD collection",
  },
  import: {
    title: "📦 Imports, Discovery & Fun",
    desc:
      "**Import Previous History:**\n" +
      "`/import lastfm <username>` — Import full Last.fm history via API\n" +
      "`/import sync` — Incremental sync of new Last.fm plays\n" +
      "`/import fmbot <file>` — Upload `.fmbot` JSON/CSV export\n" +
      "`/import spotify <file>` — Upload Spotify Extended Streaming History (`.json` / `.zip`)\n" +
      "`/import applemusic <file>` — Upload Apple Music CSV/JSON/ZIP export\n" +
      "`/import file <file>` — Auto-detect any JSON/CSV/ZIP scrobble export\n" +
      "`/import debug` / `kuru importdebug` — Inspect stored sources & import logs\n" +
      "`/import modify` — Delete by source/artist or rename artist\n\n" +
      "**Discovery & Games:**\n" +
      "`kuru iceberg` · `kuru receipt [period]` · `kuru discoveries [period]` · `kuru discoverydate [artist]`\n" +
      "`kuru gaps [artist]` · `kuru streaks` · `kuru genre` · `kuru featured` · `kuru featuredlog` · `kuru jumble`",
  },
};

function buildHelpPayload(category = "home") {
  const cat = HELP_CATEGORIES[category] || HELP_CATEGORIES.home;
  const embed = new EmbedBuilder()
    .setColor(ACCENT)
    .setTitle(cat.title)
    .setDescription(cat.desc)
    .setFooter({ text: "Prefix: kuru • All imports deduplicate automatically across Last.fm, .fmbot, Spotify & Apple Music." });

  const row1 = makeButtonRows([
    new ButtonBuilder().setCustomId("fm:help:listening").setLabel("Listening").setEmoji("🎧").setStyle(category === "listening" ? ButtonStyle.Primary : ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId("fm:help:stats").setLabel("Charts & Stats").setEmoji("📊").setStyle(category === "stats" ? ButtonStyle.Primary : ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId("fm:help:social").setLabel("Social & Crowns").setEmoji("👥").setStyle(category === "social" ? ButtonStyle.Primary : ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId("fm:help:accounts").setLabel("Accounts & Scrobble").setEmoji("🔗").setStyle(category === "accounts" ? ButtonStyle.Primary : ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId("fm:help:import").setLabel("Import & Fun").setEmoji("📦").setStyle(category === "import" ? ButtonStyle.Primary : ButtonStyle.Secondary),
  ]);
  const row2 = makeButtonRows([
    safeLinkButton("Last.fm", "https://www.last.fm/", "🔴"),
    safeLinkButton("Spotify Dashboard", "https://developer.spotify.com/dashboard", "🟢"),
    safeLinkButton("Apple Privacy", "https://privacy.apple.com/", "🍎"),
    safeLinkButton(".fmbot Docs", "https://fm.bot/commands/", "📖"),
  ]);

  return { embeds: [embed], components: [...row1, ...row2] };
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
  buildSearchPayload,
  buildProfilePayload,
  buildOverviewPayload,
  buildTopPayload,
  buildArtistPayload,
  buildAlbumPayload,
  buildTrackPayload,
  getGuildMemberIds,
  buildWhoKnowsPayload,
  buildCrownCheckPayload,
  buildUserCrownsPayload,
  buildCrownLeaderboardPayload,
  buildTastePayload,
  buildReceiptPayload,
  buildIcebergPayload,
  buildDiscoveriesPayload,
  buildDiscoveryDatePayload,
  buildStreaksPayload,
  buildGapsPayload,
  buildGenrePayload,
  buildFeaturedPayload,
  buildFeaturedLogPayload,
  buildDiscogsPayload,
  buildFriendsPayload,
  buildImportDebugPayload,
  buildHelpPayload,
};
