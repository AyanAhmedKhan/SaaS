// Single source for the institute's branding. Logo files live in /public/brand.
export const BRAND = {
  name: "Orbital Career Institute",
  shortName: "Orbital",
  tagline: "Career Institute",
  aiName: "Orbital AI",
  /** Navy wordmark with orange dot, for light backgrounds */
  wordmark: "/brand/orbital-wordmark.png",
  /** White wordmark with orange dot, for dark backgrounds (sidebar) */
  wordmarkWhite: "/brand/orbital-wordmark-white.png",
  /** Square app icon (navy tile, white O, orange dot) */
  mark: "/brand/orbital-mark.png",
} as const;
