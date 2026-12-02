import assert from 'node:assert/strict';
import test from 'node:test';
import { indexInstalledTracks, matchInstalledTrack } from './installed-tracks.ts';
import type { LocalTrack } from './upgrades.ts';
const track = (extra: Partial<LocalTrack>): LocalTrack => ({
  id: 'localtrack-1', album_id: 'album', name: 'Song', artists: 'Artist', album: 'Studio',
  duration_ms: 180000, track_number: null, codec: 'opus', standalone: true, path: '/file.opus', added_at: '', ...extra,
});

test('titles in other scripts match only themselves, and empty titles match nothing', () => {
  const index = indexInstalledTracks([
    track({ id: 'ja', name: '日本語' }), track({ id: 'zh', name: '中文' }), track({ id: 'none', name: '???' }),
  ]);
  assert.equal(index.size, 2);
  assert.equal(matchInstalledTrack(index, 'Artist', '日本語')?.id, 'ja');
  assert.equal(matchInstalledTrack(index, 'Artist', '中文')?.id, 'zh');
  assert.equal(matchInstalledTrack(index, 'Artist', '別の曲'), undefined);
  assert.equal(matchInstalledTrack(index, 'Artist', '!!!'), undefined);
  assert.equal(matchInstalledTrack(index, '', ''), undefined);
});

test('same-name recordings use duration and album hints, retaining every indexed candidate', () => {
  const live = track({ id: 'live', album: 'Live', duration_ms: 500000 });
  const compilation = track({ id: 'compilation', album: 'Compilation' });
  const studio = track({ id: 'studio' });
  const index = indexInstalledTracks([live, compilation, studio]);
  assert.equal(matchInstalledTrack(index, 'Artist', 'Song', { album: 'Studio', durationMs: 180000 })?.id, 'studio');
  assert.equal(matchInstalledTrack(index, 'Artist', 'Song', { durationMs: 500000 })?.id, 'live');
  assert.equal(matchInstalledTrack(index, 'Artist', 'Song', { durationMs: 900000 }), undefined);
});


test('conflicting known recording IDs cannot share an installed file', () => {
  const index = indexInstalledTracks([track({ recording_mbid: 'studio-recording' })]);
  assert.equal(matchInstalledTrack(index, 'Artist', 'Song', { recordingMbid: 'live-recording' }), undefined);
  assert.equal(matchInstalledTrack(index, 'Artist', 'Song', { recordingMbid: 'STUDIO-RECORDING' })?.id, 'localtrack-1');
});
