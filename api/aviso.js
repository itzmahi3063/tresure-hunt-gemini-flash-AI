const crypto = require("crypto");
const { getDb } = require("../lib/mongodb");
const { validateInitData } = require("../lib/telegramAuth");

// YouTube earnings widget: hidden unless AVISO_ENABLED=true plus key and secret are set in .env.
function isEnabled() {
  return String(process.env.AVISO_ENABLED || "").trim().toLowerCase() === "true" &&
    !!(process.env.AVISO_API_KEY || "").trim() && !!(process.env.AVISO_API_SECRET || "").trim();
}

module.exports = async (req, res) => {
  if (req.method !== "POST") {
    res.status(405).json({ ok: false, error: "Method not allowed" });
    return;
  }
  const body = req.body && typeof req.body === "object" ? req.body : {};
  const action = String(body.action || "");

  if (!isEnabled()) {
    res.status(200).json({ ok: true, enabled: false });
    return;
  }

  const initData = String(req.headers["x-telegram-init-data"] || body.initData || "");
  const tgUser = validateInitData(initData, process.env.TELEGRAM_BOT_TOKEN);
  if (!tgUser) {
    res.status(401).json({ ok: false, error: "Invalid session" });
    return;
  }

  if (action === "config") {
    res.status(200).json({ ok: true, enabled: true });
    return;
  }

  if (action === "identity") {
    try {
      const userId = String(tgUser.id).trim();
      const db = await getDb();
      const u = await db.collection("users").findOne({ telegramId: userId }, { projection: { isBanned: 1 } });
      if (u && u.isBanned === true) {
        res.status(403).json({ ok: false, error: "Account suspended" });
        return;
      }
      // Telegram has no email, so the identifier is <telegram_user_id>@t.me (recipe fixed by the partner docs)
      const userHash = crypto.createHash("sha256").update((userId + "@t.me").trim().toLowerCase()).digest("hex");
      const userSig = crypto.createHmac("sha256", process.env.AVISO_API_SECRET.trim())
        .update("aviso:identity:v1:" + userId + ":" + userHash).digest("hex");
      res.status(200).json({ ok: true, enabled: true, apiKey: process.env.AVISO_API_KEY.trim(), userId, userHash, userSig });
    } catch (e) {
      console.error("[YouTube widget] identity error:", e && e.message ? e.message : e);
      res.status(500).json({ ok: false, error: "Server error" });
    }
    return;
  }

  res.status(400).json({ ok: false, error: "Unknown action" });
};
