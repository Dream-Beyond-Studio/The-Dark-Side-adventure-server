const express = require('express');
const app = express();
const http = require('http').createServer(app);
const io = require('socket.io')(http, { cors: { origin: "*" } });
const readline = require('readline');

const { TILE_SIZE, CHUNK_SIZE, MAP_HEIGHT, DAY_DURATION, CHRONA_TIME_RATE, MOBS_CONFIG, RECIPES } = require('./server/serverConfig');
const { log, savePlayer, loadPlayer, saveAllPlayers, saveWorldChanges, loadWorldChanges, saveMeta, loadMeta } = require('./server/database');
const { generateChunkData, getTerrainHeight } = require('./server/worldGenerator');
const { applyPhysics, getTile } = require('./server/physics');

// M10: usunieto martwe app.use(express.static('public')) — katalog public/
// nie istnieje w repo serwera, wiec serwowanie statyczne nic nie robilo.

// Lista adminow (komendy /tp, /ufo, /spawnufo) z zmiennej srodowiskowej,
// np. ADMIN_NICKS="Patryk360,InnyNick" node server.js
const ADMIN_NICKS = new Set((process.env.ADMIN_NICKS || '').split(',').map(n => n.trim()).filter(Boolean));
function isAdmin(socket) {
    const p = players[socket.id];
    return !!p && ADMIN_NICKS.has(p.nick);
}
function isNickTaken(nick, exceptSocketId) {
    for (const id in players) {
        if (id !== exceptSocketId && players[id].nick === nick) return true;
    }
    return false;
}
// Walidacja pakietow od klienta (K1): zly pakiet = odrzucenie, nie crash.
function isFiniteNum(v) { return typeof v === 'number' && Number.isFinite(v); }
function isInt(v) { return typeof v === 'number' && Number.isInteger(v); }
function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
// Logi serwera: log() z database.js dopisuje do pliku
// server/logs/server_log_YYYY-MM-DD.txt, slog() dodatkowo wypisuje na konsole.
// Kategorie: SYSTEM, JOIN, EVENT, GAME, WARN, ERROR, CMD.
// Odrzucone pakiety sa logowane max raz na 10 s na gracza i zdarzenie (reject),
// zeby spamer nie zalal pliku logow.
function slog(category, message) {
    log(category, message);
    console.log(`[${new Date().toISOString()}] [${category}] ${message}`);
}
const rejectLog = {};
function reject(socket, event, reason) {
    const p = players[socket.id];
    const key = socket.id + ':' + event;
    const now = Date.now();
    if (!rejectLog[key] || now - rejectLog[key] > 10000) {
        rejectLog[key] = now;
        slog('WARN', `${p ? p.nick : '?'}: odrzucono ${event} (${reason})`);
    }
}
// Owiń handler socketu w try/catch — ostatnia linia obrony przed crashem serwera.
function onSafe(socket, event, fn) {
    socket.on(event, (data) => {
        try { fn(data); } catch (err) { slog('ERROR', `[socket] ${event}: ${err && err.message}`); }
    });
}
// Wspolna logika smierci obcego z eventu UFO (K5): uzywana przez strzal
// gracza i przez wiezyczke. Bez tego wiezyczka blokowala odblokowanie drzwi.
function killEventAlien(m) {
    if (m && m.isEventAlien) {
        eventAliensAlive--;
        if (eventAliensAlive <= 0 && !ufoDoorUnlocked) {
            ufoDoorUnlocked = true;
            saveEventMeta();
            io.emit('chatMessage', { id: 'SYSTEM', nick: 'STORY', text: 'Zabezpieczenia padły. Kliknij na drzwi (PPM), aby wejść.' });
            slog('EVENT', 'Drzwi UFO odblokowane (wszyscy obcy z eventu pokonani).');
        }
        // Q2: odśwież postęp graczy, którzy są na tym queście.
        // Uwaga: TYLKO w środku guarda isEventAlien — eventAliensAlive startuje
        // od 0, więc zabicie zwykłego moba przed eventem nie może ukończyć q2.
        for (let id in players) {
            const p = players[id];
            if (p.questIndex === 1) {
                p.questProgress = Math.max(0, 3 - eventAliensAlive);
                if (eventAliensAlive <= 0) completeQuest(p, id);
                else sendQuestUpdate(id, p);
            }
        }
    }
}

// --- FABUŁA (prequel do gry Unity "The Dark Side") ---
// Łańcuch 7 liniowych questów, jeden aktywny naraz na gracza.
// Postęp jest zapisywany w bazie SQLite (tabela players: quest_index,
// quest_progress, visited_chrona) — wracający gracz kontynuuje fabułę.
// sawBloodMoon to flaga chwilowa (tylko w trakcie nocy Krwawego Księżyca)
// i celowo nie jest zapisywana.
const QUESTS = [
    { id: 'q1_signal',    act: 1, title: 'Sygnał',         description: 'Zbierz 3 diamenty',                        target: 3 },
    { id: 'q2_crash',     act: 2, title: 'Upadek',         description: 'Pokonaj 3 obcych z rozbitego UFO',         target: 3 },
    { id: 'q3_base',      act: 3, title: 'Baza',           description: 'Zbuduj wieżyczkę (tylko inżynier)',       target: 1 },
    { id: 'q4_bloodmoon', act: 3, title: 'Krwawy Księżyc', description: 'Przetrwaj Krwawy Księżyc',                target: 1 },
    { id: 'q5_moon',      act: 4, title: 'Księżyc',        description: 'Dotrzyj na Księżyc',                      target: 1 },
    { id: 'q6_chrona',    act: 5, title: 'Chrona',         description: 'Dotrzyj na Chronę',                      target: 1 },
    { id: 'q7_silence',   act: 6, title: 'Cisza',          description: 'Wróć na Ziemię',                          target: 1 },
];
// Teksty STORY: [0] = start q1, [i] = ukończenie q(i) i start q(i+1), [7] = koniec fabuły.
const QUEST_TEXTS = [
    'Czujniki wykryły dziwne minerały. Zbierz 3 diamenty i sprawdź, co to jest.',
    'To nie są zwykłe minerały. Coś zbliża się z orbity...',
    'Obcy pokonani, drzwi statku otwarte. Zbuduj bazę i wieżyczkę, zanim nadejdzie noc.',
    'Baza gotowa. Czujniki pokazują, że tej nocy będzie inaczej...',
    'Przeżyliście Krwawy Księżyc. Drzwi UFO prowadzą na Księżyc — lećcie.',
    'Laboratorium obcych na Księżycu. Portal prowadzi dalej — na Chronę.',
    'Chrona. Obcy byli tu dużo wcześniej niż my. Wracajcie na Ziemię.',
    'Wróciliście. Przełożeni przejęli wszystkie nagrania. Oficjalnie nic się nie wydarzyło.',
];
function storyTo(socketId, text) {
    io.to(socketId).emit('chatMessage', { id: 'SYSTEM', nick: 'STORY', text: text });
}
function sendQuestUpdate(socketId, p) {
    if (!p || p.questIndex >= QUESTS.length) {
        io.to(socketId).emit('questUpdate', { id: null, act: 6, title: 'Fabuła ukończona.', description: '', progress: 0, target: 0, done: true });
        return;
    }
    const q = QUESTS[p.questIndex];
    io.to(socketId).emit('questUpdate', { id: q.id, act: q.act, title: q.title, description: q.description, progress: p.questProgress, target: q.target, done: false });
}
function completeQuest(p, socketId) {
    const qi = p.questIndex;
    if (qi < 0 || qi >= QUESTS.length) return;
    storyTo(socketId, QUEST_TEXTS[qi + 1]);
    slog('GAME', `${p.nick} ukończył quest ${QUESTS[qi].id}.`);
    if (qi >= QUESTS.length - 1) {
        p.questIndex = QUESTS.length;
        p.questProgress = 0;
        saveQuestProgress(p);
        sendQuestUpdate(socketId, p);
        return;
    }
    p.questIndex++;
    p.questProgress = 0;
    p.sawBloodMoon = false;
    // Jeśli nowy quest to q2, a event UFO jest już w pełni zakończony
    // (odbył się i drzwi odblokowane w poprzedniej sesji), q2 byłby
    // nie do ukończenia — pomiń go od razu. Gdy event trwa (obcy żyją),
    // gracz normalnie ich pokonuje.
    if (p.questIndex === 1 && isUfoEventTriggered && ufoDoorUnlocked) {
        completeQuest(p, socketId);
        return;
    }
    saveQuestProgress(p);
    sendQuestUpdate(socketId, p);
}
// Zapis postępu fabuły gracza do bazy od razu po zmianie questa — żeby
// postęp nie przepadł przy crashu serwera przed autozapisem (co 600 ticków).
function saveQuestProgress(p) {
    if (!p || !p.nick || p.nick === "Gracz") return;
    savePlayer(p.nick, p.x, p.y, p.dimension, p.inventory, { questIndex: p.questIndex, questProgress: p.questProgress, visitedChrona: p.visitedChrona });
}
// Postęp q1 (diamenty w ekwipunku). Wywoływane po wykopaniu bloku.
function checkQuestProgress(p, socketId) {
    if (p.questIndex === 0) {
        p.questProgress = Math.min(3, (p.inventory && p.inventory[9]) || 0);
        if (p.questProgress >= 3) completeQuest(p, socketId);
        else sendQuestUpdate(socketId, p);
    }
}
// Postęp q5/q6/q7 — wywoływane, gdy lot się kończy i wymiar się zmienia.
function checkQuestDimension(p, socketId) {
    if (p.questIndex === 4 && p.dimension === 'moon') completeQuest(p, socketId);
    else if (p.questIndex === 5 && p.dimension === 'chrona') completeQuest(p, socketId);
    else if (p.questIndex === 6 && p.dimension === 'earth' && p.visitedChrona) completeQuest(p, socketId);
}

// K6: kafelki, które moby mogą niszczyć, gdy blokują im drogę (drewno,
// liście, deski). Drzwi UFO (14), portal (15) i metal UFO (13) celowo
// poza tą listą — są dla mobów niezniszczalne.
const MOB_BREAKABLE = new Set([3, 4, 10]);

let players = {};
let mobs = {};
let mobIdCounter = 0;
let gameTime = 4000;
let daysPassed = 0;

// --- DYLATACJA CZASU NA CHRONIE ---
// 1 doba na Chronie = CHRONA_TIME_RATE dób na Ziemi (stała w serverConfig.js).
// Czas spędzony na Chronie jest liczony w tickach zegara świata
// (gameTime + daysPassed * DAY_DURATION) od przylotu (p.chronaEnteredAt,
// tylko w pamięci — NIE jest zapisywany w bazie). Przy powrocie lotem
// zegar świata przeskakuje o dodatkowy czas:
//   extra = czasNaChronie * (CHRONA_TIME_RATE - 1).
// Zegar jest globalny, więc skok dotyczy wszystkich graczy (zamierzone,
// zgodne z fabułą). Dylatacja dotyczy TYLKO powrotu lotem — respawn po
// śmierci jej nie wywołuje. Po restarcie serwera gracz zastany na Chronie
// dostaje chronaEnteredAt = "teraz" (moment wczytania), więc czas sprzed
// restartu nie jest doliczany.
function worldTimeTotal() { return daysPassed * DAY_DURATION + gameTime; }
function advanceWorldTime(extraTicks) {
    const total = worldTimeTotal() + extraTicks;
    daysPassed = Math.floor(total / DAY_DURATION);
    gameTime = total % DAY_DURATION;
}
function pluralForm(n, one, few, many) {
    if (n === 1) return one;
    const d10 = n % 10, d100 = n % 100;
    if (d10 >= 2 && d10 <= 4 && (d100 < 12 || d100 > 14)) return few;
    return many;
}
function formatGameDuration(ticks) {
    const days = Math.floor(ticks / DAY_DURATION);
    const rest = ticks % DAY_DURATION;
    const hours = Math.floor((rest / DAY_DURATION) * 24);
    const minutes = Math.floor(((rest / DAY_DURATION) * 24 * 60) % 60);
    const parts = [];
    if (days > 0) parts.push(`${days} ${pluralForm(days, 'dobę', 'doby', 'dób')}`);
    if (hours > 0) parts.push(`${hours} ${pluralForm(hours, 'godzinę', 'godziny', 'godzin')}`);
    if (minutes > 0) parts.push(`${minutes} ${pluralForm(minutes, 'minutę', 'minuty', 'minut')}`);
    return parts.length > 0 ? parts.join(' i ') : 'mniej niż minutę';
}
// Wywoływane przy lądowaniu lotu, gdy gracz OPUSZCZA Chronę (przed zmianą
// p.dimension na wymiar docelowy). Przesuwa globalny zegar świata.
function applyChronaDilation(p, socketId) {
    if (!p || p.dimension !== 'chrona') return;
    const enteredAt = Number.isFinite(p.chronaEnteredAt) ? p.chronaEnteredAt : worldTimeTotal();
    const spent = Math.max(0, worldTimeTotal() - enteredAt);
    p.chronaEnteredAt = null;
    if (spent <= 0) return;
    const extra = spent * (CHRONA_TIME_RATE - 1);
    advanceWorldTime(extra);
    const earthTime = spent * CHRONA_TIME_RATE;
    storyTo(socketId, `Spędziłeś ${formatGameDuration(spent)} na Chronie. Na Ziemi minęło ${formatGameDuration(earthTime)}.`);
    slog('GAME', `${p.nick} wrócił z Chrony: ${spent} ticków na Chronie, zegar świata +${extra} ticków (dzień ${daysPassed}, gameTime ${gameTime}).`);
    saveEventMeta();
}

let wormholeTimer = 0;
let isWormholeActive = false;

let dimensions = {
    earth: { chunks: {}, worldChanges: {}, chunkQueue: new Set() },
    moon: { chunks: {}, worldChanges: {}, chunkQueue: new Set() },
    chrona: { chunks: {}, worldChanges: {}, chunkQueue: new Set() }
};

// D7: flaga „brudnego" świata na wymiar — zapis do bazy (JSON.stringify
// całego worldChanges) robi się tylko, gdy od ostatniego zapisu coś się
// zmieniło. setWorldTile to jedyne miejsce zapisu do worldChanges.
let worldDirty = { earth: false, moon: false, chrona: false };
function setWorldTile(dim, x, y, type) {
    dimensions[dim].worldChanges[`${x},${y}`] = type;
    worldDirty[dim] = true;
    io.emit('blockUpdate', { x, y, type, dimension: dim });
}

// D7: dołączający gracz dostaje tylko chunki w pobliżu (promień
// JOIN_CHUNK_RADIUS chunków od spawnu/lądowania), a nie cały wymiar.
// Resztę dociąga istniejący mechanizm chunkQueue/newChunk.
const JOIN_CHUNK_RADIUS = 3;
function nearbyChunks(dim, centerChunkX, radius = JOIN_CHUNK_RADIUS) {
    const out = {};
    const chunks = dimensions[dim].chunks;
    for (const key in chunks) {
        const cx = Number(key);
        if (Number.isFinite(cx) && Math.abs(cx - centerChunkX) <= radius) out[key] = chunks[key];
    }
    return out;
}

// D7 (reszta): okresowe odładowywanie odległych chunków, żeby serwer nie
// rósł w RAM wraz z eksploracją. Chunk to czyste, deterministycznie
// generowane dane (worldGenerator.js nie używa Math.random — wszystko
// liczy się z pseudoRandom/sinusów od współrzędnych), a modyfikacje graczy
// żyją osobno w worldChanges, więc odładowany chunk odtworzy się identyczny,
// gdy gracz wróci w te okolice (mechanizm chunkQueue/newChunk przy ruchu
// gracza wygeneruje go i dośle jeszcze raz). Chunki to kolumny o pełnej
// wysokości mapy, więc promień liczy się po osi X (Chebyshev w 1D).
const CHUNK_UNLOAD_RADIUS = 8;
const CHUNK_UNLOAD_INTERVAL = 1800; // ticki 60/s → co ~30 s
let chunkUnloadCounter = 0;
function unloadFarChunks() {
    let unloaded = 0;
    for (let dim in dimensions) {
        const d = dimensions[dim];
        const playerChunkXs = [];
        for (let id in players) {
            if (players[id].dimension === dim) {
                playerChunkXs.push(Math.floor(players[id].x / (CHUNK_SIZE * TILE_SIZE)));
            }
        }
        // Wymiar bez graczy: odładowywane jest wszystko — świat odtworzy się
        // z generatora + worldChanges przy następnym wejściu gracza.
        for (const key in d.chunks) {
            const cx = Number(key);
            let keep = false;
            for (const pcx of playerChunkXs) {
                if (Math.abs(cx - pcx) <= CHUNK_UNLOAD_RADIUS) { keep = true; break; }
            }
            if (!keep) { delete d.chunks[key]; unloaded++; }
        }
    }
    if (unloaded > 0) slog('SYSTEM', `Odładowano ${unloaded} odległych chunków.`);
}

loadWorldChanges((data) => {
    if (data.earth) dimensions.earth.worldChanges = data.earth;
    if (data.moon) dimensions.moon.worldChanges = data.moon;
    if (data.chrona) dimensions.chrona.worldChanges = data.chrona;
});

let isUfoEventTriggered = false;
let eventAliensAlive = 0;
let ufoDoorUnlocked = false;
let moonUfoBuilt = false;
let chronaBaseBuilt = false;
let prevBloodMoon = false;

// Jednorazowe eventy i czas świata są zapisywane w bazie (wiersz 'meta'
// w world_data), więc przetrwają restart serwera. Wczytanie przy starcie
// (async, jak loadWorldChanges). metaLoaded chroni przed nadpisaniem bazy
// wartościami startowymi, zanim meta się wczyta.
let metaLoaded = false;
loadMeta((meta) => {
    isUfoEventTriggered = meta.ufoEventTriggered;
    ufoDoorUnlocked = meta.ufoDoorUnlocked;
    moonUfoBuilt = meta.moonUfoBuilt;
    chronaBaseBuilt = meta.chronaBaseBuilt;
    gameTime = meta.gameTime;
    daysPassed = meta.daysPassed;
    wormholeTimer = meta.wormholeTimer;
    // Tunel jest aktywny w oknie 9000–10000 timera — odtwórz ten stan.
    isWormholeActive = wormholeTimer >= 9000 && wormholeTimer < 10000;
    metaLoaded = true;
    if (isUfoEventTriggered) slog('SYSTEM', 'Wczytano metę świata: event UFO już się odbył (jednorazowy).');
    slog('SYSTEM', `Wczytano metę świata: dzień ${daysPassed}, gameTime ${gameTime}, wormholeTimer ${wormholeTimer}.`);
});

// Zapis aktualnych flag jednorazowych eventów i czasu świata do bazy.
function saveEventMeta(callback) {
    if (!metaLoaded) return;
    saveMeta({
        ufoEventTriggered: isUfoEventTriggered,
        ufoDoorUnlocked: ufoDoorUnlocked,
        moonUfoBuilt: moonUfoBuilt,
        chronaBaseBuilt: chronaBaseBuilt,
        gameTime: gameTime,
        daysPassed: daysPassed,
        wormholeTimer: wormholeTimer
    }, callback);
}

function shutdownServer() {
    io.emit('chatMessage', { id: 'SERVER', nick: '[SERWER]', text: 'Zamykanie serwera...' });
    saveAllPlayers(players, () => {
        saveWorldChanges(dimensions, () => {
            saveEventMeta(() => {
                slog('SYSTEM', 'STOP');
                process.exit(0);
            });
        });
    });
}

process.on('SIGINT', shutdownServer);
process.on('SIGTERM', shutdownServer);

function ensureChunkExists(gridX, dim) {
    const chunkX = Math.floor(gridX / CHUNK_SIZE);
    if (!dimensions[dim].chunks[chunkX]) {
        const chunkData = generateChunkData(chunkX, dim);
        dimensions[dim].chunks[chunkX] = chunkData;
        io.emit('newChunk', { chunkX: chunkX, data: chunkData, dimension: dim });
    }
}

function getSurfaceGridY(gridX, dim) {
    ensureChunkExists(gridX, dim);
    for (let y = 0; y < MAP_HEIGHT; y++) {
        const t = getTile(gridX, y, dimensions[dim].chunks, dimensions[dim].worldChanges);
        if (t !== 0 && t !== 3 && t !== 4 && t !== 12 && t !== 99 && t !== undefined) {
            return y - 1;
        }
    }
    return 40;
}

function getSafeSpawnY(spawnX, entityWidth, dim = 'earth') {
    const gridX = Math.floor(spawnX / TILE_SIZE);
    const rightGridX = Math.floor((spawnX + entityWidth) / TILE_SIZE);
    let gridY = getTerrainHeight(gridX, dim);
    
    function isTileSolid(gx, gy) {
        const t = getTile(gx, gy, dimensions[dim].chunks, dimensions[dim].worldChanges);
        return !(t === 0 || t === 3 || t === 4 || t === 12 || t === 15 || t === 16 || t === 17 || t === 99);
    }

    while (gridY > 0 && (
        isTileSolid(gridX, gridY) || 
        isTileSolid(gridX, gridY - 1) ||
        isTileSolid(rightGridX, gridY) || 
        isTileSolid(rightGridX, gridY - 1)
    )) {
        gridY--;
    }
    return gridY * TILE_SIZE;
}

function takeDamage(playerId, amount) {
    let p = players[playerId];
    if (!p || p.isDead) return;

    p.hp -= amount;
    p.regenCooldown = 300;
    io.emit('damageText', { x: p.x + p.width/2, y: p.y - 10, dmg: amount, dimension: p.dimension });

    if (p.hp <= 0) {
        p.hp = 0;
        p.isDead = true;
        p.sawBloodMoon = false; // śmierć w trakcie Krwawego Księżyca unieważnia przetrwanie (q4)
        io.emit('chatMessage', { id: 'SYSTEM', nick: 'INFO', text: `${p.nick} zginął.` });
        slog('GAME', `Śmierć gracza ${p.nick} (${p.dimension})`);
    }
}

function hasLineOfSightPoints(x1, y1, x2, y2, chunks, worldChanges) {
    const dist = Math.hypot(x2 - x1, y2 - y1);
    // M5: cel w tym samym punkcie co strzelec — brak dzielenia przez zero.
    if (dist === 0) return true;
    const steps = Math.ceil(dist / (TILE_SIZE / 2));
    for (let i = 0; i <= steps; i++) {
        const currentX = x1 + (x2 - x1) * (i / steps);
        const currentY = y1 + (y2 - y1) * (i / steps);
        const gridX = Math.floor(currentX / TILE_SIZE);
        const gridY = Math.floor(currentY / TILE_SIZE);
        
        if (gridX === Math.floor(x2 / TILE_SIZE) && gridY === Math.floor(y2 / TILE_SIZE)) continue;
        if (gridX === Math.floor(x1 / TILE_SIZE) && gridY === Math.floor(y1 / TILE_SIZE)) continue;
        
        const tile = getTile(gridX, gridY, chunks, worldChanges);
        if (tile !== 0 && tile !== 3 && tile !== 4 && tile !== 12 && tile !== 14 && tile !== 15 && tile !== 16 && tile !== 17 && tile !== 99) {
            return false;
        }
    }
    return true;
}

function spawnUfoStructure(gridX, gridY, dim) {
    // M9: nie nadpisuj kafelków zmienionych przez gracza (wpisy w
    // worldChanges) — event UFO nie niszczy budowli gracza.
    for (let dx = -6; dx <= 6; dx++) {
        for (let dy = 2; dy >= -6; dy--) {
            if (dimensions[dim].worldChanges[`${gridX + dx},${gridY + dy}`] !== undefined) continue;
            setWorldTile(dim, gridX + dx, gridY + dy, 0);
        }
    }

    const blocks = [
        {dx: 0, dy: 0, t: 14}, {dx: 0, dy: -1, t: 14}, 
        {dx: -2, dy: 0, t: 13}, {dx: 2, dy: 0, t: 13}, 
        {dx: -3, dy: -1, t: 13}, {dx: -2, dy: -1, t: 13}, {dx: -1, dy: -1, t: 13}, {dx: 1, dy: -1, t: 13}, {dx: 2, dy: -1, t: 13}, {dx: 3, dy: -1, t: 13},
        {dx: -5, dy: -2, t: 13}, {dx: -4, dy: -2, t: 13}, {dx: -3, dy: -2, t: 9}, {dx: -2, dy: -2, t: 13}, {dx: -1, dy: -2, t: 13}, {dx: 0, dy: -2, t: 13}, {dx: 1, dy: -2, t: 13}, {dx: 2, dy: -2, t: 13}, {dx: 3, dy: -2, t: 9}, {dx: 4, dy: -2, t: 13}, {dx: 5, dy: -2, t: 13},
        {dx: -3, dy: -3, t: 13}, {dx: -2, dy: -3, t: 13}, {dx: -1, dy: -3, t: 13}, {dx: 0, dy: -3, t: 13}, {dx: 1, dy: -3, t: 13}, {dx: 2, dy: -3, t: 13}, {dx: 3, dy: -3, t: 13},
        {dx: -1, dy: -4, t: 13}, {dx: 0, dy: -4, t: 13}, {dx: 1, dy: -4, t: 13}
    ];

    for (let b of blocks) {
        // M9: jak wyżej — budowla gracza w miejscu bloku UFO zostaje.
        if (dimensions[dim].worldChanges[`${gridX + b.dx},${gridY + b.dy}`] !== undefined) continue;
        setWorldTile(dim, gridX + b.dx, gridY + b.dy, b.t);
    }
}

function spawnChronaBase(gridX, gridY, dim) {
    // Baza na Chronie powstaje przy pierwszym przylocie, zanim ktokolwiek
    // mógł tam coś zbudować — tu nie ma czego chronić przed nadpisaniem
    // (M9 dotyczy spawnUfoStructure), ale zapis idzie przez setWorldTile
    // (D7: flaga dirty).
    for (let dx = -2; dx <= 2; dx++) {
        for (let dy = 0; dy >= -3; dy--) {
            let type = (dy === 0 || dy === -3 || dx === -2 || dx === 2) ? 13 : 0;
            setWorldTile(dim, gridX + dx, gridY + dy, type);
        }
    }
    setWorldTile(dim, gridX, gridY - 1, 15);
}

function triggerUfoEvent() {
    const playerIds = Object.keys(players).filter(id => players[id].dimension === 'earth');
    if (playerIds.length === 0) return;
    
    isUfoEventTriggered = true;
    saveEventMeta();
    const p = players[playerIds[Math.floor(Math.random() * playerIds.length)]];
    slog('EVENT', `Event UFO: kraksa w pobliżu gracza ${p.nick}.`);
    const spawnDirection = Math.random() < 0.5 ? -1 : 1;
    const spawnGridX = Math.floor(p.x / TILE_SIZE) + (spawnDirection * 15);
    const gridY = getSurfaceGridY(spawnGridX, 'earth');

    io.emit('chatMessage', { id: 'SYSTEM', nick: 'STORY', text: 'Czujniki wykryły potężną anomalię wchodzącą w atmosferę planety!' });
    io.emit('ufoCrash', { x: spawnGridX * TILE_SIZE, y: gridY * TILE_SIZE });

    setTimeout(() => {
        spawnUfoStructure(spawnGridX, gridY, 'earth');

        eventAliensAlive = 3;
        const offsets = [-200, 200, 280];
        
        for (let i = 0; i < 3; i++) {
            const id = mobIdCounter++;
            mobs[id] = {
                id: id, type: 'alien', dimension: 'earth',
                x: (spawnGridX * TILE_SIZE) + offsets[i], y: (gridY - 2) * TILE_SIZE,
                width: MOBS_CONFIG['alien'].width, height: MOBS_CONFIG['alien'].height,
                velX: 0, velY: 0, grounded: false, inWater: false, facingRight: true, timer: 0,
                hp: MOBS_CONFIG['alien'].maxHp, maxHp: MOBS_CONFIG['alien'].maxHp, isEventAlien: true
            };
        }
        io.emit('chatMessage', { id: 'SYSTEM', nick: 'INFO', text: 'Obcy statek wylądował i otworzył luki!' });
        slog('EVENT', 'UFO wylądowało, 3 obcych z eventu na mapie.');
    }, 6000);
}

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
rl.on('line', (input) => {
    const parts = input.trim().split(' ');
    const cmd = parts[0].toLowerCase();
    const args = parts.slice(1);

    if (!cmd) return;
    switch(cmd) {
        case 'say':
            const text = args.join(' ');
            if (text) {
                io.emit('chatMessage', { id: 'SERVER', nick: '[CONSOLE]', text: text });
                log('CMD', text);
            }
            break;
        case 'stop':
            shutdownServer();
            break;
    }
});

setInterval(() => {
    for (let dim in dimensions) {
        if (dimensions[dim].chunkQueue.size > 0) {
            const chunkToGen = dimensions[dim].chunkQueue.values().next().value;
            if (!dimensions[dim].chunks[chunkToGen]) {
                const chunkData = generateChunkData(chunkToGen, dim);
                dimensions[dim].chunks[chunkToGen] = chunkData;
                io.emit('newChunk', { chunkX: chunkToGen, data: chunkData, dimension: dim });
            }
            dimensions[dim].chunkQueue.delete(chunkToGen);
        }
    }

    // D7 (reszta): co ~30 s odładuj chunki daleko od wszystkich graczy.
    chunkUnloadCounter++;
    if (chunkUnloadCounter >= CHUNK_UNLOAD_INTERVAL) {
        chunkUnloadCounter = 0;
        unloadFarChunks();
    }

    gameTime++;
    if (gameTime >= DAY_DURATION) {
        gameTime = 0;
        daysPassed++;
    }

    wormholeTimer++;
    if (wormholeTimer === 9000) {
        isWormholeActive = true;
        slog('EVENT', 'Tunel czasoprzestrzenny aktywny (portale działają).');
        io.emit('chatMessage', { id: 'SYSTEM', nick: 'INFO', text: 'Księżyc zbliża się do tunelu czasoprzestrzennego. Okno portali zostało aktywowane!' });
    } else if (wormholeTimer >= 10000) {
        isWormholeActive = false;
        slog('EVENT', 'Tunel czasoprzestrzenny nieaktywny (portale uśpione).');
        wormholeTimer = 0;
        io.emit('chatMessage', { id: 'SYSTEM', nick: 'INFO', text: 'Oddalamy się od anomalii. Portale zostały dezaktywowane i uśpione.' });
    }

    const progress = gameTime / DAY_DURATION;
    const isNight = progress > 0.8 || progress < 0.2;
    let isBloodMoon = isNight && daysPassed > 0 && (daysPassed % 3 === 0);
    // Q4: gracz na Ziemi, który żyje w trakcie Krwawego Księżyca, "widział" tę noc.
    if (isBloodMoon) {
        for (let id in players) {
            const p = players[id];
            if (!p.isDead && p.questIndex === 3 && p.dimension === 'earth') p.sawBloodMoon = true;
        }
    } else if (prevBloodMoon) {
        // Noc Krwawego Księżyca właśnie się skończyła — kto przeżył, kończy q4.
        for (let id in players) {
            const p = players[id];
            if (p.questIndex === 3 && p.sawBloodMoon && !p.isDead) completeQuest(p, id);
        }
    }
    if (isBloodMoon && !prevBloodMoon) slog('EVENT', `Krwawy Księżyc (dzień ${daysPassed}, więcej mobów).`);
    prevBloodMoon = isBloodMoon;

    if (gameTime % 600 === 0) {
        saveAllPlayers(players);
        // D7: świat zapisywany tylko, gdy coś się zmieniło od ostatniego
        // zapisu — bez tego JSON.stringify całego worldChanges co 10 s
        // blokował pętlę gry nawet przy braku zmian.
        if (worldDirty.earth || worldDirty.moon || worldDirty.chrona) {
            saveWorldChanges(dimensions, () => {
                worldDirty.earth = worldDirty.moon = worldDirty.chrona = false;
            });
        }
        saveEventMeta();
        slog('SYSTEM', `Autozapis: ${Object.keys(players).length} graczy online.`);
    }

    if (gameTime % 15 === 0) {
        let blockUpdates = [];
        let turrets = [];
        
        for (let pid in players) {
            let p = players[pid];
            if (p.isDead) continue;
            let dim = p.dimension;
            let px = Math.floor(p.x / TILE_SIZE);
            let py = Math.floor(p.y / TILE_SIZE);
            
            for (let x = px - 25; x <= px + 25; x++) {
                for (let y = py + 20; y >= py - 20; y--) {
                    let tVal = getTile(x, y, dimensions[dim].chunks, dimensions[dim].worldChanges);
                    
                    if (tVal === 17) {
                        turrets.push({x: x * TILE_SIZE, y: y * TILE_SIZE, dim: dim});
                    }
                    
                    if (tVal === 12 || tVal === 19) {
                        let bottomTile = getTile(x, y + 1, dimensions[dim].chunks, dimensions[dim].worldChanges);
                        if (bottomTile === 0) {
                            blockUpdates.push({x: x, y: y + 1, t: tVal, dim: dim});
                        } else if (bottomTile !== 12 && bottomTile !== 19 && bottomTile !== 14 && bottomTile !== 15 && bottomTile !== 16 && bottomTile !== 17 && bottomTile !== 99) {
                            let leftTile = getTile(x - 1, y, dimensions[dim].chunks, dimensions[dim].worldChanges);
                            let rightTile = getTile(x + 1, y, dimensions[dim].chunks, dimensions[dim].worldChanges);
                            if (leftTile === 0) blockUpdates.push({x: x - 1, y: y, t: tVal, dim: dim});
                            if (rightTile === 0) blockUpdates.push({x: x + 1, y: y, t: tVal, dim: dim});
                        }
                    }
                    
                    if (tVal === 3) {
                        let bottomTile = getTile(x, y + 1, dimensions[dim].chunks, dimensions[dim].worldChanges);
                        if (bottomTile === 0 || bottomTile === 12 || bottomTile === 19) {
                            setWorldTile(dim, x, y, 0);
                            blockUpdates.push({x: x, y: y + 1, t: tVal, dim: dim});
                        }
                    }
                    if (tVal === 4) {
                        let hasWood = false;
                        for (let dx = -2; dx <= 2; dx++) {
                            for (let dy = -2; dy <= 2; dy++) {
                                if (getTile(x + dx, y + dy, dimensions[dim].chunks, dimensions[dim].worldChanges) === 3) {
                                    hasWood = true;
                                }
                            }
                        }
                        if (!hasWood) {
                            let bottomTile = getTile(x, y + 1, dimensions[dim].chunks, dimensions[dim].worldChanges);
                            setWorldTile(dim, x, y, 0);
                            if (bottomTile === 0 || bottomTile === 12 || bottomTile === 19) {
                                blockUpdates.push({x: x, y: y + 1, t: tVal, dim: dim});
                            }
                        }
                    }
                }
            }
        }
        
        // D8: rozlewanie wody/lawy ograniczone budżetem nowych kafelków na
        // przebieg (MAX_FLUID_SPREAD_PER_PASS) i odduplikowane po kluczu —
        // bez tego każdy nowy kafelek to stały wpis w worldChanges, a woda
        // i lawa rozlewały się bez końca. Rozlewanie i tak działa tylko
        // w promieniu ±25 kratek od graczy (skan powyżej), więc budżet
        // ogranicza tempo wzrostu świata, nie zasięg w pobliżu gracza.
        const MAX_FLUID_SPREAD_PER_PASS = 40;
        const seenSpread = new Set();
        let spreadApplied = 0;
        blockUpdates.forEach(w => {
            const spreadKey = `${w.x},${w.y},${w.dim}`;
            if (seenSpread.has(spreadKey) || spreadApplied >= MAX_FLUID_SPREAD_PER_PASS) return;
            seenSpread.add(spreadKey);
            if (getTile(w.x, w.y, dimensions[w.dim].chunks, dimensions[w.dim].worldChanges) === 0) {
                setWorldTile(w.dim, w.x, w.y, w.t);
                spreadApplied++;
            }
        });
        
        turrets.forEach(t => {
            let closestMob = null;
            let minDist = 300;
            for (let mid in mobs) {
                let m = mobs[mid];
                if (m.dimension !== t.dim) continue;
                let d = Math.hypot((m.x + m.width/2) - (t.x + 16), (m.y + m.height/2) - (t.y + 16));
                if (d < minDist && hasLineOfSightPoints(t.x + 16, t.y + 16, m.x + m.width/2, m.y + m.height/2, dimensions[t.dim].chunks, dimensions[t.dim].worldChanges)) { 
                    minDist = d; closestMob = m; 
                }
            }
            if (closestMob) {
                closestMob.hp -= 15;
                io.emit('playerShoot', { x1: t.x + 16, y1: t.y + 16, x2: closestMob.x + closestMob.width/2, y2: closestMob.y + closestMob.height/2, dimension: t.dim, color: '#FFFF00' });
                io.emit('damageText', { x: closestMob.x + closestMob.width/2, y: closestMob.y - 10, dmg: 15, dimension: t.dim });
                if (closestMob.hp <= 0) { killEventAlien(closestMob); delete mobs[closestMob.id]; }
            }
        });
    }

    const earthPlayerIds = Object.keys(players).filter(id => players[id].dimension === 'earth');

    if (isNight && !isUfoEventTriggered && daysPassed >= 1 && earthPlayerIds.length > 0) {
        triggerUfoEvent();
    }

    let earthSpawnRate = isBloodMoon ? 0.06 : 0.015;
    let earthMaxMobs = isBloodMoon ? 24 : 12;

    if (earthPlayerIds.length > 0 && Object.keys(mobs).filter(id => mobs[id].dimension === 'earth').length < earthMaxMobs) {
        if (Math.random() < earthSpawnRate) {
            const p = players[earthPlayerIds[Math.floor(Math.random() * earthPlayerIds.length)]];
            const chunkX = Math.floor(p.x / (CHUNK_SIZE * TILE_SIZE));

            if (dimensions['earth'].chunks[chunkX]) {
                const id = mobIdCounter++;
                let type = 'zombie';
                if (!isNight) {
                    const passives = ['cow', 'pig', 'sheep'];
                    type = passives[Math.floor(Math.random() * passives.length)];
                }
                
                const spawnDirection = Math.random() < 0.5 ? -1 : 1;
                const spawnDistance = 500 + Math.random() * 500;
                const spawnX = p.x + (spawnDirection * spawnDistance);
                const gridX = Math.floor(spawnX / TILE_SIZE);
                
                const gridY = getSurfaceGridY(gridX, 'earth');
                const spawnY = (gridY * TILE_SIZE) - MOBS_CONFIG[type].height;
                
                mobs[id] = { 
                    id: id, type: type, dimension: 'earth', x: spawnX, y: spawnY, 
                    width: MOBS_CONFIG[type].width, height: MOBS_CONFIG[type].height, 
                    velX: 0, velY: 0, grounded: false, inWater: false, facingRight: true, timer: 0,
                    hp: MOBS_CONFIG[type].maxHp, maxHp: MOBS_CONFIG[type].maxHp
                };
            }
        }
    }

    ['moon', 'chrona'].forEach(dim => {
        const dimPlayerIds = Object.keys(players).filter(id => players[id].dimension === dim);
        if (dimPlayerIds.length > 0 && Object.keys(mobs).filter(id => mobs[id].dimension === dim).length < 8) {
            if (Math.random() < 0.008) {
                const p = players[dimPlayerIds[Math.floor(Math.random() * dimPlayerIds.length)]];
                const chunkX = Math.floor(p.x / (CHUNK_SIZE * TILE_SIZE));

                if (dimensions[dim].chunks[chunkX]) {
                    const id = mobIdCounter++;
                    let type = Math.random() < 0.5 ? 'alien' : 'crawler';
                    
                    const spawnDirection = Math.random() < 0.5 ? -1 : 1;
                    const spawnDistance = 200 + Math.random() * 400;
                    const spawnX = p.x + (spawnDirection * spawnDistance);
                    const gridX = Math.floor(spawnX / TILE_SIZE);
                    
                    let spawnY = -1;
                    const surfaceY = getSurfaceGridY(gridX, dim);
                    
                    if (Math.random() < 0.6) {
                        for (let y = surfaceY + 2; y < MAP_HEIGHT - 2; y++) {
                            const t1 = getTile(gridX, y, dimensions[dim].chunks, dimensions[dim].worldChanges);
                            const t2 = getTile(gridX, y + 1, dimensions[dim].chunks, dimensions[dim].worldChanges);
                            if (t1 === 0 && t2 !== 0 && t2 !== 99) {
                                spawnY = (y * TILE_SIZE) - MOBS_CONFIG[type].height;
                                break;
                            }
                        }
                    }

                    if (spawnY === -1) {
                        spawnY = (surfaceY * TILE_SIZE) - MOBS_CONFIG[type].height;
                    }
                    
                    mobs[id] = { 
                        id: id, type: type, dimension: dim, x: spawnX, y: spawnY, 
                        width: MOBS_CONFIG[type].width, height: MOBS_CONFIG[type].height, 
                        velX: 0, velY: 0, grounded: false, inWater: false, facingRight: true, timer: 0,
                        hp: MOBS_CONFIG[type].maxHp, maxHp: MOBS_CONFIG[type].maxHp
                    };
                }
            }
        }
    });

    for (let id in mobs) {
        let m = mobs[id];
        const config = MOBS_CONFIG[m.type];
        const speed = m.inWater ? config.speed * 0.5 : config.speed;

        if (m.type === 'zombie' || m.type === 'alien' || m.type === 'crawler') {
            if (m.type === 'zombie' && !isNight && m.dimension === 'earth') {
                if (gameTime % 30 === 0) {
                    m.hp -= 10;
                    io.emit('damageText', { x: m.x + m.width/2, y: m.y - 10, dmg: 10, dimension: m.dimension });
                }
                if (m.hp <= 0) {
                    delete mobs[id];
                    continue;
                }
            }

            let closestPlayer = null;
            let minDistance = 600;

            for (let pid in players) {
                let p = players[pid];
                if (p.isDead || p.isFlying || p.dimension !== m.dimension) continue;
                let dist = Math.hypot(p.x - m.x, p.y - m.y);
                if (dist < minDistance) {
                    minDistance = dist;
                    closestPlayer = p;
                }
            }

            if (closestPlayer) {
                if (closestPlayer.x < m.x) {
                    m.velX = -speed;
                    m.facingRight = false;
                } else {
                    m.velX = speed;
                    m.facingRight = true;
                }

                if ((m.type === 'alien' || m.type === 'crawler') && minDistance < 350 && minDistance > 50 && m.timer <= 0 && hasLineOfSightPoints(m.x + m.width/2, m.y + m.height/2, closestPlayer.x + closestPlayer.width/2, closestPlayer.y + closestPlayer.height/2, dimensions[m.dimension].chunks, dimensions[m.dimension].worldChanges)) {
                    m.velX = 0;
                    io.emit('playerShoot', { x1: m.x + m.width/2, y1: m.y + 10, x2: closestPlayer.x + closestPlayer.width/2, y2: closestPlayer.y + closestPlayer.height/2, dimension: m.dimension, color: '#00FF00' });
                    takeDamage(closestPlayer.id, config.damage);
                    m.timer = 80;
                } else if (minDistance <= 50 && m.timer <= 0) {
                    takeDamage(closestPlayer.id, config.damage);
                    m.timer = 60; 
                }
            } else {
                m.velX = 0;
            }

            if (m.timer > 0) m.timer--;

        } else {
            if (isNight && m.dimension === 'earth') {
                delete mobs[id];
                continue;
            }

            m.timer--;
            if (m.timer <= 0) {
                m.timer = Math.floor(Math.random() * 100) + 50;
                const r = Math.random();
                if (r < 0.3) m.velX = 0; 
                else if (r < 0.6) { m.velX = speed; m.facingRight = true; } 
                else { m.velX = -speed; m.facingRight = false; }
            }
        }

        if (m.inWater) {
            m.velY = -2;
        } else {
            const frontX = m.velX > 0 ? m.x + m.width + 2 : m.x - 2;
            const tileLower = getTile(Math.floor(frontX / TILE_SIZE), Math.floor((m.y + m.height - 5) / TILE_SIZE), dimensions[m.dimension].chunks, dimensions[m.dimension].worldChanges);
            const tileUpper = getTile(Math.floor(frontX / TILE_SIZE), Math.floor((m.y + m.height - TILE_SIZE - 5) / TILE_SIZE), dimensions[m.dimension].chunks, dimensions[m.dimension].worldChanges);
            
            function isBlockSolid(t) { return !(t === 0 || t === 3 || t === 4 || t === 12 || t === 14 || t === 15 || t === 16 || t === 17 || t === 19 || t === 99); }
            if (m.velX !== 0 && m.grounded && (isBlockSolid(tileLower) || isBlockSolid(tileUpper))) {
                if (m.type === 'zombie' || m.type === 'alien' || m.type === 'crawler') {
                    // K6: moby mogą niszczyć TYLKO drewno (3), liście (4)
                    // i deski (10). Drzwi UFO (14), portal (15) i metal UFO
                    // (13) są dla nich niezniszczalne — zniszczenie drzwi
                    // odcięłoby graczowi jedyną drogę powrotną z Księżyca.
                    if (MOB_BREAKABLE.has(tileLower) || MOB_BREAKABLE.has(tileUpper)) {
                        if (Math.random() < 0.05) {
                            let tx = Math.floor(frontX / TILE_SIZE);
                            let ty = MOB_BREAKABLE.has(tileLower) ? Math.floor((m.y + m.height - 5) / TILE_SIZE) : Math.floor((m.y + m.height - TILE_SIZE - 5) / TILE_SIZE);
                            setWorldTile(m.dimension, tx, ty, 0);
                        }
                    }
                }
                m.velY = config.jumpForce;
            }
        }

        applyPhysics(m, dimensions);
    }

    for (let id in players) {
        let p = players[id];

        if (p.isFlying) {
            p.flightTimer--;
            if (p.flightTimer <= 0) {
                p.isFlying = false;
                const destDim = p.flightDestination || 'earth';
                // Powrót z Chrony lotem: dylatacja czasu (przed zmianą wymiaru).
                if (destDim !== 'chrona') applyChronaDilation(p, id);
                p.dimension = destDim;
                if (destDim === 'chrona') {
                    p.visitedChrona = true;
                    p.chronaEnteredAt = worldTimeTotal();
                }
                checkQuestDimension(p, id);
                
                const spawnGridX = 0;
                let gridY = 40;
                
                if (destDim === 'moon' || destDim === 'chrona') {
                    gridY = getSurfaceGridY(spawnGridX, destDim);
                    if (destDim === 'moon' && !moonUfoBuilt) {
                        moonUfoBuilt = true;
                        saveEventMeta();
                        spawnUfoStructure(spawnGridX, gridY, 'moon');
                    } else if (destDim === 'chrona' && !chronaBaseBuilt) {
                        chronaBaseBuilt = true;
                        saveEventMeta();
                        spawnChronaBase(spawnGridX, gridY, 'chrona');
                    }
                    p.x = spawnGridX * TILE_SIZE;
                    p.y = (gridY - 1) * TILE_SIZE;
                } else {
                    const rndGridX = Math.floor((Math.random() - 0.5) * 40);
                    gridY = getSurfaceGridY(rndGridX, 'earth');
                    p.x = rndGridX * TILE_SIZE;
                    p.y = (gridY - 1) * TILE_SIZE;
                }

                p.velX = 0;
                p.velY = 0;

                const pChunkX = Math.floor(p.x / (CHUNK_SIZE * TILE_SIZE));
                for (let i = -2; i <= 2; i++) {
                    if (!dimensions[destDim].chunks[pChunkX + i]) {
                        dimensions[destDim].chunks[pChunkX + i] = generateChunkData(pChunkX + i, destDim);
                    }
                }

                io.to(id).emit('dimensionChange', { dimension: destDim });
                // D7: tylko chunki w pobliżu lądowania (reszta dociągana przez newChunk).
                io.to(id).emit('initDimension', {
                    dimension: destDim,
                    chunks: nearbyChunks(destDim, pChunkX),
                    worldChanges: dimensions[destDim].worldChanges
                });
                
                const txt = destDim === 'earth' ? 'Lądowanie zakończone. Witaj na Ziemi.'
                    : destDim === 'chrona' ? 'Lądowanie zakończone. Witaj na Chronie.'
                    : 'Lądowanie zakończone. Witaj na Księżycu.';
                io.to(id).emit('chatMessage', { id: 'SYSTEM', nick: 'STORY', text: txt });
            }
            continue;
        }

        const speed = p.inWater ? 2.5 : (p.characterClass === 'scout' ? 7 : 5);
        p.velX = 0;

        if (!p.isDead) {
            let centerGridX = Math.floor((p.x + p.width/2)/TILE_SIZE);
            let centerGridY = Math.floor((p.y + p.height/2)/TILE_SIZE);
            let centerTile = getTile(centerGridX, centerGridY, dimensions[p.dimension].chunks, dimensions[p.dimension].worldChanges);

            // D4: lawa jest solidna, wiec gracz stoi NA niej — srodek ciala jest
            // nad lawa i stary test (centerTile === 19) prawie nigdy nie dzialal.
            // Sprawdzamy kafelki pod stopami (i tuż pod nimi).
            let feetGridY = Math.floor((p.y + p.height - 1) / TILE_SIZE);
            let inLava = centerTile === 19
                || getTile(centerGridX, feetGridY, dimensions[p.dimension].chunks, dimensions[p.dimension].worldChanges) === 19
                || getTile(centerGridX, feetGridY + 1, dimensions[p.dimension].chunks, dimensions[p.dimension].worldChanges) === 19;
            if (inLava && gameTime % 15 === 0) {
                takeDamage(id, 20);
            }

            if (p.inWater && centerTile !== 19) {
                p.air -= 0.2;
                if (p.air <= 0) {
                    p.air = 0;
                    if (gameTime % 30 === 0) takeDamage(id, 10);
                }
            } else {
                p.air += 1;
                if (p.air > p.maxAir) p.air = p.maxAir;
            }

            if (p.regenCooldown > 0) {
                p.regenCooldown--;
            } else {
                let limit = p.characterClass === 'soldier' ? 15 : 30;
                if (p.hp < p.maxHp && gameTime % limit === 0 && p.air > 0) {
                    p.hp += (p.characterClass === 'soldier' ? 2 : 1);
                    if(p.hp > p.maxHp) p.hp = p.maxHp;
                }
            }

            if (p.inputs.left) p.velX = -speed;
            if (p.inputs.right) p.velX = speed;

            if (p.inputs.jump) {
                if (p.grounded) {
                    p.velY = -11;
                    p.grounded = false;
                    p.jumps = 1;
                } else if (p.characterClass === 'scout' && p.jumps < 2 && p.velY > -2 && !p.prevJump) {
                    p.velY = -10;
                    p.jumps = 2;
                } else if (p.inWater && centerTile !== 19) {
                    if (!p.prevJump) p.velY = -6.5;
                    else if (p.velY > -2.5) p.velY -= 0.5;
                }
            }
            if (p.grounded) p.jumps = 0;
        }
        p.prevJump = p.inputs.jump;

        applyPhysics(p, dimensions, takeDamage);

        const pChunkX = Math.floor(p.x / (CHUNK_SIZE * TILE_SIZE));
        for (let i = -2; i <= 2; i++) {
            if (!dimensions[p.dimension].chunks[pChunkX + i]) {
                dimensions[p.dimension].chunkQueue.add(pChunkX + i);
            }
        }
    }
}, 1000 / 60);

setInterval(() => {
    let isBloodMoon = isWormholeActive ? false : (daysPassed > 0 && daysPassed % 3 === 0 && (gameTime / DAY_DURATION > 0.8 || gameTime / DAY_DURATION < 0.2));
    io.emit('gameState', { players, mobs, time: gameTime, wormhole: isWormholeActive, bloodMoon: isBloodMoon });
}, 1000 / 20);

function handleCommand(socket, msg) {
    const parts = msg.slice(1).split(' ');
    const cmd = parts[0].toLowerCase();
    const args = parts.slice(1);

    switch (cmd) {
        case 'nick':
            const newNick = args.join(' ').substring(0, 15);
            if (newNick && players[socket.id]) {
                if (isNickTaken(newNick, socket.id)) {
                    socket.emit('chatMessage', { id: 'SYSTEM', nick: 'INFO', text: `Nick ${newNick} jest już zajęty.` });
                    break;
                }
                const oldNick = players[socket.id].nick;
                if (oldNick !== "Gracz") savePlayer(oldNick, players[socket.id].x, players[socket.id].y, players[socket.id].dimension, players[socket.id].inventory, { questIndex: players[socket.id].questIndex, questProgress: players[socket.id].questProgress, visitedChrona: players[socket.id].visitedChrona });
                players[socket.id].nick = newNick;
                slog('JOIN', `${oldNick} zmienił nick na ${newNick}.`);
                io.emit('playerNickUpdate', { id: socket.id, nick: newNick });
                socket.emit('chatMessage', { id: 'SYSTEM', nick: 'INFO', text: `Zmieniono nick na ${newNick}` });
            }
            break;
        case 'tp':
        case 'spawnufo':
        case 'ufo':
        case 'resetufo':
            // K3: te komendy tylko dla adminow (ADMIN_NICKS).
            if (!isAdmin(socket)) {
                socket.emit('chatMessage', { id: 'SYSTEM', nick: 'INFO', text: 'Brak uprawnień do tej komendy.' });
                slog('WARN', `${players[socket.id] ? players[socket.id].nick : '?'}: odmowa komendy /${cmd} (brak uprawnień).`);
                break;
            }
            slog('CMD', `${players[socket.id] ? players[socket.id].nick : '?'}: /${cmd} ${args.join(' ')}`);
            if (cmd === 'tp') {
                if (args.length >= 2 && players[socket.id]) {
                    const gx = Number(args[0]);
                    const gy = Number(args[1]);
                    if (!Number.isInteger(gx) || !Number.isInteger(gy) || gx < -2000 || gx > 2000 || gy < 0 || gy >= MAP_HEIGHT) {
                        socket.emit('chatMessage', { id: 'SYSTEM', nick: 'INFO', text: 'Nieprawidłowe współrzędne teleportu.' });
                        break;
                    }
                    players[socket.id].x = gx * TILE_SIZE;
                    players[socket.id].y = gy * TILE_SIZE;
                    socket.emit('chatMessage', { id: 'SYSTEM', nick: 'INFO', text: 'Przeteleportowano.' });
                }
            } else if (cmd === 'spawnufo') {
                if (!isUfoEventTriggered) {
                    triggerUfoEvent();
                } else {
                    io.emit('chatMessage', { id: 'SYSTEM', nick: 'INFO', text: 'Statek UFO już został aktywowany.' });
                }
            } else if (cmd === 'ufo') {
                ufoDoorUnlocked = true;
                saveEventMeta();
                io.emit('chatMessage', { id: 'SYSTEM', nick: 'INFO', text: 'Zamek statku UFO został zresetowany mechanicznie.' });
            } else if (cmd === 'resetufo') {
                // Reset jednorazowego eventu UFO — po restarcie serwera UFO
                // spadnie znowu pierwszej nocy (do testowania eventu od nowa).
                isUfoEventTriggered = false;
                ufoDoorUnlocked = false;
                moonUfoBuilt = false;
                chronaBaseBuilt = false;
                saveEventMeta();
                io.emit('chatMessage', { id: 'SYSTEM', nick: 'INFO', text: 'Event UFO zresetowany.' });
            }
            break;
    }
}

io.on('connection', (socket) => {
    const spawnGridX = Math.floor((Math.random() - 0.5) * 40);
    const gridY = getSurfaceGridY(spawnGridX, 'earth');

    players[socket.id] = {
        id: socket.id, isPlayer: true, isDead: false, isFlying: false, flightTimer: 0, flightDestination: 'earth',
        dimension: 'earth', 
        hp: 100, maxHp: 100, air: 100, maxAir: 100, jumps: 0,
        x: spawnGridX * TILE_SIZE, y: (gridY - 1) * TILE_SIZE, width: 20, height: 40, velX: 0, velY: 0, grounded: false, inWater: false,
        nick: "Gracz", color: '#' + Math.floor(Math.random()*16777215).toString(16).padStart(6, '0'), // M2: hex zawsze 6 znaków (dopisanie zer z lewej)
        questIndex: 0, questProgress: 0, sawBloodMoon: false, visitedChrona: false, chronaEnteredAt: null,
        inputs: { left: false, right: false, jump: false },
        prevJump: false, regenCooldown: 0, characterClass: 'soldier', inventory: { 999: 1 }
    };

    // D7: tylko chunki w pobliżu spawnu (reszta dociągana przez newChunk).
    socket.emit('initWorld', {
        chunks: nearbyChunks('earth', Math.floor(spawnGridX / CHUNK_SIZE)),
        worldChanges: dimensions['earth'].worldChanges,
        dayDuration: DAY_DURATION,
        recipes: RECIPES
    });

    onSafe(socket, 'setNick', (data) => {
        if (players[socket.id]) {
            if (!isObj(data) || typeof data.nick !== 'string') { reject(socket, 'setNick', 'zły typ danych'); return; }
            const cleanNick = data.nick.trim().substring(0, 15);
            if (!cleanNick || cleanNick === 'Gracz') return;
            // K2: nie pozwol dolaczyc pod nickiem juz zajetym przez kogos innego.
            if (isNickTaken(cleanNick, socket.id)) {
                socket.emit('chatMessage', { id: 'SYSTEM', nick: 'INFO', text: `Nick ${cleanNick} jest już zajęty przez innego gracza.` });
                slog('WARN', `Nick ${cleanNick} już zajęty — odrzucono dołączenie.`);
                return;
            }
            players[socket.id].nick = cleanNick;
            const validClasses = ['soldier', 'scientist', 'engineer', 'scout'];
            players[socket.id].characterClass = validClasses.includes(data.characterClass) ? data.characterClass : 'soldier';

            let storyText = 'Jesteś weteranem wojennym. Twoim głównym celem jest czysta eksterminacja.';
            if (data.characterClass === 'scientist') storyText = 'Jesteś naukowcem. Zbadaj dziwne minerały na tej planecie.';
            if (data.characterClass === 'engineer') storyText = 'Jesteś inżynierem. Skonstruuj bazę zdolną oprzeć się inwazji.';
            if (data.characterClass === 'scout') storyText = 'Jesteś zwiadowcą. Zbadaj teren i przetrwaj w nieznanym środowisku.';

            loadPlayer(cleanNick, (err, row) => {
                if (row) {
                    players[socket.id].x = row.x;
                    players[socket.id].y = row.y;
                    players[socket.id].dimension = row.dimension || 'earth';
                    try {
                        players[socket.id].inventory = JSON.parse(row.inventory || '{"999":1}');
                    } catch (e) {
                        console.error('[setNick] uszkodzony ekwipunek gracza', cleanNick, '- reset do startowego');
                        players[socket.id].inventory = { 999: 1 };
                    }

                    // Przywrócenie postępu fabuły z bazy (od 0.2.8). sawBloodMoon
                    // to flaga chwilowa — zawsze false przy wejściu.
                    const p = players[socket.id];
                    const savedQi = Number.isInteger(row.quest_index) ? row.quest_index : 0;
                    p.questIndex = Math.max(0, Math.min(savedQi, QUESTS.length));
                    p.questProgress = p.questIndex < QUESTS.length
                        ? Math.max(0, Math.min(row.quest_progress | 0, QUESTS[p.questIndex].target))
                        : 0;
                    p.visitedChrona = !!row.visited_chrona;
                    p.sawBloodMoon = false;
                    // Restart serwera, gdy gracz był na Chronie: moment wejścia
                    // nie jest zapisywany w bazie, więc licz od teraz (czas
                    // sprzed restartu nie jest doliczany — patrz applyChronaDilation).
                    if (p.dimension === 'chrona') p.chronaEnteredAt = worldTimeTotal();
                    if (p.questIndex >= QUESTS.length) {
                        sendQuestUpdate(socket.id, p);
                    } else if (p.questIndex === 1 && isUfoEventTriggered && ufoDoorUnlocked) {
                        // Wrócił na q2 po zakończonym evencie UFO — pomiń jak w completeQuest.
                        completeQuest(p, socket.id);
                    } else {
                        sendQuestUpdate(socket.id, p);
                        storyTo(socket.id, 'Wracasz do misji.');
                    }
                    socket.emit('dimensionChange', { dimension: players[socket.id].dimension });
                    // D7: tylko chunki w pobliżu gracza (reszta dociągana przez newChunk).
                    socket.emit('initDimension', {
                        dimension: players[socket.id].dimension,
                        chunks: nearbyChunks(players[socket.id].dimension, Math.floor(players[socket.id].x / (CHUNK_SIZE * TILE_SIZE))),
                        worldChanges: dimensions[players[socket.id].dimension].worldChanges,
                        recipes: RECIPES
                    });

                    socket.emit('inventoryUpdate', players[socket.id].inventory);
                    socket.emit('chatMessage', { id: 'SYSTEM', nick: 'STORY', text: storyText });
                    socket.emit('chatMessage', { id: 'SYSTEM', nick: 'INFO', text: `Witaj ponownie, ${cleanNick}!` });
                    slog('JOIN', `${cleanNick} (${players[socket.id].characterClass}) powrócił do gry (${players[socket.id].dimension}).`);
                    socket.broadcast.emit('chatMessage', { id: 'SYSTEM', nick: 'INFO', text: `${cleanNick} powrócił do gry!` });
                } else {
                    players[socket.id].inventory = { 999: 1 };
                    // Nowy gracz — fabuła startuje od q1.
                    players[socket.id].questIndex = 0;
                    players[socket.id].questProgress = 0;
                    players[socket.id].sawBloodMoon = false;
                    players[socket.id].visitedChrona = false;
                    players[socket.id].chronaEnteredAt = null;
                    sendQuestUpdate(socket.id, players[socket.id]);
                    storyTo(socket.id, QUEST_TEXTS[0]);
                    socket.emit('inventoryUpdate', players[socket.id].inventory);
                    socket.emit('chatMessage', { id: 'SYSTEM', nick: 'STORY', text: storyText });
                    io.emit('chatMessage', { id: 'SYSTEM', nick: 'INFO', text: `${cleanNick} dołączył do serwera!` });
                    slog('JOIN', `${cleanNick} (${players[socket.id].characterClass}) dołączył do serwera.`);
                }
            });
        }
    });

    onSafe(socket, 'interact', (data) => {
        if (players[socket.id] && !players[socket.id].isDead) {
            if (!isObj(data) || !isInt(data.x) || !isInt(data.y)) return;
            // D2: interakcja tylko z kafelkiem w zasiegu (max 5 kratek, jak BUILD_RANGE).
            const pgx = Math.floor((players[socket.id].x + players[socket.id].width / 2) / TILE_SIZE);
            const pgy = Math.floor((players[socket.id].y + players[socket.id].height / 2) / TILE_SIZE);
            if (Math.abs(data.x - pgx) > 5 || Math.abs(data.y - pgy) > 5) { reject(socket, 'interact', 'kafelek poza zasięgiem 5 kratek'); return; }
            const dim = players[socket.id].dimension;
            const tile = getTile(data.x, data.y, dimensions[dim].chunks, dimensions[dim].worldChanges);
            
            if (tile === 14 && !players[socket.id].isFlying) {
                if (dim === 'earth') {
                    if (!ufoDoorUnlocked) {
                        socket.emit('chatMessage', { id: 'SYSTEM', nick: 'INFO', text: 'Drzwi są zapieczętowane z zewnątrz. Musisz pokonać wszystkie formy życia z tego statku!' });
                    } else {
                        players[socket.id].isFlying = true;
                        players[socket.id].flightTimer = 180; 
                        players[socket.id].flightDestination = 'moon';
                        slog('GAME', `${players[socket.id].nick} leci na Księżyc.`);
                        socket.emit('chatMessage', { id: 'SYSTEM', nick: 'STORY', text: 'Inicjalizacja lotu...' });
                    }
                } else if (dim === 'moon') {
                    players[socket.id].isFlying = true;
                    players[socket.id].flightTimer = 180; 
                    players[socket.id].flightDestination = 'earth';
                    slog('GAME', `${players[socket.id].nick} wraca na Ziemię.`);
                    socket.emit('chatMessage', { id: 'SYSTEM', nick: 'STORY', text: 'Inicjalizacja powrotu...' });
                }
            } else if (tile === 15 && !players[socket.id].isFlying) {
                if (isWormholeActive) {
                    players[socket.id].isFlying = true;
                    players[socket.id].flightTimer = 180; 
                    players[socket.id].flightDestination = dim === 'chrona' ? 'moon' : 'chrona';
                    slog('GAME', `${players[socket.id].nick} skacze przez portal (${dim} -> ${players[socket.id].flightDestination}).`);
                    socket.emit('chatMessage', { id: 'SYSTEM', nick: 'PORTAL', text: 'Zainicjowano skok przez tunel czasoprzestrzenny...' });
                } else {
                    socket.emit('chatMessage', { id: 'SYSTEM', nick: 'PORTAL', text: 'Brak zasilania. Tunel czasoprzestrzenny jest obecnie poza zasięgiem.' });
                }
            } else if (tile === 16) {
                if (dim === 'earth') {
                    const progress = gameTime / DAY_DURATION;
                    const isNight = progress > 0.8 || progress < 0.2;
                    if (isNight) {
                        if (progress > 0.8) daysPassed++;
                        gameTime = Math.floor(DAY_DURATION * 0.2);
                        io.emit('chatMessage', { id: 'SYSTEM', nick: 'INFO', text: 'Noc została pominięta.' });
                    } else {
                        socket.emit('chatMessage', { id: 'SYSTEM', nick: 'INFO', text: 'Możesz spać tylko w nocy.' });
                    }
                } else {
                    socket.emit('chatMessage', { id: 'SYSTEM', nick: 'INFO', text: 'Tu nie da się spać.' });
                }
            }
        }
    });

    onSafe(socket, 'chatMessage', (msg) => {
        if (typeof msg !== 'string' || !msg) { reject(socket, 'chatMessage', 'wiadomość nie jest tekstem'); return; }
        const cleanMsg = msg.trim().substring(0, 100);
        if (cleanMsg.startsWith('/')) handleCommand(socket, cleanMsg);
        else {
            const nick = players[socket.id] ? players[socket.id].nick : "Gracz";
            io.emit('chatMessage', { id: socket.id, nick: nick, text: cleanMsg });
        }
    });

    onSafe(socket, 'input', (inputs) => {
        if (players[socket.id] && !players[socket.id].isDead) {
            if (!isObj(inputs)) return;
            players[socket.id].inputs = {
                left: !!inputs.left,
                right: !!inputs.right,
                jump: !!inputs.jump
            };
        }
    });

    onSafe(socket, 'respawn', () => {
        let p = players[socket.id];
        if (p && p.isDead) {
            p.hp = p.maxHp; p.air = p.maxAir;
            p.isDead = false; p.isFlying = false; p.flightTimer = 0;
            p.regenCooldown = 0; p.inputs = { left: false, right: false, jump: false };
            p.prevJump = false; p.jumps = 0;
            
            const currentDim = p.dimension;
            socket.emit('dimensionChange', { dimension: currentDim });
            
            const spawnGridX = Math.floor((Math.random() - 0.5) * 40);
            const gridY = getSurfaceGridY(spawnGridX, currentDim);
            p.x = spawnGridX * TILE_SIZE; 
            p.y = (gridY - 1) * TILE_SIZE;
            p.velY = 0; p.velX = 0; p.highestY = undefined;
        }
    });

    onSafe(socket, 'shoot', (target) => {
        const shooter = players[socket.id];
        if (!shooter || shooter.isDead || shooter.isFlying) return;
        if (!isObj(target) || !isFiniteNum(target.x) || !isFiniteNum(target.y)) { reject(socket, 'shoot', 'złe współrzędne celu'); return; }
        // K4: strzal tylko z laserem (999) w ekwipunku, w zasiegu 600 px,
        // z linia wzroku i co najwyzej raz na 250 ms.
        if (!shooter.inventory || (shooter.inventory[999] || 0) <= 0) { reject(socket, 'shoot', 'brak lasera (999) w ekwipunku'); return; }
        const sx = shooter.x + shooter.width / 2;
        const sy = shooter.y + shooter.height / 2;
        if (Math.hypot(target.x - sx, target.y - sy) > 600) { reject(socket, 'shoot', 'cel dalej niż 600 px'); return; }
        if (!hasLineOfSightPoints(sx, sy, target.x, target.y, dimensions[shooter.dimension].chunks, dimensions[shooter.dimension].worldChanges)) { reject(socket, 'shoot', 'brak linii wzroku'); return; }
        const now = Date.now();
        if (shooter.lastShotAt && now - shooter.lastShotAt < 250) return;
        shooter.lastShotAt = now;

        socket.broadcast.emit('playerShoot', { x1: shooter.x + shooter.width/2, y1: shooter.y + shooter.height/2, x2: target.x, y2: target.y, dimension: shooter.dimension, color: '#FF0000' });

        for (let id in mobs) {
            let m = mobs[id];
            if (m.dimension !== shooter.dimension) continue;
            if (target.x >= m.x && target.x <= m.x + m.width && target.y >= m.y && target.y <= m.y + m.height) {
                m.hp -= 25;
                io.emit('damageText', { x: m.x + m.width/2, y: m.y - 10, dmg: 25, dimension: m.dimension });
                if (m.hp <= 0) {
                    killEventAlien(m);
                    delete mobs[id];
                }
                break;
            }
        }

        for (let id in players) {
            if (id === socket.id) continue;
            let p = players[id];
            if (p.dimension !== shooter.dimension) continue;
            if (target.x >= p.x && target.x <= p.x + p.width && target.y >= p.y && target.y <= p.y + p.height && !p.isDead && !p.isFlying) {
                takeDamage(id, 25);
                break;
            }
        }
    });

    onSafe(socket, 'blockUpdate', (data) => {
        const p = players[socket.id];
        if (!p || p.isDead || p.isFlying) return;
        if (!isObj(data) || !isInt(data.x) || !isInt(data.y) || !isInt(data.type)) { reject(socket, 'blockUpdate', 'złe dane bloku'); return; }
        // D1: tylko prawdziwe bloki 0 (kopanie) lub 1-19; 999 i inne odrzucone.
        if (data.type < 0 || data.type > 19) { reject(socket, 'blockUpdate', `niedozwolony typ bloku ${data.type}`); return; }

        const { x, y, type } = data;
        // D1: kopanie/budowanie tylko w zasiegu 5 kratek od gracza.
        const pgx = Math.floor((p.x + p.width / 2) / TILE_SIZE);
        const pgy = Math.floor((p.y + p.height / 2) / TILE_SIZE);
        if (Math.abs(x - pgx) > 5 || Math.abs(y - pgy) > 5) { reject(socket, 'blockUpdate', 'blok poza zasięgiem 5 kratek'); return; }
        const dim = p.dimension;
        const currentTile = getTile(x, y, dimensions[dim].chunks, dimensions[dim].worldChanges);
        if (currentTile === 99) return;
        
        const pCenterX = p.x + p.width / 2;
        const pCenterY = p.y + p.height / 2;
        const targetCenterX = x * TILE_SIZE + TILE_SIZE / 2;
        const targetCenterY = y * TILE_SIZE + TILE_SIZE / 2;

        if (!hasLineOfSightPoints(pCenterX, pCenterY, targetCenterX, targetCenterY, dimensions[dim].chunks, dimensions[dim].worldChanges)) {
            return;
        }

        if (type !== 0) {
            if (!p.inventory[type] || p.inventory[type] <= 0) return;
            const isReplaceable = (currentTile === 0 || currentTile === 4 || currentTile === 12 || currentTile === 19);
            if (!isReplaceable) return;
            function isSupport(t) { return t !== 0 && t !== 12 && t !== 4 && t !== 19 && t !== 99 && t !== 14 && t !== 15 && t !== 16 && t !== 17; }
            const tTop = getTile(x, y - 1, dimensions[dim].chunks, dimensions[dim].worldChanges);
            const tBot = getTile(x, y + 1, dimensions[dim].chunks, dimensions[dim].worldChanges);
            const tLeft = getTile(x - 1, y, dimensions[dim].chunks, dimensions[dim].worldChanges);
            const tRight = getTile(x + 1, y, dimensions[dim].chunks, dimensions[dim].worldChanges);
            if (!isSupport(tTop) && !isSupport(tBot) && !isSupport(tLeft) && !isSupport(tRight)) return;
            
            p.inventory[type]--;
        } else { 
            if (currentTile === 0 || currentTile === 12 || currentTile === 14 || currentTile === 15 || currentTile === 19) return;
            p.inventory[currentTile] = (p.inventory[currentTile] || 0) + 1;
        }

        checkQuestProgress(p, socket.id);
        socket.emit('inventoryUpdate', p.inventory);
        setWorldTile(dim, x, y, type);
    });

    onSafe(socket, 'craft', (recipeId) => {
        const p = players[socket.id];
        if (!p || p.isDead || p.isFlying) return;
        if (!isFiniteNum(recipeId)) return;
        if (recipeId === 17 && p.characterClass !== 'engineer') {
            socket.emit('chatMessage', { id: 'SYSTEM', nick: 'INFO', text: 'Tylko inżynier potrafi to skonstruować.' });
            return;
        }
        
        const recipe = RECIPES.find(r => r.id === recipeId);
        if (!recipe) return;
        
        let canCraft = true;
        for (let r of recipe.req) {
            if ((p.inventory[r.id] || 0) < r.count) {
                canCraft = false; break;
            }
        }
        
        if (canCraft) {
            for (let r of recipe.req) {
                p.inventory[r.id] -= r.count;
            }
            p.inventory[recipe.id] = (p.inventory[recipe.id] || 0) + recipe.count;
            socket.emit('inventoryUpdate', p.inventory);
            socket.emit('chatMessage', { id: 'SYSTEM', nick: 'INFO', text: 'Skonstruowano przedmiot.' });
            // Q3: zbudowanie wieżyczki (przepis 17).
            if (recipe.id === 17 && p.questIndex === 2) completeQuest(p, socket.id);
        }
    });

    onSafe(socket, 'disconnect', () => {
        if(players[socket.id]) {
            const p = players[socket.id];
            if (p.nick && p.nick !== "Gracz" && !p.isDead) {
                savePlayer(p.nick, p.x, p.y, p.dimension, p.inventory, { questIndex: p.questIndex, questProgress: p.questProgress, visitedChrona: p.visitedChrona });
            }
            io.emit('chatMessage', { id: 'SYSTEM', nick: 'INFO', text: `${p.nick} opuścił serwer.` });
            slog('JOIN', `${p.nick} opuścił serwer.`);
            delete players[socket.id];
        }
    });
});

http.listen(3000, () => slog('SYSTEM', 'Serwer wystartował na porcie 3000.'));