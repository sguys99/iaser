// 시안 공통 아이콘 v2 (2026-12-21). <span class="icon" data-icon="이름" [data-size="16"] [aria-label="뜻"]></span>을 인라인 SVG로 바꾼다.
// 외부 SVG의 <use>는 file://에서 막히므로 쓰지 않는다. 모든 도형은 16 격자에 그리고 화면의 선 굵기는 늘 1.5px다
// (16px 아이콘은 선 1.5, 12px 상태 표식은 선 2 × 0.75). 끝과 꺾임은 둥글게. 색은 currentColor.
// 상태 표식(mk-*) 도형은 ui.css의 .mk-* 마스크와 같다. 하나를 바꾸면 두 곳을 같이 바꾼다.
(() => {
  const F = 'fill="currentColor" stroke="none"';
  // [기본 크기, 선 굵기, 도형]
  const MK = (d) => [12, 2, d];
  const IC = (d) => [16, 1.5, d];
  const SET = {
    // 상태 표식 7종: ○ 시작 전, ◐ 진행·확인 중, ◆ 사용자 조치 필요, ✓ 완료, ✕ 실패, ■ 멈춤·종결, ‖ 보류
    'mk-wait': MK('<circle cx="8" cy="8" r="6"/>'),
    'mk-run': MK(`<circle cx="8" cy="8" r="6"/><path ${F} d="M8 2a6 6 0 0 0 0 12z"/>`),
    'mk-act': MK(`<path ${F} d="M8 1 15 8 8 15 1 8z"/>`),
    'mk-done': MK('<path stroke-width="2.25" d="M2.5 8.5 6.5 12.5 13.5 4"/>'),
    'mk-fail': MK('<path stroke-width="2.25" d="M3.5 3.5l9 9m0-9-9 9"/>'),
    'mk-end': MK(`<rect ${F} x="2.5" y="2.5" width="11" height="11" rx="1.5"/>`),
    'mk-hold': MK(`<rect ${F} x="3" y="2" width="3.5" height="12" rx="1"/><rect ${F} x="9.5" y="2" width="3.5" height="12" rx="1"/>`),

    // 기본 동작
    copy: IC('<rect x="5.5" y="5.5" width="8" height="8" rx="1.2"/><path d="M10.5 5.5V3.7a1.2 1.2 0 0 0-1.2-1.2H3.7a1.2 1.2 0 0 0-1.2 1.2v5.6a1.2 1.2 0 0 0 1.2 1.2h1.8"/>'),
    open: IC('<path d="M9.5 2.5h4v4M13.5 2.5 8 8M11.5 9.5v3a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1h3"/>'),
    add: IC('<path d="M8 3v10M3 8h10"/>'),
    close: IC('<path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/>'),
    more: IC(`<circle ${F} cx="3.5" cy="8" r="1.25"/><circle ${F} cx="8" cy="8" r="1.25"/><circle ${F} cx="12.5" cy="8" r="1.25"/>`),
    search: IC('<circle cx="7" cy="7" r="4.5"/><path d="M10.5 10.5 13.5 13.5"/>'),
    settings: IC('<path d="M2.5 4.5h6M11.5 4.5h2M2.5 11.5h2M7.5 11.5h6"/><circle cx="10" cy="4.5" r="1.5"/><circle cx="6" cy="11.5" r="1.5"/>'),
    chevron: IC('<path d="M4.5 6.5 8 10l3.5-3.5"/>'),
    send: IC('<path d="M8 13V3.5M4 7.5l4-4 4 4"/>'),
    link: IC('<path d="M6.5 9.5l3-3M7 4.5l1-1a2.8 2.8 0 0 1 4 4l-1 1M9 11.5l-1 1a2.8 2.8 0 0 1-4-4l1-1"/>'),
    play: IC('<path d="M5 3.5v9l7-4.5z"/>'),
    eye: IC('<path d="M1.5 8S3.9 3.5 8 3.5 14.5 8 14.5 8 12.1 12.5 8 12.5 1.5 8 1.5 8Z"/><circle cx="8" cy="8" r="2"/>'),

    // 상태·주의
    check: IC('<path d="M3.5 8.5 6.5 11.5 12.5 4.5"/>'),
    warn: IC('<path d="M8 2.5 14.5 13.5h-13z"/><path d="M8 6.5v3M8 11.6v.1"/>'),
    lock: IC('<rect x="3.5" y="7" width="9" height="7" rx="1.4"/><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2"/>'),
    block: IC('<circle cx="8" cy="8" r="5.5"/><path d="M4.2 11.8l7.6-7.6"/>'),
    queue: IC('<circle cx="8" cy="8" r="6"/><path d="M8 4.8V8l2.4 1.5"/>'),

    // 실행 위치·기기
    mac: IC('<rect x="2.5" y="3" width="11" height="7.5" rx="1.2"/><path d="M1 13h14"/>'),
    phone: IC('<rect x="4.5" y="1.5" width="7" height="13" rx="1.6"/><path d="M7 12.2h2"/>'),
    terminal: IC('<rect x="1.5" y="2.5" width="13" height="11" rx="1.6"/><path d="M4.5 6.5 6.5 8.2 4.5 10M8.5 10.5h3"/>'),
    cloud: IC('<path d="M4.5 12.5h7a3 3 0 0 0 .3-6A4 4 0 0 0 4.2 7.6 2.5 2.5 0 0 0 4.5 12.5z"/>'),

    // 작업 흐름
    branch: IC('<circle cx="4.5" cy="3.5" r="1.5"/><circle cx="4.5" cy="12.5" r="1.5"/><circle cx="11.5" cy="5" r="1.5"/><path d="M4.5 5v6M11.5 6.5c0 3-7 2.3-7 4.4"/>'),
    merge: IC('<circle cx="4.5" cy="3.5" r="1.5"/><circle cx="4.5" cy="12.5" r="1.5"/><circle cx="11.5" cy="8.5" r="1.5"/><path d="M4.5 5v6M4.5 5.5c0 2.4 2.4 3 5.5 3"/>'),
    test: IC('<path d="M6 1.5h4M6.5 1.5v4L3 12.4a1.4 1.4 0 0 0 1.3 2.1h7.4a1.4 1.4 0 0 0 1.3-2.1L9.5 5.5v-4"/><path d="M4.6 10h6.8"/>'),
    review: IC('<path d="M3.5 1.5h9v13h-9z"/><path d="M6 8.3l1.6 1.6L10.5 7"/>'),
    handoff: IC('<path d="M3 2.5v5.5h9.5M9.5 5l3 3-3 3"/>'),
    file: IC('<path d="M4 1.5h5l3.5 3.5v9.5H4z"/><path d="M9 1.5V5h3.5"/>'),
    comment: IC('<path d="M2.5 3h11v8H7.2L4.5 13.5V11h-2z"/>'),
  };
  window.IASER_ICONS = Object.keys(SET);
  for (const el of document.querySelectorAll('[data-icon]')) {
    const def = SET[el.dataset.icon];
    if (!def) { console.warn('icons.js: 없는 아이콘', el.dataset.icon); continue; }
    const [base, sw, body] = def;
    const size = Number(el.dataset.size || base);
    const label = el.getAttribute('aria-label');
    if (label) el.setAttribute('role', 'img'); else el.setAttribute('aria-hidden', 'true');
    el.classList.add('icon');
    el.innerHTML = `<svg viewBox="0 0 16 16" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="${sw}"`
      + ` stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${body}</svg>`;
  }
})();
