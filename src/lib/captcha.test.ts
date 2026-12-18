import { expect, it, vi } from 'vitest';
import { captchaToken } from './captcha';

it('returns a fresh challenge token and removes the widget', async () => {
  vi.stubEnv('VITE_CAPTCHA_SITE_KEY', 'test');
  vi.stubGlobal('turnstile', {
    render: (_: HTMLElement, options: { callback: (token: string) => void }) => {
      options.callback('verified');
      return 'widget';
    },
    remove: vi.fn(),
  });
  HTMLDialogElement.prototype.showModal = vi.fn();
  expect(await captchaToken()).toBe('verified');
  expect(window.turnstile?.remove).toHaveBeenCalledWith('widget');
  expect(document.querySelector('dialog')).toBeNull();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
