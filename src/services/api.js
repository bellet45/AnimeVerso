// Servicio de API para AnimeVerso
// Proveedor principal: AnimeAV1 (SvelteKit JSON API) con proxy directo en Netlify/Vite/Vercel y fallback CORS.
// Respaldo secundario: JkAnime scraper.

const AV1_BASE_URL = '/api-av1';
const JKANIME_BASE_URL = '/api-jkanime';
const AV1_CDN_URL = 'https://cdn.animeav1.com';

// Caché en memoria para acelerar la navegación y evitar peticiones duplicadas
const responseCache = new Map();
const slugAliasCache = new Map();
const CACHE_TTL_MS = 2 * 60 * 1000; // 2 minutos

function getCached(key) {
    const entry = responseCache.get(key);
    if (!entry) return null;
    if (Date.now() - entry.timestamp > CACHE_TTL_MS) {
        responseCache.delete(key);
        return null;
    }
    return entry.data;
}

function setCached(key, data) {
    responseCache.set(key, { data, timestamp: Date.now() });
}

/**
 * Decodifica el formato "devalue" (arreglo plano indexado) que utiliza SvelteKit en los archivos __data.json.
 */
function unflattenSvelteData(parsed) {
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    const resolved = new Map();

    function decode(idx) {
        if (idx === -1 || idx === null || idx === undefined) return null;
        if (idx === -2) return undefined;
        if (idx === -3) return NaN;
        if (idx === -4) return Infinity;
        if (idx === -5) return -Infinity;
        if (idx === -6) return -0;
        if (resolved.has(idx)) return resolved.get(idx);

        const val = parsed[idx];
        if (val === null || typeof val !== 'object') {
            resolved.set(idx, val);
            return val;
        }
        if (Array.isArray(val)) {
            const arr = [];
            resolved.set(idx, arr);
            for (const itemIdx of val) {
                arr.push(decode(itemIdx));
            }
            return arr;
        }
        const obj = {};
        resolved.set(idx, obj);
        for (const [key, itemIdx] of Object.entries(val)) {
            obj[key] = decode(itemIdx);
        }
        return obj;
    }

    return decode(0);
}

/**
 * Extrae el nodo principal de datos de una respuesta __data.json de SvelteKit.
 */
function extractSveltePayload(json) {
    if (!json || !Array.isArray(json.nodes)) return null;
    // El nodo de la página suele ser el último nodo de tipo 'data' (usualmente nodes[2])
    for (let i = json.nodes.length - 1; i >= 0; i--) {
        const node = json.nodes[i];
        if (node && node.type === 'data' && Array.isArray(node.data)) {
            const decoded = unflattenSvelteData(node.data);
            if (decoded && !('user' in decoded && Object.keys(decoded).length === 1)) {
                return decoded;
            }
        }
    }
    return null;
}

/**
 * Obtiene y decodifica datos desde AnimeAV1 (__data.json) con sistema multicapa (Proxy local/Netlify -> Fallback CORS).
 */
async function fetchAv1Data(pathWithQuery) {
    const cleanPath = pathWithQuery.startsWith('/') ? pathWithQuery : `/${pathWithQuery}`;
    const cached = getCached(cleanPath);
    if (cached) return cached;

    // Capa 1: Proxy configurado en Vite / Netlify / Vercel (/api-av1/* -> https://animeav1.com/*)
    try {
        const response = await fetch(`${AV1_BASE_URL}${cleanPath}`, {
            headers: { 'Accept': 'application/json' }
        });
        if (response.ok) {
            const contentType = response.headers.get('content-type') || '';
            if (contentType.includes('application/json')) {
                const json = await response.json();
                const payload = extractSveltePayload(json);
                if (payload) {
                    setCached(cleanPath, payload);
                    return payload;
                }
            } else {
                // Por si el proxy devuelve texto con JSON válido
                const text = await response.text();
                if (text.trim().startsWith('{')) {
                    const json = JSON.parse(text);
                    const payload = extractSveltePayload(json);
                    if (payload) {
                        setCached(cleanPath, payload);
                        return payload;
                    }
                }
            }
        }
    } catch (err) {
        console.warn(`[API] Falló acceso primario a ${cleanPath}:`, err.message);
    }

    // Capa 2: Fallback CORS JSON Reader (r.jina.ai) por si se despliega en un hosting estático sin reglas de proxy
    try {
        const targetUrl = `https://animeav1.com${cleanPath}`;
        const jinaRes = await fetch(`https://r.jina.ai/${targetUrl}`, {
            headers: {
                'Accept': 'application/json',
                'X-Return-Format': 'text'
            }
        });
        if (jinaRes.ok) {
            const jinaJson = await jinaRes.json();
            const rawText = jinaJson?.data?.text || '';
            if (rawText.trim().startsWith('{')) {
                const json = JSON.parse(rawText);
                const payload = extractSveltePayload(json);
                if (payload) {
                    setCached(cleanPath, payload);
                    return payload;
                }
            }
        }
    } catch (err) {
        console.warn(`[API] Falló fallback secundario para ${cleanPath}:`, err.message);
    }

    return null;
}

// Helpers de imágenes y formatos
const getCoverUrl = (id) => id ? `${AV1_CDN_URL}/covers/${id}.jpg` : '';
const getBackdropUrl = (id) => id ? `${AV1_CDN_URL}/backdrops/${id}.jpg` : '';
const getThumbnailUrl = (id, mediaId) => id ? `${AV1_CDN_URL}/thumbnails/${id}.jpg` : getBackdropUrl(mediaId);

function formatCategory(catName) {
    if (!catName) return 'Anime';
    if (catName.toLowerCase().includes('tv')) return 'Anime';
    return catName;
}

function formatStatus(statusCode, endDate) {
    if (statusCode === 2) return 'En emision';
    if (statusCode === 1) return 'Próximamente';
    if (statusCode === 0) return 'Finalizado';
    if (typeof statusCode === 'string') return statusCode;
    return endDate === null ? 'En emision' : 'Finalizado';
}

function formatRelationType(typeCode) {
    const map = {
        1: 'Precuela',
        2: 'Secuela',
        3: 'Historia principal',
        4: 'Historia paralela',
        5: 'Versión alternativa',
        6: 'Spin-off',
        10: 'Película / Especial'
    };
    return map[typeCode] || 'Relacionado';
}

const MONTHS_ES = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];

function formatDateEs(dateStr) {
    if (!dateStr || typeof dateStr !== 'string') return '';
    const parts = dateStr.split('-');
    if (parts.length !== 3) return dateStr;
    const [year, month, day] = parts;
    const monthIdx = parseInt(month, 10) - 1;
    const monthName = MONTHS_ES[monthIdx] || month;
    return `${parseInt(day, 10)} de ${monthName} de ${year}`;
}

function formatAiredRange(startDate, endDate) {
    if (!startDate) return 'Desconocido';
    const startFormatted = formatDateEs(startDate);
    if (!endDate) return `Desde el ${startFormatted}`;
    return `${startFormatted} al ${formatDateEs(endDate)}`;
}

function mapMediaCard(item) {
    if (!item || !item.slug) return null;
    const cover = getCoverUrl(item.id);
    const backdrop = getBackdropUrl(item.id);
    return {
        id: String(item.id),
        title: item.title || 'Sin título',
        slug: item.slug,
        description: item.synopsis || 'Explora este increíble anime disponible en nuestro catálogo en alta definición.',
        synopsis: item.synopsis || '',
        image: cover,
        poster: cover,
        banner: backdrop || cover,
        type: formatCategory(item.category?.name),
        status: formatStatus(item.status, item.endDate),
        episodes: item.episodesCount ? `${item.episodesCount} Eps` : '',
        year: item.startDate ? String(item.startDate).slice(0, 4) : '',
        score: item.score ? Number(item.score).toFixed(1) : ''
    };
}

/**
 * Resuelve un slug de anime en caso de que provenga de un marcador antiguo con ligera variación en el nombre
 * (por ejemplo, "naruto-shippuden" -> "naruto-shippuuden").
 */
async function resolveMediaBySlug(slug) {
    const targetSlug = slugAliasCache.get(slug) || slug;
    let data = await fetchAv1Data(`/media/${targetSlug}/__data.json`);
    if (data && data.media) {
        return { media: data.media, resolvedSlug: data.media.slug || targetSlug };
    }

    // Intentar buscar por palabras clave del slug si no coincidió exactamente
    const query = slug.replace(/-/g, ' ').trim();
    if (query) {
        const searchData = await fetchAv1Data(`/catalogo/__data.json?search=${encodeURIComponent(query)}`);
        const results = searchData?.results || [];
        if (results.length > 0) {
            const bestMatch = results[0];
            if (bestMatch?.slug) {
                slugAliasCache.set(slug, bestMatch.slug);
                data = await fetchAv1Data(`/media/${bestMatch.slug}/__data.json`);
                if (data && data.media) {
                    return { media: data.media, resolvedSlug: bestMatch.slug };
                }
            }
        }
    }

    return { media: null, resolvedSlug: slug };
}

/**
 * Obtiene los datos principales de la página de inicio (Hero, episodios recientes, populares, en emisión, etc.)
 */
export async function getHomeData() {
    try {
        const [
            homePayload,
            popularPayload,
            airingPayload,
            upcomingPayload,
            finishedPayload,
            ovasPayload
        ] = await Promise.all([
            fetchAv1Data('/__data.json'),
            fetchAv1Data('/catalogo/__data.json?order=popular'),
            fetchAv1Data('/catalogo/__data.json?status=emision&order=popular'),
            fetchAv1Data('/catalogo/__data.json?status=proximamente'),
            fetchAv1Data('/catalogo/__data.json?status=finalizado&order=score'),
            fetchAv1Data('/catalogo/__data.json?category=ova&order=popular')
        ]);

        if (!homePayload && !popularPayload) {
            throw new Error('No se pudo obtener respuesta del servidor de datos.');
        }

        // 1. Featured Animes (Hero Banner)
        const featuredRaw = homePayload?.featured || [];
        const featuredAnimes = featuredRaw.map(item => {
            const card = mapMediaCard(item);
            if (!card) return null;
            return {
                ...card,
                // En el HeroBanner se usa image como fondo principal y poster como portada lateral
                image: getBackdropUrl(item.id) || card.poster,
                poster: card.poster,
                banner: getBackdropUrl(item.id) || card.poster,
                status: 'En emision'
            };
        }).filter(Boolean);

        // 2. Episodios Recientes
        const latestEpisodesRaw = homePayload?.latestEpisodes || [];
        const recentEpisodes = latestEpisodesRaw.map(ep => {
            const media = ep.media || {};
            if (!media.slug) return null;
            return {
                title: media.title || 'Anime',
                slug: media.slug,
                episode: String(ep.number ?? 1),
                type: 'Anime',
                image: getThumbnailUrl(ep.id, media.id),
                poster: getCoverUrl(media.id),
                link: `${media.slug}/${ep.number ?? 1}`
            };
        }).filter(Boolean);

        // 3. Listas de secciones del Home
        const popularAnimes = (popularPayload?.results || []).map(mapMediaCard).filter(Boolean);
        const airingAnimes = (airingPayload?.results || []).map(mapMediaCard).filter(Boolean);
        const latestMedia = (homePayload?.latestMedia || []).map(mapMediaCard).filter(Boolean);

        // Completar el HeroBanner hasta 8 animes destacados combinando featured con los más populares en emisión
        const featuredSeen = new Set(featuredAnimes.map(a => a.slug));
        for (const item of [...airingAnimes, ...popularAnimes]) {
            if (featuredAnimes.length >= 8) break;
            if (item && !featuredSeen.has(item.slug)) {
                featuredSeen.add(item.slug);
                featuredAnimes.push({
                    ...item,
                    image: item.banner || item.poster
                });
            }
        }

        // Temporada actual: combina los agregados recientemente y los más populares en emisión
        const seasonSeen = new Set();
        const seasonAnimes = [];
        for (const item of [...latestMedia, ...airingAnimes]) {
            if (item && !seasonSeen.has(item.slug)) {
                seasonSeen.add(item.slug);
                seasonAnimes.push(item);
            }
        }

        const upcomingAnimes = (upcomingPayload?.results || []).map(mapMediaCard).filter(Boolean);
        const finishedAnimes = (finishedPayload?.results || []).map(mapMediaCard).filter(Boolean);
        const ovaOnasAnimes = (ovasPayload?.results || []).map(mapMediaCard).filter(Boolean);
        const topAnimes = popularAnimes.slice(0, 12);

        return {
            featuredAnimes: featuredAnimes.length > 0 ? featuredAnimes : popularAnimes.slice(0, 8),
            recentEpisodes,
            popularAnimes,
            topAnimes,
            ovaOnasAnimes,
            airingAnimes,
            seasonAnimes,
            upcomingAnimes,
            finishedAnimes
        };
    } catch (error) {
        console.error('Error fetching home data:', error);
        return {
            featuredAnimes: [],
            recentEpisodes: [],
            popularAnimes: [],
            topAnimes: [],
            ovaOnasAnimes: [],
            airingAnimes: [],
            seasonAnimes: [],
            upcomingAnimes: [],
            finishedAnimes: []
        };
    }
}

/**
 * Obtiene los detalles completos de un anime específico por su slug
 */
export async function getAnimeDetails(slug) {
    try {
        const { media } = await resolveMediaBySlug(slug);
        if (!media) {
            throw new Error(`No se encontraron detalles para ${slug}`);
        }

        const alternativeTitles = [];
        if (media.aka && typeof media.aka === 'object') {
            for (const val of Object.values(media.aka)) {
                if (typeof val === 'string' && val.trim()) {
                    alternativeTitles.push(val.trim());
                } else if (Array.isArray(val)) {
                    alternativeTitles.push(...val.filter(Boolean));
                }
            }
        }

        const episodesList = Array.isArray(media.episodes) ? media.episodes : [];
        const maxEpFromList = episodesList.reduce((max, ep) => {
            const num = Number(ep.number);
            return !isNaN(num) && num > max ? num : max;
        }, 0);

        const lastEpisode = maxEpFromList || Number(media.episodesCount) || 0;

        const related = (Array.isArray(media.relations) ? media.relations : [])
            .filter(rel => rel?.destination?.slug)
            .map(rel => ({
                title: rel.destination.title || rel.destination.slug,
                relationship: formatRelationType(rel.type),
                slug: rel.destination.slug
            }));

        return {
            id: String(media.id),
            slug: media.slug || slug,
            title: media.title || 'Sin título',
            alternativeTitles,
            synopsis: media.synopsis || 'Sin sinopsis disponible.',
            image: getCoverUrl(media.id),
            banner: getBackdropUrl(media.id) || getCoverUrl(media.id),
            type: formatCategory(media.category?.name),
            episodesCount: String(media.episodesCount || episodesList.length || '?'),
            status: formatStatus(media.status, media.endDate),
            aired: formatAiredRange(media.startDate, media.endDate),
            studio: Array.isArray(media.studios) ? media.studios.map(s => s.name || s).join(', ') : '',
            genres: Array.isArray(media.genres) ? media.genres.map(g => g.name || g).filter(Boolean) : [],
            quality: 'HD',
            rating: media.score ? `${Number(media.score).toFixed(1)} / 10` : '',
            lastEpisode,
            related
        };
    } catch (error) {
        console.error(`Error fetching details for ${slug}:`, error);
        return null;
    }
}

/**
 * Obtiene la lista completa de episodios de un anime
 */
export async function getAnimeEpisodes(animeId, slug, lastEpisode = 0) {
    try {
        const { media } = await resolveMediaBySlug(slug);
        const episodesRaw = Array.isArray(media?.episodes) ? media.episodes : [];

        if (episodesRaw.length > 0) {
            return episodesRaw
                .map(ep => ({
                    number: ep.number,
                    title: ep.title || `Episodio ${ep.number}`,
                    image: getThumbnailUrl(ep.id, media?.id),
                    slug: `${slug}/${ep.number}`
                }))
                .sort((a, b) => Number(a.number) - Number(b.number));
        }

        // Respaldo por si el anime no tiene arreglo explícito de episodios pero sí contador
        if (lastEpisode > 0) {
            const fallbackCover = media?.id ? getBackdropUrl(media.id) : '';
            const episodes = [];
            for (let i = 1; i <= lastEpisode; i++) {
                episodes.push({
                    number: i,
                    title: `Episodio ${i}`,
                    image: fallbackCover,
                    slug: `${slug}/${i}`
                });
            }
            return episodes;
        }

        return [];
    } catch (error) {
        console.error(`Error fetching episodes for ${slug}:`, error);
        return [];
    }
}

/**
 * Obtiene los servidores de video (iframes) de un episodio específico
 */
export async function getEpisodeServers(slug, episodeNumber) {
    try {
        const { resolvedSlug } = await resolveMediaBySlug(slug);
        const epNum = episodeNumber === 'pelicula' ? 1 : episodeNumber;

        let epData = await fetchAv1Data(`/media/${resolvedSlug}/${epNum}/__data.json`);
        if (!epData && String(epNum) !== '1') {
            // Por si es una película u OVA con episodio único
            epData = await fetchAv1Data(`/media/${resolvedSlug}/1/__data.json`);
        }

        const embeds = epData?.embeds || {};
        const subList = Array.isArray(embeds.SUB) ? embeds.SUB : [];
        const dubList = Array.isArray(embeds.DUB) ? embeds.DUB : [];

        const servers = [];

        for (const item of subList) {
            if (item && item.url) {
                servers.push({
                    name: item.server || `Servidor ${servers.length + 1}`,
                    url: item.url
                });
            }
        }

        for (const item of dubList) {
            if (item && item.url) {
                servers.push({
                    name: `${item.server || 'Servidor'} (Latino)`,
                    url: item.url
                });
            }
        }

        return servers;
    } catch (error) {
        console.error(`Error fetching episode servers for ${slug} ep ${episodeNumber}:`, error);
        return [];
    }
}

/**
 * Busca animes por término de búsqueda con soporte de paginación
 */
export async function searchAnime(query, page = 1) {
    try {
        const cleanQuery = String(query || '').trim();
        if (!cleanQuery) {
            return { results: [], hasNextPage: false };
        }

        const params = new URLSearchParams();
        params.set('search', cleanQuery);
        if (page > 1) params.set('page', String(page));

        const payload = await fetchAv1Data(`/catalogo/__data.json?${params.toString()}`);
        const rawResults = payload?.results || [];
        const pagination = payload?.pagination;

        const results = rawResults.map(mapMediaCard).filter(Boolean);
        const hasNextPage = pagination
            ? pagination.currentPage < pagination.totalPages
            : results.length >= 20;

        return { results, hasNextPage };
    } catch (error) {
        console.error(`Error searching for ${query}:`, error);
        return { results: [], hasNextPage: false };
    }
}

// Mapeos de filtros de Catalog.jsx hacia los parámetros soportados por AnimeAV1
const GENRE_FILTER_MAP = {
    'colegial': 'escolares',
    'sci-fi': 'ciencia-ficcion'
};

const TYPE_FILTER_MAP = {
    'animes': 'tv-anime',
    'peliculas': 'pelicula',
    'ovas': 'ova',
    'onas': 'ona',
    'especiales': 'especial'
};

const STATUS_FILTER_MAP = {
    'emision': 'emision',
    'finalizados': 'finalizado',
    'proximamente': 'proximamente'
};

const SORT_FILTER_MAP = {
    'latest': 'default',
    'popular': 'popular',
    'rating': 'score',
    'title': 'title'
};

/**
 * Obtiene el catálogo completo aplicando filtros combinados (género, tipo, estado, año, letra, orden)
 */
export async function getFilteredCatalog(filters = {}, page = 1) {
    try {
        const params = new URLSearchParams();

        if (filters.genre) {
            params.append('genre', GENRE_FILTER_MAP[filters.genre] || filters.genre);
        }
        if (filters.type) {
            params.set('category', TYPE_FILTER_MAP[filters.type] || filters.type);
        }
        if (filters.status) {
            params.set('status', STATUS_FILTER_MAP[filters.status] || filters.status);
        }
        if (filters.year) {
            params.set('minYear', String(filters.year));
            params.set('maxYear', String(filters.year));
        }
        if (filters.letter) {
            params.set('letter', String(filters.letter).toUpperCase());
        }
        if (filters.sort) {
            params.set('order', SORT_FILTER_MAP[filters.sort] || 'default');
        }
        if (page > 1) {
            params.set('page', String(page));
        }

        const queryString = params.toString();
        const url = `/catalogo/__data.json${queryString ? `?${queryString}` : ''}`;

        const payload = await fetchAv1Data(url);
        const rawResults = payload?.results || [];
        const pagination = payload?.pagination;

        const results = rawResults.map(mapMediaCard).filter(Boolean);
        const hasNextPage = pagination
            ? pagination.currentPage < pagination.totalPages
            : results.length >= 20;

        return { results, hasNextPage };
    } catch (error) {
        console.error('Error fetching filtered catalog:', error);
        return { results: [], hasNextPage: false };
    }
}

/**
 * Obtiene un anime aleatorio del catálogo para la ruleta
 */
export async function getRandomAnime() {
    try {
        const randomPage = Math.floor(Math.random() * 25) + 1;
        const payload = await fetchAv1Data(`/catalogo/__data.json?order=popular&page=${randomPage}`);
        const results = payload?.results || [];
        if (results.length > 0) {
            const randomItem = results[Math.floor(Math.random() * results.length)];
            if (randomItem?.slug) return randomItem.slug;
        }
        // Fallback a la primera página
        const firstPage = await fetchAv1Data('/catalogo/__data.json?order=popular&page=1');
        const fallbackList = firstPage?.results || [];
        if (fallbackList.length > 0) {
            return fallbackList[Math.floor(Math.random() * fallbackList.length)].slug;
        }
        return null;
    } catch (error) {
        console.error('Error fetching random anime:', error);
        return null;
    }
}
