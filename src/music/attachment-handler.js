/* ───────────── Discord Attachment → Local Library → Play ───────────── */
/*
 * When a user uploads an audio file in Discord, this module:
 *   1. Validates it is a supported audio format and within size limits
 *   2. Downloads it to the local music library folder
 *   3. Loads it via Lavalink and queues it for playback
 *
 * Triggered automatically by messageCreate in index.js — no command needed.
 */

const fs   = require("fs");
const path = require("path");
const https = require("https");
const http  = require("http");

const { ensureRoot, listFiles, loadLocalFile } = require("./local-library");
const { isReady }                              = require("./shoukaku-client");
const localWhitelist                           = require("./local-whitelist");


const AUDIO_EXT = new Set([".mp3",".flac",".wav",".ogg",".m4a",".aac",".opus",".webm",".wma",".mp4"]);
const MAX_BYTES = 50 * 1024 * 1024; // 50 MB
const COOLDOWN_MS = 10_000;
const cooldowns = new Map();

function sanitizeName(name) {
  return name.replace(/[/\\:*?"<>|]/g, "_").replace(/\s+/g, " ").trim().slice(0, 128) || "upload";
}

function download(url, dest) {
  return new Promise((resolve, reject) => {
    const proto = url.startsWith("https") ? https : http;
    proto.get(url, (res) => {
      if (res.statusCode !== 200) { res.resume(); return reject(new Error("HTTP " + res.statusCode)); }
      let received = 0;
      const out = fs.createWriteStream(dest);
      res.on("data", (chunk) => {
        received += chunk.length;
        if (received > MAX_BYTES) {
          res.destroy(); out.destroy();
          try { fs.unlinkSync(dest); } catch (_) {}
          reject(new Error("File too large (> " + (MAX_BYTES / 1024 / 1024) + " MB)"));
        }
      });
      res.pipe(out);
      out.on("finish", () => out.close(resolve));
      out.on("error", (err) => { try { fs.unlinkSync(dest); } catch (_) {} reject(err); });
    }).on("error", reject);
  });
}

function getAudioAttachments(message) {
  return [...message.attachments.values()].filter((att) => {
    const ext = path.extname(att.name || "").toLowerCase();
    if (!AUDIO_EXT.has(ext)) return false;
    const ct = (att.contentType || "").toLowerCase();
    if (ct && !ct.startsWith("audio/") && !ct.startsWith("video/") && ct !== "application/octet-stream") return false;
    return true;
  });
}

async function handleAudioAttachment(message, musicQueue) {
  const attachments = getAudioAttachments(message);
  if (!attachments.length) return false;
  if (!message.guild) return false;

  if (!isReady()) {
    await message.reply({ content: "Fufu... my music system is not connected right now, Master~ Try again in a moment.", allowedMentions: { repliedUser: false } }).catch(() => {});
    return true;
  }

  // Whitelist check — only allowed users can upload to the local library
  if (!localWhitelist.isAllowed(message.author.id)) {
    // Silently ignore non-whitelisted users (don't reply, just skip)
    return false;
  }

  const uid = message.author.id;
  const gid = message.guild.id;
  const lastUsed = cooldowns.get(uid) || 0;
  if (Date.now() - lastUsed < COOLDOWN_MS) {
    await message.reply({ content: "Easy, Master~ Wait a moment before uploading another file.", allowedMentions: { repliedUser: false } }).catch(() => {});
    return true;
  }
  cooldowns.set(uid, Date.now());

  const vc = message.member?.voice?.channel;

  await message.react("⬇️").catch(() => {});

  const root = ensureRoot();
  const saved = [];
  const failed = [];

  for (const att of attachments) {
    const ext  = path.extname(att.name || ".mp3").toLowerCase();
    const base = sanitizeName(path.basename(att.name || "upload", ext));
    let dest = path.join(root, base + ext);
    let counter = 1;
    while (fs.existsSync(dest)) { counter++; dest = path.join(root, base + " (" + counter + ")" + ext); }
    try {
      await download(att.url, dest);
      saved.push({ dest, name: path.basename(dest) });
      console.log("[music] Downloaded attachment \"" + att.name + "\" -> \"" + dest + "\"");
    } catch (err) {
      console.warn("[music] Failed to download attachment \"" + att.name + "\": " + err.message);
      failed.push(att.name);
    }
  }

  try { listFiles(true); } catch (_) {}

  if (!saved.length) {
    await message.reactions.cache.get("⬇️")?.remove().catch(() => {});
    await message.reply({ content: "Could not download the file(s), Master... (" + failed.join(", ") + ")", allowedMentions: { repliedUser: false } }).catch(() => {});
    return true;
  }

  if (!vc) {
    await message.reactions.cache.get("⬇️")?.remove().catch(() => {});
    const names = saved.map((s) => "`" + s.name + "`").join(", ");
    await message.reply({ content: "Saved " + names + " to the library! Join a voice channel and use `/local " + saved[0].name + "` to play it, Master~", allowedMentions: { repliedUser: false } }).catch(() => {});
    return true;
  }

  let q = musicQueue.get(gid);
  if (!q || !q.player) {
    q = musicQueue.getOrCreate(gid, message.channelId, vc.id);
    await q.connect();
  }

  const displayName = message.member?.displayName || message.author.username;
  let totalQueued = 0;
  for (const { dest, name } of saved) {
    try {
      const tracks = await loadLocalFile(dest, uid, displayName);
      if (tracks.length) { await q.enqueue(tracks, message); totalQueued += tracks.length; }
    } catch (err) {
      console.warn("[music] Could not load saved file \"" + dest + "\": " + err.message);
    }
  }

  await message.reactions.cache.get("⬇️")?.remove().catch(() => {});

  if (totalQueued > 0) {
    const names = saved.map((s) => "**" + s.name + "**").join(", ");
    const pos = q.tracks.length;
    const suffix = (q.current && totalQueued === 1) ? " (position #" + pos + " in queue)" : "";
    await message.reply({ content: "Saved and queued " + names + suffix + ", Master~", allowedMentions: { repliedUser: false } }).catch(() => {});
  } else {
    const names = saved.map((s) => "`" + s.name + "`").join(", ");
    await message.reply({ content: "Saved " + names + " to your library! Use `/local " + saved[0].name + "` to play it, Master~", allowedMentions: { repliedUser: false } }).catch(() => {});
  }

  if (failed.length) {
    await message.channel.send({ content: "Could not download: " + failed.map((n) => "`" + n + "`").join(", ") }).catch(() => {});
  }

  return true;
}

module.exports = { handleAudioAttachment, getAudioAttachments };
