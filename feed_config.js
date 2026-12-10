// HB 은행앱 PC 자동 자료 설정 (비밀값 아님)
// driveClientId: Google Cloud에서 만든 'OAuth 웹 클라이언트 ID'(공개돼도 되는 식별자). 비어 있으면 Drive 자동 받기는 꺼지고,
//                '암호문 파일 열기'(폰 파일 고르기 → Google Drive 선택)로만 받는다.
// autoSilentAuth: 앱을 켤 때 Drive 토큰이 없으면 30분에 한 번만 조용한 로그인(prompt=none)을 시도한다.
window.HB_FEED_CONFIG = {
  driveClientId: '',
  autoSilentAuth: true
};
