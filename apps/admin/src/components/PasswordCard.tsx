import { useMutation } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { type ApiError, api } from "../lib/api";
import { Alert, Button, Card, Field, Input } from "./ui";

/** Change the password you sign in with. Other browsers and apps are signed out. */
export function PasswordCard() {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [again, setAgain] = useState("");
  const [mismatch, setMismatch] = useState(false);
  const change = useMutation({
    mutationFn: () =>
      api("/auth/password", {
        method: "POST",
        body: { currentPassword: current, newPassword: next },
      }),
    onSuccess: () => {
      setCurrent("");
      setNext("");
      setAgain("");
    },
  });
  const err = change.error as ApiError | null;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setMismatch(next !== again);
    if (next === again) change.mutate();
  };
  return (
    <Card title="Your password">
      <form onSubmit={submit} className="max-w-md space-y-4">
        <p className="text-sm text-zinc-600 dark:text-zinc-400">
          The password you sign in with. Changing it signs you out in other browsers and apps; this
          one stays signed in.
        </p>
        <Field label="Current password" htmlFor="pw-current">
          <Input
            id="pw-current"
            type="password"
            autoComplete="current-password"
            value={current}
            onChange={(e) => setCurrent(e.target.value)}
            required
          />
        </Field>
        <Field
          label="New password"
          htmlFor="pw-new"
          hint="At least 10 characters."
          error={err?.fields?.newPassword}
        >
          <Input
            id="pw-new"
            type="password"
            autoComplete="new-password"
            minLength={10}
            value={next}
            onChange={(e) => setNext(e.target.value)}
            required
          />
        </Field>
        <Field
          label="New password again"
          htmlFor="pw-again"
          error={mismatch ? "The two new passwords aren't the same." : undefined}
        >
          <Input
            id="pw-again"
            type="password"
            autoComplete="new-password"
            value={again}
            onChange={(e) => setAgain(e.target.value)}
            required
          />
        </Field>
        {err && !err.fields?.newPassword && <Alert tone="error" title={err.message} />}
        {change.isSuccess && <Alert tone="success" title="Your password is changed." />}
        <Button type="submit" busy={change.isPending}>
          Change password
        </Button>
      </form>
    </Card>
  );
}
