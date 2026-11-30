/** A backend that exits on its own is restarted once; a second exit within `windowMs` of the first gives up and
 * shows the error page. A crash weeks after the last one in an app that lives in the tray is a new first crash. */
export function createRestartPolicy(windowMs = 10 * 60_000) {
  let lastCrash: number | null = null;
  return {
    onCrash(now: number): "restart" | "give-up" {
      const decision = lastCrash !== null && now - lastCrash < windowMs ? "give-up" : "restart";
      lastCrash = now;
      return decision;
    },
    /** "Try again" on the error page: the next exit is a first one again. */
    reset() { lastCrash = null; },
  };
}
