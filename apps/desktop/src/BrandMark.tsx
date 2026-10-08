import type { SVGProps } from 'react'

/**
 * AERA mark: a Λ whose right stroke breaks off into the signal dot — the one change AERA
 * noticed. Drawn on the cream tile; the small-size geometry keeps it legible at 20–58 px.
 */
export function BrandMark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" {...props}>
      <rect
        x="0.5"
        y="0.5"
        width="23"
        height="23"
        rx="6"
        fill="#f2eee6"
        stroke="rgba(11,12,16,.08)"
      />
      <g transform="translate(2.41 2.48) scale(.78)">
        <path
          d="M4.6 20.4 L12 3.8 L15.98 12.99"
          fill="none"
          stroke="#0b0c10"
          strokeWidth="4.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <circle cx="19.3" cy="19.9" r="2.9" fill="#ff805c" />
      </g>
    </svg>
  )
}
