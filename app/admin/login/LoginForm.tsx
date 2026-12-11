"use client";

import { useActionState } from "react";
import { login } from "../actions";

export function LoginForm() {
  const [state, action, pending] = useActionState(login, {});
  return (
    <form action={action} className="login-form">
      <label>
        Password
        <input type="password" name="password" autoComplete="current-password" required autoFocus />
      </label>
      <button type="submit" disabled={pending}>{pending ? "Checking…" : "Sign in"}</button>
      {state.error && <p className="notice error" role="alert">{state.error}</p>}
    </form>
  );
}
