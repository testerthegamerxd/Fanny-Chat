const root = document.querySelector("#root");
const ADMIN_NAME = "garikthegamerxd";
const ADMIN_ID = "120781";
const ICE_SERVERS = [{ urls: "stun:stun.l.google.com:19302" }];

let user = null;
let state = null;
let authMode = "login";
let filterText = "";
let eventSource = null;
let toastTimer;
let activeCall = null;
let incomingCall = null;
let signalQueue = Promise.resolve();
const pendingCandidates = [];

function escapeHTML(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char]);
}

function initials(name) {
  return name.trim().slice(0, 1).toUpperCase() || "?";
}

function avatar(name, tag = initials(name), tone = "") {
  return `<div class="avatar ${escapeHTML(tone)}">${escapeHTML(tag)}</div>`;
}

async function api(path, options = {}) {
  const headers = new Headers(options.headers || {});
  if (options.body !== undefined) headers.set("Content-Type", "application/json");
  const response = await fetch(path, {
    method: options.method || "GET",
    credentials: "same-origin",
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  let result = {};
  if (response.status !== 204) {
    try {
      result = await response.json();
    } catch {
      throw new Error("The server returned an invalid response.");
    }
  }
  if (!response.ok) throw new Error(result.error || `Request failed (${response.status}).`);
  return result;
}

function showToast(message) {
  document.querySelector(".toast")?.remove();
  const toast = document.createElement("div");
  toast.className = "toast";
  toast.setAttribute("role", "status");
  toast.textContent = message;
  document.body.append(toast);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.remove(), 3500);
}

function renderAuth(error = "") {
  eventSource?.close();
  eventSource = null;
  const isSignup = authMode === "signup";
  root.innerHTML = `
    <div class="auth-shell">
      <section class="auth-art">
        <div class="brand"><span class="brand-mark"><svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M5 6.5A2.5 2.5 0 0 1 7.5 4h9A2.5 2.5 0 0 1 19 6.5v7a2.5 2.5 0 0 1-2.5 2.5H11l-4.5 3v-3.1A2.5 2.5 0 0 1 5 13.5v-7Z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M9 9h6M9 12h3" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg></span>Fanny Chat</div>
        <div class="hero-bubbles"><span class="bubble one">✦</span><span class="bubble two">☁</span><span class="bubble three">♡</span></div>
        <div class="hero-copy"><div class="eyebrow">A little more connected</div><h1>Your people,<br>your happy place.</h1><p>Good conversations, shared moments, and friendly faces — all in one cozy corner of the internet.</p></div>
        <div class="art-foot"><div class="online-dots"><span></span><span></span><span></span></div>Made for the little moments that bring us together</div>
      </section>
      <section class="auth-panel"><div class="auth-card">
        <div class="brand mobile-brand"><span class="brand-mark">✦</span>Fanny Chat</div>
        <h2>${isSignup ? "Create your account" : "Welcome back"}</h2>
        <p class="sub">${isSignup ? "Join the conversation. It only takes a moment." : "Your favorite people are just a message away."}</p>
        <div class="auth-tabs"><button type="button" class="auth-tab ${isSignup ? "" : "active"}" data-auth="login">Log in</button><button type="button" class="auth-tab ${isSignup ? "active" : ""}" data-auth="signup">Sign up</button></div>
        <form id="auth-form">
          <div class="field"><label for="username">Username</label><input id="username" name="username" autocomplete="username" placeholder="Your username" required maxlength="24"></div>
          ${isSignup ? "" : '<div class="field"><label for="user-id">User ID</label><input id="user-id" name="id" inputmode="numeric" placeholder="Your 6-digit user ID" required maxlength="6" pattern="[0-9]{6}" title="Enter your 6-digit user ID"></div>'}
          <div class="field"><label for="password">Password</label><input id="password" name="password" type="password" autocomplete="${isSignup ? "new-password" : "current-password"}" placeholder="${isSignup ? "At least 10 characters" : "Your password"}" required minlength="${isSignup ? "10" : "1"}" maxlength="128"></div>
          <div class="error-text" id="auth-error" aria-live="polite">${escapeHTML(error)}</div>
          <button class="primary-btn" type="submit">${isSignup ? "Create account →" : "Log in →"}</button>
        </form>
        <p class="auth-note">${isSignup ? "Your user ID will be assigned securely after sign-up." : `Admin sign-in: <strong>${ADMIN_NAME}</strong> · ID <strong>${ADMIN_ID}</strong> · server-configured password.`}<br>Use an HTTPS connection and a unique password.</p>
      </div></section>
    </div>`;
  root.querySelectorAll("[data-auth]").forEach((button) => button.addEventListener("click", () => {
    authMode = button.dataset.auth;
    renderAuth();
  }));
  root.querySelector("#auth-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const submit = event.currentTarget.querySelector("button[type=submit]");
    submit.disabled = true;
    try {
      const payload = {
        username: String(form.get("username")).trim(),
        password: String(form.get("password")),
      };
      if (isSignup) {
        const result = await api("/api/signup", { method: "POST", body: payload });
        await startSession(result.user, `Your account is ready! Your user ID is ${result.user.id}. Save it for next time.`);
      } else {
        payload.id = String(form.get("id")).trim();
        const result = await api("/api/login", { method: "POST", body: payload });
        await startSession(result.user);
      }
    } catch (requestError) {
      root.querySelector("#auth-error").textContent = requestError.message;
      submit.disabled = false;
    }
  });
}

async function startSession(sessionUser, welcomeMessage = "") {
  user = sessionUser;
  authMode = "login";
  filterText = "";
  try {
    await loadState("general");
  } catch (error) {
    user = null;
    renderAuth(error.message);
    return;
  }
  renderApp();
  connectEvents();
  if (welcomeMessage) showToast(welcomeMessage);
}

async function loadState(target = {}) {
  const query = typeof target === "string" ? `channel=${encodeURIComponent(target)}` :
    target.dmId ? `dm=${encodeURIComponent(target.dmId)}` :
      `channel=${encodeURIComponent(target.channelId || state?.channelId || "general")}`;
  state = await api(`/api/state?${query}`);
}

function connectEvents() {
  eventSource?.close();
  eventSource = new EventSource("/api/events");
  eventSource.onmessage = (event) => {
    try {
      handleEvent(JSON.parse(event.data));
    } catch (error) {
      console.error("Could not process a live chat event:", error);
    }
  };
}

function handleEvent(event) {
  if (event.type === "presence" || event.type === "member-joined" || event.type === "member-updated" || event.type === "channel-created" || event.type === "dm-created") {
    const active = state?.dmId ? { dmId: state.dmId } : { channelId: state?.channelId };
    void loadState(active).then(renderApp).catch((error) => showToast(error.message));
    return;
  }
  if (event.type === "message") {
    const message = event.message;
    if ((state.dmId && state.dmId === message.dmId) || (!state.dmId && state.channelId === message.channelId)) {
      if (!state.messages.some((item) => item.id === message.id)) state.messages.push(message);
      renderMessages();
    } else if (message.dmId || message.channelId) {
      showToast(message.dmId ? `New direct message from ${message.username}` : `New message from ${message.username}`);
    }
    return;
  }
  if (event.type === "incoming-call") {
    incomingCall = event;
    showIncomingCall();
    return;
  }
  if (event.type === "call-signal") {
    signalQueue = signalQueue.then(() => handleCallSignal(event)).catch((error) => {
      console.error("Call signaling failed:", error);
      showToast(error.message);
      void endCall("hangup", true);
    });
    return;
  }
  if (event.type === "call-ended") {
    if (activeCall?.callId === event.callId) void finishCall(event.reason || "Call ended", false);
    if (incomingCall?.callId === event.callId) {
      incomingCall = null;
      document.querySelector(".modal-backdrop")?.remove();
      showToast(event.reason || "Call ended.");
    }
    return;
  }
  if (event.type === "voice-muted") {
    activeCall?.stream.getAudioTracks().forEach((track) => { track.enabled = false; });
    showToast("An administrator muted your voice chat.");
    return;
  }
  if (event.type === "moderated") {
    void finishCall("Your account is no longer in this server.", false);
    user = null;
    state = null;
    renderAuth(event.action === "ban" ? "This account has been banned." : "This account has been removed from the server.");
  }
}

function renderApp() {
  if (!user || !state) return renderAuth();
  const admin = user.role === "admin";
  const channel = state.channels.find((item) => item.id === state.channelId);
  const activeDm = state.dms.find((item) => item.id === state.dmId);
  const activeName = activeDm?.user?.username || channel?.name || "general";
  const isDm = Boolean(state.dmId);
  const membersOnline = state.members.filter((member) => member.online && !member.banned && !member.kicked).length;
  root.innerHTML = `
    <div class="app-shell">
      <nav class="server-rail" aria-label="Servers">
        <button class="server-btn selected" title="Fanny Chat server" aria-label="Fanny Chat server">F</button>
        <span class="server-divider"></span>
        <button class="server-btn server-add" data-action="add-server" title="Add a server" aria-label="Add a server">+</button>
        <div class="rail-spacer"></div><button class="server-btn" data-action="help" title="Help" aria-label="Help">?</button>
      </nav>
      <aside class="sidebar" id="sidebar">
        <header class="server-header"><h2>Fanny Chat</h2><button class="icon-btn" data-action="server-menu" aria-label="Server menu">⌄</button></header>
        <div class="sidebar-scroll">
          <div class="section-title">Text channels <button class="mini-add" data-action="add-channel" aria-label="Add channel">+</button></div>
          ${state.channels.map((item) => `<button class="channel-item ${!isDm && state.channelId === item.id ? "active" : ""}" data-channel="${escapeHTML(item.id)}"><span class="channel-hash">#</span>${escapeHTML(item.name)}</button>`).join("")}
          ${admin ? '<button class="admin-entry sidebar-admin" data-action="admin">✦ &nbsp;Open admin panel</button>' : ""}
          <div class="section-title" style="margin-top:24px">Direct messages <button class="mini-add" data-action="new-message" aria-label="New message">+</button></div>
          ${state.dms.map((item) => `<button class="dm-item ${isDm && state.dmId === item.id ? "active" : ""}" data-dm="${escapeHTML(item.user.id)}">${avatar(item.user.username)}<span>${escapeHTML(item.user.username)}</span>${item.user.online ? '<span class="presence"></span>' : ""}</button>`).join("")}
          ${state.dms.length ? "" : '<p class="sidebar-empty">Start a conversation from the member list.</p>'}
        </div>
        <div class="sidebar-bottom"><div class="account-card">${avatar(user.username)}<div class="account-info"><strong>${escapeHTML(user.username)}</strong><span>${admin ? "Server admin" : `ID ${escapeHTML(user.id)}`}</span></div><button class="account-menu" data-action="profile" aria-label="Account options">···</button></div></div>
      </aside>
      <section class="chat-main">
        <header class="chat-header">
          <button class="header-icon mobile-menu" data-action="toggle-sidebar" aria-label="Toggle channels">☰</button>
          <div class="chat-heading"><h2>${isDm ? "@" : '<span class="channel-hash">#</span>'}${escapeHTML(activeName)}</h2><p>${isDm ? activeDm?.user?.online ? "Online now · direct message" : "Direct message" : escapeHTML(channel?.description || "")}</p></div>
          <div class="header-actions">
            <label class="search-box"><span>⌕</span><input id="search" aria-label="Search messages" placeholder="Search"></label>
            <button class="header-icon" data-action="voice" title="Start a voice call" aria-label="Start a voice call">♫</button>
            <button class="header-icon" data-action="members" title="Members" aria-label="Show members">♙</button>
            <button class="header-icon" data-action="notifications" title="Notifications" aria-label="Notifications">♧</button>
          </div>
        </header>
        <div class="messages" id="messages">
          <section class="welcome-card"><div class="welcome-icon">${isDm ? "♡" : "✦"}</div><h3>${isDm ? `Chat with ${escapeHTML(activeName)}` : `Welcome to #${escapeHTML(activeName)}!`}</h3><p>${isDm ? "This is a private conversation between you and this member." : `This is the beginning of the #${escapeHTML(activeName)} channel. Say hi and make yourself at home.`}</p></section>
          <div class="day-divider">MESSAGES</div><div id="message-list"></div>
        </div>
        <div class="composer-wrap"><form class="composer" id="message-form"><button type="button" data-action="attach" aria-label="Add an attachment">＋</button><input id="message-input" autocomplete="off" placeholder="Message ${isDm ? "@" : "#"}${escapeHTML(activeName)}" aria-label="Write a message"><button type="button" data-action="emoji" aria-label="Add emoji">☺</button><button class="send-btn" type="submit" aria-label="Send message">➤</button></form></div>
      </section>
      <aside class="rightbar"><header class="right-header"><h3>Members — ${state.members.length}</h3></header><div class="right-content">
        <div class="member-title">ONLINE — ${membersOnline}</div>
        ${state.members.filter((member) => member.online && !member.banned && !member.kicked).map(memberMarkup).join("") || '<div class="empty-members">No one else is online</div>'}
        <div class="member-title" style="margin-top:20px">OFFLINE</div>
        ${state.members.filter((member) => !member.online && !member.banned && !member.kicked).map(memberMarkup).join("")}
        ${admin ? `<button class="admin-entry" data-action="admin">✦ &nbsp;Open admin panel</button>` : ""}
        <section class="voice-card"><h4>♫ &nbsp;Voice calls</h4><p>Call an online member from the list. Your browser will ask to use your microphone.</p><button class="voice-btn" data-action="voice">Choose someone to call</button></section>
      </div></aside>
    </div>`;
  renderMessages();
  bindApp();
}

function memberMarkup(member) {
  if (member.id === user.id) return "";
  return `<div class="member-row">${avatar(member.username)}<div class="member-name"><strong>${escapeHTML(member.username)}</strong><span>${member.online ? "Online" : "Offline"}${member.role === "admin" ? " · Admin" : ""}</span></div><span class="member-presence ${member.online ? "" : "offline"}"></span><div class="member-actions"><button data-member-dm="${escapeHTML(member.id)}" title="Message ${escapeHTML(member.username)}" aria-label="Message ${escapeHTML(member.username)}">✉</button>${member.online ? `<button data-member-call="${escapeHTML(member.id)}" title="Call ${escapeHTML(member.username)}" aria-label="Call ${escapeHTML(member.username)}">♫</button>` : ""}</div></div>`;
}

function renderMessages() {
  const visible = (state?.messages || []).filter((message) => `${message.username} ${message.text}`.toLowerCase().includes(filterText.toLowerCase()));
  const list = document.querySelector("#message-list");
  if (!list) return;
  if (!visible.length && filterText) {
    list.innerHTML = '<div class="empty-search">No messages match your search.</div>';
    return;
  }
  list.innerHTML = visible.map((message) => {
    const author = state.members.find((member) => member.id === message.userId);
    const time = new Date(message.createdAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    return `<article class="message">${avatar(message.username)}<div class="message-content"><div class="message-meta"><strong>${escapeHTML(message.username)}</strong>${author?.role === "admin" ? '<span class="message-badge">ADMIN</span>' : ""}<time>${escapeHTML(time)}</time></div><p>${escapeHTML(message.text)}</p></div></article>`;
  }).join("");
  const container = document.querySelector("#messages");
  container.scrollTop = container.scrollHeight;
}

function bindApp() {
  root.querySelectorAll("[data-channel]").forEach((button) => button.addEventListener("click", async () => {
    try {
      filterText = "";
      await loadState({ channelId: button.dataset.channel });
      renderApp();
    } catch (error) { showToast(error.message); }
  }));
  root.querySelectorAll("[data-dm]").forEach((button) => button.addEventListener("click", () => openDirectMessage(button.dataset.dm)));
  root.querySelectorAll("[data-member-dm]").forEach((button) => button.addEventListener("click", () => openDirectMessage(button.dataset.memberDm)));
  root.querySelectorAll("[data-member-call]").forEach((button) => button.addEventListener("click", () => startCall(button.dataset.memberCall)));
  root.querySelectorAll("[data-action]").forEach((button) => button.addEventListener("click", () => handleAction(button.dataset.action)));
  root.querySelector("#search").addEventListener("input", (event) => {
    filterText = event.target.value;
    renderMessages();
  });
  root.querySelector("#message-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const input = root.querySelector("#message-input");
    const text = input.value.trim();
    if (!text) return;
    input.disabled = true;
    try {
      const payload = state.dmId ? { dmId: state.dmId, text } : { channelId: state.channelId, text };
      const { message } = await api("/api/messages", { method: "POST", body: payload });
      if (!state.messages.some((item) => item.id === message.id)) state.messages.push(message);
      input.value = "";
      renderMessages();
    } catch (error) {
      showToast(error.message);
    } finally {
      input.disabled = false;
      input.focus();
    }
  });
}

async function openDirectMessage(userId) {
  try {
    const { conversation } = await api("/api/dms", { method: "POST", body: { userId } });
    await loadState({ dmId: conversation.id });
    filterText = "";
    root.querySelector("#sidebar")?.classList.remove("open");
    renderApp();
  } catch (error) { showToast(error.message); }
}

function handleAction(action) {
  if (action === "toggle-sidebar") root.querySelector("#sidebar").classList.toggle("open");
  else if (action === "add-channel") openChannelModal();
  else if (action === "admin") void openAdminModal();
  else if (action === "profile") openProfileModal();
  else if (action === "voice") openCallPicker();
  else if (action === "members") showToast(`${state.members.length} members · ${state.members.filter((member) => member.online).length} online.`);
  else if (action === "notifications") showToast("You're all caught up!");
  else if (action === "new-message") openCallPicker(true);
  else if (action === "attach") showToast("File sharing isn't enabled yet.");
  else if (action === "emoji") {
    const input = root.querySelector("#message-input");
    input.value += " ✨";
    input.focus();
  } else if (action === "help") showToast("Chat and accounts are shared through this Fanny Chat server.");
  else if (action === "add-server") showToast("You're already in the Fanny Chat server!");
  else if (action === "server-menu") showToast("Welcome to the Fanny Chat community!");
}

function modal(title, content, wide = false) {
  document.querySelector(".modal-backdrop")?.remove();
  const backdrop = document.createElement("div");
  backdrop.className = "modal-backdrop";
  backdrop.innerHTML = `<section class="modal ${wide ? "wide" : ""}" role="dialog" aria-modal="true" aria-label="${escapeHTML(title)}"><header class="modal-head"><h3>${escapeHTML(title)}</h3><button class="modal-close" aria-label="Close dialog">×</button></header>${content}</section>`;
  document.body.append(backdrop);
  backdrop.querySelector(".modal-close").addEventListener("click", () => {
    backdrop.remove();
    if (title === "Incoming voice call" && incomingCall) {
      const callId = incomingCall.callId;
      incomingCall = null;
      void api(`/api/calls/${encodeURIComponent(callId)}/signal`, { method: "POST", body: { type: "decline" } }).catch((error) => showToast(error.message));
    } else if (title === "Voice call" && activeCall) {
      void endCall("hangup", true);
    }
  });
  backdrop.addEventListener("click", (event) => {
    if (event.target === backdrop && !["Incoming voice call", "Voice call"].includes(title)) backdrop.remove();
  });
  backdrop.querySelector("input")?.focus();
  return backdrop;
}

function openChannelModal() {
  const dialog = modal("Create a channel", `<p class="modal-copy">Give your new channel a name and a short description.</p><form class="modal-form" id="channel-form"><div class="field"><label for="channel-name">Channel name</label><input id="channel-name" name="name" placeholder="e.g. book-club" maxlength="30" required></div><div class="field"><label for="channel-description">Description</label><input id="channel-description" name="description" placeholder="What's this channel for?" maxlength="100"></div><div class="error-text" id="channel-error"></div><button class="primary-btn" type="submit">Create channel</button></form>`);
  dialog.querySelector("#channel-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const submit = event.currentTarget.querySelector("button[type=submit]");
    submit.disabled = true;
    try {
      const { channel } = await api("/api/channels", { method: "POST", body: { name: form.get("name"), description: form.get("description") } });
      dialog.remove();
      await loadState({ channelId: channel.id });
      renderApp();
      showToast(`#${channel.name} is ready. Start the conversation!`);
    } catch (error) {
      dialog.querySelector("#channel-error").textContent = error.message;
      submit.disabled = false;
    }
  });
}

async function openAdminModal() {
  try {
    if (user.role !== "admin") throw new Error("Administrator access is required.");
    const { users } = await api("/api/admin/users");
    const rows = users.map((account) => {
      const current = account.id === user.id;
      const status = account.banned ? "Banned" : account.kicked ? "Kicked" : account.voiceMuted ? "Voice muted" : account.online ? "Online" : "Offline";
      const actions = current ? "—" : account.banned || account.kicked
        ? `<button data-moderate="restore" data-user-id="${escapeHTML(account.id)}">Restore</button>`
        : `<button class="danger" data-moderate="ban" data-user-id="${escapeHTML(account.id)}">Ban</button><button data-moderate="kick" data-user-id="${escapeHTML(account.id)}">Kick</button><button data-moderate="mute" data-user-id="${escapeHTML(account.id)}">${account.voiceMuted ? "Unmute voice" : "Mute voice"}</button>`;
      return `<tr><td>${escapeHTML(account.username)}${current ? " (you)" : ""}</td><td>${escapeHTML(account.id)}</td><td>${status}</td><td>${actions}</td></tr>`;
    }).join("");
    const dialog = modal("Server admin", `<div class="admin-banner"><strong>Community moderation</strong><br>Changes take effect on the server and update connected members.</div><div class="admin-table-wrap"><table class="admin-table"><thead><tr><th>User</th><th>ID</th><th>Status</th><th>Actions</th></tr></thead><tbody>${rows || '<tr><td colspan="4" class="admin-empty">No users yet</td></tr>'}</tbody></table></div>`, true);
    dialog.querySelectorAll("[data-moderate]").forEach((button) => button.addEventListener("click", async () => {
      button.disabled = true;
      try {
        await api("/api/admin/moderation", { method: "POST", body: { userId: button.dataset.userId, action: button.dataset.moderate } });
        await loadState(state.dmId ? { dmId: state.dmId } : { channelId: state.channelId });
        renderApp();
        await openAdminModal();
        showToast("Moderation settings updated.");
      } catch (error) {
        button.disabled = false;
        showToast(error.message);
      }
    }));
  } catch (error) {
    showToast(error.message);
  }
}

function openCallPicker(forMessage = false) {
  const candidates = state.members.filter((member) => member.id !== user.id && !member.banned && !member.kicked);
  const rows = candidates.map((member) => `<div class="call-picker-row">${avatar(member.username)}<div class="member-name"><strong>${escapeHTML(member.username)}</strong><span>${member.online ? "Online" : "Offline"}</span></div><button class="picker-action" data-picker="${escapeHTML(member.id)}" ${!member.online && !forMessage ? "disabled" : ""}>${forMessage ? "Message" : member.online ? "Call" : "Offline"}</button></div>`).join("");
  const dialog = modal(forMessage ? "New message" : "Start a voice call", `<p class="modal-copy">${forMessage ? "Choose a member to start a private conversation." : "Choose someone online to call."}</p><div class="call-picker-list">${rows || '<div class="admin-empty">No other members yet.</div>'}</div>`);
  dialog.querySelectorAll("[data-picker]").forEach((button) => button.addEventListener("click", () => {
    dialog.remove();
    if (forMessage) void openDirectMessage(button.dataset.picker);
    else void startCall(button.dataset.picker);
  }));
}

async function getMicrophone() {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error("Microphone calls require HTTPS (or localhost) and a supported browser.");
  return navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
}

async function startCall(userId) {
  if (activeCall || incomingCall) return showToast("Finish your current call before starting another.");
  let stream;
  let callId;
  try {
    stream = await getMicrophone();
    const result = await api("/api/calls", { method: "POST", body: { userId } });
    callId = result.callId;
    const peer = result.user;
    preparePeer({ callId, peer, stream, initiator: true });
    renderCallModal("Calling");
  } catch (error) {
    if (activeCall?.callId === callId) await finishCall("", false);
    else stream?.getTracks().forEach((track) => track.stop());
    if (callId) void api(`/api/calls/${encodeURIComponent(callId)}/signal`, { method: "POST", body: { type: "hangup" } }).catch(() => {});
    showToast(error.message);
  }
}

function preparePeer({ callId, peer, stream, initiator }) {
  const connection = new RTCPeerConnection({ iceServers: state?.iceServers || ICE_SERVERS });
  activeCall = { callId, peer, stream, connection, initiator, muted: false };
  pendingCandidates.length = 0;
  for (const track of stream.getTracks()) connection.addTrack(track, stream);
  connection.onicecandidate = (event) => {
    if (event.candidate && activeCall?.callId === callId) {
      void sendCallSignal("ice", event.candidate.toJSON()).catch((error) => showToast(error.message));
    }
  };
  connection.ontrack = (event) => {
    let audio = document.querySelector("#remote-audio");
    if (!audio) {
      audio = document.createElement("audio");
      audio.id = "remote-audio";
      audio.autoplay = true;
      document.body.append(audio);
    }
    audio.srcObject = event.streams[0];
    void audio.play().catch(() => showToast("Tap the page to enable call audio."));
  };
  connection.onconnectionstatechange = () => {
    if (connection.connectionState === "connected") renderCallModal("Connected");
    if (["failed", "disconnected"].includes(connection.connectionState)) {
      showToast("Call connection lost. Your network may require a TURN relay.");
    }
  };
}

async function sendCallSignal(type, payload) {
  if (!activeCall) throw new Error("The call has ended.");
  await api(`/api/calls/${encodeURIComponent(activeCall.callId)}/signal`, {
    method: "POST",
    body: { type, payload },
  });
}

async function handleCallSignal(event) {
  if (event.signal === "decline") return finishCall("The call was declined.", false);
  if (event.signal === "hangup") return finishCall("The other person ended the call.", false);
  if (!activeCall || activeCall.callId !== event.callId) return;
  if (event.signal === "accept" && activeCall.initiator) {
    const offer = await activeCall.connection.createOffer();
    await activeCall.connection.setLocalDescription(offer);
    await sendCallSignal("offer", activeCall.connection.localDescription.toJSON());
    renderCallModal("Connecting");
    return;
  }
  if (event.signal === "offer" && !activeCall.initiator) {
    await activeCall.connection.setRemoteDescription(event.payload);
    for (const candidate of pendingCandidates.splice(0)) await activeCall.connection.addIceCandidate(candidate);
    const answer = await activeCall.connection.createAnswer();
    await activeCall.connection.setLocalDescription(answer);
    await sendCallSignal("answer", activeCall.connection.localDescription.toJSON());
    renderCallModal("Connecting");
    return;
  }
  if (event.signal === "answer" && activeCall.initiator) {
    await activeCall.connection.setRemoteDescription(event.payload);
    for (const candidate of pendingCandidates.splice(0)) await activeCall.connection.addIceCandidate(candidate);
    return;
  }
  if (event.signal === "ice") {
    const candidate = new RTCIceCandidate(event.payload);
    if (activeCall.connection.remoteDescription) await activeCall.connection.addIceCandidate(candidate);
    else pendingCandidates.push(candidate);
  }
}

function showIncomingCall() {
  if (activeCall) {
    void api(`/api/calls/${encodeURIComponent(incomingCall.callId)}/signal`, { method: "POST", body: { type: "decline" } })
      .catch((error) => showToast(error.message));
    incomingCall = null;
    return;
  }
  const dialog = modal("Incoming voice call", `<div class="incoming-call">${avatar(incomingCall.caller.username)}<div><strong>${escapeHTML(incomingCall.caller.username)}</strong><span>is calling you</span></div></div><div class="call-buttons"><button class="subtle-btn" id="decline-call">Decline</button><button class="primary-btn" id="accept-call">Accept call</button></div>`);
  dialog.querySelector("#decline-call").addEventListener("click", () => {
    const callId = incomingCall?.callId;
    incomingCall = null;
    dialog.remove();
    if (callId) void api(`/api/calls/${encodeURIComponent(callId)}/signal`, { method: "POST", body: { type: "decline" } });
  });
  dialog.querySelector("#accept-call").addEventListener("click", async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    let stream;
    try {
      stream = await getMicrophone();
      const call = incomingCall;
      if (!call) throw new Error("The caller has ended the call.");
      preparePeer({ callId: call.callId, peer: call.caller, stream, initiator: false });
      await sendCallSignal("accept");
      incomingCall = null;
      dialog.remove();
      renderCallModal("Connecting");
    } catch (error) {
      stream?.getTracks().forEach((track) => track.stop());
      showToast(error.message);
      const callId = incomingCall?.callId;
      incomingCall = null;
      if (activeCall) await finishCall("Call setup failed.", true);
      else if (callId) void api(`/api/calls/${encodeURIComponent(callId)}/signal`, { method: "POST", body: { type: "decline" } }).catch(() => {});
      dialog.remove();
    }
  });
}

function renderCallModal(status) {
  if (!activeCall) return;
  const call = activeCall;
  const dialog = modal("Voice call", `<div class="incoming-call">${avatar(call.peer.username)}<div><strong>${escapeHTML(call.peer.username)}</strong><span>${escapeHTML(status)}</span></div></div><div class="call-buttons"><button class="subtle-btn" id="mute-call">${call.muted ? "Unmute microphone" : "Mute microphone"}</button><button class="hangup-btn" id="hangup-call">End call</button></div>`);
  dialog.querySelector("#mute-call").addEventListener("click", () => {
    call.muted = !call.muted;
    call.stream.getAudioTracks().forEach((track) => { track.enabled = !call.muted; });
    renderCallModal(call.muted ? "Microphone muted" : "Connected");
  });
  dialog.querySelector("#hangup-call").addEventListener("click", () => void endCall("hangup", true));
}

async function endCall(signal, local) {
  if (!activeCall) return;
  try {
    if (local) await sendCallSignal(signal);
  } catch (error) {
    showToast(error.message);
  }
  await finishCall("Call ended.", false);
}

async function finishCall(message, notify) {
  const call = activeCall;
  activeCall = null;
  if (call) {
    call.connection.onicecandidate = null;
    call.connection.close();
    call.stream.getTracks().forEach((track) => track.stop());
  }
  document.querySelector("#remote-audio")?.remove();
  document.querySelector(".modal-backdrop")?.remove();
  if (user && state) renderApp();
  if (message) showToast(message);
  if (notify && call) {
    try { await api(`/api/calls/${encodeURIComponent(call.callId)}/signal`, { method: "POST", body: { type: "hangup" } }); } catch { /* The peer may already have disconnected. */ }
  }
}

function openProfileModal() {
  const admin = user.role === "admin";
  const dialog = modal("Your profile", `<div class="profile-grid">${avatar(user.username)}<div><strong>${escapeHTML(user.username)}</strong><span>${admin ? "Server administrator" : `User ID ${escapeHTML(user.id)}`}</span></div></div><p class="modal-copy">Your account is stored securely on the Fanny Chat server.</p><button class="subtle-btn" id="logout" type="button">Log out of this device</button>`);
  dialog.querySelector("#logout").addEventListener("click", async () => {
    if (activeCall) await endCall("hangup", true);
    try { await api("/api/logout", { method: "POST" }); } catch (error) { showToast(error.message); }
    user = null;
    state = null;
    eventSource?.close();
    renderAuth();
  });
}

window.addEventListener("beforeunload", () => {
  eventSource?.close();
  activeCall?.stream.getTracks().forEach((track) => track.stop());
  activeCall?.connection.close();
});

async function initialize() {
  try {
    const { user: sessionUser } = await api("/api/me");
    if (sessionUser) {
      await startSession(sessionUser);
      return;
    }
  } catch (error) {
    renderAuth(`Can't reach the Fanny Chat server: ${error.message}`);
    return;
  }
  renderAuth();
}

initialize();
