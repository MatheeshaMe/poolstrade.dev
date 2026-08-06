/**
 * The only place an explanation is allowed to live.
 *
 * Every paragraph of helper text on this screen used to sit permanently in the
 * layout, competing with the numbers it was describing. A trader reads that
 * text once, on day one, and then it is noise forever. This puts it one hover
 * away and gives the space back to the data.
 *
 * CSS-only reveal on hover *and* focus, so it is reachable from the keyboard
 * without a popover library or a portal.
 */
export function Info({ children, side = "right" }: {
  children: React.ReactNode;
  side?: "left" | "right";
}) {
  return (
    <span className={`tip tip-${side}`} tabIndex={0} role="note">
      <span className="tip-dot" aria-hidden="true">
        i
      </span>
      <span className="tip-body">{children}</span>
    </span>
  );
}
