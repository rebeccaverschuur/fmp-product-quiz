// Question-set loading: validation, content hash, external fetch command, fallbacks.
//
// Every new game calls loadForNewGame(). With QUIZ_QUESTIONS_COMMAND set, the command's
// stdout is the set (Gitea main in production); if it fails or returns an invalid set,
// the last set the command returned successfully is used, else the questions.json
// bundled with the deploy. Without the command, questions.json is read fresh each time.
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const { spawn } = require('child_process');

const MAX_BYTES = 1024 * 1024;

function validateQuiz(quiz) {
  const fail = (msg) => { throw new Error(msg); };
  if (!quiz || typeof quiz !== 'object' || Array.isArray(quiz)) fail('top level must be an object');
  if (typeof quiz.title !== 'string' || !quiz.title.trim()) fail('title must be a non-empty string');
  if (quiz.timePerQuestion !== undefined && !validSeconds(quiz.timePerQuestion)) {
    fail('timePerQuestion must be a number of seconds from 3 to 300');
  }
  if (!Array.isArray(quiz.questions) || quiz.questions.length === 0) fail('questions must be a non-empty array');
  quiz.questions.forEach((q, i) => {
    const where = 'question ' + (i + 1);
    if (!q || typeof q !== 'object') fail(where + ' must be an object');
    if (typeof q.question !== 'string' || !q.question.trim()) fail(where + ': question text missing');
    if (!Array.isArray(q.options) || q.options.length < 2 || q.options.length > 4) fail(where + ': needs 2 to 4 options');
    q.options.forEach((o, j) => {
      if (typeof o !== 'string' || !o.trim()) fail(where + ': option ' + (j + 1) + ' must be non-empty text');
    });
    if (!Number.isInteger(q.correct) || q.correct < 0 || q.correct >= q.options.length) {
      fail(where + ': correct must be an option index from 0 to ' + (q.options.length - 1));
    }
    if (q.time !== undefined && !validSeconds(q.time)) fail(where + ': time must be a number of seconds from 3 to 300');
  });
  return quiz;
}

function validSeconds(n) {
  return typeof n === 'number' && Number.isFinite(n) && n >= 3 && n <= 300;
}

// bytes -> { quiz, sha256 }; throws with a readable reason on bad JSON or content.
function parseQuestionBytes(bytes) {
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  let quiz;
  try {
    quiz = JSON.parse(bytes.toString('utf8'));
  } catch (err) {
    throw new Error('not valid JSON: ' + err.message);
  }
  validateQuiz(quiz);
  return { quiz, sha256 };
}

// Run the command with no arguments; resolve stdout bytes on exit 0, reject otherwise.
// The deadline kills the whole process group, so a hung grandchild (curl) cannot hold it open.
function runCommand(command, timeoutMs) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command, [], { stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    } catch (err) {
      reject(new Error('could not start: ' + err.message));
      return;
    }
    const out = [];
    let outLen = 0;
    let errText = '';
    let done = false;
    const finish = (err, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (err) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch (e) { /* already gone */ }
        reject(err);
      } else {
        resolve(value);
      }
    };
    const timer = setTimeout(() => finish(new Error('timed out after ' + timeoutMs + ' ms')), timeoutMs);
    child.stdout.on('data', (chunk) => {
      outLen += chunk.length;
      if (outLen > MAX_BYTES) return finish(new Error('output larger than ' + MAX_BYTES + ' bytes'));
      out.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      if (errText.length < 2000) errText += chunk.toString('utf8');
    });
    child.on('error', (err) => finish(new Error('could not start: ' + err.message)));
    child.on('close', (code, signal) => {
      if (code === 0) return finish(null, Buffer.concat(out));
      const detail = errText.trim().split('\n').pop() || '';
      finish(new Error('exited ' + (signal || code) + (detail ? ': ' + detail.slice(0, 200) : '')));
    });
  });
}

function createQuestionSource(opts) {
  const bundledPath = opts.bundledPath;
  const command = opts.command || null;
  const timeoutMs = opts.timeoutMs || 10000;
  const now = opts.now || (() => new Date());

  // Fails at startup if the bundled fallback is missing or invalid: better than finding out on the night.
  const bundled = parseQuestionBytes(fs.readFileSync(bundledPath));
  let lastGood = null; // { quiz, sha256, fetchedAt }

  async function fetchFresh() {
    if (command) return parseQuestionBytes(await runCommand(command, timeoutMs));
    return parseQuestionBytes(await fs.promises.readFile(bundledPath));
  }

  // -> { quiz, sha256, source, warning }
  // source: 'latest' (command), 'local' (questions.json, no command), 'last-good', 'bundled'.
  async function loadForNewGame() {
    try {
      const set = await fetchFresh();
      if (command) lastGood = { quiz: set.quiz, sha256: set.sha256, fetchedAt: now() };
      return { quiz: set.quiz, sha256: set.sha256, source: command ? 'latest' : 'local', warning: null };
    } catch (err) {
      const reason = err.message;
      console.error('Question load failed: ' + reason);
      if (lastGood) {
        return {
          quiz: lastGood.quiz, sha256: lastGood.sha256, source: 'last-good',
          warning: 'Could not load the latest questions (' + reason + '). Using the set last loaded at ' +
            lastGood.fetchedAt.toTimeString().slice(0, 5) + '.'
        };
      }
      return {
        quiz: bundled.quiz, sha256: bundled.sha256, source: 'bundled',
        warning: 'Could not load the latest questions (' + reason + '). Using the copy built into this deploy.'
      };
    }
  }

  // Coalesce concurrent version checks into one fetch, so anonymous traffic cannot fan out commands.
  let versionInFlight = null;
  function currentVersion() {
    if (!versionInFlight) {
      versionInFlight = fetchFresh().finally(() => { versionInFlight = null; });
    }
    return versionInFlight.then((set) => set.sha256);
  }

  return { loadForNewGame, currentVersion, bundledSha256: bundled.sha256 };
}

module.exports = { validateQuiz, parseQuestionBytes, runCommand, createQuestionSource };
