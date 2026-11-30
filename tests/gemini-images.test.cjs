const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { randomUUID } = require('node:crypto');
const source = fs.readFileSync(path.join(__dirname, '..', 'gemini-images.js'), 'utf8');

function fixture() {
  let draft = '', attached = false, quota = null, typedDuringPaste = false, mentionMenu = false, connected = true;
  const posted = [], events = new Map(), storage = new Map();
  const attachment = {};
  const button = { disabled: false, getAttribute: () => 'false', click() { posted.push(draft); draft = ''; attached = false; } };
  const scope = { querySelectorAll: () => attached ? [attachment] : [], querySelector: () => button };
  const editor = {
    get innerText() { return draft; }, focus() {}, closest: () => scope, contains: value => value === editor,
    dispatchEvent(event) { if (event.type === 'paste') { attached = true; if (typedDuringPaste) draft = 'Human draft'; } },
  };
  const sandbox = {
    location: { hostname: 'gemini.google.com', pathname: '/u/2/app/test' },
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
    chrome: { runtime: { async sendMessage() { return { ok: true }; } } },
    AgentMonitorGemini: {
      connectorSelected: () => connected, editor: () => editor, taskSelected: () => true, quotaEvidence: () => quota,
      latestUserText: () => posted.at(-1) || 'Continue the original Goal.', async selectConnector() { return true; },
    },
    getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
  };
  sandbox.window = sandbox; sandbox.top = sandbox; sandbox.self = sandbox;
  vm.runInNewContext(source.replace('  void poll();', '  globalThis.imageTest = { channel, tagPrompt, deliver };'), sandbox);
  return { sandbox, posted, events, editor,
    draft(value) { if (arguments.length) draft = value; return draft; },
    quota(value) { quota = value; }, mentionMenu(value) { mentionMenu = value; }, connected(value) { connected = value; }, userTypesDuringPaste() { typedDuringPaste = true; } };
}

const image = { id: randomUUID(), name: 'sample.png', mimeType: 'image/png', data: 'AA==' };

test('native image handoff works independently of monitoring and preserves the channel', async () => {
  const h = fixture(); h.draft('My task');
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

test('routing tags leave connector selection and unrelated Task prompts alone', () => {
  const h = fixture(), key = { key: 'Enter', target: h.editor };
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
