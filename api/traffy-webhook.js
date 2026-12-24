const crypto = require("crypto");
const { getDb } = require("../lib/mongodb");
const { handleTraffyWebhook } = require("../lib/tgrassHold");

// Traffy outgoing webhook (retention: unsubscribed | paid). Secret comes from TRAFFY_WEBHOOK_SECRET in .env.
function sameSecret(a, b) {
  const h = (v) => crypto.createHash("sha256").update(String(v)).digest();
  return crypto.timingSafeEqual(h(a), h(b));
}

module.exports = async (req, res) => {
  if (req.method === "GET") {
    res.status(200).json({ ok: true, status: "traffy_webhook_ready" });
    return;
  }
  if (req.method !== "POST") {
    res.status(405).json({ ok: false, error: "Method not allowed" });
    return;
  }

  const expected = (process.env.TRAFFY_WEBHOOK_SECRET || "").trim();
  if (!expected) {
    // Traffy shows the secret only after the URL is saved, so answer 200 now but process nothing.
    console.warn("[Traffy Webhook] TRAFFY_WEBHOOK_SECRET is not set yet; event ignored");
    res.status(200).json({ ok: true, ignored: true, reason: "Webhook secret not configured yet" });
    return;
  }
  const provided = String((req.headers && req.headers["x-traffy-webhook-secret"]) || "").trim();
  if (!provided || !sameSecret(provided, expected)) {
    res.status(401).json({ ok: false, error: "Invalid webhook secret" });
    return;
  }

  try {
    let body = req.body;
    if (typeof body === "string") {
      try { body = JSON.parse(body); } catch (e) { body = {}; }
    }
    const db = await getDb();
    const result = await handleTraffyWebhook(db, body);
    res.status(200).json(result);
  } catch (err) {
    console.error("[Traffy Webhook] Error:", err && err.message ? err.message : err);
    res.status(500).json({ ok: false, error: "Internal server error" });
  }
};
