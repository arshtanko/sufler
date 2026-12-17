// "Claude Code subscription" backend: runs the user's own, unmodified `claude` CLI in print mode,
// so requests count against the Claude plan they are signed in with (Pro / Max / …).
//
// The app never reads, stores or forwards Claude credentials: sign-in happens in Claude Code
// itself (`claude` → /login). Anthropic's terms allow this for the user's own use of the official
// binary; offering claude.ai login inside an app you distribute to others is not allowed —
// use the API-key backend for that.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const { app } = require('electron');

let cachedPath = null;

function candidates() {
  const home = os.homedir();
  const list = [
    path.join(home, '.local/bin/claude'),
    path.join(home, '.claude/local/claude'),
    '/opt/homebrew/bin/claude',
    '/usr/local/bin/claude',
  ];
  const nvm = path.join(home, '.nvm/versions/node');
  try {
    for (const v of fs.readdirSync(nvm).sort().reverse()) list.push(path.join(nvm, v, 'bin/claude'));
  } catch {
    /* no nvm */
  }
  return list;
}

const isExec = (p) => {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};

function fromLoginShell() {
  // Apps started from Finder don't inherit the terminal's PATH (nvm, Homebrew…), so ask the shell.
  const shell = process.env.SHELL || '/bin/zsh';
  return new Promise((resolve) =>
    execFile(shell, ['-ilc', 'command -v claude'], { timeout: 8000 }, (_err, out) => {
      const line = String(out || '')
        .split('\n')
        .map((s) => s.trim())
        .filter((s) => s.startsWith('/'))
        .pop();
      resolve(line && isExec(line) ? line : null);
    })
  );
}

async function findClaude(custom) {
  if (custom) return isExec(custom) ? custom : null;
  if (cachedPath && isExec(cachedPath)) return cachedPath;
  cachedPath = candidates().find(isExec) || (await fromLoginShell());
  return cachedPath;
}

// Child environment: drop anything that would switch the CLI to API-key billing or make it think
// it runs inside another Claude Code session (e.g. when Суфлёр is started from Claude's terminal).
function childEnv(bin) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^ANTHROPIC_/.test(k)) continue;
    if (/^CLAUDE/.test(k) && k !== 'CLAUDE_CONFIG_DIR') continue;
    env[k] = v;
  }
  const extra = [path.dirname(bin), '/opt/homebrew/bin', '/usr/local/bin'];
  env.PATH = [...extra, env.PATH || '/usr/bin:/bin'].join(':');
  return env;
}

function workDir() {
  // An empty folder, so no project CLAUDE.md or settings leak into the prompts.
  const d = path.join(app.getPath('userData'), 'claude-code');
  fs.mkdirSync(d, { recursive: true });
  return d;
}

async function status(custom) {
  const bin = await findClaude(custom);
  if (!bin) return { installed: false };
  return new Promise((resolve) =>
    execFile(bin, ['auth', 'status', '--json'], { env: childEnv(bin), cwd: workDir(), timeout: 15000 }, (err, out) => {
      let s = {};
      try {
        s = JSON.parse(String(out));
      } catch {
        /* not JSON */
      }
      resolve({
        installed: true,
        path: bin,
        loggedIn: Boolean(s.loggedIn),
        authMethod: s.authMethod || null,
        subscription: s.subscriptionType || s.planTier || null,
        error: !s.loggedIn && err ? err.message : null,
      });
    })
  );
}

function friendly(text) {
  const t = String(text || '');
  if (/log ?in|not logged|authenticat|invalid api key|oauth/i.test(t)) {
    return 'Claude Code не авторизован. Откройте терминал, выполните `claude` и войдите через /login.';
  }
  if (/usage limit|rate limit|limit reached|quota/i.test(t)) {
    return 'Квота Claude Code исчерпана — дождитесь сброса лимита или переключитесь на API-ключ в настройках.';
  }
  if (/model/i.test(t) && /(not (found|available)|access|invalid)/i.test(t)) {
    return 'Эта модель недоступна на вашем плане Claude — выберите другую в настройках.';
  }
  return `Claude Code: ${t.replace(/^API Error:\s*/, '').slice(0, 300)}`;
}

/**
 * One request = one short-lived `claude -p` process (no tools, no MCP, no settings, no saved session).
 * Content blocks go in over stream-json, so PDFs and images work like in the API.
 * Returns { done: Promise<{text, usage}>, abort() } — the same shape as llm.streamReply.
 */
function run({ bin, model, effort, system, content, onText, onRateLimit }) {
  const id = crypto.randomUUID();
  const dir = workDir();
  const sysFile = path.join(dir, `system-${id}.txt`);
  fs.writeFileSync(sysFile, system);

  const args = [
    '-p',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--model', model,
    '--effort', effort,
    '--tools', '',
    '--strict-mcp-config',
    '--setting-sources', '',
    '--no-session-persistence',
    '--system-prompt-file', sysFile,
  ];
  const child = spawn(bin, args, { cwd: dir, env: childEnv(bin), stdio: ['pipe', 'pipe', 'pipe'] });
  let aborted = false;
  let text = '';
  let stderr = '';
  let result = null;
  let buf = '';

  const done = new Promise((resolve, reject) => {
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.type === 'stream_event') {
          const ev = msg.event;
          if (ev?.type === 'content_block_delta' && ev.delta?.type === 'text_delta') {
            text += ev.delta.text;
            onText(ev.delta.text);
          }
        } else if (msg.type === 'rate_limit_event') {
          onRateLimit?.(msg.rate_limit_info);
        } else if (msg.type === 'result') {
          result = msg;
        }
      }
    });
    child.stderr.on('data', (d) => (stderr = (stderr + d.toString()).slice(-4000)));
    child.on('error', (err) => reject(new Error(`Не удалось запустить Claude Code: ${err.message}`)));
    child.on('close', (code) => {
      fs.rm(sysFile, { force: true }, () => {});
      if (aborted) {
        const e = new Error('aborted');
        e.aborted = true;
        return reject(e);
      }
      if (result && !result.is_error && result.subtype === 'success') {
        return resolve({ text: text || result.result || '', usage: result.usage, model });
      }
      const why = (result && (result.result || (result.errors || []).join('; ') || result.subtype)) || stderr || `код выхода ${code}`;
      reject(new Error(friendly(why)));
    });
  });

  child.stdin.on('error', () => {}); // process may exit before reading everything
  child.stdin.end(
    JSON.stringify({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, session_id: '' }) + '\n'
  );

  return {
    done,
    abort: () => {
      aborted = true;
      child.kill('SIGTERM');
    },
  };
}

module.exports = { findClaude, status, run };
