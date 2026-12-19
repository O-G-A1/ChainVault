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

async function readSupportUserData(userId) {
  const db = await getDb();
  if (db) {
    const doc = await db.collection(MONGODB_COLL).findOne(
      { _id: "main" },
      { projection: { "data.users": { $elemMatch: { id: userId } } } },
    );
    return doc?.data?.users?.[0] || null;
  }
  const data = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
  return data.users?.find((user) => user.id === userId) || null;
}

async function readSupportConversationData({ userId, conversationId }) {
  const match = userId ? { userId } : { id: conversationId };
  const db = await getDb();
  if (db) {
    const doc = await db.collection(MONGODB_COLL).findOne(
      { _id: "main" },
      { projection: {
        "data.users.id": 1,
        "data.users.name": 1,
        "data.users.email": 1,
        "data.supportConversations": { $elemMatch: match },
        "data.supportTyping": 1,
      } },
    );
    const state = doc?.data || {};
    return {
      users: state.users || [],
      supportConversations: state.supportConversations || [],
      supportTyping: state.supportTyping || [],
    };
  }
  const data = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
  return {
    users: data.users || [],
    supportConversations: (data.supportConversations || []).filter((conversation) => userId ? conversation.userId === userId : conversation.id === conversationId),
    supportTyping: data.supportTyping || [],
  };
}

async function markSupportMessagesReadData({ userId, conversationId, readerRole, updatedAt }) {
  const isAdminReader = readerRole === "admin";
  const ownerQuery = userId ? { "data.supportConversations.userId": userId } : { "data.supportConversations.id": conversationId };
  const filters = userId
    ? [{ "conversation.userId": userId }]
    : [{ "conversation.id": conversationId }];
  filters.push({ "message.senderRole": isAdminReader ? "user" : "admin", [`message.readBy${isAdminReader ? "Admin" : "User"}`]: false });
  const db = await getDb();
  if (db) {
    await db.collection(MONGODB_COLL).updateOne(
      { _id: "main", ...ownerQuery },
      { $set: {
        [`data.supportConversations.$[conversation].messages.$[message].readBy${isAdminReader ? "Admin" : "User"}`]: true,
        "data.supportConversations.$[conversation].updatedAt": updatedAt,
      } },
      { arrayFilters: filters },
    );
    return;
  }
  const data = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
  const conversation = (data.supportConversations || []).find((entry) => userId ? entry.userId === userId : entry.id === conversationId);
  if (!conversation) return;
  for (const message of conversation.messages || []) {
    if (message.senderRole === (isAdminReader ? "user" : "admin") && !message[`readBy${isAdminReader ? "Admin" : "User"}`])
      message[`readBy${isAdminReader ? "Admin" : "User"}`] = true;
  }
  conversation.updatedAt = updatedAt;
  fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2));
}

async function updateSupportTypingData({ userId, conversationId, senderId, senderRole, isTyping, updatedAt }) {
  const entry = isTyping ? { userId, conversationId, senderId, senderRole, isTyping: true, updatedAt } : null;
  const matchesTarget = senderRole === "admin"
    ? { $and: [{ $eq: ["$$typing.conversationId", conversationId] }, { $eq: ["$$typing.senderId", senderId] }, { $eq: ["$$typing.senderRole", senderRole] }] }
    : { $and: [{ $eq: ["$$typing.userId", userId] }, { $eq: ["$$typing.senderRole", senderRole] }] };
  const db = await getDb();
  if (db) {
    await db.collection(MONGODB_COLL).updateOne(
      { _id: "main" },
      [{ $set: { "data.supportTyping": { $concatArrays: [
        { $filter: {
          input: { $ifNull: ["$data.supportTyping", []] },
          as: "typing",
          cond: { $not: [matchesTarget] },
        } },
        entry ? [entry] : [],
      ] } } }],
    );
    return;
  }
  const data = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
  data.supportTyping = (data.supportTyping || []).filter((typing) => senderRole === "admin"
    ? !(typing.conversationId === conversationId && typing.senderId === senderId && typing.senderRole === senderRole)
    : !(typing.userId === userId && typing.senderRole === senderRole));
  if (entry) data.supportTyping.push(entry);
  fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2));
}

async function ensureSupportTypingConversationData({ userId, conversationId, updatedAt }) {
  const placeholder = { id: conversationId, userId, createdAt: updatedAt, updatedAt, messages: [], typingPlaceholder: true };
  const db = await getDb();
  if (db) {
    await db.collection(MONGODB_COLL).updateOne(
      { _id: "main", "data.supportConversations.userId": { $ne: userId } },
      { $push: { "data.supportConversations": placeholder } },
    );
    return;
  }
  const data = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
  data.supportConversations ||= [];
  if (!data.supportConversations.some((conversation) => conversation.userId === userId)) {
    data.supportConversations.push(placeholder);
    fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2));
  }
}

async function appendSupportMessageData({ conversationUserId, senderId, conversationId, senderRole, message, createIfMissing = true }) {
  const db = await getDb();
  if (db) {
    const coll = db.collection(MONGODB_COLL);
    const typingFilter = senderRole === "admin"
      ? { conversationId, senderId, senderRole }
      : { userId: conversationUserId, senderRole };
    const result = await coll.updateOne(
      { _id: "main", "data.supportConversations.userId": conversationUserId },
      {
        $push: { "data.supportConversations.$[conversation].messages": message },
        $set: { "data.supportConversations.$[conversation].updatedAt": message.createdAt },
        $unset: { "data.supportConversations.$[conversation].typingPlaceholder": "" },
        $pull: { "data.supportTyping": typingFilter },
      },
      { arrayFilters: [{ "conversation.userId": conversationUserId, "conversation.messages.id": { $ne: message.id } }] },
    );
    if (!result.matchedCount) {
      if (!createIfMissing) return;
      const inserted = await coll.updateOne(
        { _id: "main", "data.supportConversations.userId": { $ne: conversationUserId } },
        {
          $push: {
            "data.supportConversations": {
              id: conversationId,
              userId: conversationUserId,
              createdAt: message.createdAt,
              updatedAt: message.createdAt,
              messages: [message],
            },
          },
          $pull: { "data.supportTyping": typingFilter },
        },
      );
      if (!inserted.modifiedCount) {
        await coll.updateOne(
          { _id: "main", "data.supportConversations.userId": conversationUserId },
          {
            $push: { "data.supportConversations.$[conversation].messages": message },
            $set: { "data.supportConversations.$[conversation].updatedAt": message.createdAt },
            $unset: { "data.supportConversations.$[conversation].typingPlaceholder": "" },
            $pull: { "data.supportTyping": typingFilter },
          },
          { arrayFilters: [{ "conversation.userId": conversationUserId, "conversation.messages.id": { $ne: message.id } }] },
        );
      }
    }
    return;
  }
  const data = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
  data.supportConversations ||= [];
  let conversation = data.supportConversations.find((entry) => entry.userId === conversationUserId);
  if (!conversation) {
    conversation = { id: conversationId, userId: conversationUserId, createdAt: message.createdAt, updatedAt: message.createdAt, messages: [] };
    data.supportConversations.push(conversation);
  }
  if (!conversation.messages.some((entry) => entry.id === message.id)) conversation.messages.push(message);
  conversation.updatedAt = message.createdAt;
  delete conversation.typingPlaceholder;
  data.supportTyping = (data.supportTyping || []).filter((entry) => senderRole === "admin"
    ? !(entry.conversationId === conversationId && entry.senderRole === senderRole && entry.senderId === senderId)
    : !(entry.userId === conversationUserId && entry.senderRole === senderRole));
  fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2));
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
  readSupportUserData,
  readSupportConversationData,
  markSupportMessagesReadData,
  updateSupportTypingData,
  ensureSupportTypingConversationData,
  appendSupportMessageData,
  writeData,
  writeSupportData,
  ensureInitialData,
  reserveUsername,
  releaseUsername,
  touchSession,
  saveSession,
  removeLegacySession,
  deleteSession,
};
