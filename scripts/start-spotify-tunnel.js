/**
 * start-spotify-tunnel.js
 * Starts a Cloudflare Quick Tunnel for http://127.0.0.1:3000, grabs the new
 * https://*.trycloudflare.com URL, updates SPOTIFY_REDIRECT_URI in .env,
 * copies the full callback URL to the Windows clipboard, then launches
 * Lavalink + the bot (`scripts/start-lavalink.js --bot`).
 *
 * Guarantees the bot is launched AT MOST ONCE (never spawns a duplicate).
 */
const { spawn, execSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const ENV_PATH = path.join(ROOT, ".env");
const OAUTH_PORT = process.env.OAUTH_PORT || "3000";
const LOCAL_URL = `http://127.0.0.1:${OAUTH_PORT}`;
const CALLBACK_PATH = "/oauth/spotify/callback";
const URL_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;

function findCloudflared() {
  try {
    execSync("cloudflared --version", { stdio: "ignore" });
    return "cloudflared";
  } catch (_) {}

  const candidates = [
    path.join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "cloudflared", "cloudflared.exe"),
    path.join(process.env.ProgramFiles || "C:\\Program Files", "cloudflared", "cloudflared.exe"),
    path.join(process.env.LOCALAPPDATA || "", "Microsoft", "WinGet", "Links", "cloudflared.exe"),
  ];
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

function updateEnvRedirectUri(redirectUri) {
  let content = fs.existsSync(ENV_PATH) ? fs.readFileSync(ENV_PATH, "utf8") : "";
  if (/^SPOTIFY_REDIRECT_URI=.*$/m.test(content)) {
    content = content.replace(/^SPOTIFY_REDIRECT_URI=.*$/m, `SPOTIFY_REDIRECT_URI=${redirectUri}`);
  } else {
    content = content.trimEnd() + `\nSPOTIFY_REDIRECT_URI=${redirectUri}\n`;
  }
  fs.writeFileSync(ENV_PATH, content, "utf8");
}

function copyToClipboard(text) {
  if (process.platform !== "win32") return false;
  try {
    execSync("clip", { input: text, stdio: ["pipe", "ignore", "ignore"] });
    return true;
  } catch (_) {
    return false;
  }
}

function launchBot(extraEnv = {}) {
  return spawn(process.execPath, [path.join(__dirname, "start-lavalink.js"), "--bot"], {
    cwd: ROOT,
    stdio: "inherit",
    env: { ...process.env, ...extraEnv },
  });
}

async function main() {
  const cfBin = findCloudflared();
  let botLaunched = false;
  let botProc = null;
  let cfProc = null;
  let timeoutTimer = null;

  const cleanup = () => {
    if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = null; }
    try { if (botProc) botProc.kill("SIGTERM"); } catch (_) {}
    try { if (cfProc) cfProc.kill("SIGTERM"); } catch (_) {}
  };
  process.on("SIGINT", () => { cleanup(); setTimeout(() => process.exit(0), 1000); });
  process.on("SIGTERM", () => { cleanup(); setTimeout(() => process.exit(0), 1000); });

  const startBotOnce = (baseUrl = null) => {
    if (botLaunched) return;
    botLaunched = true;
    if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = null; }

    if (baseUrl) {
      const redirectUri = `${baseUrl}${CALLBACK_PATH}`;
      updateEnvRedirectUri(redirectUri);
      const copied = copyToClipboard(redirectUri);
      console.log("\n==============================================================");
      console.log(`[tunnel] Public URL:   ${baseUrl}`);
      console.log(`[tunnel] Redirect URI: ${redirectUri}`);
      console.log(`[tunnel] .env updated automatically!${copied ? " (Copied to clipboard!)" : ""}`);
      console.log("[tunnel] Paste in Spotify Dashboard -> Settings -> Redirect URIs -> Save");
      console.log("==============================================================\n");
      botProc = launchBot({ SPOTIFY_REDIRECT_URI: redirectUri, PUBLIC_BASE_URL: baseUrl });
    } else {
      const fallbackUri = `${LOCAL_URL}${CALLBACK_PATH}`;
      updateEnvRedirectUri(fallbackUri);
      botProc = launchBot({ SPOTIFY_REDIRECT_URI: fallbackUri });
    }

    botProc.on("exit", (code) => {
      try { if (cfProc) cfProc.kill("SIGTERM"); } catch (_) {}
      process.exit(code ?? 0);
    });
  };

  if (!cfBin) {
    console.warn(`[tunnel] cloudflared not found — starting in local mode (${LOCAL_URL}).`);
    console.warn("[tunnel] Install anytime with: winget install Cloudflare.cloudflared\n");
    startBotOnce(null);
    return;
  }

  console.log(`[tunnel] Starting Cloudflare Tunnel for ${LOCAL_URL}…`);
  cfProc = spawn(cfBin, ["tunnel", "--no-autoupdate", "--url", LOCAL_URL], {
    stdio: ["ignore", "pipe", "pipe"],
  });

  const errLines = [];
  const onChunk = (chunk) => {
    const text = chunk.toString("utf8");
    if (!botLaunched) {
      for (const line of text.split(/\r?\n/)) {
        if (line.trim()) errLines.push(line.trim());
        if (errLines.length > 8) errLines.shift();
      }
      const m = text.match(URL_RE);
      if (m) {
        console.log(`[tunnel] Got tunnel URL: ${m[0]}`);
        startBotOnce(m[0]);
      }
    }
  };

  cfProc.stdout.on("data", onChunk);
  cfProc.stderr.on("data", onChunk);

  cfProc.on("error", (err) => {
    if (!botLaunched) {
      console.warn(`[tunnel] cloudflared failed to start (${err.message}) — falling back to local mode.`);
      startBotOnce(null);
    }
  });

  cfProc.on("exit", (code) => {
    if (!botLaunched) {
      console.warn(`[tunnel] cloudflared exited early (code=${code}) — falling back to local mode.`);
      if (errLines.length) {
        console.warn("[tunnel] Last output:", errLines.slice(-3).join(" | "));
      }
      startBotOnce(null);
    }
  });

  timeoutTimer = setTimeout(() => {
    if (!botLaunched) {
      console.warn("[tunnel] Timed out waiting for tunnel URL — falling back to local mode.");
      startBotOnce(null);
    }
  }, 25_000);
}

main().catch((err) => {
  console.error("[tunnel] Fatal:", err);
  process.exit(1);
});
