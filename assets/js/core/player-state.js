// assets/js/core/player-state.js
import { generateId } from '../utils/game-utils.js?v=4.43';

export const DEFAULT_PLAYER_COLORS = [
    '#FFFFFF',  // White - Single player
    '#df0000',  // Red - Player 1
    '#008bda',  // Blue - Player 2
    '#FFE600',  // Yellow - Player 3
    '#1f9100'   // Green - Player 4
];

// Players are plain data (part of the serialisable game state).
export function createPlayer(name, id = null) {
    return {
        id: id || generateId(),
        name,
        score: 0,
        bonusScore: 0,
        tally: {},      // key -> { label, points } accumulated per score component
        tiles: [],
        color: null,
        aiLevel: null,  // null = human; 'easy' | 'normal' | 'hard' for bots
        tilesPlayed: 0,
    };
}

// Plain copy of a player from a snapshot, with defaults for missing fields.
export function normalizePlayer(obj) {
    return {
        ...createPlayer(obj.name, obj.id),
        score: obj.score || 0,
        bonusScore: obj.bonusScore || 0,
        // {} may arrive as [] after a trip through PHP: keep it a plain object.
        tally: obj.tally && typeof obj.tally === 'object' ? { ...obj.tally } : {},
        tiles: obj.tiles || [],
        color: obj.color || null,
        aiLevel: obj.aiLevel || null,
        tilesPlayed: obj.tilesPlayed || 0,
    };
}

export class PlayerManager {
    constructor(gameState) {
        this.gameState = gameState;
    }

    // Players and turn live in the game's plain state.
    get players() { return this.gameState.state.players; }
    set players(v) { this.gameState.state.players = v; }
    get currentPlayerIndex() { return this.gameState.state.currentPlayerIndex; }
    set currentPlayerIndex(v) { this.gameState.state.currentPlayerIndex = v; }

    initializePlayers(playerConfigs) {
        // Use default player colors if not specified
        const playerColors = playerConfigs.map((config, index) =>
            config.color || (playerConfigs.length === 1 ? DEFAULT_PLAYER_COLORS[0] : DEFAULT_PLAYER_COLORS[index + 1]) || '#000000'
        );

        this.players = playerConfigs.map((config, index) => {
            const player = createPlayer(config.name, `p${index}`);

            // Set player color
            const playerColor = playerColors[index];
            player.color = playerColor;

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
                if (tile) player.tiles.push(tile);
            }

            return player;
        });
    }

    getCurrentPlayer() {
        return this.players[this.currentPlayerIndex];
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
            this.gameState.tileSet.notifyTileDealt?.(playerIndex, tile, this.gameState.state.tileCounts);
        }
        player.tiles.unshift(...specials); // prepend so they appear first in the rack
    }

    getPlayerById(playerId) {
        return this.players.find(p => p.id === playerId);
    }

    // Pass the turn: a 'skip' move (see moves.js). Kept here for callers.
    skipTurn(reason = 'skip') {
        return this.gameState.skipTurn(reason);
    }
}