// Unit tests for deploy/spicetify/remote-bridge.js. Run with:
//   node --test deploy/spicetify/remote-bridge.test.js
//
// The extension is evaluated in a small VM so its normalized outputs and
// allowlisted fallback calls can be checked without a Spotify client.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, 'remote-bridge.js'), 'utf8');

// Values returned from the VM use the VM realm's prototypes; round-trip them
// so node:assert's strict deep equality compares plain data.
function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function loadBridge(spicetify, extra = {}) {
  const sandbox = {
    window: { Spicetify: spicetify, location: extra.location || { search: '' } },
    document: extra.document || { cookie: '' },
    setTimeout,
    clearTimeout,
    AbortController,
    URLSearchParams,
    fetch: async () => {
      throw new Error('unexpected network request');
    },
    console,
    module: { exports: {} },
  };
  sandbox.exports = sandbox.module.exports;
  vm.runInNewContext(source, sandbox, { filename: 'remote-bridge.js' });
  return sandbox.module.exports;
}

function makeScenario(overrides = {}, extra = {}) {
  const sp = {
    Platform: {
      LibraryAPI: { getTracks: async () => ({ items: [] }) },
      RootlistAPI: { getContents: async () => ({ items: [] }) },
      PlayHistoryAPI: { getContents: async () => ({ items: [] }) },
      PlayerAPI: { getQueue: async () => ({ current: null, queued: [], nextUp: [] }) },
      PlaylistAPI: {
        getMetadata: async () => ({ images: [] }),
        getContents: async () => ({ items: [], totalLength: 0 }),
      },
    },
    GraphQL: {
      Definitions: {},
      Request: async () => ({ data: {} }),
    },
    Locale: { getLocale: () => 'en' },
    Player: {
      playUri: async () => {},
      addEventListener: () => {},
      getShuffle: () => false,
      setShuffle: () => {},
    },
    addToQueue: async () => {},
    removeFromQueue: async () => {},
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      sp[key] &&
      typeof sp[key] === 'object' &&
      !Array.isArray(sp[key])
    ) {
      Object.assign(sp[key], value);
    } else {
      sp[key] = value;
    }
  }
  return { sp, bridge: loadBridge(sp, extra) };
}

test('normalizes storage image URIs and extracts alternate image shapes', () => {
  const { bridge } = makeScenario();

  assert.equal(
    bridge.normalizeImageUrl('https://i.scdn.co/image/abc'),
    'https://i.scdn.co/image/abc',
  );
  assert.equal(
    bridge.normalizeImageUrl('spotify:image:ab67616d0000b273deadbeef'),
    'https://i.scdn.co/image/ab67616d0000b273deadbeef',
  );
  assert.equal(
    bridge.normalizeImageUrl('spotify:image:ab67616d0000b273deadbeef:large'),
    'https://i.scdn.co/image/ab67616d0000b273deadbeef',
  );
  assert.equal(
    bridge.normalizeImageUrl('spotify:mosaic:abc123'),
    'https://mosaic.scdn.co/300/abc123',
  );
  assert.equal(
    bridge.normalizeImageUrl('spotify:mosaic:abc:def'),
    'https://mosaic.scdn.co/300/abcdef',
  );

  for (const unsafe of [
    'http://i.scdn.co/image/abc',
    'file:///etc/passwd',
    'data:image/png;base64,AAAA',
    'spotify:image:',
    'spotify:image:../evil',
    'spotify:image:abc:../evil',
    'spotify:mosaic:',
    'spotify:mosaic:abc?x=1',
    'spotify:mosaic:abc/def',
    '',
    null,
    { url: 'spotify:image:abc' },
  ]) {
    assert.equal(bridge.normalizeImageUrl(unsafe), '', `expected reject for ${String(unsafe)}`);
  }

  assert.equal(
    bridge.imageFromValue([{ url: 'spotify:image:imgArray' }]),
    'https://i.scdn.co/image/imgArray',
  );
  assert.equal(
    bridge.imageFromValue({ sources: [{ url: 'https://i.scdn.co/image/source' }] }),
    'https://i.scdn.co/image/source',
  );
  assert.equal(
    bridge.imageFromValue({ covers: { standardLink: 'spotify:image:imgCover' } }),
    'https://i.scdn.co/image/imgCover',
  );
  assert.equal(
    bridge.imageFromValue({
      visualIdentity: {
        squareCoverImage: { instances: [{ url: 'spotify:mosaic:ab:cd' }] },
      },
    }),
    'https://mosaic.scdn.co/300/abcd',
  );
  assert.equal(
    bridge.imageFromValue({ metadata: { image_url: 'spotify:image:imgMeta' } }),
    'https://i.scdn.co/image/imgMeta',
  );

  const cyclic = {};
  cyclic.images = [cyclic];
  assert.equal(bridge.imageFromValue(cyclic), '');
});

test('liked tracks convert inline images and fetch bounded album/track fallbacks', async () => {
  const requests = [];
  const { bridge } = makeScenario({
    Platform: {
      LibraryAPI: {
        getTracks: async () => ({
          items: [
            {
              type: 'track',
              uri: 'spotify:track:inline',
              name: 'Inline',
              duration: { totalMilliseconds: 1000 },
              album: {
                uri: 'spotify:album:inlineAlbum',
                name: 'Inline Album',
                images: [{ url: 'spotify:image:imgInline' }],
              },
              artists: [{ name: 'Artist 1' }],
            },
            {
              type: 'track',
              uri: 'spotify:track:albumFallback1',
              name: 'Album Fallback One',
              duration: { milliseconds: 2000 },
              album: {
                uri: 'spotify:album:albumOne',
                name: 'Album One',
                images: [],
                covers: { standardLink: 'spotify:image:imgCoverShape' },
              },
              artists: [{ name: 'Artist 2' }],
            },
            {
              type: 'track',
              uri: 'spotify:track:albumFallback2',
              name: 'Album Fallback Two',
              duration: { totalMilliseconds: 3000 },
              album: { uri: 'spotify:album:albumOne', name: 'Album One', images: [] },
              artists: [{ name: 'Artist 3' }],
            },
            {
              type: 'track',
              uri: 'spotify:track:trackFallback',
              name: 'Track Fallback',
              duration: { totalMilliseconds: 4000 },
              album: { name: 'No Album URI', images: [] },
              artists: [{ name: 'Artist 4' }],
            },
            {
              type: 'track',
              uri: 'spotify:track:unsafeAlbumUri',
              name: 'Unsafe Album URI',
              duration: { totalMilliseconds: 5000 },
              album: { uri: 'https://evil.example/album', name: 'Bad', images: [] },
              artists: [{ name: 'Artist 5' }],
            },
          ],
        }),
      },
    },
    GraphQL: {
      Definitions: {
        getAlbum: { name: 'getAlbum' },
        getTrack: { name: 'getTrack' },
      },
      Request: async (def, vars) => {
        requests.push({ def, vars });
        if (def.name === 'getAlbum' && vars.uri === 'spotify:album:albumOne') {
          return {
            data: {
              albumUnion: {
                coverArt: { sources: [{ url: 'spotify:image:imgAlbumOne' }] },
              },
            },
          };
        }
        if (def.name === 'getTrack' && vars.uri === 'spotify:track:trackFallback') {
          return {
            data: {
              trackUnion: {
                albumOfTrack: { uri: 'spotify:album:trackAlbum' },
              },
            },
          };
        }
        if (def.name === 'getAlbum' && vars.uri === 'spotify:album:trackAlbum') {
          return {
            data: {
              albumUnion: {
                coverArt: { sources: [{ url: 'https://i.scdn.co/image/trackAlbumCover' }] },
              },
            },
          };
        }
        return { data: {} };
      },
    },
  });

  const result = await bridge.liked({ limit: 10 });
  assert.equal(result.source, 'client');
  assert.equal(result.items.length, 5);
  assert.deepEqual(
    plain(result.items.map((item) => item.image)),
    [
      'https://i.scdn.co/image/imgInline',
      'https://i.scdn.co/image/imgCoverShape',
      'https://i.scdn.co/image/imgAlbumOne',
      'https://i.scdn.co/image/trackAlbumCover',
      '',
    ],
  );
  assert.equal(result.items[0].album, 'Inline Album');
  assert.equal(result.items[0].durationMs, 1000);
  assert.equal(result.items[1].durationMs, 2000);

  // albumOne is deduplicated/cached; unsafe album URI is never passed through.
  const albumCalls = requests.filter((entry) => entry.def.name === 'getAlbum').map((entry) => entry.vars.uri);
  assert.deepEqual(albumCalls.sort(), [
    'spotify:album:albumOne',
    'spotify:album:trackAlbum',
  ]);
  const trackCalls = requests.filter((entry) => entry.def.name === 'getTrack').map((entry) => entry.vars.uri);
  assert.deepEqual(trackCalls.sort(), [
    'spotify:track:trackFallback',
    'spotify:track:unsafeAlbumUri',
  ]);
  for (const request of requests) {
    assert.notEqual(request.vars.uri, 'https://evil.example/album');
    if (request.def.name === 'getAlbum') {
      assert.equal(request.vars.offset, 0);
      assert.equal(request.vars.limit, 1);
      assert.equal(request.vars.locale, 'en');
    }
  }
});

test('playlists convert image IDs and mosaics and fall back via PlaylistAPI metadata', async () => {
  const metadataCalls = [];
  const { bridge } = makeScenario({
    Platform: {
      RootlistAPI: {
        getContents: async () => ({
          items: [
            {
              type: 'folder',
              uri: 'spotify:folder:ignored',
              name: 'Folder',
              items: [
                {
                  type: 'playlist',
                  uri: 'spotify:playlist:p1',
                  name: 'Playlist 1',
                  owner: { name: 'Owner 1' },
                  totalLength: 10,
                  images: [{ url: 'spotify:image:imgPlaylist1' }],
                },
                {
                  type: 'playlist',
                  uri: 'spotify:playlist:p2',
                  name: 'Playlist 2',
                  owner: { displayName: 'Owner 2' },
                  totalLength: 20,
                  images: [{ url: 'spotify:mosaic:ab:cd' }],
                },
              ],
            },
            {
              type: 'playlist',
              uri: 'spotify:playlist:p3',
              name: 'Playlist 3',
              images: [],
            },
            {
              type: 'playlist',
              uri: 'spotify:playlist:p4',
              name: 'Playlist 4',
              images: null,
            },
            {
              type: 'playlist',
              uri: 'spotify:playlist:p5',
              name: 'Playlist 5',
              images: { sources: [{ url: 'https://i.scdn.co/image/playlist5' }] },
            },
          ],
        }),
      },
      PlaylistAPI: {
        getMetadata: async (uri) => {
          metadataCalls.push(uri);
          if (uri === 'spotify:playlist:p3') {
            return { images: [{ url: 'spotify:image:imgPlaylist3' }] };
          }
          return { images: [] };
        },
      },
    },
  });

  const result = await bridge.playlists({ limit: 50 });
  assert.deepEqual(
    plain(result.items.map((item) => item.image)),
    [
      'https://i.scdn.co/image/imgPlaylist1',
      'https://mosaic.scdn.co/300/abcd',
      'https://i.scdn.co/image/imgPlaylist3',
      '',
      'https://i.scdn.co/image/playlist5',
    ],
  );
  assert.equal(result.items[0].owner, 'Owner 1');
  assert.equal(result.items[1].owner, 'Owner 2');
  assert.equal(result.items[0].tracks, 10);
  assert.deepEqual(metadataCalls.sort(), ['spotify:playlist:p3', 'spotify:playlist:p4']);

  metadataCalls.length = 0;
  const limited = await bridge.playlists({ limit: 2 });
  assert.equal(limited.items.length, 2);
  assert.equal(metadataCalls.length, 0);
});

test('playlistTracks validates playlist URIs, paginates and normalizes tracks', async () => {
  const calls = [];
  const albumCalls = [];
  const { bridge } = makeScenario({
    Platform: {
      PlaylistAPI: {
        getContents: async (uri, params) => {
          calls.push({ uri, params });
          return {
            items: [
              null,
              {
                type: 'track',
                uri: 'spotify:track:plTrack1',
                name: 'Playlist Track One',
                artists: [{ name: 'Playlist Artist' }],
                album: {
                  uri: 'spotify:album:plAlbum1',
                  name: 'Playlist Album',
                  images: [{ url: 'spotify:image:imgPlTrack1', label: 'standard' }],
                },
                duration: { milliseconds: 1234 },
              },
              {
                type: 'track',
                uri: 'spotify:track:plTrack2',
                name: 'Playlist Track Two',
                artists: [{ name: 'Artist Two' }],
                album: {
                  uri: 'spotify:album:plAlbum2',
                  name: 'Missing Cover Album',
                  images: [],
                },
                duration: { milliseconds: 4321 },
              },
              {
                type: 'episode',
                uri: 'spotify:episode:plEpisode1',
                name: 'Playlist Episode',
                show: { name: 'Show' },
                duration: { milliseconds: 9000 },
              },
            ],
            offset: params.offset,
            limit: params.limit,
            totalLength: 220,
          };
        },
      },
    },
    GraphQL: {
      Definitions: { getAlbum: { name: 'getAlbum' } },
      Request: async (def, vars) => {
        albumCalls.push({ def: def.name, uri: vars.uri });
        if (vars.uri === 'spotify:album:plAlbum2') {
          return {
            data: {
              albumUnion: {
                coverArt: { sources: [{ url: 'spotify:image:imgPlAlbum2' }] },
              },
            },
          };
        }
        return { data: {} };
      },
    },
  });

  const page = await bridge.playlistTracks({
    uri: 'spotify:playlist:pl123',
    offset: 20,
    limit: 500,
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].uri, 'spotify:playlist:pl123');
  assert.deepEqual(plain(calls[0].params), { offset: 20, limit: 100 });
  assert.equal(page.source, 'client');
  assert.equal(page.uri, 'spotify:playlist:pl123');
  assert.equal(page.offset, 20);
  assert.equal(page.limit, 100);
  assert.equal(page.total, 220);
  assert.equal(page.hasMore, true);
  assert.equal(page.items.length, 3);
  assert.deepEqual(
    plain(page.items.map((item) => item.name)),
    ['Playlist Track One', 'Playlist Track Two', 'Playlist Episode'],
  );
  assert.deepEqual(
    plain(page.items.map((item) => item.image)),
    [
      'https://i.scdn.co/image/imgPlTrack1',
      'https://i.scdn.co/image/imgPlAlbum2',
      '',
    ],
  );
  assert.equal(page.items[0].durationMs, 1234);
  assert.equal(page.items[0].album, 'Playlist Album');
  assert.deepEqual(plain(page.items[0].artists), ['Playlist Artist']);
  assert.deepEqual(albumCalls.map((call) => call.uri), ['spotify:album:plAlbum2']);

  calls.length = 0;
  const clamped = await bridge.execute({
    op: 'playlistTracks',
    params: { uri: 'spotify:playlist:pl123', offset: -5, limit: 0 },
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(plain(calls[0].params), { offset: 0, limit: 50 });
  assert.equal(clamped.offset, 0);
  assert.equal(clamped.limit, 50);

  calls.length = 0;
  for (const invalid of [
    '',
    'spotify:track:plTrack1',
    'https://evil.example/playlist',
    'spotify:playlist:bad!id',
    'spotify:playlist:',
    'spotify:playlist:' + 'a'.repeat(200),
  ]) {
    await assert.rejects(
      () => bridge.playlistTracks({ uri: invalid }),
      /invalid uri/,
      `expected invalid playlist URI rejection for ${invalid}`,
    );
  }
  await assert.rejects(
    () => bridge.execute({ op: 'playlistTracks', params: { uri: 'spotify:album:x' } }),
    /invalid uri/,
  );
  assert.equal(calls.length, 0);
});

test('queue and recent convert alternate shapes and resolve missing album art', async () => {
  const albumCalls = [];
  const { bridge } = makeScenario({
    Platform: {
      PlayerAPI: {
        getQueue: async () => ({
          current: {
            uri: 'spotify:track:current',
            name: 'Current',
            artists: [{ name: 'Current Artist' }],
            album: {
              uri: 'spotify:album:currentAlbum',
              name: 'Current Album',
              images: [{ url: 'spotify:image:imgCurrent', label: 'standard' }],
            },
            duration: { totalMilliseconds: 1111 },
          },
          queued: [
            {
              uid: 'queue-item-1',
              track: {
                uri: 'spotify:track:queued1',
                name: 'Queued One',
                artists: [{ name: 'Q Artist' }],
                album: {
                  uri: 'spotify:album:queuedAlbum',
                  name: 'Queued Album',
                  images: [],
                  covers: { standardLink: 'spotify:image:imgQueued1' },
                },
                duration: { milliseconds: 2222 },
              },
            },
            {
              uri: 'spotify:track:queued2',
              name: 'Queued Two',
              artists: [{ name: 'Q Artist' }],
              metadata: { image_url: 'spotify:image:imgQueued2' },
              album: { uri: 'spotify:album:missingAlbum', name: 'Missing', images: [] },
              duration: { totalMilliseconds: 3333 },
            },
          ],
          nextUp: [
            {
              item: {
                uri: 'spotify:track:next1',
                name: 'Next One',
                artists: [{ name: 'N Artist' }],
                album: { uri: 'spotify:album:missingAlbum', name: 'Missing', images: [] },
                duration: { totalMilliseconds: 4444 },
              },
            },
          ],
        }),
      },
      PlayHistoryAPI: {
        getContents: async () => ({
          items: [
            {
              type: 'track',
              uri: 'spotify:track:recent1',
              name: 'Recent One',
              album: { name: 'Recent Album', images: [{ url: 'spotify:image:imgRecent1' }] },
              artists: [{ name: 'R Artist' }],
              duration: { totalMilliseconds: 5555 },
            },
            {
              type: 'track',
              uri: 'spotify:track:recent2',
              name: 'Recent Two',
              album: {
                name: 'Recent Album 2',
                coverArt: { sources: [{ url: 'spotify:image:imgRecent2' }] },
              },
              artists: [{ name: 'R Artist' }],
              duration: { totalMilliseconds: 6666 },
            },
          ],
        }),
      },
    },
    GraphQL: {
      Definitions: { getAlbum: { name: 'getAlbum' } },
      Request: async (def, vars) => {
        albumCalls.push({ def: def.name, uri: vars.uri });
        if (vars.uri === 'spotify:album:missingAlbum') {
          return {
            data: {
              albumUnion: {
                coverArt: { sources: [{ url: 'spotify:image:imgMissingAlbum' }] },
              },
            },
          };
        }
        return {
          data: {
            albumUnion: {
              coverArt: { sources: [{ url: 'spotify:image:imgQueuedAlbum' }] },
            },
          },
        };
      },
    },
  });

  const queue = await bridge.queueList();
  assert.deepEqual(Object.keys(queue).sort(), ['current', 'nextUp', 'queue', 'source']);
  assert.equal(queue.current.image, 'https://i.scdn.co/image/imgCurrent');
  assert.deepEqual(
    plain(queue.queue.map((item) => item.image)),
    ['https://i.scdn.co/image/imgQueued1', 'https://i.scdn.co/image/imgQueued2'],
  );
  assert.equal(queue.nextUp.length, 1);
  assert.equal(queue.nextUp[0].image, 'https://i.scdn.co/image/imgMissingAlbum');
  assert.equal(queue.queue[0].durationMs, 2222);
  assert.equal(queue.queue[0].queueUid, 'queue-item-1');
  assert.equal(queue.current.durationMs, 1111);
  assert.deepEqual(Object.keys(queue.current).sort(), [
    'album',
    'artists',
    'durationMs',
    'image',
    'name',
    'uri',
  ]);
  assert.equal(JSON.stringify(queue).includes('metadata'), false);
  assert.deepEqual(
    albumCalls.map((call) => call.uri).sort(),
    ['spotify:album:missingAlbum'],
  );

  const recent = await bridge.recent({ limit: 10 });
  assert.equal(recent.items.length, 2);
  assert.deepEqual(
    plain(recent.items.map((item) => item.image)),
    ['https://i.scdn.co/image/imgRecent1', 'https://i.scdn.co/image/imgRecent2'],
  );
});

test('queue removal targets one item when a queue uid is provided', async () => {
  const removed = [];
  const { bridge } = makeScenario({
    removeFromQueue: async (items) => removed.push(items),
  });

  await bridge.execute({
    op: 'queueRemove',
    params: { uri: 'spotify:track:queued1', uid: 'queue-item-2' },
  });

  assert.deepEqual(plain(removed), [[{ uri: 'spotify:track:queued1', uid: 'queue-item-2' }]]);
  await assert.rejects(
    () => bridge.execute({ op: 'queueRemove', params: { uri: 'spotify:track:queued1', uid: 'bad\nuid' } }),
    /invalid queue item id/,
  );
});

test('history pages PlayHistoryAPI contents, preserves repeats and caps pages', async () => {
  let calls = 0;
  const items = [
    {
      type: 'track',
      uri: 'spotify:track:repeat1',
      name: 'Repeat One',
      artists: [{ name: 'Repeat Artist' }],
      album: { name: 'Repeat Album', images: [{ url: 'spotify:image:imgRepeat1' }] },
      duration: { totalMilliseconds: 1000 },
    },
    {
      type: 'track',
      uri: 'spotify:track:repeat1',
      name: 'Repeat One',
      artists: [{ name: 'Repeat Artist' }],
      album: { name: 'Repeat Album', images: [{ url: 'spotify:image:imgRepeat1' }] },
      duration: { totalMilliseconds: 1000 },
    },
    {
      type: 'track',
      uri: 'spotify:track:repeat2',
      name: 'Repeat Two',
      artists: [{ name: 'Repeat Artist' }],
      album: { name: 'Repeat Album 2', images: [{ url: 'spotify:image:imgRepeat2' }] },
      duration: { totalMilliseconds: 2000 },
    },
  ];
  const { bridge } = makeScenario({
    Platform: {
      PlayHistoryAPI: {
        getContents: async () => {
          calls += 1;
          return { items };
        },
      },
    },
  });

  const middle = await bridge.history({ offset: 1, limit: 1 });
  assert.equal(calls, 1);
  assert.equal(middle.source, 'client');
  assert.equal(middle.offset, 1);
  assert.equal(middle.limit, 1);
  assert.equal(middle.total, 3);
  assert.equal(middle.hasMore, true);
  assert.equal(middle.items.length, 1);
  assert.equal(middle.items[0].uri, 'spotify:track:repeat1');

  const all = await bridge.history({ offset: -5, limit: 900 });
  assert.equal(all.offset, 0);
  assert.equal(all.limit, 500);
  assert.equal(all.total, 3);
  assert.equal(all.hasMore, false);
  assert.deepEqual(
    plain(all.items.map((item) => item.uri)),
    ['spotify:track:repeat1', 'spotify:track:repeat1', 'spotify:track:repeat2'],
  );
  assert.deepEqual(
    plain(all.items.map((item) => item.image)),
    [
      'https://i.scdn.co/image/imgRepeat1',
      'https://i.scdn.co/image/imgRepeat1',
      'https://i.scdn.co/image/imgRepeat2',
    ],
  );

  const pastEnd = await bridge.history({ offset: 10, limit: 5 });
  assert.equal(pastEnd.items.length, 0);
  assert.equal(pastEnd.total, 3);
  assert.equal(pastEnd.hasMore, false);

  const viaExecute = await bridge.execute({ op: 'history', params: { offset: 0, limit: 2 } });
  assert.equal(viaExecute.items.length, 2);
  assert.equal(viaExecute.hasMore, true);
});

test('history propagates PlayHistoryAPI errors', async () => {
  const { bridge } = makeScenario({
    Platform: {
      PlayHistoryAPI: {
        getContents: async () => {
          throw new Error('history unavailable');
        },
      },
    },
  });
  await assert.rejects(() => bridge.history({ offset: 0, limit: 20 }), /history unavailable/);
});

test('search keeps category mapping and resolves storage image URIs and fallbacks', async () => {
  const { bridge } = makeScenario({
    Platform: {
      PlaylistAPI: {
        getMetadata: async (uri) => {
          if (uri === 'spotify:playlist:searchPlaylistMissing') {
            return { images: [{ url: 'spotify:image:imgSearchPlaylistFallback' }] };
          }
          return { images: [] };
        },
      },
    },
    GraphQL: {
      Definitions: {
        searchTopResultsList: { name: 'searchTopResultsList' },
        getAlbum: { name: 'getAlbum' },
      },
      Request: async (def, vars) => {
        if (def.name === 'searchTopResultsList') {
          assert.equal(vars.query, 'test query');
          return {
            data: {
              searchV2: {
                topResultsV2: {
                  itemsV2: [
                    {
                      item: {
                        data: {
                          __typename: 'Track',
                          uri: 'spotify:track:search1',
                          name: 'Search Track',
                          artists: { items: [{ profile: { name: 'A' }, uri: 'spotify:artist:a' }] },
                          albumOfTrack: {
                            uri: 'spotify:album:searchAlbum',
                            name: 'Search Album',
                            coverArt: { sources: [{ url: 'spotify:image:imgSearchTrack' }] },
                          },
                          duration: { totalMilliseconds: 1234 },
                          visualIdentity: {
                            sixteenByNineCoverImage: { sources: [{ url: 'spotify:image:imgWide' }] },
                          },
                        },
                      },
                    },
                    {
                      item: {
                        data: {
                          __typename: 'Track',
                          uri: 'spotify:track:search2',
                          name: 'Search Track 2',
                          artists: { items: [] },
                          albumOfTrack: {
                            uri: 'spotify:album:searchAlbumMissing',
                            name: 'Search Album 2',
                            coverArt: { sources: [] },
                          },
                        },
                      },
                    },
                    {
                      item: {
                        data: {
                          __typename: 'Artist',
                          uri: 'spotify:artist:searchArtist',
                          profile: { name: 'Artist' },
                          visualIdentity: {
                            squareCoverImage: { sources: [{ url: 'spotify:mosaic:artist:cover' }] },
                          },
                        },
                      },
                    },
                    {
                      item: {
                        data: {
                          __typename: 'Album',
                          uri: 'spotify:album:searchAlbum2',
                          name: 'Album',
                          artists: { items: [{ profile: { name: 'Album Artist' } }] },
                          coverArt: { sources: [{ url: 'spotify:image:imgSearchAlbum' }] },
                        },
                      },
                    },
                    {
                      item: {
                        data: {
                          __typename: 'Playlist',
                          uri: 'spotify:playlist:searchPlaylist',
                          name: 'Playlist',
                          ownerV2: { data: { name: 'Owner' } },
                          attributes: { trackCount: 3 },
                          images: [{ url: 'spotify:image:imgSearchPlaylist' }],
                        },
                      },
                    },
                    {
                      item: {
                        data: {
                          __typename: 'Playlist',
                          uri: 'spotify:playlist:searchPlaylistMissing',
                          name: 'Playlist Missing',
                          ownerV2: { data: { name: 'Owner' } },
                          attributes: { trackCount: 4 },
                          images: [],
                        },
                      },
                    },
                  ],
                },
              },
            },
          };
        }
        if (def.name === 'getAlbum' && vars.uri === 'spotify:album:searchAlbumMissing') {
          return {
            data: {
              albumUnion: {
                coverArt: { sources: [{ url: 'spotify:image:imgSearchAlbumFallback' }] },
              },
            },
          };
        }
        return { data: {} };
      },
    },
  });

  const result = await bridge.search({ query: 'test query' });
  assert.equal(result.query, 'test query');
  assert.deepEqual(
    plain(result.tracks.map((item) => item.image)),
    ['https://i.scdn.co/image/imgWide', 'https://i.scdn.co/image/imgSearchAlbumFallback'],
  );
  assert.equal(result.artists[0].image, 'https://mosaic.scdn.co/300/artistcover');
  assert.equal(result.albums[0].image, 'https://i.scdn.co/image/imgSearchAlbum');
  assert.deepEqual(
    plain(result.playlists.map((item) => item.image)),
    [
      'https://i.scdn.co/image/imgSearchPlaylist',
      'https://i.scdn.co/image/imgSearchPlaylistFallback',
    ],
  );
});

test('fallback is bounded, concurrent and ignores API failures', async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  let calls = 0;
  const { bridge } = makeScenario({
    Platform: {
      LibraryAPI: {
        getTracks: async () => ({
          items: Array.from({ length: 40 }, (_, index) => ({
            type: 'track',
            uri: `spotify:track:track${index}`,
            name: `Track ${index}`,
            album: {
              uri: `spotify:album:album${index}`,
              name: `Album ${index}`,
              images: [],
            },
            artists: [{ name: 'Artist' }],
            duration: { totalMilliseconds: 1000 },
          })),
        }),
      },
    },
    GraphQL: {
      Definitions: { getAlbum: { name: 'getAlbum' } },
      Request: async (def, vars) => {
        calls += 1;
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          await new Promise((resolve) => setTimeout(resolve, 5));
          if (vars.uri === 'spotify:album:album0') throw new Error('album unavailable');
          return {
            data: {
              albumUnion: {
                coverArt: { sources: [{ url: `spotify:image:img${vars.uri.split(':')[2]}` }] },
              },
            },
          };
        } finally {
          inFlight -= 1;
        }
      },
    },
  });

  const result = await bridge.liked({ limit: 50 });
  assert.equal(result.items.length, 40);
  assert.equal(calls, bridge.artworkLimits.maxLookups);
  assert.ok(maxInFlight <= bridge.artworkLimits.concurrency);
  assert.equal(result.items[0].image, '');
  assert.equal(result.items[1].image, 'https://i.scdn.co/image/imgalbum1');
  assert.equal(
    result.items[bridge.artworkLimits.maxLookups - 1].image,
    `https://i.scdn.co/image/imgalbum${bridge.artworkLimits.maxLookups - 1}`,
  );
  for (let index = bridge.artworkLimits.maxLookups; index < 40; index += 1) {
    assert.equal(result.items[index].image, '');
  }
});

test('fallback deadline returns items promptly when a lookup hangs', async () => {
  const { bridge } = makeScenario({
    Platform: {
      LibraryAPI: {
        getTracks: async () => ({
          items: [
            {
              type: 'track',
              uri: 'spotify:track:hangs',
              name: 'Hangs',
              album: { uri: 'spotify:album:hangs', name: 'Hangs', images: [] },
              artists: [{ name: 'Artist' }],
            },
          ],
        }),
      },
    },
    GraphQL: {
      Definitions: { getAlbum: { name: 'getAlbum' } },
      Request: () => new Promise(() => {}),
    },
  });

  const started = Date.now();
  const result = await bridge.liked({ limit: 10 });
  const elapsed = Date.now() - started;
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].image, '');
  assert.ok(
    elapsed >= bridge.artworkLimits.timeoutMs - 100,
    `returned too early to exercise deadline (${elapsed}ms)`,
  );
  assert.ok(
    elapsed < bridge.artworkLimits.timeoutMs + 1000,
    `fallback blocked too long (${elapsed}ms)`,
  );
});

test('allowlisted operations and URI validation are preserved', async () => {
  const played = [];
  const graphCalls = [];
  const metadataCalls = [];
  const { bridge } = makeScenario({
    Platform: {
      RootlistAPI: {
        getContents: async () => ({
          items: [
            {
              type: 'playlist',
              uri: 'https://evil.example/playlist',
              name: 'Evil',
              images: [],
            },
          ],
        }),
      },
      PlaylistAPI: {
        getMetadata: async (uri) => {
          metadataCalls.push(uri);
          return { images: [] };
        },
      },
    },
    GraphQL: {
      Definitions: { getAlbum: { name: 'getAlbum' } },
      Request: async (def, vars) => {
        graphCalls.push(vars);
        return { data: {} };
      },
    },
    Player: {
      playUri: async (uri) => {
        played.push(uri);
      },
      addEventListener: () => {},
      getShuffle: () => false,
      setShuffle: () => {},
    },
    addToQueue: async () => {},
    removeFromQueue: async () => {},
  });

  await assert.rejects(() => bridge.execute({ op: 'unknown', params: {} }), /operation not allowed/);
  await assert.rejects(
    () => bridge.execute({ op: 'play', params: { uri: 'https://evil.example/track' } }),
    /invalid uri/,
  );
  const playedResult = await bridge.execute({
    op: 'play',
    params: { uri: 'spotify:track:abc123' },
  });
  assert.deepEqual(plain(playedResult), { uri: 'spotify:track:abc123' });
  assert.deepEqual(played, ['spotify:track:abc123']);
  assert.equal(graphCalls.length, 0);

  const playlists = await bridge.execute({ op: 'playlists', params: {} });
  assert.equal(playlists.items.length, 1);
  assert.equal(playlists.items[0].image, '');
  assert.equal(metadataCalls.length, 0);
});

test('trackLiked reads confirmed library state and rejects invalid input or missing capability', async () => {
  const containsCalls = [];
  const states = {
    'spotify:track:likedTrack': true,
    'spotify:track:unlikedTrack': false,
  };
  const { bridge } = makeScenario({
    Platform: {
      LibraryAPI: {
        contains: async (uri) => {
          containsCalls.push(uri);
          return [states[uri] === true];
        },
        add: async () => {},
        remove: async () => {},
      },
    },
  });

  assert.deepEqual(
    plain(await bridge.trackLiked({ uri: 'spotify:track:likedTrack' })),
    { uri: 'spotify:track:likedTrack', liked: true },
  );
  assert.deepEqual(
    plain(await bridge.execute({ op: 'trackLiked', params: { uri: 'spotify:track:unlikedTrack' } })),
    { uri: 'spotify:track:unlikedTrack', liked: false },
  );
  assert.deepEqual(containsCalls, ['spotify:track:likedTrack', 'spotify:track:unlikedTrack']);

  containsCalls.length = 0;
  for (const invalid of [
    '',
    'spotify:album:album123',
    'spotify:track:',
    'spotify:track:bad!id',
    'https://evil.example/track',
    'spotify:track:' + 'a'.repeat(171),
    null,
  ]) {
    await assert.rejects(() => bridge.trackLiked({ uri: invalid }), /invalid uri/);
    await assert.rejects(
      () => bridge.setTrackLiked({ uri: invalid, liked: true }),
      /invalid uri/,
    );
  }
  assert.equal(containsCalls.length, 0);

  const missing = makeScenario({ Platform: { LibraryAPI: {} } });
  await assert.rejects(
    () => missing.bridge.trackLiked({ uri: 'spotify:track:abc123' }),
    /liked-song state is unavailable/,
  );
  await assert.rejects(
    () => missing.bridge.setTrackLiked({ uri: 'spotify:track:abc123', liked: true }),
    /liked-song updates are unavailable/,
  );

  for (const malformed of [[], [true, false], ['true'], [undefined], null]) {
    const bad = makeScenario({
      Platform: {
        LibraryAPI: {
          contains: async () => malformed,
          add: async () => {},
          remove: async () => {},
        },
      },
    });
    await assert.rejects(
      () => bad.bridge.trackLiked({ uri: 'spotify:track:abc123' }),
      /liked state is unavailable/,
    );
  }
});

test('setTrackLiked applies explicit state idempotently and confirms readback', async () => {
  const calls = [];
  const states = new Map();
  const { bridge } = makeScenario({
    Platform: {
      LibraryAPI: {
        contains: async (uri) => {
          calls.push(['contains', uri]);
          return [states.get(uri) === true];
        },
        add: async (params) => {
          calls.push(['add', params]);
          for (const uri of params.uris) states.set(uri, true);
        },
        remove: async (params) => {
          calls.push(['remove', params]);
          for (const uri of params.uris) states.set(uri, false);
        },
      },
    },
  });
  const uri = 'spotify:track:abc123';

  assert.deepEqual(plain(await bridge.setTrackLiked({ uri, liked: true })), { uri, liked: true });
  assert.deepEqual(plain(calls), [
    ['contains', uri],
    ['add', { uris: [uri] }],
    ['contains', uri],
  ]);

  calls.length = 0;
  assert.deepEqual(plain(await bridge.setTrackLiked({ uri, liked: true })), { uri, liked: true });
  assert.deepEqual(plain(calls), [['contains', uri]]);

  calls.length = 0;
  assert.deepEqual(plain(await bridge.setTrackLiked({ uri, liked: false })), { uri, liked: false });
  assert.deepEqual(plain(calls), [
    ['contains', uri],
    ['remove', { uris: [uri] }],
    ['contains', uri],
  ]);

  calls.length = 0;
  assert.deepEqual(plain(await bridge.setTrackLiked({ uri, liked: false })), { uri, liked: false });
  assert.deepEqual(plain(calls), [['contains', uri]]);

  calls.length = 0;
  for (const invalid of [undefined, null, 'true', 1]) {
    await assert.rejects(() => bridge.setTrackLiked({ uri, liked: invalid }), /liked must be boolean/);
  }
  assert.equal(calls.length, 0);

  const unconfirmed = makeScenario({
    Platform: {
      LibraryAPI: {
        contains: async () => [false],
        add: async () => {},
        remove: async () => {},
      },
    },
  });
  await assert.rejects(
    () => unconfirmed.bridge.execute({ op: 'setTrackLiked', params: { uri, liked: true } }),
    /liked state was not confirmed/,
  );

  const failing = makeScenario({
    Platform: {
      LibraryAPI: {
        contains: async () => [false],
        add: async () => {
          const error = new Error('rate limited');
          error.status = 429;
          error.retryAfter = '3';
          throw error;
        },
        remove: async () => {},
      },
    },
  });
  await assert.rejects(
    () => failing.bridge.setTrackLiked({ uri, liked: true }),
    (error) => {
      const details = failing.bridge.errorDetails(error);
      assert.equal(details.status, 429);
      assert.equal(details.retryAfter, '3');
      return true;
    },
  );
});

test('home returns normalized playable recommendation shelves with client variables', async () => {
  const requests = [];
  const homeDefinition = { name: 'home', sha256Hash: 'synthetic' };
  const { bridge } = makeScenario(
    {
      GraphQL: {
        Definitions: { home: homeDefinition },
        Request: async (def, vars) => {
          requests.push({ def, vars });
          return {
            data: {
              home: {
                __typename: 'HomeResponsePayload',
                sectionContainer: {
                  sections: {
                    items: [
                      {
                        uri: 'spotify:section:daily',
                        data: {
                          __typename: 'HomeGenericSectionData',
                          title: { transformedLabel: 'Made for You' },
                        },
                        sectionItems: {
                          items: [
                            {
                              uri: 'spotify:playlist:mix1',
                              content: {
                                __typename: 'PlaylistResponseWrapper',
                                data: {
                                  __typename: 'Playlist',
                                  uri: 'spotify:playlist:mix1',
                                  name: 'Daily Mix One',
                                  images: {
                                    items: [
                                      { sources: [{ url: 'spotify:image:mixOne' }] },
                                    ],
                                  },
                                  ownerV2: { data: { __typename: 'User', name: 'Listener' } },
                                  content: { __typename: 'PlaylistItemsPage', totalCount: 50 },
                                },
                              },
                            },
                            {
                              uri: 'spotify:playlist:mix1',
                              content: {
                                __typename: 'PlaylistResponseWrapper',
                                data: {
                                  __typename: 'Playlist',
                                  uri: 'spotify:playlist:mix1',
                                  name: 'Duplicate Mix',
                                },
                              },
                            },
                            {
                              uri: 'spotify:playlist:bad',
                              content: {
                                __typename: 'PlaylistResponseWrapper',
                                data: { __typename: 'Playlist', uri: 'https://evil.example/x', name: 'Bad' },
                              },
                            },
                          ],
                        },
                      },
                      {
                        uri: 'spotify:section:albums',
                        data: {
                          __typename: 'HomeGenericSectionData',
                          title: { transformedLabel: 'Recommended Albums' },
                        },
                        sectionItems: {
                          items: [
                            {
                              uri: 'spotify:album:album1',
                              content: {
                                __typename: 'AlbumResponseWrapper',
                                data: {
                                  __typename: 'Album',
                                  uri: 'spotify:album:album1',
                                  name: 'Fixture Album',
                                  artists: { items: [{ uri: 'spotify:artist:artist1', profile: { name: 'Fixture Artist' } }] },
                                  coverArt: { sources: [{ url: 'https://i.scdn.co/image/albumOne' }] },
                                },
                              },
                            },
                            {
                              uri: 'spotify:track:track1',
                              content: {
                                __typename: 'TrackResponseWrapper',
                                data: {
                                  __typename: 'Track',
                                  uri: 'spotify:track:track1',
                                  name: 'Fixture Track',
                                  artists: { items: [{ uri: 'spotify:artist:artist1', profile: { name: 'Fixture Artist' } }] },
                                  albumOfTrack: {
                                    name: 'Fixture Album',
                                    coverArt: { sources: [{ url: 'https://i.scdn.co/image/trackOne' }] },
                                  },
                                  duration: { totalMilliseconds: 210000 },
                                },
                              },
                            },
                          ],
                        },
                      },
                      {
                        uri: 'spotify:section:ads',
                        data: { __typename: 'HomeNativeAdsSectionData', title: { transformedLabel: 'Sponsored' } },
                        sectionItems: {
                          items: [
                            {
                              content: {
                                __typename: 'AlbumResponseWrapper',
                                data: { __typename: 'Album', uri: 'spotify:album:ad1', name: 'Ad Album' },
                              },
                            },
                          ],
                        },
                      },
                      {
                        uri: 'spotify:section:history',
                        data: { __typename: 'HomeRecentlyPlayedSectionData', title: { transformedLabel: 'Recently played' } },
                        sectionItems: {
                          items: [
                            {
                              content: {
                                __typename: 'TrackResponseWrapper',
                                data: { __typename: 'Track', uri: 'spotify:track:recent1', name: 'Recent Track' },
                              },
                            },
                          ],
                        },
                      },
                    ],
                  },
                },
              },
            },
          };
        },
      },
    },
    {
      location: { search: '?facet=music' },
      document: { cookie: 'other=1; sp_t=synthetic-token' },
    },
  );

  const result = await bridge.execute({ op: 'home', params: { limit: 10 } });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].def, homeDefinition);
  assert.deepEqual(plain(requests[0].vars), {
    homeEndUserIntegration: 'INTEGRATION_DESKTOP',
    timeZone: requests[0].vars.timeZone,
    sp_t: 'synthetic-token',
    facet: 'music',
    sectionItemsLimit: 10,
    includeEpisodeContentRatingsV2: false,
  });
  assert.equal(typeof requests[0].vars.timeZone, 'string');
  assert.equal('uri' in requests[0].vars, false);
  assert.equal('sectionItemsOffset' in requests[0].vars, false);

  assert.equal(result.definition, 'home');
  assert.equal(result.source, 'client');
  assert.equal(result.sections.length, 2);
  assert.equal(result.sections[0].title, 'Made for You');
  assert.deepEqual(plain(result.sections[0].items), [
    {
      kind: 'playlist',
      uri: 'spotify:playlist:mix1',
      name: 'Daily Mix One',
      image: 'https://i.scdn.co/image/mixOne',
      owner: 'Listener',
      tracks: 50,
    },
  ]);
  assert.equal(result.sections[1].title, 'Recommended Albums');
  assert.deepEqual(plain(result.sections[1].items), [
    {
      kind: 'album',
      uri: 'spotify:album:album1',
      name: 'Fixture Album',
      image: 'https://i.scdn.co/image/albumOne',
      artists: ['Fixture Artist'],
    },
    {
      kind: 'track',
      uri: 'spotify:track:track1',
      name: 'Fixture Track',
      image: 'https://i.scdn.co/image/trackOne',
      artists: ['Fixture Artist'],
      album: 'Fixture Album',
      durationMs: 210000,
    },
  ]);
  assert.equal(JSON.stringify(result).includes('ownerV2'), false);
  assert.equal(JSON.stringify(result).includes('HomeGenericSectionData'), false);
});

test('home degrades cleanly when the definition is missing or GraphQL errors', async () => {
  const unsupported = makeScenario({ GraphQL: { Definitions: {} } }).bridge;
  assert.deepEqual(plain(await unsupported.execute({ op: 'home' })), {
    unsupported: true,
    hasGraphQL: true,
  });

  const errored = makeScenario({
    GraphQL: {
      Definitions: { home: { name: 'home' } },
      Request: async () => ({
        errors: [{ message: 'synthetic failure sp_t=secret-cookie token=variable-secret' }],
      }),
    },
  }).bridge;
  const graphQLError = await errored.execute({ op: 'home' });
  assert.deepEqual(plain(graphQLError), {
    definition: 'home',
    error: 'graphql_error',
  });
  assert.equal(JSON.stringify(graphQLError).includes('secret'), false);

  const empty = makeScenario({
    GraphQL: {
      Definitions: { home: { name: 'home' } },
      Request: async () => ({ data: { home: { sectionContainer: { sections: { items: [] } } } } }),
    },
  }).bridge;
  assert.deepEqual(plain(await empty.execute({ op: 'home' })), {
    definition: 'home',
    source: 'client',
    sections: [],
  });

  const failed = makeScenario({
    GraphQL: {
      Definitions: { home: { name: 'home' } },
      Request: async () => {
        throw Object.assign(new Error('bad request sp_t=secret-cookie cookie=session-secret'), {
          status: 400,
        });
      },
    },
  }).bridge;
  const failure = await failed.execute({ op: 'home' });
  assert.deepEqual(plain(failure), {
    definition: 'home',
    error: 'client_error',
    status: 400,
  });
  assert.equal(JSON.stringify(failure).includes('secret'), false);
  assert.equal('message' in failure, false);

  const invalidStatus = makeScenario({
    GraphQL: {
      Definitions: { home: { name: 'home' } },
      Request: async () => {
        throw Object.assign(new Error('sp_t=secret-cookie'), { status: 999 });
      },
    },
  }).bridge;
  const invalid = await invalidStatus.execute({ op: 'home' });
  assert.deepEqual(plain(invalid), {
    definition: 'home',
    error: 'request_failed',
    status: 0,
  });
  assert.equal(JSON.stringify(invalid).includes('secret'), false);
});

test('home bounds URL facet and keeps diagnostics free of raw error details', async () => {
  const requests = [];
  const { bridge } = makeScenario(
    {
      GraphQL: {
        Definitions: { home: { name: 'home' } },
        Request: async (def, vars) => {
          requests.push({ def, vars });
          return { data: { home: { sectionContainer: { sections: { items: [] } } } } };
        },
      },
    },
    {
      location: { search: '?facet=' + encodeURIComponent('x'.repeat(400) + '\u0007y') },
      document: { cookie: 'sp_t=synthetic-token' },
    },
  );
  const result = await bridge.execute({ op: 'home', params: { limit: 10 } });
  assert.equal(result.source, 'client');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].vars.facet.length, 128);
  assert.equal(requests[0].vars.facet, 'x'.repeat(128));
  assert.equal(requests[0].vars.homeEndUserIntegration, 'INTEGRATION_DESKTOP');
  assert.equal(requests[0].vars.sp_t, 'synthetic-token');
});

test('artist normalizes overview, albums, related artists and popular tracks', async () => {
  const overviewDefinition = { name: 'queryArtistOverview' };
  const topTracksDefinition = { name: 'getArtistNameAndTracks' };
  const trackDefinition = { name: 'getTrack' };
  const overviewCalls = [];
  const listCalls = [];
  const trackCalls = [];
  const { bridge } = makeScenario({
    GraphQL: {
      Definitions: {
        queryArtistOverview: overviewDefinition,
        getArtistNameAndTracks: topTracksDefinition,
        getTrack: trackDefinition,
      },
      Request: async (def, vars) => {
        if (def === overviewDefinition) {
          overviewCalls.push(vars);
          return {
            data: {
              artistUnion: {
                __typename: 'Artist',
                uri: 'spotify:artist:artist1',
                profile: { name: '  Fixture\u200b Artist  ' },
                visuals: { avatarImage: { sources: [{ url: 'spotify:image:artistImg' }] } },
                stats: { monthlyListeners: 12345 },
                discography: {
                  latest: {
                    uri: 'spotify:album:latest1',
                    name: 'Latest Album',
                    type: 'ALBUM',
                    coverArt: { sources: [{ url: 'spotify:image:latestImg' }] },
                    date: { year: 2024, isoString: '2024-05-10' },
                    artists: { items: [{ uri: 'spotify:artist:artist1', profile: { name: 'Fixture Artist' } }] },
                  },
                  popularReleasesAlbums: {
                    items: [
                      {
                        uri: 'spotify:album:group1',
                        name: 'Group Label',
                        releases: {
                          items: [
                            {
                              uri: 'spotify:album:album2',
                              name: 'Grouped Album',
                              type: 'SINGLE',
                              coverArt: { sources: [{ url: 'https://i.scdn.co/image/grouped' }] },
                              date: { year: 2022, isoString: '2022-01-01' },
                            },
                          ],
                        },
                      },
                      {
                        uri: 'spotify:album:latest1',
                        name: 'Duplicate Latest',
                      },
                      { uri: 'https://evil.example/album', name: 'Bad Album' },
                      {
                        uri: 'spotify:album:album3',
                        name: 'Untyped Album',
                        type: 'MIXTAPE',
                      },
                    ],
                  },
                  albums: {
                    items: [
                      {
                        uri: 'spotify:album:album4',
                        name: 'Second Album',
                        type: 'ALBUM',
                        coverArt: { sources: [{ url: 'https://i.scdn.co/image/album4' }] },
                        date: { year: 2021, isoString: '2021' },
                      },
                    ],
                  },
                },
                relatedContent: {
                  relatedArtists: {
                    items: [
                      {
                        uri: 'spotify:artist:related1',
                        profile: { name: 'Related One' },
                        visuals: { avatarImage: { sources: [{ url: 'spotify:image:relatedImg' }] } },
                      },
                      { uri: 'spotify:artist:related1', profile: { name: 'Duplicate Related' } },
                      { uri: 'spotify:user:evil', profile: { name: 'Bad URI' } },
                      { uri: 'spotify:artist:related2', profile: { name: '' } },
                    ],
                  },
                },
              },
            },
          };
        }
        if (def === topTracksDefinition) {
          listCalls.push(vars);
          return {
            data: {
              artistUnion: {
                discography: {
                  topTracks: {
                    items: [
                      { track: { uri: 'spotify:track:top1' } },
                      { track: { uri: 'spotify:track:top2' } },
                      { track: { uri: 'spotify:track:top1' } },
                      { track: { uri: 'https://evil.example/track' } },
                      { track: { uri: 'spotify:track:top3' } },
                    ],
                  },
                },
              },
            },
          };
        }
        if (def === trackDefinition) {
          trackCalls.push(vars.uri);
          if (vars.uri === 'spotify:track:top1') {
            return {
              data: {
                trackUnion: {
                  __typename: 'Track',
                  uri: 'spotify:track:top1',
                  name: 'Top One',
                  firstArtist: {
                    items: [{ uri: 'spotify:artist:artist1', profile: { name: 'Fixture Artist' } }],
                  },
                  otherArtists: {
                    items: [{ uri: 'spotify:artist:featured1', profile: { name: 'Featured Artist' } }],
                  },
                  albumOfTrack: {
                    name: 'Latest Album',
                    coverArt: { sources: [{ url: 'spotify:image:topOne' }] },
                  },
                  duration: { totalMilliseconds: 210000 },
                  playability: { playable: true },
                },
              },
            };
          }
          if (vars.uri === 'spotify:track:top2') {
            return {
              data: {
                trackUnion: {
                  __typename: 'Track',
                  uri: 'spotify:track:top2',
                  name: 'Top Two',
                  albumOfTrack: { name: 'Latest Album' },
                  duration: { totalMilliseconds: 100000 },
                  playability: { playable: false },
                },
              },
            };
          }
          return { errors: [{ message: 'synthetic failure sp_t=secret' }] };
        }
        throw new Error('unexpected definition');
      },
    },
  });

  const result = await bridge.execute({
    op: 'artist',
    params: { uri: 'spotify:artist:artist1' },
  });
  assert.deepEqual(plain(overviewCalls), [
    { uri: 'spotify:artist:artist1', locale: 'en', preReleaseV2: false },
  ]);
  assert.deepEqual(plain(listCalls), [
    { uri: 'spotify:artist:artist1', offset: 0, limit: bridge.detailLimits.topTrackLimit },
  ]);
  assert.deepEqual(trackCalls, ['spotify:track:top1', 'spotify:track:top2', 'spotify:track:top3']);

  assert.equal(result.source, 'client');
  assert.equal(result.uri, 'spotify:artist:artist1');
  assert.equal(result.available, true);
  assert.equal(result.name, 'Fixture Artist');
  assert.equal(result.image, 'https://i.scdn.co/image/artistImg');
  assert.equal(result.monthlyListeners, 12345);
  assert.equal(result.topTracksDegraded, true);
  assert.deepEqual(plain(result.topTracks), [
    {
      uri: 'spotify:track:top1',
      name: 'Top One',
      artists: ['Fixture Artist', 'Featured Artist'],
      album: 'Latest Album',
      durationMs: 210000,
      image: 'https://i.scdn.co/image/topOne',
    },
  ]);
  assert.deepEqual(
    plain(result.albums.map((album) => album.uri)),
    [
      'spotify:album:latest1',
      'spotify:album:album2',
      'spotify:album:album3',
      'spotify:album:album4',
    ],
  );
  assert.equal(result.albums[0].image, 'https://i.scdn.co/image/latestImg');
  assert.equal(result.albums[0].year, 2024);
  assert.equal(result.albums[0].albumType, 'ALBUM');
  assert.deepEqual(plain(result.albums[0].artists), ['Fixture Artist']);
  assert.equal(result.albums[1].year, 2022);
  assert.equal(result.albums[1].albumType, 'SINGLE');
  assert.deepEqual(plain(result.albums[1].artists), ['Fixture Artist']);
  assert.equal('albumType' in result.albums[2], false);
  assert.equal(result.albums[3].year, 2021);
  assert.deepEqual(plain(result.relatedArtists), [
    {
      uri: 'spotify:artist:related1',
      name: 'Related One',
      image: 'https://i.scdn.co/image/relatedImg',
    },
  ]);
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes('discography'), false);
  assert.equal(serialized.includes('relatedContent'), false);
  assert.equal(serialized.includes('evil.example'), false);
});

test('artist preserves pinned getTrack collaboration credits and leaves genuinely missing credits empty', async () => {
  const overviewDefinition = { name: 'queryArtistOverview' };
  const listDefinition = { name: 'getArtistNameAndTracks' };
  const trackDefinition = { name: 'getTrack' };
  const { bridge } = makeScenario({
    GraphQL: {
      Definitions: {
        queryArtistOverview: overviewDefinition,
        getArtistNameAndTracks: listDefinition,
        getTrack: trackDefinition,
      },
      Request: async (def, vars) => {
        if (def === overviewDefinition) {
          return {
            data: {
              artistUnion: {
                __typename: 'Artist',
                uri: 'spotify:artist:artist1',
                profile: { name: 'Overview Artist' },
              },
            },
          };
        }
        if (def === listDefinition) {
          return {
            data: {
              artistUnion: {
                discography: {
                  topTracks: {
                    items: [
                      { track: { uri: 'spotify:track:collab' } },
                      { track: { uri: 'spotify:track:unknownCredits' } },
                    ],
                  },
                },
              },
            },
          };
        }
        if (def === trackDefinition && vars.uri === 'spotify:track:collab') {
          return {
            data: {
              trackUnion: {
                __typename: 'Track',
                uri: 'spotify:track:collab',
                name: 'Collaboration',
                firstArtist: {
                  items: [{ uri: 'spotify:artist:primary', profile: { name: 'Primary Artist' } }],
                },
                otherArtists: {
                  items: [
                    { uri: 'spotify:artist:guest1', profile: { name: 'Guest One' } },
                    { uri: 'spotify:artist:guest2', profile: { name: 'Guest Two' } },
                  ],
                },
                albumOfTrack: { name: 'Joint Album' },
                duration: { totalMilliseconds: 180000 },
              },
            },
          };
        }
        return {
          data: {
            trackUnion: {
              __typename: 'Track',
              uri: 'spotify:track:unknownCredits',
              name: 'No Credits',
              firstArtist: { items: [{ profile: { name: '  ' } }] },
              albumOfTrack: { name: 'Overview Artist Album' },
              duration: { totalMilliseconds: 190000 },
            },
          },
        };
      },
    },
  });
  const result = await bridge.execute({ op: 'artist', params: { uri: 'spotify:artist:artist1' } });
  assert.equal(result.available, true);
  assert.equal('topTracksDegraded' in result, false);
  assert.deepEqual(plain(result.topTracks), [
    {
      uri: 'spotify:track:collab',
      name: 'Collaboration',
      artists: ['Primary Artist', 'Guest One', 'Guest Two'],
      album: 'Joint Album',
      durationMs: 180000,
      image: '',
    },
    {
      uri: 'spotify:track:unknownCredits',
      name: 'No Credits',
      artists: [],
      album: 'Overview Artist Album',
      durationMs: 190000,
      image: '',
    },
  ]);
});

test('artist handles unsupported, unavailable and invalid inputs honestly', async () => {
  const uri = 'spotify:artist:artist1';
  const unsupported = makeScenario({ GraphQL: { Definitions: {} } }).bridge;
  assert.deepEqual(plain(await unsupported.execute({ op: 'artist', params: { uri } })), {
    source: 'client',
    uri,
    available: false,
    reason: 'unsupported',
    topTracks: [],
    albums: [],
    relatedArtists: [],
  });

  const notFound = makeScenario({
    GraphQL: {
      Definitions: { queryArtistOverview: { name: 'queryArtistOverview' } },
      Request: async () => ({ data: { artistUnion: { __typename: 'NotFound' } } }),
    },
  }).bridge;
  assert.deepEqual(plain(await notFound.execute({ op: 'artist', params: { uri } })), {
    source: 'client',
    uri,
    available: false,
    reason: 'not_found',
    topTracks: [],
    albums: [],
    relatedArtists: [],
  });

  for (const failure of [
    async () => ({ errors: [{ message: 'failure sp_t=secret-cookie' }] }),
    async () => {
      throw new Error('failure sp_t=secret-cookie');
    },
  ]) {
    const failing = makeScenario({
      GraphQL: {
        Definitions: { queryArtistOverview: { name: 'queryArtistOverview' } },
        Request: failure,
      },
    }).bridge;
    await assert.rejects(
      () => failing.execute({ op: 'artist', params: { uri } }),
      (error) => {
        assert.match(error.message, /artist details are unavailable/);
        assert.equal(error.message.includes('secret'), false);
        return true;
      },
    );
  }

  const listFailure = makeScenario({
    GraphQL: {
      Definitions: {
        queryArtistOverview: { name: 'queryArtistOverview' },
        getArtistNameAndTracks: { name: 'getArtistNameAndTracks' },
        getTrack: { name: 'getTrack' },
      },
      Request: async (def) => {
        if (def.name === 'queryArtistOverview') {
          return {
            data: {
              artistUnion: {
                __typename: 'Artist',
                uri,
                profile: { name: 'Fixture Artist' },
              },
            },
          };
        }
        return { errors: [{ message: 'top tracks unavailable sp_t=secret' }] };
      },
    },
  }).bridge;
  const partial = await listFailure.execute({ op: 'artist', params: { uri } });
  assert.equal(partial.available, true);
  assert.deepEqual(plain(partial.topTracks), []);
  assert.equal(partial.topTracksDegraded, true);
  assert.deepEqual(plain(partial.albums), []);
  assert.deepEqual(plain(partial.relatedArtists), []);

  for (const payload of [
    { data: { artistUnion: { __typename: 'SomeUnknownShape' } } },
    { data: {} },
    { data: { artistUnion: {} } },
  ]) {
    const unknownShape = makeScenario({
      GraphQL: {
        Definitions: { queryArtistOverview: { name: 'queryArtistOverview' } },
        Request: async () => payload,
      },
    }).bridge;
    const result = await unknownShape.execute({ op: 'artist', params: { uri } });
    assert.equal(result.available, false);
    assert.equal(result.reason, 'unavailable');
  }

  let calls = 0;
  const invalid = makeScenario({
    GraphQL: {
      Definitions: { queryArtistOverview: { name: 'queryArtistOverview' } },
      Request: async () => {
        calls += 1;
        return { data: {} };
      },
    },
  }).bridge;
  for (const bad of [
    '',
    'spotify:album:album1',
    'spotify:artist:',
    'spotify:artist:bad!id',
    'https://evil.example/artist',
    'spotify:artist:' + 'a'.repeat(171),
    null,
  ]) {
    await assert.rejects(() => invalid.artist({ uri: bad }), /invalid uri/);
  }
  assert.equal(calls, 0);
});

function historyDouble(initialPath = '/') {
  const location = { pathname: initialPath, search: '', hash: '' };
  const pushed = [];
  const replaced = [];
  const apply = (path) => {
    const parsed = new URL(path, 'https://xpui.app.spotify.com');
    location.pathname = parsed.pathname;
    location.search = parsed.search;
    location.hash = parsed.hash;
  };
  const history = {
    location,
    push: (path) => {
      pushed.push(path);
      apply(path);
    },
    replace: (path) => {
      replaced.push(path);
      apply(path);
    },
  };
  return { history, pushed, replaced, location };
}

test('artist and album load lazily registered definitions and restore the borrowed route', async () => {
  const definitions = {};
  const fake = historyDouble('/');
  const { history, pushed, replaced } = fake;
  const originalPush = history.push;
  history.push = (path) => {
    originalPush(path);
    if (path.startsWith('/artist/')) definitions.queryArtistOverview = { name: 'queryArtistOverview' };
    if (path.startsWith('/album/')) definitions.getAlbum = { name: 'getAlbum' };
  };
  const { bridge } = makeScenario({
    Platform: { History: history },
    GraphQL: {
      Definitions: definitions,
      Request: async (def) => {
        if (def.name === 'queryArtistOverview') {
          return {
            data: {
              artistUnion: {
                __typename: 'Artist',
                uri: 'spotify:artist:a1',
                profile: { name: 'Lazy Artist' },
              },
            },
          };
        }
        if (def.name === 'getAlbum') {
          return {
            data: {
              albumUnion: {
                __typename: 'Album',
                uri: 'spotify:album:al1',
                name: 'Lazy Album',
                tracksV2: { totalCount: 0, items: [] },
              },
            },
          };
        }
        throw new Error('unexpected definition');
      },
    },
  });

  const artist = await bridge.execute({ op: 'artist', params: { uri: 'spotify:artist:a1' } });
  assert.equal(artist.available, true);
  assert.equal(artist.name, 'Lazy Artist');
  assert.deepEqual(plain(artist.topTracks), []);
  assert.equal(artist.topTracksDegraded, true);
  assert.equal(fake.location.pathname, '/');
  const album = await bridge.execute({ op: 'album', params: { uri: 'spotify:album:al1' } });
  assert.equal(album.available, true);
  assert.equal(album.name, 'Lazy Album');
  assert.deepEqual(pushed, ['/artist/a1', '/album/al1']);
  assert.deepEqual(replaced, ['/', '/']);
  assert.equal(fake.location.pathname, '/');
});

test('lazy route borrowing never displaces user navigation or non-root routes', async () => {
  // If the user navigates elsewhere while the definition wait is active, the
  // bridge must not replace their route, and may still use the loaded definition.
  const definitions = {};
  const fake = historyDouble('/');
  const originalPush = fake.history.push;
  fake.history.push = (path) => {
    originalPush(path);
    setTimeout(() => {
      fake.location.pathname = '/collection';
      definitions.queryArtistOverview = { name: 'queryArtistOverview' };
    }, 20);
  };
  const { bridge } = makeScenario({
    Platform: { History: fake.history },
    GraphQL: {
      Definitions: definitions,
      Request: async () => ({
        data: {
          artistUnion: {
            __typename: 'Artist',
            uri: 'spotify:artist:a1',
            profile: { name: 'Navigated Artist' },
          },
        },
      }),
    },
  });
  const navigated = await bridge.execute({ op: 'artist', params: { uri: 'spotify:artist:a1' } });
  assert.equal(navigated.available, true);
  assert.equal(navigated.name, 'Navigated Artist');
  assert.equal(fake.location.pathname, '/collection');
  assert.deepEqual(fake.pushed, ['/artist/a1']);
  assert.deepEqual(fake.replaced, []);

  // A non-bootable/other user route is never borrowed for a cold definition.
  const nonRoot = historyDouble('/playlist/abc');
  const cold = makeScenario({
    Platform: { History: nonRoot.history },
    GraphQL: {
      Definitions: {},
      Request: async () => {
        throw new Error('should not be called');
      },
    },
  }).bridge;
  const refused = await cold.execute({ op: 'album', params: { uri: 'spotify:album:al1' } });
  assert.equal(refused.available, false);
  assert.equal(refused.reason, 'unavailable');
  assert.deepEqual(nonRoot.pushed, []);
  assert.deepEqual(nonRoot.replaced, []);
});

test('lazy route borrow times out and restores the route when still ours', async () => {
  const fake = historyDouble('/');
  const { bridge } = makeScenario({
    Platform: { History: fake.history },
    GraphQL: {
      Definitions: {},
      Request: async () => {
        throw new Error('should not be called');
      },
    },
  });
  const started = Date.now();
  const result = await bridge.execute({ op: 'album', params: { uri: 'spotify:album:al1' } });
  const elapsed = Date.now() - started;
  assert.equal(result.available, false);
  assert.equal(result.reason, 'unavailable');
  assert.deepEqual(fake.pushed, ['/album/al1']);
  assert.deepEqual(fake.replaced, ['/']);
  assert.equal(fake.location.pathname, '/');
  assert.ok(elapsed >= bridge.detailLimits.albumDefinitionWaitMs - 100);
  assert.ok(elapsed < bridge.detailLimits.albumDefinitionWaitMs + 500);
});

test('artist reads overview and top tracks concurrently and caps hydration concurrency', async () => {
  const overviewDefinition = { name: 'queryArtistOverview' };
  const listDefinition = { name: 'getArtistNameAndTracks' };
  const trackDefinition = { name: 'getTrack' };
  let inFlight = 0;
  let maxInFlight = 0;
  let overviewStarted = 0;
  let listStarted = 0;
  let trackCalls = 0;
  const { bridge } = makeScenario({
    GraphQL: {
      Definitions: {
        queryArtistOverview: overviewDefinition,
        getArtistNameAndTracks: listDefinition,
        getTrack: trackDefinition,
      },
      Request: async (def, vars) => {
        if (def === overviewDefinition) {
          overviewStarted = Date.now();
          await new Promise((resolve) => setTimeout(resolve, 30));
          return {
            data: {
              artistUnion: {
                __typename: 'Artist',
                uri: 'spotify:artist:a1',
                profile: { name: 'Concurrent Artist' },
              },
            },
          };
        }
        if (def === listDefinition) {
          listStarted = Date.now();
          await new Promise((resolve) => setTimeout(resolve, 30));
          return {
            data: {
              artistUnion: {
                discography: {
                  topTracks: {
                    items: Array.from({ length: 10 }, (_, index) => ({
                      track: { uri: `spotify:track:top${index}` },
                    })),
                  },
                },
              },
            },
          };
        }
        trackCalls += 1;
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          await new Promise((resolve) => setTimeout(resolve, 20));
          return {
            data: {
              trackUnion: {
                __typename: 'Track',
                uri: vars.uri,
                name: `Track ${vars.uri}`,
                artists: { items: [{ profile: { name: 'Concurrent Artist' } }] },
                albumOfTrack: { name: 'Album' },
                duration: { totalMilliseconds: 100000 },
              },
            },
          };
        } finally {
          inFlight -= 1;
        }
      },
    },
  });
  const result = await bridge.execute({ op: 'artist', params: { uri: 'spotify:artist:a1' } });
  assert.equal(result.available, true);
  assert.equal(result.topTracks.length, 10);
  assert.equal('topTracksDegraded' in result, false);
  assert.equal(trackCalls, 10);
  assert.ok(maxInFlight <= bridge.detailLimits.topTrackConcurrency);
  assert.ok(maxInFlight >= 2);
  assert.ok(Math.abs(overviewStarted - listStarted) < 25, 'overview and top-track list should overlap');
});

test('artist preserves overview with an honest degraded indicator when optional tracks time out', async () => {
  const overviewDefinition = { name: 'queryArtistOverview' };
  const { bridge } = makeScenario({
    GraphQL: {
      Definitions: {
        queryArtistOverview: overviewDefinition,
        getArtistNameAndTracks: { name: 'getArtistNameAndTracks' },
        getTrack: { name: 'getTrack' },
      },
      Request: async (def) => {
        if (def === overviewDefinition) {
          return {
            data: {
              artistUnion: {
                __typename: 'Artist',
                uri: 'spotify:artist:a1',
                profile: { name: 'Slow Tracks Artist' },
                discography: {
                  albums: { items: [{ uri: 'spotify:album:al1', name: 'Still Here' }] },
                },
              },
            },
          };
        }
        return new Promise(() => {});
      },
    },
  });
  const started = Date.now();
  const result = await bridge.execute({ op: 'artist', params: { uri: 'spotify:artist:a1' } });
  const elapsed = Date.now() - started;
  assert.equal(result.available, true);
  assert.equal(result.name, 'Slow Tracks Artist');
  assert.equal(result.albums.length, 1);
  assert.deepEqual(plain(result.topTracks), []);
  assert.equal(result.topTracksDegraded, true);
  assert.ok(
    elapsed < bridge.detailLimits.artistTotalBudgetMs + 500,
    `artist operation exceeded budget (${elapsed}ms)`,
  );
  assert.ok(elapsed >= bridge.detailLimits.topTrackListTimeoutMs - 100);
});

test('artist stops scheduling late hydration work at the operation deadline', async () => {
  const overviewDefinition = { name: 'queryArtistOverview' };
  const listDefinition = { name: 'getArtistNameAndTracks' };
  const trackDefinition = { name: 'getTrack' };
  let trackCalls = 0;
  const { bridge } = makeScenario({
    GraphQL: {
      Definitions: {
        queryArtistOverview: overviewDefinition,
        getArtistNameAndTracks: listDefinition,
        getTrack: trackDefinition,
      },
      Request: async (def) => {
        if (def === overviewDefinition) {
          return {
            data: {
              artistUnion: {
                __typename: 'Artist',
                uri: 'spotify:artist:a1',
                profile: { name: 'Hanging Tracks Artist' },
              },
            },
          };
        }
        if (def === listDefinition) {
          return {
            data: {
              artistUnion: {
                discography: {
                  topTracks: {
                    items: Array.from({ length: 10 }, (_, index) => ({
                      track: { uri: `spotify:track:top${index}` },
                    })),
                  },
                },
              },
            },
          };
        }
        trackCalls += 1;
        return new Promise(() => {});
      },
    },
  });
  const started = Date.now();
  const result = await bridge.execute({ op: 'artist', params: { uri: 'spotify:artist:a1' } });
  const elapsed = Date.now() - started;
  assert.equal(result.available, true);
  assert.equal(result.name, 'Hanging Tracks Artist');
  assert.deepEqual(plain(result.topTracks), []);
  assert.equal(result.topTracksDegraded, true);
  assert.ok(
    trackCalls < bridge.detailLimits.topTrackLimit,
    `late hydration requests were scheduled (${trackCalls})`,
  );
  assert.ok(
    elapsed < bridge.detailLimits.artistTotalBudgetMs + 500,
    `hydration exceeded budget (${elapsed}ms)`,
  );
  // Leave no window for workers to keep scheduling after the operation returned.
  const scheduledAtReturn = trackCalls;
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(trackCalls, scheduledAtReturn);
});

test('album normalizes metadata, ordered tracks, playability and paging variables', async () => {
  const albumDefinition = { name: 'getAlbum' };
  const calls = [];
  const { bridge } = makeScenario({
    GraphQL: {
      Definitions: { getAlbum: albumDefinition },
      Request: async (def, vars) => {
        assert.equal(def, albumDefinition);
        calls.push(vars);
        return {
          data: {
            albumUnion: {
              __typename: 'Album',
              uri: 'spotify:album:album1',
              name: '  Fixture Album\u0007  ',
              type: 'EP',
              coverArt: { sources: [{ url: 'spotify:image:cover' }] },
              artists: {
                items: [
                  {
                    uri: 'spotify:artist:artist1',
                    profile: { name: 'Artist One' },
                    visuals: { avatarImage: { sources: [{ url: 'spotify:image:a1' }] } },
                  },
                  { uri: 'https://evil.example/artist', profile: { name: 'Bad Link' } },
                  { uri: 'spotify:artist:artist2', profile: { name: 'Artist Two' } },
                ],
              },
              date: { year: 2024, isoString: '2024-05-10T00:00:00Z' },
              copyright: {
                items: [
                  { text: '\u2117 2024 Fixture Records' },
                  { text: '  ' },
                  { text: 'Second line' },
                  { text: 'Third line' },
                  { text: 'Fourth line' },
                  { text: 'Fifth line' },
                ],
              },
              tracksV2: {
                totalCount: 4,
                items: [
                  {
                    track: {
                      uri: 'spotify:track:t1',
                      name: 'Track One',
                      trackNumber: 1,
                      discNumber: 1,
                      artists: { items: [{ profile: { name: 'Artist One' } }] },
                      duration: { totalMilliseconds: 100000 },
                      playability: { playable: true },
                    },
                  },
                  null,
                  {
                    track: {
                      uri: 'spotify:track:t2',
                      name: 'Track Two',
                      trackNumber: 2,
                      discNumber: 1,
                      artists: {
                        items: [{ profile: { name: 'Artist One' } }, { profile: { name: 'Artist Two' } }],
                      },
                      duration: { milliseconds: 120000 },
                      playability: { playable: false },
                    },
                  },
                  { track: { uri: 'https://evil.example/track', name: 'Bad Track' } },
                  {
                    track: {
                      uri: 'spotify:track:t3',
                      name: 'Track Three',
                      duration: { totalMilliseconds: 130000 },
                    },
                  },
                ],
              },
            },
          },
        };
      },
    },
  });

  const result = await bridge.execute({
    op: 'album',
    params: { uri: 'spotify:album:album1', offset: 1, limit: 2 },
  });
  assert.deepEqual(plain(calls), [
    { uri: 'spotify:album:album1', locale: 'en', offset: 1, limit: 2 },
  ]);
  assert.equal(result.source, 'client');
  assert.equal(result.available, true);
  assert.equal(result.name, 'Fixture Album');
  assert.equal(result.image, 'https://i.scdn.co/image/cover');
  assert.equal(result.albumType, 'EP');
  assert.equal(result.releaseDate, '2024-05-10');
  assert.equal(result.year, 2024);
  assert.deepEqual(plain(result.artists), [
    { name: 'Artist One', uri: 'spotify:artist:artist1', image: 'https://i.scdn.co/image/a1' },
    { name: 'Bad Link' },
    { name: 'Artist Two', uri: 'spotify:artist:artist2' },
  ]);
  assert.deepEqual(plain(result.copyrights), [
    '\u2117 2024 Fixture Records',
    'Second line',
    'Third line',
    'Fourth line',
  ]);
  assert.equal(result.offset, 1);
  assert.equal(result.limit, 2);
  assert.equal(result.total, 4);
  assert.equal(result.hasMore, true);
  assert.deepEqual(
    plain(result.tracks.map((track) => track.uri)),
    ['spotify:track:t1', 'spotify:track:t2'],
  );
  assert.deepEqual(plain(result.tracks[0]), {
    uri: 'spotify:track:t1',
    name: 'Track One',
    artists: ['Artist One'],
    album: 'Fixture Album',
    durationMs: 100000,
    image: 'https://i.scdn.co/image/cover',
  });
  assert.deepEqual(plain(result.tracks[1]), {
    uri: 'spotify:track:t2',
    name: 'Track Two',
    artists: ['Artist One', 'Artist Two'],
    album: 'Fixture Album',
    durationMs: 120000,
    image: 'https://i.scdn.co/image/cover',
    playable: false,
  });
  assert.equal(JSON.stringify(result).includes('tracksV2'), false);
  assert.equal(JSON.stringify(result).includes('evil.example'), false);

  const capped = await bridge.execute({
    op: 'album',
    params: { uri: 'spotify:album:album1', limit: 999 },
  });
  assert.equal(calls[1].limit, bridge.detailLimits.albumPageMax);
  assert.equal(capped.limit, bridge.detailLimits.albumPageMax);
});

test('album handles fallback definition, unsupported, missing and invalid inputs', async () => {
  const uri = 'spotify:album:album1';
  const emptyAlbum = {
    __typename: 'Album',
    uri,
    name: 'Bare Album',
    tracksV2: { totalCount: 0, items: [] },
  };
  const fallback = makeScenario({
    GraphQL: {
      Definitions: { queryAlbumTracks: { name: 'queryAlbumTracks' } },
      Request: async (def, vars) => {
        assert.equal(def.name, 'queryAlbumTracks');
        assert.deepEqual(plain(vars), { uri, locale: 'en', offset: 0, limit: 50 });
        return { data: { albumUnion: emptyAlbum } };
      },
    },
  }).bridge;
  const bare = await fallback.execute({ op: 'album', params: { uri } });
  assert.equal(bare.available, true);
  assert.equal(bare.name, 'Bare Album');
  assert.deepEqual(plain(bare.artists), []);
  assert.deepEqual(plain(bare.copyrights), []);
  assert.deepEqual(plain(bare.tracks), []);
  assert.equal(bare.total, 0);
  assert.equal(bare.hasMore, false);
  assert.equal('releaseDate' in bare, false);

  const unavailableBase = {
    source: 'client',
    uri,
    available: false,
    artists: [],
    copyrights: [],
    tracks: [],
    offset: 0,
    limit: 50,
    total: 0,
    hasMore: false,
  };
  const unsupported = makeScenario({ GraphQL: { Definitions: {} } }).bridge;
  assert.deepEqual(plain(await unsupported.execute({ op: 'album', params: { uri } })), {
    ...unavailableBase,
    reason: 'unsupported',
  });
  const notFound = makeScenario({
    GraphQL: {
      Definitions: { getAlbum: { name: 'getAlbum' } },
      Request: async () => ({ data: { albumUnion: { __typename: 'NotFound' } } }),
    },
  }).bridge;
  assert.deepEqual(plain(await notFound.execute({ op: 'album', params: { uri } })), {
    ...unavailableBase,
    reason: 'not_found',
  });
  for (const payload of [
    { data: { albumUnion: { __typename: 'UnknownShape' } } },
    { data: {} },
    { data: { albumUnion: {} } },
  ]) {
    const unknownShape = makeScenario({
      GraphQL: {
        Definitions: { getAlbum: { name: 'getAlbum' } },
        Request: async () => payload,
      },
    }).bridge;
    const result = await unknownShape.execute({ op: 'album', params: { uri } });
    assert.equal(result.available, false);
    assert.equal(result.reason, 'unavailable');
  }

  const failing = makeScenario({
    GraphQL: {
      Definitions: { getAlbum: { name: 'getAlbum' } },
      Request: async () => ({ errors: [{ message: 'album failure token=secret-cookie' }] }),
    },
  }).bridge;
  await assert.rejects(
    () => failing.execute({ op: 'album', params: { uri } }),
    (error) => {
      assert.match(error.message, /album details are unavailable/);
      assert.equal(error.message.includes('secret'), false);
      return true;
    },
  );

  let calls = 0;
  const invalid = makeScenario({
    GraphQL: {
      Definitions: { getAlbum: { name: 'getAlbum' } },
      Request: async () => {
        calls += 1;
        return { data: { albumUnion: emptyAlbum } };
      },
    },
  }).bridge;
  for (const bad of [
    '',
    'spotify:artist:artist1',
    'spotify:album:',
    'spotify:album:bad!id',
    'https://evil.example/album',
    'spotify:album:' + 'a'.repeat(171),
    null,
  ]) {
    await assert.rejects(() => invalid.album({ uri: bad }), /invalid uri/);
  }
  assert.equal(calls, 0);
});

test('album paging works when totalCount is missing', async () => {
  const uri = 'spotify:album:album1';
  const trackEntry = (id, name) => ({
    track: {
      uri: `spotify:track:${id}`,
      name,
      artists: { items: [{ profile: { name: 'Artist' } }] },
      duration: { totalMilliseconds: 1000 },
    },
  });
  const pages = {
    '0:2': {
      totalCount: undefined,
      pagingInfo: { nextOffset: 2 },
      items: [trackEntry('t1', 'Track One'), trackEntry('t2', 'Track Two')],
    },
    '2:2': {
      pagingInfo: { nextOffset: null },
      items: [trackEntry('t3', 'Track Three')],
    },
    '0:5': {
      items: [trackEntry('t1', 'Track One'), trackEntry('t2', 'Track Two')],
    },
    '4:2': {
      items: [trackEntry('t5', 'Track Five'), trackEntry('t6', 'Track Six')],
    },
  };
  const { bridge } = makeScenario({
    GraphQL: {
      Definitions: { getAlbum: { name: 'getAlbum' } },
      Request: async (_def, vars) => {
        const page = pages[`${vars.offset}:${vars.limit}`];
        return {
          data: {
            albumUnion: {
              __typename: 'Album',
              uri,
              name: 'Paginated Album',
              tracksV2: page,
            },
          },
        };
      },
    },
  });

  const first = await bridge.execute({ op: 'album', params: { uri, offset: 0, limit: 2 } });
  assert.equal(first.available, true);
  assert.equal(first.total, 0);
  assert.equal(first.hasMore, true);
  assert.deepEqual(plain(first.tracks.map((track) => track.uri)), [
    'spotify:track:t1',
    'spotify:track:t2',
  ]);

  const second = await bridge.execute({ op: 'album', params: { uri, offset: 2, limit: 2 } });
  assert.equal(second.total, 0);
  assert.equal(second.hasMore, false);
  assert.deepEqual(plain(second.tracks.map((track) => track.uri)), ['spotify:track:t3']);

  const partialPage = await bridge.execute({ op: 'album', params: { uri, offset: 0, limit: 5 } });
  assert.equal(partialPage.hasMore, false);
  assert.equal(partialPage.tracks.length, 2);

  const fullPageWithoutNext = await bridge.execute({
    op: 'album',
    params: { uri, offset: 4, limit: 2 },
  });
  assert.equal(fullPageWithoutNext.total, 0);
  assert.equal(fullPageWithoutNext.hasMore, true);
});

test('lyrics reads Spotify color-lyrics v2 with normalized synced lines only', async () => {
  const calls = [];
  const { bridge } = makeScenario({
    CosmosAsync: {
      get: async (url) => {
        calls.push(url);
        return {
          lyrics: {
            syncType: 'LINE_SYNCED',
            lines: [
              { startTimeMs: '0', words: 'Synthetic opening line' },
              { startTimeMs: 4200, words: '  Synthetic second\tline\u0007  ' },
              { startTimeMs: '9000', words: 'Third synthetic line' },
            ],
          },
        };
      },
    },
  });

  const uri = 'spotify:track:abc123';
  const result = await bridge.lyrics({ uri });
  assert.deepEqual(calls, [
    'https://spclient.wg.spotify.com/color-lyrics/v2/track/abc123?format=json&vocalRemoval=false&market=from_token',
  ]);
  assert.deepEqual(plain(result), {
    uri,
    available: true,
    synced: true,
    lines: [
      { startTimeMs: 0, text: 'Synthetic opening line' },
      { startTimeMs: 4200, text: 'Synthetic second line' },
      { startTimeMs: 9000, text: 'Third synthetic line' },
    ],
  });
  assert.equal(JSON.stringify(result).includes('Synthetic'), true);
  assert.equal(JSON.stringify(result).includes('syncType'), false);

  const viaExecute = await bridge.execute({ op: 'lyrics', params: { uri } });
  assert.equal(viaExecute.available, true);
  assert.equal(viaExecute.lines.length, 3);
});

test('lyrics keeps plain unsynced text and reports honest unavailable states', async () => {
  let response = {
    lyrics: {
      syncType: 'UNSYNCED',
      lines: [
        { words: 'Synthetic verse one' },
        { words: '' },
        { words: 'Synthetic verse two' },
      ],
    },
  };
  let failure = null;
  const { bridge } = makeScenario({
    CosmosAsync: {
      get: async () => {
        if (failure) throw failure;
        return response;
      },
    },
  });
  const uri = 'spotify:track:plain123';

  assert.deepEqual(plain(await bridge.lyrics({ uri })), {
    uri,
    available: true,
    synced: false,
    lines: [
      { startTimeMs: 0, text: 'Synthetic verse one' },
      { startTimeMs: 0, text: '' },
      { startTimeMs: 0, text: 'Synthetic verse two' },
    ],
  });

  response = {};
  assert.deepEqual(plain(await bridge.lyrics({ uri })), {
    uri,
    available: false,
    synced: false,
    lines: [],
    reason: 'no_lyrics',
  });

  response = { lyrics: { syncType: 'INSTRUMENTAL', lines: [] } };
  assert.deepEqual(plain(await bridge.lyrics({ uri })), {
    uri,
    available: false,
    synced: false,
    lines: [],
    reason: 'instrumental',
  });

  response = { lyrics: { syncType: 'WORD_SYNCED', lines: [{ words: 'ignored' }] } };
  assert.deepEqual(plain(await bridge.lyrics({ uri })), {
    uri,
    available: false,
    synced: false,
    lines: [],
    reason: 'unsupported',
  });

  response = { lyrics: { syncType: 'LINE_SYNCED', lines: [{ words: 'missing timing' }] } };
  assert.deepEqual(plain(await bridge.lyrics({ uri })), {
    uri,
    available: false,
    synced: false,
    lines: [],
    reason: 'unsupported',
  });

  const notFound = Object.assign(new Error('not found'), { status: 404 });
  failure = notFound;
  assert.deepEqual(plain(await bridge.lyrics({ uri })), {
    uri,
    available: false,
    synced: false,
    lines: [],
    reason: 'no_lyrics',
  });

  const limited = Object.assign(new Error('rate limited'), { status: 429, retryAfter: '9' });
  failure = limited;
  await assert.rejects(
    () => bridge.lyrics({ uri }),
    (error) => {
      const details = bridge.errorDetails(error);
      assert.equal(details.status, 429);
      assert.equal(details.retryAfter, '9');
      return true;
    },
  );
});

test('lyrics validates track URIs, caps size and sanitizes text and timestamps', async () => {
  let calls = 0;
  let response = {
    lyrics: {
      syncType: 'LINE_SYNCED',
      lines: [
        { startTimeMs: 0, words: '  Synthetic\u200b first\nline  ' },
        { startTimeMs: 100, words: 'a'.repeat(350) },
        { startTimeMs: 50, words: 'out of order is skipped' },
        { startTimeMs: 150, words: 'contains "quotes" and \\ slashes' },
        { startTimeMs: 200, words: '' },
        { startTimeMs: -1, words: 'negative time is skipped' },
        { startTimeMs: 86_400_001, words: 'overlong time is skipped' },
      ],
    },
  };
  const { bridge } = makeScenario({
    CosmosAsync: {
      get: async () => {
        calls += 1;
        return response;
      },
    },
  });
  const uri = 'spotify:track:abc123';

  for (const invalid of [
    '',
    'spotify:album:abc123',
    'spotify:track:',
    'spotify:track:bad!id',
    'https://evil.example/track',
    'spotify:track:' + 'a'.repeat(171),
    null,
  ]) {
    await assert.rejects(() => bridge.lyrics({ uri: invalid }), /invalid uri/);
  }
  assert.equal(calls, 0);

  const result = await bridge.lyrics({ uri });
  assert.equal(result.available, true);
  assert.equal(result.synced, true);
  assert.deepEqual(plain(result.lines), [
    { startTimeMs: 0, text: 'Synthetic first line' },
    { startTimeMs: 100, text: 'a'.repeat(bridge.lyricsLimits.maxTextChars) },
    { startTimeMs: 150, text: 'contains "quotes" and \\ slashes' },
  ]);
  assert.ok(result.lines.every((line) => line.text.length <= bridge.lyricsLimits.maxTextChars));

  calls = 0;
  response = {
    lyrics: {
      syncType: 'LINE_SYNCED',
      lines: Array.from({ length: 650 }, (_, index) => ({
        startTimeMs: index * 1000,
        words: `Synthetic line ${index}`,
      })),
    },
  };
  const capped = await bridge.lyrics({ uri });
  assert.equal(calls, 1);
  assert.equal(capped.lines.length, bridge.lyricsLimits.maxLines);
  assert.equal(capped.lines.at(-1).text, 'Synthetic line 499');

  response = {
    lyrics: {
      syncType: 'UNSYNCED',
      lines: Array.from({ length: 600 }, () => ({ words: '"'.repeat(300) })),
    },
  };
  const bytesCapped = await bridge.lyrics({ uri });
  assert.ok(bytesCapped.available);
  assert.ok(bytesCapped.lines.length > 0);
  assert.ok(bytesCapped.lines.length < bridge.lyricsLimits.maxLines);
  assert.ok(JSON.stringify(bytesCapped.lines).length <= bridge.lyricsLimits.maxTextBytes);

  response = { lyrics: { syncType: 'LINE_SYNCED', lines: [{ startTimeMs: -1, words: 'bad' }] } };
  assert.equal((await bridge.lyrics({ uri })).reason, 'unsupported');
  response = { lyrics: { syncType: 'UNSYNCED', lines: [{ words: 123 }] } };
  assert.equal((await bridge.lyrics({ uri })).reason, 'no_lyrics');

  const missing = makeScenario({ CosmosAsync: undefined });
  await assert.rejects(() => missing.bridge.lyrics({ uri }), /Spotify lyrics are unavailable/);
});

test('artist normalizes additional appearances and radio sections only when they contain data', async () => {
  const overviewDefinition = { name: 'queryArtistOverview' };
  const { bridge } = makeScenario({
    GraphQL: {
      Definitions: { queryArtistOverview: overviewDefinition },
      Request: async () => ({
        data: {
          artistUnion: {
            __typename: 'Artist',
            uri: 'spotify:artist:artist1',
            profile: { name: 'Fixture Artist' },
            appearsOn: {
              items: [
                {
                  uri: 'spotify:album:appears1',
                  name: 'Featured Album',
                  type: 'ALBUM',
                  coverArt: { sources: [{ url: 'https://i.scdn.co/image/appears1' }] },
                },
                { uri: 'spotify:album:appears1', name: 'Duplicate Album' },
                { uri: 'https://evil.example/album', name: 'Bad Album' },
              ],
            },
            discography: {
              radio: {
                items: [
                  {
                    uri: 'spotify:artist:station1',
                    profile: { name: 'Artist Radio' },
                    visuals: { avatarImage: { sources: [{ url: 'spotify:image:station1' }] } },
                  },
                  {
                    uri: 'spotify:playlist:radio1',
                    name: 'Artist Radio Mix',
                    ownerV2: { data: { name: 'Spotify' } },
                    attributes: { trackCount: 30 },
                  },
                ],
              },
            },
          },
        },
      }),
    },
  });
  const result = await bridge.execute({
    op: 'artist',
    params: { uri: 'spotify:artist:artist1' },
  });
  assert.equal(result.available, true);
  assert.equal(result.sections.length, 2);
  assert.equal(result.sections[0].title, 'Appears on');
  assert.deepEqual(plain(result.sections[0].albums.map((album) => album.uri)), [
    'spotify:album:appears1',
  ]);
  assert.equal(result.sections[0].albums[0].image, 'https://i.scdn.co/image/appears1');
  assert.equal(result.sections[1].title, 'Radio');
  assert.equal(result.sections[1].artists[0].name, 'Artist Radio');
  assert.equal(result.sections[1].artists[0].image, 'https://i.scdn.co/image/station1');
  assert.equal(result.sections[1].playlists[0].name, 'Artist Radio Mix');
  assert.equal(JSON.stringify(result).includes('evil.example'), false);

  const empty = makeScenario({
    GraphQL: {
      Definitions: { queryArtistOverview: overviewDefinition },
      Request: async () => ({
        data: {
          artistUnion: {
            __typename: 'Artist',
            uri: 'spotify:artist:artist1',
            profile: { name: 'Fixture Artist' },
            appearsOn: { items: [] },
            radio: { items: [] },
          },
        },
      }),
    },
  }).bridge;
  const emptyResult = await empty.execute({
    op: 'artist',
    params: { uri: 'spotify:artist:artist1' },
  });
  assert.equal('sections' in emptyResult, false);
});
