// 화면 스크립트가 쓰는 전역: preload 가 노출한 hub, <script> 로 읽은 marked.
// 타입은 types.ts 에서 가져온다(import type 을 쓰면 이 파일이 모듈이 돼서 전역 선언이 안 된다).
declare const hub: import("./types.ts").HubBridge;
declare const marked: {
  parse(src: string, opts?: { async?: false }): string;
  use(ext: { breaks?: boolean; renderer?: Record<string, (token: { text: string; lang?: string }) => string | false> }): void;
};
declare const hljs: {
  getLanguage(name: string): unknown;
  highlight(code: string, opts: { language: string; ignoreIllegals?: boolean }): { value: string };
};
