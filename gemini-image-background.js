// Local-only transport. It does not depend on monitoring being enabled.
(() => {
let channelWrites = Promise.resolve();
globalThis.AgentMonitorImages = {
  handles: message => ["geminiImageChannel", "geminiImagePoll", "geminiImageAck"].includes(message?.type),
  handle(message, sender, respond) {
    if (!sender.tab?.url?.startsWith("https://gemini.google.com/")
        || !/^[a-f0-9-]{36}$/i.test(message.channel || "")) {
      respond({ ok: false }); return false;
    }
    if (message.type === "geminiImageChannel") {
      const path = new URL(sender.tab.url).pathname;
      const thread = path.match(/^(?:\/u\/\d+)?\/app\/([^/]+)\/?$/)?.[1];
      if (path !== message.path) { respond({ ok: false }); return false; }
      // A new Task has no thread ID until its first message is accepted.
      if (!thread) { respond({ ok: true, channel: message.channel }); return false; }
      channelWrites = channelWrites.catch(() => {}).then(async () => {
        const { geminiImageChannels = {} } = await chrome.storage.local.get("geminiImageChannels");
        const known = Object.hasOwn(geminiImageChannels, thread);
        const channel = known ? geminiImageChannels[thread]
          : Object.values(geminiImageChannels).includes(message.channel) ? crypto.randomUUID() : message.channel;
        if (!known) {
          await chrome.storage.local.set({ geminiImageChannels: { ...geminiImageChannels, [thread]: channel } });
        }
        respond({ ok: true, channel, known });
      }).catch(() => respond({ ok: false }));
      return true;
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
})();
