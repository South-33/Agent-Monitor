const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { randomUUID } = require('node:crypto');
const source = fs.readFileSync(path.join(__dirname, '..', 'gemini-images.js'), 'utf8');
const background = fs.readFileSync(path.join(__dirname, '..', 'gemini-image-background.js'), 'utf8');

function registry() {
  const saved = {};
  let api;
  const boot = () => {
    const ctx = { URL, crypto: { randomUUID }, chrome: { storage: { local: {
      async get(key) { return structuredClone({ [key]: saved[key] }); },
      async set(value) { Object.assign(saved, structuredClone(value)); },
    } } } };
    vm.runInNewContext(background, ctx);
    api = ctx.AgentMonitorImages;
  };
  boot();
  return { boot, saved, request: (message, path = message.path) => new Promise(resolve =>
    api.handle(message, { tab: { url: `https://gemini.google.com${path}` } }, resolve)) };
}

function fixture({ request, storage = new Map(), pathname = '/u/2/app/test' } = {}) {
  let draft = '', attached = false, quota = null, typedDuringPaste = false, mentionMenu = false, connected = true;
  const posted = [], events = new Map();
  const attachment = {};
  const button = { disabled: false, getAttribute: () => 'false', click() {
    const event = { target: { closest: selector => selector.includes('Send message') ? button : null },
      prevented: false, preventDefault() { this.prevented = true; }, stopImmediatePropagation() {} };
    events.get('click')?.(event);
    if (!event.prevented) { posted.push(draft); draft = ''; attached = false; }
  } };
  const scope = { querySelectorAll: () => attached ? [attachment] : [], querySelector: () => button };
  const editor = {
    get innerText() { return draft; }, focus() {}, closest: () => scope, contains: value => value === editor,
    dispatchEvent(event) { if (event.type === 'paste') { attached = true; if (typedDuringPaste) draft = 'Human draft'; } },
  };
  const sandbox = {
    location: { hostname: 'gemini.google.com', pathname },
    sessionStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    crypto: { randomUUID }, Uint8Array, atob, File: class {},
    DataTransfer: class { items = { add() {} }; },
    ClipboardEvent: class { constructor(type, options) { this.type = type; Object.assign(this, options); } },
    setTimeout, clearTimeout, console,
    document: {
      querySelector: () => mentionMenu ? {} : null,
      addEventListener: (name, fn) => events.set(name, fn), removeEventListener() {},
      createRange: () => ({ selectNodeContents() {}, collapse() {} }),
      execCommand(command, _, value) { if (command === 'insertText') draft += value; return true; },
    },
    chrome: { runtime: { sendMessage: request || (async message => ({ ok: true, channel: message.channel })) } },
    AgentMonitorGemini: {
      connectorSelected: () => connected, editor: () => editor, taskSelected: () => true, quotaEvidence: () => quota,
      latestUserText: () => posted.at(-1) || 'Continue the original Goal.', async selectConnector() { return true; },
    },
    getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
  };
  sandbox.window = sandbox; sandbox.top = sandbox; sandbox.self = sandbox;
  vm.runInNewContext(source.replace('  void poll();', '  globalThis.imageTest = { channel, resolveChannel, tagPrompt, deliver };'), sandbox);
  return { sandbox, posted, events, editor, button, storage,
    draft(value) { if (arguments.length) draft = value; return draft; },
    quota(value) { quota = value; }, mentionMenu(value) { mentionMenu = value; }, connected(value) { connected = value; }, userTypesDuringPaste() { typedDuringPaste = true; } };
}

const image = { id: randomUUID(), name: 'sample.png', mimeType: 'image/png', data: 'AA==' };

test('native image handoff works independently of monitoring and preserves the channel', async () => {
  const h = fixture(); h.draft('My task');
  await h.sandbox.imageTest.resolveChannel();
  h.sandbox.imageTest.tagPrompt();
  const id = h.sandbox.imageTest.channel();
  assert.match(h.draft(), new RegExp(`DEVSPACE_IMAGE_CHANNEL=${id}$`));
  h.sandbox.imageTest.tagPrompt();
  assert.equal(h.draft().split('DEVSPACE_IMAGE_CHANNEL=').length, 2);
  h.draft('');
  const result = await h.sandbox.imageTest.deliver(image, id);
  assert.equal(result.delivered, true);
  assert.equal(result.previousUserText, 'Continue the original Goal.');
  assert.match(h.posted[0], /Inspect this native attachment directly/);
  assert.match(h.posted[0], new RegExp(id));
  assert.equal(h.sandbox.__agentMonitorImageSending, false);
});

test('image handoff does not send drafts, quota-blocked requests or a different conversation', async () => {
  for (const mode of ['draft', 'typing', 'quota', 'navigation']) {
    const h = fixture(), id = h.sandbox.imageTest.channel();
    if (mode === 'draft') h.draft('Human draft');
    if (mode === 'typing') h.userTypesDuringPaste();
    if (mode === 'quota') h.quota({ text: 'Limit reached' });
    if (mode === 'navigation') h.sandbox.location.pathname = '/u/2/app/another';
    assert.equal(await h.sandbox.imageTest.deliver(image, id), false, mode);
    assert.equal(h.posted.length, 0, mode);
    if (mode === 'draft' || mode === 'typing') assert.equal(h.draft(), 'Human draft');
  }
});

test('routing tags leave connector selection and unrelated Task prompts alone', async () => {
  const h = fixture(), key = { key: 'Enter', target: h.editor };
  await h.sandbox.imageTest.resolveChannel();
  h.draft('@DevSpace'); h.mentionMenu(true);
  h.events.get('keydown')(key);
  assert.equal(h.draft(), '@DevSpace');
  h.mentionMenu(false); h.draft('Unrelated task'); h.connected(false);
  h.events.get('keydown')(key);
  assert.equal(h.draft(), 'Unrelated task');
  h.connected(true); h.draft('Continue my DevSpace work');
  h.events.get('keydown')(key);
  assert.match(h.draft(), /DEVSPACE_IMAGE_CHANNEL=/);
});

test('one saved image channel follows the thread across tabs, account indexes, and worker restarts', async () => {
  const r = registry();
  const first = randomUUID(), second = randomUUID();
  const request = (channel, path) => ({ type: 'geminiImageChannel', channel, path });
  const [left, right] = await Promise.all([
    r.request(request(first, '/u/2/app/thread-one')),
    r.request(request(second, '/u/0/app/thread-one')),
  ]);
  assert.equal(left.channel, first);
  assert.equal(right.channel, first, 'concurrent initial tabs must agree');
  r.boot();
  assert.equal((await r.request(request(second, '/app/thread-one/'))).channel, first);
  assert.equal((await r.request(request(second, '/app/thread-two'))).channel, second);
  assert.notEqual((await r.request(request(first, '/app/thread-three'))).channel, first,
    'copied tags must not share an image route between different threads');
  assert.equal((await r.request(request(first, '/app/thread-one'), '/app/thread-two')).ok, false);
});

test('new Task creation adopts its first tag and returning to a thread restores its saved channel', async () => {
  const r = registry();
  const h = fixture({ pathname: '/u/2/app', request: message => r.request(message, h.sandbox.location.pathname) });
  await h.sandbox.imageTest.resolveChannel();
  const initial = h.sandbox.imageTest.channel();
  h.sandbox.location.pathname = '/u/2/app/new-thread';
  await h.sandbox.imageTest.resolveChannel();
  assert.equal(h.sandbox.imageTest.channel(), initial);
  h.sandbox.location.pathname = '/u/2/app/another-thread';
  await h.sandbox.imageTest.resolveChannel();
  assert.notEqual(h.sandbox.imageTest.channel(), initial);
  h.sandbox.location.pathname = '/u/2/app/new-thread';
  await h.sandbox.imageTest.resolveChannel();
  assert.equal(h.sandbox.imageTest.channel(), initial);
  const reopened = fixture({ pathname: '/app/new-thread', request: message => r.request(message) });
  await reopened.sandbox.imageTest.resolveChannel();
  assert.equal(reopened.sandbox.imageTest.channel(), initial);
});

test('a send during channel lookup waits and uses the saved channel once', async () => {
  const canonical = randomUUID();
  const h = fixture({ request: async () => ({ ok: true, channel: canonical, known: true }) });
  h.draft('Continue the goal');
  h.button.click();
  assert.equal(h.posted.length, 0);
  await new Promise(setImmediate);
  assert.equal(h.posted.length, 1);
  assert.match(h.posted[0], new RegExp(`DEVSPACE_IMAGE_CHANNEL=${canonical}$`));
});

test('channel lookup never replays a send after a draft edit or navigation', async () => {
  for (const change of ['draft', 'navigation']) {
    let release;
    const h = fixture({ request: () => new Promise(resolve => { release = resolve; }) });
    h.draft('Continue the goal'); h.button.click();
    if (change === 'draft') h.draft('Changed human draft');
    else h.sandbox.location.pathname = '/app/different';
    release({ ok: true, channel: randomUUID() });
    await new Promise(setImmediate);
    assert.equal(h.posted.length, 0);
    if (change === 'draft') assert.equal(h.draft(), 'Changed human draft');
  }
});

test('existing session and conversation tags are preserved when first registering a thread', async () => {
  const r = registry(), old = randomUUID();
  const storage = new Map([['devspace-image-channel-v1', JSON.stringify({
    path: '/app/existing', channel: old, active: true,
  })]]);
  const h = fixture({ pathname: '/app/existing', storage, request: message => r.request(message) });
  await h.sandbox.imageTest.resolveChannel();
  assert.equal(h.sandbox.imageTest.channel(), old);
  const otherOld = randomUUID();
  const fresh = fixture({ pathname: '/app/other-existing', request: message => r.request(message) });
  fresh.sandbox.AgentMonitorGemini.latestUserText = () => `Continue.\n\nDEVSPACE_IMAGE_CHANNEL=${otherOld}`;
  await fresh.sandbox.imageTest.resolveChannel();
  assert.equal(fresh.sandbox.imageTest.channel(), otherOld);
});
