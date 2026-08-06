import { useState, type FormEvent } from "react";
import { Logo } from "./components/Logo";

type State =
  | { kind: "idle" }
  | { kind: "sending" }
  | { kind: "done"; already: boolean }
  | { kind: "error"; message: string };

export function Landing() {
  const [email, setEmail] = useState("");
  const [company, setCompany] = useState(""); // honeypot — see below
  const [state, setState] = useState<State>({ kind: "idle" });

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (state.kind === "sending") return;

    const value = email.trim();
    if (!value || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
      setState({ kind: "error", message: "That doesn't look like an email." });
      return;
    }

    setState({ kind: "sending" });
    try {
      const res = await fetch("/api/waitlist", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: value, company }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setState({
          kind: "error",
          message: data.error || "Something went wrong. Try again?",
        });
        return;
      }
      setState({ kind: "done", already: Boolean(data.already) });
    } catch {
      setState({ kind: "error", message: "Network error. Try again?" });
    }
  }

  const done = state.kind === "done";

  return (
    <main className="landing">
      <div className="landing-inner">
        <Logo size={84} className="landing-logo" />

        <h1>poolstrade</h1>
        <p className="tagline">
          Launch analytics for Uniswap on Robinhood Chain.
        </p>

        <p className="blurb">
          Every launch, priced in USD, seconds after it happens — plus the
          wallets actually making money on them.
        </p>

        {done ? (
          <div className="landing-done" role="status">
            <div className="tick" aria-hidden="true">
              ✓
            </div>
            <p>
              {state.already
                ? "You're already on the list."
                : "You're on the list."}
            </p>
            <span className="dim">We'll email you when it opens up.</span>
          </div>
        ) : (
          <form className="landing-form" onSubmit={submit} noValidate>
            {/*
              Honeypot. Real people never see this field, so anything that
              fills it in is a bot and the server drops the request. Cheaper
              and less hostile than a captcha, and it needs no third party.
            */}
            <div className="hp" aria-hidden="true">
              <label htmlFor="company">Company</label>
              <input
                id="company"
                name="company"
                type="text"
                tabIndex={-1}
                autoComplete="off"
                value={company}
                onChange={(e) => setCompany(e.target.value)}
              />
            </div>

            <label className="sr-only" htmlFor="email">
              Email address
            </label>
            <input
              id="email"
              className="landing-input"
              type="email"
              inputMode="email"
              autoComplete="email"
              placeholder="you@email.com"
              value={email}
              onChange={(e) => {
                setEmail(e.target.value);
                if (state.kind === "error") setState({ kind: "idle" });
              }}
              disabled={state.kind === "sending"}
            />
            <button
              className="landing-btn"
              type="submit"
              disabled={state.kind === "sending"}
            >
              {state.kind === "sending" ? "Joining…" : "Join waitlist"}
            </button>
          </form>
        )}

        {state.kind === "error" && (
          <p className="landing-error" role="alert">
            {state.message}
          </p>
        )}

        <footer className="landing-foot">
          <span>Robinhood Chain · 4663</span>
        </footer>
      </div>
    </main>
  );
}
