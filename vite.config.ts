import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

/** writes sw.js with the list of files this build made, so the whole app is cached on the first visit */
function serviceWorker(): Plugin {
  let root = '';
  return {
    name: 'service-worker',
    apply: 'build',
    configResolved(c) { root = c.root; },
    generateBundle: {
      order: 'post',
      async handler(_, bundle) {
        // js, css, and the fonts the app sets type in. the other alphabets and the old .woff copies load if ever asked for
        const files = Object.keys(bundle).filter((f) => /\.(js|css)$/.test(f) || /-latin-(?!ext).*\.woff2$/.test(f)).sort();
        const html = bundle['index.html'];
        if (!files.some((f) => f.endsWith('.js')) || html?.type !== 'asset') this.error('service worker: the build has no js or no index.html');
        const src = await this.fs.readFile(`${root}/src/sw.js`, { encoding: 'utf8' });
        const id = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(files.join() + String(html.source) + src));
        const build = Array.from(new Uint8Array(id).slice(0, 6), (b) => b.toString(16).padStart(2, '0')).join('');
        this.emitFile({
          type: 'asset', fileName: 'sw.js',
          source: src.replace('__BUILD__', build).replace("['__FILES__']", JSON.stringify(files.map((f) => `./${f}`))),
        });
      },
    },
  };
}

export default defineConfig({
  plugins: [react(), serviceWorker()],
  base: './',
});
