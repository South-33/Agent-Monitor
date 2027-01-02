const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function event() {
  const listeners = [];
  return { listeners, addListener(listener) { listeners.push(listener); } };
}

const source = fs.readFileSync(path.join(__dirname, "..", "background.js"), "utf8");

function harness(initialNow = 1_700_000_000_000) {
  let now = initialNow;
  const local = {};
  const session = {};
  const reloadedTabs = [];
  let tabState = { id: 77, url: "https://gemini.google.com/app/abc123", status: "complete", discarded: false };
  let executeError = null;
  let sendMessageError = null;

  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }

  const runtime = {
    onInstalled: event(),
    onStartup: event(),
    onMessage: event(),
    getManifest() { return { version: "1.10.3" }; },
  };
  const alarms = { create() {}, onAlarm: event() };
  const chrome = {
    runtime,
    storage: {
      local: {
        async get(key) { return { [key]: local[key] }; },
        async set(value) { Object.assign(local, value); },
      },
      session: {
        async get(key) { return { [key]: session[key] }; },
        async set(value) { Object.assign(session, value); },
      },
      onChanged: event(),
    },
    scripting: {
      async executeScript() {
        if (executeError) throw executeError;
      },
    },
    tabs: {
      async get(id) { return { ...tabState, id }; },
      async reload(id) { reloadedTabs.push({ id, at: now }); },
      async sendMessage() {
        if (sendMessageError) throw sendMessageError;
        return { ok: true };
      },
      onRemoved: event(),
      onUpdated: event(),
    },
    alarms,
    power: { requestKeepAwake() {}, releaseKeepAwake() {} },
  };

  vm.runInNewContext(source, { chrome, console, URL, Date: FakeDate, setTimeout, clearTimeout });

  function send(message, sender = {}) {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`message timed out: ${message.type}`)), 1000);
      runtime.onMessage.listeners[0](message, sender, (response) => {
        clearTimeout(timeout);
        resolve(response);
      });
    });
  }

  async function fireRecoveryAlarm() {
    for (const listener of alarms.onAlarm.listeners) {
      await listener({ name: "monitor-recovery" });
    }
  }

  async function flushDiagnostics() {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  return {
    send,
    fireRecoveryAlarm,
    flushDiagnostics,
    reloadedTabs,
    local,
    advance(ms) { now += ms; },
    setTab(patch) { tabState = { ...tabState, ...patch }; },
    setExecuteError(error) { executeError = error; },
    setSendMessageError(error) { sendMessageError = error; },
  };
}

(async () => {
  const url = "https://gemini.google.com/app/abc123";
  const sender = { tab: { id: 77, url } };
  const h = harness();

  await h.send({ type: "setMonitoring", enabled: true, tabId: 77, url });
  await h.send({ type: "isTargetTab", url }, sender);

  // 1. Healthy tab: executeScript succeeds -> never reloads.
  h.advance(35_000);
  await h.fireRecoveryAlarm();
  assert.equal(h.reloadedTabs.length, 0, "healthy tab must not reload when injection succeeds");

  // 2. Loading tab: never reloads while still navigating.
  h.setTab({ status: "loading" });
  h.setExecuteError(new Error("Frame with ID 0 is showing error page."));
  await h.fireRecoveryAlarm();
  assert.equal(h.reloadedTabs.length, 0, "loading tab must not be interrupted with a reload");

  // 3. Crashed tab ("Aw, Snap!"): reloads immediately, logs tab-crash-reload, and sets Gemini settle window.
  h.setTab({ status: "complete" });
  await h.fireRecoveryAlarm();
  await h.flushDiagnostics();
  assert.equal(h.reloadedTabs.length, 1, "crashed tab should reload on first recovery alarm");
  let crashEvents = (h.local.diagnostics || []).filter((e) => e.event === "tab-crash-reload");
  assert.equal(crashEvents.length, 1);
  assert.equal(crashEvents[0].reason, "tab-crashed");
  assert.equal(crashEvents[0].attempt, 1);
  assert.equal(crashEvents[0].success, true);
  assert.equal(h.local.runtime.states["77"].geminiProgress.awaitingReload, true);

  // 4. Backoff: 30s later still crashed -> skipped under 60s cooldown.
  h.advance(30_000);
  await h.fireRecoveryAlarm();
  assert.equal(h.reloadedTabs.length, 1, "cooldown must prevent 30s reload loops");

  // 5. After 60s cooldown -> second reload attempt succeeds.
  h.advance(31_000);
  await h.fireRecoveryAlarm();
  await h.flushDiagnostics();
  assert.equal(h.reloadedTabs.length, 2, "second reload should fire after 60s backoff");
  crashEvents = (h.local.diagnostics || []).filter((e) => e.event === "tab-crash-reload");
  assert.equal(crashEvents[1].attempt, 2);

  // 6. Tab recovers and checks in -> logs tab-recovered and clears backoff.
  h.setExecuteError(null);
  h.advance(5_000);
  await h.send({ type: "isTargetTab", url }, sender);
  await h.flushDiagnostics();
  const recoveredEvents = (h.local.diagnostics || []).filter((e) => e.event === "tab-recovered");
  assert.equal(recoveredEvents.length, 1);
  assert.equal(recoveredEvents[0].attempt, 2);
  assert.equal(h.local.runtime.states["77"].tabRecovery, undefined);

  // 7. Discarded tab reloads with reason=tab-discarded.
  h.setTab({ discarded: true });
  h.advance(35_000);
  await h.fireRecoveryAlarm();
  await h.flushDiagnostics();
  assert.equal(h.reloadedTabs.length, 3);
  crashEvents = (h.local.diagnostics || []).filter((e) => e.event === "tab-crash-reload");
  assert.equal(crashEvents[2].reason, "tab-discarded");
  assert.equal(crashEvents[2].attempt, 1);

  // 8. Paused tab does NOT auto-reload even when crashed.
  h.setTab({ discarded: false });
  await h.send({ type: "isTargetTab", url }, sender);
  await h.send({ type: "setPaused", tabId: 77, paused: true });
  h.setExecuteError(new Error("Frame with ID 0 is showing error page."));
  h.advance(35_000);
  await h.fireRecoveryAlarm();
  assert.equal(h.reloadedTabs.length, 3, "paused tab should not auto-reload");

  console.log("tab_crash_recovery_ok");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
