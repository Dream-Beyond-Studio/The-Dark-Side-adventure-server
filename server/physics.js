const { TILE_SIZE, CHUNK_SIZE, MAP_HEIGHT, GRAVITY } = require('./serverConfig');

function getTile(gridX, gridY, chunks, worldChanges) {
    if (gridY >= MAP_HEIGHT) return 99;
    if (gridY < 0) return 0;
    const key = `${gridX},${gridY}`;
    if (worldChanges[key] !== undefined) return worldChanges[key];
    const chunkX = Math.floor(gridX / CHUNK_SIZE);
    const localX = ((gridX % CHUNK_SIZE) + CHUNK_SIZE) % CHUNK_SIZE;
    if (!chunks[chunkX]) return 99;
    return chunks[chunkX][gridY][localX];
}

function isSolid(x, y, chunks, worldChanges) {
    const tile = getTile(Math.floor(x / TILE_SIZE), Math.floor(y / TILE_SIZE), chunks, worldChanges);
    return !(tile === 0 || tile === 3 || tile === 4 || tile === 12 || tile === 14);
}

function applyPhysics(entity, dimensions, takeDamageCallback) {
    const dim = entity.dimension || 'earth';
    const chunks = dimensions[dim].chunks;
    const worldChanges = dimensions[dim].worldChanges;

    // D5: Chrona ma NIZSZA grawitacje niz Ziemia (0.5 * GRAVITY), Ksiezyc 0.3x.
    // Wczesniej Chrona dostawala pelne GRAVITY w applyPhysics + dodatkowe
    // velY += 0.3 w server.js, czyli 0.8/tick — wiecej niz na Ziemi.
    const currentGravity = (dim === 'moon') ? GRAVITY * 0.3 : (dim === 'chrona') ? GRAVITY * 0.5 : GRAVITY;

    const gridX = Math.floor((entity.x + entity.width/2) / TILE_SIZE);
    const centerY = Math.floor((entity.y + entity.height/2) / TILE_SIZE);
    const feetY = Math.floor((entity.y + entity.height - 2) / TILE_SIZE);
    entity.inWater = (getTile(gridX, centerY, chunks, worldChanges) === 12) || (getTile(gridX, feetY, chunks, worldChanges) === 12);

    if (entity.inWater && dim === 'earth') {
        entity.velY += currentGravity * 0.4;
        if (entity.velY > 4) entity.velY = 4;
        entity.highestY = undefined;
    } else {
        entity.velY += currentGravity;
        if (entity.velY > 12) entity.velY = 12;
    }

    if (!entity.grounded && entity.velY > 0 && !entity.inWater) {
        if (entity.highestY === undefined) entity.highestY = entity.y;
    } else if (entity.velY < 0) {
        entity.highestY = undefined;
    }

    entity.y += entity.velY;
    entity.grounded = false;

    const pointsX = [entity.x + 2, entity.x + entity.width - 2];
    for (let px of pointsX) {
        if (entity.velY > 0 && isSolid(px, entity.y + entity.height, chunks, worldChanges)) {
            entity.y = Math.floor((entity.y + entity.height) / TILE_SIZE) * TILE_SIZE - entity.height;
            entity.grounded = true;

            if (entity.isPlayer && entity.highestY !== undefined && !entity.isDead && dim === 'earth') {
                // M8: woda amortyzuje upadek — lądowanie w wodzie (kafelek
                // 12 pod stopami) nie zadaje obrażeń od upadku. Sprawdzenie
                // tu, a nie tylko entity.inWater, bo przy szybkim spadku
                // i płytkiej wodzie inWater z początku ticku może być false.
                const feetTile = getTile(Math.floor((entity.x + entity.width / 2) / TILE_SIZE), Math.floor((entity.y + entity.height - 1) / TILE_SIZE), chunks, worldChanges);
                if (feetTile === 12) { entity.highestY = undefined; }
                else {
                    const fallDist = (entity.y - entity.highestY) / TILE_SIZE;
                    if (fallDist > 6) {
                        const dmg = Math.floor((fallDist - 6) * 10);
                        if (dmg > 0 && takeDamageCallback) takeDamageCallback(entity.id, dmg);
                    }
                }
            }
            entity.highestY = undefined;
            entity.velY = 0;
            break;
        } else if (entity.velY < 0 && isSolid(px, entity.y, chunks, worldChanges)) {
            entity.y = (Math.floor(entity.y / TILE_SIZE) + 1) * TILE_SIZE;
            entity.velY = 0; break;
        }
    }

    entity.x += entity.velX;
    const pointsY = [entity.y + 2, entity.y + entity.height / 2, entity.y + entity.height - 2];
    for (let py of pointsY) {
        if (entity.velX > 0 && isSolid(entity.x + entity.width, py, chunks, worldChanges)) {
            entity.x = Math.floor((entity.x + entity.width) / TILE_SIZE) * TILE_SIZE - entity.width;
            entity.velX = 0; break;
        } else if (entity.velX < 0 && isSolid(entity.x, py, chunks, worldChanges)) {
            entity.x = (Math.floor(entity.x / TILE_SIZE) + 1) * TILE_SIZE;
            entity.velX = 0; break;
        }
    }
}

module.exports = { applyPhysics, getTile };