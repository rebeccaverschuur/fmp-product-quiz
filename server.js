const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const fs = require('fs');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' }
});

const PORT = process.env.PORT || 3000;

// Serve static files
app.use(express.static(path.join(__dirname, 'public')));

// Serve index page for both players (/) and host (/host)
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.get(['/host', '/host.html'], (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Load questions
function loadQuestions() {
  const filePath = path.join(__dirname, 'questions.json');
  if (!fs.existsSync(filePath)) {
    console.error('questions.json not found. Copy questions-example.json to questions.json to get started.');
    process.exit(1);
  }
  const data = fs.readFileSync(filePath, 'utf8');
  return JSON.parse(data);
}

// Generate a 4-digit room code
function generateRoomCode() {
  return String(Math.floor(1000 + Math.random() * 9000));
}

// Game state
let game = null;

function createGame() {
  const quiz = loadQuestions();
  return {
    roomCode: generateRoomCode(),
    quiz: quiz,
    state: 'lobby', // lobby, starting, question, results, leaderboard, final
    currentQuestion: -1,
    players: new Map(), // socketId -> { name, score, answers[], connected }
    answers: new Map(), // socketId -> { option, timestamp, timeTaken }
    questionStartTime: null,
    questionTimer: null,
    leaderboardTimer: null,
    hostSocket: null
  };
}

function clearTimers() {
  if (!game) return;
  if (game.questionTimer) {
    clearTimeout(game.questionTimer);
    game.questionTimer = null;
  }
  if (game.leaderboardTimer) {
    clearTimeout(game.leaderboardTimer);
    game.leaderboardTimer = null;
  }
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

function calculateScore(timeTaken, timeLimit) {
  const basePoints = 1000;
  const maxBonus = 500;
  const fraction = Math.max(0, 1 - (timeTaken / timeLimit));
  const bonus = Math.round(maxBonus * fraction);
  return basePoints + bonus;
}

function showLeaderboardNow() {
  if (!game || game.state !== 'results') return;
  if (game.leaderboardTimer) {
    clearTimeout(game.leaderboardTimer);
    game.leaderboardTimer = null;
  }
  game.state = 'leaderboard';
  const leaderboard = getLeaderboard();
  io.to('host').emit('host:leaderboard', {
    leaderboard: leaderboard,
    questionIndex: game.currentQuestion,
    totalQuestions: game.quiz.questions.length
  });
}

// Socket.IO events
io.on('connection', (socket) => {

  // Host opens /host: attach to active game if one exists, otherwise create one
  socket.on('host:create', () => {
    if (!game) {
      game = createGame();
      console.log(`Game created with room code: ${game.roomCode}`);
    }
    game.hostSocket = socket.id;
    socket.join('host');

    socket.emit('host:created', {
      roomCode: game.roomCode,
      title: game.quiz.title,
      questionCount: game.quiz.questions.length,
      state: game.state
    });
    socket.emit('host:playerList', getPlayerList());

    // Restore current screen if host refreshed mid-quiz
    if (game.state === 'question' && game.currentQuestion >= 0) {
      const q = game.quiz.questions[game.currentQuestion];
      const timeLimit = q.time || game.quiz.timePerQuestion || 20;
      const elapsed = Math.floor((Date.now() - game.questionStartTime) / 1000);
      const remaining = Math.max(1, timeLimit - elapsed);
      socket.emit('host:question', {
        index: game.currentQuestion,
        total: game.quiz.questions.length,
        question: q.question,
        options: q.options,
        correct: q.correct,
        timeLimit: remaining,
        totalPlayers: game.players.size,
        answeredCount: game.answers.size
      });
    } else if (game.state === 'leaderboard') {
      socket.emit('host:leaderboard', {
        leaderboard: getLeaderboard(),
        questionIndex: game.currentQuestion,
        totalQuestions: game.quiz.questions.length
      });
    } else if (game.state === 'final') {
      socket.emit('host:final', { leaderboard: getLeaderboard() });
    }
  });

  // Player joins (supports late joiners + automatic rejoin on phone refresh)
  socket.on('player:join', (data) => {
    if (!game) {
      socket.emit('player:error', { message: 'Quiz has not opened yet. Please wait a moment and tap Join again.' });
      return;
    }
    if (game.state === 'final') {
      socket.emit('player:error', { message: 'This quiz has finished. Wait for the host to start a new game.' });
      return;
    }

    const name = (data.name || '').trim();
    if (!name) {
      socket.emit('player:error', { message: 'Please type your name.' });
      return;
    }
    if (name.length > 24) {
      socket.emit('player:error', { message: 'Name must be 24 characters or less.' });
      return;
    }

    // Check existing names: allow reclaiming a disconnected player's seat/score
    let reclaimed = null;
    for (const [oldId, p] of game.players) {
      if (p.name.toLowerCase() === name.toLowerCase()) {
        if (p.connected === false) {
          reclaimed = p;
          game.players.delete(oldId);
          if (game.answers.has(oldId)) {
            const ans = game.answers.get(oldId);
            game.answers.delete(oldId);
            game.answers.set(socket.id, ans);
          }
          break;
        } else {
          socket.emit('player:error', { message: 'That name is already taken. Try adding your last initial.' });
          return;
        }
      }
    }

    if (reclaimed) {
      reclaimed.connected = true;
      game.players.set(socket.id, reclaimed);
    } else {
      game.players.set(socket.id, {
        name: name,
        score: 0,
        answers: [],
        connected: true
      });
    }

    socket.join('players');
    socket.emit('player:joined', {
      name: reclaimed ? reclaimed.name : name,
      playerCount: game.players.size,
      rejoined: Boolean(reclaimed)
    });

    io.to('host').emit('host:playerJoined', {
      name: reclaimed ? reclaimed.name : name,
      playerCount: game.players.size,
      players: getPlayerList()
    });

    // If a question is already running, push it right away so latecomers/rejoiners can play immediately
    if (game.state === 'question' && game.currentQuestion >= 0 && !game.answers.has(socket.id)) {
      const q = game.quiz.questions[game.currentQuestion];
      const timeLimit = q.time || game.quiz.timePerQuestion || 20;
      const elapsed = Math.floor((Date.now() - game.questionStartTime) / 1000);
      const remaining = Math.max(1, timeLimit - elapsed);
      if (remaining > 1) {
        socket.emit('player:question', {
          index: game.currentQuestion,
          total: game.quiz.questions.length,
          question: q.question,
          options: q.options,
          timeLimit: remaining
        });
      }
    }

    console.log(`Player ${reclaimed ? 'rejoined' : 'joined'}: ${name} (${game.players.size} players)`);
  });

  // Host starts quiz
  socket.on('host:start', () => {
    if (!game || game.state !== 'lobby') return;
    if (game.players.size === 0) {
      socket.emit('host:error', { message: 'Need at least 1 player to start.' });
      return;
    }
    game.state = 'starting';
    io.to('host').emit('host:quizStarting');
    io.to('players').emit('player:quizStarting');

    setTimeout(() => {
      sendNextQuestion();
    }, 2500);
  });

  // Host advances to next question
  socket.on('host:next', () => {
    if (!game) return;
    if (game.state === 'leaderboard') {
      sendNextQuestion();
    } else if (game.state === 'results') {
      showLeaderboardNow();
    }
  });

  // Host skips to leaderboard from results screen
  socket.on('host:showLeaderboard', () => {
    showLeaderboardNow();
  });

  // Host ends question timer early (iPad button or Spacebar)
  socket.on('host:skipTimer', () => {
    if (!game || game.state !== 'question') return;
    if (game.questionTimer) {
      clearTimeout(game.questionTimer);
      game.questionTimer = null;
    }
    endQuestion();
  });

  // Player submits answer
  socket.on('player:answer', (data) => {
    if (!game || game.state !== 'question') return;
    if (!game.players.has(socket.id)) return;
    if (game.answers.has(socket.id)) return;

    const timeTaken = (Date.now() - game.questionStartTime) / 1000;
    game.answers.set(socket.id, {
      option: data.option,
      timeTaken: timeTaken
    });

    socket.emit('player:answerReceived');

    const activePlayers = Array.from(game.players.values()).filter(p => p.connected !== false).length;
    io.to('host').emit('host:answerCount', {
      count: game.answers.size,
      total: Math.max(activePlayers, game.answers.size)
    });

    // If all connected players have answered, end question early
    if (activePlayers > 0 && game.answers.size >= activePlayers) {
      if (game.questionTimer) {
        clearTimeout(game.questionTimer);
        game.questionTimer = null;
      }
      setTimeout(() => endQuestion(), 500);
    }
  });

  // Host restarts with same players
  socket.on('host:playAgain', () => {
    if (!game) return;
    clearTimers();
    game.currentQuestion = -1;
    game.state = 'lobby';
    game.quiz = loadQuestions();
    for (const [id, p] of game.players) {
      if (p.connected === false) {
        game.players.delete(id);
      } else {
        p.score = 0;
        p.answers = [];
      }
    }
    io.to('host').emit('host:reset', {
      roomCode: game.roomCode,
      title: game.quiz.title,
      questionCount: game.quiz.questions.length,
      players: getPlayerList()
    });
    io.to('players').emit('player:reset');
  });

  // Host creates a brand new game (clears everyone)
  socket.on('host:newGame', () => {
    clearTimers();
    game = createGame();
    game.hostSocket = socket.id;
    io.to('players').emit('player:gameEnded');
    socket.emit('host:created', {
      roomCode: game.roomCode,
      title: game.quiz.title,
      questionCount: game.quiz.questions.length,
      state: game.state
    });
    socket.emit('host:playerList', []);
  });

  // Handle disconnection
  socket.on('disconnect', () => {
    if (!game) return;
    if (game.players.has(socket.id)) {
      const player = game.players.get(socket.id);
      console.log(`Player disconnected: ${player.name}`);
      if (game.state === 'lobby') {
        game.players.delete(socket.id);
        io.to('host').emit('host:playerLeft', {
          name: player.name,
          playerCount: game.players.size,
          players: getPlayerList()
        });
      } else {
        player.connected = false;
      }
    }
  });
});

function sendNextQuestion() {
  if (!game) return;
  clearTimers();
  game.currentQuestion++;

  if (game.currentQuestion >= game.quiz.questions.length) {
    game.state = 'final';
    const leaderboard = getLeaderboard();
    io.to('host').emit('host:final', { leaderboard });
    for (const [socketId, player] of game.players) {
      const rank = leaderboard.findIndex(p => p.id === socketId) + 1;
      io.to(socketId).emit('player:final', {
        name: player.name,
        score: player.score,
        rank: rank,
        total: game.players.size
      });
    }
    return;
  }

  const q = game.quiz.questions[game.currentQuestion];
  const timeLimit = q.time || game.quiz.timePerQuestion || 20;
  const activePlayers = Array.from(game.players.values()).filter(p => p.connected !== false).length;

  game.state = 'question';
  game.answers = new Map();
  game.questionStartTime = Date.now();

  io.to('host').emit('host:question', {
    index: game.currentQuestion,
    total: game.quiz.questions.length,
    question: q.question,
    options: q.options,
    correct: q.correct,
    timeLimit: timeLimit,
    totalPlayers: activePlayers || game.players.size,
    answeredCount: 0
  });

  io.to('players').emit('player:question', {
    index: game.currentQuestion,
    total: game.quiz.questions.length,
    question: q.question,
    options: q.options,
    timeLimit: timeLimit
  });

  game.questionTimer = setTimeout(() => {
    endQuestion();
  }, timeLimit * 1000);
}

function endQuestion() {
  if (!game || game.state !== 'question') return;
  clearTimers();
  game.state = 'results';

  const q = game.quiz.questions[game.currentQuestion];
  const timeLimit = q.time || game.quiz.timePerQuestion || 20;
  const correctIndex = q.correct;

  const optionCounts = [0, 0, 0, 0];
  for (const [socketId, answer] of game.answers) {
    if (answer.option >= 0 && answer.option < 4) {
      optionCounts[answer.option]++;
    }
    const player = game.players.get(socketId);
    if (!player) continue;

    if (answer.option === correctIndex) {
      const points = calculateScore(answer.timeTaken, timeLimit);
      player.score += points;
      player.answers.push({ correct: true, points });
    } else {
      player.answers.push({ correct: false, points: 0 });
    }
  }

  for (const [socketId] of game.players) {
    if (!game.answers.has(socketId)) {
      const player = game.players.get(socketId);
      player.answers.push({ correct: false, points: 0 });
    }
  }

  io.to('host').emit('host:results', {
    correct: correctIndex,
    optionCounts: optionCounts,
    totalAnswers: game.answers.size,
    totalPlayers: game.players.size
  });

  const leaderboard = getLeaderboard();
  for (const [socketId, player] of game.players) {
    const answer = game.answers.get(socketId);
    const lastAnswer = player.answers[player.answers.length - 1];
    const rank = leaderboard.findIndex(p => p.id === socketId) + 1;

    io.to(socketId).emit('player:feedback', {
      correct: lastAnswer.correct,
      points: lastAnswer.points,
      totalScore: player.score,
      rank: rank,
      totalPlayers: game.players.size,
      correctOption: correctIndex,
      correctText: q.options[correctIndex] || '',
      selectedOption: answer ? answer.option : -1
    });
  }

  game.leaderboardTimer = setTimeout(() => {
    showLeaderboardNow();
  }, 4500);
}

server.listen(PORT, () => {
  console.log(`\n  Fairmont Christmas Quiz 2026 Server`);
  console.log(`  ===================================`);
  console.log(`  Players: http://localhost:${PORT}`);
  console.log(`  Host:    http://localhost:${PORT}/host\n`);
});
