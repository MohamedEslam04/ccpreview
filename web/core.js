/*
 * ccpreview core: turns Claude Code transcript files (~/.claude/projects/<project>/<session>.jsonl)
 * into compact events for the UI, and builds the session list.
 *
 * Runs unchanged in Node (the `ccpreview` local server) and in the browser (folder mode, where the
 * page reads the folder itself through the File System Access API). Anything environment-specific
 * comes in through an adapter:
 *
 *   adapter.listProjects()              -> Promise<string[]>                       project folder names
 *   adapter.listSessionFiles(dir)       -> Promise<{id, size, mtime}[]>            top-level *.jsonl
 *   adapter.listSubagents(dir, id)      -> Promise<{id, mtime, born, info}[]>      <id>/subagents/agent-*.jsonl
 *   adapter.readLines(ref, offset)      -> Promise<{lines, offset, reset}>         complete lines after byte offset
 *   adapter.storeImage(source)          -> string | null                           URL the page can show
 *
 * `ref` is { dir, id, agent? }. The transcript format is not a public API; keep parsing defensive.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CCPreviewCore = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const PER_PROJECT = 15;
  // Listing sessions only needs a title, a working folder and the turn state, so a first scan reads the
  // start and the end of each transcript (EDGE_BYTES each) instead of the whole file, which can be 100+ MB.
  const EDGE_BYTES = 256 * 1024;
  const META_CONCURRENCY = 8; // transcripts read at once while listing
  // Bump when scanLine / emptyMeta change what they extract: meta saved by an older version is dropped.
  const META_V = 2; // 2: the meta keeps Claude's last reply
  const MAX_RESULT = 2500;
  const MAX_INPUT = 4000;
  const MAX_DIFF = 30000;
  const IMG_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
  const IMAGE_MARK = '\u0000img\u0000'; // placeholder for images inside text; the UI drops it

  const clip = (s, n) => {
    s = String(s == null ? '' : s);
    return s.length > n ? s.slice(0, n) + `\n… (+${s.length - n} chars)` : s;
  };
  const stripReminders = (s) => s.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
  const dropImageMarks = (s) => s.split(IMAGE_MARK).join('').replace(/\[Image #\d+\]\s*/g, '').trim();

  function textOf(content) {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content
      .map((b) => (b && b.type === 'text' ? b.text : b && b.type === 'image' ? IMAGE_MARK : ''))
      .filter(Boolean)
      .join('\n');
  }

  function cleanPrompt(t) {
    t = stripReminders(t || '');
    const cmd = t.match(/<command-name>([\s\S]*?)<\/command-name>/);
    if (cmd) {
      const args = (t.match(/<command-args>([\s\S]*?)<\/command-args>/) || [])[1] || '';
      return `${cmd[1].trim()} ${args.trim()}`.trim();
    }
    return t.replace(/<local-command-(stdout|stderr|caveat)>[\s\S]*?<\/local-command-\1>/g, '').trim();
  }

  const firstLine = (v) => String(v == null ? '' : v).split('\n').map((x) => x.trim()).find(Boolean) || '';
  // "mcp__claude-in-chrome__computer" -> "claude-in-chrome · computer"; built-in tools keep their name
  function toolLabel(name) {
    const m = String(name || '').match(/^mcp__(.+?)__(.+)$/);
    return m ? `${m[1].replace(/^plugin_[^_]+_/, '')} · ${m[2]}` : String(name || '');
  }
  // the one line a tool row shows next to its name
  function toolSummary(input, name) {
    input = input || {};
    const n = String(name || '');
    let v;
    if (n === 'SendMessage') v = [input.to, input.summary || firstLine(input.message)].filter(Boolean).join(': ');
    else if (n === 'SubagentHandback') v = firstLine(input.message).replace(/^#+\s*/, '');
    else if (n === 'TaskStop' || n === 'KillShell') v = input.task_id || input.shell_id || '';
    else if (/__computer$/.test(n) && input.action) v = [input.action, input.text || (Array.isArray(input.coordinate) ? input.coordinate.join(', ') : '')].filter(Boolean).join(' ');
    else if (/__javascript_tool$/.test(n)) v = firstLine(input.text);
    // Bash: the human description reads better than the raw command (the full command is in the details)
    else v = input.description || input.command || input.file_path || input.notebook_path || input.pattern ||
      input.url || input.query || input.skill || input.prompt || '';
    // anything else (most MCP tools): the first text field it was given, like an issue id or a chat id
    if (!v) v = Object.values(input).find((x) => typeof x === 'string' && x.trim()) || '';
    return String(v).split('\n')[0].slice(0, 300);
  }
  // A tool's input as plain "key: value" lines (a multi-line value indented under its key), instead of JSON
  function kvText(input, skip) {
    return Object.entries(input).filter(([k, v]) => k !== skip && v !== undefined && v !== null && v !== '').map(([k, v]) => {
      if (typeof v === 'string') return v.includes('\n') ? `${k}:\n${v.replace(/^/gm, '  ')}` : `${k}: ${v}`;
      return `${k}: ${JSON.stringify(v)}`;
    }).join('\n');
  }
  // the field of these tools that is written prose, shown as markdown
  const MD_FIELD = { SendMessage: 'message', SubagentHandback: 'message', Agent: 'prompt', Task: 'prompt' };

  // A command's output as a terminal would leave it: no colour codes, a progress line only at its last state,
  // and the error text without the <tool_use_error> wrapper.
  function cleanOutput(s) {
    s = String(s).replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, '').replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
    if (s.includes('\r')) s = s.split('\n').map((l) => (l.includes('\r') ? l.split('\r').filter(Boolean).pop() || '' : l)).join('\n');
    const m = s.match(/^\s*<tool_use_error>([\s\S]*?)<\/tool_use_error>\s*$/);
    return m ? m[1].trim() : s;
  }
  // A long output keeps its start and its end (where a failure or the exit code usually is), cut at line breaks
  function clipMid(s, n) {
    if (s.length <= n) return s;
    let h = s.slice(0, Math.floor(n * 0.6)), t = s.slice(s.length - Math.floor(n * 0.4));
    const hn = h.lastIndexOf('\n'), tn = t.indexOf('\n');
    if (hn > h.length / 2) h = h.slice(0, hn);
    if (tn >= 0 && tn < t.length / 2) t = t.slice(tn + 1);
    const hidden = s.slice(h.length, s.length - t.length), lines = (hidden.match(/\n/g) || []).length;
    return `${h}\n… ${lines > 1 ? `${lines} lines hidden` : `${hidden.length} chars hidden`} …\n${t}`;
  }
  // JSON output for the tree view, trimmed so a huge answer stays light: long strings, lists and depth are cut
  function pruneJson(v, depth = 0) {
    if (typeof v === 'string') return v.length > 1000 ? v.slice(0, 1000) + '…' : v;
    if (!v || typeof v !== 'object') return v;
    if (depth > 8) return '…';
    if (Array.isArray(v)) {
      const out = v.slice(0, 100).map((x) => pruneJson(x, depth + 1));
      if (v.length > 100) out.push(`… +${v.length - 100} more`);
      return out;
    }
    const keys = Object.keys(v), out = {};
    keys.slice(0, 100).forEach((k) => { out[k] = pruneJson(v[k], depth + 1); });
    if (keys.length > 100) out['…'] = `+${keys.length - 100} more`;
    return out;
  }

  function imagesOf(content, storeImage) {
    if (!Array.isArray(content) || !storeImage) return [];
    return content
      .filter((b) => b && b.type === 'image' && b.source)
      .map((b) => {
        const src = b.source;
        if (src.type === 'url') return /^https:\/\//.test(src.url || '') ? src.url : null;
        if (src.type !== 'base64' || !IMG_TYPES.includes(src.media_type) || typeof src.data !== 'string') return null;
        return storeImage(src);
      })
      .filter(Boolean);
  }

  // A tool call. File edits carry old/new text so the UI can draw a diff; TodoWrite / ExitPlanMode
  // carry the todo list / plan so the UI can pin it; AskUserQuestion carries the questions and options.
  function toolEvent(b, ts) {
    const input = b.input || {};
    const ev = { k: 'tool', id: b.id, name: b.name, sum: toolSummary(input, b.name), ts };
    const str = (v) => (typeof v === 'string' ? clip(v, MAX_DIFF) : '');
    if (b.name === 'Edit' && typeof input.old_string === 'string') {
      ev.diff = { file: input.file_path || '', edits: [{ old: str(input.old_string), new: str(input.new_string) }], all: !!input.replace_all };
    } else if (b.name === 'MultiEdit' && Array.isArray(input.edits)) {
      ev.diff = { file: input.file_path || '', edits: input.edits.slice(0, 50).map((e) => ({ old: str(e.old_string), new: str(e.new_string) })) };
    } else if (b.name === 'Write' && typeof input.content === 'string') {
      ev.diff = { file: input.file_path || '', write: true, edits: [{ old: '', new: str(input.content) }] };
    } else if (b.name === 'TodoWrite' && Array.isArray(input.todos)) {
      ev.todos = input.todos.slice(0, 100).map((t) => ({ text: String(t.content || t.activeForm || ''), status: String(t.status || 'pending') }));
    } else if (b.name === 'ExitPlanMode' && typeof input.plan === 'string') {
      ev.plan = clip(input.plan, MAX_DIFF);
    } else if (b.name === 'AskUserQuestion' && Array.isArray(input.questions)) {
      ev.ask = input.questions.slice(0, 8).map((q) => ({
        question: String(q.question || ''),
        header: String(q.header || ''),
        multi: !!q.multiSelect,
        options: (Array.isArray(q.options) ? q.options : []).slice(0, 12).map((o) => ({ label: String(o.label || ''), description: String(o.description || '') })),
      }));
    }
    // a command left running in the background (Bash run_in_background, or a Monitor watcher): the full command
    // for the Background bar, since `sum` keeps only the first line of the description
    if ((b.name === 'Bash' && input.run_in_background === true) || b.name === 'Monitor') {
      ev.bg = { cmd: clip(input.command || '', MAX_INPUT), desc: String(input.description || ''), monitor: b.name === 'Monitor' };
      // a watcher ends on its own after timeout_ms, unless it is persistent (both may come as strings)
      if (b.name === 'Monitor') ev.bg.ttl = input.persistent === true || input.persistent === 'true' ? 0 : Number(input.timeout_ms) || 0;
    } else if ((b.name === 'TaskStop' || b.name === 'KillShell') && typeof (input.task_id || input.shell_id) === 'string') {
      ev.stop = input.task_id || input.shell_id;
    }
    // a message sent to another session or agent: the UI draws it as a card, not as a tool row
    if (b.name === 'SendMessage' && typeof input.message === 'string') { ev.to = String(input.to || ''); ev.brief = String(input.summary || ''); }
    if (!ev.diff && !ev.ask) {
      const mf = MD_FIELD[b.name];
      if ((b.name === 'Bash' || b.name === 'Monitor') && typeof input.command === 'string') { ev.cmd = true; ev.input = clip(input.command, MAX_INPUT * 2); }
      else if (mf && typeof input[mf] === 'string') { ev.md = clip(input[mf], MAX_DIFF); ev.input = clip(kvText(input, mf), MAX_INPUT); }
      else ev.input = clip(kvText(input), MAX_INPUT);
    }
    return ev;
  }

  // One transcript line -> zero or more events for the UI.
  // `sidechain` is true for subagent transcripts, where every line is a sidechain line.
  function convert(line, sidechain, storeImage) {
    let o;
    try { o = JSON.parse(line); } catch (e) { return []; }
    if (o.isSidechain && !sidechain) return [];
    const ts = o.timestamp;
    switch (o.type) {
      case 'ai-title':
        return o.aiTitle ? [{ k: 'title', text: o.aiTitle }] : [];
      case 'custom-title':
        return o.customTitle ? [{ k: 'title', text: o.customTitle }] : [];
      case 'attachment': {
        const a = o.attachment || {};
        // a message sent while Claude was working; with a pasted image it's a content-block list, not a string
        if (a.type === 'queued_command' && (typeof a.prompt === 'string' || Array.isArray(a.prompt))) {
          const images = imagesOf(a.prompt, storeImage);
          const { tasks, rest: text } = takeTasks(dropImageMarks(cleanPrompt(textOf(a.prompt))), ts);
          // a message that came from outside (Telegram / Teams, the coordinator) is not something you typed
          const from = a.origin && a.origin.kind;
          if (text && (from === 'channel' || from === 'coordinator')) return tasks.concat(inbound(from, text, ts));
          return tasks.concat(text || images.length ? [{ k: 'user', text, ts, queued: true, images: images.length ? images : undefined }] : []);
        }
        if (a.type === 'goal_status' && a.condition) return [{ k: 'sys', kind: 'goal', ts, text: String(a.condition), met: !!a.met }];
        if (a.type === 'hook_non_blocking_error') {
          return [{ k: 'sys', kind: 'hook', ts, text: `${a.hookName || a.hookEvent || 'hook'}: ${firstLine(a.stderr || a.stdout)}`, code: a.exitCode }];
        }
        return [];
      }
      case 'pr-link':
        return /^https:\/\//.test(o.prUrl || '') ? [{ k: 'pr', ts, n: o.prNumber, url: o.prUrl, repo: o.prRepository || '' }] : [];
      case 'system': {
        // how long a turn took; a wakeup of a scheduled task; a notice; a Stop hook that failed
        if (o.subtype === 'turn_duration') return Number.isFinite(o.durationMs) ? [{ k: 'turn', ts, ms: o.durationMs }] : [];
        if (o.subtype === 'scheduled_task_fire' && o.content) return [{ k: 'sys', kind: 'sched', ts, text: String(o.content) }];
        if (o.subtype === 'informational' && o.content) return [{ k: 'sys', kind: 'info', ts, text: String(o.content) }];
        if (o.subtype === 'stop_hook_summary') {
          const e = Array.isArray(o.hookErrors) ? o.hookErrors[0] : null;
          if (!e) return [];
          return [{ k: 'sys', kind: 'hook', ts, text: `Stop: ${firstLine(typeof e === 'string' ? e : e.error || e.message || e.stderr || JSON.stringify(e))}` }];
        }
        if (o.subtype !== 'compact_boundary') return [];
        const m = o.compactMetadata || {};
        return [{ k: 'divider', ts, pre: m.preTokens || 0, post: m.postTokens || 0, trigger: m.trigger || '' }];
      }
      case 'permission-mode':
        return o.permissionMode ? [{ k: 'pmode', v: o.permissionMode }] : [];
      case 'user': {
        if (o.isMeta) {
          // delivered to Claude but not typed by you: a message from a channel, the coordinator or another session
          const from = o.origin && o.origin.kind;
          return from === 'channel' || from === 'coordinator' || from === 'peer' ? external(from, cleanPrompt(textOf(o.message && o.message.content)), ts) : [];
        }
        const c = o.message && o.message.content;
        // the summary written when the conversation was compacted: folded under the divider, not a message from you
        if (o.isCompactSummary) return [{ k: 'compact', ts, text: clip(stripReminders(textOf(c)), MAX_DIFF * 2) }];
        const out = [];
        if (Array.isArray(c)) {
          for (const b of c) {
            if (b && b.type === 'tool_result') {
              const tr = o.toolUseResult;
              const agent = tr && typeof tr === 'object' && typeof tr.agentId === 'string' ? tr.agentId : undefined;
              const images = imagesOf(b.content, storeImage);
              let full = cleanOutput(stripReminders(dropImageMarks(textOf(b.content))));
              // WebSearch puts its links on one JSON line: a list of links instead
              let links;
              const lm = full.match(/^Links: (\[.*\])$/m);
              if (lm) {
                try {
                  links = JSON.parse(lm[1]).filter((x) => x && /^https?:\/\//.test(x.url || '')).slice(0, 30).map((x) => ({ title: String(x.title || x.url), url: x.url }));
                  full = full.replace(lm[0], '').replace(/\n{3,}/g, '\n\n').trim();
                } catch (e) { links = undefined; }
              }
              // an answer that is a JSON object or list: kept parsed for a tree view
              let json;
              const tt = full.trim();
              if ((tt[0] === '{' || tt[0] === '[') && tt.length < 500000) {
                try { const v = JSON.parse(tt); if (v && typeof v === 'object') json = pruneJson(v); } catch (e) { /* not JSON */ }
              }
              const text = clipMid(full, MAX_RESULT);
              // AskUserQuestion: the chosen answers, when Claude Code records them
              const answers = tr && typeof tr === 'object' && tr.answers && typeof tr.answers === 'object' ? tr.answers : undefined;
              // starting a background command / monitor answers with the id its output file is named after
              const task = tr && typeof tr === 'object' ? tr.backgroundTaskId || tr.taskId : undefined;
              const outFile = typeof task === 'string' ? (text.match(/Output is being written to: (\S+?\.output)/) || [])[1] : undefined;
              out.push({ k: 'result', id: b.tool_use_id, err: !!b.is_error, agent, text, answers, images: images.length ? images : undefined,
                task: typeof task === 'string' ? task : undefined, out: outFile, json, links });
            }
          }
        }
        if (!out.length) {
          const raw = textOf(c);
          // a command you ran yourself with ! in Claude Code, and what it printed
          const sh = raw.match(/^\s*<bash-input>([\s\S]*?)<\/bash-input>\s*$/);
          if (sh) return [{ k: 'shell', ts, cmd: sh[1].trim() }];
          const so = raw.match(/^\s*<bash-stdout>([\s\S]*?)<\/bash-stdout>/);
          if (so) return [{ k: 'shellout', ts, out: clipMid(cleanOutput(so[1]).trim(), MAX_RESULT), err: clipMid(cleanOutput((raw.match(/<bash-stderr>([\s\S]*?)<\/bash-stderr>/) || [])[1] || '').trim(), MAX_RESULT) }];
          // you stopped Claude (Esc)
          if (/^\s*\[Request interrupted by user[^\]]*\]\s*$/.test(raw)) return [{ k: 'sys', kind: 'interrupt', ts, text: '' }];
          const images = imagesOf(c, storeImage);
          const { tasks, rest: text } = takeTasks(dropImageMarks(cleanPrompt(textOf(c))), ts);
          out.push(...tasks);
          if (text || images.length) out.push({ k: text.startsWith('<') ? 'note' : 'user', text, ts, images: images.length ? images : undefined });
        }
        // working folder / git branch over time, for the info panel (added last: the check above relies on out.length)
        if (o.cwd) out.push({ k: 'ctx', cwd: o.cwd, branch: o.gitBranch || '', ts });
        return out;
      }
      case 'assistant': {
        const c = o.message && o.message.content;
        if (!Array.isArray(c)) return [];
        const out = [];
        // token usage + model for the session info panel (one API message spans several lines; the UI dedupes by id)
        const u = o.message.usage;
        if (u && o.message.id) {
          out.push({ k: 'usage', mid: o.message.id, model: o.message.model || '', ts, eff: o.perTurnEffort || o.effort || '',
            u: { i: u.input_tokens || 0, o: u.output_tokens || 0, cr: u.cache_read_input_tokens || 0, cw: u.cache_creation_input_tokens || 0 } });
        }
        for (const b of c) {
          if (!b) continue;
          if (b.type === 'text' && b.text && b.text.trim()) out.push({ k: 'text', text: b.text, ts });
          // With thinkingDisplay "updates", the short progress notes you see in the terminal are stored as
          // thinking blocks. Show them like replies; other non-empty thinking goes in a collapsed block.
          else if (b.type === 'thinking' && b.thinking && b.thinking.trim()) {
            out.push(o.thinkingDisplay === 'updates' ? { k: 'text', text: b.thinking, ts, update: true } : { k: 'thinking', text: clip(b.thinking, MAX_DIFF), ts });
          }
          else if (b.type === 'tool_use') out.push(toolEvent(b, ts));
        }
        return out;
      }
      default:
        return [];
    }
  }

  // Claude Code reports a finished background command, agent or monitor event as a <task-notification> block
  // inside a message (queued while it works, or a user line with origin task-notification). The terminal shows
  // its <summary> as one line; so do we. Only blocks at the start of the message count: a prompt that merely
  // mentions the tag stays the user's text, and an unclosed block isn't guessed at.
  const TASK_HEAD = /^\s*<task-notification>([\s\S]*?)<\/task-notification>/;
  const tagIn = (body, tag) => { const m = body.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`)); return m ? m[1].trim() : ''; };
  // A subagent's final report (or a message from another Claude session) arrives as an <agent-message> block,
  // not as something the user typed. The harness indents every line of the report and puts a warning frame in
  // front of it; the terminal shows it as a short line, so do we: the frame is dropped, the report de-indented.
  // (another session's message comes as <cross-session-message from-name="...">, a subagent's as <agent-message from="...">)
  const AGENT_HEAD = /^\s*(?:Another Claude session sent a message:\s*)?<(agent-message|cross-session-message)((?:\s+[\w-]+="[^"]*")*)\s*>([\s\S]*?)<\/\1>/;
  const attrOf = (attrs, n) => (attrs.match(new RegExp(`\\s${n}="([^"]*)"`)) || [])[1] || '';
  const HAND_BACK = /^\s*\[Subagent hand-back\][^\n]*?The report follows:[ \t]*\n?/;
  function agentMessage(m, ts) {
    let body = m[3];
    const sub = HAND_BACK.test(body);
    body = body.replace(HAND_BACK, '').replace(/^ {2}/gm, '').trim();
    const name = attrOf(m[2], 'from-name');
    return { k: 'agentmsg', ts, from: attrOf(m[2], 'from'), ...(name ? { name } : {}), sub, detail: clip(body, MAX_RESULT * 4) };
  }
  function takeTasks(text, ts) {
    const tasks = [];
    for (;;) {
      const t = TASK_HEAD.exec(text);
      const a = t ? null : AGENT_HEAD.exec(text);
      if (!t && !a) break;
      if (a) tasks.push(agentMessage(a, ts));
      else {
        const b = t[1];
        tasks.push({ k: 'task', ts, status: tagIn(b, 'status'), summary: tagIn(b, 'summary'), taskId: tagIn(b, 'task-id'),
          detail: clip(tagIn(b, 'result') || tagIn(b, 'event'), MAX_RESULT) });
      }
      text = text.slice((t || a)[0].length);
    }
    return { tasks, rest: text.trim() };
  }

  // A message from outside the session. Its line is written when Claude gets it; while Claude works it was also
  // queued (and shown then), so the delivered copy is marked `late` and the UI drops it when the queued one was seen.
  const CHANNEL = /^\s*<channel((?:\s+[\w-]+="[^"]*")*)\s*>([\s\S]*?)<\/channel>/;
  const COORD_HEAD = /^\s*The coordinator sent a message while you were working:\s*/;
  function inbound(via, text, ts) {
    let from = '', title = '', detail = text;
    if (via === 'channel') {
      const m = CHANNEL.exec(text);
      if (m) {
        const attr = (n) => (m[1].match(new RegExp(`\\s${n}="([^"]*)"`)) || [])[1] || '';
        from = attr('source'); title = attr('chat_title');
        detail = m[2].replace(/^\s*These [\w ]+ messages were written by other people[^\n]*\n?/, ''); // the warning for Claude, not for you
      }
    } else if (via === 'coordinator') detail = text.replace(COORD_HEAD, '');
    detail = detail.trim();
    return detail ? [{ k: 'inbound', ts, via, from, title, detail: clip(detail, MAX_RESULT * 4) }] : [];
  }
  function external(via, text, ts) {
    const { tasks, rest } = takeTasks(text, ts);
    // after a peer's message the harness adds a warning for Claude: not a message of its own
    return tasks.concat(rest && !(via === 'peer' && tasks.length) ? inbound(via, rest, ts) : []).map((e) => ({ ...e, late: true }));
  }

  // ---------- every image of a session, subagents included (the Gallery) ----------
  // `scanImages(st, lines, agent, storeImage)` adds the images found in `lines` (complete transcript lines, in
  // order, read from where the last call stopped) to `st.items`. `st` (from `imageState()`) remembers the tool
  // calls not answered yet, so a screenshot is labelled with the tool that took it. Lines without an image or a
  // tool call are skipped before parsing. Item: { url, agent, ts, kind: 'you' | 'task' | 'tool', tool, sum }.
  const IMG_SCAN_HINT = /"type"\s*:\s*"(image|tool_use)"/;
  const imageState = () => ({ items: [], tools: new Map(), seen: new Set() });
  function scanImages(st, lines, agent, storeImage) {
    agent = agent || '';
    for (const l of lines) {
      if (!IMG_SCAN_HINT.test(l)) continue;
      let lineTs;
      for (const ev of convert(l, !!agent, storeImage)) {
        if (ev.k === 'tool') { st.tools.set(ev.id, { name: ev.name, sum: ev.sum, ts: ev.ts }); continue; }
        if (ev.k === 'result') {
          const tool = st.tools.get(ev.id);
          st.tools.delete(ev.id); // answered: nothing else will point at it
          if (!ev.images) continue;
          if (lineTs === undefined) { try { lineTs = JSON.parse(l).timestamp || ''; } catch (e) { lineTs = ''; } }
          for (const url of ev.images) add(st, { url, agent, ts: lineTs || (tool && tool.ts) || '', kind: 'tool', tool: tool ? tool.name : '', sum: tool ? tool.sum : '' });
        } else if (ev.images) {
          for (const url of ev.images) add(st, { url, agent, ts: ev.ts || '', kind: agent ? 'task' : 'you', tool: '', sum: '' });
        }
      }
    }
    return st;
  }
  // the same picture twice (a queued prompt and its message, a repeated screenshot) shows once
  function add(st, item) {
    if (st.seen.has(item.url)) return;
    st.seen.add(item.url);
    st.items.push(item);
  }
  // all files' items in one list, oldest first (a stable sort keeps file order for equal or missing times). The same
  // picture in two transcripts stays twice: each subagent's count is what it took.
  function mergeImages(lists) {
    return [].concat(...lists).map((x, i) => [Date.parse(x.ts) || 0, i, x]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).map((x) => x[2]);
  }

  // ---------- a .zip of files, stored as-is (images are compressed already), for "download all" ----------
  const CRC_T = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
    return t;
  })();
  function crc32(b) {
    let c = ~0;
    for (let i = 0; i < b.length; i++) c = CRC_T[(c ^ b[i]) & 255] ^ (c >>> 8);
    return ~c >>> 0;
  }
  // files: [{ name, data: Uint8Array }] -> Uint8Array of the archive (names in UTF-8, flag bit 11)
  function zipStore(files, date = new Date()) {
    const enc = new TextEncoder();
    const dt = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
    const tm = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
    const parts = [], central = [];
    let off = 0;
    for (const f of files) {
      const name = enc.encode(f.name), n = f.data.length, crc = crc32(f.data);
      const h = new DataView(new ArrayBuffer(30));
      h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true);
      h.setUint16(10, tm, true); h.setUint16(12, dt, true); h.setUint32(14, crc, true);
      h.setUint32(18, n, true); h.setUint32(22, n, true); h.setUint16(26, name.length, true);
      parts.push(new Uint8Array(h.buffer), name, f.data);
      const c = new DataView(new ArrayBuffer(46));
      c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true);
      c.setUint16(12, tm, true); c.setUint16(14, dt, true); c.setUint32(16, crc, true);
      c.setUint32(20, n, true); c.setUint32(24, n, true); c.setUint16(28, name.length, true); c.setUint32(42, off, true);
      central.push(new Uint8Array(c.buffer), name);
      off += 30 + name.length + n;
    }
    const size = central.reduce((a, x) => a + x.length, 0);
    const e = new DataView(new ArrayBuffer(22));
    e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true);
    e.setUint32(12, size, true); e.setUint32(16, off, true);
    const all = parts.concat(central, [new Uint8Array(e.buffer)]);
    const out = new Uint8Array(all.reduce((a, x) => a + x.length, 0));
    let at = 0;
    for (const x of all) { out.set(x, at); at += x.length; }
    return out;
  }

  // ---------- what a finished subagent left running ----------
  // A subagent can end its turn ("waiting for the tests") while commands it started in the background still run:
  // Claude Code then marks it finished, and nothing in its transcript will say when they end. `openBg(text)` lists
  // the commands and watchers a transcript started and never saw end (no <task-notification>, no TaskStop);
  // `bgRunning` then counts the ones still going at `now`: not exited (`exited(o)` reads the output file: true,
  // false, or null when it can't tell), a watcher not past its timeout, and nothing older than BG_STALE (a
  // Claude Code that quit takes its commands with it, and writes no exit line).
  const BG_STALE = 6 * 3600e3;
  const BG_HINT = /run_in_background|"name":"Monitor"|backgroundTaskId|"taskId"|task-notification|TaskStop|KillShell/;
  function openBg(text) {
    const bg = new Map();
    const byTask = (id) => { for (const e of bg.values()) if (e.task === id) return e; return null; };
    for (const l of String(text || '').split('\n')) {
      if (!BG_HINT.test(l)) continue; // most lines can't matter: skip parsing them
      for (const ev of convert(l, true, () => '')) {
        if (ev.k === 'tool' && ev.bg) bg.set(ev.id, { task: '', sid: '', monitor: ev.bg.monitor, at: Date.parse(ev.ts) || 0, ttl: ev.bg.ttl || 0 });
        else if (ev.k === 'result' && ev.task && bg.has(ev.id)) {
          const e = bg.get(ev.id);
          e.task = ev.task;
          e.sid = ((ev.out || '').match(/([\w-]+)[\\/]tasks[\\/][\w-]+\.output$/) || [])[1] || ''; // the output folder's session
        } else if (ev.k === 'task' && ev.taskId && ev.status) { const e = byTask(ev.taskId); if (e) e.ended = true; }
        else if (ev.k === 'tool' && ev.stop) { const e = byTask(ev.stop); if (e) e.ended = true; }
      }
    }
    return [...bg.values()].filter((e) => e.task && !e.ended).map(({ task, sid, monitor, at, ttl }) => ({ task, sid, monitor, at, ttl }));
  }
  async function bgRunning(open, now, exited) {
    let n = 0;
    for (const o of open) {
      if (now - o.at > BG_STALE || (o.ttl && now - o.at > o.ttl)) continue;
      if ((await exited(o)) !== true) n++;
    }
    return n;
  }
  // Claude Code appends this line to a background command's output file when the command ends
  const exitedText = (text) => /\[exited with code -?\d+\]\s*$/.test(String(text || ''));

  // The files a shell command touches, for the Background view: `> f`, `>> f`, `tee f` write; `< f` and the file
  // arguments of tail / cat / grep & co read; any other path is only mentioned. A heuristic on the command text
  // (no shell parsing): anything held in a variable is missed, /dev/* is left out.
  const READ_VERBS = new Set(['tail', 'cat', 'head', 'less', 'more', 'grep', 'egrep', 'rg', 'wc', 'sort', 'jq', 'diff', 'source', 'sed', 'awk']);
  const PATH_RE = /(>>?|&>>?|\btee(?:\s+-a)?\s+|<)?[ \t]*((?:~|\.{1,2})?\/[^\s"'`;|&<>()$,]+)/g;
  function cmdPaths(cmd) {
    const found = new Map();
    for (const seg of String(cmd || '').split(/[|;&\n]+/)) {
      const words = seg.trim().split(/\s+/).filter((w) => !/^\w+=/.test(w));
      const reads = READ_VERBS.has((words[0] || '').replace(/^.*\//, ''));
      for (const m of seg.matchAll(PATH_RE)) {
        const path = m[2].replace(/[.:]+$/, '');
        if (path.length < 2 || path.startsWith('/dev/')) continue;
        const mode = m[1] ? (m[1] === '<' ? 'r' : 'w') : reads ? 'r' : '';
        const old = found.get(path);
        if (!old || (mode === 'w' && old !== 'w') || (mode === 'r' && !old)) found.set(path, mode);
      }
    }
    return [...found].map(([path, mode]) => ({ path, mode }));
  }

  // Where a session's background-command output files are, inside a folder the user connected: that folder may be
  // /tmp, /tmp/claude-<uid> or one project's folder in there (all of them hold <session>/tasks). `root` is a
  // FileSystemDirectoryHandle-like object (getDirectoryHandle, entries, name). Returns the tasks folder or null.
  async function locateTasks(root, sid) {
    const sub = async (h, name) => { try { return await h.getDirectoryHandle(name); } catch (e) { return null; } };
    const tasksOf = async (h) => { const s = await sub(h, sid); return s ? sub(s, 'tasks') : null; };
    async function* dirs(h) { for await (const [n, x] of h.entries()) if (x.kind === 'directory') yield [n, x]; }
    let d = await tasksOf(root);
    if (d) return d;
    const inUid = /^claude-/.test(root.name || '');
    for await (const [n, x] of dirs(root)) {
      if (inUid || !/^claude-/.test(n)) { d = inUid ? await tasksOf(x) : null; if (d) return d; continue; }
      for await (const [, p] of dirs(x)) { d = await tasksOf(p); if (d) return d; }
    }
    return null;
  }

  // ---------- what the optional hook and statusline tap leave in ~/.ccpreview ----------
  // The question or plan a session waits on, or null: only a known tool, and stale after 12h (a hook that never got
  // its clearing event). Shared by the server and the hosted page, which both read the same files.
  const PENDING_TOOLS = /^(AskUserQuestion|ExitPlanMode)$/;
  function parsePending(p, now) {
    if (!p || !Number.isFinite(p.at) || now - p.at > 12 * 3600e3 || !PENDING_TOOLS.test(p.tool)) return null;
    return { tool: p.tool, id: String(p.id || ''), input: p.input || {}, at: p.at };
  }
  // Plan usage as recorded by the statusline tap. Only numbers go out; null when nothing usable was recorded.
  function parseUsage(u) {
    const win = (w) => (w && Number.isFinite(w.pct) ? { pct: Math.max(0, Math.min(100, w.pct)), resets_at: Number.isFinite(w.resets_at) ? w.resets_at : 0 } : null);
    const out = { five_hour: win(u && u.five_hour), seven_day: win(u && u.seven_day), ts: u && Number.isFinite(u.ts) ? u.ts : 0 };
    return out.five_hour || out.seven_day ? out : null;
  }

  // ---------- session metadata (title, first prompt, cwd, turn state), updated incrementally ----------
  const emptyMeta = () => ({ offset: 0, title: '', custom: false, prompt: '', cwd: '', state: '', reply: '' });

  function scanLine(m, l) {
    // turn state for notifications: working -> idle (turn ended) or asking (waiting on you)
    if (!l.startsWith('{"type":"api-request') && !l.startsWith('{"type":"file-history')) {
      if (l.includes('"subtype":"stop_hook_summary"') || l.includes('"subtype":"turn_duration"')) m.state = 'idle';
      else if (l.includes('"type":"user","message"') && !l.includes('"isSidechain":true')) m.state = 'working';
      else if (l.includes('"type":"tool_use"') && !l.includes('"isSidechain":true') &&
               (l.includes('"name":"AskUserQuestion"') || l.includes('"name":"ExitPlanMode"'))) m.state = 'asking';
    }
    // Claude's last words in the main thread, on one short line (the sidebar's hover card)
    if (l.length < 300000 && l.includes('"type":"assistant"') && l.includes('"type":"text"') && !l.includes('"isSidechain":true')) {
      try {
        const o = JSON.parse(l);
        const txt = o.type === 'assistant' && o.message ? plainText(textOf(o.message.content), 200) : '';
        if (txt) m.reply = txt;
      } catch (e) { /* partial or odd line */ }
      return;
    }
    if (l.length < 4000 && (l.includes('"type":"ai-title"') || l.includes('"type":"custom-title"'))) {
      try {
        const o = JSON.parse(l);
        if (o.customTitle) { m.title = o.customTitle; m.custom = true; }
        else if (o.aiTitle && !m.custom) m.title = o.aiTitle;
      } catch (e) { /* partial or odd line */ }
      return;
    }
    if (!m.cwd) {
      const c = l.match(/"cwd":"((?:[^"\\]|\\.)*)"/);
      if (c) { try { m.cwd = JSON.parse(`"${c[1]}"`); } catch (e) { /* ignore */ } }
    }
    if (!m.prompt && l.length < 300000 && l.includes('"type":"user"') && !l.includes('"isMeta":true') &&
        !l.includes('"tool_use_id"') && !l.includes('"isSidechain":true')) {
      try {
        const t = dropImageMarks(cleanPrompt(textOf(JSON.parse(l).message.content)));
        if (t && !t.startsWith('<')) m.prompt = t.split('\n')[0].slice(0, 120);
      } catch (e) { /* ignore */ }
    }
  }

  const yieldNow = () => new Promise((r) => setTimeout(r, 0));

  async function scanLines(m, lines) {
    for (let i = 0; i < lines.length; i++) {
      if (i % 2000 === 1999) await yieldNow(); // keep the page / server responsive on huge files
      scanLine(m, lines[i]);
    }
  }

  // The complete lines at the start and at the end of a big file, given its first and last bytes and its size,
  // plus the offset right after the last complete line (where an incremental read can pick up). A tail that
  // holds no line break can't be split safely: null, and the caller reads the whole file.
  function edgeLines(head, tail, size) {
    const nl = tail.indexOf(10);
    if (nl < 0) return null; // the first tail line is a fragment, dropped: it may start before the window
    const decoder = new TextDecoder();
    const t = splitLines(tail.subarray(nl + 1), decoder);
    const lines = splitLines(head, decoder).lines.concat(t.lines);
    return lines.length ? { lines, offset: size - tail.length + nl + 1 + t.used } : null;
  }

  async function updateMeta(adapter, cache, ref) {
    const key = `${ref.dir}/${ref.id}`;
    let m = cache.get(key);
    if (!m) {
      cache.set(key, (m = emptyMeta()));
      // first sight of a big transcript: its start (first prompt, folder) and end (title, state) are enough
      const e = adapter.readEdges ? await adapter.readEdges(ref, EDGE_BYTES) : null;
      if (e) {
        await scanLines(m, e.lines);
        m.offset = e.offset;
        if (m.title || m.prompt) return m;
        Object.assign(m, emptyMeta()); // nothing to show in the edges: read the whole file below
      }
    }
    const r = await adapter.readLines(ref, m.offset);
    if (r.reset) Object.assign(m, emptyMeta());
    m.offset = r.offset;
    await scanLines(m, r.lines);
    return m;
  }

  // map with at most `limit` calls in flight; results keep the input order
  async function mapLimit(items, limit, fn) {
    const out = new Array(items.length);
    let next = 0;
    const worker = async () => {
      while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return out;
  }

  // The meta cache as plain data (to keep it between page loads) and back. Anything that doesn't look
  // exactly right is dropped, and a cache from another META_V is ignored: it is only a speed-up.
  const packMeta = (cache) => ({ v: META_V, entries: [...cache] });
  function unpackMeta(cache, data) {
    if (!data || data.v !== META_V || !Array.isArray(data.entries)) return 0;
    let n = 0;
    for (const e of data.entries) {
      const m = Array.isArray(e) && typeof e[0] === 'string' ? e[1] : null;
      if (!m || !Number.isSafeInteger(m.offset) || m.offset < 0 || typeof m.custom !== 'boolean' ||
          ['title', 'prompt', 'cwd', 'state'].some((k) => typeof m[k] !== 'string')) continue;
      cache.set(e[0], { offset: m.offset, title: m.title, custom: m.custom, prompt: m.prompt, cwd: m.cwd, state: m.state, reply: typeof m.reply === 'string' ? m.reply : '' });
      n++;
    }
    return n;
  }

  const basename = (p) => String(p).replace(/[\\/]+$/, '').split(/[\\/]/).pop();

  // The session list, newest project first. `more`: project folders to list in full ('*' = all);
  // the others get their latest PER_PROJECT sessions.
  // `onProgress(projects)` is called with the list so far each time another project is done (newest first),
  // so a first load can show something before the whole scan ends.
  async function listSessions(adapter, cache, more, onProgress) {
    more = more instanceof Set ? more : new Set(more || []);
    // directory listings first (cheap), so projects can then be scanned newest first
    const listed = (await mapLimit(await adapter.listProjects(), META_CONCURRENCY, async (dir) => ({
      dir, files: (await adapter.listSessionFiles(dir)).sort((a, b) => b.mtime - a.mtime),
    }))).filter((x) => x.files.length);
    listed.sort((a, b) => b.files[0].mtime - a.files[0].mtime);
    const projects = [];
    for (const { dir, files } of listed) {
      const rows = await mapLimit(more.has('*') || more.has(dir) ? files : files.slice(0, PER_PROJECT), META_CONCURRENCY, async (f) => {
        const m = await updateMeta(adapter, cache, { dir, id: f.id });
        if (!(m.title || m.prompt)) return null; // nothing typed yet
        const agents = (await adapter.listSubagents(dir, f.id)).map((a) => ({
          id: a.id, mtime: a.mtime, born: a.born,
          description: (a.info && a.info.description) || '', type: (a.info && a.info.agentType) || '',
          model: (a.info && a.info.model) || '', toolUseId: (a.info && a.info.toolUseId) || '', finished: !!(a.info && a.info.finished),
          worktree: (a.info && a.info.worktreePath) || '', worktreeBranch: (a.info && a.info.worktreeBranch) || '',
          background: !!(a.info && a.info.requestShape === 'background'),
          bgRunning: a.bgRunning || 0, // background commands it left running after it finished (see openBg)
        })).sort((a, b) => a.born - b.born);
        const active = Math.max(f.mtime, ...agents.map((a) => a.mtime));
        return { id: f.id, mtime: f.mtime, size: f.size, active, title: m.title || m.prompt, cwd: m.cwd, agents, state: m.state || 'idle', reply: m.reply || '' };
      });
      const sessions = rows.filter(Boolean);
      if (!sessions.length) continue;
      const cwd = (sessions.find((s) => s.cwd) || {}).cwd || dir;
      const wt = dir.split('-claude-worktrees-')[1]; // sessions started inside a git worktree
      projects.push({ dir, cwd, name: basename(cwd) + (wt ? ` · ${wt}` : ''), mtime: files[0].mtime, total: files.length, sessions });
      if (onProgress) onProgress(projects.slice());
    }
    projects.sort((a, b) => b.mtime - a.mtime);
    return projects;
  }

  // Split a byte chunk into complete UTF-8 lines; returns the lines and how many bytes they used.
  function splitLines(bytes, decoder) {
    const lines = [];
    let start = 0;
    for (let i = 0; i < bytes.length; i++) {
      if (bytes[i] === 10) {
        if (i > start) lines.push(decoder.decode(bytes.subarray(start, i)));
        start = i + 1;
      }
    }
    return { lines, used: start };
  }

  // Valid path parts (folder / session / subagent ids) — never let a "../" through.
  const SAFE_DIR = /^[\w.-]+$/;
  const SAFE_ID = /^[\w-]+$/;
  const safeDir = (d) => typeof d === 'string' && SAFE_DIR.test(d) && !d.startsWith('.');
  const safeId = (d) => typeof d === 'string' && SAFE_ID.test(d);

  // The question the optional hook reports as waiting is already on screen when the transcript
  // holds the same AskUserQuestion call unanswered (newer Claude Code writes it before you answer).
  // A plan waiting for approval keeps its own card: the transcript only lists it as a tool call.
  const pendingInTranscript = (p, unanswered) => !!(p && p.tool === 'AskUserQuestion' && p.id && unanswered.has(p.id));

  // Paragraph direction from what most of the text is written in, ignoring links and code.
  // dir="auto" only looks at the first strong character, so "https://… then an Arabic sentence"
  // rendered left-to-right. Returns "rtl", "ltr" or "auto" (no letters at all).
  const textDir = (src) => {
    const t = String(src || '').replace(/`[^`]*`/g, ' ').replace(/https?:\/\/\S+/g, ' ').replace(/[\w.-]+\/[\w./-]+/g, ' ');
    // Compare letters: a sentence built around English phrases with a few Arabic connectives is an English
    // paragraph (about 35-40% Arabic letters), while real Arabic prose with English terms sits at 65% or more.
    const ar = (t.match(/[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFC]+/g) || []).join('').length;
    const la = (t.match(/[A-Za-z\u00C0-\u024F]+/g) || []).join('').length;
    if (!ar && !la) return 'auto';
    return ar >= la * 0.8 ? 'rtl' : 'ltr';
  };

  // Per-line directions for the text of a <pre>, or null when the block is code / English and stays
  // left-to-right. A block that is mostly Arabic (a post draft, a message to copy) reads right-to-left:
  // a line with any Arabic stays right-to-left (a few English words don't flip it), a line of only Latin
  // text (a command, a URL) goes left-to-right, and blank or symbol-only lines follow the block.
  const AR_LETTER = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFC]/;
  const preDirs = (text) => {
    const lines = String(text).split('\n');
    if (textDir(lines.join(' ')) !== 'rtl') return null;
    return lines.map((l) => (AR_LETTER.test(l) || !/[A-Za-z]/.test(l) ? 'rtl' : 'ltr'));
  };

  // Markdown -> one plain line of at most max chars (cut on a word boundary), for the summary card.
  function plainText(md, max = 200) {
    let s = String(md == null ? '' : md)
      .replace(/^\s*```.*$/gm, ' ')
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/`([^`]*)`/g, '$1')
      .replace(/\*{1,3}(?=\S)([^*\n]*?\S)\*{1,3}/g, '$1')
      .replace(/(^|[\s(])_{1,2}([^_\n]+?)_{1,2}(?=[\s).,;:!?]|$)/g, '$1$2')
      .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+[.)])\s+/gm, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/[|]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (s.length > max) {
      const cut = s.slice(0, max);
      const sp = cut.lastIndexOf(' ');
      s = (sp > max / 2 ? cut.slice(0, sp) : cut).trimEnd() + '\u2026';
    }
    return s;
  }

  // Simple view: the tool calls of one turn as counts a non-developer can read ("read 3 files, ran a
  // command"). Files are counted once per path; anything else counts calls. Order is fixed so the
  // sentence reads the same way every turn. Item: { k, n }.
  const DIGEST_ORDER = ['read', 'search', 'edit', 'create', 'run', 'web', 'browser', 'agent', 'plan', 'ask', 'other'];
  function toolKind(name) {
    name = String(name || '');
    if (/^(Read|NotebookRead|LS)$/.test(name)) return 'read';
    if (/^(Grep|Glob|ToolSearch)$/.test(name)) return 'search';
    if (/^(Edit|MultiEdit|NotebookEdit)$/.test(name)) return 'edit';
    if (name === 'Write') return 'create';
    if (/^(Bash|BashOutput|PowerShell|Monitor|KillShell|TaskStop)$/.test(name)) return 'run';
    if (/^(WebSearch|WebFetch)$/.test(name)) return 'web';
    if (/^mcp__.*(chrome|browser|playwright|puppeteer)/i.test(name)) return 'browser';
    if (/^(Task|Agent)$/.test(name)) return 'agent';
    if (/^(TodoWrite|ExitPlanMode|EnterPlanMode|TaskCreate|TaskUpdate)$/.test(name)) return 'plan';
    if (name === 'AskUserQuestion') return 'ask';
    return 'other';
  }
  function toolDigest(tools) {
    const seen = new Map(); // kind -> Set of keys
    for (const ev of tools || []) {
      if (!ev || ev.k !== 'tool') continue;
      const kind = toolKind(ev.name);
      const file = ev.diff ? ev.diff.file : kind === 'read' ? ev.sum : '';
      if (!seen.has(kind)) seen.set(kind, new Set());
      seen.get(kind).add(file && (kind === 'read' || kind === 'edit' || kind === 'create') ? 'f:' + file : 'id:' + (ev.id || seen.get(kind).size));
    }
    return DIGEST_ORDER.filter((k) => seen.has(k)).map((k) => ({ k, n: seen.get(k).size }));
  }

  // First-visit tips: where a popover (pop = {w,h}) goes next to the target's rect inside the window (view = {w,h}).
  // beside = left or right of the target (toward the main area first), otherwise below it (above when that has no room).
  // `arrow` is how far along the popover's edge the target's middle is, so the arrow points at it.
  function tipPlacement({ rect, pop, view, rtl, beside, gap = 12, margin = 8 }) {
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(v, hi));
    const cx = (rect.left + rect.right) / 2, cy = (rect.top + rect.bottom) / 2;
    if (beside) {
      const roomRight = view.w - margin - (rect.right + gap) >= pop.w;
      const roomLeft = rect.left - gap - margin >= pop.w;
      const right = rtl ? !roomLeft && roomRight : roomRight || !roomLeft;
      const top = clamp(cy - pop.h / 2, margin, Math.max(margin, view.h - pop.h - margin));
      return { side: right ? 'right' : 'left', left: right ? rect.right + gap : rect.left - gap - pop.w, top, arrow: clamp(cy - top, 14, pop.h - 14) };
    }
    const below = rect.bottom + gap + pop.h <= view.h - margin || rect.top - gap - pop.h < margin;
    const left = clamp(cx - pop.w / 2, margin, Math.max(margin, view.w - pop.w - margin));
    return { side: below ? 'below' : 'above', left, top: below ? rect.bottom + gap : rect.top - gap - pop.h, arrow: clamp(cx - left, 14, pop.w - 14) };
  }

  // ---------- in-page tabs ----------
  // The last `max` closed tabs (each an array of pane keys), newest last. Returns a new array; a tab with nothing in it is not kept.
  function pushClosed(stack, keys, max = 10) {
    if (!Array.isArray(keys) || !keys.length) return stack;
    return [...stack, keys].slice(-max);
  }
  // Alt+Shift+arrow: +1 next tab, -1 previous, 0 not ours. The arrow that points the way the tabs run goes forward.
  function tabStep(key, rtl) {
    if (key !== 'ArrowLeft' && key !== 'ArrowRight') return 0;
    return (key === 'ArrowRight') !== !!rtl ? 1 : -1;
  }
  // A key event that switches tabs: a plain Left / Right, or Alt+Shift with one. Same answer as tabStep; 0 for any other chord.
  function tabArrowStep(e, rtl) {
    if (e.ctrlKey || e.metaKey || e.altKey !== e.shiftKey) return 0;
    return tabStep(e.key, rtl);
  }
  // which tabs "Close other tabs" / "Close tabs to the end" close, as indexes
  function tabsToClose(n, i, mode) {
    return Array.from({ length: n }, (_, k) => k).filter((k) => (mode === 'others' ? k !== i : k > i));
  }
  // What a tab calls itself: its title; a session that is gone and was never titled says so instead of showing its id.
  function tabLabel({ title, gone }, fb) {
    return { text: title || (gone ? fb.missing : fb.session), muted: !!gone };
  }
  // The new-tab screen: with a query, every session whose title matches (newest first); without, the sessions that are
  // live or waiting for you (waiting first) and the `n` most recent of the others. Rows are { p, s }.
  function emptyPicks(list, q, isLive, n = 8) {
    const at = ({ s }) => s.active || s.mtime || 0;
    const rows = (list || []).flatMap((p) => (p.sessions || []).map((s) => ({ p, s }))).sort((a, b) => at(b) - at(a));
    q = String(q || '').trim().toLowerCase();
    if (q) return { found: rows.filter(({ s }) => String(s.title || '').toLowerCase().includes(q)), live: [], recent: [] };
    const hot = rows.filter(({ s }) => s.state === 'asking' || isLive(s));
    hot.sort((a, b) => (b.s.state === 'asking') - (a.s.state === 'asking'));
    return { found: null, live: hot, recent: rows.filter((r) => !hot.includes(r)).slice(0, n) };
  }

  // Is a session's subagent list open in the sidebar? What you closed stays closed; what you opened, a subagent shown in a pane, or a live subagent keeps it open.
  function agentsOpenState({ closed, open, shownInPane, live }) {
    if (closed) return false;
    return !!(open || shownInPane || live);
  }

  // ---------- sidebar: subagent rows ----------
  // Running subagents first (newest first), then the rest, newest first. Returns a new list.
  function orderAgents(agents, isRunning) {
    return [...agents].sort((a, b) => (isRunning(b) - isRunning(a)) || (b.mtime - a.mtime));
  }
  // Which of the ordered subagents to draw: every running one, and at most `max` of the others until the list is expanded.
  // can = there is something to fold or unfold (a "Show all" / "Show fewer" button); hidden = how many are left out now.
  function visibleAgents(ordered, isRunning, expanded, max = 5) {
    const idle = ordered.filter((a) => !isRunning(a)).length;
    const can = idle > max;
    if (expanded || !can) return { rows: ordered, hidden: 0, can };
    let n = 0;
    return { rows: ordered.filter((a) => isRunning(a) || ++n <= max), hidden: idle - max, can };
  }
  // "33m", "5h", "3d": the unit and the number, so each language writes it its own way. A clock a little ahead counts as now.
  function shortAgo(ms, now = Date.now()) {
    const s = (now - ms) / 1000;
    if (s < 60) return { u: 'now', n: 0 };
    if (s < 3600) return { u: 'm', n: Math.floor(s / 60) };
    if (s < 86400) return { u: 'h', n: Math.floor(s / 3600) };
    return { u: 'd', n: Math.floor(s / 86400) };
  }

  // ---------- quick switcher, sidebar keyboard, shortcuts sheet ----------
  // For matching: lower case, no Arabic vowel marks or tatweel, one alef and one ya, so "اصلاح" finds "إصلاح".
  function norm(s) {
    return String(s || '').toLowerCase().replace(/[\u064B-\u065F\u0670\u0640]/g, '').replace(/[\u0622\u0623\u0625]/g, '\u0627').replace(/\u0649/g, '\u064A');
  }
  // The quick switcher. No query: the same picks as the new-tab screen. A query: every session AND subagent whose title
  // (or project name) has all the words, in any order. A title that starts with a word ranks above one that only contains
  // it, then the newest. Rows are { p, s, a } (a is the subagent, or null).
  function switcherRank(list, q, isLive, n = 40) {
    const words = norm(q).split(/\s+/).filter(Boolean);
    if (!words.length) return emptyPicks(list, '', isLive);
    const rows = [];
    (list || []).forEach((p) => (p.sessions || []).forEach((s) => {
      rows.push({ p, s, a: null, title: s.title, at: s.active || s.mtime || 0, bonus: 0.1 });
      (s.agents || []).forEach((a) => rows.push({ p, s, a, title: a.description || 'subagent', extra: [a.type, a.model].join(' '), at: a.mtime || 0, bonus: 0 }));
    }));
    const out = [];
    rows.forEach((r) => {
      const title = norm(r.title), other = norm(`${r.p.name} ${r.extra || ''}`), tw = title.split(/[\s\-_/.:]+/);
      let score = r.bonus;
      for (const w of words) {
        if (title.startsWith(w)) score += 4;
        else if (tw.some((x) => x.startsWith(w))) score += 3;
        else if (title.includes(w)) score += 2;
        else if (other.includes(w)) score += 1;
        else return;
      }
      out.push({ p: r.p, s: r.s, a: r.a, score, at: r.at });
    });
    out.sort((x, y) => (y.score - x.score) || (y.at - x.at));
    return { found: out.slice(0, n).map(({ p, s, a }) => ({ p, s, a })), live: [], recent: [] };
  }
  // Up / Down / Home / End between n rows: the new index, or -1 when the key is not a movement key.
  function moveIndex(n, i, key) {
    if (!n) return -1;
    if (key === 'Home') return 0;
    if (key === 'End') return n - 1;
    if (key === 'ArrowDown') return Math.min(n - 1, i + 1);
    if (key === 'ArrowUp') return Math.max(0, i - 1);
    return -1;
  }
  // Alt+Shift+Up / Down: the row before / after the current one (d = -1 / 1), stopping at the ends. No current row (i = -1): Down starts at the top, Up at the bottom.
  function stepIndex(n, i, d) {
    if (!n) return -1;
    if (i < 0) return d > 0 ? 0 : n - 1;
    return Math.max(0, Math.min(n - 1, i + d));
  }
  // Left / Right on a group: the arrow toward the end of the line opens it, the other closes it (mirrored in RTL).
  function treeKey(key, rtl) {
    if (key !== 'ArrowLeft' && key !== 'ArrowRight') return '';
    return (key === 'ArrowRight') !== !!rtl ? 'expand' : 'collapse';
  }
  // The shortcuts sheet's search: groups [{ k, title, rows: [{ keys: [[...], ...], label }] }] cut down to the rows whose label or keys contain every word typed.
  function filterShortcuts(groups, q) {
    const words = norm(q).split(/\s+/).filter(Boolean);
    if (!words.length) return groups;
    return groups.map((g) => ({ ...g, rows: g.rows.filter((r) => {
      const hay = norm(`${r.label} ${r.keys.map((c) => c.join(' ')).join(' ')}`);
      return words.every((w) => hay.includes(w));
    }) })).filter((g) => g.rows.length);
  }

  // Where an opened session goes: 'focus' (it is already open somewhere: go there), 'here' (the active pane is empty, or Shift: replace it),
  // 'beside' (Ctrl: a new column), 'newTab' (the default: never in place of another session), 'full' (a new tab is wanted but there is no room).
  function openDecision({ shownIn, activeEmpty, tabsCount, max, mods = {} }) {
    if (shownIn) return 'focus';
    if (activeEmpty) return 'here';
    if (mods.beside) return 'beside';
    if (mods.here) return 'here';
    return tabsCount >= max ? 'full' : 'newTab';
  }
  // The tab to close to make room: the one used longest ago (`used` = a time per tab), never the current one; -1 when there is no other.
  // the tab used most recently other than this one (the backtick key flips between the two), -1 when there is none
  function lastUsedTab(used, cur) {
    let best = -1;
    used.forEach((u, i) => { if (i !== cur && (best < 0 || u > used[best])) best = i; });
    return best;
  }
  // A back / forward list of visited tabs, like a browser's (the mouse's side buttons). A new visit drops the forward part.
  function histVisit(h, item, max = 50) {
    if (h.list[h.pos] === item) return h;
    const list = [...h.list.slice(0, h.pos + 1), item].slice(-max);
    return { list, pos: list.length - 1 };
  }
  // one step back (-1) or forward (+1), skipping tabs that were closed; null when there is nowhere to go
  function histStep(h, d, alive) {
    let p = h.pos + d;
    while (p >= 0 && p < h.list.length && !alive(h.list[p])) p += d;
    return p < 0 || p >= h.list.length ? null : { list: h.list, pos: p };
  }
  // the waiting session after the current one, round the list; the first when you are not on one; null when none waits
  function nextWaiting(list, cur) {
    if (!list.length) return null;
    const i = list.indexOf(cur);
    return list[(i + 1) % list.length];
  }
  // The mouse wheel over the tab bar: [tabs to move, what is left over]. A wheel notch (about 100) is one tab;
  // a trackpad's small moves add up to the same.
  function wheelSteps(acc, delta, notch = 60) {
    acc += delta;
    if (Math.abs(acc) < notch) return [0, acc];
    return [Math.sign(acc), 0];
  }
  function oldestTab(used, cur) {
    let best = -1;
    used.forEach((u, i) => { if (i !== cur && (best < 0 || u < used[best])) best = i; });
    return best;
  }

  return {
    PER_PROJECT, EDGE_BYTES, META_CONCURRENCY, META_V, convert, toolEvent, toolSummary, toolLabel, cleanOutput, clipMid, textOf, cleanPrompt, stripReminders,
    updateMeta, listSessions, cmdPaths, locateTasks, openBg, bgRunning, exitedText, BG_STALE, parsePending, parseUsage, edgeLines, mapLimit, packMeta, unpackMeta, splitLines, safeDir, safeId, basename, pendingInTranscript, textDir, preDirs,
    imageState, scanImages, mergeImages, crc32, zipStore, plainText, toolKind, toolDigest, tipPlacement, pushClosed, tabStep, tabArrowStep, tabsToClose, tabLabel, emptyPicks, agentsOpenState, orderAgents, visibleAgents, shortAgo,
    openDecision, oldestTab, lastUsedTab, histVisit, histStep, nextWaiting, wheelSteps, norm, switcherRank, moveIndex, stepIndex, treeKey, filterShortcuts,
  };
});
