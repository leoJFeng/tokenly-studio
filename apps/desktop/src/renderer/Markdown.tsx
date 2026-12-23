import "katex/dist/katex.min.css";
import { useEffect, useId, useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import rehypeKatex from "rehype-katex";
import remarkCjkFriendly from "remark-cjk-friendly";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { call } from "./bridge.ts";
import { mathDelimiters } from "./mathDelimiters.ts";

/**
 * Model output as Markdown; raw HTML is never rendered, web links open in the system browser.
 * remark-cjk-friendly: in standard Markdown 「**数字。**有」 is not bold (a closing ** after Chinese
 * punctuation followed by a Chinese character does not count), which models write all the time.
 * Formulas with KaTeX ($…$, $$…$$, \(…\), \[…\]); ```mermaid blocks as diagrams (docs/14).
 */
export function Markdown({ text }: { text: string }) {
  return (
    <div className="md">
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkCjkFriendly, remarkMath]}
        rehypePlugins={[[rehypeKatex, { throwOnError: false, strict: "ignore" }]]}
        components={{
          a: ({ href, children }) =>
            href && /^https?:\/\//.test(href) ? (
              <a
                href={href}
                onClick={(e) => {
                  e.preventDefault();
                  call("open:external", href);
                }}
              >
                {children}
              </a>
            ) : (
              // Links to local or sandbox paths lead nowhere: plain text (files are listed under 交付文件).
              <span>{children}</span>
            ),
          pre: ({ node, children }) => {
            const code = node?.children[0];
            const cls = code && "properties" in code ? String((code.properties?.className as string[] | undefined)?.join(" ") ?? "") : "";
            if (cls.includes("language-mermaid") && code && "children" in code) {
              const src = code.children.map((c) => ("value" in c ? c.value : "")).join("");
              return <Mermaid code={src} fallback={<pre>{children}</pre>} />;
            }
            return <pre>{children}</pre>;
          },
        }}
      >
        {mathDelimiters(text)}
      </ReactMarkdown>
    </div>
  );
}

let mermaidReady: Promise<typeof import("mermaid").default> | null = null;
const dark = () => matchMedia("(prefers-color-scheme: dark)").matches;

/** A Mermaid diagram; while the reply is still streaming (or the code is wrong) the code is shown instead. */
function Mermaid({ code, fallback }: { code: string; fallback: ReactNode }) {
  const id = "mmd" + useId().replace(/[^a-zA-Z0-9]/g, "");
  const [svg, setSvg] = useState("");
  useEffect(() => {
    let live = true;
    // Wait for the code to stop changing (streaming) before drawing.
    const t = setTimeout(async () => {
      try {
        mermaidReady ??= import("mermaid").then((m) => {
          m.default.initialize({ startOnLoad: false, securityLevel: "strict", theme: dark() ? "dark" : "default" });
          return m.default;
        });
        const mermaid = await mermaidReady;
        await mermaid.parse(code);
        const r = await mermaid.render(id, code);
        if (live) setSvg(r.svg);
      } catch {
        document.getElementById("d" + id)?.remove(); // mermaid leaves an error box behind
        if (live) setSvg("");
      }
    }, 500);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [code, id]);
  return svg ? <div className="mermaid-box" dangerouslySetInnerHTML={{ __html: svg }} /> : <>{fallback}</>;
}
