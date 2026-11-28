// tile-sets/shapes-tileset.js
import { TileSet } from '../core/base-classes.js';
import { colors, designPatterns, rotateSides } from '../utils/game-utils.js?v=4.43';

export class ShapesTileSet extends TileSet {
    constructor() {
        super({
            name: 'Shapes',
            description: 'Geometric shapes with matching edges',
            options: {
                shapeCount: 6,
                enableBlankSides: false
            }
        });

        this.colors = colors;
        this.patterns = designPatterns;
    }

    // ctx.random / ctx.newId come from the game's seeded state.
    generateTile(playerIndex = null, playerCount = 1, ctx = {}) {
        const random = ctx.random || Math.random;
        let availableColors = Object.keys(this.colors)
            .filter(color => color !== 'Blank')
            .slice(0, this.options.shapeCount);

        // If blank sides are enabled, add 'Blank' as a possible side
        if (this.options.enableBlankSides) {
            availableColors = [...availableColors, 'Blank'];
        }

        // Generate sides with ~20% chance of blank when enabled
        return {
            id: ctx.newId ? ctx.newId() : Math.random().toString(36).substr(2, 9),
            sides: Array(4).fill(null).map(() => {
                if (this.options.enableBlankSides && random() < 0.2) {
                    return 'Blank';
                }
                return availableColors[Math.floor(random() * (availableColors.length - (this.options.enableBlankSides ? 1 : 0)))];
            })
        };
    }

    // `rotation` is the rotation to draw; it defaults to the tile's own.
    renderTile(tile, canvas, rotation = null) {
        const ctx = canvas.getContext('2d');
        const size = canvas.width;

        // Clear canvas
        ctx.clearRect(0, 0, size, size);
        ctx.fillStyle = '#000000';
        ctx.fillRect(0, 0, size, size);

        // Draw starter tile indicator
        if (tile.isStarterTile) {
            ctx.fillStyle = '#555555';
            ctx.beginPath();
            ctx.arc(size/2, size/2, size * 0.39, 0, Math.PI * 2);
            ctx.fill();
        }

        const rotatedSides = rotateSides(tile.sides, rotation ?? tile.rotation ?? 0);

        // Draw each side
        rotatedSides.forEach((colorName, index) => {
            if (colorName === 'Blank') return;

            ctx.save();
            ctx.translate(size/2, size/2);
            ctx.rotate((Math.PI/2) * index);
            ctx.translate(-size/2, -size/2);

            const scale = size / 300;
            ctx.scale(scale, scale);

            ctx.fillStyle = this.colors[colorName];
            const pattern = this.patterns[colorName];
            ctx.beginPath();
            const path = new Path2D(pattern.path);
            ctx.fill(path);

            ctx.restore();
        });
    }

    validateTile(tile) {
        return tile.sides.every(side => 
            this.colors[side] !== undefined);
    }
}