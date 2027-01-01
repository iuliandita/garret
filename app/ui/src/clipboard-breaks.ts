// A line break inside a paragraph is "\n" in a document and <br> in HTML, and
// the parser reads neither back: it folds "\n" into a space and skips <br>.
import { DOMParser, DOMSerializer, Fragment, Slice, type Node as PmNode, type ParseOptions } from "prosemirror-model";

// Unicode reserves this for a program's own use, so no clipboard text holds it.
const BREAK = "\uFDD0";

const BLOCK = /^(address|article|aside|blockquote|body|caption|center|d[dlt]|details|div|fieldset|figcaption|figure|footer|form|h[1-6r]|header|hgroup|li|main|nav|ol|p|pre|section|summary|table|tbody|t[dhr]|tfoot|thead|ul)$/i;
const UNREAD = /^(head|script|style|title)$/i;

export class BreakSerializer extends DOMSerializer {
  override serializeFragment(
    fragment: Fragment, options?: { document?: Document }, target?: HTMLElement | DocumentFragment,
  ): HTMLElement | DocumentFragment {
    const out = super.serializeFragment(fragment, options, target);
    // Each node's own content comes through here with a target.
    if (target === undefined) writeBreaks(out);
    return out;
  }
}

function writeBreaks(node: Node): void {
  const text = node.nodeType === 3 ? node.textContent ?? "" : "";
  if (!text.includes("\n")) { Array.from(node.childNodes).forEach(writeBreaks); return; }
  const run: (string | Element)[] = [];
  text.split("\n").forEach((line, index) => {
    if (index > 0) run.push(document.createElement("br"));
    if (line !== "") run.push(line);
  });
  (node as Text).replaceWith(...run);
}

/** Every <br> that separates two lines of text. One that only holds an empty
 *  line open, or stands between two paragraphs, is layout. */
function separating(root: Node): Element[] {
  const found: Element[] = [];
  let waiting: Element[] = [];
  let begun = false;
  const edge = (): void => { waiting = []; begun = false; };
  const walk = (node: Node): void => {
    if (node.nodeType === 3 ? (node.textContent ?? "").trim() !== "" : node.nodeName === "SUP") {
      if (begun) found.push(...waiting);
      waiting = [];
      begun = true;
    } else if (node.nodeName === "BR") {
      if (begun) waiting.push(node as Element);
    } else if (node.nodeType === 1 && !UNREAD.test(node.nodeName)) {
      const block = BLOCK.test(node.nodeName);
      if (block) edge();
      node.childNodes.forEach(walk);
      if (block) edge();
    }
  };
  walk(root);
  return found;
}

/** The breaks back in the text. The space beside a <br> in somebody else's
 *  markup is indentation; in our own it is the writer's. */
function restored(content: Fragment, own: boolean): Fragment {
  let afterBreak = false;
  const children: PmNode[] = [];
  content.forEach((child) => {
    if (!child.isText) {
      afterBreak = false;
      children.push(child.isLeaf ? child : child.copy(restored(child.content, own)));
      return;
    }
    let text = child.text!;
    if (!own) {
      if (afterBreak) text = text.replace(/^ +/, "");
      text = text.replace(new RegExp(` *${BREAK} *`, "g"), BREAK);
    }
    if (text === "") return;
    afterBreak = text.endsWith(BREAK);
    children.push(child.type.schema.text(text.replaceAll(BREAK, "\n"), child.marks));
  });
  return Fragment.from(children);
}

export class BreakParser extends DOMParser {
  override parseSlice(dom: Node, options: ParseOptions = {}): Slice {
    const root = dom as Element;
    const own = root.querySelector("[data-pm-slice]") !== null;
    const breaks = own ? Array.from(root.querySelectorAll("br")) : separating(root);
    if (breaks.length === 0) return super.parseSlice(dom, options);
    for (const br of breaks) br.replaceWith(BREAK);
    const { content, openStart, openEnd } = super.parseSlice(dom, options);
    return new Slice(restored(content, own), openStart, openEnd);
  }
}
