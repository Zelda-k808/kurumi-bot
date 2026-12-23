/* ───────────── FM / Scrobble / Import Slash Command Definitions ───────────── */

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
    .setDescription("Show your currently playing or latest scrobbled track.")
    .addUserOption((o) => o.setName("user").setDescription("Another user to check").setRequired(false)),

  new SlashCommandBuilder()
    .setName("recent")
    .setDescription("Show recent listening history (with optional search filter).")
    .addStringOption((o) => o.setName("filter").setDescription("Filter by artist, track, or album").setRequired(false))
    .addUserOption((o) => o.setName("user").setDescription("Another user").setRequired(false))
    .addIntegerOption((o) => o.setName("limit").setDescription("Number of tracks (1-20)").setMinValue(1).setMaxValue(20).setRequired(false)),

  new SlashCommandBuilder()
    .setName("profile")
    .setDescription("Show music profile, scrobble stats, and all connected accounts.")
    .addUserOption((o) => o.setName("user").setDescription("Another user").setRequired(false)),

  new SlashCommandBuilder()
    .setName("top")
    .setDescription("Top artists, albums, tracks, overview, and play stats.")
    .addSubcommand((s) =>
      s.setName("artists").setDescription("Your most-played artists.")
        .addStringOption((o) => o.setName("period").setDescription("Time period").addChoices(...PERIOD_CHOICES).setRequired(false))
        .addUserOption((o) => o.setName("user").setDescription("Another user").setRequired(false))
        .addIntegerOption((o) => o.setName("limit").setDescription("Count (1-25)").setMinValue(1).setMaxValue(25).setRequired(false))
    )
    .addSubcommand((s) =>
      s.setName("albums").setDescription("Your most-played albums.")
        .addStringOption((o) => o.setName("period").setDescription("Time period").addChoices(...PERIOD_CHOICES).setRequired(false))
        .addStringOption((o) => o.setName("artist").setDescription("Filter to one artist").setRequired(false))
        .addUserOption((o) => o.setName("user").setDescription("Another user").setRequired(false))
    )
    .addSubcommand((s) =>
      s.setName("tracks").setDescription("Your most-played tracks.")
        .addStringOption((o) => o.setName("period").setDescription("Time period").addChoices(...PERIOD_CHOICES).setRequired(false))
        .addStringOption((o) => o.setName("artist").setDescription("Filter to one artist").setRequired(false))
        .addUserOption((o) => o.setName("user").setDescription("Another user").setRequired(false))
    )
    .addSubcommand((s) =>
      s.setName("overview").setDescription("Summary overview of your listening activity.")
        .addStringOption((o) => o.setName("period").setDescription("Time period").addChoices(...PERIOD_CHOICES).setRequired(false))
        .addUserOption((o) => o.setName("user").setDescription("Another user").setRequired(false))
    )
    .addSubcommand((s) =>
      s.setName("plays").setDescription("Total plays & breakdown by source.")
        .addUserOption((o) => o.setName("user").setDescription("Another user").setRequired(false))
    ),

  new SlashCommandBuilder()
    .setName("artist")
    .setDescription("Show artist stats, discovery date, crown, and top tracks.")
    .addStringOption((o) => o.setName("name").setDescription("Artist name (empty = current track)").setRequired(false))
    .addUserOption((o) => o.setName("user").setDescription("Another user").setRequired(false)),

  new SlashCommandBuilder()
    .setName("album")
    .setDescription("Show album stats and most-played tracks.")
    .addStringOption((o) => o.setName("query").setDescription("Album or 'Artist | Album'").setRequired(false))
    .addUserOption((o) => o.setName("user").setDescription("Another user").setRequired(false)),

  new SlashCommandBuilder()
    .setName("track")
    .setDescription("Show track stats and loved status.")
    .addStringOption((o) => o.setName("query").setDescription("Track or 'Artist | Track'").setRequired(false))
    .addUserOption((o) => o.setName("user").setDescription("Another user").setRequired(false)),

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
    .setName("friends")
    .setDescription("Manage your music friends list.")
    .addSubcommand((s) => s.setName("list").setDescription("Show your friends."))
    .addSubcommand((s) =>
      s.setName("add").setDescription("Add a Discord friend or Last.fm username.")
        .addUserOption((o) => o.setName("user").setDescription("Discord user").setRequired(false))
        .addStringOption((o) => o.setName("lastfm").setDescription("Last.fm username").setRequired(false))
    )
    .addSubcommand((s) =>
      s.setName("remove").setDescription("Remove a friend.")
        .addStringOption((o) => o.setName("target").setDescription("Username or Discord user ID").setRequired(true))
    ),

  new SlashCommandBuilder()
    .setName("scrobble")
    .setDescription("Scrobble tracks, love/unlove, configure auto-scrobbling & display mode.")
    .addSubcommand((s) =>
      s.setName("track").setDescription("Manually scrobble a track.")
        .addStringOption((o) => o.setName("artist").setDescription("Artist name").setRequired(true))
        .addStringOption((o) => o.setName("title").setDescription("Track title").setRequired(true))
        .addStringOption((o) => o.setName("album").setDescription("Album name").setRequired(false))
    )
    .addSubcommand((s) =>
      s.setName("love").setDescription("Love the current or specified track.")
        .addStringOption((o) => o.setName("query").setDescription("Optional 'Artist | Track'").setRequired(false))
    )
    .addSubcommand((s) =>
      s.setName("unlove").setDescription("Remove love from the current or specified track.")
        .addStringOption((o) => o.setName("query").setDescription("Optional 'Artist | Track'").setRequired(false))
    )
    .addSubcommand((s) =>
      s.setName("botscrobbling").setDescription("Toggle auto-scrobbling tracks played by Kurumi in VC.")
        .addBooleanOption((o) => o.setName("enabled").setDescription("Enable or disable").setRequired(false))
    )
    .addSubcommand((s) =>
      s.setName("mode").setDescription("Customize how your /fm response looks.")
        .addStringOption((o) =>
          o.setName("style").setDescription("Display style").setRequired(true).addChoices(
            { name: "Embed (full)", value: "embed" },
            { name: "Embed (mini)", value: "embedmini" },
            { name: "Text (compact)", value: "text" },
            { name: "Text (full stats)", value: "textfull" }
          )
        )
    )
    .addSubcommand((s) =>
      s.setName("search").setDescription("Search your stored scrobble library.")
        .addStringOption((o) => o.setName("query").setDescription("Search term").setRequired(true))
    ),

  new SlashCommandBuilder()
    .setName("fmaccount")
    .setDescription("Connect Last.fm, Spotify, Apple Music, ListenBrainz & Discogs accounts.")
    .addSubcommand((s) =>
      s.setName("status").setDescription("View all your connected music accounts.")
    )
    .addSubcommand((s) =>
      s.setName("lastfm").setDescription("Connect your Last.fm account (username for read, or OAuth for scrobbling).")
        .addStringOption((o) => o.setName("username").setDescription("Your Last.fm username (leave empty for OAuth scrobble login)").setRequired(false))
    )
    .addSubcommand((s) =>
      s.setName("spotify").setDescription("Connect your Spotify account for Remote & live sync.")
    )
    .addSubcommand((s) =>
      s.setName("applemusic").setDescription("Instructions & link note for Apple Music history import.")
        .addStringOption((o) => o.setName("label").setDescription("Optional label (e.g. 'My iPhone Apple Music')").setRequired(false))
    )
    .addSubcommand((s) =>
      s.setName("listenbrainz").setDescription("Connect ListenBrainz (scrobble & import).")
        .addStringOption((o) => o.setName("username").setDescription("ListenBrainz username").setRequired(true))
        .addStringOption((o) => o.setName("token").setDescription("Optional user token for scrobble forwarding").setRequired(false))
    )
    .addSubcommand((s) =>
      s.setName("discogs").setDescription("Connect your Discogs vinyl/CD collection.")
        .addStringOption((o) => o.setName("username").setDescription("Discogs username").setRequired(true))
    )
    .addSubcommand((s) =>
      s.setName("logout").setDescription("Disconnect a linked music account.")
        .addStringOption((o) =>
          o.setName("service").setDescription("Which service to disconnect").setRequired(true).addChoices(
            { name: "Last.fm", value: "lastfm" },
            { name: "Spotify", value: "spotify" },
            { name: "Apple Music", value: "applemusic" },
            { name: "ListenBrainz", value: "listenbrainz" },
            { name: "Discogs", value: "discogs" },
            { name: "All Accounts", value: "all" }
          )
        )
    ),

  new SlashCommandBuilder()
    .setName("import")
    .setDescription("Import your previous scrobble history from Last.fm, .fmbot, Spotify, or Apple Music.")
    .addSubcommand((s) =>
      s.setName("lastfm").setDescription("Import your entire Last.fm scrobble history directly via API.")
        .addStringOption((o) => o.setName("username").setDescription("Last.fm username (empty = linked account)").setRequired(false))
        .addIntegerOption((o) => o.setName("max_pages").setDescription("Max pages of 200 plays (default 50 = 10k plays)").setMinValue(1).setMaxValue(250).setRequired(false))
    )
    .addSubcommand((s) =>
      s.setName("sync").setDescription("Quickly sync new scrobbles from your linked Last.fm account.")
    )
    .addSubcommand((s) =>
      s.setName("listenbrainz").setDescription("Import listening history from ListenBrainz.")
        .addStringOption((o) => o.setName("username").setDescription("ListenBrainz username (empty = linked)").setRequired(false))
    )
    .addSubcommand((s) =>
      s.setName("fmbot").setDescription("Upload a .fmbot JSON or CSV export file.")
        .addAttachmentOption((o) => o.setName("file").setDescription(".fmbot export (.json, .csv, or .zip)").setRequired(true))
    )
    .addSubcommand((s) =>
      s.setName("spotify").setDescription("Upload Spotify Extended Streaming History (.json or .zip).")
        .addAttachmentOption((o) => o.setName("file").setDescription("Streaming_History_Audio_*.json or .zip").setRequired(true))
    )
    .addSubcommand((s) =>
      s.setName("applemusic").setDescription("Upload Apple Music Play Activity (.csv, .json, or .zip).")
        .addAttachmentOption((o) => o.setName("file").setDescription("Apple Music export file").setRequired(true))
    )
    .addSubcommand((s) =>
      s.setName("file").setDescription("Auto-detect and import any scrobble history file (.json/.csv/.zip).")
        .addAttachmentOption((o) => o.setName("file").setDescription("History file").setRequired(true))
    )
    .addSubcommand((s) =>
      s.setName("debug").setDescription("Inspect stored scrobble counts by source and import logs.")
    )
    .addSubcommand((s) =>
      s.setName("modify").setDescription("Delete imported plays by source/artist, or rename an artist.")
        .addStringOption((o) =>
          o.setName("action").setDescription("What to modify").setRequired(true).addChoices(
            { name: "Delete by source", value: "delete_source" },
            { name: "Delete by artist", value: "delete_artist" },
            { name: "Rename artist", value: "rename_artist" },
            { name: "Delete ALL my stored scrobbles", value: "wipe_all" }
          )
        )
        .addStringOption((o) => o.setName("value").setDescription("Source key (lastfm/fmbot/spotify/applemusic/bot/manual) or artist name").setRequired(false))
        .addStringOption((o) => o.setName("new_value").setDescription("New artist name (for rename_artist)").setRequired(false))
    ),

  new SlashCommandBuilder()
    .setName("spotify")
    .setDescription("Spotify Remote playback controls & link lookups.")
    .addSubcommand((s) => s.setName("remote").setDescription("Open interactive Spotify Remote control panel."))
    .addSubcommand((s) =>
      s.setName("play").setDescription("Play or resume on your Spotify account (Premium).")
        .addStringOption((o) => o.setName("query").setDescription("Song name or Spotify URI (empty = resume)").setRequired(false))
    )
    .addSubcommand((s) => s.setName("pause").setDescription("Pause your Spotify playback."))
    .addSubcommand((s) => s.setName("skip").setDescription("Skip to next track on Spotify."))
    .addSubcommand((s) => s.setName("previous").setDescription("Previous track on Spotify."))
    .addSubcommand((s) =>
      s.setName("queue").setDescription("Add a song to your Spotify queue.")
        .addStringOption((o) => o.setName("query").setDescription("Song name or Spotify URI").setRequired(true))
    )
    .addSubcommand((s) => s.setName("devices").setDescription("Show your active Spotify devices."))
    .addSubcommand((s) =>
      s.setName("poll").setDescription("Toggle automatic Spotify recently-played scrobbling.")
        .addBooleanOption((o) => o.setName("enabled").setDescription("Enable or disable").setRequired(false))
    )
    .addSubcommand((s) =>
      s.setName("track").setDescription("Get a Spotify track link.")
        .addStringOption((o) => o.setName("query").setDescription("Track name (empty = current)").setRequired(false))
    )
    .addSubcommand((s) =>
      s.setName("album").setDescription("Get a Spotify album link.")
        .addStringOption((o) => o.setName("query").setDescription("Album name").setRequired(true))
    )
    .addSubcommand((s) =>
      s.setName("artist").setDescription("Get a Spotify artist link.")
        .addStringOption((o) => o.setName("query").setDescription("Artist name").setRequired(true))
    ),

  new SlashCommandBuilder()
    .setName("fmstats")
    .setDescription("Discovery, receipts, iceberg, streaks, gaps, genres, featured & games.")
    .addSubcommand((s) =>
      s.setName("receipt").setDescription("Generate a music listening receipt.")
        .addStringOption((o) => o.setName("period").setDescription("Time period").addChoices(...PERIOD_CHOICES).setRequired(false))
    )
    .addSubcommand((s) => s.setName("iceberg").setDescription("Show your artist popularity iceberg."))
    .addSubcommand((s) =>
      s.setName("discoveries").setDescription("Show newly discovered artists.")
        .addStringOption((o) => o.setName("period").setDescription("Time period").addChoices(...PERIOD_CHOICES).setRequired(false))
    )
    .addSubcommand((s) =>
      s.setName("discoverydate").setDescription("Find when you first heard an artist.")
        .addStringOption((o) => o.setName("artist").setDescription("Artist name (empty = current)").setRequired(false))
    )
    .addSubcommand((s) => s.setName("streaks").setDescription("Show your current and longest listening streaks."))
    .addSubcommand((s) =>
      s.setName("gaps").setDescription("Find longest gaps between listens.")
        .addStringOption((o) => o.setName("artist").setDescription("Optional artist name").setRequired(false))
    )
    .addSubcommand((s) =>
      s.setName("genre").setDescription("View top genres across your listening history.")
        .addStringOption((o) => o.setName("name").setDescription("Specific genre to check").setRequired(false))
    )
    .addSubcommand((s) => s.setName("featured").setDescription("Show a featured listener pick from the server."))
    .addSubcommand((s) => s.setName("featuredlog").setDescription("Previous featured listeners."))
    .addSubcommand((s) =>
      s.setName("jumble").setDescription("Play a scrambled artist/track/album guessing game!")
        .addStringOption((o) => o.setName("kind").setDescription("What to scramble").addChoices(
          { name: "Artist", value: "artist" },
          { name: "Track", value: "track" },
          { name: "Album", value: "album" }
        ).setRequired(false))
    )
    .addSubcommand((s) =>
      s.setName("discogs").setDescription("View a user's Discogs vinyl/CD collection.")
        .addStringOption((o) => o.setName("username").setDescription("Discogs username (empty = linked)").setRequired(false))
    ),

  new SlashCommandBuilder()
    .setName("fmhelp")
    .setDescription("Interactive help guide for all .fmbot / scrobbling / import commands."),
];

const fmCommandData = fmCommands.map((c) => c.toJSON());

module.exports = { fmCommands, fmCommandData };
