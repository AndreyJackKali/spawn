export interface PortalGeometry {
  halfWidth?: number;
  halfHeight?: number;
  warm?: number;
  prepare?: number;
  near?: number;
  coneDegrees?: number;
  cooldownMs?: number;
}
export interface PortalSample {
  stage: "idle" | "warm" | "prepare" | "near";
  crossed: boolean;
}
export function createPortalTrigger(options?: PortalGeometry): {
  sample(position: { x: number; y: number; z: number }, timeMs: number): PortalSample;
  reset(): void;
};
