// assets/js/core/turn-timer.js
// Per-turn countdown. Lives outside the game state (no setInterval in
// GameState): it listens for turn changes, ticks via 'turnTimerUpdate' and,
// on expiry, passes the turn exactly as Skip does.

export class TurnTimer {
  constructor() {
    this.gameState = null;
    this.limit = 0;
    this._interval = null;
    this._onTurn = () => this.restart();
    this._onEnd = () => this.stop();
  }

  get enabled() { return this.limit > 0; }

  // Bind to a game. seconds = 0 disables the timer (and clears the display).
  attach(gameState, seconds = 0) {
    this.detach();
    this.gameState = gameState;
    this.limit = seconds > 0 ? seconds : 0;
    gameState.on('turnChange', this._onTurn);
    gameState.on('gameEnd', this._onEnd);
    if (this.enabled) this.restart();
    else gameState.emit('turnTimerUpdate', 0);
  }

  detach() {
    this.stop();
    if (this.gameState) {
      this.gameState.off('turnChange', this._onTurn);
      this.gameState.off('gameEnd', this._onEnd);
    }
    this.gameState = null;
  }

  // Give the current player a full turn.
  restart() {
    this.stop();
    const gs = this.gameState;
    if (!gs || !this.enabled || gs._ended) return;

    let timeLeft = this.limit;
    gs.emit('turnTimerUpdate', timeLeft);
    this._interval = setInterval(() => {
      timeLeft--;
      gs.emit('turnTimerUpdate', timeLeft);
      if (timeLeft <= 0) {
        this.stop();
        // Expiry is a pass: same path as Skip (counts toward a full round of
        // passes, then the turn advances and this timer restarts).
        gs.playerManager.skipTurn('timeout');
      }
    }, 1000);
  }

  stop() {
    if (this._interval) {
      clearInterval(this._interval);
      this._interval = null;
    }
  }
}
