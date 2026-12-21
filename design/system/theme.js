// 시안 페이지 테마 전환. 주소 끝이 ?theme=light 이면 라이트(L-B), 없거나 dark면 어두운 기본(DESIGN.md '색').
// 깜박임을 막으려고 <head>에서 tokens.css보다 먼저 불러온다.
(() => {
  const t = new URLSearchParams(location.search).get('theme');
  if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t;
})();
