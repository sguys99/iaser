// 시안 전체의 로고 교체 지점. 모든 시안은 <span class="logo" data-logo="symbol|horizontal" data-size="20"></span>만 쓰고
// 로고 모양은 이 파일의 SYMBOL 하나로 바꾼다. 지금 값은 새 로고 선택 전 임시 표식이다(A3 재구성본은 2026-12-19 반려).
(() => {
  const TEMP = true; // 새 로고를 고르면 SYMBOL을 바꾸고 false로 둔다
  const SYMBOL = (s) => `<svg viewBox="0 0 24 24" width="${s}" height="${s}" aria-hidden="true" focusable="false">
    <rect x="2.5" y="2.5" width="19" height="19" rx="4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-dasharray="3 2"/>
    <circle cx="12" cy="12" r="2.5" fill="var(--brand-citron)" stroke="currentColor" stroke-width="1"/></svg>`;
  for (const el of document.querySelectorAll('[data-logo]')) {
    const size = Number(el.dataset.size || 20);
    const label = TEMP ? 'iaser 로고 자리(임시)' : 'iaser';
    el.setAttribute('role', 'img');
    el.setAttribute('aria-label', label);
    el.style.cssText += ';display:inline-flex;align-items:center;gap:' + Math.round(size * 0.4) + 'px;color:var(--logo-line);line-height:1';
    el.innerHTML = SYMBOL(size) + (el.dataset.logo === 'horizontal'
      ? `<span style="font:var(--fw-bold) ${Math.round(size * 0.9)}px/1 var(--font-sans);color:var(--text);letter-spacing:-0.01em">iaser</span>`
      : '');
  }
})();
