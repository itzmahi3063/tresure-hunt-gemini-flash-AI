const { withVpsFallback } = require("../lib/vpsBridge");
const { getDb } = require("../lib/mongodb");
const { validateInitData } = require("../lib/telegramAuth");
const { findOrCreateUser } = require("../lib/userHelper");
const { checkVelocityLimit } = require("../lib/velocityLimiter");
const gw = require("../lib/giveaway");

module.exports = withVpsFallback(async (req, res) => {
  const botToken = (process.env.TELEGRAM_BOT_TOKEN || process.env.BOT_TOKEN || "").trim();
  if (!botToken) {
    res.status(500).json({ error: "TELEGRAM_BOT_TOKEN is not configured" });
    return;
  }
  const q = req.query || {};
  const body = req.body || {};
  const action = String(q.action || body.action || "status");

  // ---- Cron trigger (cron-job.org or similar): finishes ended giveaways + checks channel leavers.
  if (action === "cron") {
    const secret = process.env.CRON_SECRET || process.env.ADMIN_SECRET_KEY;
    const given = String(q.secret || req.headers["x-cron-secret"] || (req.headers.authorization || "").replace(/^Bearer\s+/i, "") || "");
    if (secret && given !== secret) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    try {
      const db = await getDb();
      await gw.processGiveaways(db, botToken, 20000);
      res.status(200).json({ ok: true });
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
    return;
  }

  const tgUser = validateInitData(req.headers["x-telegram-init-data"], botToken);
  if (!tgUser) {
    res.status(401).json({ error: "Invalid session - reopen app from Telegram" });
    return;
  }
  const uid = String(tgUser.id);
  if (!checkVelocityLimit(req, res, { endpoint: "giveaway", max: 30, windowMs: 60000, uid })) return;

  try {
    const db = await getDb();
    const user = await findOrCreateUser(db.collection("users"), tgUser);
    if (!user) {
      res.status(404).json({ error: "User not found" });
      return;
    }

    if (req.method === "GET" && action === "status") {
      res.setHeader("Cache-Control", "no-store");
      res.status(200).json(await gw.userStatus(db, botToken, user));
      return;
    }

    if (req.method === "GET" && action === "leaderboard") {
      const _id = gw.toId(q.id);
      const g = _id && await db.collection("giveaways").findOne({ _id, status: "scheduled" });
      if (!g) {
        res.status(404).json({ error: "Giveaway not found" });
        return;
      }
      res.status(200).json({ ok: true, rows: await gw.leaderboard(db, g) });
      return;
    }

    if (req.method === "POST" && action === "participate") {
      if (!checkVelocityLimit(req, res, { endpoint: "giveaway_participate", max: 8, windowMs: 60000, uid })) return;
      const r = await gw.participate(db, botToken, user, body.id);
      res.status(r.status).json(r.json);
      return;
    }

    if (req.method === "POST" && action === "ack_popup") {
      const gid = String(body.gid || "").slice(0, 40);
      if (gid) {
        await db.collection("users").updateOne({ _id: user._id }, { $pull: { giveawayPopups: { gid } } });
      }
      res.status(200).json({ ok: true });
      return;
    }

    res.status(400).json({ error: "Unknown action" });
  } catch (err) {
    console.error("giveaway.js error:", err);
    res.status(500).json({ error: err.message || "Server error" });
  }
});
