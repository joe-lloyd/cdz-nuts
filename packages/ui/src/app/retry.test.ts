import { expect, test, vi } from 'vitest';

vi.mock('./Shell.tsx', () => ({ Shell: () => null }));
const { retryWhileConnecting } = await import('./App.tsx');
const { ApiError } = await import('../api/client.ts');

test('a page keeps trying while the way home is still coming up', () => {
  const starting = new ApiError('No route to home yet', 503);
  expect(retryWhileConnecting(0, starting)).toBe(true);
  expect(retryWhileConnecting(9, starting)).toBe(true);
  expect(retryWhileConnecting(10, starting)).toBe(false);
  expect(retryWhileConnecting(5, new ApiError('Could not reach home', 502))).toBe(true);
});

test('anything else gets the one retry it always had', () => {
  expect(retryWhileConnecting(0, new ApiError('not found', 404))).toBe(true);
  expect(retryWhileConnecting(1, new ApiError('not found', 404))).toBe(false);
  expect(retryWhileConnecting(1, new Error('offline'))).toBe(false);
});
