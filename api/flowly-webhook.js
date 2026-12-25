const crypto = require("crypto");
const { getDb } = require("../lib/mongodb");
const { handleFlowlyWebhook } = require("../lib/tgrassHold");

// Flowly outgoing webhook. Signature: X-Flowly-Signature = "sha256=" + HMAC-SHA256(raw body, FLOWLY_WEBHOOK_SECRET)
const seenEvents = new Set();

function validSignature(raw, header, secret) {
  const expected = "sha256=" + crypto.createHmac("sha256", secret).update(raw).digest("hex");
  const a = Buffer.from(String(header || ""));
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

module.exports = async (req, res) => {
  if (req.method === "GET") {
    res.status(200).json({ ok: true, status: "flowly_webhook_ready" });
    return;
  }
  if (req.method !== "POST") {
    res.status(405).json({ ok: false, error: "Method not allowed" });
    return;
  }

  const secret = (process.env.FLOWLY_WEBHOOK_SECRET || "").trim();
  if (!secret) {
    // Lets the URL be saved in Flowly before the secret is known; nothing is processed.
    console.warn("[Flowly Webhook] FLOWLY_WEBHOOK_SECRET is not set yet; event ignored");
    res.status(200).json({ ok: true, ignored: true, reason: "Webhook secret not configured yet" });
    return;
  }

  const raw = req.rawBody || Buffer.from(typeof req.body === "string" ? req.body : JSON.stringify(req.body || {}));
  if (!validSignature(raw, req.headers && req.headers["x-flowly-signature"], secret)) {
    res.status(401).json({ ok: false, error: "Invalid signature" });
    return;
  }

  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body) : (req.body || {});
    const eventId = String(body.event_id || (req.headers["x-flowly-event-id"] || ""));
    if (eventId) {
      if (seenEvents.has(eventId)) {
        res.status(200).json({ ok: true, duplicate: true });
        return;
      }
      seenEvents.add(eventId);
      if (seenEvents.size > 5000) seenEvents.delete(seenEvents.values().next().value);
    }
    const db = await getDb();
    const result = await handleFlowlyWebhook(db, body);
    res.status(200).json(result);
  } catch (err) {
    console.error("[Flowly Webhook] Error:", err && err.message ? err.message : err);
    res.status(500).json({ ok: false, error: "Internal server error" });
  }
};
