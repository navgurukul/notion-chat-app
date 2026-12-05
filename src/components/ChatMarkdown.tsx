import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

// Layout and spacing only; colours come from the theme tokens via the
// --tw-prose-* variables on .chat-answer in globals.css.
const PROSE_CLASSES = [
  "chat-answer min-w-0 max-w-none text-sm leading-7",
  "prose prose-sm",
  "prose-p:my-2.5 prose-p:leading-7",
  "prose-headings:font-semibold prose-headings:tracking-tight prose-headings:mt-5 prose-headings:mb-2",
  "prose-h1:text-lg prose-h2:text-base prose-h3:text-sm prose-h4:text-sm",
  "prose-ul:my-3 prose-ol:my-3 prose-li:my-1.5",
  "prose-a:underline prose-a:decoration-fg/40 prose-a:underline-offset-2",
  "prose-blockquote:bg-fg/[0.03] prose-blockquote:rounded-r-lg prose-blockquote:py-1",
  "prose-table:text-sm prose-th:border prose-th:bg-fg/5 prose-th:px-3 prose-th:py-2 prose-th:text-left",
  "prose-td:border prose-td:px-3 prose-td:py-2",
  "prose-pre:max-w-full prose-pre:overflow-x-auto prose-pre:rounded-xl prose-pre:border prose-pre:border-fg/10",
  "prose-code:before:content-none prose-code:after:content-none",
].join(" ");

const COMPONENTS: Components = {
  a: ({ href, children }) => (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  ),
  table: ({ children }) => (
    <div className="my-4 max-w-full overflow-x-auto rounded-xl border border-fg/10">
      <table className="m-0 w-full">{children}</table>
    </div>
  ),
};

/** Renders a chat message's markdown with the app's prose styles. */
export default function ChatMarkdown({ content }: { content: string }) {
  return (
    <div className={PROSE_CLASSES}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={COMPONENTS}>
        {content}
      </ReactMarkdown>
    </div>
  );
}
