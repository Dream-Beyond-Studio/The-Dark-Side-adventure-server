const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const fs = require('fs');

const logsDir = path.join(__dirname, 'logs');
const dbDir = path.join(__dirname, 'database');

if (!fs.existsSync(logsDir)) fs.mkdirSync(logsDir, { recursive: true });
if (!fs.existsSync(dbDir)) fs.mkdirSync(dbDir, { recursive: true });

function log(category, message) {
    const now = new Date();
    const fileLine = `[${now.toLocaleDateString()} ${now.toLocaleTimeString()}] [${category}] ${message}\n`;
    fs.appendFile(path.join(logsDir, `server_log_${now.toISOString().split('T')[0]}.txt`), fileLine, (err) => {});
}

const db = new sqlite3.Database(path.join(dbDir, 'game.db'), (err) => {
    if (!err) {
        db.run(`CREATE TABLE IF NOT EXISTS players (nick TEXT PRIMARY KEY, x REAL, y REAL, dimension TEXT DEFAULT 'earth', inventory TEXT DEFAULT '{"999":1}')`, () => {
            db.run("ALTER TABLE players ADD COLUMN inventory TEXT DEFAULT '{\"999\":1}'", () => {});
        });
        db.run(`CREATE TABLE IF NOT EXISTS world_data (dimension TEXT PRIMARY KEY, changes TEXT)`);
    }
});

function savePlayer(nick, x, y, dimension, inventory) {
    if (nick && nick !== "Gracz") {
        const dim = dimension || 'earth';
        const inv = JSON.stringify(inventory || { 999: 1 });
        db.run("INSERT OR REPLACE INTO players (nick, x, y, dimension, inventory) VALUES (?, ?, ?, ?, ?)", [nick, x, y, dim, inv]);
    }
}

function loadPlayer(nick, callback) {
    db.get("SELECT x, y, dimension, inventory FROM players WHERE nick = ?", [nick], callback);
}

function saveAllPlayers(players, callback) {
    db.serialize(() => {
        db.run("BEGIN TRANSACTION");
        for (let id in players) {
            const p = players[id];
            if (p.nick && p.nick !== "Gracz" && !p.isDead) {
                const dim = p.dimension || 'earth';
                const inv = JSON.stringify(p.inventory || { 999: 1 });
                db.run("INSERT OR REPLACE INTO players (nick, x, y, dimension, inventory) VALUES (?, ?, ?, ?, ?)", [p.nick, p.x, p.y, dim, inv]);
            }
        }
        db.run("COMMIT", callback);
    });
}

function saveWorldChanges(dimensions, callback) {
    db.serialize(() => {
        db.run("BEGIN TRANSACTION");
        for (let dim in dimensions) {
            const changesStr = JSON.stringify(dimensions[dim].worldChanges);
            db.run("INSERT OR REPLACE INTO world_data (dimension, changes) VALUES (?, ?)", [dim, changesStr]);
        }
        db.run("COMMIT", callback);
    });
}

function loadWorldChanges(callback) {
    db.all("SELECT dimension, changes FROM world_data", [], (err, rows) => {
        let data = { earth: {}, moon: {}, mars: {} };
        if (rows) {
            rows.forEach(row => {
                // Wiersz 'meta' to nie wymiar — to metadane eventów (patrz saveMeta/loadMeta).
                if (row.dimension === 'meta') return;
                if (row.changes) data[row.dimension] = JSON.parse(row.changes);
            });
        }
        callback(data);
    });
}

// --- Metadane świata (jednorazowe eventy) ---
// Przechowywane w tej samej tabeli world_data, w wierszu dimension='meta',
// kolumna changes = JSON {ufoEventTriggered, ufoDoorUnlocked, moonUfoBuilt, marsBaseBuilt}.
// Dzięki temu event UFO jest jednorazowy na świat i przetrwa restart serwera.
function saveMeta(state, callback) {
    const metaStr = JSON.stringify(state || {});
    db.run("INSERT OR REPLACE INTO world_data (dimension, changes) VALUES ('meta', ?)", [metaStr], callback);
}

function loadMeta(callback) {
    const empty = { ufoEventTriggered: false, ufoDoorUnlocked: false, moonUfoBuilt: false, marsBaseBuilt: false };
    db.get("SELECT changes FROM world_data WHERE dimension = 'meta'", [], (err, row) => {
        if (err || !row || !row.changes) { callback(empty); return; }
        try {
            const parsed = JSON.parse(row.changes);
            callback({
                ufoEventTriggered: !!parsed.ufoEventTriggered,
                ufoDoorUnlocked: !!parsed.ufoDoorUnlocked,
                moonUfoBuilt: !!parsed.moonUfoBuilt,
                marsBaseBuilt: !!parsed.marsBaseBuilt
            });
        } catch (e) { callback(empty); }
    });
}

module.exports = { log, savePlayer, loadPlayer, saveAllPlayers, saveWorldChanges, loadWorldChanges, saveMeta, loadMeta };