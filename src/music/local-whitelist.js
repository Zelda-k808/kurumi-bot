/* Local Library Whitelist — who can use /local, kurumi local, and file uploads */

const fs   = require("fs");
const path = require("path");

const STORE = path.join(__dirname, "..", "..", "data", "local-whitelist.json");

function load() {
  try {
    const raw = fs.readFileSync(STORE, "utf8");
    const obj = JSON.parse(raw);
    return Array.isArray(obj.users) ? new Set(obj.users) : new Set();
  } catch (_) {
    return new Set();
  }
}

function save(set) {
  try {
    const dir = path.dirname(STORE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(STORE, JSON.stringify({ users: [...set] }, null, 2), "utf8");
  } catch (err) {
    console.warn("[local-whitelist] save failed:", err.message);
  }
}

// env-var fallback: MUSIC_LOCAL_WHITELIST=id1,id2,...
function envIds() {
  const raw = (process.env.MUSIC_LOCAL_WHITELIST || "").trim();
  if (!raw) return new Set();
  return new Set(raw.split(",").map((s) => s.trim()).filter(Boolean));
}

/**
 * Check if a user is allowed to use local library commands.
 * Whitelist is disabled entirely if no users are whitelisted (open to all).
 */
function isAllowed(userId) {
  const file  = load();
  const env   = envIds();
  const all   = new Set([...file, ...env]);

  // If whitelist is empty — feature is open to everyone
  if (all.size === 0) return true;

  return all.has(String(userId));
}

function add(userId) {
  const set = load();
  set.add(String(userId));
  save(set);
}

function remove(userId) {
  const set = load();
  set.delete(String(userId));
  save(set);
}

function list() {
  const file = load();
  const env  = envIds();
  return {
    file: [...file],
    env:  [...env],
    all:  [...new Set([...file, ...env])],
  };
}

module.exports = { isAllowed, add, remove, list };
