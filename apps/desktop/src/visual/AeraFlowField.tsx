import { useId } from 'react'

type AeraFlowFieldProps = {
  className?: string
  variant?: 'pearl' | 'intelligence' | 'premium'
}

export function AeraFlowField({ className = '', variant = 'pearl' }: AeraFlowFieldProps) {
  const id = useId().replace(/:/g, '')
  const primary = `aera-flow-primary-${id}`
  const secondary = `aera-flow-secondary-${id}`
  const haze = `aera-flow-haze-${id}`

  return (
    <svg
      className={`aera-flow-field aera-flow-field--${variant} ${className}`.trim()}
      viewBox="0 0 420 720"
      preserveAspectRatio="xMidYMid slice"
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <linearGradient id={primary} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="var(--pearl-white)" stopOpacity="0.72" />
          <stop offset="0.36" stopColor="var(--pearl-blue)" stopOpacity="0.62" />
          <stop offset="0.68" stopColor="var(--pearl-lilac)" stopOpacity="0.56" />
          <stop offset="1" stopColor="var(--pearl-cyan)" stopOpacity="0.42" />
        </linearGradient>
        <linearGradient id={secondary} x1="1" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="var(--pearl-violet)" stopOpacity="0.44" />
          <stop offset="0.5" stopColor="var(--pearl-white)" stopOpacity="0.7" />
          <stop offset="1" stopColor="var(--pearl-pink)" stopOpacity="0.36" />
        </linearGradient>
        <radialGradient id={haze} cx="50%" cy="50%" r="50%">
          <stop offset="0" stopColor="var(--pearl-blue)" stopOpacity="0.48" />
          <stop offset="1" stopColor="var(--pearl-white)" stopOpacity="0" />
        </radialGradient>
        <filter id={`soft-${id}`} x="-25%" y="-25%" width="150%" height="150%">
          <feGaussianBlur stdDeviation="12" />
        </filter>
      </defs>

      <ellipse cx="310" cy="190" rx="176" ry="224" fill={`url(#${haze})`} />
      <path
        d="M-120 190C10 72 112 102 188 220c82 128 142 156 350 32"
        fill="none"
        stroke={`url(#${primary})`}
        strokeWidth="74"
        strokeLinecap="round"
        opacity="0.54"
        filter={`url(#soft-${id})`}
      />
      <path
        d="M-90 478C58 340 160 348 238 470c70 108 132 126 300 36"
        fill="none"
        stroke={`url(#${secondary})`}
        strokeWidth="52"
        strokeLinecap="round"
        opacity="0.42"
        filter={`url(#soft-${id})`}
      />
      <path
        d="M36 780C34 610 126 530 278 520c128-8 214-74 236-194"
        fill="none"
        stroke={`url(#${primary})`}
        strokeWidth="18"
        strokeLinecap="round"
        opacity="0.46"
      />
    </svg>
  )
}
