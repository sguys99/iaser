import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

const packages = fileURLToPath(new URL('./node_modules/', import.meta.url));

/** tokens.css의 글꼴 CDN 주소를 같은 버전의 npm 패키지로 바꿔 외부 요청 없이 보이게 한다. */
const localFonts: Plugin = {
  name: 'iaser:local-fonts',
  enforce: 'pre',
  transform: {
    filter: { id: /design\/system\/tokens\.css$/ },
    handler: (code) => ({
      code: code.replace(/https:\/\/cdn\.jsdelivr\.net\/npm\/([^@/]+)@[^/]+\//g, `${packages}$1/`),
      map: null,
    }),
  },
  generateBundle() {
    // OFL 1.1은 글꼴과 함께 라이선스 전문을 배포하도록 요구한다.
    this.emitFile({
      type: 'asset',
      fileName: 'licenses/pretendard.txt',
      source: readFileSync(`${packages}pretendard/dist/LICENSE.txt`),
    });
  },
};

export default defineConfig({
  // 데스크톱 개발 모드(tauri.conf.json의 devUrl)가 이 포트를 연다.
  server: { port: 5173, strictPort: true },
  plugins: [
    localFonts,
    react(),
    VitePWA({
      // 새 버전은 열린 창을 모두 닫은 뒤 적용한다. 작성 중인 지시를 지우는 자동 새로고침을 막는다. 갱신 안내는 M01에서 만든다.
      registerType: 'prompt',
      // main.tsx가 Tauri 밖에서만 등록한다.
      injectRegister: false,
      manifest: {
        id: '/',
        name: 'iaser',
        short_name: 'iaser',
        lang: 'ko',
        start_url: '/',
        display: 'standalone',
        theme_color: '#141511',
        background_color: '#141511',
        icons: [
          { src: '/icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: '/icon-512.png', sizes: '512x512', type: 'image/png' },
          { src: '/maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      workbox: {
        // 화면 파일만 미리 저장한다. runtimeCaching을 두지 않아 API 응답은 저장되지 않는다.
        globPatterns: ['**/*.{html,js,css,svg,ico,png,woff2}'],
        // shortcut: D2Coding(3MB)은 쓰는 화면이 없어 뺀다. 고정폭 글자가 처음 나오는 화면에서 이 줄을 지운다.
        globIgnores: ['**/d2coding-*'],
      },
    }),
  ],
});
