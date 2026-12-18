import { expect, it, vi } from 'vitest';
import { SupportService } from './supportService';

const session = vi.hoisted(() => vi.fn());
vi.mock('../lib/supabase', () => ({ supabase: { auth: { getSession: session } } }));
vi.mock('../lib/publicFeed', () => ({ apiUrl: 'https://api.test.invalid' }));

it('rejects guests and never acknowledges a throttled report', async () => {
  const request = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 429 }));
  session.mockResolvedValueOnce({ data: { session: null } });
  await expect(SupportService.reportNotice('id', 'Spam', null)).rejects.toThrow('sign in');
  expect(request).not.toHaveBeenCalled();
  session.mockResolvedValueOnce({ data: { session: { access_token: 'test' } } });
  await expect(SupportService.reportNotice('id', 'Spam', null)).rejects.toThrow('Submission failed');
  expect(request).toHaveBeenCalledWith('https://api.test.invalid/reports', expect.objectContaining({
    headers: expect.objectContaining({ Authorization: 'Bearer test' }),
    body: JSON.stringify({ notice_id: 'id', reason: 'Spam', details: null }),
  }));
  request.mockRestore();
});
