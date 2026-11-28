// assets/js/core/game-state.js
import { PlayerManager, normalizePlayer } from './player-state.js?v=4.43';
import { DEFAULT_BOARD_SIZE, DEFAULT_RACK_SIZE } from '../utils/game-utils.js?v=4.43';
import { placeInitialTiles } from '../utils/initial-tiles-utils.js?v=4.43';
import { createRng, nextFloat, randomSeed } from '../utils/rng.js?v=4.43';
import { applyMove, isGameOver } from './moves.js?v=4.43';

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
        log: [],               // accepted moves, in order (see moves.js)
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
    out.log = Array.isArray(s.log) ? s.log : [];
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

        // The turn timer lives outside the state (see turn-timer.js).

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

    // The rule objects applyMove works with.
    get rules() {
        return { tileSet: this.tileSet, ruleset: this.ruleset, scoringSystem: this.scoringSystem };
    }

    // Apply a move ({type: 'place'|'skip', ...}, see moves.js) to the game:
    // swap in the resulting state, then emit the events it produced.
    // `local` marks a move made on this device (online: broadcast it).
    dispatch(move, { local = true } = {}) {
        const res = applyMove(this.state, move, this.rules);
        if (!res.ok) return res;

        this.state = res.state;
        this.selectedTile = null;
        this.currentRotation = 0;

        const playerById = (id) => this.state.players.find(p => p.id === id);
        for (const e of res.events) {
            switch (e.type) {
                case 'scoreUpdate': this.emit('scoreUpdate', playerById(e.playerId)); break;
                case 'pathUpdate':  this.emit('pathUpdate', { playerId: e.playerId, path: e.path }); break;
                case 'turnChange':  this.emit('turnChange', this.getCurrentPlayer()); break;
                case 'gameEnd':     this.emit('gameEnd', e.finalScores); break;
                case 'tilePlaced': {
                    const { position, tile, score, bonus, breakdown, claimed } = e;
                    this.emit('tilePlaced', { position, tile, score, bonus, breakdown, claimed });
                    break;
                }
            }
        }

        // Online: broadcast the resulting state (no-op in hotseat play).
        if (local) this.onLocalCommit?.(move);
        return res;
    }

    // Place the selected tile at its current rotation.
    placeTile(position) {
        const { x, y } = position;

        if (this.inputLocked) {
            return { success: false, reason: 'Not your turn' };
        }

        if (!this.selectedTile) {
            return { success: false, reason: 'No tile selected' };
        }

        if (this.boardState[y]?.[x]) {
            return { success: false, reason: 'Position already occupied' };
        }

        const res = this.dispatch({
            type: 'place',
            player: this.state.currentPlayerIndex,
            tileId: this.selectedTile.id,
            rotation: this.currentRotation,
            x, y,
        });
        return res.ok ? { success: true, score: res.score } : { success: false, reason: res.error };
    }

    // Pass the turn (Skip button, timer expiry, or an AI with no move).
    skipTurn(reason = 'skip') {
        if (this.state.ended) return { ok: false, error: 'Game over' };
        return this.dispatch({ type: 'skip', player: this.state.currentPlayerIndex, reason });
    }

    getCurrentPlayer() {
        return this.playerManager.getCurrentPlayer();
    }

    isGameOver() {
        return isGameOver(this, this.rules);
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
