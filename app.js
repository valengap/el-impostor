/* ============================================================
   EL IMPOSTOR — Lógica Principal
   Con integración de Gemini AI y Firebase Multijugador
   ============================================================ */

// =========================
// Configuración de Firebase
// =========================
const firebaseConfig = {
  apiKey: "AIzaSyBq39WKEMWR7HyXdebons4lR_mqdNlbofw",
  authDomain: "el-impostor-9c99b.firebaseapp.com",
  databaseURL: "https://el-impostor-9c99b-default-rtdb.firebaseio.com",
  projectId: "el-impostor-9c99b",
  storageBucket: "el-impostor-9c99b.firebasestorage.app",
  messagingSenderId: "132477663732",
  appId: "1:132477663732:web:458273bba2fdbed84d21a1",
  measurementId: "G-CVS5H2EPQR"
};
firebase.initializeApp(firebaseConfig);
const db = firebase.database();

// =========================
// Estado Global del Juego
// =========================
const GameState = {
    currentScreen: 'screen-home',
    roomCode: '',
    playerName: '',
    playerId: Math.random().toString(36).substring(2, 10), // ID único por sesión
    isHost: false,
    category: 'videojuegos',
    customCategory: '',
    impostorCount: 1,
    players: [],
    cachedWords: [], // Palabras cacheadas de Gemini para no pedir cada ronda
};

let roomRef = null;
let presenceInterval = null; // Heartbeat para sistema de presencia

const AVATAR_EMOJIS = ['🐺', '🦊', '🐱', '🦁', '🐲', '🐙', '🦅', '🐍', '🦇', '🎭', '👻', '🤖'];
const AVATAR_COLORS = [
    'rgba(124, 92, 252, 0.2)', 'rgba(0, 229, 255, 0.2)',
    'rgba(255, 59, 106, 0.2)', 'rgba(0, 230, 118, 0.2)',
    'rgba(255, 171, 64, 0.2)', 'rgba(233, 30, 99, 0.2)',
];

// =========================
// Cloudflare Worker — Generador de Palabras con IA
// =========================

const WORKER_URL = 'https://impostor-api.jugadaslol26.workers.dev';

async function fetchWordsFromAI(category) {
    try {
        const response = await fetch(WORKER_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ category })
        });

        if (!response.ok) {
            console.error('Worker error:', response.status);
            return null;
        }

        const data = await response.json();
        if (data.words && Array.isArray(data.words) && data.words.length > 0) {
            return data.words;
        }
        return null;
    } catch (err) {
        console.error('Error al consultar el servidor:', err);
        return null;
    }
}

async function getWord(category) {
    if (GameState.cachedWords.length > 0) {
        const idx = Math.floor(Math.random() * GameState.cachedWords.length);
        return GameState.cachedWords.splice(idx, 1)[0];
    }

    const fallback = FALLBACK_WORDS[category];
    if (fallback) {
        // Inicializar el registro de palabras usadas si no existe
        if (!GameState.usedWords) GameState.usedWords = new Set();
        
        // Filtrar las que ya usamos
        let available = fallback.filter(w => !GameState.usedWords.has(w));
        
        // Si se nos acabaron (¡jugaron 125 rondas!), reseteamos el historial
        if (available.length === 0) {
            GameState.usedWords.clear();
            available = fallback;
        }

        // Elegir una al azar y guardarla como usada
        const chosen = available[Math.floor(Math.random() * available.length)];
        GameState.usedWords.add(chosen);
        return chosen;
    }

    showLoading(true);
    const aiWords = await fetchWordsFromAI(category);
    showLoading(false);

    if (aiWords) {
        GameState.cachedWords = [...aiWords];
        const idx = Math.floor(Math.random() * GameState.cachedWords.length);
        return GameState.cachedWords.splice(idx, 1)[0];
    }

    showToast('⚠️ La IA no respondió. Probá con una categoría predefinida.');
    return 'Palabra Desconocida';
}

// =========================
// Wikipedia — Buscador de Imágenes (con contexto de categoría)
// =========================

// Mapeo de categoría del juego a términos de desambiguación de Wikipedia
const CATEGORY_WIKI_CONTEXT = {
    videojuegos: { en: 'video game', es: 'videojuego' },
    anime:       { en: 'anime',      es: 'anime' },
    peliculas:   { en: 'film',       es: 'película' },
    series:      { en: 'TV series',  es: 'serie de televisión' },
    musica:      { en: 'song',       es: 'canción' },
    futbolistas: { en: 'footballer', es: 'futbolista' },
};

async function tryWikipediaImage(searchTerm, lang = 'en') {
    try {
        const encoded = encodeURIComponent(searchTerm);
        const res = await fetch(`https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encoded}`);
        if (res.ok) {
            const data = await res.json();
            if (data.thumbnail && data.thumbnail.source) return data.thumbnail.source;
        }
    } catch { /* silenciar */ }
    return null;
}

async function fetchImage(word, category) {
    const ctx = CATEGORY_WIKI_CONTEXT[category];

    if (ctx) {
        // Paso 1: Buscar con paréntesis de desambiguación — ej: "Monster (anime)"
        let img = await tryWikipediaImage(`${word} (${ctx.en})`);
        if (img) return img;

        // Paso 2: Buscar concatenando el contexto — ej: "Monster anime"
        img = await tryWikipediaImage(`${word} ${ctx.en}`);
        if (img) return img;

        // Paso 3: Buscar en Wikipedia ES con paréntesis — ej: "Monster (anime)"
        img = await tryWikipediaImage(`${word} (${ctx.es})`, 'es');
        if (img) return img;
    }

    // Fallback: búsqueda directa (sin contexto) EN y ES
    let img = await tryWikipediaImage(word);
    if (img) return img;
    img = await tryWikipediaImage(word, 'es');
    return img;
}

// =========================
// Utilidades
// =========================
function generateRoomCode() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
    let code = '';
    for (let i = 0; i < 4; i++) code += chars[Math.floor(Math.random() * chars.length)];
    return code;
}

function showToast(message, duration = 2500) {
    const existing = document.querySelector('.toast');
    if (existing) existing.remove();
    const toast = document.createElement('div');
    toast.className = 'toast';
    toast.textContent = message;
    document.body.appendChild(toast);
    toast.offsetHeight;
    toast.classList.add('visible');
    setTimeout(() => {
        toast.classList.remove('visible');
        setTimeout(() => toast.remove(), 400);
    }, duration);
}

function navigateTo(screenId) {
    const current = document.querySelector('.screen.active');
    if (current) current.classList.remove('active');
    const next = document.getElementById(screenId);
    if (next) {
        next.classList.add('active');
        GameState.currentScreen = screenId;
    }
}

function showLoading(visible) {
    document.getElementById('modal-loading').style.display = visible ? 'flex' : 'none';
}

function getRandomAvatar() {
    const emoji = AVATAR_EMOJIS[Math.floor(Math.random() * AVATAR_EMOJIS.length)];
    const color = AVATAR_COLORS[Math.floor(Math.random() * AVATAR_COLORS.length)];
    return { emoji, color };
}

function getActiveCategory() {
    const custom = document.getElementById('input-custom-category').value.trim();
    if (custom) return custom;
    return GameState.category;
}

// =========================
// UI: Partículas y Selectores
// =========================
function initParticles() {
    const container = document.getElementById('particles');
    for (let i = 0; i < 25; i++) {
        const p = document.createElement('div');
        p.className = 'particle';
        p.style.left = Math.random() * 100 + '%';
        p.style.animationDuration = (8 + Math.random() * 15) + 's';
        p.style.animationDelay = (Math.random() * 10) + 's';
        p.style.width = (2 + Math.random() * 3) + 'px';
        p.style.height = p.style.width;
        if (Math.random() > 0.5) p.style.background = 'var(--accent-secondary)';
        container.appendChild(p);
    }
}

function initCategorySelector() {
    const grid = document.getElementById('category-grid');
    const customInput = document.getElementById('input-custom-category');
    grid.addEventListener('click', (e) => {
        const card = e.target.closest('.category-card');
        if (!card) return;
        grid.querySelectorAll('.category-card').forEach(c => c.classList.remove('selected'));
        card.classList.add('selected');
        GameState.category = card.dataset.category;
        customInput.value = ''; 
    });
    customInput.addEventListener('input', () => {
        if (customInput.value.trim()) {
            grid.querySelectorAll('.category-card').forEach(c => c.classList.remove('selected'));
        }
    });
}

function initImpostorSelector() {
    const countEl = document.getElementById('impostor-count');
    document.getElementById('impostor-minus').addEventListener('click', () => {
        if (GameState.impostorCount > 1) {
            GameState.impostorCount--;
            countEl.textContent = GameState.impostorCount;
        }
    });
    document.getElementById('impostor-plus').addEventListener('click', () => {
        if (GameState.impostorCount < 4) { // Permite hasta 4 impostores para 12 jugadores
            GameState.impostorCount++;
            countEl.textContent = GameState.impostorCount;
        }
    });
}

function initCodeInputs() {
    const inputs = document.querySelectorAll('.code-input');
    inputs.forEach((input, index) => {
        // Manejar escritura letra por letra
        input.addEventListener('input', (e) => {
            const value = e.target.value.toUpperCase().replace(/[^A-Z]/g, '');
            e.target.value = value;
            if (value) {
                e.target.classList.add('filled');
                if (index < inputs.length - 1) inputs[index + 1].focus();
            } else {
                e.target.classList.remove('filled');
            }
        });
        
        // Manejar borrado con Backspace
        input.addEventListener('keydown', (e) => {
            if (e.key === 'Backspace' && !e.target.value && index > 0) {
                inputs[index - 1].focus();
                inputs[index - 1].value = '';
                inputs[index - 1].classList.remove('filled');
            }
        });

        // Manejar Pegar (Paste) del código completo
        input.addEventListener('paste', (e) => {
            e.preventDefault(); // Evitar que se pegue todo en el primer cuadrito
            const text = (e.clipboardData || window.clipboardData).getData('text').toUpperCase().replace(/[^A-Z]/g, '');
            
            // Distribuir las letras en los inputs siguientes
            for (let i = 0; i < text.length && i + index < inputs.length; i++) {
                inputs[index + i].value = text[i];
                inputs[index + i].classList.add('filled');
            }
            
            // Mover el foco al último input que se llenó (o al final)
            const nextFocus = Math.min(index + text.length, inputs.length - 1);
            inputs[nextFocus].focus();
        });
    });
}

function renderPlayers() {
    const list = document.getElementById('players-list');
    const countEl = document.getElementById('player-count');
    list.innerHTML = '';
    
    // Convertir el objeto players de Firebase a un array
    const playersArray = Object.values(GameState.players || {});
    
    playersArray.forEach((player, i) => {
        const card = document.createElement('div');
        card.className = 'player-card';
        card.style.animationDelay = (i * 0.1) + 's';
        card.innerHTML = `
            <div class="player-avatar" style="background: ${player.color}">${player.emoji}</div>
            <span class="player-name">${player.name}</span>
            ${player.isHost ? '<span class="player-badge badge-host">Host</span>' : ''}
        `;
        list.appendChild(card);
    });
    countEl.textContent = playersArray.length;
}

// =========================
// Firebase Multijugador
// =========================

function listenToRoom(code) {
    if (roomRef) roomRef.off(); // Desconectar listener anterior si existe
    roomRef = db.ref('rooms/' + code);

    // Configurar sistema de presencia robusto (reemplaza el viejo onDisconnect)
    setupPresence(code);

    roomRef.on('value', (snapshot) => {
        const data = snapshot.val();
        if (!data) {
            // La sala se cerró o no existe
            if (GameState.currentScreen !== 'screen-home') {
                showToast('❌ La sala se cerró');
                navigateTo('screen-home');
            }
            return;
        }

        GameState.players = data.players || {};
        GameState.category = data.category;
        
        // Actualizar UI del Lobby
        document.getElementById('lobby-category').textContent = `Categoría: ${data.category}`;
        renderPlayers();

        // Evaluar estado del juego (Lobby vs Jugando)
        if (data.status === 'playing' && data.roundData) {
            const isImpostor = data.roundData.impostors && data.roundData.impostors[GameState.playerId];
            const starterPlayerId = data.roundData.starterPlayerId;
            const starterName = data.players && data.players[starterPlayerId]
                ? data.players[starterPlayerId].name
                : '???';
            renderRoleCard(data.roundData.word, isImpostor, data.category);
            renderStarterPlayer(starterName);
            
            // Si estábamos en el lobby, pasamos a la pantalla de juego
            if (GameState.currentScreen !== 'screen-game') {
                document.getElementById('role-card-inner').classList.remove('flipped');
                navigateTo('screen-game');
            }
        } else if (data.status === 'lobby') {
            // Si se vuelve al lobby para una nueva ronda
            if (GameState.currentScreen === 'screen-game') {
                navigateTo('screen-lobby');
            }
        }
    });
}

function renderRoleCard(word, isImpostor, category) {
    const cardFront = document.getElementById('role-card-front');
    cardFront.className = 'role-card-front';
    
    // Limpiar imagen previa
    const container = document.getElementById('role-image');
    if (container) container.innerHTML = '';

    if (isImpostor) {
        cardFront.classList.add('role-impostor');
        cardFront.innerHTML = `
            <span class="role-emoji">🕵️</span>
            <p class="role-label">¡Sos el Impostor!</p>
            <p class="role-word" style="color: var(--accent-danger); border-color: rgba(255,59,106,0.3); background: rgba(255,59,106,0.1);">
                Descubrí la palabra secreta
            </p>
        `;
    } else {
        cardFront.classList.add('role-citizen');
        cardFront.innerHTML = `
            <div class="role-image-container" id="role-image"></div>
            <p class="role-label">Ciudadano</p>
            <p class="role-word">${word}</p>
        `;

        // Buscar imagen con contexto de categoría
        fetchImage(word, category).then(imgUrl => {
            const imgContainer = document.getElementById('role-image');
            if (imgContainer && imgUrl) {
                imgContainer.innerHTML = `<img src="${imgUrl}" alt="${word}" class="role-image">`;
            } else if (imgContainer) {
                imgContainer.innerHTML = `<span class="role-emoji">✅</span>`;
            }
        });
    }

    // Mostrar botón de nueva ronda solo para el host
    document.getElementById('btn-new-round').style.display = GameState.isHost ? 'flex' : 'none';
}

function renderStarterPlayer(name) {
    const el = document.getElementById('starter-player-display');
    if (el) {
        el.innerHTML = `<span class="starter-icon">🎲</span> Empieza: <strong>${name}</strong>`;
        // Re-trigger de la animación
        el.classList.remove('visible');
        void el.offsetHeight;
        el.classList.add('visible');
    }
}

async function startGameRound() {
    if (!GameState.isHost || !roomRef) return;
    
    // Mostrar cargando mientras busca la palabra
    showLoading(true);

    const category = getActiveCategory();
    const word = await getWord(category);
    
    // Elegir impostores
    const playerIds = Object.keys(GameState.players);
    const impostors = {};
    const impostorIndices = new Set();
    
    // No más impostores que jugadores disponibles (dejando 1 ciudadano mínimo)
    const maxImpostors = Math.min(GameState.impostorCount, playerIds.length - 1);
    
    while (impostorIndices.size < maxImpostors) {
        impostorIndices.add(Math.floor(Math.random() * playerIds.length));
    }
    
    impostorIndices.forEach(index => {
        impostors[playerIds[index]] = true;
    });

    // Elegir quién empieza (preferir no-impostor)
    const nonImpostorIds = playerIds.filter(id => !impostors[id]);
    const starterPool = nonImpostorIds.length > 0 ? nonImpostorIds : playerIds;
    const starterPlayerId = starterPool[Math.floor(Math.random() * starterPool.length)];

    // Subir el nuevo estado a Firebase
    await roomRef.update({
        status: 'playing',
        category: category,
        roundData: {
            word: word,
            impostors: impostors,
            starterPlayerId: starterPlayerId
        }
    });

    showLoading(false);
}

// =========================
// Navegación y Eventos
// =========================
function initNavigation() {
    document.getElementById('btn-create-room').addEventListener('click', () => navigateTo('screen-create'));
    document.getElementById('btn-join-room').addEventListener('click', () => navigateTo('screen-join'));
    document.getElementById('btn-back-create').addEventListener('click', () => navigateTo('screen-home'));
    document.getElementById('btn-back-join').addEventListener('click', () => navigateTo('screen-home'));

    // Host Crea Sala
    document.getElementById('btn-start-room').addEventListener('click', async () => {
        const name = document.getElementById('input-host-name').value.trim();
        if (!name) { showToast('⚠️ Escribí tu nombre para continuar'); return; }

        showLoading(true);
        const code = generateRoomCode();
        GameState.roomCode = code;
        GameState.playerName = name;
        GameState.isHost = true;
        GameState.cachedWords = [];

        const avatar = getRandomAvatar();
        
        // Crear sala en Firebase
        await db.ref('rooms/' + code).set({
            status: 'lobby',
            category: getActiveCategory(),
            impostorCount: GameState.impostorCount,
            players: {
                [GameState.playerId]: { name, isHost: true, ...avatar }
            }
        });

        document.getElementById('lobby-room-code').textContent = code;
        document.getElementById('btn-start-game').style.display = 'flex';
        document.getElementById('waiting-text').style.display = 'none';

        listenToRoom(code);
        showLoading(false);
        navigateTo('screen-lobby');
        showToast(`🎮 Sala ${code} creada`);
    });

    // Cliente se Une
    document.getElementById('btn-join-submit').addEventListener('click', async () => {
        const name = document.getElementById('input-player-name').value.trim();
        if (!name) { showToast('⚠️ Escribí tu nombre para continuar'); return; }

        const codeInputs = document.querySelectorAll('.code-input');
        let code = '';
        codeInputs.forEach(input => code += input.value);
        if (code.length < 4) { showToast('⚠️ Completá el código de 4 letras'); return; }

        code = code.toUpperCase();
        showLoading(true);

        // Verificar si existe la sala
        const snapshot = await db.ref('rooms/' + code).once('value');
        if (!snapshot.exists()) {
            showLoading(false);
            showToast('❌ Sala no encontrada. Verificá el código.');
            return;
        }

        // Si la sala está en juego, capaz no lo dejamos entrar o sí
        const roomData = snapshot.val();
        if (Object.keys(roomData.players || {}).length >= 12) {
            showLoading(false);
            showToast('❌ La sala está llena (máximo 12)');
            return;
        }

        GameState.roomCode = code;
        GameState.playerName = name;
        GameState.isHost = false;

        const avatar = getRandomAvatar();
        
        // Unirse a la sala en Firebase
        await db.ref(`rooms/${code}/players/${GameState.playerId}`).set({
            name, isHost: false, ...avatar
        });

        document.getElementById('lobby-room-code').textContent = code;
        document.getElementById('btn-start-game').style.display = 'none';
        document.getElementById('waiting-text').style.display = 'block';

        listenToRoom(code);
        showLoading(false);
        navigateTo('screen-lobby');
        showToast(`✅ Te uniste a la sala ${code}`);
    });

    document.getElementById('btn-copy-code').addEventListener('click', () => {
        navigator.clipboard.writeText(GameState.roomCode).then(() => {
            showToast('📋 Código copiado al portapapeles');
        }).catch(() => showToast('📋 Código: ' + GameState.roomCode));
    });

    document.getElementById('btn-start-game').addEventListener('click', () => {
        if (Object.keys(GameState.players).length < 3) {
            showToast('⚠️ Se necesitan al menos 3 jugadores');
            return;
        }
        startGameRound();
    });

    document.getElementById('role-card').addEventListener('click', () => {
        document.getElementById('role-card-inner').classList.toggle('flipped');
    });

    // Nueva Ronda -> Vuelve al lobby primero para todos
    document.getElementById('btn-new-round').addEventListener('click', () => {
        if (GameState.isHost && roomRef) {
            roomRef.update({ status: 'lobby' });
        }
    });

    // Volver al Inicio (abandonar sala)
    document.getElementById('btn-back-home').addEventListener('click', () => {
        if (roomRef) {
            db.ref(`rooms/${GameState.roomCode}/players/${GameState.playerId}`).remove();
            roomRef.off();
        }
        cleanupPresence();
        GameState.cachedWords = [];
        navigateTo('screen-home');
    });
}

// =========================
// Sistema de Presencia (fix: jugadores desaparecen)
// =========================
function setupPresence(code) {
    // Limpiar heartbeat anterior si existe
    cleanupPresence();

    const playerRef = db.ref(`rooms/${code}/players/${GameState.playerId}`);
    const connectedRef = db.ref('.info/connected');

    connectedRef.on('value', (snap) => {
        if (snap.val() === true) {
            // Estamos conectados: re-registrar los datos del jugador
            const playerData = GameState.players[GameState.playerId];
            if (playerData) {
                // Re-escribir al jugador (por si onDisconnect lo borró)
                playerRef.update({
                    name: playerData.name,
                    isHost: playerData.isHost || false,
                    emoji: playerData.emoji,
                    color: playerData.color,
                    lastSeen: firebase.database.ServerValue.TIMESTAMP
                });
            }

            // Configurar qué pasa si nos desconectamos
            playerRef.onDisconnect().remove();
        }
    });

    // Heartbeat: actualizar lastSeen cada 30 segundos
    presenceInterval = setInterval(() => {
        if (GameState.roomCode && GameState.players[GameState.playerId]) {
            db.ref(`rooms/${GameState.roomCode}/players/${GameState.playerId}/lastSeen`)
                .set(firebase.database.ServerValue.TIMESTAMP)
                .catch(() => { /* silenciar errores si la sala ya no existe */ });
        }
    }, 30000);

    // Guardar referencia para limpiar después
    GameState._connectedRef = connectedRef;
}

function cleanupPresence() {
    if (presenceInterval) {
        clearInterval(presenceInterval);
        presenceInterval = null;
    }
    if (GameState._connectedRef) {
        GameState._connectedRef.off();
        GameState._connectedRef = null;
    }
}

// =========================
// Inicialización
// =========================
document.addEventListener('DOMContentLoaded', () => {
    initParticles();
    initCategorySelector();
    initImpostorSelector();
    initCodeInputs();
    initNavigation();
});
