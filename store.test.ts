import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ArtifactFiles, ImageFiles, safeJoin, mimeOf } from "./store.ts";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "store-"));

test("safeJoin keeps paths inside the root", () => {
  const root = tmp();
  assert.equal(safeJoin(root, "a/b.css"), path.join(root, "a", "b.css"));
  for (const bad of ["", "../x", "a/../../x", "/etc/passwd", "C:\\x", "..", ".", "a\0b"]) assert.equal(safeJoin(root, bad), null, bad);
});

test("ArtifactFiles writes, reads and refuses escaping slugs and paths", () => {
  const s = new ArtifactFiles(tmp());
  s.write("abc-1", "index.html", "<p>x</p>");
  s.write("abc-1", "css/a.css", "p{}");
  assert.equal(s.read("abc-1", "index.html"), "<p>x</p>");
  assert.equal(s.read("abc-1", "nope.html"), null);
  assert.equal(s.read("../abc-1", "index.html"), null);
  s.write("other-1", "index.html", "secret");
  assert.equal(s.resolve("abc-1", "../other-1/index.html"), null); // 다른 아티팩트 폴더로 못 넘어간다
  assert.throws(() => s.write("abc-1", "../evil.html", "x"), /bad path/);
  assert.throws(() => s.write("../evil", "index.html", "x"), /bad slug/);
  assert.equal(mimeOf("a.css"), "text/css; charset=utf-8");
  assert.equal(mimeOf("x.unknown"), "application/octet-stream");
});

test("ImageFiles saves by content hash and only serves valid ids", () => {
  const s = new ImageFiles(tmp());
  const png = Buffer.from("not-really-a-png");
  const id = s.save(png, "image/png");
  assert.match(id, /^[a-f0-9]{32}\.png$/);
  assert.equal(s.save(png, "image/png"), id); // 같은 내용은 같은 id
  assert.equal(s.dataUrl(id), `data:image/png;base64,${png.toString("base64")}`);
  assert.equal(s.save(png, "application/pdf"), ""); // 모르는 형식
  assert.equal(s.dataUrl("../../secret.png"), null);
  assert.equal(s.dataUrl("0".repeat(32) + ".png"), null); // 없는 파일
});
