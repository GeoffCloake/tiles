// assets/js/core/game-state.js
import { PlayerManager, normalizePlayer } from './player-state.js?v=4.43';
import { DEFAULT_BOARD_SIZE, DEFAULT_RACK_SIZE } from '../utils/game-utils.js?v=4.43';
import { placeInitialTiles } from '../utils/initial-tiles-utils.js?v=4.43';
import { createRng, nextFloat, randomSeed } from '../utils/rng.js?v=4.43';

export const STATE_VERSION = 2;

const newGameId = () => `${Date.now().toString(36)}-${randomSeed().toString(36)}`;

// The whole game as plain, JSON-serialisable data. Everything that decides
// what happens next lives here (board, racks, scores, turn, tile counts, path
// progress, RNG), so a game can be saved, sent online and restored exactly.
export function createEmptyState({ boardSize, rackSize, maxTilesPerPlayer = 0, seed, rulesConfig = null } = {}) {
    const size = boardSize || DEFAULT_BOARD_SIZE;
    return {
        version: STATE_VERSION,
        gameId: newGameId(),
        config: rulesConfig,
        boardSize: size,
        rackSize: rackSize || DEFAULT_RACK_SIZE,
        maxTilesPerPlayer: maxTilesPerPlayer || 0,
        boardState: Array.from({ length: size }, () => Array(size).fill(null)),
        players: [],
        currentPlayerIndex: 0,
        turn: 0,
        firstMove: true,
        consecutiveSkips: 0,   // passes in a row; a full round of passes ends the game
        ended: false,
        finalScores: null,
        tileCounts: {},        // playerIndex -> per-tile-type counts dealt (tile caps)
        bestPaths: {},         // playerId -> { length, score, borderReached } (instant path scoring)
        rng: createRng(seed),
        nextTileId: 1,
    };
}

// Key/value maps must stay plain objects. PHP's json_decode(..., true) turns
// an empty {} into [] (and {"0":..,"1":..} into a list) when a snapshot goes
// through sync.php; an array would silently drop string keys later.
const asMap = (v) => (v && typeof v === 'object' ? { ...v } : {});

// Fill in anything an older snapshot lacks, and copy so the caller's object
// is never shared with the live game.
export function normalizeState(raw) {
    const s = JSON.parse(JSON.stringify(raw || {}));
    const base = createEmptyState({ boardSize: s.boardSize, rackSize: s.rackSize });
    const out = { ...base, ...s };
    out.version = STATE_VERSION;
    out.players = (s.players || []).map(normalizePlayer);
    out.tileCounts = Object.fromEntries(Object.entries(asMap(s.tileCounts)).map(([k, v]) => [k, asMap(v)]));
    out.bestPaths = asMap(s.bestPaths);
    out.rng = s.rng || base.rng;
    out.ended = !!s.ended;
    out.finalScores = s.finalScores || null;
    return out;
}

// GameState is the facade the UI, rules and AI talk to. It owns the plain
// `state` plus things that are not game data: the event emitter, the current
// selection/rotation, the online input lock and broadcast hook.
export class GameState {
    constructor(config) {
        this.tileSet = config.tileSet;
        this.ruleset = config.ruleset;
        this.scoringSystem = config.scoringSystem;

        this.state = createEmptyState(config);

        this.selectedTile = null;
        this.currentRotation = 0;

        // Online play: when locked, local input (select/rotate/place) is ignored
        // because it isn't this device's turn. Set by the OnlineManager.
        this.inputLocked = false;
        // Optional hook invoked after a committed local move, so the online
        // layer can broadcast the resulting snapshot. No-op in hotseat play.
        this.onLocalCommit = null;

        this.eventHandlers = new Map();

        this.specialStartConfig = config.specialStartTiles || null;
        this.playerManager = new PlayerManager(this);
        if (config.players) {
            this.playerManager.initializePlayers(config.players);
        }

        if (config.enableTimer && config.timeLimit) {
            this.playerManager.initializeTurnTimer(config.timeLimit);
        }

        if (config.initialTiles) {
            this.initializeBoard(config.initialTiles);
        }
    }

    // ---- Facade accessors onto the plain state ----
    get boardSize() { return this.state.boardSize; }
    get rackSize() { return this.state.rackSize; }
    get maxTilesPerPlayer() { return this.state.maxTilesPerPlayer; }
    get boardState() { return this.state.boardState; }
    get players() { return this.state.players; }
    get firstMove() { return this.state.firstMove; }
    set firstMove(v) { this.state.firstMove = v; }
    get consecutiveSkips() { return this.state.consecutiveSkips; }
    set consecutiveSkips(v) { this.state.consecutiveSkips = v; }
    get bestPaths() { return this.state.bestPaths; }
    get _ended() { return this.state.ended; }
    get _finalScores() { return this.state.finalScores; }

    // Replace the whole game with a snapshot (online adoption, load).
    loadState(raw) {
        this.state = normalizeState(raw);
        this.selectedTile = null;
        this.currentRotation = 0;
    }

    initializeBoard(config) {
        console.log("Initializing board with config:", config);

        if (!config || (!config.type && !config.count)) {
            console.warn("Invalid initial tiles configuration");
            return;
        }

        if (typeof config === 'number') {
            config = {
                type: 'random',
                count: config
            };
        }

        const tileConfig = {
            type: config.type || 'random',
            count: config.count || 0,
            style: config.style || 'border'
        };

        const placedTiles = placeInitialTiles(this, tileConfig);

        if (placedTiles && placedTiles.length > 0) {
            placedTiles.forEach(({ position, tile }) => {
                this.boardState[position.y][position.x] = tile;
                this.emit('tilePlaced', { position, tile });
            });
            console.log(`Successfully placed ${placedTiles.length} initial tiles`);
        } else {
            console.warn("No initial tiles were placed");
        }
    }

    // Seeded random source, id generator and tile-cap counts for the tile set.
    tileCtx() {
        return {
            random: () => nextFloat(this.state.rng),
            newId: () => `t${this.state.nextTileId++}`,
            counts: this.state.tileCounts,
        };
    }

    on(eventName, handler) {
        if (!this.eventHandlers.has(eventName)) {
            this.eventHandlers.set(eventName, new Set());
        }
        this.eventHandlers.get(eventName).add(handler);
    }

    off(eventName, handler) {
        const handlers = this.eventHandlers.get(eventName);
        if (handlers) {
            handlers.delete(handler);
        }
    }

    emit(eventName, data) {
        const handlers = this.eventHandlers.get(eventName);
        if (handlers) {
            handlers.forEach(handler => handler(data));
        }
    }

    selectTile(tile) {
        if (this.inputLocked) return;
        this.selectedTile = tile;
        this.currentRotation = 0;
        this.emit('tileSelected', tile);
    }

    rotateTile() {
        if (this.inputLocked) return null;
        if (!this.selectedTile) return null;

        this.currentRotation = (this.currentRotation + 1) % 4;

        // Base sides + rotation: the ruleset applies the rotation (once).
        const rotatedTile = { ...this.selectedTile, rotation: this.currentRotation };

        const validMoves = this.getValidMoves(rotatedTile);

        this.emit('tileRotated', {
            rotation: this.currentRotation,
            validMoves: validMoves
        });

        return this.currentRotation;
    }

    // Valid cells for a tile. The selected tile is checked at the current
    // rotation; any other tile at its own `rotation`.
    getValidMoves(tile) {
        if (!tile) return [];
        const tileToCheck = tile === this.selectedTile
            ? { ...tile, rotation: this.currentRotation }
            : tile;
        return this.ruleset.getValidMoves(this, tileToCheck);
    }

    placeTile(position) {
        const { x, y } = position;

        if (this.inputLocked) {
            return { success: false, reason: 'Not your turn' };
        }

        if (!this.selectedTile) {
            return { success: false, reason: 'No tile selected' };
        }

        if (this.boardState[y][x]) {
            return { success: false, reason: 'Position already occupied' };
        }

        const rotatedTile = { ...this.selectedTile, rotation: this.currentRotation };

        if (!this.ruleset.isValidPlacement(this, position, rotatedTile)) {
            return { success: false, reason: 'Invalid placement' };
        }

        const currentPlayer = this.getCurrentPlayer();
        const result = this.scoringSystem.calculateScore(this, position, rotatedTile);
        // Handle object or number return
        const score = typeof result === 'object' ? result.total : result;
        const bonus = typeof result === 'object' ? result.bonus : 0;
        const breakdown = typeof result === 'object' ? result.breakdown : null;
        // Path progress is returned by scoring, never written by it.
        if (result?.bestPath) this.state.bestPaths[result.bestPath.playerId] = result.bestPath.entry;
        if (result && 'path' in result) this.emit('pathUpdate', { playerId: currentPlayer.id, path: result.path });

        this.boardState[y][x] = rotatedTile;

        // Placed circles tiles become claimable bonus tiles on the board,
        // matching the look/behaviour of the pre-placed border bonus tiles.
        // Scoring already awarded the circles placement bonus above.
        if (rotatedTile.centerPattern === 'circles' && !rotatedTile.isBonusTile) {
            rotatedTile.isBonusTile = true;
            rotatedTile.claimed = false;
        }

        this.playerManager.updatePlayerScore(currentPlayer.id, score, bonus, breakdown);

        // Claim any bonus tiles now connected to this player's street path
        const claimed = this.scoringSystem.claimBonusTiles?.(this, currentPlayer, position) ?? [];

        // Award points for newly claimed tiles (adjacent road play, step 1)
        let claimScore = 0;
        const claimBonus = this.scoringSystem.options?.claimBonus ?? 0;
        const newlyClaimed = claimed.filter(c => !c.connected);
        if (claimBonus > 0 && newlyClaimed.length > 0) {
            claimScore += claimBonus * newlyClaimed.length;
            this.playerManager.updatePlayerScore(
                currentPlayer.id, claimScore, claimScore,
                [{ key: 'borderClaim', label: `Border Claim (×${newlyClaimed.length})`, points: claimScore }]
            );
        }
        // Award points for newly connected tiles (BFS from centre, step 2)
        const connectBonus = this.scoringSystem.options?.connectBonus ?? 0;
        const newlyConnected = claimed.filter(c => !!c.connected);
        if (connectBonus > 0 && newlyConnected.length > 0) {
            const connScore = connectBonus * newlyConnected.length;
            claimScore += connScore;
            this.playerManager.updatePlayerScore(
                currentPlayer.id, connScore, connScore,
                [{ key: 'borderConnect', label: `Centre Connected (×${newlyConnected.length})`, points: connScore }]
            );
        }

        const playerIndex = this.playerManager.players.indexOf(currentPlayer);
        const isSpecialTile = !!this.selectedTile.isSpecialStart;
        if (!isSpecialTile) currentPlayer.tilesPlayed = (currentPlayer.tilesPlayed || 0) + 1;
        const limitReached = this.maxTilesPerPlayer > 0 && (currentPlayer.tilesPlayed || 0) >= this.maxTilesPerPlayer;
        const newTile = isSpecialTile || limitReached ? null : this.tileSet.generateTile(playerIndex, this.playerManager.players.length, this.tileCtx());
        this.playerManager.replaceTile(currentPlayer.id, this.selectedTile.id, newTile);

        this.selectedTile = null;
        this.currentRotation = 0;

        if (this.firstMove) {
            this.firstMove = false;
        }

        this.consecutiveSkips = 0;
        this.state.turn++;
        this.nextTurn();

        this.emit('tilePlaced', { position, tile: rotatedTile, score: score + claimScore, bonus: bonus + claimScore, breakdown, claimed });
        this.emit('scoreUpdate', currentPlayer);

        // Online: broadcast the resulting snapshot (no-op in hotseat play).
        this.onLocalCommit?.();

        return { success: true, score };
    }

    getCurrentPlayer() {
        return this.playerManager.getCurrentPlayer();
    }

    nextTurn() {
        const nextPlayer = this.playerManager.nextTurn();
        this.selectedTile = null;
        this.currentRotation = 0;
        this.playerManager.restartTurnTimer();

        this.emit('turnChange', nextPlayer);

        if (this.isGameOver()) {
            this.endGame();
        }

        return nextPlayer;
    }

    isGameOver() {
        const isBoardFull = this.boardState.every(row =>
            row.every(cell => cell !== null)
        );
        if (isBoardFull) return true;

        const hasValidMoves = this.playerManager.players.some(player =>
            player.tiles.some(tile => {
                for (let rotation = 0; rotation < 4; rotation++) {
                    if (this.ruleset.getValidMoves(this, { ...tile, rotation }).length > 0) {
                        return true;
                    }
                }
                return false;
            })
        );
        return !hasValidMoves;
    }

    endGame() {
        const finalScores = this.playerManager.players.map(player => {
            const result = this.scoringSystem.getFinalScore(this, player);
            // Handle both simple number return (legacy/other systems) and structured object
            if (typeof result === 'object') {
                return {
                    id: player.id,
                    name: player.name,
                    score: result.total,
                    base: result.base,
                    bonus: result.bonus,
                    path: result.path
                };
            } else {
                return {
                    id: player.id,
                    name: player.name,
                    score: result
                };
            }
        });

        finalScores.sort((a, b) => b.score - a.score);

        // Recorded on the state so online play can broadcast the result.
        this.state.ended = true;
        this.state.finalScores = finalScores;

        this.playerManager.stopTurnTimer();
        this.emit('gameEnd', finalScores);
    }

    // A deep copy of the plain state (safe to send or store).
    toJSON() {
        return JSON.parse(JSON.stringify(this.state));
    }

    static fromJSON(json, config) {
        const { players, initialTiles, ...rest } = config || {};
        const gameState = new GameState(rest);
        gameState.loadState(json);
        return gameState;
    }
}
