// Plays made in this app's player, recorded server-side into a database the
// web container owns (the exporter writes spotify.db; keeping local plays
// separate means no write contention and no schema coupling). Combined
// listening stats merge these with the Spotify plays at query time.
import path from 'node:path';
import { openSql, type Sql } from './sql.ts';

const MAX_MS = 60 * 60 * 1000; // one hour: longer than any sane single play

/**
 * What a play was started from, so "recently played" can list what you chose
 * rather than every song that went past: press Play on an album and the album
 * is what you played; click one song and it is that song.
 *
 * - `track`: a song picked on its own (its id is the track id)
 * - `album`, `playlist`, `artist`: a collection played through
 * - `station`: a radio station, its id the path after /radio/
 * - `autoplay`: a record the player chose itself once the list ran out
 */
export const PLAY_CONTEXT_KINDS = ['track', 'album', 'playlist', 'artist', 'station', 'autoplay'] as const;
export type PlayContextKind = typeof PLAY_CONTEXT_KINDS[number];
export type PlayContext = { kind: PlayContextKind; id: string };

/** A context from a request body, or null when it is missing or malformed. */
export function parsePlayContext(raw: unknown): PlayContext | null {
  if (!raw || typeof raw !== 'object') return null;
  const { kind, id } = raw as { kind?: unknown; id?: unknown };
  if (typeof kind !== 'string' || !(PLAY_CONTEXT_KINDS as readonly string[]).includes(kind)) return null;
  // A song station's id carries its whole query (artist, title, recording),
  // so the cap is generous; the request body itself is capped well above it.
  if (typeof id !== 'string' || !id.trim() || id.length > 2000) return null;
  return { kind: kind as PlayContextKind, id: id.trim() };
}

// Resolved once so read-only consumers (the wrapped/Top queries ATTACH this
// file) agree with the store about where the plays live.
export const APP_PLAYS_FILE = process.env.APP_PLAYS_DB
  ?? path.join(import.meta.dirname, '..', 'data', 'app-plays.db');

export class PlaysStore {
  private db: Sql | null = null;
  private readonly dbFile: string;

  constructor(dbFile?: string) {
    this.dbFile = dbFile ?? APP_PLAYS_FILE;
  }

  private handle(): Sql {
    if (!this.db) {
      this.db = openSql(this.dbFile);
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS app_plays (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          track_id TEXT NOT NULL,
          played_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
          ms_played INTEGER NOT NULL DEFAULT 0,
          completed INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS app_plays_time ON app_plays(played_at);
        CREATE INDEX IF NOT EXISTS app_plays_track ON app_plays(track_id);
      `);
      // Added with "recently played". Plays recorded before it have no
      // context and count only towards the artists you played.
      const columns = new Set(this.db.prepare(`SELECT name FROM pragma_table_info('app_plays')`).all()
        .map((column) => String(column.name)));
      if (!columns.has('context_kind')) this.db.exec('ALTER TABLE app_plays ADD COLUMN context_kind TEXT');
      if (!columns.has('context_id')) this.db.exec('ALTER TABLE app_plays ADD COLUMN context_id TEXT');
    }
    return this.db;
  }

  /** Creates the table now, so a join against it never meets a database that lacks it. */
  ready(): void {
    this.handle();
  }

  close(): void {
    this.db?.close();
    this.db = null;
  }

  record(trackId: string, msPlayed: number, completed: boolean, context: PlayContext | null = null): void {
    this.handle()
      .prepare('INSERT INTO app_plays (track_id, ms_played, completed, context_kind, context_id) VALUES (?, ?, ?, ?, ?)')
      .run(trackId, Math.max(0, Math.min(Math.round(msPlayed), MAX_MS)), completed ? 1 : 0,
        context?.kind ?? null, context?.id ?? null);
  }

  all<T>(sql: string, ...args: (string | number)[]): T[] {
    return this.handle().prepare(sql).all(...args) as T[];
  }
}
