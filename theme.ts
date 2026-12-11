// 첫 그림이 그려지기 전에 저장된 테마를 적용한다(CSP 때문에 인라인 스크립트 대신 파일).
document.documentElement.dataset.theme = localStorage.getItem("theme") || "claude";
