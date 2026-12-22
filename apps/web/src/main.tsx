import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '../../../design/system/tokens.css';
import './style.css';
import { App } from './App.tsx';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

// 데스크톱 앱(Tauri)은 화면 파일을 앱 안에 담고 있어 서비스 워커가 필요 없다.
if (import.meta.env.PROD && 'serviceWorker' in navigator && !('isTauri' in window)) {
  navigator.serviceWorker.register('/sw.js').catch((error: unknown) => {
    console.error('서비스 워커를 등록하지 못했습니다.', error);
  });
}
