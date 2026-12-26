// Minimal Spicetify extension for the local Spotify integration bridge.
//
// It polls a loopback-only bridge for one of a fixed set of operations and
// returns normalized, allowlisted results. It never exposes the Spotify
// session token, arbitrary URLs, arbitrary JavaScript or raw internal API
// responses.
(function remoteBridge() {
  if (typeof window === 'undefined' || !window.Spicetify) {
    // The extension can execute before the Spicetify wrapper finishes loading.
    if (typeof window !== 'undefined') setTimeout(remoteBridge, 100);
    return;
  }
  const Spicetify = window.Spicetify;

  const BASE = 'http://127.0.0.1:8765';
  // Replaced from /opt/spike/remote-bridge.template.js at container start with a
  // per-run token; the baked placeholder is never used.
  const TOKEN = '__BRIDGE_TOKEN__';
  const AUTH = 'Bearer ' + TOKEN;
  const URI_RE = /^spotify:(track|album|playlist|artist|episode|show):[A-Za-z0-9]+$/;
  const ALBUM_URI_RE = /^spotify:album:[A-Za-z0-9]+$/;
  const TRACK_URI_RE = /^spotify:track:[A-Za-z0-9]+$/;
  const ARTIST_URI_RE = /^spotify:artist:[A-Za-z0-9]+$/;
  const PLAYLIST_URI_RE = /^spotify:playlist:[A-Za-z0-9]+$/;
  const TOP_TRACK_LIMIT = 10;
  const TOP_TRACK_CONCURRENCY = 4;
  const TOP_TRACK_LOOKUP_TIMEOUT_MS = 900;
  const TOP_TRACK_LIST_TIMEOUT_MS = 1000;
  const TOP_TRACK_HYDRATION_BUDGET_MS = 1500;
  const ARTIST_DEFINITION_WAIT_MS = 1200;
  const ARTIST_OVERVIEW_TIMEOUT_MS = 2200;
  const ARTIST_TOTAL_BUDGET_MS = 4000;
  const ALBUM_DEFINITION_WAIT_MS = 1200;
  const ALBUM_REQUEST_TIMEOUT_MS = 2200;
  const ALBUM_TOTAL_BUDGET_MS = 3400;
  const ARTIST_ALBUM_LIMIT = 16;
  const ARTIST_RELATED_LIMIT = 12;
  const ARTIST_EXTRA_SECTION_LIMIT = 12;
  const ARTIST_EXTRA_SECTION_SPECS = [
    { keys: ['appearsOn', 'appearsOnAlbums', 'featuredOn', 'featuring'], title: 'Appears on' },
    { keys: ['radio', 'artistRadio', 'stations'], title: 'Radio' },
  ];
  const ALBUM_PAGE_DEFAULT = 50;
  const ALBUM_PAGE_MAX = 50;
  const ALBUM_COPYRIGHT_LIMIT = 4;
  const HOME_ITEM_URI_RE = {
    playlist: /^spotify:playlist:[A-Za-z0-9]+$/,
    album: /^spotify:album:[A-Za-z0-9]+$/,
    artist: /^spotify:artist:[A-Za-z0-9]+$/,
    track: /^spotify:track:[A-Za-z0-9]+$/,
    episode: /^spotify:episode:[A-Za-z0-9]+$/,
  };
  const HOME_SECTION_TYPES = new Set(['HomeGenericSectionData', 'HomeGridSectionData']);
  const HOME_MAX_SECTIONS = 20;
  const HOME_MAX_ITEMS = 20;
  const IMAGE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
  const ARTWORK_MAX_LOOKUPS = 32;
  const ARTWORK_CONCURRENCY = 4;
  const ARTWORK_TIMEOUT_MS = 1500;
  const ARTWORK_CACHE_MAX = 256;
  const LYRICS_MAX_LINES = 500;
  const LYRICS_MAX_TEXT_CHARS = 300;
  const LYRICS_MAX_TIME_MS = 86_400_000;
  const LYRICS_MAX_TEXT_BYTES = 220 * 1024;
  const IMAGE_DIRECT_KEYS = [
    'url',
    'imageUrl',
    'image_url',
    'imageUri',
    'uri',
    'standardLink',
    'xlargeLink',
    'largeLink',
    'smallLink',
    'thumbnailUri',
    'image_xlarge_url',
    'image_large_url',
    'image_standard_url',
    'image_small_url',
  ];
  const IMAGE_NESTED_KEYS = [
    'sources',
    'instances',
    'images',
    'image',
    'coverArt',
    'covers',
    'pictures',
    'picture',
    'visualIdentity',
    'squareCoverImage',
    'sixteenByNineCoverImage',
    'avatarImage',
    'album',
    'albumOfTrack',
    'metadata',
  ];
  const artworkCache = new Map();
  let busy = false;

  function limit(value, def, max = 20) {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 1) return def;
    return Math.min(max, Math.floor(n));
  }

  function offsetValue(value, max = 1000000) {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) return 0;
    return Math.min(max, Math.floor(n));
  }

  // The client sometimes returns image references as spotify:image: or
  // spotify:mosaic: URIs instead of HTTPS CDN URLs. Convert only those known
  // shapes to the fixed Spotify CDN hosts; everything else is rejected.
  function normalizeImageUrl(value) {
    if (typeof value !== 'string') return '';
    const raw = value.trim();
    if (!raw || raw.length > 2048) return '';
    if (/^https:\/\/(?:[a-z0-9-]+\.)+(?:scdn\.co|spotifycdn\.com)(?::443)?\//i.test(raw)) return raw;
    if (raw.startsWith('spotify:image:')) {
      const parts = raw.slice('spotify:image:'.length).split(':');
      if (!parts.length || parts.length > 2 || !parts.every((part) => IMAGE_ID_RE.test(part))) {
        return '';
      }
      return 'https://i.scdn.co/image/' + parts[0];
    }
    if (raw.startsWith('spotify:mosaic:')) {
      const parts = raw.slice('spotify:mosaic:'.length).split(':');
      if (!parts.length || parts.length > 4 || !parts.every((part) => IMAGE_ID_RE.test(part))) {
        return '';
      }
      const id = parts.join('');
      if (id.length > 200) return '';
      return 'https://mosaic.scdn.co/300/' + id;
    }
    return '';
  }

  function imageFromValue(value, depth = 0, seen = null) {
    if (value == null || depth > 5) return '';
    if (typeof value === 'string') return normalizeImageUrl(value);
    if (typeof value !== 'object') return '';
    const visited = seen || new WeakSet();
    if (visited.has(value)) return '';
    visited.add(value);
    if (Array.isArray(value)) {
      for (const item of value) {
        const url = imageFromValue(item, depth + 1, visited);
        if (url) return url;
      }
      return '';
    }
    for (const key of IMAGE_DIRECT_KEYS) {
      const candidate = value[key];
      if (typeof candidate === 'string') {
        const url = normalizeImageUrl(candidate);
        if (url) return url;
      }
    }
    for (const key of IMAGE_NESTED_KEYS) {
      const candidate = value[key];
      if (!candidate || typeof candidate !== 'object') continue;
      const url = imageFromValue(candidate, depth + 1, visited);
      if (url) return url;
    }
    return '';
  }

  function listImage(images) {
    return imageFromValue(images);
  }

  function platformTrack(entry, lookups, includeQueueUid = false) {
    const item = (entry && (entry.track || entry.item || entry)) || {};
    if (!item.uri || !item.name) return null;
    const album = item.album || item.albumOfTrack || {};
    const duration = item.duration || {};
    const track = {
      uri: item.uri || '',
      name: item.name || '',
      artists: (item.artists || []).map((artist) => artist.name || '').filter(Boolean),
      album: album.name || '',
      durationMs: duration.totalMilliseconds || duration.milliseconds || 0,
      image:
        imageFromValue(album.images) ||
        imageFromValue(album.coverArt) ||
        imageFromValue(album.covers) ||
        imageFromValue(item.images) ||
        imageFromValue(item.metadata) ||
        imageFromValue(item.visualIdentity) ||
        imageFromValue(item.coverArt),
    };
    if (includeQueueUid) {
      const queueUid = [entry && entry.uid, item.uid].find(
        (value) =>
          typeof value === 'string' &&
          value.length > 0 &&
          value.length <= 256 &&
          value.trim() === value &&
          !/[\u0000-\u001f\u007f]/.test(value),
      );
      if (queueUid) track.queueUid = queueUid;
    }
    if (!track.image && lookups) {
      const albumUri = typeof album.uri === 'string' ? album.uri : '';
      const trackUri = typeof item.uri === 'string' ? item.uri : '';
      if (ALBUM_URI_RE.test(albumUri)) {
        lookups.push({ kind: 'album', uri: albumUri, target: track });
      } else if (TRACK_URI_RE.test(trackUri)) {
        lookups.push({ kind: 'track', uri: trackUri, target: track });
      }
    }
    return track;
  }

  function artworkLocale() {
    try {
      const locale =
        Spicetify.Locale && typeof Spicetify.Locale.getLocale === 'function'
          ? Spicetify.Locale.getLocale()
          : '';
      if (typeof locale === 'string' && locale && locale.length <= 32) return locale;
    } catch (error) {
      // Fall back to the default locale below.
    }
    return 'en';
  }

  function rememberArtwork(key, url) {
    if (!url) return;
    if (artworkCache.has(key)) artworkCache.delete(key);
    artworkCache.set(key, url);
    while (artworkCache.size > ARTWORK_CACHE_MAX) {
      const oldest = artworkCache.keys().next().value;
      artworkCache.delete(oldest);
    }
  }

  async function lookupAlbumImage(uri) {
    if (!ALBUM_URI_RE.test(uri)) return '';
    const g = Spicetify.GraphQL;
    const def = g && g.Definitions && (g.Definitions.getAlbum || g.Definitions.queryAlbumTracks);
    if (!def || typeof g.Request !== 'function') return '';
    const res = await g.Request(def, {
      uri,
      locale: artworkLocale(),
      offset: 0,
      limit: 1,
    });
    if (!res || (res.errors && res.errors.length)) return '';
    const album = res.data && res.data.albumUnion;
    if (!album) return '';
    return (
      imageFromValue(album.coverArt) ||
      imageFromValue(album.visualIdentity) ||
      imageFromValue(album.images)
    );
  }

  async function lookupPlaylistImage(uri) {
    if (!PLAYLIST_URI_RE.test(uri)) return '';
    const api = Spicetify.Platform && Spicetify.Platform.PlaylistAPI;
    if (!api) return '';
    let meta = null;
    if (typeof api.getMetadata === 'function') {
      meta = await api.getMetadata(uri);
    } else if (typeof api.getPlaylist === 'function') {
      const res = await api.getPlaylist(uri);
      meta = res && (res.metadata || res);
    }
    if (!meta) return '';
    return (
      imageFromValue(meta.images) ||
      imageFromValue(meta.coverArt) ||
      imageFromValue(meta.visualIdentity) ||
      imageFromValue(meta.pictures)
    );
  }

  async function lookupTrackImage(uri) {
    if (!TRACK_URI_RE.test(uri)) return '';
    const g = Spicetify.GraphQL;
    const def = g && g.Definitions && g.Definitions.getTrack;
    if (!def || typeof g.Request !== 'function') return '';
    const res = await g.Request(def, { uri });
    if (!res || (res.errors && res.errors.length)) return '';
    const track = res.data && res.data.trackUnion;
    if (!track) return '';
    const direct =
      imageFromValue(track.albumOfTrack && track.albumOfTrack.coverArt) ||
      imageFromValue(track.albumOfTrack && track.albumOfTrack.images) ||
      imageFromValue(track.visualIdentity) ||
      imageFromValue(track.images);
    if (direct) return direct;
    const albumUri = track.albumOfTrack && track.albumOfTrack.uri;
    if (typeof albumUri === 'string' && ALBUM_URI_RE.test(albumUri)) {
      return lookupAlbumImage(albumUri);
    }
    return '';
  }

  function artworkLookupAllowed(kind, uri) {
    if (kind === 'album') return ALBUM_URI_RE.test(uri);
    if (kind === 'playlist') return PLAYLIST_URI_RE.test(uri);
    if (kind === 'track') return TRACK_URI_RE.test(uri);
    return false;
  }

  async function lookupArtwork(kind, uri) {
    if (kind === 'album') return lookupAlbumImage(uri);
    if (kind === 'playlist') return lookupPlaylistImage(uri);
    if (kind === 'track') return lookupTrackImage(uri);
    return '';
  }

  // Resolve a bounded batch of missing covers on a short deadline. Lookups are
  // deduplicated, cached, restricted to validated Spotify URIs and fixed client
  // APIs, and never fail or hold up the discovery response.
  async function resolveArtwork(lookups) {
    if (!Array.isArray(lookups) || !lookups.length) return;
    const groups = new Map();
    for (const lookup of lookups) {
      if (!lookup || !lookup.target || lookup.target.image) continue;
      const kind = lookup.kind;
      const uri = typeof lookup.uri === 'string' ? lookup.uri : '';
      if (!artworkLookupAllowed(kind, uri)) continue;
      const key = kind + ':' + uri;
      let group = groups.get(key);
      if (!group) {
        const cached = artworkCache.get(key);
        if (cached) {
          lookup.target.image = cached;
          continue;
        }
        if (groups.size >= ARTWORK_MAX_LOOKUPS) continue;
        group = { key, kind, uri, targets: [] };
        groups.set(key, group);
      }
      group.targets.push(lookup.target);
    }
    const pending = Array.from(groups.values());
    if (!pending.length) return;
    let stopped = false;
    await new Promise((resolve) => {
      const workers = Math.min(ARTWORK_CONCURRENCY, pending.length);
      let remaining = workers;
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        stopped = true;
        finish();
      }, ARTWORK_TIMEOUT_MS);
      const worker = async () => {
        try {
          while (!stopped) {
            const group = pending.shift();
            if (!group) return;
            let url = '';
            try {
              url = await lookupArtwork(group.kind, group.uri);
            } catch (error) {
              url = '';
            }
            if (!url || stopped) continue;
            rememberArtwork(group.key, url);
            for (const target of group.targets) {
              if (!target.image) target.image = url;
            }
          }
        } finally {
          remaining -= 1;
          if (remaining === 0) finish();
        }
      };
      for (let i = 0; i < workers; i += 1) {
        worker().catch(() => {});
      }
    });
  }

  async function liked(params) {
    const res = await Spicetify.Platform.LibraryAPI.getTracks({
      limit: limit(params && params.limit, 20, 50),
      offset: Number(params && params.offset) || 0,
    });
    const lookups = [];
    const items = (res.items || []).map((entry) => platformTrack(entry, lookups)).filter(Boolean);
    await resolveArtwork(lookups);
    return { source: 'client', items };
  }

  function parseTrackURI(params) {
    const uri = params && typeof params.uri === 'string' ? params.uri : '';
    if (uri.length > 180 || !TRACK_URI_RE.test(uri)) throw new Error('invalid uri');
    return uri;
  }

  function libraryAPI(write) {
    const api = Spicetify.Platform && Spicetify.Platform.LibraryAPI;
    if (
      !api ||
      typeof api.contains !== 'function' ||
      (write && (typeof api.add !== 'function' || typeof api.remove !== 'function'))
    ) {
      throw new Error(
        write ? 'library liked-song updates are unavailable' : 'library liked-song state is unavailable',
      );
    }
    return api;
  }

  async function containsLiked(api, uri) {
    const result = await api.contains(uri);
    if (!Array.isArray(result) || result.length !== 1 || typeof result[0] !== 'boolean') {
      throw new Error('liked state is unavailable');
    }
    return result[0];
  }

  async function trackLiked(params) {
    const uri = parseTrackURI(params);
    const api = libraryAPI(false);
    return { uri, liked: await containsLiked(api, uri) };
  }

  async function setTrackLiked(params) {
    const uri = parseTrackURI(params);
    const liked = params && params.liked;
    if (typeof liked !== 'boolean') throw new Error('liked must be boolean');
    const api = libraryAPI(true);
    let current = await containsLiked(api, uri);
    if (current !== liked) {
      if (liked) await api.add({ uris: [uri] });
      else await api.remove({ uris: [uri] });
      current = await containsLiked(api, uri);
      const deadline = Date.now() + 2000;
      while (current !== liked && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 150));
        current = await containsLiked(api, uri);
      }
      if (current !== liked) throw new Error('liked state was not confirmed');
    }
    return { uri, liked: current };
  }

  function utf8Length(value) {
    let bytes = 0;
    for (let index = 0; index < value.length; index += 1) {
      const code = value.codePointAt(index);
      if (code > 0xffff) index += 1;
      bytes += code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
    }
    return bytes;
  }

  function cleanLyricsText(value) {
    if (typeof value !== 'string') return '';
    const withoutFormat = value.replace(
      /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g,
      (char) => (char === '\n' || char === '\r' || char === '\t' ? ' ' : ''),
    );
    const chars = Array.from(withoutFormat.trim());
    if (chars.length > LYRICS_MAX_TEXT_CHARS) {
      return chars.slice(0, LYRICS_MAX_TEXT_CHARS).join('').trim();
    }
    return chars.join('');
  }

  function lyricsTimeMs(value) {
    if (typeof value === 'number') {
      if (!Number.isFinite(value) || value < 0 || value > LYRICS_MAX_TIME_MS) return null;
      return Math.floor(value);
    }
    if (typeof value === 'string' && /^\d{1,12}$/.test(value.trim())) {
      const parsed = Number(value.trim());
      if (parsed >= 0 && parsed <= LYRICS_MAX_TIME_MS) return parsed;
    }
    return null;
  }

  function normalizeLyricsLines(rawLines, synced) {
    const lines = [];
    let lastTime = -1;
    let bytes = 0;
    for (const raw of rawLines) {
      if (lines.length >= LYRICS_MAX_LINES) break;
      if (!raw || typeof raw !== 'object') continue;
      const source = raw.words !== undefined ? raw.words : raw.text;
      if (typeof source !== 'string') continue;
      const text = cleanLyricsText(source);
      let startTimeMs = 0;
      if (synced) {
        const parsed = lyricsTimeMs(raw.startTimeMs);
        if (parsed === null || text === '' || parsed < lastTime) continue;
        startTimeMs = parsed;
        lastTime = parsed;
      }
      const line = { startTimeMs, text };
      const cost = utf8Length(JSON.stringify(line)) + 1;
      if (bytes + cost > LYRICS_MAX_TEXT_BYTES) break;
      bytes += cost;
      lines.push(line);
    }
    return lines;
  }

  function unavailableLyrics(uri, reason) {
    return { uri, available: false, synced: false, lines: [], reason };
  }

  // Spotify's own color-lyrics v2 endpoint, as used by the installed official
  // lyrics-plus client app. No third-party provider or arbitrary URL is used.
  async function lyrics(params) {
    const uri = parseTrackURI(params);
    const cosmos = Spicetify.CosmosAsync;
    if (!cosmos || typeof cosmos.get !== 'function') {
      throw new Error('Spotify lyrics are unavailable');
    }
    const id = uri.slice('spotify:track:'.length);
    const url =
      'https://spclient.wg.spotify.com/color-lyrics/v2/track/' +
      encodeURIComponent(id) +
      '?format=json&vocalRemoval=false&market=from_token';
    let body;
    try {
      body = await cosmos.get(url);
    } catch (error) {
      if (errorDetails(error).status === 404) return unavailableLyrics(uri, 'no_lyrics');
      throw error;
    }
    const source = body && typeof body === 'object' ? body.lyrics : null;
    if (!source || typeof source !== 'object') return unavailableLyrics(uri, 'no_lyrics');
    const syncType = typeof source.syncType === 'string' ? source.syncType : '';
    if (syncType === 'INSTRUMENTAL') return unavailableLyrics(uri, 'instrumental');
    const rawLines = Array.isArray(source.lines) ? source.lines : [];
    if (!rawLines.length) return unavailableLyrics(uri, 'no_lyrics');
    if (syncType === 'LINE_SYNCED') {
      const lines = normalizeLyricsLines(rawLines, true);
      return lines.length
        ? { uri, available: true, synced: true, lines }
        : unavailableLyrics(uri, 'unsupported');
    }
    if (syncType === 'UNSYNCED') {
      const lines = normalizeLyricsLines(rawLines, false);
      return lines.some((line) => line.text !== '')
        ? { uri, available: true, synced: false, lines }
        : unavailableLyrics(uri, 'no_lyrics');
    }
    return unavailableLyrics(uri, 'unsupported');
  }

  async function playlists(params) {
    const root = await Spicetify.Platform.RootlistAPI.getContents();
    const out = [];
    const lookups = [];
    const walk = (items) => {
      for (const item of items || []) {
        if (item.type === 'playlist' && item.uri) {
          const entry = {
            uri: item.uri,
            name: item.name || '',
            owner: (item.owner && (item.owner.name || item.owner.displayName)) || '',
            tracks: item.totalLength || 0,
            image:
              imageFromValue(item.images) ||
              imageFromValue(item.coverArt) ||
              imageFromValue(item.pictures) ||
              imageFromValue(item.visualIdentity) ||
              normalizeImageUrl(item.imageUri),
          };
          if (!entry.image && PLAYLIST_URI_RE.test(entry.uri)) {
            lookups.push({ kind: 'playlist', uri: entry.uri, target: entry });
          }
          out.push(entry);
        } else if (item.items) {
          walk(item.items);
        }
      }
    };
    walk(root.items);
    const items = out.slice(0, limit(params && params.limit, 50, 100));
    const included = new Set(items);
    await resolveArtwork(lookups.filter((lookup) => included.has(lookup.target)));
    return { source: 'client', items };
  }

  async function playlistTracks(params) {
    const uri = String((params && params.uri) || '');
    if (uri.length > 180 || !PLAYLIST_URI_RE.test(uri)) throw new Error('invalid uri');
    const offset = offsetValue(params && params.offset);
    const pageLimit = limit(params && params.limit, 50, 100);
    const api = Spicetify.Platform && Spicetify.Platform.PlaylistAPI;
    if (!api || typeof api.getContents !== 'function') {
      throw new Error('playlist contents are unavailable');
    }
    const res = await api.getContents(uri, { offset, limit: pageLimit });
    const lookups = [];
    const items = ((res && res.items) || [])
      .map((entry) => platformTrack(entry, lookups))
      .filter(Boolean);
    await resolveArtwork(lookups);
    const rawTotal = Number(res && res.totalLength);
    const total = Number.isFinite(rawTotal) && rawTotal > 0 ? Math.floor(rawTotal) : 0;
    return {
      source: 'client',
      uri,
      items,
      offset,
      limit: pageLimit,
      total,
      hasMore: offset + pageLimit < total,
    };
  }

  async function recent(params) {
    const res = await Spicetify.Platform.PlayHistoryAPI.getContents();
    const lookups = [];
    const items = (res.items || [])
      .slice(0, limit(params && params.limit, 20))
      .map((entry) => platformTrack(entry, lookups))
      .filter(Boolean);
    await resolveArtwork(lookups);
    return { source: 'client', items };
  }

  // PlayHistoryAPI.getContents() returns the client's whole available play
  // history in one response (no native paging). Slice locally so each bridge
  // response stays bounded, preserve repeats and report the real total. Clients
  // grow a prefix from offset 0 in 20-item steps so new plays cannot shift the
  // already-displayed pages; 500 matches the control API cap.
  async function history(params) {
    const offset = offsetValue(params && params.offset);
    const pageLimit = limit(params && params.limit, 50, 500);
    const res = await Spicetify.Platform.PlayHistoryAPI.getContents();
    const raw = Array.isArray(res && res.items) ? res.items : [];
    const lookups = [];
    const items = raw
      .slice(offset, offset + pageLimit)
      .map((entry) => platformTrack(entry, lookups))
      .filter(Boolean);
    await resolveArtwork(lookups);
    return {
      source: 'client',
      items,
      offset,
      limit: pageLimit,
      total: raw.length,
      hasMore: offset + pageLimit < raw.length,
    };
  }

  async function queueList() {
    const q = await Spicetify.Platform.PlayerAPI.getQueue();
    const lookups = [];
    const result = {
      source: 'client',
      current: q && q.current ? platformTrack(q.current, lookups) : null,
      queue: ((q && q.queued) || [])
        .map((entry) => platformTrack(entry, lookups, true))
        .filter(Boolean),
      nextUp: ((q && q.nextUp) || []).map((entry) => platformTrack(entry, lookups)).filter(Boolean),
    };
    await resolveArtwork(lookups);
    return result;
  }

  function pickImage(value) {
    return imageFromValue(value);
  }

  function topTrack(data, lookups) {
    const track = {
      uri: data.uri || '',
      name: data.name || '',
      artists: ((data.artists && data.artists.items) || [])
        .map((a) => (a.profile && a.profile.name) || '')
        .filter(Boolean),
      album: (data.albumOfTrack && data.albumOfTrack.name) || '',
      durationMs: (data.duration && data.duration.totalMilliseconds) || 0,
      image:
        pickImage(data.visualIdentity && data.visualIdentity.sixteenByNineCoverImage) ||
        pickImage(data.albumOfTrack && data.albumOfTrack.coverArt) ||
        pickImage(data.albumOfTrack && data.albumOfTrack.images) ||
        pickImage(data.visualIdentity && data.visualIdentity.squareCoverImage) ||
        pickImage(data.images),
    };
    if (!track.image && lookups) {
      const albumUri = data.albumOfTrack && data.albumOfTrack.uri;
      if (typeof albumUri === 'string' && ALBUM_URI_RE.test(albumUri)) {
        lookups.push({ kind: 'album', uri: albumUri, target: track });
      } else if (TRACK_URI_RE.test(track.uri)) {
        lookups.push({ kind: 'track', uri: track.uri, target: track });
      }
    }
    return track;
  }

  function topArtist(data) {
    return {
      uri: data.uri || '',
      name: (data.profile && data.profile.name) || '',
      image:
        pickImage(data.visualIdentity && data.visualIdentity.squareCoverImage) ||
        pickImage(data.visuals && data.visuals.avatarImage) ||
        pickImage(data.images),
    };
  }

  function topAlbum(data, lookups) {
    const album = {
      uri: data.uri || '',
      name: data.name || '',
      artists: ((data.artists && data.artists.items) || [])
        .map((a) => (a.profile && a.profile.name) || '')
        .filter(Boolean),
      image:
        pickImage(data.coverArt) ||
        pickImage(data.visualIdentity && data.visualIdentity.squareCoverImage) ||
        pickImage(data.images),
    };
    if (!album.image && lookups && ALBUM_URI_RE.test(album.uri)) {
      lookups.push({ kind: 'album', uri: album.uri, target: album });
    }
    return album;
  }

  function topPlaylist(data, lookups) {
    const playlist = {
      uri: data.uri || '',
      name: data.name || '',
      owner: (data.ownerV2 && data.ownerV2.data && data.ownerV2.data.name) || '',
      tracks: (data.attributes && data.attributes.trackCount) || 0,
      image:
        pickImage(data.images) ||
        pickImage(data.visualIdentity && data.visualIdentity.squareCoverImage) ||
        pickImage(data.coverArt),
    };
    if (!playlist.image && lookups && PLAYLIST_URI_RE.test(playlist.uri)) {
      lookups.push({ kind: 'playlist', uri: playlist.uri, target: playlist });
    }
    return playlist;
  }

  async function search(params) {
    const q = String((params && params.query) || '').trim();
    if (!q) throw new Error('query is required');
    const g = Spicetify.GraphQL;
    let def = g && g.Definitions && g.Definitions.searchTopResultsList;
    if (!def && Spicetify.Platform && Spicetify.Platform.History) {
      // The search definitions are registered by the lazy search route. This
      // one-time navigation is a compatibility workaround. A cold client can take
      // a few seconds to register it, so poll briefly rather than failing the
      // user's first search.
      try {
        Spicetify.Platform.History.push('/search');
      } catch (error) {
        // Navigation is best effort.
      }
      for (let attempt = 0; attempt < 8 && !def; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        def = g && g.Definitions && g.Definitions.searchTopResultsList;
      }
    }
    if (!def || typeof g.Request !== 'function') throw new Error('client search is unavailable');
    const res = await g.Request(def, {
      query: q,
      limit: 50,
      offset: 0,
      numberOfTopResults: 50,
      includeArtistHasConcertsField: false,
      includeAudiobooks: true,
      includeAuthors: true,
      includePreReleases: true,
      includeAlbumPreReleases: false,
      includeEpisodeContentRatingsV2: true,
      isPrefix: null,
      sectionFilters: ['GENERIC', 'VIDEO_CONTENT'],
    });
    if (res && res.errors && res.errors.length) {
      throw new Error(String(res.errors[0].message || 'search failed').slice(0, 200));
    }
    const items =
      (res &&
        res.data &&
        res.data.searchV2 &&
        res.data.searchV2.topResultsV2 &&
        res.data.searchV2.topResultsV2.itemsV2) ||
      [];
    const out = { source: 'client', query: q, tracks: [], artists: [], albums: [], playlists: [] };
    const lookups = [];
    for (const entry of items) {
      const data = entry && entry.item && entry.item.data;
      const uri = String((data && data.uri) || '');
      if (uri.startsWith('spotify:track:')) out.tracks.push(topTrack(data, lookups));
      else if (uri.startsWith('spotify:artist:')) out.artists.push(topArtist(data));
      else if (uri.startsWith('spotify:album:')) out.albums.push(topAlbum(data, lookups));
      else if (uri.startsWith('spotify:playlist:')) out.playlists.push(topPlaylist(data, lookups));
    }
    await resolveArtwork(lookups);
    return out;
  }

  function detailURI(params, pattern) {
    const uri = params && typeof params.uri === 'string' ? params.uri.trim() : '';
    if (uri.length > 180 || !pattern.test(uri)) throw new Error('invalid uri');
    return uri;
  }

  function remainingMs(deadline) {
    return Math.max(0, deadline - Date.now());
  }

  function readHistoryPath(history) {
    const location = history && history.location;
    if (!location || typeof location.pathname !== 'string' || !location.pathname) return '';
    let path = location.pathname;
    if (typeof location.search === 'string') path += location.search;
    if (typeof location.hash === 'string') path += location.hash;
    return path;
  }

  function canBorrowRoute(path) {
    if (!path) return false;
    return path === '/' || path.startsWith('/?') || path.startsWith('/search');
  }

  // Load a lazily registered route definition without hijacking the user's
  // Desktop route: only borrow from the root/search route, capture the previous
  // path and restore it only if the route is still the one we navigated to.
  function borrowDefinitionRoute(path) {
    const history = Spicetify.Platform && Spicetify.Platform.History;
    if (
      !history ||
      typeof history.push !== 'function' ||
      typeof history.replace !== 'function'
    ) {
      return { route: null, reason: 'unsupported' };
    }
    const before = readHistoryPath(history);
    if (!before) return { route: null, reason: 'unavailable' };
    if (before === path || !canBorrowRoute(before)) {
      return { route: null, reason: 'unavailable' };
    }
    try {
      history.push(path);
    } catch (error) {
      return { route: null, reason: 'unavailable' };
    }
    const after = readHistoryPath(history);
    if (after !== path) {
      if (after && after !== before) {
        try {
          history.replace(before);
        } catch (error) {
          // Best effort cleanup; never throw from a failed lazy route borrow.
        }
      }
      return { route: null, reason: 'unavailable' };
    }
    return { route: { history, before, path }, reason: '' };
  }

  function restoreBorrowedRoute(route) {
    if (!route) return;
    if (readHistoryPath(route.history) !== route.path) return;
    try {
      route.history.replace(route.before);
    } catch (error) {
      // Restoring the route is best effort; the user's current route is never touched.
    }
  }

  async function waitForDefinition(read, deadline) {
    let def = read();
    while (!def && Date.now() < deadline) {
      const wait = Math.min(100, deadline - Date.now());
      if (wait <= 0) break;
      await new Promise((resolve) => setTimeout(resolve, wait));
      def = read();
    }
    return def;
  }

  function normalizeAlbumType(value) {
    if (typeof value !== 'string') return '';
    const type = value.trim().toUpperCase();
    return ['ALBUM', 'EP', 'SINGLE', 'COMPILATION', 'AUDIOBOOK'].includes(type) ? type : '';
  }

  function normalizeReleaseDate(value) {
    if (typeof value !== 'string') return '';
    const raw = value.trim();
    if (!raw || raw.length > 40) return '';
    const match = /^(\d{4})(?:-(\d{2}))?(?:-(\d{2}))?(?:T.*)?$/.exec(raw);
    if (!match) return '';
    const year = Number(match[1]);
    if (!Number.isInteger(year) || year < 1000 || year > 2999) return '';
    return match[2] ? (match[3] ? `${match[1]}-${match[2]}-${match[3]}` : `${match[1]}-${match[2]}`) : match[1];
  }

  function normalizeReleaseYear(value, releaseDate) {
    const year = Number(value);
    if (Number.isInteger(year) && year >= 1000 && year <= 2999) return year;
    const match = /^(\d{4})/.exec(releaseDate || '');
    if (!match) return 0;
    const parsed = Number(match[1]);
    return parsed >= 1000 && parsed <= 2999 ? parsed : 0;
  }

  function detailArtists(items) {
    const out = [];
    if (!Array.isArray(items)) return out;
    for (const entry of items) {
      if (out.length >= 8) break;
      const name = boundedText(
        (entry && entry.profile && entry.profile.name) || (entry && entry.name) || '',
        256,
      );
      if (!name) continue;
      const item = { name };
      const uri = entry && typeof entry.uri === 'string' ? entry.uri.trim() : '';
      if (uri.length <= 180 && ARTIST_URI_RE.test(uri)) item.uri = uri;
      const image =
        imageFromValue(entry && entry.visuals && entry.visuals.avatarImage) ||
        imageFromValue(entry && entry.images) ||
        imageFromValue(entry && entry.visuals);
      if (image) item.image = image;
      out.push(item);
    }
    return out;
  }

  function detailTrackArtists(track) {
    // The pinned getTrack definition returns firstArtist/otherArtists connection
    // objects (profile.name), while album tracks and older shapes use artists.
    function names(field) {
      const entries = Array.isArray(field) ? field : Array.isArray(field?.items) ? field.items : [field];
      return entries.slice(0, 8).map(a => boundedText(a?.profile?.name || a?.name || '', 256)).filter(Boolean);
    }
    const primary = names(track.firstArtist);
    if (!primary.length) {
      const fallback = names(track.artists);
      if (fallback.length) return fallback;
    }
    return primary.concat(names(track.otherArtists)).slice(0, 8);
  }

  function detailTrack(track, albumFallbackName, albumFallbackImage) {
    if (!track || typeof track !== 'object') return null;
    const uri = typeof track.uri === 'string' ? track.uri.trim() : '';
    if (uri.length > 180 || !TRACK_URI_RE.test(uri)) return null;
    const name = boundedText(track.name, 512);
    if (!name) return null;
    const album = track.albumOfTrack || track.album || {};
    const duration = track.duration || {};
    const artists = detailTrackArtists(track);
    const rawDuration =
      Number(duration.totalMilliseconds) || Number(duration.milliseconds) || Number(track.durationMs) || 0;
    const durationMs =
      Number.isFinite(rawDuration) && rawDuration > 0 && rawDuration <= 86_400_000
        ? Math.floor(rawDuration)
        : 0;
    const albumName = boundedText(album.name, 512) || albumFallbackName || '';
    const image =
      imageFromValue(album.coverArt) ||
      imageFromValue(album.images) ||
      imageFromValue(track.visualIdentity) ||
      imageFromValue(track.images) ||
      imageFromValue(track.coverArt) ||
      albumFallbackImage ||
      '';
    const item = {
      uri,
      name,
      artists,
      album: albumName,
      durationMs,
      image,
    };
    if (track.playability && track.playability.playable === false) item.playable = false;
    return item;
  }

  function detailAlbumCard(raw, fallbackArtistName) {
    if (!raw || typeof raw !== 'object') return null;
    const uri = typeof raw.uri === 'string' ? raw.uri.trim() : '';
    if (uri.length > 180 || !ALBUM_URI_RE.test(uri)) return null;
    const name = boundedText(raw.name, 512);
    if (!name) return null;
    const image =
      imageFromValue(raw.coverArt) ||
      imageFromValue(raw.visualIdentity && raw.visualIdentity.squareCoverImage) ||
      imageFromValue(raw.visualIdentity) ||
      imageFromValue(raw.images);
    const releaseDate = normalizeReleaseDate(raw.date && raw.date.isoString);
    const year = normalizeReleaseYear(raw.date && raw.date.year, releaseDate);
    const albumType = normalizeAlbumType(raw.type || raw.albumType);
    const artists = detailArtists(raw.artists && raw.artists.items)
      .map((artist) => artist.name)
      .slice(0, 8);
    if (!artists.length && fallbackArtistName) artists.push(fallbackArtistName);
    const album = { uri, name, artists, image };
    if (year) album.year = year;
    if (albumType) album.albumType = albumType;
    return album;
  }

  function flattenReleaseItems(items) {
    if (!Array.isArray(items)) return [];
    const out = [];
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      if (item.releases && Array.isArray(item.releases.items)) {
        const release = item.releases.items.find((entry) => entry && typeof entry === 'object');
        if (release) out.push(release);
      } else {
        out.push(item);
      }
    }
    return out;
  }

  function sectionItems(value) {
    if (!value) return [];
    if (Array.isArray(value)) return value;
    if (typeof value !== 'object') return [];
    if (Array.isArray(value.items)) return value.items;
    if (Array.isArray(value.edges)) {
      return value.edges.map((edge) => edge && edge.node).filter(Boolean);
    }
    return [];
  }

  function artistExtraSectionEntry(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const source =
      raw.track && typeof raw.track === 'object'
        ? raw.track
        : raw.data && typeof raw.data === 'object'
          ? raw.data
          : raw;
    const uri = typeof source.uri === 'string' ? source.uri.trim() : '';
    if (uri.length > 180) return null;
    if (TRACK_URI_RE.test(uri)) {
      const track = detailTrack(source, '', '');
      return track ? { kind: 'tracks', item: track } : null;
    }
    if (ALBUM_URI_RE.test(uri)) {
      const album = detailAlbumCard(source, '');
      return album ? { kind: 'albums', item: album } : null;
    }
    if (ARTIST_URI_RE.test(uri)) {
      const artist = detailRelatedArtist(source);
      return artist ? { kind: 'artists', item: artist } : null;
    }
    if (PLAYLIST_URI_RE.test(uri)) {
      const playlist = topPlaylist(source, null);
      if (!playlist.name) playlist.name = boundedText(source.name, 512);
      return playlist.name ? { kind: 'playlists', item: playlist } : null;
    }
    return null;
  }

  function artistExtraSections(data) {
    const sections = [];
    const sources = [data, data && data.discography].filter(
      (source) => source && typeof source === 'object',
    );
    for (const spec of ARTIST_EXTRA_SECTION_SPECS) {
      const grouped = { tracks: [], albums: [], artists: [], playlists: [] };
      const seen = new Set();
      let total = 0;
      for (const source of sources) {
        for (const key of spec.keys) {
          for (const raw of sectionItems(source[key])) {
            if (total >= ARTIST_EXTRA_SECTION_LIMIT) break;
            const entry = artistExtraSectionEntry(raw);
            if (!entry) continue;
            const identity = entry.kind + ':' + (entry.item.uri || '');
            if (seen.has(identity)) continue;
            seen.add(identity);
            grouped[entry.kind].push(entry.item);
            total += 1;
          }
        }
      }
      if (!total) continue;
      const section = { title: spec.title };
      for (const kind of ['tracks', 'albums', 'artists', 'playlists']) {
        if (grouped[kind].length) section[kind] = grouped[kind];
      }
      sections.push(section);
    }
    return sections;
  }

  function detailRelatedArtist(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const uri = typeof raw.uri === 'string' ? raw.uri.trim() : '';
    if (uri.length > 180 || !ARTIST_URI_RE.test(uri)) return null;
    const name = boundedText((raw.profile && raw.profile.name) || raw.name, 256);
    if (!name) return null;
    const image =
      imageFromValue(raw.visuals && raw.visuals.avatarImage) ||
      imageFromValue(raw.images) ||
      imageFromValue(raw.visuals);
    return { uri, name, image };
  }

  function presetTopTrack(presets, uri) {
    const preset = presets.get(uri);
    return preset && preset.name && preset.playable !== false ? preset : null;
  }

  async function resolveDetailTrackMetadata(trackDef, uris, presets, deadline, op) {
    const results = new Array(uris.length).fill(null);
    if (!uris.length) return { tracks: [], degraded: false };
    const hydrateDeadline = Math.min(deadline, Date.now() + TOP_TRACK_HYDRATION_BUDGET_MS);
    const isStopped = () => Boolean(op && op.stopped);
    if (!trackDef || typeof Spicetify.GraphQL.Request !== 'function') {
      const tracks = [];
      let missing = 0;
      for (const uri of uris) {
        const preset = presetTopTrack(presets, uri);
        if (preset) tracks.push(preset);
        else missing += 1;
      }
      return { tracks, degraded: missing > 0 };
    }
    if (Date.now() >= hydrateDeadline || isStopped()) {
      const tracks = [];
      let missing = 0;
      for (const uri of uris) {
        const preset = presetTopTrack(presets, uri);
        if (preset) tracks.push(preset);
        else missing += 1;
      }
      return { tracks, degraded: missing > 0 || uris.length > 0 };
    }
    let cursor = 0;
    let stopped = false;
    let interrupted = false;
    let missing = 0;
    await new Promise((resolve) => {
      let remaining = Math.min(TOP_TRACK_CONCURRENCY, uris.length);
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        stopped = true;
        finish();
      }, Math.max(0, hydrateDeadline - Date.now()));
      const worker = async () => {
        try {
          while (!stopped && !isStopped()) {
            if (Date.now() >= hydrateDeadline) {
              stopped = true;
              return;
            }
            const index = cursor;
            cursor += 1;
            if (index >= uris.length) return;
            const lookupBudget = Math.min(TOP_TRACK_LOOKUP_TIMEOUT_MS, hydrateDeadline - Date.now());
            if (lookupBudget <= 0) {
              stopped = true;
              return;
            }
            let resolved = null;
            try {
              const response = await withTimeout(
                Spicetify.GraphQL.Request(trackDef, { uri: uris[index] }),
                lookupBudget,
                'track lookup timed out',
              );
              if (response && !(response.errors && response.errors.length)) {
                resolved = detailTrack(response.data && response.data.trackUnion, '', '');
              }
            } catch (error) {
              resolved = null;
            }
            if (stopped || isStopped()) {
              interrupted = true;
              return;
            }
            if (resolved) {
              results[index] = resolved.playable === false ? null : resolved;
              continue;
            }
            const preset = presetTopTrack(presets, uris[index]);
            if (preset) results[index] = preset;
            missing += 1;
          }
        } finally {
          remaining -= 1;
          if (remaining === 0) finish();
        }
      };
      for (let index = 0; index < Math.min(TOP_TRACK_CONCURRENCY, uris.length); index += 1) {
        worker().catch(() => {});
      }
    });
    const tracks = results.filter(
      (track) => track && typeof track.name === 'string' && track.name,
    );
    return {
      tracks,
      degraded: missing > 0 || stopped || interrupted || cursor < uris.length,
    };
  }

  async function resolveArtistTopTracks(g, uri, deadline, op) {
    const degraded = { tracks: [], degraded: true };
    if (!g || !g.Definitions || typeof g.Request !== 'function') return degraded;
    if (!ARTIST_URI_RE.test(uri)) return degraded;
    const isStopped = () => Boolean(op && op.stopped);
    const listDef = g.Definitions.getArtistNameAndTracks;
    if (!listDef || isStopped()) return degraded;
    const timeout = Math.min(TOP_TRACK_LIST_TIMEOUT_MS, remainingMs(deadline));
    if (timeout <= 0) return degraded;
    let response;
    try {
      response = await withTimeout(
        g.Request(listDef, { uri, offset: 0, limit: TOP_TRACK_LIMIT }),
        timeout,
        'top tracks timed out',
      );
    } catch (error) {
      return degraded;
    }
    if (!response || (response.errors && response.errors.length)) return degraded;
    if (isStopped()) return degraded;
    const rawItems =
      response.data &&
      response.data.artistUnion &&
      response.data.artistUnion.discography &&
      response.data.artistUnion.discography.topTracks &&
      response.data.artistUnion.discography.topTracks.items;
    if (!Array.isArray(rawItems)) return degraded;
    if (!rawItems.length) return { tracks: [], degraded: false };
    const uris = [];
    const presets = new Map();
    let dropped = false;
    for (const entry of rawItems) {
      if (uris.length >= TOP_TRACK_LIMIT) break;
      const track = entry && entry.track;
      const trackUri = track && typeof track.uri === 'string' ? track.uri.trim() : '';
      if (!track || trackUri.length > 180 || !TRACK_URI_RE.test(trackUri)) {
        dropped = true;
        continue;
      }
      if (presets.has(trackUri)) continue;
      uris.push(trackUri);
      presets.set(trackUri, detailTrack(track, '', ''));
    }
    if (!uris.length) return degraded;
    const hydration = await resolveDetailTrackMetadata(
      g.Definitions.getTrack,
      uris,
      presets,
      deadline,
      op,
    );
    return {
      tracks: hydration.tracks,
      degraded: hydration.degraded || dropped,
    };
  }

  async function artist(params) {
    const uri = detailURI(params, ARTIST_URI_RE);
    const g = Spicetify.GraphQL;
    const deadline = Date.now() + ARTIST_TOTAL_BUDGET_MS;
    const unavailable = (reason) => ({
      source: 'client',
      uri,
      available: false,
      reason,
      topTracks: [],
      albums: [],
      relatedArtists: [],
    });
    if (!g || !g.Definitions || typeof g.Request !== 'function') {
      return unavailable('unsupported');
    }
    // The artist route chunk registers its persisted definition lazily. Borrow
    // the route only from a safe route, restore it if it is still ours, and
    // bound the wait within the operation's total budget.
    let overviewDef = g.Definitions.queryArtistOverview;
    if (!overviewDef) {
      const id = uri.slice('spotify:artist:'.length);
      const borrowed = borrowDefinitionRoute('/artist/' + id);
      if (!borrowed.route) return unavailable(borrowed.reason || 'unavailable');
      const waitUntil = Math.min(deadline, Date.now() + ARTIST_DEFINITION_WAIT_MS);
      try {
        overviewDef = await waitForDefinition(
          () => g.Definitions && g.Definitions.queryArtistOverview,
          waitUntil,
        );
      } finally {
        restoreBorrowedRoute(borrowed.route);
      }
    }
    if (!overviewDef) return unavailable('unavailable');
    const overviewTimeout = Math.min(ARTIST_OVERVIEW_TIMEOUT_MS, remainingMs(deadline));
    if (overviewTimeout <= 0) throw new Error('artist details are unavailable');
    const op = { stopped: false };
    const overviewPromise = withTimeout(
      g.Request(overviewDef, {
        uri,
        locale: artworkLocale(),
        preReleaseV2: false,
      }),
      overviewTimeout,
      'artist details are unavailable',
    );
    overviewPromise.catch(() => {});
    const topPromise = resolveArtistTopTracks(g, uri, deadline, op).catch(() => ({
      tracks: [],
      degraded: true,
    }));
    let response;
    try {
      response = await overviewPromise;
    } catch (error) {
      op.stopped = true;
      throw new Error('artist details are unavailable');
    }
    if (response && response.errors && response.errors.length) {
      op.stopped = true;
      throw new Error('artist details are unavailable');
    }
    const data = response && response.data && response.data.artistUnion;
    if (!data || typeof data !== 'object') {
      op.stopped = true;
      return unavailable('unavailable');
    }
    if (data.__typename === 'NotFound') {
      op.stopped = true;
      return unavailable('not_found');
    }
    if (data.__typename !== 'Artist') {
      op.stopped = true;
      return unavailable('unavailable');
    }
    const name = boundedText(data.profile && data.profile.name, 256);
    if (!name) {
      op.stopped = true;
      return unavailable('unavailable');
    }
    const image =
      imageFromValue(data.visuals && data.visuals.avatarImage) ||
      imageFromValue(data.headerImage) ||
      imageFromValue(data.visuals) ||
      imageFromValue(data.profile && data.profile.images);
    const albums = [];
    const seenAlbums = new Set();
    const pushAlbum = (raw) => {
      if (albums.length >= ARTIST_ALBUM_LIMIT) return;
      const album = detailAlbumCard(raw, name);
      if (!album || seenAlbums.has(album.uri)) return;
      seenAlbums.add(album.uri);
      albums.push(album);
    };
    const discography = data.discography || {};
    pushAlbum(discography.latest);
    for (const key of ['popularReleasesAlbums', 'albums', 'singles', 'compilations']) {
      const rawItems = flattenReleaseItems(
        discography[key] && Array.isArray(discography[key].items) ? discography[key].items : [],
      );
      for (const raw of rawItems) {
        if (albums.length >= ARTIST_ALBUM_LIMIT) break;
        pushAlbum(raw);
      }
    }
    const relatedArtists = [];
    const seenArtists = new Set();
    const relatedRaw =
      data.relatedContent &&
      data.relatedContent.relatedArtists &&
      Array.isArray(data.relatedContent.relatedArtists.items)
        ? data.relatedContent.relatedArtists.items
        : [];
    for (const raw of relatedRaw) {
      if (relatedArtists.length >= ARTIST_RELATED_LIMIT) break;
      const related = detailRelatedArtist(raw);
      if (!related || seenArtists.has(related.uri)) continue;
      seenArtists.add(related.uri);
      relatedArtists.push(related);
    }
    const topResult = await topPromise;
    const result = {
      source: 'client',
      uri,
      available: true,
      name,
      image,
      topTracks: topResult.tracks,
      albums,
      relatedArtists,
    };
    const extraSections = artistExtraSections(data);
    if (extraSections.length) result.sections = extraSections;
    if (topResult.degraded) result.topTracksDegraded = true;
    const rawListeners = Number(data.stats && data.stats.monthlyListeners);
    if (Number.isFinite(rawListeners) && rawListeners > 0 && rawListeners <= 1_000_000_000) {
      result.monthlyListeners = Math.floor(rawListeners);
    }
    return result;
  }

  async function album(params) {
    const uri = detailURI(params, ALBUM_URI_RE);
    const offset = offsetValue(params && params.offset);
    const pageLimit = limit(params && params.limit, ALBUM_PAGE_DEFAULT, ALBUM_PAGE_MAX);
    const g = Spicetify.GraphQL;
    const deadline = Date.now() + ALBUM_TOTAL_BUDGET_MS;
    const unavailable = (reason) => ({
      source: 'client',
      uri,
      available: false,
      reason,
      artists: [],
      copyrights: [],
      tracks: [],
      offset,
      limit: pageLimit,
      total: 0,
      hasMore: false,
    });
    if (!g || !g.Definitions || typeof g.Request !== 'function') {
      return unavailable('unsupported');
    }
    const readAlbumDef = () =>
      g.Definitions && (g.Definitions.getAlbum || g.Definitions.queryAlbumTracks);
    let def = readAlbumDef();
    if (!def) {
      const id = uri.slice('spotify:album:'.length);
      const borrowed = borrowDefinitionRoute('/album/' + id);
      if (!borrowed.route) return unavailable(borrowed.reason || 'unavailable');
      const waitUntil = Math.min(deadline, Date.now() + ALBUM_DEFINITION_WAIT_MS);
      try {
        def = await waitForDefinition(readAlbumDef, waitUntil);
      } finally {
        restoreBorrowedRoute(borrowed.route);
      }
    }
    if (!def) return unavailable('unavailable');
    const requestTimeout = Math.min(ALBUM_REQUEST_TIMEOUT_MS, remainingMs(deadline));
    if (requestTimeout <= 0) throw new Error('album details are unavailable');
    let response;
    try {
      response = await withTimeout(
        g.Request(def, {
          uri,
          locale: artworkLocale(),
          offset,
          limit: pageLimit,
        }),
        requestTimeout,
        'album details are unavailable',
      );
    } catch (error) {
      throw new Error('album details are unavailable');
    }
    if (response && response.errors && response.errors.length) {
      throw new Error('album details are unavailable');
    }
    const data = response && response.data && response.data.albumUnion;
    if (!data || typeof data !== 'object') return unavailable('unavailable');
    if (data.__typename === 'NotFound') return unavailable('not_found');
    if (data.__typename !== 'Album') return unavailable('unavailable');
    const name = boundedText(data.name, 512);
    if (!name) return unavailable('unavailable');
    const image =
      imageFromValue(data.coverArt) ||
      imageFromValue(data.visualIdentity && data.visualIdentity.squareCoverImage) ||
      imageFromValue(data.visualIdentity) ||
      imageFromValue(data.images);
    const artists = detailArtists(data.artists && data.artists.items);
    const releaseDate = normalizeReleaseDate(data.date && data.date.isoString);
    const year = normalizeReleaseYear(data.date && data.date.year, releaseDate);
    const albumType = normalizeAlbumType(data.type);
    const copyrights = [];
    const rawCopyrights =
      data.copyright && Array.isArray(data.copyright.items) ? data.copyright.items : [];
    for (const entry of rawCopyrights) {
      if (copyrights.length >= ALBUM_COPYRIGHT_LIMIT) break;
      const text = boundedText(entry && entry.text, 512);
      if (text) copyrights.push(text);
    }
    const tracks = [];
    const rawTracks = data.tracksV2 && Array.isArray(data.tracksV2.items) ? data.tracksV2.items : [];
    for (const entry of rawTracks) {
      if (tracks.length >= pageLimit) break;
      if (!entry || typeof entry !== 'object' || !entry.track || typeof entry.track !== 'object') {
        continue;
      }
      const track = detailTrack(entry.track, name, image);
      if (!track) continue;
      if (!track.album) track.album = name;
      if (!track.image) track.image = image;
      tracks.push(track);
    }
    const rawTotalValue = data.tracksV2 && data.tracksV2.totalCount;
    const rawTotal = Number(rawTotalValue);
    const hasTotal =
      rawTotalValue !== null &&
      rawTotalValue !== undefined &&
      rawTotalValue !== '' &&
      Number.isFinite(rawTotal) &&
      rawTotal >= 0 &&
      rawTotal <= 100000 &&
      Math.floor(rawTotal) === rawTotal;
    const total = hasTotal ? Math.floor(rawTotal) : 0;
    const pagingInfo = data.tracksV2 && data.tracksV2.pagingInfo;
    const rawNextValue = pagingInfo && pagingInfo.nextOffset;
    const hasNextValue = rawNextValue !== null && rawNextValue !== undefined && rawNextValue !== '';
    const nextOffset = hasNextValue ? Number(rawNextValue) : NaN;
    let hasMore;
    if (hasTotal) {
      hasMore = offset + pageLimit < total;
    } else if (Number.isFinite(nextOffset)) {
      hasMore = nextOffset > offset;
    } else {
      // The payload omitted both totalCount and pagingInfo; a full raw page is
      // the only honest signal that another page may exist.
      hasMore = rawTracks.length >= pageLimit;
    }
    const result = {
      source: 'client',
      uri,
      available: true,
      name,
      image,
      artists,
      copyrights,
      tracks,
      offset,
      limit: pageLimit,
      total,
      hasMore,
    };
    if (releaseDate) result.releaseDate = releaseDate;
    if (year) result.year = year;
    if (albumType) result.albumType = albumType;
    return result;
  }

  async function play(params) {
    const uri = String((params && params.uri) || '');
    if (!URI_RE.test(uri)) throw new Error('invalid uri');
    await Spicetify.Player.playUri(uri);
    return { uri };
  }

  async function queueAdd(params) {
    const uri = String((params && params.uri) || '');
    if (!URI_RE.test(uri)) throw new Error('invalid uri');
    await Spicetify.addToQueue([{ uri }]);
    return { queued: uri };
  }

  async function queueRemove(params) {
    const uri = String((params && params.uri) || '');
    if (!URI_RE.test(uri)) throw new Error('invalid uri');
    const uid = params && params.uid;
    if (
      uid !== undefined &&
      (typeof uid !== 'string' ||
        uid.length === 0 ||
        uid.length > 256 ||
        uid.trim() !== uid ||
        /[\u0000-\u001f\u007f]/.test(uid))
    ) {
      throw new Error('invalid queue item id');
    }
    const item = uid ? { uri, uid } : { uri };
    await Spicetify.removeFromQueue([item]);
    return uid ? { removed: uri, uid } : { removed: uri };
  }

  // Returns only whether the client currently has an authenticated account
  // session. Keep the client's account fields and errors inside the renderer.
  async function session() {
    const unknown = { known: false, authenticated: false };
    const api = Spicetify.Platform && Spicetify.Platform.UserAPI;
    if (!api || typeof api.getUser !== 'function') return unknown;
    try {
      const user = await api.getUser();
      if (!user) return { known: true, authenticated: false };
      if (typeof user.username === 'string' && user.username.trim()) {
        return { known: true, authenticated: true };
      }
    } catch (error) {
      return unknown;
    }
    return unknown;
  }

  function playerState() {
    let data = {};
    try {
      data = Spicetify.Platform.PlayerAPI.getState() || {};
    } catch (error) {
      data = {};
    }
    if (!data.item) data = Spicetify.Player.data || {};
    const item = data.item || {};
    const playing =
      typeof data.isPlaying === 'boolean' ? data.isPlaying : data.isPaused === false;
    return {
      uri: item.uri || '',
      name: item.name || '',
      artists: (item.artists || []).map((a) => a.name || '').filter(Boolean),
      playing: Boolean(playing),
      shuffle: Boolean(Spicetify.Player.getShuffle()),
      positionMs: Number(data.positionAsOfTimestamp) || 0,
      durationMs:
        Number(item.duration && (item.duration.totalMilliseconds || item.duration.milliseconds)) || 0,
    };
  }

  function shuffleGet() {
    return { shuffle: Boolean(Spicetify.Player.getShuffle()) };
  }

  function shuffleSet(params) {
    const value = params && (typeof params.shuffle === 'boolean' ? params.shuffle : params.enabled);
    Spicetify.Player.setShuffle(Boolean(value));
    return { shuffle: Boolean(Spicetify.Player.getShuffle()) };
  }

  function readCookie(name) {
    try {
      if (typeof document === 'undefined' || typeof document.cookie !== 'string') return '';
      for (const raw of document.cookie.split(';')) {
        const part = raw.trim();
        const prefix = name + '=';
        if (part.startsWith(prefix)) return decodeURIComponent(part.slice(prefix.length));
      }
    } catch (error) {
      // Cookies are optional; send an empty tracking value instead.
    }
    return '';
  }

  function homeFacet() {
    try {
      if (typeof window === 'undefined' || !window.location) return '';
      const search = typeof window.location.search === 'string' ? window.location.search : '';
      return boundedText(new URLSearchParams(search).get('facet') || '', 128);
    } catch (error) {
      return '';
    }
  }

  function homeFailureStatus(value) {
    const status = Number(value);
    return Number.isInteger(status) && status >= 400 && status <= 599 ? status : 0;
  }

  function homeFailureCategory(error, status) {
    const name = error && typeof error.name === 'string' ? error.name : '';
    if (name === 'AbortError' || name === 'TimeoutError' || status === 408 || status === 504) {
      return 'timeout';
    }
    if (status === 401 || status === 403) return 'auth_failed';
    if (status === 429) return 'rate_limited';
    if (status >= 500) return 'server_error';
    if (status >= 400) return 'client_error';
    return 'request_failed';
  }

  function boundedText(value, max) {
    if (typeof value !== 'string') return '';
    return value
      .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, max);
  }

  function homeLabel(value, max = 160) {
    if (typeof value === 'string') return boundedText(value, max);
    if (!value || typeof value !== 'object') return '';
    for (const key of ['transformedLabel', 'text', 'label', 'translation', 'title']) {
      if (typeof value[key] === 'string') {
        const text = boundedText(value[key], max);
        if (text) return text;
      }
    }
    return '';
  }

  function homeArtists(data) {
    const items = data && data.artists && Array.isArray(data.artists.items) ? data.artists.items : [];
    const out = [];
    for (const artist of items) {
      if (out.length >= 8) break;
      const name =
        (artist && artist.profile && artist.profile.name) ||
        (artist && artist.data && artist.data.profile && artist.data.profile.name) ||
        (artist && artist.name) ||
        '';
      const text = boundedText(name, 256);
      if (text) out.push(text);
    }
    return out;
  }

  function homeImage(kind, data) {
    if (kind === 'artist') {
      return (
        imageFromValue(data.visuals && data.visuals.avatarImage) ||
        imageFromValue(data.visualIdentity) ||
        imageFromValue(data.images) ||
        imageFromValue(data.profile) ||
        imageFromValue(data.avatar)
      );
    }
    if (kind === 'playlist') {
      return (
        imageFromValue(data.images && data.images.items) ||
        imageFromValue(data.images) ||
        imageFromValue(data.visualIdentity) ||
        imageFromValue(data.coverArt)
      );
    }
    if (kind === 'track') {
      return (
        imageFromValue(data.albumOfTrack && data.albumOfTrack.coverArt) ||
        imageFromValue(data.albumOfTrack) ||
        imageFromValue(data.visualIdentity) ||
        imageFromValue(data.images)
      );
    }
    return (
      imageFromValue(data.coverArt) ||
      imageFromValue(data.visualIdentity) ||
      imageFromValue(data.images)
    );
  }

  function homeItem(entry) {
    const content = entry && entry.content;
    if (!content || typeof content !== 'object') return null;
    const data = content.data;
    if (!data || typeof data !== 'object') return null;
    let kind = '';
    switch (data.__typename) {
      case 'Playlist':
        kind = 'playlist';
        break;
      case 'Album':
        kind = 'album';
        break;
      case 'Artist':
        kind = 'artist';
        break;
      case 'Track':
        kind = 'track';
        break;
      case 'Episode':
        kind = 'episode';
        break;
      default:
        return null;
    }
    const uri = typeof data.uri === 'string' ? data.uri.trim() : '';
    if (!uri || uri.length > 180 || !HOME_ITEM_URI_RE[kind].test(uri)) return null;
    const rawName =
      kind === 'artist' ? (data.profile && data.profile.name) || data.name : data.name;
    const name = boundedText(rawName, 512);
    if (!name) return null;
    if (data.playability && data.playability.playable === false) return null;
    const item = {
      kind,
      uri,
      name,
      image: homeImage(kind, data),
    };
    const artists = homeArtists(data);
    if (artists.length) item.artists = artists;
    if (kind === 'track' || kind === 'episode') {
      const album = boundedText(
        (data.albumOfTrack && data.albumOfTrack.name) || (typeof data.album === 'string' ? data.album : ''),
        512,
      );
      if (album) item.album = album;
      const duration = data.duration || {};
      const durationMs =
        Number(duration.totalMilliseconds) || Number(duration.milliseconds) || Number(data.durationMs) || 0;
      if (durationMs > 0 && durationMs <= 86_400_000) item.durationMs = Math.floor(durationMs);
    }
    if (kind === 'playlist') {
      const ownerData = data.ownerV2 && data.ownerV2.data;
      const owner =
        ownerData && ownerData.__typename === 'User' ? boundedText(ownerData.name, 256) : '';
      if (owner) item.owner = owner;
      const content = data.content;
      const total =
        content && content.__typename === 'PlaylistItemsPage'
          ? Number(content.totalCount)
          : Number(data.attributes && data.attributes.trackCount) || 0;
      if (Number.isFinite(total) && total > 0 && total <= 100000) {
        item.tracks = Math.floor(total);
      }
    }
    return item;
  }

  function homeSection(section) {
    if (!section || typeof section !== 'object') return null;
    const data = section.data;
    if (!data || typeof data !== 'object') return null;
    if (!HOME_SECTION_TYPES.has(String(data.__typename || ''))) return null;
    const title =
      homeLabel(data.title) ||
      homeLabel(section.title) ||
      homeLabel(data.headerEntity && data.headerEntity.title);
    if (!title) return null;
    const rawItems =
      section.sectionItems && Array.isArray(section.sectionItems.items)
        ? section.sectionItems.items
        : [];
    const items = [];
    const seen = new Set();
    for (const entry of rawItems) {
      if (items.length >= HOME_MAX_ITEMS) break;
      const item = homeItem(entry);
      if (!item || seen.has(item.kind + ':' + item.uri)) continue;
      seen.add(item.kind + ':' + item.uri);
      items.push(item);
    }
    if (!items.length) return null;
    return { title, items };
  }

  // The pinned client's root Home feed uses the persisted "home" definition
  // with these exact variables (homeEndUserIntegration is an enum string, not
  // a boolean). Results are normalized to playable shelf cards; only the
  // client-owned definition is called and no raw GraphQL payload leaves here.
  async function home(params) {
    const g = Spicetify.GraphQL;
    if (!g || !g.Definitions || !g.Definitions.home || typeof g.Request !== 'function') {
      return {
        unsupported: true,
        hasGraphQL: Boolean(g),
      };
    }
    const vars = {
      homeEndUserIntegration: 'INTEGRATION_DESKTOP',
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
      sp_t: readCookie('sp_t') || '',
      facet: homeFacet(),
      sectionItemsLimit: limit(params && params.limit, 10, 20),
      includeEpisodeContentRatingsV2: false,
    };
    try {
      const response = await g.Request(g.Definitions.home, vars);
      if (response && response.errors && response.errors.length) {
        // Never forward raw GraphQL diagnostics: they can echo variables
        // (including sp_t cookies) or endpoint details into logs.
        return {
          definition: 'home',
          error: 'graphql_error',
        };
      }
      const root = (response && response.data) || {};
      const rawSections =
        root.home &&
        root.home.sectionContainer &&
        root.home.sectionContainer.sections &&
        Array.isArray(root.home.sectionContainer.sections.items)
          ? root.home.sectionContainer.sections.items
          : [];
      const sections = [];
      for (const raw of rawSections) {
        if (sections.length >= HOME_MAX_SECTIONS) break;
        const section = homeSection(raw);
        if (section) sections.push(section);
      }
      return { definition: 'home', source: 'client', sections };
    } catch (error) {
      const status = homeFailureStatus(error && (error.status || (error.response && error.response.status)));
      return {
        definition: 'home',
        error: homeFailureCategory(error, status),
        status,
      };
    }
  }

  async function dailyMixes(params) {
    const g = Spicetify.GraphQL;
    const def = g && g.Definitions && g.Definitions.browsePage;
    if (!def || typeof g.Request !== 'function') {
      return { unsupported: true };
    }
    const vars = {
      uri: String((params && params.uri) || 'spotify:home'),
      limit: limit(params && params.limit, 10),
    };
    try {
      const response = await g.Request(def, vars);
      if (response && response.errors && response.errors.length) {
        return {
          definition: 'browsePage',
          error: String(response.errors[0].message || '').slice(0, 200),
        };
      }
      const body = (response && response.data) || {};
      const sections = (body.browse && body.browse.sections) || (body.browsePage && body.browsePage.sections) || [];
      return {
        definition: 'browsePage',
        sections: sections.slice(0, 20).map((section) => ({
          uri: section.uri || '',
          title: String((section.data && section.data.title) || section.title || '').slice(0, 160),
        })),
      };
    } catch (error) {
      return {
        definition: 'browsePage',
        error: String(error && error.message ? error.message : error).slice(0, 300),
      };
    }
  }

  async function execute(cmd) {
    const params = cmd.params || {};
    switch (cmd.op) {
      case 'search':
        return search(params);
      case 'play':
        return play(params);
      case 'liked':
        return liked(params);
      case 'trackLiked':
        return trackLiked(params);
      case 'setTrackLiked':
        return setTrackLiked(params);
      case 'lyrics':
        return lyrics(params);
      case 'playlists':
        return playlists(params);
      case 'playlistTracks':
        return playlistTracks(params);
      case 'recent':
        return recent(params);
      case 'history':
        return history(params);
      case 'queueList':
        return queueList();
      case 'queueAdd':
        return queueAdd(params);
      case 'queueRemove':
        return queueRemove(params);
      case 'getShuffle':
        return shuffleGet();
      case 'setShuffle':
        return shuffleSet(params);
      case 'playerState':
        return playerState();
      case 'session':
        return session();
      case 'home':
        return home(params);
      case 'artist':
        return artist(params);
      case 'album':
        return album(params);
      case 'dailyMixes':
        return dailyMixes(params);
      default:
        throw new Error('operation not allowed');
    }
  }

  async function fetchWithTimeout(url, options, ms) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ms);
    try {
      return await fetch(url, { ...options, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  function withTimeout(promise, ms, message) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(message)), ms);
      promise.then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error) => {
          clearTimeout(timer);
          reject(error);
        },
      );
    });
  }

  async function post(path, body) {
    return fetchWithTimeout(
      BASE + path,
      {
        method: 'POST',
        headers: { Authorization: AUTH, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        credentials: 'omit',
        cache: 'no-store',
      },
      5000,
    );
  }

  function report(event) {
    post('/ext/event', { event, state: playerState() }).catch(() => {});
  }

  // Spotify rejects bursts with 429 + Retry-After. Platform errors vary in
  // shape, so collect the common fields and fall back to the message text.
  function errorDetails(error) {
    const message = String(error && error.message ? error.message : error).slice(0, 240);
    const response = error && error.response;
    const headers = (response && response.headers) || (error && error.headers) || {};
    const header = (name) => {
      if (!headers) return '';
      if (typeof headers.get === 'function') return headers.get(name) || '';
      return headers[name] || headers[name.toLowerCase()] || '';
    };
    let status = error && (error.status || (response && response.status));
    let retryAfter = error && (error.retryAfter || error['retry-after']) || header('retry-after');
    if (!status && /(^|\D)429(\D|$)|rate limit/i.test(message)) status = 429;
    if (!retryAfter) {
      const match = /retry[- ]after\D*(\d+)/i.exec(message);
      if (match) retryAfter = match[1];
    }
    return {
      message,
      status: Number(status) || 0,
      retryAfter: retryAfter ? String(retryAfter).slice(0, 32) : '',
    };
  }

  async function poll() {
    if (busy) return;
    busy = true;
    try {
      const res = await fetchWithTimeout(
        BASE + '/ext/next',
        {
          headers: { Authorization: AUTH },
          credentials: 'omit',
          cache: 'no-store',
        },
        5000,
      );
      if (res.status === 200) {
        const cmd = await res.json();
        let payload;
        try {
          payload = { id: cmd.id, ok: true, data: await withTimeout(execute(cmd), 7000, 'operation timed out') };
        } catch (error) {
          const details = errorDetails(error);
          payload = {
            id: cmd.id,
            ok: false,
            error: details.message,
            status: details.status,
            retryAfter: details.retryAfter,
          };
        }
        await post('/ext/result', payload);
      }
    } catch (error) {
      // The bridge may not be up yet; retry without touching the player.
    } finally {
      busy = false;
      setTimeout(poll, 400);
    }
  }

  if (typeof module !== 'undefined' && module && module.exports) {
    module.exports = {
      normalizeImageUrl,
      imageFromValue,
      listImage,
      pickImage,
      platformTrack,
      liked,
      trackLiked,
      setTrackLiked,
      lyrics,
      lyricsLimits: Object.freeze({
        maxLines: LYRICS_MAX_LINES,
        maxTextChars: LYRICS_MAX_TEXT_CHARS,
        maxTimeMs: LYRICS_MAX_TIME_MS,
        maxTextBytes: LYRICS_MAX_TEXT_BYTES,
      }),
      playlists,
      playlistTracks,
      recent,
      history,
      queueList,
      search,
      home,
      artist,
      album,
      execute,
      errorDetails,
      detailLimits: Object.freeze({
        topTrackLimit: TOP_TRACK_LIMIT,
        topTrackConcurrency: TOP_TRACK_CONCURRENCY,
        topTrackLookupTimeoutMs: TOP_TRACK_LOOKUP_TIMEOUT_MS,
        topTrackListTimeoutMs: TOP_TRACK_LIST_TIMEOUT_MS,
        topTrackHydrationBudgetMs: TOP_TRACK_HYDRATION_BUDGET_MS,
        artistDefinitionWaitMs: ARTIST_DEFINITION_WAIT_MS,
        artistOverviewTimeoutMs: ARTIST_OVERVIEW_TIMEOUT_MS,
        artistTotalBudgetMs: ARTIST_TOTAL_BUDGET_MS,
        albumDefinitionWaitMs: ALBUM_DEFINITION_WAIT_MS,
        albumRequestTimeoutMs: ALBUM_REQUEST_TIMEOUT_MS,
        albumTotalBudgetMs: ALBUM_TOTAL_BUDGET_MS,
        artistAlbumLimit: ARTIST_ALBUM_LIMIT,
        artistRelatedLimit: ARTIST_RELATED_LIMIT,
        albumPageDefault: ALBUM_PAGE_DEFAULT,
        albumPageMax: ALBUM_PAGE_MAX,
        albumCopyrightLimit: ALBUM_COPYRIGHT_LIMIT,
      }),
      artworkLimits: Object.freeze({
        maxLookups: ARTWORK_MAX_LOOKUPS,
        concurrency: ARTWORK_CONCURRENCY,
        timeoutMs: ARTWORK_TIMEOUT_MS,
        cacheMax: ARTWORK_CACHE_MAX,
      }),
    };
    return;
  }

  try {
    Spicetify.Player.addEventListener('songchange', () => report('songchange'));
    Spicetify.Player.addEventListener('onplaypause', () => report('onplaypause'));
  } catch (error) {
    // Event names vary by client version; polling still works.
  }
  poll();
})();
