/* ───────────── Queue Manager — per-guild music queue ───────────── */

let discordClient = null;
let db = null;
function setClient(client) {
  discordClient = client;
}
function setDb(database) {
  db = database;
}

/** @type {(guildId: string) => Promise<void> | void} */
let voiceHandoff = async () => {};
function setVoiceHandoff(fn) {
  if (typeof fn === "function") voiceHandoff = fn;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const { getShoukaku, getNode } = require("./shoukaku-client");
const trackResolver = require("./track-resolver");
const { getPreset } = require("./filters");
const sessionMemory = require("./session-memory");

const DEFAULT_VOLUME = parseInt(process.env.MUSIC_DEFAULT_VOLUME, 10) || 80;
const IDLE_TIMEOUT_MS = parseInt(process.env.MUSIC_IDLE_TIMEOUT_MS, 10) || 300_000;

/** Loop modes */
const LOOP = { OFF: 0, TRACK: 1, QUEUE: 2 };
const LOOP_LABELS = { [LOOP.OFF]: "Off", [LOOP.TRACK]: "Track", [LOOP.QUEUE]: "Queue" };

/** @type {Map<string, GuildQueue>} */
const queues = new Map();

class GuildQueue {
  /**
   * @param {string} guildId
   * @param {string} textChannelId
   * @param {string} voiceChannelId
   */
  constructor(guildId, textChannelId, voiceChannelId) {
    this.guildId = guildId;
    this.textChannelId = textChannelId;
    this.voiceChannelId = voiceChannelId;
    /** @type {object[]} */
    this.tracks = [];
    /** @type {object | null} */
    this.current = null;
    /** @type {object | null} */
    this.previous = null;
    this.loop = LOOP.OFF;
    this.volume = DEFAULT_VOLUME;
    this.paused = false;
    this.activeFilter = null;
    this.autoplay = false;
    this.stay247 = false;
    /** @type {import("shoukaku").Player | null} */
    this.player = null;
    /** @type {NodeJS.Timeout | null} */
    this.idleTimer = null;
    /** @type {import("discord.js").Message | null} */
    this.nowPlayingMessage = null;
    /** @type {NodeJS.Timeout | null} */
    this.updateInterval = null;
    /** Callback when track starts — set by integration layer */
    this.onTrackStart = null;
    /** Callback when queue ends — set by integration layer */
    this.onQueueEnd = null;
    /** Callback when track errors — set by integration layer */
    this.onTrackError = null;
    /** Track skip votes */
    this.skipVotes = new Set();
    /** Flag to prevent concurrent playNext calls */
    this.isPlayingNext = false;
    this.lastPositionMs = 0;
    this.explicitLeave = false;
    this._rejoinTimer = null;
    this._rejoinTries = 0;
    this._rejoining = false;
  }

  /** Connect to voice and create a Lavalink player. */
  async connect(options = {}) {
    const sk = getShoukaku();
    const resume = options.resume === true;

    if (!resume && db) {
      try {
        const settings = await db.getMusicSettings(this.guildId);
        if (settings) {
          this.volume = settings.default_volume ?? this.volume;
          this.stay247 = !!settings.stay_24_7;
          this.autoplay = !!settings.autoplay;
          this.activeFilter = settings.active_filter || null;
        }
      } catch (err) {
        console.error(`[music] Error loading settings for guild ${this.guildId}:`, err);
      }
    }

    this.explicitLeave = false;

    try {
      await voiceHandoff(this.guildId);
    } catch (err) {
      console.warn(`[music] voice handoff failed: ${err.message || err}`);
    }

    try {
      if (sk.players.get(this.guildId) || sk.connections.get(this.guildId)) {
        console.log(`[music] Cleaning up stale player/connection for guild ${this.guildId}`);
        await sk.leaveVoiceChannel(this.guildId);
        await sleep(400);
      }
    } catch (_) {}

    const guild = discordClient?.guilds.cache.get(this.guildId);
    const shardId = typeof guild?.shardId === "number" ? guild.shardId : 0;

    try {
      this.player = await sk.joinVoiceChannel({
        guildId: this.guildId,
        channelId: this.voiceChannelId,
        shardId,
        deaf: true,
        mute: false,
      });
    } catch (err) {
      try {
        await sk.leaveVoiceChannel(this.guildId);
      } catch (_) {}
      try {
        await voiceHandoff(this.guildId);
      } catch (_) {}
      throw err;
    }

    await this.player.setGlobalVolume(this.volume);

    if (this.activeFilter) {
      const preset = getPreset(this.activeFilter);
      if (preset) {
        await this.player.setFilters(preset.filters);
      }
    }

    this._attachPlayerEvents();
    this._clearIdleTimer();
    sessionMemory.remember(this, resume ? "rejoined" : "connected");
  }

  _attachPlayerEvents() {
    if (!this.player) return;
    this.player.removeAllListeners();

    this.player.on("update", (json) => {
      const pos = json?.state?.position;
      if (typeof pos === "number") this.lastPositionMs = pos;
    });

    this.player.on("start", () => {
      console.log(`[music] Track started event for ${this.guildId}: ${this.current?.title}`);
      this.isPlayingNext = false;
      this._startUpdateInterval();
      sessionMemory.remember(this, "playing");
      if (this.onTrackStart) this.onTrackStart(this);
    });

    this.player.on("end", async (data) => {
      console.log(`[music] Shoukaku track end event for guild ${this.guildId}: reason=${data.reason}`);
      if (data.reason === "replaced" || data.reason === "cleanup") return;

      this.isPlayingNext = false;
      if (data.reason === "loadFailed") {
        console.error(`[music] Track load failed in guild ${this.guildId}`);
        if (discordClient && this.textChannelId && this.current) {
          try {
            const channel = discordClient.channels.cache.get(this.textChannelId) ||
                            await discordClient.channels.fetch(this.textChannelId).catch(() => null);
            if (channel) {
              await channel.send(`❌ Failed to play **${this.current.title}**. Skipping to next...`).catch(() => null);
            }
          } catch (_) {}
        }
      }

      await this._handleTrackEnd();
    });

    this.player.on("stuck", (data) => {
      console.warn(`[music] Track stuck in guild ${this.guildId}:`, data);
      this.isPlayingNext = false;
      this._handleTrackEnd().catch(console.error);
    });

    this.player.on("exception", (data) => {
      console.error(`[music] Track exception in guild ${this.guildId}:`, data);
      this.isPlayingNext = false;
      this._handleTrackEnd().catch(console.error);
    });

    this.player.on("closed", (data) => {
      console.warn(`[music] Voice connection closed in guild ${this.guildId}: code=${data.code} byRemote=${data.byRemote}`);
      if (this._disconnecting || this.explicitLeave) return;
      sessionMemory.remember(this, "voice_closed");
      this.player = null;
      this._scheduleRejoin();
    });
  }

  handleBotVoiceState(oldChannelId, newChannelId) {
    if (this.explicitLeave || this._disconnecting) return;

    if (oldChannelId && newChannelId && oldChannelId !== newChannelId) {
      this.voiceChannelId = newChannelId;
      sessionMemory.remember(this, "moved");
      if (!this.player) this._scheduleRejoin();
      return;
    }

    if (oldChannelId && !newChannelId) {
      sessionMemory.remember(this, "dropped");
      this._scheduleRejoin();
    }
  }

  _scheduleRejoin() {
    if (this.explicitLeave || this._disconnecting) return;
    if (!this.current && !this.tracks.length && !this.stay247) return;
    if (this._rejoinTimer) clearTimeout(this._rejoinTimer);
    const delay = Math.min(12_000, 1500 + this._rejoinTries * 1500);
    this._rejoinTimer = setTimeout(() => {
      this._rejoinTimer = null;
      this._rejoinAndResume().catch((err) => {
        console.warn(`[music] rejoin failed: ${err.message || err}`);
      });
    }, delay);
  }

  async _rejoinAndResume() {
    if (this.explicitLeave || this._disconnecting || this._rejoining) return;
    this._rejoining = true;
    this._rejoinTries += 1;
    try {
      const guild = discordClient?.guilds.cache.get(this.guildId);
      const me = guild?.members.me;
      if (me?.voice?.channelId) this.voiceChannelId = me.voice.channelId;
      if (!this.voiceChannelId) {
        if (this._rejoinTries < 8) this._scheduleRejoin();
        return;
      }

      await this.connect({ resume: true });
      this._rejoinTries = 0;

      if (this.current?.encoded) {
        this.isPlayingNext = false;
        await this.player.playTrack({
          track: { encoded: this.current.encoded },
          position: Math.max(0, this.lastPositionMs || 0),
          paused: this.paused,
        });
      }
      sessionMemory.remember(this, "rejoined");
      console.log(`[music] Rejoined voice in guild ${this.guildId}`);
    } catch (err) {
      if (this._rejoinTries < 8) this._scheduleRejoin();
      throw err;
    } finally {
      this._rejoining = false;
    }
  }

  /** Disconnect from voice and clean up. */
  async disconnect(options = {}) {
    const wipe = options.wipe !== false;
    const explicit = options.explicit === true;
    if (this._disconnecting) return;
    this._disconnecting = true;
    this.explicitLeave = explicit || wipe;
    if (this._rejoinTimer) {
      clearTimeout(this._rejoinTimer);
      this._rejoinTimer = null;
    }
    this._clearIdleTimer();
    this._clearUpdateInterval();
    if (wipe && this.nowPlayingMessage) {
      try {
        await this.nowPlayingMessage.delete();
      } catch (_) {}
      this.nowPlayingMessage = null;
    }
    if (this.player) {
      try {
        const sk = getShoukaku();
        await sk.leaveVoiceChannel(this.guildId);
      } catch (_) {}
      this.player = null;
    }
    if (wipe) {
      sessionMemory.clear(this.guildId);
      this.tracks = [];
      this.current = null;
      this.paused = false;
      this.nowPlayingMessage = null;
      queues.delete(this.guildId);
    } else {
      sessionMemory.remember(this, "detached");
    }
    this._disconnecting = false;
  }

  /**
   * Add tracks to the queue and start playing if idle.
   * @param {object[]} tracks — normalized track objects
   * @param {import("discord.js").Interaction | import("discord.js").Message} interactionOrMessage — optional interaction/message to reply with NP panel
   * @returns {number} number of tracks added
   */
  async enqueue(tracks, interactionOrMessage = null) {
    if (!tracks.length) return 0;
    this.tracks.push(...tracks);
    this._clearIdleTimer();

    if (!this.current) {
      await this._playNext(interactionOrMessage);
    }
    return tracks.length;
  }

  /** Skip the current track. */
  async skip() {
    if (!this.player) return false;
    await this.player.stopTrack();
    return true;
  }

  /** Go back to the previous track. */
  async back() {
    if (!this.player || !this.previous) return false;
    // Add current back to the front of the queue if it exists
    if (this.current) {
      this.tracks.unshift(this.current);
    }
    const prev = this.previous;
    this.previous = null; // Prevent infinite loop back
    this.tracks.unshift(prev);
    await this.player.stopTrack();
    return true;
  }

  /** Stop playback and clear the queue. */
  async stop() {
    this.tracks = [];
    this.current = null;
    this.loop = LOOP.OFF;
    this.skipVotes = new Set();
    this._clearUpdateInterval();
    if (this.nowPlayingMessage) {
      try {
        await this.nowPlayingMessage.delete();
      } catch (_) {}
      this.nowPlayingMessage = null;
    }
    if (this.player) {
      await this.player.stopTrack();
    }
    if (!this.stay247) {
      await this.disconnect();
    } else {
      this._startIdleTimer();
    }
    return true;
  }

  /** Pause playback. */
  async pause() {
    if (!this.player || this.paused) return false;
    await this.player.setPaused(true);
    this.paused = true;
    this._clearUpdateInterval();
    return true;
  }

  /** Resume playback. */
  async resume() {
    if (!this.player || !this.paused) return false;
    await this.player.setPaused(false);
    this.paused = false;
    this._startUpdateInterval();
    return true;
  }

  /** Toggle pause/resume. */
  async togglePause() {
    return this.paused ? this.resume() : this.pause();
  }

  /**
   * Seek to a position in the current track.
   * @param {number} positionMs
   */
  async seek(positionMs) {
    if (!this.player || !this.current) return false;
    const clamped = Math.max(0, Math.min(positionMs, this.current.duration));
    await this.player.seekTo(clamped);
    return true;
  }

  /**
   * Set volume (0-100).
   * @param {number} vol
   */
  async setVolume(vol) {
    const v = Math.max(0, Math.min(100, vol));
    this.volume = v;
    if (this.player) {
      await this.player.setGlobalVolume(v);
    }
    return v;
  }

  /** Shuffle the queue (not the current track). */
  shuffle() {
    if (this.tracks.length < 2) return false;
    for (let i = this.tracks.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [this.tracks[i], this.tracks[j]] = [this.tracks[j], this.tracks[i]];
    }
    return true;
  }

  /**
   * Move a track from one position to another.
   * @param {number} from — 1-indexed
   * @param {number} to — 1-indexed
   */
  move(from, to) {
    const f = from - 1;
    const t = to - 1;
    if (f < 0 || f >= this.tracks.length || t < 0 || t >= this.tracks.length) return false;
    const [track] = this.tracks.splice(f, 1);
    this.tracks.splice(t, 0, track);
    return true;
  }

  /**
   * Remove a track by 1-indexed position.
   * @param {number} position
   * @returns {object|null}
   */
  remove(position) {
    const idx = position - 1;
    if (idx < 0 || idx >= this.tracks.length) return null;
    return this.tracks.splice(idx, 1)[0];
  }

  /** Clear all tracks from the queue (keeps current playing). */
  clear() {
    this.tracks = [];
    return true;
  }

  /** Cycle loop mode: Off → Track → Queue → Off. */
  cycleLoop() {
    this.loop = (this.loop + 1) % 3;
    return this.loop;
  }

  /** Set a specific loop mode. */
  setLoop(mode) {
    this.loop = mode;
  }

  /**
   * Apply an audio filter preset.
   * @param {string} presetName
   */
  async setFilter(presetName) {
    if (!this.player) return null;
    const preset = getPreset(presetName);
    if (!preset) return null;

    await this.player.setFilters(preset.filters);
    this.activeFilter = presetName === "clear" ? null : presetName;

    // Persist to DB
    if (db) {
      try {
        const settings = (await db.getMusicSettings(this.guildId)) || {};
        settings.active_filter = this.activeFilter;
        await db.setMusicSettings(this.guildId, settings);
      } catch (err) {
        console.error(`[music] Error saving filter for guild ${this.guildId}:`, err);
      }
    }

    return preset;
  }

  /** Get current player position in ms. */
  getPosition() {
    return this.player?.position ?? 0;
  }

  /** Get total queue duration in ms. */
  getQueueDuration() {
    return this.tracks.reduce((sum, t) => sum + (t.duration || 0), 0);
  }

  // ──── Internal ────

  /** Play the next track in the queue. */
  async _playNext(interactionOrMessage = null) {
    if (!this.player || this.isPlayingNext) return;
    this.isPlayingNext = true;
    this.skipVotes = new Set();

    // Loop track mode — replay current
    if (this.loop === LOOP.TRACK && this.current) {
      await this.player.playTrack({ track: { encoded: this.current.encoded } });
      await this._sendNowPlaying(interactionOrMessage);
      return;
    }

    // Loop queue mode — push current to end before shifting
    if (this.loop === LOOP.QUEUE && this.current) {
      this.tracks.push(this.current);
    }

    if (this.current) {
      this.previous = this.current;
    }

    const next = this.tracks.shift();
    if (!next) {
      if (this.autoplay && this.previous) {
        this.isPlayingNext = false; // Allow autoplay to trigger _playNext via enqueue
        const success = await this._handleAutoplay();
        if (success) return;
      }

      this.current = null;
      this.isPlayingNext = false;
      this._clearUpdateInterval();
      if (this.onQueueEnd) this.onQueueEnd(this);
      
      // Delete old now playing embed
      if (this.nowPlayingMessage) {
        try {
          await this.nowPlayingMessage.delete();
        } catch (_) {}
        this.nowPlayingMessage = null;
      }
      
      // Notify queue end
      if (discordClient && this.textChannelId) {
        try {
          const channel = discordClient.channels.cache.get(this.textChannelId) || 
                          await discordClient.channels.fetch(this.textChannelId).catch(() => null);
          if (channel) {
            await channel.send("⏹️ Queue has ended. Until next time, Master~").catch(() => null);
          }
        } catch (_) {}
      }

      if (!this.stay247) {
        this._startIdleTimer();
      }
      return;
    }

    this.current = next;
    
    // Log play to history
    if (db && next.requesterId) {
      db.logMusicPlay(this.guildId, next.requesterId, next).catch(console.error);
    }

    // Auto-scrobble to FM history (and connected Last.fm / ListenBrainz accounts)
    try {
      const fmScrobbler = require("../fm/scrobbler");
      fmScrobbler.onBotTrackPlay(discordClient, this.guildId, this.voiceChannelId, next).catch(() => {});
    } catch (_) {}

    await this.player.playTrack({ track: { encoded: next.encoded } });
    
    // Immediate trigger for the embed
    console.log(`[music] Initial play trigger for ${next.title}`);
    await this._sendNowPlaying(interactionOrMessage);
  }

  /** Send or update Now Playing panel. */
  async _sendNowPlaying(interactionOrMessage = null) {
    console.log(`[music] _sendNowPlaying entry for ${this.guildId}`);
    if (!discordClient || !this.textChannelId || !this.current) {
      console.warn(`[music] _sendNowPlaying skipped: client=${!!discordClient}, channel=${this.textChannelId}, current=${!!this.current}`);
      return;
    }

    // If we have an existing message and we're NOT replying to a new one, 
    // we can just edit it to save API calls, but the user usually prefers a new one at the bottom.
    // So we'll stick to delete/send for now to ensure visibility.

    const existingMsg = this.nowPlayingMessage;
    if (existingMsg && !interactionOrMessage) {
      this.nowPlayingMessage = null;
      try {
        await existingMsg.delete().catch(() => null);
      } catch (_) {}
    }

    try {
      const { buildNowPlaying } = require("./now-playing");
      const channel = discordClient.channels.cache.get(this.textChannelId) || 
                      await discordClient.channels.fetch(this.textChannelId).catch(() => null);
      
      if (channel) {
        const payload = buildNowPlaying(this);
        let newMsg;
        
        if (interactionOrMessage) {
          // Handle both Interaction and Message
          if (interactionOrMessage.editReply) {
            // Interaction
            newMsg = await interactionOrMessage.editReply(payload);
          } else {
            // Message
            newMsg = await interactionOrMessage.reply(payload).catch(() => channel.send(payload));
          }
        } else {
          newMsg = await channel.send(payload);
        }
        
        this.nowPlayingMessage = newMsg;
        console.log(`[music] Sent now playing message in channel ${this.textChannelId}`);
      } else {
        console.error(`[music] Could not find channel ${this.textChannelId} to send now playing`);
      }
    } catch (err) {
      console.error("[music] Error sending now playing message:", err);
    }
  }

  /** Start editing the now playing message periodically to move the slider */
  _startUpdateInterval() {
    this._clearUpdateInterval();
    this.updateInterval = setInterval(async () => {
      if (this.nowPlayingMessage && this.current && !this.paused) {
        try {
          const { buildNowPlaying } = require("./now-playing");
          const payload = buildNowPlaying(this);
          await this.nowPlayingMessage.edit(payload);
        } catch (_) {}
      }
    }, 5000);
  }

  /** Clear the periodic update interval */
  _clearUpdateInterval() {
    if (this.updateInterval) {
      clearInterval(this.updateInterval);
      this.updateInterval = null;
    }
  }

  /** Handle the end of a track. */
  async _handleTrackEnd() {
    await this._playNext();
  }

  /** Attempt to find and play a related track for autoplay. */
  async _handleAutoplay() {
    if (!this.previous) return false;

    try {
      let query = "";
      
      // Try to get user preferences from DB if possible
      if (db && this.previous.requesterId) {
        const recent = await db.getRecentUserTracks(this.previous.requesterId, 5);
        if (recent.length > 1) {
          // Pick a random track from recent history (but not the one that just finished)
          const candidates = recent.filter(t => t.uri !== this.previous.uri);
          if (candidates.length > 0) {
            const pick = candidates[Math.floor(Math.random() * candidates.length)];
            query = pick.author ? `${pick.author} ${pick.title}` : pick.title;
          }
        }
      }

      // Fallback: use current track's author/title to find something related
      if (!query) {
        query = `${this.previous.author} related`;
      }

      console.log(`[music] Autoplay triggered in ${this.guildId}. Query: ${query}`);
      
      const { resolve } = require("./track-resolver");
      const result = await resolve(query, "autoplay", "Kurumi Autoplay");
      
      if (result.tracks.length > 0) {
        // Avoid playing the exact same track again if possible
        const nextTrack = result.tracks.find(t => t.uri !== this.previous.uri) || result.tracks[0];
        
        // Notify about autoplay
        if (discordClient && this.textChannelId) {
          try {
            const channel = discordClient.channels.cache.get(this.textChannelId) || 
                            await discordClient.channels.fetch(this.textChannelId).catch(() => null);
            if (channel) {
              await channel.send(`✨ Autoplay: Queued **[${nextTrack.title}](${nextTrack.uri})** based on your preferences, Master~`).catch(() => null);
            }
          } catch (_) {}
        }

        await this.enqueue([nextTrack]);
        return true;
      }
    } catch (err) {
      console.error("[music] Autoplay error:", err);
    }
    return false;
  }

  _startIdleTimer() {
    this._clearIdleTimer();
    if (this.stay247) return;
    this.idleTimer = setTimeout(() => {
      console.log(`[music] Idle timeout — leaving guild ${this.guildId}`);
      this.disconnect().catch(console.error);
    }, IDLE_TIMEOUT_MS);
  }

  _clearIdleTimer() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }
}

// ──── Public API ────

/**
 * Get or create a guild queue.
 * @param {string} guildId
 * @param {string} textChannelId
 * @param {string} voiceChannelId
 * @returns {GuildQueue}
 */
function getOrCreate(guildId, textChannelId, voiceChannelId) {
  let q = queues.get(guildId);
  if (!q) {
    q = new GuildQueue(guildId, textChannelId, voiceChannelId);
    queues.set(guildId, q);
  } else {
    q.textChannelId = textChannelId;
    if (voiceChannelId) q.voiceChannelId = voiceChannelId;
  }
  return q;
}

/**
 * Get an existing queue for a guild.
 * @param {string} guildId
 * @returns {GuildQueue | undefined}
 */
function get(guildId) {
  return queues.get(guildId);
}

/**
 * Check if a guild has an active queue.
 * @param {string} guildId
 * @returns {boolean}
 */
function has(guildId) {
  return queues.has(guildId);
}

/**
 * Delete a guild's queue.
 * @param {string} guildId
 */
function remove(guildId) {
  const q = queues.get(guildId);
  if (q) q.disconnect().catch(() => {});
  queues.delete(guildId);
}

/** Get all active queues. */
function getAll() {
  return queues;
}

module.exports = {
  getOrCreate,
  get,
  has,
  remove,
  getAll,
  setClient,
  setDb,
  setVoiceHandoff,
  GuildQueue,
  LOOP,
  LOOP_LABELS,
};
