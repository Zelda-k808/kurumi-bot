/* ───────────── FM Unified Handler (Clean Slash + `kuru` Prefix + Buttons) ─────────────
 * Security guarantees for a PUBLIC bot:
 *   - OAuth links (Spotify / Last.fm) are NEVER sent in public channels.
 *   - Slash commands reply ephemerally; `kuru` prefix commands DM the user directly.
 *   - If a user's DMs are closed, instructs them to enable DMs or use `/connect`.
 *   - Internal redirect URIs / env secrets are logged to console only, never to Discord.
 */

const crypto = require("crypto");
const { EmbedBuilder, ButtonBuilder, ButtonStyle } = require("discord.js");
const fmDb = require("./db");
const lastfm = require("./lastfm-client");
const spotify = require("./spotify-client");
const importer = require("./importer");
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
  makeEmbed,
  makeButtonRows,
} = require("./utils");

const MAX_IMPORT_BYTES = 25 * 1024 * 1024;
const ERROR_RED = 0xef4444;
const KURU_PREFIX = /^kuru\b\s*(.*)$/is;

function statusEmbed(title, description, color = analytics.SUCCESS_GREEN, buttons = [], footer = null) {
  const payload = { embeds: [makeEmbed({ title, description, color, footer })] };
  const rows = makeButtonRows(buttons);
  if (rows.length) payload.components = rows;
  return payload;
}

function getCallbackBase() {
  const explicit = (process.env.PUBLIC_BASE_URL || process.env.RENDER_EXTERNAL_URL || "").trim().replace(/\/+$/, "");
  if (explicit) return explicit;
  const port = process.env.ACTIVE_HTTP_PORT || process.env.PORT || process.env.OAUTH_PORT || "3000";
  return `http://127.0.0.1:${port}`;
}

/**
 * Send a sensitive/private payload (such as a personal OAuth link) via DM
 * when invoked from a public text message. NEVER falls back to channel!
 */
async function sendPrivateDm(message, payload, label = "login link", slashHint = "/connect spotify") {
  const { ephemeral: _drop, ...clean } = payload;
  try {
    await message.author.send(clean);
    await message.reply({
      ...statusEmbed(
        "📩 Check your DMs",
        `Sent your **${label}** to your DMs.`,
        analytics.SPOTIFY_GREEN
      ),
      allowedMentions: { repliedUser: false },
    });
  } catch (_) {
    await message.reply({
      ...statusEmbed(
        "🔒 DMs Closed",
        `Enable DMs or use \`${slashHint}\`.`,
        analytics.WARN_AMBER
      ),
      allowedMentions: { repliedUser: false },
    });
  }
}

/* ───────────── Private Account Connection Builders ───────────── */

async function buildLastfmLoginPayload(userId, username = null) {
  if (username) {
    let verified = username.trim();
    if (lastfm.isConfigured()) {
      try {
        const info = await lastfm.getUserInfo(verified);
        if (info?.name) verified = info.name;
      } catch (err) {
        return {
          ...statusEmbed("Last.fm Verification Failed", `Could not verify **${verified}**.\n${err.message}`, ERROR_RED),
          ephemeral: true,
        };
      }
    }
    await fmDb.updateFmUser(userId, { lastfm_username: verified });
    return {
      ...statusEmbed(
        "✅ Last.fm Account Linked",
        `Linked as **${verified}**!\n• Use \`/import lastfm\` to sync your verified Last.fm history.\n` +
        (lastfm.isWriteConfigured()
          ? "• Run `/connect lastfm` (no username) to privately authorize live scrobbling."
          : ""),
        analytics.SUCCESS_GREEN
      ),
      ephemeral: true,
    };
  }

  if (!lastfm.isWriteConfigured()) {
    console.warn("[fm] LASTFM_API_KEY / LASTFM_API_SECRET not set in .env — OAuth login unavailable.");
    return {
      ...statusEmbed(
        "Last.fm Unavailable",
        "Last.fm OAuth login is not enabled on this bot right now. You can still connect **Spotify** with `/connect spotify`!",
        analytics.WARN_AMBER
      ),
      ephemeral: true,
    };
  }

  const base = getCallbackBase();
  if (base && !base.includes("127.0.0.1") && !base.includes("localhost")) {
    const state = crypto.randomBytes(32).toString("base64url");
    await fmDb.createOAuthState(state, userId, "lastfm");
    const cbUrl = `${base}/oauth/lastfm/callback?state=${encodeURIComponent(state)}`;
    const url = lastfm.getAuthUrl(cbUrl);
    return {
      ...statusEmbed(
        "🔗 Connect Last.fm",
        "Click below to connect your Last.fm account.",
        analytics.ACCENT,
        [safeLinkButton("Authorize Last.fm", url, "🔴")],
        "Expires in 10 minutes"
      ),
      ephemeral: true,
    };
  }

  const token = await lastfm.getToken();
  const url = lastfm.getTokenAuthUrl(token);
  return {
    ...statusEmbed(
      "🔗 Connect Last.fm",
      "**1.** Click **Authorize Last.fm** and approve access.\n**2.** Return here and click **I've Authorized**.",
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
  if (!spotify.isConfigured()) {
    console.warn(`[fm] SPOTIFY_CLIENT_ID / SPOTIFY_CLIENT_SECRET missing. Redirect URI would be: ${spotify.getRedirectUri()}`);
    return {
      ...statusEmbed(
        "Spotify Unavailable",
        "Spotify connection is not enabled right now.",
        analytics.WARN_AMBER
      ),
      ephemeral: true,
    };
  }

  const state = crypto.randomBytes(32).toString("base64url");
  await fmDb.createOAuthState(state, userId, "spotify");
  const url = spotify.getAuthorizeUrl(state);

  return {
    ...statusEmbed(
      "🎧 Connect Spotify",
      "Click below to connect your Spotify account.\n\n" +
      "Once connected:\n" +
      "• Your plays are recorded **live** automatically\n" +
      "• Your last 50 recent Spotify plays are imported immediately\n" +
      "• Use `/fm` to see live now playing & play counts",
      analytics.SPOTIFY_GREEN,
      [safeLinkButton("Connect Spotify", url, "🟢")],
      "Expires in 10 minutes"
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
    embed.setFooter({ text: `Account: ${u.spotify_display_name || "Connected"} • Live scrobbling: ${u.spotify_poll_enabled ? "ON" : "OFF"}` });

    const btns = [
      new ButtonBuilder().setCustomId(`fm:sp:prev:${userId}`).setEmoji("⏮️").setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(`fm:sp:toggle:${userId}`).setEmoji(cp?.isPlaying ? "⏸️" : "▶️").setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`fm:sp:next:${userId}`).setEmoji("⏭️").setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(`fm:sp:refresh:${userId}`).setEmoji("🔄").setStyle(ButtonStyle.Primary),
    ];
    if (cp?.url) btns.push(safeLinkButton("Open in Spotify", cp.url, "🟢"));
    return { embeds: [embed], components: makeButtonRows(btns), ephemeral: true };
  } catch (err) {
    return {
      ...statusEmbed(
        "Spotify Remote Error",
        `${err.message}\n\nTry reconnecting privately with \`/connect spotify\` if your session expired.`,
        ERROR_RED
      ),
      ephemeral: true,
    };
  }
}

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

function getGuildMusicQueue(guildId) {
  if (!guildId) return null;
  try {
    const queueManager = require("../music/queue-manager");
    return queueManager.get(guildId) || null;
  } catch (_) {
    return null;
  }
}

/* ───────────── Slash Command Handler ───────────── */

const FM_SLASH_COMMANDS = new Set([
  "fm", "recent", "profile", "top", "artist", "album", "track",
  "lyrics", "whoknows", "crown", "taste", "connect", "remote", "import",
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

    if (name === "lyrics") {
      await interaction.deferReply();
      const query = interaction.options.getString("query") || null;
      const target = interaction.options.getUser("user") || interaction.user;
      const q = !query && target.id === uid ? getGuildMusicQueue(gid) : null;
      await interaction.editReply(await analytics.buildLyricsPayload(target.id, query, q));
      return true;
    }

    if (name === "whoknows") {
      await interaction.deferReply();
      const sub = interaction.options.getSubcommand();
      if (sub === "global") {
        await interaction.editReply(await analytics.buildWhoKnowsPayload(interaction.guild, uid, "artist", interaction.options.getString("name") || null, true));
      } else if (!interaction.guild) {
        await interaction.editReply(statusEmbed("Server Only", "WhoKnows works inside servers only.", analytics.WARN_AMBER));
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

    // ALWAYS ephemeral — private OAuth links & account state!
    if (name === "connect") {
      const sub = interaction.options.getSubcommand();
      if (sub === "spotify") {
        await interaction.reply(await buildSpotifyConnectPayload(uid));
      } else if (sub === "lastfm") {
        await interaction.reply(await buildLastfmLoginPayload(uid, interaction.options.getString("username")));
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
            (lbToken ? " *(scrobble forwarding enabled)*" : "") +
            "\nUse `/import listenbrainz` to sync your verified history.",
            analytics.SUCCESS_GREEN
          ),
          ephemeral: true,
        });
      } else if (sub === "autoscrobble") {
        const u = await fmDb.getFmUser(uid);
        const explicit = interaction.options.getBoolean("enabled");
        const next = explicit !== null ? explicit : !(u ? !!u.bot_scrobbling : true);
        await fmDb.updateFmUser(uid, { bot_scrobbling: next ? 1 : 0 });
        await interaction.reply({
          ...statusEmbed(
            "🎵 Auto-Scrobbling Updated",
            `VC playback tracking (Kurumi & other music bots) is now **${next ? "ON" : "OFF"}**.`,
            next ? analytics.SUCCESS_GREEN : analytics.INFO_BLUE
          ),
          ephemeral: true,
        });
      } else if (sub === "status") {
        await interaction.deferReply({ ephemeral: true });
        await interaction.editReply(await analytics.buildProfilePayload(interaction.client, gid, interaction.user, uid));
      } else if (sub === "logout") {
        const svc = interaction.options.getString("service", true);
        const patch = {};
        if (svc === "spotify" || svc === "all") {
          patch.spotify_access_token = null;
          patch.spotify_refresh_token = null;
          patch.spotify_expires_at = 0;
          patch.spotify_display_name = null;
          patch.spotify_id = null;
          patch.spotify_poll_enabled = 0;
        }
        if (svc === "lastfm" || svc === "all") {
          patch.lastfm_username = null;
          patch.lastfm_session_key = null;
        }
        if (svc === "listenbrainz" || svc === "all") {
          patch.listenbrainz_username = null;
          patch.listenbrainz_token = null;
        }
        await fmDb.updateFmUser(uid, patch);
        await interaction.reply({
          ...statusEmbed("🔌 Account Disconnected", `Disconnected **${svc}**.\n*(Recorded history is kept unless you run \`/import delete\`.)*`, analytics.INFO_BLUE),
          ephemeral: true,
        });
      }
      return true;
    }

    if (name === "remote") {
      const sub = interaction.options.getSubcommand();
      await interaction.deferReply({ ephemeral: true });

      if (sub === "panel") {
        await interaction.editReply(await buildSpotifyRemotePayload(uid));
      } else if (sub === "play") {
        const q = interaction.options.getString("query");
        if (q) {
          const hits = await spotify.search(q, "track", 1, uid);
          if (!hits.length) {
            await interaction.editReply(statusEmbed("Not Found", `No Spotify track found for **${q}**.`, analytics.WARN_AMBER));
            return true;
          }
          await spotify.play(uid, { uri: hits[0].uri });
          await interaction.editReply(statusEmbed("▶️ Spotify Playing", `**${hits[0].artist} — ${hits[0].name}**`, analytics.SPOTIFY_GREEN));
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
        const hits = await spotify.search(q, "track", 1, uid);
        if (!hits.length) {
          await interaction.editReply(statusEmbed("Not Found", `No Spotify track found for **${q}**.`, analytics.WARN_AMBER));
          return true;
        }
        await spotify.queueTrack(uid, hits[0].uri);
        await interaction.editReply(statusEmbed("➕ Added to Spotify Queue", `**${hits[0].artist} — ${hits[0].name}**`, analytics.SPOTIFY_GREEN));
      }
      return true;
    }

    if (name === "import") {
      const sub = interaction.options.getSubcommand();
      await interaction.deferReply({ ephemeral: sub === "delete" });

      if (sub === "lastfm" || sub === "sync") {
        const u = await fmDb.getFmUser(uid);
        const username = (sub === "lastfm" ? interaction.options.getString("username") : null) || u?.lastfm_username;
        if (!username) {
          await interaction.editReply(statusEmbed("Last.fm Needed", "Connect Last.fm first with `/connect lastfm` or pass `username:`.", analytics.WARN_AMBER));
          return true;
        }
        if (!lastfm.isConfigured()) {
          await interaction.editReply(statusEmbed("Last.fm API Unavailable", "Direct Last.fm API import is not enabled on this bot right now.", analytics.WARN_AMBER));
          return true;
        }
        const maxPages = sub === "lastfm" ? (interaction.options.getInteger("max_pages") || 50) : 15;
        const sinceUnix = sub === "sync" ? Number(u?.last_sync_at || 0) : 0;
        await interaction.editReply(statusEmbed("⏳ Importing Verified Last.fm History…", `User: **${username}**`, analytics.INFO_BLUE));

        const result = await importer.importFromLastfm(uid, gid, username, {
          maxPages,
          sinceUnix,
          onProgress: async (p) => {
            try {
              await interaction.editReply(statusEmbed(
                "⏳ Importing Verified Last.fm History…",
                `User: **${username}**\nPage **${p.page}/${p.totalPages}** · **+${fmtNum(p.inserted)}** imported · **${fmtNum(p.skipped)}** duplicates skipped`,
                analytics.INFO_BLUE
              ));
            } catch (_) {}
          },
        });
        await interaction.editReply(statusEmbed(
          "✅ Last.fm Import Complete",
          `User: **${result.username}**\n• Imported: **+${fmtNum(result.imported)}**\n• Duplicates skipped: **${fmtNum(result.skipped)}**\n• Processed: **${fmtNum(result.total)}**`,
          analytics.SUCCESS_GREEN
        ));
        return true;
      }

      if (sub === "listenbrainz") {
        const u = await fmDb.getFmUser(uid);
        const lbUser = interaction.options.getString("username") || u?.listenbrainz_username;
        if (!lbUser) {
          await interaction.editReply(statusEmbed("Username Needed", "Provide a ListenBrainz username or link one via `/connect listenbrainz`.", analytics.WARN_AMBER));
          return true;
        }
        await interaction.editReply(statusEmbed("⏳ Importing Verified ListenBrainz History…", `User: **${lbUser}**`, analytics.INFO_BLUE));
        const res = await importer.importFromListenBrainz(uid, gid, lbUser);
        await interaction.editReply(statusEmbed(
          "✅ ListenBrainz Import Complete",
          `User: **${res.username}**\n• Imported: **+${fmtNum(res.imported)}**\n• Duplicates skipped: **${fmtNum(res.skipped)}**`,
          analytics.SUCCESS_GREEN
        ));
        return true;
      }

      if (sub === "spotify" || sub === "applemusic" || sub === "fmbot") {
        const att = interaction.options.getAttachment("file", true);
        await interaction.editReply(statusEmbed("⏳ Verifying & Importing File…", `File: \`${att.name}\``, analytics.INFO_BLUE));
        const buf = await downloadAttachment(att);
        const res = await importer.importFromBuffer(uid, gid, buf, att.name, sub);
        const rejNote = res.rejected > 0
          ? `\n• Filtered out (invalid/duplicate/burst/too short): **${fmtNum(res.rejected)}**`
          : "";
        await interaction.editReply(statusEmbed(
          "✅ Verified Import Complete",
          `Source: **${sourceLabel(res.source)}**\n• Imported: **+${fmtNum(res.imported)}**\n• Duplicates skipped: **${fmtNum(res.skipped)}**${rejNote}\n• Total parsed: **${fmtNum(res.total)}**`,
          analytics.SUCCESS_GREEN,
          [],
          "Anti-fake protection active • Max 2 file imports per 24h"
        ));
        return true;
      }

      if (sub === "status") {
        await interaction.editReply(await analytics.buildImportDebugPayload(interaction.user, uid));
        return true;
      }

      if (sub === "delete") {
        const src = interaction.options.getString("source", true);
        if (src === "wipe_all") {
          const n = await fmDb.deleteAllUserScrobbles(uid);
          await interaction.editReply(statusEmbed("🗑️ History Wiped", `Deleted **${fmtNum(n)}** stored plays.`, analytics.INFO_BLUE));
        } else {
          const n = await fmDb.deleteScrobblesBySource(uid, src);
          await interaction.editReply(statusEmbed("🗑️ Source Deleted", `Deleted **${fmtNum(n)}** plays from \`${src}\`.`, analytics.INFO_BLUE));
        }
        return true;
      }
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
    if (action === "refresh_fm") {
      const targetId = parts[2] || interaction.user.id;
      const targetUser = await interaction.client.users.fetch(targetId).catch(() => interaction.user);
      await interaction.update(await analytics.buildFmPayload(targetUser, targetId));
      return true;
    }

    if (action === "refresh_recent") {
      const targetId = parts[2] || interaction.user.id;
      const targetUser = await interaction.client.users.fetch(targetId).catch(() => interaction.user);
      await interaction.update(await analytics.buildRecentPayload(targetUser, targetId));
      return true;
    }

    if (action === "lyrics_for") {
      const raw = Buffer.from(parts[2] || "", "base64url").toString("utf8");
      const [artist, track] = raw.split("|");
      await interaction.deferReply();
      const query = artist && track ? `${artist} | ${track}` : raw;
      await interaction.editReply(await analytics.buildLyricsPayload(interaction.user.id, query));
      return true;
    }

    if (action === "lypage") {
      const cacheId = parts[2];
      const pageIdx = parseInt(parts[3], 10) || 0;
      await interaction.update(analytics.buildLyricsPagePayload(cacheId, pageIdx));
      return true;
    }

    if (action === "artist_for") {
      const artistName = Buffer.from(parts[2] || "", "base64url").toString("utf8");
      await interaction.deferReply();
      await interaction.editReply(await analytics.buildArtistPayload(interaction.user, interaction.user.id, interaction.guildId, artistName));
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
        `Connected as **${session.name}**! Auto-scrobbling and history sync are ready.`,
        analytics.SUCCESS_GREEN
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
          ...statusEmbed("Not Your Remote", "Run `/remote panel` to open your own Spotify Remote.", analytics.WARN_AMBER),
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
      await interaction.editReply(await buildSpotifyRemotePayload(interaction.user.id));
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

/* ───────────── Clean `kuru` Prefix Handler (Private OAuth via DM only!) ───────────── */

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
  const match = content.match(KURU_PREFIX);
  if (!match) return false;

  const after = match[1].trim();
  const replyOpts = { allowedMentions: { repliedUser: false } };

  if (!after) {
    await message.reply({ ...analytics.buildHelpPayload(), ...replyOpts });
    return true;
  }

  const tokens = after.split(/\s+/);
  const cmd = tokens[0].toLowerCase();
  const rest = after.slice(tokens[0].length).trim();
  const uid = message.author.id;
  const gid = message.guildId || null;

  const send = (payload) => {
    const { ephemeral: _drop, ...clean } = payload;
    return message.reply({ ...clean, ...replyOpts });
  };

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

    if (cmd === "profile") {
      const target = await resolveTargetUser(message, tokens[1]);
      await send(await analytics.buildProfilePayload(message.client, gid, target, target.id));
      return true;
    }

    if (cmd === "overview") {
      await send(await analytics.buildOverviewPayload(message.author, uid, rest || "7day"));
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

    if (cmd === "lyrics" || cmd === "ly") {
      const q = !rest ? getGuildMusicQueue(gid) : null;
      await send(await analytics.buildLyricsPayload(uid, rest || null, q));
      return true;
    }

    if (cmd === "topartists" || cmd === "ta") {
      await send(await analytics.buildTopPayload(message.author, uid, "artists", rest || "overall", 10));
      return true;
    }

    if (cmd === "topalbums" || cmd === "talb") {
      await send(await analytics.buildTopPayload(message.author, uid, "albums", rest || "overall", 10));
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

    if (cmd === "crown") {
      await send(await analytics.buildCrownCheckPayload(message.guild, uid, rest || null));
      return true;
    }
    if (cmd === "crowns") {
      const target = await resolveTargetUser(message, tokens[1]);
      await send(await analytics.buildUserCrownsPayload(message.guild, target, target.id));
      return true;
    }
    if (cmd === "crownlb" || cmd === "crownleaderboard") {
      await send(await analytics.buildCrownLeaderboardPayload(message.guild));
      return true;
    }

    if (cmd === "taste") {
      const other = message.mentions.users.first();
      if (!other) { await send(statusEmbed("Usage", "`kuru taste @user [period]`", analytics.WARN_AMBER)); return true; }
      await send(await analytics.buildTastePayload(message.author, other, tokens.slice(2).join(" ") || "overall"));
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
        await send(statusEmbed("Usage", "`kuru love` or `kuru love Artist | Track`", analytics.WARN_AMBER));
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

    if (cmd === "autoscrobble") {
      const u = await fmDb.getFmUser(uid);
      let next = !(u ? !!u.bot_scrobbling : true);
      if (/^(on|true|1|yes|enable)$/i.test(rest)) next = true;
      else if (/^(off|false|0|no|disable)$/i.test(rest)) next = false;
      await fmDb.updateFmUser(uid, { bot_scrobbling: next ? 1 : 0 });
      await send(statusEmbed("🎵 Auto-Scrobbling", `VC tracking (Kurumi & other music bots) is now **${next ? "ON" : "OFF"}**.`, next ? analytics.SUCCESS_GREEN : analytics.INFO_BLUE));
      return true;
    }

    // PRIVATE OAuth links — ALWAYS sent via DM, never publicly in channel!
    if (cmd === "connect" || cmd === "spotify") {
      const payload = await buildSpotifyConnectPayload(uid);
      await sendPrivateDm(message, payload, "Spotify login link", "/connect spotify");
      return true;
    }

    if (cmd === "login") {
      const payload = await buildLastfmLoginPayload(uid, rest || null);
      if (!rest) {
        await sendPrivateDm(message, payload, "Last.fm login link", "/connect lastfm");
      } else {
        await send(payload);
      }
      return true;
    }

    if (cmd === "remote") {
      const u = await fmDb.getFmUser(uid);
      if (!u?.spotify_refresh_token) {
        const payload = await buildSpotifyConnectPayload(uid);
        await sendPrivateDm(message, payload, "Spotify login link", "/connect spotify");
      } else {
        await sendPrivateDm(message, await buildSpotifyRemotePayload(uid), "Spotify Remote", "/remote panel");
      }
      return true;
    }

    if (cmd === "logout") {
      const svc = (rest || "spotify").toLowerCase();
      const patch = {};
      if (svc === "spotify" || svc === "all") {
        patch.spotify_access_token = null;
        patch.spotify_refresh_token = null;
        patch.spotify_expires_at = 0;
        patch.spotify_display_name = null;
        patch.spotify_id = null;
        patch.spotify_poll_enabled = 0;
      }
      if (svc === "lastfm" || svc === "all") { patch.lastfm_username = null; patch.lastfm_session_key = null; }
      if (svc === "listenbrainz" || svc === "all") { patch.listenbrainz_username = null; patch.listenbrainz_token = null; }
      await fmDb.updateFmUser(uid, patch);
      await send(statusEmbed("🔌 Disconnected", `Disconnected **${svc}**.`, analytics.INFO_BLUE));
      return true;
    }

    if (cmd === "help") {
      await send(analytics.buildHelpPayload());
      return true;
    }

    await send(statusEmbed(
      "Unknown Command",
      `Run \`kuru help\` to see the available commands.`,
      analytics.WARN_AMBER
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
