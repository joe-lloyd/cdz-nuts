import { createContext, use, type ReactNode } from 'react';

import { player, type QueueItem } from '../player/engine.ts';
import { usePlayer } from '../player/usePlayer.ts';
import type { PlayContext, Track } from '../api/types.ts';

/**
 * The list a play button belongs to.
 *
 * This replaces `setQueueFromButtons`, which rebuilt the queue by reading six
 * `data-*` attributes back out of the rendered DOM and scoping the search to
 * `.rows` or `#main`. That worked, but it meant the queue could only contain
 * what happened to be on screen, and it coupled playback to markup.
 *
 * Here the scope carries the data directly, so a row renders from the same
 * objects the queue is built from and nothing is serialised through the DOM.
 */
interface Scope {
  tracks: Track[];
  /** A station should not continue into album autoplay when it runs out. */
  continueAfter: boolean;
  /**
   * What the list is, for "recently played": an album, a playlist, a station.
   * A list that is none of those (liked songs, search, a history) has none,
   * and each song in it then counts as a song.
   */
  context?: PlayContext | undefined;
}

const PlayScopeContext = createContext<Scope | null>(null);

export function PlayScope({ tracks, continueAfter = true, context, children }: {
  tracks: Track[];
  continueAfter?: boolean | undefined;
  context?: PlayContext | undefined;
  children: ReactNode;
}) {
  return <PlayScopeContext value={{ tracks, continueAfter, context }}>{children}</PlayScopeContext>;
}

/** A song played as part of `context`, or as itself when the list is no collection. */
const playedAs = (t: Track, context: PlayContext | undefined): PlayContext =>
  context ?? { kind: 'track', id: t.id };

export const toQueueItem = (t: Track, context?: PlayContext): QueueItem => ({
  id: t.id,
  name: t.name || 'Unknown track',
  artists: t.artists ?? t.artist_name ?? '',
  durationMs: Number(t.duration_ms ?? 0),
  albumId: t.album_id ?? '',
  imageUrl: t.image_url ?? '',
  recordingMbid: t.recording_mbid ?? null,
  context: playedAs(t, context),
});

/** Start playback from a track, queueing the whole scope it sits in. */
export function usePlayFromScope(): (track: Track) => void {
  const scope = use(PlayScopeContext);
  return (track: Track) => {
    // Without a scope the track plays alone, which is the honest fallback --
    // better than silently queueing something the user cannot see.
    const list = scope?.tracks.length ? scope.tracks : [track];
    // The song you clicked is a song you chose; the rest of the list plays on
    // as what it is, so an album you then hear out is listed as the album.
    // By position, so a list holding the song twice marks only the one clicked.
    const index = list.findIndex((t) => t.id === track.id);
    const items = list.map((t, i) => (i === index
      ? toQueueItem(t, { kind: 'track', id: t.id })
      : toQueueItem(t, scope?.context)));
    player.setQueue(items, track.id, scope?.continueAfter ?? true);
    void player.playAt(Math.max(0, index));
  };
}

/** Play a whole list from the top — the "Play album" / "Play station" button. */
export function usePlayAll(): (tracks: Track[], continueAfter?: boolean, context?: PlayContext) => void {
  return (tracks, continueAfter = true, context) => {
    const playable = tracks.filter((t) => t.id);
    if (!playable.length) return;
    player.setQueue(playable.map((t) => toQueueItem(t, context)), playable[0]!.id, continueAfter);
    void player.playAt(0);
  };
}

/**
 * A collection's Play button, which knows when that collection is the one
 * playing: then it pauses and resumes instead of starting over.
 */
export function CollectionPlay({ tracks, label, context }: {
  tracks: Track[]; label: string; context?: PlayContext | undefined;
}) {
  const playAll = usePlayAll();
  const p = usePlayer();
  const here = tracks.some((t) => t.id === p.currentId);
  const playing = here && p.state === 'playing';
  return (
    <button
      className="primary-action play-album" type="button"
      onClick={() => (here ? player.toggle() : playAll(tracks, true, context))}
    >
      {playing ? PAUSE_GLYPH : PLAY_GLYPH} {playing ? 'Pause' : here ? 'Resume' : label}
    </button>
  );
}

const PLAY_GLYPH = <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m8 5 11 7-11 7z" /></svg>;
const PAUSE_GLYPH = <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 5h4v14H7zm6 0h4v14h-4z" /></svg>;
