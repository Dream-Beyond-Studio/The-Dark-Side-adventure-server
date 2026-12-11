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
            db.run("ALTER TABLE players ADD COLUMN inventory TEXT DEFAULT '{\"999\":1}'", () => {
                // Migracje postępu fabuły (od 0.2.8): błąd "kolumna już istnieje"
                // jest ignorowany, tak jak przy inventory powyżej.
                db.run("ALTER TABLE players ADD COLUMN quest_index INTEGER DEFAULT 0", () => {
                    db.run("ALTER TABLE players ADD COLUMN quest_progress INTEGER DEFAULT 0", () => {
                        db.run("ALTER TABLE players RENAME COLUMN visited_mars TO visited_chrona", () => {
                        db.run("ALTER TABLE players ADD COLUMN visited_chrona INTEGER DEFAULT 0", () => {});
                    });
                    });
                });
            });
        });
        db.run(`CREATE TABLE IF NOT EXISTS world_data (dimension TEXT PRIMARY KEY, changes TEXT)`);
    }
});

// quest (opcjonalny): { questIndex, questProgress, visitedChrona } — postęp
// fabuły gracza; bez niego zapisywane są zera (np. zapis pod starym nickiem).
function savePlayer(nick, x, y, dimension, inventory, quest) {
    if (nick && nick !== "Gracz") {
        const dim = dimension || 'earth';
        const inv = JSON.stringify(inventory || { 999: 1 });
        const q = quest || {};
        const qi = Number.isInteger(q.questIndex) ? q.questIndex : 0;
        const qp = Number.isInteger(q.questProgress) ? q.questProgress : 0;
        const vm = q.visitedChrona ? 1 : 0;
        db.run("INSERT OR REPLACE INTO players (nick, x, y, dimension, inventory, quest_index, quest_progress, visited_chrona) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [nick, x, y, dim, inv, qi, qp, vm]);
    }
}

function loadPlayer(nick, callback) {
    db.get("SELECT x, y, dimension, inventory, quest_index, quest_progress, visited_chrona FROM players WHERE nick = ?", [nick], (err, row) => {
        if (!err) { if (row && row.dimension === 'mars') row.dimension = 'chrona'; callback(null, row); return; }
        // Kolumny questów mogą jeszcze nie istnieć (migracja w trakcie startu
        // albo stara baza) — wtedy odczytaj bez nich i zwróć postęp zerowy.
        db.get("SELECT x, y, dimension, inventory FROM players WHERE nick = ?", [nick], (err2, row2) => {
            if (err2 || !row2) { callback(err2 || null, row2); return; }
            if (row2.dimension === 'mars') row2.dimension = 'chrona';
            row2.quest_index = 0;
            row2.quest_progress = 0;
            row2.visited_chrona = 0;
            callback(null, row2);
        });
    });
}

function saveAllPlayers(players, callback) {
    db.serialize(() => {
        db.run("BEGIN TRANSACTION");
        for (let id in players) {
            const p = players[id];
            if (p.nick && p.nick !== "Gracz" && !p.isDead) {
                const dim = p.dimension || 'earth';
                const inv = JSON.stringify(p.inventory || { 999: 1 });
                const qi = Number.isInteger(p.questIndex) ? p.questIndex : 0;
                const qp = Number.isInteger(p.questProgress) ? p.questProgress : 0;
                const vm = p.visitedChrona ? 1 : 0;
                db.run("INSERT OR REPLACE INTO players (nick, x, y, dimension, inventory, quest_index, quest_progress, visited_chrona) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [p.nick, p.x, p.y, dim, inv, qi, qp, vm]);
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
        let data = { earth: {}, moon: {}, chrona: {} };
        if (rows) {
            rows.forEach(row => {
                // Wiersz 'meta' to nie wymiar — to metadane eventów (patrz saveMeta/loadMeta).
                if (row.dimension === 'meta') return;
                // Migracja wymiaru: stary wiersz 'mars' to teraz 'chrona'.
                // Po migracji stary wiersz jest usuwany, żeby nie wracał.
                // M1: uszkodzony JSON nie wywala wczytywania świata.
                if (row.dimension === 'mars') {
                    if (row.changes) {
                        try { data.chrona = JSON.parse(row.changes); }
                        catch (e) { console.error('[loadWorldChanges] uszkodzony zapis wymiaru mars — pomijam'); }
                    }
                    db.run("DELETE FROM world_data WHERE dimension = 'mars'");
                    return;
                }
                if (row.changes) {
                    try { data[row.dimension] = JSON.parse(row.changes); }
                    catch (e) { console.error(`[loadWorldChanges] uszkodzony zapis wymiaru ${row.dimension} — pomijam, wymiar startuje pusty`); }
                }
            });
        }
        callback(data);
    });
}

// --- Metadane świata (jednorazowe eventy + czas świata) ---
// Przechowywane w tej samej tabeli world_data, w wierszu dimension='meta',
// kolumna changes = JSON {ufoEventTriggered, ufoDoorUnlocked, moonUfoBuilt,
// chronaBaseBuilt, gameTime, daysPassed, wormholeTimer}.
// Dzięki temu event UFO jest jednorazowy na świat, a cykl dnia/nocy i tunel
// czasoprzestrzenny kontynuują się po restarcie zamiast zaczynać od dnia 0.
function saveMeta(state, callback) {
    const metaStr = JSON.stringify(state || {});
    db.run("INSERT OR REPLACE INTO world_data (dimension, changes) VALUES ('meta', ?)", [metaStr], callback);
}

function loadMeta(callback) {
    const empty = { ufoEventTriggered: false, ufoDoorUnlocked: false, moonUfoBuilt: false, chronaBaseBuilt: false, gameTime: 4000, daysPassed: 0, wormholeTimer: 0 };
    db.get("SELECT changes FROM world_data WHERE dimension = 'meta'", [], (err, row) => {
        if (err || !row || !row.changes) { callback(empty); return; }
        try {
            const parsed = JSON.parse(row.changes);
            callback({
                ufoEventTriggered: !!parsed.ufoEventTriggered,
                ufoDoorUnlocked: !!parsed.ufoDoorUnlocked,
                moonUfoBuilt: !!parsed.moonUfoBuilt,
                chronaBaseBuilt: !!parsed.chronaBaseBuilt || !!parsed.marsBaseBuilt, // stara meta (sprzed przemianowania) trzymała flagę pod starą nazwą
                // Stara meta (sprzed 0.2.8) nie ma czasu świata — wtedy domyślne.
                gameTime: Number.isFinite(parsed.gameTime) ? parsed.gameTime : 4000,
                daysPassed: Number.isFinite(parsed.daysPassed) ? parsed.daysPassed : 0,
                wormholeTimer: Number.isFinite(parsed.wormholeTimer) ? parsed.wormholeTimer : 0
            });
        } catch (e) { callback(empty); }
    });
}

module.exports = { log, savePlayer, loadPlayer, saveAllPlayers, saveWorldChanges, loadWorldChanges, saveMeta, loadMeta };