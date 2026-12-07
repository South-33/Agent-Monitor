const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const content = fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8');
const adapter = fs.readFileSync(path.join(__dirname, '..', 'gemini.js'), 'utf8');

test('Gemini progress tracks repeated tool steps and answer changes in the latest turn only', () => {
  let steps = ['DevSpace Laptop'], answer = '', user = 'Work on this goal';
  const turn = {
    id: 'turn-id', querySelector: () => ({}),
    querySelectorAll(selector) {
      if (selector === 'user-query .query-text-line') return [{ textContent: user }];
      assert.equal(selector, '.step-text, message-content .markdown');
      return [...steps, answer].map(textContent => ({ textContent }));
    },
  };
  const ctx = { location: { hostname: 'gemini.google.com' }, document: {
    querySelectorAll(selector) { assert.equal(selector, '.conversation-container'); return [{ id: 'old' }, turn]; },
  } };
  vm.runInNewContext(adapter, ctx);
  const first = ctx.AgentMonitorGemini.progress();
  assert.equal(ctx.AgentMonitorGemini.progress().fingerprint, first.fingerprint);
  steps.push('DevSpace Laptop');
  const second = ctx.AgentMonitorGemini.progress();
  assert.notEqual(second.fingerprint, first.fingerprint, 'another identical tool call is progress');
  assert.equal(second.turnKey, first.turnKey);
  answer = 'A streamed answer';
  assert.notEqual(ctx.AgentMonitorGemini.progress().fingerprint, second.fingerprint);
  user = 'A new task';
  assert.notEqual(ctx.AgentMonitorGemini.progress().turnKey, first.turnKey);
});

test('Gemini refresh rechecks ownership, progress, drafts, and active image delivery before reloading', async () => {
  let reloads = 0, draft = '', attachment = false, quota = null, generating = true;
  let role = { target: true, paused: false }, fingerprint = 'step-1';
  const ctx = {
    stopped: false, manualActionRunning: false,
    location: { href: 'https://gemini.google.com/u/2/app/task', reload() { reloads++; } },
    sendRuntime: async () => role, sameConversation: () => true,
    hasBlockingUi: () => false, isGenerating: () => generating,
    findComposer: () => ({}), visible: () => true, composerText: () => draft,
    AgentMonitorGemini: {
      progress: () => ({ turnKey: 'turn-1', fingerprint }), taskSelected: () => true,
      hasAttachment: () => attachment, quotaEvidence: () => quota,
    },
  };
  vm.runInNewContext(content.slice(content.indexOf('async function handleAction('), content.indexOf('async function deliverPendingHandoff(')), ctx);
  const check = () => ctx.handleAction({ action: 'refreshGemini', turnKey: 'turn-1', fingerprint: 'step-1' });
  draft = 'My draft'; await check(); draft = '';
  attachment = true; await check(); attachment = false;
  quota = {}; await check(); quota = null;
  role = { target: true, paused: true }; await check();
  role = { target: false }; await check(); role = { target: true };
  ctx.__agentMonitorImageSending = true; await check(); ctx.__agentMonitorImageSending = false;
  fingerprint = 'step-2'; await check(); fingerprint = 'step-1';
  generating = false; await check(); generating = true;
  assert.equal(reloads, 0);
  await check(); assert.equal(reloads, 1);
});

test('every Gemini continuation requires a fresh composer connector and preserves human drafts', async () => {
  let draft = '', chip = false, mentions = 0, sends = 0;
  const location = { href: 'https://gemini.google.com/u/2/app/test' };
  const composer = {};
  const ctx = {
    location, stopped: false, lastPromptFailureReason: '',
    sendRuntime: async () => ({ target: true, paused: false }),
    sameConversation: url => url === location.href,
    isGenerating: () => false, hasBlockingUi: () => false,
    findComposer: () => composer, visible: () => true,
    waitFor: async predicate => Boolean(predicate()),
    normalizedText: text => text.trim(), comparableText: text => text.trim(),
    composerText: () => draft,
    clearComposer: async () => { draft = ''; return true; },
    setComposerText: async (_, text) => { draft = text; return true; },
    pluginSelected: () => chip, isPluginLabel: text => text.includes('DevSpace'),
    configuredPluginName: 'devspace laptop',
    pluginLookupValues: () => ['@devspace laptop', '@devspacelaptop', '@devspace'],
    isPluginLookupPrefix: text => ['@devspace laptop', '@devspacelaptop', '@devspace'].some(v => v.startsWith(String(text || '').toLowerCase())),
    submitComposer: async (_, url, requirePlugin) => {
      assert.equal(requirePlugin, true);
      assert.equal(chip, true);
      assert.equal(url, location.href);
      sends++; chip = false; draft = ''; return true;
    },
    AgentMonitorGemini: {
      ensureTask: async () => true,
      selectConnector: async ({ query, canAct }) => {
        assert.equal(query, 'devspace laptop');
        if (draft || !await canAct()) return false;
        mentions++; chip = true; return true;
      },
    },
  };
  vm.runInNewContext(content.slice(content.indexOf('async function geminiCanAct('),
    content.indexOf('async function manualSwap(')), ctx);
  for (const prompt of ['Goal contract', 'Housekeeping contract', 'Reconsider contract']) {
    assert.equal(await ctx.sendPrompt(prompt), true);
  }
  assert.equal(mentions, 3);
  assert.equal(sends, 3);
  draft = 'A human draft';
  assert.equal(await ctx.sendPrompt('Goal contract'), false);
  assert.equal(draft, 'A human draft');
  assert.equal(sends, 3);
  draft = '';
  ctx.AgentMonitorGemini.hasAttachment = () => true;
  assert.equal(await ctx.sendPrompt('Goal contract'), false);
  assert.equal(sends, 3, 'an image-only draft must prevent automated sending');
  assert.equal(mentions, 3, 'an image-only draft must not be changed to select a connector');
  ctx.AgentMonitorGemini.hasAttachment = () => false;
  ctx.AgentMonitorGemini.selectConnector = async () => false;
  assert.equal(await ctx.sendPrompt('Goal contract'), false);
  assert.equal(sends, 3, 'a missing connector must prevent sending');
  ctx.AgentMonitorGemini.ensureTask = async () => false;
  assert.equal(await ctx.sendPrompt('Goal contract'), false);
  assert.equal(ctx.lastPromptFailureReason, 'task-mode-required');
});

test('Task selection reads Gemini buttons with aria-pressed and never treats Chat as Task', async () => {
  let selected = false;
  const task = { textContent: 'Task', getBoundingClientRect: () => ({ width: 50, height: 30 }),
    getAttribute: name => name === 'aria-pressed' ? String(selected) : null,
    click() { selected = true; } };
  const ctx = { location: { hostname: 'gemini.google.com' },
    document: { querySelector: () => null, querySelectorAll: () => [task] },
    getComputedStyle: () => ({ visibility: 'visible' }) };
  vm.runInNewContext(adapter, ctx);
  assert.equal(ctx.AgentMonitorGemini.taskSelected(), false);
  assert.equal(await ctx.AgentMonitorGemini.ensureTask({ waitFor: async predicate => predicate(), canAct: async () => true }), true);
  assert.equal(ctx.AgentMonitorGemini.taskSelected(), true);
});

test('existing Tasks are recognized by their rendered status footer without a pill or toggle', async () => {
  let status = {};
  const ctx = { location: { hostname: 'gemini.google.com' }, document: {
    querySelector: selector => selector === 'model-response remy-goal-status-footer [data-test-id="status-container"]' ? status : null,
    querySelectorAll: () => [],
  } };
  vm.runInNewContext(adapter, ctx);
  assert.equal(ctx.AgentMonitorGemini.taskSelected(), true);
  assert.equal(await ctx.AgentMonitorGemini.ensureTask({
    waitFor: async () => { throw new Error('Task is already confirmed'); },
    canAct: async () => { throw new Error('Task controls must not be changed'); },
  }), true);
  status = null;
  assert.equal(ctx.AgentMonitorGemini.taskSelected(), false, 'ordinary Complete text is not Task evidence');
});

test('Task verification waits for controls to mount after a page refresh', async () => {
  let pill = null;
  const ctx = { location: { hostname: 'gemini.google.com' }, document: {
    querySelector: selector => selector === 'remy-plan-pill' ? pill : null,
    querySelectorAll: () => [],
  } };
  vm.runInNewContext(adapter, ctx);
  assert.equal(await ctx.AgentMonitorGemini.ensureTask({
    waitFor: async (predicate, timeout) => { assert.equal(timeout, 4000); pill = {}; return predicate(); },
    canAct: async () => { throw new Error('No selection is needed after loading'); },
  }), true);
});

test('a loading Gemini composer or running reply cannot trigger a Task-mode pause', async () => {
  let generating = true, composerReady = true, checks = 0;
  const messages = [];
  const ctx = {
    stopped: false, scanRunning: false, manualActionRunning: false, blockingUiRunning: false,
    location: { href: 'https://gemini.google.com/u/2/app/task' },
    AgentMonitorGemini: { taskSelected: () => false, quotaEvidence: () => null,
      ensureTask: async () => { checks++; return false; } },
    sendRuntime: async message => { messages.push(message); return { target: true }; },
    isGenerating: () => generating, visible: () => composerReady, findComposer: () => ({}),
    sameConversation: () => true, waitFor: async predicate => predicate(),
    console: { error(...args) { throw new Error(args.join(' ')); } },
  };
  vm.runInNewContext(content.slice(content.indexOf('async function scan()'), content.indexOf('function scheduleScan(')), ctx);
  await ctx.scan();
  generating = false; composerReady = false;
  await ctx.scan();
  assert.equal(checks, 0);
  assert.equal(messages.some(m => m.type === 'setPaused'), false);
  composerReady = true;
  await ctx.scan();
  assert.equal(checks, 1);
  assert.equal(messages.at(-1).reason, 'task-mode-required', 'a loaded unconfirmed Chat remains guarded');
});

test('quota text must show an exhausted limit or a reset notice with a disabled composer', () => {
  const ctx = { location: { hostname: 'gemini.google.com' } };
  vm.runInNewContext(adapter, ctx);
  const detect = ctx.AgentMonitorGemini.isQuotaNotice;
  assert.equal(detect("You've hit your usage limit. Try again later."), true);
  assert.equal(detect('Neon limit reached. Resets at 4 PM.'), true);
  assert.equal(detect('Your usage quota resets tomorrow.', true), true);
  assert.equal(detect('Your usage quota resets tomorrow.', false), false);
  assert.equal(detect('A file exceeded the size limit.', true), false);
  assert.equal(detect('Training completed. Please review the results.'), false);
});

test('quota evidence comes from the composer area and excludes conversation text and its ancestors', () => {
  const node = (text, { inChat = false, containsChat = false } = {}) => ({
    innerText: text, textContent: text, tagName: 'DIV', classList: ['usage-banner'],
    getBoundingClientRect: () => ({ width: 200, height: 40 }),
    getAttribute: name => name === 'role' ? 'alert' : null,
    closest: () => inChat ? {} : null,
    matches: () => false,
    querySelector: () => containsChat ? {} : null,
    contains: () => false,
  });
  const chat = node('You have reached your usage limit. Try again tomorrow.', { inChat: true });
  const wrapper = node(chat.innerText, { containsChat: true });
  const banner = node('Neon usage limit reached. Resets tomorrow.');
  let nodes = [wrapper, chat, banner];
  const root = { querySelectorAll: () => nodes };
  const input = { parentElement: { parentElement: root } };
  const composer = { closest: () => input, getAttribute: name => name === 'contenteditable' ? 'false' : null };
  const ctx = { location: { hostname: 'gemini.google.com' },
    getComputedStyle: () => ({ visibility: 'visible' }),
    document: { querySelector: () => composer } };
  vm.runInNewContext(adapter, ctx);
  const evidence = ctx.AgentMonitorGemini.quotaEvidence();
  assert.equal(evidence.text, banner.innerText);
  assert.equal(evidence.composerDisabled, true);
  assert.equal(evidence.structure, 'div.usage-banner role=alert');
  nodes = [wrapper, chat];
  assert.equal(ctx.AgentMonitorGemini.quotaEvidence(), null);
});

test('observed Gemini quota banners retain reset details without action buttons or duplicate screen-reader text', () => {
  const title = 'You’ve reached your current usage limit';
  const reset = 'Tasks will be available again on Nov 28 at 2:29 PM, or upgrade for higher limits.';
  const node = (text, tagName = 'DIV') => ({
    innerText: text, textContent: text, tagName, classList: [],
    getBoundingClientRect: () => ({ width: 300, height: 40 }),
    getAttribute: () => null, closest: () => null, contains: () => false,
    matches: () => false, querySelector: () => null,
  });
  const heading = node(title, 'H2');
  const description = node(reset);
  const fullBanner = node(`${title}\n${reset}\nSee usage\nUpgrade`, 'GEMINI-QUOTA-BANNER');
  fullBanner.matches = selector => selector.includes('gemini-quota-banner');
  fullBanner.querySelector = selector => ({
    '[data-test-id="gem-banner-title-input"]': heading,
    '[data-test-id="gem-banner-description-input"]': description,
  })[selector] || null;
  let candidates = [node(title), fullBanner];
  const root = { querySelectorAll: () => candidates };
  const input = { parentElement: { parentElement: root } };
  const composer = { closest: () => input, getAttribute: name => name === 'contenteditable' ? 'false' : null };
  const ctx = { location: { hostname: 'gemini.google.com' },
    document: { querySelector: () => composer }, getComputedStyle: () => ({ visibility: 'visible' }) };
  vm.runInNewContext(adapter, ctx);
  assert.equal(ctx.AgentMonitorGemini.quotaEvidence().text, `${title} ${reset}`);
  assert.equal(ctx.AgentMonitorGemini.quotaEvidence().composerDisabled, true);

  const compactText = 'Limit reached · Resets 2:29 PM';
  const compact = node(`Limit reached. Resets 2:29 PM ${compactText} See usage Upgrade`);
  compact.matches = selector => selector.includes('.inline-upgrade-banner-row');
  compact.querySelector = selector => selector === '.inline-upgrade-banner-text' ? node(compactText) : null;
  candidates = [compact];
  assert.equal(ctx.AgentMonitorGemini.quotaEvidence().text, compactText);
});
