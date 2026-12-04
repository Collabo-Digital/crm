import { Link, useSearchParams } from "react-router";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { useQuery } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";

import { activateSchema, type ActivateFormValues } from "~/lib/schemas/auth.schemas";
import { useActivateMutation } from "~/hooks/use-auth-mutations";
import { authService } from "~/services/auth.service";
import { AUTH_INPUT } from "~/lib/auth-ui";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";

export function meta() {
  return [{ title: "Set your password | Collabo CRM" }];
}

/**
 * The link in the access-approved email: the customer chooses a password and
 * the account is made, already verified, then opens the Plan step.
 */
export default function ActivatePage() {
  const [searchParams] = useSearchParams();
  const token = searchParams.get("token") ?? "";
  const activationQuery = useQuery({
    queryKey: ["auth", "activation", token],
    queryFn: () => authService.getActivation(token),
    enabled: !!token,
    retry: false,
  });
  const activate = useActivateMutation();
  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<ActivateFormValues>({
    resolver: zodResolver(activateSchema),
    defaultValues: { password: "", confirmPassword: "" },
  });

  if (token && activationQuery.isLoading) {
    return <Loader2 className="mx-auto size-6 animate-spin text-muted-foreground" aria-label="Loading" />;
  }

  if (!token || activationQuery.isError || !activationQuery.data) {
    return (
      <div className="text-center">
        <h1 className="text-[28px] font-bold text-foreground">This link can&apos;t be used</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          It has expired or has already been used. If you already set your password, sign in. Otherwise, ask the Collabo team for a new link.
        </p>
        <Button asChild size="lg" className="mt-6 h-11 w-full font-semibold">
          <Link to="/auth/login">Sign in</Link>
        </Button>
      </div>
    );
  }

  const { firstName, email } = activationQuery.data;

  return (
    <div>
      <div className="mb-7">
        <h1 className="text-[38px] font-bold text-foreground">Welcome, {firstName}</h1>
        <p className="mt-1.5 text-sm text-muted-foreground">
          Choose a password for <span className="font-medium text-foreground">{email}</span>.
        </p>
      </div>

      <form onSubmit={handleSubmit(({ password }) => activate.mutate({ token, password }))} className="flex flex-col gap-4">
        {(["password", "confirmPassword"] as const).map((name) => (
          <div key={name}>
            <label htmlFor={name} className="mb-1.5 block text-sm font-medium text-foreground">
              {name === "password" ? "Password" : "Confirm password"}
            </label>
            <Input
              id={name}
              type="password"
              placeholder={name === "password" ? "Min. 8 characters" : undefined}
              autoComplete="new-password"
              aria-invalid={!!errors[name]}
              aria-describedby={errors[name] ? `${name}-error` : undefined}
              {...register(name)}
              className={AUTH_INPUT}
            />
            {errors[name] && <p id={`${name}-error`} className="mt-1 text-xs text-danger-text">{errors[name]?.message}</p>}
          </div>
        ))}

        <Button type="submit" size="lg" disabled={activate.isPending} className="mt-4 h-11 w-full font-semibold">
          {activate.isPending ? (
            <>
              <Loader2 className="animate-spin" />
              Creating account…
            </>
          ) : (
            "Create account"
          )}
        </Button>
      </form>
    </div>
  );
}
