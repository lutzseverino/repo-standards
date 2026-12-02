/** Sign arrow: a German-style direction arrow drawn as SVG. */
export function Arrow({ size = 44 }: { size?: number }) {
  return (
    <svg
      className="sign-arrow"
      width={size}
      height={size}
      viewBox="0 0 48 48"
      aria-hidden="true"
    >
      <path
        d="M4 20h24v-9l16 13-16 13v-9H4z"
        fill="currentColor"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinejoin="round"
      />
    </svg>
  );
}
