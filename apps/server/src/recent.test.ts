// "Recently played" lists what you played it as: press Play on an album and the
// album is listed, click one song and that song is. These tests pin that, with
// Spotify's plays read the same way through their context URIs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { TasteDb } from './db.ts';
import { PlaysStore } from './plays.ts';

const SERVER = path.join(import.meta.dirname, 'server.ts');

type Recent = {
  songs: { id: string; name: string; artists: string; album: string | null; played_at: string }[];
  albums: { id: string; name: string; artists: string; played_at: string; autoplay?: number }[];
  artists: { id: string; name: string; played_at: string }[];
  playlists: { id: string; name: string; played_at: string }[];
  stations: { id: string; kind: string; seed: string; played_at: string }[];
};

/** The server on its own port, over the databases in `dir`, once it is listening. */
async function serve(dir: string, dbFile: string) {
  const socket = net.createServer();
  socket.listen(0, '127.0.0.1'); await once(socket, 'listening');
  const address = socket.address();
  assert.ok(address && typeof address === 'object');
  const port = address.port;
  await new Promise<void>(resolve => socket.close(() => resolve()));
  const child = spawn(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', SERVER], {
    env: { ...process.env, PORT: String(port), SPOTIFY_DB: dbFile,
      PLAYLISTS_DB: path.join(dir, 'playlists.db'), UPGRADES_DB: path.join(dir, 'upgrades.db'), LIKES_DB: path.join(dir, 'likes.db'),
      APP_PLAYS_DB: path.join(dir, 'plays.db'), PROVENANCE_DB: path.join(dir, 'provenance.db'), DISCOGS_DB: path.join(dir, 'discogs.db'),
      LYRICS_DB: path.join(dir, 'lyrics.db'), JELLYFIN_URL: '', JELLYFIN_API_KEY: '', MUSIC_SOURCE_HOST: '', LISTENBRAINZ_TOKEN: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    if (output.includes('taste-db ui on')) break;
    if (child.exitCode !== null) assert.fail(output);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.match(output, /taste-db ui on/);
  const recent = async (query = '') => {
    const response = await fetch(`${base}/api/recent${query}`);
    assert.equal(response.status, 200, output);
    return await response.json() as Recent;
  };
  const stop = async () => {
    if (child.exitCode === null) { const exited = once(child, 'exit'); child.kill(); await exited; }
  };
  return { base, recent, stop, log: () => output };
}

test('HTTP: recently played lists albums, songs, artists, playlists and stations by how they were played', { timeout: 30000 }, async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'music-recent-'));
  const dbFile = path.join(dir, 'taste.db');
  const db = new TasteDb(dbFile);
  for (const [id, name] of [['pt', 'Porcupine Tree'], ['elp', 'Emerson, Lake & Palmer'], ['opeth', 'Opeth'], ['camel', 'Camel']]) {
    db.run('INSERT INTO artists (id, name, image_url) VALUES (?, ?, ?)', id, name, `https://img/${id}`);
  }
  const albums: [string, string, string][] = [
    ['in-absentia', 'In Absentia', 'pt'], ['tarkus', 'Tarkus', 'elp'], ['blackwater', 'Blackwater Park', 'opeth'], ['moonmadness', 'Moonmadness', 'camel'],
  ];
  for (const [id, name, artist] of albums) {
    db.run('INSERT INTO albums (id, name, image_url) VALUES (?, ?, ?)', id, name, `https://img/${id}`);
    db.run('INSERT INTO album_artists (album_id, artist_id, position) VALUES (?, ?, 0)', id, artist);
  }
  const tracks: [string, string, string, string][] = [
    ['t-blackest', 'Blackest Eyes', 'in-absentia', 'pt'],
    ['t-trains', 'Trains', 'in-absentia', 'pt'],
    ['t-tarkus', 'Tarkus', 'tarkus', 'elp'],
    ['t-bleak', 'Bleak', 'blackwater', 'opeth'],
    ['t-lunar', 'Lunar Sea', 'moonmadness', 'camel'],
  ];
  for (const [id, name, album, artist] of tracks) {
    db.run('INSERT INTO tracks (id, name, album_id, duration_ms) VALUES (?, ?, ?, 300000)', id, name, album);
    db.run('INSERT INTO track_artists VALUES (?, ?, 0)', id, artist);
  }
  db.run("INSERT INTO playlists (id, name) VALUES ('prog', 'Prog')");
  // Spotify: an album played through, then one song on its own.
  db.run(`INSERT INTO plays (played_at, track_id, context_type, context_uri) VALUES
    ('2026-10-01T10:00:00.000Z', 't-lunar', 'album', 'spotify:album:moonmadness'),
    ('2026-10-02T10:00:00.000Z', 't-tarkus', NULL, NULL)`);
  db.db.close();

  const appPlays = new PlaysStore(path.join(dir, 'plays.db'));
  const play = (iso: string, track: string, context: { kind: 'track' | 'album' | 'playlist' | 'station' | 'autoplay'; id: string } | null) => {
    appPlays.record(track, 60_000, true, context);
    appPlays.all('UPDATE app_plays SET played_at = ? WHERE id = (SELECT MAX(id) FROM app_plays) RETURNING id', iso);
  };
  // Before contexts were recorded: counts for its artist only.
  play('2026-10-03T10:00:00.000Z', 't-bleak', null);
  play('2026-10-04T10:00:00.000Z', 't-blackest', { kind: 'album', id: 'in-absentia' });
  play('2026-10-04T10:05:00.000Z', 't-trains', { kind: 'album', id: 'in-absentia' });
  play('2026-10-05T10:00:00.000Z', 't-tarkus', { kind: 'playlist', id: 'prog' });
  play('2026-10-06T10:00:00.000Z', 't-lunar', { kind: 'autoplay', id: 'moonmadness' });
  play('2026-10-07T10:00:00.000Z', 't-trains', { kind: 'track', id: 't-trains' });
  play('2026-10-08T10:00:00.000Z', 't-bleak', { kind: 'station', id: 'artist/Opeth' });
  appPlays.close();

  const { base, recent, stop, log } = await serve(dir, dbFile);
  try {
    const first = await recent();
    // A song is listed when it was picked on its own, here or on Spotify.
    assert.deepEqual(first.songs.map(({ id, name, artists, album }) => ({ id, name, artists, album })), [
      { id: 't-trains', name: 'Trains', artists: 'Porcupine Tree', album: 'In Absentia' },
      { id: 't-tarkus', name: 'Tarkus', artists: 'Emerson, Lake & Palmer', album: 'Tarkus' },
    ]);
    // An album is listed once however many of its songs played, newest play
    // first, and one the player went on to by itself says so.
    assert.deepEqual(first.albums.map(({ id, name, artists, played_at, autoplay }) => ({ id, name, artists, played_at, autoplay })), [
      { id: 'moonmadness', name: 'Moonmadness', artists: 'Camel', played_at: '2026-10-06T10:00:00.000Z', autoplay: 1 },
      { id: 'in-absentia', name: 'In Absentia', artists: 'Porcupine Tree', played_at: '2026-10-04T10:05:00.000Z', autoplay: undefined },
    ]);
    // Every artist heard, however it was played, including before contexts.
    assert.deepEqual(first.artists.map(({ id, name }) => ({ id, name })), [
      { id: 'opeth', name: 'Opeth' },
      { id: 'pt', name: 'Porcupine Tree' },
      { id: 'camel', name: 'Camel' },
      { id: 'elp', name: 'Emerson, Lake & Palmer' },
    ]);
    assert.deepEqual(first.playlists.map(({ id, name }) => ({ id, name })), [{ id: 'prog', name: 'Prog' }]);
    assert.deepEqual(first.stations.map(({ id, kind, seed }) => ({ id, kind, seed })), [{ id: 'artist/Opeth', kind: 'artist', seed: 'Opeth' }]);

    const one = await recent('?limit=1');
    assert.equal(one.artists.length, 1);
    // Full song, album and artist lists do not cut the scan short of older
    // playlists and stations.
    assert.deepEqual(one.playlists.map(({ id }) => id), ['prog']);
    assert.deepEqual(one.stations.map(({ id }) => id), ['artist/Opeth']);
    assert.equal((await recent('?limit=nonsense')).artists.length, 4);

    // The player reports what a play was started from, and it is listed.
    const played = await fetch(`${base}/api/player/played`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 't-bleak', msPlayed: 45_000, completed: false, context: { kind: 'album', id: 'blackwater' } }),
    });
    assert.equal(played.status, 204, log());
    const after = await recent();
    assert.equal(after.albums[0]?.id, 'blackwater');
    assert.equal(after.albums[0]?.name, 'Blackwater Park');
    assert.equal(after.artists[0]?.id, 'opeth');

    // A context that is not one is dropped, and the play still counts.
    const odd = await fetch(`${base}/api/player/played`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 't-tarkus', msPlayed: 45_000, completed: true, context: { kind: 'nonsense', id: 'x' } }),
    });
    assert.equal(odd.status, 204, log());
    const last = await recent();
    assert.equal(last.artists[0]?.id, 'elp');
    assert.equal(last.songs[0]?.id, 't-trains', 'a play without a known context is not listed as a song');

    // A song that has only just started is listed at once, as what it was
    // started from, without counting as a play.
    const started = await fetch(`${base}/api/player/started`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 't-lunar', context: { kind: 'album', id: 'moonmadness' } }),
    });
    assert.equal(started.status, 204, log());
    const now = await recent();
    assert.equal(now.albums[0]?.id, 'moonmadness');
    assert.equal(now.albums[0]?.autoplay, undefined, 'started by choice this time');
    assert.equal(now.artists[0]?.id, 'camel');
    const unknown = await fetch(`${base}/api/player/started`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'no-such-track' }),
    });
    assert.equal(unknown.status, 422);
  } finally {
    await stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP: recently played credits every artist, skips what no longer resolves, and lists the same music once', { timeout: 30000 }, async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'music-recent-'));
  const dbFile = path.join(dir, 'taste.db');
  const db = new TasteDb(dbFile);
  for (const [id, name] of [['opeth', 'Opeth'], ['sw', 'Steven Wilson'], ['camel', 'Camel']]) {
    db.run('INSERT INTO artists (id, name) VALUES (?, ?)', id, name);
  }
  for (const [id, name, artist] of [['damnation', 'Damnation', 'opeth'], ['moonmadness', 'Moonmadness', 'camel'], ['moonmadness-dx', 'Moonmadness', 'camel']]) {
    db.run('INSERT INTO albums (id, name) VALUES (?, ?)', id, name);
    db.run('INSERT INTO album_artists (album_id, artist_id, position) VALUES (?, ?, 0)', id, artist);
  }
  // A song credited to two artists, both heard.
  db.run("INSERT INTO tracks (id, name, album_id, duration_ms) VALUES ('t-duet', 'Windowpane', 'damnation', 300000)");
  db.run("INSERT INTO track_artists VALUES ('t-duet', 'opeth', 0), ('t-duet', 'sw', 1)");
  db.run("INSERT INTO tracks (id, name, album_id, duration_ms) VALUES ('t-lunar', 'Lunar Sea', 'moonmadness', 300000)");
  db.run("INSERT INTO tracks (id, name, album_id, duration_ms) VALUES ('t-lunar-dx', 'Lunar Sea', 'moonmadness-dx', 300000)");
  db.run("INSERT INTO track_artists VALUES ('t-lunar', 'camel', 0), ('t-lunar-dx', 'camel', 0)");
  db.db.close();

  const appPlays = new PlaysStore(path.join(dir, 'plays.db'));
  const play = (iso: string, track: string, context: { kind: 'track' | 'album' | 'artist'; id: string }) => {
    appPlays.record(track, 60_000, true, context);
    appPlays.all('UPDATE app_plays SET played_at = ? WHERE id = (SELECT MAX(id) FROM app_plays) RETURNING id', iso);
  };
  play('2026-10-01T10:00:00.000Z', 't-lunar', { kind: 'album', id: 'moonmadness' });
  play('2026-10-02T10:00:00.000Z', 't-lunar', { kind: 'track', id: 't-lunar' });
  // Another edition of the same record and song: listed once, as the newest.
  play('2026-10-03T10:00:00.000Z', 't-lunar-dx', { kind: 'album', id: 'moonmadness-dx' });
  play('2026-10-03T10:05:00.000Z', 't-lunar-dx', { kind: 'track', id: 't-lunar-dx' });
  play('2026-10-04T10:00:00.000Z', 't-duet', { kind: 'artist', id: 'opeth' });
  // An album since gone from the database must not take the only place.
  play('2026-10-05T10:00:00.000Z', 't-duet', { kind: 'album', id: 'gone-album' });
  appPlays.close();

  const { recent, stop } = await serve(dir, dbFile);
  try {
    const all = await recent();
    assert.deepEqual(all.artists.map(({ id }) => id), ['opeth', 'sw', 'camel']);
    // Played from the artist's page, so Home can list the artist.
    assert.equal((all.artists[0] as { chosen?: number }).chosen, 1);
    assert.equal((all.artists[2] as { chosen?: number }).chosen, undefined);
    assert.deepEqual(all.albums.map(({ id }) => id), ['moonmadness-dx']);
    assert.deepEqual(all.songs.map(({ id }) => id), ['t-lunar-dx']);
    assert.deepEqual((await recent('?limit=1')).albums.map(({ id }) => id), ['moonmadness-dx']);
  } finally {
    await stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
