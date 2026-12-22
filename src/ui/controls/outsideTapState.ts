import { isMobile } from "../../utils/misc";
import { createOutsideTapState } from "./controlTiming";

export const {
  didDismissSomethingWithOutsideTapJustNow,
  resetOutsideTapDismissTimeout,
  didNotDismissAnythingWithOutsideTapJustNow,
} = createOutsideTapState(isMobile);
