/* ───────────── FM / Scrobbling / Import Module Facade ───────────── */

const fmDb = require("./db");
const { fmCommandData } = require("./commands");
const { handleFmInteraction, handleFmButton, handleFmMessage } = require("./handler");
const { handleOAuthRequest } = require("./oauth-server");
const scrobbler = require("./scrobbler");
const lastfm = require("./lastfm-client");
const spotify = require("./spotify-client");

async function init(client, mainDb) {
  await fmDb.init(mainDb.client);
  scrobbler.startSpotifyPolling();
  console.log(
    `[fm] initialized · Last.fm API: ${lastfm.isWriteConfigured() ? "read+write" : lastfm.isConfigured() ? "read-only" : "off (local DB & imports still work!)"} · Spotify: ${spotify.isConfigured() ? "ready" : "off"}`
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
};
