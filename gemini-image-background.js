// Local-only transport. It does not depend on monitoring being enabled.
globalThis.AgentMonitorImages = {
  handles: message => ["geminiImagePoll", "geminiImageAck"].includes(message?.type),
  handle(message, sender, respond) {
    if (!sender.tab?.url?.startsWith("https://gemini.google.com/")
        || !/^[a-f0-9-]{36}$/i.test(message.channel || "")) {
      respond({ ok: false }); return false;
    }
    const action = message.type === "geminiImagePoll" ? "poll" : "ack";
    fetch(`http://127.0.0.1:7676/_devspace/images/${action}`, {
      method: "POST", credentials: "omit", cache: "no-store", headers: { "Content-Type": "application/json", "X-DevSpace-Image-Channel": message.channel },
      body: JSON.stringify(action === "ack" ? { id: message.id, delivered: message.delivered === true } : {}),
      signal: AbortSignal.timeout(action === "poll" ? 22000 : 5000),
    }).then(response => response.ok ? response.json() : { ok: false })
      .then(respond).catch(() => respond({ ok: false }));
    return true;
  },
};
