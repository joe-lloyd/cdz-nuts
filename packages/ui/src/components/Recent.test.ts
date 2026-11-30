import { expect, test } from 'vitest';

import type { Recent } from '../api/types.ts';
import { mixRecent, stationLink } from './Recent.tsx';

test('Home mixes albums, songs, playlists and stations, newest first', () => {
  const recent: Recent = {
    albums: [{ id: 'al', name: 'Album', played_at: '2026-11-03T10:00:00.000Z' }],
    songs: [{ id: 'so', name: 'Song', played_at: '2026-11-04T10:00:00.000Z' }],
    artists: [
      { id: 'ar', name: 'Artist', played_at: '2026-11-05T10:00:00.000Z' },
      { id: 'chosen', name: 'Chosen', played_at: '2026-11-02T12:00:00.000Z', chosen: 1 },
    ],
    playlists: [{ id: 'pl', name: 'Playlist', played_at: '2026-11-01T10:00:00.000Z' }],
    stations: [{ id: 'artist/Opeth', kind: 'artist', seed: 'Opeth', played_at: '2026-11-02T10:00:00.000Z' }],
  };
  // Home shows what you put on: an artist only when played as the artist.
  expect(mixRecent(recent).map((entry) => entry.key)).toEqual([
    'song:so', 'album:al', 'artist:chosen', 'station:artist/Opeth', 'playlist:pl',
  ]);
  expect(mixRecent(undefined)).toEqual([]);
});

test('a station opens again where it was played from', () => {
  expect(stationLink({ id: 'artist/AC/DC', kind: 'artist', seed: 'AC/DC', played_at: '' }))
    .toEqual({ href: '/radio/artist/AC%2FDC', label: 'AC/DC radio' });
  expect(stationLink({ id: 'stats/joe', kind: 'stats', seed: 'joe', played_at: '' }))
    .toEqual({ href: '/radio/stats/joe', label: 'Your top tracks' });
  expect(stationLink({ id: 'track/t1?artist=Opeth&title=Bleak', kind: 'track', seed: 't1?artist=Opeth&title=Bleak', played_at: '' }))
    .toEqual({ href: '/radio/track/t1?artist=Opeth&title=Bleak', label: 'Songs like Bleak' });
  // Only a song station carries a query: an artist may be called "?".
  expect(stationLink({ id: 'artist/?', kind: 'artist', seed: '?', played_at: '' }))
    .toEqual({ href: '/radio/artist/%3F', label: '? radio' });
});
