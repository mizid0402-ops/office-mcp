import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { marked } from "marked";
import { hasContent, opening, outline, renderMarkdown, summaryHint } from "../src/app/markdown.ts";

const filler = "这一段用来凑足长度。".repeat(30);
const raw = tokens => tokens.map(token => token.raw).join("");
/** The names of the parts that are folded away. */
const names = found => found.rest.map(({ title }) => title.text);
const table = "| 改动 |\n| --- |\n| 甲 |\n| 乙 |";
const code = "~~~js\nconst n = 1\n~~~";

test("回答预览遇表格即停止，保留此前空行并统计数据行", () => {
  const tokens = marked.lexer(`开头\n\n${table}\n\n不进入预览的正文`);
  assert.deepEqual(opening(tokens), { head: tokens.slice(0, 2), stopped: "table", rows: 2, truncated: true });
  assert.equal(raw(opening(tokens).head), "开头\n\n");
});

test("回答预览遇代码块即停止，行内代码仍显示", () => {
  const tokens = marked.lexer(["先读 `变量`。", code, table].join("\n\n"));
  assert.deepEqual(opening(tokens), { head: tokens.slice(0, 2), stopped: "code", truncated: true });
  assert.equal(raw(opening(tokens).head), "先读 `变量`。\n\n");
});

test("以表格开头时预览没有正文，全文仍有表格", () => {
  const tokens = marked.lexer(table);
  assert.deepEqual(opening(tokens), { head: [], stopped: "table", rows: 2, truncated: true });
  assert.equal(tokens[0].rows.length, 2);
});

test("引用里的代码块不会进入回答预览", () => {
  const tokens = marked.lexer(["开头", code.split("\n").map(line => `> ${line}`).join("\n")].join("\n\n"));
  assert.deepEqual(opening(tokens), { head: tokens.slice(0, 2), stopped: "code", truncated: true });
});

test("只有普通文字时预览不截断，且摘要提示为空", () => {
  const tokens = marked.lexer("第一段。\n\n第二段。");
  assert.deepEqual(opening(tokens), { head: tokens, truncated: false });
  assert.equal(summaryHint(tokens), "");
});

test("摘要提示统计整个回答中的表格和分节", () => {
  const tokens = marked.lexer(["## 甲", table, "## 乙", code, "## 丙", "## 丁"].join("\n\n"));
  assert.equal(summaryHint(tokens), "含 1 张表格 · 4 个小节");
  assert.equal(summaryHint(marked.lexer("## 说明\n\n正文")), "含 1 个小节");
  assert.equal(summaryHint(marked.lexer(table)), "含 1 张表格");
});

test("Markdown 通过节点工厂渲染表格、列表、代码和引用，原始标签仅作为文本", () => {
  const tokens = marked.lexer([
    "**加粗**、*斜体* 与 `变量`", "", "3. 第三项", "", "- 无序项", "",
    "| 键 | 值 |", "| --- | --- |", "| A | B |", "",
    "~~~js", "const n = 1", "~~~", "", "> 一段引用", "", "<img src=x onerror=alert(1)>",
  ].join("\n"));
  const h = (tag, cls, ...children) => ({ tag, cls, children: children.flat(Infinity) });
  const [paragraph, ordered, unordered, table, pre, quote, raw] = renderMarkdown(tokens, h);
  assert.deepEqual(paragraph.children.filter(c => typeof c !== "string").map(n => n.tag), ["strong", "em", "code"]);
  assert.equal(ordered.tag, "ol");
  assert.equal(ordered.start, 3);
  assert.deepEqual([ordered.children[0].tag, unordered.tag, unordered.children[0].tag], ["li", "ul", "li"]);
  assert.equal(table.cls, "md-table");
  assert.deepEqual(table.children[0].children.map(n => n.tag), ["thead", "tbody"]);
  assert.deepEqual(pre, h("pre", "", h("code", "", "const n = 1")));
  assert.equal(quote.tag, "blockquote");
  assert.match(raw, /^<img /);
  assert.doesNotMatch(readFileSync("src/app/markdown.ts", "utf8"), /\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/);
});

test("Markdown 转义保留字面字符，链接只在地址与可见文字不同时补地址", () => {
  const tokens = marked.lexer([
    String.raw`\*原样\*`,
    "[**手册**](https://example.com/guide)",
    "<https://example.com>",
    "[**https://example.com**](https://example.com)",
  ].join("\n\n"));
  const h = (_tag, _cls, ...children) => ({ textContent: children.flat(Infinity)
    .map(child => typeof child === "string" ? child : child.textContent).join("") });
  assert.deepEqual(renderMarkdown(tokens, h).map(node => node.textContent), [
    "*原样*", "手册（https://example.com/guide）", "https://example.com", "https://example.com",
  ]);
});

test("本地盘符和 file 链接只显示标签，完整路径放在 title", () => {
  const paths = [String.raw`F:\work\report.md`, "F:/work/report.md", "/f:/work/report.md", "file:///F:/work/report.md"];
  const h = (tag, _cls, ...children) => ({ tag, children: children.flat(Infinity) });
  for (const path of paths) {
    const [paragraph] = renderMarkdown(marked.lexer(`[**报告**](${path})`), h);
    assert.deepEqual(paragraph.children, [{ tag: "span", title: path, children: [{ tag: "strong", children: ["报告"] }] }]);
  }
});

test("长文按自己的标题分节：导语和第 1 节在一起，其余 5 节各成一节，内容不丢", () => {
  const text = ["先说两句。", ...[1, 2, 3, 4, 5, 6].map(n => `## 第 ${n} 节\n\n${filler}\n\n### 细节\n\n- 第 ${n} 条`)].join("\n\n");
  const found = outline(marked.lexer(text));
  assert.match(raw(found.first), /^先说两句。\n\n## 第 1 节\n[\s\S]*第 1 条/);
  assert.doesNotMatch(raw(found.first), /第 2 节/);
  assert.deepEqual(names(found), [2, 3, 4, 5, 6].map(n => `第 ${n} 节`));
  found.rest.forEach(({ body }, i) => assert.match(raw(body), new RegExp(`### 细节\\n\\n- 第 ${i + 2} 条`)));
  assert.equal(raw(found.first) + found.rest.map(({ title, body }) => title.raw + raw(body)).join(""), text);
});

test("导语正文累计达到 40 字时，普通第 1 节也默认折叠", () => {
  const intro = ["阅读".repeat(10), "导语".repeat(10)].join("\n\n");
  const text = [intro, "## 背景", filler, filler, "## 下一步", filler].join("\n\n");
  const found = outline(marked.lexer(text));
  assert.equal(raw(found.first), `${intro}\n\n`);
  assert.deepEqual(names(found), ["背景", "下一步"]);
  assert.equal(raw(found.first) + found.rest.map(({ title, body }) => title.raw + raw(body)).join(""), text);

  const short = outline(marked.lexer(text.slice(1)));
  assert.match(raw(short.first), /## 背景/);
  assert.deepEqual(names(short), ["下一步"]);
});

test("有长导语时，含结论、总结或摘要的第 1 节仍展开", () => {
  for (const heading of ["先说结论", "阶段总结", "执行摘要"]) {
    const found = outline(marked.lexer([filler, `## ${heading}`, filler, "## 明细", filler].join("\n\n")));
    assert.ok(raw(found.first).includes(`## ${heading}\n\n${filler}`));
    assert.deepEqual(names(found), ["明细"]);
  }
});

test("代码块和引用里的 ## 不算标题", () => {
  const code = "```md\n## 甲\n\n## 乙\n```", quote = "> ## 丙\n>\n> ## 丁";
  assert.equal(outline(marked.lexer([filler, filler, filler, code, quote, "## 只有一个"].join("\n\n"))), undefined);
  const found = outline(marked.lexer(["## 一", filler, code, "## 二", filler, filler, code].join("\n\n")));
  assert.deepEqual(names(found), ["二"]);
  assert.match(raw(found.first), /## 甲\n\n## 乙/);
  assert.match(raw(found.rest[0].body), /## 甲\n\n## 乙/);
});

test("短文、没有标题、没有同级标题的长文不分节", () => {
  const long = filler.repeat(4);
  for (const text of ["## 一\n\n短\n\n## 二\n\n短", long, `## 一\n\n${long}`, `## 一\n\n${long}\n\n### 二\n\n完`,
    `# 一\n\n${long}\n\n# 二\n\n完`, `#### 一\n\n${long}\n\n#### 二\n\n完`]) assert.equal(outline(marked.lexer(text)), undefined);
});

test("按最浅的、不止一个的标题分节；更高一级的标题自成一节，下面没有内容的也留着", () => {
  const found = outline(marked.lexer(["# 方案", "### 一", filler, "### 二", filler, filler, "## 未验证", "### 三", "压力测试"].join("\n\n")));
  assert.match(raw(found.first), /^# 方案\n\n### 一\n/);
  assert.deepEqual(names(found), ["二", "未验证", "三"]);
  assert.equal(raw(found.rest[1].body).trim(), "");
  assert.match(raw(found.rest[2].body), /压力测试/);
});

test("结论开头的「结论」标题在分节之后才去掉，第 2 节不会当成第 1 节展开", () => {
  const found = outline(marked.lexer(["## 结论", "采用唯一索引。", filler, "## 未验证", filler, "## 下一步", filler].join("\n\n")), "结论");
  assert.match(raw(found.first), /^采用唯一索引。/);
  assert.doesNotMatch(raw(found.first), /结论|未验证/);
  assert.deepEqual(names(found), ["未验证", "下一步"]);
  // Anywhere else it is a heading like the others.
  const later = outline(marked.lexer(["## 背景", filler, "## 结论", filler, filler].join("\n\n")), "结论");
  assert.match(raw(later.first), /^## 背景/);
  assert.deepEqual(names(later), ["结论"]);
});

test("标题下面只有空行的小节没有正文", () => {
  const found = outline(marked.lexer(["## 一", filler, filler, filler, "## 空", "", "## 三", "正文"].join("\n\n")));
  const [empty, last] = found.rest;
  assert.ok(empty.body.every(token => token.type === "space"));
  assert.equal(hasContent(empty.body), false);
  assert.equal(hasContent([{ type: "space", raw: "\n\n" }]), false);
  assert.equal(hasContent(last.body), true);
});
