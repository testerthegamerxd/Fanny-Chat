import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { createFannyServer } from "../server.mjs";

const adminPassword = "fanny-chat-admin-test-password";
let dataDir;
let application;
let baseUrl;

async function startServer() {
  application = await createFannyServer({ dataDir, adminPassword });
  const address = await application.listen(0, "127.0.0.1");
  baseUrl = `http://127.0.0.1:${address.port}`;
}

async function request(path, { method = "GET", body, cookie } = {}) {
  const headers = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (cookie) headers.Cookie = cookie;
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const result = response.status === 204 ? {} :
    response.headers.get("content-type")?.includes("application/json") ? await response.json() : await response.text();
  return { response, result, cookie: response.headers.get("set-cookie")?.split(";")[0] };
}

async function signup(username, password = "member-test-password") {
  const { response, result, cookie } = await request("/api/signup", {
    method: "POST",
    body: { username, password },
  });
  assert.equal(response.status, 201, JSON.stringify(result));
  return { user: result.user, cookie };
}

async function login(username, id, password, expectedStatus = 200) {
  const { response, result, cookie } = await request("/api/login", {
    method: "POST",
    body: { username, id, password },
  });
  assert.equal(response.status, expectedStatus, JSON.stringify(result));
  return { user: result.user, cookie, result };
}

async function openEvents(cookie) {
  const response = await fetch(`${baseUrl}/api/events`, { headers: { Cookie: cookie } });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  async function nextEvent() {
    while (true) {
      const boundary = buffer.indexOf("\n\n");
      if (boundary >= 0) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const data = frame.split("\n").find((line) => line.startsWith("data: "));
        if (data) return JSON.parse(data.slice(6));
        continue;
      }
      const { value, done } = await reader.read();
      if (done) return null;
      buffer += decoder.decode(value, { stream: true });
    }
  }
  async function waitFor(predicate) {
    const timeout = setTimeout(() => { void reader.cancel(); }, 4000);
    try {
      while (true) {
        const event = await nextEvent();
        if (!event) throw new Error("The event stream closed before the expected event arrived.");
        if (predicate(event)) return event;
      }
    } finally {
      clearTimeout(timeout);
    }
  }
  return { nextEvent, waitFor, close: () => reader.cancel() };
}

before(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "fanny-chat-test-"));
  await startServer();
});

after(async () => {
  if (application) await application.close();
  if (dataDir) await rm(dataDir, { recursive: true, force: true });
});

test("accounts, shared channels, private DMs, admin moderation, and persistence", async () => {
  const health = await request("/api/health");
  assert.equal(health.response.status, 200);
  assert.equal(health.result.status, "ok");

  const anon = await request("/api/state");
  assert.equal(anon.response.status, 401);

  const reserved = await request("/api/signup", {
    method: "POST",
    body: { username: "garikthegamerxd", password: adminPassword },
  });
  assert.equal(reserved.response.status, 400);

  const alice = await signup("alice");
  const bob = await signup("bob");
  const carol = await signup("carol");
  assert.match(alice.user.id, /^\d{6}$/);
  assert.notEqual(alice.user.id, "120781");
  assert.equal("passwordHash" in alice.user, false);

  const wrongPassword = await login("alice", alice.user.id, "incorrect-password", 401);
  assert.match(wrongPassword.result.error, /incorrect/i);

  const createdChannel = await request("/api/channels", {
    method: "POST",
    cookie: alice.cookie,
    body: { name: "test-room", description: "Shared test channel" },
  });
  assert.equal(createdChannel.response.status, 201);
  const channelId = createdChannel.result.channel.id;
  const channelState = await request(`/api/state?channel=${channelId}`, { cookie: bob.cookie });
  assert.equal(channelState.response.status, 200);
  assert.ok(channelState.result.channels.some((channel) => channel.id === channelId));

  const posted = await request("/api/messages", {
    method: "POST",
    cookie: alice.cookie,
    body: { channelId, text: "Hello from Alice" },
  });
  assert.equal(posted.response.status, 201);
  const sharedState = await request(`/api/state?channel=${channelId}`, { cookie: bob.cookie });
  assert.equal(sharedState.result.messages[0].text, "Hello from Alice");

  const dm = await request("/api/dms", {
    method: "POST",
    cookie: alice.cookie,
    body: { userId: bob.user.id },
  });
  assert.equal(dm.response.status, 200);
  const dmId = dm.result.conversation.id;
  const privateMessage = await request("/api/messages", {
    method: "POST",
    cookie: alice.cookie,
    body: { dmId, text: "Private hello" },
  });
  assert.equal(privateMessage.response.status, 201);
  const bobDm = await request(`/api/state?dm=${dmId}`, { cookie: bob.cookie });
  assert.equal(bobDm.result.messages[0].text, "Private hello");
  const carolDm = await request(`/api/state?dm=${dmId}`, { cookie: carol.cookie });
  assert.equal(carolDm.response.status, 404);
  const carolPost = await request("/api/messages", {
    method: "POST",
    cookie: carol.cookie,
    body: { dmId, text: "Should not be allowed" },
  });
  assert.equal(carolPost.response.status, 404);

  const carolEvents = await openEvents(carol.cookie);
  await carolEvents.waitFor((event) => event.type === "connected");
  await carolEvents.waitFor((event) => event.type === "presence" && event.userId === carol.user.id);
  await request("/api/messages", {
    method: "POST",
    cookie: alice.cookie,
    body: { dmId, text: "Still private" },
  });
  const pendingDmEvent = carolEvents.nextEvent();
  const leakedDm = await Promise.race([
    pendingDmEvent,
    new Promise((resolve) => setTimeout(() => resolve(null), 150)),
  ]);
  assert.equal(leakedDm, null, "direct message events must not be broadcast to unrelated accounts");
  await carolEvents.close();
  await pendingDmEvent;

  const admin = await login("garikthegamerxd", "120781", adminPassword);
  assert.equal(admin.user.role, "admin");
  const deniedAdminPage = await request("/api/admin/users", { cookie: alice.cookie });
  assert.equal(deniedAdminPage.response.status, 403);
  const deniedModeration = await request("/api/admin/moderation", {
    method: "POST",
    cookie: alice.cookie,
    body: { userId: bob.user.id, action: "ban" },
  });
  assert.equal(deniedModeration.response.status, 403);
  const adminUsers = await request("/api/admin/users", { cookie: admin.cookie });
  assert.ok(adminUsers.result.users.some((account) => account.id === alice.user.id));
  const selfModeration = await request("/api/admin/moderation", {
    method: "POST",
    cookie: admin.cookie,
    body: { userId: admin.user.id, action: "ban" },
  });
  assert.equal(selfModeration.response.status, 400);

  const aliceEvents = await openEvents(alice.cookie);
  const bobEvents = await openEvents(bob.cookie);
  await aliceEvents.waitFor((event) => event.type === "connected");
  await bobEvents.waitFor((event) => event.type === "connected");
  const call = await request("/api/calls", {
    method: "POST",
    cookie: alice.cookie,
    body: { userId: bob.user.id },
  });
  assert.equal(call.response.status, 201);
  const incoming = await bobEvents.waitFor((event) => event.type === "incoming-call");
  assert.equal(incoming.callId, call.result.callId);
  const accept = await request(`/api/calls/${call.result.callId}/signal`, {
    method: "POST",
    cookie: bob.cookie,
    body: { type: "accept" },
  });
  assert.equal(accept.response.status, 200);
  await aliceEvents.waitFor((event) => event.type === "call-signal" && event.signal === "accept");
  await request(`/api/calls/${call.result.callId}/signal`, {
    method: "POST",
    cookie: alice.cookie,
    body: { type: "offer", payload: { type: "offer", sdp: "test-offer" } },
  });
  await bobEvents.waitFor((event) => event.type === "call-signal" && event.signal === "offer");
  await request(`/api/calls/${call.result.callId}/signal`, {
    method: "POST",
    cookie: bob.cookie,
    body: { type: "answer", payload: { type: "answer", sdp: "test-answer" } },
  });
  await aliceEvents.waitFor((event) => event.type === "call-signal" && event.signal === "answer");
  const unrelatedSignal = await request(`/api/calls/${call.result.callId}/signal`, {
    method: "POST",
    cookie: carol.cookie,
    body: { type: "hangup" },
  });
  assert.equal(unrelatedSignal.response.status, 404);
  await request(`/api/calls/${call.result.callId}/signal`, {
    method: "POST",
    cookie: alice.cookie,
    body: { type: "hangup" },
  });
  await bobEvents.waitFor((event) => event.type === "call-signal" && event.signal === "hangup");
  await aliceEvents.close();
  await bobEvents.close();

  const banned = await request("/api/admin/moderation", {
    method: "POST",
    cookie: admin.cookie,
    body: { userId: alice.user.id, action: "ban" },
  });
  assert.equal(banned.response.status, 200);
  assert.equal(banned.result.user.banned, true);
  await login("alice", alice.user.id, "member-test-password", 401);

  const restored = await request("/api/admin/moderation", {
    method: "POST",
    cookie: admin.cookie,
    body: { userId: alice.user.id, action: "restore" },
  });
  assert.equal(restored.result.user.banned, false);
  const kicked = await request("/api/admin/moderation", {
    method: "POST",
    cookie: admin.cookie,
    body: { userId: carol.user.id, action: "kick" },
  });
  assert.equal(kicked.result.user.kicked, true);
  await login("carol", carol.user.id, "member-test-password", 401);
  await request("/api/admin/moderation", {
    method: "POST",
    cookie: admin.cookie,
    body: { userId: carol.user.id, action: "restore" },
  });
  await login("carol", carol.user.id, "member-test-password");
  const muted = await request("/api/admin/moderation", {
    method: "POST",
    cookie: admin.cookie,
    body: { userId: bob.user.id, action: "mute" },
  });
  assert.equal(muted.result.user.voiceMuted, true);
  const unmuted = await request("/api/admin/moderation", {
    method: "POST",
    cookie: admin.cookie,
    body: { userId: bob.user.id, action: "mute" },
  });
  assert.equal(unmuted.result.user.voiceMuted, false);

  const xssText = `<img src=x onerror=alert(1)>`;
  const xssPost = await request("/api/messages", {
    method: "POST",
    cookie: bob.cookie,
    body: { channelId, text: xssText },
  });
  assert.equal(xssPost.response.status, 201);
  assert.equal(xssPost.result.message.text, xssText);
  const privateData = await request("/data/fanny-chat.json");
  assert.equal(privateData.response.status, 404);

  await application.close();
  await startServer();
  const persistedLogin = await login("alice", alice.user.id, "member-test-password");
  const persistedState = await request(`/api/state?channel=${channelId}`, { cookie: persistedLogin.cookie });
  assert.equal(persistedState.result.messages.length, 2);
});
