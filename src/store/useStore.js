import { create } from 'zustand';
import { saveUserData, getUserData, subscribeToUserData } from '../services/firebase';

const loadLocalState = (key, defaultValue) => {
  try {
    const saved = localStorage.getItem(`animeverso_${key}`);
    if (saved === null || saved === undefined || saved === 'null' || saved === 'undefined') {
      return defaultValue;
    }
    const parsed = JSON.parse(saved);
    if (Array.isArray(defaultValue) && !Array.isArray(parsed)) {
      return defaultValue;
    }
    return parsed !== null && parsed !== undefined ? parsed : defaultValue;
  } catch (e) {
    console.error(`Error loading localStorage key: ${key}`, e);
    return defaultValue;
  }
};

const saveLocalState = (key, value) => {
  try {
    localStorage.setItem(`animeverso_${key}`, JSON.stringify(value));
  } catch (e) {
    console.error(`Error saving localStorage key: ${key}`, e);
  }
};

const sanitizeRemoteImage = (image, slug) => {
  const raw = typeof image === 'string' ? image.trim() : '';
  if (!raw || raw.startsWith('file://') || raw.startsWith('content://') || raw.startsWith('/data/')) {
    return slug ? `https://cdn.jkdesa.com/assets/images/animes/image/${slug}.jpg` : '';
  }
  return raw;
};

const inferModuleId = (item) => {
  const img = typeof item?.image === 'string' ? item.image.toLowerCase() : '';
  if (img.includes('animeav1.com')) return 'animeav1';
  if (img.includes('mundodonghua.com')) return 'mundodonghua';
  return item?.moduleId || 'jkanime';
};

const normalizeFavorite = (item) => {
  if (!item || !item.slug || !item.title) return null;
  const parsedUpdated = Number(item.updatedAt);
  return {
    ...item,
    slug: String(item.slug).trim(),
    title: String(item.title).trim(),
    image: sanitizeRemoteImage(item.image, item.slug),
    type: item.type || 'Serie',
    status: item.status || 'En emision',
    listType: item.listType || 'pendiente',
    moduleId: inferModuleId(item),
    mediaType: item.mediaType || 'ANIME',
    updatedAt: Number.isFinite(parsedUpdated) && parsedUpdated > 0 ? parsedUpdated : 0
  };
};

const toEpochMs = (val) => {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && val.trim()) {
    const asNum = Number(val);
    if (Number.isFinite(asNum) && asNum > 0) return asNum;
    const parsed = Date.parse(val);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return 0;
};

const normalizeAndDedupeHistory = (items, tombstonesSet = new Set()) => {
  if (!Array.isArray(items)) return [];
  const bySlug = new Map();
  for (const raw of items) {
    if (!raw || !raw.slug || !raw.title) continue;
    const slug = String(raw.slug).trim();
    if (!slug || tombstonesSet.has(`hist_anime:${slug}`)) continue;
    if (raw.episodeNumber && tombstonesSet.has(`hist:${slug}:${raw.episodeNumber}`)) continue;

    const epoch = toEpochMs(raw.watchedAtEpochMs) || toEpochMs(raw.watchedAt);
    const isoWatchedAt =
      typeof raw.watchedAt === 'string' && raw.watchedAt.includes('T')
        ? raw.watchedAt
        : epoch > 0
        ? new Date(epoch).toISOString()
        : '';

    const normalized = {
      ...raw,
      slug,
      title: String(raw.title).trim(),
      image: sanitizeRemoteImage(raw.image || raw.coverImage, slug),
      moduleId: inferModuleId(raw),
      watchedAt: isoWatchedAt,
      watchedAtEpochMs: epoch
    };

    const existing = bySlug.get(slug);
    if (!existing || normalized.watchedAtEpochMs > (existing.watchedAtEpochMs || 0)) {
      bySlug.set(slug, normalized);
    }
  }
  return Array.from(bySlug.values())
    .sort((a, b) => (b.watchedAtEpochMs || 0) - (a.watchedAtEpochMs || 0))
    .slice(0, 50);
};

const normalizeContinueWatching = (items, tombstonesSet = new Set()) => {
  if (!Array.isArray(items)) return [];
  const byKey = new Map();
  for (const raw of items) {
    if (!raw || !raw.slug || raw.episodeNumber === undefined || raw.episodeNumber === null) continue;
    const slug = String(raw.slug).trim();
    const epKey = `${slug}_${raw.episodeNumber}`;
    if (tombstonesSet.has(`hist:${slug}:${raw.episodeNumber}`)) continue;

    const normalized = {
      ...raw,
      slug,
      animeTitle: raw.animeTitle || raw.title || slug,
      episodeTitle: raw.episodeTitle || `Episodio ${raw.episodeNumber}`,
      image: sanitizeRemoteImage(raw.image, slug),
      moduleId: inferModuleId(raw),
      progressTime: Number(raw.progressTime) || 0,
      duration: Number(raw.duration) || 0,
      percentage: Number(raw.percentage) || 0,
      updatedAt: raw.updatedAt || ''
    };

    const existing = byKey.get(epKey);
    if (!existing || (normalized.updatedAt || '') >= (existing.updatedAt || '')) {
      byKey.set(epKey, normalized);
    }
  }
  return Array.from(byKey.values())
    .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
    .slice(0, 30);
};

let unsubscribeUserSnapshot = null;
let activeSubscribedUid = null;

export const useStore = create((set, get) => ({
  // State variables
  user: null,
  isAuthLoading: true,
  favorites: (loadLocalState('favorites', []) || []).map(normalizeFavorite).filter(Boolean),
  history: normalizeAndDedupeHistory(loadLocalState('history', [])),
  continueWatching: normalizeContinueWatching(loadLocalState('continueWatching', [])),
  tombstones: loadLocalState('tombstones', []),
  isRandomModalOpen: false,

  // Random Anime Modal Actions
  openRandomModal: () => set({ isRandomModalOpen: true }),
  closeRandomModal: () => set({ isRandomModalOpen: false }),

  // User Authentication & Real-time Bidirectional Sync (Web <-> Android App)
  setUser: async (user) => {
    set({ user, isAuthLoading: false });

    if (!user) {
      if (unsubscribeUserSnapshot) {
        unsubscribeUserSnapshot();
        unsubscribeUserSnapshot = null;
      }
      activeSubscribedUid = null;
      saveLocalState('last_uid', '');
      return;
    }

    const lastUid = loadLocalState('last_uid', '');
    const isSameCachedUser = lastUid === user.uid;
    saveLocalState('last_uid', user.uid);

    // 1. Initial merge between local state and Firestore
    const dbData = await getUserData(user.uid);
    if (dbData) {
      const cloudTombs = Array.isArray(dbData.tombstones) ? dbData.tombstones : [];
      const localTombs = isSameCachedUser && Array.isArray(get().tombstones) ? get().tombstones : [];
      const allTombsSet = new Set([...localTombs, ...cloudTombs]);

      // Merge favorites: Cloud wins on ties so changes made in the Android App while Web was closed take effect
      const mergedFavMap = new Map();
      const localFavs = Array.isArray(get().favorites) ? get().favorites : [];
      if (!isSameCachedUser || !Array.isArray(dbData.favorites)) {
        // Guest favorites created before logging in: merge them unless explicitly tombstoned
        localFavs.forEach((lf) => {
          const norm = normalizeFavorite(lf);
          if (norm && !allTombsSet.has(`fav:ANIME:${norm.slug}`)) {
            mergedFavMap.set(norm.slug, norm);
          }
        });
      } else {
        // Same user reload: only keep local-only favorites if they have a recent timestamp and aren't tombstoned
        localFavs.forEach((lf) => {
          const norm = normalizeFavorite(lf);
          if (norm && !allTombsSet.has(`fav:ANIME:${norm.slug}`)) {
            mergedFavMap.set(norm.slug, norm);
          }
        });
      }

      const dbFavs = (Array.isArray(dbData.favorites) ? dbData.favorites : [])
        .map(normalizeFavorite)
        .filter(Boolean);
      const dbSlugs = new Set(dbFavs.map((f) => f.slug));

      // If same user reloaded page and an item without recent local creation disappeared from cloud, respect cloud removal
      if (isSameCachedUser && dbFavs.length > 0) {
        for (const [slug, lf] of mergedFavMap.entries()) {
          if (!dbSlugs.has(slug) && (!lf.updatedAt || allTombsSet.has(`fav:ANIME:${slug}`))) {
            mergedFavMap.delete(slug);
          }
        }
      }

      for (const cf of dbFavs) {
        if (allTombsSet.has(`fav:ANIME:${cf.slug}`)) continue;
        const localExisting = mergedFavMap.get(cf.slug);
        if (!localExisting || (cf.updatedAt || 0) >= (localExisting.updatedAt || 0)) {
          mergedFavMap.set(cf.slug, cf);
        }
      }

      const mergedFavs = Array.from(mergedFavMap.values());

      // Merge history (deduped 1 card per anime slug)
      const localHist = isSameCachedUser ? [] : (Array.isArray(get().history) ? get().history : []);
      const dbHist = Array.isArray(dbData.history) ? dbData.history : [];
      const mergedHist = normalizeAndDedupeHistory([...dbHist, ...localHist], allTombsSet);

      // Merge continueWatching
      const localCw = Array.isArray(get().continueWatching) ? get().continueWatching : [];
      const dbCw = Array.isArray(dbData.continueWatching) ? dbData.continueWatching : [];
      const mergedCw = normalizeContinueWatching([...dbCw, ...localCw], allTombsSet);

      const mergedTombstones = Array.from(allTombsSet).slice(-400);

      set({
        favorites: mergedFavs,
        history: mergedHist,
        continueWatching: mergedCw,
        tombstones: mergedTombstones
      });
      saveLocalState('favorites', mergedFavs);
      saveLocalState('history', mergedHist);
      saveLocalState('continueWatching', mergedCw);
      saveLocalState('tombstones', mergedTombstones);

      // Only push back if guest/offline items enriched the cloud list
      if (mergedFavs.length !== dbFavs.length) {
        await saveUserData(user.uid, {
          favorites: mergedFavs,
          tombstones: mergedTombstones
        });
      }
    } else {
      const initFavs = (Array.isArray(get().favorites) ? get().favorites : [])
        .map(normalizeFavorite)
        .filter(Boolean);
      const initHist = normalizeAndDedupeHistory(get().history);
      const initCw = normalizeContinueWatching(get().continueWatching);
      const initTombs = Array.isArray(get().tombstones) ? get().tombstones : [];
      await saveUserData(user.uid, {
        favorites: initFavs,
        history: initHist,
        continueWatching: initCw,
        tombstones: initTombs
      });
    }

    // 2. Start real-time Firestore listener so changes from the Android App appear live without refreshing
    if (activeSubscribedUid !== user.uid) {
      if (unsubscribeUserSnapshot) {
        unsubscribeUserSnapshot();
      }
      activeSubscribedUid = user.uid;
      unsubscribeUserSnapshot = subscribeToUserData(user.uid, (liveData) => {
        if (!liveData) return;
        const liveTombs = Array.isArray(liveData.tombstones) ? liveData.tombstones : [];
        const liveTombsSet = new Set(liveTombs);

        const liveFavs = (Array.isArray(liveData.favorites) ? liveData.favorites : [])
          .map(normalizeFavorite)
          .filter((f) => f && !liveTombsSet.has(`fav:ANIME:${f.slug}`));

        const liveHist = normalizeAndDedupeHistory(liveData.history || [], liveTombsSet);
        const liveCw = normalizeContinueWatching(liveData.continueWatching || [], liveTombsSet);

        set({
          favorites: liveFavs,
          history: liveHist,
          continueWatching: liveCw,
          tombstones: liveTombs
        });
        saveLocalState('favorites', liveFavs);
        saveLocalState('history', liveHist);
        saveLocalState('continueWatching', liveCw);
        saveLocalState('tombstones', liveTombs);
      });
    }
  },

  setAuthLoading: (loading) => set({ isAuthLoading: loading }),

  // Favorites Actions (100% compatible with Android Room + FirestoreSync)
  addFavorite: async (anime, listType = 'pendiente') => {
    if (!anime || !anime.slug) return;
    const favorites = Array.isArray(get().favorites) ? get().favorites : [];
    const existing = favorites.find((x) => x && x.slug === anime.slug);
    const filteredFavorites = favorites.filter((x) => x && x.slug !== anime.slug);

    const newItem = normalizeFavorite({
      ...existing,
      ...anime,
      listType,
      updatedAt: Date.now()
    });
    const newFavorites = [newItem, ...filteredFavorites];

    const tombKey = `fav:ANIME:${newItem.slug}`;
    const currentTombs = Array.isArray(get().tombstones) ? get().tombstones : [];
    const newTombstones = currentTombs.filter((t) => t !== tombKey);

    set({ favorites: newFavorites, tombstones: newTombstones });
    saveLocalState('favorites', newFavorites);
    saveLocalState('tombstones', newTombstones);

    const { user } = get();
    if (user) {
      await saveUserData(user.uid, {
        favorites: newFavorites,
        tombstones: newTombstones
      });
    }
  },

  removeFavorite: async (slug) => {
    if (!slug) return;
    const cleanSlug = String(slug).trim();
    const favorites = Array.isArray(get().favorites) ? get().favorites : [];
    const newFavorites = favorites.filter((x) => x && x.slug !== cleanSlug);

    const tombKey = `fav:ANIME:${cleanSlug}`;
    const currentTombs = Array.isArray(get().tombstones) ? get().tombstones : [];
    const newTombstones = currentTombs.includes(tombKey)
      ? currentTombs
      : [...currentTombs, tombKey].slice(-400);

    set({ favorites: newFavorites, tombstones: newTombstones });
    saveLocalState('favorites', newFavorites);
    saveLocalState('tombstones', newTombstones);

    const { user } = get();
    if (user) {
      await saveUserData(user.uid, {
        favorites: newFavorites,
        tombstones: newTombstones
      });
    }
  },

  // History Actions (only updates history field so opening an anime never overwrites favorites!)
  addToHistory: async (anime) => {
    if (!anime || !anime.slug) return;
    const cleanSlug = String(anime.slug).trim();
    const history = Array.isArray(get().history) ? get().history : [];
    const prevEntry = history.find((x) => x && x.slug === cleanSlug);
    const filteredHistory = history.filter((x) => x && x.slug !== cleanSlug);
    const nowMs = Date.now();

    const entry = {
      ...prevEntry,
      ...anime,
      slug: cleanSlug,
      image: sanitizeRemoteImage(anime.image, cleanSlug),
      moduleId: inferModuleId({ ...prevEntry, ...anime }),
      watchedAt: new Date(nowMs).toISOString(),
      watchedAtEpochMs: nowMs
    };

    const newHistory = [entry, ...filteredHistory].slice(0, 50);
    const currentTombs = Array.isArray(get().tombstones) ? get().tombstones : [];
    const newTombstones = currentTombs.filter((t) => t !== `hist_anime:${cleanSlug}`);

    set({ history: newHistory, tombstones: newTombstones });
    saveLocalState('history', newHistory);
    saveLocalState('tombstones', newTombstones);

    const { user } = get();
    if (user) {
      await saveUserData(user.uid, {
        history: newHistory,
        tombstones: newTombstones
      });
    }
  },

  clearHistory: async () => {
    const currentHist = Array.isArray(get().history) ? get().history : [];
    const addedTombs = currentHist
      .filter((x) => x && x.slug)
      .map((x) => `hist_anime:${x.slug}`);
    const currentTombs = Array.isArray(get().tombstones) ? get().tombstones : [];
    const newTombstones = Array.from(new Set([...currentTombs, ...addedTombs])).slice(-400);

    set({ history: [], tombstones: newTombstones });
    saveLocalState('history', []);
    saveLocalState('tombstones', newTombstones);

    const { user } = get();
    if (user) {
      await saveUserData(user.uid, {
        history: [],
        tombstones: newTombstones
      });
    }
  },

  removeFromHistory: async (slug) => {
    if (!slug) return;
    const cleanSlug = String(slug).trim();
    const history = Array.isArray(get().history) ? get().history : [];
    const newHistory = history.filter((x) => x && x.slug !== cleanSlug);

    const tombKey = `hist_anime:${cleanSlug}`;
    const currentTombs = Array.isArray(get().tombstones) ? get().tombstones : [];
    const newTombstones = currentTombs.includes(tombKey)
      ? currentTombs
      : [...currentTombs, tombKey].slice(-400);

    set({ history: newHistory, tombstones: newTombstones });
    saveLocalState('history', newHistory);
    saveLocalState('tombstones', newTombstones);

    const { user } = get();
    if (user) {
      await saveUserData(user.uid, {
        history: newHistory,
        tombstones: newTombstones
      });
    }
  },

  // Continue Watching Actions
  updateProgress: async (slug, episodeNumber, animeTitle, episodeTitle, image, progressTime, duration) => {
    if (!slug || episodeNumber === undefined || episodeNumber === null) return;
    const cleanSlug = String(slug).trim();
    const cw = Array.isArray(get().continueWatching) ? get().continueWatching : [];
    const filteredCw = cw.filter(
      (x) => x && !(x.slug === cleanSlug && String(x.episodeNumber) === String(episodeNumber))
    );

    const safeImg = sanitizeRemoteImage(image, cleanSlug);
    const newProgress = {
      slug: cleanSlug,
      episodeNumber,
      animeTitle: animeTitle || cleanSlug,
      episodeTitle: episodeTitle || `Episodio ${episodeNumber}`,
      image: safeImg,
      moduleId: inferModuleId({ image: safeImg }),
      progressTime,
      duration,
      percentage: duration > 0 ? (progressTime / duration) * 100 : 0,
      updatedAt: new Date().toISOString()
    };

    const newCw = [newProgress, ...filteredCw].slice(0, 30);
    const currentTombs = Array.isArray(get().tombstones) ? get().tombstones : [];
    const newTombstones = currentTombs.filter((t) => t !== `hist:${cleanSlug}:${episodeNumber}`);

    set({ continueWatching: newCw, tombstones: newTombstones });
    saveLocalState('continueWatching', newCw);
    saveLocalState('tombstones', newTombstones);

    const { user } = get();
    if (user) {
      await saveUserData(user.uid, {
        continueWatching: newCw,
        tombstones: newTombstones
      });
    }
  },

  removeProgress: async (slug, episodeNumber) => {
    if (!slug) return;
    const cleanSlug = String(slug).trim();
    const cw = Array.isArray(get().continueWatching) ? get().continueWatching : [];
    const newCw = cw.filter(
      (x) => x && !(x.slug === cleanSlug && String(x.episodeNumber) === String(episodeNumber))
    );

    const tombKey = `hist:${cleanSlug}:${episodeNumber}`;
    const currentTombs = Array.isArray(get().tombstones) ? get().tombstones : [];
    const newTombstones = currentTombs.includes(tombKey)
      ? currentTombs
      : [...currentTombs, tombKey].slice(-400);

    set({ continueWatching: newCw, tombstones: newTombstones });
    saveLocalState('continueWatching', newCw);
    saveLocalState('tombstones', newTombstones);

    const { user } = get();
    if (user) {
      await saveUserData(user.uid, {
        continueWatching: newCw,
        tombstones: newTombstones
      });
    }
  }
}));
