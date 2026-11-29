const { getDb } = require("../lib/mongodb");
const { handleTgrassWebhook } = require("../lib/tgrassHold");

module.exports = async (req, res) => {
  if (req.method === "GET") {
    res.status(200).json({ ok: true, status: "tgrass_webhook_ready" });
    return;
  }

  if (req.method !== "POST") {
    res.status(405).json({ ok: false, error: "Method not allowed" });
    return;
  }

  const expectedSecret = (process.env.TGRASS_WEBHOOK_SECRET || "").trim();
  if (expectedSecret) {
    const provided =
      (req.headers && (req.headers["x-tgrass-secret"] || req.headers["x-webhook-secret"] || req.headers["auth"])) ||
      (req.query && req.query.secret) ||
      (req.body && req.body.secret) ||
      "";
    if (String(provided).trim() !== expectedSecret) {
      res.status(401).json({ ok: false, error: "Invalid webhook secret" });
      return;
    }
  }

  try {
    let body = req.body;
    if (typeof body === "string") {
      try { body = JSON.parse(body); } catch (e) { body = {}; }
    }
    const db = await getDb();
    const result = await handleTgrassWebhook(db, body);
    res.status(200).json(result);
  } catch (err) {
    console.error("[Tgrass Webhook] Error:", err && err.message ? err.message : err);
    res.status(500).json({ ok: false, error: "Internal server error" });
  }
};
