/* ───────────── Clean Focused FM / Scrobble Slash Commands ───────────── */

const { SlashCommandBuilder } = require("discord.js");

const PERIOD_CHOICES = [
  { name: "Last 7 Days", value: "7day" },
  { name: "Last 30 Days", value: "1month" },
  { name: "Last 3 Months", value: "3month" },
  { name: "Last 6 Months", value: "6month" },
  { name: "Last 12 Months", value: "12month" },
  { name: "All Time", value: "overall" },
];

const fmCommands = [
  new SlashCommandBuilder()
    .setName("fm")
    .setDescription("Show live currently playing song, play counts & quick buttons.")
    .addUserOption((o) => o.setName("user").setDescription("Check another user").setRequired(false)),

  new SlashCommandBuilder()
    .setName("recent")
    .setDescription("Show recent recorded listening history.")
    .addUserOption((o) => o.setName("user").setDescription("Another user").setRequired(false))
    .addIntegerOption((o) => o.setName("limit").setDescription("Number of tracks (1-20)").setMinValue(1).setMaxValue(20).setRequired(false))
    .addStringOption((o) => o.setName("filter").setDescription("Filter by artist, track, or album").setRequired(false)),

  new SlashCommandBuilder()
    .setName("profile")
    .setDescription("Show music profile, total plays, source breakdown & connected accounts.")
    .addUserOption((o) => o.setName("user").setDescription("Another user").setRequired(false)),

  new SlashCommandBuilder()
    .setName("top")
    .setDescription("View top artists, albums, tracks, or period overview.")
    .addSubcommand((s) =>
      s.setName("artists").setDescription("Most-played artists.")
        .addStringOption((o) => o.setName("period").setDescription("Time period").addChoices(...PERIOD_CHOICES).setRequired(false))
        .addUserOption((o) => o.setName("user").setDescription("Another user").setRequired(false))
        .addIntegerOption((o) => o.setName("limit").setDescription("Count (1-25)").setMinValue(1).setMaxValue(25).setRequired(false))
    )
    .addSubcommand((s) =>
      s.setName("albums").setDescription("Most-played albums.")
        .addStringOption((o) => o.setName("period").setDescription("Time period").addChoices(...PERIOD_CHOICES).setRequired(false))
        .addStringOption((o) => o.setName("artist").setDescription("Filter to one artist").setRequired(false))
        .addUserOption((o) => o.setName("user").setDescription("Another user").setRequired(false))
    )
    .addSubcommand((s) =>
      s.setName("tracks").setDescription("Most-played tracks.")
        .addStringOption((o) => o.setName("period").setDescription("Time period").addChoices(...PERIOD_CHOICES).setRequired(false))
        .addStringOption((o) => o.setName("artist").setDescription("Filter to one artist").setRequired(false))
        .addUserOption((o) => o.setName("user").setDescription("Another user").setRequired(false))
    )
    .addSubcommand((s) =>
      s.setName("overview").setDescription("Summary overview of listening activity.")
        .addStringOption((o) => o.setName("period").setDescription("Time period").addChoices(...PERIOD_CHOICES).setRequired(false))
        .addUserOption((o) => o.setName("user").setDescription("Another user").setRequired(false))
    ),

  new SlashCommandBuilder()
    .setName("artist")
    .setDescription("Show full singer details, bio, genres, top tracks & your play count.")
    .addStringOption((o) => o.setName("name").setDescription("Artist name (empty = current song)").setRequired(false))
    .addUserOption((o) => o.setName("user").setDescription("Another user").setRequired(false)),

  new SlashCommandBuilder()
    .setName("album")
    .setDescription("Show album details, release date, tracklist & your play count.")
    .addStringOption((o) => o.setName("query").setDescription("Album or 'Artist | Album' (empty = current)").setRequired(false))
    .addUserOption((o) => o.setName("user").setDescription("Another user").setRequired(false)),

  new SlashCommandBuilder()
    .setName("track")
    .setDescription("Show full song details, album, duration, release date & your play count.")
    .addStringOption((o) => o.setName("query").setDescription("Track or 'Artist | Track' (empty = current)").setRequired(false))
    .addUserOption((o) => o.setName("user").setDescription("Another user").setRequired(false)),

  new SlashCommandBuilder()
    .setName("lyrics")
    .setDescription("Show song lyrics for the live VC/Spotify track or any search.")
    .addStringOption((o) => o.setName("query").setDescription("Song name (empty = live playing song)").setRequired(false))
    .addUserOption((o) => o.setName("user").setDescription("Use another user's live song").setRequired(false)),

  new SlashCommandBuilder()
    .setName("whoknows")
    .setDescription("See who listens to an artist, album, or track.")
    .addSubcommand((s) =>
      s.setName("artist").setDescription("Server leaderboard for an artist.")
        .addStringOption((o) => o.setName("name").setDescription("Artist name (empty = current)").setRequired(false))
    )
    .addSubcommand((s) =>
      s.setName("album").setDescription("Server leaderboard for an album.")
        .addStringOption((o) => o.setName("query").setDescription("Album or 'Artist | Album'").setRequired(false))
    )
    .addSubcommand((s) =>
      s.setName("track").setDescription("Server leaderboard for a track.")
        .addStringOption((o) => o.setName("query").setDescription("Track or 'Artist | Track'").setRequired(false))
    )
    .addSubcommand((s) =>
      s.setName("global").setDescription("Global leaderboard across all servers.")
        .addStringOption((o) => o.setName("name").setDescription("Artist name (empty = current)").setRequired(false))
    ),

  new SlashCommandBuilder()
    .setName("crown")
    .setDescription("Check, list, or rank server artist crowns.")
    .addSubcommand((s) =>
      s.setName("check").setDescription("Check or contest an artist crown.")
        .addStringOption((o) => o.setName("artist").setDescription("Artist name (empty = current)").setRequired(false))
    )
    .addSubcommand((s) =>
      s.setName("list").setDescription("View claimed crowns.")
        .addUserOption((o) => o.setName("user").setDescription("Another user").setRequired(false))
    )
    .addSubcommand((s) =>
      s.setName("leaderboard").setDescription("Server crown leaderboard.")
    ),

  new SlashCommandBuilder()
    .setName("taste")
    .setDescription("Compare your music taste with another member.")
    .addUserOption((o) => o.setName("user").setDescription("Member to compare with").setRequired(true))
    .addStringOption((o) => o.setName("period").setDescription("Time period").addChoices(...PERIOD_CHOICES).setRequired(false)),

  new SlashCommandBuilder()
    .setName("connect")
    .setDescription("Privately connect or manage your Spotify, Last.fm & ListenBrainz accounts.")
    .addSubcommand((s) =>
      s.setName("spotify").setDescription("Get a private link to connect your Spotify account (live scrobbling ON).")
    )
    .addSubcommand((s) =>
      s.setName("lastfm").setDescription("Connect your Last.fm account privately.")
        .addStringOption((o) => o.setName("username").setDescription("Last.fm username (empty = private OAuth link)").setRequired(false))
    )
    .addSubcommand((s) =>
      s.setName("listenbrainz").setDescription("Connect ListenBrainz for verified history sync.")
        .addStringOption((o) => o.setName("username").setDescription("ListenBrainz username").setRequired(true))
        .addStringOption((o) => o.setName("token").setDescription("Optional user token for scrobble forwarding").setRequired(false))
    )
    .addSubcommand((s) =>
      s.setName("autoscrobble").setDescription("Toggle auto-recording songs played in VC (Kurumi & other music bots).")
        .addBooleanOption((o) => o.setName("enabled").setDescription("Enable or disable").setRequired(false))
    )
    .addSubcommand((s) =>
      s.setName("status").setDescription("View your connected accounts privately.")
    )
    .addSubcommand((s) =>
      s.setName("logout").setDescription("Disconnect a linked music account.")
        .addStringOption((o) =>
          o.setName("service").setDescription("Which service to disconnect").setRequired(true).addChoices(
            { name: "Spotify", value: "spotify" },
            { name: "Last.fm", value: "lastfm" },
            { name: "ListenBrainz", value: "listenbrainz" },
            { name: "All Accounts", value: "all" }
          )
        )
    ),

  new SlashCommandBuilder()
    .setName("remote")
    .setDescription("Control playback on your connected Spotify account (Premium).")
    .addSubcommand((s) => s.setName("panel").setDescription("Open interactive Spotify Remote control panel."))
    .addSubcommand((s) =>
      s.setName("play").setDescription("Play or resume on Spotify.")
        .addStringOption((o) => o.setName("query").setDescription("Song name or empty to resume").setRequired(false))
    )
    .addSubcommand((s) => s.setName("pause").setDescription("Pause Spotify playback."))
    .addSubcommand((s) => s.setName("skip").setDescription("Skip to next track on Spotify."))
    .addSubcommand((s) => s.setName("previous").setDescription("Previous track on Spotify."))
    .addSubcommand((s) =>
      s.setName("queue").setDescription("Add a song to your Spotify queue.")
        .addStringOption((o) => o.setName("query").setDescription("Song name").setRequired(true))
    ),

  new SlashCommandBuilder()
    .setName("import")
    .setDescription("Import verified history from Last.fm, ListenBrainz, Spotify, Apple Music, or .fmbot.")
    .addSubcommand((s) =>
      s.setName("lastfm").setDescription("Import verified history directly from Last.fm API.")
        .addStringOption((o) => o.setName("username").setDescription("Last.fm username (empty = linked)").setRequired(false))
        .addIntegerOption((o) => o.setName("max_pages").setDescription("Max pages of 200 plays (default 50)").setMinValue(1).setMaxValue(250).setRequired(false))
    )
    .addSubcommand((s) =>
      s.setName("sync").setDescription("Quickly sync new plays from your linked Last.fm account.")
    )
    .addSubcommand((s) =>
      s.setName("listenbrainz").setDescription("Import verified history from ListenBrainz API.")
        .addStringOption((o) => o.setName("username").setDescription("ListenBrainz username (empty = linked)").setRequired(false))
    )
    .addSubcommand((s) =>
      s.setName("spotify").setDescription("Upload official Spotify Streaming History (.json or .zip, validated).")
        .addAttachmentOption((o) => o.setName("file").setDescription("Official Streaming_History_Audio_*.json or .zip").setRequired(true))
    )
    .addSubcommand((s) =>
      s.setName("applemusic").setDescription("Upload official Apple Music Play Activity (.csv, .json, or .zip).")
        .addAttachmentOption((o) => o.setName("file").setDescription("Official Apple Music export file").setRequired(true))
    )
    .addSubcommand((s) =>
      s.setName("fmbot").setDescription("Upload official .fmbot export (.json or .csv).")
        .addAttachmentOption((o) => o.setName("file").setDescription("Official .fmbot export file").setRequired(true))
    )
    .addSubcommand((s) =>
      s.setName("status").setDescription("View stored play counts by source and import logs.")
    )
    .addSubcommand((s) =>
      s.setName("delete").setDescription("Delete imported history by source or wipe all stored plays.")
        .addStringOption((o) =>
          o.setName("source").setDescription("Which source to delete").setRequired(true).addChoices(
            { name: "Spotify Import (file)", value: "spotify" },
            { name: "Apple Music Import (file)", value: "applemusic" },
            { name: ".fmbot Import (file)", value: "fmbot" },
            { name: "Last.fm Import", value: "lastfm" },
            { name: "ListenBrainz Import", value: "listenbrainz" },
            { name: "Other Music Bots", value: "other_bot" },
            { name: "ALL my stored history", value: "wipe_all" }
          )
        )
    ),
];

const fmCommandData = fmCommands.map((c) => c.toJSON());

module.exports = { fmCommands, fmCommandData };
