// Dev-only smoke test: `SUFLER_SNAPSHOT=/tmp/shot npm start`
// Uses a throwaway data folder, seeds a demo briefing, renders every screen to PNG and quits.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { app } = require('electron');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

module.exports = function snapshot(prefix, h) {
  app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'sufler-test-')));

  async function capture(win, name) {
    const img = await win.webContents.capturePage();
    fs.writeFileSync(`${prefix}-${name}.png`, img.toPNG());
    console.log('snapshot', name, img.getSize());
  }

  app.on('web-contents-created', (_e, wc) => {
    wc.on('console-message', (e) => {
      if (e.level === 'warning' || e.level === 'error') console.log(`[renderer ${e.level}] ${e.message} (${e.sourceId}:${e.lineNumber})`);
    });
  });

  app.whenReady().then(async () => {
    const store = require('./store');
    const brief = store.saveBrief({
      title: 'Собеседование: Senior Backend, Acme',
      type: 'interview',
      language: 'auto',
      goal: 'Пройти финальный этап и получить оффер от 450 тыс. ₽ на руки.',
      me: 'Backend-разработчик, 7 лет. Go, PostgreSQL, Kafka. В «Ромашке» перевёл биллинг на event sourcing: время закрытия месяца с 6 часов до 15 минут.',
      them: 'Acme — финтех, 300 человек. Интервью ведёт CTO Ирина и тимлид платёжной команды.',
      keyPoints: '- Опыт высоконагруженных платежей\n- Менторство двух джунов\n- Готов к on-call',
      questions: 'Как устроен on-call? Какие планы по миграции с монолита?',
      objections: '«Почему уходите?» → упёрся в потолок, хочу продуктовую команду.',
      docs: [
        { id: 'd1', name: 'Резюме_2026.pdf', text: 'x'.repeat(5400), chars: 5400 },
        { id: 'lib1', name: 'Регламент_платежей_Acme.pdf', kind: 'library', source: 'pdf', pages: 412, chars: 1_100_000, tokens: 343_750, chunkCount: 900, digestChars: 0 },
        { id: 'lib2', name: 'Архив_переписки.txt', kind: 'library', source: 'text', chars: 520_000, tokens: 162_500, chunkCount: 410, digestChars: 21_000 },
      ],
      prep: '## Вероятные вопросы ко мне\n1. **Расскажите о самом сложном проекте.** — Перевод биллинга на event sourcing: закрытие месяца с 6 часов до 15 минут.\n2. **Как вы обеспечиваете идемпотентность платежей?** — Ключ идемпотентности + outbox.\n\n## Первая фраза\nСпасибо, что нашли время — я подготовил пару вопросов о платёжной платформе.',
    });

    await wait(1200);
    const main = h.getMain();
    main.reload();
    await wait(1500);
    await capture(main, 'main');

    await main.webContents.executeJavaScript("document.querySelector('#open-settings').click()");
    for (let i = 0; i < 40; i++) {
      if (await main.webContents.executeJavaScript("Boolean(document.querySelector('.settings'))")) break;
      await wait(150);
    }
    await capture(main, 'settings');

    const start = Date.now() - 754_000;
    const sess = store.saveSession({
      title: brief.title,
      brief,
      startedAt: start,
      endedAt: Date.now(),
      lines: [
        { speaker: 'them', text: 'Расскажите, как вы обеспечивали идемпотентность в биллинге?', at: start + 60_000 },
        { speaker: 'me', text: 'Мы использовали ключ идемпотентности и паттерн outbox.', at: start + 75_000 },
      ],
      hints: [{ kind: 'hint', auto: true, at: start + 62_000, text: '**Ключ идемпотентности на каждый платёж + outbox.**\n- Дубли отсекались на уровне БД' }],
      summary: '## Коротко\nИнтервью прошло хорошо: обсудили биллинг и on-call.\n## Следующие шаги\n- Ирина пришлёт тестовое до пятницы',
    });
    await main.webContents.executeJavaScript(`openSession(${JSON.stringify(sess.id)})`);
    await wait(700);
    await capture(main, 'session');

    h.startLive(brief.id);
    await wait(1800);
    const ov = h.getOverlay();
    const t0 = Date.now() - 95_000;
    ov.webContents.send('live:stt-status', { speaker: 'me', status: 'live' });
    ov.webContents.send('live:stt-status', { speaker: 'them', status: 'live' });
    ov.webContents.send('live:line', { speaker: 'them', text: 'Добрый день! Расскажите немного о себе.', at: t0 });
    ov.webContents.send('live:line', { speaker: 'me', text: 'Здравствуйте, я бэкенд-разработчик, семь лет опыта.', at: t0 + 20_000 });
    ov.webContents.send('live:line', { speaker: 'them', text: 'А как вы решали проблему двойных списаний?', at: t0 + 80_000 });
    ov.webContents.send('live:interim', { speaker: 'them', text: 'и сколько было транзакций в секунду' });
    ov.webContents.send('hint:start', { id: 'h0', kind: 'recap', question: '', auto: false });
    ov.webContents.send('hint:done', { id: 'h0', text: '- Спросили о вашем опыте\n- Сейчас — про двойные списания' });
    ov.webContents.send('hint:start', { id: 'h1', kind: 'hint', question: '', auto: true });
    ov.webContents.send('hint:delta', {
      id: 'h1',
      delta:
        '**Двойные списания мы закрыли ключом идемпотентности на каждый платёж и outbox-таблицей — за два года ни одного дубля.**\n- Пик — 2 000 транзакций в секунду, Kafka + PostgreSQL\n- Если спросят про цифры конверсии — в брифинге их нет, скажите честно',
    });
    await wait(400);
    await ov.webContents.executeJavaScript("document.querySelector('#toggle-transcript').click()");
    await wait(600);
    await capture(ov, 'overlay');

    h.endLive();
    await wait(1500);
    await capture(h.getMain(), 'ended');
    app.quit();
  });
};
