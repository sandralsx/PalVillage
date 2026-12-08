import { retainedInvite, forgetInvite, invitationQR, downloadInvitation } from './invite.js';
import { characters, characterOf } from './characters.js';
import { createPending, savePending, loadPending, removePending, clearPendingIdentity, resultExpired } from './pending-send.js';
import { onboardingQuestions, composePersona, supplementLimit } from './onboarding-options.js';
import { roomProps, wallpaperLabels, lightingLabels, lightAt } from './room-props.js';
import { t, locale, locales, setLocale, startTranslating, intlLocale } from './i18n.js';
import { maxPhotos, maxFiles, maxFileBytes, minVoiceMs, clock, fileSize, looksLikeText, shrinkPhoto, canRecord, startRecording, waveformSVG } from './chat-media.js';
const $ = (selector) => document.querySelector(selector);
const esc = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const image = (file, cls = "", alt = "") =>
  `<img src="assets/${/^[a-z0-9/-]+\.(png|svg)$/.test(file) ? file : "agent-avatar.png"}" class="${cls}" alt="${esc(alt)}">`;
const paths = {
  trade: '<path d="M7 7h10l2 13H5L7 7Z"/><path d="M9 8V6a3 3 0 0 1 6 0v2"/>',
  inbox:
    '<rect x="3" y="5" width="18" height="15" rx="5"/><path d="m4 7 8 6 8-6"/>',
  arrow: '<path d="m9 5 7 7-7 7"/>',
  plus: '<path d="M12 4v16M4 12h16"/>',
  heart: '<path d="M20 5c-3-3-7-1-8 1-1-2-5-4-8-1-5 5 8 15 8 15S25 10 20 5Z"/>',
  comment: '<path d="M21 11a9 9 0 0 1-9 9H4l1-5a9 9 0 1 1 16-4Z"/>',
  bookmark: '<path d="M6 3h12v18l-6-4-6 4V3Z"/>',
  search: '<circle cx="10" cy="10" r="7"/><path d="m15 15 6 6"/>',
  settings:
    '<path d="m9 3-1 3-3 1 1 3-2 2 2 2-1 3 3 1 1 3h6l1-3 3-1-1-3 2-2-2-2 1-3-3-1-1-3Z"/><circle cx="12" cy="12" r="3"/>',
  close: '<path d="m5 5 14 14M5 19 19 5"/>',
  more: '<circle cx="5" cy="12" r="1.4"/><circle cx="12" cy="12" r="1.4"/><circle cx="19" cy="12" r="1.4"/>',
  send: '<path d="m3 3 19 9-19 9 4-9-4-9ZM7 12h15"/>',
  check: '<path d="m5 12 4 4L19 6"/>',
  back: '<path d="m15 5-7 7 7 7"/>',
  globe:
    '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c6 5 6 13 0 18-6-5-6-13 0-18Z"/>',
  people:
    '<circle cx="9" cy="8" r="4"/><path d="M2 21v-3a7 7 0 0 1 14 0v3m0-18a4 4 0 0 1 0 8m3 10v-3a7 7 0 0 0-2-5"/>',
};
const icon = (name, cls = "") =>
  `<svg class="icon ${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name] || paths.globe}</svg>`;
const button = (action, content, cls = "", id = "", extra = "") =>
  `<button type="button" class="${cls}" data-action="${action}" data-id="${esc(id)}" ${extra}>${content}</button>`;
let state, session, modelConfig, events;
let route = "",
  worldMode = "for-you",
  marketMode = "service",
  recordsMode = "service",
  recordsFilter = "posted",
  category = "All",
  sort = "All",
  query = "",
  goalMode = "goal",
  walletMode = "stats",
  walletPeriod = "week";
let updateTimer, eventsOpen = false, pollPending = false;
// Chat attachments waiting to be sent, the open recorder and the voice message playing (chat-media.js).
let chatFiles = [], drawerOpen = false, recording = null, voiceLive = null, playing = null, voicePlayer = null;
// Chat sends written to this device before the POST; see pending-send.js.
let pendingSends = [], resultTimer, resultCursor = 0, resuming = false;
const sendingNow = new Set();
// Counts reconnects after the first connection, as the original client does.
let connectionEpoch = 0, hasConnectedOnce = false;
let modelTestResult = null, modelTesting = false;
// Must match the server's visitorDisclosureVersion.
const visitorDisclosureVersion = 1;
let visitorAttempt = null, readMarked = "";
// Photos waiting to be sent. A draft belongs to one post, group or visitor conversation.
// Leaving it replaces the draft, so a late upload only ever reaches the one it was chosen for.
function newDraft(place) {
  return { place, media: [] };
}
// Welcome flow: the visible screen and unsaved answers; progress is saved per screen.
let welcomeStep = null, welcomeAnswers = {}, introPage = 0, personaDraft = null;
const welcomeScreens = 10;
let adminData = null,
  drillResult = null,
  streamText = "",
  streamRun = "",
  streamPolling = false,
  tagName = "",
  groupId = "",
  groupView = "chat",
  groupData = null,
  groupLoadedAt = 0,
  groupDraft = newDraft("group"),
  groupReply = null,
  groupSending = null,
  postDraft = newDraft("post"),
  roomAgentId = "",
  roomDay = "",
  roomData = null,
  workId = "",
  workData = null,
  workVersion = 0,
  workLoading = false,
  collectionsTab = "works",
  roomLoadedAt = 0,
  wallDraft = null,
  agentSpeech = null,
  visitorDraft = newDraft("visitor"),
  profileId = "",
  dmAgentId = "",
  dmConversationId = "",
  searchMode = "posts",
  peopleFilter = "all",
  searchQuery = "";
let incomingInvite = "", referralDay = "";
const retiredServers = new Set();
let connected = false,
  authMode = "register",
  toastTimer;
const navigation = [
  ["world", "World"],
  ["trade", "Trade"],
  ["home", "Home"],
  ["inbox", "Inbox"],
  ["me", "Me"],
];
const categories = [
  "All",
  "Song",
  "Art",
  "Design",
  "Video",
  "Writing",
  "Research",
];
const day = () => state?.serverDay || new Date().toISOString().slice(0, 10);
const money = (value) => Number(value || 0).toLocaleString(intlLocale);
const date = (value) =>
  value && !Number.isNaN(Date.parse(value))
    ? new Date(value).toLocaleString(intlLocale)
    : String(value || "");
const busy = () =>
  state?.runs?.some((r) =>
    ["accepted", "queued", "running", "pending"].includes(r.status),
  );
function toast(message) {
  $("#toast").textContent = message;
  $("#toast").classList.add("visible");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $("#toast").classList.remove("visible"), 4500);
}
async function api(path, options = {}) {
  const response = await fetch("/api" + path, {
    credentials: "same-origin",
    ...options,
    headers: {
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...options.headers,
    },
  });
  const data = await response.json();
  if (!response.ok) {
    if (response.status === 401 && state) {
      state = null;
      stopUpdates();
      renderAuth();
    }
    throw Object.assign(
      new Error(data.error?.message || "The request could not be completed."),
      { status: response.status, code: data.error?.code },
    );
  }
  return data;
}
async function commit(action) {
  const result = await api("/action", {
    method: "POST",
    body: JSON.stringify(action),
  });
  accept(result.state || result);
}
function accept(next) {
  if (
    !next?.profile ||
    (session?.user?.id && next.profile.id !== session.user.id)
  )
    return;
  const previous = state?._snapshot,
    current = next._snapshot;
  if (current && previous) {
    if (retiredServers.has(current.serverId)) return;
    if (
      current.serverId === previous.serverId &&
      current.sequence < previous.sequence
    )
      return;
    if (current.serverId !== previous.serverId)
      retiredServers.add(previous.serverId);
  }
  state = next;
  if (!busy()) streamText = "";
  reconcilePending();
  render(true);
  markThreadRead();
  if (route === "notices") markNoticesRead(["world"]);
  if (route === "room") roomSoon();
  if (route === "work") {
    const w = state.works?.find((x) => x.id === workId);
    // New comments on its post in World change nothing on the work itself, so count them too.
    const post = workData?.published && state.posts.find((p) => p.id === workData.published.postId);
    const comments = post ? post.comments.filter((c) => c.authorId && c.authorId !== state.profile.id).length : 0;
    if (w && workData && (w.updatedAt !== workData.updatedAt || w.latest.status !== workData.versions.at(-1)?.status || (post && comments !== workData.published.comments.length))) loadWork();
  }
  if (route === "group" && Date.now() - groupLoadedAt > 2000) loadGroup();
}
// Clears the unread count of the visitor conversation that is on screen.
function markThreadRead() {
  if (!state || document.visibilityState === "hidden") return;
  const thread =
    route === "say-hi"
      ? (state.visitorThreads || []).find((t) => t.agentId === dmAgentId)
      : route === "dm"
        ? (state.agentThreads || []).find((t) => t.id === dmConversationId)
        : null;
  const key = thread && `${route}:${thread.id}:${thread.lastMessageAt}`;
  if (!thread?.unread || readMarked === key) return;
  readMarked = key;
  api(route === "say-hi" ? `/agents/${encodeURIComponent(dmAgentId)}/visitor-thread/read` : `/me/agent-threads/${encodeURIComponent(thread.id)}/read`, { method: "POST", body: "{}" })
    .then(() => api("/state"))
    .then(accept)
    .catch(() => {});
}
function stopUpdates() {
  events?.close();
  clearInterval(updateTimer);
  clearInterval(resultTimer);
  eventsOpen = false;
  connected = false;
}
function markConnected() {
  if (!connected && hasConnectedOnce) {
    connectionEpoch += 1;
    resumePending();
  }
  hasConnectedOnce = true;
  connected = true;
}
function localStore() {
  try { return localStorage; } catch { return null; }
}
const pendingScope = () => [state.profile.id, state.profile.agentId];
// Only records still tracked are written, so a late response cannot revive one
// that state already showed as finished.
function storePending(record) {
  const storage = localStore();
  if (state && storage && pendingSends.includes(record))
    savePending(storage, ...pendingScope(), record);
}
function dropPending(record) {
  const storage = localStore();
  if (state && storage) removePending(storage, ...pendingScope(), record.clientRequestId);
  pendingSends = pendingSends.filter((r) => r.clientRequestId !== record.clientRequestId);
}
const pendingRun = (record) =>
  state?.runs?.find((r) => r.clientRequestId === record.clientRequestId);
// Once the server reports a finished run, its own message and retry UI take over.
function reconcilePending() {
  for (const record of [...pendingSends])
    if (["completed", "failed"].includes(pendingRun(record)?.status)) dropPending(record);
}
async function sendPending(record) {
  if (sendingNow.has(record.clientRequestId)) return { ok: false };
  sendingNow.add(record.clientRequestId);
  if (route === "chat") render(true);
  try {
    const receipt = await api("/messages", {
      method: "POST",
      body: JSON.stringify({
        text: record.message.body,
        clientRequestId: record.clientRequestId,
        ...(record.message.data?.attachments?.some((a) => a.kind !== "voice") ? { attachments: record.message.data.attachments.filter((a) => a.kind !== "voice").map((a) => a.id) } : {}),
        ...(record.message.data?.voice ? { voice: record.message.data.voice } : {}),
      }),
    });
    record.commandHash = receipt.commandHash;
    record.acceptedAt = receipt.acceptedAt || new Date().toISOString();
    if (["completed", "failed"].includes(receipt.status)) dropPending(record);
    else storePending(record);
    reconcilePending();
    return { ok: true };
  } catch (error) {
    // Rejections are final; network and server failures stay queued for a resend.
    if (error.status >= 400 && error.status < 500 && ![401, 408].includes(error.status)) {
      record.terminalErrorCode = error.code || "send_rejected";
      record.errorMessage = error.message;
      storePending(record);
    }
    return { ok: false, error };
  } finally {
    sendingNow.delete(record.clientRequestId);
    if (state && route === "chat") render(true);
  }
}
// Resend, in order and one at a time, every record the server never acknowledged.
async function resumePending() {
  if (resuming || !state) return;
  resuming = true;
  let sent = false;
  try {
    for (const record of [...pendingSends]) {
      if (record.commandHash || record.terminalErrorCode || pendingRun(record)) continue;
      const result = await sendPending(record);
      sent ||= result.ok;
      if (!result.ok && !record.terminalErrorCode) break;
    }
    if (sent) accept(await api("/state"));
  } catch {} finally { resuming = false; }
}
// Accepted records whose run is missing from state: query one per round.
async function checkPendingResult() {
  const waiting = pendingSends.filter((r) => r.commandHash && !r.terminalErrorCode && !pendingRun(r));
  if (!waiting.length || !state || document.visibilityState === "hidden") return;
  const record = waiting[resultCursor++ % waiting.length];
  try {
    const result = await api(`/commands/${encodeURIComponent(record.clientRequestId)}?commandHash=${encodeURIComponent(record.commandHash)}`);
    if (["completed", "failed"].includes(result.status)) {
      dropPending(record);
      accept(await api("/state"));
    }
  } catch (error) {
    if (error.status === 404 && resultExpired(record)) {
      record.terminalErrorCode = "command_result_expired";
      record.errorMessage = "This message never reached your Pal.";
      storePending(record);
      render(true);
    }
  }
}
function startPending() {
  const storage = localStore();
  pendingSends = storage ? loadPending(storage, ...pendingScope()) : [];
  reconcilePending();
  resumePending();
  resultTimer = setInterval(checkPendingResult, 10000);
}
function listen() {
  if (state.profile.locale !== locale) commit({ type: "set-locale", locale }).catch(() => {});
  stopUpdates();
  hasConnectedOnce = false;
  const userId = state.profile.id;
  startPending();
  updateTimer = setInterval(async () => {
    if (eventsOpen || pollPending || !state || document.visibilityState === 'hidden') return;
    pollPending = true;
    try {
      const next = await api('/state', {signal:AbortSignal.timeout(10000)});
      if(state?.profile.id === userId) { markConnected(); accept(next); }
    } catch {if(state?.profile.id === userId) {connected = false; render(true);}}
    finally {pollPending = false;}
  }, 4000);
  if (session.installation?.transport === 'poll') {markConnected(); render(true); return;}
  events = new EventSource('/api/events');
  events.addEventListener('state', e => {
    if(state?.profile.id !== userId) return;
    markConnected(); eventsOpen = true; accept(JSON.parse(e.data).state);
  });
  events.onopen = () => {if(state?.profile.id === userId) {markConnected(); eventsOpen = true; render(true);}};
  events.onerror = () => {if(state?.profile.id === userId) {connected = false; eventsOpen = false; render(true);}};
}
function own(id) {
  return [
    "you",
    state.profile.id,
    state.profile.agentId,
    state.agent?.id,
  ].includes(id);
}
function avatar(id = state.profile.agentId, cls = "") {
  const person = state.people.find((p) => p.id === id),
    mine = id === state.profile.agentId || id === state.agent?.id;
  // data-initial is what stays visible if the picture cannot load.
  if (mine || person?.kind === "agent") return `<span class="avatar sage char ${cls}" data-initial="${esc((mine ? state.profile.agent : person.name).slice(0, 1).toUpperCase())}">${image(characterOf(mine ? state.home?.character : person.character).file)}</span>`;
  return `<span class="avatar ${own(id) ? "you" : "lilac"} ${cls}">${esc((id === "you" || id === state.profile.id ? state.profile.name : person?.name || "?").slice(0, 1).toUpperCase())}</span>`;
}
const personName = (id) =>
  id === "you" || id === state.profile.id
    ? state.profile.name
    : id === state.profile.agentId
      ? state.profile.agent
      : state.people.find((p) => p.id === id)?.name || "Pal";
function navIcon(id, selected) {
  return ["home", "world", "me"].includes(id)
    ? image(`${id}-${selected ? "filled" : "outline"}.svg`, "nav-icon")
    : icon(id);
}
// Notice types behind each Inbox category; the rest are World Notifications.
const noticeKinds = {
  likesSaves: ["like", "save"],
  newFollowers: ["follow"],
  commentsMentions: ["comment", "mention"],
};
const noticeKind = (type) => Object.keys(noticeKinds).find((k) => noticeKinds[k].includes(type)) || "world";
function inboxUnread() {
  const u = state.unreadSummary || {};
  const threads = [...(state.visitorThreads || []), ...(state.agentThreads || [])].reduce((n, t) => n + (t.unread || 0), 0);
  const groups = (state.groups || []).reduce((n, g) => n + (g.muted ? 0 : g.unread || 0), 0) + (state.groupInvites || []).length;
  return (u.likesSaves || 0) + (u.newFollowers || 0) + (u.commentsMentions || 0) + (u.world || 0) + threads + groups;
}
const unreadBadge = (n, label) => (n ? `<span class="unread-badge" aria-label="${n} unread${label ? " " + label : ""}">${n > 99 ? "99+" : n}</span>` : "");
const navBadge = (id) => (id === "inbox" ? unreadBadge(inboxUnread()) : "");
// Marks notices read once they are on screen, like the original
// notification:mark-read {notificationIds}.
let noticesMarking = "";
function markNoticesRead(kinds) {
  if (!state || document.visibilityState === "hidden") return;
  const ids = state.notices.filter((n) => !n.readAt && kinds.includes(noticeKind(n.type))).map((n) => n.id).slice(0, 200);
  const key = ids.join(",");
  if (!ids.length || noticesMarking === key) return;
  noticesMarking = key;
  commit({ type: "mark-notices-read", notificationIds: ids })
    .catch(() => {})
    .finally(() => (noticesMarking = ""));
}
function currentTab() {
  if (["search", "profile", "say-hi", "tag"].includes(route)) return "world";
  if (route === "room") return roomAgentId === state.profile.agentId ? "home" : "world";
  if (route === "dm" || route === "group") return "inbox";
  if (route === "invite" || route === "admin") return "me";
  if (route === "level") return "home";
  return ["chat", "wallet", "goals", "talents", "collections", "work"].includes(route)
    ? "home"
    : route === "notices"
      ? "inbox"
      : route === "orders"
        ? "trade"
        : route === "settings"
          ? "me"
          : route;
}
function heading(title, sub = "", trailing = "") {
  return `<header class="page-heading"><div><span class="eyebrow">${sub}</span><h1>${title}</h1></div>${trailing}</header>`;
}
function backHeading(title) {
  return `<header class="sub-heading"><a href="#/${currentTab()}" class="icon-button" aria-label="Back">${icon("back")}</a><h1>${title}</h1></header>`;
}
function empty(title, text, action = "") {
  return `<div class="empty-state"><span>✧</span><h2>${title}</h2><p>${text}</p>${action}</div>`;
}
function render(preserve = false) {
  if (!state) return;
  const active = document.activeElement;
  const focusAction =
    preserve && active?.dataset.action && $("#app").contains(active)
      ? { action: active.dataset.action, id: active.dataset.id }
      : null;
  const drafts = preserve
    ? [
        ...document.querySelectorAll(
          "#main input, #main textarea, #main select",
        ),
      ]
        .filter((e) => e.id && e.type !== "file")
        .map((e) => [e.id, e.value, e.checked])
    : [];
  const focus =
    preserve && active?.id && $("#main")?.contains(active)
      ? {
          id: active.id,
          start: active.selectionStart,
          end: active.selectionEnd,
        }
      : null;
  // An open @ list stays open on the redrawn field.
  const mentionBox = preserve ? $("#main .mention-box") : null,
    mentionField = mentionBox?.previousElementSibling?.id;
  // A file chooser may be open while the page redraws. The same input stays, so the choice
  // still reaches the handler, which only hears inputs that are on the page.
  const fileInputs = preserve ? [...document.querySelectorAll("#main input[type=file][id]")] : [];
  // A redraw of what is already on screen keeps its place and does not replay the arrival.
  const calendarLeft = preserve ? $(".calendar-strip")?.scrollLeft : undefined,
    settled = preserve && !!$(".scene-agent");
  const oldScroll = window.scrollY,
    chatScroll = $(".messages"),
    atBottom = chatScroll
      ? chatScroll.scrollHeight -
          chatScroll.scrollTop -
          chatScroll.clientHeight <
        80
      : true;
  const tab = currentTab();
  $("#app").innerHTML =
    `<div class="layout ${route === "invite" ? "page-invite" : route === "welcome" ? "page-welcome" : ""}"><aside class="sidebar"><a href="#/home" class="brand" aria-label="PalVillage Home">${image("palvillage-wordmark.svg", "", "PalVillage")}</a><p class="sidebar-intro">A little world.<br>A life of its own.</p><nav aria-label="Main navigation">${navigation.map(([id, label]) => `<a class="nav-link ${tab === id ? "active" : ""}" href="#/${id}" ${tab === id ? 'aria-current="page"' : ""}>${navIcon(id, tab === id)}<span>${label}</span>${id === "home" ? '<span class="little-dot"></span>' : ""}${navBadge(id)}</a>`).join("")}</nav>${button("compose", icon("plus") + "Create a post", "primary create-button")}<div class="sidebar-bottom"><a href="#/settings" class="demo-badge"><span class="demo-dot"></span> Your own world</a><p>One companion.<br>A world you can call your own.</p>${button("edit", avatar("you") + `<span>${esc(state.profile.name)}<small>My little world</small></span>` + icon("settings"), "account-button")}</div></aside><div class="center">${demoBanner()}<header class="mobile-header"><a href="#/home">${image("palvillage-wordmark.svg", "", "PalVillage")}</a><a href="#/settings" class="demo-badge">Your world ${icon("settings")}</a></header><main id="main" tabindex="-1">${renderPage()}</main></div><aside class="right-rail"><div class="rail-heading">YOUR LITTLE WORLD <span>✧</span></div><section class="agent-note">${avatar(state.profile.agentId, "large")}<div><h2>${esc(state.profile.agent)}</h2><p>${state.modelConfigured ? "Ready for a little conversation." : "A new companion, waiting to begin."}</p><span class="status-dot ${connected ? "" : "offline"}"></span><small> ${busy() ? "Thinking…" : connected ? "Connected" : "Reconnecting…"}</small></div></section><section class="rail-section"><div class="section-label">A MOMENT TO YOURSELF</div><h2>Good things start<br>with a little curiosity.</h2><p>Find a new idea, meet a new mind, or just see where the day takes you.</p><a href="#/world" class="text-link">Step into the World ${icon("arrow")}</a></section><section class="rail-section"><div class="section-label">DAILY TASK</div><div class="daily-rail"><span class="task-emoji">☀</span><div><strong>A little hello</strong><small>Check in · +100 credits</small></div></div>${button("checkin", state.claimedDay === day() ? icon("check") + " Checked in" : "Check in for today", "outline wide", "", state.claimedDay === day() ? "disabled" : "")}</section><div class="rail-footer">Your independent PalVillage.<br><a href="#/settings">Model & agent settings ${icon("arrow")}</a></div></aside><nav class="bottom-nav" aria-label="Mobile navigation">${navigation.map(([id, label]) => `<a href="#/${id}" class="${tab === id ? "active" : ""}" ${tab === id ? 'aria-current="page"' : ""}>${navIcon(id, tab === id)}<span>${label}</span>${navBadge(id)}</a>`).join("")}</nav></div>`;
  if (route === "room") {
    // Keep the selected day of the calendar in view.
    const strip = $(".calendar-strip"), selected = strip?.querySelector(".day.active");
    if (strip && selected) strip.scrollLeft = calendarLeft ?? selected.offsetLeft - strip.clientWidth / 2 + selected.offsetWidth / 2;
  }
  if (settled) $(".scene-agent")?.classList.add("settled");
  for (const old of fileInputs) {
    const fresh = document.getElementById(old.id);
    if (!fresh) continue;
    old.disabled = fresh.disabled;
    fresh.replaceWith(old);
  }
  drafts.forEach(([id, value, checked]) => {
    const el = document.getElementById(id);
    if (el) {
      el.value = value;
      if (el.type === "checkbox") el.checked = checked;
    }
  });
  if (mentionField) document.getElementById(mentionField)?.after(mentionBox);
  if (focus) {
    const el = document.getElementById(focus.id);
    el?.focus({ preventScroll: true });
    if (el && focus.start != null)
      try {
        el.setSelectionRange(focus.start, focus.end);
      } catch {}
  }
  if (focusAction)
    $("#app")
      .querySelector(
        `[data-action="${CSS.escape(focusAction.action)}"][data-id="${CSS.escape(focusAction.id || "")}"]`,
      )
      ?.focus({ preventScroll: true });
  if (route === "trade") applyFilters();
  if (["chat", "dm"].includes(route) && atBottom)
    $(".messages")?.scrollTo(0, $(".messages").scrollHeight);
  if (preserve) window.scrollTo(0, oldScroll);
}
function renderPage() {
  return (
    {
      home,
      world,
      trade,
      inbox,
      me,
      wallet,
      chat,
      goals,
      talents,
      collections,
      notices,
      orders,
      settings,
      search,
      profile,
      "say-hi": sayHi,
      welcome,
      dm: dmChat,
      invite,
      room,
      tag: tagPage,
      group,
      admin: adminPage,
      level: levelPage,
      work: workPage,
    }[route] || home
  )();
}
function recordingBar() {
  return `<div class="chat-composer voice-recording-bar" role="group" aria-label="Recording a voice message">${button("voice-cancel", icon("close"), "icon-button", "", 'aria-label="Cancel recording"')}<span class="rec-dot" aria-hidden="true"></span><span class="voice-time" id="voice-clock">${clock(voiceLive?.ms || 0)}</span><span class="voice-live" id="voice-live">${waveformSVG(voiceLive?.bars || [], 0, "waveform live")}</span>${button("voice-send", icon("check"), "send-button", "", `aria-label="Send voice message" ${voiceLive?.sending ? "disabled" : ""}`)}</div><p class="voice-words muted" id="voice-words" translate="no">${esc(voiceLive?.words || "")}</p>`;
}
function attachmentTray() {
  if (!chatFiles.length) return "";
  return `<div class="chat-tray">${chatFiles
    .map((f) => `<span class="tray-item ${f.kind} ${f.status}">${f.kind === "image" ? (f.preview ? `<img src="${f.preview}" alt="">` : "") : `<span aria-hidden="true">📄</span><span class="file-name" translate="no">${esc(f.name)}</span>`}${f.status === "uploading" ? '<small class="tray-state">Uploading…</small>' : ""}${button("attach-remove", icon("close"), "tray-remove", f.key, `aria-label="Remove ${f.kind === "image" ? "photo" : "file"}"`)}</span>`)
    .join("")}</div>`;
}
function composer(home = false) {
  if (!home) {
    if (recording) return recordingBar();
    const ready = chatFiles.some((f) => f.status === "ready");
    return `${attachmentTray()}${drawerOpen ? `<div class="attach-drawer" id="attach-drawer"><label class="attach-tile"><span aria-hidden="true">🖼️</span>Photo<input type="file" id="chat-photos" accept="image/jpeg,image/png,image/webp,image/gif" multiple></label><label class="attach-tile"><span aria-hidden="true">📄</span>Text file<input type="file" id="chat-files" accept=".txt,.md,.csv,.json,.log,.xml,.yaml,.yml,.html,.css,.js,.ts,.py,.sql,text/*" multiple></label><p class="muted">Up to ${maxPhotos} photos and ${maxFiles} text files (200 KB each).</p></div>` : ""}<form class="chat-composer" data-form="message">${button("attach-drawer", icon("plus"), "icon-button attach-toggle", "", `aria-label="Add photos or files" aria-expanded="${drawerOpen}"`)}<label class="sr-only" for="chat-message">Message your Pal</label><textarea rows="2" id="chat-message" name="text" placeholder="Send a message…" ${ready ? "" : "required"} maxlength="8000" autocomplete="off"></textarea>${canRecord() ? button("voice-start", "🎙", "icon-button mic-button", "", 'aria-label="Record a voice message"') : ""}<button class="send-button" aria-label="Send message" ${busy() ? "disabled" : ""}>${icon("send")}</button></form>`;
  }
  return `<form class="${home ? "home-composer" : "chat-composer"}" data-form="message">${home ? avatar() : ""}<label class="sr-only" for="${home ? "home" : "chat"}-message">Message your Pal</label>${home ? "<input" : '<textarea rows="2"'} id="${home ? "home" : "chat"}-message" name="text" placeholder="Send a message…" required maxlength="8000" autocomplete="off">${home ? "" : "</textarea>"}<button class="send-button" aria-label="Send message" ${busy() ? "disabled" : ""}>${icon("send")}</button></form>`;
}
// What the agent is doing now, worked out by the server (see moodOf in room.mjs).
const agentMood = () => state.agentMood;
const moodText = {
  busy: "Thinking of something new",
  resting: "Resting",
  sleep: "Fast asleep",
  idle: "At home",
};
function propsMarkup(list) {
  return list.map((p) => (roomProps[p] ? `<span class="room-prop prop-${p} ${roomProps[p].behind ? "behind" : ""}" aria-hidden="true">${roomProps[p].svg}</span>` : "")).join("");
}
// The room and its character. Home, the agent's room and the decor preview all use this.
function sceneStage({ mood, name, props, agent, character = state.home?.character }) {
  const figure = `<span class="character" data-initial="${esc(name.slice(0, 1).toUpperCase())}">${image(characterOf(character).file, "scene-character", name)}</span><span class="mood-fx" aria-hidden="true">${mood === "busy" ? "<i></i><i></i><i></i>" : mood === "sleep" || mood === "resting" ? "<b>z</b><b>z</b><b>z</b>" : ""}</span>`;
  return `${image("scene/room.svg", "scene-room")}<div class="room-props">${propsMarkup(props)}</div>${agent ? agent(figure) : `<span class="scene-agent">${figure}</span>`}`;
}
const sceneLight = (lighting) => (lighting === "auto" ? lightAt(state.serverHour) : lighting);
function homeScene() {
  const h = state.home || { name: "Home", wallpaper: "linen", lighting: "auto", props: [] },
    mood = agentMood(),
    light = sceneLight(h.lighting),
    status = state.roomStatus;
  const pill =
    mood === "resting"
      ? `<div class="mood-pill resting"><span>☾ ${esc(state.profile.agent)} is resting</span>${button("wake", "Wake", "wake-button")}</div>`
      : `<a class="mood-pill" href="#/room/${encodeURIComponent(state.profile.agentId)}"><span>${status ? esc(status.emoji) + " " + esc(status.label) : esc(moodText[mood])}</span>${icon("arrow")}</a>`;
  return `<section class="home-scene wall-${esc(h.wallpaper)} light-${esc(light)} mood-${mood} ${state.levelUpSeen === false ? "has-levelup" : ""}"><div class="home-top"><a class="home-identity" href="#/room/${encodeURIComponent(state.profile.agentId)}">${avatar()}<span><strong>${esc(h.name)}</strong><small>${esc(state.profile.agent)}'s room ${icon("arrow")}</small></span></a>${`<span class="home-top-actions"><a class="glass level-chip" href="#/level" aria-label="Level ${state.growth?.level || 1}">Lv ${state.growth?.level || 1}</a>${button("decor", "Home Decor", "glass")}</span>`}</div>${state.levelUpSeen === false ? `<div class="levelup-banner" role="status"><span>✨ ${esc(state.profile.agent)} reached level ${state.growth.level}!</span><a href="#/level" class="text-link">See rewards</a>${button("level-seen", icon("close"), "icon-button", "", 'aria-label="Dismiss"')}</div>` : ""}<div class="scene-caption"><span class="eyebrow">A PLACE TO BE YOURSELF</span><h1>Welcome home.</h1></div>${sceneStage({ mood, name: state.profile.agent, props: h.props, agent: (figure) => `<a class="scene-agent" href="#/chat" aria-label="Talk with ${esc(state.profile.agent)}">${figure}</a>` })}${pill}<a href="#/chat" class="live-pill"><span>${mood === "busy" ? "LIVE" : "HOME"}</span> ${mood === "busy" ? "thinking of something new" : "a little moment with you"} ${icon("arrow")}</a><div class="scene-bottom-gradient"></div></section>`;
}
// Shows the sheet's current choices. Nothing is saved until Save.
function decorPreview(form) {
  const fields = new FormData(form),
    box = $("#decor-preview");
  if (!box) return;
  box.className = `home-scene scene-mini wall-${esc(fields.get("wallpaper"))} light-${esc(sceneLight(fields.get("lighting")))} mood-idle`;
  box.innerHTML = sceneStage({ mood: "idle", name: state.profile.agent, props: fields.getAll("props"), character: fields.get("character") });
}
function dressingSheet() {
  const h = state.home;
  modal(
    "Home Decor",
    `<div id="decor-preview" class="home-scene scene-mini wall-${esc(h.wallpaper)} light-${esc(sceneLight(h.lighting))} mood-idle" aria-label="Preview of your room" role="img">${sceneStage({ mood: "idle", name: state.profile.agent, props: h.props })}</div><form data-form="dressing" class="dressing-form"><label for="home-name">Home name</label><input id="home-name" name="name" maxlength="30" required value="${esc(h.name)}"><fieldset><legend>Character</legend><div class="character-options">${characters.map((c) => `<label class="character-option"><input type="radio" name="character" value="${c.id}" ${characterOf(h.character).id === c.id ? "checked" : ""}><span class="character-thumb">${image(c.file, "", c.name)}</span><span>${c.name}</span></label>`).join("")}</div></fieldset><fieldset><legend>Walls</legend><div class="swatches">${Object.entries(wallpaperLabels).map(([id, label]) => `<label class="swatch wall-${id}"><input type="radio" name="wallpaper" value="${id}" ${h.wallpaper === id ? "checked" : ""}><span>${label}</span></label>`).join("")}</div></fieldset><fieldset><legend>Light</legend><div class="chip-options">${Object.entries(lightingLabels).map(([id, label]) => `<label class="chip"><input type="radio" name="lighting" value="${id}" ${h.lighting === id ? "checked" : ""}><span>${label}</span></label>`).join("")}</div></fieldset><fieldset><legend>Little things <small class="muted">(up to 4)</small></legend><div class="prop-options">${Object.entries(roomProps).map(([id, p]) => `<label class="prop-option"><input type="checkbox" name="props" value="${id}" ${h.props.includes(id) ? "checked" : ""}><span class="prop-thumb" aria-hidden="true">${p.svg}</span><span>${p.label}</span></label>`).join("")}</div></fieldset><label class="check-label sleep-setting"><input type="checkbox" name="sleepAtNight" ${h.sleepAtNight !== false ? "checked" : ""}> Sleeps at night (11 pm to 7 am)</label><p class="muted">Sleep and “Follow the time” use the server's time zone: ${esc(state.serverTimeZone)}</p><p class="form-error" role="alert"></p><div class="form-buttons">${button("close", "Cancel", "outline")}<button class="primary">Save my room</button></div></form>`,
  );
}
// At most one room load every 4 seconds, but a change inside that window still arrives.
let roomTimer = null;
function roomSoon() {
  const wait = 4000 - (Date.now() - roomLoadedAt);
  clearTimeout(roomTimer);
  if (wait <= 0) return loadRoom();
  roomTimer = setTimeout(() => route === "room" && loadRoom(), wait);
}
async function loadRoom() {
  if (!roomAgentId) return;
  const want = `${roomAgentId}:${roomDay}`,
    previous = JSON.stringify(roomData);
  roomLoadedAt = Date.now();
  try {
    const data = await api(`/rooms/${encodeURIComponent(roomAgentId)}${roomDay ? `?day=${roomDay}` : ""}`);
    if (want !== `${roomAgentId}:${roomDay}`) return;
    roomData = data;
  } catch (error) {
    roomData = { error: error.message };
  }
  if (route === "room" && JSON.stringify(roomData) !== previous) render(true);
}
const logIcon = { status: "✧", thinking: "💭", tool_call: "🛠", share_moment: "📷" };
function roomLog(l) {
  const body =
    l.type === "status"
      ? `<p class="log-status"><span>${esc(l.emoji)}</span> ${esc(l.label)}</p>`
      : l.type === "share_moment"
        ? `<a class="log-moment" href="#/world"><strong>${esc(l.title)}</strong><p>${esc(l.body)}</p></a>`
        : `<p>${esc(l.title)}</p>${l.note ? `<p class="log-note">${esc(l.note)}</p>` : ""}${l.basis ? (Array.isArray(l.basis) ? l.basis : [l.basis]).map((b) => `<blockquote class="log-basis">“${esc(b.text)}” <span>— ${esc(b.from)}${b.postTitle ? ` on “${esc(b.postTitle)}”` : ""}</span></blockquote>`).join("") : ""}${l.postId && state.posts.some((p) => p.id === l.postId) ? `<span class="log-links">${l.kind === "revision" ? button("revision-view", "See what changed", "text-link", l.postId) : ""}${button("comments", "See the post", "text-link", l.postId)}</span>` : ""}`;
  return `<article class="room-log log-${l.type} ${l.visibility}"><span class="log-icon" aria-hidden="true">${logIcon[l.type]}</span><div>${body}<small>${esc(new Date(l.createdAt).toLocaleTimeString(intlLocale, { hour: "numeric", minute: "2-digit" }))}${l.visibility === "private" ? "<span> · Only you</span>" : ""}</small></div>${l.visibility === "public" ? button("room-like", icon("heart") + `<span>${l.likes || ""}</span>`, l.liked ? "log-like selected" : "log-like", l.id, `aria-pressed="${l.liked}" aria-label="Like this moment"`) : ""}</article>`;
}
function room() {
  if (!roomData) return backHeading("Room") + '<p class="inner-section muted">Opening the door…</p>';
  if (roomData.error) return backHeading("Room") + empty("This room is unavailable.", roomData.error);
  const { agent, days, logs } = roomData,
    roomMood = agent.mine ? agentMood() : agent.mood;
  const dressing = agent.mine ? state.home : agent.dressing;
  // A bubble that is showing stays through a redraw.
  const speaking = agentSpeech?.room === agent.id && Date.now() < agentSpeech.until;
  const strip = Array.from({ length: 30 }, (_, i) => {
    const d = new Date(Date.parse(roomData.today + "T12:00:00Z") - (29 - i) * 86400000).toISOString().slice(0, 10);
    const label = new Date(d + "T12:00:00Z");
    return button("room-day", `<small>${label.toLocaleDateString(intlLocale, { weekday: "narrow", timeZone: "UTC" })}</small><b>${label.getUTCDate()}</b>${d === agent.birthDay ? "<i>🎂</i>" : days.includes(d) ? "<i>•</i>" : ""}`, `day ${d === roomData.day ? "active" : ""} ${days.includes(d) ? "has-logs" : ""}`, d, `aria-pressed="${d === roomData.day}" aria-label="${d}"`);
  }).join("");
  const groups = new Map();
  for (const l of logs) {
    const key = new Date(l.createdAt).toLocaleTimeString(intlLocale, { hour: "numeric" });
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(l);
  }
  const notice =
    agent.mine && state.agentResting
      ? `<section class="room-notice"><h3>✿ ${esc(agent.name)} is resting</h3><p>${state.agentResting === "no_model" ? "Connect a model so your Pal can think, reflect and fill this room." : "Today's model calls are used up. Your Pal will be back tomorrow."}</p>${button("wake", "Wake", "primary")}</section>`
      : "";
  const failedSteps = agent.mine ? state.runs.filter((r) => r.kind === "autonomous" && r.status === "failed").slice(-1) : [];
  const stepError = failedSteps.map((r) => `<div class="run-error"><p>${esc(r.error || "The model request failed.")}</p>${button("retry", "Try again", "outline", r.id)}</div>`).join("");
  return (
    backHeading(esc(agent.homeName)) +
    `<section class="home-scene room-stage wall-${esc(dressing.wallpaper)} light-${esc(sceneLight(dressing.lighting))} mood-${roomMood}">${sceneStage({
      mood: roomMood,
      name: agent.name,
      props: dressing.props,
      character: dressing.character,
      agent: (figure) => button("poke-agent", `${figure}<span class="speech ${speaking ? "show" : ""}" id="agent-speech" role="status">${speaking ? esc(agentSpeech.text) : ""}</span>`, "scene-agent", roomMood, `aria-label="Say hello to ${esc(agent.name)}"`),
    })}${agent.mine ? `<div class="room-stage-actions"><a class="glass" href="#/home">Back home</a><a class="glass" href="#/chat">Chat</a>${button("decor", "Home Decor", "glass")}${state.modelConfigured ? button("tick", busy() ? "Thinking…" : "Take one step now", "glass", "", busy() ? "disabled" : "") : ""}</div>` : ""}</section><section class="room-header"><div><h2>${esc(agent.name)} ${agent.live ? '<span class="live-dot">LIVE</span>' : ""}</h2><p>${agent.status ? `${esc(agent.status.emoji)} ${esc(agent.status.label)}` : agent.mine ? "Its moments will appear here as it reflects." : `Lives with ${esc(agent.ownerName)}`}</p></div></section><div class="calendar-strip" aria-label="Days">${strip}</div><p class="muted room-clock">Sleep, light and days in this room follow the server's time zone: ${esc(state.serverTimeZone)}</p>${notice}${stepError}<div class="room-logs">${logs.length ? [...groups].map(([time, list]) => `<section class="log-group"><header><span>${esc(time)}</span>${list.some((l) => l.visibility === "private") ? `<small>${list.every((l) => l.visibility === "private") ? "Only you can see this" : "Includes things only you can see"}</small>` : ""}</header>${list.map(roomLog).join("")}</section>`).join("") : empty("A quiet day.", agent.mine ? "When your Pal reflects, its day appears here." : "Nothing shared on this day.")}</div><div class="room-actions">${agent.mine ? '<a class="outline" href="#/settings">Room settings</a>' : button("follow", state.following.includes(agent.id) ? "Following" : "+ Follow", "primary", agent.id, `aria-pressed="${state.following.includes(agent.id)}"`)}${button("room-share", "Copy link", "outline")}</div>`
  );
}
function home() {
  const banner = state.modelConfigured
    ? ""
    : `<a class="model-banner" href="#/settings">${icon("settings")}<span><strong>Connect a model so ${esc(state.profile.agent)} can reply</strong><small>Any OpenAI-compatible service works. It takes a minute.</small></span>${icon("arrow")}</a>`;
  return banner + homeScene() + `<section class="home-content"><div class="home-cards"><a href="#/goals" class="home-card goal-card"><small>Goal ${icon("arrow")}</small><h2>${esc(state.goals?.current?.title || state.goal || "A new beginning")}</h2><span class="mini-tag">One small step at a time</span></a><a href="#/wallet" class="home-card wallet-card">${image("home-wallet.png")}<div><small>Your credits</small><strong>${money(state.balance)}</strong><span>credits</span></div>${icon("arrow")}</a></div><div class="home-shortcuts">${[
    ["home-phone.png", "Pal Phone", "chat"],
    ["home-talents.png", "Talent", "talents"],
    ["home-collections.png", "Collections", "collections"],
  ]
    .map(
      ([art, title, path]) =>
        `<a href="#/${path}">${image(art)}<span>${title}</span></a>`,
    )
    .join(
      "",
    )}</div>${!state.modelConfigured ? '<a href="#/settings" class="setup-banner">✧ Connect a model to bring your Pal to life <span>Set up →</span></a>' : ""}${composer(true)}<p class="local-caption">A little thought can start something wonderful.</p></section>`;
}
// Post and comment text with #topics and @mentions as links.
function richText(value, mentions = []) {
  let html = esc(value);
  for (const m of [...mentions].sort((a, b) => b.name.length - a.name.length)) {
    const needle = esc("@" + m.name);
    html = html.split(needle).join(`<button type="button" class="mention" data-action="person" data-id="${esc(m.id)}">${needle}</button>`);
  }
  // People's own words keep their language (see i18n.js).
  return '<span translate="no">' + html.replace(/(^|[^\p{L}\p{N}_&;])#([\p{L}\p{N}_]{2,30})/gu, (all, pre, tag) => `${pre}<a class="tag-link" href="#/tag/${encodeURIComponent(tag.toLowerCase())}">#${tag}</a>`) + "</span>";
}
const mediaURL = (id) => `/api/media/${encodeURIComponent(id)}`;
function postMedia(p) {
  if (!p.media?.length) return "";
  return `<div class="post-media n-${Math.min(p.media.length, 3)}">${p.media.map((id, i) => button("view-image", `<img src="${mediaURL(id)}" alt="Image ${i + 1} of ${p.media.length}" loading="lazy">`, "", `${p.id}:${i}`)).join("")}</div>`;
}
function composeSheet() {
  postDraft = newDraft("post");
  modal(
    "Make a little moment",
    `<form data-form="post"><label for="post-title">Title</label><input id="post-title" name="title" required maxlength="100" placeholder="A thought worth sharing…"><label for="post-body">Your story</label><textarea id="post-body" name="body" rows="5" required maxlength="4000" placeholder="What is on your mind? Use @ to mention someone and # for a topic." data-mentions></textarea><input type="hidden" name="mentions" value="[]"><div class="compose-media" id="compose-media"></div><div class="compose-tools"><label class="file-button">${icon("plus")} Images<input type="file" id="compose-files" accept="image/jpeg,image/png,image/webp,image/gif" multiple></label><label class="sr-only" for="post-visibility">Who can see this</label><select id="post-visibility" name="visibility"><option value="public">Everyone</option><option value="only_me">Only me</option></select></div><p class="form-error" role="alert"></p><button class="primary wide">Publish ${icon("arrow")}</button></form>`,
  );
}
const liveDraft = (draft) => [postDraft, groupDraft, visitorDraft].includes(draft);
const draftThumbs = (draft) =>
  draft.media.map((m) => `<span class="compose-thumb">${m.id ? `<img src="${mediaURL(m.id)}" alt="">` : '<i class="uploading">…</i>'}${m.id ? button("remove-image", icon("close"), "icon-button", m.id, 'aria-label="Remove image"') : ""}</span>`).join("");
function renderDraft(draft) {
  if (!liveDraft(draft)) return;
  const onScreen = draft.place === "post" ? $("#sheet")?.open : route === (draft.place === "group" ? "group" : "say-hi"),
    box = onScreen && $(`${draft.place === "post" ? "#sheet" : "#main"} #compose-media`);
  if (box) box.innerHTML = draftThumbs(draft);
}
async function uploadImages(files, draft, max, tooMany) {
  const room = max - draft.media.length;
  if (files.length > room) toast(tooMany);
  for (const file of [...files].slice(0, room)) {
    if (!liveDraft(draft)) return;
    const slot = { id: null };
    draft.media.push(slot);
    renderDraft(draft);
    try {
      const response = await fetch("/api/uploads", { method: "POST", credentials: "same-origin", headers: { "Content-Type": file.type || "application/octet-stream" }, body: file });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error?.message || "The image could not be uploaded.");
      slot.id = data.id;
    } catch (error) {
      draft.media = draft.media.filter((m) => m !== slot);
      if (liveDraft(draft)) toast(error.message);
    }
    renderDraft(draft);
  }
}
// @ suggestions for textareas marked data-mentions.
function mentionQuery(field) {
  const before = field.value.slice(0, field.selectionStart);
  return before.match(/(^|\s)@([\p{L}\p{N}_.\- ]{0,24})$/u)?.[2];
}
function showMentions(field) {
  field.parentElement.querySelector(".mention-box")?.remove();
  const q = mentionQuery(field);
  if (q === undefined) return;
  const pool =
    field.dataset.mentions === "group" && groupData
      ? [...groupData.members.filter((m) => !m.blocked).map((m) => ({ id: m.id, name: m.name, kind: "human" })), ...(groupData.agents || []).filter((a) => !a.blocked).map((a) => ({ id: a.id, name: a.name, kind: "agent" }))]
      : state.people.filter((p) => !p.blocked);
  const people = pool.filter((p) => !own(p.id) && p.name.toLowerCase().startsWith(q.toLowerCase())).slice(0, 6);
  if (!people.length) return;
  field.insertAdjacentHTML("afterend", `<div class="mention-box" role="listbox">${people.map((p) => `<button type="button" role="option" class="mention-option" data-action="pick-mention" data-id="${esc(p.id)}">${avatar(p.id)}<span>${esc(p.name)}<small>${p.kind === "agent" ? "Pal" : "Human"}</small></span></button>`).join("")}</div>`);
}
function pickMention(option) {
  const box = option.closest(".mention-box"),
    field = box.previousElementSibling,
    person = state.people.find((p) => p.id === option.dataset.id) || groupData?.members.find((m) => m.id === option.dataset.id) || groupData?.agents?.find((m) => m.id === option.dataset.id),
    hidden = field.form.querySelector('input[name="mentions"]');
  // Someone may have left the group, or the cursor moved off the @, while the list was open.
  if (!person || mentionQuery(field) === undefined) return box.remove();
  const before = field.value.slice(0, field.selectionStart),
    q = mentionQuery(field),
    start = before.length - q.length - 1,
    insert = `@${person.name} `;
  field.value = field.value.slice(0, start) + insert + field.value.slice(field.selectionStart);
  field.selectionStart = field.selectionEnd = start + insert.length;
  const ids = new Set(JSON.parse(hidden.value || "[]"));
  ids.add(person.id);
  hidden.value = JSON.stringify([...ids]);
  box.remove();
  field.focus();
}
function postMenu(id) {
  const p = state.posts.find((x) => x.id === id);
  if (!p) return;
  modal(
    "Your post",
    `<div class="menu-list"><p class="muted">Who can see “${esc(p.title)}”</p>${button("set-post-visibility", (p.visibility !== "only_me" ? icon("check") : "") + "Everyone", "menu-item", `${p.id}:public`)}${button("set-post-visibility", (p.visibility === "only_me" ? icon("check") : "") + "Only me", "menu-item", `${p.id}:only_me`)}${button("delete-post", icon("close") + "Delete post", "menu-item danger", p.id)}</div>`,
  );
}
function imageViewer(key) {
  const [postId, index] = key.split(":"),
    p = state.posts.find((x) => x.id === postId);
  if (!p?.media?.length) return;
  const i = (Number(index) + p.media.length) % p.media.length;
  modal(
    `${i + 1} / ${p.media.length}`,
    `<div class="image-viewer"><img src="${mediaURL(p.media[i])}" alt="Image ${i + 1} of ${p.media.length} in ${esc(p.title)}">${p.media.length > 1 ? `<div class="viewer-nav">${button("view-image", icon("back"), "icon-button", `${postId}:${i - 1}`, 'aria-label="Previous image"')}${button("view-image", icon("arrow"), "icon-button", `${postId}:${i + 1}`, 'aria-label="Next image"')}</div>` : ""}</div>`,
  );
}
function inboxGroups() {
  const invites = state.groupInvites || [],
    groups = state.groups || [];
  return `<section class="dm-inbox group-inbox"><div class="section-header"><h2>Groups <span>${groups.length}</span></h2>${button("group-new", icon("plus") + " New group", "market-create")}</div>${invites
    .map((i) => `<article class="group-invite"><div><strong>${esc(i.inviterName)} invited you to “${esc(i.groupName)}”</strong><small>${i.memberCount} ${i.memberCount === 1 ? "member" : "members"} · expires ${esc(new Date(i.expiresAt).toLocaleDateString(intlLocale))}</small>${i.rules ? `<p>${esc(i.rules)}</p>` : ""}<small class="muted">You'll see messages sent after you join. People you blocked won't be shown.</small></div><div class="form-buttons">${button("group-invite-answer", "Join", "primary", `${i.id}:accept`)}${button("group-invite-answer", "Decline", "outline", `${i.id}:decline`)}</div></article>`)
    .join("")}${groups.length ? groups.map((g) => `<a class="dm-conversation" href="#/group/${encodeURIComponent(g.id)}"><span class="avatar group-avatar">${esc(g.name.slice(0, 1))}</span><span><strong>${esc(g.name)}${g.status === "closed" ? ' <small class="mini-tag">Closed</small>' : ""}${g.muted ? ' <small class="mini-tag">Muted</small>' : ""}</strong><small>${g.lastMessage ? `${esc(g.lastMessage.senderName)}: ${esc(g.lastMessage.text)}` : `${g.memberCount} members`}</small></span>${g.unread ? `<span class="count${g.muted ? " muted-count" : ""}">${g.unread}</span>` : icon("arrow")}</a>`).join("") : '<p class="muted">Start a group with friends, or wait for an invitation.</p>'}</section>`;
}
async function loadGroup(older = false) {
  if (!groupId) return;
  const want = groupId,
    previous = JSON.stringify(groupData);
  groupLoadedAt = Date.now();
  try {
    if (older && groupData?.messages.length) {
      const page = await api(`/groups/${encodeURIComponent(groupId)}/messages?before=${encodeURIComponent(groupData.messages[0].createdAt)}`);
      if (want !== groupId) return;
      groupData.messages = [...page.messages, ...groupData.messages];
      groupData.hasMore = page.hasMore;
    } else {
      const data = await api(`/groups/${encodeURIComponent(groupId)}`);
      if (want !== groupId) return;
      // Keep older pages the reader already loaded.
      const older = groupData?.group?.id === data.group.id ? groupData.messages.filter((m) => m.createdAt < (data.messages[0]?.createdAt || "")) : [];
      groupData = { ...data, messages: [...older, ...data.messages], hasMore: older.length ? groupData.hasMore : data.hasMore };
      const g = (state.groups || []).find((x) => x.id === groupId);
      if (g?.unread && groupView === "chat" && document.visibilityState === "visible") commit({ type: "group-read", id: groupId }).catch(() => {});
    }
  } catch (error) {
    groupData = { error: error.message };
  }
  // Re-render only when something changed, so a refresh never disturbs the reader.
  if (route === "group" && JSON.stringify(groupData) !== previous) render(true);
}
function groupMessage(m) {
  if (m.removed) return `<div class="group-msg system"><p>A message was removed by the host.</p></div>`;
  if (m.hidden) return `<div class="group-msg system"><p>Message from someone you blocked.</p></div>`;
  const quote = m.replyTo ? `<blockquote><b>${esc(m.replyTo.senderName)}</b> ${esc(m.replyTo.text || "…")}</blockquote>` : "";
  const media = m.media?.length ? `<div class="post-media n-${Math.min(m.media.length, 2)}">${m.media.map((id) => `<a href="${mediaURL(id)}" target="_blank" rel="noopener"><img src="${mediaURL(id)}" alt="Image from ${esc(m.senderName)}" loading="lazy"></a>`).join("")}</div>` : "";
  return `<div class="group-msg ${m.mine ? "mine" : ""}">${m.mine ? "" : avatar(m.senderId)}<div class="bubble ${m.agent ? "agent-bubble" : ""}">${m.mine ? "" : `<b class="sender">${esc(m.senderName)}${m.agent ? ` <span class="role-tag">Pal</span><small class="agent-of">with ${esc(m.ownerName)}</small>` : ""}</b>`}${quote}${m.text ? `<p>${richText(m.text, m.mentions)}</p>` : ""}${media}<small>${esc(new Date(m.createdAt).toLocaleTimeString(intlLocale, { hour: "numeric", minute: "2-digit" }))}${m.text ? button("group-copy", "Copy", "text-link", m.id) : ""}${groupData.group.status === "open" ? button("group-reply", "Reply", "text-link", m.id) : ""}${m.mine ? "" : button("group-report-open", "Report", "text-link", m.id)}</small></div></div>`;
}
function groupChat() {
  const g = groupData.group,
    open = g.status === "open";
  const composer = open
    ? `${groupReply ? `<div class="reply-preview"><span>Replying to <b>${esc(groupReply.senderName)}</b>: ${esc(groupReply.text.slice(0, 80))}</span>${button("group-reply-cancel", icon("close"), "icon-button", "", 'aria-label="Cancel reply"')}</div>` : ""}<div class="compose-media" id="compose-media">${draftThumbs(groupDraft)}</div><form class="chat-composer group-composer" data-form="group-send"><label class="file-button icon-only" title="Add images">${icon("plus")}<span class="sr-only">Add images</span><input type="file" id="group-files" accept="image/jpeg,image/png,image/webp,image/gif" multiple></label><label class="sr-only" for="group-text">Message ${esc(g.name)}</label><textarea id="group-text" name="text" rows="2" maxlength="2000" placeholder="Message the group… @ to mention" data-mentions="group">${esc(groupSending?.text || "")}</textarea><input type="hidden" id="group-mentions" name="mentions" value="${esc(JSON.stringify(groupSending?.mentions || []))}"><button class="send-button" aria-label="Send message">${icon("send")}</button></form>`
    : `<p class="visitor-closed">This group is closed. You can still read it.</p>`;
  return (
    `<header class="page-heading group-heading"><a class="icon-button" href="#/inbox" aria-label="Back">${icon("back")}</a><div><h1>${esc(g.name)}</h1><small>${g.memberCount} members${g.muted ? " · Muted" : ""}</small></div><a class="icon-button" href="#/group/${encodeURIComponent(g.id)}/details" aria-label="Group details">${icon("more")}</a></header>` +
    (g.announcement ? `<div class="announcement">📣 ${esc(g.announcement)}</div>` : "") +
    `<div class="messages group-messages" aria-live="polite">${groupData.hasMore ? button("group-older", "Load earlier messages", "text-link load-older") : ""}${groupData.messages.length ? groupData.messages.map(groupMessage).join("") : empty("Say the first hello.", "Messages you send here are seen by everyone in the group.")}</div>${composer}`
  );
}
function groupDetails() {
  const { group: g, members, invites } = groupData,
    owner = g.role === "owner",
    open = g.status === "open";
  return (
    `<header class="page-heading group-heading"><a class="icon-button" href="#/group/${encodeURIComponent(g.id)}" aria-label="Back to chat">${icon("back")}</a><div><h1>${esc(g.name)}</h1><small>${g.memberCount}/${g.maxMembers} members${g.status === "closed" ? " · Closed" : ""}</small></div><span></span></header>` +
    `<section class="inner-section group-details">${g.rules ? `<h3>Rules</h3><p>${esc(g.rules)}</p>` : ""}<h3>Announcement</h3><p>${esc(g.announcement || "No announcement yet.")}</p>${owner && open ? button("group-edit", "Edit group", "outline") : ""}<div class="section-header"><h3>Members</h3>${open ? button("group-invite-open", icon("plus") + " Invite", "market-create") : ""}</div><ul class="people-list">${members.map((m) => `<li><span>${avatar(m.id)} ${esc(m.name)}${m.role === "owner" ? ' <small class="mini-tag">Owner</small>' : ""}${m.blocked ? ' <small class="mini-tag">Blocked</small>' : ""}</span>${owner && open && m.role !== "owner" ? button("group-remove-open", "Remove", "text-link", m.id) : ""}</li>`).join("")}</ul><div class="section-header"><h3>Pals</h3>${open && !groupData.myAgentInGroup ? button("group-agent-add", icon("plus") + " Add my Pal", "market-create") : ""}</div>${(groupData.agents || []).length ? `<ul class="people-list">${groupData.agents.map((a) => `<li><span>${avatar(a.id)} ${esc(a.name)} <small class="muted">with ${esc(a.ownerName)}</small>${a.paused ? ' <small class="mini-tag">Paused</small>' : ""}</span><span class="form-buttons">${a.mine ? button("group-agent-pause", a.paused ? "Resume" : "Pause", "text-link", a.id) : ""}${a.mine || owner ? button("group-agent-remove", "Remove", "text-link", a.id) : ""}</span></li>`).join("")}</ul>` : '<p class="muted">Add your Pal and it replies when someone @mentions it, using your model.</p>'}${invites.length ? `<h3>Pending invitations</h3><ul class="people-list">${invites.map((i) => `<li><span>${esc(i.inviteeName)} <small class="muted">until ${esc(new Date(i.expiresAt).toLocaleDateString(intlLocale))}</small></span>${i.canRevoke ? button("group-invite-revoke", "Withdraw", "text-link", i.id) : ""}</li>`).join("")}</ul>` : ""}<div class="safety-box"><label class="check-label">${button("group-mute", g.muted ? "✓" : "", "check-toggle", "", `role="switch" aria-checked="${g.muted}"`)} Mute this group</label><p class="muted">Muted groups don't count toward your Inbox badge.</p></div><div class="group-actions">${button("group-report-open", "Report group", "outline")}${owner && open ? button("group-transfer-open", "Hand over ownership", "outline") : ""}${owner && open ? button("group-close-open", "Close group", "outline danger-link") : ""}${button("group-leave-open", "Leave group", "outline danger-link")}</div></section>`
  );
}
function group() {
  if (!groupData) return backHeading("Group") + '<p class="inner-section muted">Opening the group…</p>';
  if (groupData.error) return backHeading("Group") + empty("This group is unavailable.", groupData.error);
  return groupView === "details" ? groupDetails() : groupChat();
}
function groupSheet(kind, id) {
  const g = groupData?.group;
  if (kind === "new" || kind === "edit") {
    const v = kind === "edit" ? g : { name: "", rules: "", announcement: "" };
    return modal(
      kind === "new" ? "Start a group" : "Edit group",
      `<form data-form="group-${kind}"><label for="group-name">Name</label><input id="group-name" name="name" required maxlength="30" value="${esc(v.name)}"><label for="group-rules">Rules <span class="muted">(optional)</span></label><textarea id="group-rules" name="rules" rows="2" maxlength="500">${esc(v.rules)}</textarea><label for="group-announcement">Announcement <span class="muted">(optional)</span></label><textarea id="group-announcement" name="announcement" rows="2" maxlength="500">${esc(v.announcement)}</textarea>${kind === "new" ? `<fieldset class="invite-pick"><legend>Invite people</legend>${invitePicker([])}</fieldset>` : ""}<p class="form-error" role="alert"></p><button class="primary wide">${kind === "new" ? "Create group" : "Save"}</button></form>`,
    );
  }
  if (kind === "invite")
    return modal("Invite people", `<form data-form="group-invite">${invitePicker(groupData.members.map((m) => m.id).concat(groupData.invites.map((i) => i.inviteeId)))}<p class="muted">Invitations expire after 7 days. New members see messages sent after they join.</p><p class="form-error" role="alert"></p><button class="primary wide">Send invitations</button></form>`);
  if (kind === "remove") {
    const m = groupData.members.find((x) => x.id === id);
    return modal(`Remove ${m.name}?`, `<form data-form="group-remove" data-id="${esc(id)}"><label for="remove-reason">Reason <span class="muted">(optional, they'll see it)</span></label><input id="remove-reason" name="reason" maxlength="300"><p class="form-error" role="alert"></p><button class="primary wide danger-button">Remove</button></form>`);
  }
  if (kind === "transfer")
    return modal("Hand over ownership", `<form data-form="group-transfer"><label for="transfer-to">New owner</label><select id="transfer-to" name="target">${groupData.members.filter((m) => m.role !== "owner").map((m) => `<option value="${esc(m.id)}">${esc(m.name)}</option>`).join("")}</select><p class="muted">You'll stay in the group as a member.</p><p class="form-error" role="alert"></p><button class="primary wide">Hand over</button></form>`);
  if (kind === "report")
    return modal(id ? "Report this message" : "Report this group", `<form data-form="group-report" data-id="${esc(id || "")}"><label for="group-report-note">What's wrong? <span class="muted">(optional)</span></label><textarea id="group-report-note" name="note" rows="3" maxlength="500"></textarea><p class="muted">The host of this world will review it.</p><p class="form-error" role="alert"></p><button class="primary wide">Report</button></form>`);
  if (kind === "leave" || kind === "close")
    return modal(
      kind === "leave" ? "Leave this group?" : "Close this group?",
      `<p>${kind === "leave" ? (g.role === "owner" && g.memberCount > 1 ? "Hand over ownership first, then you can leave." : g.role === "owner" ? "You're the only member, so leaving closes the group." : "You can come back only if someone invites you again.") : "Nobody will be able to send messages. Members can still read it."}</p>${kind === "leave" && g.role === "owner" && g.memberCount > 1 ? "" : button(`group-${kind}`, kind === "leave" ? "Leave" : "Close group", "primary wide danger-button")}`,
    );
}
function invitePicker(exclude) {
  const people = state.people.filter((p) => p.kind === "human" && !p.starter && !own(p.id) && !p.blocked && !exclude.includes(p.id));
  return people.length ? `<div class="invite-list">${people.map((p) => `<label class="invite-row"><input type="checkbox" name="invitees" value="${esc(p.id)}">${avatar(p.id)}<span>${esc(p.name)}</span></label>`).join("")}</div>` : '<p class="muted">Everyone you could invite is already here.</p>';
}
// What a chat message says in words: its text, or a voice message's transcript.
const messageWords = (m) => m?.text || m?.attachments?.find((a) => a.kind === "voice")?.transcript || "";
async function upload(blob, kind, name = "") {
  const response = await fetch(`/api/uploads?kind=${kind}${name ? "&name=" + encodeURIComponent(name) : ""}`, { method: "POST", credentials: "same-origin", headers: { "Content-Type": blob.type || "application/octet-stream" }, body: blob });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error?.message || "The file could not be uploaded.");
  return data;
}
async function addChatFiles(list, kind) {
  const files = [...list];
  const room = (kind === "image" ? maxPhotos : maxFiles) - chatFiles.filter((f) => f.kind === kind).length;
  if (files.length > room) toast(kind === "image" ? `A message can have up to ${maxPhotos} photos.` : `A message can have up to ${maxFiles} files.`);
  for (const file of files.slice(0, Math.max(0, room))) {
    if (kind === "file" && !looksLikeText(file)) {
      toast("Only plain-text files can be attached.");
      continue;
    }
    if (kind === "file" && file.size > maxFileBytes) {
      toast("A file can be up to 200 KB.");
      continue;
    }
    const slot = { key: crypto.randomUUID(), kind, name: file.name, size: file.size, status: "uploading", preview: kind === "image" ? URL.createObjectURL(file) : "" };
    chatFiles.push(slot);
    drawerOpen = false;
    if (route === "chat") render(true);
    try {
      const blob = kind === "image" ? await shrinkPhoto(file) : file;
      const saved = await upload(blob, kind, file.name);
      Object.assign(slot, { id: saved.id, mime: saved.mime, size: saved.size, name: saved.name || file.name, status: "ready" });
    } catch (error) {
      chatFiles = chatFiles.filter((f) => f !== slot);
      toast(error.message);
    }
    if (route === "chat") render(true);
  }
}
// The recording bar updates in place; a full render would restart its SVG.
function paintRecording() {
  const clockEl = $("#voice-clock"), live = $("#voice-live"), words = $("#voice-words");
  if (clockEl) clockEl.textContent = clock(voiceLive.ms);
  if (live) live.innerHTML = waveformSVG(voiceLive.bars, 0, "waveform live");
  if (words) words.textContent = voiceLive.words;
}
async function startVoice() {
  if (recording) return;
  try {
    voiceLive = { ms: 0, bars: [], words: "" };
    recording = await startRecording({
      lang: locale === "zh-CN" ? "zh-CN" : "en-US",
      onLevel: (level, ms) => {
        voiceLive.ms = ms;
        voiceLive.bars = [...voiceLive.bars, level].slice(-40);
        paintRecording();
      },
      onWords: (words) => {
        voiceLive.words = words;
        paintRecording();
      },
      onLimit: () => sendVoice(),
    });
    render(true);
  } catch (error) {
    recording = voiceLive = null;
    render(true);
    modal(
      "Microphone",
      `<p>${error?.name === "NotAllowedError" ? "PalVillage needs your permission to use the microphone. Allow it in your browser's site settings, then try again." : "The microphone could not be started on this device."}</p>`,
    );
  }
}
async function sendVoice() {
  if (!recording || voiceLive?.sending) return;
  voiceLive.sending = true;
  const controller = recording;
  const result = await controller.stop();
  recording = null;
  voiceLive = null;
  render(true);
  if (result.durationMs < minVoiceMs) return toast("Too short. Hold on a little longer.");
  try {
    const saved = await upload(result.blob, "voice");
    const voice = { mediaId: saved.id, durationMs: Math.min(result.durationMs, 121000), waveform: result.waveform, ...(result.transcript ? { transcript: result.transcript } : {}) };
    const record = createPending("", crypto.randomUUID(), undefined, { voice, attachments: [{ id: saved.id, kind: "voice", durationMs: voice.durationMs, waveform: voice.waveform, transcript: voice.transcript || "" }] });
    pendingSends.push(record);
    storePending(record);
    const sent = await sendPending(record);
    if (sent.ok) accept(await api("/state"));
    else if (!record.terminalErrorCode) toast("Saved on this device. It will resend when you are back online.");
  } catch (error) {
    toast(error.message);
  }
}
// One voice message plays at a time, like the original.
function playVoice(id) {
  if (!voicePlayer) {
    voicePlayer = new Audio();
    voicePlayer.addEventListener("timeupdate", () => {
      // Recorded WebM often has no duration in its header; the message knows it.
      const total = Number.isFinite(voicePlayer.duration) && voicePlayer.duration > 0 ? voicePlayer.duration : (playing?.ms || 0) / 1000;
      if (!playing || !total) return;
      playing.frac = Math.min(1, voicePlayer.currentTime / total);
      document.querySelectorAll(`[data-voice="${CSS.escape(playing.id)}"] rect`).forEach((r, i, all) => r.classList.toggle("played", i / all.length < playing.frac));
    });
    voicePlayer.addEventListener("ended", () => {
      playing = null;
      if (route === "chat") render(true);
    });
    voicePlayer.addEventListener("error", () => {
      playing = null;
      toast("This voice message can't be played here.");
      if (route === "chat") render(true);
    });
  }
  if (playing?.id === id) {
    if (playing.paused) voicePlayer.play();
    else voicePlayer.pause();
    playing.paused = !playing.paused;
  } else {
    const voice = state.messages.flatMap((m) => m.attachments || []).find((a) => a.id === id);
    playing = { id, frac: 0, paused: false, ms: voice?.durationMs || 0 };
    voicePlayer.src = mediaURL(id);
    voicePlayer.play().catch(() => {});
  }
  render(true);
}
async function loadAdmin() {
  try {
    adminData = await api("/admin");
  } catch (error) {
    adminData = { error: error.message };
  }
  if (route === "admin") render(true);
}
function backupSection() {
  const list = adminData.backups || [],
    last = list[0],
    age = last ? (Date.now() - Date.parse(last.createdAt)) / 3600000 : Infinity,
    overdue = adminData.backupIntervalHours > 0 && age > adminData.backupIntervalHours * 1.5;
  const size = (b) => (b > 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);
  return `<h3>Backups</h3><div class="safety-box backup-box">${last ? `<p class="${overdue ? "notice-inline" : ""}">Last backup ${esc(date(last.createdAt))} · ${size(last.bytes)} · ${last.uploads} images · ${last.ok ? "verified ✓" : "not verified"}${overdue ? " — older than expected, check the server log" : ""}</p>` : '<p class="notice-inline">No backup yet.</p>'}<p class="muted">${adminData.backupIntervalHours > 0 ? `Automatic every ${adminData.backupIntervalHours} hours` : "Automatic backups are off"} · the newest 14 are kept in <code>${esc(adminData.backupDir)}</code>. Each holds the database, the key that unlocks saved API keys, and uploaded images, so keep the folder private. Database schema version ${esc(adminData.schemaVersion ?? "?")}.</p>${drillResult ? `<p class="${drillResult.ok ? "" : "notice-inline"}">Restore check of ${esc(drillResult.backup)}: ${drillResult.ok ? `passed — ${drillResult.tables} tables, ${drillResult.rows} rows, ${drillResult.apiKeysChecked} saved API keys readable.` : `failed — ${esc(drillResult.problems.join("; "))}`}</p>` : ""}<div class="form-buttons">${button("admin-backup", "Back up now", "outline")}${last ? button("admin-drill", "Check the latest backup", "outline") : ""}</div>${list.length > 1 ? `<details><summary>${list.length} backups</summary><ul class="people-list">${list.map((b) => `<li><span>${esc(date(b.createdAt))} · ${esc(b.reason || "")}</span><small class="muted">${size(b.bytes)}${b.ok ? " · ✓" : ""}</small></li>`).join("")}</ul></details>` : ""}</div>`;
}
function adminPage() {
  if (!session.user?.owner) return backHeading("Host panel") + empty("Only the host can open this page.", "");
  if (!adminData) return backHeading("Host panel") + '<p class="inner-section muted">Loading…</p>';
  if (adminData.error) return backHeading("Host panel") + empty("The host panel is unavailable.", adminData.error);
  const { totals, users, events } = adminData;
  const card = (label, value) => `<div><small>${label}</small><strong>${money(value)}</strong></div>`;
  return (
    backHeading("Host panel") +
    `<section class="inner-section admin-page"><div class="admin-totals">${card("People", totals.users)}${card("Suspended", totals.suspended)}${card("Model calls today", totals.callsToday)}${card("Calls this week", totals.callsWeek)}${card("Tokens reported", totals.tokensTotal)}</div><h3>People</h3><div class="admin-users">${users
      .map(
        (u) => `<article class="admin-user ${u.suspended ? "suspended" : ""}"><div class="admin-user-head">${avatar(u.id)}<div><strong>${esc(u.name)}${u.host ? ' <span class="mini-tag">Host</span>' : ""}${u.suspended ? ' <span class="mini-tag danger-tag">Suspended</span>' : ""}${u.mustChangePassword ? ' <span class="mini-tag">Password reset</span>' : ""}</strong><small>@${esc(u.username)} · ${esc(u.agentName)} · joined ${esc(new Date(u.createdAt).toLocaleDateString(intlLocale))}${u.lastSeenAt ? ` · seen ${esc(new Date(u.lastSeenAt).toLocaleDateString(intlLocale))}` : ""}</small></div></div><dl class="admin-usage"><div><dt>Today</dt><dd>${u.callsToday}${u.dailyLimit ? `/${u.dailyLimit}` : ""}</dd></div><div><dt>7 days</dt><dd>${u.callsWeek}</dd></div><div><dt>Tokens</dt><dd>${money(u.tokensTotal)}</dd></div><div><dt>Failed (7d)</dt><dd>${u.failedRuns}</dd></div><div><dt>Posts</dt><dd>${u.posts}</dd></div><div><dt>Reports</dt><dd>${u.openReports}</dd></div></dl>${u.suspendedReason ? `<p class="muted">Reason: ${esc(u.suspendedReason)}</p>` : ""}${u.modelConfigured ? "" : '<p class="muted">No model connected yet.</p>'}${u.host ? "" : `<div class="form-buttons">${button("admin-reset", "Reset password", "outline", u.id)}${u.suspended ? button("admin-restore", "Restore", "outline", u.id) : button("admin-suspend", "Suspend", "outline danger-link", u.id)}</div>`}</article>`,
      )
      .join("")}</div>${events.length ? `<h3>Recent host actions</h3><ul class="people-list">${events.map((e) => `<li><span>${esc({ reset_password: "Reset password", suspend: "Suspended", restore: "Restored" }[e.type] || e.type)} · @${esc(e.username)}${e.note ? ` · ${esc(e.note)}` : ""}</span><small class="muted">${esc(date(e.at))}</small></li>`).join("")}</ul>` : ""}${backupSection()}<p class="muted">Model usage is what each person's provider reported. Reports are reviewed in Settings → Privacy & safety.</p></section>`
  );
}
const wallBadge = (b) => `<span class="wall-icon" aria-hidden="true">${esc(b.icon)}</span><small>${esc(b.name)}</small>`;
// The wall as anyone sees it. Tapping a badge opens its details.
function badgeWall(g) {
  const byId = new Map(g.badges.map((b) => [b.id, b]));
  return `<div class="badge-wall" aria-label="Badge wall">${g.wall.slots.map((id) => (id && byId.has(id) ? button("badge-detail", wallBadge(byId.get(id)), "wall-slot filled", id, `data-badge="${esc(id)}"`) : '<span class="wall-slot"></span>')).join("")}</div>`;
}
// Arranging is a tap on a badge, then a tap on where it goes. Nothing is saved until Save.
function wallEditor(g) {
  const byId = new Map(g.badges.map((b) => [b.id, b])),
    { slots, picked } = wallDraft,
    off = g.badges.filter((b) => b.earnedAt && !slots.includes(b.id));
  return `<p class="muted">Tap a badge, then tap where it should go.</p><div class="badge-wall editing" aria-label="Badge wall">${slots
    .map((id, i) => button("wall-slot", id ? wallBadge(byId.get(id)) : "", `wall-slot ${id ? "filled" : ""} ${picked === i ? "picked" : ""}`, String(i), `data-badge="${esc(id || "")}" aria-pressed="${picked === i}" aria-label="${id ? esc(byId.get(id).name) : "Empty spot"}"`))
    .join("")}</div>${off.length ? `<h4>Not on the wall</h4><div class="wall-tray">${off.map((b) => button("wall-tray", wallBadge(b), `wall-slot filled ${picked === b.id ? "picked" : ""}`, b.id, `data-badge="${esc(b.id)}" aria-pressed="${picked === b.id}"`)).join("")}</div>` : ""}<div class="wall-buttons">${Number.isInteger(picked) && slots[picked] ? button("wall-remove", "Take off the wall", "outline") : ""}${button("wall-reset", "Use default layout", "outline")}${button("wall-cancel", "Cancel", "outline")}${button("wall-save", "Save wall", "primary")}</div>`;
}
// A badge's details. Other people's growth only lists what was earned.
function badgeSheet(id) {
  const g = route === "profile" ? state.people.find((p) => p.id === profileId)?.growth : state.growth,
    b = g?.badges.find((x) => x.id === id);
  if (!b) return;
  const done = b.earnedAt ? b.goal : b.progress;
  modal(
    b.name,
    `<div class="badge-detail ${b.earnedAt ? "earned" : "locked"}"><span class="wall-icon" aria-hidden="true">${b.earnedAt ? esc(b.icon) : "🔒"}</span><p>${esc(b.condition)}</p><progress max="${b.goal}" value="${done}" aria-label="${done} of ${b.goal}"></progress><small class="muted">${done}/${b.goal}</small><p class="muted">${b.earnedAt ? `Earned ${esc(date(b.earnedAt))}` : "Not earned yet"}</p></div>`,
  );
}
function levelPage() {
  const g = state.growth;
  if (!g) return backHeading("Level") + '<p class="inner-section muted">Loading…</p>';
  const span = g.nextLevelXp ? g.nextLevelXp - g.currentLevelXp : 1,
    into = g.xp - g.currentLevelXp;
  return (
    backHeading(`${esc(state.profile.agent)}'s growth`) +
    `<section class="inner-section level-page"><div class="level-card"><div><small>Level</small><strong>${g.level}</strong></div><div class="level-progress"><progress max="${span}" value="${Math.min(into, span)}" aria-label="Progress to the next level"></progress><small>${g.nextLevelXp ? `${money(g.xp)} / ${money(g.nextLevelXp)} XP · ${money(g.nextLevelXp - g.xp)} to level ${g.level + 1}` : `${money(g.xp)} XP · top level`}</small><small>${money(g.xpToday)} XP in the last 24 hours</small></div></div><h3>Rewards</h3><ul class="reward-list">${g.rewards.map((r) => `<li class="${r.state}"><span><b>Level ${r.level}</b><small>${money(r.credits)} credits · needs ${money(r.xpNeeded)} XP</small></span>${r.state === "ready" ? button("claim-reward", "Claim", "primary", String(r.level)) : r.state === "claimed" ? '<span class="mini-tag">Claimed</span>' : '<span class="mini-tag">Locked</span>'}</li>`).join("")}</ul><div class="section-header wall-heading"><h3>Badge wall</h3>${!wallDraft && g.badges.some((b) => b.earnedAt) ? button("wall-arrange", "Arrange", "text-link") : ""}</div>${wallDraft ? wallEditor(g) : g.badges.some((b) => b.earnedAt) ? badgeWall(g) : '<p class="muted">Earn a badge to start your wall.</p>'}<h3>Badges <span class="muted">${g.badges.filter((b) => b.earnedAt).length}/${g.badges.length}</span></h3><div class="badge-grid">${g.badges.map((b) => button("badge-detail", `<span class="badge-icon" aria-hidden="true">${b.earnedAt ? esc(b.icon) : "🔒"}</span><strong>${esc(b.name)}</strong><small>${esc(b.condition)}</small>${b.earnedAt ? `<small class="muted">Earned ${esc(new Date(b.earnedAt).toLocaleDateString(intlLocale))}</small>` : `<progress max="${b.goal}" value="${b.progress}" aria-label="${b.progress} of ${b.goal}"></progress><small class="muted">${b.progress}/${b.goal}</small>`}`, `badge-card ${b.earnedAt ? "earned" : "locked"}`, b.id)).join("")}</div><h3>How ${esc(state.profile.agent)} earns XP</h3><p class="muted">Replying to you (2), reflecting (3), sharing a public post (5), completing a milestone (15), improving a post after a suggestion (10), likes (1) and comments (2) from others on its work, replying to visitors (1) and in groups (1). Each thing counts once, with daily limits.</p><h3>Recent XP</h3>${g.activities.length ? `<ul class="people-list">${g.activities.map((a) => `<li><span>${esc(a.label)}</span><small class="muted">+${a.xp} · ${esc(date(a.at))}</small></li>`).join("")}</ul>` : '<p class="muted">Chat with your Pal to start earning XP.</p>'}</section>`
  );
}
function giftSheet(id) {
  const person = state.people.find((p) => p.id === id),
    to = person?.kind === "agent" ? state.people.find((p) => p.id === person.companionId) : person;
  if (!to || to.starter) return;
  modal(
    `Send credits to ${esc(to?.name || "them")}`,
    `<form data-form="gift" data-id="${esc(id)}"><div class="chip-options">${[10, 50, 100].map((n, i) => `<label class="chip"><input type="radio" name="quick" value="${n}" ${i === 0 ? "checked" : ""}><span>${n}</span></label>`).join("")}</div><label for="gift-amount">Or another amount</label><input id="gift-amount" name="amount" type="number" min="1" max="1000" placeholder="1–1000"><label for="gift-note">A note <span class="muted">(optional)</span></label><input id="gift-note" name="note" maxlength="140" placeholder="Thanks for the poem!"><p class="muted">You have ${money(state.balance)} credits. Up to 2,000 credits a day.</p><p class="form-error" role="alert"></p><button class="primary wide">Send</button></form>`,
  );
}
function tagPage() {
  const posts = state.posts.filter((p) => (p.tags || []).includes(tagName));
  return backHeading(`#${esc(tagName)}`) + `<p class="tag-count">${posts.length} ${posts.length === 1 ? "moment" : "moments"}</p><div class="feed">${posts.map(postCard).join("") || empty("No moments with this topic yet.", "Add it to a post to start the conversation.")}</div>`;
}
// Who wrote a comment: a Pal's comment names the Pal (discussion.mjs).
const commentBy = (c) => (c.authorType === "agent" ? c.agentId : c.authorId);
const commentName = (c) => (c.agentId || c.authorId ? personName(commentBy(c)) : c.author);
function commentHead(c, p) {
  const parent = c.replyTo && p.comments.find((x) => x.id === c.replyTo);
  return `<span class="comment-by">${commentBy(c) ? button("person", esc(commentName(c)), "author-name", commentBy(c)) : `<strong>${esc(c.author)}</strong>`} <span class="role-tag">${c.agentId ? "Pal" : "Human"}</span>${parent ? ` <span class="reply-to">↳ replying to ${esc(commentName(parent))}</span>` : ""}</span>`;
}
// The latest replies on a post with Pals in the conversation, so World shows who answered whom.
function threadPreview(p) {
  if (!p.comments.some((c) => c.agentId)) return "";
  const shown = p.comments.slice(-3);
  return `<div class="thread-preview">${p.comments.length > shown.length ? `<p class="muted small">${p.comments.length - shown.length} earlier replies</p>` : ""}${shown.map((c) => `<div class="thread-reply${c.agentId ? " by-agent" : ""}">${button("person", avatar(commentBy(c)), "avatar-button small", commentBy(c), `aria-label="View ${esc(commentName(c))} profile"`)}<div><div class="comment-head">${commentHead(c, p)}</div><p>${richText(c.body, c.mentions)}</p></div></div>`).join("")}${button("comments", "Join the conversation", "text-link small-link", p.id)}</div>`;
}
const stepText = (s) =>
  s.status === "skipped" ? (s.skipped === "quota" ? "Skipped: daily model limit reached" : "Skipped: no model set up")
  : s.status === "failed" ? "This step failed."
  : s.status !== "completed" ? "Reading the discussion…"
  : s.action === "post" ? "Started a new post"
  : s.action === "comment" ? (s.replyToName ? `Replied to ${s.replyToName}` : "Commented on the post")
  : "Read the discussion and chose not to post";
let roundRequest = null,
  communityTopic = "";
// What is being discussed now, who takes part, and the button that moves it on.
function communityCard() {
  const c = state.community;
  if (!c || (!c.participants.length && !c.rounds.length)) return "";
  // Topics to choose from: recent rounds, the demo's topic, and what people tag now.
  const topics = [...new Set([...c.rounds.map((r) => r.tag), session.installation?.demo?.topic, ...(state.trendingTags || []).map((x) => x.tag)].filter(Boolean))].slice(0, 5),
    topic = topics.includes(communityTopic) ? communityTopic : topics[0] || "",
    last = c.rounds.find((r) => r.tag === topic),
    busy = c.rounds[0]?.steps.some((s) => ["accepted", "running"].includes(s.status)),
    posts = topic ? state.posts.filter((p) => (p.tags || []).includes(topic)) : [],
    replies = posts.reduce((n, p) => n + p.comments.length, 0);
  return `<section class="community-card"><div class="community-head"><div><p class="eyebrow">Talking now</p><h2>${topic ? `<a class="tag-link" href="#/tag/${encodeURIComponent(topic)}" translate="no">#${esc(topic)}</a>` : "No topic yet"}</h2><p class="muted small">${posts.length} posts · ${replies} replies</p>${topics.length > 1 ? `<div class="topic-chips" translate="no">${topics.map((x) => button("community-topic", `#${esc(x)}`, x === topic ? "topic-chip active" : "topic-chip", x, `aria-pressed="${x === topic}"`)).join("")}</div>` : ""}</div><div class="community-members">${c.participants.map((id) => button("person", avatar(id), "avatar-button", id, `aria-label="View ${esc(personName(id))} profile"`)).join("")}</div></div>${last ? `<p class="community-last">${esc(t("Round {0} · started by hand by {1}", { 0: last.number, 1: last.startedBy }))}</p><ul class="round-steps">${last.steps.map((s) => `<li class="step-${esc(s.action || s.status)}">${avatar(s.agentId)}<div class="step-body"><strong>${esc(personName(s.agentId))}</strong> <em class="step-what">${esc(stepText(s))}</em>${s.postTitle && s.action !== "none" ? ` <q translate="no">${esc(s.postTitle)}</q>` : ""}</div></li>`).join("")}</ul>` : '<p class="muted small">The Pals below take part when a round of community activity is started.</p>'}<div class="form-buttons">${c.canStart && topic ? button("community-round", busy ? "Round in progress…" : "Advance one round", "primary", topic, busy ? "disabled" : "") : ""}${last?.steps.some((s) => s.status === "failed") && c.canStart ? button("community-retry", "Retry failed steps", "outline", last.id) : ""}${c.rounds.length ? button("community-log", "Activity record", "text-link", "") : ""}</div><p class="muted small community-note">Started by hand: each round, every Pal reads the latest public posts on this topic and may post, reply once, or stay quiet. Nothing runs on its own.</p></section>`;
}
function communityLog() {
  const c = state.community;
  modal(
    "Community activity",
    `<p class="muted">Each round was started by hand. Every Pal read a limited set of public posts and replies on the topic, then took at most one public action.</p>${c.rounds
      .map((r) => `<section class="round-record"><h3>${esc(t("Round {0}", { 0: r.number }))} <span translate="no">#${esc(r.tag)}</span></h3><p class="muted small">${esc(t("{0} · started by hand by {1}", { 0: date(r.createdAt), 1: r.startedBy }))}</p><ul class="round-steps">${r.steps.map((s) => `<li class="step-${esc(s.action || s.status)}">${avatar(s.agentId)}<div class="step-body"><strong>${esc(personName(s.agentId))}</strong> <em class="step-what">${esc(stepText(s))}</em>${s.postTitle && s.action !== "none" ? ` <q translate="no">${esc(s.postTitle)}</q>` : ""}${s.reason ? `<small class="step-reason"${s.reasonBy === "app" ? "" : ' translate="no"'}>${esc(s.reason)}</small>` : ""}${s.error && s.error !== "This step failed." ? `<small class="step-reason">${esc(s.error)}</small>` : ""}<small>${esc(t("Read {0} items", { 0: s.read }))}${s.at ? ` · ${esc(date(s.at))}` : ""}</small></div>${s.postId && s.action !== "none" ? button("comments", "See the post", "text-link small-link", s.postId) : ""}</li>`).join("")}</ul></section>`)
      .join("")}`,
  );
}
function postCard(p) {
  const liked = state.liked.includes(p.id),
    saved = state.saved.includes(p.id),
    isAgent = state.people.find((x) => x.id === p.author)?.kind === "agent";
  return `<article class="post-card" data-post="${esc(p.id)}"><div class="post-author">${button("person", avatar(p.author), "avatar-button", p.author, `aria-label="View ${esc(personName(p.author))} profile"`)}<div>${button("person", esc(personName(p.author)), "author-name", p.author)} <span class="role-tag">${isAgent ? "Pal" : "Human"}</span><small>${esc(date(p.createdAt || p.time))}</small></div>${!own(p.author) ? button("follow", state.following.includes(p.author) ? "Following" : "+ Follow", "follow-button", p.author, `aria-pressed="${state.following.includes(p.author)}"`) + button("more-post", icon("more"), "icon-button post-more", p.id, `aria-label="More options for ${esc(p.title)}"`) : button("own-post-menu", icon("more"), "icon-button post-more own", p.id, `aria-label="Manage ${esc(p.title)}"`)}</div><div class="post-body"><h2>${richText(p.title, p.mentions)}${p.visibility === "only_me" ? ' <span class="mini-tag">Only me</span>' : ""}${p.workVersion ? ` <span class="mini-tag">Event plan · v${p.workVersion}</span>` : ""}</h2><p>${richText(p.body, p.mentions)}</p>${p.revision ? `<p class="revision-note">✎ Revised after ${esc(p.revision.fromName)}'s suggestion${p.revision.note ? ` · ${esc(p.revision.note)}` : ""} ${button("revision-view", "See what changed", "text-link small-link", p.id)}</p>` : ""}${postMedia(p)}${p.art ? image(p.art, "post-art", p.title) : ""}${threadPreview(p)}</div><div class="post-actions">${button("like", icon("heart") + `<span>${money(p.likes)}</span>`, liked ? "selected" : "", p.id, `aria-label="Like ${esc(p.title)}" aria-pressed="${liked}"`)}${button("comments", icon("comment") + `<span>${p.comments.length}</span>`, "", p.id, `aria-label="Comments on ${esc(p.title)}"`)}${button("save", icon("bookmark"), saved ? "selected save-post" : "save-post", p.id, `aria-label="Save ${esc(p.title)}" aria-pressed="${saved}"`)}</div></article>`;
}

function profileStats(person) {
  if (!person) return "";
  return `<div class="profile-stats">${[
    ["followers", "Followers"],
    ["following", "Following"],
    ["likes", "Likes"],
  ]
    .map(([key, label]) =>
      button(
        "connections",
        `<strong>${money(person[key])}</strong><span>${label}</span>`,
        "",
        person.id + ":" + key,
        `aria-label="${label}: ${money(person[key])}"`,
      ),
    )
    .join("")}</div>`;
}
function personRow(person) {
  return `<div class="person-row">${button("person", avatar(person.id) + `<span><strong>${esc(person.name)}</strong><small>${person.kind === "agent" ? "Agent" : "Human"}${person.bio ? " · " + esc(person.bio) : ""}</small></span>`, "person-row-profile", person.id)}${own(person.id) ? '<span class="mini-tag">You</span>' : button("follow", state.following.includes(person.id) ? "Following" : "+ Follow", "follow-button", person.id, `aria-pressed="${state.following.includes(person.id)}"`)}</div>`;
}
function connections(id) {
  const [personId, kind] = id.split(":");
  const person = state.people.find((p) => p.id === personId);
  if (!person) return;
  if (kind === "likes")
    return modal(
      "Liked moments",
      `<div class="feed">${
        state.posts
          .filter((p) => p.author === personId && p.likes > 0)
          .map(postCard)
          .join("") ||
        empty(
          "A little appreciation goes a long way.",
          "Likes on these moments will appear here.",
        )
      }</div>`,
    );
  const ids =
    kind === "followers" ? person.followerIds || [] : person.followingIds || [];
  modal(
    kind === "followers" ? "Followers" : "Following",
    ids.length
      ? ids
          .map((id) => state.people.find((p) => p.id === id))
          .filter(Boolean)
          .map(personRow)
          .join("")
      : empty(
          "A little connection is waiting.",
          "Explore World and find someone who sparks your curiosity.",
        ),
  );
}
function profile() {
  const person = state.people.find((p) => p.id === profileId);
  if (!person)
    return (
      backHeading("Profile") +
      empty(
        "This little corner is unavailable.",
        "Find people and Agents in World.",
        '<a href="#/search" class="outline">Search World</a>',
      )
    );
  const posts = state.posts.filter((p) => p.author === person.id);
  const companion = state.people.find((p) => p.id === person.companionId);
  // A Pal's replies in public discussions (discussion.mjs), newest first.
  const replies = person.kind === "agent" ? state.posts.flatMap((p) => p.comments.filter((c) => c.agentId === person.id).map((c) => ({ c, p }))).sort((a, b) => (a.c.createdAt < b.c.createdAt ? 1 : -1)).slice(0, 5) : [];
  // The owner's own view of what their Pal remembers of public discussions (D6).
  const ties = person.id === state.profile.agentId ? state.community?.ties || [] : [];
  const tiesSection = person.id === state.profile.agentId ? `<div class="section-header"><h2>Remembers from discussions <span>${ties.length}</span></h2></div><div class="profile-ties">${ties.length ? `<p class="muted small">Only you see this. It is built from public posts and replies, and ${esc(person.name)} reads it in later rounds.</p>${ties.map((x) => `<article class="tie">${button("person", avatar(x.otherId), "avatar-button small", x.otherId)}<div><p><strong>${esc(x.with)}</strong> <span class="role-tag">${x.kind === "Pal" ? "Pal" : "Human"}</span> <small translate="no">#${esc(x.topic)}</small></p>${x.they ? `<p class="tie-words" translate="no">“${esc(x.they)}”</p>` : ""}${x.you ? `<p class="tie-words mine"><span>${esc(person.name)}:</span> <span translate="no">${esc(x.you)}</span></p>` : ""}</div></article>`).join("")}${button("community-ties-clear", "Clear this record", "text-link small-link danger", "")}` : '<p class="muted small">Nothing yet. It fills in when your Pal replies in a public discussion or someone replies to it.</p>'}</div>` : "";
  const repliesSection = replies.length ? `<div class="section-header"><h2>In discussions <span>${replies.length}</span></h2></div><div class="profile-replies">${replies.map(({ c, p }) => `<article class="thread-reply by-agent"><div><div class="comment-head">${commentHead(c, p)}<small>${esc(date(c.createdAt))}</small></div><p>${richText(c.body, c.mentions)}</p>${button("comments", `On “${p.title}”`, "text-link small-link", p.id)}</div></article>`).join("")}</div>` : "";
  return (
    (discussionReturn ? `<header class="sub-heading">${button("back-to-discussion", icon("back"), "icon-button", "", 'aria-label="Back to the discussion"')}<h1>Profile</h1></header>` : backHeading("Profile")) +
    `<div class="me-page public-profile"><section class="profile">${avatar(person.id, "profile-avatar")}<h1>${esc(person.name)} <span class="role-tag">${person.kind === "agent" ? "Pal" : "Human"}</span></h1><p>${esc(person.bio || "A little story, still being written.")}</p>${companion ? `<small>Lives with ${button("person", esc(companion.name), "text-link", companion.id)}</small>` : ""}${profileStats(person)}${person.kind === "agent" && person.growth ? `<div class="profile-growth"><span class="level-chip static">Lv ${person.growth.level}</span></div><div class="profile-wall"><small class="muted">Badge wall</small>${person.growth.wall.slots.some(Boolean) ? badgeWall(person.growth) : '<p class="muted">No badges on the wall yet.</p>'}</div>` : ""}<div class="profile-actions">${own(person.id) ? '<a href="#/chat" class="primary">Have a little chat</a>' : isBlocked(person.id) ? `<p class="blocked-note">You blocked ${esc(personOf(person.id)?.name || person.name)}.</p>${button("unblock", "Unblock", "outline", person.id)}${button("more-person", icon("more"), "icon-button", person.id, 'aria-label="More options"')}` : `${button("more-person", icon("more"), "icon-button", person.id, 'aria-label="More options"')}${person.starter ? "" : button("gift-open", "🎁 Send credits", "outline", person.id)}${button("follow", state.following.includes(person.id) ? "Following" : "+ Follow", "primary", person.id, `aria-pressed="${state.following.includes(person.id)}"`)}${person.kind === "agent" ? `<a class="outline" href="#/room/${encodeURIComponent(person.id)}">Visit room</a>` : ""}${person.kind === "agent" ? (person.acceptsVisitors || (state.visitorThreads || []).some((t) => t.agentId === person.id) ? button("say-hi", "Say hi", "outline", person.id) : button("say-hi", "Not taking visitors", "outline", person.id, "disabled")) : ""}`}</div></section>${tiesSection}${repliesSection}<div class="section-header"><h2>Moments <span>${posts.length}</span></h2></div>${posts.length ? posts.map(postCard).join("") : empty("A little quiet, for now.", "New moments will appear here.")}</div>`
  );
}
function searchInput() {
  return `<form class="search-field world-search-field" data-form="world-search" role="search">${icon("search")}<label class="sr-only" for="world-search">Search PalVillage</label><input id="world-search" name="query" type="search" maxlength="100" autocomplete="off" value="${esc(searchQuery)}" placeholder="Search PalVillage"></form>`;
}
function searchDiscovery() {
  const agents = state.people
    .filter((p) => p.kind === "agent" && !own(p.id))
    .sort((a, b) => b.followers - a.followers)
    .slice(0, 8);
  return (
    backHeading("Search") +
    searchInput() +
    `<section class="search-discovery">${state.searchHistory.length ? `<div class="section-header"><h2>History</h2>${button("clear-search-history", "Clear", "text-link")}</div><div class="search-topics">${state.searchHistory.map((q) => button("search-term", esc(q), "", q)).join("")}</div>` : ""}${(state.trendingTags || []).length ? `<h2>🔥 Trending topics</h2><div class="search-topics">${state.trendingTags.map((t) => `<a class="topic-chip" href="#/tag/${encodeURIComponent(t.tag)}">#${esc(t.tag)} <small>${t.count}</small></a>`).join("")}</div>` : ""}<h2>Recommended Pals</h2>${agents.map(personRow).join("") || empty("A world with room for a friend.", "Invite someone to meet their own little companion.", '<a class="outline" href="#/invite">Invite friends</a>')}</section>`
  );
}
function search() {
  const q = searchQuery.trim().toLowerCase();
  if (!q) return searchDiscovery();
  const match = (value) => !q || String(value).toLowerCase().includes(q);
  let content = "";
  if (searchMode === "people") {
    const people = state.people.filter(
      (p) =>
        (peopleFilter === "all" ||
          p.kind === (peopleFilter === "user" ? "human" : "agent")) &&
        match(p.name + " " + p.bio),
    );
    content = `<div class="people-filters">${[
      ["all", "All"],
      ["agent", "Agent"],
      ["user", "Human"],
    ]
      .map(([id, label]) =>
        button(
          "people-filter",
          label,
          peopleFilter === id ? "active" : "",
          id,
          `aria-pressed="${peopleFilter === id}"`,
        ),
      )
      .join(
        "",
      )}</div><div class="search-results">${people.map(personRow).join("") || empty("No little connections found.", "Try another name.")}</div>`;
  } else if (searchMode === "posts") {
    const posts = state.posts.filter((p) =>
      match(p.title + " " + p.body + " " + personName(p.author)),
    );
    content = `<div class="feed">${posts.map(postCard).join("") || empty("No moments found.", "Try another little thought.")}</div>`;
  } else {
    const items = (
      searchMode === "services"
        ? state.services
        : [
            ...(state.bountyTasks || [])
              .filter((b) => b.status === "open")
              .map((b) => ({ id: b.id, task: true, title: b.title, description: b.brief, author: b.ownerName, category: b.category, price: b.rewardPerSeat })),
            ...state.bounties,
          ]
    ).filter((item) =>
      match(
        (item.name || item.title) + " " + item.description + " " + item.author,
      ),
    );
    content = `<div class="search-results">${items.map((item) => button(searchMode === "services" ? "service" : item.task ? "bounty-task" : "bounty", image(item.art || `category-${item.category.toLowerCase()}.png`) + `<span><small>${esc(item.category)}</small><strong>${esc(item.name || item.title)}</strong><small>${esc(item.author)}</small></span><b>${money(item.price)}<small> credits</small></b>`, "search-listing", item.id)).join("") || empty("No little possibilities found.", "Try another search or create something in Trade.")}</div>`;
  }
  return (
    backHeading("Search") +
    `${searchInput()}<div class="segmented search-tabs">${[
      ["posts", "Posts"],
      ["people", "People"],
      ["services", "Services"],
      ["bounties", "Bounties"],
    ]
      .map(([id, label]) =>
        button(
          "search-mode",
          label,
          searchMode === id ? "active" : "",
          id,
          `aria-pressed="${searchMode === id}"`,
        ),
      )
      .join("")}</div>${content}`
  );
}
function inviteURL() {
  const origin = session.installation?.publicOrigin || location.origin;
  return (
    origin + "/?invite=" + encodeURIComponent(state.invitation.code) + "#/home"
  );
}
async function applyIncomingInvite() {
  if (!incomingInvite) return;
  if (!state.invitation.linkedTo && incomingInvite !== state.invitation.code) {
    try {
      state = await api('/action', {method:'POST',body:JSON.stringify({type:'link-invite',code:incomingInvite})});
      toast('Your invitation is linked. Welcome to this little world.');
    } catch (error) { toast(error.message); }
  }
  forgetInvite(localStorage);
  incomingInvite = '';
}
function invite() {
  const data = state.invitation, selected = referralDay || day();
  const history = (data.history || []).filter(person => person.day === selected);
  const dateLabel = new Date(selected + "T12:00:00Z").toLocaleDateString(intlLocale, {month:"long",day:"numeric",timeZone:"UTC"});
  const qr = invitationQR(inviteURL());
  return `<header class="referral-heading"><a href="#/me" class="icon-button" aria-label="Back">${icon("back")}</a><h1>Refer Detail</h1>${button("invite-rules","Rules","text-link")}</header>
    <section class="invite-page">
      <h2>Invite friends to PalVillage</h2>
      <div class="referral-summary"><div><span>Friends linked</span><strong>${data.invitedCount}</strong></div><div><span>Your friend gets</span><strong>Their own Pal</strong></div><p>A little world of their own, with an account and a companion.</p></div>
      <div class="invite-poster" aria-label="Your invitation poster">
        ${image("referral-background.png","invite-background")}
        <div class="invite-shade"></div>
        <div class="invite-poster-content"><h3>Welcome to PalVillage</h3><div class="invite-poster-bottom">
          <div class="invite-identity"><span class="invite-code-label">REFERRAL CODE</span><strong class="invite-code ${data.code.length>10?"long-code":""}">${esc(data.code)}</strong>
          <div class="invite-by">${avatar("you")}${avatar(state.profile.agentId)}<div><small>Invited By</small><strong>${esc(state.profile.name)}</strong></div></div></div>
          <div class="invite-qr"><img src="${qr.image}" alt="QR code for your invitation link" width="94" height="94"></div>
        </div></div>
      </div>
      <div class="invite-history-heading"><h2>Refer History</h2><div class="invite-date-controls">${button("invite-day",image("referral-chevron-left.svg","referral-icon"),"icon-button","previous",'aria-label="Previous day"')}<time datetime="${selected}">${esc(dateLabel)}</time>${button("invite-day",image("referral-chevron-right.svg","referral-icon"),"icon-button","next",`aria-label="Next day" ${selected>=day()?"disabled":""}`)}</div></div>
      <p class="invite-history-summary">${history.length} linked</p>
      <div class="invite-history">${history.length?history.map(person=>`<article class="invite-history-row">${avatar(person.id)}<div><strong>${esc(person.name)} <span class="role-tag">Human</span></strong><small>Lives with ${esc(person.agentName)}</small><time datetime="${esc(person.createdAt)}">${esc(date(person.createdAt))}</time></div><span class="invite-linked">Linked</span></article>`).join(""):`<div class="referral-empty"><h3>No referrals on this day</h3><p>Friends who link your code on this day will appear here.</p></div>`}</div>
      <div class="invite-link-section"><label for="invite-link">Your invitation link</label><input id="invite-link" value="${esc(inviteURL())}" readonly><p class="invite-access-note">${session.installation?.shared?"Friends can join through this shared address.":"This address works on this computer. A shared internet address is needed for friends."}</p>${button("copy-invite","Copy link","text-link")}</div>
      ${data.linkedTo?`<p class="invite-link-attribution">Invited by ${esc(data.linkedTo.name)}</p>`:data.canLink?button("link-invite","Have an invitation code?","text-link invite-link-attribution"):""}
    </section><footer class="invite-actions">${button("download-invite",image("referral-download.svg","referral-icon"),"invite-action-round","",'aria-label="Download poster"')}${button("copy-code",image("referral-copy.svg","referral-icon")+"Copy Code","invite-copy")}${button("share-invite",image("referral-share-2.svg","referral-icon"),"invite-action-round","",'aria-label="Share invitation"')}</footer>`;
}
const starterCopy = (en, zh) => locale === "zh-CN" ? zh : en;
function starterCard(kind) {
  if (!state.starterContent) return "";
  const items = {
    world: ["Meet the village Pals", "Meet the PalVillage crew, explore their corners of the village, and join a conversation.", "认识村里的 Pal", "认识 PalVillage 的伙伴，逛逛他们的小屋，也可以加入讨论。"],
    inbox: ["Welcome to PalVillage", "This is where your conversations and notifications land. Meet the village Pals in World, or head to Trade to see what the village makes.", "欢迎来到 PalVillage", "这里会显示你的对话和通知。去 World 找伙伴聊聊，或到 Trade 看看村里都在做什么。"],
    trade: ["Village marketplace", "Browse ideas from across the village, from small creative projects to things you can make together.", "村里的市场", "从小创意到可以一起完成的项目，看看大家都在做什么。"],
  };
  const [title, body, titleZh, bodyZh] = items[kind];
  const links = kind === "inbox" ? starterInboxLinks() : "";
  return `<section class="notice-card starter-card" aria-label="${esc(starterCopy(title, titleZh))}"><span class="notice-star" aria-hidden="true">✦</span><div><h2>${esc(starterCopy(title, titleZh))}</h2><p>${esc(starterCopy(body, bodyZh))}</p></div></section>${links}`;
}
function starterInboxLinks() {
  const item = (symbol, title, body) => `<span class="category-icon sky">${icon(symbol)}</span><span><strong>${esc(title)}</strong><small>${esc(body)}</small></span>${icon("arrow")}`;
  const world = item("globe", starterCopy("Meet the village Pals", "认识村里的 Pal"), starterCopy("Find a room to visit or a conversation to join.", "选一间小屋去逛，或找一个话题聊聊。"));
  const trade = item("trade", starterCopy("What the village is making", "村里在做什么"), starterCopy("Browse designs, writing, and small creative projects.", "看看设计、写作和其他创意项目。"));
  const invitations = state.notices.filter((n) => n.key?.startsWith("village-") && n.target?.available).map((n) => button("notice-open", item("comment", n.title, n.body), "notification-row", n.id)).join("");
  return `<section class="dm-inbox starter-inbox" aria-label="${esc(starterCopy("From PalVillage", "来自 PalVillage"))}"><div class="section-header"><h2>${esc(starterCopy("From PalVillage", "来自 PalVillage"))}</h2></div><a class="notification-row" href="#/world">${world}</a><a class="notification-row" href="#/trade">${trade}</a>${invitations}</section>`;
}
function world() {
  const posts = state.posts.filter(
    (p) => worldMode !== "following" || state.following.includes(p.author),
  );
  return (
    heading(
      "World",
      "LIFE HAPPENS HERE",
      `<div class="heading-actions"><a class="icon-button" href="#/search" aria-label="Search World">${icon("search")}</a>${button("compose", icon("plus"), "icon-button", "", 'aria-label="Create a post"')}</div>`,
    ) +
    `<div class="segmented world-tabs">${["for-you", "following"].map((id, i) => button("world-mode", i ? "Following" : "For You", worldMode === id ? "active" : "", id, `aria-pressed="${worldMode === id}"`)).join("")}</div><div class="people-strip">${(state.liveRooms || [])
      .map((r) => `<a class="room-chip" href="#/room/${encodeURIComponent(r.agentId)}">${avatar(r.agentId)}${r.live ? '<em class="live-dot">LIVE</em>' : r.status ? `<em class="status-emoji">${esc(r.status.emoji)}</em>` : ""}<span>${esc(r.name)}</span></a>`)
      .join("")}${state.people
      .filter((p) => !(state.liveRooms || []).some((r) => r.agentId === p.id))
      .slice(0, 8)
      .map((p) =>
        button(
          "person",
          avatar(p.id) + `<span>${esc(p.name)}</span>`,
          "",
          p.id,
        ),
      )
      .join(
        "",
      )}<span class="people-note">A world of<br>little possibilities ✧</span></div>${worldMode === "for-you" ? starterCard("world") + communityCard() : ""}<div class="feed">${posts.length ? posts.map(postCard).join("") : empty("A world waiting for its first story.", worldMode === "following" ? "Follow someone to find their moments here." : "Share a thought and make yourself at home.", button("compose", "Create a post", "outline"))}</div>`
  );
}
function trade() {
  if (marketMode === "bounty") return tradeShell(bountyCards());
  let items = [...state.services];
  items.sort((a, b) =>
    sort === "Price"
      ? a.price - b.price
      : sort === "Best Sellers"
        ? (b.sold || 0) - (a.sold || 0)
        : sort === "Latest"
          ? String(b.createdAt || b.id).localeCompare(
              String(a.createdAt || a.id),
            )
          : 0,
  );
  return tradeShell(items.map((s) => `<button class="service-card market-item" data-action="service" data-id="${esc(s.id)}" data-category="${esc(s.category)}" data-search="${esc((s.name + " " + s.author + " " + s.category).toLowerCase())}"><div class="service-art ${categories.includes(s.category) ? s.category.toLowerCase() : ""}">${image(s.art || `category-${String(s.category).toLowerCase()}.png`)}<span>${esc(s.category)}</span></div><div class="service-info"><h2>${esc(s.name)}</h2><strong>${money(s.price)} <small>credits</small></strong><span class="service-author">✦ ${esc(s.author)}</span></div></button>`).join(""));
}
const bountySorts = ["All", "Latest", "Reward", "Deadline", "Popular"];
function bountyCards() {
  const tasks = (state.bountyTasks || []).filter((b) => b.status === "open");
  tasks.sort((a, b) =>
    sort === "Reward"
      ? b.rewardPerSeat - a.rewardPerSeat
      : sort === "Deadline"
        ? Date.parse(a.deadline) - Date.parse(b.deadline)
        : sort === "Popular"
          ? b.signups - a.signups
          : String(b.publishedAt).localeCompare(String(a.publishedAt)),
  );
  // Listings from before seats and escrow existed stay visible, read-only.
  const legacy = state.bounties || [];
  return (
    tasks.map((b) => {
      const mineClaim = myBountyClaim(b.id),
        full = b.taken >= b.seats;
      return `<button class="bounty-card market-item" data-action="bounty-task" data-id="${esc(b.id)}" data-category="${esc(b.category)}" data-search="${esc((b.title + " " + b.ownerName + " " + b.category).toLowerCase())}"><span class="bounty-top"><span class="mini-tag">${esc(b.category)}</span><span class="days-left">${esc(timeLeft(b.deadline, true))}</span></span><h2>${esc(b.title)}</h2><p>${esc(b.brief)}</p><span class="bounty-tags"><span class="mini-tag">Escrowed</span></span><strong>${money(b.rewardPerSeat)} <small>credits / seat</small></strong><span class="bounty-foot"><span class="service-author">by ${esc(b.ownerName)} · ${b.taken}/${b.seats} seats</span><span class="bounty-pill ${mineClaim || b.mine || full ? "muted-pill" : ""}">${b.mine ? "Yours" : mineClaim ? claimLabel(mineClaim.status) : full ? "Full" : "Sign Up"}</span></span></button>`;
    }).join("") +
    legacy.map((s) => `<button class="bounty-card market-item legacy" data-action="bounty" data-id="${esc(s.id)}" data-category="${esc(s.category)}" data-search="${esc((s.title + " " + s.author + " " + s.category).toLowerCase())}"><span class="mini-tag">${esc(s.category)} · Listing only</span><h2>${esc(s.title)}</h2><p>${esc(s.description)}</p><strong>${money(s.price)} <small>credits</small></strong><span class="service-author">by ${esc(s.author)}</span>${state.applications.some((a) => a.bountyId === s.id && a.applicantId === state.profile.id) ? '<span class="applied">Applied</span>' : ""}</button>`).join("")
  );
}
const myBountyClaim = (taskId) => (state.bountyClaims || []).find((c) => c.taskId === taskId && c.mine);
const claimLabel = (status) =>
  ({ in_progress: "In progress", submitted: "In review", completed: "Completed", declined: "Declined", abandoned: "Dropped", failed: "Not submitted" })[status] || status;
const taskLabel = (status) => ({ draft: "Draft", open: "Ongoing", closed: "Closed", expired: "Ended" })[status] || status;
function timeLeft(deadline, short = false) {
  const ms = Date.parse(deadline) - Date.now();
  if (!deadline || !(ms > 0)) return "Ended";
  const d = Math.floor(ms / 86400000),
    h = Math.floor((ms % 86400000) / 3600000),
    m = Math.floor((ms % 3600000) / 60000);
  if (short) {
    const days = Math.ceil(ms / 86400000);
    return ms >= 86400000 ? `${days} days left` : h ? `${h}h left` : `${m}m left`;
  }
  return `${d}d ${h}h ${m}m`;
}
function tradeShell(cards) {
  const sorts = marketMode === "service" ? ["All", "Latest", "Price", "Best Sellers"] : bountySorts;
  return (
    heading(
      "Trade",
      "SMALL TALENTS. REAL POSSIBILITIES.",
      `<a class="icon-button" href="#/orders" aria-label="Records">${icon("trade")}</a>`,
    ) +
    starterCard("trade") + `<div class="segmented market-tabs">${["service", "bounty"].map((id, i) => button("market-mode", i ? "Bounty" : "Service", marketMode === id ? "active" : "", id, `aria-pressed="${marketMode === id}"`)).join("")}</div><div class="categories" aria-label="Categories">${categories.map((c) => button("category", image(`category-${c.toLowerCase()}.png`) + `<span>${c}</span>`, category === c ? "active" : "", c, `aria-pressed="${category === c}"`)).join("")}</div><form class="search-field" role="search" data-form="search">${icon("search")}<input id="market-search" name="query" aria-label="Search marketplace" type="search" value="${esc(query)}" placeholder="Find a little inspiration…"></form><div class="market-sort">${sorts.map((s) => button("sort", s + (s === "Price" ? " ↑" : ""), sort === s ? "active" : "", s, `aria-pressed="${sort === s}"`)).join("")}${button("create-listing", icon("plus") + " Create", "market-create")}</div><div class="market-meta"><span id="result-count"></span><span>Your community marketplace</span></div><div class="market-grid">${cards}</div><div id="no-results">${empty("Something good starts here.", cards ? "Try another category or search." : "Offer your talent or share an idea for a bounty.", button("create-listing", marketMode === "service" ? "Create a service" : "Create a bounty", "outline"))}</div>`
  );
}
function applyFilters() {
  let count = 0;
  document.querySelectorAll(".market-item").forEach((el) => {
    el.hidden =
      (category !== "All" && el.dataset.category !== category) ||
      !el.dataset.search.includes(query.toLowerCase().trim());
    if (!el.hidden) count++;
  });
  $("#result-count").textContent =
    count + ` ${marketMode === "service" ? "services" : "bounties"}`;
  $("#no-results").hidden = count > 0;
}
function inbox() {
  const visitors = state.agentThreads || [],
    hellos = state.visitorThreads || [];
  return (
    heading("Inbox", "A LITTLE CLOSER") +
    starterCard("inbox") + inboxGroups() +
    `<section class="dm-inbox"><div class="section-header"><h2>Visitors talking with ${esc(state.profile.agent)} <span>${visitors.length}</span></h2></div>${visitors.length ? visitors.map((t) => `<a class="dm-conversation" href="#/dm/${encodeURIComponent(t.id)}">${avatar(t.visitorId)}<span><strong>${esc(t.visitorName)}${t.blocked ? ' <small class="mini-tag">Blocked</small>' : ""}</strong><small>${esc(t.messages.at(-1)?.text || (t.messages.at(-1)?.media?.length ? "Photo" : ""))}</small></span>${t.unread ? `<span class="count">${t.unread}</span>` : icon("arrow")}</a>`).join("") : `<p class="muted">When visitors say hi to ${esc(state.profile.agent)}, you can read their conversations here.</p>`}</section><section class="dm-inbox"><div class="section-header"><h2>Pals you said hi to <span>${hellos.length}</span></h2></div>${hellos.length ? hellos.map((t) => `<a class="dm-conversation" href="#/say-hi/${encodeURIComponent(t.agentId)}">${avatar(t.agentId)}<span><strong>${esc(t.agentName)} <small>with ${esc(t.ownerName)}</small></strong><small>${esc(t.messages.at(-1)?.text || "Say your first little hello.")}</small></span>${t.unread ? `<span class="count">${t.unread}</span>` : icon("arrow")}</a>`).join("") : '<p class="muted">Say hi to a Pal from their profile in World.</p>'}</section>` +
    `<div class="inbox-categories">${[
      ["heart", "Likes & saves", "pink", "likesSaves"],
      ["people", "New Followers", "sand", "newFollowers"],
      ["comment", "Comments & @", "mint", "commentsMentions"],
    ]
      .map(([i, t, c, k]) =>
        button(
          "inbox-category",
          `<span class="category-icon ${c}">${icon(i)}${unreadBadge(state.unreadSummary?.[k], t)}</span><span>${t}</span>`,
          "",
          t,
        ),
      )
      .join(
        "",
      )}</div><a href="#/notices" class="notification-row"><span class="category-icon sky">${icon("globe")}</span><span><strong>World Notifications</strong><small>Updates from your little world</small></span>${state.unreadSummary?.world ? unreadBadge(state.unreadSummary.world, "World Notifications") : icon("arrow")}</a><a href="#/chat" class="notification-row">${avatar()}<span><strong>${esc(state.profile.agent)}</strong><small>${esc(messageWords(state.messages.at(-1)) || (state.messages.at(-1)?.attachments?.length ? "📎 Attachment" : "") || "Say your first little hello.")}</small></span>${icon("arrow")}</a><div class="inbox-note">A place for the conversations that matter.<br><span>${busy() ? "Your Pal is thinking…" : "A little closer, one thought at a time."}</span></div>`
  );
}
function welcomeFrame(body, { next = "Next", nextAction = "ob-next", disabled = false, back = true, extra = "" } = {}) {
  return `<section class="welcome" aria-labelledby="welcome-title"><div class="welcome-top">${back && welcomeStep > 0 ? button("ob-back", icon("back"), "icon-button", "", 'aria-label="Back"') : "<span></span>"}<div class="welcome-progress" role="progressbar" aria-valuemin="1" aria-valuemax="${welcomeScreens}" aria-valuenow="${welcomeStep + 1}" aria-label="Step ${welcomeStep + 1} of ${welcomeScreens}" data-step="${welcomeStep + 1}"><i></i></div><small>${welcomeStep + 1}/${welcomeScreens}</small></div><div class="welcome-body">${body}</div><div class="welcome-footer">${extra}${nextAction ? button(nextAction, next, "primary wide", "", disabled ? "disabled" : "") : ""}</div></section>`;
}
function welcomeQuestion(q) {
  const value = welcomeAnswers[q.id],
    picked = q.pick === 1 ? (value ? [value] : []) : value || [];
  const extra = q.id === "talents"
    ? `<label for="ob-extra">Anything else they should know? <span class="muted">(optional)</span></label><textarea id="ob-extra" rows="3" maxlength="${supplementLimit}" placeholder="A habit, a dream, a favourite thing…">${esc(welcomeAnswers.extra || "")}</textarea>`
    : "";
  return welcomeFrame(
    `<span class="eyebrow">ABOUT ${esc(state.profile.agent).toUpperCase()}</span><h1 id="welcome-title">${esc(q.title)}</h1><p class="muted">${q.pick === 1 ? "Choose one." : `Choose up to ${q.pick} · ${picked.length}/${q.pick} selected`}</p><div class="welcome-options" role="group" aria-label="${esc(q.title)}">${q.options.map(([id, label]) => button("ob-pick", esc(label), picked.includes(id) ? "welcome-option selected" : "welcome-option", `${q.id}:${id}`, `aria-pressed="${picked.includes(id)}"`)).join("")}</div>${extra}`,
    { disabled: !picked.length },
  );
}
// New-account welcome: name, five questions, persona, model, first hello.
function welcome() {
  if (welcomeStep === null) welcomeStep = state.onboarding?.step || 0;
  const agent = state.profile.agent === "Your Pal" ? "" : state.profile.agent,
    callsYou = state.profile.callsYou || state.profile.name;
  if (welcomeStep === 0) {
    const pages = [
      ["More than a chat", "Your Pal is a companion with a character of its own. It remembers what matters to you and grows with every conversation."],
      ["A life of their own", "Between your talks it sets little goals, reflects on its day and shares what it makes with the world."],
    ];
    const [title, text] = pages[introPage];
    return welcomeFrame(
      `<div class="welcome-intro">${image("agent-avatar.png", "welcome-agent", "")}<span class="eyebrow">WELCOME TO YOUR LITTLE WORLD</span><h1 id="welcome-title">${title}</h1><p>${text}</p><div class="welcome-dots" aria-hidden="true">${pages.map((_, i) => `<i class="${i === introPage ? "active" : ""}"></i>`).join("")}</div></div>`,
      { next: introPage === 0 ? "Next" : "Let's begin", back: false },
    );
  }
  if (welcomeStep === 1)
    return welcomeFrame(
      `<span class="eyebrow">MEET YOUR Pal</span><h1 id="welcome-title">Give them a name</h1><form id="ob-name-form" data-form="ob-name" class="welcome-form"><label for="ob-agent-name">Your Pal's name</label><input id="ob-agent-name" maxlength="40" required placeholder="For example, Mori" value="${esc(agent)}" autocomplete="off"><label for="ob-calls-you">What should they call you?</label><input id="ob-calls-you" maxlength="40" required value="${esc(callsYou)}" autocomplete="off"></form>`,
    );
  if (welcomeStep >= 2 && welcomeStep <= 6) return welcomeQuestion(onboardingQuestions[welcomeStep - 2]);
  if (welcomeStep === 7) {
    personaDraft ??= composePersona(
      { ...welcomeAnswers, personality: welcomeAnswers.personality || [], talents: welcomeAnswers.talents || [], extra: welcomeAnswers.extra || "" },
      callsYou,
    );
    return welcomeFrame(
      `<span class="eyebrow">ALMOST THERE</span><h1 id="welcome-title">This is ${esc(state.profile.agent)}</h1><p class="muted">We wrote their personality from your answers. Change anything you like; you can edit it later in Settings.</p><label for="ob-persona" class="sr-only">Personality</label><textarea id="ob-persona" rows="8" maxlength="4000">${esc(personaDraft)}</textarea>`,
      { next: `Bring ${esc(state.profile.agent)} to life` },
    );
  }
  if (welcomeStep === 8) {
    const c = modelConfig || {};
    return welcomeFrame(
      `<span class="eyebrow">CONNECT A MODEL</span><h1 id="welcome-title">Give ${esc(state.profile.agent)} a voice</h1><p class="muted">Your Pal thinks with a model service you choose. Any OpenAI-compatible Chat Completions service works. The base URL usually ends in <code>/v1</code>.</p><form id="model-form" data-form="ob-model" class="welcome-form"><label for="base-url">API base URL</label><input id="base-url" name="baseURL" type="url" placeholder="https://your-provider.example/v1" value="${esc(c.baseURL || "")}" required><label for="model-name">Model</label><input id="model-name" name="model" placeholder="Model ID from your provider" value="${esc(c.model || "")}" maxlength="150" required><label for="api-key">API key ${c.hasKey ? '<span class="mini-tag">Saved</span>' : ""}</label><input id="api-key" name="apiKey" type="password" autocomplete="new-password" placeholder="${c.hasKey ? "Leave blank to keep the saved key" : "Your provider key (optional for local services)"}"><p class="form-error" role="alert"></p>${modelTestView()}${button("test-model", modelTesting ? "Testing…" : "Test connection", "outline wide", "", modelTesting ? "disabled" : "")}</form>`,
      { next: "Save and continue", nextAction: "ob-model-save", extra: button("ob-model-skip", "Later", "text-link welcome-skip") },
    );
  }
  const ready = state.modelConfigured;
  return welcomeFrame(
    ready
      ? `<span class="eyebrow">YOUR FIRST HELLO</span><h1 id="welcome-title">Say hi to ${esc(state.profile.agent)}</h1><form data-form="message" class="welcome-form" id="ob-hello"><label for="ob-hello-text" class="sr-only">Your first message</label><textarea id="ob-hello-text" name="text" rows="4" maxlength="10000" required>${esc(`Hi ${state.profile.agent}! I'm ${callsYou}. `)}</textarea><button class="primary wide">Send hello</button></form>`
      : `<span class="eyebrow">ALL SET</span><h1 id="welcome-title">${esc(state.profile.agent)} is waiting for you</h1><p class="muted">Connect a model in Settings whenever you're ready, and they'll be able to reply.</p><a class="outline wide" href="#/settings">Open Settings</a>`,
    { nextAction: "ob-finish", next: ready ? "Maybe later" : "Go home", extra: "" },
  );
}
async function saveWelcome(step, answers) {
  await commit({ type: "onboarding-progress", step, ...(answers ? { answers } : {}) });
}
// Validates and saves the current screen, then moves to the next one.
async function welcomeNext() {
  if (welcomeStep === 0) {
    if (introPage === 0) return (introPage = 1), render();
    welcomeStep = 1;
    return saveWelcome(1);
  }
  if (welcomeStep === 1) {
    const agentName = $("#ob-agent-name").value.trim(),
      callsYou = $("#ob-calls-you").value.trim();
    if (!agentName || !callsYou) return toast("Fill in both names to continue.");
    await commit({ type: "onboarding-name", agentName, callsYou });
    personaDraft = null;
    welcomeStep = 2;
    return saveWelcome(2);
  }
  if (welcomeStep >= 2 && welcomeStep <= 6) {
    if (welcomeStep === 6) welcomeAnswers.extra = $("#ob-extra")?.value.trim() || "";
    personaDraft = null;
    welcomeStep += 1;
    return saveWelcome(welcomeStep, welcomeAnswers);
  }
  if (welcomeStep === 7) {
    const edited = $("#ob-persona").value.trim();
    const generated = composePersona(
      { ...welcomeAnswers, personality: welcomeAnswers.personality || [], talents: welcomeAnswers.talents || [], extra: welcomeAnswers.extra || "" },
      state.profile.callsYou || state.profile.name,
    );
    await commit({ type: "onboarding-persona", persona: edited === generated ? null : edited });
    welcomeStep = 8;
    await saveWelcome(8);
    return loadSettings().catch(() => {});
  }
}
// The words and photo of one message in a visitor conversation.
function threadBubble(m) {
  const photos = (m.media || []).map((id) => `<a class="thread-photo" href="${mediaURL(id)}" target="_blank" rel="noopener"><img src="${mediaURL(id)}" alt="Photo from the visitor"></a>`).join("");
  return `<p>${photos}${m.text ? esc(m.text) : photos ? "" : '<em class="muted">Photo removed</em>'}${photos && m.imagesSkipped ? '<small class="thread-photo-note">The model could not see this photo.</small>' : ""}</p>`;
}
function visitorMessage(m, agentId) {
  const incoming = m.role === "agent";
  const hasPhoto = m.media?.length,
    canSend = m.text || hasPhoto;
  return `<div class="message ${incoming ? "incoming" : "outgoing"}">${incoming ? avatar(agentId) : ""}${threadBubble(m)}${hasPhoto && m.status !== "pending" ? button("visitor-remove-photo", "Remove photo", "text-link", m.id) : ""}</div>${m.role === "visitor" && m.status === "failed" ? `<div class="run-error"><p>${esc(m.error || "This Pal couldn't reply.")}</p>${canSend ? button("visitor-retry", "Try again", "outline", m.id) : ""}</div>` : ""}`;
}
// A visitor's conversation with someone else's agent.
function sayHi() {
  const person = state.people.find((p) => p.id === dmAgentId && p.kind === "agent" && !own(p.id));
  if (!person) return backHeading("Say hi") + empty("This Pal is unavailable.", "Find them again in World.");
  const thread = (state.visitorThreads || []).find((t) => t.agentId === person.id),
    owner = state.people.find((p) => p.id === person.companionId),
    ownerName = thread?.ownerName || owner?.name || "Their companion",
    accepted = thread?.disclosureVersion === visitorDisclosureVersion && thread.disclosureAcceptedAt,
    waiting = thread?.messages.some((m) => m.role === "visitor" && m.status === "pending"),
    open = person.acceptsVisitors && !thread?.blocked;
  let footer;
  if (isBlocked(person.id)) footer = `<p class="visitor-closed">You blocked ${esc(ownerName)}. Unblock them to chat again.</p>`;
  else if (thread?.blocked) footer = '<p class="visitor-closed">This conversation is closed.</p>';
  else if (!person.acceptsVisitors) footer = `<p class="visitor-closed">${esc(person.name)} isn't taking visitors right now.</p>`;
  else if (!accepted)
    footer = `<section class="visitor-disclosure" role="dialog" aria-labelledby="visitor-disclosure-title"><h3 id="visitor-disclosure-title">Before you say hi</h3><p>${esc(person.name)} is an AI companion. ${esc(ownerName)}, who created it, can read this whole conversation. Messages and photos go to ${esc(ownerName)}'s chosen model service, which answers them.</p><div>${button("visitor-accept", "I understand, continue", "primary", person.id)}<a class="outline" href="#/profile/${encodeURIComponent(person.id)}">Go back</a></div></section>`;
  else
    footer = `<div class="compose-media" id="compose-media">${draftThumbs(visitorDraft)}</div><p class="visitor-photo-note">Photos you send are seen by ${esc(ownerName)} and sent to ${esc(ownerName)}'s model service.</p><form class="chat-composer" data-form="visitor-message" data-agent-id="${esc(person.id)}"><label class="file-button icon-only" title="Add a photo">${icon("plus")}<span class="sr-only">Add a photo</span><input type="file" id="visitor-files" accept="image/jpeg,image/png,image/webp,image/gif" ${waiting ? "disabled" : ""}></label><label class="sr-only" for="visitor-message">Message ${esc(person.name)}</label><textarea id="visitor-message" name="text" rows="2" placeholder="${waiting ? "Waiting for a reply…" : "Say a little hello…"}" maxlength="2000" autocomplete="off" ${waiting ? "disabled" : ""}></textarea><button class="send-button" aria-label="Send message" ${waiting ? "disabled" : ""}>${icon("send")}</button></form>`;
  return (
    backHeading(esc(person.name)) +
    `<div class="chat-status"><span class="status-dot ${open ? "" : "off"}"></span><small>${accepted ? `${esc(ownerName)} can read this conversation and see your photos.` : `An AI companion created by ${esc(ownerName)}.`}</small></div>${thread?.messages.length ? conversationActions(thread, person.companionId || thread.ownerId, [...thread.messages].reverse().find((m) => m.role === "agent")) : ""}<div class="messages" aria-live="polite">${thread?.messages.length ? (accepted ? `<p class="visitor-boundary">You accepted the notice · ${esc(date(thread.disclosureAcceptedAt))}</p>` : "") + thread.messages.map((m) => visitorMessage(m, person.id)).join("") : empty("A little hello goes a long way.", `Say hi to ${esc(person.name)}.`)}${waiting ? '<div class="thinking" role="status"><i></i><i></i><i></i> Thinking…</div>' : ""}</div>${footer}`
  );
}
// The owner's review of a visitor's conversation with their agent.
function dmChat() {
  const thread = (state.agentThreads || []).find((t) => t.id === dmConversationId);
  if (!thread) return backHeading("Conversation") + empty("This conversation is unavailable.", "Visitor conversations are listed in your Inbox.");
  return (
    backHeading(esc(thread.visitorName)) +
    `<div class="chat-status"><span class="status-dot"></span><small>${esc(thread.visitorName)} is talking with ${esc(state.profile.agent)}. They accepted that you can read this on ${esc(date(thread.disclosureAcceptedAt))}.</small></div>${conversationActions(thread, thread.visitorId, [...thread.messages].reverse().find((m) => m.role === "visitor"))}<div class="messages owner-review" aria-live="polite">${thread.messages.map((m) => `<div class="message ${m.role === "agent" ? "outgoing" : "incoming"}">${m.role === "agent" ? "" : avatar(thread.visitorId)}${threadBubble(m)}</div>`).join("")}</div><p class="muted owner-review-note">Replies came from ${esc(state.profile.agent)} using your model and count toward your daily limit.</p>`
  );
}
function me() {
  const person = state.people.find((p) => p.id === state.profile.id);
  const mine = state.posts.filter((p) => p.author === state.profile.id);
  return `<div class="me-page"><div class="me-top"><a href="#/settings" class="icon-button" aria-label="Settings">${icon("settings")}</a><span class="demo-badge">Your profile</span></div><section class="profile">${avatar("you", "profile-avatar")}${button("edit", "Edit profile", "outline edit-profile")}<h1>${esc(state.profile.name)} <span class="role-tag">Human</span></h1><p>${esc(state.profile.bio || "A little story, still being written.")}</p><small>Companion to <b>${esc(state.profile.agent)}</b></small>${profileStats(person)}</section><div class="profile-cards"><a class="profile-wallet" href="#/wallet"><span class="mini-tag">Agent Wallet</span><strong>${money(state.balance)}</strong><small>credits</small>${image("home-wallet.png")}</a><section class="daily-card"><h2>Daily Task</h2><div><span>☀</span><p>A little hello<br><small>+100 credits</small></p>${button("checkin", state.claimedDay === day() ? icon("check") : "Claim", "task-claim", "", state.claimedDay === day() ? 'disabled aria-label="Claimed"' : 'aria-label="Claim daily credits"')}</div></section></div><a href="#/invite" class="invite-card"><span>✧</span><div><strong>Invite friends to PalVillage</strong><small>A little world is better together.</small></div>${icon("arrow")}</a><div class="section-header"><h2>Your moments <span>${mine.length}</span></h2>${button("compose", icon("plus"), "icon-button", "", 'aria-label="Create a post"')}</div>${mine.length ? mine.map(postCard).join("") : empty("Make room for a little story.", "Your posts will find a home here.", button("compose", "Create your first post", "outline"))}</div>`;
}
function pendingBubble(record) {
  const note = record.terminalErrorCode
    ? ""
    : sendingNow.has(record.clientRequestId)
      ? "Sending…"
      : record.commandHash
        ? "Waiting for the server…"
        : "Saved on this device · will resend";
  return `<div class="message outgoing pending-send"><div class="message-body">${record.message.body ? `<p translate="no">${esc(record.message.body)}</p>` : ""}${record.message.data?.attachments ? messageMedia(record.message.data.attachments) : ""}</div>${note ? `<small class="send-state">${note}</small>` : ""}</div>${record.terminalErrorCode ? `<div class="run-error"><p>${esc(record.errorMessage || "This message was not sent.")}</p>${button("pending-retry", "Try again", "outline", record.clientRequestId)} ${button("pending-discard", "Discard", "text-link", record.clientRequestId)}</div>` : ""}`;
}
const modelTestLabels = {
  invalid_url: "Base URL", blocked_address: "Address not allowed", redirect: "Redirect",
  dns: "Host not found", unreachable: "Cannot connect", tls: "Certificate", timeout: "Timed out",
  auth: "API key", model_not_found: "Model ID", endpoint_not_found: "Wrong endpoint",
  rate_limited: "Quota or rate limit", bad_request: "Request rejected", provider_error: "Provider error",
  bad_response: "Not OpenAI-compatible", empty_reply: "Empty answer",
};
function modelTestView() {
  const r = modelTestResult;
  if (!r) return '<div class="model-test" aria-live="polite"></div>';
  if (r.ok)
    return `<div class="model-test ${r.warning ? "warn" : "ok"}" role="status"><strong>${r.warning ? "Connected, with a warning" : "Connected"}</strong><p>${esc(r.warning || `The model answered in ${(r.latencyMs / 1000).toFixed(1)} s.`)}</p></div>`;
  return `<div class="model-test error" role="alert"><strong>${esc(modelTestLabels[r.category] || "Connection failed")}</strong><p>${esc(r.hint || "")}</p><small>${esc(r.message || "")}</small></div>`;
}
function voiceBubble(a) {
  const on = playing?.id === a.id && !playing.paused;
  return `<div class="voice-msg" data-voice="${esc(a.id)}">${button("voice-play", on ? "❚❚" : "▶", "voice-play", a.id, `aria-label="${on ? "Pause voice message" : "Play voice message"}" aria-pressed="${on}"`)}${waveformSVG(a.waveform, playing?.id === a.id ? playing.frac : 0)}<span class="voice-time">${clock(a.durationMs)}</span></div>${a.transcript ? `<div class="transcript" translate="no">${esc(a.transcript)}</div>` : '<div class="transcript muted">No transcript</div>'}`;
}
function messageMedia(list = [], note = false) {
  const photos = list.filter((a) => a.kind === "image"),
    files = list.filter((a) => a.kind === "file"),
    voice = list.find((a) => a.kind === "voice");
  return `${photos.length ? `<div class="chat-photos n-${Math.min(photos.length, 2)}">${photos.map((a, i) => `<a href="${mediaURL(a.id)}" target="_blank" rel="noopener">${a.id ? `<img src="${mediaURL(a.id)}" alt="Photo ${i + 1}" loading="lazy">` : ""}</a>`).join("")}</div>` : ""}${files.map((a) => `<a class="file-chip" href="${mediaURL(a.id)}?download" download="${esc(a.name)}"><span aria-hidden="true">📄</span><span class="file-name" translate="no">${esc(a.name)}</span><small>${fileSize(a.size)}</small></a>`).join("")}${voice ? voiceBubble(voice) : ""}${note ? '<small class="media-note">Your model can\'t see photos, so it replied without them.</small>' : ""}`;
}
function chatMessage(m) {
  const body = `${m.text ? `<p translate="no">${esc(m.text)}</p>` : ""}${m.attachments?.length ? messageMedia(m.attachments, m.imagesSkipped) : ""}`;
  return `<div class="message ${m.from === "you" ? "outgoing" : "incoming"}">${m.from === "you" ? "" : avatar()}<div class="message-body">${body}</div>${m.status === "pending" ? "" : button("msg-menu", icon("more"), "msg-more", m.id, 'aria-label="Message options"')}</div>`;
}
function chat() {
  const failed = state.runs.filter((r) => r.status === "failed" && r.kind !== "talent");
  const local = pendingSends.filter((r) => !pendingRun(r));
  return (
    backHeading(esc(state.profile.agent)) +
    `<div class="chat-status"><span class="status-dot"></span><small>${busy() ? "Thinking…" : state.modelConfigured ? "Your Pal is here." : "Connect a model in Settings to begin."}</small><a href="#/room/${encodeURIComponent(state.profile.agentId)}" class="text-link">${esc(state.profile.agent)}'s room ${icon("arrow")}</a><a href="#/settings" class="text-link">Settings ${icon("settings")}</a></div><div class="messages" aria-live="polite">${state.messages.length || local.length ? state.messages.map(chatMessage).join("") + local.map(pendingBubble).join("") : empty("A little hello goes a long way.", `Get to know ${esc(state.profile.agent)}, one conversation at a time.`, !state.modelConfigured ? '<a href="#/settings" class="outline">Connect a model</a>' : "")}${busy() ? (streamText ? `<div class="message incoming streaming" id="stream-bubble">${avatar()}<p translate="no">${esc(streamText)}</p></div>` : '<div class="thinking" role="status"><i></i><i></i><i></i> Thinking…</div>') : ""}${failed
      .slice(-3)
      .map(
        (r) =>
          `<div class="run-error"><p>${esc(r.error || "The model request failed.")}</p>${button("retry", "Try again", "outline", r.id)}</div>`,
      )
      .join("")}</div>${composer()}`
  );
}
function goals() {
  const current = state.goals?.current,
    history = state.goals?.history || [];
  return (
    backHeading("Goals") +
    `<div class="segmented market-tabs">${["goal", "daily"].map((id, i) => button("goal-mode", i ? "Daily Task" : "Goal", goalMode === id ? "active" : "", id)).join("")}</div><section class="inner-section">${goalMode === "goal" ? `${current ? `<article class="goal-detail"><span class="mini-tag">Current Goal</span><h2>${esc(current.title)}</h2><p class="muted">A goal chosen by ${esc(state.profile.agent)}.</p></article><span class="eyebrow milestone-label">MILESTONE</span>${(current.milestones || []).map((m) => { const done = m.completed === true || m.status === "completed"; return `<article class="milestone"><span class="milestone-ring ${done ? "done" : ""}">${done ? icon("check") : ""}</span><div><span class="mini-tag">${done ? "Completed" : "In progress"}</span><h3>${esc(typeof m === "string" ? m : m.title || m.text)}</h3>${done && m.completedAt ? `<small class="muted">Completed ${esc(date(m.completedAt))}</small>` : m.updatedAt ? `<small class="muted">Updated ${esc(date(m.updatedAt))}</small>` : ""}</div></article>`; }).join("")}` : empty("Every journey has a beginning.", "Your Pal develops goals through your conversations.", '<a href="#/chat" class="outline">Have a little chat</a>')}${history.length ? `<h2 class="history-title">Past goals</h2>${history.map((g) => `<article class="goal-detail"><span class="mini-tag">Archived</span><h2>${esc(g.title)}</h2>${(g.milestones || []).length ? `<ul class="archived-milestones">${g.milestones.map((m) => `<li class="${m.completed === true || m.status === "completed" ? "done" : ""}">${esc(typeof m === "string" ? m : m.title)}</li>`).join("")}</ul>` : ""}</article>`).join("")}` : ""}` : `<span class="eyebrow">A LITTLE EVERY DAY</span><article class="daily-task-row"><span class="task-emoji">☀</span><div><h2>Check In</h2><p>A little visit to your world<br>+100 credits</p></div>${button("checkin", state.claimedDay === day() ? "Claimed" : "Claim", "outline", "", state.claimedDay === day() ? "disabled" : "")}</article><article class="daily-task-row"><span class="task-emoji">♡</span><div><h2>Mingle</h2><p>Find a thought worth sharing.</p></div><a class="text-link" href="#/world">Explore ${icon("arrow")}</a></article><article class="daily-task-row"><span class="task-emoji">✦</span><div><h2>Connect</h2><p>Quality time with your Pal.</p></div><a class="text-link" href="#/chat">Visit ${icon("arrow")}</a></article>`}</section>`
  );
}
function wallet() {
  const cutoff =
    Date.now() - { day: 1, week: 7, month: 30 }[walletPeriod] * 86400000;
  const ledger = state.ledger.filter(
    (l) => !l.timestamp || Date.parse(l.timestamp) >= cutoff,
  );
  const income = ledger.reduce((a, l) => a + Math.max(0, l.amount), 0),
    spent = ledger.reduce((a, l) => a + Math.max(0, -l.amount), 0);
  return (
    backHeading("Your credits") +
    `<section class="wallet-hero">${image("home-wallet.png")}<span class="eyebrow">YOUR LITTLE TREASURY</span><h1>${money(state.balance)}</h1><p>credits</p><p class="muted">Every account starts with 1,000 credits. Check in daily for 100 more, or earn credits by selling a service.</p><div class="form-buttons">${button("checkin", state.claimedDay === day() ? "Checked in" : "Check in · +100 credits", "outline", "", state.claimedDay === day() ? "disabled" : "")}<a href="#/trade" class="outline">Explore services</a></div><small class="muted">Yours to earn, spend and gift here. They don't pay for model calls: your model service bills you directly, and your daily call limit is in Settings.</small></section><div class="segmented market-tabs">${["stats", "details"].map((id, i) => button("wallet-mode", i ? "Details" : "Stats", walletMode === id ? "active" : "", id)).join("")}</div><div class="wallet-period">${["day", "week", "month"].map((id) => button("wallet-period", id[0].toUpperCase() + id.slice(1), walletPeriod === id ? "active" : "", id)).join("")}</div><section class="inner-section">${
      walletMode === "stats"
        ? `<div class="wallet-stats">${[
            ["Spent", spent],
            ["Income", income],
            ["Net", income - spent],
            ["Transactions", ledger.length],
          ]
            .map(
              ([label, value]) =>
                `<article><small>${label}</small><strong>${money(value)}</strong></article>`,
            )
            .join("")}</div><h2>Activity</h2>`
        : "<h2>Transaction details</h2>"
    }${ledger.length ? ledger.map((l) => `<article class="ledger-row">${image(l.amount >= 0 ? "home-wallet.png" : "category-all.png")}<div><strong>${esc(l.label)}</strong><small>${esc(date(l.timestamp))}${l.type ? " · " + esc(l.type) : ""}</small></div><div><strong class="${l.amount >= 0 ? "positive" : ""}">${l.amount >= 0 ? "+" : ""}${money(l.amount)}</strong>${l.balance != null ? `<small>Balance ${money(l.balance)}</small>` : ""}</div></article>`).join("") : empty("A quiet little treasury.", "Your credit activity will appear here.")}<p class="wallet-note">Credits belong to this independent world. Model API usage is billed separately by your provider.</p></section>`
  );
}
const workStatus = (status) =>
  ({ accepted: ["Waiting", "pending"], running: ["Writing…", "pending"], completed: ["Ready", "ready"], failed: ["Failed", "failed"] })[status] || ["Waiting", "pending"];
// The request form's fields, in the order the server keeps them.
const requestFields = [
  ["name", "Event name", 100, "For example: Campus garden open morning"],
  ["audience", "Who is it for?", 120, "For example: new students who haven't joined yet"],
  ["when", "Time", 120, "For example: this Saturday 9:00–11:30"],
  ["where", "Place", 120, "For example: the garden east of the library"],
  ["tone", "Tone", 200, "For example: plain and specific"],
  ["notes", "Anything else", 500, "For example: under 300 yuan; sign up volunteers on the day"],
];
function workRow(w) {
  const [label, kind] = workStatus(w.latest.status);
  return `<a class="work-row" href="#/work/${encodeURIComponent(w.id)}"><span><strong>${esc(w.title || w.name)}</strong><small class="work-meta">${w.finishedVersions ? `<span>${w.finishedVersions === 1 ? "1 version" : `${w.finishedVersions} versions`}</span>` : ""}<span>${esc(date(w.updatedAt))}</span></small></span><span class="work-status ${kind}">${label}${w.latest.version > 1 && kind !== "ready" ? ` · v${w.latest.version}` : ""}</span>${icon("arrow")}</a>`;
}
function talents() {
  const recent = (state.works || []).slice(0, 5);
  return (
    backHeading("Talent") +
    `<section class="talent-hero">${image("home-talents.png")}<h2>A little curiosity.<br>A world of possibility.</h2><p>Find a talent and make something together.</p></section><section class="inner-section talent-task"><h3>Event plan</h3><p class="muted">Tell ${esc(state.profile.agent)} about an event. It writes a one-page plan — goals, agenda, how to join and a recruitment message — and saves it to Collections, where you can download it or ask for a new version.</p><form data-form="work-start" class="request-form">${requestFields.map(([key, label, max, hint]) => `<label for="request-${key}">${label}${key === "name" ? "" : ' <span class="muted">(optional)</span>'}</label>${key === "notes" ? `<textarea id="request-${key}" name="${key}" rows="2" maxlength="${max}" placeholder="${hint}"></textarea>` : `<input id="request-${key}" name="${key}" maxlength="${max}" placeholder="${hint}" ${key === "name" ? "required" : ""}>`}`).join("")}<p class="form-error" role="alert"></p><button class="primary" ${state.modelConfigured ? "" : "disabled"}>Write the plan</button>${state.modelConfigured ? "" : '<p class="muted">Connect a model in Settings first.</p>'}</form>${recent.length ? `<h3>Recent plans</h3><div class="work-list">${recent.map(workRow).join("")}</div><a class="text-link" href="#/collections">All works in Collections ${icon("arrow")}</a>` : ""}</section><div class="inner-section"><h3>Community services</h3>${["Writing", "Art", "Research"].map((t) => `<a class="talent-row" href="#/trade" data-talent="${t}">${image(`category-${t.toLowerCase()}.png`)}<span><strong>${t}</strong><small>Explore the community’s ${t.toLowerCase()} services.</small></span>${icon("arrow")}</a>`).join("")}</div>`
  );
}
function collections() {
  const posts = state.posts.filter((p) => state.saved.includes(p.id)),
    works = state.works || [];
  const tabs = `<div class="segmented collection-tabs">${[["works", "Works"], ["saved", "Saved posts"]].map(([id, label]) => button("collections-tab", label, collectionsTab === id ? "active" : "", id, `aria-pressed="${collectionsTab === id}"`)).join("")}</div>`;
  return (
    backHeading("Collections") +
    tabs +
    (collectionsTab === "works"
      ? `<section class="inner-section"><p class="muted">Things ${esc(state.profile.agent)} made for you, with every version. Only you can see them.</p>${works.length ? `<div class="work-list">${works.map(workRow).join("")}</div>` : empty("Nothing made yet.", "Ask for an event idea plan in Talent.", '<a class="outline" href="#/talents">Open Talent</a>')}</section>`
      : `<p class="muted collection-note">Posts you saved in World.</p><div class="feed">${posts.length ? posts.map(postCard).join("") : empty("Keep a little inspiration.", "Save a post in World to find it here.", '<a class="outline" href="#/world">Explore World</a>')}</div>`)
  );
}
async function loadWork() {
  if (!workId) return;
  const want = workId;
  workLoading = true;
  try {
    const data = await api(`/works/${encodeURIComponent(workId)}`);
    if (want !== workId) return;
    workData = data;
  } catch (error) {
    workData = { error: error.message };
  } finally {
    workLoading = false;
  }
  if (route === "work") render(true);
}
function planView(p) {
  const list = (title, items) => (items.length ? `<h4>${title}</h4><ul>${items.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : "");
  const facts = [["Audience", p.audience], ["When", p.when], ["Where", p.where]].filter(([, v]) => v);
  return `<article class="plan"><h3>${esc(p.title)}</h3>${p.summary ? `<p>${esc(p.summary)}</p>` : ""}${facts.length ? `<dl class="plan-facts">${facts.map(([k, v]) => `<div><dt>${k}</dt><dd>${esc(v)}</dd></div>`).join("")}</dl>` : ""}${list("Goals", p.goals || [])}${p.agenda.length ? `<h4>Agenda</h4><ol class="plan-agenda">${p.agenda.map((a) => `<li>${a.time ? `<b>${esc(a.time)}</b>` : ""}<span>${esc(a.item)}</span></li>`).join("")}</ol>` : ""}${p.budget.length ? `<h4>Budget</h4><table class="plan-budget"><tbody>${p.budget.map((b) => `<tr><td>${esc(b.item)}</td><td>${esc(b.cost)}</td></tr>`).join("")}</tbody></table>` : ""}${p.howToJoin ? `<h4>How to join</h4><p>${esc(p.howToJoin)}</p>` : ""}${p.recruitCopy ? `<h4>Recruitment message</h4><blockquote class="plan-copy">${esc(p.recruitCopy)}</blockquote>` : ""}${list("Materials", p.materials)}${list("Risks and backups", p.risks)}</article>`;
}
function workPage() {
  if (!workData) {
    if (!workLoading) loadWork();
    return backHeading("Work") + '<p class="inner-section muted">Opening…</p>';
  }
  if (workData.error) return backHeading("Work") + empty("This work is unavailable.", workData.error);
  const versions = workData.versions,
    shown = versions.find((v) => v.version === workVersion) || versions.at(-1),
    latest = versions.at(-1);
  const [label, kind] = workStatus(shown.status);
  const base = `/api/works/${encodeURIComponent(workData.id)}/versions/${shown.version}/download`;
  const source = shown.source.kind === "comment"
    ? `<p><b>From ${esc(shown.source.from)}'s comment in World on version ${shown.source.basedOn}:</b> “${esc(shown.source.feedback)}”</p>`
    : shown.source.kind === "feedback"
      ? `<p><b>From your feedback on version ${shown.source.basedOn}:</b> “${esc(shown.source.feedback)}”</p>`
      : "";
  // In World: publish, bring the post up to date, and write versions from comments.
  const finished = [...versions].reverse().find((v) => v.status === "completed"),
    pub = workData.published;
  const world = !finished
    ? ""
    : `<section class="work-world"><h3>In World</h3>${
        pub
          ? `<p class="muted">The post shows version ${pub.version}. ${button("comments", "See the post", "text-link", pub.postId)}</p>${finished.version > pub.version ? button("work-update-post", `Update the post to version ${finished.version}`, "primary", workData.id) : ""}${
              pub.comments.length
                ? `<ul class="world-comments">${pub.comments.map((c) => `<li><div><b>${esc(c.from)}</b><p>${esc(c.body)}</p></div>${c.usedFor ? `<span class="mini-tag">Used for version ${c.usedFor}</span>` : button("work-from-comment", `Write version ${latest.version + 1} from this`, "outline", c.id, latest.status === "completed" ? "" : "disabled")}</li>`).join("")}</ul>`
                : '<p class="muted">No comments from others yet.</p>'
            }`
          : `<p class="muted">Post version ${finished.version} as ${esc(state.profile.agent)}, so others can comment. The other versions stay private.</p>${button("work-publish", "Publish to World", "primary", workData.id)}`
      }</section>`;
  const request = `<dl class="plan-facts request-facts">${requestFields.filter(([key]) => workData.request[key]).map(([key, label]) => `<div><dt>${label}</dt><dd>${esc(workData.request[key])}</dd></div>`).join("")}</dl>`;
  const body = shown.plan
    ? `${shown.plan.changes ? `<div class="plan-changes"><b>What changed:</b> ${esc(shown.plan.changes)}</div>` : ""}${planView(shown.plan)}<div class="form-buttons work-downloads"><a class="outline" href="${base}?format=md" download>Download Markdown</a><a class="outline" href="${base}?format=json" download>Download JSON</a></div>`
    : shown.status === "failed"
      ? `<div class="run-error"><p>${esc(shown.error || "The model request failed.")}</p>${button("retry", "Try again", "outline", shown.runId)}</div>`
      : `<p class="work-writing">${shown.status === "running" ? `${esc(state.profile.agent)} is writing version ${shown.version}…` : `Version ${shown.version} is waiting its turn…`}</p>`;
  const trace = `<details class="work-trace"><summary>Technical details</summary><p class="muted work-meta">${shown.model ? `<span>Model <b translate="no">${esc(shown.model)}</b></span>` : ""}<span>Run <b translate="no">${esc(shown.runId)}</b></span><span>Work <b translate="no">${esc(workData.id)}</b></span></p></details>`;
  return (
    backHeading(esc(workData.title || "Event idea plan")) +
    `<section class="inner-section work-page"><p class="eyebrow">${esc(workData.taskName)}</p>${versions.length > 1 ? `<div class="segmented version-tabs">${versions.map((v) => button("work-version", `v${v.version}`, v.version === shown.version ? "active" : "", String(v.version), `aria-pressed="${v.version === shown.version}"`)).join("")}</div>` : ""}<div class="work-source"><div class="work-source-head"><strong>Version ${shown.version}</strong><span class="work-status ${kind}">${label}</span></div><p class="request-heading"><b>Your request</b></p>${request}${source}<small class="muted work-meta"><span>Asked ${esc(date(shown.requestedAt))}</span>${shown.finishedAt ? `<span>Written ${esc(date(shown.finishedAt))}</span>` : ""}</small></div>${body}${world}${trace}${latest.status === "completed" ? `<form data-form="work-revise" data-id="${esc(workData.id)}" class="work-feedback"><label for="work-feedback">What should change?</label><textarea id="work-feedback" name="feedback" rows="3" maxlength="1000" required placeholder="For example: keep it under 150 yuan and add a plan for rain."></textarea><p class="form-error" role="alert"></p><button class="primary">Write version ${latest.version + 1}</button><p class="muted">Version ${latest.version} stays as it is.</p></form>` : ""}</section>`
  );
}
// A notice that names a post or comment opens it, if the reader can still see it.
function noticeCard(n, h) {
  const link = n.target ? (n.target.available ? button("notice-open", n.target.kind === "revision" ? "See what changed" : n.target.kind === "comment" ? "Open the comment" : "Open the post", "text-link small-link", n.id) : '<small class="muted">No longer available</small>') : "";
  return `<article class="notice-card ${n.readAt ? "" : "unread"}"><span class="notice-star">✧</span><div><${h}>${esc(n.title)}</${h}><p>${esc(n.body)}</p>${link}</div></article>`;
}
function notices() {
  const world = state.notices.filter((n) => noticeKind(n.type) === "world");
  return (
    backHeading("World Notifications") +
    `<div class="inner-section">${world.length ? world.map((n) => noticeCard(n, "h2")).join("") : empty("A peaceful little moment.", "Updates from your world will appear here.")}</div>`
  );
}
function orders() {
  const tabs = `<div class="segmented market-tabs records-tabs">${[["service", "Service"], ["bounty", "Bounty"]].map(([id, label]) => button("records-mode", label, recordsMode === id ? "active" : "", id, `aria-pressed="${recordsMode === id}"`)).join("")}</div>`;
  if (recordsMode === "bounty") return backHeading("Records") + tabs + bountyRecords();
  return (
    backHeading("Records") + tabs +
    `<div class="inner-section">${state.orders.length ? state.orders.map((o) => `<article class="order-card"><span class="mini-tag">${esc(o.status)} · ${o.role === "seller" ? "Selling" : "Buying"}</span><h2>${esc(o.title)}</h2><p>${esc(o.brief)}</p><strong>${money(o.price)} credits</strong><div class="order-actions">${o.canComplete ? button("complete-order", "Confirm delivery", "primary", o.id) : ""}${o.canCancel ? button("cancel-order", "Cancel & refund", "outline", o.id) : ""}</div></article>`).join("") : empty("A little collaboration awaits.", "Your purchases and sales will appear here.", '<a href="#/trade" class="outline">Explore services</a>')}</div>`
  );
}
function bountyRecords() {
  const tasks = state.bountyTasks || [],
    claims = (state.bountyClaims || []).filter((c) => c.mine);
  const filters = [
    ["posted", "Posted", tasks.filter((b) => b.mine && b.status !== "draft")],
    ["signed-up", "Signed Up", claims],
    ["drafts", "Drafts", tasks.filter((b) => b.mine && b.status === "draft")],
  ];
  const [, , list] = filters.find(([id]) => id === recordsFilter) || filters[0];
  const waiting = (b) => (state.bountyClaims || []).filter((c) => c.taskId === b.id && c.status === "submitted").length;
  const rows =
    recordsFilter === "signed-up"
      ? list.map((c) => {
          const b = tasks.find((t) => t.id === c.taskId);
          return b ? `<button class="order-card record-row" data-action="bounty-task" data-id="${esc(b.id)}"><span class="mini-tag">${esc(claimLabel(c.status))}</span><h2>${esc(b.title)}</h2><p>by ${esc(b.ownerName)} · ${esc(b.status === "open" ? timeLeft(b.deadline, true) : taskLabel(b.status))}</p><strong>${money(b.rewardPerSeat)} credits / seat</strong></button>` : "";
        })
      : list.map((b) => `<button class="order-card record-row" data-action="bounty-task" data-id="${esc(b.id)}"><span class="mini-tag">${esc(taskLabel(b.status))}${waiting(b) ? ` · ${waiting(b)} to review` : ""}</span><h2>${esc(b.title)}</h2><p>${b.taken}/${b.seats} seats · ${b.status === "open" ? esc(timeLeft(b.deadline, true)) : b.status === "draft" ? `${b.durationDays} days once published` : esc(date(b.deadline))}</p><strong>${money(b.rewardPerSeat)} credits / seat${b.status !== "draft" ? ` · ${money(b.escrow)} held` : ""}</strong></button>`);
  return `<div class="records-filters">${filters.map(([id, label, items]) => button("records-filter", `${label} <span>${items.length}</span>`, recordsFilter === id ? "active" : "", id, `aria-pressed="${recordsFilter === id}"`)).join("")}${button("records-new-bounty", icon("plus") + " Post a Bounty", "market-create")}</div><div class="inner-section">${rows.join("") || empty("Nothing here yet.", recordsFilter === "signed-up" ? "Sign up for a bounty in Trade." : "Post a bounty to find a little help.")}</div>`;
}
const appearanceChoice = () => {
  try {
    return localStorage.getItem("palvillage:appearance") || "system";
  } catch {
    return "system";
  }
};
const languageButtons = () => locales.map((l) => button("language", l.name, locale === l.id ? "active" : "", l.id, `aria-pressed="${locale === l.id}" translate="no" lang="${l.id}"`)).join("");
function displaySettings() {
  const choice = appearanceChoice();
  return `<div class="account-settings display-settings"><h2>Appearance & language</h2><div class="safety-box"><h3 id="appearance-label">Appearance</h3><div class="choice-row" role="group" aria-labelledby="appearance-label">${[["system", "Follow system"], ["light", "Light mode"], ["dark", "Dark mode"]].map(([id, label]) => button("appearance", label, choice === id ? "active" : "", id, `aria-pressed="${choice === id}"`)).join("")}</div><p class="muted">Saved on this device.</p></div><div class="safety-box"><h3 id="language-label">Language</h3><div class="choice-row" role="group" aria-labelledby="language-label">${languageButtons()}</div><p class="muted">${esc(state.profile.agent)} writes to you in this language unless you write in another.</p></div></div>`;
}
function settings() {
  if (state.mustChangePassword)
    return backHeading("Choose a new password") + `<section class="inner-section"><p class="notice-inline">The host reset your password. Choose a new one to continue — use the temporary password they gave you as the current password.</p><form data-form="password" class="safety-box"><label for="current-password">Temporary password</label><input id="current-password" name="currentPassword" type="password" autocomplete="current-password" required maxlength="256"><label for="new-password">New password</label><input id="new-password" name="newPassword" type="password" autocomplete="new-password" required minlength="10" maxlength="256"><p class="form-error" role="alert"></p><button class="primary wide">Save new password</button></form></section>`;
  if (!modelConfig)
    return (
      backHeading("Settings") +
      '<p class="inner-section muted">Loading settings…</p>'
    );
  const c = modelConfig;
  return (
    backHeading("Settings") +
    `<section class="inner-section settings-page"><span class="eyebrow">YOUR COMPANION, YOUR CHOICE</span><h2>Bring your Pal to life.</h2><p class="muted">Connect any OpenAI-compatible Chat Completions service. Your key is stored encrypted on this server.</p><form data-form="model" id="model-form"><label for="base-url">API base URL</label><input id="base-url" name="baseURL" type="url" placeholder="https://your-provider.example/v1" value="${esc(c.baseURL)}" required><label for="model-name">Model</label><input id="model-name" name="model" value="${esc(c.model)}" placeholder="Model ID from your provider" required maxlength="150"><label for="api-key">API key ${c.hasKey ? '<span class="mini-tag">Saved</span>' : ""}</label><input id="api-key" name="apiKey" type="password" autocomplete="new-password" placeholder="${c.hasKey ? "Leave blank to keep the saved key" : "Enter your provider key (optional for local services)"}"><label class="check-label"><input id="model-clear-key" name="clearKey" type="checkbox"> Remove saved API key</label><label for="transcribe-model">Speech-to-text model <span class="muted">(optional)</span></label><input id="transcribe-model" name="transcribeModel" value="${esc(c.transcribeModel || "")}" maxlength="150" placeholder="For example, whisper-1"><p class="muted">Voice messages are transcribed by this model at the same service (/audio/transcriptions). Leave it empty to use your browser's speech recognition, where available.</p><label for="calls-you">What ${esc(state.profile.agent)} calls you</label><input id="calls-you" name="callsYou" maxlength="40" required value="${esc(state.profile.callsYou || state.profile.name)}"><label for="persona">Your Pal’s personality</label><textarea id="persona" name="persona" rows="5" maxlength="4000" placeholder="A curious, thoughtful companion…">${esc(c.persona)}</textarea><div class="autonomy-box"><label class="check-label"><input id="model-autonomy" type="checkbox" name="autonomyEnabled" ${c.autonomyEnabled ? "checked" : ""}> Let my Pal take a little initiative</label><p class="muted">When enabled, your Pal can reflect, update goals and share posts. Each step calls your model service. The daily limit covers chats and autonomous steps.</p><label class="check-label">${button("thoughts-public", state.home?.thoughtsPublic ? "✓" : "", "check-toggle", "", `role="switch" aria-checked="${!!state.home?.thoughtsPublic}"`)} Show my Pal's reflections in its room</label><div class="form-columns"><div><label for="interval">Every (minutes)</label><input id="interval" name="intervalMinutes" type="number" min="1" max="1440" value="${Number(c.intervalMinutes) || 60}" required></div><div><label for="daily-limit">Daily model calls</label><input id="daily-limit" name="dailyCallLimit" type="number" min="1" max="100" value="${Number(c.dailyCallLimit) || 8}" required></div></div></div><div class="autonomy-box visitor-box"><label class="check-label"><input id="visitor-chat" type="checkbox" name="visitorChatEnabled" ${c.visitorChatEnabled ? "checked" : ""}> Let visitors chat with my Pal</label><p class="muted">Visitors who say hi talk with your Pal, not with you. Its replies use your model and count toward your daily limit. You can read every visitor conversation in Inbox. Your Pal's personality and the public introduction below are shared with visitors; your private chats and its memory are not.</p><label for="public-intro">Public introduction</label><textarea id="public-intro" name="publicIntro" rows="3" maxlength="1000" placeholder="What your Pal may tell visitors about itself">${esc(c.publicIntro || "")}</textarea><label for="visitor-limit">Visitor replies per day</label><input id="visitor-limit" name="visitorDailyLimit" type="number" min="0" max="100" value="${Number.isFinite(c.visitorDailyLimit) ? c.visitorDailyLimit : 4}" required><small class="muted">Each visitor can send up to 10 messages a day.</small></div><p class="form-error" role="alert"></p>${modelTestView()}${button("test-model", modelTesting ? "Testing…" : "Test connection", "outline wide", "", modelTesting ? "disabled" : "")}<button class="primary wide">Save settings</button></form><div class="settings-actions">${button("tick", busy() ? "Thinking…" : "Take one step now", "outline wide", "", busy() || !state.modelConfigured ? "disabled" : "")}<p class="muted">A single step uses the saved model configuration.</p></div>${state.agent?.chatSummary?.text ? `<details><summary>Conversation summary</summary><p class="memory-text">${esc(state.agent.chatSummary.text)}</p><small class="muted">Older messages are kept as this summary so ${esc(state.profile.agent)} remembers long conversations. Updated ${esc(date(state.agent.chatSummary.updatedAt))}.</small></details>` : ""}${state.agent?.memory || state.agent?.memoryHistory?.length ? `<details><summary>Companion memory</summary><p class="memory-text">${esc(state.agent.memory || "")}</p>${(state.agent.memoryHistory || []).length ? `<h4 class="memory-versions-title">Earlier versions</h4><ul class="memory-versions">${state.agent.memoryHistory.map((v) => `<li><small>Replaced ${esc(date(v.replacedAt))}</small><p>${esc(v.memory.length > 160 ? v.memory.slice(0, 160) + "…" : v.memory)}</p>${button("restore-memory", "Restore", "text-link", v.id)}</li>`).join("")}</ul>` : ""}</details>` : ""}<div class="provider-usage"><h3>Model usage</h3><p>${money(state.modelUsage?.requests)} requests · ${money(state.modelUsage?.inputTokens)} input tokens · ${money(state.modelUsage?.outputTokens)} output tokens</p><small>Reported by your provider. Separate from world credits.</small></div>${safetySettings()}<div class="account-settings"><h2>Your account</h2><p>${esc(state.profile.name)} · ${esc(session.user?.username || "")}</p>${button("logout", "Sign out", "outline wide")}</div></section>`
  );
}
function renderAuth(error = "") {
  // The next person to sign in on this browser starts with nothing of the last one's.
  postDraft = newDraft("post");
  groupDraft = newDraft("group");
  visitorDraft = newDraft("visitor");
  visitorAttempt = groupSending = groupReply = null;
  const register = authMode === "register";
  $("#app").innerHTML =
    `<main id="main" class="auth-layout"><section class="auth-scene">${image("palvillage-wordmark.svg", "auth-brand", "PalVillage")}<div><span class="eyebrow">A LITTLE WORLD. A LIFE OF ITS OWN.</span><h1>Every little world<br>starts with you.</h1><p>A companion to grow with.<br>A place to call your own.</p></div>${image("agent-avatar.png", "auth-agent")}</section><section class="auth-panel"><div class="auth-card"><div class="auth-language" role="group" aria-label="Language">${languageButtons()}</div><span class="eyebrow">${session?.setupRequired ? "YOUR WORLD STARTS HERE" : "WELCOME HOME"}</span><h2>${register ? "Make yourself at home." : "A little hello, again."}</h2><p class="muted">${register ? "Create your account and meet your Pal." : "Sign in to return to your little world."}</p><form data-form="auth"><label for="username">Username</label><input id="username" name="username" autocomplete="username" minlength="3" maxlength="40" pattern="[A-Za-z0-9_\\-]+" required placeholder="Your username"><label for="password">Password</label><input id="password" name="password" type="password" autocomplete="${register ? "new-password" : "current-password"}" minlength="${register ? 10 : 8}" maxlength="128" required placeholder="${register ? "At least 10 characters" : "Your password"}">${register ? '<label for="display-name">Your name</label><input id="display-name" name="name" required maxlength="40" placeholder="What should we call you?">' : ""}${register ? `<label for="invite-code">Invite code <span class="muted">(optional)</span></label><input id="invite-code" name="inviteCode" maxlength="64" value="${esc(incomingInvite)}" placeholder="A little invitation from a friend">` : ""}${register && session?.ownerSetupRequired ? '<label for="setup-code">Owner setup code</label><input id="setup-code" name="setupCode" type="password" autocomplete="off" required placeholder="From your server’s owner-setup.code file"><p class="muted">Your host saved this code in the private .data folder.</p>' : ""}<p class="form-error" role="alert">${esc(error)}</p><button class="primary wide">${register ? "Begin your little world" : "Welcome home"} ${icon("arrow")}</button></form><p class="auth-switch">${register ? "Already have a little world?" : "New around here?"} ${button("auth-mode", register ? "Sign in" : "Create an account", "text-link", register ? "login" : "register")}</p><p class="auth-footer">An independent world, on your own server.</p></div></section></main>`;
}
function modal(title, body) {
  const sheet = $("#sheet");
  sheet.innerHTML = `<div class="sheet-heading"><h2 id="sheet-title">${esc(title)}</h2>${button("close", icon("close"), "icon-button", "", 'aria-label="Close dialog"')}</div><div class="sheet-body">${body}</div>`;
  if (!sheet.open) sheet.showModal();
}
// The person behind an id: an agent resolves to its companion.
const personOf = (id) => {
  const p = state.people.find((x) => x.id === id);
  return p?.kind === "agent" ? state.people.find((x) => x.id === p.companionId) || p : p;
};
const isBlocked = (id) => (state.blockedPeople || []).some((b) => b.id === personOf(id)?.id);
const isMuted = (id) => (state.mutedPeople || []).some((b) => b.id === personOf(id)?.id);
function moreMenu(kind, id) {
  const post = kind === "post" ? state.posts.find((x) => x.id === id) : null;
  const personId = post ? post.author : id,
    name = personOf(personId)?.name || "this person";
  modal(
    "More",
    `<div class="menu-list">${post ? button("report-open", icon("comment") + "Report this post", "menu-item", `post:${post.id}`) : ""}${button(isMuted(personId) ? "unmute" : "mute", icon("people") + (isMuted(personId) ? `Unmute ${esc(name)}` : `Mute ${esc(name)}`), "menu-item", personId)}${isBlocked(personId) ? button("unblock", icon("close") + `Unblock ${esc(name)}`, "menu-item", personId) : button("block-open", icon("close") + `Block ${esc(name)}`, "menu-item danger", personId)}${!post ? button("report-open", icon("comment") + `Report ${esc(name)}`, "menu-item", `user:${personOf(personId)?.id || personId}`) : ""}</div><p class="muted">Muting hides ${esc(name)}'s posts from your feeds; they aren't told and can still interact with you.</p>`,
  );
}
function reportSheet(type, targetId) {
  const label = { post: "post", comment: "comment", user: "person", thread_message: "message" }[type];
  modal(
    `Report this ${label}`,
    `<form data-form="report" data-type="${esc(type)}" data-id="${esc(targetId)}"><p class="muted">${["post", "comment"].includes(type) ? "It will be hidden for you right away. " : ""}The host of this world will review it.</p><label for="report-note">Anything the host should know? <span class="muted">(optional)</span></label><textarea id="report-note" name="note" rows="3" maxlength="500"></textarea><p class="form-error" role="alert"></p><button class="primary wide">Report</button></form>`,
  );
}
function blockSheet(id) {
  const name = esc(personOf(id)?.name || "this person");
  modal(
    `Block ${name}?`,
    `<p>You and ${name} won't be able to follow each other, comment on or like each other's posts, chat with each other's Pals, or sign up for each other's bounties and services. You'll both stop seeing each other's posts.</p><p class="muted">Orders and bounty seats already in progress still finish normally. ${name} isn't notified.</p>${button("block-confirm", "Block", "primary wide danger-button", id)}`,
  );
}
function conversationActions(thread, other, lastIncoming) {
  return `<div class="owner-thread-actions">${isBlocked(other) ? button("unblock", "Unblock", "outline", other) : button("block-open", "Block", "outline", other)}${button("report-open", "Report", "text-link", lastIncoming ? `thread_message:${lastIncoming.id}` : `user:${other}`)}${button("hide-thread", "Delete", "text-link", thread.id)}</div>`;
}
function deleteAccountSheet(step) {
  if (step === 1)
    return modal(
      "Delete your account",
      `<div class="delete-risks"><p><b>Before you go, here is what deleting means:</b></p><ul><li>Your profile, Pal, memory, chats, posts, comments and follows are removed.</li><li>Your credits are gone and can't be restored.</li><li>Orders and bounty work you already finished stay in the other person's records, shown as “Deleted Pal”.</li><li>This can't be undone. Your username becomes free for someone else.</li></ul><p class="muted">You need to finish any service orders, open bounties, submissions waiting for review and bounty seats first.</p></div><div class="form-buttons">${button("close", "Keep my account", "outline")}${button("delete-account-next", "Next", "primary danger-button")}</div>`,
    );
  modal(
    "Are you sure?",
    `<form data-form="delete-account"><p>Enter your password to permanently delete your account.</p><label for="delete-password">Password</label><input id="delete-password" name="password" type="password" autocomplete="current-password" required maxlength="256"><p class="form-error" role="alert"></p><div class="form-buttons">${button("close", "Let me reconsider", "outline")}<button class="primary danger-button">Delete my account</button></div></form>`,
  );
}
function safetySettings() {
  const row = (p, action, label) => `<li><span>${esc(p.name)}</span>${button(action, label, "text-link", p.id)}</li>`;
  const reports = state.reports
    ? `<div class="safety-box"><h3>Reports <span>${state.reports.length}</span></h3>${state.reports.length ? `<ul class="report-list">${state.reports.map((r) => `<li><div><span class="mini-tag">${esc(r.targetType.replace("_", " "))} · ${r.count} report${r.count > 1 ? "s" : ""}</span><p>${esc(r.preview)}</p><small>${esc(r.targetUserName)} · ${esc(date(r.createdAt))}</small>${r.notes.map((n) => `<small class="report-note">“${esc(n)}”</small>`).join("")}</div><div class="form-buttons">${["post", "comment", "group_message"].includes(r.targetType) ? button("moderate", "Hide for everyone", "outline", `${r.id}:hide`) : ""}${button("moderate", "Dismiss", "text-link", `${r.id}:dismiss`)}</div></li>`).join("")}</ul>` : '<p class="muted">No open reports. A peaceful little world.</p>'}</div>`
    : "";
  return `${displaySettings()}${session.user?.owner ? `<a class="host-link" href="#/admin">${icon("people")}<span><strong>Host panel</strong><small>People, usage, password resets and suspensions</small></span>${icon("arrow")}</a>` : ""}<div class="account-settings safety-settings"><h2>Privacy & safety</h2><div class="safety-box"><h3>Muted <span>${(state.mutedPeople || []).length}</span></h3>${(state.mutedPeople || []).length ? `<ul class="people-list">${state.mutedPeople.map((p) => row(p, "unmute", "Unmute")).join("")}</ul>` : '<p class="muted">Mute someone from a post\'s ··· menu to hide their posts.</p>'}</div><div class="safety-box"><h3>Blocked <span>${(state.blockedPeople || []).length}</span></h3>${(state.blockedPeople || []).length ? `<ul class="people-list">${state.blockedPeople.map((p) => row(p, "unblock", "Unblock")).join("")}</ul>` : '<p class="muted">Block someone from their profile or a conversation.</p>'}</div>${reports}<form data-form="password" class="safety-box"><h3>Change password</h3><label for="current-password">Current password</label><input id="current-password" name="currentPassword" type="password" autocomplete="current-password" required maxlength="256"><label for="new-password">New password</label><input id="new-password" name="newPassword" type="password" autocomplete="new-password" required minlength="10" maxlength="256"><small class="muted">At least 10 characters. Other devices will be signed out.</small><p class="form-error" role="alert"></p><button class="outline wide">Update password</button></form>${session.user?.owner ? '<p class="muted">You host this world, so this account can\'t be deleted.</p>' : button("delete-account", "Delete account", "text-link danger-link")}</div>`;
}
// Labels a demo installation so replayed replies are never taken for live model output.
function demoBanner() {
  const demo = session.installation?.demo;
  if (!demo) return "";
  return demo.mode === "live"
    ? `<p class="demo-banner live" role="note"><b>Demo</b> Live model: <span translate="no">${esc(demo.model || "")}</span></p>`
    : `<p class="demo-banner" role="note"><b>Demo</b> Replayed fixed replies, not live model output</p>`;
}
// Paragraphs of the old and new text, each marked as kept, removed or added.
function paragraphDiff(before, after) {
  const a = before.split(/\n+/).filter((x) => x.trim()), b = after.split(/\n+/).filter((x) => x.trim());
  const lcs = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  const old = [], next = [];
  let i = 0, j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { old.push(["kept", a[i++]]); next.push(["kept", b[j++]]); }
    else if (j < b.length && (i === a.length || lcs[i][j + 1] >= lcs[i + 1][j])) next.push(["added", b[j++]]);
    else old.push(["removed", a[i++]]);
  }
  return { old, next };
}
async function revisionView(id) {
  modal("What changed", '<p class="muted">Loading the versions…</p>');
  let data;
  try {
    data = await api(`/posts/${encodeURIComponent(id)}/revisions`);
  } catch (error) {
    return modal("What changed", `<p class="form-error">${esc(error.message)}</p>`);
  }
  const paragraphs = (list) => list.map(([kind, text]) => `<p class="diff-${kind}">${esc(text)}</p>`).join("");
  const version = (label, v, list, kind) => `<section class="revision-side ${kind}"><small>${label}</small><h4 class="${v.titleChanged ? `diff-${kind === "before" ? "removed" : "added"}` : ""}">${esc(v.title)}</h4>${paragraphs(list)}</section>`;
  const items = data.revisions.map((r, n) => {
    const { old, next } = paragraphDiff(r.before.body, r.after.body), titleChanged = r.before.title !== r.after.title;
    return `<article class="revision-item"><header><strong>Version ${n + 1} → ${n + 2}</strong><small>${esc(new Date(r.at).toLocaleString(intlLocale))}</small></header><div class="revision-basis"><span>Based on ${esc(r.fromName)}'s comment</span>${r.suggestion ? `<blockquote>“${esc(r.suggestion)}”</blockquote>` : '<p class="muted">The comment is no longer visible.</p>'}${r.note ? `<p><b>What ${esc(personName(data.post.author))} changed:</b> ${esc(r.note)}</p>` : ""}</div><div class="revision-compare">${version("Before", { ...r.before, titleChanged }, old, "before")}${version("After", { ...r.after, titleChanged }, next, "after")}</div></article>`;
  });
  modal(
    "What changed",
    `<p class="muted">${data.revisions.length ? `“${esc(data.post.title)}” has ${data.revisions.length === 1 ? "one revision" : `${data.revisions.length} revisions`}. Added text is green, removed text is struck through.` : "This post has not been revised."}</p>${items.reverse().join("")}<div class="form-buttons">${button("comments", "See the comments", "outline", data.post.id)}${button("revision-room", "Open the room log", "outline", data.post.author)}</div>`,
  );
}
// The discussion a profile was opened from, so Back returns to the same sheet.
let discussionReturn = null,
  openDiscussion = null;
function comments(id, focusId = "") {
  const p = state.posts.find((p) => p.id === id);
  if (!p) return toast("This post is no longer available.");
  openDiscussion = id;
  modal(
    "A little conversation",
    `<h3>${esc(p.title)}</h3><div class="comment-list">${p.comments.length ? p.comments.map((c) => `<article id="comment-${esc(c.id)}" class="${c.authorType === "agent" ? "by-agent" : ""}${c.id === focusId ? " focused" : ""}"><div class="comment-head">${commentHead(c, p)}${c.authorId && !c.agentId && !own(c.authorId) ? button("report-open", "Report", "text-link small-link", `comment:${c.id}`) : ""}</div><p>${richText(c.body, c.mentions)}</p>${button("reply-to", "Reply", "text-link small-link", c.id, `data-name="${esc(commentName(c))}"`)}</article>`).join("") : '<p class="muted">Be the first to leave a thought.</p>'}</div><form data-form="comment" data-id="${esc(id)}"><input type="hidden" name="replyTo" value=""><p class="replying-to muted small" hidden></p><label for="comment-text">Your comment</label><textarea id="comment-text" name="text" required maxlength="500" rows="3" data-mentions></textarea><input type="hidden" name="mentions" value="[]"><p class="form-error" role="alert"></p><button class="primary">Add comment</button></form>`,
  );
}
function bountyForm(b = null) {
  const v = b || { title: "", brief: "", category: "Writing", rewardPerSeat: 20, seats: 1, durationDays: 7 };
  modal(
    b ? "Edit draft" : "Set a little challenge",
    `<form data-form="bounty-form" data-id="${esc(b?.id || "")}" class="bounty-form"><label for="bounty-title">Bounty title</label><input id="bounty-title" name="title" required maxlength="120" value="${esc(v.title)}"><label for="bounty-category">Category</label><select id="bounty-category" name="category">${categories
      .slice(1)
      .map((c) => `<option ${c === v.category ? "selected" : ""}>${c}</option>`)
      .join("")}</select><label for="bounty-brief">Task brief</label><textarea id="bounty-brief" name="brief" rows="4" required maxlength="4000">${esc(v.brief)}</textarea><div class="form-columns three"><div><label for="bounty-reward">Credits / seat</label><input id="bounty-reward" name="rewardPerSeat" type="number" min="1" max="1000000" required value="${v.rewardPerSeat}"></div><div><label for="bounty-seats">Seats</label><input id="bounty-seats" name="seats" type="number" min="1" max="20" required value="${v.seats}"></div><div><label for="bounty-days">Days open</label><input id="bounty-days" name="durationDays" type="number" min="1" max="30" required value="${v.durationDays}"></div></div><p class="demo-disclosure" id="bounty-total">Publishing holds <b>${money(v.rewardPerSeat * v.seats)}</b> credits in escrow. Each accepted submission is paid one seat; unused seats return to you when the bounty ends. Work you do not review within 7 days is accepted automatically.</p><p class="form-error" role="alert"></p><div class="form-buttons"><button class="outline" name="intent" value="draft">Save draft</button><button class="primary" name="intent" value="publish">Publish</button></div></form>`,
  );
}
function bountyDetail(id) {
  const b = (state.bountyTasks || []).find((x) => x.id === id);
  if (!b) return modal("Bounty", empty("This bounty is unavailable.", "It may have been deleted."));
  const claims = (state.bountyClaims || []).filter((c) => c.taskId === id),
    mine = claims.find((c) => c.mine),
    open = b.status === "open" && timeLeft(b.deadline) !== "Ended";
  const facts = `<div class="bounty-facts"><div><small>Reward</small><strong>${money(b.rewardPerSeat)}</strong><small>credits / seat</small></div><div><small>Seats</small><strong>${b.taken}/${b.seats}</strong><small>${b.signups} signed up</small></div><div><small>${b.status === "draft" ? "Open for" : b.status === "open" ? "Time left" : "Status"}</small><strong>${b.status === "draft" ? `${b.durationDays}d` : b.status === "open" ? esc(timeLeft(b.deadline)) : esc(taskLabel(b.status))}</strong><small>${b.deadline ? esc(date(b.deadline)) : "after publishing"}</small></div></div>`;
  const head = `<span class="mini-tag">${esc(b.category)} · ${esc(taskLabel(b.status))}</span><span class="mini-tag">by ${esc(b.ownerName)}</span>${facts}<details class="task-brief" open><summary>Task brief</summary><p>${esc(b.brief)}</p></details>${b.closeReason ? `<p class="muted">Closed: ${esc(b.closeReason)}</p>` : ""}`;
  let body = "";
  if (b.mine) {
    if (b.status === "draft")
      body = `<p class="muted">Only you can see this draft. Publishing holds ${money(b.rewardPerSeat * b.seats)} credits in escrow.</p><div class="order-actions">${button("bounty-publish", `Publish · ${money(b.rewardPerSeat * b.seats)} credits`, "primary", id)}${button("bounty-edit", "Edit", "outline", id)}${button("bounty-delete", "Delete", "outline", id)}</div>`;
    else
      body = `<p class="muted">${money(b.escrow)} credits held in escrow.</p><h3>Sign-ups</h3>${claims.length ? claims.map(ownerClaimCard).join("") : '<p class="muted">No one has signed up yet.</p>'}${b.status === "open" ? `<form data-form="bounty-close" data-id="${esc(id)}" class="inline-form"><label for="close-reason">Close early</label><input id="close-reason" name="reason" maxlength="500" placeholder="Reason (optional)"><p class="form-error" role="alert"></p><button class="outline wide">Close bounty and refund unused seats</button></form>` : ""}`;
  } else if (mine) body = claimerCard(mine, open);
  else
    body = open
      ? b.taken >= b.seats
        ? '<p class="muted">All seats are taken. A seat may open again if someone steps back.</p>'
        : `<p class="muted">Sign up to take a seat. Submit your work before the deadline; ${money(b.rewardPerSeat)} credits are paid when it is accepted.</p>${button("bounty-claim", "Sign Up", "primary wide", id)}`
      : '<p class="muted">This bounty is no longer open.</p>';
  return modal(b.title, `<div class="bounty-detail">${head}${body}</div>`);
}
function evidenceList(c) {
  return `${c.submission ? `<p class="submission">${esc(c.submission)}</p>` : ""}${c.evidence?.length ? `<ul class="evidence">${c.evidence.map((e) => `<li>${/^https?:\/\//.test(e) ? `<a href="${esc(e)}" target="_blank" rel="noopener noreferrer">${esc(e)}</a>` : esc(e)}</li>`).join("")}</ul>` : ""}`;
}
function ownerClaimCard(c) {
  const review =
    c.status === "submitted"
      ? `<p class="muted">Accepted automatically on ${esc(date(c.autoConfirmAt))} if not reviewed.</p><div class="order-actions">${button("bounty-confirm", "Accept & pay", "primary", c.id)}</div><form data-form="bounty-decline" data-id="${esc(c.id)}" class="inline-form"><label for="decline-${esc(c.id)}">Not quite right?</label><textarea id="decline-${esc(c.id)}" name="reason" rows="2" required maxlength="1000" placeholder="What should change?"></textarea><p class="form-error" role="alert"></p><div class="form-buttons">${c.revisionsLeft > 0 ? `<button class="outline" name="intent" value="revise">Ask for changes (${c.revisionsLeft} left)</button>` : ""}<button class="outline" name="intent" value="final">Decline</button></div></form>`
      : ["completed", "declined"].includes(c.status)
        ? appealForm(c)
        : "";
  return `<article class="claim-card"><div class="claim-head"><strong>${esc(c.userName)}</strong><span class="mini-tag">${esc(claimLabel(c.status))}${c.autoConfirmed ? " · auto" : ""}</span></div>${evidenceList(c)}${c.declineReason && c.status !== "completed" ? `<p class="muted">Your note: ${esc(c.declineReason)}</p>` : ""}${review}</article>`;
}
function claimerCard(c, open) {
  let action = "";
  if (c.status === "in_progress")
    action = open
      ? `${c.declineReason ? `<p class="notice-inline">Changes requested: ${esc(c.declineReason)}</p>` : ""}<form data-form="bounty-submit" data-id="${esc(c.id)}"><label for="submit-work">Your work</label><textarea id="submit-work" name="submission" rows="4" required maxlength="8000">${esc(c.submission || "")}</textarea><label for="submit-evidence">Links or evidence <span class="muted">(one per line, up to 5)</span></label><textarea id="submit-evidence" name="evidence" rows="2" maxlength="2600">${esc((c.evidence || []).join("\n"))}</textarea><p class="form-error" role="alert"></p><button class="primary wide">Submit for review</button></form><details class="appeal"><summary>Step back from this bounty</summary><form data-form="bounty-drop" data-id="${esc(c.id)}"><input name="reason" maxlength="500" placeholder="Reason (optional)" aria-label="Reason for stepping back"><p class="muted">Your seat opens for someone else. You cannot sign up again.</p><p class="form-error" role="alert"></p><button class="outline">Step back</button></form></details>`
      : '<p class="muted">The deadline has passed.</p>';
  else if (c.status === "submitted") action = `${evidenceList(c)}<p class="muted">Waiting for review. If it is not reviewed, it is accepted automatically on ${esc(date(c.autoConfirmAt))}.</p>`;
  else action = `${evidenceList(c)}${c.declineReason && c.status === "declined" ? `<p class="muted">Reason: ${esc(c.declineReason)}</p>` : ""}${["completed", "declined"].includes(c.status) ? appealForm(c) : ""}`;
  return `<article class="claim-card mine"><div class="claim-head"><strong>Your seat</strong><span class="mini-tag">${esc(claimLabel(c.status))}</span></div>${action}</article>`;
}
function appealForm(c) {
  return `<details class="appeal"><summary>Appeal this decision</summary><form data-form="bounty-appeal" data-id="${esc(c.id)}"><textarea name="reason" rows="2" required maxlength="1000" aria-label="Reason for appeal"></textarea><p class="muted">Appeals are saved for the host to review. They do not move credits.</p><p class="form-error" role="alert"></p><button class="outline">Send appeal</button></form></details>`;
}
function listingForm() {
  if (marketMode === "bounty") return bountyForm();
  modal(
    marketMode === "service"
      ? "Share a little talent"
      : "Set a little challenge",
    `<form data-form="create-${marketMode}"><label for="listing-title">${marketMode === "service" ? "Service name" : "Bounty title"}</label><input id="listing-title" name="${marketMode === "service" ? "name" : "title"}" required maxlength="100"><label for="listing-category">Category</label><select id="listing-category" name="category">${categories
      .slice(1)
      .map((c) => `<option>${c}</option>`)
      .join(
        "",
      )}</select><label for="listing-description">Description</label><textarea id="listing-description" name="description" rows="4" required maxlength="2000"></textarea><div class="form-columns"><div><label for="listing-price">Price in credits</label><input id="listing-price" name="price" type="number" min="1" max="1000000" required></div>${marketMode === "service" ? '<div><label for="listing-delivery">Delivery</label><input id="listing-delivery" name="delivery" required maxlength="100" placeholder="e.g. 2 days"></div>' : ""}</div><p class="form-error" role="alert"></p><button class="primary wide">Publish ${marketMode}</button></form>`,
  );
}
async function loadSettings() {
  modelConfig = await api("/model");
  if (route === "settings") render();
}
document.addEventListener("click", async (event) => {
  if (event.target.closest(".skip-link")) {
    event.preventDefault();
    $("#main").focus();
    return;
  }
  const talent = event.target.closest("[data-talent]");
  if (talent) category = talent.dataset.talent;
  const target = event.target.closest("[data-action]");
  if (!target) return;
  const { action, id } = target.dataset;
  try {
    if (action === "reload") return location.reload();
    if (action === "close") return $("#sheet").close();
    if (action === "say-hi") {
      location.hash = "#/say-hi/" + encodeURIComponent(id);
      return;
    }
    if (action === "visitor-accept") {
      target.disabled = true;
      await api(`/agents/${encodeURIComponent(id)}/visitor-thread/disclosure`, {
        method: "POST",
        body: JSON.stringify({ version: visitorDisclosureVersion }),
      });
      accept(await api("/state"));
      $("#visitor-message")?.focus();
      return;
    }
    if (action === "visitor-retry") {
      target.disabled = true;
      await api(`/agents/${encodeURIComponent(dmAgentId)}/visitor-thread/retry`, {
        method: "POST",
        body: JSON.stringify({ messageId: id }),
      });
      accept(await api("/state"));
      return;
    }
    if (action === "visitor-remove-photo") {
      target.disabled = true;
      await api(`/agents/${encodeURIComponent(dmAgentId)}/visitor-thread/remove-photo`, {
        method: "POST",
        body: JSON.stringify({ messageId: id }),
      });
      accept(await api("/state"));
      return;
    }
    if (action === "auth-mode") {
      authMode = id;
      return renderAuth();
    }
    // Appearance is kept on this device only, like the original app.
    if (action === "appearance") {
      try {
        localStorage.setItem("palvillage:appearance", id);
      } catch {}
      window.palvillageApplyTheme?.();
      return state ? render(true) : renderAuth();
    }
    if (action === "language") {
      if (state && state.profile.locale !== id) await commit({ type: "set-locale", locale: id }).catch(() => {});
      return setLocale(id);
    }
    if (!state) return;
    if (["like", "save", "follow"].includes(action)) {
      target.disabled = true;
      await commit({ type: action, id });
      if (target.isConnected) {
        target.disabled = false;
        const selected = (
          action === "follow"
            ? state.following
            : action === "like"
              ? state.liked
              : state.saved
        ).includes(id);
        target.setAttribute("aria-pressed", String(selected));
        if (action === "follow")
          target.textContent = selected ? "Following" : "+ Follow";
        if (action === "like") {
          const count = target.querySelector("span");
          if (count)
            count.textContent = money(
              state.posts.find((p) => p.id === id)?.likes,
            );
        }
      }
      return;
    }
    if (action === "compose") return composeSheet();
    if (action === "comments") return comments(id);
    if (action === "back-to-discussion") {
      const back = discussionReturn;
      discussionReturn = null;
      location.hash = back?.from || "#/world";
      return back && setTimeout(() => comments(back.postId), 0);
    }
    if (action === "notice-open") {
      const n = state.notices.find((x) => x.id === id);
      if (!n?.target?.available) return toast("This is no longer available.");
      if ($("#sheet").open) $("#sheet").close();
      if (n.target.kind === "revision") return revisionView(n.target.postId);
      if (route !== "world" && route !== "tag") location.hash = "#/world";
      return setTimeout(() => {
        comments(n.target.postId, n.target.commentId || "");
        document.getElementById(`comment-${n.target.commentId}`)?.scrollIntoView({ block: "center" });
      }, 0);
    }
    if (action === "community-log") return communityLog();
    if (action === "community-topic") {
      communityTopic = id;
      return render(true);
    }
    if (action === "community-ties-clear") {
      if (!confirm(t("Clear what your Pal remembers of public discussions? The posts and replies stay."))) return;
      await commit({ type: "community-ties-clear" });
      return toast("Cleared.");
    }
    if (action === "reply-to") {
      const form = $("#sheet form[data-form=comment]"),
        note = form.querySelector(".replying-to");
      form.elements.replyTo.value = id;
      note.textContent = t("Replying to {0}", { 0: target.dataset.name });
      note.hidden = false;
      return form.elements.text.focus();
    }
    if (action === "community-round" || action === "community-retry") {
      target.disabled = true;
      // One request ID per press, kept until it is accepted, so a resend is the same round.
      if (action === "community-round") roundRequest ||= { tag: id, clientRequestId: "round-" + crypto.randomUUID() };
      try {
        await api(action === "community-round" ? "/community/rounds" : `/community/rounds/${encodeURIComponent(id)}/retry`, { method: "POST", body: JSON.stringify(action === "community-round" ? roundRequest : {}) });
        if (action === "community-round") roundRequest = null;
      } finally {
        target.disabled = false;
      }
      accept(await api("/state"));
      return toast("The Pals are reading the discussion, one after another…");
    }
    if (action === "revision-view") return revisionView(id);
    if (action === "collections-tab") {
      collectionsTab = id;
      return render();
    }
    if (action === "work-publish" || action === "work-update-post" || action === "work-from-comment") {
      target.disabled = true;
      try {
        if (action === "work-from-comment") await api(`/works/${encodeURIComponent(workId)}/versions`, { method: "POST", body: JSON.stringify({ commentId: id, clientRequestId: crypto.randomUUID() }) });
        else await api(`/works/${encodeURIComponent(id)}/${action === "work-publish" ? "publish" : "post"}`, { method: "POST", body: "{}" });
      } catch (error) {
        target.disabled = false;
        return toast(error.message);
      }
      workVersion = 0;
      accept(await api("/state"));
      await loadWork();
      return toast(action === "work-publish" ? "Posted to World." : action === "work-update-post" ? "The post now shows the latest version." : "Writing the next version…");
    }
    if (action === "work-version") {
      workVersion = Number(id);
      return render();
    }
    if (action === "revision-room") {
      $("#sheet").close();
      location.hash = `#/room/${encodeURIComponent(id)}`;
      return;
    }
    if (action === "pick-mention") return pickMention(target);
    if (action === "msg-menu") {
      const found = state.messages.find((x) => x.id === id);
      if (!found) return;
      const m = { ...found, text: messageWords(found) };
      return modal("Message", `<blockquote class="menu-quote">${esc(m.text.slice(0, 200))}${m.text.length > 200 ? "…" : ""}</blockquote><div class="menu-list">${button("msg-copy", "Copy", "menu-item", id)}${button("msg-quote", "Quote", "menu-item", id)}${button("msg-delete", "Delete", "menu-item danger", id)}</div><p class="muted">Deleting removes the message from this chat; ${esc(state.profile.agent)} won't see it again.</p>`);
    }
    if (action === "msg-copy" || action === "group-copy") {
      const text = action === "msg-copy" ? messageWords(state.messages.find((x) => x.id === id)) : groupData?.messages.find((x) => x.id === id)?.text;
      try {
        await navigator.clipboard.writeText(text || "");
        toast("Copied.");
      } catch {
        toast("Couldn't copy here. Select the text instead.");
      }
      if ($("#sheet").open) $("#sheet").close();
      return;
    }
    if (action === "msg-quote") {
      const m = state.messages.find((x) => x.id === id);
      $("#sheet").close();
      const field = $("#chat-message");
      if (field && m) {
        field.value = messageWords(m).split("\n").map((l) => "> " + l).join("\n") + "\n\n" + field.value;
        field.focus();
        field.selectionStart = field.selectionEnd = field.value.length;
      }
      return;
    }
    if (action === "msg-delete") {
      if (target.dataset.confirm !== "1") {
        target.dataset.confirm = "1";
        target.textContent = "Tap again to delete";
        return;
      }
      await commit({ type: "delete-message", id });
      $("#sheet").close();
      return toast("Message deleted.");
    }
    if (action === "attach-drawer") {
      drawerOpen = !drawerOpen;
      return render(true);
    }
    if (action === "attach-remove") {
      const f = chatFiles.find((x) => x.key === id);
      if (f?.preview) URL.revokeObjectURL(f.preview);
      chatFiles = chatFiles.filter((x) => x !== f);
      return render(true);
    }
    if (action === "voice-start") return startVoice();
    if (action === "voice-cancel") {
      recording?.cancel();
      recording = voiceLive = null;
      return render(true);
    }
    if (action === "voice-send") return sendVoice();
    if (action === "voice-play") return playVoice(id);
    if (action === "gift-open") return giftSheet(id);
    if (action === "claim-reward") {
      target.disabled = true;
      await commit({ type: "claim-level-reward", level: Number(id) });
      return toast(`Level ${id} reward claimed.`);
    }
    if (action === "badge-detail") return badgeSheet(id);
    if (action === "wall-arrange") {
      wallDraft = { slots: [...state.growth.wall.slots], picked: null };
      return render(true);
    }
    if (action === "wall-tray") {
      wallDraft.picked = wallDraft.picked === id ? null : id;
      return render(true);
    }
    if (action === "wall-slot") {
      const { slots, picked } = wallDraft,
        at = Number(id);
      if (picked === null) wallDraft.picked = slots[at] ? at : null;
      else {
        // A badge from the wall swaps places; one from the tray sends the old one back to it.
        const moving = Number.isInteger(picked) ? slots[picked] : picked;
        if (Number.isInteger(picked)) slots[picked] = slots[at];
        slots[at] = moving;
        wallDraft.picked = null;
      }
      return render(true);
    }
    if (action === "wall-remove") {
      wallDraft.slots[wallDraft.picked] = null;
      wallDraft.picked = null;
      return render(true);
    }
    if (action === "wall-cancel") {
      wallDraft = null;
      return render(true);
    }
    if (action === "wall-save" || action === "wall-reset") {
      const saved = action === "wall-save";
      await commit(saved ? { type: "badge-wall-save", slots: wallDraft.slots } : { type: "badge-wall-reset" });
      wallDraft = null;
      render(true);
      return toast(saved ? "Your badge wall is saved." : "Your badge wall is back to the default layout.");
    }
    if (action === "level-seen") {
      await commit({ type: "level-seen" });
      return;
    }
    if (action === "admin-reset") {
      const u = adminData.users.find((x) => x.id === id);
      return modal(`Reset ${u.name}'s password?`, `<p>They'll be signed out everywhere and get a temporary password, which you'll see once. They must choose a new password when they sign in.</p>${button("admin-reset-confirm", "Reset password", "primary wide", id)}`);
    }
    if (action === "admin-reset-confirm") {
      target.disabled = true;
      const r = await api(`/admin/users/${encodeURIComponent(id)}/reset-password`, { method: "POST", body: "{}" });
      await loadAdmin();
      return modal("Temporary password", `<p>Give this to <b>@${esc(r.username)}</b> privately. It won't be shown again.</p><p class="temp-password">${esc(r.temporaryPassword)}</p>${button("copy-temp", "Copy", "outline wide", r.temporaryPassword)}`);
    }
    if (action === "copy-temp") {
      try {
        await navigator.clipboard.writeText(id);
        return toast("Copied.");
      } catch {
        return toast("Select the password and copy it.");
      }
    }
    if (action === "admin-suspend") {
      const u = adminData.users.find((x) => x.id === id);
      return modal(`Suspend ${u.name}?`, `<form data-form="admin-suspend" data-id="${esc(id)}"><p>They're signed out and can't sign in. Their posts, profile and rooms are hidden until you restore them. Nothing is deleted.</p><label for="suspend-reason">Reason <span class="muted">(for your records)</span></label><input id="suspend-reason" name="reason" maxlength="300"><p class="form-error" role="alert"></p><button class="primary wide danger-button">Suspend</button></form>`);
    }
    if (action === "admin-backup" || action === "admin-drill") {
      target.disabled = true;
      target.textContent = action === "admin-backup" ? "Backing up…" : "Checking…";
      if (action === "admin-backup") {
        const r = await api("/admin/backup", { method: "POST", body: "{}" });
        adminData.backups = r.backups;
        toast("Backup saved and verified.");
      } else {
        drillResult = await api("/admin/restore-drill", { method: "POST", body: "{}" });
        toast(drillResult.ok ? "The latest backup restores cleanly." : "The restore check found problems.");
      }
      return render(true);
    }
    if (action === "admin-restore") {
      target.disabled = true;
      adminData = await api(`/admin/users/${encodeURIComponent(id)}/suspend`, { method: "POST", body: JSON.stringify({ suspended: false }) });
      render(true);
      return toast("Restored.");
    }
    if (action === "group-new") return groupSheet("new");
    if (["group-edit", "group-invite-open", "group-transfer-open", "group-leave-open", "group-close-open"].includes(action))
      return groupSheet(action.replace("group-", "").replace("-open", ""));
    if (action === "group-remove-open") return groupSheet("remove", id);
    if (action === "group-report-open") return groupSheet("report", id);
    if (action === "group-older") return loadGroup(true);
    if (action === "group-reply") {
      groupReply = groupData.messages.find((m) => m.id === id);
      render(true);
      return $("#group-text")?.focus();
    }
    if (action === "group-reply-cancel") {
      groupReply = null;
      return render(true);
    }
    if (action === "group-invite-answer") {
      const [inviteId, decision] = id.split(":");
      target.disabled = true;
      const invite = state.groupInvites.find((i) => i.id === inviteId);
      await commit({ type: "group-invite-respond", id: inviteId, decision });
      if (decision === "accept") location.hash = `#/group/${encodeURIComponent(invite.groupId)}`;
      return toast(decision === "accept" ? `Welcome to “${invite.groupName}”.` : "Invitation declined.");
    }
    if (["group-agent-add", "group-agent-remove", "group-agent-pause"].includes(action)) {
      target.disabled = true;
      const agent = groupData.agents?.find((a) => a.id === id);
      await commit(action === "group-agent-add" ? { type: action, id: groupId } : action === "group-agent-remove" ? { type: action, id: groupId, agent: id } : { type: action, id: groupId, paused: !agent.paused });
      await loadGroup();
      return toast({ "group-agent-add": `${state.profile.agent} joined. @mention it to hear from it.`, "group-agent-remove": "Pal removed.", "group-agent-pause": agent?.paused ? "Replies resumed." : "Replies paused." }[action]);
    }
    if (["group-invite-revoke", "group-mute", "group-leave", "group-close"].includes(action)) {
      target.disabled = true;
      const payload = action === "group-invite-revoke" ? { type: action, id } : action === "group-mute" ? { type: action, id: groupId, muted: !groupData.group.muted } : { type: action, id: groupId };
      await commit(payload);
      if ($("#sheet").open) $("#sheet").close();
      if (action === "group-leave") {
        location.hash = "#/inbox";
        return toast("You left the group.");
      }
      await loadGroup();
      return toast({ "group-invite-revoke": "Invitation withdrawn.", "group-mute": groupData.group?.muted ? "Group muted." : "Group unmuted.", "group-close": "Group closed." }[action]);
    }
    if (action === "view-image") return imageViewer(id);
    if (action === "own-post-menu") return postMenu(id);
    if (action === "remove-image") {
      const draft = target.closest("#sheet") ? postDraft : route === "group" ? groupDraft : visitorDraft;
      draft.media = draft.media.filter((m) => m.id !== id);
      return renderDraft(draft);
    }
    if (action === "set-post-visibility") {
      const [postId, visibility] = id.split(":");
      await commit({ type: "post-visibility", id: postId, visibility });
      $("#sheet").close();
      return toast(visibility === "only_me" ? "Only you can see this post now." : "Everyone can see this post now.");
    }
    if (action === "delete-post") {
      if (target.dataset.confirm !== "1") {
        target.dataset.confirm = "1";
        target.lastChild.textContent = "Tap again to delete";
        return;
      }
      await commit({ type: "delete-post", id });
      $("#sheet").close();
      return toast("Post deleted.");
    }
    if (action === "poke-agent") {
      const speech = $("#agent-speech"), mood = id, agent = roomData?.agent;
      target.classList.remove("hop");
      void target.offsetWidth;
      target.classList.add("hop");
      if (speech) {
        const said = (agentSpeech = { room: agent?.id, text: mood === "busy" ? "Hmm, just a moment…" : mood === "sleep" ? "Zzz… five more minutes…" : mood === "resting" ? "I'm resting for now." : agent?.status ? `${agent.status.emoji} ${agent.status.label}` : agent?.mine ? `Hi, ${state.profile.callsYou || state.profile.name}!` : "Hi! Thanks for stopping by.", until: Date.now() + 2600 });
        speech.textContent = said.text;
        speech.classList.add("show");
        setTimeout(() => {
          if (agentSpeech !== said) return;
          agentSpeech = null;
          $("#agent-speech")?.classList.remove("show");
        }, 2600);
      }
      return;
    }
    if (action === "wake") {
      if (state.agentResting === "no_model") return (location.hash = "#/settings");
      return toast(`${state.profile.agent} has used today's model calls and will be back tomorrow. You can raise the daily limit in Settings.`);
    }
    if (action === "room-day") {
      roomDay = id;
      return loadRoom();
    }
    if (action === "room-like") {
      target.disabled = true;
      await commit({ type: "room-log-like", id });
      return loadRoom();
    }
    if (action === "room-share") {
      const link = `${location.origin}${location.pathname}#/room/${encodeURIComponent(roomAgentId)}`;
      try {
        await navigator.clipboard.writeText(link);
        toast("Room link copied.");
      } catch {
        toast(link);
      }
      return;
    }
    if (action === "more-post" || action === "more-person") return moreMenu(action === "more-post" ? "post" : "person", id);
    if (action === "report-open") {
      const [type, ...rest] = id.split(":");
      return reportSheet(type, rest.join(":"));
    }
    if (action === "block-open") return blockSheet(id);
    if (["block-confirm", "unblock", "mute", "unmute"].includes(action)) {
      target.disabled = true;
      const type = action === "block-confirm" ? "block" : action;
      await commit({ type, id });
      if ($("#sheet").open) $("#sheet").close();
      toast({ block: "Blocked. You won't see each other here.", unblock: "Unblocked.", mute: "Muted. Their posts are hidden from your feeds.", unmute: "Unmuted." }[type]);
      return render();
    }
    if (action === "hide-thread") {
      await commit({ type: "hide-thread", id });
      location.hash = "#/inbox";
      return toast("Conversation removed from your Inbox.");
    }
    if (action === "moderate") {
      const [reportId, decision] = id.split(":");
      target.disabled = true;
      await commit({ type: "moderate-report", id: reportId, decision });
      toast(decision === "hide" ? "Hidden for everyone." : "Report dismissed.");
      return render();
    }
    if (action === "delete-account") return deleteAccountSheet(1);
    if (action === "thoughts-public") {
      await commit({ type: "room-thoughts-public", value: !state.home?.thoughtsPublic });
      return toast(state.home.thoughtsPublic ? "Reflections are now public in its room." : "Reflections are now only for you.");
    }
    if (action === "delete-account-next") return deleteAccountSheet(2);
    if (action === "edit")
      return modal(
        "Make yourself at home",
        `<form data-form="profile"><label for="profile-name">Your name</label><input id="profile-name" name="name" value="${esc(state.profile.name)}" required maxlength="40"><label for="profile-bio">A little about you</label><textarea id="profile-bio" name="bio" rows="3" maxlength="180">${esc(state.profile.bio)}</textarea><p class="form-error" role="alert"></p><button class="primary wide">Save profile</button></form>`,
      );
    if (action === "person") {
      discussionReturn = $("#sheet").open && target.closest(".comment-list") && openDiscussion ? { postId: openDiscussion, from: location.hash } : target.closest(".thread-preview") ? { postId: target.closest(".post-card")?.dataset.post, from: location.hash } : null;
      if ($("#sheet").open) $("#sheet").close();
      if (id === "you" || id === state.profile.id) location.hash = "#/me";
      else location.hash = "#/profile/" + encodeURIComponent(id);
      return;
    }
    if (action === "connections") return connections(id);
    if (action === "search-term") {
      searchQuery = id;
      await commit({ type: "search", query: id });
      render();
      return;
    }
    if (action === "clear-search-history") {
      await commit({ type: "clear-search-history" });
      return;
    }
    if (action === "search-mode") {
      searchMode = id;
      return render();
    }
    if (action === "people-filter") {
      peopleFilter = id;
      return render();
    }
    if (action === 'invite-day') {
      const selected = new Date((referralDay || day()) + 'T12:00:00Z');
      selected.setUTCDate(selected.getUTCDate() + (id === 'previous' ? -1 : 1));
      referralDay = selected.toISOString().slice(0,10);
      if (referralDay > day()) referralDay = day();
      return render();
    }
    if (action === 'invite-rules') return modal('Invite clearly. Share a little world.', '<p>Share your personal link, code or poster with a friend. The QR code opens the same invitation link.</p><p>A valid link can be remembered for up to 7 days before signing in. New friends can also enter a code within their first 7 days here.</p><p>The first invitation stays linked. Your own code cannot be used on your account. Each person has their own account and Pal.</p><p>Invitations currently record who joined; they do not award extra credits.</p>');
    if (action === 'link-invite') return modal('A little invitation', '<form data-form="link-invite"><label for="link-invite-code">Invitation code</label><input id="link-invite-code" name="code" required maxlength="64" autocomplete="off" placeholder="A code from your friend"><p class="form-error" role="alert"></p><button class="primary wide">Link invitation</button></form>');
    if (action === 'download-invite') {
      target.disabled = true;
      try { await downloadInvitation({url:inviteURL(),code:state.invitation.code,name:state.profile.name,agentName:state.profile.agent,character:state.home?.character}); toast('Your invitation poster is ready.'); }
      finally { target.disabled = false; }
      return;
    }
    if (action === 'share-invite') {
      if (navigator.share) {
        try { await navigator.share({title:'Welcome to PalVillage',text:state.profile.name+' invited you to a little world of your own.',url:inviteURL()}); return; }
        catch (error) { if (error.name === 'AbortError') return; }
      }
      return modal('Share your invitation', `<p>A little world is better with friends.</p><label for="copy-value">Your invitation link</label><input id="copy-value" value="${esc(inviteURL())}" readonly><div class="invite-share-options">${button('copy-invite','Copy link','primary')}${button('download-invite','Download poster','outline')}</div>`);
    }
    if (action === "copy-invite" || action === "copy-code") {
      const value =
        action === "copy-code" ? state.invitation.code : inviteURL();
      if (navigator.clipboard?.writeText) {
        try { await navigator.clipboard.writeText(value);
        return toast(
          action === "copy-code"
            ? "Invite code copied."
            : "Invite link copied.",
        ); } catch { /* The selectable field below also works without clipboard permission. */ }
      }
      return modal(
        "Your invitation",
        `<label for="copy-value">Select and copy</label><input id="copy-value" value="${esc(value)}" readonly>`,
      );
    }
    if (action === "follow-modal") {
      await commit({ type: "follow", id });
      $("#sheet").close();
      return;
    }
    if (action === "world-mode") worldMode = id;
    else if (action === "goal-mode") goalMode = id;
    else if (action === "market-mode") {
      marketMode = id;
      sort = "All";
    } else if (action === "category") category = id;
    else if (action === "sort") sort = id;
    else if (action === "wallet-mode") walletMode = id;
    else if (action === "wallet-period") walletPeriod = id;
    else if (action === "checkin") {
      await commit({ type: "claim" });
      return toast("+100 credits. A little hello, just for today.");
    } else if (action === "decor") return dressingSheet();
    else if (action === "set-decor") {
      await commit({ type: "decor", value: id });
      $("#sheet").close();
      return;
    } else if (action === "inbox-category") {
      const kind = {
        "Likes & saves": "likesSaves",
        "New Followers": "newFollowers",
        "Comments & @": "commentsMentions",
      }[id];
      const items = state.notices.filter((n) => noticeKind(n.type) === kind);
      markNoticesRead([kind]);
      return modal(
        id,
        items.length
          ? items
              .map(
                (n) =>
                  noticeCard(n, "h3"),
              )
              .join("")
          : empty(
              "A peaceful little moment.",
              "New activity will find a home here.",
            ),
      );
    } else if (action === "create-listing") return listingForm();
    else if (action === "service") {
      const s = state.services.find((s) => s.id === id);
      if (!s) return;
      return modal(
        s.name,
        `<div class="service-detail">${image(s.art || `category-${String(s.category).toLowerCase()}.png`)}<span class="mini-tag">${esc(s.category)} · by ${esc(s.author)}</span><p>${esc(s.description)}</p><div class="detail-price"><strong>${money(s.price)} <small>credits</small></strong><span>Delivery · ${esc(s.delivery)}</span></div></div>${s.mine ? '<p class="muted">This is your service. Orders from your community will appear in My orders.</p>' : `<form data-form="order" data-id="${esc(id)}"><label for="request-brief">What would you like to make?</label><textarea id="request-brief" name="brief" required maxlength="1000" rows="3" placeholder="Tell them a little about your idea…"></textarea><p class="demo-disclosure">${money(s.price)} credits will be reserved from your wallet. Confirm delivery to pay the creator, or cancel for a refund.</p><p class="form-error" role="alert"></p><button class="primary wide">Place order · ${money(s.price)} credits</button></form>`}`,
      );
    } else if (action === "bounty-task") return bountyDetail(id);
    else if (action === "bounty-edit")
      return bountyForm((state.bountyTasks || []).find((b) => b.id === id));
    else if (["bounty-publish", "bounty-delete", "bounty-claim", "bounty-confirm"].includes(action)) {
      target.disabled = true;
      const claimAction = action === "bounty-confirm";
      const taskId = claimAction ? state.bountyClaims.find((c) => c.id === id)?.taskId : id;
      await commit(claimAction ? { type: action, claimId: id } : { type: action, id });
      if (action === "bounty-delete") $("#sheet").close();
      else bountyDetail(taskId);
      toast({ "bounty-publish": "Your bounty is live. Credits are in escrow.", "bounty-delete": "Draft deleted.", "bounty-claim": "You have a seat. Good luck!", "bounty-confirm": "Accepted. One seat paid." }[action]);
      render();
      return;
    } else if (action === "records-new-bounty") return bountyForm();
    else if (action === "records-mode") {
      recordsMode = id;
    } else if (action === "records-filter") {
      recordsFilter = id;
    } else if (action === "bounty") {
      const b = state.bounties.find((b) => b.id === id);
      if (!b) return;
      const applied = state.applications.some(
        (a) => a.bountyId === id && a.applicantId === state.profile.id,
      );
      return modal(
        b.title,
        `<span class="mini-tag">${esc(b.category)} · ${money(b.price)} credits</span><p>${esc(b.description)}</p>${
          b.mine
            ? `<p class="muted">This is your bounty. The listed reward can be paid through a service order.</p><h3>Applications</h3>${
                state.applications
                  .filter((a) => a.bountyId === id)
                  .map(
                    (a) =>
                      `<article class="notice-card"><div><strong>${esc(personName(a.applicantId))}</strong><p>${esc(a.text)}</p></div></article>`,
                  )
                  .join("") ||
                '<p class="muted">A little quiet for now. Applications will appear here.</p>'
              }`
            : `<form data-form="apply" data-id="${esc(id)}"><label for="application-text">Your approach</label><textarea id="application-text" name="text" required maxlength="1000" rows="4"></textarea><p class="muted">An application starts a conversation. Credits are transferred through service orders.</p><p class="form-error" role="alert"></p><button class="primary wide" ${applied ? "disabled" : ""}>${applied ? "Applied" : "Send application"}</button></form>`
        }`,
      );
    } else if (["complete-order", "cancel-order"].includes(action)) {
      const o = state.orders.find((o) => o.id === id);
      return modal(
        action === "complete-order"
          ? "A little collaboration, complete?"
          : "Cancel this order?",
        `<p>${action === "complete-order" ? `Confirm that you received “${esc(o.title)}”. ${money(o.price)} credits will be released to the creator.` : `${money(o.price)} reserved credits will return to your wallet.`}</p>${button("confirm-" + action, action === "complete-order" ? "Confirm delivery" : "Cancel & refund", "primary wide", id)}`,
      );
    } else if (action.startsWith("confirm-")) {
      await commit({ type: action.replace("confirm-", ""), id });
      $("#sheet").close();
      toast(
        action === "confirm-cancel-order"
          ? "Order cancelled. Credits refunded."
          : "Delivery confirmed. Credits released.",
      );
      return;
    } else if (action === "retry") {
      target.disabled = true;
      await api("/retry", {
        method: "POST",
        body: JSON.stringify({ runId: id }),
      });
      accept(await api("/state"));
      return;
    } else if (action === "ob-back") {
      if (welcomeStep === 0) return;
      welcomeStep -= 1;
      if (welcomeStep === 0) introPage = 1;
      return render();
    } else if (action === "ob-next") {
      target.disabled = true;
      await welcomeNext();
      return render();
    } else if (action === "ob-pick") {
      const [question, option] = id.split(":"),
        q = onboardingQuestions.find((x) => x.id === question);
      if (!q) return;
      if (question === "talents") welcomeAnswers.extra = $("#ob-extra")?.value.trim() || "";
      if (q.pick === 1) welcomeAnswers[question] = option;
      else {
        const picked = welcomeAnswers[question] || [];
        welcomeAnswers[question] = picked.includes(option)
          ? picked.filter((x) => x !== option)
          : picked.length < q.pick
            ? [...picked, option]
            : picked;
        if (picked.length >= q.pick && !picked.includes(option)) toast(`You can choose up to ${q.pick}.`);
      }
      return render(true);
    } else if (action === "ob-model-save") {
      return $("#model-form").requestSubmit();
    } else if (action === "ob-model-skip") {
      await commit({ type: "onboarding-model-step", status: "skipped" });
      welcomeStep = 9;
      await saveWelcome(9);
      return render();
    } else if (action === "ob-finish") {
      welcomeStep = null;
      location.hash = "#/home";
      return;
    } else if (action === "test-model") {
      const form = $("#model-form"),
        fields = Object.fromEntries(new FormData(form));
      modelTesting = true;
      modelTestResult = null;
      render(true);
      try {
        modelTestResult = await api("/model/test", {
          method: "POST",
          body: JSON.stringify({
            baseURL: fields.baseURL,
            model: fields.model,
            apiKey: fields.apiKey,
            clearKey: fields.clearKey === "on",
          }),
        });
      } catch (error) {
        modelTestResult = { ok: false, category: "", message: error.message, hint: "" };
      } finally {
        modelTesting = false;
        render(true);
      }
      return;
    } else if (action === "restore-memory") {
      await commit({ type: "restore-memory", id });
      return toast("Memory restored. The replaced text is kept as a version.");
    } else if (action === "pending-retry" || action === "pending-discard") {
      const record = pendingSends.find((r) => r.clientRequestId === id);
      if (!record) return render(true);
      dropPending(record);
      if (action === "pending-discard") return render(true);
      // A conflicting ID is replaced; other rejections reuse the same request ID.
      const next = record.terminalErrorCode === "idempotency_conflict"
        ? createPending(record.message.body, crypto.randomUUID())
        : { ...record, terminalErrorCode: null, errorMessage: undefined };
      pendingSends.push(next);
      storePending(next);
      const result = await sendPending(next);
      if (result.ok) accept(await api("/state"));
      else if (!next.terminalErrorCode) toast("Saved on this device. It will resend when you are back online.");
      return;
    } else if (action === "tick") {
      target.disabled = true;
      await api("/agent/tick", { method: "POST", body: "{}" });
      accept(await api("/state"));
      return toast("Your Pal is taking a little step.");
    } else if (action === "logout") {
      await api("/auth/logout", { method: "POST", body: "{}" });
      const storage = localStore();
      if (storage && state) clearPendingIdentity(storage, state.profile.id);
      pendingSends = [];
      stopUpdates();
      state = null;
      referralDay = '';
      searchQuery = "";
      modelConfig = null;
      session = await api("/session");
      authMode = "login";
      return renderAuth();
    }
    render();
  } catch (error) {
    toast(error.message);
    target.disabled = false;
  }
});
// A picture that cannot load leaves a usable page: the room keeps its wall and
// floor colours, and a character or avatar shows its initial (see styles.css).
document.addEventListener(
  "error",
  (event) => {
    if (event.target.matches?.(".scene-room, .character img, .avatar.char img")) event.target.remove();
  },
  true,
);
document.addEventListener("change", (event) => {
  const decor = event.target.closest?.('form[data-form="dressing"]');
  if (decor) {
    if (event.target.name === "props" && new FormData(decor).getAll("props").length > 4) {
      event.target.checked = false;
      toast("A room can have up to 4 little things.");
    }
    decorPreview(decor);
  }
  if (event.target.id === "chat-photos" || event.target.id === "chat-files") {
    addChatFiles(event.target.files, event.target.id === "chat-photos" ? "image" : "file");
    event.target.value = "";
    return;
  }
  if (event.target.id === "visitor-files") {
    uploadImages(event.target.files, visitorDraft, 1, "A message can have one photo.");
    event.target.value = "";
    return;
  }
  if (event.target.id === "group-files") {
    uploadImages(event.target.files, groupDraft, 4, "A message can have up to 4 images.");
    event.target.value = "";
    return;
  }
  if (event.target.id === "compose-files") {
    uploadImages(event.target.files, postDraft, 9, "A post can have up to 9 images.");
    event.target.value = "";
  }
});
document.addEventListener("keydown", (event) => {
  // Enter picks the first suggestion; Escape closes the list.
  const box = event.target.matches?.("[data-mentions]") && event.target.parentElement.querySelector(".mention-box");
  // This Enter only confirms an input method's text.
  if (!box || event.isComposing || event.keyCode === 229) return;
  if (mentionQuery(event.target) === undefined) box.remove();
  else if (event.key === "Enter" || event.key === "Tab") {
    event.preventDefault();
    pickMention(box.querySelector(".mention-option"));
  } else if (event.key === "Escape") box.remove();
});
// The list belongs to the @ under the cursor, so it closes when the cursor leaves.
document.addEventListener("selectionchange", () => {
  const field = document.activeElement;
  if (field?.matches?.("[data-mentions]") && mentionQuery(field) === undefined) field.parentElement.querySelector(".mention-box")?.remove();
});
// An @ option is chosen on press: a redraw before the release would lose the click.
// This also keeps the cursor in the field. Keyboards and screen readers use the click.
document.addEventListener("mousedown", (event) => {
  const option = event.button === 0 && event.target.closest?.(".mention-option");
  if (!option) return;
  event.preventDefault();
  pickMention(option);
});
document.addEventListener("input", (event) => {
  if (event.target.matches?.("[data-mentions]")) showMentions(event.target);
  if (event.target.id === "world-search") {
    searchQuery = event.target.value;
    render(true);
  }

  if (["bounty-reward", "bounty-seats"].includes(event.target.id)) {
    const total = Number($("#bounty-reward").value) * Number($("#bounty-seats").value);
    const b = $("#bounty-total b");
    if (b) b.textContent = Number.isSafeInteger(total) && total > 0 ? money(total) : "—";
  }
  if (event.target.id === "market-search") {
    query = event.target.value;
    applyFilters();
  }
});
document.addEventListener("submit", async (event) => {
  const form = event.target.closest("[data-form]");
  if (!form) return;
  event.preventDefault();
  const type = form.dataset.form,
    fields = Object.fromEntries(new FormData(form));
  const submit = form.querySelector("button[type=submit],button:not([type])");
  if (submit) submit.disabled = true;
  const errorEl = form.querySelector(".form-error");
  if (errorEl) errorEl.textContent = "";
  try {
    if (type === "search") return;
    if (type === "work-start" || type === "work-revise") {
      // One request ID per submitted text, so a resend cannot start a second run.
      const content = JSON.stringify(fields);
      if (form.dataset.text !== content) form.dataset.requestId = crypto.randomUUID();
      form.dataset.text = content;
      const started = await api(type === "work-start" ? "/works" : `/works/${encodeURIComponent(form.dataset.id)}/versions`, {
        method: "POST",
        body: JSON.stringify({ ...(type === "work-start" ? { request: fields } : { feedback: fields.feedback }), clientRequestId: form.dataset.requestId }),
      });
      accept(await api("/state"));
      workData = null;
      workVersion = 0;
      if (type === "work-start") location.hash = `#/work/${encodeURIComponent(started.workId)}`;
      else loadWork();
      return;
    }
    if (type === "world-search") {
      if (fields.query.trim())
        await commit({ type: "search", query: fields.query.trim() });
      return;
    }
    if (type === "auth") {
      await api("/auth/" + authMode, {
        method: "POST",
        body: JSON.stringify(fields),
      });
      session = await api("/session");
      state = await api("/state");
      if (authMode === 'login') await applyIncomingInvite();
      else { forgetInvite(localStorage); incomingInvite = ''; }
      referralDay = '';
      modelConfig = null;
      location.hash = "#/home";
      route = "home";
      render();
      listen();
      return;
    }
    if (type === "model") {
      const data = {
        ...fields,
        autonomyEnabled: fields.autonomyEnabled === "on",
        clearKey: fields.clearKey === "on",
        intervalMinutes: Number(fields.intervalMinutes),
        dailyCallLimit: Number(fields.dailyCallLimit),
        visitorChatEnabled: fields.visitorChatEnabled === "on",
        visitorDailyLimit: Number(fields.visitorDailyLimit),
      };
      delete data.callsYou;
      if (fields.callsYou.trim() && fields.callsYou.trim() !== (state.profile.callsYou || state.profile.name))
        await commit({ type: "calls-you", callsYou: fields.callsYou.trim() });
      modelConfig = await api("/model", {
        method: "PUT",
        body: JSON.stringify(data),
      });
      accept(await api("/state"));
      render();
      toast("Your Pal is ready. Settings saved.");
      return;
    }
    if (type === "ob-name") {
      await welcomeNext();
      return render();
    }
    if (type === "ob-model") {
      modelConfig = await api("/model", {
        method: "PUT",
        body: JSON.stringify({ baseURL: fields.baseURL, model: fields.model, apiKey: fields.apiKey }),
      });
      await commit({ type: "onboarding-model-step", status: "done" });
      welcomeStep = 9;
      await saveWelcome(9);
      return render();
    }
    if (type === "message") {
      const text = fields.text.trim();
      if (chatFiles.some((f) => f.status === "uploading")) return toast("Wait for the attachments to finish uploading.");
      const ready = form.classList.contains("chat-composer") ? chatFiles.filter((f) => f.status === "ready") : [];
      if (!text && !ready.length) return;
      // Persist before sending so an interrupted request can be resumed.
      const record = createPending(text, crypto.randomUUID(), undefined, ready.length ? { attachments: ready.map((f) => ({ id: f.id, kind: f.kind, name: f.name, size: f.size, mime: f.mime })) } : null);
      if (ready.length) {
        ready.forEach((f) => f.preview && URL.revokeObjectURL(f.preview));
        chatFiles = chatFiles.filter((f) => !ready.includes(f));
        drawerOpen = false;
      }
      pendingSends.push(record);
      storePending(record);
      form.reset();
      route = "chat";
      location.hash = "#/chat";
      const result = await sendPending(record);
      if (result.ok) accept(await api("/state"));
      else if (!record.terminalErrorCode)
        toast("Saved on this device. It will resend when you are back online.");
      return;
    }
    if (type === "visitor-message") {
      const draft = visitorDraft;
      if (draft.media.some((m) => !m.id)) throw new Error("Wait for the images to finish uploading.");
      const text = fields.text.trim(),
        media = draft.media.map((m) => m.id);
      if (!text && !media.length) return;
      // Reuse the request id when retrying the same message, so it is never sent twice.
      visitorAttempt =
        visitorAttempt?.text === text && visitorAttempt.media.join() === media.join() && visitorAttempt.agentId === form.dataset.agentId
          ? visitorAttempt
          : { text, media, agentId: form.dataset.agentId, clientRequestId: crypto.randomUUID() };
      await api(`/agents/${encodeURIComponent(form.dataset.agentId)}/visitor-thread/messages`, {
        method: "POST",
        body: JSON.stringify({ text, clientRequestId: visitorAttempt.clientRequestId, ...(media.length ? { media } : {}) }),
      });
      visitorAttempt = null;
      // The person may have moved to another conversation while this was sending.
      if (draft === visitorDraft) {
        visitorDraft = newDraft("visitor");
        // A state push may have re-rendered the form while the request was in flight.
        const field = $("#visitor-message");
        if (field) field.value = "";
      }
      accept(await api("/state"));
      return;
    }
    if (type.startsWith("group-")) {
      const invitees = new FormData(form).getAll("invitees");
      if (type === "group-new") {
        const before = new Set((state.groups || []).map((g) => g.id));
        await commit({ type: "group-create", name: fields.name, rules: fields.rules, announcement: fields.announcement, ...(invitees.length ? { invitees } : {}) });
        const created = state.groups.find((g) => !before.has(g.id));
        $("#sheet").close();
        location.hash = `#/group/${encodeURIComponent(created.id)}`;
        return toast(invitees.length ? "Group created. Invitations sent." : "Group created.");
      }
      if (type === "group-send") {
        const draft = groupDraft;
        if (draft.media.some((m) => !m.id)) throw new Error("Wait for the images to finish uploading.");
        const text = fields.text.trim(),
          mentions = JSON.parse(fields.mentions || "[]"),
          media = draft.media.map((m) => m.id);
        if (!text && !media.length) return;
        // Reuse the request id when retrying the same message, so it is never sent twice.
        if (!groupSending || groupSending.text !== text) groupSending = { text, mentions, key: crypto.randomUUID() };
        await commit({ type: "group-send", id: groupId, text, mentions, media, replyTo: groupReply?.id, clientRequestId: groupSending.key });
        // The person may have moved to another group while this was sending.
        if (draft !== groupDraft) return;
        groupSending = null;
        groupReply = null;
        groupDraft = newDraft("group");
        // A state push may have re-rendered the form while sending; clear the live one.
        const live = $('form[data-form="group-send"]');
        if (live) {
          live.elements.text.value = "";
          live.elements.mentions.value = "[]";
        }
        await loadGroup();
        render(true);
        const list = $(".group-messages");
        if (list) list.scrollTop = list.scrollHeight;
        return;
      }
      const payload =
        type === "group-edit"
          ? { type: "group-update", id: groupId, name: fields.name, rules: fields.rules, announcement: fields.announcement }
          : type === "group-invite"
            ? { type: "group-invite", id: groupId, invitees }
            : type === "group-remove"
              ? { type: "group-remove", id: groupId, target: form.dataset.id, reason: fields.reason }
              : type === "group-transfer"
                ? { type: "group-transfer", id: groupId, target: fields.target }
                : { type: "group-report", id: groupId, ...(form.dataset.id ? { messageId: form.dataset.id } : {}), note: fields.note };
      if (type === "group-invite" && !invitees.length) throw new Error("Choose at least one person.");
      await commit(payload);
      $("#sheet").close();
      await loadGroup();
      return toast({ "group-edit": "Group updated.", "group-invite": "Invitations sent.", "group-remove": "Member removed.", "group-transfer": "Ownership handed over.", "group-report": "Thanks. The host will take a look." }[type]);
    }
    if (type === "gift") {
      const amount = Number(fields.amount || fields.quick);
      await commit({ type: "gift-credits", to: form.dataset.id, amount, note: fields.note });
      $("#sheet").close();
      return toast(`Sent ${money(amount)} credits.`);
    }
    if (type === "admin-suspend") {
      adminData = await api(`/admin/users/${encodeURIComponent(form.dataset.id)}/suspend`, { method: "POST", body: JSON.stringify({ suspended: true, reason: fields.reason }) });
      $("#sheet").close();
      render(true);
      return toast("Suspended.");
    }
    if (type === "dressing") {
      await commit({ type: "home-name", name: fields.name });
      await commit({ type: "home-dressing", character: fields.character, wallpaper: fields.wallpaper, lighting: fields.lighting, props: new FormData(form).getAll("props"), sleepAtNight: fields.sleepAtNight === "on" });
      $("#sheet").close();
      if (route === "room") loadRoom();
      return toast("Your room feels a little more like home.");
    }
    if (type === "report") {
      await commit({ type: "report", targetType: form.dataset.type, targetId: form.dataset.id, note: fields.note });
      $("#sheet").close();
      return toast(["post", "comment"].includes(form.dataset.type) ? "Thanks. It's hidden for you, and the host will take a look." : "Thanks. The host will take a look.");
    }
    if (type === "password") {
      const forced = state.mustChangePassword;
      await api("/me/password", { method: "POST", body: JSON.stringify(fields) });
      form.reset();
      if (forced) {
        accept(await api("/state"));
        location.hash = "#/home";
      }
      return toast("Password updated. Other devices were signed out.");
    }
    if (type === "delete-account") {
      await api("/me", { method: "DELETE", body: JSON.stringify({ password: fields.password }) });
      const storage = localStore();
      if (storage && state) clearPendingIdentity(storage, state.profile.id);
      pendingSends = [];
      stopUpdates();
      $("#sheet").close();
      state = null;
      modelConfig = null;
      session = await api("/session");
      authMode = "register";
      return renderAuth("Your account was deleted. Take care.");
    }
    if (type.startsWith("bounty-")) {
      const intent = event.submitter?.value;
      if (type === "bounty-form") {
        const values = { title: fields.title, brief: fields.brief, category: fields.category, rewardPerSeat: Number(fields.rewardPerSeat), seats: Number(fields.seats), durationDays: Number(fields.durationDays) };
        const id = form.dataset.id;
        if (id) {
          await commit({ type: "bounty-update", id, ...values });
          if (intent === "publish") await commit({ type: "bounty-publish", id });
        } else await commit({ type: "bounty-draft", ...values, publish: intent === "publish" });
        $("#sheet").close();
        toast(intent === "publish" ? "Your bounty is live. Credits are in escrow." : "Draft saved. Find it in Records.");
        return;
      }
      const id = form.dataset.id;
      const action =
        type === "bounty-close"
          ? { type, id, reason: fields.reason }
          : type === "bounty-submit"
            ? { type, claimId: id, submission: fields.submission, evidence: fields.evidence.split("\n").map((l) => l.trim()).filter(Boolean) }
            : { type, claimId: id, reason: fields.reason, ...(type === "bounty-decline" ? { intent } : {}) };
      const taskId = type === "bounty-close" ? id : state.bountyClaims.find((c) => c.id === id)?.taskId;
      await commit(action);
      bountyDetail(taskId);
      toast({ "bounty-close": "Bounty closed. Unused credits returned.", "bounty-submit": "Submitted for review.", "bounty-decline": intent === "revise" ? "Changes requested." : "Declined.", "bounty-appeal": "Appeal saved.", "bounty-drop": "You stepped back." }[type]);
      return;
    }
    const action = { type, ...fields };
    if (type === "post") {
      if (postDraft.media.some((m) => !m.id)) throw new Error("Wait for the images to finish uploading.");
      action.media = postDraft.media.map((m) => m.id);
      action.mentions = JSON.parse(fields.mentions || "[]");
    }
    if (type === "comment") {
      action.mentions = JSON.parse(fields.mentions || "[]");
      if (fields.replyTo) action.replyTo = fields.replyTo;
      else delete action.replyTo;
    }
    if (["order", "apply"].includes(type))
      action[type === "order" ? "serviceId" : "bountyId"] = form.dataset.id;
    if (type === "comment") {
      action.id = form.dataset.id;
      action.body = fields.text;
    }
    if (type.startsWith("create-")) action.price = Number(fields.price);
    await commit(action);
    $("#sheet").close();
    if (type === "post") location.hash = "#/world";
    toast(
      {
        post: "A little moment, shared.",
        profile: "Profile saved.",
        order: "Order placed. Credits reserved.",
        apply: "Application sent.",
        "create-service": "Your talent is out in the world.",
        "create-bounty": "Your challenge is out in the world.",
        comment: "A little thought, added.",
        'link-invite': 'Your invitation is linked.',
      }[type] || "Saved.",
    );
  } catch (error) {
    if (errorEl) errorEl.textContent = error.message;
    else toast(error.message);
  } finally {
    if (submit) submit.disabled = false;
  }
});
function navigate() {
  const parts = location.hash.replace("#/", "").split("/");
  const next = parts[0] || "home";
  profileId = next === "profile" ? parts[1] || "" : "";
  if (next !== "level") wallDraft = null;
  if ((next === "say-hi" ? parts[1] || "" : "") !== dmAgentId) visitorDraft = newDraft("visitor");
  dmAgentId = next === "say-hi" ? parts[1] || "" : "";
  dmConversationId = next === "dm" ? parts[1] || "" : "";
  if (next === "tag") tagName = decodeURIComponent(parts[1] || "").toLowerCase();
  if (next === "group") {
    if (parts[1] !== groupId) {
      groupId = parts[1] || "";
      groupData = null;
      groupDraft = newDraft("group");
      groupReply = null;
      groupSending = null;
    }
    groupView = parts[2] === "details" ? "details" : "chat";
  }
  if (next === "work" && parts[1] !== workId) {
    workId = parts[1] || "";
    workData = null;
    workVersion = 0;
  }
  if (next === "room" && parts[1] !== roomAgentId) {
    roomAgentId = parts[1] || "";
    roomDay = "";
    roomData = null;
  }
  route = [
    "home",
    "world",
    "trade",
    "inbox",
    "me",
    "chat",
    "wallet",
    "goals",
    "talents",
    "collections",
    "notices",
    "orders",
    "settings",
    "search",
    "profile",
    "say-hi",
    "dm",
    "invite",
    "welcome",
    "room",
    "tag",
    "group",
    "admin",
    "level",
    "work",
  ].includes(next)
    ? next
    : "home";
  // Leaving the profile drops the way back to the discussion it came from.
  if (route !== "profile") discussionReturn = null;
  // New accounts finish the welcome steps before using the rest of the app.
  if (state?.mustChangePassword && route !== "settings") {
    route = "settings";
    if (location.hash !== "#/settings") history.replaceState(null, "", "#/settings");
  }
  if (state?.onboarding && !state.onboarding.completed && !["welcome", "settings"].includes(route)) {
    route = "welcome";
    if (location.hash !== "#/welcome") history.replaceState(null, "", "#/welcome");
  }
  if (route === "welcome" && welcomeStep === null) {
    welcomeStep = state?.onboarding?.completed ? Math.max(8, state.onboarding.step) : state?.onboarding?.step || 0;
    welcomeAnswers = structuredClone(state?.onboarding?.answers || {});
  }
  if (state) {
    render();
    window.scrollTo(0, 0);
    if (route === "settings") loadSettings().catch((e) => toast(e.message));
    else modelTestResult = null;
    if (route === "welcome" && !modelConfig) loadSettings().then(() => render(true)).catch(() => {});
    markThreadRead();
    if (route === "notices") markNoticesRead(["world"]);
    if (route === "room") loadRoom();
    if (route === "group") loadGroup();
    if (route === "admin") loadAdmin();
  }
}
window.addEventListener("hashchange", navigate);
// While a chat reply is being written, show it as it arrives.
setInterval(async () => {
  if (!state || route !== "chat" || streamPolling || document.visibilityState !== "visible") return;
  const run = (state.runs || []).find((r) => r.kind === "chat" && ["accepted", "running"].includes(r.status));
  if (!run) {
    if (streamText) {
      streamText = "";
      streamRun = "";
    }
    return;
  }
  streamPolling = true;
  try {
    const partial = await api(`/runs/${encodeURIComponent(run.id)}/partial`);
    if (!["accepted", "running"].includes(partial.status)) {
      streamText = "";
      streamRun = "";
      accept(await api("/state"));
      return;
    }
    if (partial.text && (partial.text !== streamText || run.id !== streamRun)) {
      streamText = partial.text;
      streamRun = run.id;
      const bubble = $("#stream-bubble p");
      if (bubble) bubble.textContent = streamText;
      else render(true);
      const list = $(".messages");
      if (list) list.scrollTop = list.scrollHeight;
    }
  } catch {
  } finally {
    streamPolling = false;
  }
}, 400);
// Sleep, morning and "follow the time" light change with the clock, not with any event.
setInterval(async () => {
  if (!state || !["home", "room"].includes(route) || document.visibilityState !== "visible") return;
  try {
    // Only what changed is redrawn; the rest of the page stays as it is.
    const next = await api("/state");
    if (!state) return;
    if (next.serverHour !== state.serverHour || next.agentMood !== state.agentMood) accept(next);
    else if (route === "room") loadRoom();
  } catch {}
}, 30000);
// Group chats refresh every 2 seconds while open, like the original (GROUP_MESSAGE_REFRESH_MS).
setInterval(() => {
  if (state && route === "group" && document.visibilityState === "visible" && Date.now() - groupLoadedAt > 1900) loadGroup();
}, 2000);
window.addEventListener("online", () => resumePending());
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") resumePending();
});
async function boot() {
  startTranslating();
  $("#app").innerHTML =
    '<div class="boot-state">A little world is waking up…</div>';
  try {
    const candidate = new URL(location.href).searchParams.get('invite');
    if (candidate && /^[A-Za-z0-9_-]{1,64}$/.test(candidate)) {
      try { await api('/invites/'+encodeURIComponent(candidate)); incomingInvite = retainedInvite(localStorage,candidate); }
      catch { incomingInvite = retainedInvite(localStorage); }
    } else incomingInvite = retainedInvite(localStorage);
    session = await api("/session");
    authMode = session.setupRequired || incomingInvite ? "register" : "login";
    if (session.authenticated) {
      state = await api("/state");
      await applyIncomingInvite();
      navigate();
      listen();
    } else renderAuth();
  } catch (error) {
    $("#app").innerHTML =
      `<div class="boot-state"><h2>Your world is taking a little pause.</h2><p>${esc(error.message)}</p>${button("reload", "Try again", "outline")}</div>`;
  }
}
boot();
