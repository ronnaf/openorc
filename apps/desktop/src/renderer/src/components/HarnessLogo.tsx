import type { HarnessId } from "@openorc/protocol";
import claudeLogo from "../assets/providers/claude.svg";
import openaiLogo from "../assets/providers/openai.svg";
import ompLogo from "../assets/providers/omp.svg";
import cursorLogo from "../assets/providers/cursor.svg";
import piLogo from "../assets/providers/pi.svg";
import antigravityLogo from "../assets/providers/antigravity.svg";
import fxLogo from "../assets/providers/fx.svg";
import opencodeLogo from "../assets/providers/opencode.svg";
import { cn } from "../lib/cn";

/** Each harness ships its own mark; a new harness must bring one. */
export const harnessLogos = { claude: claudeLogo, codex: openaiLogo, opencode: opencodeLogo, omp: ompLogo, cursor: cursorLogo, pi: piLogo, antigravity: antigravityLogo, fx: fxLogo } satisfies Record<
  HarnessId,
  string
>;

/**
 * The harness mark at icon size. Dark marks invert in dark themes through the `data-provider` attribute. `tint` draws
 * the mark's shape in that color in place of its own, as a Claude account's color does.
 */
export function HarnessLogo({ id, size = 16, className, tint }: { id: HarnessId; size?: number; className?: string; tint?: string | undefined }) {
  if (tint)
    return (
      <span
        className={cn("harness-logo harness-logo-tinted", className)}
        data-provider={id}
        data-tint={tint}
        aria-hidden="true"
        style={{ width: size, height: size, backgroundColor: tint, maskImage: `url("${harnessLogos[id]}")` }}
      />
    );
  return <img className={cn("harness-logo", className)} data-provider={id} src={harnessLogos[id]} alt="" width={size} height={size} aria-hidden="true" />;
}
