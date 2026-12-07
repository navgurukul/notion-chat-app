"use client";

import { signIn, signOut, useSession } from "next-auth/react";
import { useEffect, useMemo, useSyncExternalStore } from "react";

import { useRouter } from "next/navigation";
import { Loader2, MessageSquare } from "lucide-react";
import { hasNavgurukulDomainAccess } from "@/lib/shared/navgurukul-domain";
import { APP_NAME } from "@/lib/shared/brand";

function getCallbackUrl() {
  const requested = new URLSearchParams(window.location.search).get("callbackUrl");
  return requested?.startsWith("/") && !requested.startsWith("//") ? requested : "/";
}

// NextAuth redirects here with ?error=... (pages.error is "/login").
// Read it without a hydration mismatch: null on the server, the real value on the client.
const subscribeNoop = () => () => {};
function useAuthError() {
  return useSyncExternalStore(
    subscribeNoop,
    () => new URLSearchParams(window.location.search).get("error"),
    () => null,
  );
}

export default function LoginPage() {
  const { status, data } = useSession();
  const router = useRouter();
  const authError = useAuthError();
  const allowed = useMemo(() => {
    if (status !== "authenticated") return false;
    return hasNavgurukulDomainAccess({ user: { email: data?.user?.email } });
  }, [status, data?.user?.email]);

  useEffect(() => {
    if (status === "authenticated") {
      if (allowed) router.push(getCallbackUrl());
    }
  }, [status, allowed, router]);

  if (status === "loading") {
    return (
      <div className="min-h-screen flex items-center justify-center bg-app text-fg">
        <Loader2 className="animate-spin h-10 w-10 text-blue-500" />
      </div>
    );
  }

  const signedInWithoutAccess = status === "authenticated" && !allowed;
  const errorMessage = signedInWithoutAccess
    ? `You're signed in as ${data?.user?.email ?? "an account"}, which doesn't have access. Sign out and use your NavGurukul Google account.`
    : authError === "AccessDenied"
      ? "That Google account doesn't have access. Sign in with your NavGurukul Google account."
      : authError
        ? "Sign-in didn't work. Please try again."
        : null;

  return (
    <div className="min-h-screen flex flex-col items-center justify-center bg-app text-fg p-4">
      <div className="w-full max-w-md p-6 sm:p-8 rounded-2xl bg-fg/5 border border-fg/10 backdrop-blur-xl shadow-2xl">
        <div className="flex flex-col items-center mb-8">
          <div className="p-4 rounded-2xl bg-blue-600 mb-4">
            <MessageSquare className="w-10 h-10 text-white" aria-hidden="true" />
          </div>
          <h1 className="text-3xl font-bold mb-2 text-center">{APP_NAME}</h1>
          <p className="text-fg/60 text-center">
            Sign in with your Google account to start chatting with your Notion
            database.
          </p>
        </div>

        {errorMessage && (
          <p role="alert" className="mb-4 rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-200 light:text-red-800">
            {errorMessage}
          </p>
        )}

        {signedInWithoutAccess ? (
          <button
            type="button"
            onClick={() => signOut({ callbackUrl: "/login" })}
            className="w-full py-4 px-6 rounded-xl border border-transparent bg-white text-black font-semibold light:border-fg/15 light:hover:bg-slate-50 hover:bg-white/90 transition-all active:scale-[0.98]"
          >
            Sign out
          </button>
        ) : (
          <button
            type="button"
            onClick={() =>
              signIn(
                "google",
                { callbackUrl: getCallbackUrl() },
                // After a rejected account, let the user pick a different one.
                authError ? { prompt: "select_account" } : undefined,
              )
            }
            className="w-full py-4 px-6 rounded-xl border border-transparent bg-white text-black font-semibold light:border-fg/15 light:hover:bg-slate-50 flex items-center justify-center gap-3 hover:bg-white/90 transition-all active:scale-[0.98]"
          >
            <svg className="w-5 h-5" viewBox="0 0 24 24" aria-hidden="true">
              <path
                fill="#4285F4"
                d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
              />
              <path
                fill="#34A853"
                d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
              />
              <path
                fill="#FBBC05"
                d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"
              />
              <path
                fill="#EA4335"
                d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"
              />
            </svg>
            Continue with Google
          </button>
        )}

        <p className="mt-8 text-center text-xs text-fg/55">
          Only NavGurukul Google accounts can sign in.
        </p>
      </div>
    </div>
  );
}
