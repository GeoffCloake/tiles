// assets/js/core/moves.js
// Every change to a game goes through applyMove(state, move, rules).
//
//   { type: 'place', player, tileId, rotation, x, y }
//   { type: 'skip',  player, reason: 'skip' | 'timeout' }
//
// applyMove never modifies the state it is given: it works on a copy and
// returns { ok, state, events } (or { ok: false, error, state } unchanged).
// Accepted moves are appended to state.log, so a game can be replayed from
// its starting state (or seed + config) and its log.
//
// `rules` is { tileSet, ruleset, scoringSystem }: the shared rule objects
// (options only). Rotation is not a move: the place move records it.

import { nextFloat } from '../utils/rng.js?v=4.43';

// Gives rules and scoring the interface they read (boardState, boardSize,
// playerManager.players, getCurrentPlayer, ...) over a plain state.
export class StateView {
  constructor(state, rules) {
    this.state = state;
    this.tileSet = rules.tileSet;
    this.ruleset = rules.ruleset;
    this.scoringSystem = rules.scoringSystem;
  }
  get boardSize() { return this.state.boardSize; }
  get boardState() { return this.state.boardState; }
  get players() { return this.state.players; }
  get bestPaths() { return this.state.bestPaths; }
  get firstMove() { return this.state.firstMove; }
  get _ended() { return this.state.ended; }
  get playerManager() { return this; }
  get currentPlayerIndex() { return this.state.currentPlayerIndex; }
  getCurrentPlayer() { return this.state.players[this.state.currentPlayerIndex]; }
  getPlayerById(id) { return this.state.players.find(p => p.id === id); }
  emit() {}

  // Seeded random source, id generator and tile-cap counts for the tile set.
  tileCtx() {
    const s = this.state;
    return {
      random: () => nextFloat(s.rng),
      newId: () => `t${s.nextTileId++}`,
      counts: s.tileCounts,
    };
  }
}

const reject = (state, error) => ({ ok: false, error, state, events: [] });

export function applyMove(state, move, rules) {
  if (!move || !state) return reject(state, 'No move');
  if (state.ended) return reject(state, 'Game over');
  if (move.player !== state.currentPlayerIndex) return reject(state, 'Not your turn');

  switch (move.type) {
    case 'place': return applyPlace(state, move, rules);
    case 'skip':  return applySkip(state, move, rules);
    default:      return reject(state, `Unknown move type: ${move.type}`);
  }
}

function applyPlace(state, move, rules) {
  const { x, y } = move;
  const pos = { x, y };
  if (!(x >= 0 && x < state.boardSize && y >= 0 && y < state.boardSize)) return reject(state, 'Off the board');
  if (state.boardState[y][x]) return reject(state, 'Position already occupied');

  const current = state.players[state.currentPlayerIndex];
  const rackTile = current?.tiles.find(t => t.id === move.tileId);
  if (!rackTile) return reject(state, 'Tile not in rack');

  const rotation = (((move.rotation || 0) % 4) + 4) % 4;
  // Validate on the unchanged state before paying for a copy.
  if (!rules.ruleset.isValidPlacement(new StateView(state, rules), pos, { ...rackTile, rotation })) {
    return reject(state, 'Invalid placement');
  }

  const s = structuredClone(state);
  const view = new StateView(s, rules);
  const player = s.players[s.currentPlayerIndex];
  const playerIndex = s.currentPlayerIndex;
  const tile = { ...player.tiles.find(t => t.id === move.tileId), rotation };
  const events = [];

  // Score against the board before the tile goes down.
  const result = rules.scoringSystem.calculateScore(view, pos, tile);
  const score = typeof result === 'object' ? result.total : result;
  const bonus = typeof result === 'object' ? result.bonus : 0;
  const breakdown = typeof result === 'object' ? result.breakdown : null;
  if (result?.bestPath) s.bestPaths[result.bestPath.playerId] = result.bestPath.entry;
  if (result && 'path' in result) events.push({ type: 'pathUpdate', playerId: player.id, path: result.path });

  s.boardState[y][x] = tile;

  // Placed circles tiles become claimable bonus tiles on the board, matching
  // the pre-placed border bonus tiles. Scoring already awarded the circles bonus.
  if (tile.centerPattern === 'circles' && !tile.isBonusTile) {
    tile.isBonusTile = true;
    tile.claimed = false;
  }

  addScore(player, score, bonus, breakdown);
  events.push({ type: 'scoreUpdate', playerId: player.id });

  // Claim bonus tiles now connected to this player's street path. Scoring
  // returns updated tile copies; they are written here.
  const claimed = rules.scoringSystem.claimBonusTiles?.(view, player, pos) ?? [];
  for (const c of claimed) s.boardState[c.y][c.x] = c.tile;

  let claimScore = 0;
  const claimBonus = rules.scoringSystem.options?.claimBonus ?? 0;
  const newlyClaimed = claimed.filter(c => !c.connected);
  if (claimBonus > 0 && newlyClaimed.length > 0) {
    const pts = claimBonus * newlyClaimed.length;
    claimScore += pts;
    addScore(player, pts, pts, [{ key: 'borderClaim', label: `Border Claim (×${newlyClaimed.length})`, points: pts }]);
    events.push({ type: 'scoreUpdate', playerId: player.id });
  }
  const connectBonus = rules.scoringSystem.options?.connectBonus ?? 0;
  const newlyConnected = claimed.filter(c => !!c.connected);
  if (connectBonus > 0 && newlyConnected.length > 0) {
    const pts = connectBonus * newlyConnected.length;
    claimScore += pts;
    addScore(player, pts, pts, [{ key: 'borderConnect', label: `Centre Connected (×${newlyConnected.length})`, points: pts }]);
    events.push({ type: 'scoreUpdate', playerId: player.id });
  }

  // Replace the played tile from the seeded tile set (special start tiles and
  // capped players get nothing back).
  const isSpecialTile = !!tile.isSpecialStart;
  if (!isSpecialTile) player.tilesPlayed = (player.tilesPlayed || 0) + 1;
  const limitReached = s.maxTilesPerPlayer > 0 && (player.tilesPlayed || 0) >= s.maxTilesPerPlayer;
  const newTile = isSpecialTile || limitReached
    ? null
    : rules.tileSet.generateTile(playerIndex, s.players.length, view.tileCtx());
  const ri = player.tiles.findIndex(t => t.id === move.tileId);
  if (ri !== -1) player.tiles.splice(ri, 1);
  if (newTile) player.tiles.push(newTile);

  s.firstMove = false;
  s.consecutiveSkips = 0;
  s.turn = (s.turn || 0) + 1;
  s.log.push(logEntry(move, { rotation }));

  advanceTurn(s, view, rules, events);

  events.push({
    type: 'tilePlaced', position: pos, x, y, tile,
    score: score + claimScore, bonus: bonus + claimScore, breakdown, claimed,
  });
  events.push({ type: 'scoreUpdate', playerId: player.id });

  return { ok: true, state: s, events, score };
}

function applySkip(state, move, rules) {
  const s = structuredClone(state);
  const view = new StateView(s, rules);
  const events = [];

  s.consecutiveSkips = (s.consecutiveSkips || 0) + 1;
  s.turn = (s.turn || 0) + 1;
  s.log.push(logEntry(move, { reason: move.reason || 'skip' }));

  // Every player passed in a row: nobody is going to move, end the game.
  if (s.consecutiveSkips >= s.players.length) endGame(s, view, rules, events);
  else advanceTurn(s, view, rules, events);

  return { ok: true, state: s, events };
}

const logEntry = (move, extra) => {
  const { type, player, tileId, x, y } = move;
  return type === 'place' ? { type, player, tileId, x, y, ...extra } : { type, player, ...extra };
};

function addScore(player, points, bonusPoints = 0, breakdown = null) {
  player.score += points;
  if (bonusPoints) player.bonusScore += bonusPoints;
  if (Array.isArray(breakdown)) {
    breakdown.forEach(({ key, label, points: p }) => {
      if (!p || !key) return;
      const entry = player.tally[key] || { label, points: 0 };
      entry.points += p;
      player.tally[key] = entry;
    });
  }
}

function advanceTurn(s, view, rules, events) {
  s.currentPlayerIndex = (s.currentPlayerIndex + 1) % s.players.length;
  events.push({ type: 'turnChange' });
  if (isGameOver(view, rules)) endGame(s, view, rules, events);
}

// Board full, or no player has a placeable tile in any rotation.
export function isGameOver(view, rules) {
  const board = view.boardState;
  if (board.every(row => row.every(cell => cell !== null))) return true;
  const canMove = view.players.some(player =>
    player.tiles.some(tile => {
      for (let rotation = 0; rotation < 4; rotation++) {
        if (rules.ruleset.getValidMoves(view, { ...tile, rotation }).length > 0) return true;
      }
      return false;
    })
  );
  return !canMove;
}

export function endGame(s, view, rules, events) {
  const finalScores = s.players.map(player => {
    const result = rules.scoringSystem.getFinalScore(view, player);
    if (typeof result === 'object') {
      return { id: player.id, name: player.name, score: result.total, base: result.base, bonus: result.bonus, path: result.path };
    }
    return { id: player.id, name: player.name, score: result };
  });
  finalScores.sort((a, b) => b.score - a.score);
  s.ended = true;
  s.finalScores = finalScores;
  events.push({ type: 'gameEnd', finalScores });
}
