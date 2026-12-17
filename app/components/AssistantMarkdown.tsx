"use client";

import { memo, useDeferredValue } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import styles from "./AssistantMarkdown.module.css";

// Only navigable web and email URLs, plus relative links and fragments, are allowed.
function safeUrl(value: string): string | undefined {
  const url = value.trim();
  if (!url || [...url].some((character) => {
    const code = character.charCodeAt(0);
    return code < 32 || code === 127 || character === "\\";
  })) return undefined;

  const colon = url.indexOf(":");
  const delimiter = url.search(/[/?#]/);
  if (colon !== -1 && (delimiter === -1 || colon < delimiter)) {
    return /^(https?|mailto):/i.test(url) ? url : undefined;
  }
  return url;
}

const components: Components = {
  a({ node: _node, href, children, ...props }) {
    const external = href && /^(https?:|\/\/)/i.test(href);
    return (
      <a {...props} href={href} target={external ? "_blank" : undefined} rel={external ? "noopener noreferrer" : undefined}>
        {children}
      </a>
    );
  },
  img({ alt }) {
    // Never fetch an image from untrusted assistant output.
    return <span>{alt}</span>;
  },
  table({ node: _node, ...props }) {
    return <div className={styles.tableScroll}><table {...props} /></div>;
  },
};

const remarkPlugins = [remarkGfm];

const MarkdownBody = memo(function MarkdownBody({ content }: { content: string }) {
  return (
    <ReactMarkdown remarkPlugins={remarkPlugins} components={components} urlTransform={safeUrl} skipHtml>
      {content}
    </ReactMarkdown>
  );
});

const AssistantMarkdown = memo(function AssistantMarkdown({ content }: { content: string }) {
  const deferredContent = useDeferredValue(content);
  return <div className={styles.markdown}><MarkdownBody content={deferredContent} /></div>;
});

export default AssistantMarkdown;
