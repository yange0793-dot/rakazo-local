/** Runs in the Gemini tab's isolated world. No clicks, network, or application state. */
export const EGO_REPLY_EXTRACTOR = String.raw`async ({ url, expectedPrompt, expectedPromptHash, replyAfter, baseline, offset, budget, blockedOrigins }) => {
  const pending = { status: "pending" };
  if (location.href !== url || location.origin !== "https://gemini.google.com") return pending;

  const normalize = (value) => value.replace(/\s+/g, " ").trim();
  const omitted = 'aside, nav, [role="navigation"], [role="complementary"], [hidden], [inert], [aria-hidden="true"], script, style, template, noscript';
  const visibility = new WeakMap();
  function shown(element) {
    if (!element) return true;
    if (visibility.has(element)) return visibility.get(element);
    let visible = false;
    if (!element.matches(omitted) && shown(element.parentElement)) {
      const parent = element.parentElement;
      const style = getComputedStyle(element);
      visible = style.display !== "none" && style.visibility !== "hidden" &&
        style.visibility !== "collapse" && style.contentVisibility !== "hidden" &&
        style.opacity !== "0" && style.clipPath !== "inset(50%)" &&
        style.clip !== "rect(0px, 0px, 0px, 0px)" &&
        !(parent?.matches("details:not([open])") && element !== parent.querySelector(":scope > summary"));
    }
    visibility.set(element, visible);
    return visible;
  }

  // Read text nodes only below rendered content; keep paragraph and preformatted line breaks.
  function renderedText(root) {
    let result = "";
    let separator = "";
    function lineBreak() {
      if (result) separator = "\n";
    }
    function read(node, preformatted) {
      if (node.nodeType === Node.TEXT_NODE) {
        const raw = node.nodeValue || "";
        const value = preformatted ? raw : raw.replace(/[ \t\r\n\f]+/g, " ");
        const literal = preformatted ? value : value.trim();
        if (literal) {
          result += (separator || (!preformatted && result && value.startsWith(" ") ? " " : "")) + literal;
          separator = !preformatted && value.endsWith(" ") ? " " : "";
        } else if (!separator && result && value) {
          separator = " ";
        }
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE || !shown(node) ||
          (node !== root && node.matches('button, [role="button"], [role="toolbar"], input, textarea, select'))) return;
      if (node.matches("br")) {
        lineBreak();
        return;
      }
      const block = node.matches("address, blockquote, div, h1, h2, h3, h4, h5, h6, li, p, pre, section, tr");
      if (block) lineBreak();
      for (const child of node.childNodes) read(child, preformatted || node.matches("pre"));
      if (block) lineBreak();
    }
    read(root, false);
    return result;
  }

  // Start at the newest rendered user-query. Never search history for a matching prompt.
  const turns = document.querySelectorAll("user-query, model-response");
  if (baseline || replyAfter !== undefined) {
    const count = [...turns].filter((turn) => turn.localName === "user-query" && shown(turn)).length;
    if (baseline) return count;
    if (count <= replyAfter) return pending;
  }
  let query;
  const responses = [];
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i];
    if (!shown(turn)) continue;
    if (turn.localName === "user-query") {
      query = turn;
      break;
    }
    responses.push(turn);
  }
  if (!query) return pending;
  const prompt = query.querySelector(".query-text") || query.querySelector("user-query-content") || query;
  const observedPrompt = normalize(renderedText(prompt));
  if (expectedPromptHash) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(observedPrompt));
    const hash = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    if (!query.isConnected || hash !== expectedPromptHash) return pending;
  } else if (observedPrompt !== normalize(expectedPrompt)) return pending;
  const paired = responses.filter((response) =>
    response.closest(".conversation-container") === query.closest(".conversation-container"),
  );
  if (paired.length !== 1) return pending;
  const response = paired[0];

  const stop = 'button[data-test-id="stop-button"], button[aria-label], [role="button"][aria-label]';
  if (response.closest('[aria-busy="true"]') ||
    [...response.querySelectorAll('[aria-busy="true"]')].some(shown) ||
    [...document.querySelectorAll(stop)].some((button) =>
      (button.matches('[data-test-id="stop-button"]') ||
        /^(?:stop response|stop generating|停止回复|停止回答|停止生成)$/i.test(button.getAttribute("aria-label") || "")) &&
      shown(button),
    )) return pending;

  const markdown = [...response.querySelectorAll("message-content .markdown")].filter((body) =>
    shown(body) && !body.parentElement?.closest("model-thoughts, .markdown"),
  );
  const body = markdown.map(renderedText).filter(Boolean).join("\n\n");
  if (!body.trim()) return pending;

  // The cursor counts UTF-16 text units, then source entries. Both share the same JSON budget.
  const ready = { status: "ready" };
  const base = JSON.stringify({ ...ready, nextOffset: Number.MAX_SAFE_INTEGER }).length;
  let remaining = budget - base;
  if (offset < body.length) {
    let start = offset;
    let end = Math.min(body.length, offset + remaining);
    while (start < end) {
      const mid = Math.ceil((start + end) / 2);
      if (JSON.stringify(body.slice(offset, mid)).length - 2 <= remaining - ',"text":""'.length) start = mid;
      else end = mid - 1;
    }
    // Do not return half a surrogate pair to the tool caller.
    if (/[\uD800-\uDBFF]/.test(body[start - 1] || "") && /[\uDC00-\uDFFF]/.test(body[start] || "")) start--;
    ready.text = body.slice(offset, start);
    if (start < body.length) return { ...ready, nextOffset: start };
    remaining -= JSON.stringify(ready.text).length + ',"text":'.length;
  }

  const links = [];
  const seen = new Set();
  const overhead = ',"links":[]'.length;
  for (const anchor of response.querySelectorAll("a[href]")) {
    if (!shown(anchor) || anchor.closest('model-thoughts, [role="toolbar"]')) continue;
    const href = anchor.getAttribute("href")?.trim();
    if (!href || href.startsWith("#")) continue;
    let link;
    try {
      link = new URL(href, document.baseURI);
    } catch {
      continue;
    }
    if (!/^https?:$/.test(link.protocol) || link.username || link.password ||
        blockedOrigins.includes(link.origin) || seen.has(link.href)) continue;
    const entry = { text: normalize(renderedText(anchor)).slice(0, 240), url: link.href };
    const size = JSON.stringify(entry).length;
    if (size > budget - base - overhead) continue; // Never cut a URL or emit an over-budget entry.
    seen.add(link.href);
    links.push({ entry, size });
  }
  remaining -= overhead;
  let index = Math.max(0, offset - body.length);
  for (; index < links.length; index++) {
    const { entry, size } = links[index];
    const cost = size + (ready.links?.length ? 1 : 0);
    if (cost > remaining) break;
    (ready.links ||= []).push(entry);
    remaining -= cost;
  }
  if (index < links.length) ready.nextOffset = body.length + index;
  return ready;
}`;
