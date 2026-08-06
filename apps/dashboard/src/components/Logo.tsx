/**
 * The poolstrade mark: three candles rising out of a pool.
 *
 * Redrawn as vector rather than shipped as the source PNG — it stays crisp at
 * any size, weighs a few hundred bytes, and inherits `currentColor` so the same
 * file works on both themes without a second asset.
 *
 * The proportions are traced from the original: candles ascending left to
 * right, the last one hollow, wicks passing THROUGH the ring so the candles
 * read as emerging from the pool rather than floating above it.
 */
export function Logo({
  size = 96,
  className,
}: {
  size?: number;
  className?: string;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 128 128"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      role="img"
      aria-label="poolstrade"
    >
      <g fill="currentColor">
        {/* Candle 1 — filled, lowest. Bodies are wider than they are tall-ish
            on purpose: narrow bodies stop reading as candlesticks and start
            reading as a skyline. */}
        <rect x="48.8" y="55.0" width="1.9" height="24.4" />
        <rect x="45.6" y="58.8" width="8.3" height="15.0" />

        {/* Candle 2 — filled, middle */}
        <rect x="63.1" y="47.3" width="1.9" height="32.1" />
        <rect x="59.9" y="54.4" width="8.3" height="18.1" />

        {/* Candle 3 — hollow, highest. The one that carries the mark. */}
        <rect x="74.4" y="33.1" width="1.9" height="32.5" />
        <rect
          x="71.0"
          y="42.1"
          width="8.7"
          height="16.7"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.2"
        />
      </g>

      {/* The pool: a wide, flat ellipse seen almost edge-on. Stroked rather
          than filled so the candle wicks stay visible passing through it —
          that overlap is what makes the candles read as standing IN the pool
          rather than resting on a disc. */}
      <ellipse
        cx="64"
        cy="80.1"
        rx="28.4"
        ry="3.9"
        stroke="currentColor"
        strokeWidth="3.0"
        fill="none"
      />

      {/* The underside, as a separate shape with a clear gap above it. The gap
          is the whole trick: touching the ring turns the mark into a solid
          bowl, and the pool stops looking like water. */}
      <path
        d="M 46.3 87.6 Q 64 90.8 82.5 87.6 Q 64 104 46.3 87.6 Z"
        fill="currentColor"
      />
    </svg>
  );
}
