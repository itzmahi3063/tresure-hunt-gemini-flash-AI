const crypto = require("crypto");
const { getDb } = require("../lib/mongodb");

// Partner webhook "task.completed": X-Signature = HMAC-SHA256(raw body, API Secret) in hex.
// Credits half of user_amount once per event_id. Custom currency = coins directly; otherwise AVISO_COINS_PER_UNIT converts.
function validSignature(raw, header, secret) {
  const expected = crypto.createHmac("sha256", secret).update(raw).digest("hex");
  const a = Buffer.from(String(header || "").trim().toLowerCase());
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

module.exports = async (req, res) => {
  if (req.method === "GET") {
    res.status(200).json({ ok: true, status: "youtube_webhook_ready" });
    return;
  }
  if (req.method !== "POST") {
    res.status(405).json({ ok: false, error: "Method not allowed" });
    return;
  }

  const secret = (process.env.AVISO_API_SECRET || "").trim();
  if (!secret) {
    // 5xx makes the partner retry later, so no completed task is lost
    console.error("[YouTube Webhook] AVISO_API_SECRET is not set in .env");
    res.status(503).json({ ok: false, error: "Webhook not configured" });
    return;
  }

  const raw = req.rawBody || Buffer.from(typeof req.body === "string" ? req.body : JSON.stringify(req.body || {}));
  if (!validSignature(raw, req.headers["x-signature"], secret)) {
    res.status(401).json({ ok: false, error: "Invalid signature" });
    return;
  }
  const keyHeader = String(req.headers["x-api-key"] || "").trim();
  const myKey = (process.env.AVISO_API_KEY || "").trim();
  if (keyHeader && myKey && keyHeader !== myKey) {
    res.status(401).json({ ok: false, error: "Invalid key" });
    return;
  }

  let p;
  try { p = JSON.parse(raw.toString("utf8")); } catch (e) { res.status(400).json({ ok: false, error: "Bad JSON" }); return; }

  if (p.test === true) { // partner's test event: never credit
    res.status(200).json({ ok: true, test: true });
    return;
  }
  if (p.event !== "task.completed") {
    res.status(200).json({ ok: true, ignored: true });
    return;
  }

  const eventId = String(p.event_id || (p.task_id + ":" + p.task_type + ":" + p.user_hash));
  const userId = String(p.user_id || "").trim();
  const amount = Number(p.user_amount);

  // The user gets half of what Aviso reports as the user's share (change with AVISO_USER_SHARE, 0 to 1)
  const shareEnv = Number(process.env.AVISO_USER_SHARE);
  const share = shareEnv > 0 && shareEnv <= 1 ? shareEnv : 0.5;

  let coins = 0;
  if (String(p.currency) === "custom") {
    coins = Math.floor(amount * share);
  } else {
    const perUnit = Number(process.env.AVISO_COINS_PER_UNIT);
    coins = perUnit > 0 ? Math.floor(amount * perUnit * share) : 0;
  }
  if (!Number.isFinite(coins) || coins < 0 || coins > 1000000) coins = 0;

  try {
    const db = await getDb();
    const events = db.collection("aviso_events");
    await events.createIndex({ eventId: 1 }, { unique: true }).catch(() => {});

    try {
      await events.insertOne({
        eventId, userId, taskId: p.task_id, taskType: p.task_type, userAmount: amount,
        currency: p.currency, coins, status: "processing", createdAt: Date.now()
      });
    } catch (e) {
      if (e && e.code === 11000) { res.status(200).json({ ok: true, duplicate: true }); return; }
      throw e;
    }

    let status = "credited";
    if (!userId || coins <= 0) {
      status = coins <= 0 && userId ? "no_coins_check_currency_settings" : "no_user";
      if (status !== "no_user") console.error("[YouTube Webhook] Nothing credited. Use a custom currency in the partner cabinet or set AVISO_COINS_PER_UNIT.");
    } else {
      const upd = await db.collection("users").updateOne(
        { telegramId: userId, isBanned: { $ne: true } },
        { $inc: { balance: coins, avisoEarned: coins } }
      );
      if (!upd.matchedCount) status = "user_not_found_or_banned";
    }
    await events.updateOne({ eventId }, { $set: { status } });
    res.status(200).json({ ok: true, status, coins: status === "credited" ? coins : 0 });
  } catch (err) {
    console.error("[YouTube Webhook] Error:", err && err.message ? err.message : err);
    try { const db = await getDb(); await db.collection("aviso_events").deleteOne({ eventId, status: "processing" }); } catch (e) {}
    res.status(500).json({ ok: false, error: "Internal server error" });
  }
};
