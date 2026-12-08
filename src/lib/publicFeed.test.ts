import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetModules();
});

it('sends a credential-free feed request with the existing cursor and approximate location', async () => {
  vi.stubEnv('VITE_API_URL', 'https://api.test.invalid/');
  const { fetchPublicFeed } = await import('./publicFeed');
  const result = { data: [], nextCursor: null };
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json(result));
  const signal = new AbortController().signal;
  const cursor = { createdAt: '2026-01-01T12:00:00.010001Z', id: 'notice-id' };
  expect(await fetchPublicFeed({
    limit: 12, category: 'Jobs & Gigs', search: '  help ', cursor, nearby: { lat: 25.61234, lng: 85.12345 },
  }, signal)).toEqual(result);
  const [url, options] = fetch.mock.calls[0];
  const request = new URL(String(url));
  expect(request.origin + request.pathname).toBe('https://api.test.invalid/feed');
  expect(Object.fromEntries(request.searchParams)).toEqual({
    limit: '12', category: 'Jobs & Gigs', q: 'help', ...cursor, lat: '25.612', lng: '85.123',
  });
  expect(options).toEqual({ credentials: 'omit', signal });
});
