import { useMemo } from "react";
import { encode } from "uqr";
import { MAX_QR_VERSION, QR_ECC } from "../lib/noticeCode";

/** The standard asks for a white border 4 modules wide around the code. */
const QUIET_ZONE = 4;

type Props = { text: string; label: string; className?: string };

/** A QR code as an SVG: black squares on white, no logo, so nothing eats error correction. */
export function QrCode({ text, label, className }: Props) {
  const { path, size } = useMemo(() => {
    const qr = encode(text, { ecc: QR_ECC, maxVersion: MAX_QR_VERSION, border: 0 });
    let d = "";
    // One rectangle per run of dark modules in a row keeps the SVG small.
    qr.data.forEach((row, y) => {
      for (let x = 0; x < row.length; x++) {
        if (!row[x]) continue;
        const start = x;
        while (row[x + 1]) x++;
        const run = x - start + 1;
        d += `M${start + QUIET_ZONE} ${y + QUIET_ZONE}h${run}v1h-${run}z`;
      }
    });
    return { path: d, size: qr.size + QUIET_ZONE * 2 };
  }, [text]);

  return (
    <svg
      className={className}
      viewBox={`0 0 ${size} ${size}`}
      role="img"
      aria-label={label}
      shapeRendering="crispEdges"
    >
      <rect width={size} height={size} fill="#fff" />
      <path d={path} fill="#000" />
    </svg>
  );
}
