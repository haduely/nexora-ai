"use strict";
/**
 * Nexora AI - Stage 3 persistence (zero dependencies).
 *
 * Stores named projects and their conversations in one JSON file, scoped per
 * device. "Device" is a random id the browser keeps in localStorage and sends
 * as X-Nexora-Device; it keeps one visitor's saved chats private on a shared
 * deployment. Signed-in users get an account-backed workspace instead.
 *
 * Writes are debounced and atomic (temp file + rename), so a crash mid-write
 * cannot leave a half-written store. Nothing here is served over HTTP.
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const LIMITS = {
  owners: 200,
  projectsPerOwner: 50,
  conversationsPerOwner: 120,
  messagesPerConversation: 120,
  messageChars: 8000,
  titleChars: 120,
  nameChars: 80,
  descriptionChars: 400,
  usernameChars: 32,
  passwordMin: 8,
  passwordMax: 128
};

const VALID_ROLES = new Set(["user", "assistant"]);
const DEVICE_RE = /^[a-z0-9-]{8,64}$/i;
const USERNAME_RE = /^[a-z0-9][a-z0-9_.-]{2,31}$/i;
const SESSION_DAYS = 30;

let writeTimer = null;
let pending = false;

class StoreError extends Error {
  constructor(message, status, code) {
    super(message);
    this.name = "StoreError";
    this.status = status || 400;
    this.code = code || "STORE_ERROR";
    this.expose = true;
  }
}

function dataDir() {
  const dir = String(process.env.NEXORA_DATA_DIR || "").trim();
  return dir || path.join(__dirname, "..", "..", "data");
}

function storePath() {
  return path.join(dataDir(), "nexora-store.json");
}

const state = load();

function load() {
  const empty = { version: 2, savedAt: 0, owners: {}, users: {}, sessions: {} };
  try {
    const raw = fs.readFileSync(storePath(), "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || typeof parsed.owners !== "object") return empty;
    const state = {
      version: 2,
      savedAt: Number(parsed.savedAt) || 0,
      owners: parsed.owners,
      users: parsed.users && typeof parsed.users === "object" ? parsed.users : {},
      sessions: parsed.sessions && typeof parsed.sessions === "object" ? parsed.sessions : {}
    };
    pruneSessions(state);
    return state;
  } catch (_e) {
    return empty;
  }
}

function saveNow() {
  const file = storePath();
  const text = JSON.stringify(state);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + "." + process.pid + ".tmp";
    fs.writeFileSync(tmp, text, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, file);
    state.savedAt = Date.now();
    pending = false;
    return true;
  } catch (err) {
    console.error("[nexora] could not save workspace data:", err.message);
    return false;
  }
}

/**
 * Write-through persistence.
 *
 * An earlier version debounced writes by 250 ms. That lost data whenever the
 * process was stopped abruptly (on Windows SIGTERM terminates the process
 * without running JS handlers), so every mutation now writes synchronously.
 * The store is small (a few KB per chat), so this is cheap and predictable.
 */
function scheduleSave() {
  saveNow();
}

/** Flush on shutdown so a normal stop does not lose the last 250ms. */
function flush() {
  if (writeTimer) {
    clearTimeout(writeTimer);
    writeTimer = null;
  }
  if (pending) saveNow();
}

function pruneSessions(target) {
  const now = Date.now();
  const sessions = (target || state).sessions || {};
  for (const token of Object.keys(sessions)) {
    const s = sessions[token];
    if (!s || !s.userId || (Number(s.expiresAt) || 0) < now) delete sessions[token];
  }
}

/* --------------------------------- auth -------------------------------- */

function normUsername(name) {
  return String(name || "").trim().toLowerCase();
}

function cleanUsername(name) {
  const raw = String(name || "").trim();
  const norm = raw.toLowerCase();
  if (!USERNAME_RE.test(norm)) {
    throw new StoreError("Username must be 3-32 chars: letters, numbers, . _ -", 400, "BAD_USERNAME");
  }
  return { raw: raw.slice(0, LIMITS.usernameChars), norm: norm };
}

function cleanPassword(pw) {
  const pass = String(pw || "");
  if (pass.length < LIMITS.passwordMin) throw new StoreError("Password must be at least " + LIMITS.passwordMin + " characters.", 400, "BAD_PASSWORD");
  if (pass.length > LIMITS.passwordMax) throw new StoreError("Password is too long.", 400, "BAD_PASSWORD");
  return pass;
}

function hashPassword(password, saltHex) {
  const salt = saltHex ? Buffer.from(saltHex, "hex") : crypto.randomBytes(16);
  const derived = crypto.scryptSync(String(password), salt, 64);
  return { salt: salt.toString("hex"), hash: derived.toString("hex") };
}

function verifyPassword(password, user) {
  if (!user || !user.passwordSalt || !user.passwordHash) return false;
  const got = hashPassword(password, user.passwordSalt).hash;
  const a = Buffer.from(got, "hex");
  const b = Buffer.from(String(user.passwordHash), "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function userByUsername(name) {
  const norm = normUsername(name);
  for (const user of Object.values(state.users)) {
    if (user && user.username === norm) return user;
  }
  return null;
}

function publicUser(user) {
  if (!user) return null;
  return { id: user.id, username: user.usernameDisplay || user.username, createdAt: user.createdAt };
}

function createSession(userId) {
  pruneSessions(state);
  const token = crypto.randomBytes(32).toString("hex");
  state.sessions[token] = {
    userId: userId,
    createdAt: Date.now(),
    expiresAt: Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000
  };
  scheduleSave();
  return token;
}

function sessionUser(token) {
  const t = String(token || "").trim();
  if (!/^[a-f0-9]{64}$/i.test(t)) return null;
  const s = state.sessions[t];
  if (!s) return null;
  if ((Number(s.expiresAt) || 0) < Date.now()) {
    delete state.sessions[t];
    scheduleSave();
    return null;
  }
  const user = state.users[s.userId];
  return user || null;
}

function deleteSession(token) {
  const t = String(token || "").trim();
  if (t && state.sessions[t]) {
    delete state.sessions[t];
    scheduleSave();
  }
}

function signup(input) {
  const username = cleanUsername(input && input.username);
  const password = cleanPassword(input && input.password);
  if (userByUsername(username.norm)) throw new StoreError("That username is already taken.", 409, "USERNAME_TAKEN");
  const pw = hashPassword(password);
  const user = {
    id: newId("u"),
    username: username.norm,
    usernameDisplay: username.raw,
    passwordSalt: pw.salt,
    passwordHash: pw.hash,
    createdAt: Date.now()
  };
  state.users[user.id] = user;
  const token = createSession(user.id);
  return { user: publicUser(user), token: token };
}

function login(input) {
  const username = cleanUsername(input && input.username);
  const password = cleanPassword(input && input.password);
  const user = userByUsername(username.norm);
  if (!user || !verifyPassword(password, user)) {
    throw new StoreError("Incorrect username or password.", 401, "BAD_LOGIN");
  }
  const token = createSession(user.id);
  return { user: publicUser(user), token: token };
}

function claimDeviceData(userId, deviceId) {
  let deviceKey;
  try { deviceKey = ownerKeyForDevice(deviceId); } catch (_e) { return { claimed: false }; }
  const userKey = ownerKeyForUser(userId);
  const deviceOwner = ownerFor(deviceKey, false);
  if (!deviceOwner) return { claimed: false };
  const hasData = (deviceOwner.projects && deviceOwner.projects.length) || (deviceOwner.conversations && deviceOwner.conversations.length);
  if (!hasData) return { claimed: false };

  const userOwner = ownerFor(userKey, true);
  const userEmpty = !userOwner.projects.length && !userOwner.conversations.length;
  if (userEmpty) {
    userOwner.projects = deviceOwner.projects;
    userOwner.conversations = deviceOwner.conversations;
  } else {
    // Merge: keep both, avoid id collisions.
    const pids = new Set(userOwner.projects.map((p) => p.id));
    for (const p of deviceOwner.projects) if (!pids.has(p.id)) userOwner.projects.push(p);
    const cids = new Set(userOwner.conversations.map((c) => c.id));
    for (const c of deviceOwner.conversations) if (!cids.has(c.id)) userOwner.conversations.push(c);
  }
  delete state.owners[deviceKey];
  const legacy = deviceKey.slice("device:".length);
  if (state.owners[legacy]) delete state.owners[legacy];
  scheduleSave();
  return { claimed: true };
}

function newId(prefix) {
  return prefix + "_" + crypto.randomBytes(8).toString("hex");
}

function cleanText(value, max, label) {
  if (typeof value !== "string") throw new StoreError(label + " must be text.", 400, "BAD_INPUT");
  const text = value.replace(/\u0000/g, "").trim();
  if (!text) throw new StoreError(label + " cannot be empty.", 400, "BAD_INPUT");
  if (text.length > max) throw new StoreError(label + " is too long (max " + max + " characters).", 400, "TOO_LONG");
  return text;
}

function deviceIdFrom(value) {
  const id = String(value || "").trim();
  if (!DEVICE_RE.test(id)) {
    throw new StoreError("Missing or invalid X-Nexora-Device header.", 400, "BAD_DEVICE");
  }
  return id.toLowerCase();
}

function ownerKeyForDevice(deviceId) {
  return "device:" + deviceIdFrom(deviceId);
}

function ownerKeyForUser(userId) {
  const id = String(userId || "").trim();
  if (!/^u_[a-f0-9]{16}$/i.test(id)) throw new StoreError("Invalid user.", 400, "BAD_USER");
  return "user:" + id;
}

function normalizeOwnerKey(key) {
  const raw = String(key || "").trim();
  if (raw.indexOf("user:") === 0 || raw.indexOf("device:") === 0) return raw;
  if (DEVICE_RE.test(raw)) return "device:" + raw.toLowerCase();
  throw new StoreError("Invalid owner.", 400, "BAD_OWNER");
}

function migrateLegacyOwner(key) {
  if (key.indexOf("device:") !== 0) return null;
  const legacy = key.slice("device:".length);
  if (state.owners[legacy] && !state.owners[key]) {
    state.owners[key] = state.owners[legacy];
    delete state.owners[legacy];
    scheduleSave();
  }
  return state.owners[key] || null;
}

function ownerFor(ownerKey, create) {
  const id = normalizeOwnerKey(ownerKey);
  let owner = state.owners[id] || migrateLegacyOwner(id);
  if (!owner && create) {
    const ids = Object.keys(state.owners);
    if (ids.length >= LIMITS.owners) {
      let oldest = ids[0];
      for (const key of ids) {
        if ((state.owners[key].updatedAt || 0) < (state.owners[oldest].updatedAt || 0)) oldest = key;
      }
      delete state.owners[oldest];
    }
    owner = { id: id, createdAt: Date.now(), updatedAt: Date.now(), projects: [], conversations: [] };
    state.owners[id] = owner;
  }
  if (owner) owner.updatedAt = Date.now();
  return owner || null;
}

/* ------------------------------- projects ------------------------------ */

function listProjects(deviceId) {
  const owner = ownerFor(deviceId, false);
  if (!owner) return [];
  return owner.projects
    .slice()
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    .map((project) => ({
      id: project.id,
      name: project.name,
      description: project.description || "",
      createdAt: project.createdAt,
      updatedAt: project.updatedAt,
      conversationCount: owner.conversations.filter((c) => c.projectId === project.id).length
    }));
}

function createProject(deviceId, input) {
  const owner = ownerFor(deviceId, true);
  if (owner.projects.length >= LIMITS.projectsPerOwner) {
    throw new StoreError("Project limit reached (" + LIMITS.projectsPerOwner + "). Delete one first.", 409, "LIMIT");
  }
  const name = cleanText(input && input.name, LIMITS.nameChars, "Project name");
  const description = input && input.description !== undefined
    ? cleanText(String(input.description || "").trim() || "-", LIMITS.descriptionChars, "Description")
    : "";
  const project = {
    id: newId("p"),
    name: name,
    description: description === "-" ? "" : description,
    createdAt: Date.now(),
    updatedAt: Date.now()
  };
  owner.projects.push(project);
  scheduleSave();
  return project;
}

function updateProject(deviceId, id, input) {
  const owner = ownerFor(deviceId, false);
  const project = owner && owner.projects.find((p) => p.id === id);
  if (!project) throw new StoreError("Project not found.", 404, "NOT_FOUND");
  if (input && input.name !== undefined) project.name = cleanText(input.name, LIMITS.nameChars, "Project name");
  if (input && input.description !== undefined) {
    const raw = String(input.description || "").trim();
    project.description = raw ? cleanText(raw, LIMITS.descriptionChars, "Description") : "";
  }
  project.updatedAt = Date.now();
  scheduleSave();
  return project;
}

function deleteProject(deviceId, id) {
  const owner = ownerFor(deviceId, false);
  if (!owner) throw new StoreError("Project not found.", 404, "NOT_FOUND");
  const index = owner.projects.findIndex((p) => p.id === id);
  if (index < 0) throw new StoreError("Project not found.", 404, "NOT_FOUND");
  owner.projects.splice(index, 1);
  let detached = 0;
  for (const conv of owner.conversations) {
    if (conv.projectId === id) {
      conv.projectId = null;
      detached += 1;
    }
  }
  scheduleSave();
  return { deleted: true, detached: detached };
}

/* ---------------------------- conversations ---------------------------- */

function summary(conv) {
  return {
    id: conv.id,
    title: conv.title,
    projectId: conv.projectId || null,
    createdAt: conv.createdAt,
    updatedAt: conv.updatedAt,
    messageCount: conv.messages.length
  };
}

function listConversations(deviceId) {
  const owner = ownerFor(deviceId, false);
  if (!owner) return [];
  return owner.conversations
    .slice()
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    .map(summary);
}

function createConversation(deviceId, input) {
  const owner = ownerFor(deviceId, true);
  if (owner.conversations.length >= LIMITS.conversationsPerOwner) {
    throw new StoreError("Conversation limit reached (" + LIMITS.conversationsPerOwner + "). Delete one first.", 409, "LIMIT");
  }
  const projectId = input && input.projectId ? String(input.projectId) : null;
  if (projectId && !owner.projects.some((p) => p.id === projectId)) {
    throw new StoreError("Unknown project.", 400, "BAD_PROJECT");
  }
  const now = Date.now();
  const conv = {
    id: newId("c"),
    title: input && input.title ? cleanText(input.title, LIMITS.titleChars, "Title") : "New Chat",
    projectId: projectId,
    createdAt: now,
    updatedAt: now,
    messages: []
  };
  owner.conversations.push(conv);
  scheduleSave();
  return conv;
}

function getConversation(deviceId, id) {
  const owner = ownerFor(deviceId, false);
  const conv = owner && owner.conversations.find((c) => c.id === id);
  if (!conv) throw new StoreError("Conversation not found.", 404, "NOT_FOUND");
  return conv;
}

function sanitizeMessages(list) {
  if (!Array.isArray(list)) throw new StoreError("Messages must be a list.", 400, "BAD_INPUT");
  const out = [];
  for (const raw of list.slice(-LIMITS.messagesPerConversation)) {
    if (!raw || typeof raw !== "object") continue;
    const role = String(raw.role || "");
    if (!VALID_ROLES.has(role)) continue;
    let content = typeof raw.content === "string" ? raw.content : "";
    if (!content.trim()) continue;
    if (content.length > LIMITS.messageChars) content = content.slice(0, LIMITS.messageChars);
    out.push({
      id: typeof raw.id === "string" && raw.id ? raw.id.slice(0, 40) : newId("m"),
      role: role,
      content: content,
      ts: Number(raw.ts) || Date.now()
    });
  }
  return out;
}

function saveConversation(deviceId, id, input) {
  const owner = ownerFor(deviceId, false);
  const conv = owner && owner.conversations.find((c) => c.id === id);
  if (!conv) throw new StoreError("Conversation not found.", 404, "NOT_FOUND");
  if (input && input.title !== undefined) conv.title = cleanText(input.title, LIMITS.titleChars, "Title");
  if (input && input.projectId !== undefined) {
    const projectId = input.projectId ? String(input.projectId) : null;
    if (projectId && !owner.projects.some((p) => p.id === projectId)) {
      throw new StoreError("Unknown project.", 400, "BAD_PROJECT");
    }
    conv.projectId = projectId;
  }
  if (input && input.messages !== undefined) conv.messages = sanitizeMessages(input.messages);
  conv.updatedAt = Date.now();
  scheduleSave();
  return { id: conv.id, title: conv.title, projectId: conv.projectId, updatedAt: conv.updatedAt, messageCount: conv.messages.length };
}

function deleteConversation(deviceId, id) {
  const owner = ownerFor(deviceId, false);
  if (!owner) throw new StoreError("Conversation not found.", 404, "NOT_FOUND");
  const index = owner.conversations.findIndex((c) => c.id === id);
  if (index < 0) throw new StoreError("Conversation not found.", 404, "NOT_FOUND");
  owner.conversations.splice(index, 1);
  scheduleSave();
  return { deleted: true };
}

function workspace(deviceId) {
  ownerFor(deviceId, false);
  return {
    projects: listProjects(deviceId),
    conversations: listConversations(deviceId),
    storage: "server-file",
    durable: !process.env.NEXORA_EPHEMERAL_DISK
  };
}

/** Test/reset helper - writes an empty store immediately. */
function reset() {
  state.owners = {};
  state.users = {};
  state.sessions = {};
  state.savedAt = Date.now();
  pending = true;
  saveNow();
}

module.exports = {
  LIMITS: LIMITS,
  StoreError: StoreError,
  dataDir: dataDir,
  storePath: storePath,
  deviceIdFrom: deviceIdFrom,
  ownerKeyForDevice: ownerKeyForDevice,
  ownerKeyForUser: ownerKeyForUser,
  sessionUser: sessionUser,
  deleteSession: deleteSession,
  signup: signup,
  login: login,
  claimDeviceData: claimDeviceData,
  publicUser: publicUser,
  listProjects: listProjects,
  createProject: createProject,
  updateProject: updateProject,
  deleteProject: deleteProject,
  listConversations: listConversations,
  createConversation: createConversation,
  getConversation: getConversation,
  saveConversation: saveConversation,
  deleteConversation: deleteConversation,
  workspace: workspace,
  flush: flush,
  reset: reset
};
