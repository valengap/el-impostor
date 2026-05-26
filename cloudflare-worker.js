/**
 * Cloudflare Worker — Proxy seguro para Gemini AI
 * Proyecto: El Impostor
 * 
 * Este Worker recibe una categoría, le pide las palabras a Gemini
 * usando la clave secreta (que nadie puede ver) y devuelve la lista.
 * 
 * Variable de entorno requerida:
 *   GEMINI_API_KEY = tu clave de Google AI Studio
 */

const ALLOWED_ORIGINS = ['*']; // Cambiar a tu dominio cuando lo tengas (ej: 'https://tu-usuario.github.io')

const CORS_HEADERS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
};

// Memoria caché para rate limiting por IP
const ipHistory = new Map();

// (El historial viejo de IPs se limpia automáticamente cuando Cloudflare reinicia el Worker, 
// o podemos filtrarlo en cada request. No se puede usar setInterval en el ámbito global).

export default {
    async fetch(request, env) {
        // Manejar preflight CORS
        if (request.method === 'OPTIONS') {
            return new Response(null, { headers: CORS_HEADERS });
        }

        // Solo aceptar POST
        if (request.method !== 'POST') {
            return jsonResponse({ error: 'Método no permitido' }, 405);
        }

        // =========================
        // RATE LIMITING (Anti-Spam)
        // =========================
        const ip = request.headers.get('cf-connecting-ip') || 'unknown';
        const now = Date.now();
        const oneMinute = 60000;
        const oneHour = 3600000;

        let userHistory = ipHistory.get(ip) || { requestsLastMin: [], requestsLastHour: [], lastRequest: 0 };
        
        // Limpiar requests viejos
        userHistory.requestsLastMin = userHistory.requestsLastMin.filter(time => now - time < oneMinute);
        userHistory.requestsLastHour = userHistory.requestsLastHour.filter(time => now - time < oneHour);

        // Chequear límites: máximo 2 por minuto, máximo 20 por hora
        if (userHistory.requestsLastMin.length >= 2) {
            return jsonResponse({ error: 'Estás yendo muy rápido. Esperá 1 minuto.' }, 429);
        }
        if (userHistory.requestsLastHour.length >= 20) {
            return jsonResponse({ error: 'Límite de la IA alcanzado por esta hora. Usa las categorías predefinidas.' }, 429);
        }

        // Registrar nueva request
        userHistory.requestsLastMin.push(now);
        userHistory.requestsLastHour.push(now);
        userHistory.lastRequest = now;
        ipHistory.set(ip, userHistory);

        // Leer el body
        let body;
        try {
            body = await request.json();
        } catch {
            return jsonResponse({ error: 'Body inválido' }, 400);
        }

        // Validar categoría
        const category = (body.category || '').trim();
        if (!category || category.length > 80) {
            return jsonResponse({ error: 'Categoría inválida (máximo 80 caracteres)' }, 400);
        }

        // Verificar que la clave de Gemini esté configurada
        const apiKey = env.GEMINI_API_KEY;
        if (!apiKey) {
            return jsonResponse({ error: 'API key no configurada en el servidor' }, 500);
        }

        // Llamar a Gemini
        const prompt = `Generame una lista de exactamente 20 elementos específicos y reconocibles de la categoría "${category}". 
Deben ser nombres propios o títulos que un grupo de amigos jóvenes (18-25 años) conocería. 
Devolvé SOLAMENTE un array JSON de strings, sin explicación, sin markdown, sin backticks. Ejemplo: ["item1","item2"]`;

        try {
            const geminiRes = await fetch(
                `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${apiKey}`,
                {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        contents: [{ parts: [{ text: prompt }] }],
                        generationConfig: { temperature: 1.2 }
                    })
                }
            );

            if (!geminiRes.ok) {
                const errText = await geminiRes.text();
                console.error('Gemini error:', errText);
                return jsonResponse({ error: 'Error al consultar la IA. Intentá de nuevo.' }, 502);
            }

            const data = await geminiRes.json();
            const text = data.candidates[0].content.parts[0].text;
            const cleaned = text.replace(/```json\n?/g, '').replace(/```\n?/g, '').trim();
            const words = JSON.parse(cleaned);

            if (!Array.isArray(words) || words.length === 0) {
                return jsonResponse({ error: 'La IA no devolvió palabras válidas' }, 500);
            }

            return jsonResponse({ words });

        } catch (err) {
            console.error('Worker error:', err);
            return jsonResponse({ error: 'Error interno del servidor' }, 500);
        }
    }
};

function jsonResponse(data, status = 200) {
    return new Response(JSON.stringify(data), {
        status,
        headers: {
            'Content-Type': 'application/json',
            ...CORS_HEADERS,
        },
    });
}
