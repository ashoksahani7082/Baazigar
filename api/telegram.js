async function redisCommand(command) {
  const url = process.env.KV_REST_API_URL;
  const token = process.env.KV_REST_API_TOKEN;
  if (!url || !token) throw new Error("Redis environment variables are not configured");

  const response = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(command)
  });
  const data = await response.json();
  if (!response.ok || data.error) throw new Error(data.error || "Redis command failed");
  return data.result;
}

async function getAttribution(inviteLink) {
  if (!inviteLink) return null;
  const raw = await redisCommand(["GET", `invite:${inviteLink}`]);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

async function sendMetaSubscribe(attribution, eventTime, eventId, telegramUserId) {
  const accessToken = process.env.META_CAPI_ACCESS_TOKEN;
  const pixelId = process.env.META_PIXEL_ID;
  const apiVersion = process.env.META_GRAPH_API_VERSION || "v24.0";
  const testEventCode = process.env.META_TEST_EVENT_CODE;
  if (!accessToken) throw new Error("META_CAPI_ACCESS_TOKEN is not configured");
  if (!pixelId) throw new Error("META_PIXEL_ID is not configured");

  const userData = {};
  if (attribution?.fbp) userData.fbp = attribution.fbp;
  if (attribution?.fbc) userData.fbc = attribution.fbc;

  // Prefer the landing-page click ID. If it is unavailable, use a hashed
  // Telegram user identifier so the join-request event can still be sent.
  const externalId = attribution?.click_id || (telegramUserId ? `telegram:${telegramUserId}` : null);
  if (externalId) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(externalId));
    userData.external_id = Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, "0")).join("");
  }

  const event = {
    event_name: "Subscribe",
    event_time: eventTime,
    event_id: eventId,
    action_source: "website",
    user_data: userData
  };
  if (attribution?.landing_url) event.event_source_url = attribution.landing_url;

  const payload = { data: [event] };
  if (testEventCode) payload.test_event_code = testEventCode;
  const response = await fetch(
    `https://graph.facebook.com/${apiVersion}/${pixelId}/events?access_token=${encodeURIComponent(accessToken)}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    }
  );
  const data = await response.json();
  if (!response.ok || data.error) throw new Error(data.error?.message || "Meta CAPI request failed");
  return data;
}

function isMember(member) {
  const status = member?.status;
  return status === "member" || status === "administrator" || status === "creator" ||
    (status === "restricted" && member?.is_member === true);
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ ok: false, error: "Method not allowed" });
  }

  const expectedSecret = process.env.TELEGRAM_WEBHOOK_SECRET;
  const receivedSecret = req.headers["x-telegram-bot-api-secret-token"];
  if (!expectedSecret || receivedSecret !== expectedSecret) {
    return res.status(401).json({ ok: false, error: "Unauthorized webhook" });
  }

  try {
    const update = req.body || {};

    // Fire Subscribe immediately when Telegram delivers the join request.
    if (update.chat_join_request) {
      const request = update.chat_join_request;
      const inviteLink = request.invite_link?.invite_link || null;
      const attribution = await getAttribution(inviteLink);
      const userId = request.from?.id;
      const chatId = request.chat?.id;

      if (userId && chatId && attribution) {
        await redisCommand([
          "SET", `pending_user:${chatId}:${userId}`, JSON.stringify(attribution),
          "EX", 60 * 60 * 24 * 8
        ]);
      }

      const subscriber = {
        telegram_user_id: userId || null,
        telegram_username: request.from?.username || null,
        chat_id: chatId || null,
        join_request_at: request.date ? new Date(request.date * 1000).toISOString() : new Date().toISOString(),
        invite_link: inviteLink,
        source: attribution?.source || null,
        campaign: attribution?.campaign || null,
        medium: attribution?.medium || null,
        content: attribution?.content || null,
        term: attribution?.term || null,
        click_id: attribution?.click_id || null,
        fbp: attribution?.fbp || null,
        fbc: attribution?.fbc || null
      };
      await redisCommand([
        "SET", `subscriber:pending:${chatId || "unknown"}:${userId || "unknown"}`,
        JSON.stringify(subscriber), "EX", 60 * 60 * 24 * 90
      ]);
      console.log("Telegram join request saved", {
        chat_id: chatId || null, user_id: userId || null,
        click_id: attribution?.click_id || null
      });

      if (!userId || !chatId) {
        console.error("Cannot send Subscribe: Telegram user/chat ID missing");
      } else {
        // Include Telegram's join-request timestamp so a later, genuinely new
        // request by the same user gets its own event, while webhook retries
        // for the same request keep the same event_id.
        const requestTime = request.date || Math.floor(Date.now() / 1000);
        const eventId = `subscribe_${chatId}_${userId}_${requestTime}`;
        const lockKey = `capi_event:${eventId}`;
        const lock = await redisCommand(["SET", lockKey, "processing", "NX", "EX", 180]);

        if (lock === "OK") {
          try {
            const result = await sendMetaSubscribe(
              attribution,
              requestTime,
              eventId,
              userId
            );
            await redisCommand(["SET", lockKey, "sent", "EX", 60 * 60 * 24 * 90]);
            console.log("Meta CAPI Subscribe sent on join request", {
              event_id: eventId,
              click_id: attribution?.click_id || null,
              events_received: result.events_received ?? null
            });
          } catch (metaError) {
            await redisCommand(["DEL", lockKey]);
            console.error("Meta CAPI Subscribe failed on join request:", metaError.message);
            return res.status(502).json({ ok: false, error: "Meta CAPI delivery failed" });
          }
        } else {
          console.log("Meta CAPI Subscribe duplicate/in-progress ignored", { event_id: eventId });
        }
      }
    }

    // Membership approval is no longer used to fire Subscribe; that event
    // has already been sent at join-request time. Clean up pending attribution.
    if (update.chat_member) {
      const change = update.chat_member;
      const oldMember = change.old_chat_member;
      const newMember = change.new_chat_member;
      const userId = newMember?.user?.id;
      const chatId = change.chat?.id;
      const becameMember = !isMember(oldMember) && isMember(newMember);
      if (becameMember && userId && chatId) {
        await redisCommand(["DEL", `pending_user:${chatId}:${userId}`]);
      }
    }

    return res.status(200).json({ ok: true });
  } catch (error) {
    console.error("Telegram webhook error:", error);
    return res.status(500).json({ ok: false, error: "Webhook processing failed" });
  }
}
