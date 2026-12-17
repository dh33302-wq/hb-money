// HB뱅크 PC 자동 자료 · 웹 푸시 설정 (비밀값 아님)
// driveClientId: Google Cloud에서 만든 'OAuth 웹 클라이언트 ID'(공개돼도 되는 식별자). 비어 있으면 Drive 자동 받기는 꺼지고,
//                '암호문 파일 열기'(폰 파일 고르기 → Google Drive 선택)로만 받는다.
//                38판(2026-12-10): 대표가 만든 Google Cloud 프로젝트 hb-money의 웹 클라이언트(테스트 모드, 테스트 사용자 = 대표 계정, 범위 drive.readonly).
// autoSilentAuth: 앱을 켤 때 Drive 토큰이 없으면 30분에 한 번만 조용한 로그인(prompt=none)을 시도한다.
// pushVapidPublicKey: PC push_sender.py keygen으로 만든 VAPID 공개키(base64url 65바이트 · 비밀 아님). 비어 있으면 설정 화면에서 안내만 표시한다.
window.HB_FEED_CONFIG = {
  driveClientId: '915319793909-3gq9rmeuho7e6qq6293s4jlq4t19qn2l.apps.googleusercontent.com',
  autoSilentAuth: true,
  pushVapidPublicKey: ''
};
