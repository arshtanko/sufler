// Claude API calls: live hints (streamed), pre-call preparation and post-call debrief.
const fs = require('fs');
const crypto = require('crypto');
const Anthropic = require('@anthropic-ai/sdk');
const { toFile } = require('@anthropic-ai/sdk');
const store = require('./store');
const cc = require('./claudecode');

// Two ways to reach Claude: 'api' (Anthropic API key, pay per token) or
// 'claude-code' (the user's own `claude` CLI, billed to their Claude subscription).
const backendOf = (backend) => backend || store.getSettings().backend;

const MODELS = [
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5 — лучшее качество' },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5 — быстрее' },
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5 — самый быстрый' },
];

// Live requests pin one effort level: changing effort between requests would
// invalidate the cached briefing. Low effort keeps hints fast.
const LIVE_EFFORT = 'low';
const OFFLINE_EFFORT = 'medium';

let client = null;
let clientKey = null;

function getClient() {
  const key = store.anthropicKey();
  if (!client || key !== clientKey) {
    // Without a stored key the SDK falls back to ANTHROPIC_API_KEY or an `ant auth login` profile.
    client = key ? new Anthropic({ apiKey: key }) : new Anthropic();
    clientKey = key;
  }
  return client;
}

// Server-side refusal fallbacks exist for Opus 5.5 and Sonnet 5.5, not for Haiku 5.5.
function fallbackParams(model) {
  if (model === 'claude-haiku-5-5') return {};
  return { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' };
}

function cachedSystem(text) {
  return [{ type: 'text', text, cache_control: { type: 'ephemeral' } }];
}

function friendlyError(err) {
  if (err instanceof Anthropic.AuthenticationError) return 'Неверный ключ Anthropic — проверьте его в настройках.';
  if (err instanceof Anthropic.PermissionDeniedError) return 'У ключа Anthropic нет доступа к этой модели.';
  if (err instanceof Anthropic.NotFoundError) return 'Модель не найдена — выберите другую в настройках.';
  if (err instanceof Anthropic.RateLimitError) return 'Слишком много запросов к Claude, подождите немного.';
  if (err instanceof Anthropic.BadRequestError) return `Claude отклонил запрос: ${err.message}`;
  if (err instanceof Anthropic.APIConnectionError) return 'Нет связи с Claude — проверьте интернет.';
  if (err instanceof Anthropic.APIError) return `Ошибка Claude (${err.status}): ${err.message}`;
  if (err && /api key|apiKey|authentication/i.test(String(err.message))) {
    return 'Не задан ключ Anthropic — добавьте его в настройках.';
  }
  return err?.message || String(err);
}

function abortError() {
  const e = new Error('aborted');
  e.aborted = true;
  return e;
}

function streamViaClaudeCode({ model, effort, system, messages, onText, onRateLimit }) {
  let inner = null;
  let aborted = false;
  const done = (async () => {
    const bin = await cc.findClaude(store.getSettings().claudePath);
    if (!bin) throw new Error('Claude Code не найден. Установите его (claude.com/claude-code) или укажите путь в настройках.');
    if (aborted) throw abortError();
    const raw = messages[0].content;
    const content = typeof raw === 'string' ? [{ type: 'text', text: raw }] : raw;
    inner = cc.run({ bin, model, effort, system, content, onText, onRateLimit });
    const r = await inner.done;
    return { ...r, stopReason: 'end_turn' };
  })();
  return {
    done,
    abort: () => {
      aborted = true;
      inner?.abort();
    },
  };
}

/**
 * Stream a reply. Calls onText(delta) as text arrives; resolves with the full text.
 * Returns { done: Promise<{text, stopReason, usage}>, abort() }.
 */
function streamReply({ backend, model, effort, system, messages, maxTokens, onText, onRateLimit }) {
  if (backendOf(backend) === 'claude-code') {
    return streamViaClaudeCode({ model, effort, system, messages, onText, onRateLimit });
  }
  const stream = getClient().beta.messages.stream({
    model,
    max_tokens: maxTokens,
    system: cachedSystem(system),
    output_config: { effort },
    messages,
    ...fallbackParams(model),
  });
  stream.on('text', (delta) => onText(delta));

  const done = stream.finalMessage().then((msg) => {
    if (msg.stop_reason === 'refusal') {
      const e = new Error('Claude не стал отвечать на этот запрос. Переформулируйте вопрос.');
      e.refusal = true;
      throw e;
    }
    const text = msg.content
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('');
    return { text, stopReason: msg.stop_reason, usage: msg.usage, model: msg.model };
  });
  return { done, abort: () => stream.abort() };
}

// File ids belong to the API key's workspace, so they are remembered per key.
function keyFingerprint() {
  const key = store.anthropicKey() || 'default-credentials';
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);
}

async function fileIdFor(doc, full) {
  const client = getClient();
  const fp = keyFingerprint();
  let id = store.getFileId(doc.id, fp);
  if (id) {
    try {
      await client.files.retrieveMetadata(id);
      return id;
    } catch (err) {
      if (!(err instanceof Anthropic.NotFoundError)) return id; // transient: keep using it
      store.setFileId(doc.id, fp, null);
    }
  }
  const uploaded = await client.files.upload({
    file: await toFile(fs.createReadStream(full), doc.name, { type: doc.mediaType }),
  });
  store.setFileId(doc.id, fp, uploaded.id);
  return uploaded.id;
}

/**
 * Content blocks for the PDFs and images attached to a briefing. They open the first user
 * message and end with a cache breakpoint, so every hint reuses them from the prompt cache.
 * Files go through the Files API (uploaded once, referenced by id); if that fails, inline base64.
 */
async function attachmentBlocks(docs, backend) {
  const viaCli = backendOf(backend) === 'claude-code';
  const media = (docs || []).filter((d) => d.kind === 'pdf' || d.kind === 'image');
  const blocks = [];
  for (const doc of media) {
    const full = store.attachmentPath(doc);
    if (!full) continue;
    const inline = () => ({ type: 'base64', media_type: doc.mediaType, data: fs.readFileSync(full).toString('base64') });
    let source;
    if (viaCli) {
      source = inline(); // the Files API needs an API key; the CLI sends the bytes itself
    } else {
      try {
        source = { type: 'file', file_id: await fileIdFor(doc, full) };
      } catch {
        source = inline();
      }
    }
    if (doc.kind === 'pdf') {
      blocks.push({ type: 'document', source, title: doc.name });
    } else {
      blocks.push({ type: 'text', text: `Изображение «${doc.name}»:` });
      blocks.push({ type: 'image', source });
    }
  }
  if (!blocks.length) return [];
  // Claude Code places its own 1-hour cache breakpoints; a 5-minute one ahead of them is rejected.
  const cacheControl = viaCli ? { type: 'ephemeral', ttl: '1h' } : { type: 'ephemeral' };
  return [
    { type: 'text', text: 'Файлы, приложенные к брифингу:' },
    ...blocks,
    { type: 'text', text: 'Конец приложенных файлов.', cache_control: cacheControl },
  ];
}

/**
 * Write the cached briefing ahead of the first hint (max_tokens: 0 runs prefill only),
 * and re-send it while the conversation is quiet so the 5-minute cache entry stays warm.
 * Must match the live requests' model, effort, system prompt and attachments to hit the same entry.
 */
async function warmCache({ model, system, attachments = [] }) {
  try {
    const res = await getClient().beta.messages.create({
      model,
      max_tokens: 0,
      system: cachedSystem(system),
      output_config: { effort: LIVE_EFFORT },
      messages: [{ role: 'user', content: [...attachments, { type: 'text', text: 'warm-up' }] }],
    });
    return res.usage;
  } catch (err) {
    return { error: friendlyError(err) };
  }
}

const isAbort = (err) => err instanceof Anthropic.APIUserAbortError || Boolean(err?.aborted);

module.exports = {
  MODELS,
  LIVE_EFFORT,
  OFFLINE_EFFORT,
  streamReply,
  warmCache,
  attachmentBlocks,
  friendlyError,
  isAbort,
  claudeCodeStatus: () => cc.status(store.getSettings().claudePath),
};
