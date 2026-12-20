const { withVpsFallback } = require("../lib/vpsBridge");

async function handler(req, res) {
  res.status(200).json({
    ok: true,
    role: "vercel-fallback",
    uptimeSeconds: Math.floor(process.uptime()),
    turnstileConfigured: Boolean((process.env.TURNSTILE_SITE_KEY || "").trim() && (process.env.TURNSTILE_SECRET_KEY || "").trim()),
    timestamp: new Date().toISOString()
  });
}

module.exports = withVpsFallback(handler);
