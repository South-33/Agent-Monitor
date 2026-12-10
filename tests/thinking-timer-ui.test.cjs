const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "..", "popup.js"), "utf8");
const start = source.indexOf("function formatCountdown(milliseconds)");
const end = source.indexOf("function showNotice", start);
assert.ok(start >= 0 && end > start, "progress renderer not found");

let now = 1_000_000;
const attributes = new Map();
const sandbox = {
  Date: { now: () => now },
  progress: {
    setAttribute(name, value) { attributes.set(name, value); },
    style: { setProperty(name, value) { attributes.set(name, value); } },
  },
  workedText: {},
  formatMinutes: seconds => `${Math.floor(seconds / 60)}m`,
};
vm.runInNewContext(source.slice(start, end), sandbox);

const result = { extendedThinkingStartedAt: null, extendedThinkingLimitMs: 600_000, isGenerating: true };
assert.equal(sandbox.thinkingCountdown(result, true, false), "");
sandbox.renderHandoffProgress(75, 150);
assert.equal(sandbox.progress.value, 75);
assert.equal(attributes.get("--handoff-fill"), "50%");

result.extendedThinkingStartedAt = now - 60_000;
assert.equal(sandbox.thinkingCountdown(result, true, false), "Check-in in 9:00");

now = result.extendedThinkingStartedAt + result.extendedThinkingLimitMs;
assert.equal(sandbox.thinkingCountdown(result, true, false), "Stopping, then asking for an update");

assert.equal(sandbox.thinkingCountdown(result, true, true), "");
result.isGenerating = false;
assert.equal(sandbox.thinkingCountdown(result, true, false), "");

console.log("thinking_timer_ui_ok");

const controls = Object.fromEntries([
  "workedText", "threadTimeText", "taskStatus", "statusDetail", "retryButton", "monitorButton",
  "pauseButton", "swapButton", "logFolderStatus", "chooseLogFolderButton",
].map(name => [name, {}]));
const statusSandbox = {
  ...controls, threshold: { value: 400 }, thinkingMinutes: {}, settingsLoaded: true,
  settingsTimer: null, pendingControlWrites: 0, document: { activeElement: null },
  activeTab: { url: "https://chatgpt.com/c/test" },
  cycleStage: { setAttribute() {} },
  sendNowButtons: [{}, {}], sendingCyclePrompt: false,
  progress: {}, handoffEdit: null,
  renderHandoffProgress() {}, thinkingCountdown: () => "", PHASE_LABELS: {},
  isConversationUrl: () => true, logFolderName: "logs",
};
vm.runInNewContext(source.slice(source.indexOf("function renderStatus"), source.indexOf("function isChatUrl")), statusSandbox);
const blocked = { enabled: true, isCurrentTab: true, status: "blocked" };
statusSandbox.renderStatus(blocked);
assert.equal(controls.pauseButton.disabled, false, "blocked monitoring must still be pausable");
statusSandbox.renderStatus({ ...blocked, paused: true });
assert.equal(controls.pauseButton.textContent, "Resume");
assert.equal(controls.pauseButton.disabled, false, "blocked monitoring must also be resumable");
statusSandbox.renderStatus({ ...blocked, isCurrentTab: false });
assert.equal(controls.pauseButton.disabled, true, "do not pause another tab's monitoring");
assert.equal(statusSandbox.cycleStage.hidden, true);
assert.ok(statusSandbox.sendNowButtons.every(button => !button.disabled), "arrows work with monitoring off");
statusSandbox.sendingCyclePrompt = true;
statusSandbox.renderStatus(blocked);
assert.ok(statusSandbox.sendNowButtons.every(button => button.disabled), "both arrows wait for the in-flight send");
statusSandbox.sendingCyclePrompt = false;
statusSandbox.renderStatus({ ...blocked, cycleStage: { step: 4, total: 4, label: "Housekeeping" } });
assert.equal(statusSandbox.cycleStage.textContent, "4/4");
assert.match(statusSandbox.cycleStage.title, /Housekeeping/);
statusSandbox.renderStatus({ ...blocked, thresholdMinutes: 25, extendedThinkingLimitMs: 180000 });
assert.equal(statusSandbox.threshold.value, 25);
assert.equal(statusSandbox.thinkingMinutes.value, 3);
statusSandbox.document.activeElement = statusSandbox.threshold;
statusSandbox.threshold.value = 40;
statusSandbox.renderStatus({ ...blocked, thresholdMinutes: 25, extendedThinkingLimitMs: 180000 });
assert.equal(statusSandbox.threshold.value, 40, "status refresh must preserve a timer edit");

vm.runInNewContext(source.slice(source.indexOf('function formatDuration('), source.indexOf('function formatCountdown(')), statusSandbox);
statusSandbox.renderStatus({ ...blocked, provider: 'gemini', threadTime: {
  workedSeconds: 6 * 3600 + 12 * 60, sleepSeconds: 3600, trackedSeconds: 8 * 3600,
} });
assert.equal(controls.workedText.textContent, '8h 0m tracked');
assert.equal(controls.threadTimeText.textContent, '6h 12m worked · 1h 0m sleep · 48m idle');
assert.equal(controls.threadTimeText.hidden, false);
statusSandbox.renderStatus({ ...blocked, provider: 'chatgpt' });
assert.equal(controls.threadTimeText.hidden, true);

statusSandbox.Date = { now: () => 1_000_000 };
statusSandbox.formatCountdown = sandbox.formatCountdown;
statusSandbox.renderStatus({
  isCurrentTab: false, currentTabSupported: true, provider: 'gemini',
  isGenerating: true, wakeAt: null,
  threadTime: { workedSeconds: 300, sleepSeconds: 0, trackedSeconds: 300 },
});
assert.equal(controls.taskStatus.textContent, 'Working');
assert.equal(controls.statusDetail.textContent, 'Auto-continue off');
statusSandbox.renderStatus({
  isCurrentTab: false, currentTabSupported: true, provider: 'gemini',
  isGenerating: false, wakeAt: 1_000_000 + 90_000,
  threadTime: { workedSeconds: 300, sleepSeconds: 60, trackedSeconds: 360 },
});
assert.equal(controls.taskStatus.textContent, 'Sleeping');
assert.equal(controls.statusDetail.textContent, 'Sleep ends in 1:30');
