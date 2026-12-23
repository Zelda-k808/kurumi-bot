/* Play audio files from this PC (Lavalink `local` source). */

const fs = require("fs");
const path = require("path");
const { getNode } = require("./shoukaku-client");

const AUDIO_EXT = new Set([".mp3", ".flac", ".wav", ".ogg", ".m4a", ".aac", ".opus", ".webm", ".wma"]);
const DEFAULT_DIR = path.join(__dirname, "..", "..", "music-library");
const CACHE_MS = 20_000;
const MAX_FILES = 2500;
const MAX_DEPTH = 5;

let cache = { at: 0, files: [] };

function libraryRoot() {
  const raw = (process.env.MUSIC_LOCAL_DIR || "").trim();
  return path.resolve(raw || DEFAULT_DIR);
}

function ensureRoot() {
  const root = libraryRoot();
  try {
    if (!fs.existsSync(root)) fs.mkdirSync(root, { recursive: true });
  } catch (_) {}
  return root;
}

function isInsideRoot(root, target) {
  const rel = path.relative(root, target);
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function walk(dir, root, depth, out) {
  if (depth > MAX_DEPTH || out.length >= MAX_FILES) return;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    if (out.length >= MAX_FILES) return;
    if (ent.name.startsWith(".")) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      walk(full, root, depth + 1, out);
    } else if (ent.isFile() && AUDIO_EXT.has(path.extname(ent.name).toLowerCase())) {
      out.push({
        abs: full,
        rel: path.relative(root, full),
        name: ent.name,
        stem: path.parse(ent.name).name,
      });
    }
  }
}

function listFiles(force = false) {
  const now = Date.now();
  if (!force && cache.files.length && now - cache.at < CACHE_MS) return cache.files;
  const root = ensureRoot();
  const files = [];
  walk(root, root, 0, files);
  cache = { at: now, files };
  return files;
}

function lavalinkPath(abs) {
  // Lavalink expects forward-slash paths on Windows.
  // Do NOT use file:// URI — Lavalink double-encodes the % signs.
  // Just normalize backslashes to forward slashes and let Lavalink handle it.
  return abs.replace(/\\/g, "/");
}


function looksLikeFileQuery(query) {
  const q = String(query || "").trim();
  if (!q) return false;
  if (/^local:/i.test(q)) return true;
  if (/^[a-zA-Z]:[\\/]/.test(q) || q.startsWith("\\\\")) return true;
  if (AUDIO_EXT.has(path.extname(q).toLowerCase())) return true;
  if (q.includes("/") || q.includes("\\")) return true;
  return false;
}

function resolvePathQuery(query) {
  const root = ensureRoot();
  let q = String(query || "").trim().replace(/^local:\s*/i, "");
  if ((q.startsWith('"') && q.endsWith('"')) || (q.startsWith("'") && q.endsWith("'"))) {
    q = q.slice(1, -1);
  }
  // Absolute paths are allowed anywhere on the system (user's PC)
  // Relative paths are resolved relative to the library root
  const candidate = path.isAbsolute(q) ? path.resolve(q) : path.resolve(root, q);
  if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) return null;
  if (!AUDIO_EXT.has(path.extname(candidate).toLowerCase())) return null;
  // For relative paths, enforce they stay inside the library root
  if (!path.isAbsolute(q) && !isInsideRoot(root, candidate)) return null;
  return candidate;
}

function searchFiles(query) {
  const needle = String(query || "").trim().replace(/^local:\s*/i, "").toLowerCase();
  // Allow even single-character queries — short filenames like "1.mp3" are valid
  if (!needle) return [];
  const files = listFiles();
  const scored = [];
  for (const f of files) {
    const name = f.name.toLowerCase();
    const rel = f.rel.toLowerCase();
    const stem = f.stem.toLowerCase();
    let score = 0;
    if (stem === needle || name === needle) score = 100;
    else if (stem.startsWith(needle) || name.startsWith(needle)) score = 80;
    else if (name.includes(needle) || rel.includes(needle)) score = 50;
    if (score) scored.push({ ...f, score });
  }
  scored.sort((a, b) => b.score - a.score || a.rel.localeCompare(b.rel));
  return scored;
}

async function loadLocalFile(absPath, requesterId, requesterName) {
  const { hasResults, processResult } = require("./track-resolver");
  const node = getNode();
  const ident = lavalinkPath(absPath);
  const result = await node.rest.resolve(ident);
  if (!hasResults(result)) return [];
  const processed = processResult(result, requesterId, requesterName, "local", ident);
  for (const t of processed.tracks) {
    t.sourceName = "local";
    t.uri = ident;
    if (!t.title || t.title === "Unknown Title") t.title = path.parse(absPath).name;
  }
  return processed.tracks;
}

/**
 * @returns {Promise<{ tracks: object[], playlistName: string|null, source: string }>}
 */
async function tryResolve(query, requesterId, requesterName) {
  const empty = { tracks: [], playlistName: null, source: "local" };
  const q = String(query || "").trim();
  if (!q) return empty;

  // 1. Numeric index — "kurumi local 1" plays track #1 from the library list
  if (/^\d+$/.test(q)) {
    const idx = parseInt(q, 10) - 1; // 1-based → 0-based
    const files = listFiles();
    if (idx >= 0 && idx < files.length) {
      const tracks = await loadLocalFile(files[idx].abs, requesterId, requesterName);
      return { tracks, playlistName: null, source: "local" };
    }
    // Number out of range — fall through to fuzzy search
  }

  // 2. Try as direct path / filename with extension
  const direct = resolvePathQuery(q);
  if (direct) {
    const tracks = await loadLocalFile(direct, requesterId, requesterName);
    return { tracks, playlistName: null, source: "local" };
  }

  // 3. If query has no extension, try appending common extensions as fallback
  //    e.g. user types "song" → try "song.mp3", "song.m4a", etc.
  if (!path.extname(q)) {
    for (const ext of AUDIO_EXT) {
      const withExt = resolvePathQuery(q + ext);
      if (withExt) {
        const tracks = await loadLocalFile(withExt, requesterId, requesterName);
        return { tracks, playlistName: null, source: "local" };
      }
    }
  }

  // 3. Fuzzy search through the library
  const forceLocal = /^local:/i.test(q) || looksLikeFileQuery(q);
  const matches = searchFiles(q);
  if (!matches.length) return empty;

  // Relax threshold for exact-name matches regardless of library size
  const topScore = matches[0].score;
  if (!forceLocal && topScore < 80 && matches.length > 3) return empty;

  const pick = matches.slice(0, forceLocal ? 25 : 1);
  const tracks = [];
  for (const m of pick) {
    const loaded = await loadLocalFile(m.abs, requesterId, requesterName);
    tracks.push(...loaded);
  }
  const playlistName = pick.length > 1 ? `Local files (${pick.length})` : null;
  return { tracks, playlistName, source: "local" };
}

function formatList(limit = 20) {
  const root = ensureRoot();
  const files = listFiles(true);
  if (!files.length) {
    return { ok: true, text: `No audio files yet. Put mp3/flac/wav/ogg files in:\n\`${root}\`` };
  }
  const shown = files.slice(0, limit).map((f, i) => `${i + 1}. ${f.rel}`).join("\n");
  const extra = files.length > limit ? `\n…and ${files.length - limit} more.` : "";
  return {
    ok: true,
    text: `**${files.length}** local track(s) in \`${root}\`:\n${shown}${extra}\nPlay with \`/local query: filename\` or \`kurumi local <name>\`.`,
  };
}

module.exports = {
  tryResolve,
  formatList,
  looksLikeFileQuery,
  libraryRoot,
  ensureRoot,
  listFiles,
  loadLocalFile,
};

