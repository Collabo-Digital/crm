import "~/lib/zod-jitless";
import {
  isRouteErrorResponse,
  Links,
  Meta,
  Outlet,
  Scripts,
  ScrollRestoration,
  useLocation,
  useMatches,
  useNavigate,
} from "react-router";

import type { Route } from "./+types/root";
import { QueryProvider } from "~/providers/query-provider";
import { TooltipProvider } from "~/components/ui/tooltip";
import { Toaster } from "~/components/ui/sonner";
import { useThemeStore } from "~/stores/theme.store";
import { useAuthStore } from "~/stores/auth.store";
import { useEffect, useRef } from "react";
import "./app.css";
import { loginPath } from "~/lib/return-path";
import { RouteAnnouncer } from "~/components/app/route-announcer";
import { MotionConfig } from "framer-motion";

export const links: Route.LinksFunction = () => [
  { rel: "icon", href: "/favicon.ico", sizes: "32x32" },
  { rel: "icon", type: "image/png", href: "/brand/favicon-32.png", sizes: "32x32" },
  { rel: "icon", type: "image/png", href: "/brand/icon-192.png", sizes: "192x192" },
  { rel: "apple-touch-icon", href: "/brand/apple-touch-icon.png", sizes: "180x180" },
];

/** Applies the saved theme (stores/theme.store.ts, key "crm-theme") before the first paint. */
const THEME_SCRIPT = `try{var t=(JSON.parse(localStorage.getItem("crm-theme")||"{}").state||{}).theme||"light";if(t==="dark"||(t==="system"&&matchMedia("(prefers-color-scheme: dark)").matches))document.documentElement.classList.add("dark")}catch(e){}`;

export function Layout({ children }: { children: React.ReactNode }) {
  return (
    // The theme class is set before React hydrates (no light flash), so the
    // attributes of <html> differ from the prerendered page on purpose.
    <html lang="en" suppressHydrationWarning>
      <head>
        <meta charSet="utf-8" />
        <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
        <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content" />
        <Meta />
        <Links />
      </head>
      <body>
        {children}
        <Toaster position="top-right" richColors />
        <ScrollRestoration />
        <Scripts />
      </body>
    </html>
  );
}

/** Syncs the theme store state to the document root class on mount and theme changes. */
function ThemeInit() {
  const theme = useThemeStore((s) => s.theme);
  useEffect(() => {
    const root = document.documentElement;
    const isDark =
      theme === "dark" ||
      (theme === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches);
    root.classList.toggle("dark", isDark);
  }, [theme]);
  return null;
}

/**
 * Watches for auth state transitions: authenticated → unauthenticated.
 * Redirects to /auth/login when logout occurs (covers API interceptor logout,
 * manual sign-out, and token refresh failure). A session that ended on its own
 * comes back to the page it was on after signing in again.
 */
function LogoutRedirect() {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  // A logout in another tab also updates this tab. Keep public pages, shared
  // bills and tracking links readable without a session. Private routes still
  // have their own auth guards as well as this end-of-session redirect.
  const publicPage = useMatches().some(({ id }) => id === "routes/home" || id.startsWith("routes/public/"));
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);
  const prevAuth = useRef(isAuthenticated);

  useEffect(() => {
    // Auth pages are already for signed-out visitors: signing out on the
    // invite page keeps it open, to accept as the invitee.
    if (prevAuth.current && !isAuthenticated && !publicPage && !pathname.startsWith("/auth/")) {
      navigate(loginPath(useAuthStore.getState().returnTo), { replace: true });
    }
    prevAuth.current = isAuthenticated;
  }, [isAuthenticated, navigate, pathname, publicPage]);

  return null;
}

export default function App() {
  return (
    <QueryProvider>
      <TooltipProvider>
        {/* Framer Motion ignores the device's reduce-motion setting unless
            told: with it on, nothing slides, shakes or grows. */}
        <MotionConfig reducedMotion="user">
          <ThemeInit />
          <LogoutRedirect />
          <Outlet />
          <RouteAnnouncer />
        </MotionConfig>
      </TooltipProvider>
    </QueryProvider>
  );
}

export function ErrorBoundary({ error }: Route.ErrorBoundaryProps) {
  let message = "Oops!";
  let details = "An unexpected error occurred.";
  let stack: string | undefined;

  if (isRouteErrorResponse(error)) {
    message = error.status === 404 ? "404" : "Error";
    details =
      error.status === 404
        ? "The requested page could not be found."
        : error.statusText || details;
  } else if (import.meta.env.DEV && error && error instanceof Error) {
    details = error.message;
    stack = error.stack;
  }

  // Outside every provider, so plain links: a full load starts the app afresh.
  return (
    <main className="pt-16 p-4 container mx-auto">
      <h1>{message}</h1>
      <p>{details}</p>
      <p className="mt-4 flex gap-4 text-sm">
        <a href="/" className="font-semibold underline">Go to your workspace</a>
        <button type="button" className="font-semibold underline" onClick={() => window.location.reload()}>
          Reload page
        </button>
      </p>
      {stack && (
        <pre className="w-full p-4 overflow-x-auto">
          <code>{stack}</code>
        </pre>
      )}
    </main>
  );
}
