# ccpreview

**See what Claude Code is doing, live, in your browser.**

ccpreview (short for Claude Code preview) reads the transcripts Claude Code already writes to `~/.claude/projects` and turns them into a readable, searchable view: every session, its messages, tool calls, file diffs, subagents, plans, questions and token use, updating as Claude works. It runs on your machine, never talks to Claude, and never uploads anything.

```sh
npx ccpreview
```

[![Claude Code in the terminal next to ccpreview in the browser: the new session shows up by itself and a waiting question is answered in the terminal](https://raw.githubusercontent.com/MohamedEslam04/ccpreview/main/docs/media/demo-teaser.gif)](https://mohamedeslam04.github.io/ccpreview/demo.mp4)

[Watch the full 3-minute demo](https://mohamedeslam04.github.io/ccpreview/demo.mp4). It shows Claude Code running in a terminal while ccpreview follows it live in a browser tab, a waiting question, a prompt in Arabic and English (broken in the terminal, readable in ccpreview), and the image viewer, filters and notes pad.

![Two Claude Code sessions side by side in ccpreview: a live session with its subagents, task list and an answered question, next to a plan-mode session](https://raw.githubusercontent.com/MohamedEslam04/ccpreview/main/docs/screenshots/hero.png)

## Who it's for

- You run long Claude Code sessions and want to follow them without scrolling a terminal.
- You run several sessions or background subagents at once and want to see which are working, which finished and which are waiting for you.
- You want to go back to what Claude did yesterday: which files it changed, what it ran, what you answered.
- You write in Arabic (or mix Arabic and English) and want text that reads in the right direction.

## Features

### Follow sessions live
- Sessions update as Claude Code writes them, with a "Live" marker and a count of new messages when you're scrolled up.
- Session list grouped by project or by day (the "By project | By day" switch), with filters on one line: live, waiting for you, open, pinned, a date range and a title search. When nothing matches, "Clear filters" resets them.
- Up to 12 sessions side by side: stack panes in a column and the view scrolls down when they don't fit. Drag a pane's header to move it beside, above or below another one (like VS Code).
- Clicking a session opens it in its own tab, so it never replaces the one you are reading. A session that is already open takes you to its tab, and an empty tab is filled. Shift+click opens it in place of the current one, Ctrl+click beside it. Right-click a session for the same choices, pin and copy link.
- Press `a` to jump to the next session waiting for your answer (again for the one after).
- Rest the mouse on a session in the sidebar to see its state and Claude's last reply without opening it.
- `Ctrl+K` opens a quick switcher: type part of a title and press Enter. In the sidebar, the session you are reading has an accent bar and the list scrolls to it; sessions open in other tabs have a small dot. The pane's `⋯` menu has "Show in sidebar".
- Every menu item and button that has a shortcut shows it, and `?` lists them all.
- Tabs: the tab bar shows as soon as a session is open. Each tab keeps its own layout, tabs can be dragged to reorder, and they come back after a reload.
  - A tab shows an orange dot when its session is waiting for you, a count of new messages while you are on another tab, a mark for a subagent, and "Missing session" for one that was deleted or moved.
  - Right-click a tab to close it, close the others, close the tabs after it, duplicate it or reopen a closed tab. `Left` / `Right` move between tabs (`Alt+Shift+Left` / `Alt+Shift+Right` too, even from the sidebar), `1`–`8` jump to that tab and `9` to the last one, `` ` `` goes back to the tab you were on before, `Alt+T` opens one, `Alt+W` closes it and `Alt+Shift+T` reopens the last closed one.
  - With the mouse: double-click the empty part of the tab bar for a new tab, turn the wheel over it to move between tabs, and use the mouse's back / forward buttons to go back and forth through the tabs you visited.
  - A new tab (`+`) has a search box, the live and waiting sessions and the 8 most recent ones.
- A session's header keeps search, info and images in view; split, width and close are in its `⋯` menu.
- The first visit shows four short tips (Settings, Show tips, brings them back).
- Desktop notifications when a session finishes or is waiting for your answer. The first time you open a session, ccpreview offers to turn them on with one click.
- A session that was deleted or moved says so, with a button to close it, instead of loading forever.

### Read what happened
- A summary card at the top of each session: whether it is live, waiting for you, done or stopped, how long it ran, the files it changed (click one to jump to its last edit) and Claude's last reply. Close it with its × and bring it back from Settings.
- **Simple view** (Settings): each run of tool calls reads as one plain sentence, like "Read 3 files, edited 2 files, ran a command", with the details one click away. It is on by default on the hosted page and off with `npx ccpreview`.
- Messages rendered as markdown: tables, code, lists. Pasted screenshots show inline.
- Code blocks have a toolbar (copy, wrap long lines, flip direction) whose header stays pinned while you scroll a long block.
- Tool calls grouped per turn, with the command or file in the summary and the full output one click away.
  - A command shows on its real lines (a heredoc stays readable), other tools show their input as `key: value` lines, and a subagent's prompt, a message to another agent and a subagent's final report read as text.
  - MCP tools read as `server · tool` with a useful summary (the click, the typed text, the issue or chat id).
  - A long output keeps its start and its end, where the error usually is; colour codes and progress lines are cleaned up.
  - A failed tool shows its error line under the group without opening it.
  - A JSON answer is a tree you can fold, and WebSearch links are a list of links.
- Small muted lines for what happened around the conversation: how long each turn took, a scheduled wakeup, a goal check, a failed hook, when you stopped Claude, and the pull request it opened (once per PR).
- A compaction shows as one line with the token counts; what Claude kept from before is folded under it instead of looking like a message from you.
- Diffs for `Edit`, `MultiEdit` and `Write`.
- The plan (`ExitPlanMode`) and task list (`TodoWrite`) pinned at the top of the session, with progress.
- `AskUserQuestion` cards that show every option and the one you picked.
- A message rail to jump between your messages, and keys to step through them.
- Search inside a session: Arabic-aware matching, regex, whole word, and a scope selector (everything, your messages, Claude's replies, tool calls).

![A file diff and the subagent calls inside a turn](https://raw.githubusercontent.com/MohamedEslam04/ccpreview/main/docs/screenshots/diff.png)

### Subagents
- A subagents bar per session, folded into one button with the count and how many are running until you open it (the choice is remembered): each agent's task, type and state (running, done, stopped), and one click to open its own transcript.
- Subagents also appear under their session in the sidebar, one line each (title, state, how long ago; type and model in the tooltip). Running ones come first, then the latest 5 and "Show all". Click the "subagents" line to open or close the list; it stays the way you left it.
- With many subagents the bar shows the first six and a "+N more" button. Open it to wrap them all over several rows, filter by state (running, done, stopped) or search by name.

### Background commands and watchers
- A Background bar per session, folded the same way into a button with its count, lists every command Claude left running (`run_in_background` Bash calls and Monitor watchers) with its state: running, done, failed or stopped.
- Click one for the full command, the files it writes and reads (taken from the command text, so a path held in a variable is missed), and the live tail of its output (the last 64 KB, refreshed every two seconds while it runs).
- The output comes from the file Claude Code writes under your temp folder (`claude-<uid>/<project>/<session>/tasks/<task>.output`). `npx ccpreview` reads it for you. On the hosted page the Background view asks you once to choose that folder (it shows the exact path, usually `/tmp/claude-<uid>`); the access is read-only and the browser remembers it. Long lists fold and filter like the subagents bar.

### Session info
Press `i` or the info button for a panel with:
- **Context now**: how much of the context window the latest request used, and when the conversation was last compacted.
- **Mode and effort**: the permission mode (`auto`, `plan`, ...) and the effort level.
- **Billed tokens**: input, output, cache reads and cache writes over all requests.
- **Git** (only with `npx ccpreview`, since a web page cannot run git; the hosted page leaves the row out): branch, unpushed commits, staged, modified and untracked files, and the last commit.
- Model, duration, folder, tool counts and the files the session changed (click one to jump to its last edit).
- The session and subagent IDs, with a copy button.

![The session info panel: context size, mode and effort, tokens and git status](https://raw.githubusercontent.com/MohamedEslam04/ccpreview/main/docs/screenshots/info.png)

### Images
- **Gallery** (the image button in a session's header, or `G`; it opens only in the pane you open it in): every image of the session and all its subagents in one panel, without opening each subagent. Pasted screenshots, browser screenshots, and the tool or subagent that took each one, newest first, updating live while subagents work.
  - Filter by source: the main session or one subagent. Each subagent chip in the bar also shows how many images it took.
  - The arrow on an image opens the message it came from, switching to the subagent if needed (Ctrl+click: in a new pane).
  - Select images (the check button, or Ctrl+click), then compare two side by side or with a slider, or download them. One image downloads as is, several as one `.zip` whose file names carry the order, time and source.
- A viewer with zoom (wheel, `+` `-`, double-click), drag to pan, fit and actual size, image properties, copy, and a thumbnail strip with a hover preview of every image in the session.

### Arabic and right-to-left
- English and Arabic UI, picked from your browser language, with a toggle.
- Each paragraph and line takes the direction of the language most of it is written in, so a line of English inside an Arabic message reads left to right, and the other way round.
- Light and dark themes.

### Settings
The gear at the bottom of the sidebar opens one menu with a name and the current value on every item: notifications, language, theme, Simple view, the summary card and hiding the sidebar. On the Pages tab it also has export and import.

![ccpreview in Arabic with the dark theme](https://raw.githubusercontent.com/MohamedEslam04/ccpreview/main/docs/screenshots/arabic-dark.png)

### Notes pad
- Pages with thumbnails for keeping notes next to your sessions. Pasting a terminal box-drawing table or markdown turns it into a real table.

## Quick start

### With npx (every browser)

```sh
npx ccpreview
```

This starts a server on `http://127.0.0.1:4747`, opens it in your browser and reads `~/.claude/projects`. Needs Node 18 or newer.

### Hosted page (Chrome, Edge)

Open <https://mohamedeslam04.github.io/ccpreview/> and pick your `~/.claude/projects` folder once. The browser reads the files directly through the File System Access API. The page remembers the folder and asks for read permission again when needed.

`~/.claude` is a hidden folder, so the picker may not show it:

- Linux (GTK picker): press `Ctrl+H`, or type `~/.claude/projects` with `Ctrl+L`.
- macOS: press `Cmd+Shift+.`.
- Windows: paste `%USERPROFILE%\.claude\projects` into the picker's address bar.

If you pick `~/.claude` (or your home folder) instead of `~/.claude/projects`, ccpreview steps into `projects` for you. The page walks through each step for your system and browser.

Firefox and Safari do not support folder access. Use `npx ccpreview` there.

Newer Chromium-based browsers can treat `~/.claude` as system files (seen in Brave 1.101). The picker then says it "can't open this folder because it contains system files", and a folder picked before keeps showing as connected while every file read is refused. The page detects this and says so instead of showing an empty list. Picking the folder again does not help: use `npx ccpreview`.

Three features read files outside `~/.claude/projects`. On the hosted page each one asks you once to choose its folder (the page shows the path), read-only, and the browser remembers it. All of it is optional:

| Feature | Folder to choose | With `npx ccpreview` |
| --- | --- | --- |
| Live output of background commands | the temp folder Claude Code writes it to, usually `/tmp/claude-<uid>` | automatic |
| Plan usage gauge | `~/.ccpreview` (needs the [statusline tap](#optional-usage-limits)) | automatic |
| Questions waiting for you | `~/.ccpreview` (needs the [hook](#optional-see-questions-while-they-wait)) | automatic |
| Git status in the info panel | not possible: a web page cannot run git | yes |

Special setups:

- **WSL**: if Claude Code runs inside WSL, your sessions live in Linux. Either run `npx ccpreview` inside WSL and open the link it prints in your Windows browser, or in the hosted page pick `\\wsl.localhost\<distro>\home\<you>\.claude`.
- **`CLAUDE_CONFIG_DIR`**: if you moved Claude Code's files with it, `npx ccpreview` and `ccpreview hook install` follow it automatically. In the hosted page, pick that folder.

## Privacy and security

- The server listens on `127.0.0.1` only.
- Every request must carry a `Host` header of `127.0.0.1:<port>` or `localhost:<port>`. This blocks DNS rebinding.
- No CORS headers are sent, so other websites cannot read responses. Writes (`PUT /api/pages`, `POST /api/shutdown`) also require a same-origin `Origin` header.
- Session ids and folder names are validated against a strict pattern, so `..` and hidden folders are rejected. Static files come from a fixed list.
- `GET /api/task` (a background command's output) never takes a path from the page: the server finds the file from the session id and task id, reads only regular files (symlinks are refused), and sends at most the last 64 KB.
- Nothing is uploaded. There is no analytics, no telemetry and no external request, in either mode.
- Folder mode requests read-only access, only to the folders you choose (the projects folder, and optionally the temp folder with command output and `~/.ccpreview`). The hosted page never writes to them.
- Notes are stored in `~/.ccpreview/pages.json` in server mode (with daily backups in `~/.ccpreview/backups`, the last 14 kept) and in the browser's `localStorage` in folder mode.
- The optional hook (off unless you run `ccpreview hook install`) writes only under `~/.ccpreview` and to your `settings.json`, as described above.
- Transcripts can contain secrets and source code. Do not expose the server to a network.

## CLI options

```
ccpreview [options]

  -p, --port <n>       port to listen on (default 4747; 0 picks a free one)
      --projects <dir> Claude Code projects folder (default ~/.claude/projects, or $CLAUDE_CONFIG_DIR/projects)
      --data <dir>     where ccpreview keeps your notes pages (default ~/.ccpreview)
      --no-open        don't open the browser
  -v, --version        print the version
  -h, --help           show this help
```

## Optional: start on login

On Linux, systemd socket activation starts ccpreview the first time you open `http://127.0.0.1:4747/` and costs nothing while idle. See [docs/systemd](https://github.com/MohamedEslam04/ccpreview/tree/main/docs/systemd) for the unit files and setup.

## Optional: see questions while they wait

Claude Code writes a question (`AskUserQuestion`) or a plan to approve (`ExitPlanMode`) to the transcript only after you answer it, so a viewer cannot show one that is still waiting. A small Claude Code hook can. It is off by default and ccpreview works the same without it.

No terminal needed: wherever ccpreview shows the hook or the usage gauge as not set up, the **Let Claude set it up** button copies one sentence. Paste it into Claude Code and Claude runs both installs below for you. The same place has the sentence that removes them.

```sh
npx ccpreview hook install     # add the hook
npx ccpreview hook status      # installed or not, and where
npx ccpreview hook uninstall   # remove it
```

With the hook, a waiting question or plan appears as a card at the end of the session, the session shows as "Waiting for you" in the sidebar, and the card disappears once you answer in the terminal. Answering still happens in the terminal.

- `install` only adds its own entries to `~/.claude/settings.json` (`PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `Stop` and `UserPromptSubmit`). Every other setting and hook is left as it is. It is safe to run twice, keeps a backup next to the file as `settings.json.ccpreview-bak`, and refuses to touch a `settings.json` that is not valid JSON.
- `uninstall` removes only those entries, and the empty lists they leave behind.
- The hook script is copied to `~/.ccpreview/hooks/pending-ask.js`, and waiting questions are stored in `~/.ccpreview/pending/<session>.json` (private to your user, deleted when answered, ignored after 12 hours). Nothing is written inside `~/.claude` except your `settings.json`. The hook prints nothing and never blocks Claude Code. With `--data`, ccpreview reads `<dir>/pending`, so keep the default if you use the hook.
- On the hosted page, the usage gauge in the sidebar footer asks you once to choose `~/.ccpreview` (read-only, remembered by the browser); the same connection shows waiting questions and the "Waiting for you" state. A hidden folder: `Ctrl+H` in the picker on Linux, `Cmd+Shift+.` on macOS.

## Optional: usage limits

Claude Code passes your plan usage (the 5-hour session limit and the weekly limit, with their reset times) only to its `statusLine` command. A tiny wrapper can record it for ccpreview. It is off by default and ccpreview works the same without it.

```sh
npx ccpreview usage install     # wrap your statusLine
npx ccpreview usage status      # installed or not, and when usage was last recorded
npx ccpreview usage uninstall   # put your original statusLine back
```

- `install` changes only the `statusLine` key of `~/.claude/settings.json`. Your own statusline command keeps running, gets the same input and prints the same output, and its other keys (like `padding`) stay. It is safe to run twice, keeps a backup next to the file as `settings.json.ccpreview-bak`, and refuses a `settings.json` that is not valid JSON or a `statusLine` that is not a command.
- `uninstall` restores your original command exactly (or removes `statusLine` if you had none).
- The numbers are written to `~/.ccpreview/usage.json` (private to your user) whenever Claude Code redraws its statusline, so they are only as fresh as an active session. Only subscription plans report these limits.
- On the hosted page, open the usage gauge and choose `~/.ccpreview` once (read-only) to see the numbers.

## Keyboard shortcuts

Press `?` in the app to see this list, searchable and in your language. Menus and button tooltips show the same keys.

### Sessions and tabs

| Keys | Action |
| --- | --- |
| `Ctrl+K`, `Ctrl+P` | Jump to any session (quick switcher) |
| `Enter`, `Shift+Enter`, `Ctrl+Enter` | In the quick switcher: open (new tab) / open here / beside |
| `Alt+Shift+↑`, `Alt+Shift+↓` | Move to the previous / next session in the sidebar (Enter opens it) |
| `Alt+T` | New tab |
| `Alt+Shift+T` | Reopen the last closed tab |
| `Alt+W` | Close this tab |
| `←`, `→` (or `Alt+Shift+←`, `Alt+Shift+→`) | Previous / next tab (a plain arrow in the sidebar opens or closes a project instead) |
| `1`–`8`, `9` | Go to that tab / the last tab |
| `` ` `` | Back to the tab you were on before |
| `a` | Go to the next session waiting for you |
| `[`, `]` | Previous / next session in a split tab |
| `/` | Filter the session list |
| `↑`, `↓` | Move between sessions in the sidebar (press Tab to get into the list) |
| `Enter`, `Shift+Enter`, `Ctrl+Enter` | In the sidebar list: open (new tab) / open here / beside |
| `←`, `→` | Close / open a project or its subagents |
| `Ctrl+\` | Hide or show the sidebar |
| `Alt+1`, `Alt+2` | Notes tab / Sessions tab |
| `?` | Show this list |
| `Esc` | Close a menu, a search box or this list |

### Reading a session

| Keys | Action |
| --- | --- |
| `Ctrl+F` | Search in the session |
| `F3`, `Shift+F3` | Next / previous match |
| `Enter`, `Shift+Enter` | Next / previous match (in the search box) |
| `Home`, `End` | First / last message |
| `Alt+↑`, `Alt+↓` | Previous / next message |
| `i` | Show or hide the session info |
| `g` | Show or hide the Gallery (all images) |
| `Ctrl+Alt+←`, `Ctrl+Alt+→` | Change the text width |

### Images

| Keys | Action |
| --- | --- |
| `←`, `→` | Previous / next image |
| `+`, `-` | Zoom in / out |
| `0` | Fit to the screen |
| `1` | Actual size (100%) |
| `i` | Show or hide the image details |
| `Esc` | Close the image viewer |

### Notes pages

| Keys | Action |
| --- | --- |
| `Ctrl+K` | Search all pages |
| `Ctrl+Enter` | New page |
| `Alt+↑`, `Alt+↓` | Previous / next page |
| `Ctrl+Shift+V` | Paste as plain text |

## Browser support

| Browser | `npx ccpreview` | Hosted page (folder mode) |
| --- | --- | --- |
| Chrome, Edge | Yes | Yes |
| Brave | Yes | Needs `brave://flags/#file-system-access-api` enabled; 1.101 and later refuse `~/.claude`, use `npx ccpreview` |
| Firefox | Yes | No, use `npx ccpreview` |
| Safari | Yes | No, use `npx ccpreview` |
| Chrome or Edge older than 86 | Yes | No, the page asks you to update the browser |
| Phones and tablets | Not supported | No, the page asks you to open it on the computer that runs Claude Code |

## How it works

`web/core.js` turns transcript lines into compact events (messages, tool calls, diffs, todos, results) and builds the session list. It has no dependencies and runs unchanged in Node and in the browser. Everything environment-specific (listing files, reading from a byte offset, storing images) goes through a small adapter.

`web/source.js` provides the two modes behind one interface:

- Server mode: `lib/server.js` implements the adapter with `fs` and streams events to the page over Server-Sent Events.
- Folder mode: the page implements the adapter with the File System Access API and runs `core.js` itself.

`web/app.js` is the UI and does not care which mode is active. The hosted page is the `web/` folder published to GitHub Pages.

Caching, so reopening a session stays fast however big the transcript is:

- **Replays.** A session's converted events are kept in memory (bounded, least recently used dropped first). A second pane, a reopened session or a reconnect replays from memory and reads only the bytes added since. A transcript that was rewritten starts over.
- **Images.** The server keeps images in memory and remembers which transcript each came from, so one dropped from memory is read again from its transcript instead of failing. Image URLs are content-addressed and cached by the browser for good.
- **Static files.** Sent gzipped with an ETag, so a reload revalidates instead of downloading them again.
- **Gallery.** Each transcript's image scan continues from where it stopped, and an unchanged session costs only a directory listing.

## Development

```sh
git clone https://github.com/MohamedEslam04/ccpreview.git
cd ccpreview
npm start          # runs bin/ccpreview.js on :4747
npm test           # node:test, no dependencies
```

`npm run dev` starts the server without opening a browser.

## بالعربي

ccpreview بيوريك Claude Code بيعمل إيه دلوقتي، في المتصفح. بيقرا ملفات الـ transcripts اللي Claude Code بيكتبها في `~/.claude/projects` ويعرضها وهي بتتحدّث، من غير ما يكلّم Claude ومن غير ما يرفع أي حاجة.

[شوف الفيديو (٣ دقايق)](https://mohamedeslam04.github.io/ccpreview/demo.mp4): Claude Code في التيرمينال وccpreview جنبه في المتصفح، وبرومبت عربي بيطلع مكسّر في التيرمينال ومقروء صح في ccpreview.

- **متابعة لحظة بلحظة:** كل السيشنز متقسمة حسب المشروع أو اليوم، فلاتر (شغالة، مستنياك، مفتوحة، متثبتة، تاريخ)، لحد 12 سيشن جنب بعض (تسحب هيدر السيشن وتسيبه جنب سيشن تانية أو فوقها أو تحتها زي VS Code، ولو مش واسعين بيسكرول لتحت)، وكل سيشن ممكن تفتحها في تابة لوحدها بحجمها الكامل (زرار التابة على الصف أو Shift+كليك أو كليك بالعجلة)، والتابة بتبيّن لو السيشن مستنياك أو فيها رسايل جديدة، وكليك يمين عليها يقفلها أو يقفل الباقي أو يكررها أو يرجّع تابة اتقفلت، والتابة الجديدة فيها بحث وآخر السيشنز، وإشعار لما سيشن تخلص أو تستناك ترد.
- **تقرا اللي حصل:** الرسايل بالـ markdown والجداول، الأوامر متجمعة في كل دور، الـ diffs بتاعة الملفات، الخطة وقايمة المهام متثبتين فوق، كروت أسئلة `AskUserQuestion` والإجابة اللي اخترتها، وبحث جوه السيشن بيفهم العربي.
- **الـ subagents:** شريط لكل سيشن (متطبّق في زرار فيه العدد لحد ما تفتحه) فيه كل agent ومهمته وحالته، وتفتح الـ transcript بتاعه بضغطة. لو كتير بيعرض أول ستة و"+N كمان"، وتفتحه تشوفهم كلهم على كذا سطر وتفلتر بالحالة أو تدوّر بالاسم.
- **الخلفية (background):** شريط بالكوماندات والـ watchers اللي Claude سابها شغالة (`run_in_background` و`Monitor`) وحالة كل واحدة. تدوس على واحدة تشوف الكوماند كامل، والملفات اللي بتكتبها وتقراها (تخمين من نص الكوماند)، وآخر 64KB من الـ output لايف. مع `npx ccpreview` بيتقرا لوحده، وفي الصفحة المستضافة بتختار الفولدر المؤقت (المسار بيظهر لك) مرة واحدة، قراءة بس والمتصفح بيفتكره.
- **معلومات السيشن (زرار `i`):** الكونتكست دلوقتي ونسبته من الشباك وآخر ضغط، المود والإيفورت، التوكنز المتحاسبة، وحالة git (الفرع، الـ commits اللي لسه ما اترفعتش، الملفات المتعدّلة) مع `npx ccpreview`.
- **الصور:** سيكشن الصور (زرار الصورة في هيدر السيشن أو `G`) بيجمع كل صور السيشن وكل الـ subagents بتوعها في مكان واحد، من غير ما تتنقل بين الـ subagents. بيبيّن مين خد كل صورة وبأنهي أداة، وبيتحدّث لايف. تقدر تفلتر بالمصدر، وكل subagent عليه عدد الصور اللي خدها. فيه سهم يوديك للرسالة اللي الصورة جاية منها. تقدر تختار صورتين وتقارنهم جنب بعض أو بسلايدر، أو تنزّل الصور كلها أو المختارة كـ `.zip`. وفيه كمان عارض فيه زوم وسحب وخصائص الصورة وشريط مصغّرات بمعاينة لما تقف عليها.
- **عربي صح:** الواجهة عربي وإنجليزي، وكل سطر بياخد اتجاه اللغة الغالبة فيه، فاللي مكتوب إنجليزي بيتقري من الشمال واللي عربي من اليمين. فاتح وغامق.
- **سؤال مستنيك (اختياري):** لو ركّبت الـ hook بـ `npx ccpreview hook install` (و`uninstall` و`status`) بيظهر السؤال أو الخطة وهي لسه مستنياك، مش بعد ما تجاوب. بيضيف سطوره بس في `~/.claude/settings.json` ومبيلمسش حاجة تانية، والتركيب بيتم مرة واحدة بـ `npx`. في الصفحة المستضافة بتختار فولدر `~/.ccpreview` مرة واحدة (قراءة بس) من زرار الاستهلاك تحت الشريط الجانبي، وبعدها بتشوف السؤال المستنيك.
- **حدود الاستخدام (اختياري):** `npx ccpreview usage install` (و`uninstall` و`status`) بيسجّل نسبة الـ 5 ساعات والأسبوع ومواعيد التصفير من الـ statusline بتاع Claude Code. بيغلّف أمر الـ statusLine بتاعك من غير ما شكله يتغيّر، ومبيلمسش حاجة تانية في `settings.json`. الرقم بيتحدّث مع كل مرة Claude Code بيرسم فيها الـ statusline، يعني على قد ما فيه سيشن شغّال. في الصفحة المستضافة بتفتح مقياس الاستهلاك وتختار `~/.ccpreview` مرة واحدة.
- **التنقل والكيبورد:** الضغط على أي سيشن بيفتحها في تابة جديدة لوحدها ومبيبدّلش السيشن اللي انت فيها، ولو مفتوحة قبل كده بيوديك لتابتها. Shift+كليك يفتحها مكان الحالية وCtrl+كليك جنبها، وكليك يمين على السيشن فيه نفس الاختيارات. `Ctrl+K` بحث سريع تروح بيه لأي سيشن، والسيشن اللي انت فيها عليها علامة واضحة في الشريط الجانبي والشريط بيروح لها لوحده. كل زرار وكل اختيار في القوايم مكتوب جنبه الاختصار بتاعه، و`?` بيعرض كل الاختصارات.
- **أسهل في الاستخدام:** كارت ملخّص فوق كل سيشن (شغّالة ولا مستنياك ولا خلصت، مدتها، الملفات اللي اتعدلت، وآخر رد)، والعرض المبسّط اللي بيكتب الأدوات كجملة عادية زي "قرا ٣ ملفات، شغّل أمرين"، وكل الإعدادات في قايمة واحدة من زرار الترس، وزرار "خلّي Claude يجهزها" بينسخ جملة تلزقها في Claude Code فيركّب الـ hook ومقياس الاستهلاك من غير تيرمينال.
- **صفحة ملاحظات:** صفحات بمصغّرات، ولو لزقت جدول من التيرمينال أو markdown بيتحوّل لجدول حقيقي.

التشغيل:

- `npx ccpreview` وبعدين افتح `http://127.0.0.1:4747`. بيشتغل في كل المتصفحات ومحتاج Node 18 أو أحدث.
- من غير تثبيت: افتح <https://mohamedeslam04.github.io/ccpreview/> واختار فولدر `~/.claude/projects` مرة واحدة (Chrome أو Edge). لو الفولدر مستخبي: `Ctrl+H` على لينكس، `Cmd+Shift+.` على ماك. حالة git محتاجة `npx ccpreview`. لو المتصفح قالك إن الفولدر فيه system files (حصلت في Brave 1.101)، يبقى بيرفض `~/.claude` واختياره تاني مش هيفرق: استخدم `npx ccpreview`.
- الخصوصية: مفيش حاجة بتترفع لأي مكان. السيرفر على `127.0.0.1` بس، والوصول للفولدر قراية بس. الملاحظات في `~/.ccpreview/pages.json` (السيرفر) أو في `localStorage` (الفولدر).

## Disclaimer

ccpreview is an independent project and is not affiliated with or endorsed by Anthropic. "Claude" and "Claude Code" are trademarks of Anthropic. The transcript format is undocumented and can change between Claude Code releases, so parts of ccpreview may break after an update.

## License

[MIT](LICENSE)

---

Docs synced to commit 2fd1abc ("feat(viewer): a lighter, clearer sidebar", 2026-12-19).
