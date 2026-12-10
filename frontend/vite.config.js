import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// npm run web  ->  http://127.0.0.1:5173
// The page talks to the Master (:3000), the nodes (:4001-4005) and the controller (:4100)
// directly; all three allow it through CORS.
export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: { host: '127.0.0.1', port: 5173, open: true },
  preview: { host: '127.0.0.1', port: 4173 },
});
