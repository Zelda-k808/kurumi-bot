/* ───────────── Other Music Bot Tracker ─────────────
 * Detects when a user listens to a song via ANOTHER music bot in the same
 * server (Jockie Music, Green-bot, FredBoat, FlaviBot, Hydra, Chip, LunaBot,
 * Tempo, Rythm, Vexera, etc.) by inspecting "Now Playing" embeds/messages
 * AND verifying that the bot is actually sitting in a voice channel.
 *
 * Strictly deduplicated so embed progress-bar edits (messageUpdate) never
 * spam duplicate scrobbles.
 */

const { cleanTrackMetadata, normalizeKey } = require("./utils");

const NOW_PLAYING_SIGNAL = /\b(now\s+playing|started\s+playing|currently\s+playing|playing\s+now|now\s+streaming)\b/i;
const IGNORE_SIGNAL = /\b(added\s+to\s+(the\s+)?queue|queued\s+\d+|enqueued|playlist\s+loaded|search\s+results|nothing\s+is\s+playing|queue\s+(is\s+)?empty|left\s+the\s+voice|disconnected|paused\s+the|skipped\s+the)\b/i;
const DURATION_PATTERN = /\b\d{1,2}:\d{2}\s*[\/|]\s*\d{1,2}:\d{2}\b/;

/** guildId:botId -> { trackKey, at } to ignore repeated progress-bar edits */
const lastSeenByGuildBot = new Map();
const DEDUPE_WINDOW_MS = 180_000; // 3 minutes

function stripMarkdown(s) {
  return String(s || "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1") // [Title](url) -> Title
    .replace(/[*_`~>]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function extractFirstUrl(s) {
  const m = String(s || "").match(/\[[^\]]+\]\((https?:\/\/[^)\s]+)\)/);
  return m ? m[1] : null;
}

function extractRequesterId(text) {
  const m = String(text || "").match(/<@!?(\d{17,20})>/);
  return m ? m[1] : null;
}

/**
 * Parse a Discord message from another bot into { artist, track, album, uri, imageUrl, requesterId }
 * or return null if it doesn't look like a genuine "Now Playing" announcement.
 */
function parseOtherBotNowPlaying(message) {
  if (!message || !message.author?.bot) return null;

  const embeds = Array.isArray(message.embeds) ? message.embeds : [];
  const plainContent = String(message.content || "");
  const combinedRaw = [
    plainContent,
    ...embeds.map((e) => [
      e.author?.name || "",
      e.title || "",
      e.description || "",
      e.footer?.text || "",
      ...(e.fields || []).map((f) => `${f.name}: ${f.value}`),
    ].join("\n")),
  ].join("\n");

  if (!combinedRaw.trim()) return null;

  // Must NOT be a "queued / skipped / stopped" notice (unless explicitly labeled Now Playing)
  const hasNpSignal = NOW_PLAYING_SIGNAL.test(combinedRaw);
  const hasDuration = DURATION_PATTERN.test(combinedRaw);
  if (!hasNpSignal && !hasDuration) return null;
  if (!hasNpSignal && IGNORE_SIGNAL.test(combinedRaw)) return null;

  // If message explicitly says "Added to queue" in title/author, ignore even if footer mentions something else
  const headText = [plainContent.split("\n")[0], embeds[0]?.author?.name || "", embeds[0]?.title || ""].join(" ");
  if (/\b(added\s+to\s+queue|queued|enqueued|search|lyrics|playlist)\b/i.test(headText) && !NOW_PLAYING_SIGNAL.test(headText)) {
    return null;
  }

  let rawTitle = "";
  let rawAuthor = "";
  let album = "";
  let uri = null;
  let imageUrl = null;
  let requesterId = extractRequesterId(combinedRaw);

  if (embeds.length > 0) {
    const e = embeds[0];
    uri = e.url || extractFirstUrl(e.description) || null;
    imageUrl = e.thumbnail?.url || e.image?.url || null;

    const titleClean = stripMarkdown(e.title);
    const authorClean = stripMarkdown(e.author?.name);
    const descLines = String(e.description || "")
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);

    // Case 1: Title is the song (and author is "Now Playing" or generic)
    if (titleClean && !NOW_PLAYING_SIGNAL.test(titleClean) && titleClean.length >= 2) {
      rawTitle = titleClean;
      // Check fields for explicit Artist/Author/Uploader/Channel
      for (const f of e.fields || []) {
        const fn = String(f.name || "").toLowerCase();
        const fv = stripMarkdown(f.value);
        if (!rawAuthor && /(artist|author|channel|uploader|singer|by)/.test(fn) && fv && fv.length < 80) {
          rawAuthor = fv;
        } else if (!album && /album/.test(fn) && fv && fv.length < 100) {
          album = fv;
        } else if (!requesterId && /request/.test(fn)) {
          requesterId = extractRequesterId(f.value);
        }
      }
      // Some bots put "by Artist" in description line 1
      if (!rawAuthor && descLines.length > 0) {
        const byMatch = stripMarkdown(descLines[0]).match(/^(?:by|artist:?|author:?)\s+(.+)$/i);
        if (byMatch) rawAuthor = byMatch[1].trim();
      }
      if (!rawAuthor && authorClean && !NOW_PLAYING_SIGNAL.test(authorClean) && !/music|bot|player|track|playing/i.test(authorClean)) {
        rawAuthor = authorClean;
      }
    } else {
      // Case 2: Embed title/author is "Now Playing" OR song is directly inside description ("Started playing X by Y")
      const candidateLines = descLines
        .map((l) => stripMarkdown(l).replace(/^\s*(?:started\s+playing|currently\s+playing|now\s+playing|playing\s+now|now\s+streaming|playing)[:\-–—]?\s*/i, "").trim())
        .filter((l) => l.length > 2 && !DURATION_PATTERN.test(l) && !/^(?:track|song|artist|duration|requested\s+by)$/i.test(l));
      const firstLineRaw = descLines.find((l) => extractFirstUrl(l)) || descLines[0] || "";
      if (!uri) uri = extractFirstUrl(firstLineRaw);
      rawTitle = (candidateLines[0] || "")
        .replace(/\s*\(\d{1,2}:\d{2}(?::\d{2})?\)\s*$/, "")
        .replace(/\s*\[\d{1,2}:\d{2}(?::\d{2})?\]\s*$/, "")
        .replace(/\s*`?\d{1,2}:\d{2}`?\s*$/, "")
        .trim();

      // Check fields & second line for author/requester
      for (const f of e.fields || []) {
        const fn = String(f.name || "").toLowerCase();
        const fv = stripMarkdown(f.value);
        if (!rawAuthor && /(artist|author|channel|uploader|singer)/.test(fn) && fv && fv.length < 80) {
          rawAuthor = fv;
        } else if (!album && /album/.test(fn) && fv && fv.length < 100) {
          album = fv;
        } else if (!requesterId && /request/.test(fn)) {
          requesterId = extractRequesterId(f.value);
        }
      }
      // Handle "Song\nby Artist" or "Song - Artist" inside description
      if (!rawAuthor && descLines.length > 1) {
        const byMatch = stripMarkdown(descLines[1]).match(/^(?:by|artist:?|author:?)\s+(.+)$/i);
        if (byMatch) rawAuthor = byMatch[1].trim();
      }
    }
  } else if (plainContent) {
    // Plain text fallback: "Now playing: Artist - Track"
    const m = plainContent.match(/(?:now\s+playing|started\s+playing|currently\s+playing|playing\s+now)[:\-–—]?\s*(.+)/i);
    if (m) {
      rawTitle = stripMarkdown(m[1])
        .replace(/\s*\(\d{1,2}:\d{2}(?::\d{2})?\)\s*$/, "")
        .replace(/\s*requested\s+by\s+.+$/i, "")
        .trim();
    }
  }

  // Strip trailing "requested by ..." or duration tags left over inside rawTitle
  rawTitle = rawTitle
    .replace(/\s*\|\s*requested\s+by.*$/i, "")
    .replace(/\s*-\s*requested\s+by.*$/i, "")
    .replace(/\s*requested\s+by\s+@?.+$/i, "")
    .replace(/\s*\[\s*\d{1,2}:\d{2}\s*\]\s*$/, "")
    .replace(/\s*\(\s*\d{1,2}:\d{2}\s*\)\s*$/, "")
    .trim();

  if (!rawTitle || rawTitle.length < 2 || rawTitle.length > 180) return null;

  // Reject UI-like garbage titles
  if (/^(music\s+player|control\s+panel|queue|settings|help|lyrics|error|paused|stopped|live\s+stream)$/i.test(rawTitle)) {
    return null;
  }

  // Handle "Track by Artist" pattern (common in Jockie Music & Green-bot)
  if (!rawAuthor) {
    const bySplit = rawTitle.match(/^(.+?)\s+\bby\b\s+(.+)$/i);
    if (bySplit && bySplit[1].length >= 2 && bySplit[2].length >= 2 && bySplit[2].length <= 60) {
      rawTitle = bySplit[1].trim();
      rawAuthor = bySplit[2].trim();
    }
  }

  const { artist, track } = cleanTrackMetadata(rawTitle, rawAuthor);
  if (!track || track.length < 2) return null;
  // Require a real artist (avoid logging random announcements with Unknown Artist)
  if (!artist || artist === "Unknown Artist") return null;

  return {
    artist,
    track,
    album,
    uri,
    imageUrl,
    requesterId: requesterId || null,
    botName: message.author.username || "Music Bot",
    botId: message.author.id,
  };
}

/**
 * Process a messageCreate or messageUpdate event from another bot.
 * Returns true if a scrobble was dispatched.
 */
async function handleOtherBotMessage(client, message, onOtherBotPlay) {
  try {
    if (!message?.guild || !message.author?.bot) return false;
    if (client.user && message.author.id === client.user.id) return false;

    // Crucial guard: the other bot MUST currently be in a voice channel in this guild!
    const botMember =
      message.guild.members.cache.get(message.author.id) ||
      (await message.guild.members.fetch(message.author.id).catch(() => null));
    const voiceChannelId = botMember?.voice?.channelId;
    if (!voiceChannelId) return false;

    const parsed = parseOtherBotNowPlaying(message);
    if (!parsed) return false;

    const trackKey = `${normalizeKey(parsed.artist)}|${normalizeKey(parsed.track)}`;
    const dedupeKey = `${message.guild.id}:${message.author.id}`;
    const prev = lastSeenByGuildBot.get(dedupeKey);
    const now = Date.now();
    if (prev && prev.trackKey === trackKey && now - prev.at < DEDUPE_WINDOW_MS) {
      return false;
    }

    lastSeenByGuildBot.set(dedupeKey, { trackKey, at: now });
    if (lastSeenByGuildBot.size > 1000) {
      for (const [k, v] of lastSeenByGuildBot) {
        if (now - v.at > DEDUPE_WINDOW_MS) lastSeenByGuildBot.delete(k);
      }
    }

    await onOtherBotPlay(client, message.guild.id, voiceChannelId, parsed);
    return true;
  } catch (err) {
    console.warn("[other-bot-tracker]", err.message || err);
    return false;
  }
}

module.exports = {
  parseOtherBotNowPlaying,
  handleOtherBotMessage,
};
