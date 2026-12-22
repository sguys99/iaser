import logo from '../../../design/assets/logo/iaser-horizontal.svg?raw';

export function App() {
  return (
    <div className="page">
      {/* 인라인으로 넣어야 테마에 따라 로고 색이 바뀐다. */}
      <header className="page-top" dangerouslySetInnerHTML={{ __html: logo }} />
      <main className="empty">
        <h1>연결한 계정이 없습니다.</h1>
        <p>계정 연결은 아직 지원하지 않습니다.</p>
      </main>
    </div>
  );
}
