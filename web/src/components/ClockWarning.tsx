import { clockWarning, useClockOffset } from "../lib/clock";

/** Says so when this computer's clock is far from the relay's. */
export function ClockWarning() {
  const warning = clockWarning(useClockOffset());
  if (!warning) return null;
  return (
    <p className="clock-warning" role="status">
      {warning} Your posts are dated by the relay&apos;s clock instead, but set the right time on
      your device so other apps get it right too.
    </p>
  );
}
