// 화면은 apps/web의 빌드 결과다. 실행기는 별도 프로세스이므로 여기서 띄우지 않는다.
fn main() {
    tauri::Builder::default()
        .run(tauri::generate_context!())
        .expect("iaser 앱을 실행하지 못했습니다");
}
