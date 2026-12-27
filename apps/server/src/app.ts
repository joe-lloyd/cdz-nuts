import { LIKE_KINDS, LikesStore, type LikeKind } from './likes.ts';
import { PlaylistStore } from './playlists.ts';
import { coverUrls, playlistCovers, type Cover } from './playlist-covers.ts';
// The web app: routes over the taste DB plus small, separate mutable stores for
// player history and the lossless-upgrade queue. Zero runtime dependencies.
//
// Importing this module builds the stores on the runtime that the entry point
// provided (runtime.ts), so an entry point calls provideRuntime() first and
// loads this second. Its one export, handle(), is a fetch handler: the Node
// server (server.ts) wraps it in node:http, and the Worker (worker.ts) calls it
// from a Durable Object. The routes keep the Reply shape they have always had
// (writeHead, end), and Reply turns it into the Response.
import path from 'node:path';
import {
  DiscogsClient, DiscogsError, ShelfStore, albumKey, toShelfItem, type ShelfStatus,
} from './discogs.ts';
import {
  DISCOGS_ID_LIKE, DISCOGS_LIBRARY_ARTISTS, DiscogsLibrary, discogsAlbumId, discogsArtistId, isDiscogsId,
} from './discogs-library.ts';
// The front end is the shared packages/ui, so that the desktop shell can serve
// byte-identical files. Its routes.json -- not this file -- is the single
// source of truth for what lives at which URL; ui.ts applies it.
import { runtime } from './runtime.ts';
import { fitLike, openSql } from './sql.ts';
import type { BackgroundJob } from './background.ts';
import { Reply } from './reply.ts';
import { JellyfinBridge, LOCAL_LIBRARY_PREFIX, normalizeMusicText, type TasteTrack } from './jellyfin.ts';
import { indexInstalledTracks, matchInstalledTrack } from './installed-tracks.ts';
import { FileIdentityStore } from './file-identity.ts';
import { LyricsService } from './lyrics.ts';
import { resolveViaSearch } from './musicbrainz.ts';
import {
  chooseContinuation, type ContinuationAlbum,
} from './continuation.ts';
import { APP_PLAYS_FILE, PlaysStore, parsePlayContext } from './plays.ts';
import { creditArtistIds } from './credits.ts';
import {
  LIB_ALBUM_PREFIX, PROVENANCE_FILE, ProvenanceStore, RG_ALBUM_PREFIX, albumMatchKey, albumNameKey, badgeOf, libAlbumId, libAlbumIdForFolder, releaseGroupCover,
  libTrackId,
  provenanceKey, type LibraryAlbum, type ProvenanceRow, type ScanInput,
} from './provenance.ts';
import {
  UpgradeStore, isLosslessCodec, localAlbumId, type BatchTrack, type LocalTrack,
  type SourceMode, type UpgradeJob, validWorkerToken,
} from './upgrades.ts';
import { resolveArtwork as resolveArtworkIn } from './artwork.ts';
import { ListenBrainz, type RadioMode } from './listenbrainz.ts';
import { resolveAlbum } from './albumref.ts';
import { resolveSongRadioSeed } from './radio-seed.ts';
import { RadioEngine, primaryArtist, type RadioEntry, type RadioSeed } from './radio.ts';

const { files: disk, ui } = runtime();
const DB_FILE = process.env.SPOTIFY_DB ?? path.join(import.meta.dirname, '..', 'data', 'spotify.db');
// The folder of archived cover images. A Durable Object has no data directory
// to put it beside, so the Worker names it by setting IMAGES_DIR.
const IMAGES_DIR = process.env.IMAGES_DIR ?? path.join(path.dirname(DB_FILE), 'images');
// Where this container sees the music library that the worker writes to.
// Empty disables file-based cover lookup and leaves only the Jellyfin path.
const APP_LIBRARY_PREFIX = process.env.APP_LIBRARY_PREFIX ?? '/music';
// Where Jellyfin serves the same library from; mirrors jellyfin.ts.
const JELLYFIN_PREFIX = process.env.JELLYFIN_LIBRARY_PREFIX ?? '/eliot-media/music';
const jellyfin = new JellyfinBridge();
const lyrics = new LyricsService();
const appPlays = new PlaysStore();
const provenance = new ProvenanceStore();
const shelf = new ShelfStore();
const discogs = new DiscogsClient();
const listenbrainz = new ListenBrainz();
// These four create their tables as they are built. workerd allows no SQL (and
// no random values) while a module loads, so they are built by init(), which
// the entry point calls once the module is in.
let upgrades: UpgradeStore;
let localPlaylists: PlaylistStore;
let appLikes: LikesStore;
let identity: FileIdentityStore;

/**
 * Creates the tables the routes read, and must be called once before handle().
 * Plays are always created, because the routes join them. In a Durable Object every
 * lazily opened store is opened too, so its tables exist before the first query or
 * the first data import.
 */
export function init(): void {
  upgrades = new UpgradeStore();
  localPlaylists = new PlaylistStore();
  appLikes = new LikesStore();
  identity = new FileIdentityStore(PROVENANCE_FILE);
  // Node opens the rest when they are first used, as it always has. A Durable Object has
  // one database, so there every table is created now.
  const lazy = runtime().sql.singleDatabase ? [provenance, shelf, listenbrainz, lyrics] : [];
  for (const store of [appPlays, ...lazy]) store.ready();
  // Library > Artists reads its membership table, so it exists from the start.
  discogsLibrary.ready();
  ensureLidarrTables();
}

/**
 * Recording MBID -> library path, from the map the Lidarr sync caches.
 *
 * Lidarr stamps a MusicBrainz recording id on every track it imports and
 * writes files to the same paths the scanner reads, so this join is exact:
 * 9072 of 9077 recordings resolved to a real file when it was first built.
 */
function ownedPathsFor(mbids: string[]): Map<string, string> {
  const wanted = [...new Set(mbids.filter(Boolean))];
  if (!wanted.length) return new Map();
  // The ids go in as one JSON parameter (here and in the queries below): a Durable Object allows 100 bound parameters a query.
  // The files Lidarr never imported (singles folders, YouTube pulls) get
  // their recording ids from file-identity.ts instead. Lidarr's map wins
  // where both know a recording: its paths are exact by construction.
  const owned = identity.pathsByRecording(wanted);
  try {
    const rows = query(
      'SELECT recording_mbid, path FROM lidarr_recording WHERE recording_mbid IN (SELECT value FROM json_each(?))',
      JSON.stringify(wanted),
    ) as { recording_mbid: string; path: string }[];
    for (const row of rows) owned.set(row.recording_mbid.toLowerCase(), row.path);
  } catch {
    // The table arrives with the Lidarr sync. Without it radio still works,
    // it just believes we own nothing and falls back to name matching.
  }
  return owned;
}

const radio = new RadioEngine(listenbrainz, provenance, ownedPathsFor);

/**
 * What MusicBrainz knows about a library file, if the Lidarr sync does.
 *
 * The artist matters as much as the recording. A file's tags carry a CREDIT
 * ("Bonobo & Arooj Aftab") while Lidarr stores the artist ("Bonobo") and its
 * MBID - and LB Radio answers a credit string with a 400, so seeding from the
 * tag would leave every collaboration with no station.
 */
function recordingForPath(file: string): {
  recordingMbid: string | null; artistMbid: string | null; artistName: string | null;
} {
  try {
    const rows = query(
      'SELECT recording_mbid, artist_mbid, artist_name FROM lidarr_recording WHERE path = ? LIMIT 1',
      file,
    ) as { recording_mbid: string; artist_mbid: string | null; artist_name: string | null }[];
    const row = rows[0];
    return {
      // A file Lidarr never imported may still have been identified by
      // file-identity.ts; that gives the recording, not the artist.
      recordingMbid: row?.recording_mbid ?? identity.byPath(file)?.recording_mbid ?? null,
      artistMbid: row?.artist_mbid ?? null,
      artistName: row?.artist_name ?? null,
    };
  } catch {
    return { recordingMbid: identity.byPath(file)?.recording_mbid ?? null, artistMbid: null, artistName: null };
  }
}

/** The MusicBrainz recording behind a library file, if the sync knows it. */
function recordingMbidForPath(file: string): string | null {
  return recordingForPath(file).recordingMbid;
}

/**
 * Report a finished play to ListenBrainz.
 *
 * Queued rather than sent: this runs inside the request that records a play,
 * and the player must not wait on a third party — nor lose the play if the
 * house is offline. `flush` drains the queue in the background.
 *
 * The recording MBID is included when we know it, which turns a fuzzy
 * name match on their side into an exact one.
 */
function scrobble(track: TasteTrack, msPlayed: number): void {
  if (!listenbrainz.enabled) return;
  const artist = (track.artists ?? '').split(',')[0].trim();
  if (!artist || !track.name) return;
  const row = provenance.trackById(track.id);
  const recordingMbid = row ? recordingMbidForPath(row.path) : null;
  try {
    listenbrainz.enqueue({
      // ListenBrainz timestamps a listen at its START, and we are called when
      // it ends.
      listenedAt: Math.floor((Date.now() - msPlayed) / 1000),
      artist,
      title: track.name,
      album: track.album,
      recordingMbid,
    });
  } catch (err) {
    console.error('scrobble queue:', (err as Error).message);
  }
}

/**
 * A station entry in the shape every other surface already speaks, so the
 * player, the queue and the cards need no radio-specific code path.
 *
 * Owned entries are indistinguishable from an album track — same id, same
 * quality badges, same art. Unowned ones carry `pending: 1` and a synthetic
 * id: they are real music with a real MusicBrainz identity, they just have no
 * file yet, and the fetch-ahead turns them into the first kind.
 */
function radioTrack(entry: RadioEntry): Record<string, unknown> {
  if (entry.owned && entry.row) {
    const badge = badgeOf(entry.row);
    return {
      id: entry.trackId,
      name: entry.row.title || entry.title,
      album: entry.row.album ?? entry.album,
      album_id: libAlbumId(entry.row.path),
      artists: entry.row.artist || entry.artist,
      duration_ms: entry.row.duration_ms ?? entry.durationMs,
      track_number: entry.row.track_number,
      disc_number: entry.row.disc_number ?? 1,
      explicit: 0,
      liked: 0,
      local: 1,
      pending: 0,
      recording_mbid: entry.recordingMbid,
      image_url: `/img/folder?rel=${encodeURIComponent(path.dirname(relOf(entry.row.path)))}`,
      quality: badge.tier,
      quality_label: badge.quality,
      source: badge.source,
      source_detail: badge.detail,
    };
  }
  return {
    id: `radio-${entry.recordingMbid}`,
    name: entry.title,
    album: entry.album,
    album_id: null,
    artists: entry.artist,
    duration_ms: entry.durationMs,
    track_number: null,
    disc_number: 1,
    explicit: 0,
    liked: 0,
    local: 0,
    pending: 1,
    recording_mbid: entry.recordingMbid,
    release_mbid: entry.releaseMbid,
    // Cover Art Archive serves release art by MBID and is built to be linked
    // to directly; there is no local copy to serve for a record we lack.
    image_url: entry.releaseMbid
      ? `https://coverartarchive.org/release/${entry.releaseMbid}/front-250`
      : null,
    quality: null,
    quality_label: null,
    source: null,
    source_detail: null,
  };
}
const UPGRADE_WORKER_TOKEN = process.env.UPGRADE_WORKER_TOKEN ?? '';
// Last time a failed resolve triggered a Jellyfin rescan; see /api/player/resolve.
let lastMissRefresh = 0;
const SOURCE_HOSTS = new Set([
  'open.spotify.com', 'spotify.link',
  'youtube.com', 'www.youtube.com', 'music.youtube.com', 'youtu.be', 'www.youtu.be',
]);

// Followed, or with at least one still-liked track — the artists that are
// actually part of the taste. The raw `artists` table also holds every
// feature credit and discography-crawl hydration (5000+ and growing
// nightly), which made the old tile count meaningless.
//
// The taste DB has no ANALYZE statistics, so left to itself SQLite drives
// these joins from the 15,000 artists or the 150,000 track credits and probes
// the few hundred likes. CROSS JOIN pins the small side first: SQLite never
// reorders one. That took this count from about 400ms to 25ms on the Pi, and
// every request queues behind it because the queries are synchronous.
const TASTE_ARTISTS_SQL = `SELECT COUNT(*) n FROM (
  SELECT id FROM artists WHERE is_followed = 1
  UNION
  SELECT a.id FROM liked_tracks lt
    CROSS JOIN track_artists ta ON ta.track_id = lt.track_id
    CROSS JOIN artists a ON a.id = ta.artist_id
  WHERE lt.removed_at IS NULL)`;

// Albums credited to a followed artist, either way round. Looked up from the
// few hundred followed artists rather than per album: artist_albums is keyed
// by artist, so a per-album EXISTS scanned the whole table for every row.
const FOLLOWED_ALBUM_IDS_SQL = `
  SELECT x.album_id FROM artists a CROSS JOIN artist_albums x ON x.artist_id = a.id
  WHERE a.is_followed = 1
  UNION
  SELECT album_id FROM album_artists
  WHERE artist_id IN (SELECT id FROM artists WHERE is_followed = 1)`;
const RELEASE_LOOKBACK_DAYS = 30;

// The credited artist that sorts first on a track, as one name. `artists` on the
// track routes is every credit joined with ", ", which cannot be split back
// safely ("Emerson, Lake & Palmer" is one artist). The MCP taste_query tool
// answers with this name alone. Expects the track row to be aliased `t`.
const FIRST_ARTIST_SQL = `(SELECT a.name FROM track_artists ta
                              JOIN artists a ON a.id = ta.artist_id
                             WHERE ta.track_id = t.id
                             ORDER BY ta.position LIMIT 1) AS artist`;

// A timestamp as the house reads it: date, hour and weekday (0 is Sunday) in
// the zone named by TZ. Intl takes the zone by name, so this works the same in
// Node and in workerd, where the process zone is always UTC.
const LOCAL_CLOCK = new Intl.DateTimeFormat('en-CA', {
  timeZone: process.env.TZ || undefined, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', hourCycle: 'h23', weekday: 'short',
});
const WEEKDAY_NUMBER: Record<string, string> = { Sun: '0', Mon: '1', Tue: '2', Wed: '3', Thu: '4', Fri: '5', Sat: '6' };
function localParts(iso: string): { date: string; hour: string; weekday: string } | null {
  const when = new Date(iso);
  if (Number.isNaN(when.getTime())) return null;
  const part = Object.fromEntries(LOCAL_CLOCK.formatToParts(when).map((p) => [p.type, p.value]));
  return { date: `${part.year}-${part.month}-${part.day}`, hour: part.hour, weekday: WEEKDAY_NUMBER[part.weekday] };
}

// The one connection the routes read through. In Node the plays made in this
// player live in their own file, attached here so any query can fold
// `app_plays` into its joins; in a Durable Object they are simply a table.
const tasteDb = openSql(DB_FILE, { attach: { app: APP_PLAYS_FILE } });

function query(sql: string, ...args: (string | number)[]): unknown[] {
  return tasteDb.prepare(sql).all(...args);
}

// Music found on Discogs and copied into the library. Matches against the
// albums on disk as well as the taste DB, so nothing held is offered again.
const discogsLibrary = new DiscogsLibrary(tasteDb, () => provenance.albums());

// The identity of the front end this server is serving.
//
// The desktop shell does not fetch the UI, it EMBEDS it at compile time
// (`include_dir!` over packages/ui/public), so its copy is a snapshot taken
// whenever its binary was last built. Nothing made that snapshot going stale
// visible: merge a UI change, deploy here, and the desktop keeps serving the
// old front end until somebody cuts a release. That is exactly what happened
// to the player-bar link fixes.
//
// So both hosts can answer "which UI is this?" the same way: hash the bytes
// they actually serve. A digest rather than a version string or a git sha
// deliberately - it needs no release discipline to stay honest, cannot be
// bumped without the files really changing, and is computable identically
// from Rust over the embedded copy.
//
// ui.ts computes it once, because these files only change when the host restarts.

const LOCAL_TRACK_PREFIX = 'localtrack-';
const LOCAL_ALBUM_PREFIX = 'localalbum-';

// Library music carries an artist *name* and nothing else - the scanner reads
// it off a tag, and a Soulseek folder has never heard of a Spotify id. That is
// why every library surface used to send `{ id: null }` and render the artist
// as dead text: the name was all there was to send.
//
// Most of those names are an artist we already know. 1044 of 1209 library
// albums match a row in `artists` on name alone, Steven Wilson among them, so
// resolving the name is the difference between a dead label and the artist
// page that already exists. The rest (Mogwai, Squarepusher - library-only
// artists Spotify never told us about) stay null and stay text, which is the
// honest answer: there is no page to send them to.
const artistIdCache = new Map<string, string | null>();
let artistIdCacheAt = 0;
const ARTIST_ID_TTL_MS = 5 * 60_000;

/** Rebuild the name map on next use: an artist was just added to the table. */
function forgetArtistIds(): void {
  artistIdCacheAt = 0;
}

/** Fold a credit to its comparable core: case, accents, "&"/"and", punctuation. */
function normalizeArtistName(value: string | null | undefined): string {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/**
 * The artist a library credit refers to, or null when we hold no page for them.
 *
 * Only the *lead* credit is resolved. "Mogwai feat. Roky Erickson" is a Mogwai
 * track however it is tagged, and linking it to Mogwai is right; inventing a
 * combined artist to link to would not be. The whole `artists` table is used
 * rather than the taste-filtered view, because a library album is exactly the
 * case where we own the music without having liked it on Spotify.
 */
function artistIdForName(name: string | null | undefined, options: { exact?: boolean } = {}): string | null {
  const now = Date.now();
  if (now - artistIdCacheAt > ARTIST_ID_TTL_MS) {
    artistIdCache.clear();
    artistIdCacheAt = now;
    for (const row of query(`SELECT id, name FROM artists WHERE removed_at IS NULL`)) {
      const artist = row as { id?: string; name?: string };
      const key = normalizeArtistName(artist.name);
      // First writer wins: the artists table holds duplicates from discography
      // crawls, and picking the same one every time beats picking whichever
      // SQLite happened to return last.
      if (key && artist.id && !artistIdCache.has(key)) artistIdCache.set(key, String(artist.id));
    }
  }
  const raw = String(name ?? '').trim();
  if (!raw) return null;
  // Try the credit whole first - "Simon & Garfunkel" is one artist, not two -
  // then fall back to the lead name before a feature or a collaboration join.
  // `exact` skips the fallback, for a caller that splits the credit itself.
  const candidates = options.exact ? [raw] : [raw, raw.split(/\s+(?:feat\.?|featuring|ft\.?|with|,|&|\/|\bx\b)\s+/i)[0] ?? ''];
  for (const candidate of candidates) {
    const hit = artistIdCache.get(normalizeArtistName(candidate));
    if (hit) return hit;
  }
  return null;
}

/** The `artists` array every album detail sends, with an id when we have one. */
function creditedArtists(name: string | null | undefined): { id: string | null; name: string }[] {
  return [{ id: artistIdForName(name), name: String(name ?? '') }];
}

// Music that came in through the app itself (YouTube / Spotify-link intake)
// has no Spotify identity, so it lives in the upgrade store rather than the
// taste DB. It is still just music: these helpers give it the same shape as
// a Spotify track so every existing surface - albums, player, lyrics, plays
// - can carry it without a parallel code path.
function localAsTasteTrack(track: LocalTrack): TasteTrack {
  return {
    id: track.id,
    name: track.name,
    album_id: track.album_id,
    album: track.album,
    artists: track.artists,
    duration_ms: track.duration_ms,
    disc_number: null,
    track_number: track.track_number,
    image_url: null,
  };
}

function localTrack(id: string): LocalTrack | null {
  if (!id.startsWith(LOCAL_TRACK_PREFIX)) return null;
  return upgrades.localTracks().find((track) => track.id === id) ?? null;
}

// A scanned library file, shaped like a taste track. Same trick as
// localAsTasteTrack: the rest of the app - player, lyrics, plays, queue -
// then carries library music without knowing it is not from Spotify.
function libAsTasteTrack(row: ProvenanceRow): TasteTrack {
  return {
    id: libTrackId(row.path),
    name: row.title,
    album_id: libAlbumId(row.path),
    album: row.album,
    artists: row.artist,
    duration_ms: row.duration_ms,
    disc_number: row.disc_number,
    track_number: row.track_number,
    image_url: null,
  };
}

// Local files resolve by the exact path the worker installed them to, never
// by title matching: Jellyfin may not have probed their tags yet, and an
// exact path can never resolve to the wrong recording.
async function resolveMatch(track: TasteTrack) {
  if (track.id.startsWith('setlist:')) {
    const owned = provenance.byMatchKey(provenanceKey(track.artists ?? '', track.name), { durationMs: track.duration_ms });
    if (owned) return jellyfin.matchPath(owned.path);
    const imported = matchInstalledTrack(indexInstalledTracks(upgrades.localTracks()), track.artists ?? '', track.name, { album: track.album, durationMs: track.duration_ms });
    if (imported) return jellyfin.matchPath(imported.path);
  }
  const local = localTrack(track.id);
  if (local) return jellyfin.matchPath(local.path);
  // A library track knows its own file, so it resolves exactly rather than by
  // title - the same reasoning as intake files, applied to the whole library.
  const scanned = provenance.trackById(track.id);
  if (scanned) return jellyfin.matchPath(scanned.path);
  // A freshly installed single may not be in the provenance scan yet. Its
  // worker-owned exact path is already sufficient to resolve the Spotify row.
  const imported = matchInstalledTrack(indexInstalledTracks(upgrades.localTracks()), track.artists ?? '', track.name, { album: track.album, durationMs: track.duration_ms });
  if (imported) return jellyfin.matchPath(imported.path);
  return jellyfin.match(track);
}

function localAlbums(): { id: string; name: string; artists: string; total_tracks: number; added_at: string }[] {
  const albums = new Map<string, { id: string; name: string; artists: string; total_tracks: number; added_at: string }>();
  for (const track of upgrades.localTracks()) {
    const existing = albums.get(track.album_id);
    if (existing) {
      existing.total_tracks += 1;
      if (track.added_at < existing.added_at) existing.added_at = track.added_at;
    } else {
      albums.set(track.album_id, {
        id: track.album_id,
        name: track.album,
        artists: track.artists,
        total_tracks: 1,
        added_at: track.added_at,
      });
    }
  }
  return [...albums.values()].sort((a, b) => b.added_at.localeCompare(a.added_at));
}

type ArtistTaste = { genres: string[]; affinity: number };
let continuationCache: { at: number; albums: ContinuationAlbum[] } | null = null;

function parsedGenres(value: string | null): string[] {
  try {
    const parsed = JSON.parse(value ?? '[]');
    return Array.isArray(parsed) ? parsed.map(String).filter(Boolean) : [];
  } catch {
    return [];
  }
}

/**
 * Every whole album which autoplay can actually put on next.
 *
 * Provenance is the source of truth because it describes files on disk; the
 * taste DB only enriches those albums with release dates and the artist's
 * already-cached genres/affinity. No Spotify, MusicBrainz or ListenBrainz
 * request is made while a record is ending.
 */
function continuationAlbums(ttlMs = 60_000): ContinuationAlbum[] {
  if (continuationCache && Date.now() - continuationCache.at < ttlMs) return continuationCache.albums;

  const taste = new Map<string, ArtistTaste>();
  const liked = new Map((query(`
    SELECT ta.artist_id, COUNT(DISTINCT ta.track_id) n
    FROM track_artists ta JOIN liked_tracks lt ON lt.track_id = ta.track_id
    WHERE lt.removed_at IS NULL GROUP BY ta.artist_id
  `) as { artist_id: string; n: number }[]).map((row) => [row.artist_id, Number(row.n)]));
  const tops = new Map((query(`
    SELECT artist_id, MIN(rank) rank FROM top_artists
    WHERE time_range = 'medium_term' GROUP BY artist_id
  `) as { artist_id: string; rank: number }[]).map((row) => [row.artist_id, Number(row.rank)]));
  for (const row of query(`
    SELECT id, name, genres, popularity, is_followed FROM artists
  `) as { id: string; name: string; genres: string | null; popularity: number | null; is_followed: number }[]) {
    const topRank = tops.get(row.id);
    const top = topRank == null ? 0 : Math.max(0, 501 - topRank) * 2;
    taste.set(normalizeMusicText(row.name), {
      genres: parsedGenres(row.genres),
      affinity: Number(row.is_followed ?? 0) * 1_000
        + Number(liked.get(row.id) ?? 0) * 25
        + top
        + Number(row.popularity ?? 0),
    });
  }

  // A library folder has no canonical release-date column. Match its tags to
  // the taste DB where possible; an unmatched release simply falls back to
  // when its files landed, which is still a stable ordering.
  const releases = new Map<string, string>();
  for (const row of query(`
    SELECT al.name, al.release_date,
      (SELECT a.name FROM album_artists aa JOIN artists a ON a.id = aa.artist_id
        WHERE aa.album_id = al.id ORDER BY aa.position LIMIT 1) AS artist
    FROM albums al WHERE al.release_date IS NOT NULL
  `) as { name: string; release_date: string; artist: string | null }[]) {
    const key = albumMatchKey(row.artist ?? '', row.name);
    const seen = releases.get(key);
    if (key && (!seen || row.release_date > seen)) releases.set(key, row.release_date);
  }

  const albums = provenance.albums()
    // `_Singles/<artist>` is a growing loose-track collection, not an album;
    // dropping it into an album run could add hundreds of unrelated songs.
    .filter((album) => album.id && album.artists && !relOf(album.rel).startsWith('_Singles/'))
    .map((album) => {
      const exact = taste.get(normalizeMusicText(album.artists));
      const lead = exact ?? taste.get(normalizeMusicText(primaryArtist(album.artists)));
      return {
        id: album.id,
        name: album.name,
        artist: album.artists,
        sortDate: releases.get(albumMatchKey(album.artists, album.name)) ?? album.added_at,
        genres: lead?.genres ?? [],
        affinity: lead?.affinity ?? 0,
      };
    });
  continuationCache = { at: Date.now(), albums };
  return albums;
}

/** The on-disk album behind any player track id, including Spotify ids. */
function continuationAlbumId(track: TasteTrack, albums?: ContinuationAlbum[]): string | null {
  if (track.album_id?.startsWith(LIB_ALBUM_PREFIX)) return track.album_id;
  const scanned = provenance.trackById(track.id);
  if (scanned) return libAlbumId(scanned.path);
  // The indexed artist+title lookup keeps the ordinary resolve path cheap.
  // Confirm the album too: the same song can exist on an original record and
  // a compilation, and the player should continue from the one it named.
  const byTitle = provenance.byMatchKey(provenanceKey(track.artists, track.name), { album: track.album, durationMs: track.duration_ms });
  if (byTitle && (!track.album || albumMatchKey(byTitle.artist, byTitle.album) === albumMatchKey(track.artists, track.album))) {
    return libAlbumId(byTitle.path);
  }
  if (!albums) return null;
  const key = albumMatchKey(track.artists, track.album);
  return albums.find((album) => albumMatchKey(album.artist, album.name) === key)?.id ?? null;
}


// "Latest" means what most recently landed on disk - a finished download -
// not what was saved on Spotify. Directory mtime is the honest signal: it
// moves when files are written into an album folder, whether that was Lidarr
// or an import here. Three layouts live side by side:
//   /music/<Artist>/<Album>/            Lidarr
//   /music/_YouTube/<Artist>/<Album>/   album imports
//   /music/_Singles/<Artist>/<file>     one-off imports
const AUDIO_EXT = new Set(['.mp3', '.opus', '.m4a', '.flac', '.ogg', '.aac', '.wav', '.wv', '.ape']);
const DOWNLOAD_TTL_MS = 5 * 60 * 1000;
let downloadCache: { at: number; rows: Record<string, unknown>[] } | null = null;
let downloadScan: Promise<Record<string, unknown>[]> | null = null;

// Asynchronous on purpose. The walk is about 1,500 directory reads and 11,000
// stats over NFS: one second warm, five cold. Done synchronously it froze every
// other request for that long, the overview and the audio stream included.
// A disk binding answers inside the same process, so a walk of thousands of
// entries can finish its awaits without the event loop ever running, and nothing
// else (the audio stream included) is served until it ends: measured at 8
// seconds on the real library. Every 32nd call hands the loop back.
let walked = 0;
const breathe = (): Promise<void> => (++walked % 32 === 0 ? new Promise((resolve) => setTimeout(resolve, 0)) : Promise.resolve());

async function dirs(at: string): Promise<string[]> {
  await breathe();
  return ((await disk.list(at)) ?? []).filter((e) => e.kind === 'directory').map((e) => e.name);
}

async function mtime(at: string): Promise<number> {
  await breathe();
  return (await disk.stat(at))?.mtimeMs ?? 0;
}

/**
 * Tell Jellyfin that audio landed - once, and only about what moved.
 *
 * Jellyfin cannot watch the NFS mount (inotify does not cross it), so it has
 * to be told. Telling it used to mean POST /Library/Refresh from three
 * unbounded call sites: a scan of ALL SEVEN libraries, movies and series and
 * video games on the CIFS NAS included, plus the two that deliberately
 * duplicate them. The station fetches on a two-minute timer and each finished
 * track fired one, so the Pi was re-walking the whole house roughly half the
 * time - 32 to 85 seconds of four-core work, to notice one new single.
 *
 * Now the paths themselves are reported, which Jellyfin answers in ~80 ms and
 * acts on for those folders alone. A burst of finishing tracks collapses into
 * one call, because three tracks landing together is one thing happening.
 */
const MEDIA_NOTIFY_DEBOUNCE_MS = 20_000;
const pendingMedia = new Set<string>();
let mediaTimer: ReturnType<typeof setTimeout> | null = null;

function noteMediaChanged(paths: (string | null | undefined)[]): void {
  for (const at of paths) {
    // The folder, not the file: Jellyfin refreshes the containing item, and
    // a whole album arriving is one folder rather than twelve paths.
    if (at) pendingMedia.add(path.dirname(String(at).replace(/\\/g, '/')));
  }
  if (!pendingMedia.size || mediaTimer) return;
  mediaTimer = setTimeout(() => {
    mediaTimer = null;
    const batch = [...pendingMedia];
    pendingMedia.clear();
    void jellyfin.mediaChanged(batch)
      .catch((err) => console.error('Jellyfin media update:', (err as Error).message));
  }, MEDIA_NOTIFY_DEBOUNCE_MS);
}

/** Every handler asks the one resolver, against the one library root. */
const resolveArtwork = (dirAbs: string, trackFile?: string | null) =>
  resolveArtworkIn(disk, APP_LIBRARY_PREFIX, dirAbs, trackFile);

/** Answers with the artwork, or reports that the caller should 404. */
async function sendArtwork(res: Reply, found: { file: string; type: string } | null): Promise<boolean> {
  if (!found) return false;
  const body = await disk.read(found.file);
  if (!body) return false;            // vanished between the stat and the read
  res.writeHead(200, { 'content-type': found.type, 'cache-control': 'public, max-age=86400' });
  res.end(body);
  return true;
}

/**
 * A library path as the WORKER spells it.
 *
 * Jellyfin serves the same tree from its own mount, so the same file has two
 * names depending on who is asked. The queue and the provenance store both
 * key on the worker's, so anything coming back from Jellyfin is translated
 * before it is stored.
 */
function workerPath(value: string | null): string | null {
  if (!value) return null;
  const normalized = value.replace(/\\/g, '/');
  return normalized.startsWith(JELLYFIN_PREFIX + '/')
    ? LOCAL_LIBRARY_PREFIX + normalized.slice(JELLYFIN_PREFIX.length)
    : normalized;
}

/** Library-relative path, for the folder-art endpoint. */
function relOf(workerPath: string): string {
  const normalized = String(workerPath ?? '').replace(/\\/g, '/');
  for (const prefix of [LOCAL_LIBRARY_PREFIX, APP_LIBRARY_PREFIX]) {
    if (normalized.startsWith(prefix + '/')) return normalized.slice(prefix.length + 1);
  }
  return normalized;
}

/**
 * Is this folder the `_Singles` shelf rather than a record?
 *
 * A `_Singles` folder is a COLLECTION: its tracks each name their own release,
 * so the folder's page is titled "Singles" and not borrowed from whichever
 * track happened to sort first.
 */
function isSinglesRel(rel: string): boolean {
  return relOf(rel).startsWith('_Singles/');
}

/** A _Singles folder gathers loose tracks; only a release identified inside it is a record. */
function isSinglesCollection(album: LibraryAlbum): boolean {
  return isSinglesRel(album.rel) && !album.id.startsWith(RG_ALBUM_PREFIX);
}

/** The fields every card for a library album shares, whichever list it sits in. */
function libraryAlbumCard(album: LibraryAlbum) {
  return {
    id: album.id,
    artists: album.artists,
    total_tracks: album.total_tracks,
    added_at: album.added_at,
    image_url: album.image_url ?? `/img/folder?rel=${encodeURIComponent(relOf(album.rel))}`,
    downloaded: 1,
    local: 1,
    source: album.source,
  };
}

/**
 * What the album page for this id will actually call itself.
 *
 * The player bar needs this, not the track's own album tag. "The 78" is tagged
 * `Harmony Korine` but lives on the Singles shelf, so the bar was labelling a
 * link "Harmony Korine" that led to a page headed "Singles" - and clicking it
 * while already on that page looked like a link that did nothing. Label the
 * link with where it goes.
 */
function albumDisplayName(albumId: string | null | undefined, fallback: string | null | undefined): string {
  const id = String(albumId ?? '');
  if (id.startsWith(RG_ALBUM_PREFIX)) return provenance.releaseTracks(id)[0]?.release_title ?? String(fallback ?? '');
  if (id.startsWith(LIB_ALBUM_PREFIX)) {
    const first = provenance.albumTracks(id)[0];
    if (first) return isSinglesRel(first.path) ? 'Singles' : String(first.album ?? fallback ?? '');
  }
  return String(fallback ?? '');
}

/**
 * The album title inside a Lidarr folder name.
 *
 * Folders are "Album (Year) [Type]" while the tags inside say "Album", and
 * the library album id is built from the tags - so the suffix has to come off
 * before the two can agree on an id.
 */
function albumTitleOf(folderName: string): string {
  return String(folderName ?? '').replace(/\s*[([].*$/, '').trim();
}

/**
 * When an album's *music* landed, from the newest audio file inside it.
 *
 * Not the directory's mtime, which is what this used to read. A directory is
 * touched by anything written into it, so the artwork backfill writing
 * cover.jpg into 700 folders made the entire library look like it had arrived
 * in the past hour. Any sidecar — .nfo, .lrc, a re-downloaded cover — would do
 * the same. Only the audio answers the question being asked.
 *
 * Falls back to the directory for multi-disc releases, where the audio sits in
 * CD 01/ subfolders and the top level legitimately holds none.
 */
async function albumLanded(dir: string): Promise<number> {
  // list() answers null while eliot sleeps: nothing to date, so fall back to the folder.
  await breathe();
  const audio = ((await disk.list(dir)) ?? [])
    .filter((entry) => entry.kind === 'file' && AUDIO_EXT.has(path.extname(entry.name).toLowerCase()));
  const newest = Math.max(0, ...await Promise.all(audio.map((entry) => mtime(path.join(dir, entry.name)))));
  return newest || mtime(dir);
}

/**
 * The newest downloads, from the last walk of the library.
 *
 * A stale list is served at once and refreshed behind the request, so only
 * the first visit after a restart waits for the walk. Downloads land a few
 * times a day; a list up to five minutes old is fine to show.
 */
async function latestDownloads(limit = 60): Promise<Record<string, unknown>[]> {
  if (!downloadCache) return (await refreshDownloads()).slice(0, limit);
  if (Date.now() - downloadCache.at >= DOWNLOAD_TTL_MS) {
    refreshDownloads().catch((error) => console.error('latest downloads: refresh failed', error));
  }
  return downloadCache.rows.slice(0, limit);
}

/** One walk at a time, shared by every request that arrives while it runs. */
function refreshDownloads(): Promise<Record<string, unknown>[]> {
  downloadScan ??= scanDownloads()
    .then((rows) => {
      downloadCache = { at: Date.now(), rows };
      return rows;
    })
    .finally(() => { downloadScan = null; });
  return downloadScan;
}

async function scanDownloads(): Promise<Record<string, unknown>[]> {
  const rows: Record<string, unknown>[] = [];
  const add = async (name: string, artist: string, at: string, kind: string, albumId: string | null, isDir = true) => {
    // A single is one file, so stat it directly; an album dates from the
    // newest track inside it, never from the folder's own mtime.
    const when = isDir ? await albumLanded(at) : await mtime(at);
    if (!when) return;
    // Library-relative path, kept so /api/latest can ask Jellyfin's index
    // whether this is actually servable yet rather than merely on disk.
    const rel = path.relative(APP_LIBRARY_PREFIX, at).split(path.sep).join('/');
    rows.push({ name, artists: artist, added_at: new Date(when).toISOString(), kind, album_id: albumId, rel });
  };

  for (const top of await dirs(APP_LIBRARY_PREFIX)) {
    const topPath = path.join(APP_LIBRARY_PREFIX, top);
    if (top === '_YouTube') {
      for (const artist of await dirs(topPath)) {
        for (const album of await dirs(path.join(topPath, artist))) {
          await add(album, artist, path.join(topPath, artist, album), 'imported', localAlbumId(artist, album));
        }
      }
    } else if (top === '_Singles') {
      for (const artist of await dirs(topPath)) {
        const artistPath = path.join(topPath, artist);
        // list() answers null while eliot sleeps
        const singles = ((await disk.list(artistPath)) ?? []).filter((f) => AUDIO_EXT.has(path.extname(f.name).toLowerCase()));
        for (const file of singles) {
          await add(path.parse(file.name).name, artist, path.join(artistPath, file.name), 'single', null, false);
        }
      }
    } else {
      for (const album of await dirs(topPath)) await add(album, top, path.join(topPath, album), 'download', null);
    }
  }

  rows.sort((a, b) => String(b.added_at).localeCompare(String(a.added_at)));

  // Lidarr folders are named "Album (Year) [Type]" and carry no Spotify id,
  // so match the stripped name back to the taste DB for the id and artwork.
  //
  // The match must NOT require artwork: it used to, which silently coupled
  // two unrelated things - an album the taste DB knew but had no image for
  // lost its link to the album page as well as its cover. The link matters
  // on its own; a miss on the image just means the placeholder letter.
  //
  // Artist+name is tried first, bare name second: name-only matching both
  // collides across artists (two records called "Greatest Hits") and is the
  // only thing that works when the folder credits differ from Spotify's
  // ("Igorrr and Ruby My Dear" vs "Igorrr").
  const bare = (value: string) => value.replace(/\s*[(\[].*$/, '').trim().toLowerCase();
  type ArtHit = { id: string; image_url: string | null; nameKey: string };
  const byArtistAndName = new Map<string, ArtHit>();
  const byName = new Map<string, ArtHit>();
  const byArtist = new Map<string, ArtHit[]>();
  const keep = (map: Map<string, ArtHit>, key: string, hit: ArtHit) => {
    const seen = map.get(key);
    // Several editions can share a key; prefer one that brings artwork.
    if (!seen || (!seen.image_url && hit.image_url)) map.set(key, hit);
  };
  const artistKeyOf = (value: string) => albumMatchKey(value, 'x').replace(/\|x$/, '');
  for (const row of query(
    `SELECT al.id, al.name, al.image_url,
       (SELECT a.name FROM album_artists aa JOIN artists a ON a.id = aa.artist_id
         WHERE aa.album_id = al.id ORDER BY aa.position LIMIT 1) AS artist
     FROM albums al`,
  ) as { id: string; name: string; image_url: string | null; artist: string | null }[]) {
    const nameKey = bare(row.name);
    if (!nameKey) continue;
    const hit = { id: row.id, image_url: row.image_url, nameKey };
    const bothKey = albumMatchKey(row.artist ?? '', row.name);
    if (bothKey) keep(byArtistAndName, bothKey, hit);
    keep(byName, nameKey, hit);
    const artistKey = artistKeyOf(row.artist ?? '');
    if (artistKey) {
      const list = byArtist.get(artistKey) ?? [];
      list.push(hit);
      byArtist.set(artistKey, list);
    }
  }
  // Third tier: same artist, one title a prefix of the other. This is what
  // links "The Fat of the Land 25th Anniversary – Remastered" to "The Fat of
  // the Land" — the suffix is unbracketed, so the bare/stripped keys never
  // meet. Scoped to a single artist's shelf and a minimum length so "Live"
  // cannot swallow "Live at Wembley" across the whole catalogue.
  const prefixMatch = (artist: string, name: string): ArtHit | undefined => {
    const nameKey = bare(name);
    if (nameKey.length < 6) return undefined;
    const candidates = (byArtist.get(artistKeyOf(artist)) ?? []).filter((hit) =>
      hit.nameKey.length >= 6
      && (nameKey.startsWith(hit.nameKey) || hit.nameKey.startsWith(nameKey)));
    // The longest shared title is the closest edition.
    return candidates.sort((a, b) => b.nameKey.length - a.nameKey.length)[0];
  };
  for (const row of rows) {
    if (row.album_id) continue;
    const found = byArtistAndName.get(albumMatchKey(String(row.artists), String(row.name)))
      ?? byName.get(bare(String(row.name)))
      ?? prefixMatch(String(row.artists), String(row.name));
    if (found) {
      row.album_id = found.id;
      row.image_url = found.image_url;
    }
  }

  return rows;
}


// Music imported here (a YouTube link, say) never passes through Spotify, so
// its artists are invisible to the nightly MusicBrainz stage and would never
// reach Lidarr. Resolve them in the background and fold them into the same
// custom list, so importing one track ends up with Lidarr tracking the whole
// artist - and, per its own monitor setting, their albums.
let resolvingArtists = false;

function resolveImportedArtists(batch = 5): void {
  if (resolvingArtists) return;
  const pending = upgrades.unresolvedImportedArtists().slice(0, batch);
  if (!pending.length) return;
  resolvingArtists = true;
  void (async () => {
    try {
      for (const name of pending) {
        try {
          // resolveViaSearch accepts only an exact normalized name match and
          // already paces itself for MusicBrainz's 1 req/s rule. A miss is
          // cached as '' so Lidarr never monitors a stranger's discography.
          upgrades.rememberArtistMbid(name, await resolveViaSearch(name));
        } catch {
          break; // MusicBrainz unhappy - leave the rest for the next poll
        }
      }
    } finally {
      resolvingArtists = false;
    }
  })();
}

// Filling in the blanks: a single is one track off a record nobody has.
//
// This resolves WHICH record and stores its tracklist as a reference, so an
// album the library holds one song of can be seen whole - and then asked for
// whole, either from Lidarr or off YouTube. Background and bounded for exactly
// the reason resolveImportedArtists is: the caller is a click on "play", while
// MusicBrainz allows one request a second and ListenBrainz is a shared service.
let fillingAlbums = false;

function fillAlbumBlanks(batch = 3): void {
  if (fillingAlbums) return;
  const pending = upgrades.jobsAwaitingAlbum(batch);
  if (!pending.length) return;
  fillingAlbums = true;
  void (async () => {
    try {
      for (const job of pending) {
        try {
          let recordingMbid = job.recording_mbid;
          let releaseMbid = job.release_mbid;
          // A track pulled from YouTube has no MusicBrainz identity of its own.
          // ListenBrainz turning artist+title into one is the only route to it,
          // and it caches misses, so this is cheap on the second pass.
          if (!recordingMbid && !releaseMbid && listenbrainz.enabled) {
            const found = await listenbrainz.lookup(job.artist, job.title);
            if (found) {
              upgrades.attachMbids(job.id, found.recordingMbid, found.releaseMbid);
              recordingMbid = found.recordingMbid;
              releaseMbid = found.releaseMbid;
            }
          }
          // Still nothing to resolve from. Do NOT record that as a miss: a
          // miss means "asked, and there is no album", and it suppresses the
          // track for thirty days. Configuring ListenBrainz tomorrow should
          // fix this on the next poll, not a month from now.
          if (!recordingMbid && !releaseMbid) continue;

          const album = await resolveAlbum({ recordingMbid, releaseMbid, artist: job.artist });
          if (album) {
            upgrades.saveReferenceAlbum(album);
            upgrades.attachAlbum(job.id, album.releaseGroupMbid);
          }
          // Answered either way. Recording the miss is what stops the same
          // unplaceable track being looked up on every single poll.
          upgrades.rememberAlbumLookup(job.artist, job.title, album?.releaseGroupMbid ?? null);
        } catch {
          break;      // rate limited or offline - the next poll carries on
        }
      }
    } finally {
      fillingAlbums = false;
    }
  })();
}

/**
 * A reference album with the library's answer against each track.
 *
 * "We have 1 of 11" is the whole point, so ownership is resolved per track
 * from two places: a scanned file in the library means we have it, and a queue
 * row means it is on its way. Matched by name, because a YouTube-sourced
 * single carries no recording id - which is what made the album a blank.
 */
function referenceAlbumView(releaseGroupMbid: string): Record<string, unknown> | null {
  const album = upgrades.referenceAlbum(releaseGroupMbid);
  if (!album) return null;
  const coverage = upgrades.albumCoverage(releaseGroupMbid);
  let owned = 0;
  const tracks = album.tracks.map((track) => {
    const file = provenance.byMatchKey(provenanceKey(album.artist, track.title), { album: album.title, durationMs: track.lengthMs, recordingMbid: track.recordingMbid });
    const job = coverage.get(`${track.disc}:${track.position}`);
    if (file) owned += 1;
    return {
      disc: track.disc,
      position: track.position,
      title: track.title,
      duration_ms: track.lengthMs,
      recording_mbid: track.recordingMbid,
      owned: Boolean(file),
      codec: file?.codec ?? null,
      queue_status: job?.status ?? null,
      track_id: file ? libTrackId(file.path) : null,
    };
  });
  return {
    release_group_mbid: album.releaseGroupMbid,
    release_mbid: album.releaseMbid,
    title: album.title,
    artist: album.artist,
    artist_mbid: album.artistMbid,
    primary_type: album.primaryType,
    secondary_types: album.secondaryTypes,
    first_released: album.firstReleased,
    track_count: album.tracks.length,
    owned_count: owned,
    want: upgrades.albumWant(releaseGroupMbid),
    tracks,
  };
}

function recordQuery(sql: string, ...args: (string | number)[]) {
  return query(sql, ...args).filter((row): row is Record<string, unknown> => row !== null && typeof row === 'object' && !Array.isArray(row));
}

function likedTracks() {
  const spotify = recordQuery(`
    SELECT t.id, t.name, t.duration_ms, t.popularity, lt.added_at, lt.removed_at,
           al.name AS album, al.id AS album_id, al.image_url, al.release_date,
           (SELECT group_concat(a.name, ', ' ORDER BY ta.position)
              FROM track_artists ta JOIN artists a ON a.id = ta.artist_id
             WHERE ta.track_id = t.id) AS artists
    FROM liked_tracks lt JOIN tracks t ON t.id = lt.track_id
    LEFT JOIN albums al ON al.id = t.album_id
    ORDER BY lt.added_at DESC`);
  const merged = new Map<string, Record<string, unknown>>(spotify.filter((t) => !t.removed_at).map(t => [String(t.id), { ...t, liked: 1 }]));
  for (const choice of appLikes.choices()) {
    if (!choice.liked) { merged.delete(choice.id); continue; }
    const track = tasteTrack(choice.id);
    if (track) merged.set(choice.id, { ...track, added_at: choice.added_at, liked: 1 });
  }
  return [...merged.values()].sort((a, b) => String(b.added_at).localeCompare(String(a.added_at)));
}

/**
 * A like on an album or an artist means the same as one on a song: it is in
 * the favourites list, and the archive goes and gets it. Spotify's saved and
 * followed flags seed the list; app choices override them, as with tracks.
 */
function likedAlbums() {
  const rows: Record<string, unknown>[] = [
    // Locally imported albums are real music in the library, so they belong
    // in the same grid as saved Spotify albums - flagged downloaded, because
    // by definition the file is already on disk.
    ...localAlbums().map((album) => ({
      id: album.id,
      name: album.name,
      artists: album.artists,
      album_type: 'local',
      release_date: (album.added_at || '').slice(0, 10),
      image_url: null,
      saved_at: album.added_at,
      total_tracks: album.total_tracks,
      is_saved: 1,
      unsaved_at: null,
      removed_at: null,
      downloaded: 1,
      local: 1,
    })),
    ...query(`
    SELECT al.id, al.name, al.album_type, al.release_date, al.label, al.popularity,
           al.image_url, al.saved_at, al.total_tracks, al.is_saved, al.unsaved_at, al.removed_at,
           (SELECT downloaded FROM album_download_status ds WHERE ds.album_id = al.id) AS downloaded,
           (SELECT group_concat(a.name, ', ' ORDER BY aa.position)
              FROM album_artists aa JOIN artists a ON a.id = aa.artist_id
             WHERE aa.album_id = al.id) AS artists
    FROM albums al WHERE al.is_saved = 1 OR al.unsaved_at IS NOT NULL
    ORDER BY al.saved_at DESC`) as Record<string, unknown>[],
    ];
  // A Discogs add is saved so it is listed, not because it was favourited: it
  // starts unliked, and only a like made here (appLikes, below) changes that.
  const fromDiscogs = (row: Record<string, unknown>) => isDiscogsId(String(row.id ?? ''));
  for (const row of rows) row.liked = row.local || fromDiscogs(row) ? 0 : Number(Boolean(row.is_saved) && !row.unsaved_at);
  const merged = new Map(rows.map((row) => [String(row.id), row]));
  for (const choice of appLikes.choices('album')) {
    const row = merged.get(choice.id);
    if (!choice.liked) {
      // An imported album is real music on disk, and a Discogs add was put in
      // the library on purpose, so both keep their card; a Spotify save that
      // was un-liked here leaves the list like a song does.
      if (row && (row.local || fromDiscogs(row))) row.liked = 0; else merged.delete(choice.id);
      continue;
    }
    if (row) { row.liked = 1; continue; }
    const card = albumCard(choice.id);
    if (card) merged.set(choice.id, { ...card, liked: 1, is_saved: 1, saved_at: choice.added_at });
  }
  return [...merged.values()];
}

/**
 * Our id for a Discogs artist when Library lists them, otherwise null. A row
 * alone is not enough: a guest credited on one track of an added album has a
 * row (findArtist reuses it), but Library > Artists does not list them, so
 * the Discogs results must still offer to add them. The conditions mirror
 * likedArtists() below, one artist at a time. An artist known only from
 * files on disk counts as held: their albums are listed under Albums.
 */
function libraryArtistId(artist: { id: number; name: string }): string | null {
  const id = discogsLibrary.findArtist(artist);
  if (!id || id.startsWith('local-artist:')) return id;
  if (appLikes.choices('artist').some((choice) => choice.id === id && choice.liked)) return id;
  const listed = tasteDb.prepare(`
    SELECT 1 FROM artists a WHERE a.id = ?1 AND (
      a.is_followed = 1 OR a.unfollowed_at IS NOT NULL
      OR a.id IN (SELECT artist_id FROM ${DISCOGS_LIBRARY_ARTISTS})
      OR EXISTS (SELECT 1 FROM top_artists t WHERE t.artist_id = a.id AND t.time_range = 'medium_term')
      OR EXISTS (SELECT 1 FROM track_artists ta JOIN liked_tracks lt ON lt.track_id = ta.track_id
                  WHERE ta.artist_id = a.id AND lt.removed_at IS NULL))`).get(id);
  // An unlisted row (a guest credit, say) can hide albums held on disk:
  // findArtist stops at the row, so check the files before saying no.
  return listed ? id : discogsLibrary.findHeldArtist(artist.name);
}

function likedArtists() {
  // Counted once per table and joined, not once per artist: the correlated
  // version ran two subqueries for each of 15,000 artists and took 1.6s.
  const rows = query(`
    WITH liked AS (
      SELECT ta.artist_id, COUNT(*) n FROM liked_tracks lt
        CROSS JOIN track_artists ta ON ta.track_id = lt.track_id
      WHERE lt.removed_at IS NULL GROUP BY ta.artist_id),
    top AS (
      SELECT artist_id, MIN(rank) r FROM top_artists
      WHERE time_range = 'medium_term' GROUP BY artist_id)
    SELECT a.id, a.name, a.genres, a.popularity, a.followers, a.image_url, a.is_followed,
           a.unfollowed_at, a.removed_at,
           COALESCE(liked.n, 0) AS liked_count, top.r AS top_rank
    FROM artists a
    LEFT JOIN liked ON liked.artist_id = a.id
    LEFT JOIN top ON top.artist_id = a.id
    WHERE a.is_followed = 1 OR liked.n > 0 OR top.r IS NOT NULL OR a.unfollowed_at IS NOT NULL
       -- Put in the library from Discogs on purpose (discogs-library.ts).
       OR a.id IN (SELECT artist_id FROM ${DISCOGS_LIBRARY_ARTISTS})
    ORDER BY liked_count DESC, a.followers DESC`) as Record<string, unknown>[];
  for (const row of rows) row.liked = Number(Boolean(row.is_followed) && !row.unfollowed_at);
  const merged = new Map(rows.map((row) => [String(row.id), row]));
  for (const choice of appLikes.choices('artist')) {
    const row = merged.get(choice.id);
    if (row) { row.liked = Number(choice.liked); continue; }
    if (!choice.liked) continue;
    const artist = artistDetail(choice.id).artist;
    if (artist) merged.set(choice.id, { ...artist, liked: 1, liked_count: 0, top_rank: null });
  }
  return [...merged.values()];
}

function albumDetail(id: string) {
  return api['/api/album'](new URLSearchParams({ id })) as {
    album: Record<string, unknown> | null; artists: { name: string }[]; tracks: LikedTrackShape[];
  };
}

function artistDetail(id: string) {
  return api['/api/artist'](new URLSearchParams({ id })) as {
    artist: Record<string, unknown> | null; albums: { id: string }[];
  };
}

function albumCard(id: string): Record<string, unknown> | null {
  const detail = albumDetail(id);
  if (!detail.album) return null;
  return { ...detail.album, artists: detail.artists.map((a) => a.name).join(', ') };
}

const isLikeKind = (value: unknown): value is LikeKind =>
  typeof value === 'string' && (LIKE_KINDS as readonly string[]).includes(value);

type LikedTrackShape = { name: string; artists?: string | null; album?: string | null; duration_ms?: number | null };

function likedEntityExists(kind: LikeKind, id: string): boolean {
  if (kind === 'track') return tasteTrack(id) !== null;
  if (kind === 'album') return albumDetail(id).album !== null;
  return artistDetail(id).artist !== null;
}

/** Every song a like covers: the song, the album's listing, or the whole discography. */
function tracksCoveredBy(kind: LikeKind, id: string): LikedTrackShape[] {
  if (kind === 'track') { const track = tasteTrack(id); return track ? [track] : []; }
  if (kind === 'album') return albumTracks(id);
  return artistDetail(id).albums.flatMap((album) => albumTracks(String(album.id)));
}

/** A Spotify album's track rows carry no album name of their own; the job should. */
function albumTracks(id: string): LikedTrackShape[] {
  const detail = albumDetail(id);
  const album = detail.album?.name == null ? null : String(detail.album.name);
  return (detail.tracks ?? []).map((track) => ({ ...track, album: track.album ?? album }));
}

type GrabCounts = { queued: number; skipped: number; lossless: number };

/**
 * Ask the archive for one favourited song. The same escalation as pressing
 * play on something we lack, with one difference: a job that already gave
 * up is left alone. The sweep comes round every few hours, and without this
 * it would re-fetch every song the FLAC hunt had exhausted, forever.
 */
function grabTrack(track: LikedTrackShape): keyof GrabCounts {
  const artist = String(track.artists ?? '').replace(/[\r\n]/g, ' ').trim();
  const title = String(track.name ?? '').replace(/[\r\n]/g, ' ').trim();
  if (!artist || !title) return 'skipped';
  const last = upgrades.latest(artist, title, { album: track.album ?? null, durationMs: track.duration_ms ?? null });
  if (last && (last.status === 'exhausted' || (last.status === 'cancelled' && !last.current_path))) return 'skipped';
  // Already on the full path: promoting it again would only touch a timestamp.
  if (last && last.auto_upgrade && last.status !== 'cancelled') return 'skipped';
  const result = wantTrack({ artist, title, album: track.album ?? null, durationMs: track.duration_ms ?? null });
  if (result.outcome === 'already-lossless') return 'lossless';
  if (result.outcome === 'already-wanted') return 'skipped';
  return 'queued';
}

function grabLiked(kind: LikeKind, id: string, counts: GrabCounts = { queued: 0, skipped: 0, lossless: 0 }): GrabCounts {
  for (const track of tracksCoveredBy(kind, id)) counts[grabTrack(track)] += 1;
  return counts;
}

/**
 * Walk everything favourited in the app and make sure the archive is after
 * it. Runs after each like and on a timer, because a favourited artist's
 * discography keeps growing after the click: the crawl finds more albums,
 * and new releases land.
 */
let sweepingLikes = false;
function sweepLikes(): GrabCounts & { likes: number } {
  const counts = { queued: 0, skipped: 0, lossless: 0, likes: 0 };
  if (sweepingLikes) return counts;
  sweepingLikes = true;
  try {
    for (const kind of LIKE_KINDS) {
      for (const choice of appLikes.liked(kind)) {
        counts.likes += 1;
        grabLiked(kind, choice.id, counts);
      }
    }
  } finally { sweepingLikes = false; }
  return counts;
}

type WantInput = {
  artist: string; title: string; album?: string | null; durationMs?: number | null;
  recordingMbid?: string | null; releaseMbid?: string | null;
};
type WantResult = {
  outcome: 'promoted' | 'already-wanted' | 'already-lossless' | 'upgrading' | 'fetching';
  job?: UpgradeJob; detail: string;
};

/**
 * Three states to reconcile, and it is idempotent across all of them:
 *   - nothing queued  -> fetch it from YouTube, lossless hunt enabled
 *   - parked by radio -> promote it; the file is already on disk
 *   - on disk, lossy, no job -> queue the lossless hunt from the file
 */
function wantTrack({ artist, title, album = null, durationMs = null, recordingMbid = null, releaseMbid = null }: WantInput): WantResult {
  const existing = upgrades.findQueued(artist, title, { recordingMbid, album, durationMs });
  if (existing) {
    const { job, changed } = upgrades.promote(existing.id);
    return {
      outcome: changed ? 'promoted' : 'already-wanted',
      job,
      detail: changed ? 'Queued for a lossless upgrade' : `Already ${job.status.replace('_', ' ')}`,
    };
  }

  // On disk already but never queued - the lossless hunt can start from
  // the file itself, no download needed.
  const row = provenance.byMatchKey(provenanceKey(artist, title), { album, durationMs, recordingMbid });
  if (row) {
    if (isLosslessCodec(row.codec)) return { outcome: 'already-lossless', detail: 'Already lossless in the library' };
    const job = upgrades.create({
      artist, title, album: row.album ?? album,
      durationMs: row.duration_ms ?? durationMs,
      currentPath: row.path, currentCodec: row.codec,
      autoUpgrade: true, recordingMbid, releaseMbid,
    });
    return { outcome: 'upgrading', job, detail: 'Hunting for a lossless copy' };
  }

  const job = upgrades.create({
    artist, title, album, durationMs,
    sourceUrl: `ytsearch5:${artist} ${title}`,
    downloader: 'yt-dlp',
    sourceMode: 'single',
    // Deliberate: you asked for this one, so it gets the full path -
    // YouTube now so it is playable, Soulseek after for the real copy.
    autoUpgrade: true,
    recordingMbid,
    releaseMbid,
  });
  // The song is on its way; which record it is off is a separate,
  // slower question. Answer it in the background so the click is not
  // waiting on MusicBrainz.
  fillAlbumBlanks();
  return { outcome: 'fetching', job, detail: 'Getting it from YouTube now' };
}

function tasteTrack(id: string): TasteTrack | null {
  if (id.startsWith('setlist:')) {
    const entry = localPlaylists.track(id);
    if (!entry) return null;
    const owned = provenance.byMatchKey(provenanceKey(entry.artists ?? '', entry.name), { durationMs: entry.duration_ms });
    if (owned) return { ...libAsTasteTrack(owned), id, name: entry.name };
    const entryKey = provenanceKey(entry.artists, entry.name);
    const imported = entryKey ? upgrades.localTracks().find(track => provenanceKey(track.artists, track.name) === entryKey) : undefined;
    if (imported) return { ...localAsTasteTrack(imported), id, name: entry.name };
    const known = query(`SELECT t.id FROM tracks t
      JOIN track_artists ta ON ta.track_id = t.id JOIN artists a ON a.id = ta.artist_id
      WHERE lower(t.name) = lower(?) AND lower(a.name) = lower(?) ORDER BY t.id LIMIT 1`, entry.name, entry.artists ?? '')[0];
    if (known && typeof known === 'object' && 'id' in known) {
      const track = tasteTrack(String(known.id));
      if (track) return { ...track, id };
    }
    return entry;
  }
  const local = localTrack(id);
  if (local) return localAsTasteTrack(local);
  const scanned = provenance.trackById(id);
  if (scanned) return libAsTasteTrack(scanned);
  return (query(`
    SELECT t.id, t.name, t.album_id, t.duration_ms, t.disc_number, t.track_number,
           al.name AS album, al.image_url,
           (SELECT group_concat(a.name, ', ' ORDER BY ta.position)
              FROM track_artists ta JOIN artists a ON a.id = ta.artist_id
             WHERE ta.track_id = t.id) AS artists
    FROM tracks t LEFT JOIN albums al ON al.id = t.album_id
    WHERE t.id = ?`, id)[0] as TasteTrack | undefined) ?? null;
}

function publicUpgrade(job: UpgradeJob): Omit<UpgradeJob, 'claim_token' | 'current_path'> {
  const { claim_token: _claimToken, current_path: _currentPath, ...safe } = job;
  return safe;
}

function validSourceUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && SOURCE_HOSTS.has(url.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function isYouTubeUrl(value: string): boolean {
  try {
    const host = new URL(value).hostname.toLowerCase();
    return ['youtube.com', 'www.youtube.com', 'music.youtube.com', 'youtu.be', 'www.youtu.be'].includes(host);
  } catch {
    return false;
  }
}

/** The request body, refusing more than maxBytes without buffering the rest. */
async function readBody(req: Request, maxBytes: number): Promise<string> {
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  if (req.body) {
    for await (const chunk of req.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.length;
      if (size > maxBytes) throw new Error('request body is too large');
      text += decoder.decode(chunk, { stream: true });
    }
  }
  return text + decoder.decode();
}

async function readJson(req: Request, maxBytes = 32_000): Promise<Record<string, unknown>> {
  const text = await readBody(req, maxBytes);
  try {
    const body = JSON.parse(text || '{}');
    if (!body || Array.isArray(body) || typeof body !== 'object') throw new Error();
    return body as Record<string, unknown>;
  } catch {
    throw new Error('request body must be a JSON object');
  }
}

function workerAuthorized(req: Request): boolean {
  const bearer = (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
  const supplied = bearer || (req.headers.get('x-upgrade-token') ?? '');
  return validWorkerToken(UPGRADE_WORKER_TOKEN, supplied);
}

function json(res: Reply, status: number, body: unknown, extra: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...extra });
  res.end(JSON.stringify(body));
}

// The Lidarr download-state tables are written by an external poller
// (HomeLab repo: pi-server/lidarr-library-sync) that pulls what Lidarr has
// actually downloaded. Ensure they exist so the read queries below never
// throw on a fresh DB before that poller's first run; the poller then keeps
// them populated. Additive only — never touches the exporter's tables. In a
// Durable Object this is also what creates them, as the poller cannot.
function ensureLidarrTables(): void {
  try {
    tasteDb.exec(`
      CREATE TABLE IF NOT EXISTS lidarr_library (
        mbid TEXT PRIMARY KEY, artist_name TEXT, album_count INTEGER,
        track_files INTEGER, total_tracks INTEGER, size_on_disk INTEGER, synced_at TEXT);
      CREATE TABLE IF NOT EXISTS lidarr_album (
        foreign_album_id TEXT, mbid TEXT, title TEXT, year INTEGER,
        norm_title TEXT, track_files INTEGER);
      CREATE TABLE IF NOT EXISTS album_download_status (
        album_id TEXT PRIMARY KEY, downloaded INTEGER, lidarr_title TEXT,
        match_score REAL, synced_at TEXT);
      CREATE TABLE IF NOT EXISTS lidarr_sync (
        id INTEGER PRIMARY KEY CHECK (id = 1), synced_at TEXT,
        downloaded_album_count INTEGER, artists_in_lidarr INTEGER,
        artists_matched INTEGER, tastedb_albums_checked INTEGER,
        tastedb_albums_downloaded INTEGER, releases_tracked INTEGER,
        recordings_mapped INTEGER);
      CREATE TABLE IF NOT EXISTS lidarr_release (
        foreign_album_id TEXT PRIMARY KEY, artist_mbid TEXT, artist_name TEXT,
        title TEXT, album_type TEXT, release_date TEXT, cover_url TEXT,
        track_files INTEGER, total_tracks INTEGER, monitored INTEGER,
        folder TEXT, synced_at TEXT);
      CREATE TABLE IF NOT EXISTS lidarr_recording (
        recording_mbid TEXT, path TEXT, artist_mbid TEXT, artist_name TEXT,
        title TEXT, album_title TEXT, duration_ms INTEGER,
        PRIMARY KEY (recording_mbid, path));
      CREATE INDEX IF NOT EXISTS lidarr_release_date ON lidarr_release(release_date);
      CREATE INDEX IF NOT EXISTS lidarr_recording_rec ON lidarr_recording(recording_mbid);
      CREATE INDEX IF NOT EXISTS lidarr_recording_artist ON lidarr_recording(artist_mbid);`);
    // lidarr_sync and lidarr_release were widened after the first poller ran.
    for (const ddl of [
      'ALTER TABLE lidarr_sync ADD COLUMN releases_tracked INTEGER',
      'ALTER TABLE lidarr_sync ADD COLUMN recordings_mapped INTEGER',
      'ALTER TABLE lidarr_release ADD COLUMN folder TEXT',
    ]) {
      try { tasteDb.exec(ddl); } catch { /* already there */ }
    }
  } catch (err) {
    console.error('ensureLidarrTables:', (err as Error).message);
  }
}

/**
 * Attach the quality tier and origin badge to every track-shaped row on the
 * way out.
 *
 * Doing it here rather than in each handler means one rule for the whole API:
 * anything with a name and an artist credit gets badged, so the Songs page,
 * search, an album's tracklist, Latest and Plays all agree without ten
 * near-identical joins. Rows with no scanned file simply come back unbadged.
 */
function decorateBadges(value: unknown, depth = 0): unknown {
  if (depth > 2 || value == null) return value;
  if (Array.isArray(value)) {
    const badges = provenance.badges();
    if (!badges.size) return value;
    const albums = provenance.albumBadges();
    for (const entry of value) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const row = entry as Record<string, unknown>;
      if (typeof row.name !== 'string') continue;
      const artist = row.artists ?? row.artist_name ?? row.artist;
      if (typeof artist !== 'string') continue;
      // A row with no duration and no album of its own is a release, not a
      // track (the Albums grid and Latest downloads). Matching those against
      // the track index would be meaningless, so they get the album summary.
      // A single on Latest downloads is a release that is one file, so it
      // takes that file's badge.
      const isRelease = row.duration_ms == null && row.album == null && row.kind !== 'single';
      const badge = isRelease
        ? albums.get(albumMatchKey(artist, row.name))
        : badges.get(provenanceKey(artist, row.name));
      if (badge) {
        row.quality = badge.tier;
        row.quality_label = badge.quality;
        row.source = row.source ?? badge.source;
        row.source_detail = badge.detail;
      }
    }
    return value;
  }
  if (typeof value === 'object') {
    for (const nested of Object.values(value as Record<string, unknown>)) {
      if (Array.isArray(nested)) decorateBadges(nested, depth + 1);
    }
  }
  return value;
}

/** Albums the library actually holds, keyed for matching against the shelf. */
function libraryAlbumKeys(): Set<string> {
  const keys = new Set<string>();
  for (const row of query(
    'SELECT al.name AS album, (SELECT a.name FROM album_artists aa JOIN artists a ON a.id = aa.artist_id'
    + ' WHERE aa.album_id = al.id ORDER BY aa.position LIMIT 1) AS artist'
    // An album added from Discogs is a record of the music, not a rip of it.
    + ' FROM albums al WHERE al.is_saved = 1 AND al.id NOT LIKE ?',
    DISCOGS_ID_LIKE,
  ) as { album: string | null; artist: string | null }[]) {
    const key = albumKey(row.artist ?? '', row.album ?? '');
    if (key) keys.add(key);
  }
  // Everything actually on disk, which is the real question the shelf asks.
  for (const row of provenance.rowsForAlbums()) {
    const key = albumKey(row.artist, row.album ?? '');
    if (key) keys.add(key);
  }
  for (const album of localAlbums()) {
    const key = albumKey(String(album.artists ?? ''), String(album.name ?? ''));
    if (key) keys.add(key);
  }
  return keys;
}

// One card per record. album_group (built by src/group-albums.ts after the
// export) says which album rows are the same record; the artist page shows
// the canonical row and folds the rest under it. The table may not exist yet
// on a database the job has never run over, so its absence means "no groups".
interface AlbumGroupRow { album_id: string; group_id: string; relation: 'canonical' | 'same_release' | 'edition' }
interface EditionSummary { id: string; name: string; release_date: string | null; total_tracks: number | null; is_saved: number; relation: string; image_url: string | null }

function albumGroupRows(albumIds: string[]): AlbumGroupRow[] {
  if (!albumIds.length) return [];
  if (!query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'album_group'").length) return [];
  return query('SELECT album_id, group_id, relation FROM album_group WHERE album_id IN (SELECT value FROM json_each(?))', JSON.stringify(albumIds)) as AlbumGroupRow[];
}

/** Members of an album's group other than itself, with the canonical named. */
function albumEditions(albumId: string): { canonical: { id: string; name: string } | null; editions: EditionSummary[] } {
  const [mine] = albumGroupRows([albumId]);
  if (!mine) return { canonical: null, editions: [] };
  const members = query(`
    SELECT al.id, al.name, al.release_date, al.total_tracks, al.is_saved, al.image_url, g.relation
    FROM album_group g JOIN albums al ON al.id = g.album_id
    WHERE g.group_id = ? AND al.removed_at IS NULL
    ORDER BY g.relation = 'canonical' DESC, al.release_date, al.name`, mine.group_id) as EditionSummary[];
  const canonical = members.find((m) => m.relation === 'canonical') ?? null;
  return {
    canonical: canonical && canonical.id !== albumId ? { id: canonical.id, name: canonical.name } : null,
    editions: members.filter((m) => m.id !== albumId),
  };
}

/**
 * Fold grouped rows under their canonical row. A member whose canonical is
 * not in the list (a multi-artist album grouped under the other artist)
 * stays as it is rather than vanishing.
 */
function collapseEditions<T extends { id: string; name: string; release_date: string | null; total_tracks: number | null; is_saved: number; downloaded: number | null; image_url: string | null }>(rows: T[]): (T & { editions: EditionSummary[] })[] {
  const groups = new Map(albumGroupRows(rows.map((r) => r.id)).map((g) => [g.album_id, g]));
  const present = new Set(rows.map((r) => r.id));
  const out: (T & { editions: EditionSummary[] })[] = [];
  for (const row of rows) {
    const g = groups.get(row.id);
    if (g && g.relation !== 'canonical' && present.has(g.group_id)) continue;
    const members = g ? rows.filter((r) => r.id !== row.id && groups.get(r.id)?.group_id === g.group_id) : [];
    out.push({
      ...row,
      is_saved: Number(row.is_saved) || (members.some((m) => Number(m.is_saved)) ? 1 : 0),
      downloaded: row.downloaded || (members.some((m) => m.downloaded) ? 1 : null),
      editions: members.map((m) => ({
        id: m.id, name: m.name, release_date: m.release_date, total_tracks: m.total_tracks,
        is_saved: Number(m.is_saved), relation: groups.get(m.id)!.relation, image_url: m.image_url,
      })),
    });
  }
  return out;
}

/**
 * One name per release, however each source spells it.
 *
 * Spotify sometimes appends " - EP" or " - Single" and the files sometimes
 * carry it in their tags, so it goes, along with everything from the first
 * bracket on. A name that normalizes to nothing ("÷", "( )") keeps its raw
 * form, or every such record would collide on the empty key.
 */
function releaseNameKey(name: string): string {
  return albumNameKey(name.replace(/\s+-\s+(ep|single)$/i, '')) || name.trim().toLowerCase();
}

/**
 * The library's albums by one artist that the Spotify listing lacks.
 *
 * An artist page used to list only what Spotify's crawl had recorded, so a
 * record that arrived before the next crawl, or that Spotify never carried,
 * was missing from the artist even though its own page linked there. The
 * Lidarr folder name supplies what Spotify would have: "Title (2026) [EP]"
 * gives the year and the release type.
 */
function libraryOnlyAlbums(artistName: string, listed: { name: string; editions: { name: string }[] }[]) {
  // By name, not by the page's id: the artists table holds duplicates, and
  // whichever id the page was opened under must find the same records.
  const artistId = artistIdForName(artistName);
  if (!artistId) return [];
  const spotify = new Set(listed.flatMap((album) => [album, ...album.editions]).map((album) => releaseNameKey(album.name)));
  // Two folders of one release (CD 01, CD 02) are one card. The EP and the
  // single of the same name are two records, so the type is part of the key.
  const seen = new Set<string>();
  return provenance.albums().flatMap((album) => {
    if (isSinglesCollection(album) || artistIdForName(album.artists) !== artistId) return [];
    const key = releaseNameKey(album.name);
    const folder = /\((\d{4})\)\s*\[([^\]]+)\]\//.exec(relOf(album.rel));
    const type = album.album_group ?? folder?.[2] ?? '';
    if (spotify.has(key) || seen.has(`${key}|${type}`)) return [];
    seen.add(`${key}|${type}`);
    return [{
      ...libraryAlbumCard(album),
      name: album.name,
      release_date: folder?.[1] ?? null,
      is_saved: 0,
      album_group: /^(single|ep)$/i.test(type) ? 'single' : /^compilation$/i.test(type) ? 'compilation' : 'album',
    }];
  });
}

/** One play as "recently played" reads it: when, which song, and what it was played as. */
type RecentPlay = { played_at: string; track_id: string; kind: string | null; context_id: string | null };

/** How far back each source is read. Enough for weeks of listening, cheap to sort. */
const RECENT_SCAN = 3000;

/**
 * What a Spotify play was played as, in the app's own terms. Spotify names a
 * context by URI (`spotify:album:<id>`); no context, or the Liked Songs
 * collection, means the song was picked on its own.
 */
function spotifyPlayContext(type: string | null, uri: string | null, trackId: string): { kind: string; id: string } {
  const id = String(uri ?? '').split(':').pop() ?? '';
  if (id && (type === 'album' || type === 'playlist' || type === 'artist')) return { kind: type, id };
  return { kind: 'track', id: trackId };
}

/**
 * Up to `limit` distinct things of one kind, in the order they are offered.
 *
 * Each id is resolved as it arrives, so one that no longer resolves (a
 * deleted playlist, an album a rescan renamed) never takes a place that an
 * older, playable one could have had. `key` folds two ids for the same music,
 * such as a Spotify album and the library's copy of it, into one entry.
 */
function recentShelf<T extends object>(limit: number, resolve: (id: string) => T | null, key?: (item: T) => string) {
  const items = new Map<string, T & { played_at: string }>();
  const dead = new Set<string>();
  const keys = new Set<string>();
  return {
    items,
    get full() { return items.size >= limit; },
    add(id: string | null | undefined, playedAt: string): (T & { played_at: string }) | null {
      if (!id || dead.has(id)) return null;
      const known = items.get(id);
      if (known || items.size >= limit) return known ?? null;
      let found: T | null = null;
      try { found = resolve(id); } catch (error) {
        console.error(`recently played: ${id}:`, (error as Error).message);
      }
      const folded = found && key ? key(found) : '';
      if (!found || (folded && keys.has(folded))) { dead.add(id); return null; }
      if (folded) keys.add(folded);
      const item = { ...found, played_at: playedAt };
      items.set(id, item);
      return item;
    },
  };
}

/**
 * Recently played, by what you played: the albums you put on, the songs you
 * picked one at a time, the playlists and stations you started, and every
 * artist you heard. Newest first, each listed once.
 *
 * Spotify's plays count as well as this player's, as they do on Plays.
 * A play from before contexts were recorded counts only towards its artists:
 * whether it was a song or part of an album is not known.
 */
function buildRecentlyPlayed(limit: number) {
  const plays: RecentPlay[] = [
    ...appPlays.all<RecentPlay>(
      `SELECT played_at, track_id, context_kind AS kind, context_id
         FROM app_plays ORDER BY played_at DESC LIMIT ?`, RECENT_SCAN),
    // Songs as they start, so what was just put on is listed straight away.
    ...appPlays.all<RecentPlay>(
      `SELECT started_at AS played_at, track_id, context_kind AS kind, context_id
         FROM app_starts ORDER BY started_at DESC LIMIT ?`, RECENT_SCAN),
    ...(query(`SELECT played_at, track_id, context_type, context_uri
                 FROM plays ORDER BY played_at DESC LIMIT ?`, RECENT_SCAN) as
      { played_at: string; track_id: string; context_type: string | null; context_uri: string | null }[])
      .map((play) => {
        const context = spotifyPlayContext(play.context_type, play.context_uri, play.track_id);
        return { played_at: play.played_at, track_id: play.track_id, kind: context.kind, context_id: context.id };
      }),
  ].sort((a, b) => String(b.played_at).localeCompare(String(a.played_at)));

  const tracks = new Map<string, TasteTrack | null>();
  const trackOf = (id: string) => {
    if (!tracks.has(id)) {
      try { tracks.set(id, tasteTrack(id)); } catch { tracks.set(id, null); }
    }
    return tracks.get(id)!;
  };

  // A catalogue artist by exact name, then a library artist, which has a
  // page only under the exact credit its albums carry.
  const catalogueArtist = (name: string): string | null => artistIdForName(name, { exact: true });
  let libraryArtists: Set<string> | null = null;
  const libraryArtist = (name: string): string | null => {
    libraryArtists ??= new Set(provenance.albums().map((album) => String(album.artists ?? '')));
    return libraryArtists.has(name) ? `local-artist:${name}` : null;
  };
  // Everyone credited on a song. A Spotify track names its artists by id; a
  // library file has only its credit string, which may join several names.
  const creditsOf = new Map<string, string[]>();
  const artistsOfTrack = (trackId: string): string[] => {
    let ids = creditsOf.get(trackId);
    if (ids) return ids;
    ids = (query('SELECT artist_id FROM track_artists WHERE track_id = ? ORDER BY position', trackId) as { artist_id: string }[])
      .map((row) => row.artist_id);
    if (!ids.length) ids = creditArtistIds(trackOf(trackId)?.artists, catalogueArtist, libraryArtist);
    creditsOf.set(trackId, ids);
    return ids;
  };

  let playlistsById: Map<string, Record<string, unknown>> | null = null;
  const shelves = {
    songs: recentShelf(limit, (id) => {
      const track = trackOf(id);
      if (!track) return null;
      return {
        ...track,
        album: albumDisplayName(track.album_id, track.album) || null,
        ...(/^(localtrack|libtrack|setlist:)/.test(id) ? { local: 1 } : {}),
      };
    }, (track) => provenanceKey(track.artists ?? '', track.name)),
    albums: recentShelf(limit, (id) => {
      const found = api['/api/album']!(new URLSearchParams({ id })) as
        { album: Record<string, unknown> | null; artists: { name: string }[] };
      if (!found.album) return null;
      return {
        ...found.album,
        id: String(found.album.id ?? id),
        name: String(found.album.name ?? ''),
        artists: found.artists.map((artist) => artist.name).filter(Boolean).join(', '),
      };
    }, (album) => albumMatchKey(album.artists, album.name)),
    artists: recentShelf(limit, (id) => {
      if (id.startsWith('local-artist:')) return { id, name: id.slice('local-artist:'.length), image_url: null };
      return (query('SELECT id, name, image_url, genres FROM artists WHERE id = ?', id)[0] as Record<string, unknown> | undefined) ?? null;
    }),
    playlists: recentShelf(limit, (id) => {
      playlistsById ??= new Map((api['/api/playlists']!(new URLSearchParams()) as Record<string, unknown>[])
        .map((playlist) => [String(playlist.id), playlist]));
      return playlistsById.get(id) ?? null;
    }),
    // A station's id is its path under /radio/: a kind, then the seed.
    stations: recentShelf(limit, (id) => {
      const slash = id.indexOf('/');
      return slash > 0 && slash < id.length - 1 ? { id, kind: id.slice(0, slash), seed: id.slice(slash + 1) } : null;
    }),
  };

  for (const play of plays) {
    if (Object.values(shelves).every((shelf) => shelf.full)) break;
    const at = play.played_at;
    switch (play.kind) {
      case 'track': shelves.songs.add(play.track_id, at); break;
      case 'album': shelves.albums.add(play.context_id, at); break;
      // The player went on to this record by itself. It still played, so it
      // is listed, and marked so it does not pass for a choice.
      case 'autoplay': {
        const album = shelves.albums.add(play.context_id, at);
        if (album && album.played_at === at) Object.assign(album, { autoplay: 1 });
        break;
      }
      case 'playlist': shelves.playlists.add(play.context_id, at); break;
      case 'station': shelves.stations.add(play.context_id, at); break;
      // An artist's songs played as that artist: Home lists the artist too.
      case 'artist': {
        const artist = shelves.artists.add(play.context_id, at);
        if (artist) Object.assign(artist, { chosen: 1 });
        break;
      }
      default: break;
    }
    if (!shelves.artists.full) for (const id of artistsOfTrack(play.track_id)) shelves.artists.add(id, at);
  }

  return {
    songs: [...shelves.songs.items.values()],
    albums: [...shelves.albums.items.values()],
    artists: [...shelves.artists.items.values()],
    playlists: [...shelves.playlists.items.values()],
    stations: [...shelves.stations.items.values()],
  };
}

/**
 * The answer is kept for a minute, per limit: Home, Albums, Artists and Liked
 * songs all ask, and nothing they show changes between plays. A play made
 * here clears it at once; Spotify's arrive from the exporter and wait out the
 * minute.
 */
const RECENT_TTL_MS = 60_000;
const recentCache = new Map<number, { at: number; value: ReturnType<typeof buildRecentlyPlayed> }>();
function recentlyPlayed(limit: number) {
  const cached = recentCache.get(limit);
  if (cached && Date.now() - cached.at < RECENT_TTL_MS) return cached.value;
  const value = buildRecentlyPlayed(limit);
  recentCache.set(limit, { at: Date.now(), value });
  return value;
}

const api: Record<string, (params: URLSearchParams) => unknown | Promise<unknown>> = {
  '/api/player/status': (params) => jellyfin.status(params.get('refresh') === '1'),

  '/api/player/lyrics': async (params) => {
    const track = tasteTrack(params.get('id') ?? '');
    if (!track) return { available: false, synced: null, plain: null, instrumental: false, source: null };
    return lyrics.for(track, jellyfin);
  },

  '/api/player/resolve': async (params) => {
    const track = tasteTrack(params.get('id') ?? '');
    if (!track) return { available: false, reason: 'unknown-track', detail: 'This track is not in the taste database' };
    const albumId = continuationAlbumId(track);
    // artist_id is what lets the player bar link its byline. Resolved by name
    // for the same reason the album pages do it: a library track carries a
    // credit string and no id, and the bar is the one place the artist is
    // named on every screen.
    const publicTrack = {
      ...track,
      ...(albumId ? { continuation_album_id: albumId } : {}),
      artist_id: artistIdForName(track.artists),
      album_name: albumDisplayName(track.album_id, track.album),
    };
    // Only a song that is there is worth waking the archive for. The player
    // also asks for missing ones, every minute for up to an hour.
    const match = await resolveMatch(track).catch(() => null);
    if (match && await jellyfin.ready() === 'waking') {
      const detail = 'The music archive is waking up. Press play again in a moment';
      return { available: false, reason: 'archive-offline', detail, wakeAvailable: true };
    }
    const status = await jellyfin.status();
    if (status.state !== 'ready' && (match || status.state !== 'archive-offline')) {
      return { available: false, reason: status.state, detail: status.detail, wakeAvailable: status.wakeAvailable };
    }
    if (!match) {
      // The most common reason a known track will not resolve is that the
      // file landed after Jellyfin's last scan. Kick one - rate limited so a
      // page full of genuinely-missing tracks cannot hammer the server - and
      // the retry a minute later succeeds instead of failing forever.
      if (status.state === 'ready' && Date.now() - lastMissRefresh > 5 * 60 * 1000) {
        lastMissRefresh = Date.now();
        void jellyfin.refreshLibrary().catch((err) => console.error('Jellyfin refresh:', (err as Error).message));
      }
      return {
        available: false,
        reason: 'not-matched',
        detail: 'No local file for this track — its album may not be downloaded yet. The library is re-syncing; try again in a minute.',
        track: publicTrack,
      };
    }
    // The player draws its position bar against duration_ms, so it has to be
    // the length of the file that will stream, not Spotify's length for the
    // track. They differ by whole seconds whenever the local rip is another
    // edition, and then the bar ended before the song did.
    return {
      available: true,
      streamUrl: `/api/player/stream?id=${encodeURIComponent(track.id)}`,
      confidence: match.score,
      track: { ...publicTrack, duration_ms: match.durationMs ?? publicTrack.duration_ms },
    };
  },

  /**
   * Append another whole record when the visible list has played through.
   *
   * The client calls this during the last track's normal 20-second prefetch
   * window, so even the album boundary stays gapless. Selection itself is
   * local and deterministic; see continuation.ts for the three-step policy.
   */
  '/api/player/continuation': (params) => {
    const currentTrack = tasteTrack(params.get('id') ?? '');
    if (!currentTrack) return { available: false, reason: 'unknown-track', tracks: [] };
    const albums = continuationAlbums();
    const currentAlbumId = continuationAlbumId(currentTrack, albums);
    const visited = (params.get('visited') ?? '').split(',')
      .filter((id) => /^libalbum-[a-f0-9]+$/.test(id))
      .slice(-200);
    let reset = false;
    let choice = chooseContinuation(albums, {
      currentAlbumId,
      currentArtist: currentTrack.artists,
      visitedAlbumIds: visited,
    });
    // A very long session may eventually visit the entire shelf. Begin a new
    // lap instead of turning autoplay off at an arbitrary library boundary.
    if (!choice) {
      reset = true;
      choice = chooseContinuation(albums, {
        currentAlbumId,
        currentArtist: currentTrack.artists,
        visitedAlbumIds: currentAlbumId ? [currentAlbumId] : [],
      });
    }
    if (!choice) return { available: false, reason: 'no-other-album', tracks: [] };
    const tracks = provenance.albumTracks(choice.album.id).map((row) => ({
      ...libAsTasteTrack(row),
      album_id: choice!.album.id,
      continuation_album_id: choice!.album.id,
      image_url: `/img/folder?rel=${encodeURIComponent(path.dirname(relOf(row.path)))}`,
    }));
    return {
      available: tracks.length > 0,
      reason: choice.reason,
      vibeScore: choice.vibeScore,
      reset,
      album: {
        id: choice.album.id,
        name: choice.album.name,
        artists: choice.album.artist,
      },
      tracks,
    };
  },

  // Which front end this server is serving, for a host that embeds its own
  // copy to check itself against. See uiDigest(). Cheap enough to call on
  // every launch and on every network change.
  '/api/ui-build': async () => ({ digest: await ui.digest() }),

  // Everything the overview needs, with Spotify plays (main DB) and this
  // app's plays (own DB) merged in JS — cross-database joins aren't worth
  // an ATTACH on a read-only handle.
  '/api/overview': () => {
    const one = (sql: string, ...a: (string | number)[]) => (query(sql, ...a)[0] as Record<string, unknown>) ?? {};
    const toMap = (rows: unknown[], key = 'k') =>
      Object.fromEntries((rows as { [k: string]: unknown; n: number }[]).map((r) => [String(r[key]), r.n]));

    // Bucketed in JS, in the house's time zone (TZ), not with SQLite's
    // 'localtime': that follows the process's zone, and a Worker's is always UTC.
    const playTimes = [
      ...(query('SELECT played_at FROM plays') as { played_at: string }[]),
      ...appPlays.all<{ played_at: string }>('SELECT played_at FROM app_plays'),
    ];
    const spotifyCount = (query('SELECT COUNT(*) n FROM plays')[0] as { n: number }).n;
    const bucket = (rows: { played_at: string }[]) => {
      const days: Record<string, number> = {};
      const hours: Record<string, number> = {};
      const weekdays: Record<string, number> = {};
      for (const row of rows) {
        const at = localParts(row.played_at);
        if (!at) continue;
        days[at.date] = (days[at.date] ?? 0) + 1;
        hours[at.hour] = (hours[at.hour] ?? 0) + 1;
        weekdays[at.weekday] = (weekdays[at.weekday] ?? 0) + 1;
      }
      return { days, hours, weekdays };
    };
    const spotifyPlays = bucket(playTimes.slice(0, spotifyCount));
    const appBuckets = bucket(playTimes.slice(spotifyCount));
    const spotifyDaily = spotifyPlays.days;
    const appDaily = appBuckets.days;
    const daily = [];
    for (let i = 34; i >= 0; i -= 1) {
      const d = localParts(new Date(Date.now() - i * 86_400_000).toISOString())!.date;
      daily.push({ d, spotify: Number(spotifyDaily[d] ?? 0), app: Number(appDaily[d] ?? 0) });
    }

    const mergeBuckets = (a: Record<string, unknown>, b: Record<string, unknown>, keys: string[]) =>
      keys.map((k) => ({ k, n: Number(a[k] ?? 0) + Number(b[k] ?? 0) }));
    const hourKeys = Array.from({ length: 24 }, (_, h) => String(h).padStart(2, '0'));
    const hours = mergeBuckets(spotifyPlays.hours, appBuckets.hours, hourKeys);
    const weekdays = mergeBuckets(spotifyPlays.weekdays, appBuckets.weekdays,
      ['1', '2', '3', '4', '5', '6', '0']); // Monday-first

    const artistCounts = new Map<string, { id: string; name: string; n: number }>();
    for (const row of query(`SELECT a.id id, a.name name, COUNT(*) n FROM plays p
        JOIN track_artists ta ON ta.track_id = p.track_id JOIN artists a ON a.id = ta.artist_id
        WHERE p.played_at >= datetime('now', '-30 days') GROUP BY a.id`) as { id: string; name: string; n: number }[]) {
      artistCounts.set(row.id, { ...row });
    }
    const appTracks = appPlays.all<{ track_id: string; n: number }>(
      `SELECT track_id, COUNT(*) n FROM app_plays WHERE played_at >= datetime('now', '-30 days') GROUP BY track_id`);
    if (appTracks.length) {
      const byTrack = new Map(appTracks.map((t) => [t.track_id, t.n]));
      for (const row of query(`SELECT ta.track_id tid, a.id id, a.name name FROM track_artists ta
          JOIN artists a ON a.id = ta.artist_id WHERE ta.track_id IN (SELECT value FROM json_each(?))`,
          JSON.stringify(appTracks.map((t) => t.track_id))) as { tid: string; id: string; name: string }[]) {
        const bump = byTrack.get(row.tid) ?? 0;
        const entry = artistCounts.get(row.id) ?? { id: row.id, name: row.name, n: 0 };
        entry.n += bump;
        artistCounts.set(row.id, entry);
      }
    }
    const topArtists = [...artistCounts.values()].sort((a, b) => b.n - a.n).slice(0, 10);

    const window30 = (offsetDays: number) => Number(one(`SELECT COUNT(*) n FROM plays
        WHERE played_at >= datetime('now', ?) AND played_at < datetime('now', ?)`,
        `-${offsetDays + 30} days`, `-${offsetDays} days`).n ?? 0)
      + Number(appPlays.all<{ n: number }>(`SELECT COUNT(*) n FROM app_plays
        WHERE played_at >= datetime('now', ?) AND played_at < datetime('now', ?)`,
        `-${offsetDays + 30} days`, `-${offsetDays} days`)[0]?.n ?? 0);

    const listenedMs30 = Number(one(`SELECT COALESCE(SUM(t.duration_ms), 0) ms FROM plays p
        JOIN tracks t ON t.id = p.track_id WHERE p.played_at >= datetime('now', '-30 days')`).ms ?? 0)
      + Number(appPlays.all<{ ms: number }>(`SELECT COALESCE(SUM(ms_played), 0) ms FROM app_plays
        WHERE played_at >= datetime('now', '-30 days')`)[0]?.ms ?? 0);

    const history = one('SELECT COUNT(*) n, COALESCE(SUM(ms_played), 0) ms, MIN(ts) a, MAX(ts) b FROM history_plays');
    let lifetimeMonthly = null;
    if (Number(history.n) > 0) {
      const historyMonths = query(`SELECT substr(ts, 1, 7) k, COUNT(*) n FROM history_plays GROUP BY k`) as { k: string; n: number }[];
      const lastHistoryMonth = historyMonths.at(-1)?.k ?? '';
      const laterSpotify = query(`SELECT substr(played_at, 1, 7) k, COUNT(*) n FROM plays
        WHERE substr(played_at, 1, 7) > ? GROUP BY k`, lastHistoryMonth) as { k: string; n: number }[];
      const appMonths = toMap(appPlays.all(`SELECT substr(played_at, 1, 7) k, COUNT(*) n FROM app_plays GROUP BY k`));
      const merged = new Map<string, { m: string; spotify: number; app: number }>();
      for (const r of [...historyMonths, ...laterSpotify]) merged.set(r.k, { m: r.k, spotify: r.n, app: 0 });
      for (const [m, n] of Object.entries(appMonths)) {
        const entry = merged.get(m) ?? { m, spotify: 0, app: 0 };
        entry.app += Number(n);
        merged.set(m, entry);
      }
      lifetimeMonthly = [...merged.values()].sort((a, b) => a.m.localeCompare(b.m));
    }

    return {
      counts: {
        tasteArtists: one(TASTE_ARTISTS_SQL).n,
        liked: one('SELECT COUNT(*) n FROM liked_tracks WHERE removed_at IS NULL').n,
        albums: one('SELECT COUNT(*) n FROM albums WHERE is_saved = 1').n,
        playlists: one('SELECT COUNT(*) n FROM playlists WHERE removed_at IS NULL').n,
        downloaded: one('SELECT downloaded_album_count n FROM lidarr_sync WHERE id = 1').n ?? 0,
        totalPlays: Number(one('SELECT COUNT(*) n FROM plays').n ?? 0)
          + Number(appPlays.all<{ n: number }>('SELECT COUNT(*) n FROM app_plays')[0]?.n ?? 0)
          + Number(history.n ?? 0),
        appPlays: Number(appPlays.all<{ n: number }>('SELECT COUNT(*) n FROM app_plays')[0]?.n ?? 0),
      },
      plays30: window30(0),
      playsPrev30: window30(30),
      hours30: Math.round(listenedMs30 / 360_000) / 10,
      daily,
      hours,
      weekdays,
      topArtists,
      history: { rows: Number(history.n ?? 0), hours: Math.round(Number(history.ms ?? 0) / 3.6e6), from: history.a ?? null, to: history.b ?? null },
      lifetimeMonthly,
      likedPerMonth: query(`SELECT substr(added_at, 1, 7) AS month, COUNT(*) AS n FROM liked_tracks GROUP BY month ORDER BY month`),
      genres: query(`
        SELECT je.value AS genre, COUNT(DISTINCT lt.track_id) AS n
        FROM liked_tracks lt
        JOIN track_artists ta ON ta.track_id = lt.track_id
        JOIN artists a ON a.id = ta.artist_id, json_each(a.genres) je
        WHERE lt.removed_at IS NULL
        GROUP BY je.value ORDER BY n DESC LIMIT 14`),
      downloadsSyncedAt: one('SELECT synced_at t FROM lidarr_sync WHERE id = 1').t ?? null,
      lastSync: one('SELECT MAX(finished_at) t FROM sync_runs').t,
    };
  },

  '/api/stats': () => {
    const one = (sql: string) => (query(sql)[0] as Record<string, unknown>) ?? {};
    return {
      counts: {
        liked: one('SELECT COUNT(*) n FROM liked_tracks WHERE removed_at IS NULL').n,
        artists: one(TASTE_ARTISTS_SQL).n,
        // Every row, feature credits and discography hydration included,
        // where `artists` above counts only the taste. Read by the MCP summary.
        all_artists: one('SELECT COUNT(*) n FROM artists').n,
        all_tracks: one('SELECT COUNT(*) n FROM tracks').n,
        followed: one('SELECT COUNT(*) n FROM artists WHERE is_followed = 1').n,
        albums: one('SELECT COUNT(*) n FROM albums WHERE is_saved = 1').n,
        playlists: one('SELECT COUNT(*) n FROM playlists WHERE removed_at IS NULL').n,
        plays: one('SELECT COUNT(*) n FROM plays').n,
        // Albums Lidarr has actually downloaded (>=1 file) — the ⤓ headline.
        downloaded: one('SELECT downloaded_album_count n FROM lidarr_sync WHERE id = 1').n ?? 0,
      },
      lastSync: one('SELECT MAX(finished_at) t FROM sync_runs').t,
      downloadsSyncedAt: one('SELECT synced_at t FROM lidarr_sync WHERE id = 1').t ?? null,
      genres: query(`
        SELECT je.value AS genre, COUNT(DISTINCT lt.track_id) AS n
        FROM liked_tracks lt
        JOIN track_artists ta ON ta.track_id = lt.track_id
        JOIN artists a ON a.id = ta.artist_id, json_each(a.genres) je
        WHERE lt.removed_at IS NULL
        GROUP BY je.value ORDER BY n DESC LIMIT 20`),
      likedPerMonth: query(`
        SELECT substr(added_at, 1, 7) AS month, COUNT(*) AS n
        FROM liked_tracks GROUP BY month ORDER BY month`),
      releases: query(`
        SELECT al.id, al.name, al.album_type AS album_group, al.release_date, al.image_url,
               al.is_saved, al.unsaved_at, al.removed_at,
               (SELECT downloaded FROM album_download_status ds WHERE ds.album_id = al.id) AS downloaded,
               (SELECT group_concat(a.name, ', ' ORDER BY aa.position)
                  FROM album_artists aa JOIN artists a ON a.id = aa.artist_id
                 WHERE aa.album_id = al.id) AS artists
        FROM albums al
        WHERE al.release_date >= date('now', ?)
          AND al.id IN (${FOLLOWED_ALBUM_IDS_SQL})
        ORDER BY al.release_date DESC LIMIT 36`, `-${RELEASE_LOOKBACK_DAYS} days`),
      history: (query('SELECT COUNT(*) n, SUM(ms_played) ms FROM history_plays')[0] as { n: number; ms: number }).n
        ? {
            ...query('SELECT COUNT(*) n, SUM(ms_played) ms, MIN(ts) first, MAX(ts) last FROM history_plays')[0] as object,
            perMonth: query(`
              SELECT substr(ts, 1, 7) AS month, COUNT(*) AS n
              FROM history_plays GROUP BY month ORDER BY month`),
          }
        : null,
    };
  },

  '/api/artists': () => likedArtists(),

  '/api/artist': (params) => {
    const id = params.get('id') ?? '';
    if (id.startsWith('local-artist:')) {
      const name = id.slice('local-artist:'.length);
      const albums = provenance.albums().filter(a => a.artists === name);
      return { artist: albums.length ? { id, name } : null, albums, liked: likedTracks().filter(t => t.artists === name), topRanks: [] };
    }

    const artist = recordQuery(`SELECT * FROM artists WHERE id = ?`, id)[0];
    const spotifyAlbums = collapseEditions(query(`
      SELECT DISTINCT al.id, al.name, al.album_type, al.release_date, al.image_url,
             al.total_tracks, al.is_saved, al.unsaved_at, al.removed_at, al.label,
             (SELECT downloaded FROM album_download_status ds WHERE ds.album_id = al.id) AS downloaded,
             COALESCE(aa.album_group, al.album_type) AS album_group
      FROM albums al
      LEFT JOIN artist_albums aa ON aa.album_id = al.id AND aa.artist_id = ?1
      WHERE aa.artist_id = ?1
         OR al.id IN (SELECT album_id FROM album_artists WHERE artist_id = ?1)
      ORDER BY al.release_date DESC`, id) as Parameters<typeof collapseEditions>[0]);
    return {
      artist: artist ?? null,
      albums: [...spotifyAlbums, ...(typeof artist?.name === 'string' ? libraryOnlyAlbums(artist.name, spotifyAlbums) : [])]
        .sort((a, b) => String(b.release_date ?? '').localeCompare(String(a.release_date ?? ''))),
      // artists is what the archive badges match on, as on every other list.
      liked: query(`
        SELECT t.id, t.name, t.duration_ms, lt.added_at, lt.removed_at,
               al.name AS album, al.id AS album_id, al.image_url,
               (SELECT group_concat(a.name, ', ' ORDER BY ta2.position) FROM track_artists ta2 JOIN artists a ON a.id = ta2.artist_id WHERE ta2.track_id = t.id) AS artists
        FROM track_artists ta
        JOIN tracks t ON t.id = ta.track_id
        JOIN liked_tracks lt ON lt.track_id = t.id
        LEFT JOIN albums al ON al.id = t.album_id
        WHERE ta.artist_id = ? ORDER BY lt.added_at DESC`, id),
      topRanks: query(`
        SELECT time_range, MIN(rank) AS rank FROM top_artists
        WHERE artist_id = ? GROUP BY time_range`, id),
      events: query(`
        SELECT * FROM events WHERE artist_id = ? AND datetime >= date('now')
        ORDER BY datetime`, id),
    };
  },

  '/api/album': (params) => {
    const id = params.get('id') ?? '';
    // A release the library holds by identity: files from a singles folder
    // that file-identity.ts tied to one MusicBrainz release group. Same shape
    // as a library album, so the page and the play button need nothing new.
    if (id.startsWith(RG_ALBUM_PREFIX)) {
      const tracks = provenance.releaseTracks(id);
      if (!tracks.length) return { album: null, artists: [], tracks: [] };
      const first = tracks[0];
      return {
        album: {
          id,
          name: first.release_title,
          album_type: first.release_type?.toLowerCase() ?? 'release',
          release_date: null,
          image_url: releaseGroupCover(id.slice(RG_ALBUM_PREFIX.length)),
          total_tracks: tracks.length,
          is_saved: 0,
          downloaded: 1,
          local: 1,
          source: first.source,
          release_group_mbid: id.slice(RG_ALBUM_PREFIX.length),
        },
        artists: creditedArtists(first.artist),
        tracks: tracks.map((track) => {
          const badge = badgeOf(track);
          return {
            id: libTrackId(track.path), name: track.title, album_id: id, album: track.release_title,
            disc_number: track.disc_number ?? 1, track_number: track.track_number, duration_ms: track.duration_ms,
            explicit: 0, artists: track.artist, liked: 0, local: 1,
            quality: badge.tier, quality_label: badge.quality, source: badge.source, source_detail: badge.detail,
          };
        }),
      };
    }
    // An album the library holds but Spotify never knew. Rendered from the
    // scanner's own record, so it carries real durations, track order,
    // per-track quality and a working play button.
    if (id.startsWith(LIB_ALBUM_PREFIX)) {
      const tracks = provenance.albumTracks(id);
      if (!tracks.length) return { album: null, artists: [], tracks: [] };
      const first = tracks[0];
      const newest = Math.max(...tracks.map((track) => Number(track.mtime ?? 0)));
      const singlesFolder = isSinglesRel(first.path);
      return {
        album: {
          id,
          // A singles folder's page is the collection, and its heading must
          // agree with the card that led here - not borrow one track's
          // release name.
          name: singlesFolder ? 'Singles' : first.album,
          album_type: singlesFolder ? 'singles collection' : 'library',
          release_date: new Date(newest * 1000).toISOString().slice(0, 10),
          // A record's cover is its folder's. A singles folder has none: the
          // folder's newest sleeve can belong to a single identified away to
          // its own page, so wear the card's cover, which keys on one of the
          // collection's own tracks.
          image_url: singlesFolder
            ? `/img/folder?rel=${encodeURIComponent(relOf(provenance.albums().find((album) => album.id === id)?.rel ?? first.path))}`
            : `/img/folder?rel=${encodeURIComponent(path.dirname(relOf(first.path)))}`,
          total_tracks: tracks.length,
          is_saved: 0,
          downloaded: 1,
          local: 1,
          source: first.source,
        },
        artists: creditedArtists(first.artist),
        tracks: tracks.map((track) => {
          const badge = badgeOf(track);
          return {
            id: libTrackId(track.path),
            name: track.title,
            // Carried so a play button knows which cover to show once the
            // track is in the queue, the bar, or the OS media panel.
            album_id: id,
            album: track.album,
            // A collection has no discs: each single's disc tag numbers its
            // own release, and grouping on them drew "Disc 0" and "Disc 1".
            disc_number: singlesFolder ? 1 : track.disc_number ?? 1,
            track_number: track.track_number,
            duration_ms: track.duration_ms,
            explicit: 0,
            artists: track.artist,
            liked: 0,
            local: 1,
            // Per file, not per album: one Soulseek folder can mix a 24-bit
            // rip with a transcode, and the tracklist is where that shows.
            quality: badge.tier,
            quality_label: badge.quality,
            source: badge.source,
            source_detail: badge.detail,
          };
        }),
      };
    }
    if (id.startsWith(LOCAL_ALBUM_PREFIX)) {
      const tracks = upgrades.localTracks().filter((track) => track.album_id === id);
      if (!tracks.length) return { album: null, artists: [], tracks: [] };
      const first = tracks[0];
      return {
        album: {
          id,
          name: first.album,
          album_type: 'local',
          release_date: (first.added_at || '').slice(0, 10),
          image_url: null,
          total_tracks: tracks.length,
          is_saved: 1,
          downloaded: 1,
          local: 1,
        },
        artists: creditedArtists(first.artists),
        tracks: tracks.map((track) => ({
          id: track.id,
          name: track.name,
          album_id: id,
          album: track.album,
          disc_number: 1,
          track_number: track.track_number,
          duration_ms: track.duration_ms,
          explicit: 0,
          artists: track.artists,
          liked: 0,
          local: 1,
        })),
      };
    }
    return {
      album: query(`SELECT al.*,
               (SELECT downloaded FROM album_download_status ds WHERE ds.album_id = al.id) AS downloaded
        FROM albums al WHERE al.id = ?`, id)[0] ?? null,
      ...albumEditions(id),
      artists: query(`
        SELECT a.id, a.name FROM album_artists aa JOIN artists a ON a.id = aa.artist_id
        WHERE aa.album_id = ? ORDER BY aa.position`, id),
      tracks: query(`
        SELECT t.id, t.name, t.album_id, t.disc_number, t.track_number, t.duration_ms, t.explicit,
               (SELECT group_concat(a.name, ', ' ORDER BY ta.position)
                  FROM track_artists ta JOIN artists a ON a.id = ta.artist_id
                 WHERE ta.track_id = t.id) AS artists,
               (lt.track_id IS NOT NULL AND lt.removed_at IS NULL) AS liked
        FROM tracks t LEFT JOIN liked_tracks lt ON lt.track_id = t.id
        WHERE t.album_id = ? ORDER BY t.disc_number, t.track_number`, id),
    };
  },

  '/api/tracks': () => likedTracks(),

  // Music imported through the app, for the Songs page's downloads section.
  '/api/local-tracks': () => upgrades.localTracks().map((track) => ({
    id: track.id,
    name: track.name,
    artists: track.artists,
    album: track.album,
    album_id: track.album_id,
    duration_ms: track.duration_ms,
    track_number: track.track_number,
    codec: track.codec,
    standalone: track.standalone ? 1 : 0,
    added_at: track.added_at,
  })),

  // Every album on disk, whether or not Spotify has ever heard of it. This is
  // the catalogue the UI navigates; binding it to Spotify left most of the
  // library unreachable.
  '/api/library-albums': () => provenance.albums().map((album) => {
    // A _Singles folder is a COLLECTION, not a record: its tracks each name
    // their own release, and the old modal-tag naming dressed the card up as
    // an album you own ("Fated" by Nosaj Thing, when you own one single from
    // it). Say what it is - the same music reads the same here as it does on
    // Latest, just gathered.
    const isSingles = isSinglesCollection(album);
    return {
      ...libraryAlbumCard(album),
      name: isSingles ? 'Singles' : album.name,
      album_group: isSingles ? 'singles collection' : album.album_group ?? null,
    };
  }),

  /**
   * New and upcoming records from the artists we actually follow.
   *
   * This used to be a Spotify query: albums whose artist carried Spotify's
   * `is_followed` flag, discovered by crawling Spotify discographies. That
   * tied the most forward-looking part of the app to the one service we are
   * trying to stop paying for, and it could only ever describe the past —
   * Spotify lists a record once it is out.
   *
   * Lidarr's calendar is a better answer on every axis: it is the list of
   * artists actually being tracked, it reaches into the FUTURE (announced but
   * unreleased records), and it knows whether the files have landed, so a
   * release can say "you have this" and link to the album page.
   *
   * Spotify still fills the gaps, for artists Lidarr has never been told
   * about. When that list empties, the Spotify half can simply be deleted.
   */
  '/api/releases': () => {
    let lidarrRows: {
      foreign_album_id: string; artist_name: string; title: string; album_type: string;
      release_date: string; cover_url: string | null; track_files: number;
      total_tracks: number; folder: string | null;
    }[] = [];
    try {
      lidarrRows = query(`
        SELECT foreign_album_id, artist_name, title, album_type, release_date,
               cover_url, track_files, total_tracks, folder
        FROM lidarr_release
        WHERE release_date >= date('now', ?)
        ORDER BY release_date DESC
      `, `-${RELEASE_LOOKBACK_DAYS} days`) as typeof lidarrRows;
    } catch {
      lidarrRows = [];        // the sync has not run yet
    }

    const today = new Date().toISOString().slice(0, 10);
    const releases = lidarrRows.map((row) => ({
      // Held records get their real album id, so the card links to a page
      // that plays. A record we do NOT have has no page to link to, and a
      // dead link is worse than none - so it gets no id, and the card renders
      // unlinked with its release date instead.
      id: row.folder ? libAlbumIdForFolder(row.folder) : null,
      release_mbid: row.foreign_album_id,
      name: row.title,
      artists: row.artist_name,
      album_type: (row.album_type ?? 'Album').toLowerCase(),
      release_date: row.release_date,
      // Cover Art Archive, hotlinked. Only reached for records we do NOT
      // have — anything on disk is served from the local file instead.
      image_url: row.folder
        ? `/img/folder?rel=${encodeURIComponent(relOf(row.folder))}`
        : row.cover_url,
      downloaded: row.track_files > 0 ? 1 : 0,
      local: row.folder ? 1 : 0,
      total_tracks: row.total_tracks,
      upcoming: row.release_date > today ? 1 : 0,
      playable: row.folder ? 1 : 0,
      source: 'lidarr',
    }));

    const known = new Set(releases.map((r) => albumMatchKey(r.artists, r.name)));
    const spotify = (query(`
      SELECT al.id, al.name, al.album_type AS album_group, al.release_date, al.image_url,
             (SELECT downloaded FROM album_download_status ds WHERE ds.album_id = al.id) AS downloaded,
             (SELECT group_concat(a.name, ', ' ORDER BY aa.position)
                FROM album_artists aa JOIN artists a ON a.id = aa.artist_id
               WHERE aa.album_id = al.id) AS artists
      FROM albums al
      WHERE al.release_date >= date('now', ?)
        AND al.id IN (${FOLLOWED_ALBUM_IDS_SQL})
      ORDER BY al.release_date DESC LIMIT 36
    `, `-${RELEASE_LOOKBACK_DAYS} days`) as Record<string, string | number | null>[])
      .filter((row) => !known.has(albumMatchKey(String(row.artists ?? ''), String(row.name ?? ''))))
      .map((row) => ({
        id: String(row.id),
        name: String(row.name ?? ''),
        artists: String(row.artists ?? ''),
        album_type: String(row.album_group ?? 'album'),
        release_date: String(row.release_date ?? ''),
        image_url: row.image_url ? String(row.image_url) : null,
        downloaded: row.downloaded ? 1 : 0,
        local: 0,
        total_tracks: 0,
        upcoming: 0,
        playable: 0,
        source: 'spotify',
      }));

    const all = [...releases, ...spotify]
      .sort((a, b) => String(b.release_date).localeCompare(String(a.release_date)));
    return {
      releases: all,
      counts: {
        total: all.length,
        fromLidarr: releases.length,
        fromSpotify: spotify.length,
        upcoming: all.filter((r) => r.upcoming).length,
        missing: all.filter((r) => !r.downloaded).length,
      },
    };
  },

  /**
   * A station from a seed. Owned tracks come back ready to play; the rest
   * come back as candidates the client can ask to have fetched.
   *
   * Track seeds resolve a recording for song similarity, looking up catalog
   * metadata when needed. The artist remains available for widening a sparse
   * station or falling back when the recording cannot be identified.
   */
  '/api/radio': async (params) => {
    if (!listenbrainz.enabled) {
      return { tracks: [], source: 'none', error: 'ListenBrainz is not configured' };
    }
    const kindParam = String(params.get('kind') ?? 'artist');
    const kinds = ['artist', 'tag', 'track', 'stats', 'recs'];
    const kind = (kinds.includes(kindParam) ? kindParam : 'artist') as RadioSeed['kind'];
    let value = String(params.get('value') ?? '').trim();
    let recordingMbid = String(params.get('mbid') ?? '').trim() || undefined;

    // Seeded from one specific song. The artist is kept as the widening
    // prompt (LB Radio has no recording element) while the recording id is
    // what actually drives "songs like this song".
    const from = String(params.get('from') ?? '').trim();
    let seedTrack: { title: string; artist: string } | null = null;
    if (kind === 'track' && from) {
      const seed = await resolveSongRadioSeed({
        from, recordingMbid, title: params.get('title'), artist: params.get('artist'),
      }, id => {
        const row = provenance.trackById(id);
        if (row) {
          const known = recordingForPath(row.path);
          return { title: row.title, artist: known.artistName || row.artist, ...known };
        }
        const track = tasteTrack(id);
        return track ? { title: track.name, artist: track.artists ?? '' } : null;
      }, (artist, title) => listenbrainz.lookup(artist, title));
      if (seed) {
        seedTrack = { title: seed.title, artist: seed.artist };
        recordingMbid = seed.recordingMbid || undefined;
        value = value || seed.artistMbid || seed.artist;
      }
    }
    if (kind === 'stats' || kind === 'recs') value = value || listenbrainz.user;
    if (!value && !recordingMbid) {
      return { tracks: [], source: 'none', error: 'nothing to build a station from' };
    }

    const modeParam = String(params.get('mode') ?? 'medium');
    const mode = (['easy', 'medium', 'hard'].includes(modeParam) ? modeParam : 'medium') as RadioMode;
    const limit = Math.min(Math.max(Number(params.get('limit') ?? 40) || 40, 5), 100);

    let station: { entries: RadioEntry[]; source: string };
    try {
      station = await radio.station({ kind, value }, { mode, limit, recordingMbid });
    } catch (err) {
      return { tracks: [], source: 'none', error: (err as Error).message };
    }
    return {
      seed: { kind, value },
      seedTrack,
      // A song seed with no recording id could only ever have become artist
      // radio; saying so beats silently answering a different question.
      seededOnRecording: Boolean(recordingMbid),
      source: station.source,
      tracks: station.entries.map((entry) => radioTrack(entry)),
      owned: station.entries.filter((entry) => entry.owned).length,
      fresh: station.entries.filter((entry) => !entry.owned).length,
    };
  },

  /** Whether radio and scrobbling are live, and how the backlog is doing. */
  '/api/listenbrainz': () => ({
    enabled: listenbrainz.enabled,
    user: listenbrainz.user || null,
    listens: listenbrainz.enabled ? listenbrainz.stats() : null,
    recordings: (() => {
      try {
        return (query('SELECT COUNT(*) n FROM lidarr_recording')[0] as { n: number }).n;
      } catch {
        return 0;
      }
    })(),
  }),

  '/api/albums': () => likedAlbums(),

  // Everything the discography crawl knows that isn't in the saved section.
  // Server-side paging + search — this grows to thousands of rows.
  '/api/albums-all': (params) => {
    const q = fitLike(`%${params.get('q') ?? ''}%`);
    const limit = Math.min(Number(params.get('limit') ?? 120), 500);
    const offset = Number(params.get('offset') ?? 0);
    return query(`
      SELECT al.id, al.name, al.album_type, al.release_date, al.image_url,
             al.total_tracks, al.is_saved, al.unsaved_at, al.removed_at,
             (SELECT downloaded FROM album_download_status ds WHERE ds.album_id = al.id) AS downloaded,
             (SELECT group_concat(a.name, ', ' ORDER BY aa.position)
                FROM album_artists aa JOIN artists a ON a.id = aa.artist_id
               WHERE aa.album_id = al.id) AS artists
      FROM albums al
      WHERE al.is_saved = 0 AND al.unsaved_at IS NULL
        AND (al.name LIKE ?1 OR artists LIKE ?1)
      ORDER BY al.release_date DESC
      LIMIT ?2 OFFSET ?3`, q, limit, offset);
  },

  // Search synced metadata and local music without contacting Spotify.
  '/api/search': (params) => {
    const term = (params.get('q') ?? '').trim().slice(0, 200);
    const empty = { songs: [], artists: [], albums: [], playlists: [] };
    if (term.length < 2) return empty;
    const needle = term.toLocaleLowerCase();
    const matches = (row: { name?: unknown; artists?: unknown; description?: unknown }) => [row.name, row.artists, row.description].some(value => typeof value === 'string' && value.toLocaleLowerCase().includes(needle));
    const q = fitLike('%' + term.replace(/[\\%_]/g, '\\$&') + '%');
    const artists = recordQuery(`SELECT id, name, image_url FROM artists WHERE name LIKE ? ESCAPE '\\' ORDER BY name LIMIT 40`, q);
    const albums = recordQuery(`SELECT al.id, al.name, al.image_url, al.release_date,
      (SELECT group_concat(a.name, ', ') FROM album_artists aa JOIN artists a ON a.id = aa.artist_id WHERE aa.album_id = al.id) AS artists
      FROM albums al WHERE al.name LIKE ?1 ESCAPE '\\' OR artists LIKE ?1 ESCAPE '\\' ORDER BY al.name LIMIT 40`, q);
    const songs = recordQuery(`SELECT t.id, t.name, t.duration_ms, t.album_id, al.name AS album, al.image_url,
      (SELECT group_concat(a.name, ', ') FROM track_artists ta JOIN artists a ON a.id = ta.artist_id WHERE ta.track_id = t.id) AS artists
      FROM tracks t LEFT JOIN albums al ON al.id = t.album_id
      WHERE t.name LIKE ?1 ESCAPE '\\' OR artists LIKE ?1 ESCAPE '\\' OR al.name LIKE ?1 ESCAPE '\\'
      ORDER BY t.popularity DESC, t.name LIMIT 100`, q);
    const localSongs = [...provenance.searchTrackIds(term).map(id => provenance.trackById(id)).filter(track => track !== null).map(libAsTasteTrack), ...upgrades.localTracks().filter(matches).map(localAsTasteTrack)];
    const libraryAlbums = provenance.albums();
    const localAlbums = libraryAlbums.filter(matches).slice(0, 40).map(a => ({ ...a, downloaded: 1 }));
    const playlists = recordQuery(`SELECT id, name, description FROM playlists WHERE removed_at IS NULL AND name LIKE ? ESCAPE '\\' ORDER BY name LIMIT 40`, q);
    const unique = <T extends { id?: unknown }>(rows: T[], limit: number) => [...new Map(rows.map(r => [r.id, r])).values()].slice(0, limit);
    const names = new Set(artists.map(a => String(a.name).toLocaleLowerCase()));
    const localArtists = [...new Set(libraryAlbums.map(a => a.artists))]
      .filter(name => name.toLocaleLowerCase().includes(needle) && !names.has(name.toLocaleLowerCase()))
      .map(name => ({ id: 'local-artist:' + name, name }));
    // The archive's copy of an album Spotify also lists is the same album: one
    // result, marked as in the archive, rather than two cards to choose from.
    const albumKey = (a: { name?: unknown; artists?: unknown }) => `${String(a.name ?? '').toLocaleLowerCase()}\u0000${String(a.artists ?? '').toLocaleLowerCase()}`;
    const archived = new Set(localAlbums.map(albumKey));
    const listed = new Set(albums.map(albumKey));
    const mergedAlbums = [...albums.map(a => ({ ...a, downloaded: archived.has(albumKey(a)) ? 1 : 0 })), ...localAlbums.filter(a => !listed.has(albumKey(a)))];
    return { songs: unique([...songs, ...localSongs], 100), artists: [...artists, ...localArtists].slice(0, 40), albums: unique(mergedAlbums, 40),
      playlists: unique([...localPlaylists.list().filter(matches), ...playlists], 40) };
  },

  // Artists in the taste DB whose name contains `name`, most popular first,
  // with how many still-liked tracks each has. Read by the MCP find_artist
  // tool, which answers from exactly this query: the pattern is not escaped, so
  // `%` and `_` in `name` are LIKE wildcards, and the match is SQLite's
  // case-insensitive-for-ASCII default. Unlike /api/search this matches every
  // artist row, feature credits included, not only the library's artists.
  '/api/artist-search': (params) => {
    const name = (params.get('name') ?? '').slice(0, 200);
    if (!name) return [];
    const limit = Math.min(Math.max(Math.trunc(Number(params.get('limit') ?? 10)) || 10, 1), 50);
    return query(`
      SELECT a.name, a.genres, a.popularity, a.followers, a.is_followed,
             (SELECT COUNT(*) FROM track_artists ta
                JOIN liked_tracks lt ON lt.track_id = ta.track_id
               WHERE ta.artist_id = a.id
                 AND lt.removed_at IS NULL) AS liked_tracks
      FROM artists a WHERE a.name LIKE ?
      ORDER BY a.popularity DESC LIMIT ?`, fitLike(`%${name}%`), limit);
  },

  '/api/search-songs': (params) => {
    const term = (params.get('q') ?? '').trim();
    if (term.length < 2) return [];
    const q = fitLike(`%${term}%`);
    return query(`
      SELECT t.id, t.name, t.duration_ms, t.album_id, al.name AS album, al.image_url,
             (SELECT group_concat(a.name, ', ' ORDER BY ta.position)
                FROM track_artists ta JOIN artists a ON a.id = ta.artist_id
               WHERE ta.track_id = t.id) AS artists,
             (lt.track_id IS NOT NULL AND lt.removed_at IS NULL) AS liked
      FROM tracks t
      LEFT JOIN albums al ON al.id = t.album_id
      LEFT JOIN liked_tracks lt ON lt.track_id = t.id
      WHERE t.name LIKE ?1
         OR al.name LIKE ?1
         OR EXISTS (SELECT 1 FROM track_artists ta JOIN artists a ON a.id = ta.artist_id
                     WHERE ta.track_id = t.id AND a.name LIKE ?1)
      ORDER BY liked DESC, t.popularity DESC NULLS LAST, t.name
      LIMIT ?2`, q, Math.min(Number(params.get('limit') ?? 150), 400));
  },

  '/api/songs': (params) => {
    const q = fitLike(`%${params.get('q') ?? ''}%`);
    const limit = Math.min(Number(params.get('limit') ?? 40), 200);
    const offset = Number(params.get('offset') ?? 0);
    const albums = query(`
      SELECT al.id, al.name, al.image_url, al.release_date, al.removed_at,
             (SELECT group_concat(a.name, ', ' ORDER BY aa.position)
                FROM album_artists aa JOIN artists a ON a.id = aa.artist_id
               WHERE aa.album_id = al.id) AS artists
      FROM albums al
      WHERE EXISTS (SELECT 1 FROM tracks t WHERE t.album_id = al.id)
        AND (al.name LIKE ?1 OR artists LIKE ?1
             OR EXISTS (SELECT 1 FROM tracks t WHERE t.album_id = al.id AND t.name LIKE ?1))
      ORDER BY al.release_date DESC
      LIMIT ?2 OFFSET ?3`, q, limit, offset) as { id: string }[];
    if (!albums.length) return [];
    const tracks = query(`
      SELECT t.album_id, t.id, t.name, t.disc_number, t.track_number, t.duration_ms,
             (lt.track_id IS NOT NULL AND lt.removed_at IS NULL) AS liked
      FROM tracks t LEFT JOIN liked_tracks lt ON lt.track_id = t.id
      WHERE t.album_id IN (SELECT value FROM json_each(?))
      ORDER BY t.album_id, t.disc_number, t.track_number`, JSON.stringify(albums.map((a) => a.id))) as { album_id: string }[];
    return albums.map((al) => ({ ...al, tracks: tracks.filter((t) => t.album_id === al.id) }));
  },

  '/api/playlists': () => {
    const playlists = query(`
      SELECT p.id, p.name, p.description, p.owner_name, p.total_tracks, p.removed_at,
             (SELECT COUNT(*) FROM playlist_tracks pt WHERE pt.playlist_id = p.id AND pt.removed_at IS NULL) AS synced_tracks
      FROM playlists p ORDER BY p.removed_at IS NOT NULL, p.name`) as Record<string, unknown>[];
    // Up to four distinct covers per playlist, so the shelf card can wear a
    // collage of what is actually inside it. One indexed query per playlist
    // beats hauling every track row over just to throw the rest away.
    for (const playlist of playlists) {
      playlist.images = (query(
        `SELECT al.image_url FROM playlist_tracks pt
           JOIN tracks t ON t.id = pt.track_id
           JOIN albums al ON al.id = t.album_id
         WHERE pt.playlist_id = ? AND pt.removed_at IS NULL AND al.image_url IS NOT NULL
         GROUP BY al.image_url ORDER BY MIN(pt.position) LIMIT 4`,
        String(playlist.id),
      ) as { image_url: string }[]).map((row) => row.image_url);
    }
    // A playlist made here wears four of its own albums, picked at random.
    // `images` stays filled for a UI built before `covers` existed, such as
    // an older desktop app. A playlist whose covers cannot be worked out
    // shows its initial; it never takes the rest of the list down with it.
    const local = localPlaylists.list().map((playlist) => {
      let covers: Cover[] = [];
      try {
        covers = playlistCovers(localPlaylists.tracks(playlist.id), tasteTrack);
      } catch (error) {
        console.error(`covers for ${playlist.id}:`, (error as Error).message);
      }
      return { ...playlist, covers, images: coverUrls(covers) };
    });
    return [...local, ...playlists];
  },

  '/api/playlist-tracks': (params) => params.get('id')?.startsWith('local-playlist:')
    ? localPlaylists.tracks(params.get('id')!).map((track, position) => ({ ...(tasteTrack(track.id) ?? track), position: position + 1 }))
    : query(`
    SELECT pt.position, pt.added_at, pt.removed_at, t.id, t.name, t.duration_ms,
           al.name AS album, al.id AS album_id, al.image_url,
           (SELECT group_concat(a.name, ', ' ORDER BY ta.position)
              FROM track_artists ta JOIN artists a ON a.id = ta.artist_id
             WHERE ta.track_id = t.id) AS artists
    FROM playlist_tracks pt JOIN tracks t ON t.id = pt.track_id
    LEFT JOIN albums al ON al.id = t.album_id
    WHERE pt.playlist_id = ?
    ORDER BY pt.removed_at IS NOT NULL, pt.position`, params.get('id') ?? ''),

  '/api/top-artists': (params) => query(`
    SELECT ta.rank, a.id, a.name, a.genres, a.image_url, a.is_followed, a.popularity
    FROM top_artists ta JOIN artists a ON a.id = ta.artist_id
    WHERE ta.time_range = ? ORDER BY ta.rank`, params.get('range') ?? 'medium_term'),

  '/api/top-tracks': (params) => query(`
    SELECT tt.rank, t.id, t.name, al.name AS album, al.image_url,
           ${FIRST_ARTIST_SQL},
           (SELECT group_concat(a.name, ', ' ORDER BY ta.position)
              FROM track_artists ta JOIN artists a ON a.id = ta.artist_id
             WHERE ta.track_id = t.id) AS artists
    FROM top_tracks tt JOIN tracks t ON t.id = tt.track_id
    LEFT JOIN albums al ON al.id = t.album_id
    WHERE tt.time_range = ? ORDER BY tt.rank`, params.get('range') ?? 'medium_term'),

  // Wrapped-style play stats for any date range. Unifies the GDPR lifetime
  // history with the API's rolling capture (API rows only after the history
  // ends, so the overlap window isn't double-counted). History rows under
  // 30s are skips and don't count — same threshold Spotify uses.
  '/api/wrapped': (params) => {
    const from = params.get('from') ?? '0000';
    const to = (params.get('to') ?? '9999') + '~'; // '~' sorts after any ISO char
    // Plays made in this app live in their own database, attached to the
    // connection (or the same database, in a Durable Object); fold them into
    // the unified stream. They can never overlap the Spotify sources.
    const appBranch = `
        UNION ALL
        SELECT ap.played_at, ap.track_id, t.name,
               (SELECT group_concat(a.name, ', ' ORDER BY ta.position)
                  FROM track_artists ta JOIN artists a ON a.id = ta.artist_id
                 WHERE ta.track_id = ap.track_id),
               (SELECT al.name FROM albums al WHERE al.id = t.album_id),
               ap.ms_played
        FROM app_plays ap LEFT JOIN tracks t ON t.id = ap.track_id`;
    const cte = `
      WITH unified AS (
        SELECT ts, track_id, track_name, artist_name, album_name, ms_played
        FROM history_plays WHERE ms_played >= 30000
        UNION ALL
        SELECT p.played_at, p.track_id, t.name,
               (SELECT group_concat(a.name, ', ' ORDER BY ta.position)
                  FROM track_artists ta JOIN artists a ON a.id = ta.artist_id
                 WHERE ta.track_id = p.track_id),
               (SELECT al.name FROM albums al WHERE al.id = t.album_id),
               COALESCE(t.duration_ms, 210000)
        FROM plays p LEFT JOIN tracks t ON t.id = p.track_id
        WHERE p.played_at > COALESCE((SELECT MAX(ts) FROM history_plays), '')${appBranch}
      ),
      ranged AS (SELECT * FROM unified WHERE ts >= ?1 AND ts <= ?2)
    `;
    return {
      totals: query(`${cte}
        SELECT COUNT(*) plays, SUM(ms_played) ms,
               COUNT(DISTINCT COALESCE(track_id, track_name)) tracks,
               COUNT(DISTINCT artist_name) artists
        FROM ranged`, from, to)[0],
      topTracks: query(`${cte}
        SELECT MAX(track_id) id, track_name, artist_name, COUNT(*) plays, SUM(ms_played) ms
        FROM ranged GROUP BY COALESCE(track_id, track_name || '~' || COALESCE(artist_name, ''))
        ORDER BY plays DESC LIMIT 100`, from, to),
      topArtists: query(`${cte}
        SELECT r.artist_name, COUNT(*) plays, SUM(r.ms_played) ms,
               MAX(a.id) artist_id, MAX(a.image_url) image_url
        FROM ranged r LEFT JOIN artists a ON a.name = r.artist_name
        WHERE r.artist_name IS NOT NULL
        GROUP BY r.artist_name ORDER BY plays DESC LIMIT 100`, from, to),
      topAlbums: query(`${cte}
        SELECT r.album_name, r.artist_name, COUNT(*) plays,
               MAX(al.id) album_id, MAX(al.image_url) image_url
        FROM ranged r LEFT JOIN albums al ON al.name = r.album_name
        WHERE r.album_name IS NOT NULL
        GROUP BY r.album_name, r.artist_name ORDER BY plays DESC LIMIT 50`, from, to),
      perMonth: query(`${cte}
        SELECT substr(ts, 1, 7) AS month, COUNT(*) AS n
        FROM ranged GROUP BY month ORDER BY month`, from, to),
      years: (query(`SELECT DISTINCT substr(ts, 1, 4) y FROM history_plays
                     UNION SELECT DISTINCT substr(played_at, 1, 4) FROM plays ORDER BY y`) as { y: string }[])
        .map((r) => r.y),
    };
  },

  '/api/events': () => {
    const near = (process.env.EVENT_COUNTRIES ?? 'NL').split(',').map((c) => c.trim().toUpperCase());
    const rows = query(`
      SELECT e.*, a.name AS artist_name, a.image_url
      FROM events e LEFT JOIN artists a ON a.id = e.artist_id
      WHERE e.datetime >= date('now')
      ORDER BY e.datetime`) as { country: string }[];
    return {
      countries: near,
      near: rows.filter((r) => near.includes(r.country)),
      elsewhere: rows.filter((r) => !near.includes(r.country)),
    };
  },

  // Lidarr "Custom List" feed: [{MusicBrainzId, ArtistName}]. MBIDs come from
  // the artist_mbid cache (src/musicbrainz.ts); eligibility mirrors that
  // stage's rule (followed, or ≥ LIDARR_MIN_LIKED liked tracks) so an artist
  // unfollowed later drops out of the feed even though the cache row stays.
  '/api/lidarr-list': () => {
    const rows = query(`
      SELECT am.mbid AS MusicBrainzId, a.name AS ArtistName
      FROM artist_mbid am JOIN artists a ON a.id = am.artist_id
      WHERE am.mbid <> '' AND a.removed_at IS NULL
        AND (a.is_followed = 1
          OR (SELECT COUNT(*) FROM track_artists ta JOIN liked_tracks lt ON lt.track_id = ta.track_id
               WHERE ta.artist_id = a.id AND lt.removed_at IS NULL) >= ?)
      ORDER BY a.name`, Number(process.env.LIDARR_MIN_LIKED ?? 3)) as { MusicBrainzId: string; ArtistName: string }[];

    // Anything imported here joins the same list once its MBID is known.
    const seen = new Set(rows.map((row) => row.MusicBrainzId));
    for (const [name, mbid] of upgrades.importedArtistMbids()) {
      if (mbid && !seen.has(mbid)) {
        seen.add(mbid);
        rows.push({ MusicBrainzId: mbid, ArtistName: name });
      }
    }
    resolveImportedArtists(); // fire-and-forget; picked up by the next poll
    return rows.sort((a, b) => a.ArtistName.localeCompare(b.ArtistName));
  },

  // Everything you have listened to, wherever it happened: Spotify's
  // recently-played, plus plays made in this player - including plays of
  // locally imported music, which has no row in the taste DB to join to.
  '/api/plays': () => {
    const rows = query(`
      SELECT p.played_at, p.context_type, 'spotify' AS source, t.id, t.name, t.duration_ms,
             al.image_url, al.id AS album_id,
             ${FIRST_ARTIST_SQL},
             (SELECT group_concat(a.name, ', ' ORDER BY ta.position)
                FROM track_artists ta JOIN artists a ON a.id = ta.artist_id
               WHERE ta.track_id = t.id) AS artists
      FROM plays p JOIN tracks t ON t.id = p.track_id
      LEFT JOIN albums al ON al.id = t.album_id
      UNION ALL
      SELECT ap.played_at, NULL, 'app', t.id, t.name, t.duration_ms, al.image_url, al.id,
             ${FIRST_ARTIST_SQL},
             (SELECT group_concat(a.name, ', ' ORDER BY ta.position)
                FROM track_artists ta JOIN artists a ON a.id = ta.artist_id
               WHERE ta.track_id = t.id)
      FROM app_plays ap JOIN tracks t ON t.id = ap.track_id
      LEFT JOIN albums al ON al.id = t.album_id
      ORDER BY played_at DESC LIMIT 400`) as Record<string, unknown>[];

    // Plays of imported music: resolve them from the upgrade store instead.
    const localById = new Map(upgrades.localTracks().map((track) => [track.id, track]));
    const localPlays = localById.size
      ? appPlays.all<{ played_at: string; track_id: string }>(
          `SELECT played_at, track_id FROM app_plays
           WHERE track_id LIKE 'localtrack-%' ORDER BY played_at DESC LIMIT 400`)
        .flatMap((play) => {
          const track = localById.get(play.track_id);
          if (!track) return [];
          return [{
            played_at: play.played_at,
            context_type: null,
            source: 'app',
            id: track.id,
            name: track.name,
            duration_ms: track.duration_ms,
            image_url: null,
            album_id: track.album_id,
            artists: track.artists,
            artist: null,
            local: 1,
          }];
        })
      : [];

    return [...rows, ...localPlays]
      .sort((a, b) => String(b.played_at).localeCompare(String(a.played_at)))
      .slice(0, 300);
  },

  // Recently played, by what was played: albums, songs, artists, playlists
  // and stations, each newest first. See recentlyPlayed.
  '/api/recent': (params) => {
    const limit = Math.min(Math.max(Math.round(Number(params.get('limit') ?? 24)) || 24, 1), 100);
    return recentlyPlayed(limit);
  },

  // Newest finished downloads, by what is actually on disk.
  // "The last 24 hours, or the newest 50, whichever is more." A quiet day
  // still fills the page, and a heavy one is never truncated at an arbitrary
  // count — on a day the Soulseek sweep and Lidarr both run, 24 hours can be
  // a hundred albums and cutting it at 50 would hide the newest half of them.
  '/api/latest': async (params) => {
    const hours = Math.min(Math.max(Number(params.get('hours') ?? 24), 1), 24 * 30);
    const floor = Math.min(Math.max(Number(params.get('min') ?? 50), 1), 500);
    const all = await latestDownloads(1000);
    const since = Date.now() - hours * 3_600_000;
    const recent = all.filter((row) => Date.parse(String(row.added_at)) >= since).length;
    const rows = all.slice(0, Math.min(Math.max(recent, floor), all.length));
    // Checked fresh on every request: a card flips from "syncing" to playable
    // the moment Jellyfin's scan lands, without waiting out the disk cache.
    const indexed = jellyfin.indexedRelPaths();
    return rows.map(({ rel, ...row }) => ({
      ...row,
      // Spotify's id when it has one, otherwise the library's own. Every card
      // links somewhere; nothing is navigable only by Spotify's permission.
      // An album row's rel IS the folder; a single's rel is the audio file, so
      // its "album" is the artist's singles folder that holds it.
      album_id: row.album_id ?? (rel
        ? libAlbumIdForFolder(row.kind === 'single'
          ? `${LOCAL_LIBRARY_PREFIX}/${String(rel).replace(/\/[^/]*$/, '')}`
          : `${LOCAL_LIBRARY_PREFIX}/${rel}`)
        : null),
      // Spotify artwork when the taste DB has it, otherwise the cover Lidarr
      // wrote into the folder. Singles live as a file rather than a directory,
      // so those fall back to the artist folder's art.
      image_url: row.image_url
        ?? (rel ? `/img/folder?rel=${encodeURIComponent(String(rel))}` : null),
      // null = index unavailable (eliot asleep, first load): unknown, and
      // unknown must not be shown as broken.
      playable: indexed ? indexed.has(String(rel ?? '')) : null,
    }));
  },

  // How the library breaks down by origin and by fidelity - the numbers behind
  // the badges, for the Overview page.
  '/api/provenance': () => provenance.summary(),

  // The physical shelf. Reconciled on read so a disc ripped since the last
  // visit shows as ripped without a manual step; that is a cheap set lookup
  // per disc, and the shelf is at most a few hundred rows.
  '/api/cds': () => {
    let reconciled = 0;
    try {
      reconciled = shelf.reconcile(libraryAlbumKeys());
    } catch (err) {
      console.error('shelf reconcile:', (err as Error).message);
    }
    const items = shelf.list();
    return {
      configured: discogs.configured,
      // 'catalogue' can search but not read a collection; the UI has to say
      // which, because the fix is different for each.
      scope: discogs.scope,
      canSync: discogs.canReadCollection,
      sync: shelf.lastSync(),
      reconciled,
      counts: {
        total: items.length,
        shelf: items.filter((item) => item.status === 'shelf').length,
        ripping: items.filter((item) => item.status === 'ripping').length,
        ripped: items.filter((item) => item.status === 'ripped').length,
        skip: items.filter((item) => item.status === 'skip').length,
      },
      items,
    };
  },

  '/api/cds/search': async (params) => {
    const term = (params.get('q') ?? '').trim();
    if (!term) return { results: [] };
    if (!discogs.configured) return { results: [], error: 'Discogs is not configured' };
    const owned = new Set(shelf.list().map((item) => item.release_id));
    return {
      results: (await discogs.search(term)).map((release) => ({
        ...toShelfItem(release),
        owned: owned.has(Number(release.basic_information?.id ?? release.id)),
      })),
    };
  },
};

/**
 * Searching Discogs for music the library does not hold, and copying it in.
 *
 * Every call to Discogs happens here, on the server, with the server's own
 * credentials: the browser and the desktop app only ever see our /api. Each
 * result says whether the library already holds it (`library` is our id for
 * it, or null) so the page can offer to add only what is missing.
 */
async function discogsRoute(url: URL, req: Request, res: Reply): Promise<void> {
  const positive = (value: unknown): number => {
    const n = Number(value);
    return Number.isSafeInteger(n) && n > 0 ? n : 0;
  };
  const kindOf = (value: unknown): 'master' | 'release' | null =>
    value === 'master' || value === 'release' ? value : null;
  try {
    if (url.pathname === '/api/discogs/add') {
      if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }).end(); return; }
      let body: Record<string, unknown>;
      try { body = await readJson(req); } catch (err) { json(res, 400, { error: (err as Error).message }); return; }
      const id = positive(body.id);
      if (!id) { json(res, 400, { error: 'A Discogs id is required' }); return; }
      if (body.kind === 'artist') {
        // A row already there (a guest credit, say) needs no Discogs call to
        // be put in the library.
        const held = tasteDb.prepare('SELECT name FROM artists WHERE id = ?').get(discogsArtistId(id));
        const added = discogsLibrary.addArtist(held ? { id, name: String(held.name ?? '') } : await discogs.artist(id));
        forgetArtistIds();
        json(res, 200, { kind: 'artist', id: added.artistId, added: added.added });
        return;
      }
      const kind = kindOf(body.kind);
      if (!kind) { json(res, 400, { error: 'kind must be artist, master or release' }); return; }
      if (tasteDb.prepare('SELECT 1 FROM albums WHERE id = ?').get(discogsAlbumId(kind, id))) {
        json(res, 200, { kind, id: discogsAlbumId(kind, id), added: false });
        return;
      }
      const album = await discogs.albumForLibrary(kind, id);
      const added = discogsLibrary.addAlbum(album);
      // A new artist row must resolve on library album credits right away.
      if (added.added) forgetArtistIds();
      json(res, 200, { kind, id: added.albumId, added: added.added, artistIds: added.artistIds, tracks: added.tracks });
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { allow: 'GET' }).end(); return; }
    const params = url.searchParams;
    const albumStatus = (album: { kind: 'master' | 'release'; id: number; artist: string; title: string }) =>
      discogsLibrary.findAlbum(album.kind, album.id, album.artist ? [album.artist] : [], album.title);
    if (url.pathname === '/api/discogs/search') {
      const term = (params.get('q') ?? '').trim().slice(0, 200);
      if (term.length < 2) { json(res, 200, { artists: [], albums: [] }); return; }
      const found = await discogs.searchCatalogue(term);
      json(res, 200, {
        artists: found.artists.map((artist) => ({ ...artist, library: libraryArtistId(artist) })),
        albums: found.albums.map((album) => ({ ...album, library: albumStatus(album) })),
      });
      return;
    }
    if (url.pathname === '/api/discogs/album') {
      const kind = kindOf(params.get('kind'));
      const id = positive(params.get('id'));
      if (!kind || !id) { json(res, 400, { error: 'kind (master or release) and id are required' }); return; }
      const album = await discogs.album(kind, id);
      json(res, 200, {
        album: {
          ...album,
          library: discogsLibrary.findAlbum(kind, id, album.artists.map((artist) => artist.name), album.title, album.masterId),
        },
      });
      return;
    }
    if (url.pathname === '/api/discogs/artist') {
      const id = positive(params.get('id'));
      if (!id) { json(res, 400, { error: 'id is required' }); return; }
      const [artist, discography] = await Promise.all([discogs.artist(id), discogs.artistAlbums(id)]);
      json(res, 200, {
        artist: { ...artist, library: libraryArtistId(artist) },
        albums: discography.albums.map((album) => ({ ...album, library: albumStatus({ ...album, artist: album.artist || artist.name }) })),
        // More pages than were read: the list (even an empty one) may be incomplete.
        truncated: discography.truncated,
      });
      return;
    }
    json(res, 404, { error: 'not found' });
  } catch (err) {
    if (err instanceof DiscogsError) {
      // The message is ours, written to be shown; it never carries the token.
      json(res, err.status, { error: err.message });
      return;
    }
    // Anything else is ours (a release with no artist, a database error).
    console.error(`${url.pathname}:`, (err as Error).message);
    json(res, 500, { error: (err as Error).message || 'Could not add that from Discogs' });
  }
}

/** The fetch handler both hosts call. */
export async function handle(req: Request): Promise<Response> {
  const res = new Reply();
  await route(req, res);
  return res.response();
}

async function route(req: Request, res: Reply): Promise<void> {
  const url = new URL(req.url);
  try {
    if (url.pathname === '/api/likes') {
      if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }).end(); return; }
      try {
        const body = await readJson(req);
        const kind = body.kind === undefined ? 'track' : body.kind;
        if (typeof body.id !== 'string' || typeof body.liked !== 'boolean') throw new Error('Provide an ID and liked boolean');
        if (!isLikeKind(kind)) throw new Error(`kind must be one of ${LIKE_KINDS.join(', ')}`);
        if (!likedEntityExists(kind, body.id)) { json(res, 404, { error: `${kind[0].toUpperCase()}${kind.slice(1)} not found` }); return; }
        appLikes.set(body.id, body.liked, kind);
        // A favourite is a request: the song, the album, or the whole
        // discography goes to the archive the moment the heart fills.
        const grabbed = body.liked ? grabLiked(kind, body.id) : null;
        json(res, 200, { id: body.id, kind, liked: body.liked, grabbed });
      } catch (error) { json(res, 422, { error: (error as Error).message }); }
      return;
    }
    if (url.pathname === '/api/likes/sweep') {
      if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }).end(); return; }
      json(res, 200, sweepLikes());
      return;
    }
    if (url.pathname === '/api/local-playlists') {
      if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }).end(); return; }
      try {
        const body = await readJson(req);
        const id = typeof body.id === 'string' ? body.id : null;
        if (body.action === 'delete') {
          if (!id) throw new Error('playlist id is required');
          localPlaylists.remove(id);
          json(res, 200, { deleted: true });
        } else {
          if (typeof body.name !== 'string' || !body.name.trim() || body.name.length > 200) throw new Error('playlist name is required, up to 200 characters');
          if (!Array.isArray(body.trackIds) || body.trackIds.length > 1000) throw new Error('provide up to 1000 track IDs');
          const tracks = body.trackIds.map((id: unknown) => {
            if (typeof id !== 'string') throw new Error('invalid track ID');
            const track = tasteTrack(id);
            if (!track) throw new Error(`unknown track: ${id}`);
            return track;
          });
          const saved = localPlaylists.save(id, body.name.trim(), String(body.description ?? '').slice(0, 2000), tracks);
          json(res, 200, { id: saved });
        }
      } catch (error) { json(res, 422, { error: (error as Error).message }); }
      return;
    }
    if (url.pathname === '/api/albums/import-tracks') {
      if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }).end(); return; }
      try {
        const body = await readJson(req);
        const tracks = query('SELECT id FROM tracks WHERE album_id = ? ORDER BY disc_number, track_number', String(body.albumId ?? ''));
        if (!tracks.length) throw new Error('album has no known track listing');
        const expected = query('SELECT total_tracks FROM albums WHERE id = ?', String(body.albumId ?? ''))[0];
        if (expected && typeof expected === 'object' && 'total_tracks' in expected && Number(expected.total_tracks) > tracks.length) {
          throw new Error('album track listing is incomplete; sync it before importing');
        }
        const jobs = [];
        for (const [index, row] of tracks.entries()) {
          if (!row || typeof row !== 'object' || !('id' in row)) throw new Error('invalid album track');
          const track = tasteTrack(String(row.id));
          if (!track) throw new Error('album track no longer exists');
          const queued = upgrades.findQueued(track.artists ?? '', track.name);
          if (queued) { jobs.push(publicUpgrade(queued)); continue; }
          const owned = provenance.byMatchKey(provenanceKey(track.artists ?? '', track.name), { album: track.album, durationMs: track.duration_ms });
          let match = null;
          if (!owned) { try { match = await resolveMatch(track); } catch { /* worker checks the filesystem before intake */ } }
          jobs.push(publicUpgrade(upgrades.create({
            trackId: track.id, artist: track.artists ?? '', title: track.name, album: track.album,
            trackNumber: index + 1, durationMs: track.duration_ms,
            sourceUrl: `ytsearch5:${track.artists} ${track.name}`, downloader: 'yt-dlp',
            currentPath: workerPath(owned?.path ?? match?.path ?? null), currentCodec: owned?.codec ?? match?.container,
          })));
        }
        json(res, 201, { jobs, detail: `${jobs.length} album tracks queued or already in the archive` });
      } catch (error) { json(res, 422, { error: (error as Error).message }); }
      return;
    }
    if (url.pathname === '/api/upgrades') {
      if (req.method === 'GET') {
        const result = upgrades.list(Number(url.searchParams.get('limit') ?? 250));
        // Fire-and-forget, picked up by the next poll: the queue view is the
        // page most likely to be open while blanks are waiting to be filled,
        // and a track parked by radio never passed through /api/tracks/want.
        fillAlbumBlanks();
        json(res, 200, { ...result, jobs: result.jobs.map(publicUpgrade) });
        return;
      }
      if (req.method !== 'POST') {
        json(res, 405, { error: 'method not allowed' }, { allow: 'GET, POST' });
        return;
      }
      try {
        const body = await readJson(req);
        const suppliedUrl = String(body.sourceUrl ?? '').trim();
        const sourceMode = String(body.sourceMode ?? 'single') as SourceMode;
        if (!['single', 'playlist', 'chapters'].includes(sourceMode)) {
          throw new Error('sourceMode must be single, playlist, or chapters');
        }
        const isBatch = sourceMode !== 'single';
        const explicitTrackId = String(body.trackId ?? '').trim();
        if (isBatch && explicitTrackId) throw new Error('album intake cannot target one Spotify track');
        let trackId = explicitTrackId;
        if (!isBatch && !trackId && suppliedUrl) {
          try {
            const source = new URL(suppliedUrl);
            const spotifyTrack = source.hostname === 'open.spotify.com'
              ? source.pathname.match(/^\/(?:intl-[a-z]{2}\/)?track\/([A-Za-z0-9]+)/i)
              : null;
            if (spotifyTrack) trackId = spotifyTrack[1];
          } catch { /* validSourceUrl below returns the useful error */ }
        }
        let track = trackId ? tasteTrack(trackId) : null;
        if (explicitTrackId && !track) {
          json(res, 404, { error: 'track is not in the taste database' });
          return;
        }
        // A pasted Spotify URL can identify a known taste-db track without
        // asking for metadata. For a genuinely new Spotify track, fall back
        // to the manual artist/title fields instead of rejecting the URL.
        if (!explicitTrackId && trackId && !track) trackId = '';
        const sourceUrl = suppliedUrl || (trackId ? `https://open.spotify.com/track/${trackId}` : '');
        if (!validSourceUrl(sourceUrl)) {
          json(res, 422, { error: 'sourceUrl must be an https Spotify or YouTube URL' });
          return;
        }
        if (isBatch && !isYouTubeUrl(sourceUrl)) {
          json(res, 422, { error: 'playlist and chapter intake require a YouTube URL' });
          return;
        }
        const downloader = String(body.downloader ?? 'auto');
        if (!['auto', 'yt-dlp', 'spotdl'].includes(downloader)) {
          json(res, 422, { error: 'downloader must be auto, yt-dlp, or spotdl' });
          return;
        }

        // If Jellyfin already has the track, skip the lossy intake download
        // and search for a lossless replacement directly. A cold/offline
        // archive simply falls back to the source-download phase.
        let match = null;
        if (track) {
          try { match = await resolveMatch(track); } catch { /* archive asleep or unconfigured */ }
        }
        const artist = track?.artists ?? String(body.artist ?? '');
        const album = track?.album ?? String(body.album ?? '');
        const title = track?.name ?? String(body.title ?? '');
        if (isBatch && (!artist.trim() || !album.trim())) {
          throw new Error('artist and album are required for playlist or chapter intake');
        }
        const created = upgrades.create({
          trackId: track?.id ?? null,
          sourceUrl,
          downloader: isBatch ? 'yt-dlp' : downloader as 'auto' | 'yt-dlp' | 'spotdl',
          sourceMode,
          artist,
          title: isBatch ? album : title,
          album,
          durationMs: track?.duration_ms ?? (Number(body.durationMs ?? 0) || null),
          // Jellyfin answers with ITS mount (/eliot-media/music/...); the
          // queue speaks the worker's (/data/library/music/...). Storing the
          // raw answer made a re-queue look like a different file, which is
          // how one album ended up with duplicate tracks.
          currentPath: workerPath(match?.path ?? null),
          currentCodec: match?.container ?? null,
          maxAttempts: Number(body.maxAttempts ?? 6),
        });
        json(res, 201, { job: publicUpgrade(created) });
      } catch (err) {
        const message = (err as Error).message;
        json(res, /already in the active/.test(message) ? 409 : 422, { error: message });
      }
      return;
    }
    if (url.pathname === '/api/upgrades/delete') {
      if (req.method !== 'POST') {
        json(res, 405, { error: 'method not allowed' }, { allow: 'POST' });
        return;
      }
      try {
        const body = await readJson(req);
        const id = Number(body.id);
        if (!Number.isInteger(id) || id < 1) throw new Error('a valid job id is required');
        json(res, 200, upgrades.remove(id));
      } catch (err) {
        json(res, 409, { error: (err as Error).message });
      }
      return;
    }
    if (url.pathname === '/api/upgrades/retry' || url.pathname === '/api/upgrades/cancel') {
      if (req.method !== 'POST') {
        json(res, 405, { error: 'method not allowed' }, { allow: 'POST' });
        return;
      }
      try {
        const body = await readJson(req);
        const id = Number(body.id);
        if (!Number.isInteger(id) || id < 1) throw new Error('a valid job id is required');
        const job = url.pathname.endsWith('/retry') ? upgrades.retry(id) : upgrades.cancel(id);
        json(res, 200, { job: publicUpgrade(job) });
      } catch (err) {
        json(res, 409, { error: (err as Error).message });
      }
      return;
    }
    if (url.pathname === '/api/upgrades/owned') {
      if (req.method !== 'GET') { res.writeHead(405, { allow: 'GET' }).end(); return; }
      if (!workerAuthorized(req)) { json(res, 401, { error: 'worker token required' }); return; }
      const key = provenanceKey(url.searchParams.get('artist') ?? '', url.searchParams.get('title') ?? '');
      // An empty key names nothing; matched as-is it offered every keyless file.
      if (!key) { json(res, 200, { files: [] }); return; }
      const scanned = provenance.byMatchKey(key);
      const files = upgrades.localTracks().filter(track => isLosslessCodec(track.codec) && provenanceKey(track.artists, track.name) === key)
        .map(track => ({ path: track.path }));
      if (scanned && isLosslessCodec(scanned.codec)) files.unshift({ path: workerPath(scanned.path)! });
      json(res, 200, { files: files.slice(0, 10) });
      return;
    }
    if (url.pathname === '/api/upgrades/claim' || url.pathname === '/api/upgrades/complete') {
      if (!UPGRADE_WORKER_TOKEN) {
        json(res, 503, { error: 'upgrade worker token is not configured' });
        return;
      }
      if (!workerAuthorized(req)) {
        json(res, 401, { error: 'invalid worker token' });
        return;
      }
      if (req.method !== 'POST') {
        json(res, 405, { error: 'method not allowed' }, { allow: 'POST' });
        return;
      }
      try {
        const body = await readJson(req, 512_000);
        if (url.pathname.endsWith('/claim')) {
          // A sweep may restrict itself to one phase, so the fast radio
          // fetches can run on a tight timer without dragging the Soulseek
          // upgrade hunt along with them.
          const wanted = String(body.phase ?? '');
          const phase = wanted === 'source' || wanted === 'upgrade' ? wanted : undefined;
          const job = upgrades.claim(
            String(body.workerId ?? ''), Number(body.leaseSeconds ?? 7_200), phase,
          );
          json(res, 200, { job });
          return;
        }
        const outcome = String(body.outcome ?? '');
        if (!['source_ready', 'batch_ready', 'upgraded', 'already_lossless', 'failed', 'parked'].includes(outcome)) {
          throw new Error('invalid completion outcome');
        }
        if (outcome === 'batch_ready') {
          if (!Array.isArray(body.tracks)) throw new Error('batch_ready requires tracks');
          const result = upgrades.finishBatch({
            id: Number(body.id),
            claimToken: String(body.claimToken ?? ''),
            resultPath: String(body.resultPath ?? ''),
            tracks: body.tracks.map((raw) => {
              if (!raw || Array.isArray(raw) || typeof raw !== 'object') throw new Error('invalid batch track');
              const track = raw as Record<string, unknown>;
              return {
                sourceUrl: track.sourceUrl == null ? null : String(track.sourceUrl),
                artist: String(track.artist ?? ''),
                title: String(track.title ?? ''),
                album: String(track.album ?? ''),
                durationMs: Number(track.durationMs ?? 0),
                currentPath: String(track.currentPath ?? ''),
                currentCodec: String(track.currentCodec ?? ''),
                trackNumber: Number(track.trackNumber ?? 0),
              } satisfies BatchTrack;
            }),
          });
          // A split batch lands a folder of new audio; name it rather than
          // asking Jellyfin to go looking for it.
          noteMediaChanged([String(body.resultPath ?? '')]);
          json(res, 200, {
            job: publicUpgrade(result.job),
            children: result.children.map(publicUpgrade),
          });
          return;
        }
        const job = upgrades.finish({
          id: Number(body.id),
          claimToken: String(body.claimToken ?? ''),
          outcome: outcome as 'source_ready' | 'upgraded' | 'already_lossless' | 'failed',
          error: body.error == null ? null : String(body.error),
          candidate: body.candidate == null ? null : String(body.candidate),
          currentPath: body.currentPath == null ? null : String(body.currentPath),
          currentCodec: body.currentCodec == null ? null : String(body.currentCodec),
          resultPath: body.resultPath == null ? null : String(body.resultPath),
        });
        if (outcome === 'source_ready' || outcome === 'upgraded') {
          noteMediaChanged([body.resultPath as string, body.currentPath as string]);
        }
        json(res, 200, { job: publicUpgrade(job) });
      } catch (err) {
        json(res, 409, { error: (err as Error).message });
      }
      return;
    }
    // The library scanner on eliot posts here. Same worker token as the
    // upgrade queue: both are the same trusted process writing derived state,
    // and neither is reachable without it.
    if (url.pathname === '/api/provenance/scan') {
      if (req.method !== 'POST') {
        json(res, 405, { error: 'POST only' });
        return;
      }
      if (!UPGRADE_WORKER_TOKEN) {
        json(res, 503, { error: 'upgrade worker token is not configured' });
        return;
      }
      if (!workerAuthorized(req)) {
        json(res, 401, { error: 'invalid worker token' });
        return;
      }
      try {
        // 4 MB: a scan batch of a few thousand rows, well under the whole
        // library in one shot so a stall cannot pin the process.
        const body = await readJson(req, 4_000_000);
        const rows = Array.isArray(body.files) ? body.files as ScanInput[] : [];
        const written = provenance.upsert(rows);
        // New rows mean new or changed audio on disk. Jellyfin does not watch
        // the NFS mount, so this is the moment to tell it - otherwise a
        // Soulseek or Lidarr import sits unplayable until Jellyfin's own
        // scheduled scan happens by.
        if (written > 0) noteMediaChanged(rows.map((row) => row.path));
        // Only a full scan may prune; an incremental batch does not know what
        // it left out, and pruning on that would delete most of the library.
        let pruned = 0;
        if (body.complete === true && Array.isArray(body.allPaths)) {
          pruned = provenance.prune((body.allPaths as unknown[]).map(String));
        }
        json(res, 200, { written, pruned, summary: provenance.summary() });
      } catch (err) {
        json(res, 400, { error: (err as Error).message });
      }
      return;
    }

    if (url.pathname.startsWith('/api/discogs/')) {
      await discogsRoute(url, req, res);
      return;
    }

    if (url.pathname.startsWith('/api/cds/') && url.pathname !== '/api/cds/search') {
      if (req.method !== 'POST') {
        json(res, 405, { error: 'POST only' });
        return;
      }
      try {
        const body = await readJson(req);
        if (url.pathname === '/api/cds/sync') {
          const identity = await discogs.identity();
          const releases = await discogs.collection(identity.username);
          const result = shelf.sync(releases, identity.username);
          const reconciled = shelf.reconcile(libraryAlbumKeys());
          json(res, 200, { username: identity.username, ...result, reconciled });
          return;
        }
        if (url.pathname === '/api/cds/add') {
          const releaseId = Number(body.releaseId ?? 0);
          if (!releaseId) {
            json(res, 400, { error: 'releaseId is required' });
            return;
          }
          const item = shelf.add({
            id: releaseId,
            basic_information: (body.release as Record<string, unknown> | undefined) ?? { id: releaseId },
          });
          json(res, item ? 200 : 400, item ? { item } : { error: 'could not add that release' });
          return;
        }
        if (url.pathname === '/api/cds/status') {
          const releaseId = Number(body.releaseId ?? 0);
          const item = shelf.setStatus(
            releaseId,
            String(body.status ?? '') as ShelfStatus,
            body.ripPath == null ? null : String(body.ripPath),
          );
          json(res, item ? 200 : 404, item ? { item } : { error: 'no such disc' });
          return;
        }
        if (url.pathname === '/api/cds/remove') {
          const removed = shelf.remove(Number(body.releaseId ?? 0));
          json(res, removed ? 200 : 404, removed ? { removed: true } : { error: 'no such disc' });
          return;
        }
        json(res, 404, { error: 'not found' });
      } catch (err) {
        const status = err instanceof DiscogsError ? err.status : 400;
        json(res, status, { error: (err as Error).message });
      }
      return;
    }

    if (url.pathname === '/api/player/wake') {
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST', 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'method not allowed' }));
        return;
      }
      await jellyfin.wake();
      res.writeHead(202, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ accepted: true }));
      return;
    }
    // A song has started: recently played lists it now, rather than once it
    // has played long enough to count as a play.
    if (url.pathname === '/api/player/started') {
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST' }).end();
        return;
      }
      let text: string;
      try {
        text = await readBody(req, 10_000);
      } catch {
        res.writeHead(413).end();
        return;
      }
      try {
        const body = JSON.parse(text) as { id?: string; context?: unknown };
        const track = tasteTrack(String(body.id ?? ''));
        if (!track) {
          res.writeHead(422, { 'content-type': 'application/json' }).end(JSON.stringify({ recorded: false }));
          return;
        }
        appPlays.recordStart(track.id, parsePlayContext(body.context));
        recentCache.clear();
        res.writeHead(204).end();
      } catch {
        res.writeHead(400).end();
      }
      return;
    }
    if (url.pathname === '/api/player/played') {
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST' }).end();
        return;
      }
      let text: string;
      try {
        text = await readBody(req, 10_000);
      } catch {
        res.writeHead(413).end();
        return;
      }
      try {
        const body = JSON.parse(text) as { id?: string; msPlayed?: number; completed?: boolean; context?: unknown };
        const track = tasteTrack(String(body.id ?? ''));
        const ms = Number(body.msPlayed);
        // Server-enforced Spotify-style threshold: under 20s is a skim, not a play.
        if (!track || !Number.isFinite(ms) || ms < 20_000) {
          res.writeHead(422, { 'content-type': 'application/json' }).end(JSON.stringify({ recorded: false }));
          return;
        }
        // What the play was started from, which "recently played" lists.
        // An older app sends none, and its plays count for the artist only.
        appPlays.record(track.id, ms, Boolean(body.completed), parsePlayContext(body.context));
        recentCache.clear();
        scrobble(track, ms);
        res.writeHead(204).end();
      } catch {
        res.writeHead(400).end();
      }
      return;
    }
    /**
     * Fetch-ahead for radio: turn candidates the library lacks into real files.
     *
     * The client asks for the next few unowned tracks while the current one is
     * still playing, so by the time the queue reaches them the audio exists.
     * Asking per-batch rather than fetching the whole station on generation is
     * deliberate — a 40-track station the listener abandons after two songs
     * would otherwise pull 38 albums nobody wanted.
     *
     * `ytsearch5:` is a yt-dlp search expression, not a URL, so it bypasses
     * the SOURCE_HOSTS check that guards operator-pasted links. That is safe
     * here: the text is an artist and title from ListenBrainz, and the worker
     * passes argv as a list, so there is no shell to inject into.
     */
    if (url.pathname === '/api/radio/fetch') {
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST' }).end();
        return;
      }
      try {
        const body = await readJson(req);
        const wanted = Array.isArray(body.tracks) ? body.tracks.slice(0, 5) : [];
        const created: { artist: string; title: string; id: number }[] = [];
        const skipped: { artist: string; title: string; reason: string }[] = [];
        for (const raw of wanted as Record<string, unknown>[]) {
          const artist = String(raw.artist ?? '').replace(/[\r\n]/g, ' ').trim();
          const title = String(raw.title ?? '').replace(/[\r\n]/g, ' ').trim();
          if (!artist || !title) continue;
          const hint = { album: raw.album ? String(raw.album) : null, durationMs: Number(raw.durationMs) || null, recordingMbid: raw.recordingMbid ? String(raw.recordingMbid) : null };
          // Already on disk for this recording — nothing to fetch.
          if (provenance.byMatchKey(provenanceKey(artist, title), hint)) {
            skipped.push({ artist, title, reason: 'already in the library' });
            continue;
          }
          const existing = upgrades.findQueued(artist, title, hint);
          if (existing) {
            skipped.push({ artist, title, reason: `already queued (#${existing.id})` });
            continue;
          }
          const duration = Number(raw.durationMs);
          const job = upgrades.create({
            artist,
            title,
            album: raw.album ? String(raw.album) : null,
            durationMs: Number.isFinite(duration) && duration > 0 ? Math.round(duration) : null,
            // Several results, not one: the worker filters them by the known
            // recording length and takes the first that fits, which is what
            // keeps a live take or an hour-long mix out of the library.
            sourceUrl: `ytsearch5:${artist} ${title}`,
            downloader: 'yt-dlp',
            sourceMode: 'single',
            // Radio plays dozens of tracks nobody chose. They land at YouTube
            // quality and stay there; sending every one to Soulseek would turn
            // listening into a download campaign. /api/tracks/want is how a
            // track earns the lossless hunt.
            autoUpgrade: false,
            // The MusicBrainz identity travels with the job: the release id
            // is a direct key into Cover Art Archive, so the worker can give
            // a YouTube-sourced single real album art instead of nothing.
            recordingMbid: raw.recordingMbid ? String(raw.recordingMbid) : null,
            releaseMbid: raw.releaseMbid ? String(raw.releaseMbid) : null,
          });
          created.push({ artist, title, id: job.id });
        }
        res.writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ created, skipped }));
      } catch (err) {
        res.writeHead(400, { 'content-type': 'application/json' })
          .end(JSON.stringify({ error: (err as Error).message }));
      }
      return;
    }
    /**
     * Has a fetched-ahead radio track landed yet?
     *
     * A pending track has no library id until the file exists, because the id
     * is derived from its path - so the client cannot simply poll for one. It
     * asks by name instead, and gets back either a fully playable track or the
     * queue state explaining why not.
     */
    if (url.pathname === '/api/radio/resolve') {
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST' }).end();
        return;
      }
      try {
        const body = await readJson(req);
        const wanted = Array.isArray(body.tracks) ? body.tracks.slice(0, 40) : [];
        const imported = indexInstalledTracks(upgrades.localTracks());
        const results = await Promise.all((wanted as Record<string, unknown>[]).map(async (raw) => {
          const artist = String(raw.artist ?? '').trim();
          const title = String(raw.title ?? '').trim();
          // Echo the new client's complete identity; retain legacy station keys
          // for existing desktop versions and the radio poller.
          const key = String(raw.clientKey ?? raw.recordingMbid ?? `${artist}|${title}`);
          const album = raw.album ? String(raw.album) : null;
          const durationMs = Number(raw.durationMs) || null;
          const recordingMbid = raw.recordingMbid ? String(raw.recordingMbid) : null;
          const matchKey = provenanceKey(artist, title);
          const row = provenance.byMatchKey(matchKey, {
            album, durationMs, recordingMbid,
          });
          const local = matchInstalledTrack(imported, artist, title, { recordingMbid, album, durationMs });
          const hint = { recordingMbid, album, durationMs };
          const job = upgrades.latest(artist, title, hint) ?? upgrades.latest(artist.split(',')[0].trim(), title, hint);
          const progress = {
            key, status: job?.status ?? 'not-queued', phase: job?.phase ?? null,
            sourceAttempts: job?.source_attempts ?? 0,
            nextAttemptAt: job?.next_attempt_at ?? null,
            error: job?.last_error ?? null,
          };
          const candidate = row ? radioTrack({
            recordingMbid: String(raw.recordingMbid ?? ''),
            title, artist, artistMbids: [], album: row.album,
            releaseMbid: null, durationMs: row.duration_ms,
            owned: true, trackId: libTrackId(row.path), path: row.path, row,
          }) : local ? localAsTasteTrack(local) : null;
          const file = row?.path ?? local?.path;
          if (candidate && file) {
            try {
              const match = local?.path === file
                ? await jellyfin.preparePath(file)
                : await jellyfin.matchPath(file);
              if (match) return { ...progress, ready: true, stage: 'ready', track: { ...candidate, playable: true } };
            } catch { /* File exists; keep showing indexing/offline progress until playback can resolve. */ }
            return { ...progress, ready: false, stage: 'indexing' };
          }
          return { ...progress, ready: false, stage: job ? 'downloading' : 'not-requested' };
        }));
        res.writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ results }));
      } catch (err) {
        res.writeHead(400, { 'content-type': 'application/json' })
          .end(JSON.stringify({ error: (err as Error).message }));
      }
      return;
    }
    /**
     * The artwork backfill's shopping list.
     *
     * Radio singles that landed before jobs carried a MusicBrainz identity
     * have no way to find their album art. This resolves each one by name
     * through ListenBrainz (cached, and stored back on the job so it is done
     * once), and answers with everything the eliot-side script needs: the
     * file path and a Cover Art Archive URL. Bounded per call - lookups are
     * one request each against a shared public API.
     */
    if (url.pathname === '/api/radio/enrich') {
      if (!listenbrainz.enabled) {
        json(res, 503, { error: 'ListenBrainz is not configured' });
        return;
      }
      const jobs = upgrades.sourcedSingles();
      const out: Record<string, unknown>[] = [];
      let lookups = 0;
      for (const job of jobs) {
        let release = job.release_mbid;
        if (!release && lookups < 25) {
          lookups += 1;
          try {
            const found = await listenbrainz.lookup(job.artist, job.title);
            if (found) {
              upgrades.attachMbids(job.id, found.recordingMbid, found.releaseMbid);
              release = found.releaseMbid;
            }
          } catch {
            break;        // rate limited - the next call carries on from here
          }
        }
        out.push({
          id: job.id,
          artist: job.artist,
          title: job.title,
          album: job.album,
          path: job.current_path,
          release_mbid: release,
          cover: release ? `https://coverartarchive.org/release/${release}/front-500` : null,
        });
      }
      json(res, 200, {
        singles: out,
        withArt: out.filter((row) => row.cover).length,
        unresolved: out.filter((row) => !row.cover).length,
      });
      return;
    }

    /**
     * "I actually want this one."
     *
     * The single escalation point for a track the library does not properly
     * have: pressing play on an undownloaded song, or liking something radio
     * turned up. Both mean the same thing, so both land here; see wantTrack.
     */
    if (url.pathname === '/api/tracks/want') {
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST' }).end();
        return;
      }
      try {
        const body = await readJson(req);
        const artist = String(body.artist ?? '').replace(/[\r\n]/g, ' ').trim();
        const title = String(body.title ?? '').replace(/[\r\n]/g, ' ').trim();
        if (!artist || !title) throw new Error('artist and title are required');
        const album = body.album ? String(body.album) : null;
        const duration = Number(body.durationMs);
        const durationMs = Number.isFinite(duration) && duration > 0 ? Math.round(duration) : null;

        json(res, 200, wantTrack({
          artist, title, album, durationMs,
          recordingMbid: body.recordingMbid ? String(body.recordingMbid) : null,
          releaseMbid: body.releaseMbid ? String(body.releaseMbid) : null,
        }));
      } catch (err) {
        json(res, 400, { error: (err as Error).message });
      }
      return;
    }
    /**
     * The album a single turned out to be off, with the library's answer
     * against every track on it. Read-only: resolution happens in the
     * background, so a blank still being a blank is a 404 rather than a wait.
     */
    if (url.pathname === '/api/albums/reference') {
      if (req.method !== 'GET') {
        res.writeHead(405, { allow: 'GET' }).end();
        return;
      }
      const id = String(url.searchParams.get('id') ?? '').trim().toLowerCase();
      if (!id) {
        json(res, 422, { error: 'id is required' });
        return;
      }
      const view = referenceAlbumView(id);
      if (!view) {
        json(res, 404, { error: 'that album has not been resolved yet' });
        return;
      }
      json(res, 200, view);
      return;
    }

    /**
     * "Get me the whole record."
     *
     * The two answers to a filled-in blank, and choosing between them is the
     * point of the feature:
     *
     *   lidarr  - queued for the hourly push on pi-server to hand over. NOTHING
     *             here talks to eliot: Lidarr's API key deliberately never
     *             leaves that box, and the box sleeps, so a UI click cannot
     *             depend on reaching it. The release-group id we stored IS
     *             Lidarr's foreignAlbumId, so the push needs no lookup.
     *   youtube - straight into the existing album intake, which needs a URL
     *             because only a person can say which upload is the album.
     */
    if (url.pathname === '/api/albums/want') {
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST' }).end();
        return;
      }
      try {
        const body = await readJson(req);
        const id = String(body.releaseGroupMbid ?? '').trim().toLowerCase();
        const route = String(body.route ?? 'lidarr');
        if (route !== 'lidarr' && route !== 'youtube') {
          json(res, 422, { error: 'route must be lidarr or youtube' });
          return;
        }
        const album = upgrades.referenceAlbum(id);
        if (!album) {
          json(res, 404, { error: 'that album has not been resolved yet' });
          return;
        }

        if (route === 'youtube') {
          const sourceUrl = String(body.sourceUrl ?? '').trim();
          if (!validSourceUrl(sourceUrl) || !isYouTubeUrl(sourceUrl)) {
            json(res, 422, { error: 'a YouTube album needs an https YouTube playlist or video URL' });
            return;
          }
          const sourceMode = body.sourceMode === 'chapters' ? 'chapters' : 'playlist';
          // Named the way /api/upgrades names a batch parent: the record's own
          // title, so the queue reads as one album rather than a stray track.
          const job = upgrades.create({
            sourceUrl,
            downloader: 'yt-dlp',
            sourceMode,
            artist: album.artist,
            title: album.title,
            album: album.title,
            releaseMbid: album.releaseMbid,
          });
          upgrades.attachAlbum(job.id, id);
          upgrades.wantAlbum(id, 'youtube', sourceUrl);
          // Handed off the moment the queue owns it - the queue's own status is
          // the honest account of what happens next.
          upgrades.markAlbumWant(id, 'sent');
          json(res, 201, {
            want: upgrades.albumWant(id),
            // Re-read: create() answered before the album was attached, and a
            // response that says release_group_mbid is null would be a lie.
            job: publicUpgrade(upgrades.get(job.id) ?? job),
            detail: `Importing ${album.title} from YouTube`,
          });
          return;
        }

        const want = upgrades.wantAlbum(id, 'lidarr');
        json(res, 202, {
          want,
          detail: want.status === 'pending'
            ? `Queued for Lidarr — ${album.artist} — ${album.title}`
            : `Already sent to Lidarr — ${album.title}`,
        });
      } catch (err) {
        json(res, 400, { error: (err as Error).message });
      }
      return;
    }

    /**
     * The push queue, for the hourly sync on pi-server to drain.
     *
     * A read: it says what is wanted, not that anything was done about it.
     * Marking a want sent is the puller's job (POST /api/albums/wants/ack), so
     * a crashed push does not silently lose the request.
     */
    if (url.pathname === '/api/albums/wants') {
      if (req.method === 'GET') {
        const route = url.searchParams.get('route');
        json(res, 200, {
          wants: upgrades.pendingAlbumWants(
            route === 'lidarr' || route === 'youtube' ? route : null,
          ),
        });
        return;
      }
      res.writeHead(405, { allow: 'GET' }).end();
      return;
    }

    if (url.pathname === '/api/albums/wants/ack') {
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST' }).end();
        return;
      }
      // Same shared secret the FLAC worker uses: this is a machine on the LAN
      // reporting what it did, not something a browser should be able to say.
      if (!workerAuthorized(req)) {
        json(res, 401, { error: 'worker token required' });
        return;
      }
      try {
        const body = await readJson(req);
        const id = String(body.releaseGroupMbid ?? '').trim().toLowerCase();
        const status = String(body.status ?? '');
        if (!['sent', 'failed', 'done'].includes(status)) {
          json(res, 422, { error: 'status must be sent, failed, or done' });
          return;
        }
        if (!upgrades.albumWant(id)) {
          json(res, 404, { error: 'no such album want' });
          return;
        }
        const error = body.error ? String(body.error).slice(0, 500) : null;
        upgrades.markAlbumWant(id, status as 'sent' | 'failed' | 'done', error);
        json(res, 200, { want: upgrades.albumWant(id) });
      } catch (err) {
        json(res, 400, { error: (err as Error).message });
      }
      return;
    }

    if (url.pathname === '/api/player/stream') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { allow: 'GET, HEAD' }).end();
        return;
      }
      const track = tasteTrack(url.searchParams.get('id') ?? '');
      if (!track) {
        res.writeHead(404, { 'content-type': 'text/plain' }).end('unknown track');
        return;
      }
      const match = await resolveMatch(track);
      if (!match) {
        res.writeHead(404, { 'content-type': 'text/plain' }).end('track not matched in Jellyfin');
        return;
      }
      if (await jellyfin.ready() !== 'awake') {
        res.writeHead(503, { 'content-type': 'text/plain', 'retry-after': '15' }).end('music archive is offline');
        return;
      }
      // Tie the upstream fetch to the browser connection: pause/disconnect
      // cancels the Jellyfin read instead of leaking it until file end.
      const upstream = await jellyfin.stream(match.itemId, req.headers.get('range') ?? undefined, req.signal);
      const headers: Record<string, string> = { 'cache-control': 'private, no-store' };
      for (const name of ['accept-ranges', 'content-length', 'content-range', 'content-type', 'etag', 'last-modified']) {
        const value = upstream.headers.get(name);
        if (value) headers[name] = value;
      }
      res.writeHead(upstream.status, headers);
      // Handed through whole: the bytes never pass through this code. A
      // mid-stream upstream failure (NFS hiccup, our own abort) ends the
      // response early, as it should.
      if (req.method === 'HEAD') {
        await upstream.body?.cancel();
        res.end();
        return;
      }
      res.stream(upstream.body);
      return;
    }
    const handler = api[url.pathname];
    if (handler) {
      // Serialize BEFORE writeHead — a handler that throws mid-write would
      // otherwise crash the process with ERR_HTTP_HEADERS_SENT.
      const body = JSON.stringify(decorateBadges(await handler(url.searchParams)));
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(body);
      return;
    }
    if (ui.documentUrls.includes(url.pathname)) {
      res.writeHead(200, { 'content-type': ui.document.type });
      res.end(await ui.document.read() ?? '');
      return;
    }
    const staticFile = ui.asset(url.pathname);
    if (staticFile) {
      res.writeHead(200, { 'content-type': staticFile.type, 'cache-control': staticFile.cacheControl });
      res.end(await staticFile.read() ?? '');
      return;
    }
    // Cover art for any album folder in the library, Spotify-known or not.
    // Lidarr's metadata writer puts cover.jpg beside the audio; this reads it
    // and nothing else, so it works for every album the library holds rather
    // than only the ones the taste DB happens to carry artwork for.
    const folderImage = url.pathname === '/img/folder';
    if (folderImage) {
      const rel = url.searchParams.get('rel') ?? '';
      // Resolve, then verify containment: a rel of "../../etc" must not escape.
      const dir = path.resolve(APP_LIBRARY_PREFIX, rel);
      const root = path.resolve(APP_LIBRARY_PREFIX);
      if (!rel || (dir !== root && !dir.startsWith(root + path.sep))) {
        res.writeHead(400).end();
        return;
      }
      // A `rel` can name a directory (an album) or a single audio file, since
      // singles live loose in _Singles/<Artist>/ rather than getting a folder
      // of their own. For a file, the art is a sidecar named after it — a
      // folder cover would be wrong there, because one folder holds every
      // single by that artist.
      // A rel naming the audio asks about ONE track; a rel naming a folder
      // asks about the record it holds.
      const isFile = AUDIO_EXT.has(path.extname(dir).toLowerCase());
      if (await sendArtwork(res, await resolveArtwork(isFile ? path.dirname(dir) : dir, isFile ? dir : null))) return;
      // 404 rather than a placeholder: the UI already draws its own initial.
      res.writeHead(404).end();
      return;
    }

    // Locally archived cover art (survives content being pulled from Spotify).
    // Locally imported albums have no Spotify artwork. Prefer the cover file
    // sitting beside the audio (the intake writes one); fall back to asking
    // Jellyfin, which extracts embedded art. Jellyfin has proved unreliable
    // at ingesting folder art over the NFS mount, so the file comes first.
    const localImage = url.pathname.match(/^\/img\/local\/([A-Za-z0-9-]+|rg(?::|%3[Aa])[A-Za-z0-9-]+)\.jpg$/);
    if (localImage) {
      // An identified release: its files sit loose in a singles folder, each
      // with its own sidecar art. The first track's sleeve is the record's;
      // failing that, the Cover Art Archive has the release group.
      if (/^rg(:|%3[Aa])/i.test(localImage[1])) {
        const id = RG_ALBUM_PREFIX + localImage[1].replace(/^rg(:|%3[Aa])/i, '');
        for (const track of provenance.releaseTracks(id)) {
          const file = path.join(APP_LIBRARY_PREFIX, relOf(track.path));
          if (await sendArtwork(res, await resolveArtwork(path.dirname(file), file))) return;
        }
        res.writeHead(302, { location: releaseGroupCover(id.slice(RG_ALBUM_PREFIX.length)), 'cache-control': 'public, max-age=86400' }).end();
        return;
      }
      // A library album's art is the cover in its folder. Answered here rather
      // than left to the <img> onerror fallback, so the first request already
      // resolves and every surface behaves the same.
      if (localImage[1].startsWith(LIB_ALBUM_PREFIX)) {
        // A library album is a whole folder, so no one track speaks for it.
        const tracks = provenance.albumTracks(localImage[1]);
        const folder = tracks.length ? path.dirname(relOf(tracks[0].path)) : null;
        if (folder && await sendArtwork(res, await resolveArtwork(path.join(APP_LIBRARY_PREFIX, folder)))) return;
        res.writeHead(404).end();
        return;
      }
      const track = upgrades.localTracks().find((row) => row.album_id === localImage[1]);
      if (track) {
        // The worker records its own mount path; this container sees the
        // same tree under APP_LIBRARY_PREFIX. A locally imported album IS one
        // track, so it is asked for BY FILE: a radio single living in
        // _Singles/<artist>/ wears its own "<track name>.jpg" sidecar, which
        // the old four-cover-names loop could never find.
        const worker = track.path.replace(/\\/g, '/');
        if (worker.startsWith(LOCAL_LIBRARY_PREFIX)) {
          const file = path.join(APP_LIBRARY_PREFIX, worker.slice(LOCAL_LIBRARY_PREFIX.length));
          if (await sendArtwork(res, await resolveArtwork(path.dirname(file), file))) return;
        }
        try {
          const match = await jellyfin.matchPath(track.path);
          if (match) {
            // Folder/embedded art attaches to Jellyfin's album entity, not
            // to each audio item, so prefer the album and fall back to the track.
            let upstream: Response | null = null;
            for (const candidate of [match.albumId, match.itemId]) {
              if (!candidate) continue;
              try {
                upstream = await jellyfin.image(candidate);
                break;
              } catch { /* try the next one */ }
            }
            if (!upstream) throw new Error('no artwork');
            const body = Buffer.from(await upstream.arrayBuffer());
            res.writeHead(200, {
              'content-type': upstream.headers.get('content-type') ?? 'image/jpeg',
              'cache-control': 'public, max-age=3600',
            });
            res.end(body);
            return;
          }
        } catch { /* fall through to 404 - the UI shows its letter placeholder */ }
      }
      res.writeHead(404).end();
      return;
    }
    const image = url.pathname.match(/^\/img\/(albums|artists)\/([A-Za-z0-9]+)\.jpg$/);
    if (image) {
      const body = await disk.read(path.join(IMAGES_DIR, image[1], `${image[2]}.jpg`));
      if (body) {
        res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'public, max-age=86400' });
        res.end(body);
      } else {
        res.writeHead(404).end();
      }
      return;
    }
    // Client-side routes are real paths now, not #hashes, so a hard load or a
    // refresh of /album/<id> arrives here as a path the server has never heard
    // of. Hand anything left to the app and let its router decide.
    //
    // Scoped by exclusion rather than by listing the routes: the route table
    // lives in TypeScript in another repository and this file cannot import it,
    // so anything under /api or /img keeps its honest 404 — a mistyped endpoint
    // must not answer 200 with a page — and everything else gets the document.
    if (req.method === 'GET' && !url.pathname.startsWith('/api/') && !url.pathname.startsWith('/img/')) {
      res.writeHead(200, { 'content-type': ui.document.type, 'cache-control': 'no-cache' });
      res.end(await ui.document.read() ?? '');
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  } catch (err) {
    const gone = /unable to open/i.test((err as Error).message ?? '');
    if (!gone) console.error(err);
    if (res.ended) return;
    res.writeHead(gone ? 503 : 500, { 'content-type': 'text/plain' });
    res.end(gone ? 'database not created yet — wait for the first export run' : `error: ${(err as Error).message}`);
  }
}

/**
 * Work the app does on its own clock. This file keeps no timers: the host runs
 * these on whatever clock it has (an interval in Node, a Durable Object alarm
 * in workerd) through background.ts.
 */
export const backgroundJobs = (): BackgroundJob[] => [
  /**
   * Drain queued listens to ListenBrainz.
   *
   * On a clock rather than inline with the play that created them: a listen is
   * worth keeping even when the network is not there, and a submission failure
   * must never surface as a failed play. The first pass runs shortly after
   * boot so a restart picks up anything stranded by the last one.
   */
  ...(listenbrainz.enabled ? [{
    name: 'listenbrainz', firstAfterMs: 10_000, everyMs: 5 * 60_000,
    async run() {
      try {
        const sent = await listenbrainz.flush();
        if (sent) console.log(`listenbrainz: submitted ${sent} listen(s)`);
      } catch (err) { console.error('listenbrainz flush:', (err as Error).message); }
    },
  }] : []),
  /**
   * Favourites are standing orders. A short while after boot and every six
   * hours, ask the archive for every song they cover, so an album the crawl
   * found last night for a favourited artist is queued without anyone
   * clicking anything.
   */
  {
    name: 'likes-sweep', firstAfterMs: 60_000, everyMs: 6 * 60 * 60_000,
    run() {
      try {
        const counts = sweepLikes();
        if (counts.queued) console.log(`likes: swept ${counts.likes} favourite(s), queued ${counts.queued} song(s)`);
      } catch (err) { console.error('likes sweep:', (err as Error).message); }
    },
  },
  /**
   * Build the Jellyfin index now rather than on someone's first press of play.
   * A cold one costs ~17s; paying it at boot means no listener ever does. It
   * fails harmlessly while eliot is asleep - status() reports that honestly and
   * the next lookup tries again.
   */
  {
    name: 'jellyfin-index', firstAfterMs: 0, everyMs: null,
    async run() {
      await jellyfin.refresh(true).catch(() => { /* archive offline: nothing to index yet */ });
    },
  },
];
