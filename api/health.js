const { withVpsFallback } = require("../lib/vpsBridge");

async function handler(req, res) {
  res.status(200).json({
    ok: true,
    role: "vercel-fallback",
    uptimeSeconds: Math.floor(process.uptime()),
    turnstileConfigured: require("../lib/turnstileGuard").isTurnstileEnabled(),
    turnstile: require("../lib/turnstileGuard").turnstileStatus(),
    timestamp: new Date().toISOString()
  });
}

module.exports = withVpsFallback(handler);
