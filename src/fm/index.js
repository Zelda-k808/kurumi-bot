/* ───────────── FM / Scrobbling / Metadata Module Facade ───────────── */

const fmDb = require("./db");
const { fmCommandData } = require("./commands");
const { handleFmInteraction, handleFmButton, handleFmMessage } = require("./handler");
const { handleOAuthRequest, setDiscordClient } = require("./oauth-server");
const scrobbler = require("./scrobbler");
const { handleOtherBotMessage } = require("./other-bot-tracker");
const lastfm = require("./lastfm-client");
const spotify = require("./spotify-client");

async function init(client, mainDb) {
  await fmDb.init(mainDb.client);
  await fmDb.cleanupExpiredOAuthStates().catch(() => {});
  setDiscordClient(client);
  scrobbler.startSpotifyPolling();
  console.log(
    `[fm] initialized · Spotify: ${spotify.isConfigured() ? "live poll (25s)" : "off"} · Last.fm: ${lastfm.isWriteConfigured() ? "read+write" : lastfm.isConfigured() ? "read-only" : "off"} · Metadata: Spotify+MusicBrainz+Wiki+iTunes · Lyrics: LRCLIB`
  );
}

module.exports = {
  init,
  fmCommandData,
  handleFmInteraction,
  handleFmButton,
  handleFmMessage,
  handleOAuthRequest,
  onBotTrackPlay: scrobbler.onBotTrackPlay,
  onOtherBotMessage: (client, message) => handleOtherBotMessage(client, message, scrobbler.onOtherBotPlay),
  handlePresenceUpdate: scrobbler.handlePresenceUpdate,
  getLiveTrackFromCache: scrobbler.getLiveTrackFromCache,
};
