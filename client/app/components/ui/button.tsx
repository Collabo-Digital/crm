import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { Slot } from "radix-ui"

import { cn } from "~/lib/utils"
import { useIsWorkspaceReadOnly } from "~/lib/workspace-read-only"

const PRIMARY = "bg-brand text-brand-foreground shadow-sm hover:bg-brand-hover"

/** Variants that save, create, send or delete: greyed out while the workspace is read-only. */
const VARIANTS_GREYED_WHEN_READ_ONLY = new Set(["default", "brand", "accent", "destructive"])

const buttonVariants = cva(
  "group/button inline-flex shrink-0 items-center justify-center rounded-lg border border-transparent bg-clip-padding text-sm font-medium whitespace-nowrap transition-all select-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring active:not-aria-[haspopup]:translate-y-px disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      // The ladder: one primary (lime) for the main action on a view, outline
      // for the other actions, ghost or link for the quiet ones. Lime reads in
      // both themes; a black fill vanishes on the dark page.
      variant: {
        default: PRIMARY,
        // Older names for the primary, kept so existing call sites render it.
        brand: PRIMARY,
        accent: PRIMARY,
        outline:
          "border-border bg-background hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground dark:border-input/40 dark:bg-input/10 dark:hover:bg-input/20",
        secondary:
          "bg-secondary text-secondary-foreground hover:bg-[color-mix(in_oklch,var(--secondary),var(--foreground)_5%)] aria-expanded:bg-secondary aria-expanded:text-secondary-foreground",
        ghost:
          "hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground dark:hover:bg-muted/50",
        destructive:
          "bg-destructive/10 text-danger-text hover:bg-destructive/20 dark:bg-destructive/20 dark:hover:bg-destructive/30",
        link: "text-primary underline-offset-4 hover:underline",
      },
      size: {
        default:
          "h-8 gap-1.5 px-2.5 has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2",
        xs: "h-6 gap-1 rounded-[min(var(--radius-md),10px)] px-2 text-xs in-data-[slot=button-group]:rounded-lg has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3",
        sm: "h-7 gap-1 rounded-[min(var(--radius-md),12px)] px-2.5 text-[0.8rem] in-data-[slot=button-group]:rounded-lg has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3.5",
        lg: "h-9 gap-1.5 px-2.5 has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2",
        // Padding and radius are pinned to the dashboard/invoices header CTA
        // (`h-auto rounded-full px-4.5 py-2`) so every page-header action
        // button is the same pill — don't "tidy" this back to py-2.5.
        action: "h-auto gap-1.5 rounded-full px-4.5 py-2 font-semibold",
        icon: "size-8",
        "icon-xs":
          "size-6 rounded-[min(var(--radius-md),10px)] in-data-[slot=button-group]:rounded-lg [&_svg:not([class*='size-'])]:size-3",
        "icon-sm":
          "size-7 rounded-[min(var(--radius-md),12px)] in-data-[slot=button-group]:rounded-lg",
        "icon-lg": "size-9",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
)

function Button({
  className,
  variant = "default",
  size = "default",
  asChild = false,
  allowWhenReadOnly = false,
  disabled,
  ...props
}: React.ComponentProps<"button"> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean
    /** A lime or red button that only reads (download, filter, close): it stays usable in a read-only workspace. */
    allowWhenReadOnly?: boolean
  }) {
  const Comp = asChild ? Slot.Root : "button"
  // A link styled as a button only navigates, so it is never greyed out.
  const isBlockedByReadOnly =
    useIsWorkspaceReadOnly() && !asChild && !allowWhenReadOnly && VARIANTS_GREYED_WHEN_READ_ONLY.has(variant ?? "default")

  return (
    <Comp
      data-slot="button"
      data-variant={variant}
      data-size={size}
      className={cn(buttonVariants({ variant, size, className }))}
      disabled={disabled || isBlockedByReadOnly}
      {...props}
    />
  )
}

export { Button, buttonVariants }
