import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { JellyfinBridge, deriveFromFilename, normalizeMusicText, scoreJellyfinMatch, type TasteTrack } from './jellyfin.ts';
import { nodeRuntime } from './runtime-node.ts';
import { provideRuntime } from './runtime.ts';

provideRuntime(await nodeRuntime());

const track: TasteTrack = {
  id: 'spotify-track',
  name: 'Signal in the Static',
  album_id: 'spotify-album',
  album: 'Night Drive',
  artists: 'Local Signals',
  duration_ms: 252_000,
  disc_number: 1,
  track_number: 3,
  image_url: null,
};

test('normalizes punctuation, accents, ampersands, and featured artists', () => {
  assert.equal(normalizeMusicText('Beyonc\u00e9 & JAY-Z (Live)'), 'beyonce and jay z live');
  assert.equal(normalizeMusicText('Local Signals feat. Guest'), 'local signals');
  assert.equal(normalizeMusicText('日出東方 唯我不敗'), '日出東方 唯我不敗');
  assert.equal(normalizeMusicText('Sigur Rós – Ágætis byrjun'), 'sigur ros agætis byrjun');
});

test('requires an exact normalized track title', () => {
  assert.equal(scoreJellyfinMatch(track, { Id: '1', Name: 'A Different Song' } as never), -1);
});

test('strongly scores album, artist, duration, and track-number agreement', () => {
  const score = scoreJellyfinMatch(track, {
    Id: '1',
    Name: 'Signal in the Static',
    Album: 'Night Drive',
    Artists: ['Local Signals'],
    RunTimeTicks: 2_520_000_000,
    ParentIndexNumber: 1,
    IndexNumber: 3,
  } as never);
  assert.equal(score, 14);
});

test('derives artist, album, and track number from an unprobed Lidarr filename', () => {
  const derived = deriveFromFilename({ Id: '1', Name: 'Local Signals - Night Drive - 03 - Signal in the Static' } as never);
  assert.equal(derived.Name, 'Signal in the Static');
  assert.equal(derived.Album, 'Night Drive');
  assert.deepEqual(derived.Artists, ['Local Signals']);
  assert.equal(derived.IndexNumber, 3);
  assert.equal(scoreJellyfinMatch(track, derived), 11);
});

test('derivation keeps dashes in the title, reads DNN disc numbers, and skips odd shapes', () => {
  const dashed = deriveFromFilename({ Id: '1', Name: 'Band - Album - 204 - Title - The Reprise' } as never);
  assert.equal(dashed.Name, 'Title - The Reprise');
  assert.equal(dashed.ParentIndexNumber, 2);
  assert.equal(dashed.IndexNumber, 4);
  const odd = deriveFromFilename({ Id: '1', Name: 'Just a Regular - Song Title' } as never);
  assert.equal(odd.Name, 'Just a Regular - Song Title');
  assert.equal(odd.Album, undefined);
});

test('derivation never overrides real tag metadata', () => {
  const tagged = deriveFromFilename({ Id: '1', Name: 'A - B - 01 - C', Artists: ['Real Artist'] } as never);
  assert.equal(tagged.Name, 'A - B - 01 - C');
  assert.equal(tagged.Album, undefined);
});

test('reads artist credit from AlbumArtists {Id, Name} pairs, as Jellyfin serializes them', () => {
  const score = scoreJellyfinMatch(track, {
    Id: '1',
    Name: 'Signal in the Static',
    Album: 'Night Drive',
    AlbumArtists: [{ Id: 'abc', Name: 'Local Signals' }],
  } as never);
  assert.equal(score, 10);
});

// SPOT-25. Name, artist and track number score 8, the threshold, so a
// same-named recording of a different length on another album resolved.
test('a same-named track of a different length is not a candidate at all', () => {
  const otherTake = {
    Id: '3',
    Name: 'Signal in the Static',
    Album: 'Live at the Static',
    Artists: ['Local Signals'],
    IndexNumber: 3,
    RunTimeTicks: 3_610_000_000, // 361 s against the track's 252 s
  } as never;
  assert.equal(scoreJellyfinMatch(track, otherTake), -1);
  // Inside the tolerance it is the same recording and scores as before.
  const sameTake = { ...(otherTake as object), RunTimeTicks: 2_560_000_000 } as never;
  assert.equal(scoreJellyfinMatch(track, sameTake), 4 + 3 + 1 + 1);
  // Jellyfin not knowing the length is not evidence of anything.
  const unknown = { ...(otherTake as object), RunTimeTicks: undefined } as never;
  assert.equal(scoreJellyfinMatch(track, unknown), 4 + 3 + 1);
});

test('does not over-score a same-title track by another artist and album', () => {
  const score = scoreJellyfinMatch(track, {
    Id: '2',
    Name: 'Signal in the Static',
    Album: 'Elsewhere',
    Artists: ['Someone Else'],
    // No length: a 180 s runtime would now reject it outright, and this test
    // is about the artist and album not adding up, not the length gate.
  } as never);
  assert.equal(score, 4);
});

test('indexes Jellyfin audio, matches safely, and forwards range requests', async () => {
  let seenRange = '';
  const mock = http.createServer((req, res) => {
    assert.equal(req.headers['x-emby-token'], 'fixture-key');
    if (req.url?.startsWith('/Items?')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        TotalRecordCount: 2,
        Items: [
          { Id: 'wrong', Name: track.name, Album: 'Elsewhere', Artists: ['Someone Else'], RunTimeTicks: 1_800_000_000 },
          { Id: 'right', Name: track.name, Album: track.album, Artists: [track.artists], RunTimeTicks: 2_520_000_000, IndexNumber: 3, ParentIndexNumber: 1, Container: 'flac', Path: '/eliot-media/music/Local Signals/track.flac' },
        ],
      }));
      return;
    }
    if (req.url?.startsWith('/Audio/right/stream')) {
      seenRange = req.headers.range ?? '';
      res.writeHead(206, { 'content-type': 'audio/flac', 'content-range': 'bytes 0-3/4' });
      res.end('data');
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => mock.listen(0, '127.0.0.1', resolve));
  const address = mock.address();
  assert(address && typeof address === 'object');
  process.env.JELLYFIN_URL = `http://127.0.0.1:${address.port}`;
  process.env.JELLYFIN_API_KEY = 'fixture-key';

  try {
    const bridge = new JellyfinBridge();
    const status = await bridge.status();
    assert.equal(status.state, 'ready');
    assert.equal(status.audioItems, 2);
    const match = await bridge.match(track);
    assert.equal(match?.itemId, 'right');
    assert.equal(match?.container, 'flac');
    assert.equal(match?.path, '/eliot-media/music/Local Signals/track.flac');
    assert.equal(match?.durationMs, 252_000, 'the file length is what the position bar is drawn against');
    const response = await bridge.stream(match!.itemId, 'bytes=0-3');
    assert.equal(response.status, 206);
    assert.equal(seenRange, 'bytes=0-3');
    assert.equal(await response.text(), 'data');
  } finally {
    delete process.env.JELLYFIN_URL;
    delete process.env.JELLYFIN_API_KEY;
    await new Promise<void>((resolve, reject) => mock.close((err) => err ? reject(err) : resolve()));
  }
});

// Rebuilding the index means asking Jellyfin for every audio item it holds,
// which on the Pi takes about seventeen seconds. It used to sit directly in
// front of playback, so the first track played after any five-minute gap
// stalled for that long. These pin the behaviour that fixed it.
//
// Deterministic rather than timed: the second /Items request HANGS until the
// test releases it, so "did not wait for the rebuild" is the difference
// between passing and hanging, not a stopwatch reading.
async function withSlowIndex(
  items: (round: number) => unknown[],
  body: (bridge: JellyfinBridge, release: () => void) => Promise<void>,
): Promise<void> {
  let round = 0;
  // The gate exists before the server does, so releasing it early is safe -
  // awaiting an already-open gate just continues.
  let open = () => { /* replaced below */ };
  const gate = new Promise<void>((resolve) => { open = resolve; });
  const mock = http.createServer(async (req, res) => {
    if (req.url?.startsWith('/Items?')) {
      round += 1;
      if (round > 1) await gate;      // every rebuild waits to be let go
      const payload = items(round);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ TotalRecordCount: payload.length, Items: payload }));
      return;
    }
    if (req.url?.startsWith('/Library/Refresh')) {
      res.writeHead(204).end();
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => mock.listen(0, '127.0.0.1', resolve));
  const address = mock.address();
  assert(address && typeof address === 'object');
  process.env.JELLYFIN_URL = `http://127.0.0.1:${address.port}`;
  process.env.JELLYFIN_API_KEY = 'fixture-key';
  try {
    await body(new JellyfinBridge(), open);
  } finally {
    open();                            // never leave a request hanging
    delete process.env.JELLYFIN_URL;
    delete process.env.JELLYFIN_API_KEY;
    await new Promise<void>((resolve, reject) => mock.close((err) => err ? reject(err) : resolve()));
  }
}

const indexed = (id: string, name: string) => ({
  Id: id, Name: name, Album: track.album, Artists: [track.artists],
  RunTimeTicks: 2_520_000_000, IndexNumber: 3, ParentIndexNumber: 1,
  Container: 'flac', Path: `/eliot-media/music/Local Signals/${id}.flac`,
});

test('a stale index answers immediately while it rebuilds behind you', { timeout: 5_000 }, async () => {
  await withSlowIndex(() => [indexed('right', track.name)], async (bridge, release) => {
    assert.equal((await bridge.status()).state, 'ready');
    // A Jellyfin scan used to throw the index away; now it only marks it.
    await bridge.refreshLibrary();
    // This must NOT wait for the rebuild - which is hanging - to answer.
    const match = await bridge.match(track);
    assert.equal(match?.itemId, 'right', 'a known track must resolve from the index we already hold');
    release();
  });
});

test('a miss waits for the rebuild rather than calling a track missing', { timeout: 5_000 }, async () => {
  const fresh: TasteTrack = { ...track, name: 'Arrived After The Index' };
  await withSlowIndex(
    (round) => round === 1
      ? [indexed('right', track.name)]
      : [indexed('right', track.name), indexed('newcomer', fresh.name)],
    async (bridge, release) => {
      assert.equal((await bridge.status()).state, 'ready');
      await bridge.refreshLibrary();
      const pending = bridge.match(fresh);      // misses the stale index
      release();                                 // let the rebuild land
      assert.equal((await pending)?.itemId, 'newcomer',
        'a file that landed after the index was built must still resolve');
    },
  );
});

// Jellyfin cannot watch the NFS mount, so it has to be told when audio lands.
// Telling it used to mean scanning all seven libraries on this server -
// movies and series on the CIFS NAS included - to notice one new single.
test('a scan is asked of the music library alone, never the whole server', async () => {
  const asked: string[] = [];
  const mock = http.createServer((req, res) => {
    asked.push(`${req.method} ${req.url?.split('?')[0]}`);
    if (req.url?.startsWith('/Library/VirtualFolders')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify([
        { ItemId: 'movies-id', CollectionType: 'movies', Locations: ['/movies'] },
        { ItemId: 'music-id', CollectionType: 'music', Locations: ['/eliot-media/music'] },
      ]));
      return;
    }
    res.writeHead(204).end();
  });
  await new Promise<void>((resolve) => mock.listen(0, '127.0.0.1', resolve));
  const address = mock.address();
  assert(address && typeof address === 'object');
  process.env.JELLYFIN_URL = `http://127.0.0.1:${address.port}`;
  process.env.JELLYFIN_API_KEY = 'fixture-key';
  try {
    const bridge = new JellyfinBridge();
    await bridge.refreshLibrary();
    assert.ok(asked.includes('POST /Items/music-id/Refresh'), `asked: ${asked.join(', ')}`);
    assert.ok(!asked.includes('POST /Library/Refresh'), 'must not scan every library');
    await bridge.refreshLibrary();
    assert.equal(asked.filter((at) => at.includes('VirtualFolders')).length, 1, 'id is looked up once');
  } finally {
    delete process.env.JELLYFIN_URL;
    delete process.env.JELLYFIN_API_KEY;
    await new Promise<void>((resolve, reject) => mock.close((err) => err ? reject(err) : resolve()));
  }
});

test('changed paths are reported as Jellyfin spells them, folders deduped', async () => {
  let posted: { Updates: { Path: string }[] } | null = null;
  const mock = http.createServer(async (req, res) => {
    if (req.url?.startsWith('/Library/Media/Updated')) {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      posted = JSON.parse(Buffer.concat(chunks).toString());
    }
    res.writeHead(204).end();
  });
  await new Promise<void>((resolve) => mock.listen(0, '127.0.0.1', resolve));
  const address = mock.address();
  assert(address && typeof address === 'object');
  process.env.JELLYFIN_URL = `http://127.0.0.1:${address.port}`;
  process.env.JELLYFIN_API_KEY = 'fixture-key';
  try {
    await new JellyfinBridge().mediaChanged([
      '/data/library/music/Clark/Cave Dog',          // the worker's spelling
      '/data/library/music/Clark/Cave Dog',          // said twice, sent once
      '/eliot-media/music/_Singles/Yppah',           // already Jellyfin's
      '/somewhere/else/entirely',                    // not ours: dropped
    ]);
    assert.deepEqual(posted?.Updates.map((u) => u.Path), [
      '/eliot-media/music/Clark/Cave Dog',
      '/eliot-media/music/_Singles/Yppah',
    ]);
  } finally {
    delete process.env.JELLYFIN_URL;
    delete process.env.JELLYFIN_API_KEY;
    await new Promise<void>((resolve, reject) => mock.close((err) => err ? reject(err) : resolve()));
  }
});

test('installed downloads trigger bounded music discovery and retry the index after the async scan', async () => {
  let now = 1000000;
  const realNow = Date.now;
  const asked: string[] = [];
  let discovered = false;
  const mock = http.createServer((req, res) => {
    asked.push(`${req.method} ${req.url?.split('?')[0]}`);
    res.setHeader('content-type', 'application/json');
    if (req.url?.startsWith('/Library/VirtualFolders')) return res.end(JSON.stringify([
      { ItemId: 'music-id', CollectionType: 'music', Locations: ['/eliot-media/music'] },
    ]));
    if (req.url?.startsWith('/Items/music-id/Refresh')) return res.writeHead(204).end();
    return res.end(JSON.stringify({ Items: discovered ? [indexed('downloaded', track.name)] : [], TotalRecordCount: discovered ? 1 : 0 }));
  });
  await new Promise<void>(resolve => mock.listen(0, '127.0.0.1', resolve));
  const address = mock.address(); assert(address && typeof address === 'object');
  process.env.JELLYFIN_URL = `http://127.0.0.1:${address.port}`;
  process.env.JELLYFIN_API_KEY = 'fixture-key';
  Date.now = () => now;
  try {
    const bridge = new JellyfinBridge();
    const file = '/data/library/music/Local Signals/downloaded.flac';
    const cold = await Promise.all(Array.from({ length: 40 }, () => bridge.preparePath(file)));
    assert.ok(cold.every(result => result === null));
    assert.equal(asked.filter(at => at === 'POST /Items/music-id/Refresh').length, 1);
    const indexRequests = asked.filter(at => at === 'GET /Items').length;
    assert.equal(indexRequests, 1, 'cold misses must share one rebuild, without an immediate second rebuild');
    assert.ok(asked.indexOf('POST /Items/music-id/Refresh') < asked.indexOf('GET /Items'), 'request discovery before the first index attempt');
    await Promise.all(Array.from({ length: 40 }, () => bridge.preparePath(file)));
    assert.equal(asked.filter(at => at === 'POST /Items/music-id/Refresh').length, 1, 'one scan across a batch');
    assert.equal(asked.filter(at => at === 'GET /Items').length, indexRequests, 'polls share the index retry limit');
    // Jellyfin's scan completes after its HTTP request has returned.
    discovered = true;
    now += 30001;
    assert.equal((await bridge.preparePath(file))?.itemId, 'downloaded', 'retry a negative index before its five-minute TTL');
    assert.ok(!asked.includes('POST /Library/Refresh'));
  } finally {
    Date.now = realNow;
    delete process.env.JELLYFIN_URL; delete process.env.JELLYFIN_API_KEY;
    await new Promise<void>(resolve => mock.close(() => resolve()));
  }
});

test('download discovery never falls back to a whole-server scan without a matching music library', async () => {
  const asked: string[] = [];
  const mock = http.createServer((req, res) => {
    asked.push(`${req.method} ${req.url?.split('?')[0]}`);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(req.url?.startsWith('/Library/VirtualFolders') ? [] : { Items: [], TotalRecordCount: 0 }));
  });
  await new Promise<void>(resolve => mock.listen(0, '127.0.0.1', resolve));
  const address = mock.address(); assert(address && typeof address === 'object');
  process.env.JELLYFIN_URL = `http://127.0.0.1:${address.port}`; process.env.JELLYFIN_API_KEY = 'fixture-key';
  try {
    assert.equal(await new JellyfinBridge().preparePath('/data/library/music/new.opus'), null);
    assert.equal(asked.filter(at => at.startsWith('POST ')).length, 0);
  } finally {
    delete process.env.JELLYFIN_URL; delete process.env.JELLYFIN_API_KEY;
    await new Promise<void>(resolve => mock.close(() => resolve()));
  }
});

test('a new download after an earlier scan requests shared discovery without waiting five minutes', async () => {
  let now = 1000000;
  const realNow = Date.now;
  let scans = 0, indexRequests = 0;
  const mock = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url?.startsWith('/Library/VirtualFolders')) return res.end(JSON.stringify([
      { ItemId: 'music-id', CollectionType: 'music', Locations: ['/eliot-media/music'] },
    ]));
    if (req.url?.startsWith('/Items/music-id/Refresh')) { scans++; return res.writeHead(204).end(); }
    indexRequests++;
    const items = [indexed('first', track.name)];
    if (scans >= 2) items.push(indexed('second', 'Second Download'));
    res.end(JSON.stringify({ Items: items, TotalRecordCount: items.length }));
  });
  await new Promise<void>(resolve => mock.listen(0, '127.0.0.1', resolve));
  const address = mock.address(); assert(address && typeof address === 'object');
  process.env.JELLYFIN_URL = `http://127.0.0.1:${address.port}`; process.env.JELLYFIN_API_KEY = 'fixture-key';
  Date.now = () => now;
  try {
    const bridge = new JellyfinBridge();
    assert.equal((await bridge.preparePath('/data/library/music/Local Signals/first.flac'))?.itemId, 'first');
    assert.equal(scans, 1); assert.equal(indexRequests, 1);
    const second = '/data/library/music/Local Signals/second.flac';
    now += 10000;
    assert.equal(await bridge.preparePath(second), null);
    assert.equal(scans, 1, 'new arrivals inside the cooldown do not cause a scan burst');
    now += 20001;
    const results = await Promise.all(Array.from({ length: 40 }, () => bridge.preparePath(second)));
    assert.ok(results.every(result => result?.itemId === 'second'));
    assert.equal(scans, 2, 'a post-scan download can request discovery before five minutes');
    assert.equal(indexRequests, 2, 'the later batch shares one index rebuild');
  } finally {
    Date.now = realNow;
    delete process.env.JELLYFIN_URL; delete process.env.JELLYFIN_API_KEY;
    await new Promise<void>(resolve => mock.close(() => resolve()));
  }
});

test('a path arriving during a discovery request remains eligible for the short follow-up', async () => {
  const realNow = Date.now;
  let now = 1000000, scans = 0;
  let started!: () => void, finish!: () => void;
  const scanning = new Promise<void>(resolve => { started = resolve; });
  const mock = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url?.startsWith('/Library/VirtualFolders')) return res.end(JSON.stringify([
      { ItemId: 'music-id', CollectionType: 'music', Locations: ['/eliot-media/music'] },
    ]));
    if (req.url?.startsWith('/Items/music-id/Refresh')) {
      scans++;
      if (scans === 1) { finish = () => { if (!res.writableEnded) res.writeHead(204).end(); }; started(); return; }
      return res.writeHead(204).end();
    }
    const items = [indexed('first', track.name)];
    if (scans >= 2) items.push(indexed('late', 'Late download'));
    res.end(JSON.stringify({ Items: items, TotalRecordCount: items.length }));
  });
  await new Promise<void>(resolve => mock.listen(0, '127.0.0.1', resolve));
  const address = mock.address(); assert(address && typeof address === 'object');
  process.env.JELLYFIN_URL = `http://127.0.0.1:${address.port}`; process.env.JELLYFIN_API_KEY = 'fixture-key'; Date.now = () => now;
  try {
    const bridge = new JellyfinBridge();
    const first = bridge.preparePath('/data/library/music/Local Signals/first.flac');
    await scanning;
    const late = bridge.preparePath('/data/library/music/Local Signals/late.flac');
    finish();
    assert.equal((await first)?.itemId, 'first');
    assert.equal(await late, null);
    now += 30001;
    assert.equal((await bridge.preparePath('/data/library/music/Local Signals/late.flac'))?.itemId, 'late');
    assert.equal(scans, 2);
  } finally {
    finish?.(); Date.now = realNow;
    delete process.env.JELLYFIN_URL; delete process.env.JELLYFIN_API_KEY;
    await new Promise<void>(resolve => mock.close(() => resolve()));
  }
});

test('failed or unavailable discovery keeps a short retry throttle without marking the path checked', async () => {
  for (const initial of ['failed', 'no-library']) {
    const realNow = Date.now;
    let now = 1000000, attempts = 0, libraries = 0;
    let available = initial !== 'no-library', indexedFile = false;
    const mock = http.createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      if (req.url?.startsWith('/Library/VirtualFolders')) {
        libraries++;
        return res.end(JSON.stringify(available ? [{ ItemId: 'music-id', CollectionType: 'music', Locations: ['/eliot-media/music'] }] : []));
      }
      if (req.url?.startsWith('/Items/music-id/Refresh')) {
        attempts++;
        if (initial === 'failed' && attempts === 1) return res.writeHead(503).end('{}');
        indexedFile = true; return res.writeHead(204).end();
      }
      const items = indexedFile ? [indexed('retry', track.name)] : [];
      res.end(JSON.stringify({ Items: items, TotalRecordCount: items.length }));
    });
    await new Promise<void>(resolve => mock.listen(0, '127.0.0.1', resolve));
    const address = mock.address(); assert(address && typeof address === 'object');
    process.env.JELLYFIN_URL = `http://127.0.0.1:${address.port}`; process.env.JELLYFIN_API_KEY = 'fixture-key'; Date.now = () => now;
    try {
      const bridge = new JellyfinBridge(), file = '/data/library/music/Local Signals/retry.flac';
      assert.equal(await bridge.preparePath(file), null);
      const tried = attempts, lookedUp = libraries;
      available = true; now += 10000;
      assert.equal(await bridge.preparePath(file), null);
      assert.equal(attempts, tried); assert.equal(libraries, lookedUp, 'no discovery request on every poll');
      now += 20001;
      assert.equal((await bridge.preparePath(file))?.itemId, 'retry', initial);
      assert.equal(attempts, initial === 'failed' ? 2 : 1);
    } finally {
      Date.now = realNow; delete process.env.JELLYFIN_URL; delete process.env.JELLYFIN_API_KEY;
      await new Promise<void>(resolve => mock.close(() => resolve()));
    }
  }
});

async function withDiscoveryFixture(
  handler: http.RequestListener,
  body: (bridge: JellyfinBridge) => Promise<void>,
) {
  const mock = http.createServer(handler);
  await new Promise<void>(resolve => mock.listen(0, '127.0.0.1', resolve));
  const address = mock.address(); assert(address && typeof address === 'object');
  const oldUrl = process.env.JELLYFIN_URL, oldKey = process.env.JELLYFIN_API_KEY;
  process.env.JELLYFIN_URL = `http://127.0.0.1:${address.port}`; process.env.JELLYFIN_API_KEY = 'fixture-key';
  try { await body(new JellyfinBridge()); }
  finally {
    if (oldUrl === undefined) delete process.env.JELLYFIN_URL; else process.env.JELLYFIN_URL = oldUrl;
    if (oldKey === undefined) delete process.env.JELLYFIN_API_KEY; else process.env.JELLYFIN_API_KEY = oldKey;
    await new Promise<void>(resolve => mock.close(() => resolve()));
  }
}

test('download discovery selects the containing library with directory boundaries', async () => {
  const scans: string[] = [];
  await withDiscoveryFixture((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url?.startsWith('/Library/VirtualFolders')) return res.end(JSON.stringify([
      { ItemId: 'archive', CollectionType: 'music', Locations: ['/eliot-media/music-archive'] },
      { ItemId: 'other', CollectionType: 'music', Locations: ['/eliot-media/music/Other'] },
      { ItemId: 'root', CollectionType: 'music', Locations: ['/eliot-media/music'] },
      { ItemId: 'singles', CollectionType: 'music', Locations: ['/eliot-media/music/_Singles/'] },
    ]));
    if (req.method === 'POST') { scans.push(req.url!); return res.writeHead(204).end(); }
    res.end(JSON.stringify({ Items: [], TotalRecordCount: 0 }));
  }, async bridge => {
    await bridge.preparePath('/data/library/music/_Singles/Artist/Track.opus');
    assert.equal(scans.length, 1);
    assert.ok(scans[0].startsWith('/Items/singles/Refresh?'));
  });
});

test('each checked download keeps its own five-minute retry interval', async () => {
  const realNow = Date.now; let now = 1000000, scans = 0;
  Date.now = () => now;
  try {
    await withDiscoveryFixture((req, res) => {
      res.setHeader('content-type', 'application/json');
      if (req.url?.startsWith('/Library/VirtualFolders')) return res.end(JSON.stringify([
        { ItemId: 'music', CollectionType: 'music', Locations: ['/eliot-media/music'] },
      ]));
      if (req.method === 'POST') { scans++; return res.writeHead(204).end(); }
      res.end(JSON.stringify({ Items: [], TotalRecordCount: 0 }));
    }, async bridge => {
      const a = '/data/library/music/a.opus', b = '/data/library/music/b.opus';
      await bridge.preparePath(a); assert.equal(scans, 1);
      now += 240000; await bridge.preparePath(b); assert.equal(scans, 2);
      now += 60000; await bridge.preparePath(a); assert.equal(scans, 3);
      now += 30000; await bridge.preparePath(b); assert.equal(scans, 3, 'retrying A does not expire B early');
      now += 210000; await bridge.preparePath(b); assert.equal(scans, 4, 'B retries five minutes after its own successful request');
    });
  } finally { Date.now = realNow; }
});

test('media changes and discovery during a rebuild remain invalidated for ordinary path lookups', async () => {
  for (const mode of ['mediaChanged', 'discovery']) {
    let fetches = 0, discovered = false;
    let started!: () => void, finish!: () => void;
    const rebuilding = new Promise<void>(resolve => { started = resolve; });
    await withDiscoveryFixture((req, res) => {
      res.setHeader('content-type', 'application/json');
      if (req.url?.startsWith('/Library/VirtualFolders')) return res.end(JSON.stringify([
        { ItemId: 'music', CollectionType: 'music', Locations: ['/eliot-media/music'] },
      ]));
      if (req.method === 'POST') return res.writeHead(204).end();
      fetches++;
      const items = discovered ? [indexed('arrived', track.name)] : [];
      const reply = () => { if (!res.writableEnded) res.end(JSON.stringify({ Items: items, TotalRecordCount: items.length })); };
      if (fetches === 2) { finish = reply; started(); return; }
      reply();
    }, async bridge => {
      await bridge.refresh(true);
      const pending = bridge.refresh(true);
      await rebuilding;
      try {
        if (mode === 'mediaChanged') await bridge.mediaChanged(['/data/library/music/Local Signals']);
        else await bridge.refreshLibrary(true, '/data/library/music/Local Signals/arrived.flac');
        discovered = true;
        finish(); await pending;
        assert.equal((await bridge.matchPath('/data/library/music/Local Signals/arrived.flac'))?.itemId, 'arrived', mode);
        assert.equal(fetches, 3, 'ordinary lookup must rebuild after the newer invalidation');
      } finally { finish(); await pending; }
    });
  }
});

test('download discovery rejects sibling roots and normalized escapes before library selection', async () => {
  for (const file of [
    '/data/library/music-archive/track.flac',
    '/data/library/music/../music-archive/track.flac',
    '/eliot-media/music-archive/track.flac',
    String.raw`\data\library\music\..\music-archive\track.flac`,
  ]) {
    const scans: string[] = [];
    await withDiscoveryFixture((req, res) => {
      res.setHeader('content-type', 'application/json');
      if (req.url?.startsWith('/Library/VirtualFolders')) return res.end(JSON.stringify([
        { ItemId: 'archive', CollectionType: 'music', Locations: ['/eliot-media/music-archive'] },
        { ItemId: 'music', CollectionType: 'music', Locations: ['/eliot-media/music'] },
      ]));
      if (req.method === 'POST') { scans.push(req.url!); return res.writeHead(204).end(); }
      res.end(JSON.stringify({ Items: [], TotalRecordCount: 0 }));
    }, async bridge => {
      assert.equal(await bridge.preparePath(file), null);
      await bridge.mediaChanged([file]);
      assert.deepEqual(scans, [], file);
    });
  }
});

/** An archive that sleeps until something asks its wake service, and answers `after` ms later. */
async function withSleepingArchive(
  after: number | null,
  body: (bridge: JellyfinBridge, archive: { wakes: () => number; getUp: () => Promise<void> }) => Promise<void>,
) {
  const archive = http.createServer();
  await new Promise<void>((resolve) => archive.listen(0, '127.0.0.1', resolve));
  const { port } = archive.address() as { port: number };
  await new Promise((resolve) => archive.close(resolve));
  const getUp = () => new Promise<void>((resolve) => archive.listen(port, '127.0.0.1', resolve));
  let wakes = 0;
  const service = http.createServer((_req, res) => {
    wakes += 1;
    if (after !== null) setTimeout(() => void getUp(), after);
    res.end('{}');
  });
  await new Promise<void>((resolve) => service.listen(0, '127.0.0.1', resolve));
  process.env.MUSIC_SOURCE_HOST = '127.0.0.1';
  process.env.MUSIC_SOURCE_PORT = String(port);
  process.env.ELIOT_WAKE_URL = `http://127.0.0.1:${(service.address() as { port: number }).port}/wake`;
  try {
    await body(new JellyfinBridge(), { wakes: () => wakes, getUp });
  } finally {
    for (const name of ['MUSIC_SOURCE_HOST', 'MUSIC_SOURCE_PORT', 'ELIOT_WAKE_URL']) delete process.env[name];
    for (const server of [archive, service]) await new Promise((resolve) => server.close(resolve));
  }
}

test('asking for music wakes a sleeping archive once, and waits until it is up', { timeout: 10_000 }, async () => {
  await withSleepingArchive(100, async (bridge, archive) => {
    assert.equal(await bridge.sourceOnline(), false);
    assert.deepEqual(await Promise.all([bridge.ready(), bridge.ready()]), ['awake', 'awake']);
    assert.equal(archive.wakes(), 1);
    assert.equal(await bridge.ready(), 'awake');
    assert.equal(archive.wakes(), 1);
  });
});

test('a slow wake answers the listener in time, and the next press finds the archive up', { timeout: 10_000 }, async () => {
  await withSleepingArchive(null, async (bridge, archive) => {
    assert.equal(await bridge.ready(50), 'waking');
    assert.equal(await bridge.ready(50), 'waking');
    assert.equal(archive.wakes(), 1);
    const press = bridge.ready();
    await archive.getUp();
    assert.equal(await press, 'awake');
  });
});

test('a wake service that does not answer leaves the archive asleep, not waking', { timeout: 10_000 }, async () => {
  await withSleepingArchive(null, async () => {
    process.env.ELIOT_WAKE_URL = 'http://127.0.0.1:1/wake';
    assert.equal(await new JellyfinBridge().ready(), 'asleep');
  });
});

test('without a wake service a sleeping archive is offline at once', { timeout: 10_000 }, async () => {
  await withSleepingArchive(null, async (_bridge, archive) => {
    delete process.env.ELIOT_WAKE_URL;
    assert.equal(await new JellyfinBridge().ready(), 'asleep');
    assert.equal(archive.wakes(), 0);
  });
});
