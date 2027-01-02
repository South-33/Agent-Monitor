if (typeof importScripts === "function") importScripts("log-files.js", "gemini-image-background.js");

const DEFAULT_HANDOFF_MINUTES = 150;

const DEFAULT_SETTINGS = {
  preferredModel: "GPT-6.2",
  preferredGeminiModel: "Neon",
  preferredReasoning: "high",
  enforceModelPreferences: false,
  reviewWorkflow: false,
  housekeeping: false,
  shortContinue: false,
  shortContinueCount: null,
  globalAgentInstructions: "",
  targetTabIds: [],
  thinkingMinutes: 10,
  pluginName: "DevSpace",
  handoffPrompt:
    "Write a concise handoff for an agent resuming this task in a fresh chat. Give the workspace path when available, the original goal and constraints, what is verified, what remains uncertain, and the most useful next steps. Point to the current files or evidence the next agent needs. Include past decisions when they prevent repeated work. If needed, save essential results before handing off.",
  continuePrompt:
    "Continue the original user task with thoroughness and ownership. Check the current state, pick the highest-leverage unfinished work or meaningful improvement within the user's goal, carry it out with available authorized tools, and verify the result. Do not stop at a first working pass or early gain while worthwhile improvements, deeper verification, or stronger approaches remain. Avoid repeating settled work or drifting into unrelated tangents; finish only when the goal is thoroughly verified and no worthwhile next step remains, or when genuinely blocked.",
  continuePresetIndex: 0,
  continuePresets: null,
  tabContinuePresets: {},
  tabControls: {},

};

const CONTINUE_TERMINAL_NOTE =
  "The user has given you full freedom and time to be thorough—do not end your turn early to check in, give status updates, or guess you are near a tool-call limit. Do not mirror the length of earlier short turns: treat this turn as a fresh, deep work session and keep executing until the goal is genuinely done, blocked on user action, or the system itself stops the turn. Before ending with TASK_FINISHED, explicitly check the 2–3 strongest remaining candidate improvements, edge cases, or verification checks within the user's goal: if any is worthwhile and untested, do not finish—execute it now. End with TASK_FINISHED on its own final line only when the original goal is thoroughly verified and evidence shows no worthwhile next step remains. If no authorized progress is possible without user action, explain what is needed and end with TASK_BLOCKED on its own final line.";

const GOAL_CONTRACT = `Goal contract\n${CONTINUE_TERMINAL_NOTE} Otherwise use neither marker and keep working toward the original goal.`;

const AUTOMATION_NOTE =
  "This is an automated continuation. Use your judgment. Pick up the original goal from its current state and apply the guidance below where it helps.";


const HOUSEKEEPING_GUIDANCE =
  "Make the active work easy to find, understand, and maintain. Use your judgment to consolidate scattered work and remove redundant code, tests, docs, or artifacts where it helps. Preserve useful checks, unique evidence, and unrelated work. Finish when the next person or agent can pick up the work easily and further cleanup would add little value.";

const GIT_COMMIT_EXAMPLE = `Example:
**BAD**
> refactor(stash): rework prompt bucketing to use single global queue
>
> Changed stash storage from per-provider-instance buckets to one global queue that stores only prompt text and image attachments. Updated restore logic to drop into the currently selected thread/provider instead of the stash's origin provider. Removed model-selection restoration from the stash flow. Added startup purge for legacy per-provider (v1) stash payloads instead of migrating them, since they were squatting on the ~5MB localStorage quota. Verified with store unit tests and a manual browser pass.

**GOOD**
> fix(web): stashed prompts now survive switching providers
>
> Stashing a prompt, switching providers, and restoring it didn't work: the stash was bucketed per provider instance, so after a switch the badge disappeared and the stash looked lost. Restoring also dragged the stashed model selection back, defeating the point of moving a prompt to a different provider. The stash is now one global queue that carries only what every provider accepts — restore drops into whatever thread/provider is currently selected and leaves the model choice alone.`;

const GOAL_TURNS_PER_ROUND = 3;
const GOAL_CONTINUATION = continuationPrompt("Continue.");
// Estimated 128k context plus 16k headroom, at 809 tokens per 9.5 seconds.
const INSTRUCTION_REFRESH_SECONDS = Math.ceil(144000 * 9.5 / 809);
const GLOBAL_INSTRUCTIONS_HEADER = "\n\nGlobal AGENTS.md (user instructions)\n";
const GIT_INSTRUCTIONS_HEADER = "\n\nGit guidance from global AGENTS.md\n";

function customContinueText(text) {
  const original = String(text || "");
  let cleaned = promptWithoutInstructions(original).trim();
  if (cleaned.startsWith(AUTOMATION_NOTE)) cleaned = cleaned.slice(AUTOMATION_NOTE.length).trim();
  if (cleaned.endsWith(GOAL_CONTRACT)) cleaned = cleaned.slice(0, -GOAL_CONTRACT.length).trim();
  return cleaned === original.trim() ? original : cleaned;
}
const RECOVERY_CHECK_PROMPT = "Just reply to me: how is everything? Give me a brief, honest, realistic update on the current state and progress.";

function promptWithoutGeminiGuidance(prompt) {
  const text = String(prompt || "").replace(/(?:^|\n)DEVSPACE_IMAGE_CHANNEL=[a-f0-9-]{36}(?=\s|$)/gi, "");
  const legacyFooter = text.search(/\n\n(?:The user's Gemini quota is counted per turn|My Gemini usage is charged per turn)\b/);
  return legacyFooter >= 0 ? text.slice(0, legacyFooter).trimEnd() : text;
}

function promptWithoutInstructions(prompt) {
  return promptWithoutGeminiGuidance(prompt).split(GLOBAL_INSTRUCTIONS_HEADER)[0].split(GIT_INSTRUCTIONS_HEADER)[0];
}

function globalInstructionSuffix() {
  if (!settings.globalAgentInstructions) return "";
  return `${GLOBAL_INSTRUCTIONS_HEADER}Apply these instructions within the original task. If working in a project, reread its applicable AGENTS.md files.\n\n${settings.globalAgentInstructions}`;
}

function globalGitGuidance() {
  const lines = settings.globalAgentInstructions.split(/\r?\n/);
  const start = lines.findIndex(line => /^#{1,6}\s+git\s*#*\s*$/i.test(line));
  if (start < 0) return "";
  const depth = lines[start].match(/^#+/)[0].length;
  const end = lines.findIndex((line, index) => index > start
    && (line.match(/^(#{1,6})\s+/)?.[1].length ?? Infinity) <= depth);
  return lines.slice(start + 1, end < 0 ? undefined : end).join("\n").trim();
}

function housekeepingGitSuffix(includesGlobalInstructions = false) {
  const git = globalGitGuidance();
  return git && includesGlobalInstructions ? "" : GIT_INSTRUCTIONS_HEADER + (git || GIT_COMMIT_EXAMPLE);
}

function continuationPrompt(text) {
  return `${AUTOMATION_NOTE}\n\n${text.trim() || "Continue."}\n\n${GOAL_CONTRACT}`;
}

const CYCLE_GUIDANCE = new Map([
  ["improve", "Improve how you carry out the remaining work on this task. Look at the tools and workflow you use to investigate, make changes, and verify results. Find where you repeatedly lose time, hit errors, or lack the evidence you need. Ask how you would approach the task from scratch with the tools and hardware available. Give the strongest idea a real trial, even if it means building custom tools, changing how you gather or present evidence, or replacing your workflow. Test it on a representative part of the task and judge the overall result. Finish when you verify a meaningful gain or have good reason to expect little benefit from further changes."],
  ["housekeeping", HOUSEKEEPING_GUIDANCE],
]);

function cycleTaskPrompt(task) {
  const guidance = CYCLE_GUIDANCE.get(task);
  if (!guidance) return "";
  const marker = task.toUpperCase();
  const label = task === "improve" ? "Improve" : "Housekeeping";
  return `This is an automated continuation. Use your judgment and pick up this step from where it stands.\n\n${label} contract\n${guidance}\n\nEnd with ${marker}_FINISHED on its own final line when this step is done, including when no worthwhile change is needed. If something prevents useful work on this step, explain why and end with ${marker}_BLOCKED. Use neither marker while work on this step remains. The Goal contract resumes separately.`;
}

function normalizedSubmittedPrompt(text) {
  const value = String(text || "").replace(/(?:^|\n)DEVSPACE_IMAGE_CHANNEL=[a-f0-9-]{36}(?=\s|$)/gi, "").trim().replace(/\s+/g, " ");
  const custom = String(settings?.pluginName || "").trim().toLowerCase().replace(/[^a-z0-9\s]+/g, "").replace(/\s+/g, "\\s*");
  const pattern = new RegExp(`^@?(?:${[custom, "dev\\s*space", "spacedev"].filter(Boolean).join("|")})(?:\\s+Laptop)?\\s+`, "i");
  return value.replace(pattern, "");
}

function sameSubmittedPrompt(actual, expected) {
  const sent = normalizedSubmittedPrompt(expected);
  let shown = normalizedSubmittedPrompt(actual);
  for (const state of states.values()) {
    if (state.imageSteering?.shown === shown) { shown = state.imageSteering.original; break; }
  }
  return Boolean(sent && shown === sent);
}

function handoffPrompt() {
  return `${settings.handoffPrompt.trim()} Include the state of any active Improve or Housekeeping work. Reply with the handoff only.`;
}

const STARTER_CONTINUE_PRESETS = [
  DEFAULT_SETTINGS.continuePrompt,
  "continue",
  "Review the current state of the original user task. Identify the most important remaining gap, question assumptions that affect it, and choose the simplest useful next step. Use tools or research when they help, carry out the step, and verify the result. Improve supporting code or process only when it directly advances the requested goal. Do not broaden the scope or repeat work without a reason.",
  "Critically reassess the original user goal, constraints, evidence, and remaining upside. Test stronger alternatives or a cleaner redesign when evidence shows it could materially improve the outcome. Run focused experiments or checks, preserve verified progress, and push the best-supported path thoroughly without drifting into unrelated busywork.",
];


const HANDOFF_RELAY =
  "Another agent worked on this task and left the handoff below. Use it to build on that work and avoid duplication. Preserve the original user's goal and constraints, verify the current state as needed, and complete meaningful remaining work using your own judgment. Do not merely summarize the handoff or invent new goals to prolong the task.";

const states = new Map();
const geminiThreadTimes = new Map();
const lastSeenAt = new Map();
const lastDiagnosticHeartbeatAt = new Map();
const lastRecoveryAttemptAt = new Map();
const pendingHandoffs = new Map();
const manualSwapsInFlight = new Set();
const cyclePromptsInFlight = new Set();
const SENDING_PHASES = new Set(["sending-continue", "sending-handoff", "sending-terminal-review"]);
const MAX_DIAGNOSTIC_EVENTS = 500;
const DIAGNOSTIC_EVENTS = new Set([
  "approval_detected", "approval_resolved", "approval_pending",
  "model-selection-applied", "model-selection-settled", "model-selection-failed",
  "monitoring-changed",
  "pause-changed",
  "quota-limit",
  "gemini-page-refresh",
  "tab-crash-reload",
  "tab-recovered",
  "watchdog-detected",
  "watchdog-reset",
  "watchdog-timeout",
  "watchdog-stop-requested",
  "watchdog-stop-confirmed",
  "watchdog-stop-failed",
  "action-requested",
  "action-result",
  "prompt-submission-failed",
  "recovery-check-completed",
  "cycle-step-ended",
  "response-recovery",
  "logging-configured",
  "handoff-incomplete",
  "handoff-captured",
  "handoff-delivered",
  "heartbeat",
]);
const DIAGNOSTIC_PROMPT_MODES = new Set(["recovery-check", "custom-continue", "goal-continue", "workflow-review", "housekeeping", "handoff", "terminal-review", "none"]);
const CONTENT_DIAGNOSTIC_REASONS = new Set([
  "timer-started", "notice-disappeared", "generation-ended", "monitor-reset", "configured-limit",
  "stop-control-visible", "stop-control-disappeared", "stop-control-remained-visible",
  "permission-card", "conversation-scope",
  "chevron-not-ready", "chevron-missing", "conversation-option-not-found", "card-did-not-close",
]);
let diagnosticWrites = Promise.resolve();
let settingsWrites = Promise.resolve();
let timerWrites = Promise.resolve();
let runtimeWrites = Promise.resolve();
let logFileError = "";
let settings = { ...DEFAULT_SETTINGS };
let tabTimers = {};
const ready = initialize();

function promptKind(action, prompt) {
  prompt = promptWithoutInstructions(prompt);
  if (action === "sendTerminalReview") return "terminal-review";
  if (action === "sendContinue" && prompt === RECOVERY_CHECK_PROMPT) return "recovery-check";
  if (action === "sendContinue") {
    if (prompt === cycleTaskPrompt("improve") || prompt === "Continue the Improve contract.") return "workflow-review";
    if (prompt === cycleTaskPrompt("housekeeping") || prompt === "Continue the Housekeeping contract.") return "housekeeping";
    if (prompt === GOAL_CONTINUATION || prompt === "Continue.") return "goal-continue";
    return "custom-continue";
  }
  if (action === "sendHandoff") return "handoff";
  return "none";
}

function recordDiagnostic(event, details = {}) {
  if (!DIAGNOSTIC_EVENTS.has(event)) return diagnosticWrites;
  const entry = {
    time: new Date().toISOString(),
    version: chrome.runtime.getManifest?.().version || "unknown",
    event,
  };
  const enumFields = {
    source: new Set([
      "automatic", "completed-response", "stream-recovery", "action-retry",
      "extended-thinking-watchdog", "manual-continue", "manual-contract", "manual-handoff",
      "incomplete-handoff", "terminal-review",
    ]),
    action: new Set([
      "sendContinue", "sendHandoff", "rotateWithHandoff",
      "deliverHandoff", "sendTerminalReview",
    ]),
    phase: new Set([
      "watching", "working", "paused", "sending-continue", "waiting-for-response",
      "sending-handoff", "sending-terminal-review", "waiting-for-terminal-review",
      "waiting-for-handoff", "opening-new-chat", "threshold-waiting", "finished", "sleeping",
    ]),
    promptMode: DIAGNOSTIC_PROMPT_MODES,
    reviewCheck: new Set(["no-new-response", "user-message-missing", "prompt-mismatch", "reply-empty"]),
    observedTerminal: new Set(["blocked", "finished", "continue"]),
    contract: new Set(["goal", "improve", "housekeeping", "reconsider"]),
    reason: new Set([
      ...CONTENT_DIAGNOSTIC_REASONS,
      "started", "stopped", "paused", "resumed", "finished", "blocked",
      "unreadable-check-in", "conversation-limit", "usage-limit", "task-mode-required",
      "connection-interrupted", "stream-error", "missing-final-answer", "message-delivery-timeout",
      "review-reply-unconfirmed",
      "picker-unavailable", "model-unavailable", "reasoning-unavailable", "model-unconfirmed",
      "unknown", "monitor-not-ready", "composer-blocked", "composer-unavailable",
      "model-preference", "conversation-changed", "composer-changed",
      "composer-has-draft", "composer-insert-failed", "composer-text-mismatch",
      "plugin-selection-lost",
      "tab-unavailable", "content-attach-failed", "content-unreachable", "command-unconfirmed",
      "tab-crashed", "tab-unresponsive", "tab-discarded", "reload-failed",
      "send-button-unavailable", "send-conditions-changed", "send-not-confirmed",
    ]),
  };
  for (const [key, values] of Object.entries(enumFields)) {
    if (typeof details[key] === "string" && values.has(details[key])) entry[key] = details[key];
  }
  if (Number.isInteger(details.tabId)) {
    entry.tabId = details.tabId;
    const state = states.get(details.tabId);
    const stage = state && cycleStage(details.tabId, state.cycleTask);
    if (!entry.contract && state) entry.contract = state.phase?.includes("terminal-review")
      ? "reconsider" : state.cycleTask || "goal";
    if (stage && (event === "action-requested" || event === "action-result" || event === "heartbeat")) {
      entry.cycleStep = stage.step;
      entry.cycleTotal = stage.total;
      if (entry.contract === "goal") {
        entry.goalTurns = state.goalTurns || 0;
        entry.goalTurnPending = state.goalTurnPending;
      }
    }
  }
  if (typeof details.success === "boolean") entry.success = details.success;
  if (Number.isFinite(details.elapsedMs)) entry.elapsedMs = Math.max(0, details.elapsedMs);
  if (Number.isFinite(details.workedSeconds)) entry.workedSeconds = Math.max(0, Math.round(details.workedSeconds));
  if (Number.isInteger(details.attempt)) entry.attempt = details.attempt;
  if (details.instructionsAttached === true) entry.instructionsAttached = true;
  if (event === "quota-limit") {
    entry.provider = "gemini";
    entry.quotaNotice = String(details.evidence?.text || '').slice(0, 700)
      .replace(/https?:\/\/\S+/gi, '[URL]').replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, '[email]');
    entry.quotaStructure = String(details.evidence?.structure || '').replace(/[^a-z0-9_ .:#=>-]/gi, '').slice(0, 240);
    entry.composerDisabled = details.evidence?.composerDisabled === true;
  }
  if (event.startsWith("model-selection-")) {
    for (const field of ["model", "observedModel"]) {
      if (["GPT-6", "GPT-5.6 Sol", "GPT-5.5"].includes(details[field])) entry[field] = details[field];
    }
    for (const field of ["reasoning", "observedReasoning"]) {
      if (["instant", "medium", "high"].includes(details[field])) entry[field] = details[field];
    }
  }

  diagnosticWrites = diagnosticWrites.then(async () => {
    const { diagnostics } = await chrome.storage.local.get("diagnostics");
    const events = Array.isArray(diagnostics) ? diagnostics : [];
    events.push(entry);
    await chrome.storage.local.set({ diagnostics: events.slice(-MAX_DIAGNOSTIC_EVENTS) });
    if (event === "quota-limit") {
      const { quotaObservations = [] } = await chrome.storage.local.get("quotaObservations");
      const previous = Array.isArray(quotaObservations) ? quotaObservations : [];
      const unique = previous.filter(item => item.quotaNotice !== entry.quotaNotice || item.quotaStructure !== entry.quotaStructure);
      await chrome.storage.local.set({ quotaObservations: [...unique, entry].slice(-10) });
    }
    if (typeof AgentMonitorLogFiles !== "undefined") {
      try {
        const written = await AgentMonitorLogFiles.append(entry);
        logFileError = written ? "" : "Logs buffered. Set folder to write them to disk.";
      } catch (error) {
        logFileError = error?.name === "NotAllowedError"
          ? "Logs buffered. Reconnect folder access under Set folder."
          : "Logs buffered. Could not write to the log folder.";
      }
    }
  }).catch((error) => {
    console.warn("ChatGPT Agent Monitor: could not save diagnostics", error?.name || "Error");
  });
  return diagnosticWrites;
}

async function initialize() {
  const [savedSettings, savedRuntime, savedTimers] = await Promise.all([
    chrome.storage.local.get("settings"),
    chrome.storage.local.get("runtime"),
    chrome.storage.session.get("tabTimers"),
  ]);

  settings = { ...DEFAULT_SETTINGS, ...(savedSettings.settings || {}) };
  delete settings.thresholdMinutes;
  tabTimers = savedTimers.tabTimers || {};
  if (typeof settings.pluginName !== "string" || !settings.pluginName.trim()) {
    settings.pluginName = DEFAULT_SETTINGS.pluginName;
  }
  let settingsChanged = false;
  // Upgrade the previous default once; retain explicitly different choices.
  if (!settings.modelDefaultsV62) {
    for (const controls of [settings, ...Object.values(settings.tabControls || {})]) {
      if ((controls?.preferredModel === "GPT-5.6 Sol" && controls.preferredReasoning === "high")
          || controls?.preferredModel === "GPT-5.5") {
        controls.preferredModel = DEFAULT_SETTINGS.preferredModel;
      }
    }
    settings.modelDefaultsV62 = true;
    settingsChanged = true;
  }
  if (!settings.shortContinueDefaultOffV1) {
    settings.shortContinue = false;
    for (const controls of Object.values(settings.tabControls || {})) {
      if (controls && typeof controls === "object") controls.shortContinue = false;
    }
    settings.shortContinueDefaultOffV1 = true;
    settingsChanged = true;
  }

  settings.targetTabIds = Array.isArray(settings.targetTabIds)
    ? [...new Set(settings.targetTabIds.filter(Number.isInteger))]
    : [];
  delete settings.enabled;

  settings.handoffPrompt = DEFAULT_SETTINGS.handoffPrompt;
  const previousPresets = settings.continuePresets;
  settings.continuePresets = STARTER_CONTINUE_PRESETS.map((starter, index) =>
    customContinueText(settings.continuePresets?.[index] || (index === 0 ? settings.continuePrompt : starter)).slice(0, 12000) || starter,
  );
  if (settings.continuePresets.some((text, index) => text !== previousPresets?.[index])) settingsChanged = true;
  settings.continuePresetIndex = Number.isInteger(settings.continuePresetIndex)
    && settings.continuePresetIndex >= 0 && settings.continuePresetIndex < 4
    ? settings.continuePresetIndex : 0;
  const tabProfiles = {};
  for (const [id, profile] of Object.entries(settings.tabContinuePresets || {})) {
    if (!/^\d+$/.test(id) || !Number.isInteger(profile?.index) || profile.index < 0 || profile.index > 3) continue;
    tabProfiles[id] = { index: profile.index };
  }
  settings.tabContinuePresets = tabProfiles;
  if (!savedSettings.settings || settingsChanged) {
    await chrome.storage.local.set({ settings });
  }

  const runtime = savedRuntime.runtime || {};
  for (const [key, time] of Object.entries(runtime.geminiThreadTimes || {})) {
    geminiThreadTimes.set(key, time);
  }
  for (const [tabId, state] of Object.entries(runtime.states || {})) {
    const id = Number(tabId);
    state.tabId = id;
    if (state.goalTurnPending === undefined) {
      state.goalTurnPending = state.cycleTask === "goal"
        && ["waiting-for-response", "working", "threshold-waiting"].includes(state.resumePhase || state.phase);
      if (state.recoveryCheckPrompt) finishGoalTurn(state);
    }
    if (state.taskStatus === "finished" || state.taskStatus === "blocked") {
      state.paused = true;
      state.phase = "paused";
      state.activeStartedAt = null;
    }
    states.set(id, state);
    if (targetMatches(id) && isGeminiUrl(state.url) && !geminiThreadTimes.has(geminiThreadKey(state.url))) {
      updateGeminiThreadTime(state);
    }
  }
  for (const [tabId, handoff] of Object.entries(runtime.pendingHandoffs || {})) {
    pendingHandoffs.set(Number(tabId), handoff);
  }
  await persistRuntime();
  syncKeepAwake();
}

async function persistSettings() {
  // Chrome storage writes are asynchronous. Keep their order stable when the
  // popup, monitor, and recovery alarm update state at the same time.
  settingsWrites = settingsWrites.catch(() => {}).then(() => chrome.storage.local.set({ settings }));
  return settingsWrites;
}

async function persistTimers() {
  timerWrites = timerWrites.catch(() => {}).then(() => chrome.storage.session.set({ tabTimers }));
  return timerWrites;
}

async function persistRuntime() {
  runtimeWrites = runtimeWrites.catch(() => {}).then(() => chrome.storage.local.set({
    runtime: {
      states: Object.fromEntries(states),
      geminiThreadTimes: Object.fromEntries(geminiThreadTimes),
      pendingHandoffs: Object.fromEntries(pendingHandoffs),
    },
  }));
  return runtimeWrites;
}

function syncKeepAwake() {
  if (!chrome.power) return;
  if (settings.targetTabIds.length) {
    chrome.power.requestKeepAwake("system");
  } else {
    chrome.power.releaseKeepAwake();
  }
}

function isChatUrl(url) {
  try {
    const hostname = new URL(url).hostname;
    return hostname === "chatgpt.com" || hostname === "chat.openai.com" || hostname === "gemini.google.com";
  } catch {
    return false;
  }
}

function isGeminiUrl(url) {
  try { return new URL(url).hostname === "gemini.google.com"; }
  catch { return false; }
}

function isConversationUrl(url) {
  try {
    const parsed = new URL(url);
    if (isGeminiUrl(url)) return /^(?:\/u\/\d+)?\/app\/[^/]+\/?$/.test(parsed.pathname);
    return isChatUrl(url) &&
      (parsed.pathname.startsWith("/c/") || parsed.searchParams.get("temporary-chat") === "true");
  } catch {
    return false;
  }
}

function conversationKey(url) {
  try {
    const parsed = new URL(url);
    if (!isChatUrl(url)) return "";
    const path = parsed.pathname.replace(/\/+$/, "") || "/";
    if (path.startsWith("/c/")) return `${parsed.hostname}${path}`;
    if (parsed.searchParams.get("temporary-chat") === "true") {
      return `${parsed.hostname}/?temporary-chat=true`;
    }
    return `${parsed.hostname}${path}`;
  } catch {
    return "";
  }
}

function newState(url, carry = null, tabId = carry?.tabId ?? null) {
  return {
    tabId,
    url,
    conversationKey: conversationKey(url),
    phase: "watching",
    taskStatus: "ongoing",
    resumeContinuePending: false,
    cycleTask: "",
    goalTurns: 0,
    goalTurnPending: false,
    maxWorkedSeconds: 0,
    historyWorkedSeconds: 0,
    trackedSeconds: 0,
    activeStartedAt: null,
    historyScanned: false,
    lastResponseKey: "",
    terminalReviewKind: "",
    terminalReviewPrompt: "",
    lastRecoveryKey: "",
    issue: "",
    handoffShortRetryUsed: false,
    paused: Boolean(carry?.paused),
    actionStartedAt: null,
    actionPrompt: "",
    actionPromptMode: "none",
    recoveryCheckPrompt: "",
    oneShotHandoff: false,
    extendedThinkingStartedAt: null,
    awaitingFreshConversation: false,
  };
}

function trackedWork(state, now = Date.now()) {
  if (!state) return 0;
  const active = state.activeStartedAt
    ? Math.max(0, (now - state.activeStartedAt) / 1000)
    : 0;
  return (Number(state.trackedSeconds) || 0) + active;
}

function advanceGeminiThreadTime(time, now = Date.now()) {
  const elapsed = Math.max(0, now - time.updatedAt) / 1000;
  if (time.mode) {
    time.trackedSeconds += elapsed;
    if (time.mode === "worked") time.workedSeconds += elapsed;
    if (time.mode === "sleep") {
      time.sleepSeconds += Math.max(0, Math.min(now, time.wakeAt) - time.updatedAt) / 1000;
    }
  }
  time.updatedAt = now;
  return time;
}

function geminiThreadKey(url) {
  return conversationKey(url).replace(/^gemini\.google\.com\/u\/\d+\//, "gemini.google.com/");
}

function updateGeminiThreadTime(state, mode) {
  if (!state || !isGeminiUrl(state.url) || !isConversationUrl(state.url)) return;
  const key = geminiThreadKey(state.url);
  let time = geminiThreadTimes.get(key);
  if (!time) {
    // Preserve work already measured by older extension versions. Earlier idle
    // and sleep durations were not recorded, so do not invent those totals.
    const workedSeconds = workedTotal(state);
    time = { workedSeconds, sleepSeconds: 0, trackedSeconds: workedSeconds, updatedAt: Date.now(), mode: null };
    geminiThreadTimes.set(key, time);
  }
  // Several monitored tabs can show one thread; count wall time only once.
  if (mode === null && time.tabId !== state.tabId) return;
  advanceGeminiThreadTime(time);
  time.mode = mode !== undefined ? mode : state.paused ? null
    : state.activeStartedAt ? "worked" : state.wakeAt > Date.now() ? "sleep" : "idle";
  time.tabId = state.tabId;
  time.wakeAt = state.wakeAt || 0;
}

function geminiThreadTime(url) {
  if (!isGeminiUrl(url)) return null;
  const time = geminiThreadTimes.get(geminiThreadKey(url));
  if (!time) return { workedSeconds: 0, sleepSeconds: 0, trackedSeconds: 0 };
  const snapshot = advanceGeminiThreadTime({ ...time });
  return { workedSeconds: snapshot.workedSeconds, sleepSeconds: snapshot.sleepSeconds,
    trackedSeconds: snapshot.trackedSeconds };
}

function stopGeminiThreadTimeForTab(tabId, keepKey = null) {
  let changed = false;
  for (const [key, time] of geminiThreadTimes.entries()) {
    if (time.tabId === tabId && key !== keepKey && time.mode) {
      advanceGeminiThreadTime(time);
      time.mode = null;
      changed = true;
    }
  }
  return changed;
}

async function geminiRefreshAction(state, message) {
  if (!isGeminiUrl(state.url)) return null;
  const progress = message.geminiProgress;
  const now = Date.now();
  let watch = state.geminiProgress;
  if (watch?.awaitingReload) {
    if (!progress?.turnKey || !progress.fingerprint) return {};
    watch.awaitingReload = false;
    watch.settleUntil = now + 15000;
    await persistRuntime();
  }
  if (!progress?.turnKey || !progress.fingerprint) {
    return now < (watch?.settleUntil || 0) ? {} : null;
  }
  let changed = false;
  if (!watch || watch.turnKey !== progress.turnKey) {
    watch = state.geminiProgress = {
      turnKey: progress.turnKey, fingerprint: progress.fingerprint, changedAt: now,
    };
    changed = true;
  }
  if (watch.fingerprint !== progress.fingerprint) {
    watch.fingerprint = progress.fingerprint;
    watch.changedAt = now;
    changed = true;
  }
  // A refresh resynchronizes the UI; it must never stop the backend task.
  // One attempt per user turn prevents reload loops during legitimate waits.
  if (message.isGenerating && progress.safeToReload === true && !state.wakeAt
      && !SENDING_PHASES.has(state.phase) && !watch.refreshedAt
      && now - watch.changedAt >= 15 * 60 * 1000) {
    watch.refreshedAt = now;
    watch.awaitingReload = true;
    void recordDiagnostic("gemini-page-refresh", { tabId: state.tabId });
    await persistRuntime();
    return { action: "refreshGemini", turnKey: watch.turnKey, fingerprint: watch.fingerprint };
  }
  if (changed) await persistRuntime();
  // Let the refreshed page load its real running/completed state before acting.
  if (!message.isGenerating && now < (watch.settleUntil || 0)) return {};
  return null;
}

function workedTotal(state, now = Date.now()) {
  if (!state) return 0;
  const baseline = Math.max(
    Number(state.historyWorkedSeconds) || 0,
    Number(state.maxWorkedSeconds) || 0,
  );
  return Math.max(baseline, (Number(state.historyWorkedSeconds) || 0)
    + trackedWork(state, now));
}

function handoffProgress(state) {
  if (!Number.isFinite(state?.handoffOffsetSeconds)) return workedTotal(state);
  return Math.max(0, state.handoffOffsetSeconds + trackedWork(state));
}

function thresholdReached(state) {
  if (isGeminiUrl(state?.url)) return false;
  if (state.manualContractOnly) return false;
  return handoffProgress(state) >= timersForTab(state.tabId).thresholdMinutes * 60;
}

function getState(tabId, url) {
  let state = states.get(tabId);
  if (state && !Number.isInteger(state.tabId)) state.tabId = tabId;
  const nextKey = conversationKey(url);
  const currentKey = state?.conversationKey || conversationKey(state?.url || "");
  const enteringDeliveredConversation = Boolean(
    state?.awaitingFreshConversation
    && nextKey.includes("/c/")
    && !currentKey.includes("/c/"),
  );
  if (!state || (currentKey !== nextKey && !pendingHandoffs.has(tabId) && !enteringDeliveredConversation)) {
    updateGeminiThreadTime(state, null);
    state = newState(url, state, tabId);
    states.set(tabId, state);
  } else if (url) {
    state.url = url;
    state.conversationKey = nextKey;
    if (enteringDeliveredConversation) state.awaitingFreshConversation = false;
  }
  return state;
}

function terminalStatus(text, task = "goal") {
  const finalLine = (text || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .at(-1) || "";
  const marker = task === "goal" ? "TASK|GOAL" : task.toUpperCase();
  const outcomes = task === "reconsider" ? "FINISHED|BLOCKED|CONTINUE" : "FINISHED|BLOCKED";
  const match = finalLine.match(new RegExp(`^(?:${marker})[\\s_:-]*(${outcomes})[.!]?$`, "i"));
  return match ? match[1].toLowerCase() : null;
}

function requestedSleepMinutes(text) {
  const lastLine = String(text || "").trim().split(/\r?\n/).at(-1)?.trim();
  const match = lastLine?.match(/^MONITOR_SLEEP_MINUTES=([1-9]\d{0,3})$/);
  const minutes = match ? Number(match[1]) : 0;
  return minutes >= 30 && minutes <= 1440 ? minutes : null;
}

function relayPrompt(handoff, state, instructions) {
  const relay = `${HANDOFF_RELAY}\n\n${handoff}`;
  const activeStep = cycleTaskPrompt(state?.cycleTask);
  if (!activeStep) return `${relay}\n\n${goalPromptForState(state)}`;
  const git = state.cycleTask === "housekeeping" ? housekeepingGitSuffix(Boolean(instructions)) : "";
  return `${relay}\n\nResume the current step first.\n\n${activeStep}${git}`;
}


function validHandoffText(text) {
  const normalized = (text || "").trim();
  return normalized.length >= 200 && normalized.split(/\s+/).length >= 30;
}

function nextAction(state, phase, name, prompt) {
  let mode = promptKind(name, prompt);
  const retry = state.nextActionSource === "action-retry" && prompt === state.actionPrompt;
  if (!retry) {
    const gemini = prompt && isGeminiUrl(state.url);
    if (gemini) prompt = promptWithoutInstructions(prompt);
    state.pendingInstructionRefreshAt = null;
    state.pendingGeminiPrompt = null;
    if (gemini) {
      const fullPrompt = prompt + globalInstructionSuffix()
        + (mode === "housekeeping" ? housekeepingGitSuffix(Boolean(settings.globalAgentInstructions)) : "");
      const previous = state.geminiPrompt;
      const shortLimit = shortContinueLimitForTab(state.tabId, state.url);
      const compact = name === "sendContinue" && mode !== "recovery-check"
        && previous?.prompt === fullPrompt && previous.shortTurns < shortLimit;
      prompt = compact
        ? (mode === "housekeeping" ? "Continue the Housekeeping contract."
          : mode === "workflow-review" ? "Continue the Improve contract." : "Continue.")
        : fullPrompt;
      if (compact) mode = promptKind(name, prompt);
      state.pendingGeminiPrompt = { prompt: fullPrompt, shortTurns: compact ? previous.shortTurns + 1 : 0 };
    } else if (prompt && settings.globalAgentInstructions) {
      const worked = workedTotal(state);
      if (worked - (state.instructionRefreshAt || 0) >= INSTRUCTION_REFRESH_SECONDS) {
        prompt += globalInstructionSuffix();
        state.pendingInstructionRefreshAt = worked;
      }
    }
    if (!gemini && mode === "housekeeping") prompt += housekeepingGitSuffix(state.pendingInstructionRefreshAt != null);
  }
  if (state.phase !== phase) state.sendFailures = 0;
  state.retryAt = null;
  state.phase = phase;
  state.actionStartedAt = Date.now();
  state.actionPrompt = prompt || "";
  state.actionPromptMode = mode;
  if (name === "sendTerminalReview") state.terminalReviewPrompt = prompt;
  if (prompt) state.recoveryCheckPrompt = mode === "recovery-check" ? prompt : "";
  state.actionSource = state.nextActionSource || "automatic";
  state.nextActionSource = null;
  state.issue = "";
  void recordDiagnostic("action-requested", {
    tabId: state.tabId,
    source: state.actionSource,
    action: name,
    promptMode: mode,
    observedTerminal: name === "sendTerminalReview" ? state.terminalReviewKind : undefined,
    instructionsAttached: state.pendingInstructionRefreshAt != null
      || Boolean(state.pendingGeminiPrompt && prompt.includes(GLOBAL_INSTRUCTIONS_HEADER)),
    phase,
  });
  return { action: name, prompt };
}

function requestHandoff(state, prompt = handoffPrompt(), source = "automatic") {
  if (!handoffInProgress(state) && source !== "incomplete-handoff") {
    state.handoffShortRetryUsed = false;
  }
  state.goalTurnPending = false;
  state.nextActionSource = source;
  return nextAction(state, "sending-handoff", "sendHandoff", prompt);
}

function completedHandoffAction(state, text, substantive) {
  if (substantive && validHandoffText(text)) {
    return nextAction(state, "opening-new-chat", "rotateWithHandoff");
  }
  if (!state.handoffShortRetryUsed) {
    void recordDiagnostic("handoff-incomplete", { tabId: state.tabId, attempt: 1 });
    state.handoffShortRetryUsed = true;
    return requestHandoff(state, handoffPrompt(), "incomplete-handoff");
  }
  state.phase = "waiting-for-handoff";
  void recordDiagnostic("handoff-incomplete", { tabId: state.tabId, attempt: 2 });
  state.issue = "Handoff remained too short after one retry. Use Retry when ChatGPT is ready.";
  return {};
}

function continueProfile(tabId) {
  return {
    presets: settings.continuePresets,
    index: Number.isInteger(tabId) ? settings.tabContinuePresets?.[tabId]?.index ?? 0 : settings.continuePresetIndex,
  };
}

function continuePromptForTab(tabId) {
  const profile = continueProfile(tabId);
  return profile.presets[profile.index];
}

function controlsForTab(tabId) {
  const saved = settings.tabControls?.[tabId];
  return { ...settings, ...saved,
    // Improve is opt-in for each tab. Old global defaults must not enable it.
    reviewWorkflow: Number.isInteger(tabId) ? saved?.reviewWorkflow === true : settings.reviewWorkflow === true,
    enforceModelPreferences: Number.isInteger(tabId)
      ? (typeof saved?.enforceModelPreferences === "boolean"
        ? saved.enforceModelPreferences : settings.enforceModelPreferences === true)
      : settings.enforceModelPreferences === true,
    // Short-continue is opt-in per tab so old global defaults do not auto-enable it.
    shortContinue: Number.isInteger(tabId) ? saved?.shortContinue === true : settings.shortContinue === true,
    shortContinueCount: Number.isInteger(saved?.shortContinueCount)
      ? saved.shortContinueCount
      : (Number.isInteger(settings.shortContinueCount) ? settings.shortContinueCount : null),
  };
}

function shortContinueLimitForTab(tabId, url) {
  const controls = controlsForTab(tabId);
  if (!controls.shortContinue) return 0;
  const count = Number(controls.shortContinueCount);
  if (Number.isInteger(count) && count >= 1) return Math.min(20, count);
  return isGeminiUrl(url) ? 4 : 2;
}

function timersForTab(tabId) {
  return {
    thresholdMinutes: DEFAULT_HANDOFF_MINUTES,
    thinkingMinutes: settings.thinkingMinutes,
    ...tabTimers[tabId],
  };
}

function cycleTasks(tabId, active) {
  const { reviewWorkflow, housekeeping } = controlsForTab(tabId);
  const tasks = ["goal"];
  if (reviewWorkflow || active === "improve") tasks.push("improve");
  if (housekeeping || active === "housekeeping") tasks.push("housekeeping");
  return tasks;
}

function cycleStage(tabId, task) {
  const tasks = states.get(tabId)?.manualContractOnly ? [task] : cycleTasks(tabId, task);
  const labels = { goal: "Goal", improve: "Improve", housekeeping: "Housekeeping" };
  return { step: tasks.indexOf(task || "goal") + 1, total: tasks.length, label: labels[task || "goal"] };
}

function goalPromptForState(state) {
  const shortLimit = shortContinueLimitForTab(state?.tabId, state?.url);
  const generic = shortLimit > 0 && (state?.goalTurns || 0) % (shortLimit + 1) !== 0;
  return generic && !isGeminiUrl(state.url) ? GOAL_CONTINUATION
    : continuationPrompt(customContinueText(continuePromptForTab(state?.tabId)));
}

function finishGoalTurn(state) {
  if (state.cycleTask !== "goal" || !state.goalTurnPending) return;
  state.goalTurnPending = false;
  state.goalTurns = (state.goalTurns || 0) + 1;
}

function advanceGoalRound(state) {
  const shortLimit = shortContinueLimitForTab(state?.tabId, state?.url);
  const roundTurns = !isGeminiUrl(state?.url) && shortLimit > 0 ? shortLimit + 1 : GOAL_TURNS_PER_ROUND;
  if (state.cycleTask !== "goal" || (state.goalTurns || 0) < roundTurns) return;
  state.goalTurns = 0;
  state.cycleTask = cycleTasks(state.tabId)[1] || "goal";
}

function isGoalPrompt(text) {
  const prompt = promptWithoutInstructions(text).replace(/\s+/g, " ").trim();
  return sameSubmittedPrompt(prompt, "Continue.") || prompt.endsWith(GOAL_CONTRACT.replace(/\s+/g, " "));
}

function requestContinue(state, prompt, source = "automatic") {
  if (prompt === undefined) {
    state.cycleTask ||= "goal";
    advanceGoalRound(state);
    prompt = cycleTaskPrompt(state.cycleTask) || goalPromptForState(state);
  }
  state.nextActionSource = source;
  return nextAction(state, "sending-continue", "sendContinue", prompt);
}

function terminalReviewPromptFor(kind) {
  const review = kind === "blocked"
    ? "Check the exact blocker and look for a reasonable, authorized way to make progress."
    : "Challenge the claim that this task is finished. Check the original goal, acceptance criteria, real evidence, edge cases, and remaining upside—not just whether a first pass works or improved once. Explicitly list the 2–3 strongest remaining candidate improvements, untested edge cases, or higher-leverage approaches within the user's goal, and evaluate each against real evidence.";
  return `This is an automated check. Use your judgment.\n\nReconsider contract\n${review} Check what you need to make an honest, grounded decision.\n\nOnce you have enough evidence, end with one marker on its own final line. If even one candidate is in-scope and worth pursuing, use RECONSIDER_CONTINUE and state what the Goal contract should do next. Use RECONSIDER_FINISHED only when the goal is thoroughly verified and you have concrete reasons why none of those candidates are worth doing. Use RECONSIDER_BLOCKED if progress needs user action and say what is needed. While the decision is still open, use no marker.`;
}

function requestTerminalReview(state, kind, prompt = terminalReviewPromptFor(kind), source = "terminal-review") {
  // Reconsider does not consume a Goal turn.
  state.terminalReviewKind = kind || state.terminalReviewKind || "finished";
  state.terminalReviewIdleSince = null;
  state.goalTurnPending = false;
  state.recoveryCheckPrompt = "";
  state.nextActionSource = source;
  return nextAction(state, "sending-terminal-review", "sendTerminalReview", prompt);
}

function requestRecoveryCheck(state, source = "extended-thinking-watchdog") {
  return requestContinue(state, RECOVERY_CHECK_PROMPT, source);
}


function requestAutomaticFollowUp(state, source = "completed-response") {
  advanceGoalRound(state);
  return thresholdReached(state)
    ? requestHandoff(state, handoffPrompt(), source)
    : requestContinue(state, undefined, source);
}

function handoffInProgress(state) {
  return ["sending-handoff", "waiting-for-handoff"].includes(state.phase);
}


function markTransientActionAccepted(state) {
  if (isGeminiUrl(state.url)) state.ignoreInitialSleep = false;
  if (state.phase === "sending-continue" && state.cycleTask === "goal" && isGoalPrompt(state.actionPrompt)) {
    state.goalTurnPending = true;
  }
  if (state.pendingInstructionRefreshAt != null) {
    state.instructionRefreshAt = state.pendingInstructionRefreshAt;
    state.pendingInstructionRefreshAt = null;
  }
  if (state.pendingGeminiPrompt) {
    state.geminiPrompt = state.pendingGeminiPrompt;
    state.pendingGeminiPrompt = null;
  }
  if (state.phase === "sending-handoff") state.phase = "waiting-for-handoff";
  if (state.phase === "sending-terminal-review") state.phase = "waiting-for-terminal-review";
  if (state.phase === "sending-continue") state.phase = "waiting-for-response";
  state.actionStartedAt = null;
  state.actionPrompt = "";
  state.retryAt = null;
  state.sendFailures = 0;
  state.issue = "";
}

function transientActionTimedOut(state, now = Date.now()) {
  return SENDING_PHASES.has(state?.phase)
    && (!state.actionStartedAt || now - state.actionStartedAt >= 30000);
}

function retryTransientAction(state) {
  if (state.phase === "sending-terminal-review") return requestTerminalReview(
    state,
    state.terminalReviewKind,
    state.terminalReviewPrompt || state.actionPrompt || terminalReviewPromptFor(state.terminalReviewKind),
    "action-retry",
  );
  if (state.phase === "waiting-for-handoff" && state.handoffShortRetryUsed) {
    return requestHandoff(state, handoffPrompt(), "incomplete-handoff");
  }
  if (state.phase === "sending-handoff") {
    return requestHandoff(state, state.actionPrompt || handoffPrompt(), "action-retry");
  }
  if (state.phase === "sending-continue" && state.actionPrompt) return requestContinue(
    state,
    state.actionPrompt,
    "action-retry",
  );
  return requestAutomaticFollowUp(state, "action-retry");
}

function targetMatches(tabId) {
  return settings.targetTabIds.includes(tabId);
}

function removeMonitoringTab(tabId) {
  updateGeminiThreadTime(states.get(tabId), null);
  settings.targetTabIds = settings.targetTabIds.filter((id) => id !== tabId);
  states.delete(tabId);
  lastSeenAt.delete(tabId);
  lastDiagnosticHeartbeatAt.delete(tabId);
  lastRecoveryAttemptAt.delete(tabId);
  pendingHandoffs.delete(tabId);
}

async function stopMonitoringTab(tabId) {
  removeMonitoringTab(tabId);
  syncKeepAwake();
  await Promise.all([persistSettings(), persistRuntime()]);
  void recordDiagnostic("monitoring-changed", { tabId, reason: "stopped" });
}

const INJECT_TIMEOUT_MS = 10_000;
const CRASH_RELOAD_BACKOFF_MS = [0, 60_000, 120_000, 300_000, 600_000];

function noteTabAlive(tabId, now = Date.now()) {
  lastSeenAt.set(tabId, now);
  const state = states.get(tabId);
  if (state?.tabRecovery?.attempts > 0) {
    const { attempts, firstDetectedAt } = state.tabRecovery;
    delete state.tabRecovery;
    void recordDiagnostic("tab-recovered", {
      tabId,
      phase: state.phase,
      attempt: attempts,
      elapsedMs: now - (firstDetectedAt || now),
    });
    void persistRuntime();
  }
}

async function probeAndInjectTab(tabId, direct = false) {
  const sending = cyclePromptsInFlight.has(tabId);
  if (direct ? !sending : sending || !targetMatches(tabId)) return { ok: false, reason: "skipped" };
  let timer;
  try {
    const inject = chrome.scripting.executeScript({
      target: { tabId },
      files: ["gemini.js", "gemini-images.js", "content.js"],
    });
    if (typeof setTimeout === "function") {
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("inject-timeout")), INJECT_TIMEOUT_MS);
      });
      await Promise.race([inject, timeout]);
    } else {
      await inject;
    }
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      reason: error?.message === "inject-timeout" ? "tab-unresponsive" : "tab-crashed",
    };
  } finally {
    if (timer !== undefined && typeof clearTimeout === "function") clearTimeout(timer);
  }
}

async function injectTargetTab(tabId, direct = false) {
  return (await probeAndInjectTab(tabId, direct)).ok;
}

async function reloadCrashedTab(tabId, tab, state, reason) {
  if (typeof chrome.tabs.reload !== "function") return false;
  const now = Date.now();
  const prev = state?.tabRecovery;
  const attempts = prev?.attempts || 0;
  const cooldownMs = CRASH_RELOAD_BACKOFF_MS[Math.min(attempts, CRASH_RELOAD_BACKOFF_MS.length - 1)];
  if (prev?.lastReloadAt && now - prev.lastReloadAt < cooldownMs) return false;

  const lastSeen = lastSeenAt.get(tabId) || 0;
  const elapsedMs = lastSeen ? now - lastSeen : undefined;
  const nextAttempt = attempts + 1;
  if (state) {
    state.tabRecovery = {
      firstDetectedAt: prev?.firstDetectedAt || now,
      attempts: nextAttempt,
      lastReloadAt: now,
    };
    if (isGeminiUrl(tab.url)) {
      state.geminiProgress = {
        ...(state.geminiProgress || {}),
        awaitingReload: true,
        settleUntil: now + 15000,
      };
    }
    await persistRuntime();
  }
  try {
    await chrome.tabs.reload(tabId);
    void recordDiagnostic("tab-crash-reload", {
      tabId, phase: state?.phase, reason, attempt: nextAttempt, elapsedMs, success: true,
    });
    return true;
  } catch {
    void recordDiagnostic("tab-crash-reload", {
      tabId, phase: state?.phase, reason: "reload-failed", attempt: nextAttempt, elapsedMs, success: false,
    });
    return false;
  }
}

async function recoverUnresponsiveTab(tabId) {
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return false;
  }
  if (!isChatUrl(tab?.url) || tab.status === "loading") return false;
  const state = states.get(tabId);
  if (tab.discarded === true) {
    if (state?.paused) return false;
    return reloadCrashedTab(tabId, tab, state, "tab-discarded");
  }
  const probe = await probeAndInjectTab(tabId);
  if (probe.ok || probe.reason === "skipped") return probe.ok;
  if (state?.paused) return false;
  return reloadCrashedTab(tabId, tab, state, probe.reason);
}

async function injectAllTargetTabs() {
  await Promise.all(settings.targetTabIds.map((tabId) => injectTargetTab(tabId)));
}

function ensureRecoveryAlarm() {
  chrome.alarms.create("monitor-recovery", { periodInMinutes: 0.5 });
}

async function validateTargetTabs() {
  if (!settings.targetTabIds.length) return;
  for (const tabId of settings.targetTabIds) {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (isChatUrl(tab.url)) continue;
    } catch {
      // This monitored tab no longer exists.
    }
    removeMonitoringTab(tabId);
  }
  await Promise.all([persistSettings(), persistRuntime()]);
  syncKeepAwake();
}

chrome.runtime.onInstalled.addListener(async () => {
  await ready;
  ensureRecoveryAlarm();
  await validateTargetTabs();
  await persistRuntime();
  syncKeepAwake();
  await injectAllTargetTabs();
});

chrome.runtime.onStartup.addListener(async () => {
  await ready;
  // Browser downtime is not observed work or sleep. Worker suspension alone
  // does not fire onStartup, so normal refreshes retain their running clock.
  for (const time of geminiThreadTimes.values()) {
    time.mode = null;
    time.updatedAt = Date.now();
  }
  await persistRuntime();
  ensureRecoveryAlarm();
  await validateTargetTabs();
  syncKeepAwake();
  await injectAllTargetTabs();
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    await ready;

    if (globalThis.AgentMonitorImages?.handles(message)) {
      if (message.type === "geminiImageAck" && message.delivered && typeof message.prompt === "string"
          && typeof message.previousUserText === "string" && message.prompt.length <= 64000
          && message.previousUserText.length <= 64000 && sender.tab?.url?.startsWith("https://gemini.google.com/")) {
        const state = states.get(sender.tab.id);
        const normalize = normalizedSubmittedPrompt;
        if (state && conversationKey(state.url) === conversationKey(sender.tab.url)) {
          const original = normalize(message.previousUserText);
          state.imageSteering = { shown: normalize(message.prompt),
            original: state.imageSteering?.shown === original ? state.imageSteering.original : original };
          await persistRuntime();
        }
      }
      globalThis.AgentMonitorImages.handle(message, sender, sendResponse);
      return;
    }

    // A long-running content-script operation can finish after its tab moves
    // to another chat. Never apply its old URL report to the new conversation.
    if (message.url && sender.tab?.url
        && conversationKey(message.url) !== conversationKey(sender.tab.url)) {
      sendResponse({ ok: false });
      return;
    }
    const senderTabId = sender.tab?.id;
    const senderUrl = message.url || sender.tab?.url;
    const current = states.get(senderTabId);
    if (current?.manualContractOnly && senderUrl && !cyclePromptsInFlight.has(senderTabId)
        && !pendingHandoffs.has(senderTabId) && !current.awaitingFreshConversation
        && conversationKey(senderUrl) !== current.conversationKey) {
      await stopMonitoringTab(senderTabId);
      sendResponse({ target: false, ok: false });
      return;
    }

    if (message.type === "getSettings") {
      const profile = continueProfile(message.tabId);
      sendResponse({ settings: { ...controlsForTab(message.tabId),
        ...timersForTab(message.tabId), continuePresets: profile.presets,
        continuePresetIndex: profile.index, continuePrompt: profile.presets[profile.index] } });
      return;
    }

    if (message.type === "getDiagnostics") {
      await diagnosticWrites;
      const { diagnostics } = await chrome.storage.local.get("diagnostics");
      const { quotaObservations } = await chrome.storage.local.get("quotaObservations");
      const events = Array.isArray(diagnostics) ? diagnostics : [];
      const seen = new Set(events.map(entry => JSON.stringify(entry)));
      sendResponse({ events: [...events, ...(Array.isArray(quotaObservations) ? quotaObservations : [])
        .filter(entry => !seen.has(JSON.stringify(entry)))] });
      return;
    }

    if (message.type === "getAgentInstructions" || message.type === "saveAgentInstructions") {
      if (message.type === "saveAgentInstructions") {
        if (typeof message.text !== "string" || message.text.length > 32000) {
          sendResponse({ ok: false, error: "Choose an AGENTS.md file under 32,000 characters." });
          return;
        }
        settings.globalAgentInstructions = message.text.trim();
        await persistSettings();
      }
      sendResponse({ ok: true, configured: Boolean(settings.globalAgentInstructions), hasGit: Boolean(globalGitGuidance()) });
      return;
    }

    if (message.type === "logFolderChanged") {
      logFileError = "";
      await recordDiagnostic("logging-configured");
      sendResponse({ ok: !logFileError, logFileError });
      return;
    }

    if (message.type === "saveSettings") {
      const tabId = message.tabId;
      if (tabId !== undefined && !Number.isInteger(tabId)) {
        sendResponse({ ok: false });
        return;
      }
      const previous = controlsForTab(tabId);
      const rawShortCount = message.settings?.shortContinueCount;
      const parsedShortCount = Number(rawShortCount);
      const controls = {
        reviewWorkflow: typeof message.settings?.reviewWorkflow === "boolean"
          ? message.settings.reviewWorkflow : previous.reviewWorkflow,
        housekeeping: typeof message.settings?.housekeeping === "boolean"
          ? message.settings.housekeeping : previous.housekeeping,
        shortContinue: typeof message.settings?.shortContinue === "boolean"
          ? message.settings.shortContinue : previous.shortContinue,
        shortContinueCount: rawShortCount === null
          ? null
          : (Number.isInteger(parsedShortCount) && parsedShortCount >= 1
            ? Math.min(20, parsedShortCount) : previous.shortContinueCount),
        enforceModelPreferences: typeof message.settings?.enforceModelPreferences === "boolean"
          ? message.settings.enforceModelPreferences : previous.enforceModelPreferences,
        preferredModel: typeof message.settings?.preferredModel === "string"
          ? message.settings.preferredModel.trim().slice(0, 80) : previous.preferredModel,
        preferredGeminiModel: ["", "Hydrogen", "Neon"].includes(message.settings?.preferredGeminiModel)
          ? message.settings.preferredGeminiModel : previous.preferredGeminiModel ?? DEFAULT_SETTINGS.preferredGeminiModel,
        preferredReasoning: ["", "instant", "medium", "high"].includes(message.settings?.preferredReasoning)
          ? message.settings.preferredReasoning : previous.preferredReasoning,
      };
      settings = {
        ...settings,
        ...(tabId === undefined ? controls : {}),
        ...(typeof message.settings?.enforceModelPreferences === "boolean"
          ? { enforceModelPreferences: message.settings.enforceModelPreferences } : {}),
        thinkingMinutes: tabId === undefined
          ? Math.min(60, Math.max(1, Number(message.settings?.thinkingMinutes) || settings.thinkingMinutes || 10))
          : settings.thinkingMinutes,
        pluginName: typeof message.settings?.pluginName === "string"
          ? (message.settings.pluginName.trim().slice(0, 80) || DEFAULT_SETTINGS.pluginName)
          : (settings.pluginName || DEFAULT_SETTINGS.pluginName),
      };
      if (tabId !== undefined && Object.keys(controls).some((key) => Object.hasOwn(message.settings || {}, key))) {
        settings.tabControls[tabId] = controls;
      }
      const threshold = Number(message.settings?.thresholdMinutes);
      const thinking = Number(message.settings?.thinkingMinutes);
      const timers = {};
      if (Number.isFinite(threshold) && threshold > 0) timers.thresholdMinutes = Math.min(720, Math.max(1, threshold));
      if (Number.isFinite(thinking) && thinking > 0) timers.thinkingMinutes = Math.min(60, Math.max(1, thinking));
      if (tabId !== undefined && Object.keys(timers).length) {
        tabTimers[tabId] = { ...tabTimers[tabId], ...timers };
        await Promise.all([persistSettings(), persistTimers()]);
      } else {
        await persistSettings();
      }
      syncKeepAwake();
      sendResponse({ settings });
      return;
    }

    if (message.type === "saveContinuePreset") {
      const index = Number(message.index);
      if (!Number.isInteger(index) || index < 0 || index > 3) {
        sendResponse({ ok: false });
        return;
      }
      const tabId = message.tabId;
      if (tabId !== undefined && !Number.isInteger(tabId)) {
        sendResponse({ ok: false });
        return;
      }
      const current = continueProfile(tabId);
      const profile = { presets: [...current.presets], index };
      if (typeof message.text === "string") {
        const text = customContinueText(message.text).slice(0, 12000);
        if (!text.trim()) {
          sendResponse({ ok: false, error: "The continue prompt cannot be empty." });
          return;
        }
        profile.presets[index] = text;
      }
      if (Number.isInteger(tabId)) {
        settings.tabContinuePresets[tabId] = { index };
      } else {
        settings.continuePresetIndex = index;
      }
      settings.continuePresets = profile.presets;
      await persistSettings();
      sendResponse({ ok: true, settings });
      return;
    }

    if (message.type === "setMonitoring") {
      const tabId = Number(message.tabId);
      if (message.enabled) {
        if (!Number.isInteger(tabId) || !isChatUrl(message.url)) {
          sendResponse({ ok: false, error: "Open a ChatGPT or Gemini tab first." });
          return;
        }
        const existing = states.get(tabId);
        const state = newState(message.url, null, tabId);
        state.ignoreInitialSleep = isGeminiUrl(message.url);
        if (!targetMatches(tabId) && existing?.conversationKey === state.conversationKey
            && Number.isFinite(existing.handoffOffsetSeconds)) {
          state.handoffOffsetSeconds = existing.handoffOffsetSeconds;
        }
        if (!settings.targetTabIds.includes(tabId)) settings.targetTabIds.push(tabId);
        states.set(tabId, state);
        updateGeminiThreadTime(state);
        await Promise.all([persistSettings(), persistRuntime()]);
        void recordDiagnostic("monitoring-changed", { tabId, reason: "started" });
        syncKeepAwake();
        const attached = await injectTargetTab(tabId);
        if (!attached) {
          const state = states.get(tabId);
          state.issue = "Could not attach to this tab. Refresh it and retry.";
          await persistRuntime();
        }
      } else {
        await stopMonitoringTab(tabId);
      }
      sendResponse({ ok: true, settings });
      return;
    }

    if (message.type === "setHandoffProgress") {
      const { tabId, url, minutes } = message;
      if (!Number.isInteger(tabId) || !isConversationUrl(url) || !Number.isFinite(minutes)) {
        sendResponse({ ok: false, error: "Open a ChatGPT conversation or Gemini Task first." });
        return;
      }
      const existing = states.get(tabId);
      if (targetMatches(tabId) && existing?.conversationKey !== conversationKey(url)) {
        sendResponse({ ok: false, error: "The monitored chat changed. Try again once it loads." });
        return;
      }
      const state = getState(tabId, url);
      const seconds = Math.min(timersForTab(tabId).thresholdMinutes, Math.max(0, Math.round(minutes))) * 60;
      // The slider sets a new baseline. Future history scans must not add
      // the old conversation's time back on top of it.
      state.handoffOffsetSeconds = seconds - trackedWork(state);
      await persistRuntime();
      sendResponse({ ok: true });
      return;
    }

    if (message.type === "thinkingNoticeTimer") {
      const tabId = sender.tab?.id;
      const hasStartedAt = message.startedAt !== null && message.startedAt !== undefined;
      const startedAt = hasStartedAt ? Number(message.startedAt) : null;
      if (!targetMatches(tabId)
          || (hasStartedAt && (!Number.isFinite(startedAt) || startedAt <= 0 || startedAt > Date.now()))) {
        sendResponse({ ok: false });
        return;
      }
      const state = getState(tabId, message.url || sender.tab?.url || "");
      if (state.extendedThinkingStartedAt !== startedAt) {
        state.extendedThinkingStartedAt = startedAt;
        await persistRuntime();
      }
      sendResponse({ ok: true });
      return;
    }

    if (message.type === "getMonitorStatus") {
      const tabId = Number(message.tabId);
      const { thresholdMinutes, thinkingMinutes } = timersForTab(tabId);
      const isCurrentTab = targetMatches(tabId);
      const state = isCurrentTab ? states.get(tabId) : null;
      const saved = states.get(tabId);
      const progressState = saved?.conversationKey === conversationKey(message.url) ? saved : null;
      const lastSeen = isCurrentTab ? lastSeenAt.get(tabId) || 0 : 0;
      const threadTime = geminiThreadTime(message.url);
      const rawThreadTime = isGeminiUrl(message.url) ? geminiThreadTimes.get(geminiThreadKey(message.url)) : null;
      const passiveWorking = !isCurrentTab && rawThreadTime?.mode === "worked";
      const passiveWakeAt = !isCurrentTab && rawThreadTime?.mode === "sleep" && rawThreadTime.wakeAt > Date.now()
        ? rawThreadTime.wakeAt : null;
      const stale = isCurrentTab && Date.now() - lastSeen >= 15000;
      const recoveryProtected = SENDING_PHASES.has(state?.phase)
        && !transientActionTimedOut(state);
      const lastAttempt = lastRecoveryAttemptAt.get(tabId) || 0;
      if (stale && !recoveryProtected && !cyclePromptsInFlight.has(tabId) && Date.now() - lastAttempt >= 10000) {
        lastRecoveryAttemptAt.set(tabId, Date.now());
        await injectTargetTab(tabId);
      }
      sendResponse({
        isCurrentTab,
        provider: isGeminiUrl(message.url) ? "gemini" : "chatgpt",
        currentTabSupported: isChatUrl(message.url),
        status: isCurrentTab ? state?.taskStatus || "ongoing" : "off",
        phase: isCurrentTab ? state?.phase || "watching" : "off",
        cycleStage: isCurrentTab ? cycleStage(tabId, state?.cycleTask) : null,
        isGenerating: Boolean(isCurrentTab ? state?.activeStartedAt : passiveWorking),
        extendedThinkingStartedAt: isCurrentTab ? state?.extendedThinkingStartedAt || null : null,
        extendedThinkingLimitMs: thinkingMinutes * 60 * 1000,
        workedSeconds: threadTime?.workedSeconds ?? workedTotal(state),
        threadTime,
        handoffSeconds: handoffProgress(progressState),
        thresholdMinutes,
        issue: state?.issue || "",
        logFileError,
        connected: Boolean(lastSeen && Date.now() - lastSeen < 15000),
        paused: Boolean(state?.paused),
        wakeAt: isCurrentTab ? (state?.wakeAt || null) : passiveWakeAt,
      });
      return;
    }

    if (message.type === "setPaused") {
      const tabId = Number(sender.tab?.id ?? message.tabId);
      if (!targetMatches(tabId)) {
        sendResponse({ ok: false, error: "This tab is not being monitored." });
        return;
      }
      const state = getState(tabId, states.get(tabId)?.url || message.url || "");
      if (sender.tab && message.url && conversationKey(message.url) !== state.conversationKey) {
        sendResponse({ ok: false });
        return;
      }
      const paused = Boolean(message.paused);
      const resumeFromQuota = !paused && state.pauseReason === "usage-limit";
      if (paused && state.activeStartedAt) {
        state.trackedSeconds = (Number(state.trackedSeconds) || 0)
          + Math.max(0, (Date.now() - state.activeStartedAt) / 1000);
        state.activeStartedAt = null;
      }
      if (paused && !state.paused) state.resumePhase = state.phase;
      state.paused = paused;
      if (!paused && (state.resumeContinuePending || state.taskStatus === "finished" || state.taskStatus === "blocked")) {
        state.taskStatus = "ongoing";
        state.resumeContinuePending = true;
        state.resumePhase = null;
        state.retryAt = null;
        state.actionStartedAt = null;
        state.actionPrompt = "";
        state.recoveryCheckPrompt = "";
        state.issue = "";
      }
      state.phase = paused ? "paused" : state.resumePhase || "watching";
      if (resumeFromQuota) {
        state.issue = "";
        if (SENDING_PHASES.has(state.phase)) state.retryAt = Date.now();
      }
      state.pauseReason = paused ? message.reason || "paused" : null;
      updateGeminiThreadTime(state);
      if (paused && message.reason === "conversation-limit") {
        state.issue = "ChatGPT reached this conversation's length limit. Start a new chat to continue.";
        state.retryAt = null;
      }
      if (paused && message.reason === "task-mode-required") {
        state.issue = "Could not confirm Gemini Task mode. Let the page load, then Resume. If this is regular Chat, open a Task.";
      }
      if (paused && message.reason === "usage-limit" && isGeminiUrl(state.url)) {
        state.issue = "Gemini reached a usage limit. Resume after the quota resets. Banner evidence was saved in Logs.";
        state.retryAt = null;
        void recordDiagnostic("quota-limit", { tabId, phase: "paused", evidence: message.evidence });
      }
      await persistRuntime();
      void recordDiagnostic("pause-changed", {
        tabId, reason: paused ? (["conversation-limit", "usage-limit", "task-mode-required"].includes(message.reason) ? message.reason : "paused") : "resumed", phase: state.phase,
      });
      sendResponse({ ok: true, paused: state.paused });
      return;
    }

    if (message.type === "sendCyclePrompt") {
      const tabId = Number(message.tabId);
      const basePrompt = cycleTaskPrompt(message.kind);
      if (!basePrompt || !Number.isInteger(tabId) || !isConversationUrl(message.url)) {
        sendResponse({ ok: false, error: "Open a ChatGPT conversation first." });
        return;
      }
      if (cyclePromptsInFlight.has(tabId) || manualSwapsInFlight.has(tabId) || pendingHandoffs.has(tabId)) {
        sendResponse({ ok: false, error: "Another prompt or handoff is already in progress." });
        return;
      }
      cyclePromptsInFlight.add(tabId);
      const wasMonitored = targetMatches(tabId);
      const diagnostic = {
        tabId, source: "manual-contract", action: "sendContinue",
        contract: message.kind, promptMode: promptKind("sendContinue", basePrompt),
      };
      void recordDiagnostic("action-requested", diagnostic);
      let failure = "tab-unavailable";
      try {
        const tab = await chrome.tabs.get(tabId);
        const key = conversationKey(message.url);
        if (conversationKey(tab.url) !== key) {
          void recordDiagnostic("action-result", { ...diagnostic, success: false, reason: "conversation-changed" });
          sendResponse({ ok: false, error: "The conversation changed. Open the popup and try again." });
          return;
        }
        const prompt = basePrompt + (isGeminiUrl(tab.url) ? globalInstructionSuffix() : "")
          + (message.kind === "housekeeping" ? housekeepingGitSuffix(isGeminiUrl(tab.url) && Boolean(settings.globalAgentInstructions)) : "");
        const deliver = () => chrome.tabs.sendMessage(tabId, {
          type: "sendCyclePrompt", prompt, expectedUrl: message.url,
        }, { frameId: 0 });
        let result;
        failure = "content-unreachable";
        try {
          result = await deliver();
        } catch (error) {
          // Only retry when Chrome confirms no listener could have run.
          if (!/receiving end does not exist/i.test(error?.message || "")) {
            failure = "command-unconfirmed";
            throw error;
          }
          if (!await injectTargetTab(tabId, true)) {
            failure = "content-attach-failed";
            throw error;
          }
          result = await deliver();
        }
        failure = "command-unconfirmed";
        const startTemporary = !wasMonitored && !targetMatches(tabId);
        const wasTemporary = states.get(tabId)?.manualContractOnly;
        const state = result?.ok && (startTemporary || targetMatches(tabId)) ? getState(tabId, tab.url) : null;
        if (result?.ok && state?.conversationKey === key && state.taskStatus === "ongoing") {
          if (startTemporary || wasTemporary) {
            state.manualContractOnly = true;
            state.historyScanned = true;
          }
          if (startTemporary) {
            settings.targetTabIds.push(tabId);
            lastSeenAt.set(tabId, Date.now());
            syncKeepAwake();
          }
          state.phase = "sending-continue";
          state.wakeAt = null;
          state.sleepResumePhase = null;
          updateGeminiThreadTime(state);
          state.cycleTask = message.kind;
          state.goalTurnPending = false;
          state.pendingInstructionRefreshAt = null;
          state.pendingGeminiPrompt = isGeminiUrl(tab.url) ? { prompt, shortTurns: 0 } : null;
          state.actionSource = "";
          state.actionPromptMode = "none";
          state.recoveryCheckPrompt = "";
          state.terminalReviewPrompt = "";
          state.terminalReviewKind = "";
          state.terminalReviewIdleSince = null;
          state.resumeContinuePending = false;
          markTransientActionAccepted(state);
          if (state.paused) {
            state.resumePhase = state.phase;
            state.phase = "paused";
          }
          await Promise.all([persistRuntime(), startTemporary && persistSettings()]);
          if (startTemporary) void recordDiagnostic("monitoring-changed", { tabId, reason: "started" });
        }
        void recordDiagnostic("action-result", {
          ...diagnostic, success: result?.ok === true,
          reason: result?.ok ? undefined : result?.reason || failure,
        });
        const errors = {
          "stop-control-remained-visible": "ChatGPT did not stop. Try again when it is idle.",
          "composer-has-draft": "Clear or send the draft in ChatGPT first.",
          "model-preference": "Could not apply the model settings before sending.",
          "picker-unavailable": "Could not open the model picker.",
          "model-unavailable": "The configured model is unavailable in ChatGPT.",
          "reasoning-unavailable": "Could not set the configured reasoning level.",
          "send-not-confirmed": "Check ChatGPT to see whether the prompt was sent.",
          "composer-blocked": "ChatGPT is busy or has a dialog open.",
          "monitor-not-ready": "The monitor is still checking the page. Try again shortly.",
          "conversation-changed": "The conversation changed before the prompt could be sent.",
        };
        sendResponse(result?.ok ? { ok: true } : {
          ok: false, error: (errors[result?.reason] || "Check ChatGPT to see whether the prompt was sent.")
            .replaceAll("ChatGPT", isGeminiUrl(message.url) ? "Gemini" : "ChatGPT"),
        });
      } catch {
        void recordDiagnostic("action-result", { ...diagnostic, success: false, reason: failure });
        sendResponse({ ok: false, error: failure === "command-unconfirmed"
          ? "Check the task to see whether the prompt was sent."
          : "Could not connect to this tab. Refresh it and try again." });
      } finally {
        cyclePromptsInFlight.delete(tabId);
      }
      return;
    }

    if (message.type === "retryNow") {
      const tabId = Number(message.tabId);
      if (!targetMatches(tabId)) {
        sendResponse({ ok: false, error: "No task is being monitored." });
        return;
      }
      const state = getState(tabId, states.get(tabId)?.url || "");
      if (state.wakeAt && Date.now() < state.wakeAt) {
        sendResponse({ ok: false, error: "This task is waiting for its requested wake time." });
        return;
      }
      if (state.paused) {
        sendResponse({ ok: false, error: "Resume monitoring before retrying." });
        return;
      }
      state.lastResponseKey = "";
      state.lastRecoveryKey = "";
      state.lastRecoveryAt = null;
      state.recoveryStreak = 0;
      const pendingAction = ["sending-handoff", "sending-continue", "sending-terminal-review"].includes(state.phase);
      if (!pendingAction && state.phase !== "waiting-for-terminal-review") state.phase = "watching";
      state.sendFailures = 0;
      state.retryAt = pendingAction ? Date.now() : null;
      state.issue = "";
      const handoff = pendingHandoffs.get(tabId);
      if (handoff) {
        handoff.deliveryFailed = false;
        handoff.attempts = 0;
        handoff.retryAt = null;
      }
      await persistRuntime();
      await injectTargetTab(tabId);
      sendResponse({ ok: true });
      return;
    }

    if (message.type === "manualSwap") {
      const tabId = Number(message.tabId);
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (isGeminiUrl(tab?.url)) {
        sendResponse({ ok: false, error: "Gemini Tasks continue in the same conversation." });
        return;
      }
      if (manualSwapsInFlight.has(tabId) || cyclePromptsInFlight.has(tabId)) {
        sendResponse({ ok: false, error: "Handoff is already starting." });
        return;
      }
      manualSwapsInFlight.add(tabId);
      try {
        let needsAttachment = false;
        if (!targetMatches(tabId)) {
          let tab;
          try { tab = await chrome.tabs.get(tabId); } catch { /* The tab may have closed. */ }
          if (!Number.isInteger(tabId) || !isConversationUrl(tab?.url || "")) {
            sendResponse({ ok: false, error: "Open a ChatGPT conversation first." });
            return;
          }
          settings.targetTabIds.push(tabId);
          const oneShot = newState(tab.url, null, tabId);
          oneShot.oneShotHandoff = true;
          states.set(tabId, oneShot);
          await Promise.all([persistSettings(), persistRuntime()]);
          void recordDiagnostic("monitoring-changed", { tabId, reason: "started" });
          syncKeepAwake();
          needsAttachment = true;
        }
        if (pendingHandoffs.has(tabId)) {
          sendResponse({ ok: false, error: "A captured handoff is awaiting delivery. Use Retry to resume it." });
          return;
        }
        const state = getState(tabId, states.get(tabId)?.url || "");
        if (["sending-handoff", "waiting-for-handoff", "opening-new-chat"].includes(state.phase)) {
          sendResponse({ ok: false, error: "Handoff is already in progress." });
          return;
        }
        if (state.taskStatus === "finished" || state.taskStatus === "blocked") {
          sendResponse({ ok: false, error: "This task has already stopped." });
          return;
        }
        if (state.paused) {
          state.paused = false;
          state.resumePhase = null;
          void recordDiagnostic("pause-changed", { tabId, reason: "resumed", phase: state.phase });
        }
        state.recoveryCheckPrompt = "";
        state.handoffShortRetryUsed = false;
        const manualHandoffPrompt = requestHandoff(state, undefined, "manual-handoff").prompt;
        await persistRuntime();
        try {
          if (needsAttachment) await injectTargetTab(tabId);
          const result = await chrome.tabs.sendMessage(tabId, {
            type: "manualSwap",
            prompt: manualHandoffPrompt,
            expectedUrl: state.url,
          });
          sendResponse(result?.ok === true
            ? { ok: true }
            : { ok: false, error: "Could not stop the response or submit the handoff." });
        } catch {
          if (needsAttachment) {
            await stopMonitoringTab(tabId);
            sendResponse({ ok: false, error: "Could not reach this ChatGPT tab. Refresh it and retry." });
          } else {
            state.phase = "watching";
            state.issue = "Could not reach the monitored page. Refresh ChatGPT and retry.";
            await persistRuntime();
            sendResponse({ ok: false, error: state.issue });
          }
        }
      } finally {
        manualSwapsInFlight.delete(tabId);
      }
      return;
    }

    const tabId = senderTabId;

    if (message.type === "modelPreferenceResult") {
      if (targetMatches(tabId) || cyclePromptsInFlight.has(tabId)) {
        const event = !message.ok ? "model-selection-failed"
          : message.settled ? "model-selection-settled" : "model-selection-applied";
        void recordDiagnostic(event, {
          tabId, model: message.model, reasoning: message.reasoning,
          observedModel: message.observedModel, observedReasoning: message.observedReasoning,
          success: Boolean(message.ok), reason: message.ok ? undefined : message.reason,
        });
      }
      sendResponse({ ok: true });
      return;
    }

    if (message.type === "diagnosticEvent") {
      if (targetMatches(tabId)
          && DIAGNOSTIC_EVENTS.has(message.event)
          && (message.event.startsWith("watchdog-") || message.event.startsWith("approval_"))
          && CONTENT_DIAGNOSTIC_REASONS.has(message.reason)) {
        void recordDiagnostic(message.event, {
          tabId,
          reason: message.reason,
          elapsedMs: message.elapsedMs,
        });
      }
      sendResponse({ ok: true });
      return;
    }

    if (message.type === "isTargetTab") {
      const target = targetMatches(tabId);
      const now = Date.now();
      if (target) {
        noteTabAlive(tabId, now);
        if (now - (lastDiagnosticHeartbeatAt.get(tabId) || 0) >= 5 * 60 * 1000) {
          lastDiagnosticHeartbeatAt.set(tabId, now);
          const current = states.get(tabId);
          void recordDiagnostic("heartbeat", {
            tabId, phase: current?.phase || "watching", workedSeconds: workedTotal(current, now),
          });
        }
      }
      const state = target ? states.get(tabId) : null;
      const controls = controlsForTab(tabId);
      const gemini = isGeminiUrl(sender.tab?.url || state?.url);
      const cyclePromptPending = cyclePromptsInFlight.has(tabId);
      sendResponse({ target: message.cyclePrompt ? cyclePromptPending : target,
        paused: !message.cyclePrompt && Boolean(state?.paused || cyclePromptPending), cyclePromptPending,
        pendingDelivery: pendingHandoffs.has(tabId), scanHistory: state?.historyScanned !== true,
        thinkingMinutes: timersForTab(tabId).thinkingMinutes,
        enforceModelPreferences: controls.enforceModelPreferences === true,
        preferredModel: gemini ? controls.preferredGeminiModel ?? DEFAULT_SETTINGS.preferredGeminiModel : controls.preferredModel,
        preferredReasoning: gemini ? "" : controls.preferredReasoning,
        pluginName: settings.pluginName || DEFAULT_SETTINGS.pluginName });
      return;
    }

    if (message.type === "passiveStatus") {
      const url = message.url || sender.tab?.url || "";
      if (Number.isInteger(tabId) && !targetMatches(tabId) && isGeminiUrl(url)) {
        const now = Date.now();
        if (!isConversationUrl(url)) {
          if (stopGeminiThreadTimeForTab(tabId)) await persistRuntime();
          sendResponse({ ok: true });
          return;
        }
        const key = geminiThreadKey(url);
        stopGeminiThreadTimeForTab(tabId, key);
        let time = geminiThreadTimes.get(key);
        if (time && targetMatches(time.tabId) && time.tabId !== tabId) {
          sendResponse({ ok: true });
          return;
        }
        if (!time) {
          time = { workedSeconds: 0, sleepSeconds: 0, trackedSeconds: 0, updatedAt: now, mode: null };
          geminiThreadTimes.set(key, time);
        }
        advanceGeminiThreadTime(time, now);
        const wasGenerating = time.mode === "worked";
        if (message.isGenerating) {
          time.mode = "worked";
          time.wakeAt = 0;
        } else {
          const responseKey = String(message.responseKey || "");
          if (responseKey && !time.lastSeenResponseKey && !wasGenerating) {
            // Opening an already-finished thread must not start a fresh sleep from an old reply.
            time.sleepResponseKey = responseKey;
          }
          const sleepMinutes = message.latestResponseIsSubstantive !== false
            ? requestedSleepMinutes(message.latestResponseText) : null;
          if (sleepMinutes && responseKey && responseKey !== time.sleepResponseKey
              && (wasGenerating || (time.lastSeenResponseKey && responseKey !== time.lastSeenResponseKey))) {
            time.sleepResponseKey = responseKey;
            time.wakeAt = now + sleepMinutes * 60000;
            time.mode = "sleep";
          } else if (time.wakeAt > now && (!responseKey || responseKey === time.sleepResponseKey)) {
            time.mode = "sleep";
          } else {
            time.wakeAt = 0;
            time.mode = "idle";
          }
          if (responseKey) time.lastSeenResponseKey = responseKey;
        }
        time.tabId = tabId;
        await persistRuntime();
      }
      sendResponse({ ok: true });
      return;
    }

    if (message.type === "historyScanComplete") {
      if (targetMatches(tabId)) {
        const state = getState(tabId, message.url || sender.tab?.url || "");
        const measured = Math.max(0, Number(message.workedSeconds) || 0);
        state.historyWorkedSeconds = Math.max(
          measured - (Number(state.trackedSeconds) || 0),
          Number(state.historyWorkedSeconds) || 0,
        );
        state.maxWorkedSeconds = Math.max(measured, Number(state.maxWorkedSeconds) || 0);
        state.historyScanned = true;
        await persistRuntime();
      }
      sendResponse({ ok: true });
      return;
    }

    if (message.type === "getPendingHandoff") {
      const handoff = pendingHandoffs.get(tabId);
      if (handoff && !validHandoffText(handoff.text)) {
        pendingHandoffs.delete(tabId);
        const state = getState(tabId, message.url || sender.tab?.url || "");
        state.phase = "waiting-for-handoff";
        state.issue = "The captured handoff was incomplete. The fresh chat was not started.";
        await persistRuntime();
        sendResponse({ prompt: null });
        return;
      }
      sendResponse({
        prompt: targetMatches(tabId) && !states.get(tabId)?.paused && handoff
          && (!handoff.deliveryFailed || (handoff.retryAt && Date.now() >= handoff.retryAt))
          ? (handoff.prompt || relayPrompt(handoff.text, states.get(tabId), handoff.instructions)) + (handoff.instructions || "")
          : null,
      });
      return;
    }

    if (message.type === "handoffDelivered") {
      if (targetMatches(tabId) && pendingHandoffs.has(tabId)) {
        const instructionsAttached = Boolean(pendingHandoffs.get(tabId).instructions);
        pendingHandoffs.delete(tabId);
        if (states.get(tabId)?.oneShotHandoff) {
          await stopMonitoringTab(tabId);
        } else {
          const previous = states.get(tabId);
          const freshState = newState(sender.tab?.url || message.url || "", previous, tabId);
          freshState.cycleTask = previous?.cycleTask || "goal";
          freshState.goalTurns = previous?.goalTurns || 0;
          freshState.goalTurnPending = freshState.cycleTask === "goal";
          freshState.manualContractOnly = previous?.manualContractOnly;
          freshState.awaitingFreshConversation = !freshState.conversationKey.includes("/c/");
          states.set(tabId, freshState);
          await persistRuntime();
        }
        void recordDiagnostic("handoff-delivered", { tabId, instructionsAttached });
      }
      sendResponse({ ok: true });
      return;
    }

    if (message.type === "handoffCaptured") {
      if (cyclePromptsInFlight.has(tabId)) { sendResponse({ ok: false }); return; }
      if (targetMatches(tabId) && validHandoffText(message.text)) {
        const state = getState(tabId, message.url || sender.tab?.url || "");
        const text = message.text.slice(0, 40000);
        const instructions = globalInstructionSuffix();
        pendingHandoffs.set(tabId, {
          text,
          prompt: relayPrompt(text, state, instructions),
          instructions,
        });
        state.phase = "opening-new-chat";
        state.issue = "";
        await persistRuntime();
        void recordDiagnostic("handoff-captured", { tabId });
        sendResponse({ ok: true });
        return;
      }
      if (targetMatches(tabId)) {
        const state = getState(tabId, message.url || sender.tab?.url || "");
        state.phase = "waiting-for-handoff";
        state.issue = "The handoff response was incomplete. Use Retry when ChatGPT is ready.";
        await persistRuntime();
      }
      sendResponse({ ok: false });
      return;
    }

    if (["conversationLoadRetry", "conversationLoadRecovered"].includes(message.type)) {
      let allowed = false;
      if (targetMatches(tabId)) {
        const state = getState(tabId, message.url || sender.tab?.url || "");
        if (!state.paused) {
          allowed = true;
          if (message.type === "conversationLoadRetry") {
            state.issue = "ChatGPT could not load this conversation. Retrying with increasing delays.";
          } else {
            state.issue = "";
            state.sendFailures = 0;
            if (SENDING_PHASES.has(state.phase)) state.retryAt = Date.now();
          }
          await persistRuntime();
        }
      }
      sendResponse({ ok: allowed });
      return;
    }

    if (["extendedThinkingRecoveryReady", "extendedThinkingStopFailed"].includes(message.type)) {
      if (!targetMatches(tabId)) {
        sendResponse({});
        return;
      }
      const state = getState(tabId, message.url || sender.tab?.url || "");
      if (message.type === "extendedThinkingStopFailed") {
        void recordDiagnostic("watchdog-stop-failed", {
          tabId,
          reason: "stop-control-remained-visible",
          elapsedMs: timersForTab(tabId).thinkingMinutes * 60 * 1000,
        });
        if (!state.paused) {
          state.issue = Number(message.attempt) >= 3
            ? "ChatGPT did not stop after three attempts. Use Retry."
            : "ChatGPT did not stop. Retrying shortly.";
          await persistRuntime();
        }
        sendResponse({ ok: false });
        return;
      }
      if (state.paused || state.taskStatus !== "ongoing" || pendingHandoffs.has(tabId)) {
        sendResponse({});
        return;
      }
      finishGoalTurn(state);
      const action = state.phase === "waiting-for-terminal-review"
        ? requestTerminalReview(state, state.terminalReviewKind, state.terminalReviewPrompt, "extended-thinking-watchdog")
        : handoffInProgress(state)
          ? requestHandoff(state, state.actionPrompt || handoffPrompt(), "extended-thinking-watchdog")
          : requestRecoveryCheck(state);
      await persistRuntime();
      sendResponse(action);
      return;
    }

    if (message.type === "commandResult") {
      if (targetMatches(tabId)) {
        // Ignore completion from a prior conversation after this tab moved.
        // Do not let a stale acknowledgement reset the new conversation state.
        const current = states.get(tabId);
        if (current && !pendingHandoffs.has(tabId) && message.url
            && conversationKey(message.url) !== current.conversationKey) {
          sendResponse({ ok: false });
          return;
        }
        const state = getState(tabId, message.url || sender.tab?.url || "");
        void recordDiagnostic("action-result", {
          tabId,
          source: state.actionSource || "automatic",
          action: message.action,
          promptMode: state.actionPromptMode || promptKind(message.action, state.actionPrompt),
          phase: state.phase,
          reason: message.ok ? undefined : message.reason || "unknown",
          success: Boolean(message.ok),
          instructionsAttached: state.pendingInstructionRefreshAt != null
            || Boolean(state.pendingGeminiPrompt && state.actionPrompt.includes(GLOBAL_INSTRUCTIONS_HEADER)),
          attempt: (state.sendFailures || 0) + 1,
        });
        state.actionSource = "";
        state.actionPromptMode = "none";
        if (state.paused && state.resumePhase) state.phase = state.resumePhase;
        if (!message.ok) {
          const promptFailureMessages = {
            "monitor-not-ready": "The monitor was no longer ready to send.",
            "composer-blocked": "ChatGPT became busy before the prompt could be sent.",
            "composer-has-draft": "The composer contains a different unsent draft. Clear it or send it manually, then Retry.",
            "plugin-selection-lost": "The configured plugin was not selected before sending. Reconnect it, then Retry.",
            "composer-insert-failed": "Could not insert the prompt into ChatGPT's composer. Refresh ChatGPT, then Retry.",
            "composer-text-mismatch": "ChatGPT did not retain the inserted prompt text. Refresh ChatGPT, then Retry.",
            "model-preference": "Could not apply the model settings before sending.",
            "model-unconfirmed": "The new chat has not settled on the configured model and reasoning.",
            "picker-unavailable": "Could not open the model picker.",
            "model-unavailable": "The configured model is unavailable on this page.",
            "task-mode-required": "Open a Gemini Task. Regular Chat mode cannot run this task.",
            "reasoning-unavailable": "Could not set the configured reasoning level.",
            "composer-unavailable": "ChatGPT's composer is not available. Refresh the tab, then Retry.",
            "conversation-changed": "The monitored conversation changed before the prompt could be sent.",
            "composer-changed": "ChatGPT replaced the composer before the prompt could be sent.",
            "send-button-unavailable": "The prompt was prepared, but ChatGPT's Send button did not become ready.",
            "send-conditions-changed": "ChatGPT changed state before the Send click could run.",
            "send-not-confirmed": "Could not confirm that ChatGPT sent the prompt. Check for an unsent draft before Retry.",
          };
          const handoffFailureMessages = {
            "composer-insert-failed": "Could not insert the handoff into ChatGPT's composer. Refresh ChatGPT, then Retry.",
            "composer-text-mismatch": "ChatGPT did not retain the inserted handoff text. Refresh ChatGPT, then Retry.",
            "send-button-unavailable": "The handoff was prepared, but ChatGPT's Send button did not become ready.",
            "send-not-confirmed": "Could not confirm that ChatGPT sent the handoff. Check for an unsent draft before Retry.",
          };
          if (message.action === "deliverHandoff") {
            void recordDiagnostic("prompt-submission-failed", {
              tabId, reason: message.reason || "unknown", phase: state.phase,
            });
          }
          const pendingHandoff = pendingHandoffs.get(tabId);
          if (pendingHandoff && message.action === "deliverHandoff") {
            pendingHandoff.deliveryFailed = true;
            pendingHandoff.attempts = (pendingHandoff.attempts || 0) + 1;
            pendingHandoff.retryAt = pendingHandoff.attempts < 3
              ? Date.now() + 30000 * pendingHandoff.attempts : null;
          }
          const retryable = ["sendHandoff", "sendContinue", "sendTerminalReview"].includes(message.action);
          if (retryable) {
            state.sendFailures = (state.sendFailures || 0) + 1;
            state.retryAt = state.sendFailures < 3 ? Date.now() + 30000 * state.sendFailures : null;
          } else if (message.action === "rotateWithHandoff" && !state.handoffShortRetryUsed) {
            state.handoffShortRetryUsed = true;
            state.retryAt = Date.now() + 30000;
            state.phase = "waiting-for-handoff";
            state.actionPrompt = "";
          } else {
            state.actionStartedAt = null;
            state.actionPrompt = "";
            state.phase = message.action === "rotateWithHandoff" ? "waiting-for-handoff" : "opening-new-chat";
          }
          const issueByAction = {
            rotateWithHandoff: "Could not capture the handoff.",
            deliverHandoff: "Could not submit the handoff in the fresh chat.",
          };
          state.issue = (message.action === "deliverHandoff" && handoffFailureMessages[message.reason])
            || promptFailureMessages[message.reason]
            || issueByAction[message.action] || "Could not submit the prompt.";
          if (isGeminiUrl(state.url)) state.issue = state.issue.replaceAll("ChatGPT", "Gemini").replaceAll("plugin", "connector");
          if (state.retryAt || pendingHandoff?.retryAt) state.issue += " Retrying shortly.";
          if (state.paused) {
            state.resumePhase = state.phase;
            state.phase = "paused";
          }
          await persistRuntime();
        } else {
          state.sendFailures = 0;
          state.retryAt = null;
          markTransientActionAccepted(state);
          if (state.paused) {
            state.resumePhase = state.phase;
            state.phase = "paused";
          }
          state.issue = "";
          await persistRuntime();
        }
      }
      sendResponse({ ok: true });
      return;
    }

    if (message.type !== "status" || !targetMatches(tabId) || cyclePromptsInFlight.has(tabId)) {
      sendResponse({});
      return;
    }

    noteTabAlive(tabId, Date.now());

    const url = message.url || sender.tab?.url || "";
    if (!isConversationUrl(url)) {
      sendResponse({});
      return;
    }

    const state = getState(tabId, url);
    if (isGeminiUrl(url)) {
      updateGeminiThreadTime(state, state.paused ? null : message.isGenerating ? "worked"
        : state.wakeAt > Date.now() ? "sleep" : "idle");
      await persistRuntime();
    }
    if (state.paused) {
      if (state.activeStartedAt) {
        state.trackedSeconds = (Number(state.trackedSeconds) || 0)
          + Math.max(0, (Date.now() - state.activeStartedAt) / 1000);
        state.activeStartedAt = null;
      }
      if (state.phase !== "paused") state.phase = "paused";
      await persistRuntime();
      sendResponse({});
      return;
    }
    const refreshAction = await geminiRefreshAction(state, message);
    if (refreshAction) {
      sendResponse(refreshAction);
      return;
    }
    {
      state.maxWorkedSeconds = Math.max(
        Number(state.maxWorkedSeconds) || 0,
        Number(message.workedSeconds) || 0,
      );
    }

    if (message.isGenerating) {
      // This reply is still running when Start is pressed, so its wait is new.
      state.ignoreInitialSleep = false;
      // A user-started turn supersedes an outstanding wait.
      if (state.wakeAt) {
        state.wakeAt = null;
        state.phase = state.sleepResumePhase || "watching";
        state.sleepResumePhase = null;
      }
      let changed = false;
      if (state.terminalReviewIdleSince) {
        state.terminalReviewIdleSince = null;
        changed = true;
      }
      if (!state.activeStartedAt) {
        state.activeStartedAt = Date.now();
        changed = true;
      }
      if (state.taskStatus !== "ongoing") {
        state.taskStatus = "ongoing";
        state.phase = "watching";
        state.actionStartedAt = null;
        state.actionPrompt = "";
        state.recoveryCheckPrompt = "";
        state.issue = "";
        changed = true;
      } else if (["sending-handoff", "sending-continue", "sending-terminal-review"].includes(state.phase)) {
        // Generation may belong to the previous user message (manual handoff
        // can stop it). It is not proof that our prompt was submitted.
      } else if (state.phase === "waiting-for-terminal-review") {
        // A review response is being generated. It does not turn the review
        // into a normal working phase or trigger an early handoff.
      } else if (
        thresholdReached(state)
        && state.phase !== "waiting-for-handoff"
        && state.phase !== "threshold-waiting"
      ) {
        state.phase = "threshold-waiting";
        changed = true;
      } else if (state.phase === "watching") {
        state.phase = "working";
        changed = true;
      }
      if (changed) await persistRuntime();
      sendResponse({});
      return;
    }

    if (state.activeStartedAt) {
      state.trackedSeconds = (Number(state.trackedSeconds) || 0)
        + Math.max(0, (Date.now() - state.activeStartedAt) / 1000);
      state.activeStartedAt = null;
      await persistRuntime();
    }

    if (state.wakeAt) {
      const newReply = message.responseKey && message.responseKey !== state.sleepResponseKey;
      if (!newReply && Date.now() < state.wakeAt) { sendResponse({}); return; }
      if (message.composerEmpty === false) { sendResponse({}); return; }
      state.wakeAt = null;
      state.phase = state.sleepResumePhase || "watching";
      state.sleepResumePhase = null;
      await persistRuntime();
    }
    if (state.ignoreInitialSleep && message.responseKey) {
      // A fresh run must not adopt a wait from the reply already on screen.
      state.sleepResponseKey = message.responseKey;
      state.ignoreInitialSleep = false;
    }
    const sleepMinutes = isGeminiUrl(url) && message.latestResponseIsSubstantive !== false
      ? requestedSleepMinutes(message.latestResponseText) : null;
    if (sleepMinutes && message.responseKey && message.responseKey !== state.lastResponseKey
        && message.responseKey !== state.sleepResponseKey && message.composerEmpty !== false
        && !SENDING_PHASES.has(state.phase)
        && (state.phase !== "waiting-for-terminal-review"
          || sameSubmittedPrompt(message.latestUserText, state.terminalReviewPrompt))) {
      state.sleepResumePhase = state.phase;
      state.sleepResponseKey = message.responseKey;
      state.wakeAt = Date.now() + sleepMinutes * 60000;
      state.phase = "sleeping";
      updateGeminiThreadTime(state, "sleep");
      state.issue = "";
      await persistRuntime();
      sendResponse({});
      return;
    }

    const deliveryTimedOut = message.recoveryReason === "message-delivery-timeout";
    if (deliveryTimedOut && message.recoveryKey && message.recoveryKey !== state.lastRecoveryKey
        && SENDING_PHASES.has(state.phase) && sameSubmittedPrompt(message.latestUserText, state.actionPrompt)) {
      markTransientActionAccepted(state);
      await persistRuntime();
    }

    if (state.resumeContinuePending) {
      // Resume explicitly requests a continuation, even if the last visible
      // response is an old terminal marker. Wait for an idle, empty composer.
      if (message.composerEmpty === false) { sendResponse({}); return; }
      state.resumeContinuePending = false;
      state.lastResponseKey = message.responseKey || state.lastResponseKey;
      const result = state.terminalReviewPrompt
        ? requestTerminalReview(state, state.terminalReviewKind, state.terminalReviewPrompt, "manual-continue")
        : requestContinue(state, undefined, "manual-continue");
      await persistRuntime();
      sendResponse(result);
      return;
    }

    if (SENDING_PHASES.has(state.phase) && !state.retryAt) {
      // An old response may remain visible until the submitted prompt starts
      // its own turn. Do not act on it before a real send acknowledgement.
      if (transientActionTimedOut(state)) {
        if (sameSubmittedPrompt(message.latestUserText, state.actionPrompt)
            && message.composerEmpty !== false) {
          markTransientActionAccepted(state);
          await persistRuntime();
          sendResponse({});
          return;
        }
        if (!state.issue) {
          const retry = retryTransientAction(state);
          await persistRuntime();
          sendResponse(retry);
          return;
        }
      }
      sendResponse({});
      return;
    }

    const sideTask = CYCLE_GUIDANCE.has(state.cycleTask);
    if (state.retryAt && (state.phase === "sending-terminal-review"
        || sideTask || !terminalStatus(message.latestResponseText))) {
      // A missing acknowledgement is reconciled before another click.
      if (sameSubmittedPrompt(message.latestUserText, state.actionPrompt) && message.composerEmpty) {
        markTransientActionAccepted(state);
        state.retryAt = null;
        state.issue = "";
        await persistRuntime();
      } else if (Date.now() >= state.retryAt) {
        state.retryAt = null;
        const result = retryTransientAction(state);
        await persistRuntime();
        sendResponse(result);
        return;
      } else {
        sendResponse({});
        return;
      }
    }

    // ChatGPT can stop generating without rendering a final answer. The
    // composer is idle, so recover once for this turn even without an error card.
    if (message.recoveryKey && message.recoveryKey !== state.lastRecoveryKey
        && state.taskStatus === "ongoing" && !message.latestResponseText) {
      if (message.composerEmpty === false) { sendResponse({}); return; }
      if (state.recoveryCheckPrompt && !deliveryTimedOut) {
        state.paused = true;
        updateGeminiThreadTime(state);
        state.phase = "paused";
        state.issue = "Could not read the check-in reply. Check ChatGPT, then Resume.";
        state.recoveryCheckPrompt = "";
        state.resumeContinuePending = true;
        state.actionPrompt = "";
        state.actionStartedAt = null;
        state.retryAt = null;
        void recordDiagnostic("response-recovery", { tabId, phase: state.phase, reason: message.recoveryReason });
        void recordDiagnostic("pause-changed", { tabId, reason: "unreadable-check-in", phase: "paused" });
        await persistRuntime();
        sendResponse({});
        return;
      }
      const cooldown = Math.min(300000, 30000 * 2 ** Math.max(0, (state.recoveryStreak || 1) - 1));
      if (state.lastRecoveryAt && Date.now() - state.lastRecoveryAt < cooldown) {
        const issue = "ChatGPT interrupted again. Waiting briefly before continuing.";
        if (state.issue !== issue) {
          state.issue = issue;
          await persistRuntime();
        }
        sendResponse({});
        return;
      }
      state.recoveryStreak = state.lastRecoveryAt && Date.now() - state.lastRecoveryAt < 600000
        ? (state.recoveryStreak || 0) + 1 : 1;
      state.lastRecoveryAt = Date.now();
      state.lastRecoveryKey = message.recoveryKey;
      void recordDiagnostic("response-recovery", { tabId, phase: state.phase, reason: message.recoveryReason });
      if (deliveryTimedOut) {
        state.recoveryCheckPrompt = "";
        state.goalTurnPending = false;
      } else {
        finishGoalTurn(state);
      }
      const result = state.phase === "waiting-for-terminal-review"
        ? requestTerminalReview(state, state.terminalReviewKind, state.terminalReviewPrompt, "stream-recovery")
        : deliveryTimedOut ? requestContinue(state, undefined, "stream-recovery")
        : handoffInProgress(state) ? requestHandoff(state, handoffPrompt(), "stream-recovery")
        : message.recoveryReason === "connection-interrupted" && !thresholdReached(state)
          ? requestRecoveryCheck(state, "stream-recovery")
          : requestAutomaticFollowUp(state, "stream-recovery");
      await persistRuntime();
      sendResponse(result);
      return;
    }

    // A generation-ended edge can arrive before ChatGPT has mounted its final
    // response. Treat only a new rendered assistant response as actionable.
    const isNewResponse = Boolean(
      message.responseKey && message.responseKey !== state.lastResponseKey,
    );
    // Only the reply to our reconsideration can resolve the terminal review.
    // A stale assistant turn must not be accepted as the review's answer.
    let reviewCheck;
    const reconsidering = state.phase === "waiting-for-terminal-review";
    if (reconsidering) {
      if (!isNewResponse) reviewCheck = "no-new-response";
      else if (!message.latestUserText) reviewCheck = "user-message-missing";
      else if (!sameSubmittedPrompt(message.latestUserText,
        state.terminalReviewPrompt || terminalReviewPromptFor(state.terminalReviewKind))) reviewCheck = "prompt-mismatch";
      else if (!message.latestResponseText || message.latestResponseIsSubstantive === false) reviewCheck = "reply-empty";
    }
    if (reviewCheck) {
      if (!state.terminalReviewIdleSince) {
        state.terminalReviewIdleSince = Date.now();
        await persistRuntime();
      } else if (Date.now() - state.terminalReviewIdleSince >= 30000) {
        state.paused = true;
        updateGeminiThreadTime(state);
        state.phase = "paused";
        state.resumeContinuePending = true;
        state.issue = "Could not verify the final review reply. Resume to retry Reconsider.";
        void recordDiagnostic("pause-changed", {
          tabId, phase: state.phase, reason: "review-reply-unconfirmed", reviewCheck,
          observedTerminal: terminalStatus(message.latestResponseText),
          elapsedMs: Date.now() - state.terminalReviewIdleSince,
        });
        await persistRuntime();
      }
      sendResponse({});
      return;
    }
    const reviewOutcome = reconsidering ? terminalStatus(message.latestResponseText, "reconsider") : null;
    if (reconsidering) {
      if (message.composerEmpty === false) { sendResponse({}); return; }
      if (!reviewOutcome) {
        state.lastResponseKey = message.responseKey;
        const action = requestTerminalReview(state, state.terminalReviewKind);
        await persistRuntime();
        sendResponse(action);
        return;
      }
      void recordDiagnostic("cycle-step-ended", { tabId, contract: "reconsider", observedTerminal: reviewOutcome });
    }
    const terminal = reconsidering ? (reviewOutcome === "continue" ? null : reviewOutcome)
      : isNewResponse && message.latestResponseIsSubstantive !== false && !sideTask && !handoffInProgress(state)
        ? terminalStatus(message.latestResponseText) : null;
    if (state.recoveryCheckPrompt && isNewResponse
        && !sameSubmittedPrompt(message.latestUserText, state.recoveryCheckPrompt)) {
      // Older runs can retain the check-in after a Goal continuation replaced it.
      if (!terminal || !isGoalPrompt(message.latestUserText)) {
        sendResponse({});
        return;
      }
    }
    if (terminal) {
      if (!reconsidering) {
        // An unsubmitted user draft must never be overwritten by automation.
        if (message.composerEmpty === false) { sendResponse({}); return; }
        state.lastResponseKey = message.responseKey;
        const review = requestTerminalReview(state, terminal);
        await persistRuntime();
        sendResponse(review);
        return;
      }
      if (state.recoveryCheckPrompt) void recordDiagnostic("recovery-check-completed", { tabId });
      state.recoveryCheckPrompt = "";
      state.lastResponseKey = message.responseKey || state.lastResponseKey;
      state.taskStatus = terminal;
      state.paused = true;
      updateGeminiThreadTime(state);
      state.resumeContinuePending = false;
      state.resumePhase = null;
      state.retryAt = null;
      state.phase = "paused";
      state.actionStartedAt = null;
      state.actionPrompt = "";
      state.terminalReviewKind = "";
      state.terminalReviewPrompt = "";
      state.issue = "";
      void recordDiagnostic("pause-changed", { tabId, reason: terminal, phase: "paused" });
      await persistRuntime();
      sendResponse({});
      return;
    }

    if (!isNewResponse) {
      if (!state.issue && transientActionTimedOut(state)) {
        if (sameSubmittedPrompt(message.latestUserText, state.actionPrompt)) {
          markTransientActionAccepted(state);
          await persistRuntime();
          sendResponse({});
          return;
        }
        const result = retryTransientAction(state);
        await persistRuntime();
        sendResponse(result);
        return;
      }
      if (
        !state.issue
        && !state.recoveryCheckPrompt
        && thresholdReached(state)
        && ["watching", "working", "threshold-waiting"].includes(state.phase)
      ) {
        const result = requestHandoff(state);
        await persistRuntime();
        sendResponse(result);
        return;
      }
      if (!state.recoveryCheckPrompt && (state.phase === "working" || state.phase === "threshold-waiting")) {
        state.phase = "watching";
        await persistRuntime();
      }
      sendResponse({});
      return;
    }

    if (message.responseKey) state.lastResponseKey = message.responseKey;
    state.recoveryStreak = 0;
    state.lastRecoveryAt = null;
    state.issue = "";

    // Never send another prompt when ChatGPT has not exposed readable final
    // text yet. A later DOM mutation/resume scan will retry the same turn.
    if (!message.latestResponseText) {
      state.phase = "watching";
      state.issue = "Waiting for ChatGPT to expose the completed response.";
      await persistRuntime();
      sendResponse({});
      return;
    }
    const wasRecoveryCheck = Boolean(state.recoveryCheckPrompt);
    if (wasRecoveryCheck) {
      void recordDiagnostic("recovery-check-completed", { tabId });
      state.recoveryCheckPrompt = "";
    }
    if (reconsidering) {
      // This reconsideration found a path forward. A later, genuinely new
      // terminal result is a new stop attempt and gets one fresh review.
      state.phase = "watching";
      state.terminalReviewKind = "";
      state.terminalReviewPrompt = "";
    }
    if (handoffInProgress(state)) {
      const result = completedHandoffAction(state, message.latestResponseText, message.latestResponseIsSubstantive);
      await persistRuntime();
      sendResponse(result);
      return;
    }

    if (state.cycleTask && !reconsidering && message.latestResponseIsSubstantive !== false) {
      const marker = state.cycleTask.toUpperCase();
      const matchingPrompt = !message.latestUserText
        || (isGeminiUrl(state.url) && sideTask && sameSubmittedPrompt(message.latestUserText,
          `Continue the ${state.cycleTask === "housekeeping" ? "Housekeeping" : "Improve"} contract.`)) || (
        message.latestUserText.includes(`${marker}_FINISHED`)
        && message.latestUserText.includes(`${marker}_BLOCKED`)
      );
      const outcome = sideTask && !wasRecoveryCheck && matchingPrompt
        ? terminalStatus(message.latestResponseText, state.cycleTask) : null;
      if (outcome) {
        void recordDiagnostic("cycle-step-ended", {
          tabId, contract: state.cycleTask, observedTerminal: outcome,
        });
        if (state.manualContractOnly) {
          await stopMonitoringTab(tabId);
          sendResponse({});
          return;
        }
        state.goalTurns = 0;
        const tasks = cycleTasks(tabId, state.cycleTask);
        state.cycleTask = tasks[tasks.indexOf(state.cycleTask) + 1] || "goal";
      } else if (!sideTask && !wasRecoveryCheck
          && (!message.latestUserText || isGoalPrompt(message.latestUserText))) {
        finishGoalTurn(state);
      }
    }
    const result = requestAutomaticFollowUp(state);
    await persistRuntime();
    sendResponse(result);
    return;
  })().catch((error) => {
    console.error("ChatGPT Agent Monitor", error);
    sendResponse({});
  });

  return true;
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await ready;
  removeMonitoringTab(tabId);
  stopGeminiThreadTimeForTab(tabId);
  delete settings.tabContinuePresets?.[tabId];
  delete settings.tabControls?.[tabId];
  if (Object.hasOwn(tabTimers, tabId)) {
    delete tabTimers[tabId];
    await persistTimers();
  }
  await persistSettings();
  await persistRuntime();
  syncKeepAwake();
});

chrome.tabs.onUpdated?.addListener(async (tabId, changeInfo) => {
  if (!changeInfo?.url) return;
  await ready;
  if (targetMatches(tabId)) return;
  const keepKey = isGeminiUrl(changeInfo.url) && isConversationUrl(changeInfo.url)
    ? geminiThreadKey(changeInfo.url) : null;
  if (stopGeminiThreadTimeForTab(tabId, keepKey)) await persistRuntime();
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== "monitor-recovery") return;
  await ready;
  if (!settings.targetTabIds.length) return;

  syncKeepAwake();

  await validateTargetTabs();
  for (const tabId of settings.targetTabIds) {
    const sleeping = states.get(tabId);
    if (sleeping?.wakeAt && !sleeping.paused && Date.now() >= sleeping.wakeAt) {
      try { await chrome.tabs.sendMessage(tabId, { type: "wakeMonitor" }, { frameId: 0 }); }
      catch { await recoverUnresponsiveTab(tabId); }
      continue;
    }
    const lastSeen = lastSeenAt.get(tabId) || 0;
    if (Date.now() - lastSeen < 30000) continue;
    const state = states.get(tabId);
    if (SENDING_PHASES.has(state?.phase) && !transientActionTimedOut(state)) continue;
    await recoverUnresponsiveTab(tabId);
  }
});

ensureRecoveryAlarm();
