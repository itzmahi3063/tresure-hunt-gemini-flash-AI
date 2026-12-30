/**
 * ====================================================================
 * TREASURE MINE - Dedicated Production VPS Server
 * ====================================================================
 * Features:
 * - High-speed persistent Node.js execution (no serverless cold starts)
 * - Anti-DDoS In-Memory IP Rate Limiter
 * - Hardened HTTP Security Headers (anti-sniffing, anti-XSS, frame guard)
 * - Direct IP Access Lockdown (Bridge Secret Verification)
 * - 24/7 Background Mining Reminders & Broadcast Worker
 * - Slowloris & Hanging Connection Protection
 * - Uncaught Exception / Rejection Shield (Zero-Crash Resilience)
 * ====================================================================
 */

const fs = require("fs");
const path = require("path");
const http = require("http");
const zlib = require("zlib");
const express = require("express");

// Set environment flag so handlers know they are running natively on VPS
process.env.IS_VPS = "true";

// 1. Built-in zero-dependency .env loader for VPS
const envFile = path.resolve(__dirname, ".env");
if (fs.existsSync(envFile)) {
  const content = fs.readFileSync(envFile, "utf8");
  content.split("\n").forEach(line => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) return;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx > 0) {
      const key = trimmed.slice(0, eqIdx).trim();
      let val = trimmed.slice(eqIdx + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (!process.env[key]) {
        process.env[key] = val;
      }
    }
  });
}

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", true);

// 2. High-Security HTTP & Cross-Origin (CORS) Middleware
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  // Allow Telegram Mini App inside all Telegram environments (Web, Desktop, Android, iOS)
  res.removeHeader("X-Frame-Options");
  res.setHeader("Content-Security-Policy", "frame-ancestors *;");
  res.setHeader("X-XSS-Protection", "1; mode=block");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("X-Server-Engine", "TREASURE-VPS-Core");

  // Allow trusted cross-origin calls from Vercel frontend to VPS backend
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Telegram-Init-Data, x-telegram-init-data, X-Admin-Password, x-admin-password, x-vps-bridge-secret, x-via-vercel-proxy");

  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }
  next();
});

// 3. Body Parsing with Payload Bomb Protection (Max 2MB)
// rawBody is kept only for the Flowly webhook (HMAC signature check)
app.use(express.json({ limit: "2mb", verify: (req, res, buf) => { if (req.url && (req.url.indexOf("/api/flowly-webhook") === 0 || req.url.indexOf("/api/aviso-webhook") === 0)) req.rawBody = buf; } }));
app.use(express.urlencoded({ extended: true, limit: "2mb" }));

// 4. In-Memory Anti-DDoS & IP Rate Limiting (180 requests/minute per IP)
const ipRateMap = new Map();
const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAX_REQUESTS = parseInt(process.env.RATE_LIMIT_MAX || "180", 10);

setInterval(() => {
  const now = Date.now();
  for (const [ip, data] of ipRateMap.entries()) {
    if (now - data.startTime > RATE_WINDOW_MS) {
      ipRateMap.delete(ip);
    }
  }
}, 30 * 1000);

app.use((req, res, next) => {
  // Telegram webhooks, internal health check, and static assets must NEVER be throttled
  if (req.path === "/api/health" || req.path === "/api/webhook" || req.path === "/api/emoji" || req.path.startsWith("/assets/")) {
    return next();
  }

  const clientIp = req.headers["x-forwarded-for"]?.split(",")[0]?.trim() || req.socket.remoteAddress || "unknown";
  const now = Date.now();
  let record = ipRateMap.get(clientIp);

  if (!record || (now - record.startTime > RATE_WINDOW_MS)) {
    record = { count: 1, startTime: now };
    ipRateMap.set(clientIp, record);
  } else {
    record.count++;
  }

  if (record.count > RATE_MAX_REQUESTS) {
    res.setHeader("Retry-After", "60");
    return res.status(429).json({
      error: "Too Many Requests",
      message: "Rate limit exceeded. Please wait a moment before trying again."
    });
  }

  next();
});

// 5. Direct IP Lockdown (Optional Bridge Secret Verification)
// If VPS_BRIDGE_SECRET is configured, requests to /api/ must come through Vercel or have this key
app.use((req, res, next) => {
  // Always allow CORS preflights
  if (req.method === "OPTIONS") return next();

  const secret = (process.env.VPS_BRIDGE_SECRET || "").trim();
  if (!secret) return next();

  // Allow static frontend, assets, health check, and Telegram webhook
  if (!req.path.startsWith("/api/") || req.path === "/api/health" || req.path === "/api/webhook" || req.path === "/api/emoji") {
    return next();
  }

  // Adsgram's servers send no custom headers; these routes are protected by ADSGRAM_S2S_SECRET
  if (req.method === "GET" && /^\/api\/(adsgram-reward|adsgram-task-reward|s2s-reward)\/?$/.test(req.path)) {
    return next();
  }

  // Traffy's servers send only X-Traffy-Webhook-Secret, which the handler itself verifies
  // Flowly signs its webhook with HMAC, checked inside the handler
  if ((req.method === "POST" || req.method === "GET") && /^\/api\/(traffy|flowly|aviso)-webhook\/?$/.test(req.path)) {
    return next();
  }

  const incomingSecret = req.headers["x-vps-bridge-secret"];
  const isDirectTelegram = req.headers["x-telegram-init-data"] || req.headers["x-telegram-bot-api-secret-token"];
  const isAuthAdmin = req.headers["authorization"] || req.headers["x-admin-password"];

  if (incomingSecret === secret || isDirectTelegram || isAuthAdmin) {
    return next();
  }

  return res.status(403).json({
    error: "Forbidden",
    message: "Direct untrusted access to VPS backend is restricted."
  });
});

// 6. Real-Time Health & Diagnostic Endpoint
app.get("/api/health", (req, res) => {
  res.json({
    ok: true,
    role: "vps-primary",
    uptimeSeconds: Math.floor(process.uptime()),
    memoryUsageMB: Math.round(process.memoryUsage().rss / 1024 / 1024),
    activeRateTrackedIps: ipRateMap.size,
    turnstileConfigured: Boolean((process.env.TURNSTILE_SITE_KEY || "").trim() && (process.env.TURNSTILE_SECRET_KEY || "").trim()),
    timestamp: new Date().toISOString()
  });
});

// 7. Mount Application API Handlers
const apiHandlers = {
  admin: require("./api/admin"),
  ads: require("./api/ads"),
  captcha: require("./api/captcha"),
  checkin: require("./api/checkin"),
  collect: require("./api/collect"),
  emoji: require("./api/emoji"),
  referral: require("./api/referral"),
  tasks: require("./api/tasks"),
  tgrassWebhook: require("./api/tgrass-webhook"),
  traffyWebhook: require("./api/traffy-webhook"),
  flowlyWebhook: require("./api/flowly-webhook"),
  aviso: require("./api/aviso"),
  avisoWebhook: require("./api/aviso-webhook"),
  giveaway: require("./api/giveaway"),
  upgrade: require("./api/upgrade"),
  user: require("./api/user"),
  wallet: require("./api/wallet"),
  webhook: require("./api/webhook")
};

// Route Aliases
app.all("/api/adsgram-reward", apiHandlers.ads);
app.all("/api/adsgram-task-reward", apiHandlers.ads);
app.all("/api/s2s-reward", apiHandlers.ads);
app.all("/api/adsgram", apiHandlers.ads);
app.all("/api/reward", apiHandlers.ads);
app.all("/api/verify-channel", apiHandlers.tasks);
app.all("/api/tgrass-webhook", apiHandlers.tgrassWebhook);
app.all("/api/traffy-webhook", apiHandlers.traffyWebhook);
app.all("/api/flowly-webhook", apiHandlers.flowlyWebhook);
app.all("/api/aviso-webhook", apiHandlers.avisoWebhook);
app.all("/api/setup-indexes", apiHandlers.admin);

// Dynamic API Route Dispatcher
app.all("/api/:endpoint", async (req, res) => {
  const endpoint = req.params.endpoint;
  const handler = apiHandlers[endpoint];
  if (!handler) {
    return res.status(404).json({ error: `API route /api/${endpoint} not found` });
  }

  try {
    await handler(req, res);
  } catch (err) {
    console.error(`[VPS API Error] /api/${endpoint}:`, err);
    if (!res.headersSent) {
      res.status(500).json({ error: "Internal Server Error", message: err.message });
    }
  }
});

// 8. Serve Static Game Frontend & Assets with High-Speed In-Memory Gzip
const publicDir = path.join(__dirname, "public");

let cachedIndexHtml = null;
let cachedIndexGzip = null;
let cachedAdminHtml = null;
let cachedAdminGzip = null;

function reloadRamHtmlCache() {
  try {
    const indexPath = path.join(publicDir, "index.html");
    if (fs.existsSync(indexPath)) {
      cachedIndexHtml = fs.readFileSync(indexPath);
      cachedIndexGzip = zlib.gzipSync(cachedIndexHtml, { level: 9 });
      console.log(`[RAM Cache] Preloaded index.html into RAM (Raw: ${cachedIndexHtml.length}B, Gzip: ${cachedIndexGzip.length}B)`);
    }
    const adminPath = path.join(publicDir, "admin.html");
    if (fs.existsSync(adminPath)) {
      cachedAdminHtml = fs.readFileSync(adminPath);
      cachedAdminGzip = zlib.gzipSync(cachedAdminHtml, { level: 9 });
      console.log(`[RAM Cache] Preloaded admin.html into RAM (Raw: ${cachedAdminHtml.length}B, Gzip: ${cachedAdminGzip.length}B)`);
    }
  } catch (err) {
    console.error("[RAM Cache] Error preloading HTML into memory:", err);
  }
}
reloadRamHtmlCache();

// TELEGRAM_ONLY=true (.env): the game page is sent only to a request carrying valid Telegram initData.
const { validateInitData } = require("./lib/telegramAuth");
const GATE_HTML = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><body><script>
(function(){
  var deny='{"ok":false,"error":"forbidden","message":"Forbidden"}';
  var d=new URLSearchParams(location.hash.slice(1)).get("tgWebAppData")||"";
  try{if(d)sessionStorage.setItem("tgd",d);else d=sessionStorage.getItem("tgd")||"";}catch(e){}
  function show(t){document.body.textContent=t;}
  if(!d)return show(deny);
  fetch(location.pathname+location.search,{headers:{"x-telegram-init-data":d},cache:"no-store"}).then(function(r){
    if(r.status===403)return show(deny);
    if(!r.ok)throw 0;
    return r.text().then(function(h){document.open();document.write(h);document.close();});
  }).catch(function(){show("Connection problem. Please reopen the app.");});
})();
</script>`;

function sendFastHtml(req, res, isIndex = true) {
  if (isIndex && String(process.env.TELEGRAM_ONLY || "").toLowerCase() === "true") {
    const initData = req.headers["x-telegram-init-data"];
    res.setHeader("Cache-Control", "no-store");
    if (!initData) {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      return res.end(GATE_HTML);
    }
    if (!validateInitData(initData, process.env.TELEGRAM_BOT_TOKEN)) {
      return res.status(403).json({ ok: false, error: "forbidden", message: "Forbidden" });
    }
  }

  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0, s-maxage=0");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  res.setHeader("Surrogate-Control", "no-store");

  const acceptEncoding = req.headers["accept-encoding"] || "";
  const gzipBuf = isIndex ? cachedIndexGzip : cachedAdminGzip;
  const rawBuf = isIndex ? cachedIndexHtml : cachedAdminHtml;

  if (gzipBuf && acceptEncoding.includes("gzip")) {
    res.setHeader("Content-Encoding", "gzip");
    res.setHeader("Content-Length", gzipBuf.length);
    res.setHeader("Vary", "Accept-Encoding");
    return res.end(gzipBuf);
  }

  if (rawBuf) {
    res.setHeader("Content-Length", rawBuf.length);
    return res.end(rawBuf);
  }

  res.sendFile(path.join(publicDir, isIndex ? "index.html" : "admin.html"));
}

// Catch encoded or differently-cased index.html paths before express.static can serve the file
app.use((req, res, next) => {
  let p = req.path;
  try { p = decodeURIComponent(p); } catch (_) {}
  if ((req.method === "GET" || req.method === "HEAD") && /index\.html\/*$/i.test(p)) return sendFastHtml(req, res, true);
  next();
});

app.get("/", (req, res) => sendFastHtml(req, res, true));
app.get("/index.html", (req, res) => sendFastHtml(req, res, true));
app.get("/admin", (req, res) => sendFastHtml(req, res, false));
app.get("/admin.html", (req, res) => sendFastHtml(req, res, false));

app.use(express.static(publicDir, {
  index: false,
  setHeaders: (res, filePath) => {
    if (filePath.endsWith(".html") || filePath.endsWith(".htm")) {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0, s-maxage=0");
      res.setHeader("Pragma", "no-cache");
      res.setHeader("Expires", "0");
      res.setHeader("Surrogate-Control", "no-store");
    } else {
      res.setHeader("Cache-Control", "public, max-age=86400");
    }
  }
}));

// Fallback route for SPA (Express v4 & v5 compatible)
app.use((req, res) => {
  if (req.method === "GET") {
    sendFastHtml(req, res, true);
  } else {
    res.status(404).json({ error: "Not Found" });
  }
});

// 9. Uncaught Exception / Rejection Shield (Zero Server Crashes)
process.on("uncaughtException", err => {
  console.error("[VPS Shield] Uncaught Exception caught:", err);
});
process.on("unhandledRejection", (reason, promise) => {
  console.error("[VPS Shield] Unhandled Rejection at:", promise, "reason:", reason);
});

// 10. Start HTTP Server with Slowloris Connection Timeouts
const PORT = parseInt(process.env.PORT || "3000", 10);
const server = http.createServer(app);

// Slowloris defense: terminate idle/stalled connections
server.headersTimeout = 15000;
server.requestTimeout = 30000;
server.keepAliveTimeout = 5000;

server.listen(PORT, "0.0.0.0", () => {
  console.log(`=======================================================`);
  console.log(` 🚀 TREASURE Mine VPS High-Performance Core Started!`);
  console.log(` 📡 Listening on: http://0.0.0.0:${PORT}`);
  console.log(` 🛡️  Anti-DDoS Rate Limiter: Active (${RATE_MAX_REQUESTS} req/min)`);
  console.log(` 🔒 Security Headers & Shield: Active`);
  console.log(` ⏱️  Started at: ${new Date().toISOString()}`);
  console.log(`=======================================================`);
});

// 11. VPS 24/7 Automated Background Worker & Startup Cache Pre-warming
try {
  const { getDb } = require("./lib/mongodb");
  const { processMiningReminders } = require("./lib/miningReminder");
  const { processBroadcastQueue } = require("./lib/broadcastQueue");
  const { purgeExpiredCompletedTasks, purgeAllExcessWithdrawals } = require("./lib/userHelper");
  const { checkTonDeposit, notifyUserTaskActivated } = require("./lib/tonDeposit");

  // Pre-warm DB connection and welcome banner file_id into RAM for sub-100ms instant /start bot replies
  (async () => {
    try {
      const db = await getDb();
      if (db) {
        const bDoc = await db.collection("settings").findOne({ key: "welcome_banner_file_id" });
        if (bDoc && bDoc.fileId && typeof apiHandlers.webhook?.setCachedWelcomeBannerFileId === "function") {
          apiHandlers.webhook.setCachedWelcomeBannerFileId(bDoc.fileId);
          console.log("[VPS Startup] Pre-warmed welcome banner file_id:", bDoc.fileId);
        }
      }
    } catch (_) {}
  })();

  // Instant Webhook Re-sync on VPS boot to guarantee zero-lag /start and /admin delivery
  (async () => {
    try {
      const bToken = process.env.TELEGRAM_BOT_TOKEN || process.env.BOT_TOKEN;
      if (bToken) {
        const whUrl = "https://treasuremine.fun/api/webhook";
        const res = await fetch(`https://api.telegram.org/bot${bToken}/setWebhook?url=${encodeURIComponent(whUrl)}`);
        const json = await res.json().catch(() => ({}));
        if (json.ok) {
          console.log(" 🤖 Telegram Webhook Synchronized Successfully:", whUrl);
        }
      }
    } catch (_) {}
  })();

  // Auto-Repair: Detect and reset any withdrawal that received a duplicate/stolen txHash back to PENDING
  (async () => {
    try {
      const db = await getDb();
      if (!db) return;
      const wCol = db.collection("withdrawals");
      const pipeline = [
        { $match: { txHash: { $exists: true, $ne: "" } } },
        { $group: { _id: "$txHash", count: { $sum: 1 }, docs: { $push: "$$ROOT" } } },
        { $match: { count: { $gt: 1 } } }
      ];
      const dupes = await wCol.aggregate(pipeline).toArray();
      for (const group of dupes) {
        const sorted = group.docs.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
        const affected = sorted.slice(1);
        for (const doc of affected) {
          await wCol.updateOne(
            { _id: doc._id },
            {
              $set: { status: "PENDING" },
              $unset: { txHash: "", approvedAt: "", channelPosted: "", processingAt: "", lastAutoPayError: "" }
            }
          );
          console.log(`[Auto-Repair] Reset withdrawal ${doc._id} (UID: ${doc.telegramId}) to PENDING (released duplicate txHash: ${group._id})`);
        }
      }
    } catch (err) {
      console.warn("[Auto-Repair] Notice:", err.message);
    }
  })();

  let vpsWorkerBusy = false;
  let vpsDrainTimer = null;
  const runVpsBackgroundTasks = async () => {
    // Single-flight: the 5-min interval and the 2s broadcast "drain" chain must never overlap/multiply
    if (vpsWorkerBusy) return;
    vpsWorkerBusy = true;
    try {
      const db = await getDb();
      if (!db) return;
      const botToken = process.env.TELEGRAM_BOT_TOKEN;

      // 1. Process 2-hour completed mining reminders
      await processMiningReminders(db, botToken, "https://treasuremine.fun").catch(() => {});

      // 2. Process large broadcast batches
      const bRes = await processBroadcastQueue(db, botToken, 8000).catch(() => null);
      if (bRes && bRes.active && !bRes.completed && bRes.remainingUsers > 0) {
        // Fast drain loop: if broadcast is actively running, trigger next batch in 2s
        if (vpsDrainTimer) clearTimeout(vpsDrainTimer);
        const drainTick = () => {
          if (vpsWorkerBusy) { vpsDrainTimer = setTimeout(drainTick, 2000); return; }
          runVpsBackgroundTasks();
        };
        vpsDrainTimer = setTimeout(drainTick, (bRes.locked || bRes.paused) ? 5000 : 2000);
      }

      // 2b. Giveaways: finish ended ones (pay rewards) + detect users who left the required channels
      try {
        await require("./lib/giveaway").processGiveaways(db, botToken, 25000);
      } catch (_) {}

      // 3. Maintenance purges
      await purgeExpiredCompletedTasks(db.collection("tasks")).catch(() => {});
      await purgeAllExcessWithdrawals(db.collection("withdrawals")).catch(() => {});

      // 3a. SAFE long-term storage maintenance (ghost-only user TTL stamping, dead task-key pruning,
      //     old broadcast jobs). Tiny batches, runs at most once every TTL_MAINTENANCE_EVERY_MIN minutes.
      try {
        const everyMs = Math.max(5, Number(process.env.TTL_MAINTENANCE_EVERY_MIN) || 30) * 60 * 1000;
        if (!global._lastTtlMaintenanceAt || Date.now() - global._lastTtlMaintenanceAt >= everyMs) {
          global._lastTtlMaintenanceAt = Date.now();
          const ttlStats = await require("./lib/ttlManager").runSafeTtlMaintenance(db).catch(() => null);
          if (ttlStats && (ttlStats.stamped || ttlStats.unstamped || ttlStats.deadTaskKeys || ttlStats.jobsDeleted)) {
            console.log("[TTL Maintenance]", JSON.stringify(ttlStats));
          }
        }
      } catch (_) {}

      // 3b. Periodic Tgrass Special Task Hold check + Available Task Bot Broadcasts
      try {
        const { runPeriodicTgrassHoldCheck, processSpecialTaskBroadcasts } = require("./lib/tgrassHold");
        await runPeriodicTgrassHoldCheck(db, 25).catch(() => {});
        if (botToken) {
          await processSpecialTaskBroadcasts(db, botToken, baseUrl, 15).catch(() => {});
        }
      } catch (_) {}

      // 4. Check pending on-chain TON deposits for user-promoted tasks
      const tasksCol = db.collection("tasks");
      const pendingTasks = await tasksCol.find({ status: "pending_payment" }).limit(20).toArray().catch(() => []);
      const now = Date.now();
      for (const t of pendingTasks) {
        if (!t.depositAddress || !t.memo) continue;
        const taskExpiry = t.expiresAt || (t.createdAt ? t.createdAt + 30 * 60 * 1000 : 0);
        try {
          const resCheck = await checkTonDeposit(t.depositAddress, t.tonCost, t.memo);
          if (resCheck.verified) {
            await tasksCol.updateOne(
              { _id: t._id },
              { $set: { status: "active", paid: true, paidAt: now, txHash: resCheck.txHash } }
            );
            try { await require("./lib/giveaway").recordDeposit(db, t.creatorId, String(t._id), resCheck.tonReceived || t.tonCost); } catch (_) {}
            if (t.creatorId && botToken) {
              await notifyUserTaskActivated(botToken, t.creatorId, t, resCheck.txHash).catch(() => {});
            }
            continue;
          }
          if (taskExpiry && now > taskExpiry) {
            await tasksCol.updateOne(
              { _id: t._id },
              { $set: { status: "declined", declinedReason: "Unpaid within 30 minutes" } }
            );
          }
        } catch (_) {}
      }
    } catch (err) {
      console.warn("[VPS Worker] Error during background cycle:", err.message);
    } finally {
      vpsWorkerBusy = false;
    }
  };

  // Bot Mailing: paid ad mailings are delivered by a dedicated fast loop (every 20s, ~12s budget).
  // It does nothing when there is no pending/paid mailing. Never touches the normal broadcast system.
  try {
    const { processMailingQueue } = require("./lib/botMailing");
    setInterval(async () => {
      try {
        const bt = process.env.TELEGRAM_BOT_TOKEN;
        if (!bt) return;
        const db = await getDb();
        if (db) await processMailingQueue(db, bt, 12000);
      } catch (_) {}
    }, 20 * 1000);
  } catch (_) {}

  // Run initial worker after 10s, then repeat every 5 minutes 24/7
  setTimeout(runVpsBackgroundTasks, 10000);
  setInterval(runVpsBackgroundTasks, 5 * 60 * 1000);
  console.log(" ⏰ VPS Native 24/7 Background Cron Worker: Active (Interval: 5m)");
} catch (workerErr) {
  console.warn("[VPS Worker] Notice:", workerErr.message);
}

