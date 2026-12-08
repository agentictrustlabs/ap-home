"use client";

import { useEffect, useRef, useState } from "react";
import { clearPendingEnroll, enrollReqToQuery } from "./pending-enroll";
import type { EnrollReq } from "./useEnrollReq";
import { setSsoCookie } from "../../lib/sso-cookie";

export function LinkedInConnectOption({
  enroll,
  token,
  via,
  popupMode,
}: {
  enroll: EnrollReq;
  token: string;
  via: string;
  popupMode: boolean;
}) {
  const eligible =
    !!token &&
    enroll.aud === "myorgwallet" &&
    enroll.template === "site-login" &&
    typeof window !== "undefined" &&
    location.origin === "https://www.faithnet.me";
  const query = new URLSearchParams(enrollReqToQuery(enroll));
  if (popupMode) query.set("mode", "popup");
  const connect = query.toString();
  const active = useRef<AbortController | null>(null);
  const [connected, setConnected] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    setBusy(false);
    setConnected(false);
    setError("");
    if (!eligible) return;
    const controller = new AbortController();
    async function check() {
      const result = await fetch("/oidc/linkedin/start", {
        method: "POST",
        cache: "no-store",
        signal: controller.signal,
        headers: {
          authorization: "Bearer " + token,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          action: "status",
          state: enroll.state,
          connect,
        }),
      });
      if (!result.ok) return;
      const status = await result.json();
      if (controller.signal.aborted) return;
      setConnected(status.connected === true);
      const outcome = new URLSearchParams(location.search).get(
        "linkedin_outcome",
      );
      if (outcome === "failed")
        setError(
          "Home could not verify LinkedIn. You can try again or continue signing in.",
        );
      if (outcome === "cancelled")
        setError("LinkedIn was cancelled. You can still continue signing in.");
    }
    void check().catch(() => {});
    return () => {
      controller.abort();
      active.current?.abort();
      active.current = null;
    };
  }, [eligible, token, connect, enroll.state]);

  async function start() {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/oidc/linkedin/start", {
        signal: controller.signal,
        method: "POST",
        cache: "no-store",
        headers: {
          authorization: "Bearer " + token,
          "content-type": "application/json",
        },
        body: JSON.stringify({ state: enroll.state, connect }),
      });
      const result = await response.json();
      if (controller.signal.aborted) return;
      if (!response.ok)
        throw Error(
          result.error || "Home could not start LinkedIn verification.",
        );
      if (result.connected === true) {
        setConnected(true);
        return;
      }
      const url = new URL(result.url);
      if (
        url.origin !== "https://www.linkedin.com" ||
        url.pathname !== "/oauth/v2/authorization"
      )
        throw Error("Home returned an invalid LinkedIn destination.");
      setSsoCookie(token, via);
      clearPendingEnroll(); // The provider callback resumes this exact Connect request.
      location.assign(url.href);
    } catch (e) {
      if (controller.signal.aborted) return;
      setError(
        e instanceof Error
          ? e.message
          : "Home could not start LinkedIn verification.",
      );
    } finally {
      if (active.current === controller) {
        active.current = null;
        setBusy(false);
      }
    }
  }
  if (!eligible) return null;
  return (
    <div>
      {connected ? (
        <p role="status">LinkedIn verified for your personal badge.</p>
      ) : (
        <button
          type="button"
          className="btn-ghost onboarding-secondary"
          disabled={busy}
          onClick={start}
        >
          {busy
            ? "Opening LinkedIn…"
            : "Verify LinkedIn for my personal badge (optional)"}
        </button>
      )}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}
