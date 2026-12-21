const express = require('express');
const http = require('http');
const crypto = require('crypto');
const { Server } = require('socket.io');
const path = require('path');
const { createQuestionSource } = require('./lib/questions');

const NAME_MAX = 24;
const MAX_PLAYERS = 200;
const PRESENTER_PATH = '/presenter/socket.io/';

// Presenter (host) access. In production nginx authenticates /presenter/socket.io/, rewrites it
// to /socket.io/ and sets X-Quiz-Presenter: yes; it strips that header everywhere else. The server
// trusts the header only together with QUIZ_ORIGIN and a same-origin browser request.
// Local dev without QUIZ_ORIGIN: host only with QUIZ_DEV_HOST=1, which makes this process do
// nginx's rewrite itself.
function hostPolicy(env) {
  const origin = env.QUIZ_ORIGIN ? env.QUIZ_ORIGIN.replace(/\/+$/, '') : null;
  const devHost = !origin && env.QUIZ_DEV_HOST === '1';
  return { origin, devHost };
}

// Cross-site evidence: a browser on another origin sends a mismatched Origin, or
// Sec-Fetch-Site cross-site/same-site. Same-origin polling GETs may omit Origin entirely.
function crossSite(req, policy) {
  const o = req.headers.origin;
  const site = req.headers['sec-fetch-site'];
  if (site === 'cross-site' || site === 'same-site') return true;
  if (o && policy.origin && o !== policy.origin) return true;
  return false;
}

function isPresenterRequest(req, policy) {
  if (req.headers['x-quiz-presenter'] !== 'yes') return false;
  if (policy.devHost) return true;
  if (!policy.origin) return false;
  // Positive same-origin evidence: websocket and POST send Origin; same-origin GET sends Sec-Fetch-Site.
  return req.headers.origin === policy.origin || req.headers['sec-fetch-site'] === 'same-origin';
}

function createQuizServer(options) {
  const env = (options && options.env) || process.env;
  const policy = hostPolicy(env);
  // Screen delays in ms; tests shorten them.
  const timing = Object.assign({ start: 2500, leaderboard: 4500, endEarly: 500 }, options && options.timing);
  const questions = (options && options.questionSource) || createQuestionSource({
    bundledPath: path.join(__dirname, 'questions.json'),
    command: env.QUIZ_QUESTIONS_COMMAND || null,
    timeoutMs: Number(env.QUIZ_QUESTIONS_TIMEOUT_MS) || 10000
  });

  const app = express();
  app.disable('x-powered-by');
  const server = http.createServer(app);
  const io = new Server(server, {
    maxHttpBufferSize: 16 * 1024,
    allowRequest: (req, cb) => cb(null, !crossSite(req, policy))
  });

  if (policy.devHost) {
    // Stand in for nginx locally. Runs before engine.io's listeners.
    const rewrite = (req) => {
      delete req.headers['x-quiz-presenter'];
      if (req.url.startsWith(PRESENTER_PATH)) {
        req.url = '/socket.io/' + req.url.slice(PRESENTER_PATH.length);
        req.headers['x-quiz-presenter'] = 'yes';
      }
    };
    server.prependListener('request', rewrite);
    server.prependListener('upgrade', rewrite);
    console.warn('QUIZ_DEV_HOST=1: any local browser on /host can present. Never set this in production.');
  } else if (!policy.origin) {
    console.warn('QUIZ_ORIGIN not set and QUIZ_DEV_HOST not 1: the host screen will be refused.');
  }

  app.use(express.static(path.join(__dirname, 'public')));
  app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
  app.get(['/host', '/host.html'], (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

  app.get('/health', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({
      revision: env.REVISION || null,
      ok: true,
      game: game ? { state: game.state, players: game.players.size, questionsSha256: game.set.sha256, questionsSource: game.set.source } : null
    });
  });

  app.get('/questions-version', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      res.json({ sha256: await questions.currentVersion() });
    } catch (err) {
      console.error('questions-version: ' + err.message);
      res.status(502).json({ error: 'could not load or validate the question set' });
    }
  });

  // ---- Game state ----
  let game = null;
  let replacing = false;
  let lifecycle = Promise.resolve(); // serialises create / reset / play-again

  function generateRoomCode() {
    return String(1000 + crypto.randomInt(9000));
  }

  function newGameState(set) {
    return {
      roomCode: generateRoomCode(),
      roomId: crypto.randomUUID(),
      set,
      quiz: set.quiz,
      state: 'lobby', // lobby, starting, question, results, leaderboard, final
      currentQuestion: -1,
      players: new Map(), // socketId -> { name, token, score, answers[], connected }
      answers: new Map(), // socketId -> { option, timeTaken }
      questionStartTime: null,
      startTimer: null,
      questionTimer: null,
      leaderboardTimer: null,
      lastResults: null
    };
  }

  function clearTimers(g) {
    if (!g) return;
    for (const k of ['startTimer', 'questionTimer', 'leaderboardTimer']) {
      if (g[k]) { clearTimeout(g[k]); g[k] = null; }
    }
  }

  function runLifecycle(fn) {
    const next = lifecycle.then(fn, fn);
    lifecycle = next.catch((err) => console.error('Game lifecycle error:', err));
    return next;
  }

  // Do not queue a second reset that could later wipe a game already under way.
  function replaceGame(fn) {
    if (replacing) return;
    replacing = true;
    return runLifecycle(fn).finally(() => { replacing = false; });
  }

  function questionsInfo(g) {
    return { sha12: g.set.sha256.slice(0, 12), source: g.set.source, warning: g.set.warning };
  }

  function lobbyPayload(g) {
    return {
      roomCode: g.roomCode,
      title: g.quiz.title,
      questionCount: g.quiz.questions.length,
      state: g.state,
      questions: questionsInfo(g),
      players: getPlayerList()
    };
  }

  function getPlayerList() {
    const players = [];
    for (const [id, p] of game.players) {
      players.push({ id, name: p.name, score: p.score, connected: p.connected !== false });
    }
    return players;
  }

  function getLeaderboard() {
    const players = getPlayerList();
    players.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
    return players.map((p, i) => ({ ...p, rank: i + 1 }));
  }

  function connectedCount() {
    let n = 0;
    for (const p of game.players.values()) if (p.connected !== false) n++;
    return n;
  }

  function connectedAnswerCount() {
    let n = 0;
    for (const id of game.answers.keys()) {
      const p = game.players.get(id);
      if (p && p.connected !== false) n++;
    }
    return n;
  }

  function timeLimitFor(q) {
    return q.time || game.quiz.timePerQuestion || 20;
  }

  function remainingSeconds() {
    const q = game.quiz.questions[game.currentQuestion];
    const elapsed = Math.floor((Date.now() - game.questionStartTime) / 1000);
    return Math.max(1, timeLimitFor(q) - elapsed);
  }

  function calculateScore(timeTaken, timeLimit) {
    const fraction = Math.max(0, 1 - (timeTaken / timeLimit));
    return 1000 + Math.round(500 * fraction);
  }

  function hostQuestionPayload(timeLimit) {
    const q = game.quiz.questions[game.currentQuestion];
    return {
      index: game.currentQuestion,
      total: game.quiz.questions.length,
      question: q.question,
      options: q.options,
      correct: q.correct,
      timeLimit,
      totalPlayers: connectedCount() || game.players.size,
      answeredCount: connectedAnswerCount()
    };
  }

  function playerQuestionPayload(timeLimit) {
    const q = game.quiz.questions[game.currentQuestion];
    return { index: game.currentQuestion, total: game.quiz.questions.length, question: q.question, options: q.options, timeLimit };
  }

  function leaderboardPayload() {
    return { leaderboard: getLeaderboard(), questionIndex: game.currentQuestion, totalQuestions: game.quiz.questions.length };
  }

  function playerFeedback(socketId, player) {
    const q = game.quiz.questions[game.currentQuestion];
    const answer = game.answers.get(socketId);
    const last = player.answers[player.answers.length - 1] || { correct: false, points: 0 };
    const leaderboard = getLeaderboard();
    return {
      correct: last.correct,
      points: last.points,
      totalScore: player.score,
      rank: leaderboard.findIndex((p) => p.id === socketId) + 1,
      totalPlayers: game.players.size,
      correctOption: q.correct,
      correctText: q.options[q.correct] || '',
      selectedOption: answer ? answer.option : -1
    };
  }

  function playerFinal(socketId, player, leaderboard) {
    return {
      name: player.name,
      score: player.score,
      rank: leaderboard.findIndex((p) => p.id === socketId) + 1,
      total: game.players.size
    };
  }

  function broadcastTheme() {
    if (game) io.emit('quiz:info', { title: game.quiz.title });
  }

  // Bring one host socket up to the current screen (first open, refresh, reconnect).
  function sendHostState(socket) {
    socket.emit('host:created', lobbyPayload(game));
    socket.emit('host:playerList', getPlayerList());
    if (game.state === 'starting') {
      socket.emit('host:quizStarting');
    } else if (game.state === 'question') {
      socket.emit('host:question', hostQuestionPayload(remainingSeconds()));
    } else if (game.state === 'results') {
      socket.emit('host:question', hostQuestionPayload(1));
      socket.emit('host:results', game.lastResults);
    } else if (game.state === 'leaderboard') {
      socket.emit('host:leaderboard', leaderboardPayload());
    } else if (game.state === 'final') {
      socket.emit('host:final', { leaderboard: getLeaderboard() });
    }
  }

  // Bring one player socket up to the current screen after a join or rejoin.
  function sendPlayerState(socket, player) {
    if (game.state === 'starting') {
      socket.emit('player:quizStarting');
    } else if (game.state === 'question') {
      if (game.answers.has(socket.id)) {
        socket.emit('player:answerReceived');
      } else {
        const remaining = remainingSeconds();
        if (remaining > 1) socket.emit('player:question', playerQuestionPayload(remaining));
      }
    } else if (game.state === 'results' || game.state === 'leaderboard') {
      const last = player.answers[player.answers.length - 1];
      if (last && last.q === game.currentQuestion) socket.emit('player:feedback', playerFeedback(socket.id, player));
    } else if (game.state === 'final') {
      socket.emit('player:final', playerFinal(socket.id, player, getLeaderboard()));
    }
  }

  async function loadNewGame() {
    const set = await questions.loadForNewGame();
    console.log('Question set ' + set.sha256.slice(0, 12) + ' (' + set.source + ')' + (set.warning ? ': ' + set.warning : ''));
    return newGameState(set);
  }

  function showLeaderboardNow() {
    if (!game || game.state !== 'results') return;
    clearTimers(game);
    game.state = 'leaderboard';
    io.to('host').emit('host:leaderboard', leaderboardPayload());
  }

  function sendNextQuestion() {
    if (!game) return;
    clearTimers(game);
    game.currentQuestion++;

    if (game.currentQuestion >= game.quiz.questions.length) {
      game.state = 'final';
      const leaderboard = getLeaderboard();
      io.to('host').emit('host:final', { leaderboard });
      for (const [socketId, player] of game.players) {
        io.to(socketId).emit('player:final', playerFinal(socketId, player, leaderboard));
      }
      return;
    }

    const q = game.quiz.questions[game.currentQuestion];
    const timeLimit = timeLimitFor(q);
    game.state = 'question';
    game.answers = new Map();
    game.questionStartTime = Date.now();

    io.to('host').emit('host:question', hostQuestionPayload(timeLimit));
    io.to('players').emit('player:question', playerQuestionPayload(timeLimit));

    const g = game;
    const index = game.currentQuestion;
    game.questionTimer = setTimeout(() => endQuestion(g, index), timeLimit * 1000);
  }

  // Ends question `index` of game `g`; a stale timer for an earlier question or game does nothing.
  function endQuestion(g, index) {
    if (!game || game !== g || game.state !== 'question' || game.currentQuestion !== index) return;
    clearTimers(game);
    game.state = 'results';

    const q = game.quiz.questions[game.currentQuestion];
    const timeLimit = timeLimitFor(q);
    const optionCounts = [0, 0, 0, 0];

    for (const [socketId, answer] of game.answers) {
      optionCounts[answer.option]++;
      const player = game.players.get(socketId);
      if (!player) continue;
      if (answer.option === q.correct) {
        const points = calculateScore(answer.timeTaken, timeLimit);
        player.score += points;
        player.answers.push({ correct: true, points, q: index });
      } else {
        player.answers.push({ correct: false, points: 0, q: index });
      }
    }
    for (const [socketId, player] of game.players) {
      if (!game.answers.has(socketId)) player.answers.push({ correct: false, points: 0, q: index });
    }

    game.lastResults = {
      correct: q.correct,
      optionCounts,
      totalAnswers: game.answers.size,
      totalPlayers: game.players.size
    };
    io.to('host').emit('host:results', game.lastResults);

    for (const [socketId, player] of game.players) {
      io.to(socketId).emit('player:feedback', playerFeedback(socketId, player));
    }

    game.leaderboardTimer = setTimeout(showLeaderboardNow, timing.leaderboard);
  }

  function maybeEndEarly() {
    const active = connectedCount();
    if (active > 0 && connectedAnswerCount() >= active) {
      clearTimers(game);
      const g = game;
      const index = game.currentQuestion;
      game.questionTimer = setTimeout(() => endQuestion(g, index), timing.endEarly);
    }
  }

  function cleanName(raw) {
    if (typeof raw !== 'string') return '';
    return raw.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, '').replace(/\s+/g, ' ').trim();
  }

  // ---- Socket.IO ----
  io.on('connection', (socket) => {
    const isPresenter = isPresenterRequest(socket.request, policy);

    // Handlers never throw into socket.io (that would crash the process) and host events
    // are dropped unless this socket's handshake was an authenticated presenter request.
    const on = (event, handler, hostOnly) => {
      socket.on(event, (...args) => {
        if (hostOnly && !isPresenter) {
          socket.emit('host:denied', { message: 'Presenter sign-in required.' });
          return;
        }
        if (hostOnly && event !== 'host:create' && (!socket.rooms.has('host') || replacing)) return;
        try {
          const result = handler(...args);
          if (result && typeof result.catch === 'function') {
            result.catch((err) => console.error('Error in ' + event + ':', err));
          }
        } catch (err) {
          console.error('Error in ' + event + ':', err);
        }
      });
    };

    socket.emit('quiz:info', { title: game ? game.quiz.title : null });

    // Host opens /host: attach to the active game if one exists, otherwise create one.
    on('host:create', () => runLifecycle(async () => {
      if (!socket.connected) return;
      if (!game) {
        game = await loadNewGame();
        console.log('Game created with room code: ' + game.roomCode);
        broadcastTheme();
      }
      if (!socket.connected) return;
      socket.join('host');
      sendHostState(socket);
    }), true);

    on('host:start', () => {
      if (!game || game.state !== 'lobby') return;
      if (game.players.size === 0) {
        socket.emit('host:error', { message: 'Need at least 1 player to start.' });
        return;
      }
      game.state = 'starting';
      io.to('host').emit('host:quizStarting');
      io.to('players').emit('player:quizStarting');
      const g = game;
      game.startTimer = setTimeout(() => {
        g.startTimer = null;
        if (game === g && game.state === 'starting') sendNextQuestion();
      }, timing.start);
    }, true);

    on('host:next', () => {
      if (!game) return;
      if (game.state === 'leaderboard') sendNextQuestion();
      else if (game.state === 'results') showLeaderboardNow();
    }, true);

    on('host:showLeaderboard', () => showLeaderboardNow(), true);

    on('host:skipTimer', () => {
      if (!game || game.state !== 'question') return;
      endQuestion(game, game.currentQuestion);
    }, true);

    // Restart with the same players and a freshly loaded question set.
    on('host:playAgain', () => replaceGame(async () => {
      if (!game) return;
      const fresh = await loadNewGame();
      const old = game;
      clearTimers(old);
      fresh.roomCode = old.roomCode;
      fresh.roomId = old.roomId;
      for (const [id, p] of old.players) {
        if (p.connected !== false) fresh.players.set(id, { name: p.name, token: p.token, score: 0, answers: [], connected: true });
      }
      game = fresh;
      broadcastTheme();
      io.to('host').emit('host:reset', lobbyPayload(game));
      io.to('players').emit('player:reset');
    }), true);

    // Brand new game: clears everyone (top-bar Reset Game and final-screen New Game).
    on('host:newGame', () => replaceGame(async () => {
      const fresh = await loadNewGame();
      clearTimers(game);
      game = fresh;
      io.to('players').emit('player:gameEnded');
      io.socketsLeave('players');
      broadcastTheme();
      io.to('host').emit('host:created', lobbyPayload(game));
      io.to('host').emit('host:playerList', []);
    }), true);

    // Player joins, or rejoins after a refresh (by name, once the old connection has gone)
    // or after a dropped connection (by the token from their first join).
    on('player:join', (data) => {
      if (!game) {
        socket.emit('player:error', { message: 'Quiz has not opened yet. Please wait a moment and tap Join again.' });
        return;
      }
      if (data && data.roomId && data.roomId !== game.roomId) {
        socket.emit('player:error', { message: 'A new game has opened. Tap Join to play.' });
        return;
      }
      if (game.players.has(socket.id)) {
        const me = game.players.get(socket.id);
        socket.emit('player:joined', { name: me.name, playerCount: game.players.size, rejoined: true, token: me.token, roomId: game.roomId });
        sendPlayerState(socket, me);
        return;
      }
      const name = cleanName(data && data.name);
      const token = data && typeof data.token === 'string' ? data.token : null;

      let reclaimed = null;
      let oldId = null;
      for (const [id, p] of game.players) {
        if (token && p.token === token) { reclaimed = p; oldId = id; break; }
      }
      if (!reclaimed) {
        if (game.state === 'final') {
          socket.emit('player:error', { message: 'This quiz has finished. Wait for the host to start a new game.' });
          return;
        }
        if (!name) {
          socket.emit('player:error', { message: 'Please type your name.' });
          return;
        }
        if (name.length > NAME_MAX) {
          socket.emit('player:error', { message: 'Name must be 24 characters or less.' });
          return;
        }
        for (const [id, p] of game.players) {
          if (p.name.toLowerCase() === name.toLowerCase()) {
            if (p.connected === false) { reclaimed = p; oldId = id; break; }
            socket.emit('player:error', { message: 'That name is already taken. Try adding your last initial.' });
            return;
          }
        }
      }

      let me;
      if (reclaimed) {
        game.players.delete(oldId);
        if (game.answers.has(oldId)) {
          const ans = game.answers.get(oldId);
          game.answers.delete(oldId);
          game.answers.set(socket.id, ans);
        }
        const oldSocket = io.sockets.sockets.get(oldId);
        if (oldSocket) oldSocket.leave('players');
        reclaimed.connected = true;
        me = reclaimed;
      } else {
        if (game.players.size >= MAX_PLAYERS) {
          socket.emit('player:error', { message: 'The quiz is full.' });
          return;
        }
        me = { name, token: crypto.randomBytes(16).toString('hex'), score: 0, answers: [], connected: true };
      }
      game.players.set(socket.id, me);

      socket.join('players');
      socket.emit('player:joined', { name: me.name, playerCount: game.players.size, rejoined: Boolean(reclaimed), token: me.token, roomId: game.roomId });
      io.to('host').emit('host:playerJoined', { name: me.name, playerCount: game.players.size, players: getPlayerList() });
      sendPlayerState(socket, me);
      console.log('Player ' + (reclaimed ? 'rejoined' : 'joined') + ': ' + me.name + ' (' + game.players.size + ' players)');
    });

    on('player:answer', (data) => {
      if (!game || game.state !== 'question') return;
      if (!game.players.has(socket.id) || game.answers.has(socket.id)) return;
      const option = data && data.option;
      const q = game.quiz.questions[game.currentQuestion];
      if (!Number.isInteger(option) || option < 0 || option >= q.options.length) return;

      game.answers.set(socket.id, { option, timeTaken: (Date.now() - game.questionStartTime) / 1000 });
      socket.emit('player:answerReceived');

      const active = connectedCount();
      io.to('host').emit('host:answerCount', { count: connectedAnswerCount(), total: active });
      maybeEndEarly();
    });

    on('disconnect', () => {
      if (!game || !game.players.has(socket.id)) return;
      const player = game.players.get(socket.id);
      console.log('Player disconnected: ' + player.name);
      if (game.state === 'lobby') {
        game.players.delete(socket.id);
        io.to('host').emit('host:playerLeft', { name: player.name, playerCount: game.players.size, players: getPlayerList() });
      } else {
        player.connected = false;
      }
    });
  });

  return { app, server, io, getGame: () => game };
}

module.exports = { createQuizServer, hostPolicy, isPresenterRequest, crossSite };

if (require.main === module) {
  const PORT = process.env.PORT || 3000;
  const { server } = createQuizServer();
  server.listen(PORT, () => {
    console.log('\n  Fairmont Quiz Server');
    console.log('  ====================');
    console.log('  Players: http://localhost:' + PORT);
    console.log('  Host:    http://localhost:' + PORT + '/host\n');
  });
}
