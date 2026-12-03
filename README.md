# Agent Monitor for ChatGPT and Gemini

Chrome extension that continues ChatGPT and Gemini tasks. It detects the provider from the tab URL and shares the four Goal prompt presets between them.

1. Open `chrome://extensions`, turn on **Developer mode**, and use **Load unpacked** to select this directory.
2. Send your initial work in a ChatGPT conversation or a Gemini **Task**, then select **Monitor this tab**. Set the Goal prompt and model in the popup.
3. Reload the extension and refresh monitored tabs after an update. Version 1.6 adds access to `gemini.google.com`.

The default is GPT-6.2 with High reasoning. The model checkbox applies the configured model and reasoning after the draft is ready, immediately before each automated send. **Keep current** leaves that field to ChatGPT. Model, reasoning, and review checkboxes are per tab. The four prompt texts and plugin are shared. Each tab remembers its selected preset.

Gemini defaults to **Neon**, with **Hydrogen** and **Keep current** also available. It uses the same Goal, Improve, Housekeeping, and Reconsider contracts. Before every automated message, it types `@` and selects the DevSpace Laptop connector. A visible Task control is selected automatically. Existing Tasks are also recognized by their response status footer. If Task mode cannot be confirmed after loading, monitoring pauses for review. Gemini handles compaction, so its popup has no reasoning, thinking watchdog, or fresh-chat handoff controls. Active replies are left running. Work time counts while **Stop response** is visible, starting when monitoring begins; it does not estimate earlier work from response text.

If a running Gemini turn shows no changes to its tool summaries or answer for 15 minutes, the monitor refreshes the page once for that turn. It never presses Stop. After the page settles, it leaves a running task alone or resumes the normal continuation flow for a completed task. Drafts, attachments, quota notices, Pause, and image delivery prevent refreshes. This is a recovery check, not proof that the backend stopped; long waits do not cause repeated reloads.

Gemini time totals belong to the thread and survive refreshes, extension restarts, Stop/Start, and reopening in another tab. **Worked** counts active replies, including VM waits. **Sleep** counts requested extension waits until their deadline. **Tracked** includes work, sleep, and idle gaps while monitoring; Pause, Stop, closed tabs, and browser downtime do not count. Older versions' recorded work is retained, but earlier sleep and idle durations cannot be reconstructed.

DevSpace supplies Gemini turn-budget and waiting guidance when a workspace opens or the agent calls `get_instructions`. The extension does not repeat that guidance. The monitor normally continues when the reply ends. For a long wait with no useful work left, Gemini can end its reply with `MONITOR_SLEEP_MINUTES=N` on its own final line (whole minutes, 30–1440). The monitor shows a countdown and continues after that wait. Waits survive extension restarts and respect Pause, quota guards, and drafts. Stop then Start ignores old sleep requests. Work time counts active responses, including VM waits, but excludes monitor sleep.

Gemini native images work even when monitoring is off. Keep the extension enabled and local DevSpace running on port 7676. The extension adds a small `DEVSPACE_IMAGE_CHANNEL` routing tag to Task messages that select DevSpace Laptop. Gemini passes that tag to `view_image` or an image snapshot; the local bridge attaches the requested file to that same Task and sends it through the normal composer. It does not host the file, use the VM, or copy base64 through model context. Drafts, existing attachments, quota blocks, navigation, and a manual Stop prevent automatic sending. If the extension is unavailable, DevSpace explains the vision-helper fallback. Reload the extension, refresh Gemini, and refresh DevSpace's tool metadata after this update.

Each Gemini thread keeps one image channel in extension storage, shared across tabs and browser restarts. Switching away and back restores that channel. Existing session or conversation tags are retained when a thread is first registered, unless another thread already owns that channel. A new Task keeps its first tag when Gemini assigns the thread ID. The first send waits briefly for the saved channel before tagging, so simultaneous tabs cannot send competing channel values.

**Improve** defaults to off for each tab. Its saved per-tab choice is retained across popup reopenings and extension restarts; an old global value cannot turn it on in new tabs.

The Gemini quota guard pauses until you Resume. It recognizes the observed full quota banner and compact “Limit reached · Resets …” notice, with a text-based fallback near the composer. The last ten distinct observations are kept locally and included in **Logs** downloads, retaining the reset text and basic element structure while excluding chat text, page URLs, and email addresses.

ChatGPT rounds start with your custom **Goal** prompt, followed by two **Continue** prompts under the Goal contract. Gemini sends a full prompt, then four short continuations before refreshing the full prompt. A changed Goal or imported instructions, or a new stage, refreshes it immediately. Imported instructions appear only in full prompts. Only accepted sends advance this count, which survives monitor restarts. A Goal turn counts once it receives a reply or the watchdog confirms it stopped. **Improve** and **Housekeeping** run in that order when enabled, after each three Goal turns, and repeat until they report finished or blocked. A Goal finish or block starts **Reconsider**, which keeps its full verification prompt.
Hover over the cycle number for the current stage. Either arrow stops the current reply and starts its review. On an off tab, monitoring lasts only for that review.

**Pause** keeps elapsed time. **Handoff** starts a fresh chat with a checkpoint. Handoff defaults to 150 minutes. Changes to **Thinking** and **Handoff** apply to the current tab until it closes or the browser session ends. Drag the top slider to adjust elapsed time toward the next handoff, even before monitoring starts.

The monitor pauses when ChatGPT shows the conversation length limit. Start a new chat to continue.

Open **Logs** to choose a folder for JSONL diagnostics or download a copy. New files are split by day and tab ID. The logs exclude chat text and page URLs.

Import your global `AGENTS.md` from **Logs** to include its Git section in Housekeeping. The bundled example is used when there is no imported Git section. ChatGPT fresh handoffs include the global instructions, and the next automated prompt refreshes them after about 28 minutes of tracked work. Gemini includes them in its full prompts.

Run the tests with `node --test tests/*.test.cjs`.
