// ORBIT handheld (M04-palm.glb). The projection ends at the curved lower console.
import * as T from "three";
import { RING } from "./orbit_hologram_chrome.js";
import { createHoloStage } from "./orbit_hologram_scenes.js";

import { PALM_URL, handsetGlass } from "./orbit_phone_grip.js";

function smoothstep01(x) {
  const c = Math.max(0, Math.min(1, x));
  return c * c * (3 - 2 * c);
}

function playSfx(url, { gain = 0.27, rate = 1.0 } = {}) {
  if (!url) return;
  try {
    const a = new Audio(url);
    a.volume = Math.max(0, Math.min(1, gain));
    a.playbackRate = rate;
    a.play().catch(() => {});
  } catch {}
}

export function createOrbitHologram({ loadGlb, renderer, sounds = {} }) {
  const holoScene = new T.Scene();
  const holoCamera = new T.PerspectiveCamera(48, window.innerWidth / Math.max(1, window.innerHeight), 0.05, 12);
  holoCamera.position.set(0, 0, 0);

  // The body is lit as machined metal: reflections from the hologram's studio
  // lamps, a cool key, and the beam's own light falling back on the bezel.
  const stage = createHoloStage();
  const rimLight = new T.DirectionalLight("#4cffa9", 1.5);
  rimLight.position.set(0.9, 0.5, -0.8);
  holoScene.add(rimLight);
  const keyLight = new T.DirectionalLight("#e6fff4", 3.4);
  keyLight.position.set(-0.5, 1.2, 0.75);
  holoScene.add(keyLight);
  const screenBounce = new T.PointLight("#4cffa9", 0, 0.5, 1.6);
  holoScene.add(screenBounce);

  // Foreground handheld phone holder
  const phonePivot = new T.Group();
  phonePivot.visible = false;
  holoScene.add(phonePivot);

  // Screen emitter marker sitting directly on M04-palm.glb's front (+Z) display face
  const emitterMarker = new T.Object3D();
  emitterMarker.position.set(0, -0.02, 0.02);
  phonePivot.add(emitterMarker);

  const glassTime = { value: 0 }, glassLight = { value: 0 }, glassTint = { value: new T.Color("#4cffa9") };
  const smokeGlass = handsetGlass(glassTime, glassLight, glassTint);

  // The room dims behind the hologram here and not in the page, because a dark
  // layer in the page would lie over the light as well.
  const dimmer = new T.Mesh(new T.PlaneGeometry(2, 2), new T.ShaderMaterial({
    uniforms: { uDark: { value: 0 } }, transparent: true, depthTest: false, depthWrite: false,
    vertexShader: "varying vec2 vAt; void main() { vAt = position.xy; gl_Position = vec4(position.xy, 0.0, 1.0); }",
    fragmentShader: "varying vec2 vAt; uniform float uDark; void main() { gl_FragColor = vec4(0.004, 0.014, 0.01, uDark * mix(0.8, 0.5, smoothstep(0.25, 1.25, length(vAt)))); }",
  }));
  dimmer.frustumCulled = false;
  dimmer.renderOrder = -1;
  dimmer.visible = false;
  holoScene.add(dimmer);

  let phoneLoaded = false;
  let phoneLoading = false;

  async function ensurePhoneLoaded() {
    if (phoneLoaded || phoneLoading) return;
    phoneLoading = true;
    try {
      const gltf = await loadGlb(PALM_URL);
      const model = gltf.scene.clone(true);
      model.updateMatrixWorld(true);
      const box = new T.Box3().setFromObject(model);
      if (!box.isEmpty()) {
        const size = box.getSize(new T.Vector3());
        const center = box.getCenter(new T.Vector3());
        // Normalize phone height to 0.245m centered at pivot (matches gripPhone.js size 0.232)
        const scale = 0.245 / Math.max(0.001, size.y);
        model.scale.setScalar(scale);
        model.position.set(-center.x * scale, -center.y * scale, -center.z * scale);
        // The middle of the main pane, where the beam leaves the glass.
        emitterMarker.position.set(.014 * .28 * scale - center.x * scale, (.4 * .28 - center.y) * scale, (.076 * .28 - center.z) * scale);
      }
      model.traverse((n) => {
        if (!n.isMesh || !n.material) return;
        // The world can hold the same model, so the glass goes on a copy.
        n.material = smokeGlass(n.material.clone());
      });
      phonePivot.add(model);
      phoneLoaded = true;
    } catch (e) {
      console.warn("Could not load M04-palm.glb:", e);
    } finally {
      phoneLoading = false;
    }
  }

  // Use the same cylindrical section as the console wall, in viewport-height units.
  const rayUniforms = {
    uTime: { value: 0 },
    uPhase: { value: 0 },
    uSrc: { value: new T.Vector2(0, -0.34) },
    uAxis: { value: 0 },
    uBase: { value: -0.16 },
    uWide: { value: 0.48 },
    uSag: { value: 0 },
    uSpread: { value: 0.34 },
    uAmber: { value: 0 },
    uRes: { value: new T.Vector2(window.innerWidth, window.innerHeight) },
  };

  const rayMat = new T.ShaderMaterial({
    uniforms: rayUniforms,
    transparent: true,
    depthTest: false,
    depthWrite: false,
    blending: T.AdditiveBlending,
    vertexShader: /* glsl */ `
      varying vec2 vNdc;
      void main() {
        vNdc = position.xy;
        gl_Position = vec4(position.xy, 0.0, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      precision highp float;
      varying vec2 vNdc;
      uniform float uTime;
      uniform float uPhase;
      uniform vec2 uSrc;
      uniform float uAxis;
      uniform float uBase;
      uniform float uWide, uSag;
      uniform float uSpread;
      uniform float uAmber;
      uniform vec2 uRes;

      float haloBand(vec2 p, float r, float flatten, float turn, float detail) {
        vec2 q = p / vec2(1.0, max(0.08, flatten));
        float a = atan(q.y, q.x + 0.000001) + turn;
        float b = abs(length(q) - r);
        float notch = smoothstep(-0.25, -0.13, sin(a * 3.0));
        float ticks = smoothstep(0.1, 0.3, cos(a * 46.0));
        float aa = max(0.00075, 0.7 / max(1.0, uRes.y));
        float edge = 1.0 - smoothstep(aa, aa * 2.6, b * flatten);
        float bars = (1.0 - smoothstep(0.003, 0.006, abs(length(q) - r - 0.009))) * ticks * detail;
        return (edge * (0.4 + 0.6 * notch) + 0.47 * bars + 0.18 * exp(-b * 95.0))
             * (0.13 + 0.87 * pow(0.5 + 0.5 * cos(2.0 * a), 4.0));
      }

      void main() {
        if (uPhase < 0.001) discard;
        float ratio = uRes.x / max(1.0, uRes.y);
        // Height-normalized viewport coordinates: y in [-0.5, +0.5], x in [-0.5*ratio, +0.5*ratio]
        vec2 xy = vec2(vNdc.x * 0.5 * ratio, vNdc.y * 0.5);
        float t = uTime;
        float phase = uPhase;

        vec2 a = uSrc;
        vec2 b = vec2(uAxis, uBase);
        vec2 v = xy - a;
        // The near lip drops furthest in the middle. Solve the same circle
        // as wall() in the ring shader, rather than clipping the beam flat.
        float side = abs(xy.x - b.x) / max(0.001, uWide);
        float chord = min(side, 1.0) * ${Math.sin(RING.half).toFixed(8)};
        float liftAtEdge = uSag * (1.0 - sqrt(1.0 - chord * chord)) / ${(1 - Math.cos(RING.half)).toFixed(8)};
        float rimY = b.y + liftAtEdge;
        float height = max(0.024, rimY - a.y);
        float u = v.y / height;

        vec3 blue = vec3(0.2, 1.36, 0.74);
        vec3 gold = vec3(1.5, 0.82, 0.36);
        vec3 ice = mix(blue, gold, uAmber);

        float fire = smoothstep(0.0, 0.19, phase);
        float lift = smoothstep(0.12, 0.83, phase);
        float bloom = smoothstep(0.38, 0.99, phase);

        float w = uWide * (0.08 + 0.92 * bloom);
        float x = v.x - (b.x - a.x) * u;
        float spread = 0.006 + w * max(0.0, u);
        float h = x / spread;

        float ray = (1.0 - smoothstep(0.77, 1.0, abs(h)))
                  * smoothstep(-0.02, 0.035, u)
                  * (1.0 - smoothstep(lift - 0.04, lift + 0.025, u));
        float strobe = pow(0.5 + 0.5 * cos(h * 82.0 + 0.9 * sin(t * 2.0 + h * 9.0)), 16.0);
        float shaft = 0.16 + 0.12 * strobe + 0.52 * exp(-abs(h) * 12.0) + 0.35 * exp(-abs(abs(h) - 0.983) * 160.0);
        vec3 rgb = ice * ray * shaft * (1.1 - 0.81 * u) * lift;

        // Double counter-rotating aperture iris sitting directly on the phone's screen
        float r0 = clamp(0.118 * uSpread, 0.028, 0.056) * fire;
        float iris = haloBand(v, r0, 0.61, t * 1.7, 0.65) + 0.7 * haloBand(v, r0 * 0.73, 0.61, -t * 2.4, 0.0);
        rgb += fire * (
          ice * 1.25 * iris +
          vec3(0.55, 0.95, 0.88) * exp(-length(v * vec2(0.8, 1.5)) * 95.0) * 1.8 +
          gold * exp(-length(v * vec2(0.14, 2.4)) * 160.0) * 0.9
        );

        // Three expanding concentric holographic projection rings rising from phone screen to floating UI
        for (int j = 0; j < 3; j++) {
          float fi = float(j);
          float arc = smoothstep(0.11 + fi * 0.085, 0.79 + fi * 0.09, phase);
          float level = arc * (0.84 - fi * 0.255 + 0.032 * sin(t * 1.9 + fi));
          vec2 mid = mix(a, b, level);
          float r = mix(r0 * 0.95, min(w * 0.72, height * 1.18) * (0.99 - fi * 0.255), arc);
          float detail = (j == 0) ? 1.0 : 0.25;
          float disc = haloBand(xy - mid, r, mix(0.61, 0.18, arc), t * (1.0 - fi * 1.4) + fi, detail);
          vec3 ringCol = (j == 1) ? mix(ice, gold, 0.58) : ice;
          rgb += ringCol * (1.32 - fi * 0.16) * disc * arc;
        }

        // A soft pool of light under the same lip, not a second bright edge.
        float below = (rimY - xy.y) * uRes.y;
        float pool = exp(-abs(below) * 0.10) * (1.0 - smoothstep(0.25, 1.0, side));
        float seam = exp(-abs(below - 1.0) * 0.76) * (1.0 - smoothstep(0.85, 1.0, side));
        float line = (pool * .22 + seam * .38) * step(.0001, uSag);
        // Rising holographic dust motes inside the light cone
        float star = pow(max(0.0, 1.0 - abs(fract(9.0 * h + 0.5) - 0.5) * 38.0), 2.0)
                   * pow(max(0.0, 1.0 - abs(fract(u - t * 0.75 + floor(9.0 * h + 0.5) * 0.387) - 0.5) * 17.0), 2.0);
        rgb += ice * (bloom * line + star * ray * 2.1 + exp(-length(v) * 44.0) * 0.18 * fire);

        gl_FragColor = vec4(rgb, 1.0);
      }
    `,
  });

  const rayQuad = new T.Mesh(new T.PlaneGeometry(2, 2), rayMat);
  rayQuad.frustumCulled = false;
  rayQuad.renderOrder = 9999;
  rayQuad.visible = false;
  holoScene.add(rayQuad);

  // Exact gripPhone.js state machine
  let active = false;
  let lifting = false;
  let since = -100;
  let fall = -100;
  let fromPhase = 0;
  let phase = 0;
  let amber = false;
  let frame = null; // the phone's panel, which the 3D pieces and the beam follow
  let curTime = 0;
  let immediate = false;
  let consoleBand = null;
  // Match the bottom-up reveal in the composite pass. Only clip while the
  // handset is rising. A room refresh must not restart the animation.
  function revealControls() {
    if (!frame) return;
    if (immediate || !lifting || phase >= 1 || reduced?.matches) {
      if (frame.style.clipPath) frame.style.removeProperty("clip-path");
      return;
    }
    const rise = smoothstep01(phase);
    const hidden = Math.max(0, Math.min(100, 110 - rise * 120));
    frame.style.clipPath = `inset(${hidden}% 0 0)`;
  }
  const reduced = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)");
  const _proj = new T.Vector3();
  const _bounce = new T.Vector3(0, 0.06, 0.03);

  return {
    onOpen({ amber: isAmber = false, instant = false } = {}) {
      immediate = instant || !!reduced?.matches;
      ensurePhoneLoaded();
      if (!holoScene.environment) stage.light(holoScene, renderer, 1.9);
      amber = isAmber;
      if (!lifting) {
        lifting = true;
        active = true;
        since = curTime;
        fromPhase = phase;
        playSfx(sounds.boot, { gain: 0.28, rate: 1.12 });
      }
    },
    onUpdate({ amber: isAmber, frame: panel } = {}) {
      if (panel && panel !== frame) {
        frame = panel;
        consoleBand = panel.querySelector('[data-ring="base"]');
        revealControls();
      }
      if (typeof isAmber === "boolean") amber = isAmber;
    },
    onClose({ instant = false } = {}) {
      if (lifting) {
        lifting = false;
        fall = curTime;
        fromPhase = phase;
        playSfx(sounds.down, { gain: 0.26, rate: 1.0 });
        if (instant || reduced?.matches) this.forceHide();
      }
    },
    forceHide() {
      active = false;
      lifting = false;
      phase = 0;
      fromPhase = 0;
      phonePivot.visible = false;
      rayQuad.visible = false;
    },
    playChime() {
      playSfx(sounds.chime, { gain: 0.16, rate: 1.65 });
    },
    isVisible() {
      return active;
    },
    getState() {
      return { active, lifting, phase, amber, phoneLoaded };
    },
    resize(w, h) {
      holoCamera.aspect = w / Math.max(1, h);
      holoCamera.updateProjectionMatrix();
      rayUniforms.uRes.value.set(w, h);
    },
    render(_, nowSec) {
      curTime = nowSec;
      if (!active) return;

      // The screen rises through the projection. Keyboard and reduced motion skip the lift.
      let liftK = 0;
      if (lifting && (immediate || reduced?.matches)) {
        liftK = phase = 1;
      } else if (lifting) {
        liftK = smoothstep01((nowSec - since) / 0.32);
        phase = fromPhase + (1 - fromPhase) * smoothstep01((nowSec - since - 0.13) / 0.4);
      } else {
        const dtClose = nowSec - fall;
        phase = Math.min(fromPhase, 1 - smoothstep01((dtClose - 0.08) / 0.38));
        liftK = 1 - smoothstep01((dtClose - 0.36) / 0.31);
        if (dtClose > 0.72) {
          active = false;
          phase = 0;
          phonePivot.visible = false;
          rayQuad.visible = false;
          return;
        }
      }

      if (lifting && (phase < 1 || frame?.style.clipPath)) revealControls();

      // The panel's lower edge is where the beam locks on. The phone lies below
      // it, tipped back so its glass faces the hologram it throws.
      const w = window.innerWidth;
      const h = Math.max(1, window.innerHeight);
      const ratio = w / h;
      const box = frame?.isConnected ? frame.getBoundingClientRect() : null;
      // A breakpoint can replace the two navigation rings in place.
      if (box && !consoleBand?.isConnected) consoleBand = frame.querySelector('[data-ring="base"]');
      const band = box && consoleBand?.getBoundingClientRect();
      const arc = band?.height ? band : null;
      const edge = arc || box;
      // Hold the last measured location while the panel fades out.
      if (edge?.height) {
        rayUniforms.uAxis.value = (edge.left + edge.width * .5 - w * .5) / h;
        rayUniforms.uBase.value = .5 - edge.bottom / h;
        rayUniforms.uWide.value = edge.width * .5 / h;
        rayUniforms.uSag.value = arc ? Number(consoleBand.dataset.sag) / h : 0;
      }

      const time = reduced?.matches ? 0 : nowSec;
      const breathe = Math.sin(time * 1.75);
      const zPos = -0.56 + 0.04 * liftK;
      const half = Math.tan(holoCamera.fov * Math.PI / 360) * -zPos;
      // Fill the strip under the panel, whatever its height.
      const strip = Math.max(0.1, rayUniforms.uBase.value + 0.5);
      const yHeld = (rayUniforms.uBase.value - strip * 0.52) * 2 * half + breathe * 0.0025;
      const yPos = -0.54 + (yHeld + 0.54) * liftK;
      phonePivot.visible = liftK > 0.01;
      phonePivot.position.set(0, yPos, zPos);
      phonePivot.scale.setScalar(Math.min(1.05, 0.34 + strip * 2.2));
      phonePivot.rotation.set(-1.2 + (1 - liftK) * 0.55 + breathe * 0.012, Math.sin(time * 0.9) * 0.022, 0);
      phonePivot.updateMatrixWorld(true);

      // The glass wakes with the beam; its light falls back on the bezel.
      const glowCol = amber ? 0xffb35c : 0x4cffa9;
      glassTime.value = time;
      glassTint.value.setHex(glowCol);
      glassLight.value = smoothstep01(phase * 1.6);
      screenBounce.color.setHex(glowCol);
      screenBounce.intensity = 0.012 * phase;
      rimLight.color.setHex(glowCol);

      // Project the 3D phone screen emitter to height-normalized viewport coords for glassRay.js
      emitterMarker.getWorldPosition(_proj);
      screenBounce.position.copy(_proj).add(_bounce);
      _proj.project(holoCamera);
      rayUniforms.uTime.value = time;
      rayUniforms.uPhase.value = phase;
      rayUniforms.uSrc.value.set(_proj.x * 0.5 * ratio, _proj.y * 0.5);
      rayUniforms.uSpread.value = 0.34;
      rayUniforms.uAmber.value = amber ? 1.0 : 0.0;
      rayQuad.visible = phase > 0.001;
      dimmer.visible = liftK > 0.001;
      dimmer.material.uniforms.uDark.value = liftK;

      const prevAutoClear = renderer.autoClear;
      renderer.autoClear = false;
      renderer.clearDepth();
      renderer.render(holoScene, holoCamera);
      renderer.autoClear = prevAutoClear;
      if (box?.height && phase > 0.01) stage.render(renderer, frame, { now: nowSec, phase, amber });
    },
  };
}
