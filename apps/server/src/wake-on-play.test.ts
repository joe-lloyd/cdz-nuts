import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { TasteDb } from './db.ts';

async function listen(server: http.Server, port = 0): Promise<number> {
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  return (server.address() as { port: number }).port;
}

async function freePort(): Promise<number> {
  const server = http.createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test('HTTP: a song in a sleeping archive wakes it, a missing one never does', { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'music-wake-'));
  const db = new TasteDb(path.join(dir, 'taste.db'));
  db.run("INSERT INTO artists (id, name) VALUES ('artist', 'Porcupine Tree')");
  db.run("INSERT INTO albums (id, name) VALUES ('album', 'Test album')");
  db.run("INSERT INTO album_artists VALUES ('album', 'artist', 0)");
  for (const [id, name] of [['here', 'Even Less'], ['missing', 'Dark Matter']]) {
    db.run('INSERT INTO tracks (id, name, album_id, duration_ms) VALUES (?, ?, ?, 180000)', id, name, 'album');
    db.run('INSERT INTO track_artists VALUES (?, ?, 0)', id, 'artist');
  }
  db.db.close();

  const archive = http.createServer();
  const archivePort = await freePort();
  let wakes = 0;
  const service = http.createServer((_req, res) => {
    wakes += 1;
    setTimeout(() => void listen(archive, archivePort), 200);
    res.end('{}');
  });
  const jellyfin = http.createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ TotalRecordCount: 1, Items: [{
      Id: 'audio', Name: 'Even Less', Artists: ['Porcupine Tree'], Album: 'Test album', Container: 'flac',
      RunTimeTicks: 1_800_000_000, Path: '/eliot-media/music/CD/Even Less.flac',
    }] }));
  });
  const port = await freePort();
  const stores = Object.fromEntries(['PLAYLISTS', 'UPGRADES', 'LIKES', 'APP_PLAYS', 'PROVENANCE', 'DISCOGS', 'LYRICS']
    .map((name) => [`${name}_DB`, path.join(dir, `${name}.db`)]));
  const child = spawn(process.execPath, [
    '--experimental-strip-types', '--disable-warning=ExperimentalWarning', path.join(import.meta.dirname, 'server.ts'),
  ], {
    env: {
      ...process.env, ...stores, PORT: String(port), SPOTIFY_DB: path.join(dir, 'taste.db'), LISTENBRAINZ_TOKEN: '',
      JELLYFIN_URL: `http://127.0.0.1:${await listen(jellyfin)}`, JELLYFIN_API_KEY: 'fixture',
      MUSIC_SOURCE_HOST: '127.0.0.1', MUSIC_SOURCE_PORT: String(archivePort),
      ELIOT_WAKE_URL: `http://127.0.0.1:${await listen(service)}/wake`,
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const resolve = async (id: string) =>
    (await fetch(`http://127.0.0.1:${port}/api/player/resolve?id=${id}`)).json() as Promise<{ available: boolean; reason?: string }>;
  try {
    for await (const line of child.stdout) if (String(line).includes('taste-db ui on')) break;
    const missing = await resolve('missing');
    assert.deepEqual([missing.available, missing.reason, wakes], [false, 'not-matched', 0]);
    assert.deepEqual([(await resolve('here')).available, wakes], [true, 1]);
    assert.deepEqual([(await resolve('missing')).reason, wakes], ['not-matched', 1]);
  } finally {
    child.kill();
    for (const server of [archive, service, jellyfin]) {
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
