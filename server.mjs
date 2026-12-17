import { createServer } from "node:http";
import { randomBytes, randomUUID, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const scrypt = promisify(scryptCallback);
const root = resolve(fileURLToPath(new URL(".", import.meta.url)));
const ADMIN_NAME = "garikthegamerxd";
const ADMIN_ID = "120781";
const SESSION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_BODY_BYTES = 16 * 1024;
const HISTORY_LIMIT = 200;
const DEFAULT_ICE_SERVERS = [{ urls: "stun:stun.l.google.com:19302" }];
const MIME_TYPES = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
};
const STATIC_FILES = new Set(["index.html", "styles.css", "app.js"]);
const INITIAL_CHANNELS = [
  { id: "general", name: "general", description: "The place for everything and everyone.", createdAt: new Date().toISOString() },
  { id: "introductions", name: "introductions", description: "Say hello and tell us a little about yourself!", createdAt: new Date().toISOString() },
  { id: "share-stuff", name: "share-stuff", description: "Show the community what you have been making.", createdAt: new Date().toISOString() },
];

function publicUser(user, onlineIds) {
  return {
    id: user.id,
    username: user.username,
    role: user.role,
    createdAt: user.createdAt,
    online: onlineIds.has(user.id),
    banned: Boolean(user.banned),
    kicked: Boolean(user.kicked),
    voiceMuted: Boolean(user.voiceMuted),
  };
}

function parseCookies(header = "") {
  return Object.fromEntries(header.split(";").map((part) => {
    const [key, ...rest] = part.trim().split("=");
    return [key, rest.join("=")];
  }).filter(([key]) => key));
}

function json(response, status, value, headers = {}) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers });
  response.end(JSON.stringify(value));
}

function fail(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function normalizeUsername(value) {
  return typeof value === "string" ? value.trim() : "";
}

function passwordDigest(password, salt) {
  return scrypt(password, salt, 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
}

async function hashPassword(password) {
  const salt = randomBytes(16).toString("hex");
  const digest = await passwordDigest(password, salt);
  return { passwordSalt: salt, passwordHash: digest.toString("hex") };
}

async function verifyPassword(password, account) {
  const salt = account?.passwordSalt || "fanny-chat-unknown-account-salt";
  const expectedHex = account?.passwordHash || "0".repeat(128);
  const actual = await passwordDigest(password, salt);
  const expected = Buffer.from(expectedHex, "hex");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export async function createFannyServer({
  dataDir = process.env.DATA_DIR ? resolve(process.env.DATA_DIR) : resolve(root, "data"),
  adminPassword = process.env.ADMIN_PASSWORD || "",
  secureCookies = process.env.NODE_ENV === "production",
  iceServers = process.env.ICE_SERVERS_JSON || "",
  trustProxy = process.env.TRUST_PROXY === "1",
} = {}) {
  const dataFile = resolve(dataDir, "fanny-chat.json");
  await mkdir(dataDir, { recursive: true });
  let data;
  try {
    data = JSON.parse(await readFile(dataFile, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    data = { version: 1, users: [], channels: INITIAL_CHANNELS, messages: [] };
  }
  data.users ||= [];
  data.channels ||= INITIAL_CHANNELS;
  data.messages ||= [];
  data.conversations ||= [];
  let configuredIceServers = DEFAULT_ICE_SERVERS;
  if (iceServers) {
    configuredIceServers = typeof iceServers === "string" ? JSON.parse(iceServers) : iceServers;
    if (!Array.isArray(configuredIceServers) || configuredIceServers.length === 0 ||
        configuredIceServers.some((server) => !server || typeof server.urls !== "string" && !Array.isArray(server.urls))) {
      throw new Error("ICE_SERVERS_JSON must be a non-empty JSON array of ICE server objects.");
    }
  }

  let saveQueue = Promise.resolve();
  function save() {
    const writeState = async () => {
      const temporaryFile = `${dataFile}.${process.pid}.tmp`;
      await writeFile(temporaryFile, JSON.stringify(data), { mode: 0o600 });
      await rename(temporaryFile, dataFile);
    };
    saveQueue = saveQueue.then(writeState, writeState);
    return saveQueue;
  }

  const sessions = new Map();
  const eventStreams = new Map();
  const calls = new Map();
  const authAttempts = new Map();

  if (adminPassword) {
    if (adminPassword.length < 12) throw new Error("ADMIN_PASSWORD must contain at least 12 characters.");
    let admin = data.users.find((account) => account.id === ADMIN_ID || account.username.toLowerCase() === ADMIN_NAME);
    if (admin && (admin.id !== ADMIN_ID || admin.username.toLowerCase() !== ADMIN_NAME)) {
      throw new Error("The reserved admin username and ID are already assigned to different accounts.");
    }
    if (!admin) {
      admin = { id: ADMIN_ID, username: ADMIN_NAME, role: "admin", createdAt: new Date().toISOString(), banned: false, kicked: false, voiceMuted: false };
      data.users.push(admin);
    }
    Object.assign(admin, await hashPassword(adminPassword), { role: "admin", banned: false, kicked: false });
    await save();
  } else if (!data.users.some((account) => account.id === ADMIN_ID && account.username.toLowerCase() === ADMIN_NAME)) {
    console.warn("Admin account is not configured. Set ADMIN_PASSWORD (12+ characters) to provision it.");
  }

  const onlineIds = () => new Set([...eventStreams].filter(([, streams]) => streams.size > 0).map(([id]) => id));
  function sendToUser(userId, event) {
    for (const stream of eventStreams.get(userId) || []) stream.write(`data: ${JSON.stringify(event)}\n\n`);
  }
  function broadcast(event) {
    for (const streams of eventStreams.values()) {
      for (const stream of streams) stream.write(`data: ${JSON.stringify(event)}\n\n`);
    }
  }
  function endUserStreams(userId) {
    for (const stream of eventStreams.get(userId) || []) stream.end();
    eventStreams.delete(userId);
  }
  function revokeSessions(userId) {
    for (const [token, session] of sessions) if (session.userId === userId) sessions.delete(token);
  }
  function getUserById(id) {
    return data.users.find((account) => account.id === id);
  }
  function getSession(request) {
    const token = parseCookies(request.headers.cookie).fanny_session;
    const session = sessions.get(token);
    if (!session) return null;
    if (session.expiresAt <= Date.now()) {
      sessions.delete(token);
      return null;
    }
    const account = getUserById(session.userId);
    return account && !account.banned && !account.kicked ? { token, account, expiresAt: session.expiresAt } : null;
  }
  function requireUser(request) {
    const session = getSession(request);
    if (!session) throw fail(401, "Please log in to continue.");
    return session;
  }
  function requireAdmin(request) {
    const session = requireUser(request);
    if (session.account.role !== "admin") throw fail(403, "Administrator access is required.");
    return session;
  }
  function createSession(response, account) {
    const token = randomBytes(32).toString("base64url");
    sessions.set(token, { userId: account.id, expiresAt: Date.now() + SESSION_MS });
    const secure = secureCookies ? "; Secure" : "";
    response.setHeader("Set-Cookie", `fanny_session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_MS / 1000}${secure}`);
  }
  async function body(request) {
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) throw fail(413, "Request body is too large.");
      chunks.push(chunk);
    }
    if (!chunks.length) return {};
    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      throw fail(400, "Request body must be valid JSON.");
    }
  }
  function checkOrigin(request) {
    const origin = request.headers.origin;
    if (!origin) return;
    try {
      if (new URL(origin).host !== request.headers.host) throw fail(403, "Request origin was rejected.");
    } catch (error) {
      if (error.status) throw error;
      throw fail(403, "Request origin was rejected.");
    }
  }
  function authRateLimit(request) {
    const now = Date.now();
    const forwardedFor = request.headers["x-forwarded-for"];
    const ip = trustProxy && typeof forwardedFor === "string"
      ? forwardedFor.split(",")[0].trim()
      : request.socket.remoteAddress || "unknown";
    const recent = (authAttempts.get(ip) || []).filter((time) => now - time < 60_000);
    if (recent.length >= 12) throw fail(429, "Too many sign-in attempts. Please wait a minute and try again.");
    recent.push(now);
    authAttempts.set(ip, recent);
  }
  function closeCallsFor(userId) {
    for (const [callId, call] of calls) {
      if (call.callerId === userId || call.calleeId === userId) {
        sendToUser(call.callerId === userId ? call.calleeId : call.callerId, { type: "call-ended", callId });
        calls.delete(callId);
      }
    }
  }

  async function handleApi(request, response, url) {
    const path = url.pathname;
    const method = request.method;
    if (!["GET", "HEAD", "OPTIONS"].includes(method)) checkOrigin(request);

    if (method === "GET" && path === "/api/me") {
      const session = getSession(request);
      return json(response, 200, { user: session ? publicUser(session.account, onlineIds()) : null });
    }
    if (method === "GET" && path === "/api/health") {
      return json(response, 200, { status: "ok" });
    }
    if (method === "POST" && path === "/api/signup") {
      authRateLimit(request);
      const input = await body(request);
      const username = normalizeUsername(input.username);
      const password = typeof input.password === "string" ? input.password : "";
      if (!/^[a-zA-Z0-9_]{3,24}$/.test(username)) throw fail(400, "Username must be 3–24 letters, numbers, or underscores.");
      if (username.toLowerCase() === ADMIN_NAME) throw fail(400, "That username is reserved.");
      if (password.length < 10 || password.length > 128) throw fail(400, "Password must be 10–128 characters.");
      if (data.users.some((account) => account.username.toLowerCase() === username.toLowerCase())) throw fail(409, "That username is already taken.");
      const credentials = await hashPassword(password);
      if (data.users.some((account) => account.username.toLowerCase() === username.toLowerCase())) throw fail(409, "That username is already taken.");
      let id;
      do { id = String(100000 + randomBytes(4).readUInt32BE(0) % 900000); }
      while (id === ADMIN_ID || data.users.some((account) => account.id === id));
      const account = {
        id, username, role: "member", createdAt: new Date().toISOString(), banned: false, kicked: false, voiceMuted: false,
        ...credentials,
      };
      data.users.push(account);
      await save();
      createSession(response, account);
      broadcast({ type: "member-joined", user: publicUser(account, onlineIds()) });
      return json(response, 201, { user: publicUser(account, onlineIds()) });
    }
    if (method === "POST" && path === "/api/login") {
      authRateLimit(request);
      const input = await body(request);
      const username = normalizeUsername(input.username);
      const id = typeof input.id === "string" ? input.id : "";
      const password = typeof input.password === "string" ? input.password : "";
      if (password.length > 128) throw fail(400, "Password must be 128 characters or fewer.");
      const account = data.users.find((item) => item.username.toLowerCase() === username.toLowerCase() && item.id === id);
      const passwordValid = await verifyPassword(password, account);
      if (!account || !passwordValid || account.banned || account.kicked) throw fail(401, "Username, user ID, or password is incorrect.");
      createSession(response, account);
      return json(response, 200, { user: publicUser(account, onlineIds()) });
    }
    if (method === "POST" && path === "/api/logout") {
      const session = getSession(request);
      if (session) {
        sessions.delete(session.token);
        endUserStreams(session.account.id);
        closeCallsFor(session.account.id);
      }
      return json(response, 200, { ok: true }, { "Set-Cookie": "fanny_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0" });
    }
    if (method === "GET" && path === "/api/events") {
      const session = requireUser(request);
      const { account } = session;
      response.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      response.write(`data: ${JSON.stringify({ type: "connected" })}\n\n`);
      const streams = eventStreams.get(account.id) || new Set();
      streams.add(response);
      eventStreams.set(account.id, streams);
      if (streams.size === 1) broadcast({ type: "presence", userId: account.id, online: true });
      const heartbeat = setInterval(() => response.write(": heartbeat\n\n"), 25_000);
      const expiry = setTimeout(() => response.end(), session.expiresAt - Date.now());
      response.on("close", () => {
        clearInterval(heartbeat);
        clearTimeout(expiry);
        streams.delete(response);
        if (streams.size === 0) {
          eventStreams.delete(account.id);
          broadcast({ type: "presence", userId: account.id, online: false });
          closeCallsFor(account.id);
        }
      });
      return;
    }
    if (method === "GET" && path === "/api/state") {
      const { account } = requireUser(request);
      const members = data.users.filter((item) => !item.banned && !item.kicked);
      const dmId = url.searchParams.get("dm") || "";
      const channelId = dmId ? null : url.searchParams.get("channel") || data.channels[0]?.id;
      if (dmId && !data.conversations.some((item) => item.id === dmId && item.userIds.includes(account.id))) throw fail(404, "Conversation not found.");
      if (!dmId && !data.channels.some((item) => item.id === channelId)) throw fail(404, "Channel not found.");
      const dms = data.conversations.filter((item) => item.userIds.includes(account.id)).map((item) => {
        const peer = getUserById(item.userIds.find((userId) => userId !== account.id));
        return { id: item.id, user: peer && !peer.banned && !peer.kicked ? publicUser(peer, onlineIds()) : null };
      }).filter((item) => item.user);
      const messages = data.messages.filter((item) => dmId ? item.dmId === dmId : item.channelId === channelId).slice(-HISTORY_LIMIT);
      return json(response, 200, {
        me: publicUser(account, onlineIds()),
        channels: data.channels,
        channelId,
        dmId: dmId || null,
        dms,
        messages,
        members: members.map((item) => publicUser(item, onlineIds())),
        iceServers: configuredIceServers,
      });
    }
    if (method === "POST" && path === "/api/dms") {
      const { account } = requireUser(request);
      const input = await body(request);
      const peer = getUserById(typeof input.userId === "string" ? input.userId : "");
      if (!peer || peer.banned || peer.kicked) throw fail(404, "That user is not available.");
      if (peer.id === account.id) throw fail(400, "You cannot message yourself.");
      let conversation = data.conversations.find((item) => item.userIds.includes(account.id) && item.userIds.includes(peer.id));
      if (!conversation) {
        conversation = { id: randomUUID(), userIds: [account.id, peer.id], createdAt: new Date().toISOString() };
        data.conversations.push(conversation);
        await save();
      }
      const result = { id: conversation.id, user: publicUser(peer, onlineIds()) };
      sendToUser(account.id, { type: "dm-created", conversation: result });
      sendToUser(peer.id, { type: "dm-created", conversation: { id: conversation.id, user: publicUser(account, onlineIds()) } });
      return json(response, 200, { conversation: result });
    }
    if (method === "POST" && path === "/api/channels") {
      const { account } = requireUser(request);
      const input = await body(request);
      const name = typeof input.name === "string" ? input.name.trim().toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "") : "";
      const description = typeof input.description === "string" ? input.description.trim().slice(0, 100) : "";
      if (!/^[a-z0-9](?:[a-z0-9-]{0,28}[a-z0-9])?$/.test(name)) throw fail(400, "Channel names must be 1–30 letters, numbers, or hyphens.");
      if (data.channels.some((item) => item.name === name)) throw fail(409, "A channel with that name already exists.");
      const channel = { id: randomUUID(), name, description: description || "A new place to chat.", createdAt: new Date().toISOString(), createdBy: account.id };
      data.channels.push(channel);
      await save();
      broadcast({ type: "channel-created", channel });
      return json(response, 201, { channel });
    }
    if (method === "POST" && path === "/api/messages") {
      const { account } = requireUser(request);
      const input = await body(request);
      const channelId = typeof input.channelId === "string" ? input.channelId : "";
      const text = typeof input.text === "string" ? input.text.trim() : "";
      const dmId = typeof input.dmId === "string" ? input.dmId : "";
      if (dmId) {
        if (!data.conversations.some((item) => item.id === dmId && item.userIds.includes(account.id))) throw fail(404, "Conversation not found.");
      } else if (!data.channels.some((item) => item.id === channelId)) throw fail(404, "Channel not found.");
      if (!text || text.length > 2000) throw fail(400, "Messages must contain 1–2,000 characters.");
      const message = {
        id: randomUUID(), channelId: dmId ? undefined : channelId, dmId: dmId || undefined, userId: account.id, username: account.username,
        text, createdAt: new Date().toISOString(),
      };
      data.messages.push(message);
      if (data.messages.length > data.channels.length * HISTORY_LIMIT * 2) {
        const conversationIds = [...data.channels.map((channel) => ["channelId", channel.id]), ...data.conversations.map((conversation) => ["dmId", conversation.id])];
        const keep = new Set(conversationIds.flatMap(([key, id]) =>
          data.messages.filter((item) => item[key] === id).slice(-HISTORY_LIMIT).map((item) => item.id)));
        data.messages = data.messages.filter((item) => keep.has(item.id));
      }
      await save();
      if (dmId) {
        const conversation = data.conversations.find((item) => item.id === dmId);
        for (const userId of conversation.userIds) sendToUser(userId, { type: "message", message });
      } else {
        broadcast({ type: "message", message });
      }
      return json(response, 201, { message });
    }
    if (method === "GET" && path === "/api/admin/users") {
      requireAdmin(request);
      return json(response, 200, { users: data.users.map((account) => publicUser(account, onlineIds())) });
    }
    if (method === "POST" && path === "/api/admin/moderation") {
      const { account: actor } = requireAdmin(request);
      const input = await body(request);
      const target = getUserById(typeof input.userId === "string" ? input.userId : "");
      const action = input.action;
      if (!target) throw fail(404, "User not found.");
      if (target.id === actor.id) throw fail(400, "You cannot moderate your own admin account.");
      if (!["ban", "kick", "mute", "restore"].includes(action)) throw fail(400, "Unknown moderation action.");
      if (action === "ban") {
        target.banned = !target.banned;
        if (target.banned) {
          revokeSessions(target.id);
          sendToUser(target.id, { type: "moderated", action: "ban" });
          endUserStreams(target.id);
          closeCallsFor(target.id);
        }
      } else if (action === "kick") {
        target.kicked = !target.kicked;
        if (target.kicked) {
          revokeSessions(target.id);
          sendToUser(target.id, { type: "moderated", action: "kick" });
          endUserStreams(target.id);
          closeCallsFor(target.id);
        }
      } else if (action === "mute") {
        target.voiceMuted = !target.voiceMuted;
        if (target.voiceMuted) {
          sendToUser(target.id, { type: "voice-muted" });
          closeCallsFor(target.id);
        }
      } else {
        target.banned = false;
        target.kicked = false;
      }
      await save();
      const user = publicUser(target, onlineIds());
      broadcast({ type: "member-updated", user });
      return json(response, 200, { user });
    }
    if (method === "POST" && path === "/api/calls") {
      const { account: caller } = requireUser(request);
      const input = await body(request);
      const callee = getUserById(typeof input.userId === "string" ? input.userId : "");
      if (!callee || callee.banned || callee.kicked) throw fail(404, "That user is not available.");
      if (callee.id === caller.id) throw fail(400, "You cannot call yourself.");
      if (!onlineIds().has(callee.id)) throw fail(409, "That user is offline.");
      if (callee.voiceMuted) throw fail(403, "That user is muted in voice chat.");
      if ([...calls.values()].some((call) => call.callerId === caller.id || call.calleeId === caller.id || call.callerId === callee.id || call.calleeId === callee.id)) {
        throw fail(409, "One of you is already in a call.");
      }
      const call = { id: randomUUID(), callerId: caller.id, calleeId: callee.id, status: "ringing", createdAt: Date.now() };
      calls.set(call.id, call);
      const timeout = setTimeout(() => {
        if (!calls.delete(call.id)) return;
        sendToUser(caller.id, { type: "call-ended", callId: call.id, reason: "No answer" });
        sendToUser(callee.id, { type: "call-ended", callId: call.id, reason: "No answer" });
      }, 45_000);
      timeout.unref();
      sendToUser(callee.id, {
        type: "incoming-call", callId: call.id,
        caller: { id: caller.id, username: caller.username },
      });
      return json(response, 201, { callId: call.id, user: { id: callee.id, username: callee.username } });
    }
    const callSignal = path.match(/^\/api\/calls\/([a-f0-9-]+)\/signal$/);
    if (method === "POST" && callSignal) {
      const { account } = requireUser(request);
      const call = calls.get(callSignal[1]);
      if (!call || ![call.callerId, call.calleeId].includes(account.id)) throw fail(404, "Call not found.");
      if (account.voiceMuted) throw fail(403, "You are muted in voice chat.");
      const input = await body(request);
      const type = input.type;
      if (!["accept", "decline", "offer", "answer", "ice", "hangup"].includes(type)) throw fail(400, "Unknown call signal.");
      if (call.status === "ringing" && type !== "accept" && type !== "decline" && type !== "hangup") throw fail(409, "The call has not been accepted yet.");
      if (type === "accept" && account.id !== call.calleeId) throw fail(403, "Only the person being called can accept.");
      if (type === "accept") call.status = "active";
      const peerId = call.callerId === account.id ? call.calleeId : call.callerId;
      sendToUser(peerId, {
        type: "call-signal", callId: call.id, signal: type,
        payload: input.payload,
        from: { id: account.id, username: account.username },
      });
      if (type === "decline" || type === "hangup") calls.delete(call.id);
      return json(response, 200, { ok: true });
    }

    throw fail(404, "API route not found.");
  }

  async function handle(request, response) {
    try {
      const url = new URL(request.url || "/", "http://localhost");
      if (url.pathname.startsWith("/api/")) {
        if (request.method === "OPTIONS") {
          response.writeHead(204, { Allow: "GET, HEAD, POST, OPTIONS" }).end();
          return;
        }
        await handleApi(request, response, url);
        return;
      }
      if (!["GET", "HEAD"].includes(request.method)) {
        response.writeHead(405, { Allow: "GET, HEAD" }).end("Method not allowed");
        return;
      }
      let pathname;
      try {
        pathname = decodeURIComponent(url.pathname);
      } catch {
        response.writeHead(400).end("Bad request");
        return;
      }
      const requested = pathname === "/" ? "index.html" : pathname.slice(1);
      if (!STATIC_FILES.has(requested)) {
        response.writeHead(404).end("Not found");
        return;
      }
      const file = resolve(root, requested);
      const content = await readFile(file);
      response.writeHead(200, {
        "Content-Type": MIME_TYPES[extname(file)] || "application/octet-stream",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "strict-origin-when-cross-origin",
        "X-Frame-Options": "DENY",
      });
      response.end(request.method === "HEAD" ? undefined : content);
    } catch (error) {
      if (response.headersSent) {
        response.end();
        return;
      }
      if (error.code === "ENOENT" || error.code === "EISDIR") {
        response.writeHead(404).end("Not found");
        return;
      }
      if (error.status) {
        json(response, error.status, { error: error.message });
        return;
      }
      console.error("Request failed:", error);
      json(response, 500, { error: "Internal server error." });
    }
  }

  const server = createServer(handle);
  return {
    server,
    async listen(port = Number(process.env.PORT || 4173), host = process.env.HOST || "0.0.0.0") {
      await new Promise((resolveListen, reject) => {
        server.once("error", reject);
        server.listen(port, host, resolveListen);
      });
      return server.address();
    },
    async close() {
      for (const streams of eventStreams.values()) for (const stream of streams) stream.end();
      server.closeAllConnections();
      await new Promise((resolveClose, reject) => server.close((error) => error ? reject(error) : resolveClose()));
      await saveQueue;
    },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const application = await createFannyServer();
    const address = await application.listen();
    console.log(`Fanny Chat server listening on ${typeof address === "object" ? `http://${address.address}:${address.port}` : address}`);
    for (const signal of ["SIGINT", "SIGTERM"]) {
      process.once(signal, async () => {
        await application.close();
        process.exit(0);
      });
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
