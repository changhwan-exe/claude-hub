// 앱 데이터 폴더의 이미지·아티팩트 저장소. Electron 에 기대지 않아서 단독으로 시험할 수 있다.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type { ArtifactStore } from "./hub.ts";

// root 안의 상대 경로만 허용해 절대 경로를 돌려준다. 밖으로 나가는 경로(.., 절대 경로, 드라이브)는 null.
export function safeJoin(root: string, rel: string): string | null {
  if (!rel || rel.includes("\0") || path.isAbsolute(rel) || /^[a-zA-Z]:/.test(rel)) return null;
  const full = path.resolve(root, rel);
  const inside = path.relative(path.resolve(root), full);
  return inside && !inside.startsWith("..") && !path.isAbsolute(inside) ? full : null;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".htm": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
  ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf", ".txt": "text/plain; charset=utf-8", ".mp3": "audio/mpeg", ".mp4": "video/mp4",
};
export const mimeOf = (file: string) => MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream";

const SLUG = /^[\w-]+$/;

export class ArtifactFiles implements ArtifactStore {
  root: string;
  constructor(root: string) {
    this.root = root;
  }
  // 저장된 파일의 실제 경로. slug·경로가 안전하고 파일이 있을 때만.
  resolve(slug: string, rel: string): string | null {
    if (!SLUG.test(slug)) return null;
    const file = safeJoin(path.join(this.root, slug), rel);
    return file && fs.existsSync(file) && fs.statSync(file).isFile() ? file : null;
  }
  write(slug: string, rel: string, data: string | Buffer) {
    if (!SLUG.test(slug)) throw new Error("bad slug");
    const file = safeJoin(path.join(this.root, slug), rel);
    if (!file) throw new Error(`bad path ${rel}`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
  }
  read(slug: string, rel: string): string | null {
    const file = this.resolve(slug, rel);
    return file ? fs.readFileSync(file, "utf8") : null;
  }
}

const IMAGE_EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };

export class ImageFiles {
  root: string;
  constructor(root: string) {
    this.root = root;
  }
  // 내용 해시로 저장해 같은 그림은 한 번만 쓴다. 모르는 형식은 ""(저장 안 함).
  save = (bytes: Buffer, mediaType: string): string => {
    const ext = IMAGE_EXT[mediaType];
    if (!ext) return "";
    const id = `${crypto.createHash("sha256").update(bytes).digest("hex").slice(0, 32)}.${ext}`;
    fs.mkdirSync(this.root, { recursive: true });
    const file = path.join(this.root, id);
    if (!fs.existsSync(file)) fs.writeFileSync(file, bytes);
    return id;
  };
  // 화면에 그릴 data URL. id 모양이 아니면 null.
  dataUrl(id: string): string | null {
    const m = /^[a-f0-9]{32}\.(png|jpg|gif|webp)$/.exec(id);
    const file = m && path.join(this.root, id);
    if (!file || !fs.existsSync(file)) return null;
    const type = Object.keys(IMAGE_EXT).find((k) => IMAGE_EXT[k] === m[1])!;
    return `data:${type};base64,${fs.readFileSync(file).toString("base64")}`;
  }
}
