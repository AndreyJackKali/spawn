// The 3D parts of the ORBIT hologram. The phone's controls are plain HTML; this
// draws what floats behind them: the metal ring and console, one centrepiece a
// screen and the control deck. Everything goes into one target that follows the
// panel's box, gets real bloom, and is laid over the finished frame.
import * as T from "three";
import { RING, mapBeacon, mapCamera } from "./orbit_hologram_chrome.js";

import { worldMakers } from "./orbit_hologram_world.js";
import { badgeMakers } from "./orbit_hologram_badges.js";
import { pilotMakers } from "./orbit_hologram_pilot.js";
import { toolMakers } from "./orbit_hologram_tools.js";

export const LIGHT = { mint: [.16, 1.0, .58], ice: [.32, 1.0, .92], amber: [1.0, .56, .2] };
const TAU = Math.PI * 2;
const rgb = ([r, g, b], k = 1) => new T.Color(r * k, g * k, b * k);

// Light adds colour and never coverage, so it cannot grey out the room behind.
const glow = {
  transparent: true, depthWrite: false, blending: T.CustomBlending, blendEquation: T.AddEquation,
  blendSrc: T.OneFactor, blendDst: T.OneFactor, blendSrcAlpha: T.ZeroFactor, blendDstAlpha: T.OneFactor,
};

const NOISE = /* glsl */ `
  float hash(vec3 p){ p=fract(p*.3183099+.1); p*=17.; return fract(p.x*p.y*p.z*(p.x+p.y+p.z)); }
  float noise(vec3 x){ vec3 i=floor(x),f=fract(x); f=f*f*(3.-2.*f);
    return mix(mix(mix(hash(i),hash(i+vec3(1,0,0)),f.x),mix(hash(i+vec3(0,1,0)),hash(i+vec3(1,1,0)),f.x),f.y),
      mix(mix(hash(i+vec3(0,0,1)),hash(i+vec3(1,0,1)),f.x),mix(hash(i+vec3(0,1,1)),hash(i+vec3(1,1,1)),f.x),f.y),f.z); }
  float fbm(vec3 p){ float a=.5,s=0.; for(int i=0;i<5;i++){ s+=a*noise(p); p=p*2.03+7.1; a*=.5; } return s; }`;

const SURFACE = /* glsl */ `
  varying vec3 vPos, vNormal, vView; varying vec2 vUv;
  void main(){ vPos=position; vUv=uv; vNormal=normalize(normalMatrix*normal);
    vec4 v=modelViewMatrix*vec4(position,1.); vView=-v.xyz; gl_Position=projectionMatrix*v; }`;

export function createHoloStage() {
  const clock = { value: 0 }, tint = { value: 0 };

  function surface(fragmentShader, uniforms = {}, options = glow) {
    return new T.ShaderMaterial({
      uniforms: { uTime: clock, uAmber: tint, ...uniforms }, vertexShader: SURFACE,
      fragmentShader: `uniform float uTime,uAmber; varying vec3 vPos,vNormal,vView; varying vec2 vUv;${NOISE}\n${fragmentShader}`,
      ...options,
    });
  }

  // ---- Shared pieces ------------------------------------------------------
  const wireMaterial = new T.ShaderMaterial({
    uniforms: { uTime: clock, uView: { value: new T.Vector2(1, 1) } }, ...glow, side: T.DoubleSide,
    vertexShader: /* glsl */ `
      attribute vec3 far; attribute vec4 info; attribute vec4 ink;
      uniform vec2 uView; varying vec4 vInfo, vInk; varying float vFade;
      void main(){
        vec4 a=projectionMatrix*modelViewMatrix*vec4(position,1.), b=projectionMatrix*modelViewMatrix*vec4(far,1.);
        vec2 d=(b.xy/b.w-a.xy/a.w)*uView; d=length(d)>.0001 ? normalize(d) : vec2(1,0);
        vec4 p=mix(a,b,info.x); float width=max(ink.w*uView.y/p.w, 2.2);
        p.xy+=vec2(-d.y,d.x)*info.y*width/uView*p.w;
        vInfo=info; vInk=ink; vFade=clamp(1.35-(p.w-3.2)*.22,.16,1.25); gl_Position=p;
      }`,
    fragmentShader: /* glsl */ `
      uniform float uTime; varying vec4 vInfo, vInk; varying float vFade;
      void main(){
        float d=abs(vInfo.y), core=1.-smoothstep(0.,.42,d), skirt=pow(1.-d,3.);
        float pulse=vInfo.w>0. ? pow(max(0.,1.-abs(fract(vInfo.x*.6-uTime*.32*vInfo.w+vInfo.z)-.5)*7.),2.) : 0.;
        gl_FragColor=vec4(vInk.rgb*(core*(.62+2.6*pulse)+skirt*.24)*vFade,0.);
      }`,
  });

  /** Lit wires: [from, to, colour, width, flow]. Width is in world units. */
  function wires(list) {
    const position = [], far = [], info = [], ink = [], index = [];
    list.forEach(([a, b, color = LIGHT.mint, width = .012, flow = 0], i) => {
      const base = position.length / 3, seed = (i * .618) % 1;
      for (const [end, side] of [[0, -1], [0, 1], [1, -1], [1, 1]]) {
        position.push(...a); far.push(...b); info.push(end, side, seed, flow); ink.push(...color, width);
      }
      index.push(base, base + 2, base + 3, base, base + 3, base + 1);
    });
    const geometry = new T.BufferGeometry();
    geometry.setAttribute("position", new T.Float32BufferAttribute(position, 3));
    geometry.setAttribute("far", new T.Float32BufferAttribute(far, 3));
    geometry.setAttribute("info", new T.Float32BufferAttribute(info, 4));
    geometry.setAttribute("ink", new T.Float32BufferAttribute(ink, 4));
    geometry.setIndex(index);
    const mesh = new T.Mesh(geometry, wireMaterial);
    mesh.frustumCulled = false;
    return mesh;
  }

  function curve(points, color, width, flow, steps = 40, closed = false) {
    const line = new T.CatmullRomCurve3(points.map(p => new T.Vector3(...p)), closed).getPoints(steps);
    // One pulse travels the whole curve, so each piece keeps its own stretch.
    return line.slice(1).map((p, i) => [line[i].toArray(), p.toArray(), color, width, flow]);
  }

  const arc = (radius, from, to, y = 0, steps = 72) => Array.from({ length: steps }, (_, i) => {
    const at = k => { const a = from + (to - from) * k / steps; return [Math.sin(a) * radius, y, Math.cos(a) * radius]; };
    return [at(i), at(i + 1)];
  });

  const flareMaterial = new T.ShaderMaterial({
    uniforms: { uTime: clock, uHeight: { value: 400 } }, ...glow,
    vertexShader: /* glsl */ `
      attribute vec4 ink; attribute vec4 drift; uniform float uTime,uHeight; varying vec4 vInk; varying float vStar;
      void main(){
        vec3 p=position; float k=1.;
        if(drift.w>0.){ float t=fract(drift.w+uTime*.05*(1.+drift.w)); p+=drift.xyz*t; k=sin(t*3.14159); }
        vec4 v=modelViewMatrix*vec4(p,1.); gl_Position=projectionMatrix*v;
        gl_PointSize=clamp(ink.w*uHeight/-v.z,1.5,110.);
        vInk=vec4(ink.rgb*k,1.); vStar=step(.11,ink.w)*(.8+.2*sin(uTime*2.3+position.x*9.));
      }`,
    fragmentShader: /* glsl */ `
      varying vec4 vInk; varying float vStar;
      void main(){
        vec2 p=gl_PointCoord*2.-1.; float r=length(p); if(r>1.) discard;
        float core=exp(-r*r*34.)*2.6+exp(-r*7.)*.5;
        float rays=(exp(-abs(p.x)*46.)*exp(-abs(p.y)*3.6)+exp(-abs(p.y)*46.)*exp(-abs(p.x)*3.6))*vStar;
        vec3 heart=mix(vInk.rgb,vec3(1.),clamp(core*.34,0.,.85));
        gl_FragColor=vec4((heart*core+vInk.rgb*rays*1.5)*(1.-r),0.);
      }`,
  });

  /** Points of light: [position, colour, size, drift]. Large ones get star rays. */
  function flares(list) {
    const geometry = new T.BufferGeometry();
    geometry.setAttribute("position", new T.Float32BufferAttribute(list.flatMap(f => f[0]), 3));
    geometry.setAttribute("ink", new T.Float32BufferAttribute(list.flatMap(f => [...f[1], f[2]]), 4));
    geometry.setAttribute("drift", new T.Float32BufferAttribute(list.flatMap(f => f[3] ?? [0, 0, 0, 0]), 4));
    const mesh = new T.Points(geometry, flareMaterial);
    mesh.frustumCulled = false;
    return mesh;
  }

  // Repeatable scatter: the same dust every time a screen opens.
  let seed = 7;
  const chance = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const dust = (count, radius, height, color = LIGHT.mint) => flares(Array.from({ length: count }, () => {
    const a = chance() * TAU, r = radius * Math.sqrt(chance());
    return [[Math.sin(a) * r, -height * .5 + chance() * height * .5, Math.cos(a) * r], color, .018 + chance() * .03,
      [(chance() - .5) * .3, height * .6, (chance() - .5) * .3, .05 + chance() * .95]];
  }));

  const steel = (options = {}) => new T.MeshStandardMaterial({ color: "#8f9a98", metalness: 1, roughness: .32, ...options });
  const gunmetal = steel({ color: "#3a4341", roughness: .42 });
  const polished = steel({ color: "#a9b8b2", roughness: .2 });
  const brass = steel({ color: "#b07a3c", roughness: .34 });

  const rim = (color, power = 2.4, strength = 1) => surface(/* glsl */ `
    uniform vec3 uInk; void main(){
      float f=pow(1.-abs(dot(normalize(vNormal),normalize(vView))),${power.toFixed(2)});
      gl_FragColor=vec4(uInk*f*${strength.toFixed(2)},0.); }`, { uInk: { value: rgb(color) } }, { ...glow, side: T.DoubleSide });

  const glass = (color = LIGHT.mint, body = .2) => surface(/* glsl */ `
    uniform vec3 uInk; void main(){
      vec3 n=normalize(vNormal), v=normalize(vView); float d=abs(dot(n,v)), f=pow(1.-d,3.);
      vec2 e=min(vUv,1.-vUv); float edge=1.-smoothstep(0.,.03,min(e.x,e.y));
      float sheen=pow(max(0.,dot(reflect(-v,n),normalize(vec3(-.4,.8,.5)))),26.);
      vec3 c=uInk*(f*.85+edge*.9+.05)+vec3(.8,1.,.93)*sheen*.5;
      gl_FragColor=vec4(c,${body.toFixed(2)}+f*.25); }`, { uInk: { value: rgb(color) } },
  { transparent: true, depthWrite: false, side: T.DoubleSide, blending: T.CustomBlending, blendSrc: T.OneFactor, blendDst: T.OneMinusSrcAlphaFactor });

  /** A turned metal band with bevelled edges. */
  function band(inner, outer, height, material, bevel = .025) {
    const h = height / 2, b = Math.min(bevel, h * .9, (outer - inner) * .4);
    const outline = [[inner + b, -h], [outer - b, -h], [outer, -h + b], [outer, h - b], [outer - b, h], [inner + b, h], [inner, h - b], [inner, -h + b], [inner + b, -h]];
    const geometry = new T.LatheGeometry(outline.map(p => new T.Vector2(...p)), 128).toNonIndexed();
    geometry.computeVertexNormals();
    // Smooth around the band, crisp across its bevels.
    const p = geometry.attributes.position, n = geometry.attributes.normal, v = new T.Vector3();
    for (let i = 0; i < p.count; i++) {
      const out = Math.hypot(n.getX(i), n.getZ(i)), turn = Math.atan2(p.getX(i), p.getZ(i));
      const face = Math.sign(n.getX(i) * p.getX(i) + n.getZ(i) * p.getZ(i)) || 1;
      v.set(Math.sin(turn) * out * face, n.getY(i), Math.cos(turn) * out * face).normalize();
      n.setXYZ(i, v.x, v.y, v.z);
    }
    return new T.Mesh(geometry, material);
  }

  function studs(count, radius, size, material, y = 0) {
    const mesh = new T.InstancedMesh(new T.BoxGeometry(...size), material, count), at = new T.Object3D();
    for (let i = 0; i < count; i++) {
      const a = TAU * i / count;
      at.position.set(Math.sin(a) * radius, y, Math.cos(a) * radius);
      at.rotation.y = a;
      at.updateMatrix();
      mesh.setMatrixAt(i, at.matrix);
    }
    return mesh;
  }

  /** The projector's collar under each centrepiece: the beam comes up through it. */
  function collar(radius = 1.25, y = -1.28) {
    const group = new T.Group();
    group.add(band(radius * .8, radius * .88, .05, gunmetal), band(radius * .97, radius * 1.02, .03, polished));
    group.add(wires([
      ...arc(radius * .92, 0, TAU, .02).map(s => [...s, LIGHT.mint, .012]),
      ...Array.from({ length: 60 }, (_, i) => {
        const a = TAU * i / 60, long = i % 5 ? .05 : .11;
        return [[Math.sin(a) * radius * 1.06, .01, Math.cos(a) * radius * 1.06], [Math.sin(a) * (radius * 1.06 + long), .01, Math.cos(a) * (radius * 1.06 + long)], LIGHT.mint, .009];
      }),
    ]));
    const mist = new T.Mesh(new T.CylinderGeometry(radius * .84, radius * .42, 2.3, 64, 1, true), surface(/* glsl */ `
      void main(){
        float up=vUv.y, f=pow(abs(dot(normalize(vNormal),normalize(vView))),1.4);
        float wisps=fbm(vec3(vPos.x*2.2,vPos.y*1.7-uTime*.28,vPos.z*2.2));
        float shafts=.7+.3*sin(vUv.x*188.);
        gl_FragColor=vec4(mix(vec3(.12,1.,.6),vec3(1.,.6,.22),uAmber)*f*shafts*smoothstep(.3,.75,wisps)*pow(1.-up,1.7)*.42,0.); }`, {}, { ...glow, side: T.DoubleSide }));
    mist.position.y = 1.1;
    group.add(mist);
    group.position.y = y;
    return group;
  }

  const edges = geometry => {
    const p = new T.EdgesGeometry(geometry, 1).attributes.position;
    return Array.from({ length: p.count / 2 }, (_, i) => [[p.getX(2 * i), p.getY(2 * i), p.getZ(2 * i)], [p.getX(2 * i + 1), p.getY(2 * i + 1), p.getZ(2 * i + 1)]]);
  };
  const corners = geometry => {
    const p = geometry.attributes.position, found = new Map();
    for (let i = 0; i < p.count; i++) {
      const at = [p.getX(i), p.getY(i), p.getZ(i)];
      found.set(at.map(x => x.toFixed(3)).join(), at);
    }
    return [...found.values()];
  };

  // ---- One centrepiece a screen -------------------------------------------
  // Each returns { root, update(t, data), eye, look, fov }.
  // One set of materials and shader uniforms for every piece on the phone.
  const parts = { band, studs, collar, wires, arc, flares, dust, glass, gunmetal, brass, polished, LIGHT, curve, edges };
  const makers = {
    ...worldMakers(parts),
    ...badgeMakers(parts),
    ...pilotMakers(parts),
    ...toolMakers(parts),
    // Home: the SPAWN core, a living world inside a machined ring.
    core() {
      const root = new T.Group(), world = new T.Group(), gyro = new T.Group(), screens = new T.Group();
      const planet = new T.Mesh(new T.SphereGeometry(.92, 96, 64), surface(/* glsl */ `
        void main(){
          vec3 n=normalize(vNormal), v=normalize(vView), p=normalize(vPos);
          float land=fbm(p*2.6+3.7), coast=land-.52, ground=smoothstep(-.01,.03,coast);
          float shore=exp(-abs(coast)*70.);
          float lat=asin(clamp(p.y,-1.,1.)), lon=atan(p.x,p.z);
          vec2 g=vec2(lon*12./6.28318*2.,lat*18./3.14159);
          vec2 gw=abs(fract(g-.5)-.5)/max(fwidth(g),vec2(.0001)); float grid=1.-min(min(gw.x,gw.y),1.);
          grid*=smoothstep(1.35,1.1,abs(lat));
          vec2 c=vec2(lon*cos(lat)*46.,lat*46.); float dots=1.-smoothstep(.2,.42,length(fract(c)-.5));
          float forest=fbm(p*9.+1.3);
          float day=clamp(dot(n,normalize(vec3(-.55,.62,.6)))*.75+.35,.07,1.15);
          float f=pow(1.-max(0.,dot(n,v)),2.6);
          float spec=pow(max(0.,dot(reflect(-v,n),normalize(vec3(-.45,.7,.6)))),110.);
          vec3 sea=vec3(.004,.05,.045)*day, soil=mix(vec3(.02,.34,.17),vec3(.16,.85,.42),forest)*day;
          vec3 color=mix(sea,soil*(.3+.95*dots),ground)+vec3(.2,1.,.62)*shore*.9*day+vec3(.1,.7,.45)*grid*.2;
          float town=step(.8,noise(p*30.))*ground*smoothstep(.5,.12,day); color+=vec3(1.,.55,.18)*town*1.1;
          color+=vec3(.16,1.,.6)*f*.95+vec3(.6,1.,.86)*spec*(1.-ground)*.5;
          gl_FragColor=vec4(color,.9);
        }`, {}, { transparent: false }));
      const clouds = new T.Mesh(new T.SphereGeometry(.965, 64, 48), surface(/* glsl */ `
        void main(){
          vec3 p=normalize(vPos); float c=smoothstep(.54,.76,fbm(p*3.4+vec3(uTime*.018,0.,2.)+fbm(p*6.)*.7));
          float d=clamp(dot(normalize(vNormal),normalize(vec3(-.55,.62,.6)))*.8+.3,.0,1.);
          gl_FragColor=vec4(vec3(.42,1.,.76)*c*d*.3,0.); }`));
      const air = new T.Mesh(new T.SphereGeometry(1.05, 64, 48), surface(/* glsl */ `
        void main(){ float d=max(0.,-dot(normalize(vNormal),normalize(vView)));
          gl_FragColor=vec4(vec3(.1,1.,.56)*pow(d,2.6)*1.5,0.); }`, {}, { ...glow, side: T.BackSide }));
      world.add(planet, clouds);
      root.add(world, air);

      gyro.add(band(1.2, 1.36, .13, polished, .03), band(1.17, 1.2, .07, gunmetal), band(1.36, 1.4, .045, brass, .012));
      gyro.add(studs(12, 1.385, [.1, .19, .07], gunmetal), studs(72, 1.365, [.018, .07, .02], brass));
      gyro.add(wires([...arc(1.41, 0, TAU, .0, 128).map(s => [...s, LIGHT.mint, .014, .4]), ...arc(1.185, 0, TAU, .05, 128).map(s => [...s, LIGHT.ice, .009])]));
      gyro.rotation.set(.16, 0, -.13);
      root.add(gyro);
      const hoop = new T.Group();
      hoop.add(band(1.56, 1.59, .03, gunmetal, .008), studs(6, 1.575, [.06, .09, .06], polished));
      hoop.rotation.x = 1.22;
      root.add(hoop);

      // Curved glass around the core. It carries light, never made-up readings.
      const pane = surface(/* glsl */ `
        uniform float uSeed; void main(){
          vec3 n=normalize(vNormal), v=normalize(vView); float f=pow(1.-abs(dot(n,v)),2.);
          vec2 u=vUv, e=min(u*vec2(1.5,1.),(1.-u)*vec2(1.5,1.)); float border=1.-smoothstep(.004,.02,min(e.x,e.y));
          vec2 g=abs(fract(u*vec2(14.,7.))-.5); float mesh=smoothstep(.47,.5,max(g.x,g.y))*.16;
          float y=.44+.2*(fbm(vec3(u.x*5.+uTime*.16+uSeed,uSeed,1.))-.5)*2.1+.07*sin(u.x*19.+uSeed+uTime*.6);
          float trace=exp(-abs(u.y-y)*90.), under=smoothstep(0.,1.,u.y/y)*step(u.y,y)*.3;
          float corner=step(.86,max(abs(u.x-.5)*2.,0.))*step(.8,abs(u.y-.5)*2.);
          float sheen=smoothstep(.12,0.,abs(u.x-u.y*.35-.32))*.13;
          vec3 c=vec3(.16,1.,.62)*(border*(.55+1.6*corner)+mesh+trace*1.5+under*.6+f*.2)+vec3(.7,1.,.9)*sheen;
          gl_FragColor=vec4(c,.22+under*.2); }`, { uSeed: { value: 0 } },
      { transparent: true, depthWrite: false, side: T.DoubleSide, blending: T.CustomBlending, blendSrc: T.OneFactor, blendDst: T.OneMinusSrcAlphaFactor });
      for (const [turn, y, wide, high, n] of [[-.98, .5, .62, .5, 1.7], [.98, .42, .62, .5, 4.2], [-1.02, -.48, .5, .34, 8.1], [1.05, -.5, .5, .34, 6.4]]) {
        const m = pane.clone();
        Object.assign(m.uniforms, { uTime: clock, uAmber: tint, uSeed: { value: n } });
        const sheet = new T.Mesh(new T.CylinderGeometry(1.98, 1.98, high, 32, 1, true, turn - wide / 2, wide), m);
        sheet.position.y = y;
        screens.add(sheet);
      }
      root.add(screens);

      const threads = [];
      for (let i = 0; i < 10; i++) {
        const a = TAU * i / 10 + .2, lift = i % 2 ? 1 : -1;
        threads.push(...curve([[Math.sin(a) * 1.3, 0, Math.cos(a) * 1.3], [Math.sin(a + .4) * 1.25, lift * .7, Math.cos(a + .4) * 1.25],
          [Math.sin(a + .9) * .55, lift * 1.12, Math.cos(a + .9) * .55], [0, lift * 1.24, 0]], i % 3 ? LIGHT.mint : LIGHT.ice, .008, 1, 26));
      }
      const energy = wires(threads);
      root.add(energy, collar(), dust(120, 1.9, 2.8));
      root.add(flares([[[0, 1.24, 0], LIGHT.ice, .32], [[0, -1.24, 0], LIGHT.mint, .3], ...Array.from({ length: 6 }, (_, i) => {
        const a = TAU * i / 6; return [[Math.sin(a) * 1.41, 0, Math.cos(a) * 1.41], i % 3 ? LIGHT.mint : LIGHT.amber, .13];
      })]));
      return { root, eye: [0, .52, 5.1], look: [0, -.13, 0], fov: 38, fit: 1.24, update(t) {
        world.rotation.set(.32, t * .11, 0);
        clouds.rotation.y = t * .03;
        gyro.rotation.y = t * -.09;
        hoop.rotation.z = t * .14;
        energy.rotation.y = t * .07;
        screens.rotation.y = Math.sin(t * .3) * .04;
      } };
    },

    // Ask: a crystal graph whose light runs down into the two panels below.
    ask() {
      const root = new T.Group(), outer = new T.Group(), inner = new T.Group(), moons = [];
      const shell = new T.IcosahedronGeometry(1, 0), heart = new T.DodecahedronGeometry(.56, 0);
      const mesh = new T.IcosahedronGeometry(1, 1);
      outer.add(wires([...edges(shell).map(s => [...s, LIGHT.mint, .02, .7]), ...edges(mesh).map(s => [...s.map(p => p.map(x => x * .985)), LIGHT.mint, .006])]));
      outer.add(new T.Mesh(shell, rim(LIGHT.mint, 3.2, .34)), flares(corners(shell).map((p, i) => [p, i % 4 ? LIGHT.ice : LIGHT.amber, .34])));
      outer.add(flares(corners(mesh).map(p => [p.map(x => x * .985), LIGHT.mint, .07])));
      inner.add(wires(edges(heart).map(s => [...s, LIGHT.ice, .015, -1])), new T.Mesh(heart, rim(LIGHT.ice, 2.2, .5)), flares(corners(heart).map(p => [p, LIGHT.ice, .14])));
      inner.add(flares([[[0, 0, 0], LIGHT.mint, .46]]));
      // Spokes tie the two solids into one graph.
      const near = corners(heart);
      const spokes = wires(corners(shell).flatMap(p => near.map(q => ({ q, d: Math.hypot(...p.map((x, i) => x - q[i])) }))
        .sort((a, b) => a.d - b.d).slice(0, 3).map(({ q }) => [q, p, LIGHT.mint, .006, .8])));
      outer.add(spokes);
      root.add(outer, inner);
      const solids = [new T.OctahedronGeometry(.23), new T.TetrahedronGeometry(.25), new T.IcosahedronGeometry(.2, 0), new T.OctahedronGeometry(.18), new T.DodecahedronGeometry(.19), new T.TetrahedronGeometry(.2)];
      solids.forEach((solid, i) => {
        const a = TAU * i / 6 + .5, r = 2.15 + .3 * (i % 2), at = [Math.sin(a) * r, .36 * Math.sin(i * 2.4), Math.cos(a) * r * .55];
        const moon = new T.Group(), color = i % 3 === 1 ? LIGHT.amber : LIGHT.ice;
        moon.add(wires(edges(solid).map(s => [...s, color, .011])), new T.Mesh(solid, glass(color, .08)), flares([[[0, 0, 0], color, .24], ...corners(solid).map(p => [p, color, .06])]));
        moon.position.set(...at);
        moons.push(moon);
        root.add(moon, wires(curve([at, [at[0] * .75, at[1] + .28, at[2] * .75], at.map(x => x * .47)], color, .007, 1, 18)));
      });
      const falls = [];
      for (const side of [-1, 1]) for (let i = 0; i < 7; i++) {
        const spread = (i - 3) * .16;
        falls.push(...curve([[side * .28, -.62, 0], [side * (1.0 + spread * .4), -.72 - i * .02, .5], [side * (1.75 + spread), -1.08, .8], [side * (1.9 + spread * 1.6), -1.72, .9]], i % 3 ? LIGHT.mint : LIGHT.ice, .007, 1, 26));
      }
      root.add(wires(falls), dust(90, 2.6, 2.6, LIGHT.ice));
      return { root, eye: [0, .42, 5.6], look: [0, -.26, 0], fov: 30, fit: 1.7, update(t, data) {
        const pace = data.busy ? 3 : 1;
        outer.rotation.set(.2 + Math.sin(t * .2) * .08, t * .16 * pace, 0);
        inner.rotation.set(t * .21 * pace, -t * .27 * pace, 0);
        inner.scale.setScalar(1 + .035 * Math.sin(t * 1.7 * pace));
        moons.forEach((moon, i) => moon.rotation.set(t * (.2 + i * .04), t * .31, i));
      } };
    },

    // Image and Video Studio: the picture that is about to be made, in the
    // shape that is chosen, looking down a real backroom corridor.
    frame() {
      const root = new T.Group(), rig = new T.Group();
      const ratio = { value: 16 / 9 }, travel = { value: 0 };
      const hall = surface(/* glsl */ `
        uniform float uRatio,uTravel;
        float line(float x,float w){ float a=max(fwidth(x),.0005); return 1.-smoothstep(w,w+a*1.6,abs(fract(x-.5)-.5)); }
        void main(){
          vec2 p=(vUv*2.-1.)*vec2(max(uRatio,1.),max(1./uRatio,1.))*.62;
          p+=vec2(sin(uTime*.21)*.035,cos(uTime*.17)*.02);
          vec3 d=normalize(vec3(p,-1.15)), o=vec3(.12*sin(uTime*.13),-.06,-uTravel*uTime*1.1);
          vec2 half_=vec2(.95,.72), w=(sign(d.xy)*half_-o.xy)/d.xy; float s=min(w.x,w.y); vec3 h=o+d*s;
          bool wall=w.x<w.y; float z=h.z*.62, bay=fract(z)-.5, far=exp(-s*.19), id=floor(z);
          float lamp=0., tone;
          vec3 c;
          if(wall){
            float pier=smoothstep(.36,.39,abs(bay)), panel=line(h.y*2.1+.5,.012)+line(z*3.,.01);
            float strip=exp(-abs(h.y-half_.y+.07)*34.)*(1.-pier);
            float door=(1.-smoothstep(.2,.215,abs(bay)))*step(h.y,.3), jamb=smoothstep(.185,.2,abs(bay))*door+smoothstep(.27,.3,h.y)*door;
            float open=step(.62,hash(vec3(id,sign(h.x),2.)));
            tone=mix(.13,.3,pier)+.05*fbm(h*7.);
            c=vec3(.42,.62,.5)*tone*(.55+.6*exp(-abs(h.y-half_.y)*1.7));
            c=mix(c,vec3(.02,.05,.04)+open*vec3(1.,.62,.28)*(.34+.4*exp(-abs(bay)*8.)),door*(1.-jamb));
            c+=vec3(.2,1.,.6)*(strip*1.1+panel*.05+jamb*.25);
          } else if(h.y>0.){
            lamp=(1.-smoothstep(.2,.23,abs(bay)))*(1.-smoothstep(.3,.33,abs(h.x)));
            c=vec3(.1,.16,.13)+vec3(.82,1.,.9)*lamp*2.3+vec3(.2,1.,.6)*line(h.x*2.,.012)*.07;
          } else {
            float tile=max(line(h.x*2.6,.012),line(z*2.6,.012));
            float shine=(1.-smoothstep(.16,.42,abs(bay)))*(1.-smoothstep(.1,.62,abs(h.x)));
            c=vec3(.05,.085,.07)+vec3(.55,1.,.8)*shine*(.3+.24*noise(vec3(h.x*30.,h.z*8.,0.)))+vec3(.2,1.,.6)*tile*.12;
          }
          c=mix(vec3(.05,.5,.3)*.42,c,far); c+=vec3(.5,1.,.8)*exp(-dot(p,p)*26.)*.26;
          vec2 q=vUv-.5; c=pow(c,vec3(1.35))*.92;
          gl_FragColor=vec4(c*(1.-dot(q,q)*1.3),1.); }`, { uRatio: ratio, uTravel: travel }, { transparent: false });
      const screen = new T.Mesh(new T.PlaneGeometry(1, 1), hall);
      const bars = Array.from({ length: 4 }, () => new T.Mesh(new T.BoxGeometry(1, 1, 1), polished));
      const clamps = Array.from({ length: 4 }, () => new T.Mesh(new T.BoxGeometry(.2, .2, .13), gunmetal));
      const pane = new T.Mesh(new T.PlaneGeometry(1, 1), rim(LIGHT.ice, 2, .1));
      rig.add(screen, pane, ...bars, ...clamps);
      const ghosts = Array.from({ length: 4 }, (_, i) => {
        const ghost = new T.Mesh(new T.PlaneGeometry(1, 1), glass(i % 2 ? LIGHT.ice : LIGHT.mint, .03));
        rig.add(ghost);
        return ghost;
      });
      root.add(rig, collar(1.2, -1.42), dust(80, 1.8, 2.6));
      const marks = new T.Group();
      root.add(marks);
      let shape = 0, last = 0;
      return { root, eye: [0, .3, 5.2], look: [0, -.16, 0], fov: 34, fit: 1.04, update(t, data) {
        const want = data.ratio || 16 / 9, moving = data.motion ? 1 : 0;
        travel.value = moving ? 1 : .12;
        // Reduced motion holds the clock still, so the new shape is simply there.
        ratio.value += (want - ratio.value) * (t === last ? 1 : Math.min(1, 9 * Math.max(0, t - last)));
        last = t;
        const k = ratio.value, w = k >= 1 ? 2.5 : 1.9 * k, h = k >= 1 ? 2.5 / k : 1.9;
        screen.scale.set(w, h, 1); pane.scale.set(w, h, 1); pane.position.z = .05;
        const e = .055;
        [[0, h / 2 + e / 2, w + 2 * e, e], [0, -h / 2 - e / 2, w + 2 * e, e], [-w / 2 - e / 2, 0, e, h], [w / 2 + e / 2, 0, e, h]]
          .forEach(([x, y, sx, sy], i) => { bars[i].position.set(x, y, 0); bars[i].scale.set(sx, sy, .1); });
        clamps.forEach((c, i) => c.position.set((i % 2 ? 1 : -1) * (w / 2 + .03), (i < 2 ? 1 : -1) * (h / 2 + .03), .01));
        ghosts.forEach((g, i) => {
          const depth = moving ? ((i + t * .35) % 4) : i;
          g.scale.set(w * 1.02, h * 1.02, 1);
          g.position.set((moving ? .16 : .1) * (depth + 1), .05 * (depth + 1), -.34 * (depth + 1));
        });
        if (shape !== want) {
          shape = want;
          const fw = want >= 1 ? 2.5 : 1.9 * want, fh = want >= 1 ? 2.5 / want : 1.9, x = fw / 2 + .2, y = fh / 2 + .17, l = .24;
          marks.children.forEach(m => m.geometry.dispose());
          marks.clear();
          marks.add(wires([[-1, -1], [1, -1], [-1, 1], [1, 1]].flatMap(([a, b]) => [
            [[a * x, b * y, .1], [a * (x - l), b * y, .1], LIGHT.mint, .016], [[a * x, b * y, .1], [a * x, b * (y - l), .1], LIGHT.mint, .016]])));
          marks.add(flares([[-1, -1], [1, -1], [-1, 1], [1, 1]].map(([a, b]) => [[a * x, b * y, .1], LIGHT.mint, .13])));
        }
        rig.rotation.set(Math.sin(t * .31) * .03, -.2 + Math.sin(t * .23) * .07, 0);
        marks.rotation.copy(rig.rotation);
      } };
    },

    // Map: the open campus as a tilted plate. Its beacons share their maths
    // with the HTML pins, so each button stands on its own light.
    map() {
      const root = new T.Group(), plate = new T.Group(), live = new T.Group();
      plate.add(band(1.5, 1.56, .06, polished, .015), band(1.6, 1.63, .03, gunmetal, .008), studs(36, 1.53, [.03, .075, .09], gunmetal));
      const floor = new T.Mesh(new T.CircleGeometry(1.5, 96), surface(/* glsl */ `
        void main(){
          vec2 p=vPos.xy; float r=length(p), a=atan(p.y,p.x), px=fwidth(r);
          float rings=0.; for(int i=1;i<6;i++) rings+=1.-smoothstep(0.,px*1.5,abs(r-float(i)*.28));
          vec2 g=abs(fract(p*4.5)-.5)/max(fwidth(p*4.5),vec2(.0001)); float grid=1.-min(min(g.x,g.y),1.);
          float sweep=fract((a+uTime*.55)/6.28318); sweep=pow(sweep,9.)*smoothstep(1.5,.1,r)*.9+exp(-(1.-sweep)*150.)*.7;
          float land=fbm(vec3(p*2.1,4.)); float contour=1.-smoothstep(0.,.09,abs(fract(land*9.)-.5));
          vec3 c=vec3(.14,1.,.58)*(rings*.34+grid*.07+sweep*.6+contour*.05+.035);
          gl_FragColor=vec4(c,.55); }`, {}, { transparent: true, depthWrite: false, side: T.DoubleSide, blending: T.CustomBlending, blendSrc: T.OneFactor, blendDst: T.OneMinusSrcAlphaFactor }));
      floor.rotation.x = -Math.PI / 2;
      plate.add(floor);
      root.add(plate, live, dust(70, 1.6, 1.8));
      let drawn = "";
      return { root, ...mapCamera, update(t, data) {
        const key = [data.campus, data.selected, data.here, data.count].join();
        if (key === drawn) return;
        drawn = key;
        live.children.forEach(m => m.geometry.dispose());
        live.clear();
        const lines = [], lights = [], n = data.count || 0;
        for (let i = 0; i < n; i++) {
          const top = mapBeacon(i, n), foot = [top[0], .01, top[2]];
          const color = i === data.selected ? LIGHT.amber : i === data.here ? LIGHT.ice : LIGHT.mint, strong = i === data.selected || i === data.here;
          lines.push([foot, top, color, strong ? .022 : .011, 1], [[0, .01, 0], foot, color, .006, .6]);
          lines.push(...arc(strong ? .1 : .06, 0, TAU, 0, 18).map(([a, b]) => [[a[0] + foot[0], .012, a[2] + foot[2]], [b[0] + foot[0], .012, b[2] + foot[2]], color, .009]));
          lights.push([top, color, strong ? .34 : .16], [foot, color, .08]);
        }
        // The other ten campuses sit round the rim; the open one is lit.
        for (let i = 0; i < 11; i++) {
          const a = TAU * i / 11, r = 1.78, on = i === data.campus;
          lights.push([[Math.sin(a) * r, 0, Math.cos(a) * r], on ? LIGHT.amber : LIGHT.mint, on ? .28 : .12]);
          lines.push(...arc(1.78, a - .2, a + .2, 0, 8).map(s => [...s, on ? LIGHT.amber : LIGHT.mint, on ? .018 : .007]));
        }
        lights.push([[0, .05, 0], LIGHT.ice, .34]);
        live.add(wires(lines), flares(lights));
      } };
    },

    // Work: the room's own stages, brief to delivery, as machined modules.
    work() {
      const root = new T.Group(), line = new T.Group(), rings = [];
      root.add(line, collar(1.3, -1.3), dust(70, 1.8, 2.4));
      let built = 0;
      return { root, eye: [1.5, 1.25, 4.9], look: [0, -.06, 0], fov: 36, update(t, data) {
        const count = Math.min(5, Math.max(2, data.stages || 3));
        if (built !== count) {
          built = count;
          line.clear();
          rings.length = 0;
          const at = i => [0, .86 - 1.96 * i / (count - 1), 0], links = [];
          for (let i = 0; i < count; i++) {
            const stage = new T.Group(), last = i === count - 1;
            stage.add(band(.62, .72, .09, polished, .02), band(.74, .78, .05, last ? brass : gunmetal, .01), studs(8, .75, [.1, .14, .07], gunmetal));
            const slab = new T.Mesh(new T.CylinderGeometry(.6, .6, .05, 6), glass(last ? LIGHT.amber : LIGHT.mint, .3));
            const solid = [new T.TetrahedronGeometry(.24), new T.OctahedronGeometry(.24), new T.IcosahedronGeometry(.24, 0), new T.DodecahedronGeometry(.24), new T.BoxGeometry(.32, .32, .32)][i];
            const piece = new T.Group();
            piece.add(wires(edges(solid).map(s => [...s, last ? LIGHT.amber : LIGHT.ice, .014, 1])), new T.Mesh(solid, glass(last ? LIGHT.amber : LIGHT.mint, .16)), flares(corners(solid).map(p => [p, last ? LIGHT.amber : LIGHT.ice, .11])));
            piece.position.y = .3;
            stage.add(slab, piece, wires(arc(.68, 0, TAU, .05, 48).map(s => [...s, last ? LIGHT.amber : LIGHT.mint, .012, .5])));
            stage.position.set(...at(i));
            stage.scale.setScalar(1 - .06 * (count - 3));
            rings.push({ stage, piece });
            line.add(stage);
            if (i) for (const a of [0, TAU / 3, TAU * 2 / 3]) links.push(...curve([[Math.sin(a) * .5, at(i - 1)[1], Math.cos(a) * .5], [Math.sin(a + .7) * .34, (at(i)[1] + at(i - 1)[1]) / 2, Math.cos(a + .7) * .34], [Math.sin(a + 1.4) * .5, at(i)[1], Math.cos(a + 1.4) * .5]], LIGHT.mint, .012, data.busy ? 3 : 1, 14));
          }
          line.add(wires(links));
        }
        rings.forEach(({ stage, piece }, i) => { stage.rotation.y = t * (i % 2 ? -.18 : .18); piece.rotation.set(t * .5, t * .7, 0); });
      } };
    },

    // APOGEE: the Vibe Stack, one glass sheet for each room in the pipeline.
    stack() {
      const root = new T.Group(), sheets = new T.Group();
      root.add(sheets, collar(1.25, -1.35), dust(80, 1.7, 2.6, LIGHT.ice));
      let built = 0;
      return { root, eye: [2.2, 1.7, 4.6], look: [0, -.12, 0], fov: 34, update(t, data) {
        const count = Math.min(6, Math.max(2, data.layers || 3));
        if (built !== count) {
          built = count;
          sheets.clear();
          for (let i = 0; i < count; i++) {
            const layer = new T.Group(), top = i === count - 1, color = top ? LIGHT.amber : i % 2 ? LIGHT.ice : LIGHT.mint, w = .92, d = .66;
            const plate = new T.Mesh(new T.BoxGeometry(2 * w, .035, 2 * d), glass(color, .24));
            const frame = [[-w, -d, w, -d], [w, -d, w, d], [w, d, -w, d], [-w, d, -w, -d]].map(([a, b, c, e]) => [[a, .02, b], [c, .02, e], color, .016, .5]);
            const blocks = [];
            // A page takes shape as the sheets stack up: grid, blocks, type, picture.
            for (let y = 0; y < 3; y++) for (let x = 0; x < 4; x++) if ((x * 3 + y * 5 + i) % 4) {
              const block = new T.Mesh(new T.BoxGeometry(.36, .02 + .05 * ((x + y + i) % 3), .3), glass(color, .18));
              block.position.set(-.66 + x * .44, .06, -.42 + y * .42);
              blocks.push(block);
            }
            const posts = [[-w, -d], [w, -d], [-w, d], [w, d]].map(([x, z]) => {
              const post = new T.Mesh(new T.CylinderGeometry(.035, .045, .12, 12), polished);
              post.position.set(x, 0, z);
              return post;
            });
            layer.add(plate, wires(frame), flares([[-w, -d], [w, -d], [-w, d], [w, d]].map(([x, z]) => [[x, .06, z], color, .12])), ...blocks, ...posts);
            sheets.add(layer);
          }
          const h = 2.1;
          sheets.add(wires([[-.92, -.66], [.92, -.66], [-.92, .66], [.92, .66]].map(([x, z]) => [[x, -h / 2, z], [x, h / 2, z], LIGHT.mint, .009, 1])));
        }
        for (let i = 0; i < count; i++) sheets.children[i].position.y = -1 + 2 * i / (count - 1) + .025 * Math.sin(t * .9 + i);
        sheets.rotation.y = Math.sin(t * .18) * .35;
      } };
    },

    // Vault and Balance: one crystal, and a pedestal for each kind of work saved.
    vault() {
      const root = new T.Group(), crystal = new T.Group(), stands = new T.Group();
      const gem = new T.CylinderGeometry(.5, .5, .62, 6, 1, true), top = new T.ConeGeometry(.5, .62, 6, 1, true), foot = new T.ConeGeometry(.5, .72, 6, 1, true);
      top.translate(0, .62, 0);
      foot.rotateX(Math.PI).translate(0, -.67, 0);
      const cut = surface(/* glsl */ `
        void main(){
          vec3 n=normalize(cross(dFdx(vView),dFdy(vView))), v=normalize(vView); if(dot(n,v)<0.) n=-n;
          float f=pow(1.-dot(n,v),2.2); vec3 r=refract(-v,n,.72), q=vPos*2.4+r*1.6;
          float veins=pow(1.-abs(fbm(q+vec3(0.,uTime*.07,0.))-.5)*2.,7.), cloud=fbm(q*1.7);
          float glint=pow(max(0.,dot(reflect(-v,n),normalize(vec3(-.5,.75,.6)))),18.)+pow(max(0.,dot(reflect(-v,n),normalize(vec3(.8,.15,.6)))),30.);
          vec3 ink=mix(vec3(.12,1.,.6),vec3(.45,1.,.92),cloud);
          gl_FragColor=vec4(ink*(.12+.5*f+veins*.75+cloud*.16)+vec3(.95,1.,.97)*glint*1.1,.72); }`, {},
      { transparent: true, side: T.FrontSide, blending: T.CustomBlending, blendSrc: T.OneFactor, blendDst: T.OneMinusSrcAlphaFactor });
      for (const part of [gem, top, foot]) crystal.add(new T.Mesh(part, cut), wires(edges(part).map(s => [...s, LIGHT.ice, .011])));
      crystal.add(flares([[[0, .93, 0], LIGHT.ice, .34], [[0, 0, 0], LIGHT.mint, .85]]));
      crystal.position.y = .28;
      root.add(crystal, stands, collar(1.0, -1.05), dust(80, 1.9, 2.6));
      root.add(wires([0, 1, 2].flatMap(i => arc(.8 + .1 * i, i * 2, i * 2 + 3.6, .28 + (i - 1) * .28, 60).map(s => [...s, i === 1 ? LIGHT.amber : LIGHT.mint, .009, .5]))));
      let filled = "";
      return { root, eye: [0, 1.05, 5.2], look: [0, -.14, 0], fov: 36, fit: 1.26, update(t, data) {
        const counts = data.counts || [0, 0, 0, 0], key = counts.join();
        if (key !== filled) {
          filled = key;
          stands.clear();
          counts.forEach((count, i) => {
            const a = [-1.12, -.42, .42, 1.12][i], stand = new T.Group(), on = count > 0, color = on ? LIGHT.amber : LIGHT.mint;
            stand.add(band(.0, .3, .16, gunmetal, .03), band(.3, .33, .06, on ? brass : polished, .01), wires(arc(.25, 0, TAU, .09, 32).map(s => [...s, color, .012])));
            const thing = [new T.BoxGeometry(.32, .22, .03), new T.BoxGeometry(.3, .2, .12), new T.BoxGeometry(.2, .28, .03), new T.OctahedronGeometry(.17)][i];
            const piece = new T.Group();
            piece.add(wires(edges(thing).map(s => [...s, color, on ? .014 : .007])), new T.Mesh(thing, glass(color, on ? .4 : .06)));
            if (on) piece.add(flares([[[0, 0, 0], color, .3]]));
            piece.position.y = .34;
            stand.userData.piece = piece;
            stand.add(piece);
            stand.position.set(Math.sin(a) * 1.75, -.92, Math.cos(a) * 1.1);
            stands.add(stand, wires(curve([[stand.position.x, -.6, stand.position.z], [stand.position.x * .7, -.1, stand.position.z * .7], [Math.sin(a) * .4, .1, .2]], color, on ? .012 : .005, 1, 18)));
          });
        }
        crystal.rotation.y = t * .22;
        crystal.position.y = .28 + .03 * Math.sin(t * .8);
        stands.children.forEach(s => { if (s.userData.piece) s.userData.piece.rotation.y = t * .5; });
      } };
    },

    // Agent: a figure scanned in light, standing on its own emitter.
    agent() {
      const root = new T.Group(), figure = new T.Group();
      const scan = surface(/* glsl */ `
        void main(){
          float f=pow(1.-abs(dot(normalize(vNormal),normalize(vView))),1.7), px=fwidth(vPos.y);
          float slices=1.-smoothstep(.12,.12+px*34.,abs(fract(vPos.y*17.)-.5)*.6);
          float a=atan(vPos.x,vPos.z), ribs=1.-smoothstep(0.,fwidth(a*4.)*1.2,abs(fract(a*4./3.14159)-.5)*.6);
          float sweep=exp(-abs(fract(vPos.y*.35-uTime*.16)-.5)*24.);
          gl_FragColor=vec4(vec3(.14,1.,.57)*(f*1.15+slices*.13+ribs*.1+sweep*.5+.02)+vec3(.6,1.,.9)*sweep*f,.55); }`, {},
      { transparent: true, side: T.FrontSide, blending: T.CustomBlending, blendSrc: T.OneFactor, blendDst: T.OneMinusSrcAlphaFactor });
      const turned = (outline, flat = .72) => { const g = new T.LatheGeometry(outline.map(p => new T.Vector2(...p)), 40); g.scale(1, 1, flat); g.computeVertexNormals(); return g; };
      const add = (geometry, x = 0, y = 0, z = 0, turn = 0) => { const m = new T.Mesh(geometry, scan); m.position.set(x, y, z); m.rotation.z = turn; figure.add(m); };
      add(turned([[0, 1.02], [.06, 1.015], [.115, .96], [.135, .87], [.125, .77], [.085, .68], [.055, .645], [.055, .58], [.0, .58]], .98));
      add(turned([[.0, .62], [.07, .6], [.2, .545], [.285, .47], [.28, .36], [.235, .18], [.19, .04], [.185, -.02], [.205, -.1], [0, -.12]], .56));
      add(turned([[0, -.08], [.2, -.1], [.225, -.2], [.215, -.31], [.12, -.38], [0, -.4]], .62));
      const arm = turned([[0, .07], [.07, .05], [.085, -.03], [.072, -.2], [.056, -.34], [.064, -.42], [.045, -.64], [.036, -.7], [.05, -.76], [.04, -.87], [0, -.89]], .9);
      const leg = turned([[0, .06], [.11, .02], [.12, -.14], [.082, -.42], [.07, -.5], [.082, -.62], [.05, -.88], [.045, -.94], [0, -.95]], .95);
      const boot = turned([[0, .05], [.055, .04], [.07, -.02], [.075, -.07], [0, -.075]], 1.7);
      for (const side of [-1, 1]) { add(arm, side * .35, .45, 0, side * .2); add(leg, side * .125, -.3, 0, side * .07); add(boot, side * .19, -1.22, .05); }
      figure.position.y = .1;
      root.add(figure, collar(1.05, -1.22), dust(110, 1.3, 2.6));
      const halo = new T.Group();
      halo.add(band(.96, 1.0, .05, polished, .012), studs(24, 1.0, [.02, .09, .04], gunmetal), wires(arc(1.04, 0, TAU, 0, 96).map(s => [...s, LIGHT.mint, .012, .6])));
      root.add(halo);
      root.add(wires([-1, 1].flatMap(s => [
        [[s * .32, .5, .1], [s * .95, .78, .1], LIGHT.ice, .009, 1], [[s * .95, .78, .1], [s * 1.35, .78, .1], LIGHT.ice, .009, 1],
        [[s * .22, -.2, .1], [s * .95, -.44, .1], LIGHT.mint, .009, 1], [[s * .95, -.44, .1], [s * 1.35, -.44, .1], LIGHT.mint, .009, 1]])));
      root.add(flares([[[0, .92, .1], LIGHT.ice, .24], [[0, .42, .18], LIGHT.amber, .28], ...[-1, 1].flatMap(s => [[[s * 1.35, .78, .1], LIGHT.ice, .15], [[s * 1.35, -.44, .1], LIGHT.mint, .15]])]));
      return { root, eye: [0, .35, 5.1], look: [0, -.12, 0], fov: 34, update(t) {
        figure.rotation.y = t * .28;
        halo.position.y = .1 + .85 * Math.sin(t * .42);
        halo.rotation.y = t * .3;
      } };
    },

    // Messages: the room's channel as a sphere of sound.
    comms() {
      const root = new T.Group(), sphere = new T.Group();
      const skin = new T.ShaderMaterial({
        uniforms: { uTime: clock }, ...glow, side: T.DoubleSide,
        vertexShader: `uniform float uTime; varying vec3 vNormal,vView; varying float vLift; ${NOISE}
          void main(){ vec3 n=normalize(position); vLift=noise(n*2.6+vec3(0.,uTime*.5,uTime*.22)); vec3 p=n*(.72+.36*vLift);
            vNormal=normalize(normalMatrix*n); vec4 v=modelViewMatrix*vec4(p,1.); vView=-v.xyz; gl_PointSize=clamp(13./-v.z,1.2,5.); gl_Position=projectionMatrix*v; }`,
        fragmentShader: `varying vec3 vNormal,vView; varying float vLift;
          void main(){ vec2 q=gl_PointCoord*2.-1.; float d=exp(-dot(q,q)*3.4), f=.28+pow(1.-abs(dot(normalize(vNormal),normalize(vView))),1.5);
            gl_FragColor=vec4(mix(vec3(.1,.9,.52),vec3(.55,1.,.9),smoothstep(.45,.85,vLift))*d*f*.8,0.); }`,
      });
      // Evenly spread points, so the skin has no seams or bunched corners.
      const grains = new T.BufferGeometry(), count = 5200;
      grains.setAttribute("position", new T.Float32BufferAttribute(Array.from({ length: count }, (_, i) => {
        const y = 1 - 2 * (i + .5) / count, r = Math.sqrt(1 - y * y), a = i * 2.39996323;
        return [Math.cos(a) * r, y, Math.sin(a) * r];
      }).flat(), 3));
      sphere.add(new T.Points(grains, skin));
      root.add(sphere, flares([[[0, 0, 0], LIGHT.mint, .5]]), collar(1.1, -1.25), dust(60, 1.7, 2.4));
      const waves = [];
      for (let i = 0; i < 3; i++) {
        const ring = new T.Group();
        ring.add(band(1.3 + i * .22, 1.325 + i * .22, .03, i === 1 ? brass : polished, .006), wires(arc(1.35 + i * .22, i, i + 4.4, 0, 96).map(s => [...s, i === 1 ? LIGHT.amber : LIGHT.mint, .012, .8])));
        waves.push(ring);
        root.add(ring);
      }
      return { root, eye: [0, .7, 5.2], look: [0, -.08, 0], fov: 36, update(t) {
        sphere.rotation.y = t * .12;
        waves.forEach((w, i) => w.rotation.set(.32 + .16 * Math.sin(t * .3 + i), t * (i % 2 ? -.14 : .1), .14 * Math.cos(t * .25 + i)));
      } };
    },

    // The deck: the phone's own controls, sitting where the beam locks on.
    deck() {
      const root = new T.Group();
      // Machine the deck to the console arc. Mount the rigid controls on
      // the tangent at each pad so the caps and the dial still move locally.
      const rise = x => .32 * (1 - Math.sqrt(1 - (Math.sin(RING.half) * x / 4.48) ** 2)) / (1 - Math.cos(RING.half)) - .24;
      function mount(x) {
        const pad = new T.Group();
        pad.position.set(x, rise(x), 0);
        pad.rotation.z = Math.atan((rise(x + .01) - rise(x - .01)) / .02);
        root.add(pad);
        return pad;
      }
      function block(pad, w, h, d, y = 0) {
        const m = new T.Mesh(new T.BoxGeometry(w, h, d), polished);
        m.position.y = y;
        pad.add(m);
      }
      function face(pad, w, d, y, code) {
        const m = new T.Mesh(new T.PlaneGeometry(w, d), surface(code, {}, { transparent: false }));
        m.rotation.x = -Math.PI / 2;
        m.position.y = y;
        pad.add(m);
      }
      for (const [w, h, depth, y, material] of [[8.9, .12, 1.36, -.1, gunmetal], [8.96, .035, 1.42, -.17, polished]]) {
        const shell = new T.BoxGeometry(w, h, depth, 48);
        const points = shell.attributes.position;
        for (let i = 0; i < points.count; i++) points.setY(i, points.getY(i) + y + rise(points.getX(i)));
        shell.computeVertexNormals();
        root.add(new T.Mesh(shell, material));
      }
      const rail = z => Array.from({ length: 49 }, (_, i) => {
        const x = (i - 24) * 4.4 / 24;
        return [x, rise(x) - .03, z];
      });
      root.add(wires([...curve(rail(.67), LIGHT.mint, .02, .5, 48), ...curve(rail(-.67), LIGHT.mint, .012, .5, 48)]));
      // Fingerprint pad
      const scan = mount(-3.7);
      block(scan, 1.16, .1, 1.06); face(scan, 1.0, .9, .056, /* glsl */ `
        void main(){ vec2 p=(vUv-.5)*vec2(1.,1.15); p.y+=.05; float r=length(p*vec2(1.25,.9)), a=atan(p.y,p.x);
          float w=r*30.+1.1*sin(a*2.+r*9.)+noise(vec3(p*9.,1.))*1.6; float ridge=smoothstep(.25,.6,abs(sin(w*1.9)))*(1.-smoothstep(.36,.47,r));
          float line=exp(-abs(vUv.y-fract(uTime*.22))*60.); gl_FragColor=vec4(vec3(.004,.03,.022)+vec3(.14,1.,.58)*(ridge*.62+line*.7),1.); }`);
      // Two keypads
      const caps = [], cap = new T.BoxGeometry(.24, .1, .22);
      for (const cx of [-2.36, 2.36]) {
        const pad = mount(cx);
        block(pad, 1.06, .07, 1.0, -.02);
        for (let i = 0; i < 9; i++) {
          const key = new T.Mesh(cap, new T.MeshStandardMaterial({ color: "#121a18", metalness: .5, roughness: .38, emissive: rgb(LIGHT.mint), emissiveIntensity: .04 }));
          key.position.set((i % 3 - 1) * .31, .06, (Math.floor(i / 3) - 1) * .29);
          caps.push(key);
          pad.add(key, wires(edges(cap).filter(([a, b]) => a[1] > 0 && b[1] > 0).map(([a, b]) => [a.map((v, k) => v + key.position.getComponent(k)), b.map((v, k) => v + key.position.getComponent(k)), LIGHT.mint, .008])));
        }
      }
      // Ridge line and sound wave under glass
      const scope = mount(-.98);
      block(scope, 1.5, .08, 1.06); face(scope, 1.36, .92, .046, /* glsl */ `
        void main(){ vec3 c=vec3(.003,.03,.022); vec2 g=abs(fract(vUv*vec2(10.,6.))-.5); c+=vec3(.1,.8,.46)*smoothstep(.46,.5,max(g.x,g.y))*.13;
          for(int i=0;i<5;i++){ float k=float(i), y=.12+k*.13+.3*pow(fbm(vec3(vUv.x*4.+uTime*.12*(1.+k*.2),k*3.1,0.)),1.6)*(1.-abs(vUv.x-.5)); float d=vUv.y-y;
            c=mix(c,vec3(.0,.05,.03),step(d,0.)*.5); c+=vec3(.16,1.,.6)*exp(-abs(d)*85.)*(1.1-k*.16); } gl_FragColor=vec4(c,1.); }`);
      const meter = mount(3.68);
      block(meter, 1.2, .08, 1.06); face(meter, 1.06, .92, .046, /* glsl */ `
        void main(){ float x=(vUv.x-.5)*2., b=floor(vUv.x*34.), h=(.08+.72*fbm(vec3(b*.43,uTime*.9,2.)))*(1.-x*x*.75); float on=step(abs(vUv.y-.5)*2.,h)*step(.22,fract(vUv.x*34.));
          gl_FragColor=vec4(vec3(.003,.03,.022)+mix(vec3(.12,1.,.56),vec3(1.,.6,.22),smoothstep(.45,.75,h))*on*.8,1.); }`);
      // Dial
      const dial = new T.Group();
      dial.add(band(0, .4, .2, polished, .04), studs(40, .41, [.03, .16, .03], gunmetal), band(0, .26, .28, gunmetal, .03));
      dial.add(wires([[[0, .16, .05], [0, .16, .23], LIGHT.amber, .035]]), flares([[[0, .17, .23], LIGHT.amber, .16]]));
      dial.position.y = .06;
      mount(.72).add(dial, wires(Array.from({ length: 25 }, (_, i) => { const a = -2.3 + 4.6 * i / 24; return [[Math.sin(a) * .46, -.02, Math.cos(a + Math.PI) * -.46], [Math.sin(a) * .54, -.02, Math.cos(a + Math.PI) * -.54], i > 18 ? LIGHT.amber : LIGHT.mint, .012]; })));
      return { root, eye: [0, 3.1, 5.2], look: [0, -.06, .06], fov: 12, wide: 4.7, update(t) {
        dial.rotation.y = .9 * Math.sin(t * .24);
        caps.forEach((k, i) => { k.material.emissiveIntensity = .04 + .55 * Math.pow(Math.max(0, Math.sin(t * .9 + i * 1.9)), 14); });
      } };
    },
  };

  // Light for the metal: strip lamps in a dark room, turned into reflections.
  let reflections = null;
  function light(scene, renderer, strength = .8) {
    if (!reflections) {
      const studio = new T.Scene();
      studio.background = new T.Color("#020605");
      const strip = (color, power, w, h, x, y, z) => {
        const m = new T.Mesh(new T.PlaneGeometry(w, h), new T.MeshBasicMaterial({ color: new T.Color(color).multiplyScalar(power), side: T.DoubleSide }));
        m.position.set(x, y, z); m.lookAt(0, 0, 0); studio.add(m);
      };
      strip("#dffff2", 9, 5, .7, -2, 5, 3); strip("#6bffbf", 7, .6, 5, -5, 1, 1.5); strip("#bafff0", 6, .5, 4, 5, 1.5, 2);
      strip("#ffb267", 5, 2.4, .5, 3.4, -3.4, 2.4); strip("#39e79c", 3, 6, 1.6, 0, -5, 0); strip("#e8fff7", 5, 3, .35, 1.5, 2.2, -5);
      const pmrem = new T.PMREMGenerator(renderer);
      reflections = pmrem.fromScene(studio, .03).texture;
      pmrem.dispose();
      studio.traverse(o => { o.geometry?.dispose(); o.material?.dispose(); });
    }
    scene.environment = reflections;
    scene.environmentIntensity = strength;
    const key = new T.DirectionalLight("#e9fff6", 2.2), back = new T.DirectionalLight("#46ffa8", 1.6);
    key.position.set(-2, 4, 3); back.position.set(2, 1, -3);
    scene.add(key, back);
  }

  const made = new Map();
  function piece(kind, renderer) {
    if (!made.has(kind)) {
      const item = makers[kind](), scene = new T.Scene();
      scene.add(item.root);
      light(scene, renderer, kind === "deck" ? .34 : .8);
      const camera = new T.PerspectiveCamera(item.fov, 1, .1, 40);
      camera.position.set(...item.eye);
      camera.lookAt(...item.look);
      made.set(kind, { ...item, scene, camera });
    }
    return made.get(kind);
  }

  // ---- Ring and console ---------------------------------------------------
  const flat = new T.OrthographicCamera(-1, 1, 1, -1, 0, 1), quad = new T.PlaneGeometry(2, 2);
  const chrome = new T.ShaderMaterial({
    transparent: true, depthTest: false, depthWrite: false, blending: T.CustomBlending, blendSrc: T.OneFactor, blendDst: T.OneMinusSrcAlphaFactor,
    uniforms: {
      uTime: clock, uAmber: tint, uSize: { value: new T.Vector2() }, uBands: { value: Array.from({ length: 3 }, () => new T.Vector4()) },
      uShape: { value: Array.from({ length: 3 }, () => new T.Vector4()) }, uBody: { value: new T.Vector4() }, uRim: { value: new T.Vector4() },
    },
    vertexShader: "varying vec2 vUv; void main(){ vUv=uv; gl_Position=vec4(position.xy,0.,1.); }",
    fragmentShader: /* glsl */ `
      varying vec2 vUv; uniform float uTime,uAmber; uniform vec2 uSize; uniform vec4 uBands[3],uShape[3],uRim,uBody; ${NOISE}
      // A band is the near wall of a turned cylinder: centre, radius, drop, height.
      // Its shape is the half angle, the number of keys, the lit key and its sag.
      vec4 wall(vec2 p,vec4 b,vec4 s){
        if(b.w<1.) return vec4(0.);
        float x=(p.x-b.x)/b.y; if(abs(x)>=sin(s.x)+.012) return vec4(0.);
        float turn=asin(clamp(x,-1.,1.)), deep=cos(turn), top=b.z+s.w*(deep-cos(s.x))/(1.-cos(s.x)), h=b.w;
        float v=(p.y-top)/h; if(v<-.16||v>1.2) return vec4(0.);
        float ends=1.-smoothstep(s.x-.006,s.x,abs(turn));
        float inside=smoothstep(0.,1.2/h,v)*smoothstep(0.,1.2/h,1.-v)*ends;
        float key=(turn/s.x*.5+.5)*s.y, id=floor(key), at=abs(fract(key)-.5)*2.;
        float px=s.y/(2.*s.x*b.y*max(deep,.2)), gap=1.-smoothstep(px*2.,px*4.5,1.-at);
        // Brushed along the turn, lit by a soft key, a rim lamp and the floor.
        float brush=noise(vec3(turn*9.,v*h*2.3,1.))*.5+noise(vec3(turn*36.,v*h*5.,7.))*.5;
        vec3 n=normalize(vec3(x,(.5-v)*.36,deep));
        float key1=pow(max(0.,1.-abs(turn+.34)*1.35),3.), key2=pow(max(0.,1.-abs(turn-.62)*2.6),3.), roll=exp(-pow((v-.2)*3.4,2.));
        vec3 metal=vec3(.012,.02,.018)+vec3(.062,.088,.078)*(.35+.65*brush)*(.24+.9*deep*deep)*(.34+.66*roll);
        metal+=vec3(.5,.72,.63)*(key1*.15+key2*.075)*roll*(.7+.5*brush);
        metal*=mix(1.,.32,smoothstep(.55,1.,v))*mix(.6,1.,smoothstep(0.,.14,v));
        float lit=step(abs(id-s.z),.5);
        vec3 ink=mix(vec3(.15,1.,.58),vec3(1.,.6,.22),uAmber);
        float well=smoothstep(0.,.55,v)*(1.-smoothstep(.9,1.,v));
        metal=mix(metal,metal*.6+ink*(.07+.2*well+.05*sin(p.y*2.4)),lit*.95);
        metal*=1.-gap*.85; metal+=ink*gap*.0;
        float lipTop=exp(-abs(v)*h*.95), lipLow=exp(-abs(v-1.)*h*1.05), under=exp(-max(0.,v-.93)*h*.4)*step(.93,v);
        vec3 c=metal*inside+ends*(vec3(.62,.86,.77)*exp(-abs(v-.045)*h*1.1)*.34*(.3+key1+key2*.6)+ink*(lipTop*(.34+.5*key1)+lipLow*(.4+lit*2.2)));
        c+=ink*lit*ends*under*.4;
        // Rivets where the keys meet.
        vec2 q=vec2((1.-at)/px,(abs(v-.5)-.36)*h); float rivet=1.-smoothstep(1.6,2.4,length(q-vec2(6.,0.)));
        c=mix(c,vec3(.4,.5,.46)*(.6+.5*key1),rivet*.6*inside);
        return vec4(c,inside*.94);
      }
      void main(){
        vec2 p=vec2(vUv.x,1.-vUv.y)*uSize; vec4 o=vec4(0.);
        // Only the edges of the clear shell catch light. Taper the reflection
        // between the full-width crown and the smaller projector collar.
        vec3 mint=vec3(.15,1.,.58);
        if(uBody.w>0. && p.y>uRim.z && p.y<uBody.x){
          float span=max(1.,uBody.x-uRim.z);
          float t=(p.y-uRim.z)/span;
          float r=mix(uRim.y,uBody.y,smoothstep(0.,1.,t));
          float dx=r-abs(p.x-uRim.x);
          float rail=exp(-abs(dx-1.2)*1.3);
          float contact=exp(-min(t,1.-t)*11.);
          float edge=smoothstep(0.,3.,dx)*(1.-smoothstep(3.,34.,dx));
          float fade=smoothstep(0.,16.,min(p.y-uRim.z,uBody.x-p.y));
          o.rgb+=mint*fade*(rail*(.090+.19*contact)+edge*(.006+.02*contact));
          // The rear of the console is seen through the projection glass.
          float x=abs(p.x-uRim.x)/uBody.y;
          if(x<1.){
            float y=uBody.x-uBody.z*sqrt(1.-x*x);
            float d=abs(p.y-y);
            // The return joins the rails under the last row of controls.
            // Keep its centre quieter than the outer contacts.
            float joinLight=.46+.54*smoothstep(.38,1.,x);
            o.rgb+=mint*(exp(-d*1.4)*.19+exp(-d*.25)*.023)*joinLight;
          }
        }
        // A paired return arc ties the room and account plates to the crown.
        if(uRim.w>0.){
          float x=abs(p.x-uRim.x)/uRim.y;
          if(x<1.){
            float y=uRim.z-uRim.w*sqrt(1.-x*x);
            float d=abs(p.y-y), a=1.-smoothstep(.65,1.,x);
            float ticks=step(.8,cos(x*uRim.y*.98))*(1.-smoothstep(.18,.38,x));
            o.rgb+=mint*(exp(-d*1.45)*.20+exp(-d*.27)*.02)*a;
            o.rgb+=vec3(.45,.82,.65)*exp(-abs(p.y-y-4.)*.86)*.075*a;
            o.rgb+=mint*ticks*.10*(1.-smoothstep(1.,3.,abs(p.y-y+5.)));
          }
        }
        for(int i=0;i<3;i++){ vec4 b=wall(p,uBands[i],uShape[i]); o=vec4(b.rgb+o.rgb*(1.-b.a),b.a+o.a*(1.-b.a)); }
        gl_FragColor=o;
      }`,
  });
  const chromeScene = new T.Scene();
  chromeScene.add(new T.Mesh(quad, chrome));

  // ---- Bloom and laying it over the frame ---------------------------------
  const target = (options = {}) => new T.WebGLRenderTarget(8, 8, { type: T.HalfFloatType, depthBuffer: false, ...options });
  const sharp = target({ depthBuffer: true, samples: 4 }), near = [target(), target()], wide = [target(), target()];
  const pass = (fragmentShader, uniforms, options = {}) => new T.ShaderMaterial({
    uniforms, vertexShader: "varying vec2 vUv; void main(){ vUv=uv; gl_Position=vec4(position.xy,0.,1.); }",
    fragmentShader: "varying vec2 vUv;" + fragmentShader, depthTest: false, depthWrite: false, ...options,
  });
  const blur = pass(/* glsl */ `
    uniform sampler2D uMap; uniform vec2 uStep;
    vec3 tap(float i){ return texture2D(uMap,vUv+uStep*i).rgb; }
    void main(){ gl_FragColor=vec4(tap(0.)*.2042+(tap(1.41)+tap(-1.41))*.3036*.5*1.66+(tap(3.29)+tap(-3.29))*.0716*2.1,1.); }`,
  { uMap: { value: null }, uStep: { value: new T.Vector2() } });
  // Shrink by averaging first, or thin bright lines shimmer in the glow.
  const shrink = pass(/* glsl */ `
    uniform sampler2D uMap; uniform vec2 uStep; uniform float uFloor;
    void main(){ vec3 s=vec3(0.); for(int y=0;y<3;y++) for(int x=0;x<3;x++){ vec3 c=min(texture2D(uMap,vUv+uStep*(vec2(x,y)-1.)).rgb,vec3(5.)); s+=c*smoothstep(uFloor,uFloor*2.+.0001,max(c.r,max(c.g,c.b))+.0001); }
      gl_FragColor=vec4(s/9.,1.); }`, { uMap: { value: null }, uStep: { value: new T.Vector2() }, uFloor: { value: 0 } });
  const lay = pass(/* glsl */ `
    uniform sampler2D uMap,uNear,uWide; uniform float uPhase,uTime; uniform vec2 uSize; uniform vec4 uShade;
    vec3 film(vec3 x){ return clamp((x*(2.51*x+.03))/(x*(2.43*x+.59)+.14),0.,1.); }
    void main(){
      float rise=smoothstep(0.,1.,uPhase), edge=rise*1.16-.06, shown=1.-smoothstep(edge-.05,edge,vUv.y);
      vec4 c=texture2D(uMap,vUv); vec3 near=texture2D(uNear,vUv).rgb, far=texture2D(uWide,vUv).rgb;
      vec2 px=vUv*uSize, q=(vec2(px.x,uSize.y-px.y)-uShade.xy)/uShade.zw; float shade=.62*(1.-smoothstep(.55,1.12,length(q)));
      vec2 rim=smoothstep(vec2(0.),vec2(52.),min(px,uSize-px)); vec3 light=c.rgb+(near*.5+far*.42)*rim.x*rim.y;
      light*=.965+.035*sin(px.y*2.1); light*=.985+.015*sin(uTime*31.);
      float front=exp(-abs(vUv.y-edge)*90.)*step(.02,rise)*(1.-smoothstep(.85,1.,rise));
      vec3 o=pow(film(light*.92),vec3(1./2.2));
      float a=max(c.a,shade);
      gl_FragColor=vec4(o*shown+vec3(.3,1.,.7)*front*.6,a*shown);
    }`, { uMap: { value: sharp.texture }, uNear: { value: near[0].texture }, uWide: { value: wide[0].texture }, uPhase: { value: 0 }, uTime: clock, uSize: { value: new T.Vector2() }, uShade: { value: new T.Vector4() } },
  { transparent: true, blending: T.CustomBlending, blendSrc: T.OneFactor, blendDst: T.OneMinusSrcAlphaFactor });
  const screenScene = new T.Scene(), screenQuad = new T.Mesh(quad, lay);
  screenQuad.frustumCulled = false;
  screenScene.add(screenQuad);
  const still = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)");
  const PAD = 56; // room for the glow to fade out before the picture ends

  function draw(renderer, material, into) {
    screenQuad.material = material;
    renderer.setRenderTarget(into);
    renderer.render(screenScene, flat);
  }

  return {
    /** Draws the hologram for the open screen. `frame` is the panel's element. */
    render(renderer, frame, { now, phase, amber }) {
      const box = frame.getBoundingClientRect();
      if (box.width < 40 || box.height < 40) return;
      const width = Math.round(box.width) + 2 * PAD, height = Math.round(box.height) + 2 * PAD;
      const ratio = Math.min(renderer.getPixelRatio(), width > 600 ? 1.5 : 2);
      const w = Math.round(width * ratio), h = Math.round(height * ratio);
      if (sharp.width !== w || sharp.height !== h) {
        sharp.setSize(w, h);
        for (const t of near) t.setSize(Math.ceil(w / 3), Math.ceil(h / 3));
        for (const t of wide) t.setSize(Math.ceil(w / 9), Math.ceil(h / 9));
      }
      clock.value = still?.matches ? 12 : now;
      tint.value += ((amber ? 1 : 0) - tint.value) * .12;

      const before = { target: renderer.getRenderTarget(), auto: renderer.autoClear, alpha: renderer.getClearAlpha(), color: renderer.getClearColor(new T.Color()) };
      renderer.autoClear = false;
      renderer.setClearColor(0, 0);
      renderer.setRenderTarget(sharp);
      sharp.viewport.set(0, 0, w, h);
      renderer.setRenderTarget(sharp);
      renderer.clear();

      // 3D pieces take the box of the element that names them.
      const appBounds = frame.querySelector(".oh-work").getBoundingClientRect();
      for (const element of frame.querySelectorAll("[data-holo]")) {
        const kind = element.dataset.holo;
        if (!makers[kind]) continue;
        const r = element.getBoundingClientRect();
        if (r.width < 24 || r.height < 24) continue;
        // The stage follows a scrolled Home/Map, but its pixels belong to
        // the scrollport. Keep the original viewport and camera for the pins.
        const clip = element.closest(".op-content")?.getBoundingClientRect() || appBounds;
        if (r.bottom <= clip.top || r.top >= clip.bottom) continue;
        const item = piece(kind, renderer), wideness = r.width / r.height;
        item.camera.aspect = wideness;
        // Fit the piece to whichever side is tight.
        const tan = Math.tan(item.fov * Math.PI / 360), need = item.wide ? item.wide / Math.hypot(...item.eye) : tan * (item.fit ?? 1.2);
        item.camera.fov = 2 * Math.atan(item.wide ? need / wideness : Math.max(tan, need / wideness)) * 180 / Math.PI;
        item.camera.updateProjectionMatrix();
        item.update(clock.value, element.holo || {});
        const x = (r.left - box.left + PAD) * ratio, y = h - (r.bottom - box.top + PAD) * ratio;
        sharp.viewport.set(x, y, r.width * ratio, r.height * ratio);
        wireMaterial.uniforms.uView.value.set(r.width * ratio, r.height * ratio);
        flareMaterial.uniforms.uHeight.value = r.height * ratio / Math.tan(item.camera.fov * Math.PI / 360) * .5;
        // Match the DOM scrollport and the narrowest part of the glass.
        const left = Math.max(clip.left, appBounds.left), right = Math.min(clip.right, appBounds.right);
        const top = Math.max(clip.top, appBounds.top), bottom = Math.min(clip.bottom, appBounds.bottom);
        if (right <= left || bottom <= top) continue;
        sharp.scissor.set((left - box.left + PAD) * ratio, h - (bottom - box.top + PAD) * ratio,
          (right - left) * ratio, (bottom - top) * ratio);
        sharp.scissorTest = true;
        renderer.setRenderTarget(sharp);
        renderer.render(item.scene, item.camera);
      }
      sharp.scissorTest = false;
      sharp.viewport.set(0, 0, w, h);

      // The ring and console are cut to the HTML keys that lie on them.
      const u = chrome.uniforms;
      u.uSize.value.set(width, height);
      u.uBands.value.forEach(b => b.set(0, 0, 0, 0));
      u.uRim.value.set(0, 0, 0, 0);
      u.uBody.value.set(0, 0, 0, 0);
      [...frame.querySelectorAll("[data-ring]")].slice(0, 3).forEach((element, i) => {
        const r = element.getBoundingClientRect(), keys = element.children.length, lit = [...element.children].findIndex(k => k.getAttribute("aria-current") === "page");
        if (r.height < 1 || r.width < 1) return;
        const sag = Number(element.dataset.sag), top = r.top - box.top + PAD;
        u.uBands.value[i].set(r.left - box.left + PAD + r.width / 2, r.width / 2 / Math.sin(RING.half), top, r.height - sag);
        u.uShape.value[i].set(RING.half, keys, lit, sag);
        if (element.dataset.ring === "base") u.uBody.value.set(top + 1, r.width / 2, sag * .57, 1);
        if (element.dataset.ring === "top") u.uRim.value.set(r.left - box.left + PAD + r.width / 2, r.width / 2, top + 2, sag + 6);
      });
      renderer.setRenderTarget(sharp);
      renderer.render(chromeScene, flat);

      const smear = (from, [a, b], floor, turns) => {
        shrink.uniforms.uMap.value = from.texture;
        shrink.uniforms.uStep.value.set(1 / (3 * a.width), 1 / (3 * a.height));
        shrink.uniforms.uFloor.value = floor;
        draw(renderer, shrink, a);
        const u = blur.uniforms;
        for (let i = 0; i < turns; i++) {
          u.uMap.value = a.texture; u.uStep.value.set((1 + i) / a.width, 0); draw(renderer, blur, b);
          u.uMap.value = b.texture; u.uStep.value.set(0, (1 + i) / a.height); draw(renderer, blur, a);
        }
      };
      smear(sharp, near, .3, 1);
      smear(near[0], wide, 0, 2);

      const v = lay.uniforms;
      v.uPhase.value = phase;
      v.uSize.value.set(width, height);
      v.uShade.value.set(width / 2, height * .52, box.width * .56, box.height * .56);
      const size = renderer.getSize(new T.Vector2()), port = renderer.getViewport(new T.Vector4());
      renderer.setRenderTarget(before.target);
      renderer.setViewport(box.left - PAD, size.y - box.bottom - PAD, width, height);
      screenQuad.material = lay;
      renderer.render(screenScene, flat);
      renderer.setViewport(port);
      renderer.autoClear = before.auto;
      renderer.setClearColor(before.color, before.alpha);
    },
    /** The studio lamps, also used on the handheld phone. */
    light,
  };
}
