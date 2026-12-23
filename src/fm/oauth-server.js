/* ───────────── OAuth Callback Routes (mounted inside startKeepAliveHttp) ───────────── */

const fmDb = require("./db");
const lastfm = require("./lastfm-client");
const spotify = require("./spotify-client");

function htmlPage(title, heading, message, ok = true) {
  const accent = ok ? "#1db954" : "#e5534b";
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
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
    <h1>${heading}</h1>
    <p>${message}</p>
    <div class="tag">You can close this tab and return to Discord.</div>
  </div>
</body>
</html>`;
}

function sendHtml(res, status, html) {
  res.writeHead(status, { "Content-Type": "text/html; charset=utf-8" });
  res.end(html);
}

/**
 * Handle /oauth/lastfm/callback and /oauth/spotify/callback.
 * Returns true if the request path matched an OAuth route, false otherwise.
 */
async function handleOAuthRequest(req, res, pathname) {
  if (req.method !== "GET") return false;
  const parsedUrl = new URL(req.url || "/", "http://127.0.0.1");

  if (pathname === "/oauth/status") {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({
      ok: true,
      lastfmReadConfigured: lastfm.isConfigured(),
      lastfmWriteConfigured: lastfm.isWriteConfigured(),
      spotifyConfigured: spotify.isConfigured(),
      spotifyRedirectUri: spotify.getRedirectUri(),
      listeningPort: process.env.ACTIVE_HTTP_PORT || process.env.PORT || process.env.OAUTH_PORT || "3000",
    }, null, 2));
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
      const stateRow = await fmDb.consumeOAuthState(state, "lastfm");
      if (!stateRow) {
        sendHtml(res, 400, htmlPage("Session Expired", "Link Expired", "This login link expired or was already used. Run <b>kuru login</b> again in Discord.", false));
        return true;
      }
      const session = await lastfm.getSession(token);
      await fmDb.updateFmUser(stateRow.user_id, {
        lastfm_username: session.name,
        lastfm_session_key: session.key,
      });
      sendHtml(
        res,
        200,
        htmlPage(
          "Last.fm Connected",
          `Connected as ${session.name}`,
          "Your Last.fm account is now linked to Kurumi Bot! Auto-scrobbling, loving tracks, and history import are ready."
        )
      );
    } catch (err) {
      console.error("[fm oauth lastfm]", err);
      sendHtml(res, 500, htmlPage("Connection Failed", "Last.fm Error", String(err.message || err), false));
    }
    return true;
  }

  if (pathname === "/oauth/spotify/callback") {
    const code = parsedUrl.searchParams.get("code");
    const state = parsedUrl.searchParams.get("state");
    const error = parsedUrl.searchParams.get("error");
    if (error) {
      sendHtml(res, 400, htmlPage("Spotify Cancelled", "Connection Cancelled", `Spotify returned: ${error}`, false));
      return true;
    }
    if (!code || !state) {
      sendHtml(res, 400, htmlPage("Spotify Error", "Missing Parameters", "Spotify did not return an authorization code.", false));
      return true;
    }
    try {
      const stateRow = await fmDb.consumeOAuthState(state, "spotify");
      if (!stateRow) {
        sendHtml(res, 400, htmlPage("Session Expired", "Link Expired", "This Spotify login link expired or was already used. Run <b>kuru remote</b> again in Discord.", false));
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
      });
      sendHtml(
        res,
        200,
        htmlPage(
          "Spotify Connected",
          `Connected as ${me.displayName}`,
          `Your Spotify account (${me.product}) is now linked to Kurumi Bot! Use <b>kuru remote</b> or <b>/spotify</b> in Discord.`
        )
      );
    } catch (err) {
      console.error("[fm oauth spotify]", err);
      sendHtml(res, 500, htmlPage("Connection Failed", "Spotify Error", String(err.message || err), false));
    }
    return true;
  }

  return false;
}

module.exports = { handleOAuthRequest };
