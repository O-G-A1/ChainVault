import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { MongoClient } from "mongodb";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_FILE = path.join(__dirname, "..", "data.json");

const MONGODB_URI = process.env.MONGODB_URI;
const MONGODB_DB = process.env.MONGODB_DB || "onchainvault";
const MONGODB_COLL = process.env.MONGODB_COLL || "app_state";
const USERNAME_CLAIMS_COLL = `${MONGODB_COLL}_username_claims`;
const SESSIONS_COLL = `${MONGODB_COLL}_sessions`;

const MONGO_CLIENT_KEY = "__onchainVaultMongoClient";
const MONGO_CONNECTING_KEY = "__onchainVaultMongoConnecting";
const SLOW_STORAGE_MS = 500;
function logSlowStorage(operation, startedAt, state) {
  const durationMs = Date.now() - startedAt;
  if (durationMs < SLOW_STORAGE_MS) return;
  const stateBytes = state === undefined
    ? undefined
    : Buffer.byteLength(JSON.stringify(state));
  console.warn("[storage-slow]", JSON.stringify({ operation, durationMs, stateBytes }));
}
async function getDb() {
  if (!MONGODB_URI) {
    // In serverless production environments (like Vercel) the filesystem is ephemeral
    // and we require a real MongoDB connection. Throw a clear error to aid debugging.
    if (process.env.VERCEL || process.env.NODE_ENV === "production") {
      throw new Error(
        "MONGODB_URI is not set. Set MONGODB_URI in your environment (e.g., Vercel Project > Settings > Environment Variables).",
      );
    }
    return null;
  }
  if (globalThis[MONGO_CLIENT_KEY])
    return globalThis[MONGO_CLIENT_KEY].db(MONGODB_DB);
  if (!globalThis[MONGO_CONNECTING_KEY]) {
    const client = new MongoClient(MONGODB_URI, {
      serverSelectionTimeoutMS: 8000,
      connectTimeoutMS: 8000,
    });
    const startedAt = Date.now();
    globalThis[MONGO_CONNECTING_KEY] = client.connect().then(() => {
      logSlowStorage("mongo.connect", startedAt);
      globalThis[MONGO_CLIENT_KEY] = client;
      return client;
    }).catch((error) => {
      logSlowStorage("mongo.connect.failed", startedAt);
      delete globalThis[MONGO_CONNECTING_KEY];
      throw error;
    });
  }
  const client = await globalThis[MONGO_CONNECTING_KEY];
  return client.db(MONGODB_DB);
}

async function readData() {
  const db = await getDb();
  if (db) {
    const startedAt = Date.now();
    let state;
    try {
      const coll = db.collection(MONGODB_COLL);
      const doc = await coll.findOne({ _id: "main" });
      state = doc?.data;
      return state ?? null;
    } finally {
      logSlowStorage("state.read", startedAt, state);
    }
  }
  // fallback to local file
  return JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
}

async function readSupportData() {
  const db = await getDb();
  if (db) {
    const startedAt = Date.now();
    let state;
    try {
      const doc = await db.collection(MONGODB_COLL).findOne(
        { _id: "main" },
        { projection: {
          "data.users.id": 1,
          "data.users.role": 1,
          "data.users.name": 1,
          "data.users.email": 1,
          "data.supportConversations": 1,
          "data.supportTyping": 1,
        } },
      );
      state = doc?.data;
      return {
        users: state?.users || [],
        supportConversations: state?.supportConversations || [],
        supportTyping: state?.supportTyping || [],
      };
    } finally {
      logSlowStorage("support.read", startedAt, state);
    }
  }
  const data = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
  return {
    users: data.users || [],
    supportConversations: data.supportConversations || [],
    supportTyping: data.supportTyping || [],
  };
}

async function readSupportConversationData(userId, conversationId) {
  const db = await getDb();
  if (db) {
    const key = userId ? "userId" : "id";
    const value = userId || conversationId;
    const doc = await db.collection(MONGODB_COLL).findOne(
      { _id: "main", [`data.supportConversations.${key}`]: value },
      { projection: { "data.supportConversations.$": 1, "data.supportTyping": 1 } },
    );
    return {
      conversation: doc?.data?.supportConversations?.[0] || null,
      supportTyping: doc?.data?.supportTyping || [],
    };
  }
  const data = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
  return {
    conversation: (data.supportConversations || []).find((entry) => userId ? entry.userId === userId : entry.id === conversationId) || null,
    supportTyping: data.supportTyping || [],
  };
}

async function readAdminSupportConversationData(adminUserId, conversationId) {
  const db = await getDb();
  if (db) {
    const doc = await db.collection(MONGODB_COLL).findOne(
      { _id: "main", "data.users.id": adminUserId },
      { projection: {
        "data.users.id": 1,
        "data.users.name": 1,
        "data.users.email": 1,
        "data.users.role": 1,
        "data.supportConversations": { $elemMatch: { id: conversationId } },
        "data.supportTyping": 1,
      } },
    );
    return {
      users: doc?.data?.users || [],
      supportConversations: doc?.data?.supportConversations || [],
      supportTyping: doc?.data?.supportTyping || [],
    };
  }
  const data = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
  return {
    users: (data.users || []).map(({ id, name, email, role }) => ({ id, name, email, role })),
    supportConversations: (data.supportConversations || []).filter((entry) => entry.id === conversationId),
    supportTyping: data.supportTyping || [],
  };
}

async function writeSupportData(data) {
  const db = await getDb();
  if (db) {
    const startedAt = Date.now();
    try {
      await db.collection(MONGODB_COLL).updateOne(
        { _id: "main" },
        { $set: {
          "data.supportConversations": data.supportConversations || [],
          "data.supportTyping": data.supportTyping || [],
        } },
      );
    } finally {
      logSlowStorage("support.write", startedAt, {
        supportConversations: data.supportConversations || [],
        supportTyping: data.supportTyping || [],
      });
    }
    return;
  }
  const fullData = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
  fullData.supportConversations = data.supportConversations || [];
  fullData.supportTyping = data.supportTyping || [];
  fs.writeFileSync(DATA_FILE, JSON.stringify(fullData, null, 2));
}

async function appendSupportMessageData({ userId, conversationId, senderId, senderRole, message }) {
  const db = await getDb();
  if (!db) return false;
  const typingFilter = senderRole === "admin"
    ? { conversationId, senderId, senderRole }
    : { userId, senderRole };
  const result = await db.collection(MONGODB_COLL).updateOne(
    { _id: "main", "data.supportConversations.userId": userId },
    {
      $push: { "data.supportConversations.$.messages": message },
      $set: { "data.supportConversations.$.updatedAt": message.createdAt },
      $unset: { "data.supportConversations.$.typingPlaceholder": "" },
      $pull: { "data.supportTyping": typingFilter },
    },
  );
  return result.matchedCount > 0;
}

async function updateSupportTypingData({ userId, conversationId, senderId, senderRole, isTyping, updatedAt }) {
  const db = await getDb();
  if (db) {
    const target = senderRole === "admin"
      ? { conversationId, senderId, senderRole }
      : { userId, senderRole };
    const coll = db.collection(MONGODB_COLL);
    await coll.updateOne({ _id: "main" }, { $pull: { "data.supportTyping": target } });
    if (isTyping)
      await coll.updateOne(
        { _id: "main" },
        { $push: { "data.supportTyping": { userId, conversationId, senderId, senderRole, isTyping: true, updatedAt } } },
      );
    return;
  }
  const fullData = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
  fullData.supportTyping = (fullData.supportTyping || []).filter((entry) => senderRole === "admin"
    ? !(entry.conversationId === conversationId && entry.senderId === senderId && entry.senderRole === senderRole)
    : !(entry.userId === userId && entry.senderRole === senderRole));
  if (isTyping)
    fullData.supportTyping.push({ userId, conversationId, senderId, senderRole, isTyping: true, updatedAt });
  fs.writeFileSync(DATA_FILE, JSON.stringify(fullData, null, 2));
}

async function markSupportMessagesReadData({ userId, conversationId, readerRole, updatedAt }) {
  const isAdmin = readerRole === "admin";
  const owner = userId ? { "data.supportConversations.userId": userId } : { "data.supportConversations.id": conversationId };
  const arrayFilters = [
    userId ? { "conversation.userId": userId } : { "conversation.id": conversationId },
    {
      "message.senderRole": isAdmin ? "user" : "admin",
      [`message.readBy${isAdmin ? "Admin" : "User"}`]: false,
    },
  ];
  const db = await getDb();
  if (db) {
    await db.collection(MONGODB_COLL).updateOne(
      { _id: "main", ...owner },
      { $set: {
        [`data.supportConversations.$[conversation].messages.$[message].readBy${isAdmin ? "Admin" : "User"}`]: true,
        "data.supportConversations.$[conversation].updatedAt": updatedAt,
      } },
      { arrayFilters },
    );
    return;
  }
  const data = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
  const conversation = (data.supportConversations || []).find((entry) => userId ? entry.userId === userId : entry.id === conversationId);
  if (!conversation) return;
  for (const message of conversation.messages || []) {
    if (message.senderRole === (isAdmin ? "user" : "admin") && !message[`readBy${isAdmin ? "Admin" : "User"}`])
      message[`readBy${isAdmin ? "Admin" : "User"}`] = true;
  }
  conversation.updatedAt = updatedAt;
  fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2));
}

async function writeData(data) {
  const db = await getDb();
  if (db) {
    const startedAt = Date.now();
    try {
      const coll = db.collection(MONGODB_COLL);
      // Keep support chat fields independently writable. Updating other app
      // state must not replace a chat snapshot read before a concurrent send.
      const fields = Object.fromEntries(
        Object.entries(data)
          .filter(([key]) => key !== "supportConversations" && key !== "supportTyping")
          .map(([key, value]) => [`data.${key}`, value]),
      );
      await coll.updateOne({ _id: "main" }, { $set: fields }, { upsert: true });
    } finally {
      logSlowStorage("state.write", startedAt, data);
    }
    return;
  }
  fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2));
}

async function ensureInitialData(initial) {
  const db = await getDb();
  if (db) {
    const coll = db.collection(MONGODB_COLL);
    await coll.updateOne(
      { _id: "main" },
      { $setOnInsert: { data: initial } },
      { upsert: true },
    );
    return;
  }
  if (!fs.existsSync(DATA_FILE)) {
    fs.writeFileSync(DATA_FILE, JSON.stringify(initial, null, 2));
  }
}

// Sessions are kept separately so normal authenticated requests do not need
// to replace the shared application-state document just to refresh activity.
async function touchSession(token, now, idleMs) {
  const db = await getDb();
  if (!db) {
    const data = await readData();
    const session = data.sessions?.[token];
    if (!session) return null;
    const userId = typeof session === "string" ? session : session.userId;
    const lastActivityAt = typeof session === "string" ? now : session.lastActivityAt;
    if (!userId || !lastActivityAt || now - lastActivityAt >= idleMs) {
      delete data.sessions[token];
      await writeData(data);
      return null;
    }
    data.sessions[token] = { userId, lastActivityAt: now };
    await writeData(data);
    return { userId, lastActivityAt: now };
  }

  const sessions = db.collection(SESSIONS_COLL);
  const result = await sessions.findOneAndUpdate(
    { _id: token, lastActivityAt: { $gt: now - idleMs } },
    { $set: { lastActivityAt: now } },
    { returnDocument: "after" },
  );
  if (result.value) return result.value;
  await sessions.deleteOne({ _id: token, lastActivityAt: { $lte: now - idleMs } });
  return null;
}

async function saveSession(token, userId, lastActivityAt) {
  const db = await getDb();
  if (!db) {
    const data = await readData();
    data.sessions ||= {};
    data.sessions[token] = { userId, lastActivityAt };
    await writeData(data);
    return;
  }
  await db.collection(SESSIONS_COLL).updateOne(
    { _id: token },
    { $set: { userId, lastActivityAt } },
    { upsert: true },
  );
}

async function removeLegacySession(token) {
  const db = await getDb();
  if (!db) {
    const data = await readData();
    if (data.sessions?.[token]) {
      delete data.sessions[token];
      await writeData(data);
    }
    return;
  }
  await db.collection(MONGODB_COLL).updateOne(
    { _id: "main" },
    { $unset: { [`data.sessions.${token}`]: "" } },
  );
}

async function deleteSession(token) {
  const db = await getDb();
  if (!db) {
    await removeLegacySession(token);
    return;
  }
  await Promise.all([
    db.collection(SESSIONS_COLL).deleteOne({ _id: token }),
    removeLegacySession(token),
  ]);
}

async function reserveUsername(userId, normalizedUsername) {
  const db = await getDb();
  if (!db) return true;
  const claims = db.collection(USERNAME_CLAIMS_COLL);
  try {
    await claims.insertOne({ _id: normalizedUsername, userId });
    return true;
  } catch (error) {
    if (error.code !== 11000) throw error;
    const existing = await claims.findOne({ _id: normalizedUsername });
    return existing?.userId === userId;
  }
}

async function releaseUsername(userId, normalizedUsername) {
  if (!normalizedUsername) return;
  const db = await getDb();
  if (!db) return;
  await db.collection(USERNAME_CLAIMS_COLL).deleteOne({ _id: normalizedUsername, userId });
}

export {
  readData,
  readSupportData,
  readSupportConversationData,
  readAdminSupportConversationData,
  writeData,
  writeSupportData,
  appendSupportMessageData,
  updateSupportTypingData,
  markSupportMessagesReadData,
  ensureInitialData,
  reserveUsername,
  releaseUsername,
  touchSession,
  saveSession,
  removeLegacySession,
  deleteSession,
};
