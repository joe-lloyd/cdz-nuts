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
  const recent = async (query = '') => {
    const response = await fetch(`${base}/api/recent${query}`);
    assert.equal(response.status, 200, output);
    return await response.json() as Recent;
  };
  try {
    for (let i = 0; i < 100; i++) {
      if (output.includes('taste-db ui on')) break;
      if (child.exitCode !== null) assert.fail(output);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.match(output, /taste-db ui on/);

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

    assert.equal((await recent('?limit=1')).artists.length, 1);
    assert.equal((await recent('?limit=nonsense')).artists.length, 4);

    // The player reports what a play was started from, and it is listed.
    const played = await fetch(`${base}/api/player/played`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 't-bleak', msPlayed: 45_000, completed: false, context: { kind: 'album', id: 'blackwater' } }),
    });
    assert.equal(played.status, 204, output);
    const after = await recent();
    assert.equal(after.albums[0]?.id, 'blackwater');
    assert.equal(after.albums[0]?.name, 'Blackwater Park');
    assert.equal(after.artists[0]?.id, 'opeth');

    // A context that is not one is dropped, and the play still counts.
    const odd = await fetch(`${base}/api/player/played`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 't-tarkus', msPlayed: 45_000, completed: true, context: { kind: 'nonsense', id: 'x' } }),
    });
    assert.equal(odd.status, 204, output);
    const last = await recent();
    assert.equal(last.artists[0]?.id, 'elp');
    assert.equal(last.songs[0]?.id, 't-trains', 'a play without a known context is not listed as a song');
  } finally {
    if (child.exitCode === null) { const exited = once(child, 'exit'); child.kill(); await exited; }
    rmSync(dir, { recursive: true, force: true });
  }
});
