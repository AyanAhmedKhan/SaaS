import { BRAND } from "@/lib/brand";
import { cn } from "@/lib/utils";

/** The Orbital wordmark; swaps to the white version in dark mode. Size it with a height class. */
export function BrandWordmark({ className, inverted = false }: { className?: string; inverted?: boolean }) {
  if (inverted) {
    return <img src={BRAND.wordmarkWhite} alt={BRAND.name} className={cn("w-auto", className)} />;
  }
  return (
    <>
      <img src={BRAND.wordmark} alt={BRAND.name} className={cn("w-auto dark:hidden", className)} />
      <img src={BRAND.wordmarkWhite} alt="" aria-hidden="true" className={cn("w-auto hidden dark:block", className)} />
    </>
  );
}
