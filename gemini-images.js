(() => {
  if (location.hostname !== "gemini.google.com" || window.top !== window.self) return;
  window.__geminiImagesStop?.();
  let stopped = false, sending = false, timer, retryDelay = 1000;
  const storeKey = "devspace-image-channel-v1";
  let binding;
  try { binding = JSON.parse(sessionStorage.getItem(storeKey)); } catch {}
  if (binding) binding.ready = false;
  let resolving;
  const save = () => { try { sessionStorage.setItem(storeKey, JSON.stringify(binding)); } catch {} };
  const editor = () => globalThis.AgentMonitorGemini?.editor();
  const scope = () => editor()?.closest("input-container");
  const ready = node => node && !node.disabled && node.getAttribute("aria-disabled") !== "true";
  const attachments = () => [...(scope()?.querySelectorAll('button[aria-label="close attachment" i]') || [])];
  const text = () => editor()?.innerText?.replace(/\uFEFF/g, "").trim() || "";
  const channel = () => {
    const path = location.pathname;
    if (!binding || (binding.path !== path && !/\/app\/?$/.test(binding.path))) {
      const previous = !binding && globalThis.AgentMonitorGemini?.latestUserText?.()
        ?.match(/(?:^|\n)DEVSPACE_IMAGE_CHANNEL=([a-f0-9-]{36})(?:\s|$)/i)?.[1];
      binding = { path, channel: previous || crypto.randomUUID(), active: Boolean(previous), ready: false };
    }
    if (binding.path !== path) binding.ready = false;
    binding.path = path;
    save();
    return binding.channel;
  };
  const resolveChannel = async () => {
    channel();
    if (binding.ready) return true;
    const path = binding.path;
    if (resolving?.path === path) return resolving.promise;
    const promise = (async () => {
      const result = await send({ type: "geminiImageChannel", path, channel: binding.channel });
      if (stopped || location.pathname !== path || binding.path !== path || !result?.ok
          || !/^[a-f0-9-]{36}$/i.test(result.channel || "")) return false;
      binding.channel = result.channel;
      if (result.known) binding.active = true;
      binding.ready = true;
      save();
      return true;
    })().catch(() => false);
    resolving = { path, promise };
    try { return await promise; } finally { if (resolving?.promise === promise) resolving = null; }
  };
  const append = value => {
    const target = editor();
    if (!target) return false;
    target.focus();
    const range = document.createRange(); range.selectNodeContents(target); range.collapse(false);
    const selection = window.getSelection(); selection.removeAllRanges(); selection.addRange(range);
    return document.execCommand("insertText", false, value);
  };
  const tagPrompt = () => {
    if (!globalThis.AgentMonitorGemini?.taskSelected() || (!text() && !attachments().length)
        || !globalThis.AgentMonitorGemini.connectorSelected(value => /dev\s*space\s*laptop/i.test(value))) return;
    const id = channel();
    if (!text().includes(`DEVSPACE_IMAGE_CHANNEL=${id}`)) append(`\n\nDEVSPACE_IMAGE_CHANNEL=${id}`);
    binding.active = true; binding.blocked = false; save();
  };
  const prepareSend = event => {
    if (!globalThis.AgentMonitorGemini?.taskSelected() || (!text() && !attachments().length)
        || !globalThis.AgentMonitorGemini.connectorSelected(value => /dev\s*space\s*laptop/i.test(value))) return;
    channel();
    if (binding.ready) { tagPrompt(); return; }
    // Hold the initial send until the worker resolves the saved channel, then
    // replay through the normal button without changing a human draft.
    event.preventDefault(); event.stopImmediatePropagation();
    const path = location.pathname, draft = text(), composer = editor();
    void resolveChannel().then(ok => {
      if (!ok || stopped || location.pathname !== path || editor() !== composer || text() !== draft) return;
      const button = scope()?.querySelector('button[aria-label="Send message"]');
      if (ready(button)) button.click();
    });
  };
  const onClick = event => {
    if (event.target?.closest?.('button[aria-label="Stop response"]')) { channel(); binding.blocked = true; save(); }
    if (event.target?.closest?.('button[aria-label="Send message"]')) prepareSend(event);
  };
  const onKey = event => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing && editor()?.contains(event.target)
        && !document.querySelector('[id^="at-mentions-v2-item-"][role="menuitem"]')) prepareSend(event);
  };
  const waitFor = async (check, timeout = 6000) => {
    const end = Date.now() + timeout;
    while (!stopped && Date.now() < end) {
      if (check()) return true;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return false;
  };
  const send = message => chrome.runtime.sendMessage(message);
  async function deliver(image, id) {
    const path = location.pathname;
    const valid = () => !stopped && location.pathname === path && channel() === id && !binding.blocked
      && globalThis.AgentMonitorGemini?.taskSelected() && !globalThis.AgentMonitorGemini?.quotaEvidence();
    if (!valid() || text() || attachments().length || !editor()) return false;
    sending = true; window.__agentMonitorImageSending = true;
    const previousUserText = globalThis.AgentMonitorGemini.latestUserText();
    let prompt = "";
    try {
      const selected = await globalThis.AgentMonitorGemini.selectConnector({
        matches: value => /dev\s*space\s*laptop/i.test(value),
        composerText: () => text(),
        setComposerText: async (node, value) => {
          node.focus(); document.execCommand("selectAll", false); return document.execCommand("insertText", false, value);
        },
        waitFor, canAct: async () => valid(),
      });
      if (!selected || !valid()) return false;
      const beforePaste = text();
      const bytes = Uint8Array.from(atob(image.data), value => value.charCodeAt(0));
      const transfer = new DataTransfer();
      transfer.items.add(new File([bytes], image.name, { type: image.mimeType }));
      editor().dispatchEvent(new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true, cancelable: true }));
      if (!await waitFor(() => attachments().length > 0, 10000) || !valid() || text() !== beforePaste) return false;
      append(` Requested image ${image.id}. Inspect this native attachment directly and continue the original task.\n\nDEVSPACE_IMAGE_CHANNEL=${id}`);
      const draft = text();
      prompt = draft;
      const button = () => scope()?.querySelector('button[aria-label="Send message"]');
      if (!await waitFor(() => ready(button()), 10000) || !valid() || text() !== draft) return false;
      button().click();
      const delivered = await waitFor(() => valid() && !text() && !attachments().length && globalThis.AgentMonitorGemini.latestUserText().includes(image.id), 6000);
      return { delivered, prompt, previousUserText };
    } finally {
      // Failed or uncertain uploads stay visible for review; never erase a user's input.
      sending = false; window.__agentMonitorImageSending = false;
    }
  }
  async function poll() {
    try {
      if (!editor() || !globalThis.AgentMonitorGemini?.taskSelected()) return;
      if (!await resolveChannel()) { retryDelay = 15000; return; }
      const id = channel();
      if (!binding.active || binding.blocked || sending || !editor() || !globalThis.AgentMonitorGemini?.taskSelected()) return;
      const result = await send({ type: "geminiImagePoll", channel: id });
      retryDelay = result?.ok ? 1000 : 15000;
      if (result?.image) {
        const delivery = await deliver(result.image, id).catch(() => false);
        await send({ type: "geminiImageAck", channel: id, id: result.image.id, ...(delivery || { delivered: false }) });
      }
    } catch (error) {
      retryDelay = 15000;
      if (/extension context invalidated/i.test(error.message || "")) stop();
    } finally {
      if (!stopped) timer = setTimeout(poll, retryDelay);
    }
  }
  function stop() {
    stopped = true; clearTimeout(timer);
    document.removeEventListener("click", onClick, true);
    document.removeEventListener("keydown", onKey, true);
  }
  window.__geminiImagesStop = stop;
  document.addEventListener("click", onClick, true);
  document.addEventListener("keydown", onKey, true);
  void poll();
})();
