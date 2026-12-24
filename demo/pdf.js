"use strict";
// One-click PDF without Chrome on a server. The app lays the bill out for
// print exactly as it does in the shop (public/app.js's preparePrintDOM());
// this file copies that layout into a hidden frame with the print styles on,
// measures every word, rule and box, and writes them as a real PDF: A5, text
// that can be selected and searched, no picture of the page.
// Every page carries a SAMPLE mark, because the bills are made up.
const FONTS = require("./fonts/fonts.json");
const FILES = {
  sans: require("./fonts/sans.ttf"),
  "sans-bold": require("./fonts/sans-bold.ttf"),
  "serif-bold": require("./fonts/serif-bold.ttf"),
  "serif-bold-italic": require("./fonts/serif-bold-italic.ttf"),
};
const PAGE = { w: 419.53, h: 595.28, margin: 22.68, innerMm: 194 }; // A5, 8 mm margins
const NOTE = "Made-up data from the Counter Desk demo. Not a valid bill or tax invoice.";

// The bill's own CSS asks for Arial, Arial Black and Georgia. Registering the
// bundled fonts under those names makes the screen, the browser's print and
// the PDF break lines at the same places on every device.
async function loadFonts(win) {
  const faces = [
    ["Arial", "sans", { weight: "100 500" }],
    ["Arial", "sans-bold", { weight: "600 900" }],
    ["Arial Black", "sans-bold", { weight: "100 900" }],
    ["Georgia", "serif-bold", { weight: "100 900" }],
    ["Georgia", "serif-bold-italic", { weight: "100 900", style: "italic" }],
  ];
  await Promise.all(faces.map(async ([family, file, opts]) => {
    const face = new win.FontFace(family, FILES[file], opts);
    win.document.fonts.add(face);
    await face.load();
  }));
}

const fontFor = (cs) =>
  /georgia/i.test(cs.fontFamily) ? (cs.fontStyle === "italic" ? "serif-bold-italic" : "serif-bold")
    : Number(cs.fontWeight) >= 600 || /arial black/i.test(cs.fontFamily) ? "sans-bold" : "sans";

const colour = (css) => {
  const [r = 0, g = 0, b = 0, a = 1] = (css.match(/[\d.]+/g) || []).map(Number);
  return a === 0 ? null : [r, g, b].map((v) => (v * a + 255 * (1 - a)) / 255);
};

/* ---------- reading the layout ---------- */

function readLayout(root, win) {
  const ops = [];
  const { left: ox, top: oy } = root.getBoundingClientRect();
  const range = win.document.createRange();

  const readBox = (el, cs) => {
    const r = el.getBoundingClientRect();
    const [x0, y0, x1, y1] = [r.left - ox, r.top - oy, r.right - ox, r.bottom - oy];
    const fill = colour(cs.backgroundColor);
    if (fill && el !== root) ops.push({ kind: "fill", x0, y0, x1, y1, fill, radius: Math.min(parseFloat(cs.borderTopLeftRadius) || 0, (y1 - y0) / 2) });
    // In a collapsed table the cell's edge runs down the middle of the rule.
    const shared = cs.display === "table-cell" && cs.borderCollapse === "collapse";
    for (const [side, ax, ay, bx, by, dx, dy] of [["Top", x0, y0, x1, y0, 0, 1], ["Bottom", x0, y1, x1, y1, 0, -1], ["Left", x0, y0, x0, y1, 1, 0], ["Right", x1, y0, x1, y1, -1, 0]]) {
      const width = parseFloat(cs[`border${side}Width`]);
      const style = cs[`border${side}Style`];
      if (!width || style === "none" || style === "hidden" || cs.display === "table") continue;
      const in_ = shared ? 0 : width / 2;
      ops.push({ kind: "line", x0: ax + dx * in_, y0: ay + dy * in_, x1: bx + dx * in_, y1: by + dy * in_, width, dotted: style === "dotted", stroke: colour(cs[`border${side}Color`]) });
    }
  };

  // Splits a text node into the lines the browser broke it into, keeping each
  // word's own position.
  const readText = (node, cs) => {
    const size = parseFloat(cs.fontSize);
    const name = fontFor(cs);
    const run = { size, name, spacing: parseFloat(cs.letterSpacing) || 0, fill: colour(cs.color), css: `${cs.fontStyle} ${cs.fontWeight}` };
    let current = null;
    const add = (start, end) => {
      range.setStart(node, start);
      range.setEnd(node, end);
      const rects = range.getClientRects();
      if (!rects.length) return;
      if (rects.length > 1 && end - start > 1) { // a long word broken across lines
        for (let i = start; i < end; i++) add(i, i + 1);
        return;
      }
      const r = rects[0];
      const y = r.top - oy + Math.round((FONTS[name].ascent * size) / 1000);
      let text = node.data.slice(start, end);
      if (cs.textTransform === "uppercase") text = text.toUpperCase();
      const word = { text, x: r.left - ox, w: r.width, gap: start > 0 && /\s/.test(node.data[start - 1]) };
      if (current && Math.abs(current.y - y) < 1 && word.x >= current.words[0].x) current.words.push(word);
      else ops.push((current = { kind: "text", y, words: [word], ...run }));
    };
    for (const m of node.data.matchAll(/\S+/g)) add(m.index, m.index + m[0].length);
  };

  const walk = (el) => {
    const cs = win.getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden" || (cs.overflow === "hidden" && el.clientHeight === 0)) return;
    readBox(el, cs);
    for (const child of el.childNodes) {
      if (child.nodeType === 1) walk(child);
      else if (child.nodeType === 3) readText(child, cs);
    }
  };
  walk(root);
  return ops;
}

// Page breaks between rows or blocks, never through one. A bill whose item
// table runs over repeats the table's heading on the next page.
function paginate(root, pageHeight) {
  const top = root.getBoundingClientRect().top;
  const edge = (el, side) => el.getBoundingClientRect()[side] - top;
  const total = edge(root, "bottom");
  const stops = [...root.querySelectorAll("tr"), ...root.children].flatMap((el) => [edge(el, "top"), edge(el, "bottom")]);
  const head = root.querySelector("thead");
  const table = head && head.closest("table");
  const pages = [];
  let start = 0;
  while (start < total - 1) {
    const repeat = head && start >= edge(head, "bottom") - 1 && start < edge(table, "bottom") - 1 ? edge(head, "bottom") - edge(head, "top") : 0;
    const limit = start + pageHeight - repeat;
    const end = limit >= total - 1 ? total + 2 : Math.max(...stops.filter((s) => s > start + 1 && s <= limit + 0.5), 0) || limit;
    pages.push({ start, end, repeat, headTop: repeat ? edge(head, "top") : 0 });
    start = end;
  }
  return pages;
}

/* ---------- writing the PDF ---------- */

const num = (v) => String(Math.round(v * 1000) / 1000);
const latin1 = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0) & 255);
const hex = (n) => n.toString(16).padStart(4, "0");

function drawPage(ops, page, scale, images) {
  const k = 0.75 * scale; // CSS pixels to points
  const X = (x) => num(PAGE.margin + x * k);
  const out = [];
  const paint = (list, from, to, shift) => {
    const Y = (y) => num(PAGE.h - PAGE.margin - (y - from + shift) * k);
    for (const op of list) {
      if (op.kind === "text") {
        if (op.y <= from || op.y > to) continue;
        const { glyphs } = FONTS[op.name];
        let parts = [];
        let pen = op.words[0].x;
        let begin = pen;
        const flush = () => {
          if (parts.length) out.push(`BT /${op.name} ${num(op.size * k)} Tf ${num(op.spacing * k)} Tc ${op.fill.map(num).join(" ")} rg 1 0 0 1 ${X(begin)} ${Y(op.y)} Tm [${parts.join("")}] TJ ET`);
          parts = [];
        };
        for (const word of op.words) {
          if ([...word.text].some((c) => !glyphs[c.codePointAt(0)])) { // e.g. a name typed in Hindi
            flush();
            images.push({ op, word });
            out.push(`q ${num(word.w * k)} 0 0 ${num(op.size * 1.4 * k)} ${X(word.x)} ${Y(op.y + op.size * 0.35)} cm /Im${images.length} Do Q`);
            pen = begin = word.x + word.w;
            continue;
          }
          if (parts.length && word.gap) {
            parts.push(`<${hex(glyphs[32][0])}>`);
            pen += (glyphs[32][1] * op.size) / 1000 + op.spacing;
          }
          if (!parts.length) pen = begin = word.x;
          parts.push(num(((pen - word.x) / op.size) * 1000), `<${[...word.text].map((c) => hex(glyphs[c.codePointAt(0)][0])).join("")}>`);
          pen = word.x + [...word.text].reduce((w, c) => w + (glyphs[c.codePointAt(0)][1] * op.size) / 1000 + op.spacing, 0);
        }
        flush();
        continue;
      }
      // A rule on the page break belongs to the page above it.
      if (op.y0 > to || op.y1 < from || (from > 0 && op.y1 === op.y0 && op.y0 <= from)) continue;
      const y0 = Y(Math.max(op.y0, from));
      const y1 = Y(Math.min(op.y1, to));
      if (op.kind === "line") {
        if (!op.stroke) continue;
        out.push(`q ${op.stroke.map(num).join(" ")} RG ${num(op.width * k)} w ${op.dotted ? `[${num(op.width * k)} ${num(op.width * k)}] 0 d ` : ""}${X(op.x0)} ${y0} m ${X(op.x1)} ${y1} l S Q`);
      } else {
        const r = op.radius;
        const c = r * 0.4477;
        const P = (x, y) => `${X(x)} ${Y(y)}`;
        const { x0, x1, y0: t, y1: b } = op;
        out.push(`q ${op.fill.map(num).join(" ")} rg ${P(x0 + r, t)} m ${P(x1 - r, t)} l ${P(x1 - c, t)} ${P(x1, t + c)} ${P(x1, t + r)} c ${P(x1, b - r)} l ${P(x1, b - c)} ${P(x1 - c, b)} ${P(x1 - r, b)} c ${P(x0 + r, b)} l ${P(x0 + c, b)} ${P(x0, b - c)} ${P(x0, b - r)} c ${P(x0, t + r)} l ${P(x0, t + c)} ${P(x0 + c, t)} ${P(x0 + r, t)} c f Q`);
      }
    }
  };
  const plain = (text, name, size, gray, tm) => {
    const { glyphs } = FONTS[name];
    out.push(`BT /${name} ${size} Tf 0 Tc ${gray} g ${tm(([...text].reduce((w, c) => w + glyphs[c.codePointAt(0)][1], 0) * size) / 1000)} Tm <${[...text].map((c) => hex(glyphs[c.codePointAt(0)][0])).join("")}> Tj ET`);
  };
  plain("SAMPLE", "sans-bold", 84, 0.93, (w) => `0.866 0.5 -0.5 0.866 ${num(PAGE.w / 2 - w * 0.433 + 15)} ${num(PAGE.h / 2 - w * 0.25 - 26)}`);
  if (page.repeat) paint(ops, page.headTop - 0.01, page.headTop + page.repeat, 0);
  paint(ops, page.start, page.end, page.repeat);
  plain(NOTE, "sans", 6.5, 0.35, (w) => `1 0 0 1 ${num((PAGE.w - w) / 2)} 10`);
  return out.join("\n");
}

// A word the bundled fonts cannot write goes in as a small picture of itself.
function wordImage({ op, word }) {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.ceil(word.w * 5));
  canvas.height = Math.ceil(op.size * 1.4 * 5);
  const ctx = canvas.getContext("2d");
  ctx.font = `${op.css} ${op.size * 5}px Arial, sans-serif`;
  ctx.fillText(word.text, 0, op.size * 1.05 * 5);
  const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const gray = new Uint8Array(canvas.width * canvas.height);
  for (let i = 0; i < gray.length; i++) gray[i] = 255 - data[i * 4 + 3];
  return { bytes: gray, dict: `/Type /XObject /Subtype /Image /Width ${canvas.width} /Height ${canvas.height} /ColorSpace /DeviceGray /BitsPerComponent 8` };
}

async function deflate(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function writePdf(contents, images, title) {
  const objects = []; // each { dict, bytes? }
  const add = (dict, bytes) => objects.push({ dict, bytes });
  const ref = (n) => `${n} 0 R`;
  add("/Type /Catalog /Pages 2 0 R");
  add(""); // pages, filled in below
  add(`/Title <feff${[...title].map((c) => hex(c.charCodeAt(0))).join("")}> /Creator (Counter Desk demo)`);

  const fontRefs = Object.entries(FONTS).map(([name, f]) => {
    const list = Object.entries(f.glyphs);
    const ps = `DESKAA+${f.ps}`;
    const file = add(`/Length1 ${FILES[name].length}`, FILES[name]);
    const descriptor = add(`/Type /FontDescriptor /FontName /${ps} /Flags ${f.italic ? 68 : 4} /FontBBox [${f.bbox.join(" ")}] /ItalicAngle ${f.italic} /Ascent ${f.ascent} /Descent ${f.descent} /CapHeight ${f.cap} /StemV ${name === "sans" ? 80 : 140} /FontFile2 ${ref(file)}`);
    const cid = add(`/Type /Font /Subtype /CIDFontType2 /BaseFont /${ps} /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /CIDToGIDMap /Identity /FontDescriptor ${ref(descriptor)} /DW 500 /W [${list.map(([, [g, w]]) => `${g} [${w}]`).join(" ")}]`);
    // Two characters can share a glyph (space and no-break space, hyphen and
    // soft hyphen). Copied text should give the plain one, which comes first.
    const seen = new Set();
    const plain = list.filter(([, [g]]) => !seen.has(g) && seen.add(g));
    const chunks = [];
    for (let i = 0; i < plain.length; i += 100) chunks.push(plain.slice(i, i + 100));
    const unicode = chunks.map((c) => `${c.length} beginbfchar\n${c.map(([cp, [g]]) => `<${hex(g)}> <${hex(Number(cp))}>`).join("\n")}\nendbfchar`).join("\n");
    const cmap = add("", latin1(`/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CMapName /Desk def\n/CMapType 2 def\n1 begincodespacerange\n<0000> <ffff>\nendcodespacerange\n${unicode}\nendcmap\nend\nend`));
    return `/${name} ${ref(add(`/Type /Font /Subtype /Type0 /BaseFont /${ps} /Encoding /Identity-H /DescendantFonts [${ref(cid)}] /ToUnicode ${ref(cmap)}`))}`;
  });
  const imageRefs = images.map((image, i) => {
    const { bytes, dict } = wordImage(image);
    return `/Im${i + 1} ${ref(add(dict, bytes))}`;
  });
  const resources = `<< /Font << ${fontRefs.join(" ")} >> /XObject << ${imageRefs.join(" ")} >> >>`;
  const kids = contents.map((content) => {
    const stream = add("", latin1(content));
    return ref(add(`/Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE.w} ${PAGE.h}] /Resources ${resources} /Contents ${ref(stream)}`));
  });
  objects[1].dict = `/Type /Pages /Kids [${kids.join(" ")}] /Count ${kids.length}`;

  const chunks = [latin1("%PDF-1.7\n%\xe2\xe3\xcf\xd3\n")];
  let length = chunks[0].length;
  const push = (chunk) => { chunks.push(chunk); length += chunk.length; };
  const offsets = [];
  for (const [i, { dict, bytes }] of objects.entries()) {
    offsets.push(length);
    if (!bytes) { push(latin1(`${i + 1} 0 obj\n<< ${dict} >>\nendobj\n`)); continue; }
    const packed = await deflate(bytes);
    push(latin1(`${i + 1} 0 obj\n<< ${dict} /Filter /FlateDecode /Length ${packed.length} >>\nstream\n`));
    push(packed);
    push(latin1("\nendstream\nendobj\n"));
  }
  const xref = length;
  push(latin1(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info 3 0 R >>\nstartxref\n${xref}\n%%EOF\n`));
  return new Blob(chunks, { type: "application/pdf" });
}

// `html` is the bill as the app prints it, `scale` the shrink the app chose
// to fit it on one page, `css` the page's own stylesheet.
async function billPdf({ html, scale, css, title }) {
  const frame = document.createElement("iframe");
  frame.setAttribute("aria-hidden", "true");
  frame.style.cssText = "position:fixed;left:-9999px;top:0;width:800px;height:600px;border:0;visibility:hidden";
  document.body.appendChild(frame);
  try {
    const win = frame.contentWindow;
    const doc = win.document;
    doc.open();
    doc.write(`<!DOCTYPE html><style>${css.replace(/@media print/g, "@media all")}
      body{margin:0;font-kerning:none;font-variant-ligatures:none}
      *{visibility:visible}
      #printBill{display:block!important;width:${132 / scale}mm}
      #printBill *{transform:none!important}
      #printBill .sheetwrap>*{zoom:1!important}
      </style><body class="p-bill"><div class="printable" id="printBill">${html}</div>`);
    doc.close();
    await loadFonts(win);
    const root = doc.querySelector(".sheetwrap").firstElementChild;
    const ops = readLayout(root, win);
    const images = [];
    const pages = paginate(root, ((PAGE.innerMm / 25.4) * 96) / scale);
    return await writePdf(pages.map((page) => drawPage(ops, page, scale, images)), images, title);
  } finally {
    frame.remove();
  }
}

module.exports = { billPdf, loadFonts };
