// assets/js/core/player-state.js
import { generateId } from '../utils/game-utils.js?v=4.43';

export const DEFAULT_PLAYER_COLORS = [
    '#FFFFFF',  // White - Single player
    '#df0000',  // Red - Player 1
    '#008bda',  // Blue - Player 2
    '#FFE600',  // Yellow - Player 3
    '#1f9100'   // Green - Player 4
];

export class Player {
    constructor(name, id = null) {
        this.id = id || generateId();
        this.name = name;
        this.score = 0;
        this.bonusScore = 0;
        this.tally = {}; // key -> { label, points } accumulated per score component
        this.tiles = [];
        this.color = null;
        this.aiLevel = null; // null = human; 'easy' | 'normal' | 'hard' for bots
    }

    addScore(points, isBonus = false) {
        this.score += points;
        if (isBonus) {
            this.bonusScore += points;
        }
    }

    setTiles(tiles) {
        this.tiles = tiles;
    }

    setColor(color) {
        this.color = color;
    }

    removeTile(tileId) {
        const index = this.tiles.findIndex(t => t.id === tileId);
        if (index !== -1) {
            this.tiles.splice(index, 1);
        }
    }

    addTile(tile) {
        this.tiles.push(tile);
    }

    // Rebuild a Player (with methods) from a serialized snapshot. Used when
    // adopting a remote game state in online play.
    static fromJSON(obj) {
        const p = new Player(obj.name, obj.id);
        p.score = obj.score || 0;
        p.bonusScore = obj.bonusScore || 0;
        p.tally = obj.tally || {};
        p.tiles = obj.tiles || [];
        p.color = obj.color || null;
        p.aiLevel = obj.aiLevel || null;
        return p;
    }
}

export class PlayerManager {
    constructor(gameState) {
        this.gameState = gameState;
        this.players = [];
        this.currentPlayerIndex = 0;
        this.turnTimer = null;
        this.timerEnabled = false;
        this.timeLimit = 0;
    }

    initializePlayers(playerConfigs) {
        // Use default player colors if not specified
        const playerColors = playerConfigs.map((config, index) =>
            config.color || (playerConfigs.length === 1 ? DEFAULT_PLAYER_COLORS[0] : DEFAULT_PLAYER_COLORS[index + 1]) || '#000000'
        );

        this.players = playerConfigs.map((config, index) => {
            const player = new Player(config.name, `p${index}`);

            // Set player color
            const playerColor = playerColors[index];
            player.setColor(playerColor);

            // Mark computer-controlled seats (null/undefined = human)
            player.aiLevel = config.ai || null;

            console.log(`PlayerManager: Player ${config.name} (Index ${index}) assigned color ${playerColor}.`);

            // Deal special tiles first so their types are registered in tile
            // counts before the rack is generated — prevents duplicates.
            if (this.gameState.specialStartConfig?.count > 0) {
                this._dealSpecialTiles(player, index, this.gameState.specialStartConfig);
            }

            // Fill the rack with generated tiles (special tile types already counted)
            for (let j = 0; j < this.gameState.rackSize; j++) {
                const tile = this.gameState.tileSet.generateTile(index, playerConfigs.length, this.gameState.tileCtx());
                if (tile) player.addTile(tile);
            }

            return player;
        });
    }

    getCurrentPlayer() {
        return this.players[this.currentPlayerIndex];
    }

    nextTurn() {
        this.currentPlayerIndex = (this.currentPlayerIndex + 1) % this.players.length;
        return this.getCurrentPlayer();
    }

    initializeTurnTimer(timeLimit) {
        this.timeLimit = timeLimit || 0;
        this.timerEnabled = this.timeLimit > 0;
        this.restartTurnTimer();
    }

    // Give the current player a full turn. Called on every turn change
    // (place, skip, expiry). No-op when the timer is disabled.
    restartTurnTimer() {
        this.stopTurnTimer();
        if (!this.timerEnabled || this.gameState._ended) return;

        let timeLeft = this.timeLimit;
        this.gameState.emit('turnTimerUpdate', timeLeft);
        this.turnTimer = setInterval(() => {
            timeLeft--;
            this.gameState.emit('turnTimerUpdate', timeLeft);

            if (timeLeft <= 0) {
                this.stopTurnTimer();
                // Expiry is a pass: same path as Skip (counts toward a full
                // round of passes, then GameState.nextTurn()).
                this.skipTurn();
            }
        }, 1000);
    }

    stopTurnTimer() {
        if (this.turnTimer) {
            clearInterval(this.turnTimer);
            this.turnTimer = null;
        }
    }

    replaceTile(playerId, oldTileId, newTile) {
        const player = this.players.find(p => p.id === playerId);
        if (player) {
            player.removeTile(oldTileId);
            if (newTile) player.addTile(newTile);
        }
    }

    _makeSpecialTile(type) {
        const specs = {
            townSquare:   { key: 'deadEnd',   sides: ['street','non-street','non-street','non-street'], centerPattern: 'circles'  },
            bonusCircle:  { key: 'corner',    sides: ['street','street','non-street','non-street'],     centerPattern: 'circles'  },
            centreSquare: { key: 'cross',     sides: ['street','street','street','street'],              centerPattern: 'squares'  },
        };
        const spec = specs[type] || specs.townSquare;
        return { id: this.gameState.tileCtx().newId(), key: spec.key, type: 'normal', sides: spec.sides, centerPattern: spec.centerPattern, isSpecialStart: true };
    }

    _dealSpecialTiles(player, playerIndex, config) {
        const { count, type } = config;
        const specials = [];
        for (let i = 0; i < count; i++) {
            const tile = this._makeSpecialTile(type);
            tile.backgroundColor = player.color;
            specials.push(tile);
            this.gameState.tileSet.notifyTileDealt?.(playerIndex, tile);
        }
        player.tiles.unshift(...specials); // prepend so they appear first in the rack
    }

    getPlayerById(playerId) {
        return this.players.find(p => p.id === playerId);
    }

    skipTurn() {
        const gs = this.gameState;
        if (gs._ended) return;

        // Every player passed in a row: nobody is going to move, end the game.
        gs.consecutiveSkips = (gs.consecutiveSkips || 0) + 1;
        if (gs.consecutiveSkips >= this.players.length) {
            gs.endGame();
        } else {
            // Clears selection, restarts the timer, emits turnChange and
            // checks game-over, exactly as after a placement.
            gs.nextTurn();
        }

        // Online: a skip advances the turn — broadcast the new state.
        this.gameState.onLocalCommit?.();
    }

    updatePlayerScore(playerId, points, bonusPoints = 0, breakdown = null) {
        const player = this.getPlayerById(playerId);
        if (player) {
            player.addScore(points);
            if (bonusPoints) player.bonusScore += bonusPoints;

            // Tally what each score was made up of
            if (Array.isArray(breakdown)) {
                breakdown.forEach(({ key, label, points: p }) => {
                    if (!p || !key) return;
                    const entry = player.tally[key] || { label, points: 0 };
                    entry.points += p;
                    player.tally[key] = entry;
                });
            }

            this.gameState.emit('scoreUpdate', player);
        }
    }
}