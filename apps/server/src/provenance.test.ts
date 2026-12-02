import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ProvenanceStore, albumMatchKey, libAlbumId, libTrackId, provenanceKey, qualityLabel,
  qualityTier, type ScanInput,
} from './provenance.ts';

const withStore = (fn: (store: ProvenanceStore) => void): void => {
  const dir = mkdtempSync(path.join(tmpdir(), 'prov-'));
  const store = new ProvenanceStore(path.join(dir, 'provenance.db'));
  try {
    fn(store);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
};

test('quality tiers put the real pipelines where you would expect them', () => {
  // A FLAC's bitrate describes the music, not the fidelity, so it must never
  // reach the lossy thresholds - 700 kbps is not "high", it is lossless.
  assert.equal(qualityTier({ codec: 'flac', bitrate: 700, sampleRate: 44_100, bitDepth: 16 }), 'lossless');
  assert.equal(qualityTier({ codec: 'flac', bitrate: 2200, sampleRate: 44_100, bitDepth: 24 }), 'hires');
  assert.equal(qualityTier({ codec: 'flac', bitrate: 2200, sampleRate: 96_000, bitDepth: 16 }), 'hires');
  assert.equal(qualityTier({ codec: 'alac', bitrate: null, sampleRate: 44_100, bitDepth: 16 }), 'lossless');
  // usenet MP3-320 vs YouTube Opus - the two the badges most need to separate.
  assert.equal(qualityTier({ codec: 'mp3', bitrate: 320, sampleRate: 44_100, bitDepth: null }), 'high');
  assert.equal(qualityTier({ codec: 'opus', bitrate: 130, sampleRate: 48_000, bitDepth: null }), 'standard');
  // Same YouTube download, different tracks: loudness moves the measured
  // bitrate around and must not move the badge with it.
  assert.equal(qualityTier({ codec: 'opus', bitrate: 120, sampleRate: 48_000, bitDepth: null }), 'standard');
  assert.equal(qualityTier({ codec: 'opus', bitrate: 147, sampleRate: 48_000, bitDepth: null }), 'standard');
  assert.equal(qualityTier({ codec: 'opus', bitrate: 70, sampleRate: 48_000, bitDepth: null }), 'low');
  assert.equal(qualityTier({ codec: 'mp3', bitrate: 64, sampleRate: 44_100, bitDepth: null }), 'low');
  assert.equal(qualityTier({ codec: null, bitrate: null, sampleRate: null, bitDepth: null }), 'low');
});

test('quality labels stay short enough for a badge', () => {
  assert.equal(qualityLabel('hires', { codec: 'flac', bitrate: null, sampleRate: 96_000, bitDepth: 24 }), '24/96');
  assert.equal(qualityLabel('lossless', { codec: 'flac', bitrate: null, sampleRate: 44_100, bitDepth: 16 }), 'FLAC');
  assert.equal(qualityLabel('high', { codec: 'mp3', bitrate: 320, sampleRate: 44_100, bitDepth: null }), 'MP3 320');
  assert.equal(qualityLabel('high', { codec: null, bitrate: 320, sampleRate: 44_100, bitDepth: null }), '320k');
});

test('match keys ignore the credit noise that differs between tags and Spotify', () => {
  assert.equal(
    provenanceKey('Igorrr, Ruby My Dear', 'Barbecue'),
    provenanceKey('Igorrr feat. Someone', 'barbecue'),
  );
  assert.equal(provenanceKey('', 'Barbecue'), '');
  assert.equal(provenanceKey('Igorrr', ''), '');
});

test('titles in other scripts get a key of their own instead of none', () => {
  // An ASCII-only key made every one of these '' - matching nothing, so a
  // downloaded file under a Chinese title never showed as playable.
  const chinese = provenanceKey('Tzusing', '日出東方 唯我不敗');
  assert.equal(chinese, 'tzusing|日出東方 唯我不敗');
  assert.notEqual(chinese, provenanceKey('Tzusing', '東方不敗'));
  assert.equal(provenanceKey('Кино', 'Группа крови'), 'кино|группа крови');
  assert.equal(provenanceKey('Röyksopp', 'Eple'), provenanceKey('Royksopp', 'eple'));
  assert.equal(provenanceKey('Røyksopp', 'Eple'), 'røyksopp|eple');
  // Accents fold on Latin letters only: in Cyrillic they make a different word.
  assert.notEqual(provenanceKey('Кино', 'Мой'), provenanceKey('Кино', 'Мои'));
  // Apostrophe-shaped letters break words exactly as ' does.
  assert.equal(provenanceKey('Artist', 'Hawaiʻi'), provenanceKey('Artist', "Hawai'i"));
  assert.equal(provenanceKey('Artist', 'Donʼt Stop'), provenanceKey('Artist', "Don't Stop"));
});

const row = (over: Partial<ScanInput> = {}): ScanInput => ({
  path: '/data/library/music/A/Album/track.flac',
  artist: 'Slayer',
  title: 'War Ensemble',
  album: 'Seasons in the Abyss',
  source: 'usenet',
  detail: 'nzbgeek',
  codec: 'flac',
  bitrate: 900,
  sample_rate: 44_100,
  bit_depth: 16,
  size_bytes: 48_169_704,
  mtime: 1_700_000_000,
  ...over,
});

test('upsert is idempotent per path and rewrites the badge in place', () => {
  withStore((store) => {
    assert.equal(store.upsert([row()]), 1);
    assert.equal(store.upsert([row({ source: 'torrent', detail: 'thepiratebay' })]), 1);
    const found = store.row('/data/library/music/A/Album/track.flac');
    assert.equal(found?.source, 'torrent');
    assert.equal(found?.detail, 'thepiratebay');
    assert.equal(store.summary().total, 1);
  });
});

test('an unknown source is stored as unknown rather than trusted', () => {
  withStore((store) => {
    store.upsert([row({ source: 'napster' })]);
    assert.equal(store.row(row().path)?.source, 'unknown');
  });
});

test('badges pick the best copy when the same song exists twice', () => {
  withStore((store) => {
    store.upsert([
      row({ path: '/lib/opus.opus', codec: 'opus', bitrate: 130, bit_depth: null, source: 'youtube' }),
      row({ path: '/lib/flac.flac', codec: 'flac', bit_depth: 16, source: 'usenet' }),
    ]);
    const badge = store.badges().get(provenanceKey('Slayer', 'War Ensemble'));
    assert.equal(badge?.tier, 'lossless');
    assert.equal(badge?.source, 'usenet');
  });
});

test('rows without an artist or title never collide under the empty key', () => {
  withStore((store) => {
    store.upsert([
      row({ path: '/lib/a.flac', artist: '', title: '' }),
      row({ path: '/lib/b.flac', artist: '', title: '' }),
    ]);
    assert.equal(store.badges().size, 0);
    assert.equal(store.summary().total, 2);
  });
});

test('album keys reconcile Lidarr folder names with the tags inside them', () => {
  const bare = albumMatchKey('Slayer', 'Seasons in the Abyss');
  assert.equal(albumMatchKey('Slayer', 'Seasons in the Abyss (1990) [Album]'), bare);
  assert.equal(albumMatchKey('Slayer', 'Seasons in the Abyss [Album]'), bare);
  assert.equal(albumMatchKey('Slayer', ''), '');
});

test('an album badge reports the modal tier, not the best or worst track', () => {
  withStore((store) => {
    // Nine FLACs and one bonus MP3: the record is a FLAC record.
    const tracks = Array.from({ length: 9 }, (_, i) => row({
      path: `/lib/flac-${i}.flac`, title: `Track ${i}`, album: 'Seasons in the Abyss',
    }));
    tracks.push(row({
      path: '/lib/bonus.mp3', title: 'Bonus', album: 'Seasons in the Abyss',
      codec: 'mp3', bitrate: 320, bit_depth: null, source: 'torrent',
    }));
    store.upsert(tracks);
    const badge = store.albumBadges().get(albumMatchKey('Slayer', 'Seasons in the Abyss (1990) [Album]'));
    assert.equal(badge?.tier, 'lossless');
    assert.equal(badge?.source, 'usenet');
  });
});

test("an album badge's label comes from a file of the tier it shows", () => {
  withStore((store) => {
    // The FLAC scans first, but three MP3s make this an MP3 record.
    store.upsert([
      row({ path: '/lib/0.flac', title: 'Bonus', album: 'Seasons in the Abyss' }),
      ...[1, 2, 3].map((i) => row({
        path: `/lib/${i}.mp3`, title: `Track ${i}`, album: 'Seasons in the Abyss',
        codec: 'mp3', bitrate: 320, bit_depth: null,
      })),
    ]);
    const badge = store.albumBadges().get(albumMatchKey('Slayer', 'Seasons in the Abyss'));
    assert.equal(badge?.tier, 'high');
    assert.equal(badge?.quality, 'MP3 320');
  });
});

test('rescanning invalidates the album cache as well as the track cache', () => {
  withStore((store) => {
    store.upsert([row({ path: '/lib/a.mp3', codec: 'mp3', bitrate: 320, bit_depth: null })]);
    assert.equal(store.albumBadges().get(albumMatchKey('Slayer', 'Seasons in the Abyss'))?.tier, 'high');
    // Cached from the line above, so a cache the write missed would still answer "high".
    store.upsert([row({ path: '/lib/a.mp3' })]);
    assert.equal(store.albumBadges().get(albumMatchKey('Slayer', 'Seasons in the Abyss'))?.tier, 'lossless');
  });
});

test('a scan written by another connection shows up without waiting out a timer', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'prov-'));
  const file = path.join(dir, 'provenance.db');
  const store = new ProvenanceStore(file);
  // A second process, such as a script run by hand, sharing the file.
  const elsewhere = (fields: Partial<ScanInput>) => {
    const other = new ProvenanceStore(file);
    try {
      other.upsert([row({ path: '/lib/a.mp3', ...fields })]);
    } finally {
      other.close();
    }
  };
  const track = () => store.badges().get(provenanceKey('Slayer', 'War Ensemble'))?.tier;
  const album = () => store.albumBadges().get(albumMatchKey('Slayer', 'Seasons in the Abyss'))?.tier;
  const listed = () => store.albums().map((entry) => entry.name);
  try {
    store.upsert([row({ path: '/lib/a.mp3', codec: 'mp3', bitrate: 320, bit_depth: null })]);
    assert.equal(track(), 'high');
    assert.equal(album(), 'high');
    assert.deepEqual(store.summary().tiers, { high: 1 });
    assert.deepEqual(listed(), ['Seasons in the Abyss']);

    // Each cache is read first after its own write, and all four are filled
    // again before the next, so none relies on another noticing for it.
    elsewhere({});
    assert.deepEqual(store.summary().tiers, { lossless: 1 });
    assert.equal(album(), 'lossless');
    assert.equal(track(), 'lossless');
    elsewhere({ bit_depth: 24 });
    assert.equal(album(), 'hires');
    assert.equal(track(), 'hires');
    assert.deepEqual(store.summary().tiers, { hires: 1 });
    elsewhere({ codec: 'mp3', bitrate: 320, bit_depth: null });
    assert.equal(track(), 'high');
    elsewhere({ album: 'Reign in Blood' });
    assert.deepEqual(listed(), ['Reign in Blood']);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an album is the folder, so feature credits do not split a record', () => {
  withStore((store) => {
    // Real shape of the bug: one release, two different tagged artists.
    store.upsert([
      row({ path: '/lib/Serj/Covers/01.flac', artist: 'Serj Tankian', album: 'Covers' }),
      row({ path: '/lib/Serj/Covers/02.flac', artist: 'Serj Tankian feat. Bic Runga', album: 'Covers' }),
      row({ path: '/lib/Serj/Covers/03.flac', artist: 'Serj Tankian', album: 'Covers' }),
    ]);
    const albums = store.albums();
    assert.equal(albums.length, 1, 'one folder is one album');
    assert.equal(albums[0].total_tracks, 3);
    // The credit most tracks carry, not whoever happens to be first.
    assert.equal(albums[0].artists, 'Serj Tankian');
  });
});

test('album and track lookups are indexed, not full scans', () => {
  withStore((store) => {
    store.upsert([
      row({ path: '/lib/A/One/01.flac', album: 'One', title: 'a' }),
      row({ path: '/lib/A/One/02.flac', album: 'One', title: 'b' }),
      row({ path: '/lib/A/Two/01.flac', album: 'Two', title: 'c' }),
    ]);
    const id = libAlbumId('/lib/A/One/01.flac');
    assert.equal(store.albumTracks(id).length, 2);
    assert.equal(store.albumTracks(libAlbumId('/lib/A/Two/01.flac')).length, 1);
    assert.equal(store.trackById(libTrackId('/lib/A/Two/01.flac'))?.title, 'c');
    assert.equal(store.trackById('libtrack-nothing'), null);

    // The ids must be stored, not recomputed per request: an album page and
    // its cover both hit this, and a full scan per call took the server down.
    const plan = store.db.prepare(
      'EXPLAIN QUERY PLAN SELECT * FROM track_provenance WHERE album_id = ?',
    ).all(id) as { detail: string }[];
    assert.match(plan.map((step) => step.detail).join(' '), /USING INDEX/);
  });
});

test('track order follows disc then track number, not filename luck', () => {
  withStore((store) => {
    store.upsert([
      row({ path: '/lib/A/B/z.flac', album: 'B', title: 'second', track_number: 2, disc_number: 1 }),
      row({ path: '/lib/A/B/a.flac', album: 'B', title: 'first', track_number: 1, disc_number: 1 }),
      row({ path: '/lib/A/B/m.flac', album: 'B', title: 'disc two', track_number: 1, disc_number: 2 }),
    ]);
    const tracks = store.albumTracks(libAlbumId('/lib/A/B/a.flac'));
    assert.deepEqual(tracks.map((t) => t.title), ['first', 'second', 'disc two']);
  });
});

test('prune drops files the scanner no longer sees', () => {
  withStore((store) => {
    store.upsert([row({ path: '/lib/a.flac' }), row({ path: '/lib/b.flac', title: 'Raining Blood' })]);
    // Read first, so a prune that left the caches alone would still show b.
    assert.equal(store.summary().total, 2);
    assert.ok(store.badges().has(provenanceKey('Slayer', 'Raining Blood')));
    assert.equal(store.albums()[0]?.total_tracks, 2);
    assert.equal(store.prune(['/lib/a.flac']), 1);
    assert.equal(store.summary().total, 1);
    assert.equal(store.albums()[0]?.total_tracks, 1);
    assert.equal(store.badges().has(provenanceKey('Slayer', 'Raining Blood')), false);
    assert.equal(store.prune(['/lib/a.flac']), 0);
  });
});

test('fingerprints let a rescan skip untouched files', () => {
  withStore((store) => {
    store.upsert([row({ path: '/lib/a.flac', mtime: 42, size_bytes: 7 })]);
    assert.equal(store.fingerprints().get('/lib/a.flac'), '42:7');
  });
});

test('summary counts by source and by derived tier', () => {
  withStore((store) => {
    store.upsert([
      row({ path: '/lib/a.flac', title: 'One' }),
      row({ path: '/lib/b.mp3', title: 'Two', codec: 'mp3', bitrate: 320, bit_depth: null, source: 'torrent' }),
      row({ path: '/lib/c.opus', title: 'Three', codec: 'opus', bitrate: 130, bit_depth: null, source: 'youtube' }),
    ]);
    const summary = store.summary();
    assert.deepEqual(summary.sources, { usenet: 1, torrent: 1, youtube: 1 });
    assert.deepEqual(summary.tiers, { lossless: 1, high: 1, standard: 1 });
    assert.equal(summary.total, 3);
    assert.ok(summary.scannedAt);
  });
});

test('a title that exists on two records resolves to the album that was asked for', () => {
  withStore((store) => {
    store.upsert([
      // The compilation copy is the bigger file, so size alone picks it.
      row({
        path: '/lib/Porcupine Tree/On the Sunday of Life (1992) [Album]/09 Fadeaway.flac',
        artist: 'Porcupine Tree', title: 'Fadeaway', album: 'On the Sunday of Life',
        size_bytes: 61_000_000,
      }),
      row({
        path: '/lib/Porcupine Tree/Stars Die (2002) [Album]/03 Fadeaway.flac',
        artist: 'Porcupine Tree', title: 'Fadeaway', album: 'Stars Die',
        size_bytes: 34_000_000,
      }),
    ]);
    const key = provenanceKey('Porcupine Tree', 'Fadeaway');
    assert.match(store.byMatchKey(key, { album: 'Stars Die (Remaster)' })!.path, /Stars Die/);
    // No album named, or a record the library does not hold: still owned, best copy.
    assert.match(store.byMatchKey(key)!.path, /On the Sunday of Life/);
    assert.match(store.byMatchKey(key, { album: 'Coma Divine' })!.path, /On the Sunday of Life/);
  });
});

// SPOT-25. Even Less is track 1 on Stupid Dream (about 7 minutes) and track 8
// on Recordings (the full 14-minute take). Only the Stupid Dream file is on
// disk. Asking for the Recordings take must not hand back the other one.
test('a file whose length disagrees with the track is not that track', () => {
  withStore((store) => {
    store.upsert([
      row({
        path: '/lib/Porcupine Tree/Stupid Dream (1999) [Album]/01 Even Less.flac',
        artist: 'Porcupine Tree', title: 'Even Less', album: 'Stupid Dream',
        duration_ms: 427_000,
      }),
    ]);
    const key = provenanceKey('Porcupine Tree', 'Even Less');
    // The 14-minute take is not in the library: say so.
    assert.equal(store.byMatchKey(key, { album: 'Recordings', durationMs: 856_000 }), null);
    // The album take, a mastering fade apart, still resolves.
    assert.match(store.byMatchKey(key, { album: 'Stupid Dream', durationMs: 430_000 })!.path, /Stupid Dream/);
    // Nothing known about the length: nothing to gate on, so name wins as before.
    assert.match(store.byMatchKey(key, { album: 'Recordings' })!.path, /Stupid Dream/);
    assert.match(store.byMatchKey(key, { durationMs: null })!.path, /Stupid Dream/);
  });
});

test('the album tag breaks ties only among files that pass the length gate', () => {
  withStore((store) => {
    store.upsert([
      // The same recording on the original album and on a compilation, and a
      // live version whose tag happens to match the album being asked about.
      row({
        path: '/lib/PT/Stupid Dream/03 Piano Lessons.flac', artist: 'Porcupine Tree',
        title: 'Piano Lessons', album: 'Stupid Dream', duration_ms: 259_000, size_bytes: 30_000_000,
      }),
      row({
        path: '/lib/PT/Stars Die/07 Piano Lessons.flac', artist: 'Porcupine Tree',
        title: 'Piano Lessons', album: 'Stars Die', duration_ms: 260_000, size_bytes: 45_000_000,
      }),
      row({
        path: '/lib/PT/Stupid Dream/12 Piano Lessons (live).flac', artist: 'Porcupine Tree',
        title: 'Piano Lessons', album: 'Stupid Dream', duration_ms: 331_000, size_bytes: 60_000_000,
      }),
    ]);
    const key = provenanceKey('Porcupine Tree', 'Piano Lessons');
    // Biggest file is the live take, and it is tagged Stupid Dream. Neither
    // fact makes it the 4:19 studio recording.
    assert.match(store.byMatchKey(key, { album: 'Stupid Dream', durationMs: 259_000 })!.path, /03 Piano Lessons/);
    assert.match(store.byMatchKey(key, { album: 'Stars Die', durationMs: 259_000 })!.path, /Stars Die/);
    // A record the library does not hold falls back to the best copy that fits.
    assert.match(store.byMatchKey(key, { album: 'Coma Divine', durationMs: 259_000 })!.path, /Stars Die/);
  });
});

test('a singles folder page holds the tracks its card counts, not the ones identified elsewhere', () => {
  withStore((store) => {
    // Real shape: _Singles/Steven Wilson/ carried six files, four of them
    // identified to their own releases. The card said 2 songs; the page
    // listed all 6 under a sibling release's sleeve.
    store.upsert([
      row({ path: '/lib/_Singles/SW/Cursus Fingerprint.flac', title: 'Cursus Fingerprint', album: 'Requiem for a Village [2.1]', disc_number: 0, track_number: 8 }),
      row({ path: '/lib/_Singles/SW/The 78.flac', title: 'The 78', album: 'Harmony Korine', disc_number: 1, track_number: 2 }),
      row({ path: '/lib/A/Album/01.flac', title: 'kept', album: 'Album' }),
    ]);
    store.db.exec(`CREATE TABLE file_release (path TEXT PRIMARY KEY, release_group_mbid TEXT, release_title TEXT, release_type TEXT);
      INSERT INTO file_release VALUES
        ('/lib/_Singles/SW/The 78.flac', 'rg-korine', 'Harmony Korine', 'Single'),
        ('/lib/A/Album/01.flac', 'rg-album', 'Album', 'Album');`);
    const id = libAlbumId('/lib/_Singles/SW/Cursus Fingerprint.flac');
    const card = store.albums().find((album) => album.id === id);
    assert.equal(card?.total_tracks, 1);
    assert.deepEqual(store.albumTracks(id).map((t) => t.title), ['Cursus Fingerprint']);
    // Only the singles shelf gives files away; an album folder keeps its own.
    assert.deepEqual(store.albumTracks(libAlbumId('/lib/A/Album/01.flac')).map((t) => t.title), ['kept']);
  });
});

test('rows keyed under older rules are re-keyed once when the store opens', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'prov-'));
  const file = path.join(dir, 'provenance.db');
  try {
    const store = new ProvenanceStore(file);
    store.upsert([row({ path: '/m/Tzusing/01.flac', artist: 'Tzusing', title: '日出東方 唯我不敗', album: '東方不敗' })]);
    store.close();
    // What a database written before the change holds: an empty key, no version.
    const raw = new DatabaseSync(file);
    raw.exec("UPDATE track_provenance SET match_key = ''; DELETE FROM provenance_meta");
    raw.close();

    const reopened = new ProvenanceStore(file);
    try {
      const found = reopened.byMatchKey(provenanceKey('Tzusing', '日出東方 唯我不敗'), { album: '東方不敗' });
      assert.equal(found?.path, '/m/Tzusing/01.flac');
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
