/* ───────────── FM Unified Handler (Slash + `kuru` Prefix + Buttons) ─────────────
 * - ZERO `.` prefix commands (uses `kuru <cmd>` instead; does NOT collide with `kurumi`)
 * - EVERY response is a proper Discord Embed
 * - ZERO markdown hyperlinks ([text](url)) — uses ButtonStyle.Link buttons instead
 */

const crypto = require("crypto");
const { EmbedBuilder, ButtonBuilder, ButtonStyle } = require("discord.js");
const fmDb = require("./db");
const lastfm = require("./lastfm-client");
const spotify = require("./spotify-client");
const external = require("./external-accounts");
const importer = require("./importer");
const scrobbler = require("./scrobbler");
const analytics = require("./analytics");
const {
  parseUserId,
  parseArtistTrackInput,
  fmtNum,
  fmtMs,
  sourceLabel,
  trunc,
  safeUrl,
  safeLinkButton,
  spotifySearchUrl,
  lastfmUserUrl,
  makeEmbed,
  makeButtonRows,
} = require("./utils");

const MAX_IMPORT_BYTES = 25 * 1024 * 1024;
const ERROR_RED = 0xef4444;
const KURU_PREFIX = /^kuru\b\s*(.*)$/is;

/** Active jumble games per channel: channelId -> { answer, hint, kind, expiresAt } */
const activeJumbles = new Map();

function scrambleWord(text) {
  return text
    .split(/\s+/)
    .map((w) => {
      if (w.length <= 2) return w;
      const chars = w.split("");
      for (let i = chars.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [chars[i], chars[j]] = [chars[j], chars[i]];
      }
      const res = chars.join("");
      return res.toLowerCase() === w.toLowerCase() ? chars.reverse().join("") : res;
    })
    .join(" ");
}

function statusEmbed(title, description, color = analytics.SUCCESS_GREEN, buttons = [], footer = null) {
  const payload = { embeds: [makeEmbed({ title, description, color, footer })] };
  const rows = makeButtonRows(buttons);
  if (rows.length) payload.components = rows;
  return payload;
}

function stripEphemeral(payload) {
  const { ephemeral: _ignored, ...rest } = payload;
  return rest;
}

/* ───────────── Account Connection Helpers (all embeds + Link buttons!) ───────────── */

function getCallbackBase() {
  const explicit = (process.env.PUBLIC_BASE_URL || process.env.RENDER_EXTERNAL_URL || "").trim().replace(/\/+$/, "");
  if (explicit) return explicit;
  const port = process.env.ACTIVE_HTTP_PORT || process.env.PORT || process.env.OAUTH_PORT || "3000";
  return `http://127.0.0.1:${port}`;
}

async function buildLastfmLoginPayload(userId, username = null) {
  if (username) {
    let verified = username.trim();
    if (lastfm.isConfigured()) {
      try {
        const info = await lastfm.getUserInfo(verified);
        if (info?.name) verified = info.name;
      } catch (err) {
        return statusEmbed(
          "Last.fm Verification Failed",
          `Could not verify **${verified}**.\n${err.message}`,
          ERROR_RED,
          [safeLinkButton("Open Last.fm", "https://www.last.fm/", "🔴")]
        );
      }
    }
    await fmDb.updateFmUser(userId, { lastfm_username: verified });
    const btns = [
      safeLinkButton("Open Profile", lastfmUserUrl(verified), "🔴"),
      new ButtonBuilder().setCustomId("fm:help:import").setLabel("Import History").setEmoji("📦").setStyle(ButtonStyle.Primary),
    ];
    return statusEmbed(
      "✅ Last.fm Account Linked",
      `Linked as **${verified}**!\n\n` +
      "• Run `/import lastfm` to pull your previous Last.fm history into Kurumi Bot.\n" +
      (lastfm.isWriteConfigured()
        ? "• Run `kuru login` (no username) to authorize **live scrobbling & loving** via OAuth."
        : "• Add `LASTFM_API_KEY` & `LASTFM_API_SECRET` in `.env` for live API sync & OAuth scrobbling."),
      analytics.SUCCESS_GREEN,
      btns
    );
  }

  if (!lastfm.isWriteConfigured()) {
    return statusEmbed(
      "Last.fm API Setup Needed",
      "Full Last.fm OAuth scrobbling requires `LASTFM_API_KEY` and `LASTFM_API_SECRET` in `.env`.\n\n" +
      "**You can still link your username right now:**\n" +
      "`kuru login <your_lastfm_username>` or `/fmaccount lastfm username:<name>`",
      analytics.WARN_AMBER,
      [
        safeLinkButton("Create Last.fm API Key", "https://www.last.fm/api/account/create", "🔑"),
        safeLinkButton("Last.fm Website", "https://www.last.fm/", "🔴"),
      ]
    );
  }

  const base = getCallbackBase();
  if (base && !base.includes("127.0.0.1") && !base.includes("localhost")) {
    const state = crypto.randomBytes(16).toString("hex");
    await fmDb.createOAuthState(state, userId, "lastfm");
    const cbUrl = `${base}/oauth/lastfm/callback?state=${state}`;
    const url = lastfm.getAuthUrl(cbUrl);
    return {
      ...statusEmbed(
        "🔗 Authorize Last.fm",
        "Click the button below to link your Last.fm account with Kurumi Bot.\nThis enables **live scrobbling**, **loving/unloving**, and **full history import**.",
        analytics.ACCENT,
        [safeLinkButton("Authorize Last.fm", url, "🔴")]
      ),
      ephemeral: true,
    };
  }

  // Token-based fallback — works locally without any public callback URL!
  const token = await lastfm.getToken();
  const url = lastfm.getTokenAuthUrl(token);
  return {
    ...statusEmbed(
      "🔗 Authorize Last.fm (2 Steps)",
      "**Step 1:** Click **Authorize Last.fm** below and approve access in your browser.\n" +
      "**Step 2:** Return here and click **I've Authorized**!",
      analytics.ACCENT,
      [
        safeLinkButton("Authorize Last.fm", url, "🔴"),
        new ButtonBuilder()
          .setCustomId(`fm:lfm_confirm:${token}`)
          .setLabel("I've Authorized")
          .setEmoji("✅")
          .setStyle(ButtonStyle.Success),
      ]
    ),
    ephemeral: true,
  };
}

async function buildSpotifyConnectPayload(userId) {
  const redirectUri = spotify.getRedirectUri();
  if (!spotify.isConfigured()) {
    return {
      ...statusEmbed(
        "Spotify API Setup Needed",
        "Spotify Remote requires `SPOTIFY_CLIENT_ID` and `SPOTIFY_CLIENT_SECRET` in `.env`.\n\n" +
        `Set Redirect URI in Spotify Developer Dashboard to:\n\`${redirectUri}\`\n\n` +
        "You can still **import Spotify history right now** using `/import spotify` with your `.json` or `.zip` export!",
        analytics.WARN_AMBER,
        [
          safeLinkButton("Spotify Developer Dashboard", "https://developer.spotify.com/dashboard", "🟢"),
          safeLinkButton("Spotify Privacy (Export)", "https://www.spotify.com/account/privacy/", "📦"),
        ]
      ),
      ephemeral: true,
    };
  }

  const state = crypto.randomBytes(16).toString("hex");
  await fmDb.createOAuthState(state, userId, "spotify");
  const url = spotify.getAuthorizeUrl(state);

  return {
    ...statusEmbed(
      "🎧 Connect Spotify Account",
      "Click **Connect Spotify** below to authorize **Spotify Remote** and optional live recently-played scrobbling.\n\n" +
      "• Playback control requires **Spotify Premium**.\n" +
      "• Historical streaming imports use `/import spotify`.\n" +
      `• Callback URI configured: \`${redirectUri}\`\n` +
      "*(Make sure this exact URI is added under Redirect URIs in your Spotify Developer Dashboard!)*",
      analytics.SPOTIFY_GREEN,
      [
        safeLinkButton("Connect Spotify", url, "🟢"),
        safeLinkButton("Spotify Dashboard", "https://developer.spotify.com/dashboard", "⚙️"),
      ],
      "Link expires in 30 minutes"
    ),
    ephemeral: true,
  };
}

async function buildSpotifyRemotePayload(userId) {
  const u = await fmDb.getFmUser(userId);
  if (!u?.spotify_refresh_token || !spotify.isConfigured()) {
    return buildSpotifyConnectPayload(userId);
  }
  try {
    const cp = await spotify.getCurrentlyPlaying(userId);
    const embed = new EmbedBuilder()
      .setColor(analytics.SPOTIFY_GREEN)
      .setTitle("🎧 Spotify Remote")
      .setDescription(
        cp
          ? `${cp.isPlaying ? "▶️" : "⏸️"} **${trunc(cp.track, 54)}**\n${trunc(cp.artist, 42)}${cp.album ? ` • *${trunc(cp.album, 36)}*` : ""}\n\`${fmtMs(cp.progressMs)} / ${fmtMs(cp.durationMs)}\``
          : "Nothing is currently playing on Spotify. Open Spotify on any device and press Play!"
      );
    if (cp?.imageUrl && safeUrl(cp.imageUrl)) embed.setThumbnail(cp.imageUrl);
    embed.setFooter({ text: `Account: ${u.spotify_display_name || "Connected"} • Auto-scrobble poll: ${u.spotify_poll_enabled ? "ON" : "OFF"}` });

    const btns = [
      new ButtonBuilder().setCustomId(`fm:sp:prev:${userId}`).setEmoji("⏮️").setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(`fm:sp:toggle:${userId}`).setEmoji(cp?.isPlaying ? "⏸️" : "▶️").setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`fm:sp:next:${userId}`).setEmoji("⏭️").setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(`fm:sp:refresh:${userId}`).setEmoji("🔄").setStyle(ButtonStyle.Primary),
    ];
    if (cp?.url) btns.push(safeLinkButton("Open in Spotify", cp.url, "🟢"));
    return { embeds: [embed], components: makeButtonRows(btns) };
  } catch (err) {
    return statusEmbed(
      "Spotify Remote Error",
      `${err.message}\n\nTry reconnecting Spotify if your session expired.`,
      ERROR_RED,
      [safeLinkButton("Spotify Dashboard", "https://developer.spotify.com/dashboard", "⚙️")]
    );
  }
}

async function buildSpotifySearchPayload(query, type, userId) {
  let q = query;
  if (!q) {
    const np = await analytics.getNowPlayingInfo(userId);
    if (np.current) {
      q = type === "artist"
        ? np.current.artist
        : type === "album"
          ? `${np.current.artist} ${np.current.album || np.current.track}`
          : `${np.current.artist} ${np.current.track}`;
    }
  }
  if (!q) {
    return statusEmbed(
      "Search Query Needed",
      `Usage: \`kuru spotify${type === "track" ? "" : type} <name>\``,
      analytics.WARN_AMBER
    );
  }

  // Try Spotify API first; fall back seamlessly to direct Spotify search button!
  if (spotify.isConfigured()) {
    try {
      const items = await spotify.search(q, type, 1, userId);
      if (items.length) {
        const it = items[0];
        const desc = type === "artist"
          ? `**${it.name}**${it.followers ? `\nFollowers: **${fmtNum(it.followers)}**` : ""}${it.genres?.length ? `\nGenres: ${it.genres.slice(0, 4).join(" · ")}` : ""}`
          : `**${it.name}**\n${it.artist || ""}${it.album ? ` • *${it.album}*` : ""}`;
        const embed = makeEmbed({
          color: analytics.SPOTIFY_GREEN,
          title: `Spotify ${type[0].toUpperCase() + type.slice(1)}`,
          description: desc,
          thumbnail: it.imageUrl,
        });
        return {
          embeds: [embed],
          components: makeButtonRows([safeLinkButton("Open on Spotify", it.url || spotifySearchUrl(q, type), "🟢")]),
        };
      }
    } catch (_) {
      // Fall through to direct Spotify search link button
    }
  }

  const fallbackUrl = spotifySearchUrl(q, type);
  return statusEmbed(
    `Spotify ${type[0].toUpperCase() + type.slice(1)} Search`,
    `Click the button below to open **${trunc(q, 60)}** on Spotify.`,
    analytics.SPOTIFY_GREEN,
    [safeLinkButton(`Search "${trunc(q, 30)}" on Spotify`, fallbackUrl, "🟢")]
  );
}

/* ───────────── Attachment Download Helper ───────────── */

async function downloadAttachment(attachment) {
  if (!attachment || !attachment.url) throw new Error("No file attached.");
  if (attachment.size > MAX_IMPORT_BYTES) {
    throw new Error(`File too large (${(attachment.size / 1024 / 1024).toFixed(1)} MB). Max is 25 MB.`);
  }
  const res = await fetch(attachment.url);
  if (!res.ok) throw new Error(`Failed to download attachment (HTTP ${res.status}).`);
  const arr = await res.arrayBuffer();
  return Buffer.from(arr);
}

/* ───────────── Slash Command Handler ───────────── */

const FM_SLASH_COMMANDS = new Set([
  "fm", "recent", "profile", "top", "artist", "album", "track",
  "whoknows", "crown", "taste", "friends", "scrobble",
  "fmaccount", "import", "spotify", "fmstats", "fmhelp",
]);

async function handleFmInteraction(interaction) {
  const name = interaction.commandName;
  if (!FM_SLASH_COMMANDS.has(name)) return false;

  const uid = interaction.user.id;
  const gid = interaction.guildId || null;

  try {
    if (name === "fm") {
      await interaction.deferReply();
      const target = interaction.options.getUser("user") || interaction.user;
      await interaction.editReply(await analytics.buildFmPayload(target, target.id));
      return true;
    }

    if (name === "recent") {
      await interaction.deferReply();
      const target = interaction.options.getUser("user") || interaction.user;
      const filter = interaction.options.getString("filter") || null;
      const limit = interaction.options.getInteger("limit") || 10;
      await interaction.editReply(await analytics.buildRecentPayload(target, target.id, { limit, filter }));
      return true;
    }

    if (name === "profile") {
      await interaction.deferReply();
      const target = interaction.options.getUser("user") || interaction.user;
      await interaction.editReply(await analytics.buildProfilePayload(interaction.client, gid, target, target.id));
      return true;
    }

    if (name === "top") {
      await interaction.deferReply();
      const sub = interaction.options.getSubcommand();
      const target = interaction.options.getUser("user") || interaction.user;
      const period = interaction.options.getString("period") || "overall";
      if (sub === "overview") {
        await interaction.editReply(await analytics.buildOverviewPayload(target, target.id, period));
      } else if (sub === "plays") {
        await interaction.editReply(await analytics.buildImportDebugPayload(target, target.id));
      } else {
        const limit = interaction.options.getInteger("limit") || 10;
        const artistFilter = interaction.options.getString("artist") || null;
        await interaction.editReply(await analytics.buildTopPayload(target, target.id, sub, period, limit, artistFilter));
      }
      return true;
    }

    if (name === "artist") {
      await interaction.deferReply();
      const target = interaction.options.getUser("user") || interaction.user;
      await interaction.editReply(await analytics.buildArtistPayload(target, target.id, gid, interaction.options.getString("name") || null));
      return true;
    }

    if (name === "album") {
      await interaction.deferReply();
      const target = interaction.options.getUser("user") || interaction.user;
      await interaction.editReply(await analytics.buildAlbumPayload(target, target.id, interaction.options.getString("query") || null));
      return true;
    }

    if (name === "track") {
      await interaction.deferReply();
      const target = interaction.options.getUser("user") || interaction.user;
      await interaction.editReply(await analytics.buildTrackPayload(target, target.id, interaction.options.getString("query") || null));
      return true;
    }

    if (name === "whoknows") {
      await interaction.deferReply();
      const sub = interaction.options.getSubcommand();
      if (sub === "global") {
        await interaction.editReply(await analytics.buildWhoKnowsPayload(interaction.guild, uid, "artist", interaction.options.getString("name") || null, true));
      } else if (!interaction.guild) {
        await interaction.editReply(statusEmbed("Server Only", "This WhoKnows command works inside servers only.", analytics.WARN_AMBER));
      } else if (sub === "artist") {
        await interaction.editReply(await analytics.buildWhoKnowsPayload(interaction.guild, uid, "artist", interaction.options.getString("name") || null, false));
      } else {
        await interaction.editReply(await analytics.buildWhoKnowsPayload(interaction.guild, uid, sub, interaction.options.getString("query") || null, false));
      }
      return true;
    }

    if (name === "crown") {
      if (!interaction.guild) {
        await interaction.reply({ ...statusEmbed("Server Only", "Crowns work in servers only.", analytics.WARN_AMBER), ephemeral: true });
        return true;
      }
      await interaction.deferReply();
      const sub = interaction.options.getSubcommand();
      if (sub === "check") {
        await interaction.editReply(await analytics.buildCrownCheckPayload(interaction.guild, uid, interaction.options.getString("artist") || null));
      } else if (sub === "list") {
        const target = interaction.options.getUser("user") || interaction.user;
        await interaction.editReply(await analytics.buildUserCrownsPayload(interaction.guild, target, target.id));
      } else {
        await interaction.editReply(await analytics.buildCrownLeaderboardPayload(interaction.guild));
      }
      return true;
    }

    if (name === "taste") {
      await interaction.deferReply();
      const other = interaction.options.getUser("user", true);
      await interaction.editReply(await analytics.buildTastePayload(interaction.user, other, interaction.options.getString("period") || "overall"));
      return true;
    }

    if (name === "friends") {
      const sub = interaction.options.getSubcommand();
      if (sub === "list") {
        await interaction.deferReply();
        await interaction.editReply(await analytics.buildFriendsPayload(interaction.user, uid));
      } else if (sub === "add") {
        const u = interaction.options.getUser("user");
        const lfm = interaction.options.getString("lastfm");
        if (!u && !lfm) {
          await interaction.reply({ ...statusEmbed("Missing Friend", "Provide a Discord user or a Last.fm username.", analytics.WARN_AMBER), ephemeral: true });
          return true;
        }
        const label = u ? u.username : lfm;
        await fmDb.addFriend(uid, label, u?.id || null, lfm || null);
        await interaction.reply(statusEmbed("👥 Friend Added", `Added **${label}** to your music friends!`));
      } else if (sub === "remove") {
        const target = interaction.options.getString("target", true);
        const removed = await fmDb.removeFriend(uid, target);
        await interaction.reply(statusEmbed(
          removed ? "🗑️ Friend Removed" : "Not Found",
          removed ? `Removed **${target}** from friends.` : `Friend **${target}** was not found.`,
          removed ? analytics.INFO_BLUE : analytics.WARN_AMBER
        ));
      }
      return true;
    }

    if (name === "scrobble") {
      const sub = interaction.options.getSubcommand();
      if (sub === "track") {
        await interaction.deferReply();
        const artist = interaction.options.getString("artist", true);
        const title = interaction.options.getString("title", true);
        const album = interaction.options.getString("album") || "";
        const res = await scrobbler.scrobbleForUser({ userId: uid, guildId: gid, artist, track: title, album, source: "manual" });
        const targets = ["Kurumi DB"];
        if (res.lastfm) targets.push("Last.fm");
        if (res.listenbrainz) targets.push("ListenBrainz");
        await interaction.editReply(statusEmbed(
          "✅ Track Scrobbled",
          `**${artist} — ${title}**${album ? `\nAlbum: *${album}*` : ""}\nSaved to: **${targets.join(", ")}**` +
          (res.errors.length ? `\n\n⚠️ ${res.errors.join("\n")}` : ""),
          analytics.SUCCESS_GREEN,
          [safeLinkButton("Spotify", spotifySearchUrl(`${artist} ${title}`, "track"), "🟢")]
        ));
      } else if (sub === "love" || sub === "unlove") {
        await interaction.deferReply();
        const loved = sub === "love";
        const q = interaction.options.getString("query");
        let parsed = q ? parseArtistTrackInput(q) : null;
        if (!parsed) {
          const np = await analytics.getNowPlayingInfo(uid);
          if (np.current) parsed = { artist: np.current.artist, track: np.current.track };
        }
        if (!parsed) {
          await interaction.editReply(statusEmbed("Track Needed", "Specify `'Artist | Track'` or play a track first.", analytics.WARN_AMBER));
          return true;
        }
        await fmDb.setTrackLoved(uid, parsed.artist, parsed.track, loved);
        const u = await fmDb.getFmUser(uid);
        let lfmMsg = "";
        if (u?.lastfm_session_key && lastfm.isWriteConfigured()) {
          try {
            if (loved) await lastfm.loveTrack({ artist: parsed.artist, track: parsed.track, sk: u.lastfm_session_key });
            else await lastfm.unloveTrack({ artist: parsed.artist, track: parsed.track, sk: u.lastfm_session_key });
            lfmMsg = "\nSynced with Last.fm.";
          } catch (e) {
            lfmMsg = `\n⚠️ Last.fm sync failed: ${e.message}`;
          }
        }
        await interaction.editReply(statusEmbed(
          loved ? "❤️ Track Loved" : "💔 Track Unloved",
          `**${parsed.artist} — ${parsed.track}**${lfmMsg}`,
          loved ? analytics.ACCENT : analytics.INFO_BLUE
        ));
      } else if (sub === "botscrobbling") {
        const u = await fmDb.getFmUser(uid);
        const explicit = interaction.options.getBoolean("enabled");
        const next = explicit !== null ? explicit : !(u ? !!u.bot_scrobbling : true);
        await fmDb.updateFmUser(uid, { bot_scrobbling: next ? 1 : 0 });
        await interaction.reply(statusEmbed("🎵 Bot Auto-Scrobbling", `Voice-channel auto-scrobbling is now **${next ? "ON" : "OFF"}**.`, next ? analytics.SUCCESS_GREEN : analytics.INFO_BLUE));
      } else if (sub === "mode") {
        const style = interaction.options.getString("style", true);
        await fmDb.updateFmUser(uid, { fm_mode: style });
        await interaction.reply(statusEmbed("✅ Display Mode Updated", `Your \`/fm\` and \`kuru fm\` embed mode is now **${style}**.`, analytics.SUCCESS_GREEN));
      } else if (sub === "search") {
        await interaction.deferReply();
        await interaction.editReply(await analytics.buildSearchPayload(interaction.user, uid, interaction.options.getString("query", true)));
      }
      return true;
    }

    if (name === "fmaccount") {
      const sub = interaction.options.getSubcommand();
      if (sub === "status") {
        await interaction.deferReply({ ephemeral: true });
        await interaction.editReply(await analytics.buildProfilePayload(interaction.client, gid, interaction.user, uid));
      } else if (sub === "lastfm") {
        await interaction.reply(await buildLastfmLoginPayload(uid, interaction.options.getString("username")));
      } else if (sub === "spotify") {
        await interaction.reply(await buildSpotifyConnectPayload(uid));
      } else if (sub === "applemusic") {
        const label = interaction.options.getString("label") || "Apple Music (Import)";
        await fmDb.updateFmUser(uid, { apple_music_label: label });
        await interaction.reply({
          ...statusEmbed(
            "🍎 Apple Music Linked (Import)",
            `Marked as **${label}**!\n\n` +
            "**How to import your Apple Music history:**\n" +
            "1. Click **Apple Privacy Portal** below → request *Apple Media Services information*.\n" +
            "2. Download `Apple Music Play Activity.csv` or `Play History Daily Tracks.csv` (or `.zip`).\n" +
            "3. Run `/import applemusic` and attach the file!",
            analytics.ACCENT,
            [safeLinkButton("Apple Privacy Portal", "https://privacy.apple.com/", "🍎")]
          ),
          ephemeral: true,
        });
      } else if (sub === "listenbrainz") {
        const lbUser = interaction.options.getString("username", true).trim();
        const lbToken = interaction.options.getString("token");
        await fmDb.updateFmUser(uid, {
          listenbrainz_username: lbUser,
          ...(lbToken ? { listenbrainz_token: lbToken.trim() } : {}),
        });
        await interaction.reply({
          ...statusEmbed(
            "🎧 ListenBrainz Connected",
            `Linked as **${lbUser}**` +
            (lbToken ? " *(scrobble forwarding enabled!)*" : " *(import ready — add token for scrobble forwarding)*") +
            "\n\nImport history anytime with `/import listenbrainz`.",
            analytics.SUCCESS_GREEN,
            [safeLinkButton("Open ListenBrainz", `https://listenbrainz.org/user/${encodeURIComponent(lbUser)}`, "🎧")]
          ),
          ephemeral: true,
        });
      } else if (sub === "discogs") {
        await interaction.deferReply();
        const dUser = interaction.options.getString("username", true).trim();
        const prof = await external.discogsGetProfile(dUser);
        await fmDb.updateFmUser(uid, { discogs_username: prof.username });
        await interaction.editReply(await analytics.buildDiscogsPayload(interaction.user, uid, prof.username));
      } else if (sub === "logout") {
        const svc = interaction.options.getString("service", true);
        const patch = {};
        if (svc === "lastfm" || svc === "all") { patch.lastfm_username = null; patch.lastfm_session_key = null; }
        if (svc === "spotify" || svc === "all") {
          patch.spotify_access_token = null; patch.spotify_refresh_token = null;
          patch.spotify_expires_at = 0; patch.spotify_display_name = null; patch.spotify_id = null; patch.spotify_poll_enabled = 0;
        }
        if (svc === "applemusic" || svc === "all") patch.apple_music_label = null;
        if (svc === "listenbrainz" || svc === "all") { patch.listenbrainz_username = null; patch.listenbrainz_token = null; }
        if (svc === "discogs" || svc === "all") { patch.discogs_username = null; patch.discogs_token = null; }
        await fmDb.updateFmUser(uid, patch);
        await interaction.reply({
          ...statusEmbed("🔌 Account Disconnected", `Disconnected **${svc}**.\n*(Stored scrobble history is kept; use \`/import modify\` to delete plays.)*`, analytics.INFO_BLUE),
          ephemeral: true,
        });
      }
      return true;
    }

    if (name === "import") {
      const sub = interaction.options.getSubcommand();
      await interaction.deferReply();

      if (sub === "lastfm" || sub === "sync") {
        const u = await fmDb.getFmUser(uid);
        const username = (sub === "lastfm" ? interaction.options.getString("username") : null) || u?.lastfm_username;
        if (!username) {
          await interaction.editReply(statusEmbed("Last.fm Username Needed", "Link your account first with `kuru login <username>` or pass `username:` to `/import lastfm`.", analytics.WARN_AMBER));
          return true;
        }
        if (!lastfm.isConfigured()) {
          await interaction.editReply(statusEmbed(
            "Last.fm API Key Needed",
            "Direct Last.fm API import requires `LASTFM_API_KEY` in `.env`.\n\n**Alternative:** Export your Last.fm history as CSV and upload it via `/import file`!",
            analytics.WARN_AMBER,
            [
              safeLinkButton("Get Last.fm API Key", "https://www.last.fm/api/account/create", "🔑"),
              safeLinkButton("Last.fm CSV Export", "https://benjaminbenben.com/lastfm-to-csv/", "📄"),
            ]
          ));
          return true;
        }
        const maxPages = sub === "lastfm" ? (interaction.options.getInteger("max_pages") || 50) : 15;
        const sinceUnix = sub === "sync" ? Number(u?.last_sync_at || 0) : 0;
        await interaction.editReply(statusEmbed("⏳ Importing from Last.fm…", `User: **${username}**${sinceUnix ? " *(incremental sync)*" : ""}`, analytics.INFO_BLUE));

        const result = await importer.importFromLastfm(uid, gid, username, {
          maxPages,
          sinceUnix,
          onProgress: async (p) => {
            try {
              await interaction.editReply(statusEmbed(
                "⏳ Importing from Last.fm…",
                `User: **${username}**\nPage **${p.page}/${p.totalPages}**\nImported: **+${fmtNum(p.inserted)}** · Duplicates skipped: **${fmtNum(p.skipped)}**`,
                analytics.INFO_BLUE
              ));
            } catch (_) {}
          },
        });
        await interaction.editReply(statusEmbed(
          "✅ Last.fm Import Complete",
          `User: **${result.username}**\n` +
          `• Imported: **+${fmtNum(result.imported)}** new scrobbles\n` +
          `• Skipped (duplicates): **${fmtNum(result.skipped)}**\n` +
          `• Total processed: **${fmtNum(result.total)}**` +
          (result.capped ? `\n\n*Reached page cap (${maxPages}). Run \`/import lastfm\` again for older plays.*` : ""),
          analytics.SUCCESS_GREEN,
          [safeLinkButton("Last.fm Profile", lastfmUserUrl(result.username), "🔴")]
        ));
        return true;
      }

      if (sub === "listenbrainz") {
        const u = await fmDb.getFmUser(uid);
        const lbUser = interaction.options.getString("username") || u?.listenbrainz_username;
        if (!lbUser) {
          await interaction.editReply(statusEmbed("Username Needed", "Provide a ListenBrainz username or link one via `/fmaccount listenbrainz`.", analytics.WARN_AMBER));
          return true;
        }
        await interaction.editReply(statusEmbed("⏳ Importing ListenBrainz…", `User: **${lbUser}**`, analytics.INFO_BLUE));
        const res = await importer.importFromListenBrainz(uid, gid, lbUser);
        await interaction.editReply(statusEmbed(
          "✅ ListenBrainz Import Complete",
          `User: **${res.username}**\n• Imported: **+${fmtNum(res.imported)}**\n• Skipped: **${fmtNum(res.skipped)}**`,
          analytics.SUCCESS_GREEN
        ));
        return true;
      }

      if (sub === "fmbot" || sub === "spotify" || sub === "applemusic" || sub === "file") {
        const att = interaction.options.getAttachment("file", true);
        const hint = sub === "file" ? "auto" : sub;
        await interaction.editReply(statusEmbed("⏳ Reading Import File…", `File: \`${att.name}\``, analytics.INFO_BLUE));
        const buf = await downloadAttachment(att);
        const res = await importer.importFromBuffer(uid, gid, buf, att.name, hint);
        await interaction.editReply(statusEmbed(
          "✅ Import Complete",
          `Source: **${sourceLabel(res.source)}** (\`${res.source}\`)\n` +
          `• File: \`${att.name}\`\n` +
          `• Imported: **+${fmtNum(res.imported)}** new scrobbles\n` +
          `• Skipped (duplicates): **${fmtNum(res.skipped)}**\n` +
          `• Total parsed: **${fmtNum(res.total)}**\n` +
          `• Import job ID: \`#${res.importId}\``,
          analytics.SUCCESS_GREEN
        ));
        return true;
      }

      if (sub === "debug") {
        await interaction.editReply(await analytics.buildImportDebugPayload(interaction.user, uid));
        return true;
      }

      if (sub === "modify") {
        const action = interaction.options.getString("action", true);
        const val = interaction.options.getString("value");
        const newVal = interaction.options.getString("new_value");
        if (action === "delete_source") {
          if (!val) { await interaction.editReply(statusEmbed("Missing Source", "Provide `value` (e.g. `spotify`, `applemusic`, `fmbot`, `lastfm`, `bot`, `manual`).", analytics.WARN_AMBER)); return true; }
          const n = await fmDb.deleteScrobblesBySource(uid, val.trim().toLowerCase());
          await interaction.editReply(statusEmbed("🗑️ Source Deleted", `Deleted **${fmtNum(n)}** scrobbles from \`${val}\`.`, analytics.INFO_BLUE));
        } else if (action === "delete_artist") {
          if (!val) { await interaction.editReply(statusEmbed("Missing Artist", "Provide the artist name in `value`.", analytics.WARN_AMBER)); return true; }
          const n = await fmDb.deleteScrobblesByArtist(uid, val);
          await interaction.editReply(statusEmbed("🗑️ Artist Deleted", `Deleted **${fmtNum(n)}** scrobbles for **${val}**.`, analytics.INFO_BLUE));
        } else if (action === "rename_artist") {
          if (!val || !newVal) { await interaction.editReply(statusEmbed("Missing Names", "Provide both `value` (old name) and `new_value` (new name).", analytics.WARN_AMBER)); return true; }
          const n = await fmDb.renameScrobbleArtist(uid, val, newVal);
          await interaction.editReply(statusEmbed("✏️ Artist Renamed", `Updated **${fmtNum(n)}** scrobbles: **${val}** → **${newVal}**.`, analytics.SUCCESS_GREEN));
        } else if (action === "wipe_all") {
          const n = await fmDb.deleteAllUserScrobbles(uid);
          await interaction.editReply(statusEmbed("🗑️ History Wiped", `Deleted **${fmtNum(n)}** stored scrobbles from your profile.`, analytics.INFO_BLUE));
        }
        return true;
      }
      return true;
    }

    if (name === "spotify") {
      const sub = interaction.options.getSubcommand();
      await interaction.deferReply({ ephemeral: sub === "remote" || sub === "devices" || sub === "poll" });

      if (sub === "remote") {
        await interaction.editReply(stripEphemeral(await buildSpotifyRemotePayload(uid)));
      } else if (sub === "devices") {
        const devices = await spotify.getDevices(uid);
        await interaction.editReply(statusEmbed(
          "🎧 Spotify Devices",
          devices.length
            ? devices.map((d) => `${d.is_active ? "🟢" : "⚪"} **${d.name}** (${d.type}) — vol ${d.volume_percent}%`).join("\n")
            : "No active Spotify devices found. Open Spotify on your phone or PC!",
          analytics.SPOTIFY_GREEN
        ));
      } else if (sub === "poll") {
        const u = await fmDb.getFmUser(uid);
        if (!u?.spotify_refresh_token) {
          await interaction.editReply(stripEphemeral(await buildSpotifyConnectPayload(uid)));
          return true;
        }
        const explicit = interaction.options.getBoolean("enabled");
        const next = explicit !== null ? explicit : !u.spotify_poll_enabled;
        await fmDb.updateFmUser(uid, { spotify_poll_enabled: next ? 1 : 0, ...(next ? { spotify_last_played_at: Date.now() } : {}) });
        await interaction.editReply(statusEmbed("🎧 Spotify Live Sync", `Recently-played auto-scrobbling: **${next ? "ON (polls every 3 min)" : "OFF"}**`, next ? analytics.SPOTIFY_GREEN : analytics.INFO_BLUE));
      } else if (sub === "play") {
        const q = interaction.options.getString("query");
        if (q) {
          let uri = q.startsWith("spotify:") ? q : null;
          let label = q;
          if (!uri) {
            const hits = await spotify.search(q, "track", 1, uid);
            if (!hits.length) { await interaction.editReply(statusEmbed("Not Found", `No Spotify track found for **${q}**.`, analytics.WARN_AMBER)); return true; }
            uri = hits[0].uri;
            label = `${hits[0].artist} — ${hits[0].name}`;
          }
          await spotify.play(uid, { uri });
          await interaction.editReply(statusEmbed("▶️ Spotify Playing", `**${label}**`, analytics.SPOTIFY_GREEN));
        } else {
          await spotify.play(uid);
          await interaction.editReply(statusEmbed("▶️ Spotify Resumed", "Playback resumed on your active device.", analytics.SPOTIFY_GREEN));
        }
      } else if (sub === "pause") {
        await spotify.pause(uid);
        await interaction.editReply(statusEmbed("⏸️ Spotify Paused", "Playback paused.", analytics.SPOTIFY_GREEN));
      } else if (sub === "skip") {
        await spotify.skip(uid);
        await interaction.editReply(statusEmbed("⏭️ Spotify Skipped", "Skipped to next track.", analytics.SPOTIFY_GREEN));
      } else if (sub === "previous") {
        await spotify.previous(uid);
        await interaction.editReply(statusEmbed("⏮️ Spotify Previous", "Returned to previous track.", analytics.SPOTIFY_GREEN));
      } else if (sub === "queue") {
        const q = interaction.options.getString("query", true);
        let uri = q.startsWith("spotify:") ? q : null;
        let label = q;
        if (!uri) {
          const hits = await spotify.search(q, "track", 1, uid);
          if (!hits.length) { await interaction.editReply(statusEmbed("Not Found", `No Spotify track found for **${q}**.`, analytics.WARN_AMBER)); return true; }
          uri = hits[0].uri;
          label = `${hits[0].artist} — ${hits[0].name}`;
        }
        await spotify.queueTrack(uid, uri);
        await interaction.editReply(statusEmbed("➕ Added to Spotify Queue", `**${label}**`, analytics.SPOTIFY_GREEN));
      } else if (sub === "track" || sub === "album" || sub === "artist") {
        await interaction.editReply(await buildSpotifySearchPayload(interaction.options.getString("query"), sub, uid));
      }
      return true;
    }

    if (name === "fmstats") {
      await interaction.deferReply();
      const sub = interaction.options.getSubcommand();
      if (sub === "receipt") {
        await interaction.editReply(await analytics.buildReceiptPayload(interaction.user, uid, interaction.options.getString("period") || "1month"));
      } else if (sub === "iceberg") {
        await interaction.editReply(await analytics.buildIcebergPayload(interaction.user, uid));
      } else if (sub === "discoveries") {
        await interaction.editReply(await analytics.buildDiscoveriesPayload(interaction.user, uid, interaction.options.getString("period") || "1month"));
      } else if (sub === "discoverydate") {
        await interaction.editReply(await analytics.buildDiscoveryDatePayload(interaction.user, uid, interaction.options.getString("artist")));
      } else if (sub === "streaks") {
        await interaction.editReply(await analytics.buildStreaksPayload(interaction.user, uid));
      } else if (sub === "gaps") {
        await interaction.editReply(await analytics.buildGapsPayload(interaction.user, uid, interaction.options.getString("artist")));
      } else if (sub === "genre") {
        await interaction.editReply(await analytics.buildGenrePayload(interaction.user, uid, interaction.options.getString("name")));
      } else if (sub === "featured") {
        await interaction.editReply(await analytics.buildFeaturedPayload(interaction.guild, true));
      } else if (sub === "featuredlog") {
        if (!interaction.guild) { await interaction.editReply(statusEmbed("Server Only", "Featured log works in servers only.", analytics.WARN_AMBER)); return true; }
        await interaction.editReply(await analytics.buildFeaturedLogPayload(interaction.guild));
      } else if (sub === "discogs") {
        await interaction.editReply(await analytics.buildDiscogsPayload(interaction.user, uid, interaction.options.getString("username")));
      } else if (sub === "jumble") {
        const kind = interaction.options.getString("kind") || "artist";
        const memberIds = await analytics.getGuildMemberIds(interaction.guild);
        const pool = await fmDb.getPopularEntities(memberIds, kind, 80);
        if (!pool.length) {
          await interaction.editReply(statusEmbed("Not Enough Data", "Import or scrobble more music to start a jumble game!", analytics.WARN_AMBER));
          return true;
        }
        const pick = pool[Math.floor(Math.random() * pool.length)];
        activeJumbles.set(interaction.channelId, {
          answer: pick.name,
          kind,
          artist: pick.artist || null,
          expiresAt: Date.now() + 60_000,
        });
        await interaction.editReply(statusEmbed(
          `🧩 Music Jumble (${kind})`,
          `Unscramble this in chat within **60 seconds**:\n\n\`${scrambleWord(pick.name)}\`` +
          (pick.artist && kind !== "artist" ? `\n\n*Hint: by ${pick.artist}*` : ""),
          analytics.TASTE_PURPLE
        ));
      }
      return true;
    }

    if (name === "fmhelp") {
      await interaction.reply(analytics.buildHelpPayload("home"));
      return true;
    }
  } catch (err) {
    console.error(`[fm slash /${name}]`, err);
    const errPayload = statusEmbed("Command Error", String(err.message || err).slice(0, 350), ERROR_RED);
    if (interaction.deferred || interaction.replied) await interaction.editReply(errPayload).catch(() => {});
    else await interaction.reply({ ...errPayload, ephemeral: true }).catch(() => {});
    return true;
  }

  return false;
}

/* ───────────── Interactive Buttons (fm:*) ───────────── */

async function handleFmButton(interaction) {
  const id = interaction.customId || "";
  if (!id.startsWith("fm:")) return false;

  const parts = id.split(":");
  const action = parts[1];

  try {
    if (action === "help") {
      await interaction.update(analytics.buildHelpPayload(parts[2] || "home"));
      return true;
    }

    if (action === "refresh_recent") {
      const targetId = parts[2] || interaction.user.id;
      const targetUser = await interaction.client.users.fetch(targetId).catch(() => interaction.user);
      await interaction.update(await analytics.buildRecentPayload(targetUser, targetId));
      return true;
    }

    if (action === "lfm_confirm") {
      const token = parts[2];
      await interaction.deferUpdate();
      const session = await lastfm.getSession(token);
      await fmDb.updateFmUser(interaction.user.id, {
        lastfm_username: session.name,
        lastfm_session_key: session.key,
      });
      await interaction.editReply(statusEmbed(
        "✅ Last.fm Connected",
        `Connected as **${session.name}**!\nLive scrobbling, loving tracks, and history import are now enabled.`,
        analytics.SUCCESS_GREEN,
        [safeLinkButton("Open Last.fm Profile", lastfmUserUrl(session.name), "🔴")]
      ));
      return true;
    }

    if (action === "love") {
      await interaction.deferReply({ ephemeral: true });
      const np = await analytics.getNowPlayingInfo(interaction.user.id);
      if (!np.current) {
        await interaction.editReply(statusEmbed("No Track", "No current track found to love.", analytics.WARN_AMBER));
        return true;
      }
      const next = !np.current.loved;
      await fmDb.setTrackLoved(interaction.user.id, np.current.artist, np.current.track, next);
      if (np.user?.lastfm_session_key && lastfm.isWriteConfigured()) {
        try {
          if (next) await lastfm.loveTrack({ artist: np.current.artist, track: np.current.track, sk: np.user.lastfm_session_key });
          else await lastfm.unloveTrack({ artist: np.current.artist, track: np.current.track, sk: np.user.lastfm_session_key });
        } catch (_) {}
      }
      await interaction.editReply(statusEmbed(
        next ? "❤️ Track Loved" : "💔 Track Unloved",
        `**${np.current.artist} — ${np.current.track}**`,
        next ? analytics.ACCENT : analytics.INFO_BLUE
      ));
      return true;
    }

    if (action === "wk_artist") {
      if (!interaction.guild) {
        await interaction.reply({ ...statusEmbed("Server Only", "WhoKnows works in servers only.", analytics.WARN_AMBER), ephemeral: true });
        return true;
      }
      const artistName = Buffer.from(parts[2] || "", "base64url").toString("utf8");
      await interaction.deferReply();
      await interaction.editReply(await analytics.buildWhoKnowsPayload(interaction.guild, interaction.user.id, "artist", artistName, false));
      return true;
    }

    if (action === "sp") {
      const spCmd = parts[2];
      const ownerId = parts[3];
      if (ownerId && ownerId !== interaction.user.id) {
        await interaction.reply({
          ...statusEmbed("Not Your Remote", "Run `kuru remote` or `/spotify remote` to open your own Spotify Remote.", analytics.WARN_AMBER),
          ephemeral: true,
        });
        return true;
      }
      await interaction.deferUpdate();
      if (spCmd === "prev") await spotify.previous(interaction.user.id);
      else if (spCmd === "next") await spotify.skip(interaction.user.id);
      else if (spCmd === "toggle") {
        const cp = await spotify.getCurrentlyPlaying(interaction.user.id);
        if (cp?.isPlaying) await spotify.pause(interaction.user.id);
        else await spotify.play(interaction.user.id);
      }
      await new Promise((r) => setTimeout(r, 350));
      await interaction.editReply(stripEphemeral(await buildSpotifyRemotePayload(interaction.user.id)));
      return true;
    }
  } catch (err) {
    console.error("[fm button]", err);
    const errPayload = statusEmbed("Error", String(err.message || err).slice(0, 250), ERROR_RED);
    if (interaction.deferred || interaction.replied) await interaction.followUp({ ...errPayload, ephemeral: true }).catch(() => {});
    else await interaction.reply({ ...errPayload, ephemeral: true }).catch(() => {});
    return true;
  }

  return false;
}

/* ───────────── `kuru` Prefix Command Handler (replaces `.` prefix!) ───────────── */

async function resolveTargetUser(message, arg) {
  const mentioned = message.mentions.users.first();
  if (mentioned) return mentioned;
  const id = parseUserId(arg);
  if (id) {
    try { return await message.client.users.fetch(id); } catch (_) {}
  }
  return message.author;
}

async function handleFmMessage(message) {
  const content = (message.content || "").trim();

  // Check active jumble game guess in this channel first (no prefix needed)
  const j = activeJumbles.get(message.channelId);
  if (j) {
    if (Date.now() > j.expiresAt) {
      activeJumbles.delete(message.channelId);
    } else if (content.toLowerCase() === j.answer.toLowerCase()) {
      activeJumbles.delete(message.channelId);
      await message.reply(statusEmbed("🎉 Correct!", `<@${message.author.id}> unscrambled the ${j.kind}: **${j.answer}**!`, analytics.SUCCESS_GREEN)).catch(() => {});
      return true;
    }
  }

  // Strictly match `kuru` (word boundary ensures `kurumi` never matches!)
  const match = content.match(KURU_PREFIX);
  if (!match) return false;

  const after = match[1].trim();
  const replyOpts = { allowedMentions: { repliedUser: false } };

  if (!after) {
    await message.reply({ ...analytics.buildHelpPayload("home"), ...replyOpts });
    return true;
  }

  const tokens = after.split(/\s+/);
  const cmd = tokens[0].toLowerCase();
  const rest = after.slice(tokens[0].length).trim();
  const uid = message.author.id;
  const gid = message.guildId || null;

  const send = (payload) => message.reply({ ...stripEphemeral(payload), ...replyOpts });

  try {
    if (cmd === "fm" || cmd === "np") {
      const target = await resolveTargetUser(message, tokens[1]);
      await send(await analytics.buildFmPayload(target, target.id));
      return true;
    }

    if (cmd === "recent" || cmd === "r") {
      const filter = rest && !message.mentions.users.size ? rest : null;
      const target = message.mentions.users.first() || message.author;
      await send(await analytics.buildRecentPayload(target, target.id, { filter }));
      return true;
    }

    if (cmd === "search") {
      if (!rest) { await send(statusEmbed("Usage", "`kuru search <query>`", analytics.WARN_AMBER)); return true; }
      await send(await analytics.buildSearchPayload(message.author, uid, rest));
      return true;
    }

    if (cmd === "plays" || cmd === "importdebug") {
      const target = await resolveTargetUser(message, tokens[1]);
      await send(await analytics.buildImportDebugPayload(target, target.id));
      return true;
    }

    if (cmd === "overview") {
      await send(await analytics.buildOverviewPayload(message.author, uid, rest || "7day"));
      return true;
    }

    if (cmd === "profile") {
      const target = await resolveTargetUser(message, tokens[1]);
      await send(await analytics.buildProfilePayload(message.client, gid, target, target.id));
      return true;
    }

    if (cmd === "lastfm") {
      const target = await resolveTargetUser(message, tokens[1]);
      const u = await fmDb.getFmUser(target.id);
      if (u?.lastfm_username) {
        await send(statusEmbed(
          `🔴 ${target.username}'s Last.fm`,
          `Username: **${u.lastfm_username}**`,
          analytics.ACCENT,
          [safeLinkButton("Open Last.fm Profile", lastfmUserUrl(u.lastfm_username), "🔴")]
        ));
      } else {
        await send(statusEmbed("Not Linked", `**${target.username}** hasn't linked Last.fm yet. Use \`kuru login <username>\`.`, analytics.WARN_AMBER));
      }
      return true;
    }

    if (cmd === "mode") {
      const valid = new Set(["embed", "embedmini", "text", "textfull"]);
      if (!valid.has(rest.toLowerCase())) {
        await send(statusEmbed("Display Mode", "Usage: `kuru mode <embed|embedmini|text|textfull>`", analytics.WARN_AMBER));
        return true;
      }
      await fmDb.updateFmUser(uid, { fm_mode: rest.toLowerCase() });
      await send(statusEmbed("✅ Display Mode Updated", `Your \`kuru fm\` mode is now **${rest.toLowerCase()}**.`, analytics.SUCCESS_GREEN));
      return true;
    }

    if (cmd === "artist" || cmd === "a") {
      await send(await analytics.buildArtistPayload(message.author, uid, gid, rest || null));
      return true;
    }

    if (cmd === "album" || cmd === "alb") {
      await send(await analytics.buildAlbumPayload(message.author, uid, rest || null));
      return true;
    }

    if (cmd === "track" || cmd === "tr") {
      await send(await analytics.buildTrackPayload(message.author, uid, rest || null));
      return true;
    }

    if (cmd === "topartists" || cmd === "ta") {
      await send(await analytics.buildTopPayload(message.author, uid, "artists", rest || "overall", 10));
      return true;
    }

    if (cmd === "topalbums" || cmd === "talb" || cmd === "chart") {
      await send(await analytics.buildTopPayload(message.author, uid, "albums", rest || "overall", 10));
      return true;
    }

    if (cmd === "artistchart") {
      if (!rest) { await send(statusEmbed("Usage", "`kuru artistchart <artist>`", analytics.WARN_AMBER)); return true; }
      await send(await analytics.buildTopPayload(message.author, uid, "albums", "overall", 10, rest));
      return true;
    }

    if (cmd === "toptracks" || cmd === "tt") {
      await send(await analytics.buildTopPayload(message.author, uid, "tracks", rest || "overall", 10));
      return true;
    }

    if (cmd === "whoknows" || cmd === "wk") {
      await send(await analytics.buildWhoKnowsPayload(message.guild, uid, "artist", rest || null, false));
      return true;
    }

    if (cmd === "wkalbum" || cmd === "wka") {
      await send(await analytics.buildWhoKnowsPayload(message.guild, uid, "album", rest || null, false));
      return true;
    }

    if (cmd === "wktrack" || cmd === "wkt") {
      await send(await analytics.buildWhoKnowsPayload(message.guild, uid, "track", rest || null, false));
      return true;
    }

    if (cmd === "globalwhoknows" || cmd === "gwk") {
      await send(await analytics.buildWhoKnowsPayload(message.guild, uid, "artist", rest || null, true));
      return true;
    }

    if (cmd === "taste" || cmd === "affinity") {
      const other = message.mentions.users.first();
      if (!other) { await send(statusEmbed("Usage", "`kuru taste @user [period]`", analytics.WARN_AMBER)); return true; }
      await send(await analytics.buildTastePayload(message.author, other, tokens.slice(2).join(" ") || "overall"));
      return true;
    }

    if (cmd === "crown") {
      await send(await analytics.buildCrownCheckPayload(message.guild, uid, rest || null));
      return true;
    }

    if (cmd === "crowns") {
      const target = await resolveTargetUser(message, tokens[1]);
      await send(await analytics.buildUserCrownsPayload(message.guild, target, target.id));
      return true;
    }

    if (cmd === "crownleaderboard" || cmd === "crownlb" || cmd === "clb") {
      await send(await analytics.buildCrownLeaderboardPayload(message.guild));
      return true;
    }

    if (cmd === "friends") {
      await send(await analytics.buildFriendsPayload(message.author, uid));
      return true;
    }

    if (cmd === "addfriend") {
      const other = message.mentions.users.first();
      if (other) {
        await fmDb.addFriend(uid, other.username, other.id, null);
        await send(statusEmbed("👥 Friend Added", `Added **${other.username}** to your music friends!`));
      } else if (rest) {
        await fmDb.addFriend(uid, rest, null, rest);
        await send(statusEmbed("👥 Friend Added", `Added Last.fm friend **${rest}**!`));
      } else {
        await send(statusEmbed("Usage", "`kuru addfriend @user` or `kuru addfriend <lastfm_username>`", analytics.WARN_AMBER));
      }
      return true;
    }

    if (cmd === "removefriend") {
      const target = message.mentions.users.first()?.id || rest;
      if (!target) { await send(statusEmbed("Usage", "`kuru removefriend @user|<name>`", analytics.WARN_AMBER)); return true; }
      const n = await fmDb.removeFriend(uid, target);
      await send(statusEmbed(n ? "🗑️ Friend Removed" : "Not Found", n ? "Friend removed from your list." : "Friend not found.", n ? analytics.INFO_BLUE : analytics.WARN_AMBER));
      return true;
    }

    if (cmd === "iceberg") {
      await send(await analytics.buildIcebergPayload(message.author, uid));
      return true;
    }

    if (cmd === "receipt") {
      await send(await analytics.buildReceiptPayload(message.author, uid, rest || "1month"));
      return true;
    }

    if (cmd === "discoveries") {
      await send(await analytics.buildDiscoveriesPayload(message.author, uid, rest || "1month"));
      return true;
    }

    if (cmd === "discoverydate") {
      await send(await analytics.buildDiscoveryDatePayload(message.author, uid, rest || null));
      return true;
    }

    if (cmd === "gaps") {
      await send(await analytics.buildGapsPayload(message.author, uid, rest || null));
      return true;
    }

    if (cmd === "streaks") {
      await send(await analytics.buildStreaksPayload(message.author, uid));
      return true;
    }

    if (cmd === "genre") {
      await send(await analytics.buildGenrePayload(message.author, uid, rest || null));
      return true;
    }

    if (cmd === "featured") {
      await send(await analytics.buildFeaturedPayload(message.guild, true));
      return true;
    }

    if (cmd === "featuredlog") {
      await send(await analytics.buildFeaturedLogPayload(message.guild));
      return true;
    }

    if (cmd === "jumble") {
      const kind = ["artist", "track", "album"].includes(rest.toLowerCase()) ? rest.toLowerCase() : "artist";
      const memberIds = await analytics.getGuildMemberIds(message.guild);
      const pool = await fmDb.getPopularEntities(memberIds, kind, 80);
      if (!pool.length) {
        await send(statusEmbed("Not Enough Data", "Not enough stored scrobbles yet for jumble!", analytics.WARN_AMBER));
        return true;
      }
      const pick = pool[Math.floor(Math.random() * pool.length)];
      activeJumbles.set(message.channelId, { answer: pick.name, kind, expiresAt: Date.now() + 60_000 });
      await send(statusEmbed(
        `🧩 Music Jumble (${kind})`,
        `Unscramble this in chat within **60 seconds**:\n\n\`${scrambleWord(pick.name)}\`` +
        (pick.artist && kind !== "artist" ? `\n\n*Hint: by ${pick.artist}*` : ""),
        analytics.TASTE_PURPLE
      ));
      return true;
    }

    if (cmd === "discogs") {
      if (rest && !message.mentions.users.size) {
        const prof = await external.discogsGetProfile(rest);
        await fmDb.updateFmUser(uid, { discogs_username: prof.username });
      }
      await send(await analytics.buildDiscogsPayload(message.author, uid, rest || null));
      return true;
    }

    if (cmd === "login") {
      await send(await buildLastfmLoginPayload(uid, rest || null));
      return true;
    }

    if (cmd === "logout") {
      const svc = (rest || "lastfm").toLowerCase();
      const patch = {};
      if (svc === "lastfm" || svc === "all") { patch.lastfm_username = null; patch.lastfm_session_key = null; }
      if (svc === "spotify" || svc === "all") {
        patch.spotify_access_token = null; patch.spotify_refresh_token = null;
        patch.spotify_expires_at = 0; patch.spotify_display_name = null; patch.spotify_id = null; patch.spotify_poll_enabled = 0;
      }
      if (svc === "discogs" || svc === "all") { patch.discogs_username = null; }
      if (svc === "listenbrainz" || svc === "all") { patch.listenbrainz_username = null; patch.listenbrainz_token = null; }
      if (svc === "applemusic" || svc === "all") { patch.apple_music_label = null; }
      await fmDb.updateFmUser(uid, patch);
      await send(statusEmbed("🔌 Disconnected", `Disconnected **${svc}**.`, analytics.INFO_BLUE));
      return true;
    }

    if (cmd === "scrobble") {
      const parsed = parseArtistTrackInput(rest);
      if (!parsed) {
        await send(statusEmbed("Usage", "`kuru scrobble Artist | Track [| Album]` (or `Artist - Track`)", analytics.WARN_AMBER));
        return true;
      }
      const res = await scrobbler.scrobbleForUser({ userId: uid, guildId: gid, artist: parsed.artist, track: parsed.track, album: parsed.album, source: "manual" });
      const targets = ["Kurumi DB"];
      if (res.lastfm) targets.push("Last.fm");
      if (res.listenbrainz) targets.push("ListenBrainz");
      await send(statusEmbed(
        "✅ Track Scrobbled",
        `**${parsed.artist} — ${parsed.track}**${parsed.album ? `\nAlbum: *${parsed.album}*` : ""}\nSaved to: **${targets.join(", ")}**`,
        analytics.SUCCESS_GREEN,
        [safeLinkButton("Spotify", spotifySearchUrl(`${parsed.artist} ${parsed.track}`, "track"), "🟢")]
      ));
      return true;
    }

    if (cmd === "love" || cmd === "unlove") {
      const loved = cmd === "love";
      let parsed = rest ? parseArtistTrackInput(rest) : null;
      if (!parsed) {
        const np = await analytics.getNowPlayingInfo(uid);
        if (np.current) parsed = { artist: np.current.artist, track: np.current.track };
      }
      if (!parsed) {
        await send(statusEmbed("Usage", "`kuru love` (current track) or `kuru love Artist | Track`", analytics.WARN_AMBER));
        return true;
      }
      await fmDb.setTrackLoved(uid, parsed.artist, parsed.track, loved);
      const u = await fmDb.getFmUser(uid);
      if (u?.lastfm_session_key && lastfm.isWriteConfigured()) {
        try {
          if (loved) await lastfm.loveTrack({ artist: parsed.artist, track: parsed.track, sk: u.lastfm_session_key });
          else await lastfm.unloveTrack({ artist: parsed.artist, track: parsed.track, sk: u.lastfm_session_key });
        } catch (_) {}
      }
      await send(statusEmbed(loved ? "❤️ Track Loved" : "💔 Track Unloved", `**${parsed.artist} — ${parsed.track}**`, loved ? analytics.ACCENT : analytics.INFO_BLUE));
      return true;
    }

    if (cmd === "botscrobbling") {
      const u = await fmDb.getFmUser(uid);
      let next = !(u ? !!u.bot_scrobbling : true);
      if (/^(on|true|1|yes|enable)$/i.test(rest)) next = true;
      else if (/^(off|false|0|no|disable)$/i.test(rest)) next = false;
      await fmDb.updateFmUser(uid, { bot_scrobbling: next ? 1 : 0 });
      await send(statusEmbed("🎵 Bot Auto-Scrobbling", `Voice-channel auto-scrobbling is now **${next ? "ON" : "OFF"}**.`, next ? analytics.SUCCESS_GREEN : analytics.INFO_BLUE));
      return true;
    }

    if (cmd === "remote" || cmd === "connect") {
      await send(await buildSpotifyRemotePayload(uid));
      return true;
    }

    if (cmd === "spplay") {
      if (rest) {
        const hits = await spotify.search(rest, "track", 1, uid);
        if (!hits.length) {
          await send(statusEmbed("Not Found", `No Spotify track found for **${rest}**.`, analytics.WARN_AMBER, [safeLinkButton("Search Spotify", spotifySearchUrl(rest, "track"), "🟢")]));
          return true;
        }
        await spotify.play(uid, { uri: hits[0].uri });
        await send(statusEmbed("▶️ Spotify Playing", `**${hits[0].artist} — ${hits[0].name}**`, analytics.SPOTIFY_GREEN, [safeLinkButton("Open in Spotify", hits[0].url, "🟢")]));
      } else {
        await spotify.play(uid);
        await send(statusEmbed("▶️ Spotify Resumed", "Playback resumed on your active device.", analytics.SPOTIFY_GREEN));
      }
      return true;
    }

    if (cmd === "sppause") {
      await spotify.pause(uid);
      await send(statusEmbed("⏸️ Spotify Paused", "Playback paused.", analytics.SPOTIFY_GREEN));
      return true;
    }
    if (cmd === "spresume") {
      await spotify.play(uid);
      await send(statusEmbed("▶️ Spotify Resumed", "Playback resumed.", analytics.SPOTIFY_GREEN));
      return true;
    }
    if (cmd === "spskip") {
      await spotify.skip(uid);
      await send(statusEmbed("⏭️ Spotify Skipped", "Skipped to next track.", analytics.SPOTIFY_GREEN));
      return true;
    }
    if (cmd === "spqueue") {
      if (!rest) { await send(statusEmbed("Usage", "`kuru spqueue <song>`", analytics.WARN_AMBER)); return true; }
      const hits = await spotify.search(rest, "track", 1, uid);
      if (!hits.length) {
        await send(statusEmbed("Not Found", `No Spotify track found for **${rest}**.`, analytics.WARN_AMBER));
        return true;
      }
      await spotify.queueTrack(uid, hits[0].uri);
      await send(statusEmbed("➕ Added to Spotify Queue", `**${hits[0].artist} — ${hits[0].name}**`, analytics.SPOTIFY_GREEN, [safeLinkButton("Open in Spotify", hits[0].url, "🟢")]));
      return true;
    }

    if (cmd === "spotify") {
      await send(await buildSpotifySearchPayload(rest, "track", uid));
      return true;
    }
    if (cmd === "spotifyalbum") {
      await send(await buildSpotifySearchPayload(rest, "album", uid));
      return true;
    }
    if (cmd === "spotifyartist") {
      await send(await buildSpotifySearchPayload(rest, "artist", uid));
      return true;
    }

    if (cmd === "importmodify") {
      await send(statusEmbed("Import Modify", "Use `/import modify` for safe deletion/renaming (`delete_source`, `delete_artist`, `rename_artist`, `wipe_all`).", analytics.INFO_BLUE));
      return true;
    }

    if (cmd === "help" || cmd === "fmhelp" || cmd === "helpfm") {
      await send(analytics.buildHelpPayload("home"));
      return true;
    }

    // Unknown `kuru <word>` — show helpful embed instead of silent ignore!
    await send(statusEmbed(
      "Unknown `kuru` Command",
      `I didn't recognize \`kuru ${trunc(cmd, 24)}\`.\nRun \`kuru help\` or \`/fmhelp\` to browse every command!`,
      analytics.WARN_AMBER,
      [new ButtonBuilder().setCustomId("fm:help:home").setLabel("Open Command Help").setEmoji("📖").setStyle(ButtonStyle.Primary)]
    ));
    return true;
  } catch (err) {
    console.error(`[fm kuru ${cmd}]`, err);
    await send(statusEmbed("Command Error", String(err.message || err).slice(0, 300), ERROR_RED)).catch(() => {});
    return true;
  }
}

module.exports = {
  FM_SLASH_COMMANDS,
  handleFmInteraction,
  handleFmButton,
  handleFmMessage,
};
