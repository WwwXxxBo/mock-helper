import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    target: 'chrome126',
    rollupOptions: {
      input: {
        popup: 'popup.html',
        options: 'options.html',
        background: 'src/background.ts',
      },
      output: {
        entryFileNames: ({ name }) => name === 'background' ? 'background.js' : 'assets/[name]-[hash].js',
      },
    },
  },
});
