import { Link } from 'react-router-dom';

import { useRecent } from '../api/hooks.ts';
import type { Recent } from '../api/types.ts';
import { ago } from '../lib/format.ts';
import { AlbumCell, TrackRow } from './rows.tsx';
import { Collage, coversOf, GenreChips, Pic, PLAY_ICON, useNowPlaying } from './primitives.tsx';
import { PlayScope, usePlayFromScope } from './PlayScope.tsx';

/**
 * Recently played, as cards and rows.
 *
 * The server lists what you played it as: an album you put on is an album,
 * a song you clicked on its own is a song. Home mixes the two (with any
 * playlists and stations), and each library page shows its own kind.
 */

type RecentAlbum = Recent['albums'][number];
type RecentSong = Recent['songs'][number];
type RecentPlaylist = Recent['playlists'][number];
type RecentStation = Recent['stations'][number];
type RecentArtist = Recent['artists'][number];

export type RecentEntry =
  | { type: 'album'; at: string; key: string; album: RecentAlbum }
  | { type: 'song'; at: string; key: string; song: RecentSong }
  | { type: 'playlist'; at: string; key: string; playlist: RecentPlaylist }
  | { type: 'station'; at: string; key: string; station: RecentStation }
  | { type: 'artist'; at: string; key: string; artist: RecentArtist };

/**
 * Albums, songs, playlists and stations in one list, newest first, with the
 * artists that were played as artists. An artist only heard on a song is in
 * the Artists list, not here: the song or album already stands for it.
 */
export function mixRecent(recent: Recent | undefined): RecentEntry[] {
  if (!recent) return [];
  const entries: RecentEntry[] = [
    ...recent.albums.map((album) => ({ type: 'album' as const, at: album.played_at, key: `album:${album.id}`, album })),
    ...recent.songs.map((song) => ({ type: 'song' as const, at: song.played_at, key: `song:${song.id}`, song })),
    ...recent.playlists.map((playlist) => ({ type: 'playlist' as const, at: playlist.played_at, key: `playlist:${playlist.id}`, playlist })),
    ...recent.stations.map((station) => ({ type: 'station' as const, at: station.played_at, key: `station:${station.id}`, station })),
    ...recent.artists.filter((artist) => artist.chosen)
      .map((artist) => ({ type: 'artist' as const, at: artist.played_at, key: `artist:${artist.id}`, artist })),
  ];
  return entries.sort((a, b) => String(b.at).localeCompare(String(a.at)));
}

const when = (iso: string | null | undefined): string | undefined => (iso ? ago(iso) : undefined);

/** One card of any kind. */
export function RecentCard({ entry }: { entry: RecentEntry }) {
  switch (entry.type) {
    case 'album':
      return (
        <AlbumCell
          album={entry.album}
          when={entry.album.autoplay ? `autoplay · ${when(entry.at)}` : when(entry.at)}
        />
      );
    case 'song': return <SongCard song={entry.song} />;
    case 'playlist': return <PlaylistCard playlist={entry.playlist} />;
    case 'station': return <StationCard station={entry.station} />;
    case 'artist': return <ArtistCard artist={entry.artist} />;
  }
}

/**
 * A song as a card. The cover plays it, as the song alone: it was picked on
 * its own last time, so it is picked on its own again.
 */
function SongCard({ song }: { song: RecentSong }) {
  return <PlayScope tracks={[song]}><SongCardBody song={song} /></PlayScope>;
}

function SongCardBody({ song }: { song: RecentSong }) {
  const play = usePlayFromScope();
  const state = useNowPlaying(song.id);
  const albumHref = song.album_id ? `/album/${song.album_id}` : null;
  return (
    <div className={`al-card recent-song${state}`}>
      <button className="al-art recent-play" type="button" aria-label={`Play ${song.name}`} onClick={() => play(song)}>
        <Pic
          kind="albums" id={song.album_id} cdn={song.image_url} name={song.album ?? song.name}
          overlay={<>
            <span className="recent-play-icon" aria-hidden="true">{PLAY_ICON}</span>
            {song.played_at ? <span className="al-when">{ago(song.played_at)}</span> : null}
          </>}
        />
      </button>
      <div className="al-body">
        <b>{song.name}</b>
        <span className="sub">{song.artists ?? ''}</span>
        <span className="sub dim">
          Song{song.album ? <> · {albumHref ? <Link to={albumHref}>{song.album}</Link> : song.album}</> : null}
        </span>
      </div>
    </div>
  );
}

function PlaylistCard({ playlist }: { playlist: RecentPlaylist }) {
  const href = `/playlist/${playlist.id}`;
  const songs = playlist.synced_tracks ?? playlist.total_tracks;
  return (
    <div className="al-card pl-card">
      <Link className="al-art" to={href} tabIndex={-1} aria-hidden="true">
        <Collage covers={coversOf(playlist)} name={playlist.name} lazy />
        {playlist.played_at ? <span className="al-when">{ago(playlist.played_at)}</span> : null}
      </Link>
      <div className="al-body">
        <b><Link to={href}>{playlist.name}</Link></b>
        <span className="sub">Playlist{songs ? ` · ${songs} songs` : ''}</span>
      </div>
    </div>
  );
}

/** Where a station lives and what it is called, from its path under /radio/. */
export function stationLink(station: RecentStation): { href: string; label: string } {
  if (station.kind === 'track') {
    const [id = '', query = ''] = station.seed.split(/\?(.*)/s);
    const title = new URLSearchParams(query).get('title');
    return {
      href: `/radio/track/${encodeURIComponent(id)}${query ? `?${query}` : ''}`,
      label: title ? `Songs like ${title}` : 'Song radio',
    };
  }
  const href = `/radio/${station.kind}/${encodeURIComponent(station.seed)}`;
  if (station.kind === 'stats') return { href, label: 'Your top tracks' };
  if (station.kind === 'recs') return { href, label: 'Recommended for you' };
  return { href, label: `${station.seed} radio` };
}

function StationCard({ station }: { station: RecentStation }) {
  const { href, label } = stationLink(station);
  return (
    <div className="al-card recent-station">
      <Link className="al-art" to={href} tabIndex={-1} aria-hidden="true">
        <span className="station-tile"><span className="station-wave"><i /><i /><i /><i /></span></span>
        {station.played_at ? <span className="al-when">{ago(station.played_at)}</span> : null}
      </Link>
      <div className="al-body">
        <b><Link to={href}>{label}</Link></b>
        <span className="sub">Radio station</span>
      </div>
    </div>
  );
}

/** An artist among albums and songs: the same card, with the round picture. */
function ArtistCard({ artist }: { artist: RecentArtist }) {
  const href = `/artist/${encodeURIComponent(artist.id)}`;
  return (
    <div className="al-card recent-artist">
      <Link className="al-art" to={href} tabIndex={-1} aria-hidden="true">
        <Pic kind="artists" id={artist.id.startsWith('local-artist:') ? null : artist.id} cdn={artist.image_url} name={artist.name} />
        {/* Outside the picture, which is round and would clip it. */}
        {artist.played_at ? <span className="al-when">{ago(artist.played_at)}</span> : null}
      </Link>
      <div className="al-body">
        <b><Link to={href}>{artist.name}</Link></b>
        <span className="sub">Artist</span>
      </div>
    </div>
  );
}

function ArtistCell({ artist }: { artist: Recent['artists'][number] }) {
  return (
    <div className="cell">
      <Link to={`/artist/${encodeURIComponent(artist.id)}`}>
        <Pic kind="artists" id={artist.id.startsWith('local-artist:') ? null : artist.id} cdn={artist.image_url} name={artist.name} />
        <div className="nm">{artist.name}</div>
      </Link>
      <div className="sub">{artist.played_at ? `Played ${ago(artist.played_at)}` : ''}</div>
      <GenreChips json={artist.genres} />
    </div>
  );
}

/** The grid of artists, for the Artists page and Recently played. */
export function RecentArtistGrid({ artists, row = false }: { artists: Recent['artists']; row?: boolean }) {
  return (
    <div className={`grid${row ? ' recent-row' : ''}`}>
      {artists.map((artist) => <ArtistCell key={artist.id} artist={artist} />)}
    </div>
  );
}

/** Songs as rows, played as songs: each one counts as picked on its own. */
export function RecentSongRows({ songs }: { songs: Recent['songs'] }) {
  return (
    <PlayScope tracks={songs}>
      <div className="rows">
        {songs.map((song) => <TrackRow key={song.id} track={song} date={when(song.played_at)} />)}
      </div>
    </PlayScope>
  );
}

/** A heading with a link to the full list. */
function Head({ id, title, to }: { id: string; title: string; to: string }) {
  return (
    <div className="section-head">
      <h2 id={id}>{title}</h2>
      <Link to={to}>See all</Link>
    </div>
  );
}

/** Home: the last few things played, albums and songs alike, one row. */
export function RecentlyPlayedRow() {
  const { data, isPending } = useRecent();
  const entries = mixRecent(data).slice(0, 6);
  // Held open while it loads, so the page does not jump when it arrives.
  if (isPending) return <RecentRowPlaceholder />;
  if (!entries.length) return null;
  return (
    <section className="recent" aria-labelledby="recently-played-head">
      <Head id="recently-played-head" title="Recently played" to="/plays" />
      <div className="al-grid recent-row">
        {entries.map((entry) => <RecentCard key={entry.key} entry={entry} />)}
      </div>
    </section>
  );
}

/** Six empty cards the size of the real ones. */
function RecentRowPlaceholder() {
  return (
    <section className="recent" aria-busy="true" aria-label="Loading recently played">
      <Head id="recently-played-loading" title="Recently played" to="/plays" />
      <div className="al-grid recent-row" aria-hidden="true">
        {Array.from({ length: 6 }, (_, i) => (
          <div className="al-card recent-placeholder" key={i}>
            <span className="al-art" />
            {/* A title and two lines under it, as the real cards have. */}
            <div className="al-body"><span /><span /><span /></div>
          </div>
        ))}
      </div>
    </section>
  );
}

/** The Albums page's row. */
export function RecentAlbumsRow() {
  const { data } = useRecent();
  const albums = (data?.albums ?? []).slice(0, 6);
  if (!albums.length) return null;
  return (
    <section className="recent" aria-labelledby="recent-albums-head">
      <Head id="recent-albums-head" title="Recently played" to="/plays?view=albums" />
      <div className="al-grid recent-row">
        {albums.map((album) => <RecentCard key={album.id} entry={{ type: 'album', at: album.played_at, key: album.id ?? '', album }} />)}
      </div>
    </section>
  );
}

/** The Artists page's row. */
export function RecentArtistsRow() {
  const { data } = useRecent();
  const artists = (data?.artists ?? []).slice(0, 6);
  if (!artists.length) return null;
  return (
    <section className="recent" aria-labelledby="recent-artists-head">
      <Head id="recent-artists-head" title="Recently played" to="/plays?view=artists" />
      <RecentArtistGrid artists={artists} row />
    </section>
  );
}

/** The Liked songs page's few rows. */
export function RecentSongsRow() {
  const { data } = useRecent();
  const songs = (data?.songs ?? []).slice(0, 5);
  if (!songs.length) return null;
  return (
    <section className="recent" aria-labelledby="recent-songs-head">
      <Head id="recent-songs-head" title="Recently played" to="/plays?view=songs" />
      <RecentSongRows songs={songs} />
    </section>
  );
}
