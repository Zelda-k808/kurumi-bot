/* ───────────── Private OAuth Callback Routes (mounted inside startKeepAliveHttp) ───────────── */

const fmDb = require("./db");
const lastfm = require("./lastfm-client");
const spotify = require("./spotify-client");
const scrobbler = require("./scrobbler");

let discordClient = null;
function setDiscordClient(client) {
  discordClient = client;
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function htmlPage(title, heading, message, ok = true) {
  const accent = ok ? "#1db954" : "#e5534b";
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  body { margin:0; font-family: system-ui, -apple-system, sans-serif; background:#0e0e14; color:#f1f1f5; display:flex; align-items:center; justify-content:center; min-height:100vh; }
  .card { background:#181822; border:1px solid #2a2a38; border-top:4px solid ${accent}; border-radius:14px; padding:32px 36px; max-width:440px; text-align:center; box-shadow:0 20px 50px rgba(0,0,0,.45); }
  h1 { margin:0 0 12px; font-size:22px; }
  p { margin:0; color:#b8b8cc; line-height:1.5; }
  .tag { display:inline-block; margin-top:20px; padding:6px 14px; border-radius:999px; background:#232333; font-size:13px; color:#d8d8ec; }
</style>
</head>
<body>
  <div class="card">
    <h1>${escapeHtml(heading)}</h1>
    <p>${escapeHtml(message)}</p>
    <div class="tag">You can close this tab and return to Discord.</div>
  </div>
</body>
</html>`;
}

function sendHtml(res, status, html) {
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(html);
}

async function notifyUserDm(userId, content) {
  if (!discordClient || !userId) return;
  try {
    const user = await discordClient.users.fetch(userId);
    await user.send(content);
  } catch (_) {
    // User has DMs disabled — silent skip
  }
}

/**
 * Handle /oauth/lastfm/callback and /oauth/spotify/callback.
 * Returns true if the request path matched an OAuth route, false otherwise.
 */
async function ensureFmDbReady() {
  if (fmDb.isInitialized()) return;
  const mainDb = require("../database");
  await mainDb.init();
  await fmDb.init(mainDb.client);
}

async function handleOAuthRequest(req, res, pathname) {
  if (req.method !== "GET") return false;
  const parsedUrl = new URL(req.url || "/", "http://127.0.0.1");
  console.log(`[fm oauth] ${req.method} ${pathname}`);

  if (pathname === "/oauth/status") {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({
      ok: true,
      spotifyReady: spotify.isConfigured(),
      lastfmReady: lastfm.isWriteConfigured(),
    }));
    return true;
  }

  if (pathname === "/oauth/lastfm/callback") {
    const token = parsedUrl.searchParams.get("token");
    const state = parsedUrl.searchParams.get("state");
    if (!token || !state) {
      sendHtml(res, 400, htmlPage("Last.fm Error", "Missing Parameters", "Last.fm did not return a token or state.", false));
      return true;
    }
    try {
      await ensureFmDbReady();
      const stateRow = await fmDb.consumeOAuthState(state, "lastfm");
      if (!stateRow) {
        sendHtml(res, 400, htmlPage("Session Expired", "Link Expired", "This login link expired or was already used. Run /connect lastfm again in Discord.", false));
        return true;
      }
      const session = await lastfm.getSession(token);
      await fmDb.updateFmUser(stateRow.user_id, {
        lastfm_username: session.name,
        lastfm_session_key: session.key,
      });
      notifyUserDm(
        stateRow.user_id,
        `✅ Your **Last.fm** account (**${session.name}**) is now connected! Auto-scrobbling and history sync are ready.`
      ).catch(() => {});
      sendHtml(
        res,
        200,
        htmlPage(
          "Last.fm Connected",
          `Connected as ${session.name}`,
          "Your Last.fm account is now linked to Kurumi Bot! Auto-scrobbling and history sync are ready."
        )
      );
    } catch (err) {
      console.error("[fm oauth lastfm]", err);
      sendHtml(res, 500, htmlPage("Connection Failed", "Last.fm Error", "Could not complete Last.fm login. Please try again from Discord.", false));
    }
    return true;
  }

  let spotifyCallbackPath = "/oauth/spotify/callback";
  try {
    spotifyCallbackPath = new URL(spotify.getRedirectUri()).pathname || "/oauth/spotify/callback";
  } catch (_) {}

  if (pathname === "/oauth/spotify/callback" || pathname === spotifyCallbackPath) {
    const code = parsedUrl.searchParams.get("code");
    const state = parsedUrl.searchParams.get("state");
    const error = parsedUrl.searchParams.get("error");
    if (error) {
      sendHtml(res, 400, htmlPage("Spotify Cancelled", "Connection Cancelled", "Spotify authorization was cancelled.", false));
      return true;
    }
    if (!code || !state) {
      sendHtml(res, 400, htmlPage("Spotify Error", "Missing Parameters", "Spotify did not return an authorization code.", false));
      return true;
    }
    try {
      await ensureFmDbReady();
      const stateRow = await fmDb.consumeOAuthState(state, "spotify");
      if (!stateRow) {
        sendHtml(res, 400, htmlPage("Session Expired", "Link Expired", "This login link expired or was already used. Run /connect spotify again in Discord.", false));
        return true;
      }
      const tokens = await spotify.exchangeCode(code);
      const me = await spotify.getMe(tokens.accessToken);
      await fmDb.updateFmUser(stateRow.user_id, {
        spotify_access_token: tokens.accessToken,
        spotify_refresh_token: tokens.refreshToken,
        spotify_expires_at: tokens.expiresAt,
        spotify_display_name: me.displayName,
        spotify_id: me.id,
        spotify_poll_enabled: 1, // Auto-enable live scrobbling immediately!
      });

      // Immediately import recent Spotify plays in the background & notify user via DM
      scrobbler.seedSpotifyRecent(stateRow.user_id)
        .then((seeded) => {
          const extra = seeded.imported > 0
            ? ` Imported your **${seeded.imported}** most recent plays right away!`
            : "";
          return notifyUserDm(
            stateRow.user_id,
            `🟢 Your **Spotify** account (**${me.displayName}**) is now connected!\n` +
            `Live auto-scrobbling is **ON** — every song you play will be recorded automatically.${extra}\n` +
            `Use \`/fm\` to view your live track and play counts.`
          );
        })
        .catch((err) => {
          console.warn("[fm oauth spotify seed]", err.message || err);
          notifyUserDm(
            stateRow.user_id,
            `🟢 Your **Spotify** account (**${me.displayName}**) is now connected! Live auto-scrobbling is **ON**.`
          ).catch(() => {});
        });

      sendHtml(
        res,
        200,
        htmlPage(
          "Spotify Connected",
          `Connected as ${me.displayName}`,
          "Your Spotify account is now linked to Kurumi Bot! Live auto-scrobbling is ON and your recent plays are being recorded."
        )
      );
    } catch (err) {
      console.error("[fm oauth spotify]", err);
      const msg = String(err?.message || err);
      const friendly = /premium/i.test(msg)
        ? "Spotify API rejected this app: the Spotify Developer app owner needs an active Spotify Premium subscription."
        : "Could not complete Spotify login. Please try again from Discord.";
      sendHtml(res, 500, htmlPage("Connection Failed", "Spotify Error", friendly, false));
    }
    return true;
  }

  return false;
}

module.exports = { handleOAuthRequest, setDiscordClient };
