import test from "node:test";
import assert from "node:assert/strict";
import { md, safeUrl } from "./markdown.js";

test("F-01 safeUrl 协议白名单", () => {
  assert.equal(safeUrl("https://example.com/?a=1&b=2", "link"), "https://example.com/?a=1&b=2");
  assert.equal(safeUrl("http://example.com", "link"), "http://example.com");
  assert.equal(safeUrl("mailto:a@b.com", "link"), "mailto:a@b.com");
  assert.equal(safeUrl("#section", "link"), "#section");
  assert.equal(safeUrl("javascript:alert(1)", "link"), null);
  assert.equal(safeUrl("JaVaScRiPt:alert(1)", "link"), null);
  assert.equal(safeUrl("java\nscript:alert(1)", "link"), null);
  assert.equal(safeUrl("java&#115;cript:alert(1)", "link"), null);
  assert.equal(safeUrl("javascript&colon;alert(1)", "link"), null);
  assert.equal(safeUrl("data:text/html,<script>", "link"), null);
  assert.equal(safeUrl("file:///etc/passwd", "link"), null);
  assert.equal(safeUrl("//evil.example/x", "link"), null);
  assert.equal(safeUrl("\\\\evil\\x", "link"), null);
  // 图片：只允许 http(s) / data:image / 相对路径
  assert.equal(safeUrl("data:image/png;base64,AAAA", "image"), "data:image/png;base64,AAAA");
  assert.equal(safeUrl("data:text/html;base64,AAAA", "image"), null);
  assert.equal(safeUrl("javascript:alert(1)", "image"), null);
});

test("F-01 Markdown 链接：不安全协议降级纯文本，URL 单次转义", () => {
  const unsafe = md("[点我](javascript:location=location)");
  assert.ok(!unsafe.includes("<a "), unsafe);
  assert.ok(unsafe.includes("点我"));
  const mixed = md("[x](JaVaScRiPt:alert(1))");
  assert.ok(!mixed.includes("<a "));
  const entity = md("[x](java&#115;cript:alert(1))");
  assert.ok(!entity.includes("<a "));
  const data = md("[x](data:text/html,hi)");
  assert.ok(!data.includes("<a "));
  const file = md("[x](file:///etc/passwd)");
  assert.ok(!file.includes("<a "));
  const protoRel = md("[x](//evil.example/path)");
  assert.ok(!protoRel.includes("<a "));
  const ok = md("[x](https://example.com/?a=1&b=2)");
  assert.ok(ok.includes('href="https://example.com/?a=1&amp;b=2"'), ok);
  assert.ok(!ok.includes("&amp;amp;"), ok);
  const img = md("![a](https://example.com/i.png?x=1&y=2)");
  assert.ok(img.includes('src="https://example.com/i.png?x=1&amp;y=2"'), img);
  assert.ok(!img.includes("&amp;amp;"), img);
  const badImg = md("![a](javascript:alert(1))");
  assert.ok(!badImg.includes("<img"));
});


test("LaTeX 矢量/重音命令渲染（\\vec 等）", () => {
  const vec = md("$$\\oint_S \\vec E\\cdot d\\vec S=\\frac{q_{\\text{内}}}{\\varepsilon_0}$$");
  assert.ok(vec.includes('class="tex-accent tex-rightarrow"'), vec);
  assert.ok(!vec.includes("tex-cmd"), vec);
  assert.ok(!/>vec</.test(vec), vec);

  const braces = md("$\\vec{E}+\\hat{x}+\\bar{y}+\\tilde{z}+\\dot{v}+\\ddot{a}$");
  for (const cls of ["tex-rightarrow", "tex-hat", "tex-bar", "tex-tilde", "tex-dot", "tex-ddot"]) {
    assert.ok(braces.includes(cls), `${cls} in ${braces}`);
  }
  assert.ok(braces.includes(">E</span>"), braces);
  const over = md("$\\overrightarrow{AB}$");
  assert.ok(over.includes("AB</span>"), over);
});
