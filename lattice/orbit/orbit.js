import { createOrbitPhone } from "./lib/orbit_phone.js";
import { createOrbitHologram } from "./lib/orbit_hologram.js";

export { createOrbitPhone, createOrbitHologram };
export { createPhoneGrip } from "./lib/orbit_phone_grip.js";

// One handset per world document. Share the world's renderer and animation loop.
export function createOrbit({ renderer, loadGlb, sounds, ...host }) {
  if (!document.getElementById("orbitPhone")) throw new Error("ORBIT requires #orbitPhone");
  const hologram = createOrbitHologram({ renderer, loadGlb, sounds });
  const phone = createOrbitPhone({
    ...host,
    onHoloOpen: options => hologram.onOpen(options),
    onHoloUpdate: options => hologram.onUpdate(options),
    onHoloClose: options => hologram.onClose(options),
    onHoloChime: () => hologram.playChime(),
    onMessagePing: host.onMessagePing ?? (() => hologram.playChime()),
  });
  return { phone, hologram };
}
