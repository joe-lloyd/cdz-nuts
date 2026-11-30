import assert from 'node:assert/strict';
import test from 'node:test';
import { creditArtistIds } from './credits.ts';

const catalogue = new Map([
  ['opeth', 'opeth'], ['steven wilson', 'sw'], ['simon & garfunkel', 'sg'], ['mikael akerfeldt', 'ma'],
]);
const exact = (name: string) => catalogue.get(name.toLowerCase()) ?? null;

test('a credit joining several artists names every one of them', () => {
  assert.deepEqual(creditArtistIds('Opeth & Steven Wilson', exact), ['opeth', 'sw']);
  assert.deepEqual(creditArtistIds('Opeth, Steven Wilson', exact), ['opeth', 'sw']);
  assert.deepEqual(creditArtistIds('Opeth,Steven Wilson', exact), ['opeth', 'sw']);
  assert.deepEqual(creditArtistIds('Opeth feat. Steven Wilson', exact), ['opeth', 'sw']);
  assert.deepEqual(creditArtistIds('Opeth / Steven Wilson x Mikael Akerfeldt', exact), ['opeth', 'sw', 'ma']);
});

test('a name with a joiner in it stays one artist when it is one', () => {
  assert.deepEqual(creditArtistIds('Simon & Garfunkel', exact), ['sg']);
});

test('unknown names are left out, and each artist is named once', () => {
  assert.deepEqual(creditArtistIds('Opeth & Nobody', exact), ['opeth']);
  assert.deepEqual(creditArtistIds('Opeth, Opeth', exact), ['opeth']);
  assert.deepEqual(creditArtistIds('Nobody', exact), []);
  assert.deepEqual(creditArtistIds('', exact), []);
  assert.deepEqual(creditArtistIds(null, exact), []);
});
