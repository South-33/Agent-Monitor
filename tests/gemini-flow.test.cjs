const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const source = fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8');
const geminiUrl = 'https://gemini.google.com/u/2/app/task-one?pli=1&pageId=none';
const gptUrl = 'https://chatgpt.com/c/task-two';
const event = () => ({ addListener() {} });

function harness(initialSettings = {}) {
  const local = { settings: initialSettings };
  const session = {};
  let now = 1800000000000;
  const Clock = class extends Date { static now() { return now; } };
  const deliveries = [], injections = [];
  let listener, alarm;
  function boot() {
    const chrome = {
      runtime: { onInstalled: event(), onStartup: event(), onMessage: { addListener(fn) { listener = fn; } } },
      storage: {
        local: { async get(key) { return { [key]: structuredClone(local[key]) }; },
          async set(value) { Object.assign(local, structuredClone(value)); } },
        session: { async get(key) { return { [key]: structuredClone(session[key]) }; },
          async set(value) { Object.assign(session, structuredClone(value)); } },
      },
      scripting: { async executeScript(value) { injections.push(value); } },
      tabs: { async get(id) { return { id, url: id === 1 ? geminiUrl : gptUrl }; },
        async sendMessage(id, message) { deliveries.push({ id, message }); return { ok: true }; },
        onRemoved: event() },
      alarms: { create() {}, onAlarm: { addListener(fn) { alarm = fn; } } },
    };
    vm.runInNewContext(source, { chrome, console, URL, Date: Clock });
  }
  boot();
  const send = (message, id = 1) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timeout: ${message.type}`)), 1500);
    listener(message, { tab: { id, url: id === 1 ? geminiUrl : gptUrl } }, result => {
      clearTimeout(timer); resolve(result);
    });
  });
  return {
    send, local, deliveries, injections, boot,
    advance(ms) { now += ms; },
    now: () => now,
    alarm: () => alarm({ name: 'monitor-recovery' }),
    start: (id = 1) => send({ type: 'setMonitoring', enabled: true, tabId: id, url: id === 1 ? geminiUrl : gptUrl }, id),
    status: (key, text, extra = {}, id = 1) => send({ type: 'status', url: id === 1 ? geminiUrl : gptUrl,
      isGenerating: false, responseKey: key, latestResponseText: text,
      latestResponseIsSubstantive: true, composerEmpty: true, ...extra }, id),
    ack: (action = 'sendContinue') => send({ type: 'commandResult', action, ok: true, url: geminiUrl }),
    view: () => send({ type: 'getMonitorStatus', tabId: 1, url: geminiUrl }),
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
  assert.match(action.prompt, /Remote computer/);
  assert.match(action.prompt, /Goal contract/);
  const gptAction = await h.status('gpt-first', 'More work remains.', {}, 2);
  assert.match(gptAction.prompt, /Finish the agreed experiment/);
  assert.doesNotMatch(gptAction.prompt, /My Gemini usage is charged per turn|MONITOR_SLEEP_MINUTES/);
  assert.equal((await h.send({ type: 'manualSwap', tabId: 1 })).ok, false);
  assert.deepEqual(Array.from(h.injections[0].files), ['gemini.js', 'content.js']);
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
  assert.match(first.prompt, /Remote computer/);
  assert.match(first.prompt, /sleep within this turn for as long as needed/);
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
  await h.send({ type: 'saveSettings', tabId: 1, settings: { housekeeping: true } });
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

test('obsolete monitor sleep markers never delay the next continuation', async () => {
  for (const minutes of [5, 10, 1440]) {
    const h = harness(); await h.start();
    await h.status('', '', { isGenerating: true });
    const reply = `MONITOR_SLEEP_MINUTES=${minutes}`;
    const action = await h.status('old-marker', reply);
    assert.equal(action.action, 'sendContinue');
    assert.equal((await h.view()).wakeAt, undefined);
    await h.ack(); h.boot();
    assert.equal((await h.status('old-marker', reply)).action, undefined);
    await h.alarm();
    assert.ok(h.deliveries.every(entry => entry.message.type !== 'wakeMonitor'));
  }
});

test('upgrading an old timer resumes immediately while preserving Pause', async () => {
  for (const paused of [false, true]) {
    const h = harness(); await h.start();
    Object.assign(h.local.runtime.states[1], {
      phase: paused ? 'paused' : 'sleeping', paused,
      resumePhase: paused ? 'sleeping' : null,
      sleepResumePhase: 'watching', sleepResponseKey: 'old-marker',
      wakeAt: h.now() + 86400000, ignoreInitialSleep: true,
      cycleTask: 'goal',
    });
    h.boot();
    const view = await h.view();
    assert.equal(view.phase, paused ? 'paused' : 'watching');
    assert.equal(view.paused, paused);
    assert.equal(view.wakeAt, undefined);
    for (const field of ['wakeAt', 'sleepResumePhase', 'sleepResponseKey', 'ignoreInitialSleep']) {
      assert.equal(field in h.local.runtime.states[1], false);
    }
    if (paused) {
      assert.equal((await h.status('old-marker', 'MONITOR_SLEEP_MINUTES=1440')).action, undefined);
      await h.send({ type: 'setPaused', tabId: 1, paused: false });
    }
    assert.equal((await h.status('old-marker', 'MONITOR_SLEEP_MINUTES=1440')).action, 'sendContinue');
  }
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
  assert.equal((await h.view()).wakeAt, undefined);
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

test('Gemini repeats full guidance after four short continuations across rounds and restarts', async () => {
  const h = harness(); await h.start();
  await h.send({ type: 'saveContinuePreset', index: 0, text: 'Finish the agreed experiment.' });
  await h.send({ type: 'saveAgentInstructions', text: '# Style\nKeep language clear.' });
  await h.send({ type: 'historyScanComplete', url: geminiUrl, workedSeconds: 20000 });
  const first = await h.status('initial', 'Work remains.');
  const footer = first.prompt.slice(first.prompt.indexOf("My Gemini usage"));
  assert.match(first.prompt, /^This is an automated continuation/);
  assert.doesNotMatch(first.prompt, /compaction|harness|Gemini Task guidance|If an external job|Do not create a Gemini scheduled/);
  assert.ok(first.prompt.indexOf('Global AGENTS.md') < first.prompt.indexOf(footer));
  assert.ok(first.prompt.endsWith('The monitor continues when your turn ends.'));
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
  assert.ok(h.deliveries.at(-1).message.prompt.endsWith(footer));
  await h.send({ type: 'saveContinuePreset', index: 0, text: first.prompt });
  assert.equal((await h.send({ type: 'getSettings', tabId: 1 })).settings.continuePrompt, 'Finish the agreed experiment.');
});

test('Gemini refreshes changed instructions immediately and counts only accepted sends', async () => {
  const h = harness(); await h.start();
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
  assert.match(next.prompt, /Remote computer/);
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

test('upgrading an old Reconsider timer preserves its review contract', async () => {
  const h = harness(); await h.start();
  const review = await h.status('finished', 'TASK_FINISHED');
  await h.ack('sendTerminalReview');
  Object.assign(h.local.runtime.states[1], {
    phase: 'sleeping', sleepResumePhase: 'waiting-for-terminal-review',
    wakeAt: h.now() + 86400000, sleepResponseKey: 'old-review-wait',
  });
  h.boot();
  assert.equal((await h.view()).phase, 'waiting-for-terminal-review');
  const action = await h.status('old-review-wait', 'MONITOR_SLEEP_MINUTES=10', { latestUserText: review.prompt });
  assert.equal(action.action, 'sendTerminalReview');
  assert.equal(action.prompt, review.prompt);
});

test('old full prompts do not retain obsolete sleep markers or wait caps', async () => {
  const h = harness(); await h.start();
  await h.send({ type: 'saveContinuePreset', index: 0, text: 'Finish the agreed experiment.' });
  const first = await h.status('initial', 'Work remains.');
  await h.ack();
  const oldPrompt = first.prompt.slice(0, first.prompt.indexOf('My Gemini usage'))
    + "The user's Gemini quota is counted per turn.\n\nEnd with MONITOR_SLEEP_MINUTES=N to wait.";
  await h.send({ type: 'saveContinuePreset', index: 0, text: oldPrompt });
  assert.equal((await h.send({ type: 'getSettings', tabId: 1 })).settings.continuePrompt, 'Finish the agreed experiment.');
  const review = await h.status('finished', 'TASK_FINISHED');
  await h.ack('sendTerminalReview');
  const state = h.local.runtime.states[1];
  state.terminalReviewPrompt = review.prompt.slice(0, review.prompt.indexOf('My Gemini usage'))
    + 'My Gemini usage is charged per turn.\n\nSleep 480–540 seconds below the 600-second timeout.';
  state.phase = 'sleeping'; state.sleepResumePhase = 'waiting-for-terminal-review';
  state.wakeAt = h.now() + 86400000;
  const previousReview = state.terminalReviewPrompt;
  h.boot();
  const refreshed = await h.status('old-review', 'Work remains.', { latestUserText: previousReview });
  assert.equal(refreshed.action, 'sendTerminalReview');
  assert.doesNotMatch(refreshed.prompt, /MONITOR_SLEEP_MINUTES/);
  assert.doesNotMatch(refreshed.prompt, /480|540|600-second/);
  assert.match(refreshed.prompt, /for as long as needed/);
  assert.match(refreshed.prompt, /Remote computer/);
});
