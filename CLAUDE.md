# Суфлёр — инструкция для агента

Electron-приложение для macOS: подсказывает в реальном времени, что ответить собеседнику, опираясь на брифинг, который пользователь собрал заранее (цель, кто собеседник, аргументы, файлы). Пользовательская документация — в `README.md`; здесь то, что нужно знать, чтобы менять код и ничего не сломать.

## Команды

```bash
npm install          # зависимости
npm run native       # собрать Core Audio помощник native/sufler-audiotap (нужен swiftc из Xcode CLT)
npm start            # запуск в dev; prestart сам соберёт помощник, если его нет
npm run smoke        # смоук-тест: рисует все экраны в /tmp/sufler-smoke-*.png и выходит
npm run dist         # .app через electron-builder (см. «Сборка» ниже — есть пробел)
```

Юнит-тестов нет. Проверка изменения: `npm run smoke` (смотреть PNG и вывод `[renderer error]`) + запуск руками. Для логики без Electron (library.js, prompts.js, files.js) удобно писать одноразовые node-скрипты во временной папке.

## Стек и соглашения

- Electron 45, Node 22, CommonJS, **без сборщика, без TypeScript, без фреймворков** в renderer. Не добавлять их.
- Модели и SDK: `@anthropic-ai/sdk`. Модели — `claude-opus-5-5` (по умолчанию), `claude-sonnet-5-5`, `claude-haiku-5-5` (`src/main/llm.js`, `MODELS`).
- Весь текст интерфейса и промптов, обращённый к пользователю, — **на русском**. Комментарии в коде — по-английски.
- Окна: `contextIsolation: true`, `nodeIntegration: false`. Renderer общается с main только через `src/preload.js`.
- Вывод модели в DOM — только через `src/renderer/md.js` (безопасный Markdown). Никакого `innerHTML` с сырым текстом модели или файлов.

## Архитектура

```
src/main/main.js        окна, IPC, горячие клавиши, живая сессия (live), итоги
src/main/llm.js         streamReply(): выбор бэкенда, кэш, вложения, fallback
src/main/claudecode.js  бэкенд «подписка»: запуск официального `claude -p`
src/main/prompts.js     системный промпт, типы разговоров, промпты подсказок/подготовки/итогов
src/main/stt.js         Deepgram live WebSocket (по каналу на говорящего)
src/main/systemaudio.js запуск native/sufler-audiotap, нарезка PCM, уровень громкости
src/main/files.js       импорт вложений (PDF, картинки, текст, DOCX/RTF…)
src/main/library.js     большие файлы: чанки, BM25-поиск, конспект map→reduce
src/main/store.js       JSON в userData, секреты через safeStorage
src/main/snapshot.js    смоук-тест (включается переменной SUFLER_SNAPSHOT)
src/preload.js          мост `window.api`
src/renderer/           index.html/app.js — главное окно; overlay.html/overlay.js — окно разговора; audio.js — захват звука
native/AudioTap.swift   Core Audio process tap → 16 кГц mono s16le в stdout
```

### IPC

- В main: `handle('ns:action', fn)` оборачивает ответ в `{ ok, data | error }`. В preload `call()` разворачивает его и бросает `Error` при `ok: false`.
- Новый канал = три места: `registerIpc()` в `main.js`, метод в `preload.js`, вызов `api.xxx()` в renderer.
- События main → окно: `toMain(ch, payload)` / `toOverlay(ch, payload)`; в renderer `api.on(ch, fn)` (возвращает функцию отписки).
- Аудио из renderer идёт `ipcRenderer.send('live:audio', speaker, chunk)` (не invoke).

### Живой разговор (поток данных)

1. Микрофон: `getUserMedia` → AudioWorklet (`audio.js`) → 16 кГц PCM16 → `live:audio` → Deepgram-канал `me`.
2. Собеседник: `systemaudio.js` запускает `native/sufler-audiotap`, PCM из stdout идёт в Deepgram-канал `them`. Если помощник упал — `live:tap-failed`, и overlay переключается на запасной `getDisplayMedia` (на macOS 26 он, скорее всего, тоже не заработает, см. ниже).
3. Deepgram (`nova-3`, `endpointing=300`, `utterance_end_ms=1200`) → `onTranscriptEvent` → реплика фиксируется по `speech_final`/`UtteranceEnd` → `live:line`.
4. `maybeAutoHint(line)`: автоподсказка, если включено «Авто», говорит `them`, в тексте есть `?`, ≥ 3 слов, не идёт ручной запрос другого типа, прошло ≥ 2,5 с с прошлой.
5. `runHint({ kind, question, auto })`: отменяет текущую подсказку, ждёт `attachmentsReady`, собирает вложения + `liveUserContent` (последние ~60k символов расшифровки, фрагменты из больших файлов через `library` BM25, снимок экрана для `kind: 'screen'`) → `llm.streamReply` с `effort: 'low'` → события `hint:start / hint:delta / hint:done / hint:error / hint:cancelled`.
6. `endLive()` останавливает всё (включая `tap.stop()`), сохраняет сессию; итоги — `generateSummary` с `effort: 'medium'`.

## Бэкенды Claude — важные правила

**`claude-code` (по умолчанию, подписка пользователя).** `claudecode.js` запускает установленный официальный `claude` с `-p --input-format stream-json --output-format stream-json --verbose --include-partial-messages --tools '' --strict-mcp-config --setting-sources '' --no-session-persistence --system-prompt-file …`.
- **Никогда** не читать, не копировать и не хранить OAuth-токены/учётные данные Claude, не ходить в API с ними напрямую, не модифицировать бинарник. Только запуск официального `claude`. Это условие правил Anthropic.
- Из окружения дочернего процесса вычищаются `ANTHROPIC_*` и `CLAUDE*` (кроме `CLAUDE_CONFIG_DIR`), иначе CLI может взять чужой ключ.
- Вложения идут inline base64 с `cache_control: { type: 'ephemeral', ttl: '1h' }`: Claude Code сам ставит 1h-брейкпоинты, и 5-минутный брейкпоинт перед ними даёт 400.
- Квота приходит событием `rate_limit_event` → `live:quota`.
- Режим подписки — только для личного использования. Не добавлять «вход через claude.ai» для раздачи приложения другим людям.

**`api` (ключ Anthropic).** Стриминг через `client.beta.messages.stream`; для Opus/Sonnet — `fallbacks: 'default'` + beta `server-side-fallback-2026-07-01` (для Haiku нельзя). PDF/картинки загружаются в Files API один раз, `file_id` кэшируется в `file-ids.json` по отпечатку ключа. Кэш промпта прогревается запросом с `max_tokens: 0` и обновляется каждые 270 с тишины.

Если меняешь параметры вызова модели — сверься со скиллом/документацией Claude API, не по памяти.

## Системный звук на macOS — не трогать без причины

- На macOS 26 + Electron 45 захват через Chromium (`getDisplayMedia` / `setDisplayMediaRequestHandler` с `audio: 'loopback'`) **не работает даже с выданными разрешениями**: «Timeout starting video source» / «Invalid capture constraints». Поэтому основной путь — свой помощник на Core Audio process tap (`native/AudioTap.swift`, macOS 14.2+).
- Протокол помощника: stdout — 16 кГц mono s16le; stderr — `ready <rate> <channels>` или `error <what> <status>`; SIGTERM корректно разбирает tap и aggregate device.
- Разрешение «Запись системного звука» macOS выдаёт **приложению, которое запустило процесс** (терминал при `npm start`). Из песочницы/инструмента агента помощник обычно пишет **тишину** — это не баг кода. Проверять захват нужно из обычного терминала пользователя.
- Собранный бинарник `native/sufler-audiotap` в git не хранится (`.gitignore`), собирается `npm run native`.

## Скрытие от демонстрации экрана

`overlayWin.setContentProtection(settings.hideFromScreenShare)` — скрыто только окно разговора (проверено на macOS 26: не видно ни в ScreenCaptureKit, ни в `screencapture`). Главное окно не скрывается.

## Файлы и большие документы

- PDF → нативный `document`; картинки JPEG/PNG/GIF/WebP → уменьшение до 2576 px; HEIC/TIFF/BMP → JPEG через `sips`; текст → UTF-8/cp1251; DOCX → mammoth; DOC/RTF/ODT → `textutil`. XLSX/PPTX отклоняются с советом экспортировать в PDF.
- «Библиотека» (`library.js`): текст > 160k символов, PDF > 100 страниц или > 20 МБ. Чанки ~1,5k символов с перекрытием 200 (длина перекрытия хранится в поле `overlap`), BM25 с упрощённым русским стеммингом, до 12k символов фрагментов на подсказку. Конспект — map→reduce через Claude; сканы режутся `pdf-lib` на части ≤ 80 страниц.

## Хранение данных

- `~/Library/Application Support/Суфлёр/` (имя берётся из `productName` в `package.json` — не переименовывать без миграции данных).
- Ключи (Anthropic, Deepgram) шифруются async API `safeStorage`, загружаются в память при старте (`loadSecrets` до создания окон). Никогда не логировать ключи и не класть их в репозиторий. Можно задать через `ANTHROPIC_API_KEY` / `DEEPGRAM_API_KEY`.

## Грабли, на которые уже наступали

- `const { api } = window` в renderer падает (свойство contextBridge не configurable) — использовать глобальный `api`.
- Асинхронный рендер экрана (например, `renderSettings` после `enumerateDevices`) должен проверять, что пользователь не ушёл на другой экран, прежде чем перерисовать.
- Electron ищет helper-приложения по имени исполняемого файла: не переименовывать `executableName` отдельно от helper'ов и не запускать бинарник из `.app` через symlink — будет FATAL «Unable to find helper app». Для запуска из терминала — скрипт-обёртка, не symlink.
- Попытка переноса в /Applications ломала запуск и путала LaunchServices (дубли bundle id в `dist/`). Если снова понадобится — делать отдельной задачей и проверять запуск собранного `.app`.

## Сборка .app — известный пробел

`systemaudio.js` в собранном приложении ищет помощник в `process.resourcesPath/bin/sufler-audiotap`, но `build` в `package.json` его туда пока не кладёт. Перед раздачей `.app` нужно добавить `extraResources` (`native/sufler-audiotap` → `bin/sufler-audiotap`), подписать бинарник и проверить захват звука в собранном приложении.

## Идеи на будущее (не сделано)

- Автоподсказка срабатывает только на `?` и ≥ 3 словах: «Расскажите о себе.» и «А зарплата?» не ловятся.
- Скрывать от демонстрации экрана и главное окно.
- Gemini как ещё один бэкенд — только через API-ключ AI Studio (подписку Google One / Antigravity в стороннем приложении использовать нельзя).
