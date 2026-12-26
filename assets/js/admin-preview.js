// Write draft content only as text nodes in a fixed set of formatting elements.
const INLINE_RE = /(`([^`]+)`|\*\*([^*]+)\*\*|__([^_]+)__|\*([^*]+)\*|_([^_]+)_)/g;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const HEADING_RE = /^ {0,3}(#{1,6})\s+(.+)$/;
const LIST_RE = /^ {0,3}(\d{1,9}[.)]|[-+*])\s+(.+)$/;
const QUOTE_RE = /^ {0,3}>\s?(.*)$/;
const PREVIEW_MAX_LENGTH = 100_000;

function appendInline(container, source) {
  let offset = 0;
  for (const match of source.matchAll(INLINE_RE)) {
    container.append(source.slice(offset, match.index));
    const [, token, code, strongStars, strongUnderscores, emStars, emUnderscores] = match;
    const tag = code ? "code" : strongStars || strongUnderscores ? "strong" : "em";
    const element = document.createElement(tag);
    element.textContent = code ?? strongStars ?? strongUnderscores ?? emStars ?? emUnderscores;
    container.append(element);
    offset = match.index + token.length;
  }
  container.append(source.slice(offset));
}

export function renderMarkdownPreview(source) {
  const output = document.createDocumentFragment();
  let block = null;
  let fence = null;
  let codeLines = [];

  function appendCode() {
    const pre = document.createElement("pre");
    const code = document.createElement("code");
    code.textContent = codeLines.join("\n");
    pre.append(code);
    output.append(pre);
  }

  function getBlock(tag, start) {
    if (block?.localName !== tag) {
      block = document.createElement(tag);
      if (tag === "ol") block.start = start;
      output.append(block);
    }
    return block;
  }

  for (const line of source.slice(0, PREVIEW_MAX_LENGTH).split("\n")) {
    const marker = FENCE_RE.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) {
        appendCode();
        fence = null;
      } else {
        codeLines.push(line);
      }
      continue;
    }
    if (marker) {
      fence = marker[1];
      codeLines = [];
      block = null;
      continue;
    }
    if (!line.trim()) {
      block = null;
      continue;
    }

    const heading = HEADING_RE.exec(line);
    const item = LIST_RE.exec(line);
    const quote = QUOTE_RE.exec(line);
    if (heading) {
      const element = document.createElement(`h${Math.max(2, heading[1].length)}`);
      appendInline(element, heading[2]);
      output.append(element);
      block = null;
    } else if (item) {
      const start = parseInt(item[1], 10);
      const element = document.createElement("li");
      appendInline(element, item[2]);
      getBlock(Number.isNaN(start) ? "ul" : "ol", start).append(element);
    } else if (quote) {
      const element = getBlock("blockquote");
      if (element.hasChildNodes()) element.append(document.createElement("br"));
      appendInline(element, quote[1]);
    } else {
      const element = getBlock("p");
      if (element.hasChildNodes()) element.append(" ");
      appendInline(element, line);
    }
  }

  if (fence) appendCode();
  if (!output.hasChildNodes() || source.length > PREVIEW_MAX_LENGTH) {
    const note = document.createElement("p");
    note.className = "admin__note";
    note.textContent = source.trim() ? "본문의 처음 100,000자까지 표시합니다." : "미리 볼 본문이 없습니다.";
    output.append(note);
  }
  return output;
}
