// Fairmont Christmas Quiz 2026 — Split Host Dashboard + Auto-Timer + Host Web Audio
(function () {
  'use strict';

  const socket = io();
  const isHostMode =
    window.location.pathname.indexOf('/host') === 0 ||
    window.location.search.indexOf('host=1') !== -1;
  let isHost = false;

  // ---- Built-in Web Audio Sound Effects (Host Only) ----
  const SoundFX = (function () {
    let ctx = null;
    let enabled = false;
    let lastJoinSound = 0;

    function ensureCtx() {
      if (!ctx) {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (AudioCtx) ctx = new AudioCtx();
      }
      if (ctx && ctx.state === 'suspended') {
        ctx.resume().catch(function () {});
      }
      return ctx;
    }

    function tone(freq, startOffset, duration, type, volume) {
      if (!enabled || !isHost) return;
      const c = ensureCtx();
      if (!c) return;
      const now = c.currentTime + startOffset;
      const osc = c.createOscillator();
      const gain = c.createGain();
      osc.type = type || 'sine';
      osc.frequency.setValueAtTime(freq, now);
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.exponentialRampToValueAtTime(volume || 0.16, now + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
      osc.connect(gain);
      gain.connect(c.destination);
      osc.start(now);
      osc.stop(now + duration + 0.02);
    }

    return {
      toggle: function () {
        enabled = !enabled;
        if (enabled) {
          ensureCtx();
          tone(523.25, 0, 0.14, 'triangle', 0.18);
          tone(659.25, 0.11, 0.18, 'triangle', 0.18);
        }
        return enabled;
      },
      join: function () {
        const now = Date.now();
        if (now - lastJoinSound < 350) return;
        lastJoinSound = now;
        tone(587.33, 0, 0.1, 'sine', 0.1);
      },
      start: function () {
        tone(523.25, 0, 0.14, 'triangle', 0.18);
        tone(659.25, 0.14, 0.14, 'triangle', 0.18);
        tone(783.99, 0.28, 0.25, 'triangle', 0.2);
      },
      tick: function (remaining) {
        const freq = remaining <= 1 ? 880 : 660;
        tone(freq, 0, 0.09, 'triangle', remaining <= 1 ? 0.22 : 0.15);
      },
      reveal: function () {
        tone(523.25, 0, 0.18, 'triangle', 0.2);
        tone(659.25, 0.09, 0.22, 'triangle', 0.2);
        tone(783.99, 0.18, 0.32, 'triangle', 0.22);
      },
      fanfare: function () {
        const notes = [
          [523.25, 0.00, 0.16],
          [659.25, 0.14, 0.16],
          [783.99, 0.28, 0.16],
          [1046.5, 0.44, 0.48],
          [783.99, 0.44, 0.48],
          [659.25, 0.44, 0.48]
        ];
        notes.forEach(function (n) {
          tone(n[0], n[1], n[2], 'triangle', 0.2);
        });
      }
    };
  })();

  const screens = {
    landing: document.getElementById('landing'),
    waiting: document.getElementById('waiting'),
    pStarting: document.getElementById('pStarting'),
    answer: document.getElementById('answer'),
    answered: document.getElementById('answered'),
    feedback: document.getElementById('feedback'),
    pFinal: document.getElementById('pFinal'),
    lobby: document.getElementById('lobby'),
    hStarting: document.getElementById('hStarting'),
    question: document.getElementById('question'),
    hFinal: document.getElementById('hFinal'),
    noGame: document.getElementById('noGame')
  };

  const landing = {
    nameInput: document.getElementById('nameInput'),
    joinBtn: document.getElementById('joinBtn'),
    errorMsg: document.getElementById('errorMsg')
  };

  const player = {
    waitingName: document.getElementById('waitingName'),
    questionCounter: document.getElementById('pQuestionCounter'),
    timer: document.getElementById('pTimer'),
    questionText: document.getElementById('pQuestionText'),
    options: document.getElementById('pOptions'),
    feedbackIcon: document.getElementById('feedbackIcon'),
    feedbackText: document.getElementById('feedbackText'),
    feedbackCorrectAns: document.getElementById('feedbackCorrectAns'),
    feedbackPoints: document.getElementById('feedbackPoints'),
    feedbackRank: document.getElementById('feedbackRank'),
    feedbackTotal: document.getElementById('feedbackTotal'),
    finalRank: document.getElementById('pFinalRank'),
    finalName: document.getElementById('pFinalName'),
    finalScore: document.getElementById('pFinalScore')
  };

  const host = {
    topBar: document.getElementById('hostTopBar'),
    pauseToggleBtn: document.getElementById('pauseToggleBtn'),
    soundToggleBtn: document.getElementById('soundToggleBtn'),
    topNewGameBtn: document.getElementById('topNewGameBtn'),
    quizTitle: document.getElementById('quizTitle'),
    quizSubtitle: document.getElementById('quizSubtitle'),
    lobbyJoinUrl: document.getElementById('lobbyJoinUrl'),
    playerCount: document.getElementById('playerCount'),
    playersGrid: document.getElementById('playersGrid'),
    startBtn: document.getElementById('startBtn'),
    questionProgress: document.getElementById('questionProgress'),
    questionCounter: document.getElementById('questionCounter'),
    answerCount: document.getElementById('answerCount'),
    answerTotal: document.getElementById('answerTotal'),
    timerContainer: document.getElementById('timerContainer'),
    timerProgress: document.getElementById('timerProgress'),
    timerNumber: document.getElementById('timerNumber'),
    revealBanner: document.getElementById('revealBanner'),
    revealNextText: document.getElementById('revealNextText'),
    questionText: document.getElementById('questionText'),
    optionsGrid: document.getElementById('optionsGrid'),
    skipTimerBtn: document.getElementById('skipTimerBtn'),
    nextNowBtn: document.getElementById('nextNowBtn'),
    leaderboardSub: document.getElementById('leaderboardSub'),
    leaderboardList: document.getElementById('leaderboardList'),
    podium: document.getElementById('podium'),
    finalScores: document.getElementById('finalScores'),
    playAgainBtn: document.getElementById('playAgainBtn'),
    newGameBtn: document.getElementById('newGameBtn'),
    celebration: document.getElementById('celebration')
  };

  const optionLetters = ['A', 'B', 'C', 'D'];
  const optionClasses = ['option-a', 'option-b', 'option-c', 'option-d'];

  let playerName = '';
  let playerTimerInterval = null;
  let hostTimerInterval = null;
  let autoCountdownInterval = null;
  let hasAnswered = false;
  let currentQuestion = null;
  let isPaused = false;
  let lastQuestionIsLast = false;

  function showScreen(name) {
    Object.values(screens).forEach(function (s) { s.classList.remove('active'); });
    if (screens[name]) screens[name].classList.add('active');
    window.scrollTo(0, 0);
  }

  function updatePauseButton() {
    host.pauseToggleBtn.classList.toggle('paused-on', isPaused);
    host.pauseToggleBtn.textContent = isPaused ? 'Resume Auto-Next' : 'Pause Auto-Next';
  }

  // ---- Host Top Bar Controls ----
  host.soundToggleBtn.addEventListener('click', function () {
    const on = SoundFX.toggle();
    host.soundToggleBtn.classList.remove('sound-prompt', 'sound-on', 'sound-muted');
    if (on) {
      host.soundToggleBtn.classList.add('sound-on');
      host.soundToggleBtn.textContent = 'Sound On';
    } else {
      host.soundToggleBtn.classList.add('sound-muted');
      host.soundToggleBtn.textContent = 'Sound Muted';
    }
  });

  host.pauseToggleBtn.addEventListener('click', function () {
    socket.emit('host:togglePause');
  });

  host.topNewGameBtn.addEventListener('click', function () {
    if (confirm('Start a brand new quiz game and clear all current players?')) {
      socket.emit('host:newGame');
    }
  });

  // Auto-enter host mode on /host
  if (isHostMode) {
    isHost = true;
    host.topBar.classList.remove('hidden');
    if (host.lobbyJoinUrl && window.location.host) {
      host.lobbyJoinUrl.textContent = window.location.host;
    }
    socket.emit('host:create');
  } else {
    landing.nameInput.focus();
  }

  // ---- Landing page (Player Join) ----
  landing.joinBtn.addEventListener('click', doJoin);
  landing.nameInput.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') doJoin();
  });

  function doJoin() {
    var name = landing.nameInput.value.trim();
    if (!name) {
      landing.errorMsg.textContent = 'Please type your name.';
      return;
    }
    landing.errorMsg.textContent = '';
    landing.joinBtn.disabled = true;
    landing.joinBtn.textContent = 'Joining...';
    socket.emit('player:join', { name: name });
  }

  // ---- Render Always-Visible Live Leaderboard ----
  function renderLiveLeaderboard(leaderboard, showDeltas) {
    host.leaderboardList.innerHTML = '';
    var total = leaderboard.length;
    host.leaderboardSub.textContent =
      total > 10
        ? 'Top 10 of ' + total + ' players'
        : total + (total === 1 ? ' player' : ' players');

    leaderboard.slice(0, 10).forEach(function (p, i) {
      var li = document.createElement('li');
      li.className = 'leaderboard-item';
      if (i === 0) li.classList.add('top-1');
      if (i === 1) li.classList.add('top-2');
      if (i === 2) li.classList.add('top-3');
      var deltaHtml =
        showDeltas && p.lastPoints > 0
          ? '<div class="leaderboard-delta">+' + p.lastPoints.toLocaleString() + '</div>'
          : '';
      li.innerHTML =
        '<div class="leaderboard-rank">' + p.rank + '</div>' +
        '<div class="leaderboard-name">' + escapeHtml(p.name) + '</div>' +
        deltaHtml +
        '<div class="leaderboard-score">' + p.score.toLocaleString() + '</div>';
      host.leaderboardList.appendChild(li);
    });
  }

  // ---- HOST events ----
  socket.on('host:created', function (data) {
    if (!isHost) return;
    isPaused = Boolean(data.paused);
    updatePauseButton();
    host.quizTitle.textContent = data.title;
    host.quizSubtitle.textContent = data.questionCount + ' questions · Auto-advances on timer';
    if (!data.state || data.state === 'lobby') {
      host.pauseToggleBtn.classList.add('hidden');
      showScreen('lobby');
    }
  });

  socket.on('host:pauseState', function (data) {
    if (!isHost) return;
    isPaused = Boolean(data.paused);
    updatePauseButton();
    if (isPaused) {
      stopAutoCountdown();
      if (!host.revealBanner.classList.contains('hidden')) {
        host.revealNextText.textContent = 'Paused. Tap Resume or ' + host.nextNowBtn.textContent;
      }
    }
  });

  socket.on('host:autoCountdown', function (data) {
    if (!isHost) return;
    startAutoCountdown(data.seconds, lastQuestionIsLast);
  });

  socket.on('host:playerJoined', function (data) {
    if (!isHost) return;
    host.playerCount.textContent = data.playerCount;
    renderPlayers(data.players);
    host.startBtn.disabled = false;
    if (data.leaderboard) renderLiveLeaderboard(data.leaderboard, false);
    SoundFX.join();
  });

  socket.on('host:playerLeft', function (data) {
    if (!isHost) return;
    host.playerCount.textContent = data.playerCount;
    renderPlayers(data.players);
    if (data.playerCount === 0) host.startBtn.disabled = true;
  });

  socket.on('host:playerList', function (players) {
    if (!isHost) return;
    host.playerCount.textContent = players.length;
    renderPlayers(players);
    host.startBtn.disabled = players.length === 0;
  });

  function renderPlayers(players) {
    host.playersGrid.innerHTML = '';
    players.forEach(function (p) {
      var chip = document.createElement('div');
      chip.className = 'player-chip';
      chip.textContent = p.name;
      host.playersGrid.appendChild(chip);
    });
  }

  host.startBtn.addEventListener('click', function () {
    socket.emit('host:start');
  });

  socket.on('host:quizStarting', function () {
    if (!isHost) return;
    SoundFX.start();
    host.pauseToggleBtn.classList.remove('hidden');
    showScreen('hStarting');
  });

  socket.on('host:question', function (data) {
    if (!isHost) return;
    currentQuestion = data;
    stopHostTimer();
    stopAutoCountdown();

    isPaused = Boolean(data.paused);
    updatePauseButton();
    host.pauseToggleBtn.classList.remove('hidden');

    host.questionProgress.innerHTML = '';
    for (var i = 0; i < data.total; i++) {
      var dot = document.createElement('div');
      dot.className = 'progress-dot';
      if (i < data.index) dot.classList.add('completed');
      if (i === data.index) dot.classList.add('current');
      host.questionProgress.appendChild(dot);
    }

    host.questionCounter.textContent = 'Question ' + (data.index + 1) + ' of ' + data.total;
    host.answerCount.textContent = String(data.answeredCount || 0);
    host.answerTotal.textContent = String(data.totalPlayers || 0);
    host.questionText.textContent = data.question;

    host.timerContainer.classList.remove('hidden');
    host.revealBanner.classList.add('hidden');
    host.skipTimerBtn.classList.remove('hidden');
    host.nextNowBtn.classList.add('hidden');

    host.optionsGrid.innerHTML = '';
    data.options.forEach(function (opt, i) {
      var block = document.createElement('div');
      block.className = 'option-block ' + optionClasses[i];
      block.innerHTML =
        '<span class="option-letter">' + optionLetters[i] + '</span>' +
        '<span>' + escapeHtml(opt) + '</span>' +
        '<span class="option-count"></span>';
      host.optionsGrid.appendChild(block);
    });

    if (data.leaderboard) {
      renderLiveLeaderboard(data.leaderboard, false);
    }

    showScreen('question');
    if (data.timeLimit > 0) startHostTimer(data.timeLimit);
  });

  host.skipTimerBtn.addEventListener('click', function () {
    socket.emit('host:skipTimer');
  });

  host.nextNowBtn.addEventListener('click', function () {
    socket.emit('host:next');
  });

  socket.on('host:answerCount', function (data) {
    if (!isHost) return;
    host.answerCount.textContent = data.count;
    host.answerTotal.textContent = data.total;
  });

  socket.on('host:results', function (data) {
    if (!isHost) return;
    stopHostTimer();
    SoundFX.reveal();
    if (!currentQuestion) return;

    lastQuestionIsLast = Boolean(data.isLast);

    // Highlight correct answer and show vote counts right inside the main pane
    var blocks = host.optionsGrid.querySelectorAll('.option-block');
    blocks.forEach(function (block, i) {
      block.classList.add(i === data.correct ? 'correct' : 'incorrect');
      block.classList.add('show-count');
      var cnt = block.querySelector('.option-count');
      if (cnt) cnt.textContent = String(data.optionCounts[i] || 0);
    });

    // Update the always-visible live leaderboard immediately with +points
    if (data.leaderboard) {
      renderLiveLeaderboard(data.leaderboard, true);
    }

    host.timerContainer.classList.add('hidden');
    host.revealBanner.classList.remove('hidden');
    host.skipTimerBtn.classList.add('hidden');
    host.nextNowBtn.classList.remove('hidden');
    host.nextNowBtn.textContent = data.isLast ? 'Show Final Winners Now' : 'Next Question Now';

    if (data.paused) {
      host.revealNextText.textContent = 'Paused. Tap Resume or ' + host.nextNowBtn.textContent;
    } else {
      startAutoCountdown(data.autoAdvanceSeconds || 6, data.isLast);
    }
  });

  socket.on('host:final', function (data) {
    if (!isHost) return;
    stopHostTimer();
    stopAutoCountdown();
    host.pauseToggleBtn.classList.add('hidden');
    SoundFX.fanfare();
    var lb = data.leaderboard;

    host.podium.innerHTML = '';
    var displayOrder = [
      { index: 1, place: 'second', label: '2nd' },
      { index: 0, place: 'first', label: '1st' },
      { index: 2, place: 'third', label: '3rd' }
    ];

    displayOrder.forEach(function (item) {
      var p = lb[item.index];
      if (!p) return;
      var div = document.createElement('div');
      div.className = 'podium-place';
      div.innerHTML =
        '<div class="podium-name">' + escapeHtml(p.name) + '</div>' +
        '<div class="podium-score">' + p.score.toLocaleString() + ' pts</div>' +
        '<div class="podium-block ' + item.place + '">' + item.label + '</div>';
      host.podium.appendChild(div);
    });

    host.finalScores.innerHTML = '';
    lb.slice(3, 10).forEach(function (p) {
      var li = document.createElement('li');
      li.className = 'final-score-item';
      li.innerHTML =
        '<span class="rank">' + p.rank + '</span>' +
        '<span class="name">' + escapeHtml(p.name) + '</span>' +
        '<span class="score">' + p.score.toLocaleString() + '</span>';
      host.finalScores.appendChild(li);
    });

    createCelebration();
    showScreen('hFinal');
  });

  host.playAgainBtn.addEventListener('click', function () {
    socket.emit('host:playAgain');
  });

  host.newGameBtn.addEventListener('click', function () {
    socket.emit('host:newGame');
  });

  socket.on('host:reset', function (data) {
    if (!isHost) return;
    stopHostTimer();
    stopAutoCountdown();
    isPaused = false;
    updatePauseButton();
    host.pauseToggleBtn.classList.add('hidden');
    host.quizTitle.textContent = data.title;
    host.quizSubtitle.textContent = data.questionCount + ' questions · Auto-advances on timer';
    renderPlayers(data.players);
    host.playerCount.textContent = data.players.length;
    host.startBtn.disabled = data.players.length === 0;
    host.celebration.innerHTML = '';
    showScreen('lobby');
  });

  socket.on('host:error', function (data) {
    if (isHost) alert(data.message);
  });

  document.addEventListener('keydown', function (e) {
    if (isHost && e.code === 'Space' && screens.question.classList.contains('active')) {
      e.preventDefault();
      if (!host.skipTimerBtn.classList.contains('hidden')) {
        socket.emit('host:skipTimer');
      } else {
        socket.emit('host:next');
      }
    }
  });

  // ---- PLAYER events ----
  socket.on('player:joined', function (data) {
    if (isHost) return;
    playerName = data.name;
    player.waitingName.textContent = playerName;
    showScreen('waiting');
  });

  socket.on('player:error', function (data) {
    if (isHost) return;
    landing.errorMsg.textContent = data.message;
    landing.joinBtn.disabled = false;
    landing.joinBtn.textContent = 'Join Quiz';
  });

  socket.on('player:quizStarting', function () {
    if (isHost) return;
    showScreen('pStarting');
  });

  socket.on('player:question', function (data) {
    if (isHost) return;
    hasAnswered = false;
    stopPlayerTimer();

    player.questionCounter.textContent = 'Question ' + (data.index + 1) + ' of ' + data.total;
    player.questionText.textContent = data.question;

    player.options.innerHTML = '';
    data.options.forEach(function (opt, i) {
      var btn = document.createElement('button');
      btn.className = 'player-option-btn ' + optionClasses[i];
      btn.innerHTML = '<span class="letter">' + optionLetters[i] + '</span><span>' + escapeHtml(opt) + '</span>';
      btn.addEventListener('click', function () { selectAnswer(i, btn); });
      player.options.appendChild(btn);
    });

    showScreen('answer');
    startPlayerTimer(data.timeLimit);
  });

  function selectAnswer(option, btn) {
    if (hasAnswered) return;
    hasAnswered = true;
    var buttons = player.options.querySelectorAll('.player-option-btn');
    buttons.forEach(function (b) {
      b.disabled = true;
      if (b === btn) b.classList.add('selected');
    });
    socket.emit('player:answer', { option: option });
  }

  socket.on('player:answerReceived', function () {
    if (isHost) return;
    stopPlayerTimer();
    showScreen('answered');
  });

  socket.on('player:feedback', function (data) {
    if (isHost) return;
    stopPlayerTimer();

    if (data.correct) {
      player.feedbackIcon.textContent = '\u2713';
      player.feedbackIcon.style.color = 'var(--correct-green)';
      player.feedbackText.textContent = 'Correct!';
      player.feedbackText.className = 'feedback-text correct';
      player.feedbackCorrectAns.textContent = '';
      player.feedbackPoints.textContent = '+' + data.points.toLocaleString() + ' pts';
    } else {
      player.feedbackIcon.textContent = '\u2717';
      player.feedbackIcon.style.color = 'var(--incorrect-red)';
      player.feedbackText.textContent = 'Not quite!';
      player.feedbackText.className = 'feedback-text incorrect';
      player.feedbackCorrectAns.textContent = data.correctText ? 'Answer: ' + data.correctText : '';
      player.feedbackPoints.textContent = '0 pts';
    }

    player.feedbackRank.textContent = 'Rank: ' + data.rank + ' of ' + data.totalPlayers;
    player.feedbackTotal.textContent = 'Total score: ' + data.totalScore.toLocaleString();
    showScreen('feedback');
  });

  socket.on('player:final', function (data) {
    if (isHost) return;
    stopPlayerTimer();
    var suffix = getOrdinalSuffix(data.rank);
    player.finalRank.textContent = data.rank + suffix;
    player.finalName.textContent = data.name;
    player.finalScore.textContent = data.score.toLocaleString() + ' points';
    showScreen('pFinal');
  });

  socket.on('player:reset', function () {
    if (isHost) return;
    showScreen('waiting');
  });

  socket.on('player:gameEnded', function () {
    if (isHost) return;
    showScreen('noGame');
  });

  // ---- Timers ----
  function startHostTimer(seconds) {
    var remaining = seconds;
    var circumference = 2 * Math.PI * 50;
    host.timerProgress.style.strokeDasharray = circumference;
    host.timerProgress.style.strokeDashoffset = '0';
    host.timerProgress.classList.remove('warning');
    host.timerNumber.classList.remove('warning');
    host.timerNumber.textContent = remaining;

    hostTimerInterval = setInterval(function () {
      remaining--;
      if (remaining < 0) remaining = 0;
      host.timerNumber.textContent = remaining;
      var offset = circumference * (1 - remaining / seconds);
      host.timerProgress.style.strokeDashoffset = offset;
      if (remaining <= 5 && remaining > 0) {
        host.timerProgress.classList.add('warning');
        host.timerNumber.classList.add('warning');
        SoundFX.tick(remaining);
      }
      if (remaining <= 0) stopHostTimer();
    }, 1000);
  }

  function stopHostTimer() {
    if (hostTimerInterval) {
      clearInterval(hostTimerInterval);
      hostTimerInterval = null;
    }
  }

  function startAutoCountdown(seconds, isLast) {
    stopAutoCountdown();
    var rem = seconds;
    var label = isLast ? 'Final winners in ' : 'Next question in ';
    host.revealNextText.textContent = label + rem + 's...';
    autoCountdownInterval = setInterval(function () {
      rem--;
      if (rem <= 0) {
        stopAutoCountdown();
        host.revealNextText.textContent = isLast ? 'Loading winners...' : 'Loading next question...';
      } else {
        host.revealNextText.textContent = label + rem + 's...';
      }
    }, 1000);
  }

  function stopAutoCountdown() {
    if (autoCountdownInterval) {
      clearInterval(autoCountdownInterval);
      autoCountdownInterval = null;
    }
  }

  function startPlayerTimer(seconds) {
    var remaining = seconds;
    player.timer.textContent = remaining;
    player.timer.classList.remove('warning');

    playerTimerInterval = setInterval(function () {
      remaining--;
      if (remaining < 0) remaining = 0;
      player.timer.textContent = remaining;
      if (remaining <= 5) player.timer.classList.add('warning');
      if (remaining <= 0) {
        stopPlayerTimer();
        if (!hasAnswered) {
          var buttons = player.options.querySelectorAll('.player-option-btn');
          buttons.forEach(function (b) { b.disabled = true; });
        }
      }
    }, 1000);
  }

  function stopPlayerTimer() {
    if (playerTimerInterval) {
      clearInterval(playerTimerInterval);
      playerTimerInterval = null;
    }
  }

  // ---- Helpers ----
  function createCelebration() {
    host.celebration.innerHTML = '';
    var colours = ['#FFD700', '#F37021', '#22C55E', '#3B82F6', '#EF4444', '#FFFFFF'];
    for (var i = 0; i < 65; i++) {
      var sparkle = document.createElement('div');
      sparkle.className = 'sparkle';
      sparkle.style.left = Math.random() * 100 + '%';
      sparkle.style.backgroundColor = colours[Math.floor(Math.random() * colours.length)];
      sparkle.style.animationDelay = Math.random() * 2 + 's';
      sparkle.style.animationDuration = (2 + Math.random() * 2) + 's';
      sparkle.style.width = (5 + Math.random() * 8) + 'px';
      sparkle.style.height = sparkle.style.width;
      host.celebration.appendChild(sparkle);
    }
  }

  function getOrdinalSuffix(n) {
    var s = ['th', 'st', 'nd', 'rd'];
    var v = n % 100;
    return s[(v - 20) % 10] || s[v] || s[0];
  }

  function escapeHtml(text) {
    var div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
  }
})();
