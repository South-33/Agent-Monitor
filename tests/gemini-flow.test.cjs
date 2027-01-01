const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const source = fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8');
const geminiUrl = 'https://gemini.google.com/u/2/app/task-one?pli=1&pageId=none';
const gptUrl = 'https://chatgpt.com/c/task-two';
const event = () => ({ addListener() {} });

const progress = (fingerprint = 'step-1', turnKey = 'turn-1', safeToReload = true) =>
  ({ fingerprint, turnKey, safeToReload });

test('Gemini thread totals survive refresh, stop/start, and reopening in another tab', async () => {
  const h = harness(); await h.start();
  await h.status('', '', { isGenerating: true });
  h.advance(6 * 3600000); h.boot();
  assert.equal((await h.view()).threadTime.workedSeconds, 6 * 3600);
  await h.status('sleep', 'MONITOR_SLEEP_MINUTES=60');
  h.advance(30 * 60000); h.boot();
  let time = (await h.view()).threadTime;
  assert.equal(time.workedSeconds, 6 * 3600);
  assert.equal(time.sleepSeconds, 30 * 60);
  h.advance(40 * 60000);
  time = (await h.view()).threadTime;
  assert.equal(time.sleepSeconds, 3600, 'time after the sleep deadline is idle');
  assert.equal(time.trackedSeconds, 7 * 3600 + 10 * 60);
  await h.send({ type: 'setPaused', paused: true });
  h.advance(2 * 3600000);
  assert.equal((await h.view()).threadTime.trackedSeconds, time.trackedSeconds);
  await h.send({ type: 'setPaused', paused: false });
  h.advance(10 * 60000);
  await h.send({ type: 'setMonitoring', enabled: false, tabId: 1 });
  h.advance(4 * 3600000); h.boot();
  time = (await h.view()).threadTime;
  assert.equal(time.trackedSeconds, 7 * 3600 + 20 * 60, 'Stop excludes subsequent wall time');
  await h.start();
  assert.equal((await h.status('old', 'MONITOR_SLEEP_MINUTES=60')).action, 'sendContinue');
  await h.ack();
  await h.status('', '', { isGenerating: true });
  h.advance(10 * 60000);
  await h.close(1);
  h.advance(3600000);
  h.urls.set(3, 'https://gemini.google.com/u/0/app/task-one?pageId=other');
  await h.start(3);
  time = (await h.view(3)).threadTime;
  assert.equal(time.workedSeconds, 6 * 3600 + 10 * 60);
  assert.equal(time.sleepSeconds, 3600);
  assert.equal(time.trackedSeconds, 7 * 3600 + 30 * 60);
  h.urls.set(4, 'https://gemini.google.com/u/0/app/different-task');
  await h.start(4);
  assert.equal((await h.view(4)).threadTime.trackedSeconds, 0, 'other threads have independent totals');
});

test('duplicate Gemini tabs count each interval once and browser downtime is excluded', async () => {
  const h = harness(); await h.start();
  await h.status('', '', { isGenerating: true });
  h.advance(60000);
  h.urls.set(3, geminiUrl); await h.start(3);
  await h.status('', '', { isGenerating: true }, 3);
  h.advance(60000);
  await h.status('', '', { isGenerating: true });
  assert.equal((await h.view()).threadTime.trackedSeconds, 120);
  await h.close(3); // Closing a non-owner must not stop the shared clock.
  h.advance(60000);
  await h.status('', '', { isGenerating: true });
  assert.equal((await h.view()).threadTime.workedSeconds, 180);
  h.advance(8 * 3600000); h.boot(); await h.startup();
  assert.equal((await h.view()).threadTime.trackedSeconds, 180);
  await h.status('', '', { isGenerating: true });
  h.advance(60000);
  assert.equal((await h.view()).threadTime.workedSeconds, 240);
});

test('upgrading preserves earlier measured work without inventing sleep history', async () => {
  const h = harness(); await h.start();
  await h.status('', '', { isGenerating: true });
  h.advance(60000);
  delete h.local.runtime.geminiThreadTimes; // Runtime from before per-thread totals.
  h.boot();
  const time = (await h.view()).threadTime;
  assert.equal(time.workedSeconds, 60);
  assert.equal(time.trackedSeconds, 60);
  assert.equal(time.sleepSeconds, 0);
});

test('quiet Gemini turns refresh once, preserve long VM waits, and survive worker restarts', async () => {
  const h = harness(); await h.start();
  const running = p => h.status('', '', { isGenerating: true, geminiProgress: p });
  await running(progress());
  h.advance(580000);
  assert.equal((await running(progress())).action, undefined, 'a VM wait must stay in the turn');
  await running(progress('step-2'));
  h.advance(899999);
  assert.equal((await running(progress('step-2'))).action, undefined, 'real progress resets the quiet window');
  h.boot(); h.advance(1);
  const action = await running(progress('step-2'));
  assert.equal(action.action, 'refreshGemini');
  assert.equal(action.turnKey, 'turn-1');
  h.boot();
  assert.equal((await running(progress('step-2'))).action, undefined, 'a busy task after refresh is left alone');
  await running(progress('step-3'));
  h.advance(3600000);
  assert.equal((await running(progress('step-3'))).action, undefined, 'no second refresh in the same turn');
  await running(progress('step-1', 'turn-2'));
  h.advance(900000);
  assert.equal((await running(progress('step-1', 'turn-2'))).action, 'refreshGemini');
});

test('a refreshed Gemini page must settle before normal completion handling', async () => {
  const h = harness(); await h.start();
  await h.status('', '', { isGenerating: true, geminiProgress: progress() });
  h.advance(900000);
  assert.equal((await h.status('', '', { isGenerating: true, geminiProgress: progress() })).action, 'refreshGemini');
  h.boot(); h.advance(60000); // Slow page load is not a completed response.
  assert.equal((await h.status('old', 'Old response.')).action, undefined);
  const done = () => h.status('finished', 'More work remains.', { geminiProgress: progress('answer') });
  assert.equal((await done()).action, undefined);
  h.advance(14999);
  assert.equal((await done()).action, undefined);
  h.advance(1);
  assert.equal((await done()).action, 'sendContinue');
});

test('Gemini recovery respects drafts, Pause, stopped monitoring, and provider boundaries', async () => {
  const h = harness(); await h.start(); await h.start(2);
  const running = safe => h.status('', '', { isGenerating: true, geminiProgress: progress('step-1', 'turn-1', safe) });
  await running(true); h.advance(900000);
  assert.equal((await running(false)).action, undefined);
  await h.send({ type: 'setPaused', paused: true, url: geminiUrl });
  assert.equal((await running(true)).action, undefined);
  await h.status('', '', { isGenerating: true, geminiProgress: progress() }, 2);
  h.advance(900000);
  assert.equal((await h.status('', '', { isGenerating: true, geminiProgress: progress() }, 2)).action, undefined);
  await h.send({ type: 'setMonitoring', enabled: false, tabId: 1 });
  assert.equal((await running(true)).action, undefined);
});

function harness(initialSettings = {}) {
  const local = { settings: initialSettings };
  const session = {};
  let now = 1800000000000;
  const Clock = class extends Date { static now() { return now; } };
  const deliveries = [], injections = [];
  const urls = new Map([[1, geminiUrl], [2, gptUrl]]);
  let listener, alarm, onRemoved, onStartup;
  function boot() {
    const chrome = {
      runtime: { onInstalled: event(), onStartup: { addListener(fn) { onStartup = fn; } }, onMessage: { addListener(fn) { listener = fn; } } },
      storage: {
        local: { async get(key) { return { [key]: structuredClone(local[key]) }; },
          async set(value) { Object.assign(local, structuredClone(value)); } },
        session: { async get(key) { return { [key]: structuredClone(session[key]) }; },
          async set(value) { Object.assign(session, structuredClone(value)); } },
      },
      scripting: { async executeScript(value) { injections.push(value); } },
      tabs: { async get(id) { return { id, url: urls.get(id) }; },
        async sendMessage(id, message) { deliveries.push({ id, message }); return { ok: true }; },
        onRemoved: { addListener(fn) { onRemoved = fn; } } },
      alarms: { create() {}, onAlarm: { addListener(fn) { alarm = fn; } } },
    };
    vm.runInNewContext(source, { chrome, console, URL, Date: Clock, AgentMonitorImages: { handles: m => m.type === "geminiImageAck", handle: (m, s, reply) => reply({ ok: true }) } });
  }
  boot();
  const send = (message, id = 1) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timeout: ${message.type}`)), 1500);
    listener(message, { tab: { id, url: urls.get(id) } }, result => {
      clearTimeout(timer); resolve(result);
    });
  });
  return {
    send, local, deliveries, injections, boot, urls,
    close: id => onRemoved(id), startup: () => onStartup(),
    advance(ms) { now += ms; },
    now: () => now,
    alarm: () => alarm({ name: 'monitor-recovery' }),
    start: (id = 1) => send({ type: 'setMonitoring', enabled: true, tabId: id, url: urls.get(id) }, id),
    status: (key, text, extra = {}, id = 1) => send({ type: 'status', url: urls.get(id),
      isGenerating: false, responseKey: key, latestResponseText: text,
      latestResponseIsSubstantive: true, composerEmpty: true, ...extra }, id),
    ack: (action = 'sendContinue', id = 1) => send({ type: 'commandResult', action, ok: true, url: urls.get(id) }, id),
    view: (id = 1) => send({ type: 'getMonitorStatus', tabId: id, url: urls.get(id) }, id),
  };
}

test('Gemini uses shared prompts, independent models, and no handoff threshold', async () => {
  const h = harness({ reviewWorkflow: true }); // Legacy global value must not opt new tabs in.
  await h.start();
  await h.start(2);
  assert.equal((await h.send({ type: 'getSettings', tabId: 1 })).settings.reviewWorkflow, false);
  const role = await h.send({ type: 'isTargetTab' });
  assert.equal(role.preferredModel, 'Neon');
  assert.equal(role.preferredReasoning, '');
  assert.equal((await h.send({ type: 'isTargetTab' }, 2)).preferredModel, 'GPT-6.2');
  await h.send({ type: 'saveSettings', tabId: 1, settings: { preferredGeminiModel: 'Hydrogen', reviewWorkflow: false } });
  await h.send({ type: 'saveContinuePreset', index: 0, text: 'Finish the agreed experiment.' });
  await h.send({ type: 'historyScanComplete', url: geminiUrl, workedSeconds: 20000 });
  const action = await h.status('first', 'More work remains.');
  assert.equal(action.action, 'sendContinue');
  assert.match(action.prompt, /Finish the agreed experiment/);
  assert.doesNotMatch(action.prompt, /Remote computer|120 model calls/);
  assert.match(action.prompt, /Goal contract/);
  const gptAction = await h.status('gpt-first', 'More work remains.', {}, 2);
  assert.match(gptAction.prompt, /Finish the agreed experiment/);
  assert.doesNotMatch(gptAction.prompt, /My Gemini usage is charged per turn|MONITOR_SLEEP_MINUTES/);
  assert.equal((await h.send({ type: 'manualSwap', tabId: 1 })).ok, false);
  assert.deepEqual(Array.from(h.injections[0].files), ['gemini.js', 'gemini-images.js', 'content.js']);
  h.boot();
  const restarted = (await h.send({ type: 'getSettings', tabId: 1 })).settings;
  assert.equal(restarted.preferredGeminiModel, 'Hydrogen');
  assert.equal(restarted.preferredModel, 'GPT-6.2');
  assert.equal(restarted.reviewWorkflow, false);
  await h.send({ type: 'saveSettings', tabId: 1, settings: { reviewWorkflow: true } });
  h.boot();
  assert.equal((await h.send({ type: 'getSettings', tabId: 1 })).settings.reviewWorkflow, true);
});

test('Remote computer waits stay in the active turn and count as work across restart', async () => {
  const h = harness(); await h.start();
  const first = await h.status('initial', 'Work remains.');
  assert.doesNotMatch(first.prompt, /Remote computer|120 model calls/);
  assert.doesNotMatch(first.prompt, /480|540|600|sleep cap|per-call timeout/);
  assert.doesNotMatch(first.prompt, /MONITOR_SLEEP_MINUTES/);
  await h.ack();
  await h.status('', '', { isGenerating: true });
  h.advance(480000);
  h.boot();
  assert.equal((await h.status('', '', { isGenerating: true })).action, undefined);
  assert.equal((await h.view()).workedSeconds, 480);
  assert.equal((await h.view()).isGenerating, true);
  h.advance(60000);
  const next = await h.status('wait-done', 'The result is ready.', { latestUserText: first.prompt });
  assert.equal(next.action, 'sendContinue');
  assert.equal((await h.view()).workedSeconds, 540);
  await h.ack();
  assert.equal((await h.status('wait-done', 'The result is ready.')).action, undefined);
});

test('Housekeeping and Reconsider continue on each completed reply', async () => {
  const h = harness(); await h.start();
  await h.send({ type: 'saveSettings', tabId: 1, settings: { housekeeping: true, shortContinue: true } });
  let action = await h.status('initial', 'Work remains.');
  await h.ack();
  for (let i = 1; i <= 3; i++) {
    action = await h.status(`goal-${i}`, 'Work remains.', { latestUserText: action.prompt });
    await h.ack();
  }
  assert.match(action.prompt, /Housekeeping contract/);
  action = await h.status('cleanup-working', 'Work remains.', { latestUserText: action.prompt });
  assert.equal(action.prompt, 'Continue the Housekeeping contract.');
  await h.ack();
  action = await h.status('cleanup-done', 'HOUSEKEEPING_FINISHED', { latestUserText: action.prompt });
  assert.match(action.prompt, /Goal contract/);
  await h.ack();
  action = await h.status('goal-done', 'TASK_FINISHED', { latestUserText: action.prompt });
  assert.equal(action.action, 'sendTerminalReview');
  await h.ack('sendTerminalReview');
  action = await h.status('review-working', 'Checking the evidence.', { latestUserText: action.prompt });
  assert.equal(action.action, 'sendTerminalReview');
  assert.match(action.prompt, /Reconsider contract/);
  await h.ack('sendTerminalReview');
  await h.status('review-done', 'RECONSIDER_FINISHED', { latestUserText: action.prompt });
  assert.equal((await h.view()).status, 'finished');
  assert.equal((await h.view()).paused, true);
});

test('monitor sleep survives restart, wakes once, and excludes idle time', async () => {
  const h = harness(); await h.start();
  await h.status('', '', { isGenerating: true });
  h.advance(60000);
  const reply = 'Work pending.\nMONITOR_SLEEP_MINUTES=30';
  assert.equal((await h.status('sleep', reply)).action, undefined);
  const wakeAt = h.now() + 30 * 60000;
  assert.equal((await h.view()).wakeAt, wakeAt);
  assert.equal((await h.view()).phase, 'sleeping');
  assert.equal((await h.view()).workedSeconds, 60);
  h.advance(29 * 60000); h.boot();
  assert.equal((await h.view()).wakeAt, wakeAt);
  assert.equal((await h.status('sleep', reply)).action, undefined);
  assert.equal((await h.view()).workedSeconds, 60);
  h.advance(60000); await h.alarm();
  assert.equal(h.deliveries.at(-1).message.type, 'wakeMonitor');
  assert.equal((await h.status('sleep', reply, { composerEmpty: false })).action, undefined);
  const action = await h.status('sleep', reply);
  assert.equal(action.action, 'sendContinue');
  await h.ack(); h.boot();
  assert.equal((await h.status('sleep', reply)).action, undefined);
  assert.equal((await h.view()).wakeAt, null);
});

test('fresh starts ignore old requests; running replies can request a new wait', async () => {
  const h = harness(); await h.start();
  const reply = 'MONITOR_SLEEP_MINUTES=60';
  assert.equal((await h.status('old', reply)).action, 'sendContinue');
  assert.equal((await h.view()).wakeAt, null);
  await h.ack();
  await h.status('', '', { isGenerating: true });
  await h.status('new', reply);
  assert.equal((await h.view()).phase, 'sleeping');
  await h.send({ type: 'setMonitoring', enabled: false, tabId: 1 });
  await h.start();
  assert.equal((await h.status('new', reply)).action, 'sendContinue');
  assert.equal((await h.view()).wakeAt, null);
});

test('a newly accepted prompt can request sleep even if generation was not observed', async () => {
  const h = harness(); await h.start();
  const sent = await h.send({ type: 'sendCyclePrompt', tabId: 1, url: geminiUrl, kind: 'housekeeping' });
  assert.equal(sent.ok, true);
  await h.status('fast-reply', 'MONITOR_SLEEP_MINUTES=30');
  assert.equal((await h.view()).phase, 'sleeping');
});

test('monitor waits respect Pause and are superseded by a running user turn', async () => {
  const h = harness(); await h.start();
  await h.status('', '', { isGenerating: true });
  await h.status('sleep', 'MONITOR_SLEEP_MINUTES=60');
  await h.send({ type: 'setPaused', tabId: 1, paused: true });
  h.advance(61 * 60000); h.boot();
  await h.alarm();
  assert.ok(h.deliveries.every(entry => entry.message.type !== 'wakeMonitor'));
  assert.equal((await h.status('sleep', 'MONITOR_SLEEP_MINUTES=60')).action, undefined);
  await h.send({ type: 'setPaused', tabId: 1, paused: false });
  await h.status('', '', { isGenerating: true });
  assert.equal((await h.view()).wakeAt, null);
  assert.equal((await h.status('manual', 'New work remains.')).action, 'sendContinue');
});

test('sleep markers require a valid final line and only affect Gemini', async () => {
  for (const text of ['MONITOR_SLEEP_MINUTES=29', 'MONITOR_SLEEP_MINUTES=1441',
    'MONITOR_SLEEP_MINUTES=30.5', 'Example MONITOR_SLEEP_MINUTES=30',
    'MONITOR_SLEEP_MINUTES=30\nMore text']) {
    const h = harness(); await h.start();
    await h.status('', '', { isGenerating: true });
    assert.equal((await h.status('invalid', text)).action, 'sendContinue');
    assert.equal((await h.view()).wakeAt, null);
  }
  const h = harness(); await h.start(2);
  await h.status('', '', { isGenerating: true }, 2);
  assert.equal((await h.status('gpt', 'MONITOR_SLEEP_MINUTES=60', {}, 2)).action, 'sendContinue');
});

test('quota pauses stop continuations and retain sanitized banner evidence across restart', async () => {
  const h = harness(); await h.start();
  const evidence = { text: 'You have reached your Neon usage limit. Reset tomorrow. user@example.com https://example.com/private',
    structure: 'div.usage-limit-banner role=alert', composerDisabled: true };
  await h.send({ type: 'setPaused', tabId: 1, paused: true, reason: 'usage-limit', evidence });
  h.advance(3600000);
  assert.equal((await h.status('ready', 'Keep working.')).action, undefined);
  assert.equal((await h.view()).paused, true);
  assert.match((await h.view()).issue, /quota resets/);
  const logs = await h.send({ type: 'getDiagnostics' });
  const quota = logs.events.find(entry => entry.event === 'quota-limit');
  assert.match(quota.quotaNotice, /Neon usage limit/);
  assert.doesNotMatch(quota.quotaNotice, /user@example|https:/);
  assert.equal(quota.quotaStructure, 'div.usage-limit-banner role=alert');
  assert.equal(h.local.quotaObservations.length, 1);
  h.local.diagnostics = []; // Dedicated evidence outlives ordinary log rotation.
  h.boot();
  assert.equal((await h.view()).paused, true);
  assert.equal((await h.send({ type: 'getDiagnostics' })).events.filter(entry => entry.event === 'quota-limit').length, 1);
});

test('obsolete markers in stale replies do not advance Reconsider', async () => {
  const h = harness(); await h.start();
  const review = await h.status('finished', 'TASK_FINISHED');
  assert.equal(review.action, 'sendTerminalReview');
  await h.ack('sendTerminalReview');
  assert.equal((await h.status('old-sleep', 'MONITOR_SLEEP_MINUTES=15', { latestUserText: 'An older prompt' })).action, undefined);
  assert.equal((await h.view()).wakeAt, null);
  assert.equal((await h.view()).phase, 'waiting-for-terminal-review');
});

test('resuming after a quota reset retries an unsent automated prompt', async () => {
  const h = harness(); await h.start();
  const action = await h.status('before-quota', 'Work remains.');
  await h.send({ type: 'commandResult', url: geminiUrl, action: 'sendContinue', ok: false, reason: 'send-button-unavailable' });
  await h.send({ type: 'setPaused', tabId: 1, paused: true, reason: 'usage-limit', evidence: { text: 'Neon usage limit reached.' } });
  h.advance(3600000);
  await h.send({ type: 'setPaused', tabId: 1, paused: false });
  assert.equal((await h.view()).issue, '');
  const retry = await h.status('before-quota', 'Work remains.');
  assert.equal(retry.action, 'sendContinue');
  assert.equal(retry.prompt, action.prompt);
});

test('Gemini repeats the full Goal after four short continuations across rounds and restarts', async () => {
  const h = harness(); await h.start();
  await h.send({ type: 'saveSettings', tabId: 1, settings: { shortContinue: true } });
  await h.send({ type: 'saveContinuePreset', index: 0, text: 'Finish the agreed experiment.' });
  await h.send({ type: 'saveAgentInstructions', text: '# Style\nKeep language clear.' });
  await h.send({ type: 'historyScanComplete', url: geminiUrl, workedSeconds: 20000 });
  const first = await h.status('initial', 'Work remains.');
  assert.match(first.prompt, /^This is an automated continuation/);
  assert.doesNotMatch(first.prompt, /compaction|harness|Gemini Task guidance|If an external job|Do not create a Gemini scheduled/);
  assert.match(first.prompt, /Global AGENTS.md/);
  assert.doesNotMatch(first.prompt, /My Gemini usage|Remote computer/);
  await h.ack();
  let previous = first;
  for (let round = 0; round < 2; round++) {
    for (let i = 1; i <= 4; i++) {
      const next = await h.status(`goal-${round}-${i}`, 'Work remains.', { latestUserText: `@DevSpace Laptop ${previous.prompt}` });
      assert.equal(next.prompt, 'Continue.');
      if (i === 2) {
        await h.send({ type: 'commandResult', url: geminiUrl, action: 'sendContinue', ok: false, reason: 'send-button-unavailable' });
        h.advance(60000);
        h.boot();
        const retry = await h.status(`goal-${round}-${i}`, 'Work remains.', { latestUserText: previous.prompt, composerEmpty: false });
        assert.equal(retry.prompt, next.prompt);
      }
      await h.ack();
      if (i === 2) h.boot();
      previous = next;
    }
    const refresh = await h.status(`refresh-${round}`, 'Work remains.', { latestUserText: previous.prompt });
    assert.equal(refresh.prompt, first.prompt);
    await h.ack();
    previous = refresh;
  }
  const next = await h.status('next-short', 'Work remains.', { latestUserText: previous.prompt });
  assert.equal(next.prompt, 'Continue.');
  const logs = await h.send({ type: 'getDiagnostics' });
  assert.equal(logs.events.filter(entry => entry.event === 'action-requested').at(-1).promptMode, 'goal-continue');
  await h.send({ type: 'sendCyclePrompt', tabId: 1, url: geminiUrl, kind: 'housekeeping' });
  assert.match(h.deliveries.at(-1).message.prompt, /Housekeeping/);
  assert.doesNotMatch(h.deliveries.at(-1).message.prompt, /My Gemini usage|Remote computer/);
  await h.send({ type: 'saveContinuePreset', index: 0, text: first.prompt });
  assert.equal((await h.send({ type: 'getSettings', tabId: 1 })).settings.continuePrompt, 'Finish the agreed experiment.');
});

test('Gemini refreshes changed instructions immediately and counts only accepted sends', async () => {
  const h = harness(); await h.start();
  await h.send({ type: 'saveSettings', tabId: 1, settings: { shortContinue: true } });
  const first = await h.status('first', 'Work remains.');
  await h.send({ type: 'commandResult', url: geminiUrl, action: 'sendContinue', ok: false, reason: 'send-button-unavailable' });
  h.advance(60000);
  h.boot();
  const retry = await h.status('first', 'Work remains.');
  assert.equal(retry.prompt, first.prompt);
  await h.ack();
  let next = await h.status('second', 'Work remains.', { latestUserText: first.prompt });
  assert.equal(next.prompt, 'Continue.');
  await h.ack();
  await h.send({ type: 'saveContinuePreset', index: 0, text: 'Verify the updated goal.' });
  next = await h.status('third', 'Work remains.', { latestUserText: next.prompt });
  assert.match(next.prompt, /Verify the updated goal/);
  assert.doesNotMatch(next.prompt, /Remote computer|120 model calls/);
  await h.ack();
  await h.send({ type: 'saveAgentInstructions', text: '# Style\nUse clear language.' });
  next = await h.status('fourth', 'Work remains.', { latestUserText: next.prompt });
  assert.equal(next.prompt.split('Global AGENTS.md').length - 1, 1);
  await h.ack();
  const review = await h.status('finished', 'TASK_FINISHED', { latestUserText: next.prompt });
  await h.ack('sendTerminalReview');
  const continued = await h.status('review-continues', 'Checking the evidence.', { latestUserText: review.prompt });
  assert.equal(continued.prompt, review.prompt);
  assert.equal(continued.prompt.split('Global AGENTS.md').length - 1, 1);
});

test('Reconsider resumes the same contract after its requested wait', async () => {
  const h = harness(); await h.start();
  const review = await h.status('finished', 'TASK_FINISHED');
  await h.ack('sendTerminalReview');
  await h.status('', '', { isGenerating: true });
  await h.status('review-wait', 'MONITOR_SLEEP_MINUTES=45', { latestUserText: review.prompt });
  assert.equal((await h.view()).phase, 'sleeping');
  h.boot(); h.advance(45 * 60000);
  const action = await h.status('review-wait', 'MONITOR_SLEEP_MINUTES=45', { latestUserText: review.prompt });
  assert.equal(action.action, 'sendTerminalReview');
  assert.equal(action.prompt, review.prompt);
});

test('old full prompts do not retain obsolete sleep markers or wait caps', async () => {
  const h = harness(); await h.start();
  await h.send({ type: 'saveContinuePreset', index: 0, text: 'Finish the agreed experiment.' });
  const first = await h.status('initial', 'Work remains.');
  await h.ack();
  const oldPrompt = first.prompt + '\n\n'
    + "The user's Gemini quota is counted per turn.\n\nEnd with MONITOR_SLEEP_MINUTES=N to wait.";
  await h.send({ type: 'saveContinuePreset', index: 0, text: oldPrompt });
  assert.equal((await h.send({ type: 'getSettings', tabId: 1 })).settings.continuePrompt, 'Finish the agreed experiment.');
  const review = await h.status('finished', 'TASK_FINISHED');
  await h.ack('sendTerminalReview');
  const state = h.local.runtime.states[1];
  state.terminalReviewPrompt = review.prompt + '\n\n'
    + 'My Gemini usage is charged per turn.\n\nSleep 480–540 seconds below the 600-second timeout.';
  state.phase = 'sleeping'; state.sleepResumePhase = 'waiting-for-terminal-review';
  state.wakeAt = h.now() + 86400000;
  const previousReview = state.terminalReviewPrompt;
  h.boot(); h.advance(86400000);
  const refreshed = await h.status('old-review', 'Work remains.', { latestUserText: previousReview });
  assert.equal(refreshed.action, 'sendTerminalReview');
  assert.doesNotMatch(refreshed.prompt, /MONITOR_SLEEP_MINUTES/);
  assert.doesNotMatch(refreshed.prompt, /480|540|600-second/);
  assert.doesNotMatch(refreshed.prompt, /My Gemini usage|Remote computer/);
});

test('model automation defaults to unchecked and persists its toggle for new tabs', async () => {
  const h = harness();
  assert.equal((await h.send({ type: 'getSettings', tabId: 1 })).settings.enforceModelPreferences, false);
  await h.send({ type: 'saveSettings', tabId: 1, settings: { enforceModelPreferences: true } });
  assert.equal((await h.send({ type: 'getSettings', tabId: 2 })).settings.enforceModelPreferences, true);
  await h.send({ type: 'saveSettings', tabId: 2, settings: { enforceModelPreferences: false } });
  assert.equal((await h.send({ type: 'getSettings', tabId: 3 })).settings.enforceModelPreferences, false);
  assert.equal((await h.send({ type: 'getSettings', tabId: 1 })).settings.enforceModelPreferences, true,
    'existing per-tab opt-in stays intact');
});

test('short continue checkbox and per-tab count control the custom/generic loop on Gemini', async () => {
  const h = harness();
  await h.send({ type: 'saveContinuePreset', index: 0, text: 'Finish the experiment.' });
  await h.start(1);
  await h.send({ type: 'saveSettings', tabId: 1, settings: { shortContinue: true, shortContinueCount: 1 } });
  const first = await h.status('t1', 'Work remains.');
  assert.match(first.prompt, /Finish the experiment\./);
  await h.ack();
  const generic1 = await h.status('t2', 'Work remains.', { latestUserText: first.prompt });
  assert.equal(generic1.prompt, 'Continue.');
  await h.ack();
  const custom2 = await h.status('t3', 'Work remains.', { latestUserText: generic1.prompt });
  assert.equal(custom2.prompt, first.prompt);
  await h.ack();
  const generic2 = await h.status('t4', 'Work remains.', { latestUserText: custom2.prompt });
  assert.equal(generic2.prompt, 'Continue.');
  await h.ack();

  await h.send({ type: 'saveSettings', tabId: 1, settings: { shortContinue: false } });
  const custom3 = await h.status('t5', 'Work remains.', { latestUserText: generic2.prompt });
  assert.equal(custom3.prompt, first.prompt);
  await h.ack();
  const custom4 = await h.status('t6', 'Work remains.', { latestUserText: custom3.prompt });
  assert.equal(custom4.prompt, first.prompt);
  await h.ack();

  h.urls.set(3, 'https://gemini.google.com/u/0/app/other-task');
  await h.start(3);
  assert.equal((await h.send({ type: 'getSettings', tabId: 3 })).settings.shortContinue, false);
  const otherFirst = await h.status('o1', 'Work remains.', {}, 3);
  await h.ack('sendContinue', 3);
  const otherNoShort = await h.status('o-no-short', 'Work remains.', { latestUserText: otherFirst.prompt }, 3);
  assert.equal(otherNoShort.prompt, otherFirst.prompt, 'short continue defaults to off on new tabs');
  await h.ack('sendContinue', 3);
  await h.send({ type: 'saveSettings', tabId: 3, settings: { shortContinue: true } });
  let prev = otherFirst;
  for (let i = 1; i <= 4; i++) {
    const next = await h.status(`o-short-${i}`, 'Work remains.', { latestUserText: prev.prompt }, 3);
    assert.equal(next.prompt, 'Continue.');
    await h.ack('sendContinue', 3);
    prev = next;
  }
  const otherRepeat = await h.status('o-repeat', 'Work remains.', { latestUserText: prev.prompt }, 3);
  assert.equal(otherRepeat.prompt, otherFirst.prompt);
});

test('passive Gemini tracking records work, sleep, and idle without clicking Monitor', async () => {
  const h = harness();
  await h.send({
    type: 'passiveStatus', url: geminiUrl, isGenerating: false,
    responseKey: 'old-reply', latestResponseText: 'Done earlier.\nMONITOR_SLEEP_MINUTES=60',
  }, 1);
  let view = await h.view();
  assert.equal(view.isCurrentTab, false);
  assert.equal(view.isGenerating, false);
  assert.equal(view.wakeAt, null);

  await h.send({ type: 'passiveStatus', url: geminiUrl, isGenerating: true }, 1);
  h.advance(10 * 60000);
  view = await h.view();
  assert.equal(view.isCurrentTab, false);
  assert.equal(view.isGenerating, true);
  assert.equal(view.threadTime.workedSeconds, 600);

  await h.send({
    type: 'passiveStatus', url: geminiUrl, isGenerating: false,
    responseKey: 'new-sleep', latestResponseText: 'Waiting for job.\nMONITOR_SLEEP_MINUTES=30',
  }, 1);
  h.advance(20 * 60000);
  view = await h.view();
  assert.equal(view.isGenerating, false);
  assert.ok(view.wakeAt > h.now());
  assert.equal(view.threadTime.sleepSeconds, 1200);

  h.advance(20 * 60000);
  view = await h.view();
  assert.equal(view.wakeAt, null);
  assert.equal(view.threadTime.sleepSeconds, 1800);
  assert.equal(view.threadTime.trackedSeconds, 600 + 2400);

  await h.close(1);
  h.advance(3600000);
  view = await h.view();
  assert.equal(view.threadTime.trackedSeconds, 3000);
});


test('native image steering preserves the active Reconsider contract across restart', async () => {
  const h = harness(); await h.start();
  const review = await h.status('finished', 'TASK_FINISHED');
  await h.ack('sendTerminalReview');
  const channel = '41d80f85-1e93-4f2d-a173-5156ac40a3b0';
  let previous = review.prompt + '\n\nDEVSPACE_IMAGE_CHANNEL=' + channel;
  for (let i = 0; i < 2; i++) {
    const prompt = '@DevSpace Laptop Requested image native-' + i + '. Continue the original task.\n\nDEVSPACE_IMAGE_CHANNEL=' + channel;
    await h.send({ type: 'geminiImageAck', channel, id: 'native-' + i, delivered: true, prompt, previousUserText: previous });
    previous = prompt;
  }
  h.boot();
  await h.status('verified', 'RECONSIDER_FINISHED', { latestUserText: previous.replace(/^@DevSpace Laptop /, '') });
  assert.equal((await h.view()).status, 'finished');
});
