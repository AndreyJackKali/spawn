// One detector per visitor per gate. These positions stay in the host engine.
// Portal-local metres, +Y up, +Z on the approach side. The aperture is z = 0.
export function createPortalTrigger({
  halfWidth = 1.5,
  halfHeight = 2,
  warm = 75,
  prepare = 25,
  near = 6,
  coneDegrees = 55,
  cooldownMs = 3000,
} = {}) {
  if (
    ![halfWidth, halfHeight, warm, prepare, near, coneDegrees, cooldownMs].every(Number.isFinite) ||
    !(
      warm > prepare &&
      prepare > near &&
      near > 0 &&
      halfWidth > 0 &&
      halfHeight > 0 &&
      coneDegrees > 0 &&
      coneDegrees < 90 &&
      cooldownMs >= 0
    )
  ) {
    throw new RangeError("Invalid portal dimensions or approach limits");
  }
  const threshold = Math.cos((coneDegrees * Math.PI) / 180);
  let previous;
  let lastTime = -Infinity;
  let blockedUntil = -Infinity;
  let armed = true;

  return {
    reset() {
      previous = undefined;
      // A discontinuous move cannot establish a legitimate approach.
      armed = false;
    },
    sample({ x, y, z }, timeMs) {
      if (![x, y, z, timeMs].every(Number.isFinite) || (previous && timeMs < lastTime)) {
        throw new RangeError("Expected a finite position and a monotonic clock");
      }
      // Only reset() permits a clock restart. A same-clock teleport keeps its cooldown.
      if (timeMs < lastTime) blockedUntil = -Infinity;
      lastTime = timeMs;
      const before = previous;
      previous = { x, y, z };
      const distance = Math.hypot(x, y, z);
      if (!armed && timeMs >= blockedUntil && z >= near) armed = true;
      if (!armed || !before) return { stage: "idle", crossed: false };
      const dx = x - before.x,
        dy = y - before.y,
        dz = z - before.z;
      const length = Math.hypot(dx, dy, dz);
      if (!Number.isFinite(length) || length === 0 || -dz / length < threshold) {
        return { stage: "idle", crossed: false };
      }
      // Test the whole segment, even if neither frame was inside the near radius.
      if (before.z > 0 && z <= 0) {
        const t = before.z / -dz;
        const u = (before.x + t * dx) / halfWidth,
          v = (before.y + t * dy) / halfHeight;
        if (u * u + v * v <= 1) {
          blockedUntil = timeMs + cooldownMs;
          armed = false;
          return { stage: "near", crossed: true };
        }
      }
      const approaching = z > 0 && dx * x + dy * y + dz * z < 0;
      const stage =
        !approaching || distance > warm
          ? "idle"
          : distance > prepare
            ? "warm"
            : distance > near
              ? "prepare"
              : "near";
      return { stage, crossed: false };
    },
  };
}
