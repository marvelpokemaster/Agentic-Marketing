"use client";

import { useEffect, useState } from "react";
import dynamic from "next/dynamic";
import { useRouter } from "next/navigation";
import { supabase } from "@/lib/supabase/client";
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Eye,
  EyeOff,
  Lock,
  Mail,
  Sparkles,
} from "lucide-react";
import { AnimatedButton } from "@/components/ui/AnimatedButton";

const RobotScene = dynamic(() => import("@/components/login/RobotScene"), {
  ssr: false,
});

function authErrorMessage(err: unknown): string {
  if (err && typeof err === "object" && "error" in err) {
    const message = String((err as { error: unknown }).error);
    if (message.includes("Invalid login credentials")) {
      return "Email or password is incorrect.";
    }
    if (message.includes("Email not confirmed")) {
      return "Please confirm your email address first.";
    }
    if (message.includes("User not found")) return "User not found.";
    if (message.includes("Password sign-in disabled")) {
      return "Password sign-in is disabled for this project.";
    }
    if (message.includes("Email not valid")) return "Enter a valid email address.";
    if (message.includes("Password should be at least")) {
      return "Password must be at least 6 characters.";
    }
  }
  if (err && typeof err === "object" && "message" in err) {
    return String((err as { message: unknown }).message);
  }
  if (err instanceof Error) return err.message;
  return "Authentication failed";
}

export default function LoginPage() {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [mode, setMode] = useState<"signin" | "signup">("signin");
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [showScene, setShowScene] = useState(false);

  // Load the 3D scene only on desktop viewports (>= 1024px).
  useEffect(() => {
    const query = window.matchMedia("(min-width: 1024px)");
    const sync = () => setShowScene(query.matches);
    sync();
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, []);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setLoading(true);
    try {
      if (mode === "signin") {
        // Sign in with email and password
        const { data, error } = await supabase.auth.signInWithPassword({
          email,
          password,
        });

        if (error) throw error;

        router.push("/products");
        router.refresh();
      } else {
        // Sign up with email and password
        const { data, error } = await supabase.auth.signUp({
          email,
          password,
        });

        if (error) throw error;

        router.push("/products");
        router.refresh();
      }
    } catch (err) {
      setError(authErrorMessage(err));
      setLoading(false);
    }
  }

  async function handleReset() {
    setError(null);
    setNotice(null);
    if (!email.trim()) {
      setError("Enter your email first, then reset the password.");
      return;
    }
    try {
      const { error } = await supabase.auth.resetPasswordForEmail(email.trim(), {
        redirectTo: `${window.location.origin}/login`,
      });

      if (error) throw error;

      setNotice("Password reset email sent. Check your inbox.");
    } catch (err) {
      setError(authErrorMessage(err));
    }
  }

  function switchMode(next: "signin" | "signup") {
    if (loading) return;
    setMode(next);
    setError(null);
    setNotice(null);
  }

  const isSignin = mode === "signin";

  return (
    <div className="relative min-h-screen w-full overflow-hidden bg-[#07070c] font-body text-[#f1effa] selection:bg-violet-500/30">
      {/* Ambient aurora background */}
      <div className="pointer-events-none absolute inset-0 overflow-hidden">
        <div className="absolute -left-40 -top-40 h-[36rem] w-[36rem] rounded-full bg-violet-500/20 blur-[120px]" />
        <div className="absolute left-1/4 top-1/3 h-[28rem] w-[28rem] rounded-full bg-cyan-400/15 blur-[120px]" />
        <div className="absolute -bottom-32 right-1/4 h-[32rem] w-[32rem] rounded-full bg-violet-500/15 blur-[130px]" />
      </div>

      <main className="login-grid relative z-10 flex min-h-screen w-full flex-col lg:flex-row">
        {/* LEFT — cinematic hero scene */}
        <section className="relative flex min-h-[360px] w-full flex-col justify-between overflow-hidden border-b border-white/5 p-6 sm:p-8 lg:min-h-screen lg:w-[56%] lg:border-b-0 lg:border-r lg:p-12">
          {/* Soft violet/cyan flares behind the 3D scene */}
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            <div className="h-[420px] w-[420px] rounded-full bg-violet-500/20 blur-[110px]" />
            <div className="h-[300px] w-[300px] translate-x-16 -translate-y-10 rounded-full bg-cyan-400/15 blur-[90px]" />
          </div>

          {/* Interactive 3D robot scene — desktop only */}
          {showScene && <RobotScene />}

          {/* Readability gradient at the bottom */}
          <div className="pointer-events-none absolute inset-x-0 bottom-0 h-2/3 bg-gradient-to-t from-[#07070c] via-[#07070c]/70 to-transparent lg:h-1/2" />

          {/* Top floating brand + HUD status chips */}
          <div className="relative z-20 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <span className="relative flex h-8 w-8 items-center justify-center rounded-lg border border-white/10 bg-white/[0.04]">
                <span
                  className="h-3.5 w-3.5 rounded-[4px]"
                  style={{ background: "linear-gradient(135deg, #8b5cf6 0%, #22d3ee 100%)" }}
                />
              </span>
              <span className="font-heading text-lg font-semibold tracking-tight text-[#f5f3ff]">
                Agentic Marketing
              </span>
            </div>

            <div className="flex items-center gap-2 sm:gap-3">
              <div className="inline-flex items-center gap-2 rounded-full border border-white/10 bg-white/[0.04] px-3 py-1.5 backdrop-blur-md">
                <span className="relative flex h-2 w-2">
                  <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-cyan-400 opacity-75" />
                  <span className="relative inline-flex h-2 w-2 rounded-full bg-cyan-400" />
                </span>
                <span className="font-mono text-[10px] font-medium uppercase tracking-[0.14em] text-[#d7d4ea]">
                  6 agents online
                </span>
              </div>
              <div className="hidden items-center gap-1.5 rounded-full border border-white/10 bg-white/[0.04] px-3 py-1.5 backdrop-blur-md sm:inline-flex">
                <Sparkles className="h-3.5 w-3.5 text-violet-300" />
                <span className="font-mono text-[10px] font-medium uppercase tracking-[0.14em] text-[#b9b5cf]">
                  Queue: live
                </span>
              </div>
            </div>
          </div>

          {/* Bottom-left editorial typography */}
          <div className="relative z-20 mt-auto pt-24 lg:max-w-xl">
            <div className="mb-4 inline-flex items-center gap-2">
              <span className="h-px w-6 bg-cyan-300/80" />
              <span className="font-mono text-[11px] font-semibold uppercase tracking-[0.18em] text-cyan-300/90">
                Autonomous campaign engine
              </span>
            </div>
            <h1 className="login-aurora-text font-heading text-4xl font-semibold leading-[1.05] tracking-[-0.02em] sm:text-5xl lg:text-[52px]">
              Your agents are ready.
            </h1>
            <p className="mt-4 max-w-md text-sm leading-relaxed text-[#b9b5cf] sm:text-base">
              Orchestrate multi-channel campaigns, creative testing, and attribution in real time.
            </p>
          </div>
        </section>

        {/* RIGHT — frosted glass login card */}
        <section className="relative flex w-full flex-1 items-center justify-center p-5 sm:p-10 lg:w-[44%] lg:p-12">
          <div className="login-glass-card w-full max-w-md rounded-2xl p-7 backdrop-blur-xl sm:p-10">
            <div className="mb-8">
              <span className="font-mono text-[11px] font-semibold uppercase tracking-[0.16em] text-cyan-300/80">
                {isSignin ? "Command center" : "New workspace"}
              </span>
              <h2 className="mt-3 font-heading text-3xl font-semibold tracking-tight text-[#f5f3ff]">
                {isSignin ? "Welcome back" : "Create your account"}
              </h2>
              <p className="mt-2 text-sm leading-relaxed text-[#a6a2be]">
                {isSignin
                  ? "Sign in to access your autonomous campaign command center."
                  : "Set up a workspace and start running autonomous campaigns."}
              </p>
            </div>

            <form onSubmit={submit} className="space-y-5">
              <div>
                <label
                  htmlFor="email"
                  className="mb-2 block font-mono text-[11px] font-medium uppercase tracking-[0.14em] text-[#a6a2be]"
                >
                  Work email
                </label>
                <div className="relative">
                  <Mail className="pointer-events-none absolute left-3.5 top-1/2 h-[18px] w-[18px] -translate-y-1/2 text-[#7f7b98]" />
                  <input
                    id="email"
                    type="email"
                    autoComplete="email"
                    placeholder="operator@company.com"
                    className="login-input"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    required
                    disabled={loading}
                  />
                </div>
              </div>

              <div>
                <div className="mb-2 flex items-center justify-between gap-3">
                  <label
                    htmlFor="password"
                    className="block font-mono text-[11px] font-medium uppercase tracking-[0.14em] text-[#a6a2be]"
                  >
                    Password
                  </label>
                  {isSignin && (
                    <button
                      type="button"
                      onClick={handleReset}
                      disabled={loading}
                      className="font-mono text-[11px] text-violet-300 transition-colors hover:text-cyan-300 disabled:opacity-50"
                    >
                      Forgot password?
                    </button>
                  )}
                </div>
                <div className="relative">
                  <Lock className="pointer-events-none absolute left-3.5 top-1/2 h-[18px] w-[18px] -translate-y-1/2 text-[#7f7b98]" />
                  <input
                    id="password"
                    type={showPassword ? "text" : "password"}
                    autoComplete={isSignin ? "current-password" : "new-password"}
                    placeholder="••••••••••••"
                    className="login-input login-input-password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    required
                    minLength={6}
                    disabled={loading}
                  />
                  <button
                    type="button"
                    aria-label={showPassword ? "Hide password" : "Show password"}
                    onClick={() => setShowPassword((value) => !value)}
                    className="absolute right-3.5 top-1/2 -translate-y-1/2 text-[#7f7b98] transition-colors hover:text-[#e6e3f5] focus:outline-none"
                  >
                    {showPassword ? (
                      <EyeOff className="h-[18px] w-[18px]" />
                    ) : (
                      <Eye className="h-[18px] w-[18px]" />
                    )}
                  </button>
                </div>
              </div>

              {error && (
                <div className="flex items-center gap-2 rounded-xl border border-rose-400/25 bg-rose-500/10 p-3 text-xs font-medium text-rose-200 backdrop-blur-sm">
                  <AlertTriangle className="h-4 w-4 shrink-0" />
                  <span>{error}</span>
                </div>
              )}

              {notice && (
                <div className="flex items-center gap-2 rounded-xl border border-emerald-400/25 bg-emerald-500/10 p-3 text-xs font-medium text-emerald-200 backdrop-blur-sm">
                  <CheckCircle2 className="h-4 w-4 shrink-0" />
                  <span>{notice}</span>
                </div>
              )}

              <AnimatedButton
                type="submit"
                isLoading={loading}
                loadingText={isSignin ? "Signing in..." : "Creating account..."}
                size="lg"
                className="w-full"
                icon={<ArrowRight className="h-4 w-4" />}
              >
                {isSignin ? "Sign in" : "Create account"}
              </AnimatedButton>
            </form>

            <div className="my-7 flex items-center gap-3">
              <span className="h-px flex-1 bg-white/[0.08]" />
              <span className="font-mono text-[10px] uppercase tracking-[0.2em] text-[#7f7b98]">
                or
              </span>
              <span className="h-px flex-1 bg-white/[0.08]" />
            </div>

            <button
              type="button"
              onClick={() => switchMode(isSignin ? "signup" : "signin")}
              disabled={loading}
              className="w-full text-center text-[13px] text-[#a6a2be] transition-colors hover:text-[#f5f3ff] disabled:opacity-50"
            >
              {isSignin ? (
                <>
                  New to Agentic Marketing?{" "}
                  <span className="login-aurora-text font-medium">Create an account</span>
                </>
              ) : (
                <>
                  Already have an account?{" "}
                  <span className="login-aurora-text font-medium">Sign in</span>
                </>
              )}
            </button>
          </div>
        </section>
      </main>
    </div>
  );
}