import { load } from 'cheerio';

// Servicio de API para AnimeVerso
// Arquitectura HÍBRIDA: Intenta primero con JkAnime; si JkAnime falla (403 Cloudflare, límite de créditos o error de red),
// pasa automáticamente e invisiblemente a AnimeAV1 sin romper la interfaz de ningún componente.

const JKANIME_BASE_URL = '/api-jkanime';
const AV1_BASE_URL = '/api-av1';
const AV1_CDN_URL = 'https://cdn.animeav1.com';

// Caché en memoria para optimizar respuestas y evitar peticiones redundantes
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

/* ==========================================================================
   UTILIDADES PARA ANIMEAV1 (SvelteKit Devalue JSON Decoder & Fallback CORS)
   ========================================================================== */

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

function extractSveltePayload(json) {
  if (!json || !Array.isArray(json.nodes)) return null;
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

async function fetchAv1Data(pathWithQuery) {
  const cleanPath = pathWithQuery.startsWith('/') ? pathWithQuery : `/${pathWithQuery}`;
  const cached = getCached(cleanPath);
  if (cached) return cached;

  // Intento 1: Proxy directo en Netlify / Vite / Vercel
  try {
    const res = await fetch(`${AV1_BASE_URL}${cleanPath}`, {
      headers: { 'Accept': 'application/json' }
    });
    if (res.ok) {
      const contentType = res.headers.get('content-type') || '';
      if (contentType.includes('application/json')) {
        const json = await res.json();
        const payload = extractSveltePayload(json);
        if (payload) {
          setCached(cleanPath, payload);
          return payload;
        }
      } else {
        const text = await res.text();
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
    // Falla de proxy local o relative URL en Node/Edge
  }

  // Intento 2: Fallback lector CORS de respaldo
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
    console.warn(`[API] Falló acceso alternativo a ${cleanPath}:`, err.message);
  }

  return null;
}

// Portadas oficiales del CDN de AnimeAV1 (garantizan HTTP 200 OK sin bloqueos de hotlink)
const getAv1Cover = (id) => id ? `${AV1_CDN_URL}/covers/${id}.jpg` : '';

function formatCategory(catName) {
  if (!catName) return 'Serie';
  if (catName.toLowerCase().includes('tv')) return 'Serie';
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

async function resolveAv1MediaBySlug(slug) {
  const targetSlug = slugAliasCache.get(slug) || slug;
  let data = await fetchAv1Data(`/media/${targetSlug}/__data.json`);
  if (data && data.media) {
    return { media: data.media, resolvedSlug: data.media.slug || targetSlug };
  }

  const query = slug.replace(/-/g, ' ').trim();
  if (query) {
    const searchData = await fetchAv1Data(`/catalogo/__data.json?search=${encodeURIComponent(query)}`);
    const results = searchData?.results || [];
    if (results.length > 0 && results[0]?.slug) {
      slugAliasCache.set(slug, results[0].slug);
      data = await fetchAv1Data(`/media/${results[0].slug}/__data.json`);
      if (data && data.media) {
        return { media: data.media, resolvedSlug: results[0].slug };
      }
    }
  }

  return { media: null, resolvedSlug: slug };
}

/* ==========================================================================
   1. GET HOME DATA (Hero Slider, Recién Actualizados, Más Populares)
   ========================================================================== */
export async function getHomeData() {
  // --- Intento 1: JkAnime ---
  try {
    const res = await fetch(`${JKANIME_BASE_URL}/`);
    if (!res.ok) throw new Error(`JkAnime Home HTTP ${res.status}`);
    const html = await res.text();
    if (html.includes('exhausted the API Credits') || html.includes('Attention Required! | Cloudflare')) {
      throw new Error('JkAnime proxy blocked / credits exhausted');
    }

    const $ = load(html);
    const heroSlides = [];
    $(".hero__items").each((i, el) => {
      const title = $(el).find("h2").text().trim();
      if (title && !heroSlides.some(x => x.title === title)) {
        const dataBg = $(el).attr('data-setbg') || '';
        const bgStyle = $(el).attr('style') || '';
        const bgUrl = dataBg || bgStyle.match(/url\((['"]?)(.*?)\1\)/)?.[2] || '';
        const synopsis = $(el).find("p").text().trim();
        const type = $(el).find(".ainfo span").eq(0).text().trim() || 'Serie';
        const status = $(el).find(".ainfo span").eq(1).text().trim() || 'En emision';
        const link = $(el).find("a").first().attr('href') || '';
        const parts = link.split('/').filter(Boolean);
        let slug = '';
        if (parts.length > 0) {
          slug = parts[parts.length - 2] === 'jkanime.net' ? parts[parts.length - 1] : parts[parts.length - 2];
        }
        heroSlides.push({ title, image: bgUrl, synopsis, type, status, slug });
      }
    });

    const recentEpisodes = [];
    $("#animes .card").each((i, el) => {
      const $el = $(el);
      const link = $el.find('a').first().attr('href') || '';
      const title = $el.find('.card-title').text().trim();
      const img = $el.find('.card-img-top').attr('src') || '';
      const animepic = $el.find('.card-img-top').attr('data-animepic') || '';
      const epBadge = $el.find('.badge-primary').text().trim();
      const timeBadge = $el.find('.badge-secondary').text().trim();
      const epMatch = epBadge.match(/\d+/);
      const episodeNumber = epMatch ? parseInt(epMatch[0], 10) : 1;
      const parts = link.split('/').filter(Boolean);
      const slug = parts[parts.length - 2] || '';

      if (title && slug) {
        recentEpisodes.push({
          title,
          slug,
          episodeNumber,
          image: img,
          coverImage: animepic || img,
          time: timeBadge,
          link
        });
      }
    });

    const popularAnimes = [];
    $(".toplist").each((i, el) => {
      const $el = $(el);
      const link = $el.find('a').first().attr('href') || '';
      const title = $el.find('.card-title').text().trim();
      const img = $el.find('.card-img-top').attr('src') || '';
      const likes = $el.find('.card-badge').text().trim();
      const rank = $el.find('.ranking span').text().trim();
      const synopsis = $el.find('.card-synopsis').text().trim();
      const parts = link.split('/').filter(Boolean);
      const slug = parts[parts.length - 1] || '';

      if (title && slug) {
        popularAnimes.push({
          title,
          slug,
          image: img,
          likes: likes.replace(/\D/g, ''),
          rank: rank.replace('#', ''),
          synopsis
        });
      }
    });

    if (recentEpisodes.length > 0) {
      return {
        hero: heroSlides,
        recentEpisodes: recentEpisodes.slice(0, 16),
        popular: popularAnimes.slice(0, 10)
      };
    }
  } catch (err) {
    console.warn('[API] JkAnime falló en Home, activando respaldo AnimeAV1:', err.message);
  }

  // --- Intento 2: Respaldo AnimeAV1 ---
  try {
    const [homePayload, popularPayload] = await Promise.all([
      fetchAv1Data('/__data.json'),
      fetchAv1Data('/catalogo/__data.json?order=popular')
    ]);

    const featuredRaw = homePayload?.featured || [];
    const popularRaw = popularPayload?.results || [];

    // 1. Hero Slides
    const heroSlides = [];
    for (const item of [...featuredRaw, ...popularRaw]) {
      if (heroSlides.length >= 8) break;
      if (item && item.slug && !heroSlides.some(x => x.slug === item.slug)) {
        const cover = getAv1Cover(item.id);
        heroSlides.push({
          title: item.title || 'Anime',
          image: cover,
          bannerImage: cover,
          poster: cover,
          synopsis: item.synopsis || 'Explora esta serie en alta definición.',
          type: formatCategory(item.category?.name),
          status: 'En emision',
          slug: item.slug
        });
      }
    }

    // 2. Recién Actualizados (Episodios)
    const latestEpisodesRaw = homePayload?.latestEpisodes || [];
    const recentEpisodes = latestEpisodesRaw.map(ep => {
      const media = ep.media || {};
      if (!media.slug) return null;
      const cover = getAv1Cover(media.id);
      return {
        title: media.title || 'Anime',
        slug: media.slug,
        episodeNumber: ep.number ?? 1,
        image: cover,
        coverImage: cover,
        time: 'Nuevo',
        link: `${media.slug}/${ep.number ?? 1}`
      };
    }).filter(Boolean);

    // 3. Más Populares
    const popular = popularRaw.slice(0, 10).map((item, idx) => ({
      title: item.title,
      slug: item.slug,
      image: getAv1Cover(item.id),
      likes: '',
      rank: String(idx + 1),
      synopsis: item.synopsis || ''
    }));

    return {
      hero: heroSlides,
      recentEpisodes: recentEpisodes.slice(0, 16),
      popular
    };
  } catch (fallbackErr) {
    console.error('Error total en getHomeData:', fallbackErr);
    return { hero: [], recentEpisodes: [], popular: [] };
  }
}

/* ==========================================================================
   2. GET ANIME DETAILS (Ficha Técnica, Portadas, Relacionados, Episodios)
   ========================================================================== */
export async function getAnimeDetails(slug) {
  // --- Intento 1: JkAnime ---
  try {
    const res = await fetch(`${JKANIME_BASE_URL}/${slug}/`);
    if (!res.ok) throw new Error(`JkAnime Details HTTP ${res.status}`);
    const html = await res.text();
    if (html.includes('exhausted the API Credits') || html.includes('Attention Required! | Cloudflare')) {
      throw new Error('JkAnime proxy blocked / credits exhausted');
    }

    const $ = load(html);
    const title = $(".anime__details__text h3").text().trim() || $("title").text().split('-')[0].trim();
    if (title) {
      let type = 'Serie';
      let genres = [];
      let studios = [];
      let status = 'En emision';
      let season = '';
      let episodesCount = 0;

      $("ul li").each((_, el) => {
        const text = $(el).text().trim();
        if (text.startsWith("Tipo:")) {
          type = text.replace("Tipo:", "").trim();
        } else if (text.startsWith("Generos:")) {
          $(el).find("a").each((_, a) => genres.push($(a).text().trim()));
        } else if (text.startsWith("Studios:")) {
          $(el).find("a").each((_, a) => studios.push($(a).text().trim()));
        } else if (text.startsWith("Estado:")) {
          status = text.replace("Estado:", "").trim();
        } else if (text.startsWith("Temporada:")) {
          season = text.replace("Temporada:", "").trim();
        } else if (text.startsWith("Episodios:")) {
          const num = text.match(/\d+/);
          if (num) episodesCount = parseInt(num[0], 10);
        }
      });

      const coverImage = $(".anime_pic img").attr("src") || $(".anime__details__pic").attr("data-setbg") || $(".anime__details__pic img").attr("src") || '';
      const bannerImage = coverImage;
      const synopsis = $(".scroll p, .anime__details__text p").first().text().trim() || $(".scroll").text().trim();
      const altTitle = $(".anime__details__title span").text().trim() || title;
      const animeId = $("#guardar-anime").attr("data-anime") || '';

      let csrfToken = $('meta[name="csrf-token"]').attr('content') || '';
      if (!csrfToken) {
        $("script").each((_, el) => {
          const content = $(el).text();
          const match = content.match(/var\s+token\s*=\s*['"]([^'"]+)['"]/);
          if (match) csrfToken = match[1];
        });
      }

      const uepHref = $("#uep").attr("href") || "";
      const uepText = $("#uep").text().trim();
      const uepMatch = uepHref.match(/\/(\d+)\/?$/) || uepText.match(/(\d+)/);
      const latestFromUep = uepMatch ? parseInt(uepMatch[1], 10) : 0;

      let maxFromLinks = 0;
      $(`a[href*="/${slug}/"]`).each((_, a) => {
        const href = $(a).attr('href') || '';
        const m = href.match(new RegExp(`/${slug}/(\\d+)/?$`));
        if (m) {
          const num = parseInt(m[1], 10);
          if (num > maxFromLinks) maxFromLinks = num;
        }
      });

      const isMovie = type.toLowerCase().includes('pelicula') || type.toLowerCase().includes('movie');
      const isAiring = status.toLowerCase().includes('emision') || status.toLowerCase().includes('ongoing');

      let totalEpisodes = 0;
      if (isMovie) {
        totalEpisodes = 1;
      } else if (isAiring) {
        totalEpisodes = latestFromUep > 0 ? latestFromUep : (maxFromLinks > 0 ? maxFromLinks : episodesCount);
      } else {
        totalEpisodes = Math.max(episodesCount, latestFromUep, maxFromLinks);
      }

      if (!isMovie && totalEpisodes <= 0) totalEpisodes = 1;

      const related = [];
      $(".ancrel, .relaciones ul li").each((_, el) => {
        const $el = $(el);
        const link = $el.find("a").attr("href") || '';
        const text = $el.text().trim();
        const parts = link.split("/").filter(Boolean);
        const rSlug = parts.pop() || '';
        if (rSlug && rSlug !== slug) {
          related.push({
            title: $el.find("a").text().trim(),
            relationship: text.replace($el.find("a").text(), '').replace(/:/g, '').trim(),
            slug: rSlug
          });
        }
      });

      return {
        title,
        altTitle,
        slug,
        coverImage,
        bannerImage,
        image: coverImage,
        banner: bannerImage,
        synopsis,
        type,
        genres: [...new Set(genres)],
        studios: [...new Set(studios)],
        status,
        season,
        episodesCount: totalEpisodes,
        totalEpisodes,
        latestEpisode: latestFromUep || totalEpisodes,
        animeId,
        csrfToken,
        related
      };
    }
  } catch (err) {
    console.warn(`[API] JkAnime falló en detalles de "${slug}", usando AnimeAV1:`, err.message);
  }

  // --- Intento 2: Respaldo AnimeAV1 ---
  try {
    const { media } = await resolveAv1MediaBySlug(slug);
    if (!media) throw new Error(`Anime no encontrado en AV1: ${slug}`);

    const altTitles = [];
    if (media.aka && typeof media.aka === 'object') {
      for (const val of Object.values(media.aka)) {
        if (typeof val === 'string' && val.trim()) altTitles.push(val.trim());
        else if (Array.isArray(val)) altTitles.push(...val.filter(Boolean));
      }
    }

    const cover = getAv1Cover(media.id);
    const episodesList = Array.isArray(media.episodes) ? media.episodes : [];
    const maxEpFromList = episodesList.reduce((max, ep) => {
      const num = Number(ep.number);
      return !isNaN(num) && num > max ? num : max;
    }, 0);

    const totalEpisodes = maxEpFromList || Number(media.episodesCount) || 1;

    const related = (Array.isArray(media.relations) ? media.relations : [])
      .filter(rel => rel?.destination?.slug)
      .map(rel => ({
        title: rel.destination.title || rel.destination.slug,
        relationship: formatRelationType(rel.type),
        slug: rel.destination.slug
      }));

    return {
      title: media.title || 'Sin título',
      altTitle: altTitles[0] || media.title || '',
      slug: media.slug || slug,
      coverImage: cover,
      bannerImage: cover,
      image: cover,
      banner: cover,
      synopsis: media.synopsis || 'Sin descripción disponible para este anime.',
      type: formatCategory(media.category?.name),
      genres: Array.isArray(media.genres) ? media.genres.map(g => g.name || g).filter(Boolean) : [],
      studios: Array.isArray(media.studios) ? media.studios.map(s => s.name || s).filter(Boolean) : [],
      status: formatStatus(media.status, media.endDate),
      season: media.startDate ? String(media.startDate).slice(0, 4) : '',
      episodesCount: totalEpisodes,
      totalEpisodes,
      latestEpisode: totalEpisodes,
      animeId: String(media.id),
      csrfToken: '',
      related
    };
  } catch (fallbackErr) {
    console.error(`Error total en getAnimeDetails (${slug}):`, fallbackErr);
    return null;
  }
}

/* ==========================================================================
   3. GET ANIME EPISODES (Generación o Lista Paginada)
   ========================================================================== */
export async function getAnimeEpisodes(animeOrId, page = 1, options = {}) {
  let total = 0;
  let itemsPerPage = 16;
  let isMovie = false;

  if (typeof animeOrId === 'object' && animeOrId !== null) {
    total = animeOrId.totalEpisodes || animeOrId.episodesCount || 0;
    isMovie = animeOrId.type?.toLowerCase().includes('pelicula') || 
              animeOrId.type?.toLowerCase().includes('película') || 
              animeOrId.type?.toLowerCase().includes('movie');
    if (typeof options === 'number') itemsPerPage = options;
    else if (options?.itemsPerPage) itemsPerPage = options.itemsPerPage;
  } else if (typeof animeOrId === 'number') {
    total = animeOrId;
    if (typeof options === 'number') itemsPerPage = options;
    else if (options?.itemsPerPage) itemsPerPage = options.itemsPerPage;
  } else if (typeof options === 'number') {
    total = options;
  } else if (typeof options === 'object' && options !== null) {
    if (options.total) total = options.total;
    if (options.itemsPerPage) itemsPerPage = options.itemsPerPage;
  }

  if (isMovie) {
    return {
      total: 1,
      current_page: 1,
      last_page: 1,
      data: [{ number: 'pelicula', title: 'Película' }]
    };
  }

  if (total > 0) {
    const start = (page - 1) * itemsPerPage + 1;
    const end = Math.min(page * itemsPerPage, total);
    const data = [];

    for (let num = start; num <= end; num++) {
      data.push({
        number: num,
        title: `Capítulo ${num}`
      });
    }

    return {
      total,
      current_page: page,
      last_page: Math.ceil(total / itemsPerPage),
      data
    };
  }

  return {
    total: 0,
    current_page: page,
    last_page: 1,
    data: []
  };
}

/* ==========================================================================
   4. GET EPISODE SERVERS (Reproductores de Streaming)
   ========================================================================== */
export async function getEpisodeServers(slug, episodeNumber) {
  // --- Intento 1: JkAnime ---
  try {
    let res = await fetch(`${JKANIME_BASE_URL}/${slug}/${episodeNumber}/`);
    if (!res.ok && episodeNumber === 'pelicula') {
      const fallbackRes = await fetch(`${JKANIME_BASE_URL}/${slug}/1/`);
      if (fallbackRes.ok) res = fallbackRes;
    } else if (!res.ok && String(episodeNumber) === '1') {
      const fallbackRes = await fetch(`${JKANIME_BASE_URL}/${slug}/pelicula/`);
      if (fallbackRes.ok) res = fallbackRes;
    }

    if (res.ok) {
      const html = await res.text();
      if (!html.includes('exhausted the API Credits') && !html.includes('Attention Required! | Cloudflare')) {
        const $ = load(html);
        let standardServers = [];
        const match = html.match(/var\s+servers\s*=\s*(\[.*?\]);/s);
        if (match) {
          try {
            standardServers = JSON.parse(match[1]);
          } catch (e) {}
        }

        const customServers = [];
        $('.servers, .bg-servers a').each((_, el) => {
          const $el = $(el);
          const id = $el.attr('data-id') || '';
          const name = $el.text().trim();
          if (id && name) customServers.push({ id, name });
        });

        const videoMap = {};
        $('script').each((_, el) => {
          const text = $(el).text();
          if (text.includes('var video =') || text.includes('video[')) {
            const lines = text.split('\n');
            lines.forEach(line => {
              if (line.includes('video[') && line.includes('src=')) {
                const idxMatch = line.match(/video\[(\d+)\]/);
                const srcMatch = line.match(/src=["'](.*?)["']/);
                if (idxMatch && srcMatch) {
                  videoMap[idxMatch[1]] = srcMatch[1];
                }
              }
            });
          }
        });

        const EXCLUDED = ['mediafire', 'zippyshare', 'sendspace', 'rapidgator', 'turbobit', '1fichier', 'uptobox', 'download'];
        const resolvedCustom = customServers
          .map(s => {
            let iframeUrl = videoMap[s.id] || '';
            if (iframeUrl && iframeUrl.startsWith('/')) iframeUrl = 'https://jkanime.net' + iframeUrl;
            return { name: s.name, url: iframeUrl };
          })
          .filter(s => s.url && s.url.startsWith('http'));

        const resolvedStandard = standardServers
          .map(s => {
            let decodedUrl = '';
            try {
              if (s.remote) decodedUrl = atob(s.remote.replace(/\s/g, '')).trim();
            } catch (e) {}
            return { name: s.server || 'Server', url: decodedUrl || s.remote };
          })
          .filter(s => s.url && s.url.startsWith('http') && !EXCLUDED.some(ex => s.name.toLowerCase().includes(ex) || s.url.toLowerCase().includes(ex)));

        const allServers = [...resolvedCustom, ...resolvedStandard];
        const uniqueServers = [];
        allServers.forEach(s => {
          if (!uniqueServers.some(x => x.name.toLowerCase() === s.name.toLowerCase() || x.url === s.url)) {
            uniqueServers.push(s);
          }
        });

        if (uniqueServers.length > 0) return uniqueServers;
      }
    }
  } catch (err) {
    console.warn(`[API] JkAnime falló en servidores ${slug}/${episodeNumber}, usando AnimeAV1:`, err.message);
  }

  // --- Intento 2: Respaldo AnimeAV1 ---
  try {
    const { resolvedSlug } = await resolveAv1MediaBySlug(slug);
    const epNum = episodeNumber === 'pelicula' ? 1 : episodeNumber;

    let epData = await fetchAv1Data(`/media/${resolvedSlug}/${epNum}/__data.json`);
    if (!epData && String(epNum) !== '1') {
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
  } catch (fallbackErr) {
    console.error(`Error total en getEpisodeServers (${slug} ep ${episodeNumber}):`, fallbackErr);
    return [];
  }
}

/* ==========================================================================
   5. SEARCH ANIME (Buscador con Autocomplete y Catálogo)
   ========================================================================== */
export async function searchAnime(query, page = 1) {
  if (!query || !query.trim()) return { animes: [], results: [], hasNextPage: false };

  // --- Intento 1: JkAnime ---
  try {
    const res = await fetch(`${JKANIME_BASE_URL}/buscar/${encodeURIComponent(query.trim())}`);
    if (!res.ok) throw new Error(`JkAnime Search HTTP ${res.status}`);
    const html = await res.text();
    if (html.includes('exhausted the API Credits') || html.includes('Attention Required! | Cloudflare')) {
      throw new Error('JkAnime proxy blocked / credits exhausted');
    }

    const $ = load(html);
    const animes = [];
    $(".anime__item").each((i, el) => {
      const $el = $(el);
      const link = $el.find('a').first().attr('href') || $el.closest('a').attr('href') || '';
      const title = $el.find('.anime__item__text h5 a').text().trim() || $el.next('.anime__item__text').find('h5 a').text().trim();
      const dataBg = $el.find('.anime__item__pic').attr('data-setbg') || $el.attr('data-setbg') || '';
      const bgStyle = $el.find('.anime__item__pic').attr('style') || $el.attr('style') || '';
      const img = dataBg || bgStyle.match(/url\((['"]?)(.*?)\1\)/)?.[2] || '';

      const textContainer = $el.find('.anime__item__text').length > 0
        ? $el.find('.anime__item__text')
        : ($el.next('.anime__item__text').length > 0 ? $el.next('.anime__item__text') : $el.parent().find('.anime__item__text'));
      const status = textContainer.find('ul li').first().text().trim() || 'En emision';
      const type = textContainer.find('ul li.anime').text().trim() || 'Serie';
      const parts = link.split('/').filter(Boolean);
      const slug = parts.pop() || '';

      if (title && slug) {
        animes.push({ title, slug, image: img, type, status });
      }
    });

    if (animes.length > 0) {
      return { animes, results: animes, hasNextPage: false };
    }
  } catch (err) {
    console.warn(`[API] JkAnime falló en búsqueda "${query}", usando AnimeAV1:`, err.message);
  }

  // --- Intento 2: Respaldo AnimeAV1 ---
  try {
    const params = new URLSearchParams();
    params.set('search', query.trim());
    if (page > 1) params.set('page', String(page));

    const payload = await fetchAv1Data(`/catalogo/__data.json?${params.toString()}`);
    const rawResults = payload?.results || [];
    const pagination = payload?.pagination;

    const animes = rawResults.map(item => ({
      title: item.title,
      slug: item.slug,
      image: getAv1Cover(item.id),
      type: formatCategory(item.category?.name),
      status: formatStatus(item.status, item.endDate),
      synopsis: item.synopsis || ''
    }));

    const hasNextPage = pagination ? pagination.currentPage < pagination.totalPages : animes.length >= 20;

    return { animes, results: animes, hasNextPage };
  } catch (fallbackErr) {
    console.error('Error total en searchAnime:', fallbackErr);
    return { animes: [], results: [], hasNextPage: false };
  }
}

/* ==========================================================================
   6. GET FILTERED CATALOG (Filtros de Catálogo y Secciones de Home)
   ========================================================================== */
export async function getFilteredCatalog(filters = {}, page = 1) {
  // --- Intento 1: JkAnime ---
  try {
    const query = new URLSearchParams();
    if (filters.genero) query.append('genero', filters.genero);
    if (filters.estado) query.append('estado', filters.estado);
    if (filters.tipo) query.append('tipo', filters.tipo);
    if (filters.fecha) query.append('fecha', filters.fecha);
    if (filters.temporada) query.append('temporada', filters.temporada);
    if (filters.orden) query.append('orden', filters.orden);
    if (filters.filtro) query.append('filtro', filters.filtro);
    query.append('p', page);

    const res = await fetch(`${JKANIME_BASE_URL}/directorio?${query.toString()}`);
    if (!res.ok) throw new Error(`JkAnime Directorio HTTP ${res.status}`);
    const html = await res.text();
    if (html.includes('exhausted the API Credits') || html.includes('Attention Required! | Cloudflare')) {
      throw new Error('JkAnime proxy blocked / credits exhausted');
    }

    let catalogData = { current_page: page, last_page: 1, data: [], total: 0 };
    const match = html.match(/var animes = (\{.*?\});/s);
    if (match) {
      try {
        catalogData = JSON.parse(match[1]);
      } catch (e) {}
    }

    const formattedData = (catalogData.data || []).map(item => ({
      title: item.title,
      slug: item.slug,
      image: item.image,
      type: item.tipo || item.type || 'Serie',
      status: item.estado || item.status || 'En emision',
      synopsis: item.synopsis || ''
    }));

    if (formattedData.length > 0) {
      return {
        current_page: catalogData.current_page || page,
        last_page: catalogData.last_page || 1,
        total: catalogData.total || formattedData.length,
        data: formattedData
      };
    }
  } catch (err) {
    // Silencioso para no saturar consola cuando ScraperAPI está agotado
  }

  // --- Intento 2: Respaldo AnimeAV1 ---
  try {
    const params = new URLSearchParams();

    // Mapeo de estado
    if (filters.estado === 'emision') {
      params.set('status', 'emision');
      params.set('order', 'popular');
    } else if (filters.estado === 'estrenos') {
      params.set('status', 'proximamente');
    } else if (filters.estado === 'finalizados') {
      params.set('status', 'finalizado');
      params.set('order', 'score');
    }

    // Mapeo de género
    const GENRE_MAP = { 'colegial': 'escolares', 'sci-fi': 'ciencia-ficcion' };
    if (filters.genero) {
      params.set('genre', GENRE_MAP[filters.genero] || filters.genero);
    }

    // Mapeo de tipo
    const TYPE_MAP = {
      'animes': 'tv-anime',
      'peliculas': 'pelicula',
      'ovas': 'ova',
      'onas': 'ona',
      'especiales': 'especial'
    };
    if (filters.tipo) {
      params.set('category', TYPE_MAP[filters.tipo] || filters.tipo);
    }

    // Mapeo de orden / filtro
    if (filters.filtro === 'popularidad') {
      params.set('order', 'popular');
    } else if (filters.filtro === 'nombre') {
      params.set('order', 'title');
    }

    // Mapeo de año o temporada
    if (filters.fecha) {
      params.set('minYear', String(filters.fecha));
      params.set('maxYear', String(filters.fecha));
    } else if (filters.temporada) {
      params.set('minYear', '2026');
      if (!params.has('order')) params.set('order', 'popular');
    }

    if (page > 1) {
      params.set('page', String(page));
    }

    const queryString = params.toString();
    const url = `/catalogo/__data.json${queryString ? `?${queryString}` : ''}`;
    const payload = await fetchAv1Data(url);

    const rawResults = payload?.results || [];
    const pagination = payload?.pagination;

    const formattedData = rawResults.map(item => ({
      title: item.title,
      slug: item.slug,
      image: getAv1Cover(item.id),
      type: formatCategory(item.category?.name),
      status: formatStatus(item.status, item.endDate),
      synopsis: item.synopsis || ''
    }));

    return {
      current_page: pagination?.currentPage || page,
      last_page: pagination?.totalPages || 1,
      total: pagination?.totalRecords || formattedData.length,
      data: formattedData
    };
  } catch (fallbackErr) {
    console.error('Error total en getFilteredCatalog:', fallbackErr);
    return { current_page: 1, last_page: 1, total: 0, data: [] };
  }
}

/* ==========================================================================
   7. GET RANDOM ANIME (Ruleta Aleatoria de Anime)
   ========================================================================== */
export async function getRandomAnime() {
  // --- Intento 1: JkAnime ---
  try {
    const randomPage = Math.floor(Math.random() * 40) + 1;
    const res = await fetch(`${JKANIME_BASE_URL}/directorio?p=${randomPage}`);
    if (res.ok) {
      const html = await res.text();
      if (!html.includes('exhausted the API Credits') && !html.includes('Attention Required! | Cloudflare')) {
        let items = [];
        const match = html.match(/var animes = (\{.*?\});/s);
        if (match) {
          try {
            const parsed = JSON.parse(match[1]);
            items = parsed.data || [];
          } catch (e) {}
        }
        if (items.length > 0) {
          const randomItem = items[Math.floor(Math.random() * items.length)];
          const details = await getAnimeDetails(randomItem.slug);
          if (details) return details;
        }
      }
    }
  } catch (err) {
    console.warn('[API] JkAnime falló en anime aleatorio, usando AnimeAV1:', err.message);
  }

  // --- Intento 2: Respaldo AnimeAV1 ---
  try {
    const randomPage = Math.floor(Math.random() * 20) + 1;
    const payload = await fetchAv1Data(`/catalogo/__data.json?order=popular&page=${randomPage}`);
    const results = payload?.results || [];
    if (results.length > 0) {
      const randomItem = results[Math.floor(Math.random() * results.length)];
      if (randomItem?.slug) {
        const details = await getAnimeDetails(randomItem.slug);
        if (details) return details;
      }
    }
    // Fallback con primera página
    const firstPage = await fetchAv1Data('/catalogo/__data.json?order=popular&page=1');
    const fallbackResults = firstPage?.results || [];
    if (fallbackResults.length > 0) {
      const randomItem = fallbackResults[Math.floor(Math.random() * fallbackResults.length)];
      return await getAnimeDetails(randomItem.slug);
    }
  } catch (fallbackErr) {
    console.error('Error total en getRandomAnime:', fallbackErr);
  }

  throw new Error('No se pudo obtener un anime aleatorio en este momento.');
}

export async function getSchedule() {
  return [];
}
