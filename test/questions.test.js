'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { validateQuiz, parseQuestionBytes, createQuestionSource } = require('../lib/questions');

const sample = (title) => ({
  title: title || 'Test Quiz',
  timePerQuestion: 10,
  questions: [
    { question: 'One?', options: ['a', 'b', 'c', 'd'], correct: 2 },
    { question: 'Two?', options: ['x', 'y'], correct: 0, time: 5 }
  ]
});

function tmpdir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'quiz-q-'));
}

function script(dir, name, body) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, '#!/bin/sh\n' + body + '\n', { mode: 0o755 });
  return p;
}

test('the bundled questions.json is valid', () => {
  parseQuestionBytes(fs.readFileSync(path.join(__dirname, '..', 'questions.json')));
});

test('validateQuiz rejects malformed sets', () => {
  const bad = [
    null, [], {}, { title: '', questions: [] },
    { title: 't', questions: [] },
    { title: 't', questions: [{ question: 'q', options: ['a'], correct: 0 }] },
    { title: 't', questions: [{ question: 'q', options: ['a', 'b', 'c', 'd', 'e'], correct: 0 }] },
    { title: 't', questions: [{ question: 'q', options: ['a', 'b'], correct: 2 }] },
    { title: 't', questions: [{ question: 'q', options: ['a', 'b'], correct: '0' }] },
    { title: 't', questions: [{ question: 'q', options: ['a', ''], correct: 0 }] },
    { title: 't', questions: [{ question: '', options: ['a', 'b'], correct: 0 }] },
    { title: 't', timePerQuestion: 0, questions: [{ question: 'q', options: ['a', 'b'], correct: 0 }] },
    { title: 't', questions: [{ question: 'q', options: ['a', 'b'], correct: 0, time: 'x' }] }
  ];
  for (const b of bad) assert.throws(() => validateQuiz(b), undefined, JSON.stringify(b));
  validateQuiz(sample());
});

test('hash is SHA-256 of the exact bytes', () => {
  const bytes = Buffer.from(JSON.stringify(sample(), null, 2) + '\n');
  const { sha256 } = parseQuestionBytes(bytes);
  assert.strictEqual(sha256, crypto.createHash('sha256').update(bytes).digest('hex'));
  assert.throws(() => parseQuestionBytes(Buffer.from('{not json')), /not valid JSON/);
});

test('no command: questions.json is read fresh for each game', async () => {
  const dir = tmpdir();
  const file = path.join(dir, 'questions.json');
  fs.writeFileSync(file, JSON.stringify(sample('A')));
  const src = createQuestionSource({ bundledPath: file });
  const a = await src.loadForNewGame();
  assert.strictEqual(a.source, 'local');
  assert.strictEqual(a.warning, null);
  fs.writeFileSync(file, JSON.stringify(sample('B')));
  const b = await src.loadForNewGame();
  assert.strictEqual(b.quiz.title, 'B');
  assert.notStrictEqual(a.sha256, b.sha256);
});

test('command success, then failures fall back to last good, never silently', async () => {
  const dir = tmpdir();
  const bundled = path.join(dir, 'bundled.json');
  fs.writeFileSync(bundled, JSON.stringify(sample('Bundled')));
  const live = path.join(dir, 'live.json');
  const mode = path.join(dir, 'mode');
  fs.writeFileSync(live, JSON.stringify(sample('Live')));
  fs.writeFileSync(mode, 'ok');
  const cmd = script(dir, 'fetch', `m=$(cat ${mode})
case "$m" in
  ok) cat ${live} ;;
  fail) echo "gitea said 500" >&2; exit 3 ;;
  invalid) echo '{"title":"x","questions":[]}' ;;
esac`);
  const src = createQuestionSource({ bundledPath: bundled, command: cmd, timeoutMs: 5000 });

  const first = await src.loadForNewGame();
  assert.strictEqual(first.source, 'latest');
  assert.strictEqual(first.quiz.title, 'Live');
  assert.strictEqual(first.sha256, crypto.createHash('sha256').update(fs.readFileSync(live)).digest('hex'));

  fs.writeFileSync(mode, 'fail');
  const second = await src.loadForNewGame();
  assert.strictEqual(second.source, 'last-good');
  assert.strictEqual(second.sha256, first.sha256);
  assert.match(second.warning, /gitea said 500/);

  fs.writeFileSync(mode, 'invalid');
  const third = await src.loadForNewGame();
  assert.strictEqual(third.source, 'last-good');
  assert.match(third.warning, /non-empty array/);
  await assert.rejects(src.currentVersion());
});

test('command failure with no last good uses the bundled copy with a warning', async () => {
  const dir = tmpdir();
  const bundled = path.join(dir, 'bundled.json');
  fs.writeFileSync(bundled, JSON.stringify(sample('Bundled')));
  const src = createQuestionSource({ bundledPath: bundled, command: script(dir, 'fetch', 'exit 1'), timeoutMs: 5000 });
  const set = await src.loadForNewGame();
  assert.strictEqual(set.source, 'bundled');
  assert.strictEqual(set.quiz.title, 'Bundled');
  assert.ok(set.warning);
});

test('a hung command and its children are killed at the deadline', async () => {
  const dir = tmpdir();
  const bundled = path.join(dir, 'bundled.json');
  fs.writeFileSync(bundled, JSON.stringify(sample()));
  const pidFile = path.join(dir, 'pid');
  const cmd = script(dir, 'fetch', `sleep 30 & echo $! > ${pidFile}; wait`);
  const src = createQuestionSource({ bundledPath: bundled, command: cmd, timeoutMs: 300 });
  const t0 = Date.now();
  const set = await src.loadForNewGame();
  assert.ok(Date.now() - t0 < 2000, 'returned promptly');
  assert.strictEqual(set.source, 'bundled');
  assert.match(set.warning, /timed out/);
  await new Promise((r) => setTimeout(r, 100));
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  assert.throws(() => process.kill(pid, 0), 'grandchild sleep was killed');
});

test('concurrent version checks share one command run', async () => {
  const dir = tmpdir();
  const bundled = path.join(dir, 'bundled.json');
  fs.writeFileSync(bundled, JSON.stringify(sample()));
  const count = path.join(dir, 'count');
  const cmd = script(dir, 'fetch', `echo x >> ${count}; sleep 0.2; cat ${bundled}`);
  const src = createQuestionSource({ bundledPath: bundled, command: cmd, timeoutMs: 5000 });
  const results = await Promise.all(Array.from({ length: 20 }, () => src.currentVersion()));
  assert.strictEqual(new Set(results).size, 1);
  assert.strictEqual(fs.readFileSync(count, 'utf8').trim().split('\n').length, 1);
});

test('missing or invalid bundled file fails at startup', () => {
  const dir = tmpdir();
  const bad = path.join(dir, 'bad.json');
  fs.writeFileSync(bad, '{}');
  assert.throws(() => createQuestionSource({ bundledPath: bad }));
  assert.throws(() => createQuestionSource({ bundledPath: path.join(dir, 'missing.json') }));
});
