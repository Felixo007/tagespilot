import * as React from "react";
import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/cn";

const buttonVariants = cva(
  "inline-flex min-h-11 items-center justify-center gap-2 rounded-[13px] px-4 text-sm font-semibold transition-colors focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-[var(--focus)] disabled:pointer-events-none disabled:opacity-50",
  {
    variants: {
      variant: {
        primary:
          "bg-[var(--green)] text-white shadow-[0_8px_20px_rgba(20,107,78,.22)] hover:bg-[var(--green-hover)]",
        ink: "bg-[var(--ink-surface)] text-white hover:bg-[#2b2d32]",
        outline:
          "border border-[var(--border-strong)] bg-[var(--card)] text-[var(--ink)] hover:bg-[var(--paper)]",
        ghost: "text-[var(--muted-strong)] hover:bg-[var(--paper)] hover:text-[var(--ink)]",
        danger:
          "border border-[rgba(155,44,63,.24)] bg-[var(--card)] text-[var(--cancel)] hover:bg-[var(--cancel-soft)]",
      },
      size: {
        default: "h-12",
        sm: "h-10 min-h-10 rounded-[11px] px-3 text-xs",
        icon: "h-11 w-11 min-h-11 rounded-full p-0",
      },
    },
    defaultVariants: { variant: "primary", size: "default" },
  },
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean;
}

export function Button({
  className,
  variant,
  size,
  asChild = false,
  type,
  ...props
}: ButtonProps) {
  const Comp = asChild ? Slot : "button";
  return (
    <Comp
      type={asChild ? undefined : (type ?? "button")}
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  );
}
