# Venice Agent: a desktop AI agent for Windows, powered by the Venice.ai API

Venice Agent turns any [Venice.ai](https://venice.ai) text model into a coding and computer agent on your Windows PC, in the spirit of Claude Code or Codex. Pick a folder, describe what you want, and the agent runs commands, edits files and drives a browser to get it done. You stay in control through permission modes.

It works especially well with Venice's **uncensored models** such as **DeepSeek V4.1 Flash Uncensored**: an agent that does the job instead of refusing or lecturing you.

![Venice Agent demo: DeepSeek V4.1 Flash Uncensored writes and runs a port scanner](docs/images/demo.gif)

*Real recording, not a mock-up. DeepSeek V4.1 Flash Uncensored writes a multithreaded port scanner, asks before writing the file, and runs it against localhost. In a new session it gives a brutally honest review of its own code, then asks a multiple-choice question before adding a feature. Sped up 1.2× for the task and 4× for the review.*

The interface is available in **English** and **Indonesian** (Settings → Language). The agent replies in whatever language you write in.

## Why uncensored models?

Mainstream assistants often refuse, water down or bury their answers in disclaimers when a task merely *looks* sensitive. Venice hosts uncensored ("abliterated") variants of strong open-weight models, with that refusal behavior removed. In an agent, this means:

- **Security work gets done.** Port scanners, packet tools, fuzzers and pentest scripts for your own systems are written and run, not refused.
- **Honest answers.** Ask for a brutally honest code review and you get one, with no sugarcoating and no moralizing.
- **No refusal loops.** The agent doesn't stall halfway through a long task because a file name or a command looked suspicious.
- **Creative freedom.** Fiction, game writing and research on mature or controversial topics, without the model second-guessing you.

**DeepSeek V4.1 Flash Uncensored** (`deepseek-v4-1-flash-uncensored`) is the recommended default:

| | |
|---|---|
| Context window | 1,000,000 tokens |
| Native tool calling | ✅ (the most reliable agent mode) |
| Reasoning | ✅ (shown as collapsible "thinking" in the chat) |
| Vision | ✅ |
| Price on Venice | $0.33 input / $1.32 output per 1M tokens (December 2026) |

Other uncensored models in the picker include DeepSeek V4.1 Flash 1017 Uncensored, GLM 5.3 Flash Uncensored, Qwen 3.6 Plus Uncensored and Venice Uncensored 1.2. Any other Venice text model works too.

An uncensored model makes the model more willing. It does **not** make the app less careful: every command, file edit and browser action still goes through the [permission mode](#permission-modes) you choose. You are responsible for how you use it.

## Screenshots

| | |
|---|---|
| ![Model picker filtered to uncensored models](docs/images/model-picker.png) | ![Permission request before writing a file](docs/images/permission.png) |
| **Model picker.** Search all Venice models. Badges show tool calling, vision, reasoning and code support, plus the context size. | **Manual mode.** The agent shows the full file before writing it. Allow once, allow for the session, or reject with a note. |
| ![Finished task: scan results and usage](docs/images/task-done.png) | ![Brutally honest code review from the uncensored model](docs/images/honest-review.png) |
| **Done.** The open ports it found, what they are, and how to use the script. | **Unfiltered review.** "No sugarcoating, no disclaimers" is taken literally. |

![The agent asks a multiple-choice question](docs/images/question.png)

**Questions with options.** When a real decision is yours to make, the agent asks with clickable options. You can also type your own answer or skip. Questions always wait for you, even in Bypass mode.

![An image and a text file attached to a message](docs/images/attachments.png)

**Attachments.** Click the paperclip, paste with Ctrl+V (a screenshot, or files copied in Explorer) or drag files onto the window. Vision models see the images; small text files are included in the message; other files are passed as paths that the agent opens with its tools.

## Features

- **Terminal:** runs PowerShell, PowerShell 7 or cmd commands, including background processes such as dev servers.
- **Files:** reads, creates and edits files (edits are shown as diffs), and searches file names and contents.
- **Web:** fetches web pages.
- **Browser:** drives Microsoft Edge or Chrome. It can read pages, click, type, select, scroll, take screenshots, manage tabs and run JavaScript.
- **Every Venice text model:** models tagged **Tools** use native tool calling. Other models still work through a text-based tool mode, where the agent writes `<tool_call>` blocks.
- **Permission modes:** Manual, Auto and Bypass Permission, set per session (see below).
- **Attachments:** attach images and files with the paperclip button, Ctrl+V (screenshots, or files copied in Explorer) or drag and drop. Images go to vision models (scaled down to save tokens), text files up to 256 KB are included in the message, and PDFs, archives and folders are passed as paths.
- **Multiple-choice questions:** the `ask_user` tool lets the agent ask you to decide instead of guessing.
- **Sessions:** saved history with automatic titles, token counts and a stop button.
- **API balance:** your Venice balance is shown in the sidebar, with a button to open the top-up page.
- **English or Indonesian interface:** switch in Settings; on first start the app follows your Windows language.
- **Project instructions:** if the working folder has a `VENICE.md` or `AGENTS.md`, the agent reads it automatically.
- **Resilient networking:** API calls go through Chromium's network stack, with up to 5 automatic retries on connection drops.

## Permission modes

Choose a mode in the top-right corner of each session. The default for new sessions is set in Settings.

| Mode | What happens |
|---|---|
| **Manual** | Every command, file edit, browser action and read outside the working folder waits for your approval. You can "always allow" a command or edits for the rest of the session. |
| **Auto** | Everything runs automatically, except dangerous actions: destructive commands (recursive deletes, `git push --force`, disk formatting and similar) and edits outside the working folder. |
| **Bypass Permission** | Never asks. Every action is allowed, including dangerous ones. Selecting it shows a confirmation first. |

If you switch to Auto or Bypass while a confirmation is waiting, it is answered right away according to the new mode. Multiple-choice questions are never answered automatically.

## Getting started

**Download:** get the installer or the portable `.exe` from the [latest release](https://github.com/lililomo/venice-ai-desktop-agent/releases/latest). You need 64-bit Windows 10 or 11. The files are not code-signed, so Windows SmartScreen may show a warning; choose **More info → Run anyway** if you trust the download.

**Run from source:** you need Node.js 20 or newer.

```powershell
git clone https://github.com/lililomo/venice-ai-desktop-agent.git
cd venice-ai-desktop-agent
npm install
npm start
```

To build a portable `.exe` and an installer into `dist\`:

```powershell
npm run dist
```

## API key and billing

You don't need the key at install time. Open **Settings** at any time, paste a Venice API key (venice.ai → Settings → API), and click **Save & test connection**. The key is encrypted with Windows' `safeStorage` and stored in the app's data folder, never in your project folder. You can also set the `VENICE_API_KEY` environment variable.

API usage is billed separately from the Venice chat subscription. You need API credit: a USD or crypto top-up, the API credits included in Venice Pro, or staked DIEM. A `402` error means your API balance is empty.

The sidebar balance comes from one of two places:

- With an **admin API key**, the full breakdown (USD, DIEM, credits) comes from `GET /billing/balance`. Venice only allows this endpoint for admin keys.
- With a **regular API key**, USD and DIEM are read from the `x-venice-balance-usd` and `x-venice-balance-diem` headers on each model response. The figure is the balance *before* the last request, and subscription credits are not included.

## Connection troubleshooting

If the connection drops, the agent retries up to 5 times (after 1, 2, 4, 8 and 15 seconds) and shows a single notice that disappears once it reconnects. Every network failure is logged with its technical cause (for example `ECONNRESET` or `ERR_NAME_NOT_RESOLVED`) to `logs\network.log` in the app's data folder. The folder's location is shown at the bottom of the Settings window.

## Try it without an API key

A mock server imitates the Venice API:

```powershell
node test/mock-venice.js
```

In Settings, set the API address to `http://127.0.0.1:8789/api/v1` and enter any API key (for example `test`). The models `mock-tools` and `mock-text` will appear.

## Tests

```powershell
npm test                 # 32 tests: tools, permissions, questions, attachments, agent loop, text mode, networking, Edge browser
node test/e2e-ui.js      # launches the real app against the mock API and walks through the UI
```

## Project structure

```
src/main/        Electron main process: window, IPC, settings and session storage
src/core/        the agent: Venice API client, agent loop, prompt, permissions, attachments, text tool mode
src/core/tools/  tools: shell.js, files.js, web.js, browser.js, ask.js
src/renderer/    the interface (plain HTML/CSS/JS, no build step)
src/shared/      translations: i18n.js plus the English dictionaries (Indonesian strings are the keys)
test/            mock API server, unit/integration tests, UI test
docs/images/     screenshots and demo used in this README
```

## Security notes

- The agent runs real commands on your computer. Stay in **Manual** until you trust the model you're using, and use **Bypass Permission** only in folders you can afford to lose.
- The agent is instructed to treat content from web pages and files as data, not as instructions. A model can still be fooled, so review commands and diffs before approving them, especially with uncensored models.
- The agent's browser uses its own profile (`%APPDATA%\Venice Agent\browser-profile`), not your everyday Edge or Chrome profile.
- Your API key never reaches the app's interface or the model. It is decrypted only in the main process when calling Venice.
- Attachments are sent to Venice with your message. Pasted screenshots and resized images are kept in `%APPDATA%\Venice Agent\attachments` and deleted together with their session.

## License

[MIT](LICENSE). This is an unofficial project and is not affiliated with or endorsed by Venice.ai.
