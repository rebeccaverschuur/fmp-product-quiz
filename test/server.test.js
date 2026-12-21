'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { io: ioClient } = require('socket.io-client');
const { createQuizServer } = require('../server');
const { createQuestionSource } = require('../lib/questions');

const ORIGIN = 'https://quiz.fmp.ad';
const FAST = { start: 50, leaderboard: 5000, endEarly: 20 };

const quizJson = (title) => JSON.stringify({
  title: title || 'Test Quiz',
  timePerQuestion: 10,
  questions: [
    { question: 'One?', options: ['a', 'b', 'c', 'd'], correct: 2 },
    { question: 'Two?', options: ['x', 'y', 'z'], correct: 0 }
  ]
});

// Starts a server; `live` is a file the fetch command cats, `mode` makes it fail.
async function start(env, t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quiz-s-'));
  const bundled = path.join(dir, 'bundled.json');
  const live = path.join(dir, 'live.json');
  const mode = path.join(dir, 'mode');
  fs.writeFileSync(bundled, quizJson('Bundled Quiz'));
  fs.writeFileSync(live, quizJson('Live Quiz'));
  fs.writeFileSync(mode, 'ok');
  const cmd = path.join(dir, 'fetch');
  fs.writeFileSync(cmd, `#!/bin/sh\n[ "$(cat ${mode})" = ok ] || exit 1\ncat ${live}\n`, { mode: 0o755 });
  const questionSource = createQuestionSource({ bundledPath: bundled, command: cmd, timeoutMs: 3000 });
  const s = createQuizServer({ env: Object.assign({ REVISION: 'abc123' }, env), questionSource, timing: FAST });
  await new Promise((r) => s.server.listen(0, '127.0.0.1', r));
  const url = 'http://127.0.0.1:' + s.server.address().port;
  const clients = [];
  t.after(() => {
    clients.forEach((c) => c.close());
    const g = s.getGame();
    if (g) ['startTimer', 'questionTimer', 'leaderboardTimer'].forEach((k) => clearTimeout(g[k]));
    s.io.close();
    s.server.closeAllConnections();
    s.server.close();
  });
  const connect = (opts) => {
    opts = opts || {};
    const headers = {};
    if (opts.presenter) headers['x-quiz-presenter'] = 'yes';
    if (opts.origin) headers.origin = opts.origin;
    if (opts.site) headers['sec-fetch-site'] = opts.site;
    const c = ioClient(url, {
      path: opts.path || '/socket.io/',
      transports: opts.transports || ['polling'],
      extraHeaders: headers,
      reconnection: false,
      forceNew: true
    });
    clients.push(c);
    return c;
  };
  return { url, connect, live, mode, getGame: s.getGame };
}

function once(socket, event, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout waiting for ' + event)), ms || 2000);
    socket.once(event, (data) => { clearTimeout(timer); resolve(data); });
  });
}

function never(socket, event, ms) {
  return new Promise((resolve, reject) => {
    const h = () => reject(new Error('unexpected ' + event));
    socket.once(event, h);
    setTimeout(() => { socket.off(event, h); resolve(); }, ms || 200);
  });
}

async function hostIn(ctx, opts) {
  const h = ctx.connect(Object.assign({ presenter: true, origin: ORIGIN }, opts));
  await once(h, 'connect');
  h.emit('host:create');
  const created = await once(h, 'host:created');
  return { h, created };
}

async function playerIn(ctx, name) {
  const p = ctx.connect();
  await once(p, 'connect');
  p.emit('player:join', { name });
  const joined = await once(p, 'player:joined');
  return { p, joined };
}

const PROD = { QUIZ_ORIGIN: ORIGIN };

test('anonymous sockets cannot use any host action', async (t) => {
  const ctx = await start(PROD, t);
  const anon = ctx.connect({ origin: ORIGIN });
  await once(anon, 'connect');
  for (const ev of ['host:create', 'host:start', 'host:next', 'host:showLeaderboard', 'host:skipTimer', 'host:playAgain', 'host:newGame']) {
    anon.emit(ev);
    await once(anon, 'host:denied');
  }
  assert.strictEqual(ctx.getGame(), null, 'no game was created');
});

test('presenter header needs same-origin evidence', async (t) => {
  const ctx = await start(PROD, t);
  // Same-origin polling GET without Origin but with Sec-Fetch-Site: accepted.
  const { created } = await hostIn(ctx, { origin: null, site: 'same-origin' });
  assert.strictEqual(created.title, 'Live Quiz');
  // Header with neither Origin nor Sec-Fetch-Site (non-browser): not a presenter.
  const bare = ctx.connect({ presenter: true });
  await once(bare, 'connect');
  bare.emit('host:create');
  await once(bare, 'host:denied');
  // Websocket transport with matching Origin: accepted.
  await hostIn(ctx, { transports: ['websocket'] });
});

test('cross-site handshakes are refused', async (t) => {
  const ctx = await start(PROD, t);
  const evil = ctx.connect({ presenter: true, origin: 'https://evil.example' });
  await once(evil, 'connect_error');
  const sameSite = ctx.connect({ presenter: true, site: 'same-site' });
  await once(sameSite, 'connect_error');
  const ws = ctx.connect({ origin: 'https://evil.example', transports: ['websocket'] });
  await once(ws, 'connect_error');
});

test('without QUIZ_ORIGIN or QUIZ_DEV_HOST the header is not trusted', async (t) => {
  const ctx = await start({}, t);
  const h = ctx.connect({ presenter: true, origin: ORIGIN });
  await once(h, 'connect');
  h.emit('host:create');
  await once(h, 'host:denied');
});

test('QUIZ_DEV_HOST=1 serves the presenter path locally and strips a forged header', async (t) => {
  const ctx = await start({ QUIZ_DEV_HOST: '1' }, t);
  const forged = ctx.connect({ presenter: true });
  await once(forged, 'connect');
  forged.emit('host:create');
  await once(forged, 'host:denied');
  for (const transports of [['polling'], ['websocket']]) {
    const h = ctx.connect({ path: '/presenter/socket.io/', transports });
    await once(h, 'connect');
    h.emit('host:create');
    await once(h, 'host:created');
  }
});

test('QUIZ_DEV_HOST is ignored when QUIZ_ORIGIN is set', async (t) => {
  const ctx = await start({ QUIZ_ORIGIN: ORIGIN, QUIZ_DEV_HOST: '1' }, t);
  const h = ctx.connect({ path: '/presenter/socket.io/' });
  await once(h, 'connect_error');
});

test('a full game: questions, answers, scores, no early answer leak', async (t) => {
  const ctx = await start(PROD, t);
  const { h, created } = await hostIn(ctx);
  assert.strictEqual(created.questions.sha12.length, 12);
  assert.strictEqual(created.questions.source, 'latest');
  assert.strictEqual(created.questions.warning, null);
  const a = await playerIn(ctx, 'Alice');
  const b = await playerIn(ctx, 'Bob');
  assert.match(a.joined.token, /^[0-9a-f]{32}$/);

  h.emit('host:start');
  const [hq, pq] = await Promise.all([once(h, 'host:question'), once(a.p, 'player:question'), once(b.p, 'player:question')]);
  assert.strictEqual(hq.correct, 2);
  assert.ok(!('correct' in pq), 'player question carries no answer');

  a.p.emit('player:answer', { option: 2 });
  await once(a.p, 'player:answerReceived');
  b.p.emit('player:answer', { option: 1 });
  const [results, fa, fb] = await Promise.all([once(h, 'host:results'), once(a.p, 'player:feedback'), once(b.p, 'player:feedback')]);
  assert.deepStrictEqual(results.optionCounts, [0, 1, 1, 0]);
  assert.strictEqual(fa.correct, true);
  assert.ok(fa.points > 1000);
  assert.strictEqual(fb.correct, false);

  h.emit('host:next');
  await once(h, 'host:leaderboard');
  h.emit('host:next');
  await once(h, 'host:question');
  h.emit('host:skipTimer');
  await once(h, 'host:results');
  h.emit('host:next');
  await once(h, 'host:leaderboard');
  h.emit('host:next');
  const fin = await once(h, 'host:final');
  assert.strictEqual(fin.leaderboard[0].name, 'Alice');
});

test('malformed player input does not crash the server', async (t) => {
  const ctx = await start(PROD, t);
  const { h } = await hostIn(ctx);
  const p = ctx.connect();
  await once(p, 'connect');
  for (const payload of [undefined, null, 42, 'x', [], { name: {} }, { name: 123 }, { name: '\u0000\u200b ' }, { name: 'x'.repeat(5000) }]) {
    p.emit('player:join', payload);
    await once(p, 'player:error');
  }
  p.emit('player:join', { name: 'Carol', token: { evil: true } });
  await once(p, 'player:joined');
  h.emit('host:start');
  await once(p, 'player:question');
  for (const payload of [undefined, null, { option: '2' }, { option: 9 }, { option: -1 }, { option: 1.5 }, { option: NaN }]) {
    p.emit('player:answer', payload);
  }
  await never(p, 'player:answerReceived');
  p.emit('player:answer', { option: 2 });
  await once(p, 'player:answerReceived');
  const res = await fetch(ctx.url + '/health');
  assert.strictEqual(res.status, 200);
});

test('a dropped phone rejoins its seat by token, keeping its answer', async (t) => {
  const ctx = await start(PROD, t);
  const { h } = await hostIn(ctx);
  const a = await playerIn(ctx, 'Alice');
  await playerIn(ctx, 'Bob');
  h.emit('host:start');
  await once(a.p, 'player:question');
  a.p.emit('player:answer', { option: 2 });
  await once(a.p, 'player:answerReceived');

  // New connection while the old one still looks connected to the server.
  const again = ctx.connect();
  await once(again, 'connect');
  again.emit('player:join', { name: 'Alice', token: a.joined.token });
  const [joined] = await Promise.all([once(again, 'player:joined'), once(again, 'player:answerReceived')]);
  assert.strictEqual(joined.rejoined, true);
  assert.strictEqual(ctx.getGame().players.size, 2);

  // Someone else typing the name while that seat is connected is refused.
  const imposter = ctx.connect();
  await once(imposter, 'connect');
  imposter.emit('player:join', { name: 'alice' });
  await once(imposter, 'player:error');
});

test('a refreshed host gets the current screen back', async (t) => {
  const ctx = await start(PROD, t);
  const { h } = await hostIn(ctx);
  await playerIn(ctx, 'Alice');
  h.emit('host:start');
  await once(h, 'host:question');
  h.emit('host:skipTimer');
  await once(h, 'host:results');
  h.close();
  const h2 = ctx.connect({ presenter: true, origin: ORIGIN });
  await once(h2, 'connect');
  h2.emit('host:create');
  const [created, q, r] = await Promise.all([once(h2, 'host:created'), once(h2, 'host:question'), once(h2, 'host:results')]);
  assert.strictEqual(created.state, 'results');
  assert.strictEqual(q.index, 0);
  assert.deepStrictEqual(r.optionCounts, [0, 0, 0, 0]);
});

test('each new game loads the set afresh and flags a fallback', async (t) => {
  const ctx = await start(PROD, t);
  const { h, created } = await hostIn(ctx);
  const firstSha = created.questions.sha12;

  fs.writeFileSync(ctx.live, quizJson('Updated Quiz'));
  h.emit('host:newGame');
  const second = await once(h, 'host:created');
  assert.strictEqual(second.title, 'Updated Quiz');
  assert.notStrictEqual(second.questions.sha12, firstSha);

  fs.writeFileSync(ctx.mode, 'fail');
  h.emit('host:newGame');
  const third = await once(h, 'host:created');
  assert.strictEqual(third.questions.source, 'last-good');
  assert.strictEqual(third.questions.sha12, second.questions.sha12);
  assert.ok(third.questions.warning);

  fs.writeFileSync(ctx.mode, 'ok');
  fs.writeFileSync(ctx.live, quizJson('Third Quiz'));
  await playerIn(ctx, 'Alice');
  h.emit('host:start');
  await once(h, 'host:question');
  h.emit('host:skipTimer');
  await once(h, 'host:results');
  h.emit('host:next'); await once(h, 'host:leaderboard');
  h.emit('host:next'); await once(h, 'host:question');
  h.emit('host:skipTimer'); await once(h, 'host:results');
  h.emit('host:next'); await once(h, 'host:leaderboard');
  h.emit('host:next'); await once(h, 'host:final');
  h.emit('host:playAgain');
  const reset = await once(h, 'host:reset');
  assert.strictEqual(reset.title, 'Third Quiz');
  assert.strictEqual(reset.players.length, 1);
  assert.strictEqual(reset.questions.source, 'latest');
});

test('Reset during the start countdown does not start the new game', async (t) => {
  const ctx = await start(PROD, t);
  const { h } = await hostIn(ctx);
  await playerIn(ctx, 'Alice');
  h.emit('host:start');
  h.emit('host:newGame');
  await once(h, 'host:created');
  await never(h, 'host:question', 300);
  assert.strictEqual(ctx.getGame().state, 'lobby');
});

test('a disconnected player who answered does not end the question early for others', async (t) => {
  const ctx = await start(PROD, t);
  const { h } = await hostIn(ctx);
  const a = await playerIn(ctx, 'Alice');
  const b = await playerIn(ctx, 'Bob');
  const c = await playerIn(ctx, 'Cara');
  h.emit('host:start');
  await once(a.p, 'player:question');
  a.p.emit('player:answer', { option: 0 });
  await once(a.p, 'player:answerReceived');
  a.p.close();
  await new Promise((r) => setTimeout(r, 100));
  b.p.emit('player:answer', { option: 0 });
  await once(b.p, 'player:answerReceived');
  await never(h, 'host:results', 200);
  c.p.emit('player:answer', { option: 2 });
  await once(h, 'host:results');
});

test('/health and /questions-version are read-only', async (t) => {
  const ctx = await start(PROD, t);
  let res = await fetch(ctx.url + '/health');
  let body = await res.json();
  assert.strictEqual(body.revision, 'abc123');
  assert.strictEqual(body.game, null);

  res = await fetch(ctx.url + '/questions-version');
  body = await res.json();
  assert.strictEqual(res.status, 200);
  assert.match(body.sha256, /^[0-9a-f]{64}$/);
  assert.strictEqual(ctx.getGame(), null, 'version check created no game');
  assert.ok(!JSON.stringify(body).includes('correct'));

  const { created } = await hostIn(ctx);
  assert.strictEqual(body.sha256.slice(0, 12), created.questions.sha12);
  const before = ctx.getGame();
  fs.writeFileSync(ctx.mode, 'fail');
  res = await fetch(ctx.url + '/questions-version');
  assert.strictEqual(res.status, 502);
  assert.strictEqual(ctx.getGame(), before);

  res = await fetch(ctx.url + '/health');
  body = await res.json();
  assert.strictEqual(body.game.questionsSha256.slice(0, 12), created.questions.sha12);
});

test('legacy ?host=1 and static questions are not served', async (t) => {
  const ctx = await start(PROD, t);
  const res = await fetch(ctx.url + '/questions.json');
  assert.strictEqual(res.status, 404);
  const js = await (await fetch(ctx.url + '/js/quiz.js')).text();
  assert.ok(!js.includes('host=1'));
  assert.ok(js.includes("'/presenter/socket.io/'"));
});

test('duplicate reset and start during a reload cannot replace a running game', async (t) => {
  const ctx = await start(PROD, t);
  const { h } = await hostIn(ctx);
  await playerIn(ctx, 'Alice');
  const loaded = once(h, 'host:created');
  const started = never(h, 'host:quizStarting', 200);
  h.emit('host:newGame');
  h.emit('host:newGame');
  h.emit('host:start');
  await loaded;
  await Promise.all([started, never(h, 'host:created', 200)]);
  assert.strictEqual(ctx.getGame().players.size, 0);
});

test('presenter must attach before controlling a room and a stale phone must rejoin explicitly', async (t) => {
  const ctx = await start(PROD, t);
  const { h } = await hostIn(ctx);
  const { joined, p } = await playerIn(ctx, 'Alice');
  const other = ctx.connect({presenter: true, origin: ORIGIN});
  await once(other, 'connect');
  other.emit('host:newGame');
  await never(h, 'host:created');
  h.emit('host:newGame');
  await once(h, 'host:created');
  p.emit('player:join', joined);
  await once(p, 'player:error');
  assert.strictEqual(ctx.getGame().players.size, 0);
});
