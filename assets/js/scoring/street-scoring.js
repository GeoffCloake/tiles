// assets/js/scoring/street-scoring.js
// Streets tile set scoring: shared adjacency scoring (street-to-street
// connections) plus centre pattern, intersection and centre placement
// bonuses, and path scoring between Centre Squares and Bonus Circles.
import { AdjacencyScoring } from './adjacency-scoring.js?v=4.43';
import { getRotatedSides } from '../utils/game-utils.js?v=4.43';
import { PathScoring } from './path-scoring.js?v=4.43';

export class StreetScoring extends AdjacencyScoring {
    constructor(options = {}) {
        super({
            name: 'Street Scoring',
            description: 'Score based on road connections, special tiles, and paths',
            options: {
                centerPatternScores: {
                    squares: 20,  // Centre square
                    circles: 10   // Bonus circle
                },
                intersectionBonus: 5,
                centerBonus: 5,
                pathPoints: 3,
                completionBonus: 20,
                enableEndGameBonus: false,
                penaltyScores: { roadblock: 10 },
                claimBonus: 5,
                connectBonus: 10,
                borderPathBonus: 15,
                ...options
            }
        });

        // Per-game path progress lives in the game state (state.bestPaths),
        // never on this shared scoring object.
        this.pathScoring = new PathScoring(this.options.pathPoints);
    }

    onNewGame() {
        this.pathScoring.pointsPerTile = this.options.pathPoints || 3;
    }

    // Only street-to-street edges count as connections
    edgesMatch(tileSide, adjacentSide) {
        return tileSide === 'street' && adjacentSide === 'street';
    }

    bonusEntries(gameState, position, tile, extras = {}) {
        const entries = [];

        if (tile.centerPattern) {
            const points = this.options.centerPatternScores[tile.centerPattern] || 0;
            if (points) {
                entries.push(tile.centerPattern === 'squares'
                    ? { key: 'centerSquares', label: 'Centre Squares', points }
                    : { key: 'bonusCircles', label: 'Bonus Circles', points });
            }
        }

        if (this.isIntersection(tile) && this.options.intersectionBonus) {
            entries.push({ key: 'intersections', label: 'Intersections', points: this.options.intersectionBonus });
        }

        if (this.isCenterPlacement(gameState, position) && this.options.centerBonus) {
            entries.push({ key: 'boardCentre', label: 'Board Centre', points: this.options.centerBonus });
        }

        // Instant mode: path improvements score as tiles are placed.
        // End-game mode scores the longest path once, in getFinalScore.
        if (!this.options.enableEndGameBonus) {
            entries.push(...this.pathProgressEntries(gameState, position, tile, extras));
        }

        if (tile.type === 'roadblock') {
            const penalty = this.options.penaltyScores?.roadblock || 0;
            if (penalty) entries.push({ key: 'roadblockPenalty', label: 'Road Block Penalty', points: -penalty });
        }

        return entries;
    }

    calculateScore(gameState, position, tile) {
        const result = super.calculateScore(gameState, position, tile);
        if (tile.centerPattern === 'speedCamera' && result.total !== 0) {
            const penalty = -Math.floor(Math.abs(result.total) / 2);
            if (penalty !== 0) {
                result.breakdown.push({ key: 'speedCamera', label: 'Speed Camera', points: penalty });
                result.total += penalty;
                result.bonus += penalty;
            }
        }
        return result;
    }

    // Reads the player's previous best from gameState.bestPaths. The new best
    // (if improved) is returned on extras.bestPath and the found path on
    // extras.path; the caller records them.
    pathProgressEntries(gameState, position, tile, extras = {}) {
        const player = gameState.getCurrentPlayer();
        if (!player) return [];

        // Search a copy of the board with the candidate tile on it; the live
        // board is never touched (the actual placement happens after scoring).
        // Object.create keeps every other gameState field/method via the prototype.
        const board = gameState.boardState.map(row => row.slice());
        board[position.y][position.x] = tile;
        const view = Object.create(gameState, { boardState: { value: board } });
        const longestPath = this.pathScoring.findLongestPathForPlayer(view, player.id);

        // Check endpoint with the candidate tile in place (bonus tiles are pre-placed).
        let endIsBonusTile = false;
        if (longestPath && longestPath.length > 0) {
            const endPos = longestPath[longestPath.length - 1];
            endIsBonusTile = !!view.boardState[endPos?.y]?.[endPos?.x]?.isBonusTile;
        }

        extras.path = longestPath;
        if (!longestPath) return [];

        const entries = [];
        const best = gameState.bestPaths?.[player.id] || { length: 0, score: 0, borderReached: false };

        // One-off bonus the first time a centre-to-bonus connection is completed
        if (best.length === 0 && (this.options.completionBonus || 0) > 0) {
            entries.push({ key: 'completion', label: 'First Connection', points: this.options.completionBonus });
        }

        // Award only the improvement over the player's previous best path
        if (longestPath.length > best.length) {
            const pathScore = this.pathScoring.calculatePathScore(longestPath);
            entries.push({ key: 'paths', label: 'Path Bonus', points: pathScore - best.score });

            // One-off bonus the first time a path terminates at a bonus tile.
            if (endIsBonusTile && !best.borderReached && (this.options.borderPathBonus || 0) > 0) {
                entries.push({ key: 'townSquarePath', label: 'Town Square Connection', points: this.options.borderPathBonus });
            }

            extras.bestPath = {
                playerId: player.id,
                entry: {
                    length: longestPath.length,
                    score: pathScore,
                    borderReached: endIsBonusTile || best.borderReached,
                },
            };
        }

        return entries;
    }

    getFinalScore(gameState, player) {
        if (this.options.enableEndGameBonus) {
            const { score: bonus, path } = this.pathScoring.calculateEndGameBonus(gameState, player.id);
            return {
                total: player.score + bonus,
                base: player.score,
                bonus,
                path
            };
        }

        // Instant mode: bonuses are already included in the score; report the split
        const bonus = player.bonusScore || 0;
        return {
            total: player.score,
            base: player.score - bonus,
            bonus,
            path: null
        };
    }

    isIntersection(tile) {
        if (tile.type === 'tunnel') return false; // flyover — streets cross but don't meet
        return Array.isArray(tile.sides) && tile.sides.every(side => side === 'street');
    }

    isCenterPlacement(gameState, position) {
        const center = Math.floor(gameState.boardSize / 2);
        return position.x === center && position.y === center;
    }

    // Two-step process called after each tile placement:
    //   Step 1 — adjacent road play → claim (star, no background yet)
    //   Step 2 — BFS from player's centre 'squares' tile → connect (background colour)
    // Both can fire on the same turn. Pure: the board is never modified.
    // Returns [{ x, y, tile, connected? }] where `tile` is the updated copy
    // the caller writes onto the board.
    claimBonusTiles(gameState, player, position) {
        const toRender = [];
        const updated = new Map(); // "x,y" -> updated tile copy
        const tileAt = (x, y) => updated.get(`${x},${y}`) || gameState.boardState[y]?.[x];
        const update = (x, y, changes, connected = false) => {
            const tile = { ...tileAt(x, y), ...changes };
            updated.set(`${x},${y}`, tile);
            const entry = toRender.find(c => c.x === x && c.y === y);
            if (entry) { entry.tile = tile; if (connected) entry.connected = true; }
            else toRender.push(connected ? { x, y, tile, connected: true } : { x, y, tile });
        };

        // ── Step 1: adjacent road play → claim ────────────────────────────────
        if (position) {
            const { x, y } = position;
            const placedTile = gameState.boardState[y][x];
            if (placedTile) {
                const placedSides = getRotatedSides(placedTile);

                const dirs = [
                    { dx:  0, dy: -1, myEdge: 0, theirEdge: 2 },
                    { dx:  1, dy:  0, myEdge: 1, theirEdge: 3 },
                    { dx:  0, dy:  1, myEdge: 2, theirEdge: 0 },
                    { dx: -1, dy:  0, myEdge: 3, theirEdge: 1 },
                ];

                for (const { dx, dy, myEdge, theirEdge } of dirs) {
                    const nx = x + dx, ny = y + dy;
                    if (nx < 0 || nx >= gameState.boardSize || ny < 0 || ny >= gameState.boardSize) continue;
                    const t = tileAt(nx, ny);
                    if (!t?.isBonusTile || t.claimed) continue;

                    const bonusSides = getRotatedSides(t);

                    if (placedSides[myEdge] === 'street' && bonusSides[theirEdge] === 'street') {
                        update(nx, ny, {
                            claimed: true,
                            isStarterTile: false,          // no longer a neutral endpoint
                            claimedByColor: player.color,  // for star colour
                        });
                    }
                }
            }
        }

        // ── Step 2: BFS from centre → connect (background colour) ─────────────
        // For every claimed-but-uncoloured tile, check if this player's centre
        // square is now street-connected to it (including tiles just claimed above).
        const uncoloured = [];
        for (let cy = 0; cy < gameState.boardSize; cy++) {
            for (let cx = 0; cx < gameState.boardSize; cx++) {
                const t = tileAt(cx, cy);
                if (t?.isBonusTile && t.claimed && !t.backgroundColor) uncoloured.push({ x: cx, y: cy, tile: t });
            }
        }

        if (uncoloured.length) {
            const centerSquares = this.pathScoring.findSpecialTilesForPlayer(
                gameState, 'squares', player.color
            );
            if (centerSquares.length) {
                const reachable = this._streetReachableFrom(gameState, centerSquares, player.id);
                for (const { x, y } of uncoloured) {
                    if (reachable.has(`${x},${y}`)) update(x, y, { backgroundColor: player.color }, true);
                }
            }
        }

        return toRender;
    }

    // BFS: set of all cells reachable from `starts` via connected street edges.
    // Tunnels are directional — each (cell, entryDirection) pair is tracked
    // separately so a tunnel can be traversed in both axes independently without
    // allowing illegal turns through it.
    _streetReachableFrom(gameState, starts, playerId) {
        const cellVisited = new Set(starts.map(s => `${s.x},${s.y}`));
        const tunnelVisited = new Set();
        const queue = starts.map(s => ({ node: s, from: null }));

        while (queue.length) {
            const { node, from } = queue.shift();
            for (const n of this.pathScoring.getConnectedNeighbors(gameState, node, from, playerId)) {
                const key = `${n.x},${n.y}`;
                const nTile = gameState.boardState[n.y]?.[n.x];

                if (nTile?.type === 'tunnel') {
                    // Track each tunnel entry direction independently so both
                    // axes are reachable but illegal turns are not.
                    const dirKey = `${key}@${n.x - node.x},${n.y - node.y}`;
                    if (!tunnelVisited.has(dirKey)) {
                        tunnelVisited.add(dirKey);
                        cellVisited.add(key);
                        queue.push({ node: n, from: node });
                    }
                } else if (!cellVisited.has(key)) {
                    cellVisited.add(key);
                    queue.push({ node: n, from: node });
                }
            }
        }
        return cellVisited;
    }
}
