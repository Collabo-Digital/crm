import { useState } from "react";
import { Link } from "react-router";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { Loader2, MailCheck } from "lucide-react";

import { requestAccessSchema, type RequestAccessFormValues } from "~/lib/schemas/auth.schemas";
import { useRequestAccessMutation } from "~/hooks/use-auth-mutations";
import { AUTH_INPUT } from "~/lib/auth-ui";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";

const CONTACT_FIELDS: ReadonlyArray<{
  name: keyof RequestAccessFormValues;
  label: string;
  placeholder: string;
  autoComplete: string;
  type?: string;
}> = [
  { name: "email", label: "Work email", placeholder: "you@company.com", autoComplete: "email", type: "email" },
  { name: "phone", label: "Phone or WhatsApp", placeholder: "+91 98450 12310", autoComplete: "tel", type: "tel" },
  { name: "companyName", label: "Company", placeholder: "Acme Foods", autoComplete: "organization" },
  { name: "website", label: "Website (optional)", placeholder: "acmefoods.in", autoComplete: "url" },
];

/**
 * The sign-up page while the waitlist is on (ACCESS_REQUIRED): no account is
 * made here. The Collabo team reviews the request and emails a sign-up link.
 */
export function RequestAccessForm() {
  const requestAccess = useRequestAccessMutation();
  const [submittedEmail, setSubmittedEmail] = useState<string | null>(null);
  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<RequestAccessFormValues>({
    resolver: zodResolver(requestAccessSchema),
    defaultValues: { firstName: "", lastName: "", email: "", phone: "", companyName: "", website: "" },
  });

  function onSubmit(values: RequestAccessFormValues) {
    requestAccess.mutate(
      { ...values, website: values.website?.trim() || undefined },
      { onSuccess: () => setSubmittedEmail(values.email) },
    );
  }

  if (submittedEmail) {
    return (
      <div className="text-center">
        <MailCheck className="mx-auto size-10 text-brand-strong" aria-hidden />
        <h1 className="mt-4 text-[28px] font-bold text-foreground">Thanks, we&apos;ll be in touch</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          We&apos;ll email <span className="font-medium text-foreground">{submittedEmail}</span> when your account is ready.
        </p>
        <SignInLink />
      </div>
    );
  }

  const renderFieldError = (name: keyof RequestAccessFormValues) =>
    errors[name] && <p id={`${name}-error`} className="mt-1 text-xs text-danger-text">{errors[name]?.message}</p>;

  return (
    <div>
      <div className="mb-7">
        <h1 className="text-[38px] font-bold text-foreground">Request access</h1>
        <p className="mt-1.5 text-sm text-muted-foreground">
          Tell us about your business. We&apos;ll email you when your account is ready.
        </p>
      </div>

      <form onSubmit={handleSubmit(onSubmit)} className="flex flex-col gap-4">
        <div className="grid grid-cols-2 gap-3">
          {(["firstName", "lastName"] as const).map((name) => (
            <div key={name}>
              <label htmlFor={name} className="mb-1.5 block text-sm font-medium text-foreground">
                {name === "firstName" ? "First name" : "Last name"}
              </label>
              <Input
                id={name}
                autoComplete={name === "firstName" ? "given-name" : "family-name"}
                aria-invalid={!!errors[name]}
                aria-describedby={errors[name] ? `${name}-error` : undefined}
                {...register(name)}
                className={AUTH_INPUT}
              />
              {renderFieldError(name)}
            </div>
          ))}
        </div>

        {CONTACT_FIELDS.map((field) => (
          <div key={field.name}>
            <label htmlFor={field.name} className="mb-1.5 block text-sm font-medium text-foreground">
              {field.label}
            </label>
            <Input
              id={field.name}
              type={field.type ?? "text"}
              placeholder={field.placeholder}
              autoComplete={field.autoComplete}
              aria-invalid={!!errors[field.name]}
              aria-describedby={errors[field.name] ? `${field.name}-error` : undefined}
              {...register(field.name)}
              className={AUTH_INPUT}
            />
            {renderFieldError(field.name)}
          </div>
        ))}

        <Button type="submit" size="lg" disabled={requestAccess.isPending} className="mt-4 h-11 w-full font-semibold">
          {requestAccess.isPending ? (
            <>
              <Loader2 className="animate-spin" />
              Sending…
            </>
          ) : (
            "Request access"
          )}
        </Button>
      </form>

      <SignInLink />
    </div>
  );
}

function SignInLink() {
  return (
    <p className="mt-4 text-center text-sm text-muted-foreground">
      Already have an account?{" "}
      <Link to="/auth/login" className="font-semibold text-brand-strong transition-colors hover:text-brand-strong-hover">
        Sign in
      </Link>
    </p>
  );
}
