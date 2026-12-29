import express from "express";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import {
  readData as read,
  readSupportData as readSupport,
  appendSupportMessageData,
  updateSupportTypingData,
  markSupportMessagesReadData,
  writeData as write,
  writeSupportData as writeSupport,
  ensureInitialData,
  reserveUsername,
  releaseUsername,
  touchSession,
  saveSession,
  removeLegacySession,
  deleteSession,
  deleteSessionsForUser,
} from "./lib/mongoStorage.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const app = express();
const asyncRoute = (handler) => (req, res, next) => {
  try {
    Promise.resolve(handler(req, res, next)).catch(next);
  } catch (error) {
    next(error);
  }
};
// Express 4 does not forward rejected promises from async route handlers.
for (const method of ["get", "post", "put", "patch", "delete"]) {
  const register = app[method].bind(app);
  app[method] = (route, ...handlers) =>
    register(
      route,
      ...handlers.map((handler) =>
        Array.isArray(handler)
          ? handler.map((entry) => typeof entry === "function" ? asyncRoute(entry) : entry)
          : typeof handler === "function" && handler.length !== 4
            ? asyncRoute(handler)
            : handler,
      ),
    );
}
const DATA_FILE = path.join(__dirname, "data.json");
const EMAIL_TO = process.env.EMAIL_TO || "paymentintel@gmail.com";
const EMAIL_FROM = process.env.EMAIL_FROM;
const RESEND_API_KEY = process.env.RESEND_API_KEY;
const SESSION_IDLE_MS = 60 * 60 * 1000;
app.use(express.json({ limit: "2mb" }));
app.use(express.static(path.join(__dirname, "public")));

// Vercel imports this module instead of starting server.js directly, so ensure
// the state document exists on the first API request in each warm instance.
let apiInitialization;
app.use("/api", asyncRoute(async (_req, _res, next) => {
  if (!apiInitialization) {
    apiInitialization = ensureInitialData(INITIAL_DATA).catch((error) => {
      apiInitialization = null;
      throw error;
    });
  }
  await apiInitialization;
  next();
}));
app.use("/api", (req, res, next) => {
  const startedAt = Date.now();
  res.once("finish", () => {
    const durationMs = Date.now() - startedAt;
    if (durationMs < 750) return;
    const endpoint = req.route?.path || req.path.replace(/\/[a-f0-9]{20,}/gi, "/:id");
    console.warn("[api-slow]", JSON.stringify({
      method: req.method,
      endpoint,
      status: res.statusCode,
      durationMs,
    }));
  });
  next();
});

// Support requests all update the shared application document. Keep concurrent
// polls and sends in order within this process so an older snapshot cannot
// overwrite a newly saved chat message.
let supportRequestTail = Promise.resolve();
app.use((req, res, next) => {
  if (!/^\/api\/(?:admin\/)?support(?:\/|$)/.test(req.path)) return next();
  const previous = supportRequestTail;
  let release;
  supportRequestTail = new Promise((resolve) => { release = resolve; });
  previous.then(() => {
    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      release();
    };
    res.once("finish", done);
    res.once("close", done);
    try { next(); } catch (error) { done(); next(error); }
  });
});

// Salted hashes keep raw passwords out of storage. Legacy demo hashes are only
// accepted once, then replaced with a salted hash at the next successful login.
const hash = (password, salt = crypto.randomBytes(16).toString("hex")) =>
  `${salt}:${crypto.scryptSync(password, salt, 64).toString("hex")}`;
const verifyPassword = (password, stored) => {
  if (!stored.includes(":"))
    return crypto.timingSafeEqual(
      Buffer.from(stored),
      Buffer.from(crypto.createHash("sha256").update(password).digest("hex")),
    );
  const [salt, expected] = stored.split(":");
  const actual = crypto.scryptSync(password, salt, 64).toString("hex");
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(actual));
};
const id = () => crypto.randomBytes(18).toString("hex");
const normalizeUsername = (value) =>
  String(value || "")
    .trim()
    .toLowerCase();
const isValidUsername = (value) => /^[a-zA-Z0-9_]{3,20}$/.test(value);
const usernameFromEmail = (email, suffix = "") => {
  let base =
    String(email || "user")
      .split("@")[0]
      .toLowerCase()
      .replace(/[^a-z0-9_]/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 15) || "user";
  if (base.length < 3) base = `user_${base}`;
  const tail = suffix ? `_${suffix}` : "";
  return `${base.slice(0, 20 - tail.length)}${tail}`;
};
const SUPPORT_MESSAGE_RETENTION_MS = 24 * 60 * 60 * 1000;
const supportTypingIsActive = (entry, now = Date.now()) =>
  Boolean(entry?.isTyping && now - Date.parse(entry.updatedAt) < 6000);
const expireSupportMessages = (data, now = Date.now()) => {
  const conversations = data.supportConversations || [];
  let changed = false;
  for (const conversation of conversations) {
    const activeMessages = (conversation.messages || []).filter((message) => {
      const createdAt = Date.parse(message.createdAt);
      return (
        Number.isFinite(createdAt) &&
        now - createdAt < SUPPORT_MESSAGE_RETENTION_MS
      );
    });
    if (activeMessages.length !== (conversation.messages || []).length) {
      conversation.messages = activeMessages;
      changed = true;
    }
  }
  const activeConversations = conversations.filter(
    (conversation) => conversation.messages.length > 0 || (
      conversation.typingPlaceholder && (
        now - Date.parse(conversation.updatedAt || conversation.createdAt) < 5 * 60_000 ||
        (data.supportTyping || []).some((entry) => entry.conversationId === conversation.id && supportTypingIsActive(entry, now))
      )
    ),
  );
  if (activeConversations.length !== conversations.length) {
    data.supportConversations = activeConversations;
    changed = true;
  }
  return changed;
};
function supportConversationUpdate(conversation, afterId) {
  if (!conversation || !afterId) return { conversation };
  const messages = conversation.messages || [];
  const cursor = messages.findIndex((message) => String(message.id) === String(afterId));
  if (cursor < 0) return { conversation };
  if (cursor === messages.length - 1) return { conversation };
  const updates = messages.slice(cursor + 1);
  // `mergeSupportConversation` uses the nested flag to append a tail. Marking
  // only the outer response made clients treat this short tail as full
  // history, replacing the messages already on screen.
  return { conversation: { ...conversation, partial: true, messages: updates } };
}
function purgeViewedSupportImages(conversation) {
  let purged = false;
  const deletedAt = new Date().toISOString();
  for (const message of conversation?.messages || []) {
    if (message.imageViewedAt && typeof message.image === "string") {
      delete message.image;
      message.imageDeletedAt = deletedAt;
      purged = true;
    }
  }
  return purged;
}

const sessionUser = async (req) => {
  const token = (req.headers.authorization || "").replace("Bearer ", "");
  // All issued tokens are 18 random bytes encoded as 36 hex characters. Reject
  // missing or malformed tokens before opening a MongoDB connection.
  if (!/^[a-f0-9]{36}$/i.test(token)) return null;
  const now = Date.now();
  const storedSession = await touchSession(token, now, SESSION_IDLE_MS);
  if (storedSession?.userId) return storedSession.userId;

  // Migrate sessions from the legacy app-state document the first time they
  // are used. Later requests only touch the dedicated session document.
  const data = await read();
  const session = data?.sessions?.[token];
  if (!session) return null;
  const userId = typeof session === "string" ? session : session.userId;
  const lastActivityAt = typeof session === "string" ? now : session.lastActivityAt;
  if (!userId || !lastActivityAt || now - lastActivityAt >= SESSION_IDLE_MS) {
    await removeLegacySession(token);
    return null;
  }
  await saveSession(token, userId, now);
  await removeLegacySession(token);
  return userId;
};
const requireUser = async (req, res, next) => {
  const userId = await sessionUser(req);
  if (!userId)
    return res.status(401).json({ error: "Please sign in to continue." });
  req.userId = userId;
  next();
};
const requireLockedSupport = async (req, res, next) => {
  const supplied = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  if (!/^[a-f0-9]{64}$/i.test(supplied))
    return res.status(401).json({ error: "Support access has expired. Try signing in again." });
  const data = await read();
  const digest = crypto.createHash("sha256").update(supplied).digest();
  const user = data.users.find((entry) => {
    if (!entry.accountLocked || !entry.lockedSupportTokenHash ||
        Number(entry.lockedSupportTokenExpiresAt) <= Date.now()) return false;
    const expected = Buffer.from(entry.lockedSupportTokenHash, "hex");
    return expected.length === digest.length && crypto.timingSafeEqual(expected, digest);
  });
  if (!user)
    return res.status(401).json({ error: "Support access has expired. Try signing in again." });
  req.userId = user.id;
  req.lockedSupportData = data;
  next();
};
const requireAdmin = async (req, res, next) => {
  const userId = await sessionUser(req);
  if (!userId)
    return res.status(403).json({ error: "Admin access required." });
  const supportRequest = /^\/api\/admin\/support(?:\/|$)/.test(req.path);
  const data = supportRequest ? await readSupport() : await read();
  const user = data.users.find((u) => u.id === userId);
  if (!user || user.role !== "admin")
    return res.status(403).json({ error: "Admin access required." });
  req.userId = userId;
  req.adminState = data;
  next();
};

const INITIAL_DATA = {
  sessions: {},
  depositRequests: [],
  withdrawalRequests: [],
  userActivityLog: [],
  supportConversations: [],
  users: [
    {
      id: "admin",
      name: "OnchainVault Admin",
      email: "admin@vaultflow.app",
      password: hash("admin123"),
      role: "admin",
      balance: 182450.37,
      change: 4.82,
      verified: true,
      createdAt: "2026-08-01",
      withdrawalLimit: null,
      assets: [
        { symbol: "BTC", amount: 1.2 },
        { symbol: "ETH", amount: 18.1 },
        { symbol: "USDC", amount: 40500 },
      ],
      transactions: [],
    },
    {
      id: "demo-user",
      name: "Alex Morgan",
      email: "alex@example.com",
      password: hash("demo123"),
      role: "user",
      balance: 24864.21,
      change: 12.4,
      verified: true,
      createdAt: "2026-08-06",
      withdrawalLimit: null,
      transactions: [
        {
          id: "tx1",
          title: "Received USDC",
          subtitle: "From 0x7c...9A21",
          asset: "USDC",
          amount: "+2,500.00",
          value: "$2,500.00",
          time: "Today, 10:42",
        },
        {
          id: "tx2",
          title: "Ethereum swap",
          subtitle: "ETH → USDC",
          asset: "ETH",
          amount: "-0.42",
          value: "$1,472.84",
          time: "Yesterday, 18:21",
        },
        {
          id: "tx3",
          title: "Bought Bitcoin",
          subtitle: "Visa •• 4242",
          asset: "BTC",
          amount: "+0.025",
          value: "$1,650.12",
          time: "Aug 18, 09:32",
        },
      ],
      assets: [
        { symbol: "BTC", amount: 0.183 },
        { symbol: "ETH", amount: 2.42 },
        { symbol: "USDC", amount: 4300.12 },
      ],
    },
  ],
};

let initialization;
const initializeData = () => {
  if (!initialization) {
    initialization = (async () => {
      try {
        await ensureInitialData(INITIAL_DATA);
        // Upgrade older data without doing storage work while the function module loads.
        const data = await read();
        if (!data) return;
        let changed = false;
        if (!data.depositRequests) {
          data.depositRequests = [];
          changed = true;
        }
        if (!data.withdrawalRequests) {
          data.withdrawalRequests = [];
          changed = true;
        }
        if (!Array.isArray(data.referralRequests)) {
          data.referralRequests = [];
          changed = true;
        }
        if (!Array.isArray(data.userActivityLog)) {
          data.userActivityLog = [];
          changed = true;
        }
        const seenUsernames = new Set();
        const priorUsernames = [];
        for (const user of data.users) {
          const prior = user.username || "";
          let candidate = prior;
          let normalized = normalizeUsername(candidate);
          if (!isValidUsername(candidate) || seenUsernames.has(normalized)) {
            let suffix = 1;
            do {
              candidate = usernameFromEmail(
                user.email,
                suffix === 1 ? "" : suffix,
              );
              normalized = normalizeUsername(candidate);
              suffix += 1;
            } while (seenUsernames.has(normalized));
          }
          let reserved = await reserveUsername(user.id, normalized);
          while (!reserved) {
            let suffix = 1;
            do {
              candidate = usernameFromEmail(
                user.email,
                suffix === 1 ? "" : suffix,
              );
              normalized = normalizeUsername(candidate);
              suffix += 1;
            } while (seenUsernames.has(normalized));
            reserved = await reserveUsername(user.id, normalized);
          }
          seenUsernames.add(normalized);
          if (candidate !== prior) {
            priorUsernames.push({ userId: user.id, username: prior });
            user.username = candidate;
            changed = true;
          }
        }
        data.users.forEach((user) => {
          if (user.name === "VaultFlow Admin") {
            user.name = "OnchainVault Admin";
            changed = true;
          }
          if (!user.assets) {
            user.assets = user.balance
              ? [
                  { symbol: "BTC", amount: 0.183 },
                  { symbol: "ETH", amount: 2.42 },
                  {
                    symbol: "USDC",
                    amount: Math.max(0, user.balance - 20564.09),
                  },
                ]
              : [
                  { symbol: "BTC", amount: 0 },
                  { symbol: "ETH", amount: 0 },
                  { symbol: "USDC", amount: 0 },
                ];
            changed = true;
          }
          if (!Array.isArray(user.stakes)) {
            user.stakes = [];
            changed = true;
          }
          if (!user.earnGame) {
            user.earnGame = {
              level: 1,
              pendingProfitUsd: 0,
              rewardCycleBalanceUsd: 0,
              challenge: null,
            };
            changed = true;
          }
          if (Array.isArray(user.assets)) {
            const computed = normalizeBalance({ ...user, assets: user.assets });
            if (Math.abs((Number(user.balance) || 0) - computed) >= 0.01) {
              user.balance = computed;
              changed = true;
            }
          }
        });
        if (changed) await write(data);
        for (const prior of priorUsernames) {
          await releaseUsername(
            prior.userId,
            normalizeUsername(prior.username),
          );
        }
      } catch (err) {
        console.error(
          "Initial data setup failed:",
          err && err.message ? err.message : err,
        );
      }
    })();
  }
  return initialization;
};

const ASSET_DECIMALS = {
  BTC: 8,
  ETH: 8,
  USDC: 2,
  USDT: 6,
  SOL: 8,
  XRP: 6,
  ADA: 8,
  LTC: 8,
};
const STABLECOINS = new Set(["USDC", "USDT"]);
const ASSET_SYMBOLS = Object.keys(ASSET_DECIMALS);
const PAPER_TRADE_PAIRS = [
  "BTC/USDC",
  "ETH/USDC",
  "SOL/USDC",
  "XRP/USDC",
  "ADA/USDC",
  "LTC/USDC",
  "BTC/USDT",
  "ETH/USDT",
  "SOL/USDT",
  "XRP/USDT",
  "ADA/USDT",
  "LTC/USDT",
  "BTC/ETH",
  "BTC/SOL",
  "ETH/SOL",
  "XRP/ETH",
  "ADA/ETH",
  "LTC/BTC",
  "USDT/USDC",
];
const PAPER_TRADE_FEE_RATE = 0.001;
const AI_TRADE_REWARD_INTERVAL_MS = 8 * 60 * 60 * 1000;
const AI_TRADE_REWARD_RATE = 0.04;
const AI_TRADE_REWARD_MAX_INTERVALS = 3;
const PRICES = {
  BTC: 66008.36,
  ETH: 3506.02,
  USDC: 1,
  USDT: 1,
  SOL: 60.01,
  XRP: 0.794224,
  ADA: 0.129846,
  LTC: 36.02,
};
const COINGECKO_ASSETS = {
  BTC: "bitcoin",
  ETH: "ethereum",
  USDC: "usd-coin",
  USDT: "tether",
  SOL: "solana",
  XRP: "ripple",
  ADA: "cardano",
  LTC: "litecoin",
};
const RECEIVE_ADDRESSES = Object.freeze({
  BTC: {
    network: "Bitcoin",
    address: "bc1qtndhsmj0p8ka2y4xqtagx0z5vl92vu0mun5kve",
  },
  ETH: {
    network: "Ethereum (ERC20)",
    address: "0xA985b9a974d8933CFeE908EbD6E07E9Dd6F635dC",
  },
  USDT: {
    network: "Tether (TRC20)",
    address: "TGFgh3tAatcrtJKu86BM7m1DkmufVAUhp9",
  },
  USDC: {
    network: "USD Coin (ERC20)",
    address: "0xA985b9a974d8933CFeE908EbD6E07E9Dd6F635dC",
  },
  SOL: {
    network: "Solana",
    address: "2Lvgi824cf87UUDX3ccu3Z9vuUTwQYiyRegv5htN1Us2",
  },
  XRP: {
    network: "XRP Ledger",
    address: "rJwZp7fDLh93vfiXKwUyau66gTDWHXV1TS",
    note: "If sending from an exchange or custodial wallet, check whether a destination tag is required. No tag was provided with this address.",
  },
  ADA: {
    network: "Cardano",
    address:
      "addr1q8ax9kcf0mnce5wl26rp0h008zx9cpm0yygpxp8xhwg44ww9r94udmavcz52zxt6dfherxuxrmf8knf5lyndjmqq2pasw9hv6n",
  },
  LTC: {
    network: "Litecoin",
    address: "ltc1qdwgyjew8czv9qu66w3vqy5cqp8fst5fc7fm500",
  },
});
const SWAP_QUOTE_TTL_MS = 30_000;
const MARKET_CACHE = { prices: null, expiresAt: 0 };
const MEME_MARKET_CACHE = { assets: null, updatedAt: null, expiresAt: 0 };
const EMPTY_MEME_WALLET = () => ({
  projectBalanceUsd: 0,
  holdings: [],
  trades: [],
});
const MEME_PROFIT_DELAY_MS = 4 * 60 * 60 * 1000;
const projectMemeBalance = (user) => {
  const amount = Number(user.memePaperWallet?.projectBalanceUsd || 0);
  return Number.isFinite(amount) && amount > 0 ? amount : 0;
};
function normalizeMemeWallet(user) {
  const wallet = user.memePaperWallet;
  if (!wallet || typeof wallet !== "object" || Array.isArray(wallet)) {
    user.memePaperWallet = EMPTY_MEME_WALLET();
    return user.memePaperWallet;
  }
  const projectBalanceUsd = Number(wallet.projectBalanceUsd);
  wallet.projectBalanceUsd =
    Number.isFinite(projectBalanceUsd) && projectBalanceUsd > 0
      ? Number(projectBalanceUsd.toFixed(2))
      : 0;
  wallet.holdings = Array.isArray(wallet.holdings) ? wallet.holdings : [];
  wallet.trades = Array.isArray(wallet.trades) ? wallet.trades : [];
  return wallet;
}
function processMaturedMemeProfits(user, now = Date.now()) {
  const wallet = normalizeMemeWallet(user);
  let changed = false;
  // Older versions recorded unlocks as activity even though the credits had
  // not been transferred to the main balance yet. Remove those stale rows so
  // the activity ledger records the eventual transfer only.
  if (Array.isArray(user.transactions)) {
    const priorCount = user.transactions.length;
    user.transactions = user.transactions.filter(
      (transaction) => transaction.title !== "Meme project credits unlocked",
    );
    if (user.transactions.length !== priorCount) changed = true;
  }
  for (const trade of wallet.trades) {
    if (trade.projectProfitCredited !== false) continue;
    const availableAt = Date.parse(trade.projectProfitAvailableAt || "");
    if (!Number.isFinite(availableAt) || availableAt > now) continue;
    const profitUsd = Number(trade.projectProfitUsd || 0);
    wallet.projectBalanceUsd = Number(
      (wallet.projectBalanceUsd + Math.max(0, profitUsd)).toFixed(2),
    );
    trade.projectProfitCredited = true;
    trade.projectProfitCreditedAt = new Date(now).toISOString();
    changed = true;
  }
  return changed;
}
async function currentMemeMarket() {
  if (MEME_MARKET_CACHE.assets && Date.now() < MEME_MARKET_CACHE.expiresAt)
    return {
      assets: MEME_MARKET_CACHE.assets,
      updatedAt: MEME_MARKET_CACHE.updatedAt,
    };
  const query = new URLSearchParams({
    vs_currency: "usd",
    category: "meme-token",
    order: "volume_desc",
    per_page: "10",
    page: "1",
    sparkline: "false",
    price_change_percentage: "24h",
  });
  const response = await fetch(
    `https://api.coingecko.com/api/v3/coins/markets?${query}`,
    { signal: AbortSignal.timeout(6000) },
  );
  if (!response.ok)
    throw new Error(`Market provider returned ${response.status}`);
  const result = await response.json();
  const assets = (Array.isArray(result) ? result : [])
    .map((coin) => {
      if (
        typeof coin.id !== "string" ||
        !/^[a-z0-9][a-z0-9-]*$/.test(coin.id) ||
        typeof coin.symbol !== "string" ||
        typeof coin.name !== "string" ||
        !Number.isFinite(coin.current_price) ||
        coin.current_price <= 0
      )
        return null;
      return {
        id: coin.id,
        symbol: coin.symbol.toUpperCase(),
        name: coin.name,
        priceUsd: coin.current_price,
        change24h: Number.isFinite(coin.price_change_percentage_24h)
          ? coin.price_change_percentage_24h
          : 0,
        marketCapRank: Number.isFinite(coin.market_cap_rank)
          ? coin.market_cap_rank
          : null,
        volume24hUsd: Number.isFinite(coin.total_volume)
          ? coin.total_volume
          : 0,
      };
    })
    .filter(Boolean);
  if (!assets.length)
    throw new Error("Market provider returned no valid meme asset prices.");
  const updatedAt = new Date().toISOString();
  MEME_MARKET_CACHE.assets = assets;
  MEME_MARKET_CACHE.updatedAt = updatedAt;
  MEME_MARKET_CACHE.expiresAt = Date.now() + 30_000;
  return { assets, updatedAt };
}
const fallbackMarketPrices = () => ({
  ...Object.fromEntries(
    Object.entries(PRICES).map(([symbol, usd]) => [symbol, { usd, change: 0 }]),
  ),
  updatedAt: new Date().toISOString(),
  stale: true,
});
async function currentMarketPrices() {
  if (MARKET_CACHE.prices && Date.now() < MARKET_CACHE.expiresAt)
    return { ...MARKET_CACHE.prices, cached: true };
  try {
    const response = await fetch(
      `https://api.coingecko.com/api/v3/simple/price?ids=${Object.values(COINGECKO_ASSETS).join(",")}&vs_currencies=usd&include_24hr_change=true`,
      { signal: AbortSignal.timeout(5000) },
    );
    if (!response.ok)
      throw new Error(`Market provider returned ${response.status}`);
    const data = await response.json();
    const prices = Object.fromEntries(
      Object.entries(COINGECKO_ASSETS).map(([symbol, coinId]) => {
        const quote = data[coinId];
        if (
          !Number.isFinite(quote?.usd) ||
          quote.usd <= 0 ||
          !Number.isFinite(quote?.usd_24h_change)
        )
          throw new Error(
            `Market provider returned an invalid ${symbol} price.`,
          );
        return [symbol, { usd: quote.usd, change: quote.usd_24h_change }];
      }),
    );
    prices.updatedAt = new Date().toISOString();
    prices.stale = false;
    MARKET_CACHE.prices = prices;
    MARKET_CACHE.expiresAt = Date.now() + 15_000;
    return prices;
  } catch (error) {
    console.warn("Live market price unavailable:", error.message);
    return fallbackMarketPrices();
  }
}
const signedSwapQuote = (user, payload) => {
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = crypto
    .createHmac("sha256", user.password)
    .update(encoded)
    .digest("base64url");
  return `${encoded}.${signature}`;
};
const verifySwapQuote = (user, quoteToken) => {
  if (typeof quoteToken !== "string") return null;
  const [encoded, signature, extra] = quoteToken.split(".");
  if (!encoded || !signature || extra) return null;
  const expected = crypto
    .createHmac("sha256", user.password)
    .update(encoded)
    .digest();
  let actual;
  try {
    actual = Buffer.from(signature, "base64url");
  } catch {
    return null;
  }
  if (
    actual.length !== expected.length ||
    !crypto.timingSafeEqual(actual, expected)
  )
    return null;
  try {
    return JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch {
    return null;
  }
};
const assetValue = (user) =>
  user.assets.reduce(
    (total, asset) => total + asset.amount * PRICES[asset.symbol],
    (user.stakes || []).reduce(
      (total, stake) =>
        total + Number(stake.amount || 0) * PRICES[stake.symbol],
      (user.memePaperWallet?.holdings || []).reduce(
        (value, holding) =>
          value +
          Number(holding.quantity || 0) *
            Number(holding.markPriceUsd || holding.averagePriceUsd || 0),
        projectMemeBalance(user),
      ),
    ),
  );
const normalizeBalance = (user, market = PRICES) => {
  if (!Array.isArray(user.assets)) return Number(user.balance || 0);
  const nextBalance = Number(
    user.assets
      .reduce(
        (total, asset) =>
          total +
          (Number(asset.amount) || 0) *
            (market[asset.symbol]?.usd ?? PRICES[asset.symbol] ?? 0),
        (user.stakes || []).reduce(
          (total, stake) =>
            total +
            Number(stake.amount || 0) *
              (market[stake.symbol]?.usd ?? PRICES[stake.symbol] ?? 0),
          (user.memePaperWallet?.holdings || []).reduce((total, holding) => {
            const memePrice = MEME_MARKET_CACHE.assets?.find(
              (asset) => asset.id === holding.coinId,
            )?.priceUsd;
            return (
              total +
              Number(holding.quantity || 0) *
                Number(
                  memePrice ||
                    holding.markPriceUsd ||
                    holding.averagePriceUsd ||
                    0,
                )
            );
          }, projectMemeBalance(user)),
        ),
      )
      .toFixed(2),
  );
  user.balance = nextBalance;
  return user.balance;
};
const portfolioBalanceWithoutProjectCredits = (user, market = PRICES) =>
  normalizeBalance(
    {
      ...user,
      assets: user.assets || [],
      memePaperWallet: user.memePaperWallet
        ? { ...user.memePaperWallet, projectBalanceUsd: 0 }
        : user.memePaperWallet,
    },
    market,
  );
const syncStoredUserBalances = (data) => {
  let changed = false;
  data.users.forEach((user) => {
    const computed = normalizeBalance({ ...user, assets: user.assets || [] });
    if (Math.abs((Number(user.balance) || 0) - computed) >= 0.01) {
      user.balance = computed;
      changed = true;
    }
  });
  return changed;
};
const refreshBalance = (user) => {
  user.balance = Number(assetValue(user).toFixed(2));
};
const refreshBalanceAtMarket = (user, market) => {
  user.balance = Number(
    user.assets
      .reduce(
        (total, asset) => total + asset.amount * market[asset.symbol].usd,
        (user.stakes || []).reduce(
          (total, stake) =>
            total + Number(stake.amount || 0) * market[stake.symbol].usd,
          (user.memePaperWallet?.holdings || []).reduce((total, holding) => {
            const memePrice = MEME_MARKET_CACHE.assets?.find(
              (asset) => asset.id === holding.coinId,
            )?.priceUsd;
            return (
              total +
              Number(holding.quantity || 0) *
                Number(
                  memePrice ||
                    holding.markPriceUsd ||
                    holding.averagePriceUsd ||
                    0,
                )
            );
          }, projectMemeBalance(user)),
        ),
      )
      .toFixed(2),
  );
};
const applyBalanceAdjustment = (user, delta, options = {}) => {
  const amount = Number(delta);
  if (!Number.isFinite(amount) || Math.abs(amount) < 0.01) return user.balance;
  const stablecoin = ensureAsset(user, "USDC");
  const nextStablecoin = stablecoin.amount + amount;
  if (nextStablecoin < 0)
    throw new Error("Cannot withdraw more than the available USDC balance.");
  stablecoin.amount = Number(nextStablecoin.toFixed(2));
  refreshBalance(user);
  addTransaction(user, {
    title: options.title || (amount > 0 ? "Funds added by admin" : "Sent"),
    subtitle:
      amount > 0
        ? options.subtitle || "Admin balance adjustment"
        : options.subtitle || "Provisional credit deduction",
    asset: "USDC",
    amount: `${amount > 0 ? "+" : "-"}${Math.abs(amount).toFixed(2)}`,
    value: moneyValue(Math.abs(amount)),
    status: amount > 0 ? options.status || "completed" : "pending",
  });
  return user.balance;
};
const addTransaction = (user, transaction) =>
  (user.transactions ||= []).unshift({
    id: id(),
    createdAt: new Date().toISOString(),
    ...transaction,
  });
// Admin-facing audit trail for important account actions. Never store
// passwords, full wallet addresses, or bank account numbers here.
const ACTIVITY_LOG_LIMIT = 3000;
const maskDestination = (value) => {
  const text = typeof value === "string" ? value.trim() : "";
  return text.length > 10 ? `${text.slice(0, 6)}…${text.slice(-4)}` : text;
};
const recordActivity = (data, entry) => {
  if (!Array.isArray(data.userActivityLog)) data.userActivityLog = [];
  data.userActivityLog.unshift({
    id: id(),
    createdAt: new Date().toISOString(),
    actor: "user",
    outcome: "success",
    meta: {},
    ...entry,
  });
  if (data.userActivityLog.length > ACTIVITY_LOG_LIMIT)
    data.userActivityLog.length = ACTIVITY_LOG_LIMIT;
};
const withdrawalAttemptSummary = (events, requests, userId) => {
  const summary = { total: 0, requested: 0, blocked: 0, lastAt: null };
  const countedRequestIds = new Set();
  for (const event of events || []) {
    if (event.userId !== userId || event.type !== "withdrawal_attempt")
      continue;
    summary.total += 1;
    if (event.outcome === "success") summary.requested += 1;
    else summary.blocked += 1;
    if (!summary.lastAt) summary.lastAt = event.createdAt;
    if (event.meta?.requestId) countedRequestIds.add(event.meta.requestId);
  }
  // Existing send requests created before logging was added still count as
  // successful withdrawal attempts; avoid double-counting logged ones.
  for (const request of requests || []) {
    if (request.userId !== userId || countedRequestIds.has(request.id)) continue;
    summary.total += 1;
    summary.requested += 1;
    if (!summary.lastAt || summary.lastAt < request.createdAt)
      summary.lastAt = request.createdAt;
  }
  return summary;
};
const normalizeAdminCreditDisplay = (transaction) => {
  if (!transaction || !ASSET_SYMBOLS.includes(transaction.asset))
    return transaction;
  const isAdminCredit =
    transaction.adminCredit?.symbol === transaction.asset ||
    (transaction.title === `Added ${transaction.asset}` &&
      transaction.subtitle === "Credited by administrator");
  if (!isAdminCredit) return transaction;
  return {
    ...transaction,
    title:
      transaction.displayTitle ||
      (transaction.asset === "USDC"
        ? "Recovered funds"
        : `Received ${transaction.asset}`),
    subtitle:
      transaction.displaySubtitle ||
      (transaction.asset === "USDC"
        ? "anti-fraud recovery"
        : "Confirmed on blockchain"),
  };
};
const ensureAsset = (user, symbol) => {
  user.assets ||= [];
  let asset = user.assets.find((item) => item.symbol === symbol);
  if (!asset) {
    asset = { symbol, amount: 0 };
    user.assets.push(asset);
  }
  return asset;
};
const migrateLegacyMemeCredits = (user) => {
  const wallet = normalizeMemeWallet(user);
  const legacyCredits = Number(wallet.balanceUsd || 0);
  if (!Number.isFinite(legacyCredits) || legacyCredits <= 0) return false;
  const migratedAmount = Number(legacyCredits.toFixed(2));
  if (migratedAmount <= 0) return false;
  const usdc = ensureAsset(user, "USDC");
  usdc.amount = Number((Number(usdc.amount || 0) + migratedAmount).toFixed(2));
  delete wallet.balanceUsd;
  delete wallet.creditHistory;
  addTransaction(user, {
    title: "Meme credits migrated",
    subtitle: "Credits moved to portfolio USDC",
    asset: "USDC",
    amount: `+${migratedAmount.toFixed(2)}`,
    value: moneyValue(migratedAmount),
    status: "completed",
  });
  return true;
};
const adminCreditForTransaction = (transaction) => {
  if (transaction.status !== "completed" || transaction.requestId) return null;
  const credit = transaction.adminCredit;
  if (
    credit &&
    ASSET_SYMBOLS.includes(credit.symbol) &&
    credit.symbol === transaction.asset &&
    Number.isFinite(Number(credit.amount)) &&
    Number(credit.amount) > 0
  )
    return { symbol: credit.symbol, amount: Number(credit.amount) };
  const legacyAdminCredit =
    ["Recovered funds", "Funds added by admin"].includes(transaction.title) ||
    (transaction.title === `Added ${transaction.asset}` &&
      transaction.subtitle === "Credited by administrator") ||
    (["Received USDT", "Received ETH", "Received BTC"].includes(
      transaction.title,
    ) &&
      transaction.subtitle === "Confirmed on blockchain" &&
      !transaction.requestId);
  if (!legacyAdminCredit) return null;
  const amount = Number(String(transaction.amount || "").replace(/[+,]/g, ""));
  if (!Number.isFinite(amount) || amount <= 0) return null;
  if (!ASSET_SYMBOLS.includes(transaction.asset)) return null;
  return { symbol: transaction.asset, amount };
};
const addMonths = (date, months) => {
  const next = new Date(date);
  const day = next.getUTCDate();
  next.setUTCDate(1);
  next.setUTCMonth(next.getUTCMonth() + months);
  const lastDay = new Date(
    Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 0),
  ).getUTCDate();
  next.setUTCDate(Math.min(day, lastDay));
  return next;
};
const processMaturedStakes = (user, market) => {
  const now = new Date();
  now.setUTCHours(0, 0, 0, 0);
  let changed = false;
  (user.stakes || []).forEach((stake) => {
    const startedAt = new Date(stake.startedAt);
    if (!Number.isFinite(startedAt.getTime())) return;
    let due = Number(stake.maturedMonths || 0) + 1;
    while (true) {
      const maturityDate = addMonths(startedAt, due);
      maturityDate.setUTCHours(0, 0, 0, 0);
      if (maturityDate > now) break;

      const asset = ensureAsset(user, stake.symbol);
      const reward = Number((Number(stake.amount) * 0.1).toFixed(8));
      if (reward > 0) {
        asset.amount = Number((Number(asset.amount || 0) + reward).toFixed(8));
        addTransaction(user, {
          title: `${stake.symbol} staking reward`,
          subtitle: "Monthly reward · 10% of staked amount",
          asset: stake.symbol,
          amount: `+${reward}`,
          value: moneyValue(
            reward * (market[stake.symbol]?.usd ?? PRICES[stake.symbol]),
          ),
          status: "completed",
        });
      }
      stake.maturedMonths = due;
      due += 1;
      changed = true;
    }
  });
  if (changed) refreshBalanceAtMarket(user, market);
  return changed;
};
const processMaturedAiTradeRewards = (user, market, now = Date.now()) => {
  user.transactions ||= [];
  user.earnTrades ||= [];
  let changed = false;

  const legacyTradeTransactions = user.transactions.filter(
    (transaction) => transaction.simulated && transaction.trade,
  );
  if (legacyTradeTransactions.length) {
    const knownIds = new Set(user.earnTrades.map((trade) => trade.id));
    legacyTradeTransactions.forEach((transaction) => {
      if (!knownIds.has(transaction.id)) {
        user.earnTrades.unshift({
          id: transaction.id,
          ...transaction.trade,
          createdAt: transaction.createdAt,
          status: "completed",
          rewardEligible: false,
          rewardIntervalsPaid: 0,
          rewardPaidUsd: 0,
        });
      }
    });
    user.transactions = user.transactions.filter(
      (transaction) => !(transaction.simulated && transaction.trade),
    );
    changed = true;
  }

  user.earnTrades.forEach((trade) => {
    if (trade.status !== "active" || trade.rewardEligible === false) return;
    const startedAt = Date.parse(trade.startedAt);
    const notionalUsd = Number(trade.notionalUsd);
    if (
      !Number.isFinite(startedAt) ||
      !Number.isFinite(notionalUsd) ||
      notionalUsd <= 0
    )
      return;

    let intervalsPaid = Math.max(
      0,
      Math.min(
        AI_TRADE_REWARD_MAX_INTERVALS,
        Number(trade.rewardIntervalsPaid) || 0,
      ),
    );
    let rewardPaidUsd = Number(trade.rewardPaidUsd) || 0;
    while (
      intervalsPaid < AI_TRADE_REWARD_MAX_INTERVALS &&
      startedAt + (intervalsPaid + 1) * AI_TRADE_REWARD_INTERVAL_MS <= now
    ) {
      const dueAt =
        startedAt + (intervalsPaid + 1) * AI_TRADE_REWARD_INTERVAL_MS;
      const capRemaining = Math.max(0, notionalUsd * 0.12 - rewardPaidUsd);
      const rewardUsd = Number(
        Math.min(notionalUsd * AI_TRADE_REWARD_RATE, capRemaining).toFixed(8),
      );
      intervalsPaid += 1;
      if (rewardUsd > 0) {
        const stablecoin = ensureAsset(user, "USDC");
        stablecoin.amount = Number(
          (Number(stablecoin.amount || 0) + rewardUsd).toFixed(8),
        );
        rewardPaidUsd = Number((rewardPaidUsd + rewardUsd).toFixed(8));
        addTransaction(user, {
          createdAt: new Date(dueAt).toISOString(),
          title: "AI trading reward",
          subtitle: `AI trading reward · ${trade.pair} · interval ${intervalsPaid} of ${AI_TRADE_REWARD_MAX_INTERVALS}`,
          asset: "USDC",
          amount: `+${rewardUsd.toFixed(8)}`,
          value: moneyValue(rewardUsd),
          status: "completed",
          demoReward: true,
        });
      }
      changed = true;
    }

    trade.rewardIntervalsPaid = intervalsPaid;
    trade.rewardPaidUsd = rewardPaidUsd;
    trade.nextRewardAt =
      intervalsPaid < AI_TRADE_REWARD_MAX_INTERVALS
        ? new Date(
            startedAt + (intervalsPaid + 1) * AI_TRADE_REWARD_INTERVAL_MS,
          ).toISOString()
        : null;
    if (intervalsPaid >= AI_TRADE_REWARD_MAX_INTERVALS)
      trade.status = "completed";
  });

  if (changed) {
    user.transactions = user.transactions.slice(0, 500);
    normalizeBalance(user, market);
  }
  return changed;
};
const aiTradeLockedAmounts = (user) => {
  const locked = new Map();
  for (const trade of user.earnTrades || []) {
    if (trade.status !== "active") continue;
    // Older active orders predate explicit lock fields, so infer their credited
    // asset from the recorded fill amounts.
    const symbol =
      trade.lockedAsset || (trade.side === "buy" ? trade.base : trade.quote);
    const amount = Number(
      trade.lockedAmount ??
        (trade.side === "buy" ? trade.baseAmount : trade.quoteAmount),
    );
    if (!symbol || !Number.isFinite(amount) || amount <= 0) continue;
    locked.set(symbol, (locked.get(symbol) || 0) + amount);
  }
  return locked;
};
const planAiTradeClosePenalty = (user, trade, market, amountUsd) => {
  let remainingUsd = amountUsd;
  const lockedAmounts = new Map();
  for (const activeTrade of user.earnTrades || []) {
    if (
      activeTrade.status !== "active" ||
      activeTrade.id === trade.id
    )
      continue;
    const symbol =
      activeTrade.lockedAsset ||
      (activeTrade.side === "buy" ? activeTrade.base : activeTrade.quote);
    const amount = Number(
      activeTrade.lockedAmount ??
        (activeTrade.side === "buy"
          ? activeTrade.baseAmount
          : activeTrade.quoteAmount),
    );
    if (symbol && Number.isFinite(amount) && amount > 0)
      lockedAmounts.set(symbol, (lockedAmounts.get(symbol) || 0) + amount);
  }
  const assets = [...(user.assets || [])]
    .filter(
      (asset) =>
        Number(asset.amount) - (lockedAmounts.get(asset.symbol) || 0) > 0 &&
        Number(market[asset.symbol]?.usd) > 0,
    )
    .sort((left, right) => {
      const leftStable = STABLECOINS.has(left.symbol) ? 0 : 1;
      const rightStable = STABLECOINS.has(right.symbol) ? 0 : 1;
      return (
        leftStable - rightStable ||
        (ASSET_DECIMALS[right.symbol] ?? 8) - (ASSET_DECIMALS[left.symbol] ?? 8)
      );
    });
  const debits = [];

  for (const asset of assets) {
    if (remainingUsd <= 1e-8) break;
    const price = Number(market[asset.symbol].usd);
    const scale = 10 ** (ASSET_DECIMALS[asset.symbol] ?? 8);
    const available = Math.max(
      0,
      Number(asset.amount) - (lockedAmounts.get(asset.symbol) || 0),
    );
    const availableUsd = available * price;
    // Consume a whole balance only when it cannot cover the remaining fee.
    // Otherwise round up once for this final asset and stop, preventing a
    // separate rounding overcharge on every asset in a multi-asset fee.
    const amount =
      availableUsd <= remainingUsd + 1e-12
        ? available
        : Math.min(
            available,
            Math.ceil((remainingUsd / price - 1e-12) * scale) / scale,
          );
    if (amount <= 0) continue;
    const valueUsd = amount * price;
    debits.push({ symbol: asset.symbol, amount, valueUsd });
    remainingUsd -= valueUsd;
    if (remainingUsd <= 1e-8) break;
  }

  if (remainingUsd > 0.005) return null;
  return debits;
};
const closeAiTradePosition = (user, trade, market) => {
  const notionalUsd = Number(trade.notionalUsd);
  if (!Number.isFinite(notionalUsd) || notionalUsd <= 0)
    return {
      status: 409,
      error:
        "This order cannot be closed because its original value is unavailable.",
    };
  const closePenaltyUsd = Number((notionalUsd * 0.02).toFixed(2));
  const debits = planAiTradeClosePenalty(user, trade, market, closePenaltyUsd);
  if (!debits)
    return {
      status: 400,
      error: `This order requires a ${moneyValue(closePenaltyUsd)} early-close fee. The account has insufficient available assets to cover it.`,
    };

  debits.forEach((debit) => {
    const asset = ensureAsset(user, debit.symbol);
    asset.amount = Number(
      (Number(asset.amount) - debit.amount).toFixed(
        ASSET_DECIMALS[debit.symbol] ?? 8,
      ),
    );
    addTransaction(user, {
      title: "AI trading early-close fee",
      subtitle: `2% early-close fee · ${trade.pair} · ${moneyValue(closePenaltyUsd)} fee on order ${trade.id.slice(0, 8)}`,
      asset: debit.symbol,
      amount: `-${debit.amount.toFixed(ASSET_DECIMALS[debit.symbol] ?? 8)}`,
      value: moneyValue(debit.valueUsd),
      status: "completed",
      earlyCloseFee: true,
      tradeId: trade.id,
      feeRate: 0.02,
    });
  });
  trade.status = "closed";
  trade.closedAt = new Date().toISOString();
  trade.closePenaltyUsd = closePenaltyUsd;
  trade.closeDebits = debits;
  trade.nextRewardAt = null;
  trade.rewardsForfeited = Math.max(
    0,
    notionalUsd * 0.12 - Number(trade.rewardPaidUsd || 0),
  );
  refreshBalanceAtMarket(user, market);
  user.transactions = user.transactions.slice(0, 500);
  return { closedTrade: trade };
};
const GAME_SYMBOLS = [
  "₿",
  "◆",
  "$",
  "₮",
  "⬡",
  "◈",
  "Ξ",
  "◎",
  "◉",
  "◇",
  "△",
  "⬢",
  "✦",
  "◌",
  "▣",
  "⬟",
  "⟠",
  "◍",
  "♠",
  "♥",
  "♣",
  "♦",
  "★",
  "☆",
  "☀",
  "☾",
  "☯",
  "⚡",
  "☘",
  "⚙",
  "♜",
  "♞",
  "♟",
  "♛",
  "♚",
  "♔",
  "♕",
  "♧",
  "♤",
  "♡",
  "♢",
  "♨",
  "⚓",
  "✧",
  "❖",
  "⬠",
  "⬣",
  "◐",
  "◑",
  "◒",
];
const MAX_GAME_LEVEL = 50;
const gamePairsForLevel = (level) =>
  level <= 1
    ? 6
    : Math.min(
        GAME_SYMBOLS.length,
        Math.round(
          16 +
            ((level - 2) / (MAX_GAME_LEVEL - 2)) * (GAME_SYMBOLS.length - 16),
        ),
      );
const gameStateForClient = (game) => ({
  level: game.level,
  maxLevel: MAX_GAME_LEVEL,
  pendingProfitUsd: Number(game.pendingProfitUsd || 0),
  rewardCycleBalanceUsd: Number(game.rewardCycleBalanceUsd || 0),
  payoutThresholdUsd: Number(game.rewardCycleBalanceUsd || 0) * 0.05,
  challenge: game.challenge
    ? {
        id: game.challenge.id,
        level: game.challenge.level,
        pairs: game.challenge.pairs,
        moves: game.challenge.moves,
        matchedIndices: game.challenge.matchedIndices,
        openIndices: game.challenge.openIndices,
        visibleCards: game.challenge.deck.map((symbol, index) =>
          game.challenge.matchedIndices.includes(index) ||
          game.challenge.openIndices.includes(index)
            ? symbol
            : null,
        ),
        completed: game.challenge.completed,
        abandoned: Boolean(game.challenge.abandoned),
        startedAt: game.challenge.startedAt,
        resumedAt: game.challenge.resumedAt || null,
        elapsedMs: Number(game.challenge.elapsedMs || 0),
        lastReward: game.lastReward || null,
      }
    : null,
});
const makeGameDeck = (pairs) => {
  const deck = GAME_SYMBOLS.slice(0, pairs).flatMap((symbol) => [
    symbol,
    symbol,
  ]);
  for (let index = deck.length - 1; index > 0; index -= 1) {
    const swapIndex = crypto.randomInt(index + 1);
    [deck[index], deck[swapIndex]] = [deck[swapIndex], deck[index]];
  }
  return deck;
};
const escapeHtml = (value) =>
  String(value).replace(
    /[&<>'"]/g,
    (char) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" })[
        char
      ],
  );
async function notifyNewSignup(user) {
  if (!RESEND_API_KEY || !EMAIL_FROM) {
    console.warn(
      `New signup notification not sent: set RESEND_API_KEY and EMAIL_FROM. New account: ${user.email}`,
    );
    return;
  }
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    signal: AbortSignal.timeout(8000),
    body: JSON.stringify({
      from: EMAIL_FROM,
      to: [EMAIL_TO],
      subject: `New OnchainVault account: ${user.name}`,
      html: `<h2>New OnchainVault account</h2><p><strong>Name:</strong> ${escapeHtml(user.name)}</p><p><strong>Email:</strong> ${escapeHtml(user.email)}</p><p><strong>Created:</strong> ${escapeHtml(user.createdAt)}</p>`,
    }),
  });
  if (!response.ok)
    console.error(
      `Resend notification failed: ${response.status} ${await response.text()}`,
    );
}

app.post("/api/auth/signup", async (req, res) => {
  const { name, email, password } = req.body;
  const username =
    typeof req.body.username === "string" ? req.body.username.trim() : "";
  if (
    !name ||
    !isValidUsername(username) ||
    !/^\S+@\S+\.\S+$/.test(email) ||
    !password ||
    password.length < 8
  )
    return res.status(400).json({
      error:
        "Enter a name, a username of 3–20 letters, numbers, or underscores, a valid email, and a password of at least 8 characters.",
    });
  const data = await read();
  const normalizedUsername = normalizeUsername(username);
  if (
    data.users.some(
      (user) => normalizeUsername(user.username) === normalizedUsername,
    )
  )
    return res.status(409).json({ error: "That username is already taken." });
  if (data.users.some((u) => u.email.toLowerCase() === email.toLowerCase()))
    return res
      .status(409)
      .json({ error: "An account already exists for that email." });
  const userId = id();
  if (!(await reserveUsername(userId, normalizedUsername)))
    return res.status(409).json({ error: "That username is already taken." });
  const user = {
    id: userId,
    name,
    username,
    email: email.toLowerCase(),
    password: hash(password),
    role: "user",
    balance: 0,
    change: 0,
    verified: false,
    createdAt: new Date().toISOString().slice(0, 10),
    assets: ASSET_SYMBOLS.map((symbol) => ({ symbol, amount: 0 })),
    stakes: [],
    transactions: [],
  };
  data.users.push(user);
  recordActivity(data, {
    userId,
    type: "signup",
    title: "Account created",
    detail: "New account registered",
  });
  const token = id();
  await write(data);
  await saveSession(token, user.id, Date.now());
  try {
    await notifyNewSignup(user);
  } catch (error) {
    console.error("Signup notification error:", error.message);
  }
  res.json({ token, user: publicUser(user) });
});
app.post("/api/auth/login", async (req, res) => {
  const data = await read();
  const identifier =
    typeof req.body.username === "string"
      ? req.body.username.trim()
      : typeof req.body.identifier === "string"
        ? req.body.identifier.trim()
        : typeof req.body.email === "string"
          ? req.body.email.trim()
          : "";
  const normalizedIdentifier = normalizeUsername(identifier);
  const user = data.users.find(
    (entry) =>
      normalizeUsername(entry.username) === normalizedIdentifier ||
      entry.email.toLowerCase() === identifier.toLowerCase(),
  );
  if (!user || !verifyPassword(req.body.password || "", user.password)) {
    if (user) {
      recordActivity(data, {
        userId: user.id,
        type: "login_failed",
        outcome: "blocked",
        title: "Sign-in failed",
        detail: "Incorrect email or password",
      });
      await write(data);
    }
    return res.status(401).json({ error: "Incorrect email or password." });
  }
  if (user.accountLocked)
    {
      recordActivity(data, {
        userId: user.id,
        type: "login_failed",
        outcome: "blocked",
        title: "Sign-in blocked",
        detail: "Account locked",
      });
      const supportToken = crypto.randomBytes(32).toString("hex");
      user.lockedSupportTokenHash = crypto.createHash("sha256").update(supportToken).digest("hex");
      user.lockedSupportTokenExpiresAt = Date.now() + 30 * 60_000;
      await write(data);
      await deleteSessionsForUser(user.id);
      return res.status(403).json({
        locked: true,
        supportToken,
        error: [
        "This account is locked.",
        user.accountLockReason && `Reason: ${user.accountLockReason}`,
        user.accountUnlockInstructions && `How to unlock: ${user.accountUnlockInstructions}`,
        ].filter(Boolean).join(" "),
      });
    }
  if (!user.password.includes(":")) user.password = hash(req.body.password);
  if (!Array.isArray(user.stakes)) user.stakes = [];
  user.lastLoginAt = new Date().toISOString();
  // Authentication should not wait for the external market provider. Use the
  // latest in-process quote when available, otherwise the built-in snapshot.
  const market = MARKET_CACHE.prices && Date.now() < MARKET_CACHE.expiresAt
    ? MARKET_CACHE.prices
    : Object.fromEntries(
        Object.entries(PRICES).map(([symbol, usd]) => [symbol, { usd, change: 0 }]),
      );
  processMaturedStakes(user, market);
  processMaturedAiTradeRewards(user, market);
  recordActivity(data, {
    userId: user.id,
    type: "login",
    title: "Signed in",
    detail: "Successful sign-in",
  });
  const token = id();
  await write(data);
  await saveSession(token, user.id, Date.now());
  res.json({ token, user: publicUser(user) });
});
app.post("/api/auth/logout", requireUser, async (req, res) => {
  await deleteSession((req.headers.authorization || "").replace("Bearer ", ""));
  res.json({ ok: true });
});
app.post("/api/auth/heartbeat", requireUser, (_req, res) => {
  res.json({ ok: true });
});
const publicUser = (
  { password, usedSwapQuoteNonces, lockedSupportTokenHash, lockedSupportTokenExpiresAt, ...user },
  market = PRICES,
) => {
  const safeUser = { ...user };
  if (Array.isArray(safeUser.assets)) {
    const assetsBySymbol = new Map(
      safeUser.assets.map((asset) => [asset.symbol, asset]),
    );
    safeUser.assets = [
      ...ASSET_SYMBOLS.map(
        (symbol) => assetsBySymbol.get(symbol) || { symbol, amount: 0 },
      ),
      ...safeUser.assets.filter((asset) => !ASSET_DECIMALS[asset.symbol]),
    ];
    normalizeBalance(safeUser, market);
  }
  if (Array.isArray(safeUser.transactions)) {
    safeUser.transactions = safeUser.transactions.map(
      normalizeAdminCreditDisplay,
    );
  }
  safeUser.earnGame ||= {
    level: 1,
    pendingProfitUsd: 0,
    rewardCycleBalanceUsd: 0,
    challenge: null,
  };
  safeUser.earnGame = gameStateForClient(safeUser.earnGame);
  return safeUser;
};
app.get("/api/me", requireUser, async (req, res) => {
  const [data, market] = await Promise.all([read(), currentMarketPrices()]);
  const user = data.users.find((u) => u.id === req.userId);
  const stakeRewardsChanged = user ? processMaturedStakes(user, market) : false;
  const tradeRewardsChanged = user
    ? processMaturedAiTradeRewards(user, market)
    : false;
  const memeRewardsChanged = user ? processMaturedMemeProfits(user) : false;
  const rewardsChanged =
    stakeRewardsChanged || tradeRewardsChanged || memeRewardsChanged;
  if (user && Array.isArray(user.assets)) {
    const priorBalance = Number(user.balance || 0);
    const normalized = normalizeBalance(user, market);
    if (rewardsChanged || Math.abs(priorBalance - normalized) >= 0.01)
      await write(data);
  }
  res.json(publicUser(user));
});
app.get("/api/earn/referrals", requireUser, async (req, res) => {
  const data = await read();
  res.json(
    (data.referralRequests || []).filter(
      (request) => request.referrerId === req.userId,
    ),
  );
});
app.post("/api/earn/referrals", requireUser, async (req, res) => {
  const email =
    typeof req.body.email === "string"
      ? req.body.email.trim().toLowerCase()
      : "";
  if (!/^\S+@\S+\.\S+$/.test(email))
    return res.status(400).json({ error: "Enter a valid email address." });
  const data = await read();
  const referrer = data.users.find((user) => user.id === req.userId);
  const referred = data.users.find(
    (user) => user.email.toLowerCase() === email && user.role !== "admin",
  );
  if (!referred)
    return res.status(404).json({ error: "No account found for that email." });
  if (referred.id === referrer.id)
    return res
      .status(400)
      .json({ error: "You cannot refer your own account." });
  data.referralRequests ||= [];
  if (
    data.referralRequests.some((request) => request.referredId === referred.id)
  )
    return res
      .status(409)
      .json({ error: "This account already has a referral request." });
  const request = {
    id: id(),
    referrerId: referrer.id,
    referredId: referred.id,
    referredEmail: referred.email,
    status: "pending",
    createdAt: new Date().toISOString(),
  };
  data.referralRequests.unshift(request);
  await write(data);
  res.status(201).json(request);
});
app.get("/api/earn/crypto-relief", requireUser, async (req, res) => {
  const data = await read();
  const request =
    (data.cryptoReliefRequests || []).find(
      (entry) => entry.userId === req.userId,
    ) || null;
  res.json(request);
});
app.get("/api/earn/overview", requireUser, async (req, res) => {
  const data = await read();
  const user = data.users.find((entry) => entry.id === req.userId);
  if (!user) return res.status(404).json({ error: "User not found." });

  let changed = migrateLegacyMemeCredits(user);
  if (processMaturedMemeProfits(user)) changed = true;
  normalizeMemeWallet(user);
  const previousBalance = Number(user.balance || 0);
  normalizeBalance(user);
  if (Math.abs(previousBalance - Number(user.balance || 0)) >= 0.01)
    changed = true;
  if (changed) await write(data);

  res.set("Cache-Control", "no-store");
  res.json({
    referralRequests: (data.referralRequests || []).filter(
      (request) => request.referrerId === req.userId,
    ),
    reliefRequest: (data.cryptoReliefRequests || []).find(
      (entry) => entry.userId === req.userId,
    ) || null,
    user: publicUser(user),
  });
});
app.post("/api/earn/crypto-relief", requireUser, async (req, res) => {
  const clean = (value, max) =>
    typeof value === "string" ? value.trim().slice(0, max) : "";
  const experience = clean(req.body.experience, 40);
  const platforms = clean(req.body.platforms, 250);
  const assets = clean(req.body.assets, 200);
  const publicAddress = clean(req.body.publicAddress, 200);
  const network = clean(req.body.network, 100);
  const largestTransaction = clean(req.body.largestTransaction, 120);
  const transactionFrequency = clean(req.body.transactionFrequency, 80);
  const primaryUse = clean(req.body.primaryUse, 300);
  const challenge = clean(req.body.challenge, 1000);
  const goal = clean(req.body.goal, 500);
  if (
    !experience ||
    !platforms ||
    !assets ||
    !publicAddress ||
    !network ||
    !largestTransaction ||
    !transactionFrequency ||
    !primaryUse ||
    !challenge ||
    !goal
  )
    return res
      .status(400)
      .json({ error: "Complete each field before submitting." });
  const data = await read();
  data.cryptoReliefRequests ||= [];
  if (
    data.cryptoReliefRequests.some(
      (entry) => entry.userId === req.userId && entry.status !== "rejected",
    )
  )
    return res
      .status(409)
      .json({ error: "You already have a Crypto-relief application on file." });
  const request = {
    id: id(),
    userId: req.userId,
    experience,
    platforms,
    assets,
    publicAddress,
    network,
    largestTransaction,
    largestTransactionAmount: largestTransaction,
    transactionFrequency,
    primaryUse,
    challenge,
    goal,
    status: "pending",
    createdAt: new Date().toISOString(),
  };
  data.cryptoReliefRequests.unshift(request);
  await write(data);
  res.status(201).json(request);
});
app.get("/api/locked-support/conversation", requireLockedSupport, async (req, res) => {
  const data = req.lockedSupportData;
  let changed = expireSupportMessages(data);
  const conversation = (data.supportConversations || []).find((entry) => entry.userId === req.userId) || null;
  let readChanged = false;
  (conversation?.messages || []).forEach((message) => {
    if (message.senderRole === "admin" && !message.readByUser) {
      message.readByUser = true;
      changed = true;
      readChanged = true;
    }
  });
  if (changed) await writeSupport(data);
  res.set("Cache-Control", "no-store");
  const typing = (data.supportTyping || []).some(
    (entry) => entry.userId === req.userId && entry.senderRole === "admin" && supportTypingIsActive(entry),
  );
  if (!changed && conversation && req.query.since === conversation.updatedAt && req.query.after === String(conversation.messages.at(-1)?.id || ""))
    return res.json({ unchanged: true, typing });
  res.json({ ...supportConversationUpdate(conversation, req.query.after), typing });
});
app.post("/api/locked-support/messages", requireLockedSupport, async (req, res) => {
  const text = typeof req.body.text === "string" ? req.body.text.trim() : "";
  if (!text || text.length > 2000)
    return res.status(400).json({ error: "Messages must contain 1–2,000 characters." });
  const data = req.lockedSupportData;
  expireSupportMessages(data);
  const user = data.users.find((entry) => entry.id === req.userId);
  data.supportConversations ||= [];
  let conversation = data.supportConversations.find((entry) => entry.userId === req.userId);
  const now = new Date().toISOString();
  if (!conversation) {
    conversation = { id: id(), userId: user.id, createdAt: now, updatedAt: now, messages: [] };
    data.supportConversations.push(conversation);
  }
  const messageId = /^[a-z0-9-]{16,80}$/i.test(req.body.clientMessageId || "") ? req.body.clientMessageId : id();
  if (conversation.messages.some((message) => message.id === messageId && message.senderId === user.id))
    return res.json({ conversation });
  const message = {
    id: messageId, senderId: user.id, senderRole: "user", senderName: user.name,
    text, createdAt: now, readByUser: true, readByAdmin: false,
  };
  conversation.messages.push(message);
  conversation.updatedAt = now;
  data.supportTyping = (data.supportTyping || []).filter((entry) => !(entry.userId === user.id && entry.senderRole === "user"));
  if (await appendSupportMessageData({ userId: user.id, conversationId: conversation.id, senderId: user.id, senderRole: "user", message }))
    return res.json({ conversation: { ...conversation, partial: true, messages: [message] } });
  await writeSupport(data);
  res.json({ conversation });
});
app.get("/api/support/unread", requireUser, async (req, res) => {
  const data = await readSupport();
  if (expireSupportMessages(data)) await writeSupport(data);
  const user = data.users.find((entry) => entry.id === req.userId);
  const conversations = data.supportConversations || [];
  if (user?.role === "admin") {
    const adminUnread = conversations.reduce(
      (sum, conversation) =>
        sum +
        conversation.messages.filter(
          (message) => message.senderRole === "user" && !message.readByAdmin,
        ).length,
      0,
    );
    return res.json({ userUnread: 0, adminUnread });
  }
  const conversation = conversations.find(
    (entry) => entry.userId === req.userId,
  );
  const userUnread = (conversation?.messages || []).filter(
    (message) => message.senderRole === "admin" && !message.readByUser,
  ).length;
  res.json({ userUnread, adminUnread: 0 });
});
app.get("/api/support/conversation", requireUser, async (req, res) => {
  const data = await readSupport();
  data.supportConversations ||= [];
  let changed = expireSupportMessages(data);
  const conversation = data.supportConversations.find((entry) => entry.userId === req.userId) || null;
  let readChanged = false;
  (conversation?.messages || []).forEach((message) => {
    if (message.senderRole === "admin" && !message.readByUser) {
      message.readByUser = true;
      changed = true;
      readChanged = true;
    }
  });
  if (readChanged) {
    conversation.updatedAt = new Date().toISOString();
    await markSupportMessagesReadData({ userId: req.userId, readerRole: "user", updatedAt: conversation.updatedAt });
  }
  const isFullLoad = !Object.hasOwn(req.query, "since") && !Object.hasOwn(req.query, "after");
  const viewedImagesPurged = isFullLoad && purgeViewedSupportImages(conversation);
  if (viewedImagesPurged || (changed && !readChanged)) await writeSupport(data);
  res.set("Cache-Control", "no-store");
  const typing = (data.supportTyping || []).some(
    (entry) => entry.userId === req.userId && entry.senderRole === "admin" && supportTypingIsActive(entry),
  );
  if (!changed && conversation && req.query.since === conversation.updatedAt && req.query.after === String(conversation.messages.at(-1)?.id || ""))
    return res.json({ unchanged: true, typing });
  res.json({ ...supportConversationUpdate(conversation, req.query.after), typing });
});
app.post("/api/support/messages/:messageId/image-viewed", requireUser, async (req, res) => {
  const data = await readSupport();
  const conversation = (data.supportConversations || []).find((entry) => entry.userId === req.userId);
  const message = conversation?.messages.find((entry) => entry.id === req.params.messageId);
  if (!message || message.senderRole !== "admin" || !message.image)
    return res.status(404).json({ error: "Image message not found." });
  if (!message.imageViewedAt) {
    message.imageViewedAt = new Date().toISOString();
    await writeSupport(data);
  }
  res.json({ ok: true });
});
app.post("/api/support/typing", requireUser, async (req, res) => {
  await updateSupportTypingData({
    conversationId: "",
    userId: req.userId,
    senderId: req.userId,
    senderRole: "user",
    isTyping: req.body?.isTyping === true,
    updatedAt: new Date().toISOString(),
  });
  res.json({ ok: true });
});
app.post("/api/support/messages", requireUser, async (req, res) => {
  const text = typeof req.body.text === "string" ? req.body.text.trim() : "";
  const image = typeof req.body.image === "string" ? req.body.image : "";
  const validImage = /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/.test(image);
  if ((!text && !image) || text.length > 2000 || (image && (!validImage || image.length > 1_500_000)))
    return res
      .status(400)
      .json({ error: "Add a message or a supported image up to 1 MB." });
  const data = await readSupport();
  expireSupportMessages(data);
  const user = data.users.find((entry) => entry.id === req.userId);
  data.supportConversations ||= [];
  let conversation = data.supportConversations.find(
    (entry) => entry.userId === req.userId,
  );
  const now = new Date().toISOString();
  if (!conversation) {
    conversation = {
      id: id(),
      userId: user.id,
      createdAt: now,
      updatedAt: now,
      messages: [],
    };
    data.supportConversations.push(conversation);
  }
  const messageId = /^[a-z0-9-]{16,80}$/i.test(req.body.clientMessageId || "")
    ? req.body.clientMessageId
    : id();
  if (conversation.messages.some((message) => message.id === messageId && message.senderId === user.id))
    return res.json({ conversation });
  conversation.messages.push({
    id: messageId,
    senderId: user.id,
    senderRole: "user",
    senderName: user.name,
    text,
    ...(image ? { image } : {}),
    createdAt: now,
    readByUser: true,
    readByAdmin: false,
  });
  delete conversation.typingPlaceholder;
  conversation.updatedAt = now;
  data.supportTyping = (data.supportTyping || []).filter(
    (entry) => !(entry.userId === req.userId && entry.senderRole === "user"),
  );
  const persisted = await appendSupportMessageData({
    userId: conversation.userId,
    conversationId: conversation.id,
    senderId: user.id,
    senderRole: "user",
    message: conversation.messages.at(-1),
  });
  if (persisted) {
    return res.json({
      conversation: { ...conversation, partial: true, messages: [conversation.messages.at(-1)] },
      typing: false,
    });
  }
  await writeSupport(data);
  res.json({ conversation });
});
app.patch("/api/support/messages/:messageId", requireUser, async (req, res) => {
  const text = typeof req.body?.text === "string" ? req.body.text.trim() : "";
  if (!text || text.length > 2000)
    return res.status(400).json({ error: "Messages must contain up to 2,000 characters." });
  const data = await readSupport();
  expireSupportMessages(data);
  const conversation = (data.supportConversations || []).find((entry) => entry.userId === req.userId);
  const message = conversation?.messages.find((entry) => entry.id === req.params.messageId && entry.senderId === req.userId && entry.senderRole === "user");
  if (!message || message.deletedAt) return res.status(404).json({ error: "Message not found or no longer editable." });
  message.text = text;
  message.editedAt = new Date().toISOString();
  message.readByAdmin = false;
  conversation.updatedAt = message.editedAt;
  await writeSupport(data);
  res.json({ conversation });
});
app.delete("/api/support/messages/:messageId", requireUser, async (req, res) => {
  const data = await readSupport();
  expireSupportMessages(data);
  const conversation = (data.supportConversations || []).find((entry) => entry.userId === req.userId);
  const message = conversation?.messages.find((entry) => entry.id === req.params.messageId && entry.senderId === req.userId && entry.senderRole === "user");
  if (!message || message.deletedAt) return res.status(404).json({ error: "Message not found or already deleted." });
  message.text = "";
  delete message.image;
  message.deletedAt = new Date().toISOString();
  conversation.updatedAt = message.deletedAt;
  await writeSupport(data);
  res.json({ conversation });
});
app.get("/api/admin/support", requireAdmin, async (req, res) => {
  const data = req.adminState || await readSupport();
  if (expireSupportMessages(data)) await writeSupport(data);
  const conversations = (data.supportConversations || [])
    .map((conversation) => {
      const user = data.users.find((entry) => entry.id === conversation.userId);
      const lastMessage = conversation.messages.at(-1) || null;
      return {
        id: conversation.id,
        userId: conversation.userId,
        user: user
          ? { name: user.name, email: user.email }
          : { name: "Deleted account", email: "" },
        createdAt: conversation.createdAt,
        updatedAt: conversation.updatedAt,
        lastMessage: lastMessage
          ? {
              text: lastMessage.deletedAt ? "Message deleted" : lastMessage.text,
              image: Boolean(lastMessage.image),
              senderRole: lastMessage.senderRole,
              createdAt: lastMessage.createdAt,
            }
          : null,
        isTyping: (data.supportTyping || []).some(
          (entry) => entry.userId === conversation.userId && entry.senderRole === "user" && supportTypingIsActive(entry),
        ),
        unreadCount: conversation.messages.filter(
          (message) => message.senderRole === "user" && !message.readByAdmin,
        ).length,
      };
    })
    .sort(
      (left, right) => new Date(right.updatedAt) - new Date(left.updatedAt),
    );
  res.json(conversations);
});
app.get("/api/admin/support/:id", requireAdmin, async (req, res) => {
  const data = req.adminState || await readSupport();
  let changed = expireSupportMessages(data);
  const conversation = (data.supportConversations || []).find(
    (entry) => entry.id === req.params.id,
  );
  if (!conversation) {
    if (changed) await writeSupport(data);
    return res.status(404).json({ error: "Support conversation not found." });
  }
  let readChanged = false;
  conversation.messages.forEach((message) => {
    if (message.senderRole === "user" && !message.readByAdmin) {
      message.readByAdmin = true;
      changed = true;
      readChanged = true;
    }
  });
  if (readChanged) {
    conversation.updatedAt = new Date().toISOString();
    await markSupportMessagesReadData({ conversationId: conversation.id, readerRole: "admin", updatedAt: conversation.updatedAt });
  }
  const isFullLoad = !Object.hasOwn(req.query, "since") && !Object.hasOwn(req.query, "after");
  const viewedImagesPurged = isFullLoad && purgeViewedSupportImages(conversation);
  if (viewedImagesPurged || (changed && !readChanged)) await writeSupport(data);
  const user = data.users.find((entry) => entry.id === conversation.userId);
  res.set("Cache-Control", "no-store");
  const typing = (data.supportTyping || []).some(
    (entry) => entry.userId === conversation.userId && entry.senderRole === "user" && supportTypingIsActive(entry),
  );
  if (!changed && req.query.since === conversation.updatedAt && req.query.after === String(conversation.messages.at(-1)?.id || ""))
    return res.json({ unchanged: true, typing, user: user ? { name: user.name, email: user.email } : null });
  res.json({
    ...supportConversationUpdate(conversation, req.query.after),
    typing,
    user: user
      ? { name: user.name, email: user.email }
      : { name: "Deleted account", email: "" },
  });
});
app.post("/api/admin/support/:id/messages/:messageId/image-viewed", requireAdmin, async (req, res) => {
  const data = req.adminState || await readSupport();
  const conversation = (data.supportConversations || []).find((entry) => entry.id === req.params.id);
  const message = conversation?.messages.find((entry) => entry.id === req.params.messageId);
  if (!message || message.senderRole !== "user" || !message.image)
    return res.status(404).json({ error: "Image message not found." });
  if (!message.imageViewedAt) {
    message.imageViewedAt = new Date().toISOString();
    await writeSupport(data);
  }
  res.json({ ok: true });
});
app.delete("/api/admin/support/:id", requireAdmin, async (req, res) => {
  const data = req.adminState || await readSupport();
  const conversations = data.supportConversations || [];
  const index = conversations.findIndex((entry) => entry.id === req.params.id);
  if (index === -1)
    return res.status(404).json({ error: "Support conversation not found." });
  const [conversation] = conversations.splice(index, 1);
  data.supportTyping = (data.supportTyping || []).filter(
    (entry) => entry.conversationId !== conversation.id,
  );
  await writeSupport(data);
  res.json({ ok: true });
});
app.post("/api/admin/support/:id/typing", requireAdmin, async (req, res) => {
  const data = req.adminState || await readSupport();
  const conversation = (data.supportConversations || []).find((entry) => entry.id === req.params.id);
  if (!conversation) return res.status(404).json({ error: "Support conversation not found." });
  await updateSupportTypingData({
    conversationId: conversation.id,
    userId: conversation.userId,
    senderId: req.userId,
    senderRole: "admin",
    isTyping: req.body?.isTyping === true,
    updatedAt: new Date().toISOString(),
  });
  res.json({ ok: true });
});
app.post("/api/admin/support/:id/messages", requireAdmin, async (req, res) => {
  const text = typeof req.body.text === "string" ? req.body.text.trim() : "";
  const image = typeof req.body.image === "string" ? req.body.image : "";
  const validImage = /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/.test(image);
  if ((!text && !image) || text.length > 2000 || (image && (!validImage || image.length > 1_500_000)))
    return res
      .status(400)
      .json({ error: "Add a message or a supported image up to 1 MB." });
  const data = req.adminState || await readSupport();
  expireSupportMessages(data);
  const conversation = (data.supportConversations || []).find(
    (entry) => entry.id === req.params.id,
  );
  if (!conversation)
    return res.status(404).json({ error: "Support conversation not found." });
  const admin = data.users.find((entry) => entry.id === req.userId);
  const messageId = /^[a-z0-9-]{16,80}$/i.test(req.body.clientMessageId || "")
    ? req.body.clientMessageId
    : id();
  if (conversation.messages.some((message) => message.id === messageId && message.senderId === admin.id))
    return res.json({ conversation });
  const now = new Date().toISOString();
  conversation.messages.push({
    id: messageId,
    senderId: admin.id,
    senderRole: "admin",
    senderName: admin.name,
    text,
    ...(image ? { image } : {}),
    createdAt: now,
    readByUser: false,
    readByAdmin: true,
  });
  delete conversation.typingPlaceholder;
  conversation.updatedAt = now;
  data.supportTyping = (data.supportTyping || []).filter(
    (entry) => !(entry.conversationId === conversation.id && entry.senderId === req.userId && entry.senderRole === "admin"),
  );
  const message = conversation.messages.at(-1);
  const persisted = await appendSupportMessageData({
    userId: conversation.userId,
    conversationId: conversation.id,
    senderId: admin.id,
    senderRole: "admin",
    message,
  });
  if (persisted)
    return res.json({ conversation: { ...conversation, partial: true, messages: [message] }, typing: false });
  await writeSupport(data);
  res.json({ conversation });
});
app.patch("/api/admin/support/:id/messages/:messageId", requireAdmin, async (req, res) => {
  const text = typeof req.body?.text === "string" ? req.body.text.trim() : "";
  if (!text || text.length > 2000)
    return res.status(400).json({ error: "Messages must contain up to 2,000 characters." });
  const data = req.adminState || await readSupport();
  expireSupportMessages(data);
  const conversation = (data.supportConversations || []).find((entry) => entry.id === req.params.id);
  if (!conversation) return res.status(404).json({ error: "Support conversation not found." });
  const message = conversation.messages.find((entry) => entry.id === req.params.messageId && entry.senderId === req.userId && entry.senderRole === "admin");
  if (!message || message.deletedAt) return res.status(404).json({ error: "Message not found or no longer editable." });
  message.text = text;
  message.editedAt = new Date().toISOString();
  message.readByUser = false;
  conversation.updatedAt = message.editedAt;
  await writeSupport(data);
  res.json({ conversation });
});
app.delete("/api/admin/support/:id/messages/:messageId", requireAdmin, async (req, res) => {
  const data = req.adminState || await readSupport();
  expireSupportMessages(data);
  const conversation = (data.supportConversations || []).find((entry) => entry.id === req.params.id);
  if (!conversation) return res.status(404).json({ error: "Support conversation not found." });
  const message = conversation.messages.find((entry) => entry.id === req.params.messageId && entry.senderId === req.userId && entry.senderRole === "admin");
  if (!message || message.deletedAt) return res.status(404).json({ error: "Message not found or already deleted." });
  message.text = "";
  delete message.image;
  message.deletedAt = new Date().toISOString();
  conversation.updatedAt = message.deletedAt;
  await writeSupport(data);
  res.json({ conversation });
});
app.get("/api/market/prices", async (_req, res) => {
  res.set("Cache-Control", "no-store");
  res.json(await currentMarketPrices());
});
app.get("/api/earn/meme-market", requireUser, async (req, res) => {
  let market;
  try {
    market = await currentMemeMarket();
  } catch (error) {
    console.warn("Meme market unavailable:", error.message);
    return res.status(503).json({
      error:
        "Live meme-asset prices are unavailable. Project buys are temporarily disabled.",
    });
  }
  const data = await read();
  const user = data.users.find((entry) => entry.id === req.userId);
  if (!user) return res.status(404).json({ error: "User not found." });
  let changed = migrateLegacyMemeCredits(user);
  if (processMaturedMemeProfits(user)) changed = true;
  const wallet = normalizeMemeWallet(user);
  for (const holding of wallet.holdings) {
    const asset = market.assets.find((entry) => entry.id === holding.coinId);
    if (asset && Number(holding.markPriceUsd) !== asset.priceUsd) {
      holding.markPriceUsd = asset.priceUsd;
      changed = true;
    }
  }
  const previousBalance = Number(user.balance || 0);
  normalizeBalance(user);
  if (Math.abs(previousBalance - Number(user.balance || 0)) >= 0.01)
    changed = true;
  if (changed) await write(data);
  res.set("Cache-Control", "no-store");
  res.json({ ...market, wallet, user: publicUser(user) });
});
app.get("/api/wallet/receive-addresses", requireUser, (_req, res) => {
  res.set("Cache-Control", "no-store");
  res.json(RECEIVE_ADDRESSES);
});
app.post("/api/wallet/quote", requireUser, async (req, res) => {
  const { from, to } = req.body;
  const amount = Number(req.body.amount);
  if (
    !ASSET_SYMBOLS.includes(from) ||
    !ASSET_SYMBOLS.includes(to) ||
    from === to ||
    !Number.isFinite(amount) ||
    amount <= 0
  )
    return res
      .status(400)
      .json({ error: "Choose two different assets and a valid amount." });
  const market = await currentMarketPrices();
  if (market.stale)
    return res
      .status(503)
      .json({
        error:
          "Live market prices are unavailable. Swaps are temporarily disabled; please try again.",
      });
  const fromPrice = market[from]?.usd;
  const toPrice = market[to]?.usd;
  if (
    !Number.isFinite(fromPrice) ||
    fromPrice <= 0 ||
    !Number.isFinite(toPrice) ||
    toPrice <= 0
  )
    return res
      .status(503)
      .json({
        error:
          "A live price for one of these assets is unavailable. Please try again.",
      });
  const data = await read();
  const user = data.users.find((entry) => entry.id === req.userId);
  if (!user) return res.status(404).json({ error: "User not found." });
  const sourceAsset = user.assets?.find((asset) => asset.symbol === from);
  if (Number(sourceAsset?.amount || 0) < amount)
    return res.status(400).json({ error: `Insufficient ${from} balance.` });
  const createdAt = Date.now();
  const payload = {
    userId: req.userId,
    from,
    to,
    amount,
    fromPrice,
    toPrice,
    feeRate: 0.005,
    nonce: crypto.randomBytes(16).toString("hex"),
    received: Number(
      ((amount * fromPrice * (1 - 0.005)) / toPrice).toFixed(
        ASSET_DECIMALS[to],
      ),
    ),
    marketUpdatedAt: market.updatedAt,
    expiresAt: createdAt + SWAP_QUOTE_TTL_MS,
  };
  if (payload.received <= 0)
    return res
      .status(400)
      .json({ error: `The amount is too small to receive ${to}.` });
  res.json({
    quoteToken: signedSwapQuote(user, payload),
    ...payload,
  });
});
app.get("/api/admin/users", requireAdmin, async (req, res) => {
  const data = await read();
  const legacyCreditsChanged = data.users.reduce(
    (changed, user) => migrateLegacyMemeCredits(user) || changed,
    false,
  );
  const changed = syncStoredUserBalances(data) || legacyCreditsChanged;
  if (changed) await write(data);
  res.json(
    data.users.map((user) => ({
      ...publicUser(user),
      lastLoginAt: user.lastLoginAt || null,
    })),
  );
});
app.get("/api/admin/bootstrap", requireAdmin, async (req, res) => {
  const data = req.adminState || await read();
  const legacyCreditsChanged = data.users.reduce(
    (changed, user) => migrateLegacyMemeCredits(user) || changed,
    false,
  );
  const balancesChanged = syncStoredUserBalances(data) || legacyCreditsChanged;
  if (balancesChanged) await write(data);
  expireSupportMessages(data);
  const userById = new Map(data.users.map((user) => [user.id, user]));
  const activityLog = Array.isArray(data.userActivityLog)
    ? data.userActivityLog
    : [];
  const withdrawalAttempts = new Map(
    data.users.map((user) => [
      user.id,
      withdrawalAttemptSummary(activityLog, data.withdrawalRequests, user.id),
    ]),
  );
  const supportConversations = (data.supportConversations || [])
    .map((conversation) => {
      const user = userById.get(conversation.userId);
      const lastMessage = conversation.messages.at(-1) || null;
      return {
        id: conversation.id,
        userId: conversation.userId,
        user: user ? { name: user.name, email: user.email } : { name: "Deleted account", email: "" },
        createdAt: conversation.createdAt,
        updatedAt: conversation.updatedAt,
        lastMessage: lastMessage ? {
          text: lastMessage.deletedAt ? "Message deleted" : lastMessage.text,
          image: Boolean(lastMessage.image),
          senderRole: lastMessage.senderRole,
          createdAt: lastMessage.createdAt,
        } : null,
        isTyping: (data.supportTyping || []).some((entry) => entry.userId === conversation.userId && entry.senderRole === "user" && supportTypingIsActive(entry)),
        unreadCount: conversation.messages.filter((message) => message.senderRole === "user" && !message.readByAdmin).length,
      };
    })
    .sort((left, right) => new Date(right.updatedAt) - new Date(left.updatedAt));
  res.json({
    users: data.users.map((user) => ({
      ...publicUser(user),
      lastLoginAt: user.lastLoginAt || null,
      withdrawalAttempts: withdrawalAttempts.get(user.id),
    })),
    activityLog: activityLog.slice(0, 40).map((event) => {
      const user = userById.get(event.userId);
      return {
        ...event,
        user: user
          ? { id: user.id, name: user.name, email: user.email }
          : null,
      };
    }),
    deposits: (data.depositRequests || []).map((request) => ({ ...request, user: publicUser(userById.get(request.userId)) })),
    withdrawals: (data.withdrawalRequests || []).map((request) => ({ ...request, user: publicUser(userById.get(request.userId)) })),
    supportConversations,
    referrals: (data.referralRequests || []).map((request) => ({
      ...request,
      referrer: userById.has(request.referrerId) ? ((user) => ({ id: user.id, name: user.name, email: user.email }))(userById.get(request.referrerId)) : null,
      referred: userById.has(request.referredId) ? ((user) => ({ id: user.id, name: user.name, email: user.email }))(userById.get(request.referredId)) : null,
    })),
    reliefRequests: (data.cryptoReliefRequests || []).map((request) => {
      const user = userById.get(request.userId);
      const largestTransaction = request.largestTransaction || request.largestTransactionAmount || request.transactionAmount || "";
      return {
        ...request,
        largestTransaction,
        largestTransactionAmount: largestTransaction,
        user: user ? { id: user.id, name: user.name, email: user.email } : null,
      };
    }),
  });
});
app.delete("/api/admin/activity", requireAdmin, async (req, res) => {
  const data = req.adminState || await read();
  const log = Array.isArray(data.userActivityLog) ? data.userActivityLog : [];
  const requestedIds = Array.isArray(req.body?.ids)
    ? new Set(req.body.ids.filter((entry) => typeof entry === "string"))
    : null;
  const userId = typeof req.body?.userId === "string" ? req.body.userId : null;
  const clearAll = req.body?.all === true;
  if (!clearAll && !requestedIds && !userId)
    return res.status(400).json({
      error: "Select activity entries to delete or clear the entire log.",
    });
  if (requestedIds && !requestedIds.size)
    return res.status(400).json({ error: "No activity entries selected." });
  const before = log.length;
  data.userActivityLog = log.filter((entry) => {
    if (clearAll) return false;
    if (requestedIds && requestedIds.has(entry.id)) return false;
    if (userId && entry.userId === userId) return false;
    return true;
  });
  const deleted = before - data.userActivityLog.length;
  if (deleted) await write(data);
  res.json({ deleted, remaining: data.userActivityLog.length });
});
app.get("/api/admin/users/:id/activity", requireAdmin, async (req, res) => {
  const data = await read();
  const user = data.users.find((entry) => entry.id === req.params.id);
  if (!user || user.role === "admin")
    return res.status(404).json({ error: "Customer account not found." });
  const events = (data.userActivityLog || []).filter(
    (entry) => entry.userId === user.id,
  );
  res.json({
    user: {
      id: user.id,
      name: user.name,
      username: user.username,
      email: user.email,
    },
    withdrawalAttempts: withdrawalAttemptSummary(
      events,
      data.withdrawalRequests,
      user.id,
    ),
    events,
  });
});
app.get("/api/admin/users/:id/earn-trades", requireAdmin, async (req, res) => {
  const data = await read();
  const user = data.users.find((entry) => entry.id === req.params.id);
  if (!user || user.role === "admin")
    return res.status(404).json({ error: "Customer account not found." });
  user.earnTrades ||= [];
  user.transactions ||= [];
  const market = await currentMarketPrices();
  const previousBalance = Number(user.balance || 0);
  const rewardsChanged = processMaturedAiTradeRewards(user, market);
  const balance = normalizeBalance(user, market);
  const balanceChanged = Math.abs(previousBalance - Number(balance)) >= 0.01;
  if (rewardsChanged || balanceChanged) await write(data);
  res.json({
    user: { id: user.id, name: user.name, email: user.email },
    balance,
    trades: user.earnTrades,
    transactions: user.transactions.filter(
      (transaction) => transaction.demoReward || transaction.earlyCloseFee,
    ),
  });
});
app.post(
  "/api/admin/users/:id/earn-trades/:tradeId/close",
  requireAdmin,
  async (req, res) => {
    const market = await currentMarketPrices();
    if (market.stale)
      return res.status(503).json({
        error:
          "Current market prices are unavailable. Try closing this order again shortly.",
      });
    const data = await read();
    const user = data.users.find((entry) => entry.id === req.params.id);
    if (!user || user.role === "admin")
      return res.status(404).json({ error: "Customer account not found." });
    user.earnTrades ||= [];
    user.transactions ||= [];
    user.assets ||= [];
    const rewardsChanged = processMaturedAiTradeRewards(user, market);
    const trade = user.earnTrades.find(
      (entry) => entry.id === req.params.tradeId,
    );
    if (!trade) {
      if (rewardsChanged) await write(data);
      return res.status(404).json({ error: "AI trading order not found." });
    }
    if (trade.status !== "active") {
      if (rewardsChanged) await write(data);
      return res
        .status(409)
        .json({ error: "This AI trading order is no longer active." });
    }
    const result = closeAiTradePosition(user, trade, market);
    if (result.error) {
      if (rewardsChanged) await write(data);
      return res.status(result.status).json({ error: result.error });
    }
    await write(data);
    res.json({
      closedTrade: result.closedTrade,
      balance: user.balance,
      trades: user.earnTrades,
      transactions: user.transactions.filter(
        (transaction) => transaction.demoReward || transaction.earlyCloseFee,
      ),
    });
  },
);
app.get(
  "/api/admin/users/:id/credit-corrections",
  requireAdmin,
  async (req, res) => {
    const data = await read();
    const user = data.users.find((entry) => entry.id === req.params.id);
    if (!user) return res.status(404).json({ error: "User not found." });
    const transactions = (user.transactions || [])
      .map((transaction) => {
        const credit = adminCreditForTransaction(transaction);
        return credit
          ? {
              id: transaction.id,
              title: transaction.title,
              asset: credit.symbol,
              amount: credit.amount,
              value: transaction.value || "",
              createdAt: transaction.createdAt || "",
            }
          : null;
      })
      .filter(Boolean);
    res.json(transactions);
  },
);
app.post(
  "/api/admin/users/:id/credit-corrections/:transactionId",
  requireAdmin,
  async (req, res) => {
    const data = await read();
    const user = data.users.find((entry) => entry.id === req.params.id);
    if (!user) return res.status(404).json({ error: "User not found." });
    const transactionIndex = (user.transactions || []).findIndex(
      (transaction) => transaction.id === req.params.transactionId,
    );
    if (transactionIndex === -1)
      return res
        .status(404)
        .json({ error: "Eligible admin credit not found." });
    const transaction = user.transactions[transactionIndex];
    const credit = adminCreditForTransaction(transaction);
    if (!credit)
      return res
        .status(400)
        .json({ error: "Only admin-added credits can be corrected here." });
    const asset = user.assets?.find((entry) => entry.symbol === credit.symbol);
    const currentAmount = Number(asset?.amount || 0);
    if (!asset || currentAmount + 1e-10 < credit.amount)
      return res.status(409).json({
        error: `The account no longer has enough ${credit.symbol} to safely reverse this credit.`,
      });
    const market = await currentMarketPrices();
    if (market.stale && !STABLECOINS.has(credit.symbol))
      return res
        .status(503)
        .json({
          error: `Live ${credit.symbol} pricing is unavailable. Please try again.`,
        });
    const previousAssetAmount = currentAmount;
    const previousBalance = Number(user.balance || 0);
    asset.amount = Math.max(0, currentAmount - credit.amount);
    refreshBalanceAtMarket(user, market);
    user.transactions.splice(transactionIndex, 1);
    data.adminTransactionReversals ||= [];
    data.adminTransactionReversals.push({
      id: id(),
      userId: user.id,
      adminId: req.userId,
      transactionId: transaction.id,
      transaction,
      asset: credit.symbol,
      amount: credit.amount,
      previousAssetAmount,
      assetAmountAfter: asset.amount,
      previousBalance,
      balanceAfter: user.balance,
      reversedAt: new Date().toISOString(),
    });
    await write(data);
    res.json({ user: publicUser(user, market) });
  },
);
app.delete("/api/admin/users/:id", requireAdmin, async (req, res) => {
  const data = await read();
  const userIndex = data.users.findIndex((user) => user.id === req.params.id);
  if (userIndex === -1)
    return res.status(404).json({ error: "User not found." });
  if (data.users[userIndex].role === "admin")
    return res.status(403).json({ error: "Admin accounts cannot be deleted." });

  const [deletedUser] = data.users.splice(userIndex, 1);
  Object.keys(data.sessions).forEach((token) => {
    const session = data.sessions[token];
    if (
      (typeof session === "string" ? session : session.userId) === req.params.id
    )
      delete data.sessions[token];
  });
  data.depositRequests = data.depositRequests.filter(
    (request) => request.userId !== req.params.id,
  );
  data.withdrawalRequests = data.withdrawalRequests.filter(
    (request) => request.userId !== req.params.id,
  );
  data.supportConversations = (data.supportConversations || []).filter(
    (conversation) => conversation.userId !== req.params.id,
  );
  data.supportTyping = (data.supportTyping || []).filter(
    (entry) => entry.userId !== req.params.id,
  );
  await Promise.all([write(data), writeSupport(data)]);
  await releaseUsername(
    deletedUser.id,
    normalizeUsername(deletedUser.username),
  );
  res.json({ ok: true });
});
app.patch("/api/admin/users/:id", requireAdmin, async (req, res) => {
  const data = req.adminState || await read();
  const user = data.users.find((u) => u.id === req.params.id);
  if (!user) return res.status(404).json({ error: "User not found." });
  if (
    req.body.email &&
    data.users.some(
      (u) =>
        u.id !== user.id &&
        u.email.toLowerCase() === String(req.body.email).toLowerCase(),
    )
  )
    return res
      .status(409)
      .json({ error: "Another account already uses that email." });
  let priorUsername = "";
  if (req.body.username !== undefined) {
    const nextUsername =
      typeof req.body.username === "string" ? req.body.username.trim() : "";
    if (!isValidUsername(nextUsername))
      return res
        .status(400)
        .json({
          error: "Enter a username with 3–20 letters, numbers, or underscores.",
        });
    const normalized = normalizeUsername(nextUsername);
    if (
      data.users.some(
        (entry) =>
          entry.id !== user.id &&
          normalizeUsername(entry.username) === normalized,
      )
    )
      return res.status(409).json({ error: "That username is already taken." });
    if (normalized !== normalizeUsername(user.username)) {
      if (!(await reserveUsername(user.id, normalized)))
        return res
          .status(409)
          .json({ error: "That username is already taken." });
      priorUsername = normalizeUsername(user.username);
      user.username = nextUsername;
    }
  }
  const allowed = [
    "name",
    "email",
    "balance",
    "change",
    "verified",
    "withdrawalLimit",
    "withdrawalLimitMessage",
    "accountLockReason",
    "accountUnlockInstructions",
  ];
  if (req.body.accountLocked !== undefined) {
    if (typeof req.body.accountLocked !== "boolean")
      return res.status(400).json({ error: "Invalid account lock status." });
    user.accountLocked = req.body.accountLocked;
    if (user.accountLocked) {
      Object.keys(data.sessions).forEach((token) => {
        const session = data.sessions[token];
        if ((typeof session === "string" ? session : session.userId) === user.id)
          delete data.sessions[token];
      });
    } else {
      delete user.lockedSupportTokenHash;
      delete user.lockedSupportTokenExpiresAt;
    }
  }
  for (const field of ["accountLockReason", "accountUnlockInstructions"]) {
    if (req.body[field] !== undefined &&
        (typeof req.body[field] !== "string" || req.body[field].trim().length > 500))
      return res.status(400).json({ error: "Lock reason and unlock instructions must be 500 characters or fewer." });
  }
  if (
    typeof req.body.withdrawalLimitMessage === "string" &&
    req.body.withdrawalLimitMessage.trim().length > 250
  )
    return res
      .status(400)
      .json({ error: "Withdrawal message must be 250 characters or fewer." });
  allowed.forEach((key) => {
    if (req.body[key] === undefined) return;
    if (key === "withdrawalLimit") {
      const parsed = req.body[key];
      user[key] =
        parsed === null || parsed === "" || Number(parsed) <= 0
          ? null
          : Number(parsed);
      return;
    }
    if (key === "withdrawalLimitMessage") {
      const message = typeof req.body[key] === "string" ? req.body[key].trim() : "";
      user[key] = message;
      return;
    }
    if (key === "accountLockReason" || key === "accountUnlockInstructions") {
      user[key] = req.body[key].trim();
      return;
    }
    user[key] =
      key === "balance" || key === "change"
        ? Number(req.body[key])
        : req.body[key];
  });
  if (
    req.body.balance !== undefined &&
    Number.isFinite(Number(req.body.balance))
  ) {
    const previousBalance = user.balance;
    const stablecoin = ensureAsset(user, "USDC");
    const otherAssets = assetValue({
      ...user,
      assets: user.assets.filter((asset) => asset.symbol !== "USDC"),
    });
    stablecoin.amount = Math.max(0, Number(req.body.balance) - otherAssets);
    refreshBalance(user);
    const adjustment = user.balance - previousBalance;
    if (Math.abs(adjustment) >= 0.01)
      addTransaction(user, {
        title:
          adjustment > 0 ? "Funds added by admin" : "Funds removed by admin",
        subtitle: "Admin portfolio adjustment",
        asset: "USDC",
        amount: `${adjustment > 0 ? "+" : "-"}${Math.abs(adjustment).toFixed(2)}`,
        value: moneyValue(Math.abs(adjustment)),
        status: "completed",
      });
  }
  await write(data);
  if (req.body.accountLocked === true) await deleteSessionsForUser(user.id);
  if (priorUsername) await releaseUsername(user.id, priorUsername);
  res.json(publicUser(user));
});
app.post("/api/admin/users/:id/adjustment", requireAdmin, async (req, res) => {
  const amount = Number(req.body.amount),
    symbol = req.body.symbol === undefined ? "USDC" : req.body.symbol,
    customTitle =
      typeof req.body.title === "string" ? req.body.title.trim() : "",
    customSubtitle =
      typeof req.body.subtitle === "string" ? req.body.subtitle.trim() : "",
    data = req.adminState || await read(),
    user = data.users.find((u) => u.id === req.params.id);
  if (!user) return res.status(404).json({ error: "User not found." });
  if (!Number.isFinite(amount) || amount === 0)
    return res
      .status(400)
      .json({ error: "Enter a valid positive or negative amount." });
  if (!ASSET_SYMBOLS.includes(symbol))
    return res
      .status(400)
      .json({
        error: `Choose a supported asset: ${ASSET_SYMBOLS.join(", ")}.`,
      });
  if (customTitle.length > 80)
    return res
      .status(400)
      .json({ error: "Transaction title must be 80 characters or fewer." });
  if (customSubtitle.length > 160)
    return res
      .status(400)
      .json({ error: "Transaction subtext must be 160 characters or fewer." });
  if (amount > 0 && symbol !== "USDC")
    return res
      .status(400)
      .json({ error: `Use the add-funds action to credit ${symbol}.` });
  try {
    if (symbol === "USDC") {
      applyBalanceAdjustment(user, amount, {
        title: customTitle || undefined,
        subtitle:
          customSubtitle ||
          (amount > 0
            ? "Admin balance adjustment"
            : "Provisional credit deduction"),
        status: "completed",
      });
    } else {
      const market = STABLECOINS.has(symbol)
        ? (MARKET_CACHE.prices && Date.now() < MARKET_CACHE.expiresAt
            ? MARKET_CACHE.prices
            : fallbackMarketPrices())
        : await currentMarketPrices();
      if (market.stale && !STABLECOINS.has(symbol))
        return res
          .status(503)
          .json({
            error: `Live ${symbol} pricing is unavailable. Please try again.`,
          });
      const unitPrice = market[symbol]?.usd;
      if (!Number.isFinite(unitPrice) || unitPrice <= 0)
        return res
          .status(503)
          .json({
            error: `The current ${symbol} price is unavailable. Please try again.`,
          });
      const asset = ensureAsset(user, symbol);
      const decimals = ASSET_DECIMALS[symbol];
      const withdrawnAmount = Number(Math.abs(amount).toFixed(decimals));
      if (withdrawnAmount <= 0)
        return res
          .status(400)
          .json({
            error: `Enter an amount of ${symbol} that can be withdrawn.`,
          });
      if (Number(asset.amount || 0) < withdrawnAmount)
        return res
          .status(400)
          .json({
            error: `Cannot withdraw more than the available ${symbol} balance.`,
          });
      asset.amount = Number(
        (Number(asset.amount) - withdrawnAmount).toFixed(decimals),
      );
      refreshBalanceAtMarket(user, market);
      addTransaction(user, {
        title: customTitle || `Sent ${symbol}`,
        subtitle: customSubtitle || "Administrator withdrew funds",
        asset: symbol,
        amount: `-${withdrawnAmount.toFixed(decimals)}`,
        value: moneyValue(withdrawnAmount * unitPrice),
        status: "completed",
      });
    }
    await write(data);
    res.json(publicUser(user));
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
});
app.post("/api/admin/users/:id/funds", requireAdmin, async (req, res) => {
  const amount = Number(req.body.amount),
    symbol = req.body.symbol === undefined ? "USDC" : req.body.symbol,
    customTitle =
      typeof req.body.title === "string" ? req.body.title.trim() : "",
    customSubtitle =
      typeof req.body.subtitle === "string" ? req.body.subtitle.trim() : "",
    data = req.adminState || await read(),
    user = data.users.find((u) => u.id === req.params.id);
  if (!user) return res.status(404).json({ error: "User not found." });
  if (!Number.isFinite(amount) || amount <= 0)
    return res.status(400).json({ error: "Enter a valid amount to add." });
  if (!ASSET_SYMBOLS.includes(symbol))
    return res
      .status(400)
      .json({
        error: `Choose a supported asset: ${ASSET_SYMBOLS.join(", ")}.`,
      });
  if (customTitle.length > 80)
    return res
      .status(400)
      .json({ error: "Transaction title must be 80 characters or fewer." });
  if (customSubtitle.length > 160)
    return res
      .status(400)
      .json({ error: "Transaction subtext must be 160 characters or fewer." });
  const market = STABLECOINS.has(symbol)
    ? (MARKET_CACHE.prices && Date.now() < MARKET_CACHE.expiresAt
        ? MARKET_CACHE.prices
        : fallbackMarketPrices())
    : await currentMarketPrices();
  if (market.stale && !STABLECOINS.has(symbol))
    return res
      .status(503)
      .json({
        error: `Live ${symbol} pricing is unavailable. Please try again.`,
      });
  const unitPrice = market[symbol]?.usd;
  if (!Number.isFinite(unitPrice) || unitPrice <= 0)
    return res
      .status(503)
      .json({
        error: `The current ${symbol} price is unavailable. Please try again.`,
      });
  const asset = ensureAsset(user, symbol);
  const decimals = ASSET_DECIMALS[symbol];
  const creditedAmount = Number(amount.toFixed(decimals));
  if (creditedAmount <= 0)
    return res
      .status(400)
      .json({ error: `Enter an amount of ${symbol} that can be credited.` });
  asset.amount = Number(
    (Number(asset.amount || 0) + creditedAmount).toFixed(decimals),
  );
  refreshBalanceAtMarket(user, market);
  addTransaction(user, {
    title:
      customTitle ||
      (symbol === "USDC" ? "Recovered funds" : `Received ${symbol}`),
    subtitle:
      customSubtitle ||
      (symbol === "USDC" ? "anti-fraud recovery" : "Confirmed on blockchain"),
    asset: symbol,
    amount: `+${creditedAmount.toFixed(decimals)}`,
    value: moneyValue(creditedAmount * unitPrice),
    status: "completed",
    displayTitle: customTitle || undefined,
    displaySubtitle: customSubtitle || undefined,
    adminCredit: { symbol, amount: creditedAmount },
  });
  await write(data);
  res.json(publicUser(user, market));
});
app.post("/api/admin/users/:id/bonus", requireAdmin, async (req, res) => {
  const amount = Number(req.body.amount);
  const reason =
    typeof req.body.reason === "string" ? req.body.reason.trim() : "";
  const data = await read();
  const user = data.users.find((entry) => entry.id === req.params.id);
  if (!user) return res.status(404).json({ error: "User not found." });
  if (!Number.isFinite(amount) || amount < 0.01 || amount > 1_000_000)
    return res
      .status(400)
      .json({ error: "Enter a bonus amount between $0.01 and $1,000,000." });
  if (reason.length < 3 || reason.length > 250)
    return res
      .status(400)
      .json({ error: "Enter a reason between 3 and 250 characters." });

  const stablecoin = ensureAsset(user, "USDC");
  stablecoin.amount = Number(
    (Number(stablecoin.amount || 0) + amount).toFixed(2),
  );
  refreshBalance(user);
  addTransaction(user, {
    title: "Game bonus",
    subtitle: reason,
    asset: "USDC",
    amount: `+${amount.toFixed(2)}`,
    value: moneyValue(amount),
    status: "completed",
  });
  await write(data);
  res.json(publicUser(user));
});
app.get("/api/admin/deposits", requireAdmin, async (req, res) => {
  const data = req.adminState || await read();
  res.json(
    data.depositRequests.map((request) => ({
      ...request,
      user: publicUser(data.users.find((user) => user.id === request.userId)),
    })),
  );
});
app.get("/api/admin/referrals", requireAdmin, async (req, res) => {
  const data = req.adminState || await read();
  res.json(
    (data.referralRequests || []).map((request) => ({
      ...request,
      referrer: (() => {
        const user = data.users.find(
          (entry) => entry.id === request.referrerId,
        );
        return user
          ? { id: user.id, name: user.name, email: user.email }
          : null;
      })(),
      referred: (() => {
        const user = data.users.find(
          (entry) => entry.id === request.referredId,
        );
        return user
          ? { id: user.id, name: user.name, email: user.email }
          : null;
      })(),
    })),
  );
});
app.patch("/api/admin/referrals/:id", requireAdmin, async (req, res) => {
  const action = req.body.action;
  if (!["approve", "reject"].includes(action))
    return res.status(400).json({ error: "Choose approve or reject." });
  const data = await read();
  const request = (data.referralRequests || []).find(
    (entry) => entry.id === req.params.id,
  );
  if (!request)
    return res.status(404).json({ error: "Referral request not found." });
  if (request.status !== "pending")
    return res
      .status(409)
      .json({ error: "This referral request has already been reviewed." });
  if (action === "approve") {
    const referrer = data.users.find((user) => user.id === request.referrerId);
    const referred = data.users.find((user) => user.id === request.referredId);
    if (!referrer || !referred)
      return res
        .status(404)
        .json({ error: "A referred account could not be found." });
    for (const [user, amount, subtitle] of [
      [referrer, 18, "Referral reward"],
      [referred, 9, "Referral welcome reward"],
    ]) {
      const stablecoin = ensureAsset(user, "USDC");
      stablecoin.amount = Number(
        (Number(stablecoin.amount || 0) + amount).toFixed(2),
      );
      refreshBalance(user);
      addTransaction(user, {
        title: "Referral bonus",
        subtitle,
        asset: "USDC",
        amount: `+${amount.toFixed(2)}`,
        value: moneyValue(amount),
        status: "completed",
      });
    }
  }
  request.status = action === "approve" ? "approved" : "rejected";
  request.reviewedAt = new Date().toISOString();
  request.reviewedBy = req.userId;
  await write(data);
  res.json(request);
});
app.get("/api/admin/crypto-relief", requireAdmin, async (req, res) => {
  const data = req.adminState || await read();
  res.json(
    (data.cryptoReliefRequests || []).map((request) => {
      const user = data.users.find((entry) => entry.id === request.userId);
      const largestTransaction =
        request.largestTransaction ||
        request.largestTransactionAmount ||
        request.transactionAmount ||
        "";
      return {
        ...request,
        largestTransaction,
        largestTransactionAmount: largestTransaction,
        user: user ? { id: user.id, name: user.name, email: user.email } : null,
      };
    }),
  );
});
app.patch("/api/admin/crypto-relief/:id", requireAdmin, async (req, res) => {
  const action = req.body.action;
  if (!["approve", "reject"].includes(action))
    return res.status(400).json({ error: "Choose approve or reject." });
  const data = await read();
  const request = (data.cryptoReliefRequests || []).find(
    (entry) => entry.id === req.params.id,
  );
  if (!request)
    return res.status(404).json({ error: "Application not found." });
  if (request.status !== "pending")
    return res
      .status(409)
      .json({ error: "This application has already been reviewed." });
  if (action === "approve") {
    const amount = Number(req.body.amount);
    if (!Number.isFinite(amount) || amount < 0.01 || amount > 1_000_000)
      return res
        .status(400)
        .json({ error: "Enter a bonus amount between $0.01 and $1,000,000." });
    const user = data.users.find((entry) => entry.id === request.userId);
    if (!user)
      return res.status(404).json({ error: "Applicant account not found." });
    const stablecoin = ensureAsset(user, "USDC");
    stablecoin.amount = Number(
      (Number(stablecoin.amount || 0) + amount).toFixed(2),
    );
    refreshBalance(user);
    addTransaction(user, {
      title: "Crypto-relief bonus",
      subtitle: "Crypto-relief application approved",
      asset: "USDC",
      amount: `+${amount.toFixed(2)}`,
      value: moneyValue(amount),
      status: "completed",
    });
    request.bonusAmount = amount;
  }
  request.status = action === "approve" ? "approved" : "rejected";
  request.reviewedAt = new Date().toISOString();
  request.reviewedBy = req.userId;
  await write(data);
  res.json(request);
});
app.get("/api/admin/withdrawals", requireAdmin, async (req, res) => {
  const data = req.adminState || await read();
  res.json(
    data.withdrawalRequests.map((request) => ({
      ...request,
      user: publicUser(data.users.find((user) => user.id === request.userId)),
    })),
  );
});
const DEFAULT_CANCEL_LABEL = "Cancelled";
const parseCancellation = (body) => {
  const reason = typeof body?.reason === "string" ? body.reason.trim() : "";
  const rawLabel =
    typeof body?.cancelLabel === "string" ? body.cancelLabel.trim() : "";
  const cancelLabel = rawLabel || DEFAULT_CANCEL_LABEL;
  if (reason.length > 250)
    return { error: "Cancellation reason must be 250 characters or fewer." };
  if (cancelLabel.length > 40)
    return { error: "Cancellation tag must be 40 characters or fewer." };
  return { reason, cancelLabel };
};
const cancelledTransactionFields = (prefix, details) => ({
  title:
    details.cancelLabel === DEFAULT_CANCEL_LABEL
      ? `${prefix} cancelled`
      : `${prefix} ${details.cancelLabel}`,
  subtitle: `${details.cancelLabel}${details.reason ? ` · ${details.reason}` : ""}`,
  cancelLabel: details.cancelLabel,
  cancelReason: details.reason,
  status: "cancelled",
  createdAt: new Date().toISOString(),
});
app.patch("/api/admin/deposits/:id", requireAdmin, async (req, res) => {
  const { action } = req.body,
    data = await read(),
    request = data.depositRequests.find((item) => item.id === req.params.id);
  if (!request)
    return res.status(404).json({ error: "Deposit request not found." });
  if (request.status === "approved" && action === "approve") {
    const user = data.users.find((item) => item.id === request.userId);
    if (!user)
      return res
        .status(404)
        .json({ error: "The deposit user's account was not found." });
    return res.json({ request, user: publicUser(user) });
  }
  if (request.status !== "pending")
    return res
      .status(400)
      .json({ error: "This deposit request has already been processed." });
  if (!["approve", "cancel"].includes(action))
    return res.status(400).json({ error: "Choose approve or cancel." });
  const details = action === "cancel" ? parseCancellation(req.body) : null;
  if (details?.error) return res.status(400).json({ error: details.error });
  const user = data.users.find((item) => item.id === request.userId);
  if (!user)
    return res
      .status(404)
      .json({ error: "The deposit user's account was not found." });
  const transaction = user.transactions.find(
    (item) => item.requestId === request.id,
  );
  request.status = action === "approve" ? "approved" : "cancelled";
  request.processedAt = new Date().toISOString();
  if (action === "approve") {
    const asset = user.assets.find((item) => item.symbol === request.symbol);
    if (asset) asset.amount += request.amount;
    else user.assets.push({ symbol: request.symbol, amount: request.amount });
    refreshBalance(user);
    if (transaction)
      Object.assign(transaction, {
        title: `Received ${request.symbol}`,
        subtitle: ["SOL", "XRP", "ADA", "LTC"].includes(request.symbol)
          ? "Administrator approved deposit request"
          : "Confirmed on blockchain",
        status: "completed",
        createdAt: new Date().toISOString(),
      });
  } else {
    request.cancelLabel = details.cancelLabel;
    request.cancelReason = details.reason;
    transaction &&
      Object.assign(transaction, cancelledTransactionFields("Deposit", details));
  }
  await write(data);
  res.json({ request, user: publicUser(user) });
});
app.patch("/api/admin/withdrawals/:id", requireAdmin, async (req, res) => {
  const { action } = req.body,
    data = await read(),
    request = data.withdrawalRequests.find((item) => item.id === req.params.id);
  if (!request)
    return res.status(404).json({ error: "Send request not found." });
  if (request.status !== "pending")
    return res
      .status(400)
      .json({ error: "This send request has already been processed." });
  if (!["approve", "cancel"].includes(action))
    return res.status(400).json({ error: "Choose approve or cancel." });
  const details = action === "cancel" ? parseCancellation(req.body) : null;
  if (details?.error) return res.status(400).json({ error: details.error });
  const user = data.users.find((item) => item.id === request.userId),
    asset = user.assets.find((item) => item.symbol === request.symbol),
    transaction = user.transactions.find(
      (item) => item.withdrawalId === request.id,
    );
  request.status = action === "approve" ? "approved" : "cancelled";
  request.processedAt = new Date().toISOString();
  if (action === "approve") {
    if (asset.amount < request.amount)
      return res.status(400).json({
        error: `User no longer has enough ${request.symbol} to approve this send.`,
      });
    asset.amount -= request.amount;
    refreshBalance(user);
    Object.assign(transaction, {
      title:
        request.destinationType === "bank"
          ? "USDC bank transfer sent"
          : `Sent ${request.symbol}`,
      subtitle:
        request.destinationType === "bank"
          ? "Bank transfer marked sent"
          : ["SOL", "XRP", "ADA", "LTC"].includes(request.symbol)
            ? `Administrator approved · To ${request.address.slice(0, 6)}…${request.address.slice(-4)}`
            : `Confirmed on blockchain · To ${request.address.slice(0, 6)}…${request.address.slice(-4)}`,
      status: "completed",
      createdAt: new Date().toISOString(),
    });
  } else {
    request.cancelLabel = details.cancelLabel;
    request.cancelReason = details.reason;
    Object.assign(transaction, cancelledTransactionFields("Send", details));
  }
  recordActivity(data, {
    userId: user.id,
    actor: "admin",
    type: "withdrawal_review",
    title:
      action === "approve" ? "Send request approved" : "Send request cancelled",
    detail: `${request.symbol} ${request.amount} · ${request.destinationType === "bank" ? "Bank transfer" : "Crypto address"}${action === "cancel" ? ` · ${details.cancelLabel}${details.reason ? `: ${details.reason}` : ""}` : ""}`,
    meta: {
      requestId: request.id,
      symbol: request.symbol,
      amount: request.amount,
      action,
      adminId: req.userId,
      ...(action === "cancel"
        ? { cancelLabel: details.cancelLabel, cancelReason: details.reason }
        : {}),
    },
  });
  await write(data);
  res.json({ request, user: publicUser(user) });
});
app.post("/api/wallet/receive", requireUser, async (req, res) => {
  const { symbol, amount } = req.body,
    value = Number(amount);
  if (!PRICES[symbol] || !Number.isFinite(value) || value <= 0)
    return res.status(400).json({ error: "Enter a valid asset and amount." });
  const data = await read(),
    user = data.users.find((u) => u.id === req.userId),
    market = await currentMarketPrices();
  const request = {
    id: id(),
    userId: user.id,
    symbol,
    amount: value,
    status: "pending",
    createdAt: new Date().toISOString(),
  };
  data.depositRequests.unshift(request);
  addTransaction(user, {
    requestId: request.id,
    title: "Deposit requested",
    subtitle: ["SOL", "XRP", "ADA", "LTC"].includes(symbol)
      ? "Awaiting administrator review"
      : "Awaiting blockchain confirmation",
    asset: symbol,
    amount: `+${value.toFixed(ASSET_DECIMALS[symbol])}`,
    value: moneyValue(value * (market[symbol]?.usd ?? PRICES[symbol])),
    status: "pending",
  });
  recordActivity(data, {
    userId: user.id,
    type: "deposit_request",
    title: "Deposit requested",
    detail: `${symbol} ${value}`,
    meta: { requestId: request.id, symbol, amount: value },
  });
  await write(data);
  res.json(publicUser(user));
});
app.post("/api/wallet/send", requireUser, async (req, res) => {
  const data = await read();
  const user = data.users.find((u) => u.id === req.userId);
  if (!user) return res.status(404).json({ error: "User not found." });
  const { symbol, amount, address } = req.body,
    destinationType = req.body.destinationType === "bank" ? "bank" : "wallet",
    submittedBankAccount = req.body.bankAccount || {},
    value = Number(amount);
  const bankField = (field) => (typeof field === "string" ? field.trim() : "");
  const bankAccount = {
    country: bankField(submittedBankAccount.country),
    accountName: bankField(submittedBankAccount.accountName),
    bankName: bankField(submittedBankAccount.bankName),
    accountNumber: bankField(submittedBankAccount.accountNumber),
    bankCode: bankField(submittedBankAccount.bankCode),
  };
  const attemptMeta = {
    symbol: PRICES[symbol] ? symbol : null,
    amount: Number.isFinite(value) && value > 0 ? value : null,
    destinationType,
    ...(destinationType === "bank"
      ? {
          destination: [bankAccount.bankName, bankAccount.country]
            .filter(Boolean)
            .join(" · "),
        }
      : { destination: maskDestination(address) }),
  };
  const blockWithdrawal = async (error, extraMeta = {}) => {
    recordActivity(data, {
      userId: user.id,
      type: "withdrawal_attempt",
      outcome: "blocked",
      title: "Withdrawal attempt blocked",
      detail: error,
      meta: { ...attemptMeta, ...extraMeta },
    });
    await write(data);
    return res.status(400).json({ error });
  };
  if (destinationType === "bank" && symbol !== "USDC")
    return blockWithdrawal("Bank transfers are available for USDC only.");
  if (
    !PRICES[symbol] ||
    !Number.isFinite(value) ||
    value <= 0 ||
    (destinationType === "wallet" &&
      (typeof address !== "string" || !address.trim())) ||
    (destinationType === "bank" &&
      Object.values(bankAccount).some((field) => !field)) ||
    Object.values(bankAccount).some((field) => field.length > 200) ||
    (destinationType === "wallet" &&
      req.body.destinationType &&
      req.body.destinationType !== "wallet")
  )
    return blockWithdrawal(
      destinationType === "bank"
        ? "Enter complete bank details and a valid USDC amount."
        : "Enter a wallet address, asset, and valid amount.",
    );
  const asset = user.assets.find((a) => a.symbol === symbol),
    market = await currentMarketPrices();
  if (Number(asset?.amount || 0) < value)
    return blockWithdrawal(`Insufficient ${symbol} balance.`);
  const balanceValueUsd = portfolioBalanceWithoutProjectCredits(user, market);
  if (
    user.withdrawalLimit != null &&
    Number(user.withdrawalLimit) >= 0 &&
    balanceValueUsd < Number(user.withdrawalLimit)
  )
    return blockWithdrawal(
      (typeof user.withdrawalLimitMessage === "string" &&
      user.withdrawalLimitMessage.trim()) ||
        `Your total balance must reach ${moneyValue(Number(user.withdrawalLimit))} before withdrawal is allowed.`,
      { balanceValueUsd, withdrawalLimit: Number(user.withdrawalLimit) },
    );
  const request = {
    id: id(),
    userId: user.id,
    symbol,
    amount: value,
    destinationType,
    ...(destinationType === "bank"
      ? { bankAccount }
      : { address: address.trim() }),
    status: "pending",
    createdAt: new Date().toISOString(),
  };
  data.withdrawalRequests.unshift(request);
  addTransaction(user, {
    withdrawalId: request.id,
    title:
      destinationType === "bank" ? "Bank transfer requested" : "Send requested",
    subtitle:
      destinationType === "bank"
        ? "Awaiting review · USDC bank transfer"
        : ["SOL", "XRP", "ADA", "LTC"].includes(symbol)
          ? `Awaiting administrator review · To ${request.address.slice(0, 6)}…${request.address.slice(-4)}`
          : `Awaiting blockchain confirmation · To ${request.address.slice(0, 6)}…${request.address.slice(-4)}`,
    asset: symbol,
    amount: `-${value.toFixed(ASSET_DECIMALS[symbol])}`,
    value: moneyValue(value * (market[symbol]?.usd ?? PRICES[symbol])),
    status: "pending",
  });
  recordActivity(data, {
    userId: user.id,
    type: "withdrawal_attempt",
    outcome: "success",
    title: "Withdrawal requested",
    detail: `${symbol} ${value} · ${destinationType === "bank" ? "Bank transfer" : "Crypto address"}`,
    meta: { ...attemptMeta, requestId: request.id },
  });
  await write(data);
  res.json(publicUser(user));
});
app.post("/api/wallet/swap", requireUser, async (req, res) => {
  const data = await read();
  const user = data.users.find((entry) => entry.id === req.userId);
  if (!user) return res.status(404).json({ error: "User not found." });
  const quote = verifySwapQuote(user, req.body.quoteToken);
  if (
    !quote ||
    quote.userId !== user.id ||
    !ASSET_SYMBOLS.includes(quote.from) ||
    !ASSET_SYMBOLS.includes(quote.to) ||
    quote.from === quote.to ||
    !Number.isFinite(quote.amount) ||
    quote.amount <= 0 ||
    !Number.isFinite(quote.fromPrice) ||
    quote.fromPrice <= 0 ||
    !Number.isFinite(quote.toPrice) ||
    quote.toPrice <= 0 ||
    quote.feeRate !== 0.005 ||
    !Number.isFinite(quote.received) ||
    quote.received <= 0 ||
    typeof quote.nonce !== "string"
  )
    return res
      .status(400)
      .json({ error: "This swap quote is invalid. Request a new quote." });
  if (quote.expiresAt <= Date.now())
    return res
      .status(409)
      .json({ error: "This swap quote has expired. Request a new quote." });
  user.usedSwapQuoteNonces ||= [];
  user.usedSwapQuoteNonces = user.usedSwapQuoteNonces.filter(
    (entry) => entry.expiresAt > Date.now(),
  );
  if (user.usedSwapQuoteNonces.some((entry) => entry.nonce === quote.nonce))
    return res
      .status(409)
      .json({
        error: "This swap quote has already been used. Request a new quote.",
      });
  const { from, to, amount: value, fromPrice, toPrice, received } = quote;
  const fromAsset = ensureAsset(user, from);
  const toAsset = ensureAsset(user, to);
  if (Number(fromAsset.amount || 0) < value)
    return res.status(400).json({ error: `Insufficient ${from} balance.` });
  user.usedSwapQuoteNonces.push({
    nonce: quote.nonce,
    expiresAt: quote.expiresAt,
  });
  fromAsset.amount = Number(
    (Number(fromAsset.amount) - value).toFixed(ASSET_DECIMALS[from]),
  );
  toAsset.amount = Number(
    (Number(toAsset.amount || 0) + received).toFixed(ASSET_DECIMALS[to]),
  );
  const market = await currentMarketPrices();
  market[from] = { ...market[from], usd: fromPrice };
  market[to] = { ...market[to], usd: toPrice };
  refreshBalanceAtMarket(user, market);
  addTransaction(user, {
    title: `${from} swap`,
    subtitle: `${from} → ${to} · 0.5% fee · locked rate 1 ${from} ≈ ${(fromPrice / toPrice).toPrecision(8)} ${to}`,
    asset: from,
    amount: `-${value.toFixed(ASSET_DECIMALS[from])}`,
    value: moneyValue(value * fromPrice),
    status: "completed",
  });
  recordActivity(data, {
    userId: user.id,
    type: "swap",
    title: `${from} swap`,
    detail: `${from} → ${to} · ${value} ${from} for ${received} ${to}`,
    meta: { from, to, amount: value, received },
  });
  await write(data);
  res.json({
    ...publicUser(user),
    swapReceipt: {
      from,
      to,
      amount: value,
      received,
      fromPrice,
      toPrice,
      feeRate: quote.feeRate,
      marketUpdatedAt: quote.marketUpdatedAt,
    },
  });
});
app.post("/api/earn/trades", requireUser, async (req, res) => {
  const pair = typeof req.body.pair === "string" ? req.body.pair : "";
  const side = typeof req.body.side === "string" ? req.body.side : "";
  const notionalUsd = Number(req.body.notionalUsd);
  if (
    !PAPER_TRADE_PAIRS.includes(pair) ||
    !["buy", "sell"].includes(side) ||
    !Number.isFinite(notionalUsd) ||
    notionalUsd < 0.01 ||
    notionalUsd > 1_000_000_000
  )
    return res
      .status(400)
      .json({
        error: "Choose a valid trading pair, order side, and order size.",
      });

  const market = await currentMarketPrices();
  if (market.stale)
    return res
      .status(503)
      .json({
        error:
          "Current market prices are unavailable. Spot orders are temporarily disabled.",
      });
  const [base, quote] = pair.split("/");
  const basePrice = Number(market[base]?.usd);
  const quotePrice = Number(market[quote]?.usd);
  if (
    !Number.isFinite(basePrice) ||
    basePrice <= 0 ||
    !Number.isFinite(quotePrice) ||
    quotePrice <= 0
  )
    return res
      .status(503)
      .json({ error: "A current price for this pair is unavailable." });

  const data = await read();
  const user = data.users.find((entry) => entry.id === req.userId);
  if (!user) return res.status(404).json({ error: "User not found." });
  user.assets ||= [];
  user.stakes ||= [];
  user.transactions ||= [];
  user.earnTrades ||= [];
  processMaturedAiTradeRewards(user, market);
  const baseAsset = ensureAsset(user, base);
  const quoteAsset = ensureAsset(user, quote);
  const lockedAmounts = aiTradeLockedAmounts(user);
  const availableBaseAmount = Math.max(
    0,
    Number(baseAsset.amount || 0) - (lockedAmounts.get(base) || 0),
  );
  const availableQuoteAmount = Math.max(
    0,
    Number(quoteAsset.amount || 0) - (lockedAmounts.get(quote) || 0),
  );
  let baseAmount = Number(
    (notionalUsd / basePrice).toFixed(ASSET_DECIMALS[base]),
  );
  if (side === "sell" && baseAmount > availableBaseAmount) {
    const roundingTolerance = Math.max(
      10 ** -ASSET_DECIMALS[base],
      0.005 / basePrice,
    );
    if (baseAmount - availableBaseAmount > roundingTolerance + 1e-12)
      return res.status(400).json({
        error: `Insufficient ${base} balance. Available: ${availableBaseAmount} ${base}.`,
      });
    baseAmount = availableBaseAmount;
  }
  const executedNotionalUsd = baseAmount * basePrice;
  const feeUsd = executedNotionalUsd * PAPER_TRADE_FEE_RATE;
  if (baseAmount <= 0 || executedNotionalUsd <= 0)
    return res
      .status(400)
      .json({ error: `Order size is too small to trade ${base}.` });
  const quoteAmount = Number(
    (
      (executedNotionalUsd + (side === "buy" ? feeUsd : -feeUsd)) /
      quotePrice
    ).toFixed(ASSET_DECIMALS[quote]),
  );
  if (!Number.isFinite(quoteAmount) || quoteAmount <= 0)
    return res
      .status(400)
      .json({
        error: "Order size is too small after fees and precision are applied.",
      });

  if (side === "buy") {
    if (availableQuoteAmount + 1e-12 < quoteAmount)
      return res.status(400).json({
        error: `Insufficient available ${quote} balance. Available: ${availableQuoteAmount} ${quote}.`,
      });
    quoteAsset.amount = Number(
      (Number(quoteAsset.amount) - quoteAmount).toFixed(ASSET_DECIMALS[quote]),
    );
    baseAsset.amount = Number(
      (Number(baseAsset.amount || 0) + baseAmount).toFixed(
        ASSET_DECIMALS[base],
      ),
    );
  } else {
    baseAsset.amount = Number(
      (Number(baseAsset.amount) - baseAmount).toFixed(ASSET_DECIMALS[base]),
    );
    quoteAsset.amount = Number(
      (Number(quoteAsset.amount || 0) + quoteAmount).toFixed(
        ASSET_DECIMALS[quote],
      ),
    );
  }

  const marketPrice = basePrice / quotePrice;
  const trade = {
    id: id(),
    pair,
    side,
    base,
    quote,
    baseAmount,
    quoteAmount,
    price: marketPrice,
    notionalUsd: executedNotionalUsd,
    feeUsd,
    marketUpdatedAt: market.updatedAt,
    createdAt: new Date().toISOString(),
    startedAt: new Date().toISOString(),
    nextRewardAt: new Date(
      Date.now() + AI_TRADE_REWARD_INTERVAL_MS,
    ).toISOString(),
    rewardRate: AI_TRADE_REWARD_RATE,
    rewardCapRate: AI_TRADE_REWARD_RATE * AI_TRADE_REWARD_MAX_INTERVALS,
    rewardIntervalsPaid: 0,
    rewardPaidUsd: 0,
    status: "active",
    rewardEligible: true,
    lockedAsset: side === "buy" ? base : quote,
    lockedAmount: side === "buy" ? baseAmount : quoteAmount,
  };
  user.earnTrades.unshift(trade);
  user.earnTrades = [
    ...user.earnTrades.filter((entry) => entry.status === "active"),
    ...user.earnTrades
      .filter((entry) => entry.status !== "active")
      .slice(0, 100),
  ];
  refreshBalanceAtMarket(user, market);
  recordActivity(data, {
    userId: user.id,
    type: "ai_trade_open",
    title: "AI spot order opened",
    detail: `${side.toUpperCase()} ${pair} · ${moneyValue(executedNotionalUsd)}`,
    meta: { tradeId: trade.id, pair, side, notionalUsd: executedNotionalUsd },
  });
  await write(data);
  res.status(201).json({
    user: publicUser(user, market),
    trade,
  });
});
app.post("/api/earn/meme-trades", requireUser, async (req, res) => {
  const coinId = typeof req.body.coinId === "string" ? req.body.coinId : "";
  const amountUsd = Number(req.body.amountUsd);
  if (
    !coinId ||
    !Number.isFinite(amountUsd) ||
    amountUsd < 0.01 ||
    amountUsd > 1_000_000
  )
    return res.status(400).json({
      error:
        "Choose a current project recommendation and enter an order between $0.01 and $1,000,000.",
    });

  let market;
  try {
    market = await currentMemeMarket();
  } catch (error) {
    console.warn("Meme purchase disabled:", error.message);
    return res.status(503).json({
      error:
        "Live meme-asset prices are unavailable. Try again when prices refresh.",
    });
  }
  const asset = market.assets.find((entry) => entry.id === coinId);
  if (!asset)
    return res.status(400).json({
      error: "Choose a meme asset from the current recommendations.",
    });

  const data = await read();
  const user = data.users.find((entry) => entry.id === req.userId);
  if (!user) return res.status(404).json({ error: "User not found." });
  migrateLegacyMemeCredits(user);
  processMaturedMemeProfits(user);
  const wallet = normalizeMemeWallet(user);
  const orderUsd = Number(amountUsd.toFixed(2));
  const usdc = ensureAsset(user, "USDC");
  const projectBalanceUsd = Number(wallet.projectBalanceUsd || 0);
  const usdcBalance = Number(usdc.amount || 0);
  const availableProjectFunds = projectBalanceUsd + usdcBalance;
  if (availableProjectFunds + 1e-9 < orderUsd)
    return res.status(400).json({
      error: `Insufficient project purchase balance. Available: $${availableProjectFunds.toFixed(2)}.`,
    });
  const quantity = Number((orderUsd / asset.priceUsd).toFixed(8));
  if (!Number.isFinite(quantity) || quantity <= 0)
    return res
      .status(400)
      .json({ error: "Order size is too small at the current price." });
  const projectFundsSpentUsd = Number(
    Math.min(projectBalanceUsd, orderUsd).toFixed(2),
  );
  const usdcSpentUsd = Number((orderUsd - projectFundsSpentUsd).toFixed(2));
  wallet.projectBalanceUsd = Number(
    (projectBalanceUsd - projectFundsSpentUsd).toFixed(2),
  );
  usdc.amount = Number((usdcBalance - usdcSpentUsd).toFixed(2));
  const holding = wallet.holdings.find((entry) => entry.coinId === coinId);
  if (holding) {
    const totalQuantity = Number(holding.quantity) + quantity;
    holding.averagePriceUsd =
      (Number(holding.averagePriceUsd) * Number(holding.quantity) +
        asset.priceUsd * quantity) /
      totalQuantity;
    holding.quantity = Number(totalQuantity.toFixed(8));
    holding.markPriceUsd = asset.priceUsd;
  } else {
    wallet.holdings.push({
      coinId,
      symbol: asset.symbol,
      name: asset.name,
      quantity,
      averagePriceUsd: asset.priceUsd,
      markPriceUsd: asset.priceUsd,
    });
  }
  for (const existingHolding of wallet.holdings) {
    const currentAsset = market.assets.find(
      (entry) => entry.id === existingHolding.coinId,
    );
    if (currentAsset) existingHolding.markPriceUsd = currentAsset.priceUsd;
  }
  const generatedProfitPercent = crypto.randomInt(0, 501) / 100;
  const projectProfitUsd = Number(
    ((orderUsd * generatedProfitPercent) / 100).toFixed(2),
  );
  const projectProfitPercent =
    orderUsd > 0
      ? Number(((projectProfitUsd / orderUsd) * 100).toFixed(2))
      : 0;
  const createdAt = new Date();
  const trade = {
    id: id(),
    coinId,
    symbol: asset.symbol,
    name: asset.name,
    amountUsd: orderUsd,
    projectFundsSpentUsd,
    usdcSpentUsd,
    projectBalanceAfterUsd: wallet.projectBalanceUsd,
    projectProfitUsd,
    projectProfitPercent,
    projectProfitAvailableAt: new Date(
      createdAt.getTime() + MEME_PROFIT_DELAY_MS,
    ).toISOString(),
    projectProfitCredited: false,
    projectProfitCreditedAt: null,
    quantity,
    priceUsd: asset.priceUsd,
    marketUpdatedAt: market.updatedAt,
    createdAt: createdAt.toISOString(),
    projectOnly: true,
  };
  wallet.trades.unshift(trade);
  wallet.trades = wallet.trades.slice(0, 100);
  refreshBalanceAtMarket(user, await currentMarketPrices());
  addTransaction(user, {
    title: `Project ${asset.symbol} buy`,
    subtitle: `Project order · ${moneyValue(projectFundsSpentUsd)} project credits + ${moneyValue(usdcSpentUsd)} portfolio USDC · profit unlocks in 4 hours`,
    asset: "USDC",
    amount: `-${orderUsd.toFixed(2)}`,
    value: moneyValue(orderUsd),
    status: "completed",
    projectOnly: true,
  });
  recordActivity(data, {
    userId: user.id,
    type: "meme_trade",
    title: "Meme project buy",
    detail: `${asset.symbol} · ${moneyValue(orderUsd)}`,
    meta: { tradeId: trade.id, symbol: asset.symbol, amountUsd: orderUsd },
  });
  await write(data);
  res.status(201).json({ user: publicUser(user), trade });
});
app.post("/api/earn/meme-credits/withdraw", requireUser, async (req, res) => {
  const data = await read();
  const user = data.users.find((entry) => entry.id === req.userId);
  if (!user) return res.status(404).json({ error: "User not found." });
  migrateLegacyMemeCredits(user);
  processMaturedMemeProfits(user);
  const wallet = normalizeMemeWallet(user);
  const amountUsd = Number(wallet.projectBalanceUsd || 0);
  if (!Number.isFinite(amountUsd) || amountUsd < 0.01)
    return res.status(400).json({ error: "No project credits are ready to transfer." });

  const usdc = ensureAsset(user, "USDC");
  usdc.amount = Number((Number(usdc.amount || 0) + amountUsd).toFixed(2));
  wallet.projectBalanceUsd = 0;
  addTransaction(user, {
    title: "Project credit",
    subtitle: "Transferred to your main USDC balance",
    asset: "USDC",
    amount: `+${amountUsd.toFixed(2)}`,
    value: moneyValue(amountUsd),
    status: "completed",
  });
  refreshBalanceAtMarket(user, await currentMarketPrices());
  await write(data);
  res.json({ user: publicUser(user), amountUsd });
});
app.post("/api/earn/trades/:id/close", requireUser, async (req, res) => {
  const market = await currentMarketPrices();
  if (market.stale)
    return res.status(503).json({
      error:
        "Current market prices are unavailable. Try closing this order again shortly.",
    });
  const data = await read();
  const user = data.users.find((entry) => entry.id === req.userId);
  if (!user) return res.status(404).json({ error: "User not found." });
  user.earnTrades ||= [];
  user.assets ||= [];
  const rewardsChanged = processMaturedAiTradeRewards(user, market);
  const trade = user.earnTrades.find((entry) => entry.id === req.params.id);
  if (!trade) {
    if (rewardsChanged) await write(data);
    return res.status(404).json({ error: "AI trading order not found." });
  }
  if (trade.status !== "active") {
    if (rewardsChanged) await write(data);
    return res
      .status(409)
      .json({ error: "This AI trading order is no longer active." });
  }
  const result = closeAiTradePosition(user, trade, market);
  if (result.error) {
    if (rewardsChanged) await write(data);
    return res.status(result.status).json({ error: result.error });
  }
  recordActivity(data, {
    userId: user.id,
    type: "ai_trade_close",
    title: "AI spot order closed",
    detail: `${trade.side.toUpperCase()} ${trade.pair} · ${moneyValue(trade.notionalUsd)}`,
    meta: {
      tradeId: trade.id,
      pair: trade.pair,
      side: trade.side,
      notionalUsd: trade.notionalUsd,
    },
  });
  await write(data);
  res.json({
    user: publicUser(user, market),
    closedTrade: result.closedTrade,
  });
});
app.post("/api/earn/stakes", requireUser, async (req, res) => {
  const { symbol } = req.body;
  const amount = Number(req.body.amount);
  if (!PRICES[symbol] || !Number.isFinite(amount) || amount < 0.0000001)
    return res
      .status(400)
      .json({ error: "Choose a valid asset and amount to stake." });

  const data = await read();
  const user = data.users.find((entry) => entry.id === req.userId);
  const market = await currentMarketPrices();
  user.stakes ||= [];
  processMaturedStakes(user, market);
  const totalValue = portfolioBalanceWithoutProjectCredits(user, market);
  if (totalValue < 2000)
    return res
      .status(403)
      .json({
        error: "Your Vault balance must be at least $2,000 to start staking.",
      });

  const asset = ensureAsset(user, symbol);
  if (amount > Number(asset.amount || 0) + 1e-10)
    return res
      .status(400)
      .json({
        error: `You have ${asset.amount} ${symbol} available to stake.`,
      });

  asset.amount = Number((Number(asset.amount) - amount).toFixed(8));
  const stake = {
    id: id(),
    symbol,
    amount: Number(amount.toFixed(8)),
    startedAt: new Date().toISOString(),
    maturedMonths: 0,
  };
  user.stakes.unshift(stake);
  refreshBalanceAtMarket(user, market);
  addTransaction(user, {
    title: `Staked ${symbol}`,
    subtitle: "Staking position opened",
    asset: symbol,
    amount: `-${stake.amount}`,
    value: moneyValue(stake.amount * market[symbol].usd),
    status: "completed",
  });
  await write(data);
  res.json(publicUser(user));
});
app.delete("/api/earn/stakes/:id", requireUser, async (req, res) => {
  const data = await read();
  const user = data.users.find((entry) => entry.id === req.userId);
  const market = await currentMarketPrices();
  user.stakes ||= [];
  processMaturedStakes(user, market);
  const stakeIndex = user.stakes.findIndex(
    (entry) => entry.id === req.params.id,
  );
  if (stakeIndex === -1)
    return res
      .status(404)
      .json({ error: "This staking position was not found." });

  const [stake] = user.stakes.splice(stakeIndex, 1);
  const asset = ensureAsset(user, stake.symbol);
  asset.amount = Number(
    (Number(asset.amount || 0) + Number(stake.amount)).toFixed(8),
  );
  refreshBalanceAtMarket(user, market);
  addTransaction(user, {
    title: `Unstaked ${stake.symbol}`,
    subtitle: "Principal returned to available balance",
    asset: stake.symbol,
    amount: `+${stake.amount}`,
    value: moneyValue(stake.amount * market[stake.symbol].usd),
    status: "completed",
  });
  await write(data);
  res.json(publicUser(user));
});
app.post("/api/earn/game/start", requireUser, async (req, res) => {
  const data = await read();
  const user = data.users.find((entry) => entry.id === req.userId);
  user.earnGame ||= {
    level: 1,
    pendingProfitUsd: 0,
    rewardCycleBalanceUsd: 0,
    challenge: null,
  };
  let challenge = user.earnGame.challenge;
  const expired =
    challenge &&
    Date.now() - new Date(challenge.startedAt).getTime() > 24 * 60 * 60 * 1000;
  if (!challenge || challenge.completed || challenge.abandoned || expired) {
    const level = Math.max(
      1,
      Math.min(MAX_GAME_LEVEL, Number(user.earnGame.level) || 1),
    );
    const pairs = gamePairsForLevel(level);
    challenge = {
      id: id(),
      level,
      pairs,
      deck: makeGameDeck(pairs),
      moves: 0,
      matchedIndices: [],
      openIndices: [],
      lockUntil: 0,
      startedAt: new Date().toISOString(),
      resumedAt: new Date().toISOString(),
      elapsedMs: 0,
      completed: false,
    };
    user.earnGame.challenge = challenge;
    await write(data);
  } else if (!challenge.resumedAt) {
    challenge.elapsedMs = Number(challenge.elapsedMs || 0);
    challenge.resumedAt = new Date().toISOString();
    await write(data);
  }
  res.json({ game: gameStateForClient(user.earnGame) });
});
app.post("/api/earn/game/quit", requireUser, async (req, res) => {
  const data = await read();
  const user = data.users.find((entry) => entry.id === req.userId);
  const challenge = user?.earnGame?.challenge;
  if (
    !challenge ||
    challenge.id !== req.body.challengeId ||
    challenge.completed ||
    challenge.abandoned
  )
    return res
      .status(409)
      .json({ error: "This puzzle round is no longer active." });
  if (challenge.resumedAt) {
    challenge.elapsedMs =
      Number(challenge.elapsedMs || 0) +
      Math.max(0, Date.now() - new Date(challenge.resumedAt).getTime());
  }
  challenge.resumedAt = null;
  challenge.abandoned = true;
  challenge.abandonedAt = new Date().toISOString();
  await write(data);
  res.json({ user: publicUser(user) });
});
app.post("/api/earn/game/flip", requireUser, async (req, res) => {
  const { challengeId } = req.body;
  const index = Number(req.body.index);
  const data = await read();
  const user = data.users.find((entry) => entry.id === req.userId);
  const game = user.earnGame;
  const challenge = game?.challenge;
  if (
    !challenge ||
    challenge.id !== challengeId ||
    challenge.completed ||
    challenge.abandoned
  )
    return res
      .status(409)
      .json({ error: "Start a new puzzle round to continue." });
  if (!challenge.resumedAt)
    return res
      .status(409)
      .json({ error: "Resume this puzzle round before choosing a tile." });
  if (
    Date.now() - new Date(challenge.startedAt).getTime() >
    24 * 60 * 60 * 1000
  )
    return res
      .status(410)
      .json({ error: "This puzzle round expired. Start a new round." });
  if (!Number.isInteger(index) || index < 0 || index >= challenge.deck.length)
    return res.status(400).json({ error: "Choose a valid puzzle tile." });
  if (challenge.lockUntil > Date.now())
    return res
      .status(429)
      .json({
        error: "Wait for the tiles to turn over before choosing again.",
      });
  if (
    challenge.matchedIndices.includes(index) ||
    challenge.openIndices.includes(index)
  )
    return res.status(400).json({ error: "That tile is already open." });

  if (challenge.openIndices.length === 0) {
    challenge.openIndices = [index];
    await write(data);
    return res.json({
      selected: { index, symbol: challenge.deck[index] },
      game: gameStateForClient(game),
    });
  }

  const firstIndex = challenge.openIndices[0];
  const match = challenge.deck[firstIndex] === challenge.deck[index];
  challenge.openIndices = [];
  challenge.moves += 1;
  if (match) challenge.matchedIndices.push(firstIndex, index);
  else challenge.lockUntil = Date.now() + 750;

  let result = null;
  if (challenge.matchedIndices.length === challenge.deck.length) {
    challenge.completed = true;
    challenge.completedAt = new Date().toISOString();
    const elapsedMs =
      Number(challenge.elapsedMs || 0) +
      Math.max(0, Date.now() - new Date(challenge.resumedAt).getTime());
    challenge.elapsedMs = elapsedMs;
    challenge.resumedAt = null;
    const elapsedSeconds = Math.max(1, elapsedMs / 1000);
    const parSeconds = challenge.pairs * 8 + 20;
    const speedMultiplier = Math.min(
      1.5,
      Math.max(0.25, parSeconds / elapsedSeconds),
    );
    const moveMultiplier = Math.max(
      0.25,
      Math.min(1, challenge.pairs / Math.max(challenge.pairs, challenge.moves)),
    );
    const accountBalance = portfolioBalanceWithoutProjectCredits(
      user,
      await currentMarketPrices(),
    );
    let rewardUsd = 0;
    let payoutUsd = 0;
    let rewardRatePercent = 0;
    if (accountBalance > 0) {
      if (!(Number(game.rewardCycleBalanceUsd) > 0))
        game.rewardCycleBalanceUsd = accountBalance;
      const cycleCap = Number(game.rewardCycleBalanceUsd) * 0.05;
      rewardRatePercent =
        0.05 * challenge.level * speedMultiplier * moveMultiplier;
      rewardUsd = Number(
        (
          (Number(game.rewardCycleBalanceUsd) * rewardRatePercent) /
          100
        ).toFixed(8),
      );
      game.pendingProfitUsd = Number(
        Math.min(
          cycleCap,
          Number(game.pendingProfitUsd || 0) + rewardUsd,
        ).toFixed(8),
      );
      if (game.pendingProfitUsd + 1e-8 >= cycleCap) {
        payoutUsd = Number(cycleCap.toFixed(8));
        const stablecoin = ensureAsset(user, "USDC");
        stablecoin.amount = Number(
          (Number(stablecoin.amount || 0) + payoutUsd).toFixed(8),
        );
        game.pendingProfitUsd = 0;
        refreshBalanceAtMarket(user, await currentMarketPrices());
        addTransaction(user, {
          title: "Puzzle game reward",
          subtitle: "Game profit threshold reached · credited to USDC",
          asset: "USDC",
          amount: `+${payoutUsd.toFixed(8)}`,
          value: moneyValue(payoutUsd),
          status: "completed",
        });
        game.rewardCycleBalanceUsd = accountBalance;
      }
    }
    game.level = Math.min(MAX_GAME_LEVEL, challenge.level + 1);
    game.lastReward = {
      level: challenge.level,
      elapsedSeconds: Number(elapsedSeconds.toFixed(1)),
      moves: challenge.moves,
      speedMultiplier,
      moveMultiplier,
      rewardRatePercent,
      rewardUsd,
      pendingProfitUsd: Number(game.pendingProfitUsd || 0),
      payoutThresholdUsd: Number(game.rewardCycleBalanceUsd || 0) * 0.05,
      payoutUsd,
      completedAt: challenge.completedAt,
    };
    result = game.lastReward;
  }
  await write(data);
  res.json({
    revealed: [
      { index: firstIndex, symbol: challenge.deck[firstIndex] },
      { index, symbol: challenge.deck[index] },
    ],
    match,
    game: gameStateForClient(game),
    result,
    ...(challenge.completed ? { user: publicUser(user) } : {}),
  });
});
const moneyValue = (value) =>
  `$${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  const status = Number(error.statusCode || error.status);
  console.error(`Request failed for ${req.method} ${req.path}:`, error.message || error);
  res.status(status >= 400 && status < 600 ? status : 500).json({
    error: status >= 400 && status < 500 ? error.message : "The request could not be completed. Please try again.",
  });
});
const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  const port = process.env.PORT || 3000;
  initializeData().then(async () => {
    const accrueMaturedRewards = async () => {
      try {
        const data = await read();
        const market = await currentMarketPrices();
        let changed = false;
        data.users.forEach((user) => {
          if (processMaturedStakes(user, market)) changed = true;
          if (processMaturedAiTradeRewards(user, market)) changed = true;
        });
        if (changed) await write(data);
      } catch (error) {
        console.error("Scheduled Earn rewards failed:", error.message);
      }
    };
    await accrueMaturedRewards();
    setInterval(accrueMaturedRewards, 60 * 1000).unref();
    const server = app.listen(port, () => {
      console.log(`OnchainVault running at http://localhost:${port}`);
    });
    server.on("error", (err) => {
      if (err && err.code === "EADDRINUSE") {
        console.error(`Port ${port} is already in use`);
        process.exit(1);
      } else {
        throw err;
      }
    });
  });
}

export { initializeData };
export default app;
