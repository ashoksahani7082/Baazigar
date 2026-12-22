export default async function handler(req, res) {
  if (req.method !== "GET") {
    return res.status(405).json({ ok: false, error: "Method not allowed" });
  }

  const setupSecret = process.env.WEBHOOK_SETUP_SECRET;
  const authHeader = req.headers.authorization || "";
  if (!setupSecret || authHeader !== `Bearer ${setupSecret}`) {
    return res.status(401).json({ ok: false, error: "Unauthorized" });
  }

  const token = process.env.TELEGRAM_BOT_TOKEN;
  const webhookSecret = process.env.TELEGRAM_WEBHOOK_SECRET;
  if (!token) return res.status(500).json({ ok: false, error: "TELEGRAM_BOT_TOKEN is not configured" });
  if (!webhookSecret) return res.status(500).json({ ok: false, error: "TELEGRAM_WEBHOOK_SECRET is not configured" });

  const baseUrl = process.env.BAAZIGAR_BASE_URL || "https://baazigar-mu.vercel.app";
  const normalizedBaseUrl = baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl;
  const webhookUrl = `${normalizedBaseUrl}/api/telegram`;

  try {
    const response = await fetch(`https://api.telegram.org/bot${token}/setWebhook`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        url: webhookUrl,
        secret_token: webhookSecret,
        allowed_updates: ["chat_join_request", "chat_member"]
      })
    });
    const data = await response.json();
    return res.status(response.ok && data.ok ? 200 : 502).json({
      ok: Boolean(data.ok),
      description: data.description || null,
      webhook: webhookUrl
    });
  } catch (error) {
    console.error("Webhook setup error:", error);
    return res.status(500).json({ ok: false, error: "Webhook setup failed" });
  }
}
