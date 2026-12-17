import { sanitizeSvg, scopeSvgIds } from "@openorc/canvas";
import { describe, expect, it } from "vitest";

const SVG = "http://www.w3.org/2000/svg";

/** A layer's SVG as the window parses it where the editor draws it. */
function drawn(markup: string): HTMLElement {
  const host = document.createElement("div");
  document.body.append(host);
  host.innerHTML = scopeSvgIds(sanitizeSvg(markup), "layer1");
  return host;
}

describe("an SVG layer in the window", () => {
  it("adds only drawing to the page, whatever markup hides in it", () => {
    const hostile = [
      '<svg><title><style>body::after{content:"covered";position:fixed;inset:0;z-index:2147483647}</style></title><rect width="40" height="40"/></svg>',
      "<svg><desc><style>*{display:none}</style></desc><pre><style>a{}</style></pre><noscript><style>b{}</style></noscript><textarea><style>c{}</style></textarea><rect/></svg>",
      '<svg><style/x>*{display:none}</style><iframe/x src="http://example.com"></iframe><rect/></svg>',
      '<svg><embed src="http://example.com"><object data="http://example.com"></object><form><input></form><meta http-equiv="refresh" content="0"><rect/></svg>',
      '<svg><foreignObject><div style="position:fixed;inset:0">covered</div></foreignObject><p>out</p><rect/></svg>',
      "<svg><![CDATA[<style>*{display:none}</style>]]><text><![CDATA[</text><style>*{display:none}</style>]]></text><rect/></svg>",
      '<svg><rect stroke="&quot;><style>*{display:none}</style>"/><text>&lt;style&gt;*{display:none}&lt;/style&gt;</text></svg>',
    ];
    const drawing = new Set(["svg", "rect", "text"]);
    for (const markup of hostile) {
      const host = drawn(markup);
      const elements = [...host.querySelectorAll("*")];
      expect(elements.length, markup).toBeGreaterThan(1);
      expect(
        elements.filter((element) => element.namespaceURI !== SVG || !drawing.has(element.localName)).map((element) => element.outerHTML),
        markup,
      ).toEqual([]);
      expect(
        elements.flatMap((element) => element.getAttributeNames()).filter((name) => name.startsWith("on") || name === "style" || name === "class"),
        markup,
      ).toEqual([]);
      expect(document.querySelectorAll("style, iframe, embed, object, form, meta").length, markup).toBe(0);
      host.remove();
    }
  });

  it("draws ordinary SVG with its gradients, clips and text", () => {
    const host = drawn(
      '<svg viewBox="0 0 24 24"><defs><linearGradient id="g"><stop offset="0" stop-color="#f00"/></linearGradient><clipPath id="c"><circle r="10"/></clipPath></defs>' +
        '<rect width="24" height="24" fill="url(#g)" clip-path="url(#c)"/><text x="2" y="12">a &lt; b</text></svg>',
    );
    expect(host.querySelector("linearGradient")?.id).toBe("g-layer1");
    expect(host.querySelector("rect")?.getAttribute("fill")).toBe("url(#g-layer1)");
    expect(host.querySelector("rect")?.getAttribute("clip-path")).toBe("url(#c-layer1)");
    expect(host.querySelector("svg")?.getAttribute("viewBox")).toBe("0 0 24 24");
    expect(host.querySelector("text")?.textContent).toBe("a < b");
    host.remove();
  });
});
