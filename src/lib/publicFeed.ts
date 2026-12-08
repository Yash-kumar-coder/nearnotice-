import type { PublicNotice } from '../types/database.types';

export const apiUrl: string = (import.meta.env.VITE_API_URL ?? '').trim().replace(/\/+$/, '');

type Cursor = { createdAt: string; id: string };
type FeedPage = { data: PublicNotice[]; nextCursor: Cursor | null };

export async function fetchPublicFeed(
  input: { limit: number; category?: string; search: string; cursor: Cursor | null; nearby?: { lat: number; lng: number } },
  signal: AbortSignal,
): Promise<FeedPage> {
  const query = new URLSearchParams({ limit: String(input.limit) });
  if (input.category) query.set('category', input.category);
  if (input.search.trim()) query.set('q', input.search.trim().slice(0, 100));
  if (input.cursor) {
    query.set('createdAt', input.cursor.createdAt);
    query.set('id', input.cursor.id);
  }
  if (input.nearby) {
    query.set('lat', input.nearby.lat.toFixed(3));
    query.set('lng', input.nearby.lng.toFixed(3));
  }
  const response = await fetch(`${apiUrl}/feed?${query}`, { signal, credentials: 'omit' });
  if (!response.ok) throw new Error(`Feed request failed (${response.status})`);
  return response.json() as Promise<FeedPage>;
}
