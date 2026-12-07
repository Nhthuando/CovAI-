/* eslint-disable no-unused-vars */
import { useEffect, useState } from "react";
import { Routes, Route, Navigate, Link } from "react-router-dom";
import Lenis from "lenis";
import { ArrowLeft, Loader2, ShieldAlert } from "lucide-react";
import "./index.css";
import "./components/landing/landing.css";
import Navbar from "./components/Navbar";
import Hero from "./components/Hero";
import IDEPreview from "./components/IDEPreview";
import Features from "./components/Features";
import Workflow from "./components/Workflow";
import Pricing from "./components/Pricing";
import Footer from "./components/Footer";
import LoginPage from "./pages/LoginPage";
import RegisterPage from "./pages/RegisterPage";
import DashboardPage from "./pages/DashboardPage";
import ProjectSelectionPage from "./pages/ProjectSelectionPage";
import GithubCallbackPage from "./pages/GithubCallbackPage";
import ResetPasswordPage from "./pages/ResetPasswordPage";
import IntegrationReportPage from "./pages/IntegrationReportPage";
import InvitationPage from "./pages/InvitationPage";
import LegalPage from "./pages/LegalPage";
import AdminPage from "./pages/AdminPage";
import { NotificationProvider } from "./contexts/NotificationContext";
import { ThemeProvider } from "./contexts/ThemeContext";
import { RunningProcessProvider } from "./contexts/RunningProcessContext";
import { ToastProvider } from "./components/dashboard/ToastContext";
import FloatingJobQueue from "./components/FloatingJobQueue";
import { useAuth } from "./hooks/useAuth";
import { decodeAccessTokenPayload, getAccessToken } from "./lib/authSession";
import { resolveAdminRoutePhase } from "./lib/adminRouteGuard";
import GlobalErrorBoundary from "./components/common/GlobalErrorBoundary";
import { Button } from "./components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
} from "./components/ui/card";

/* ── Landing Page ─────────────────────────────────────────── */
function LandingPage() {
  useEffect(() => {
    const lenis = new Lenis({
      duration: 1.05,
      smoothWheel: true,
      wheelMultiplier: 0.95,
    });
    let rafId;
    const raf = (time) => {
      lenis.raf(time);
      rafId = requestAnimationFrame(raf);
    };
    rafId = requestAnimationFrame(raf);
    return () => {
      cancelAnimationFrame(rafId);
      lenis.destroy();
    };
  }, []);

  return (
    <div className="lp min-h-screen flex flex-col">
      <Navbar />
      <main className="flex-1">
        <Hero />
        <IDEPreview />
        <Features />
        <Workflow />
        <Pricing />
      </main>
      <Footer />
    </div>
  );
}

/* ── Protected Route ────────────────────────────────────────── */
function ProtectedRoute({ children }) {
  const token = getAccessToken();
  if (!token) {
    return <Navigate to="/" replace />;
  }
  return children;
}

/* ── Admin Route Guard ──────────────────────────────────────── */
function AdminRoute({ children }) {
  const token = getAccessToken();
  const { userId, revalidateProfile } = useAuth();
  const [authCheck, setAuthCheck] = useState(() => ({
    token: null,
    userId: null,
    resolved: false,
    isAdmin: false,
  }));

  useEffect(() => {
    let active = true;
    if (!token) {
      return () => {
        active = false;
      };
    }

    const tokenUserId = decodeAccessTokenPayload(token)?.userId || null;
    revalidateProfile({ force: true })
      .then((profile) => {
        if (!active) return;
        setAuthCheck({
          token,
          userId: profile?.id || tokenUserId,
          resolved: true,
          isAdmin: Boolean(profile?.isAdmin),
        });
      })
      .catch(() => {
        if (!active) return;
        setAuthCheck({
          token,
          userId: tokenUserId,
          resolved: true,
          isAdmin: false,
        });
      });

    return () => {
      active = false;
    };
  }, [token, revalidateProfile]);

  const effectiveUserId =
    userId || decodeAccessTokenPayload(token)?.userId || null;
  const routePhase = resolveAdminRoutePhase(authCheck, {
    token,
    userId: effectiveUserId,
  });

  if (routePhase === "unauthenticated") {
    return <Navigate to="/login" replace />;
  }

  if (routePhase === "checking") {
    return (
      <main className="min-h-screen bg-[var(--color-bg)] text-[var(--color-text)] flex items-center justify-center p-6 font-sans">
        <div className="flex items-center gap-2.5 text-sm text-[var(--color-text-secondary)]">
          <Loader2 className="w-4 h-4 animate-spin text-[var(--color-primary)]" />
          <span>Verifying administrator access...</span>
        </div>
      </main>
    );
  }

  if (routePhase === "denied") {
    return (
      <main
        data-testid="admin-access-denied"
        className="min-h-screen bg-[var(--color-bg)] text-[var(--color-text)] flex items-center justify-center p-6 font-sans"
      >
        <Card className="w-full max-w-md">
          <CardHeader>
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-md border border-rose-500/20 bg-rose-500/10 flex items-center justify-center text-rose-400 shrink-0">
                <ShieldAlert className="w-4 h-4" />
              </div>
              <div>
                <h1 className="text-base font-semibold leading-snug tracking-tight text-[var(--color-text)]">
                  <span className="font-mono tabular-nums">403</span> — Access Denied
                </h1>
                <CardDescription>
                  Administrator authorization required
                </CardDescription>
              </div>
            </div>
          </CardHeader>
          <CardContent>
            <p className="text-sm text-[var(--color-text-secondary)] leading-relaxed">
              Your account does not have administrator permissions to access the CovAI Admin workspace.
            </p>
          </CardContent>
          <CardFooter className="justify-end">
            <Button variant="secondary" size="sm" asChild>
              <Link to="/projects" data-testid="admin-back-to-projects">
                <ArrowLeft className="w-3.5 h-3.5" />
                <span>Back to Projects</span>
              </Link>
            </Button>
          </CardFooter>
        </Card>
      </main>
    );
  }

  return children;
}

/* ── Redirect if Authenticated ─────────────────────────────── */
function RedirectIfAuthenticated({ children }) {
  const token = getAccessToken();
  if (token) {
    return <Navigate to="/projects" replace />;
  }
  return children;
}

/* ── App Router ───────────────────────────────────────────── */
function AppContent() {
  const { userId } = useAuth();

  return (
    <>
      <Routes>
        <Route path="/invitations/:token" element={<InvitationPage />} />
        <Route
          path="/"
          element={
            <RedirectIfAuthenticated>
              <LandingPage />
            </RedirectIfAuthenticated>
          }
        />
        <Route
          path="/login"
          element={
            <RedirectIfAuthenticated>
              <LoginPage />
            </RedirectIfAuthenticated>
          }
        />
        <Route
          path="/register"
          element={
            <RedirectIfAuthenticated>
              <RegisterPage />
            </RedirectIfAuthenticated>
          }
        />
        <Route
          path="/reset-password"
          element={
            <RedirectIfAuthenticated>
              <ResetPasswordPage />
            </RedirectIfAuthenticated>
          }
        />
        <Route
          path="/projects"
          element={
            <ProtectedRoute>
              <ProjectSelectionPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/main-editor"
          element={
            <ProtectedRoute>
              <DashboardPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/editor"
          element={<Navigate to="/main-editor" replace />}
        />
        <Route
          path="/project/:projectId/reports/integration"
          element={
            <ProtectedRoute>
              <IntegrationReportPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/admin"
          element={
            <AdminRoute>
              <AdminPage />
            </AdminRoute>
          }
        />
        <Route path="/auth/github/callback" element={<GithubCallbackPage />} />
        <Route path="/privacy" element={<LegalPage section="privacy" />} />
        <Route path="/terms" element={<LegalPage section="terms" />} />
        <Route path="/telemetry" element={<LegalPage section="telemetry" />} />
        <Route
          path="*"
          element={
            <main className="min-h-screen grid place-items-center bg-[var(--color-bg)] p-6 text-[var(--color-text)]">
              <div className="space-y-4 text-center">
                <h1 className="text-2xl font-semibold">404 - Page not found</h1>
                <Link to="/" className="text-[var(--color-primary)] underline">
                  Back to home
                </Link>
              </div>
            </main>
          }
        />
      </Routes>
      <FloatingJobQueue />
    </>
  );
}

function App() {
  const { userId } = useAuth();
  return (
    <ThemeProvider>
      <NotificationProvider>
        <RunningProcessProvider
          key={userId || "anonymous"}
          sessionUserId={userId}
        >
          <ToastProvider>
            <GlobalErrorBoundary>
              <AppContent />
            </GlobalErrorBoundary>
          </ToastProvider>
        </RunningProcessProvider>
      </NotificationProvider>
    </ThemeProvider>
  );
}

export default App;
