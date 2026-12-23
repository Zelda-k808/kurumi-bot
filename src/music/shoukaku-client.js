/* ───────────── Shoukaku Client — Lavalink connection manager ───────────── */

const { once } = require("events");
const { Shoukaku, Connectors, Connection } = require("shoukaku");

const LAVALINK_HOST = (process.env.LAVALINK_HOST || "127.0.0.1").trim();
const LAVALINK_PORT = parseInt(process.env.LAVALINK_PORT, 10) || 2333;
const LAVALINK_PASS = (process.env.LAVALINK_PASSWORD || "kurumi-music-2024").trim();
const LAVALINK_SECURE = (process.env.LAVALINK_SECURE || "").trim().toLowerCase() === "true";
const LAVALINK_NAME = "Kurumi-Lavalink";

/** @type {Shoukaku | null} */
let shoukaku = null;

/**
 * Discord.js 14 sends voice packets through @discordjs/ws. Fall back to the
 * first available shard if the requested id is missing so opcode 4 is never dropped.
 */
class DiscordJSConnector extends Connectors.DiscordJS {
  sendPacket(shardId, payload) {
    const shards = this.client.ws?.shards;
    const shard = shards?.get(shardId) || shards?.first();
    if (!shard) {
      console.warn(`[music] no gateway shard for voice packet (wanted ${shardId}, size=${shards?.size ?? 0})`);
      return;
    }
    return shard.send(payload);
  }

  listen(nodes) {
    let started = false;
    const start = () => {
      if (started) return;
      started = true;
      this.ready(nodes);
    };
    if (this.client.readyTimestamp) start();
    else {
      this.client.once("clientReady", start);
      this.client.once("ready", start);
    }
    this.client.on("raw", (packet) => this.raw(packet));
  }
}

/**
 * Shoukaku's Connection.connect() sends the voice opcode before it listens for
 * VOICE_SERVER_UPDATE. If Discord already has the bot in the channel, those
 * packets can fire first and the 15s waiter never sees them.
 */
if (!Connection.prototype.__kurumiConnectPatched) {
  Connection.prototype.__kurumiConnectPatched = true;
  Connection.prototype.connect = async function connectAfterListen() {
    if (this.state === 0 || this.state === 1) return;
    this.state = 0;
    const controller = new AbortController();
    const timeoutMs = (this.manager.options.voiceConnectionTimeout || 15) * 1000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const pending = once(this, "connectionUpdate", { signal: controller.signal });
    this.sendVoiceUpdate();
    this.debug(`[Voice] -> [Discord] : Requesting Connection | Guild: ${this.guildId}`);
    try {
      const [status] = await pending;
      if (status !== 0) {
        if (status === 1) throw new Error("The voice connection is not established due to missing session id");
        if (status === 2) throw new Error("The voice connection is not established due to missing connection endpoint");
        throw new Error(`The voice connection is not established (status=${status})`);
      }
      this.state = 1;
    } catch (e) {
      this.debug(`[Voice] </- [Discord] : Request Connection Failed | Guild: ${this.guildId}`);
      if (e.name === "AbortError") {
        throw new Error(`The voice connection is not established in ${this.manager.options.voiceConnectionTimeout} seconds`);
      }
      throw e;
    } finally {
      clearTimeout(timer);
    }
  };

  const origSetServerUpdate = Connection.prototype.setServerUpdate;
  Connection.prototype.setServerUpdate = function setServerUpdateBuffered(data) {
    if (!this.sessionId && data?.endpoint) {
      this.__pendingServerUpdate = data;
      this.debug(`[Voice] <- [Discord] : Server Update buffered (no session yet) | Guild: ${this.guildId}`);
      return;
    }
    return origSetServerUpdate.call(this, data);
  };

  const origSetStateUpdate = Connection.prototype.setStateUpdate;
  Connection.prototype.setStateUpdate = function setStateUpdateThenFlush(data) {
    origSetStateUpdate.call(this, data);
    if (this.sessionId && this.__pendingServerUpdate) {
      const pending = this.__pendingServerUpdate;
      this.__pendingServerUpdate = null;
      origSetServerUpdate.call(this, pending);
    }
  };
}

/**
 * Initialize Shoukaku and connect to Lavalink node(s).
 * Must be called before client.login() so the connector can catch clientReady.
 * @param {import("discord.js").Client} client
 * @returns {Shoukaku}
 */
function init(client) {
  if (shoukaku) return shoukaku;

  const nodes = [{
    name: LAVALINK_NAME,
    url: `${LAVALINK_HOST}:${LAVALINK_PORT}`,
    auth: LAVALINK_PASS,
    secure: LAVALINK_SECURE,
  }];

  shoukaku = new Shoukaku(new DiscordJSConnector(client), nodes, {
    moveOnDisconnect: true,
    resume: true,
    reconnectTries: 10,
    reconnectInterval: 5,
    restTimeout: 60,
    voiceConnectionTimeout: 45,
  });

  shoukaku.on("ready", (name, reconnected) => {
    console.log(`[music] ✓ Lavalink node "${name}" is ready (reconnected=${reconnected})`);
  });

  shoukaku.on("debug", (_name, info) => {
    if (typeof info === "string" && info.includes("[Voice]")) {
      console.log(`[music] ${info}`);
    }
  });

  shoukaku.on("error", (name, error) => {
    console.error(`[music] Lavalink node "${name}" error:`, error?.message || error);
  });

  shoukaku.on("close", (name, code, reason) => {
    console.warn(`[music] Lavalink node "${name}" closed (code=${code}, reason=${reason})`);
  });

  shoukaku.on("disconnect", (name, players, moved) => {
    console.warn(`[music] Lavalink node "${name}" disconnected (players=${players.size}, moved=${moved})`);
  });

  shoukaku.on("raw", (name, json) => {
    if (json?.op === "ready") {
      console.log(`[music] Lavalink raw ready event from "${name}":`, JSON.stringify(json));
    }
  });

  // Debug: log node states after a delay
  setTimeout(() => {
    if (!shoukaku) return;
    for (const [name, node] of shoukaku.nodes) {
      const stateNames = { 0: "CONNECTING", 1: "CONNECTED", 2: "DISCONNECTING", 3: "DISCONNECTED" };
      console.log(`[music] Node "${name}" state: ${stateNames[node.state] || node.state} (${node.state})`);
    }
  }, 5000);

  return shoukaku;
}

/**
 * Get the Shoukaku instance (must call init() first).
 * @returns {Shoukaku}
 */
function getShoukaku() {
  if (!shoukaku) throw new Error("[music] Shoukaku not initialized — call init(client) first");
  return shoukaku;
}

/**
 * Get an ideal Lavalink node for a new player.
 * @returns {import("shoukaku").Node}
 */
function getNode() {
  const sk = getShoukaku();
  const node = sk.options?.nodeResolver?.(sk.nodes) ?? sk.nodes.values().next().value;
  if (!node) throw new Error("[music] No Lavalink nodes available");
  return node;
}

/**
 * Check if Lavalink is connected and ready.
 * @returns {boolean}
 */
function isReady() {
  if (!shoukaku) return false;
  for (const node of shoukaku.nodes.values()) {
    if (node.state === 1) return true; // CONNECTED
  }
  return false;
}

module.exports = { init, getShoukaku, getNode, isReady };
