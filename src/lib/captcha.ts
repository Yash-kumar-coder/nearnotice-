type Turnstile = {
  render: (element: HTMLElement, options: {
    sitekey: string;
    callback: (token: string) => void;
    'error-callback': () => void;
  }) => string;
  remove: (id: string) => void;
};

declare global {
  interface Window { turnstile?: Turnstile }
}

export async function captchaToken() {
  const sitekey = import.meta.env.VITE_CAPTCHA_SITE_KEY;
  if (!sitekey) return undefined;
  const failure = new Error('Verification failed. Please try again.');
  if (!window.turnstile) {
    await new Promise<void>((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
      const timer = setTimeout(() => reject(failure), 15000);
      script.onload = () => { clearTimeout(timer); resolve(); };
      script.onerror = () => { clearTimeout(timer); reject(failure); };
      document.head.append(script);
    });
  }
  const widget = window.turnstile;
  if (!widget) throw failure;
  const dialog = document.createElement('dialog');
  dialog.setAttribute('aria-label', 'Verify you are human');
  const container = document.createElement('div');
  const cancel = document.createElement('button');
  cancel.textContent = 'Cancel';
  cancel.onclick = () => dialog.close();
  dialog.append(container, cancel);
  document.body.append(dialog);
  let id: string | undefined;
  try {
    dialog.showModal();
    return await new Promise<string>((resolve, reject) => {
      dialog.onclose = () => reject(failure);
      id = widget.render(container, { sitekey, callback: resolve, 'error-callback': () => reject(failure) });
    });
  } finally {
    if (id) widget.remove(id);
    dialog.remove();
  }
}
