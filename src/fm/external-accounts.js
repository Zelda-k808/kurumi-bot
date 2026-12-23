/* ───────────── External Music Accounts: ListenBrainz & Discogs ───────────── */

/* ── ListenBrainz (free open scrobbler & history source) ── */

const LB_BASE = "https://api.listenbrainz.org/1";

async function lbGetUserListens(username, opts = {}) {
  const count = Math.min(100, Math.max(1, opts.count || 100));
  const qs = new URLSearchParams({ count: String(count) });
  if (opts.maxTs) qs.set("max_ts", String(Math.floor(opts.maxTs)));
  if (opts.minTs) qs.set("min_ts", String(Math.floor(opts.minTs)));

  const res = await fetch(`${LB_BASE}/user/${encodeURIComponent(username)}/listens?${qs.toString()}`, {
    headers: { "User-Agent": "KurumiBot/1.0" },
  });
  if (!res.ok) {
    throw new Error(`ListenBrainz error (${res.status}) — check username "${username}".`);
  }
  const data = await res.json();
  const listens = data?.payload?.listens || [];
  return listens.map((l) => ({
    artist: l.track_metadata?.artist_name || "Unknown",
    track: l.track_metadata?.track_name || "Unknown",
    album: l.track_metadata?.release_name || "",
    playedAt: Number(l.listened_at || 0),
    durationMs: Number(l.track_metadata?.additional_info?.duration_ms || 0),
    source: "listenbrainz",
  })).filter((x) => x.playedAt > 0);
}

async function lbSubmitListen(token, { artist, track, album = "", playedAt = null, durationMs = 0 }) {
  if (!token) throw new Error("No ListenBrainz user token saved.");
  const ts = Math.floor(playedAt || Date.now() / 1000);
  const payload = {
    listen_type: "single",
    payload: [
      {
        listened_at: ts,
        track_metadata: {
          artist_name: artist,
          track_name: track,
          ...(album ? { release_name: album } : {}),
          ...(durationMs > 0 ? { additional_info: { duration_ms: Math.floor(durationMs), submission_client: "KurumiBot" } } : {}),
        },
      },
    ],
  };
  const res = await fetch(`${LB_BASE}/submit-listens`, {
    method: "POST",
    headers: {
      Authorization: `Token ${token}`,
      "Content-Type": "application/json",
      "User-Agent": "KurumiBot/1.0",
    },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    throw new Error(`ListenBrainz submit failed (${res.status}): ${txt.slice(0, 120)}`);
  }
  return true;
}

/* ── Discogs (physical vinyl / CD collection) ── */

const DISCOGS_BASE = "https://api.discogs.com";

async function discogsGetProfile(username, token = null) {
  const headers = { "User-Agent": "KurumiBot/1.0 +https://github.com/kurumi-bot" };
  const t = token || (process.env.DISCOGS_TOKEN || "").trim();
  if (t) headers.Authorization = `Discogs token=${t}`;

  const res = await fetch(`${DISCOGS_BASE}/users/${encodeURIComponent(username)}`, { headers });
  if (!res.ok) throw new Error(`Discogs user "${username}" not found (HTTP ${res.status}).`);
  const u = await res.json();
  return {
    username: u.username,
    name: u.name || u.username,
    numCollection: Number(u.num_collection || 0),
    numWantlist: Number(u.num_wantlist || 0),
    profileUrl: `https://www.discogs.com/user/${encodeURIComponent(u.username)}`,
    avatarUrl: u.avatar_url || null,
  };
}

async function discogsGetCollection(username, token = null, perPage = 10) {
  const headers = { "User-Agent": "KurumiBot/1.0 +https://github.com/kurumi-bot" };
  const t = token || (process.env.DISCOGS_TOKEN || "").trim();
  if (t) headers.Authorization = `Discogs token=${t}`;

  const res = await fetch(
    `${DISCOGS_BASE}/users/${encodeURIComponent(username)}/collection/folders/0/releases?per_page=${perPage}&sort=added&sort_order=desc`,
    { headers }
  );
  if (!res.ok) throw new Error(`Could not fetch Discogs collection for "${username}" (HTTP ${res.status}).`);
  const data = await res.json();
  return {
    total: Number(data.pagination?.items || 0),
    releases: (data.releases || []).map((r) => {
      const info = r.basic_information || {};
      return {
        title: info.title || "Unknown Release",
        artist: (info.artists || []).map((a) => a.name).join(", ") || "Unknown",
        year: info.year || "",
        format: (info.formats || []).map((f) => f.name).join(", "),
        thumb: info.thumb || null,
      };
    }),
  };
}

module.exports = {
  lbGetUserListens,
  lbSubmitListen,
  discogsGetProfile,
  discogsGetCollection,
};
