import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, expect, test, vi } from 'vitest';

import type { PlayContext, Track } from '../api/types.ts';

// What is under test is the queue a click builds, and above all what each
// song is marked as having been played from: "recently played" lists an
// album only when it was played as one.
const player = { setQueue: vi.fn(), playAt: vi.fn(), toggle: vi.fn(), notify: vi.fn(), subscribe: () => () => {} };
const snapshot = { currentId: null as string | null, state: 'idle' as string };
vi.mock('../player/engine.ts', () => ({ player }));
vi.mock('../player/usePlayer.ts', () => ({ usePlayer: () => snapshot, player }));

const { CollectionPlay, PlayScope } = await import('./PlayScope.tsx');
const { PlayControl } = await import('./primitives.tsx');

const track = (id: string): Track => ({ id, name: `Song ${id}`, artists: 'Band', duration_ms: 200_000, quality: 'lossless' });
const tracks = [track('a'), track('b'), track('c')];
const album: PlayContext = { kind: 'album', id: 'album-1' };

type Queued = { id: string; context?: PlayContext };
const queued = (): Queued[] => (player.setQueue.mock.calls.at(-1)?.[0] ?? []) as Queued[];

beforeEach(() => { player.setQueue.mockClear(); player.playAt.mockClear(); });

test('the song clicked is played as a song, and the rest of its album as the album', () => {
  render(<MemoryRouter><PlayScope tracks={tracks} context={album}>
    {tracks.map((t) => <PlayControl key={t.id} track={t} />)}
  </PlayScope></MemoryRouter>);
  fireEvent.click(screen.getByRole('button', { name: 'Play Song b' }));
  expect(queued().map(({ id, context }) => ({ id, context }))).toEqual([
    { id: 'a', context: album },
    { id: 'b', context: { kind: 'track', id: 'b' } },
    { id: 'c', context: album },
  ]);
  expect(player.playAt).toHaveBeenCalledWith(1);
});

test('a list that is no collection plays each of its songs as songs', () => {
  render(<MemoryRouter><PlayScope tracks={tracks}>
    {tracks.map((t) => <PlayControl key={t.id} track={t} />)}
  </PlayScope></MemoryRouter>);
  fireEvent.click(screen.getByRole('button', { name: 'Play Song a' }));
  expect(queued().map((item) => item.context)).toEqual([
    { kind: 'track', id: 'a' }, { kind: 'track', id: 'b' }, { kind: 'track', id: 'c' },
  ]);
});

test('Play album plays every song as the album', () => {
  render(<MemoryRouter><CollectionPlay tracks={tracks} label="Play album" context={album} /></MemoryRouter>);
  fireEvent.click(screen.getByRole('button', { name: /play album/i }));
  expect(queued().map((item) => item.context)).toEqual([album, album, album]);
  expect(player.playAt).toHaveBeenCalledWith(0);
});

test('a list holding the song twice marks only the copy that was clicked', () => {
  const twice = [track('a'), track('b'), track('a')];
  render(<MemoryRouter><PlayScope tracks={twice} context={album}>
    <PlayControl track={twice[0]!} />
  </PlayScope></MemoryRouter>);
  fireEvent.click(screen.getByRole('button', { name: 'Play Song a' }));
  expect(queued().map((item) => item.context)).toEqual([{ kind: 'track', id: 'a' }, album, album]);
});
