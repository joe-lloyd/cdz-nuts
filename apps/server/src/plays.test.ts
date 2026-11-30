import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { PlaysStore, parsePlayContext } from './plays.ts';

test('records plays, clamps runaway durations, and queries them back', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'plays-'));
  const store = new PlaysStore(path.join(dir, 'app-plays.db'));
  try {
    store.record('track-1', 185_000, true);
    store.record('track-1', 42_000.7, false);
    store.record('track-2', 99 * 60 * 60 * 1000, true); // clamped to one hour
    const rows = store.all<{ track_id: string; ms_played: number; completed: number }>(
      'SELECT track_id, ms_played, completed FROM app_plays ORDER BY id');
    assert.equal(rows.length, 3);
    assert.deepEqual({ ...rows[0] }, { track_id: 'track-1', ms_played: 185_000, completed: 1 });
    assert.equal(rows[1].ms_played, 42_001);
    assert.equal(rows[2].ms_played, 60 * 60 * 1000);
    const [count] = store.all<{ n: number }>('SELECT COUNT(*) n FROM app_plays WHERE track_id = ?', 'track-1');
    assert.equal(count.n, 2);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('keeps what a play was started from, and adds the columns to an older database', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'plays-'));
  const file = path.join(dir, 'app-plays.db');
  try {
    // The table as it was before contexts were recorded.
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE app_plays (
      id INTEGER PRIMARY KEY AUTOINCREMENT, track_id TEXT NOT NULL,
      played_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      ms_played INTEGER NOT NULL DEFAULT 0, completed INTEGER NOT NULL DEFAULT 0)`);
    old.prepare('INSERT INTO app_plays (track_id, ms_played) VALUES (?, ?)').run('before', 30_000);
    old.close();

    const store = new PlaysStore(file);
    store.record('song', 30_000, true, { kind: 'album', id: 'album-1' });
    store.record('other', 30_000, true);
    assert.deepEqual(
      store.all<Record<string, unknown>>('SELECT track_id, context_kind, context_id FROM app_plays ORDER BY id').map((row) => ({ ...row })),
      [
        { track_id: 'before', context_kind: null, context_id: null },
        { track_id: 'song', context_kind: 'album', context_id: 'album-1' },
        { track_id: 'other', context_kind: null, context_id: null },
      ],
    );
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('accepts only the contexts the player sends', () => {
  assert.deepEqual(parsePlayContext({ kind: 'album', id: ' a1 ' }), { kind: 'album', id: 'a1' });
  assert.deepEqual(parsePlayContext({ kind: 'station', id: 'artist/Opeth' }), { kind: 'station', id: 'artist/Opeth' });
  assert.equal(parsePlayContext({ kind: 'album', id: '' }), null);
  assert.equal(parsePlayContext({ kind: 'album', id: 'x'.repeat(2001) }), null);
  assert.equal(parsePlayContext({ kind: 'nonsense', id: 'x' }), null);
  assert.equal(parsePlayContext({ kind: 'album', id: 7 }), null);
  assert.equal(parsePlayContext('album'), null);
  assert.equal(parsePlayContext(null), null);
});

test('records starts apart from plays, and keeps only the newest 5000', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'plays-'));
  const store = new PlaysStore(path.join(dir, 'app-plays.db'));
  try {
    store.recordStart('song', { kind: 'album', id: 'album-1' });
    assert.deepEqual(
      store.all<Record<string, unknown>>('SELECT track_id, context_kind, context_id FROM app_starts').map((row) => ({ ...row })),
      [{ track_id: 'song', context_kind: 'album', context_id: 'album-1' }],
    );
    assert.equal(store.all<{ n: number }>('SELECT COUNT(*) n FROM app_plays')[0]!.n, 0, 'a start is not a play');
    for (let i = 0; i < 5010; i += 1) store.recordStart(`t${i}`, null);
    assert.equal(store.all<{ n: number }>('SELECT COUNT(*) n FROM app_starts')[0]!.n, 5000);
    assert.equal(store.all<{ track_id: string }>('SELECT track_id FROM app_starts ORDER BY id DESC LIMIT 1')[0]!.track_id, 't5009');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
