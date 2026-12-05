import type { Metadata } from "next";
import { getServerSession } from "next-auth";
import { redirect } from "next/navigation";
import Link from "next/link";
import { LinkIcon, MessageSquare } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { authOptions } from "@/lib/auth/options";
import { getSharedChatByToken } from "@/lib/chat/share/share-read";
import { hasNavgurukulDomainAccess } from "@/lib/shared/navgurukul-domain";
import { APP_NAME } from "@/lib/shared/brand";
import LocalTime from "@/components/LocalTime";

export const metadata: Metadata = {
  title: `Shared chat · ${APP_NAME}`,
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const UNAVAILABLE_MESSAGE = "This shared chat is not available.";

function BrandLink() {
  return (
    <Link href="/" className="inline-flex items-center gap-2 text-sm font-semibold text-white hover:text-white/80 transition-colors">
      <span className="rounded-lg bg-blue-600 p-1.5">
        <MessageSquare className="h-4 w-4 text-white" aria-hidden="true" />
      </span>
      {APP_NAME}
    </Link>
  );
}

type SharedPageProps = {
  params: Promise<{ token: string }>;
};

export default async function SharedChatPage({ params }: SharedPageProps) {
  const { token } = await params;
  if (!TOKEN_PATTERN.test(token)) {
    return <Unavailable />;
  }

  const session = await getServerSession(authOptions);
  if (!session) {
    const callbackUrl = `/shared/${token}`;
    redirect(`/login?callbackUrl=${encodeURIComponent(callbackUrl)}`);
  }

  if (!hasNavgurukulDomainAccess(session)) {
    return <Unavailable />;
  }

  const sharedChat = await getSharedChatByToken(token);
  if (!sharedChat) {
    return <Unavailable />;
  }

  return (
    <main className="min-h-screen bg-[#0a0a0a] text-white">
      <div className="mx-auto flex min-h-screen w-full max-w-5xl flex-col px-4 py-8 sm:px-6 md:px-8">
        <header className="mb-8 border-b border-white/10 pb-5">
          <div className="mb-6 flex items-center justify-between gap-3">
            <BrandLink />
            <Link
              href="/"
              className="shrink-0 rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-sm font-medium text-white/80 transition-colors hover:bg-white/10 hover:text-white"
            >
              Open chatbot
            </Link>
          </div>
          <p className="mb-2 text-xs font-medium text-white/55">Shared chat, read only</p>
          <h1 className="text-xl font-semibold text-white sm:text-2xl">{sharedChat.title}</h1>
        </header>

        <section aria-label="Shared chat messages" className="space-y-6">
          {sharedChat.messages.map((message, index) => {
            const isUser = message.role === "user";
            const role = isUser ? "User" : "Assistant";

            return (
              <article key={`${message.createdAt}-${index}`} className="space-y-2">
                <div className={`flex w-full ${isUser ? "justify-end" : "justify-start"}`}>
                  <div className={`flex min-w-0 max-w-[94%] flex-col sm:max-w-[86%] lg:max-w-[80%] ${isUser ? "items-end" : "items-start"}`}>
                    <div className={`min-w-0 max-w-full rounded-2xl p-3.5 shadow-sm sm:p-4 ${isUser
                      ? "rounded-tr-none border border-white/10 bg-white/10"
                      : "rounded-tl-none border border-blue-500/10 bg-blue-600/10"
                    }`}>
                      <p className="mb-2 text-xs font-medium text-white/55">{role}</p>
                      <div className="chat-answer min-w-0 max-w-full text-sm leading-7 text-slate-200 prose prose-invert prose-sm max-w-none prose-p:my-2.5 prose-p:leading-7 prose-headings:font-semibold prose-headings:tracking-tight prose-headings:text-white prose-headings:mt-5 prose-headings:mb-2 prose-h1:text-lg prose-h2:text-base prose-h3:text-sm prose-h4:text-sm prose-ul:my-3 prose-ol:my-3 prose-li:my-1.5 prose-li:marker:text-slate-500 prose-strong:text-white prose-a:text-slate-200 prose-a:underline prose-a:decoration-white/40 prose-a:underline-offset-2 prose-blockquote:border-slate-500 prose-blockquote:bg-white/[0.03] prose-blockquote:rounded-r-lg prose-blockquote:py-1 prose-blockquote:text-slate-300 prose-table:text-sm prose-th:border prose-th:border-white/15 prose-th:bg-white/5 prose-th:px-3 prose-th:py-2 prose-th:text-left prose-td:border prose-td:border-white/10 prose-td:px-3 prose-td:py-2 prose-pre:max-w-full prose-pre:overflow-x-auto prose-pre:rounded-xl prose-pre:bg-slate-950/70 prose-pre:border prose-pre:border-white/10 prose-code:text-slate-200 prose-code:before:content-none prose-code:after:content-none">
                        <ReactMarkdown
                          remarkPlugins={[remarkGfm]}
                          components={{
                            a: ({ href, children }) => (
                              <a href={href} target="_blank" rel="noopener noreferrer">
                                {children}
                              </a>
                            ),
                            table: ({ children }) => (
                              <div className="my-4 max-w-full overflow-x-auto rounded-xl border border-white/10">
                                <table className="m-0 w-full">{children}</table>
                              </div>
                            ),
                          }}
                        >
                          {message.content}
                        </ReactMarkdown>
                      </div>
                    </div>
                    <LocalTime iso={message.createdAt} className="mt-1 px-1 text-xs text-white/55" />
                  </div>
                </div>
              </article>
            );
          })}
        </section>
      </div>
    </main>
  );
}

function Unavailable() {
  return (
    <main className="flex min-h-screen flex-col items-center justify-center bg-[#0a0a0a] px-4 text-center text-white">
      <div className="mb-6 rounded-2xl bg-white/5 p-4">
        <LinkIcon className="h-8 w-8 text-white/55" aria-hidden="true" />
      </div>
      <h1 className="text-xl font-semibold">{UNAVAILABLE_MESSAGE}</h1>
      <p className="mt-2 max-w-sm text-sm text-white/60">
        The link may have been replaced with a new one, or the chat may have been deleted.
      </p>
      <Link
        href="/"
        className="mt-6 rounded-xl bg-blue-600 px-5 py-3 text-sm font-medium text-white transition-colors hover:bg-blue-500"
      >
        Go to {APP_NAME}
      </Link>
    </main>
  );
}
