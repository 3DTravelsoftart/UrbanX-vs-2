import { useState, useEffect, useRef, useCallback } from "react";

const OVERPASS = "https://overpass-api.de/api/interpreter";
const CORS     = "https://corsproxy.io/?";
const COLORS   = ["#2288ff","#22cc88","#ff9922","#ff4488"];

// ── Geo utils ──────────────────────────────────────────────────────────────
function toXZ(lat, lon, oLat, oLon) {
  const R = 6371000;
  return [
    (lon - oLon) * (Math.PI / 180) * R * Math.cos(oLat * Math.PI / 180),
    -(lat - oLat) * (Math.PI / 180) * R,
  ];
}
function polyArea(coords) {
  if (!coords || coords.length < 3) return 0;
  const R = 6371000; let a = 0;
  for (let i = 0; i < coords.length; i++) {
    const [lo1, la1] = coords[i];
    const [lo2, la2] = coords[(i + 1) % coords.length];
    a += (lo1 * Math.PI / 180) * R * Math.cos(la1 * Math.PI / 180) * (la2 * Math.PI / 180) * R
       - (lo2 * Math.PI / 180) * R * Math.cos(la2 * Math.PI / 180) * (la1 * Math.PI / 180) * R;
  }
  return Math.abs(a / 2);
}
function shrink(coords, m) {
  if (!coords || coords.length < 3) return coords || [];
  const cx = coords.reduce((s, c) => s + c[0], 0) / coords.length;
  const cy = coords.reduce((s, c) => s + c[1], 0) / coords.length;
  const d  = m / 111320;
  return coords.map(([x, y]) => {
    const dx = x - cx, dy = y - cy, dist = Math.sqrt(dx*dx + dy*dy);
    if (!dist) return [x, y];
    const sc = Math.max(0, (dist - d) / dist);
    return [cx + dx * sc, cy + dy * sc];
  });
}
function ctr(coords) {
  if (!coords || !coords.length) return { lon: 25, lat: 45 };
  return {
    lon: coords.reduce((s,c) => s + c[0], 0) / coords.length,
    lat: coords.reduce((s,c) => s + c[1], 0) / coords.length,
  };
}
async function geocode(q) {
  try {
    const url = `https://nominatim.openstreetmap.org/search?format=json&q=${encodeURIComponent(q)}&limit=3&countrycodes=ro`;
    return await (await fetch(CORS + encodeURIComponent(url))).json();
  } catch { return []; }
}
async function revgeo(lat, lon) {
  try {
    const url = `https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lon}`;
    return await (await fetch(CORS + encodeURIComponent(url))).json();
  } catch { return {}; }
}
function loadScript(src) {
  return new Promise((res, rej) => {
    if (document.querySelector(`script[src="${src}"]`)) { res(); return; }
    const s = document.createElement("script");
    s.src = src; s.onload = res; s.onerror = rej;
    document.head.appendChild(s);
  });
}

// ── Fullscreen 3D ──────────────────────────────────────────────────────────
function Viewer3D({ parcels, neighbors, retragere, POT, CUT, onClose }) {
  const mountRef = useRef(null);
  const frameRef = useRef(null);
  const drag     = useRef(false);
  const last     = useRef({ x: 0, y: 0 });
  const sph      = useRef({ theta: 0.5, phi: 0.9, r: 180 });
  const focus    = useRef({ x: 0, z: 0, h: 9 });

  useEffect(() => {
    const T = window.THREE;
    if (!T || !mountRef.current) return;
    const el = mountRef.current;
    const W  = el.clientWidth  || window.innerWidth;
    const H  = el.clientHeight || window.innerHeight - 56;

    // ── Scene ──────────────────────────────────────────────────────────────
    const scene = new T.Scene();
    
    

    const cam  = new T.PerspectiveCamera(50, W / H, 0.5, 2000);
    const rend = new T.WebGLRenderer({ antialias: true });
    rend.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    rend.setSize(W, H);
    rend.shadowMap.enabled = true;
    el.appendChild(rend.domElement);

    // ── Lights ─────────────────────────────────────────────────────────────
    scene.background = new T.Color(0x1e2a38); scene.fog = new T.Fog(0x1e2a38, 400, 900); scene.add(new T.AmbientLight(0xffffff, 1.6));
    const sun = new T.DirectionalLight(0xffffff, 2.0);
    sun.position.set(200, 400, 150);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    sun.shadow.camera.left   = -300;
    sun.shadow.camera.right  =  300;
    sun.shadow.camera.top    =  300;
    sun.shadow.camera.bottom = -300;
    sun.shadow.camera.far    =  900;
    scene.add(sun);
    const fill = new T.DirectionalLight(0xaaccee, 0.7);
    fill.position.set(-150, 120, -100);
    scene.add(fill);

    // ── Ground ─────────────────────────────────────────────────────────────
    const gnd = new T.Mesh(
      new T.PlaneGeometry(2000, 2000),
      new T.MeshLambertMaterial({ color: 0x1a2535 })
    );
    gnd.rotation.x = -Math.PI / 2;
    gnd.receiveShadow = true;
    scene.add(gnd);
    // grid
    for (let i = -400; i <= 400; i += 20) {
      const isMajor = i % 60 === 0; const matCol = isMajor ? 0x4a6688 : 0x2e4055; const mat = new T.LineBasicMaterial({ color: matCol, transparent: true, opacity: isMajor ? 1.0 : 0.65 });
      scene.add(new T.Line(new T.BufferGeometry().setFromPoints([new T.Vector3(i,.1,-400), new T.Vector3(i,.1,400)]), mat));
      scene.add(new T.Line(new T.BufferGeometry().setFromPoints([new T.Vector3(-400,.1,i), new T.Vector3(400,.1,i)]), mat));
    }

    // ── Origin ─────────────────────────────────────────────────────────────
    const allC   = parcels.flatMap(p => p.coords || []);
    if (!allC.length) { rend.render(scene, cam); return; }
    const origin = ctr(allC);

    // ── Core building function ──────────────────────────────────────────────
    // IMPORTANT: Use depth = actual height, NO post-scale.
    // Shape is in XZ plane (lon→X, lat→Z), then rotateX(-90°) lifts it up.
    function buildingMesh(coords, height, color, proposed) {
      if (!coords || coords.length < 3 || height <= 0) return null;

      // Convert lon/lat → XZ metres relative to origin
      const pts2D = coords.map(([lo, la]) => toXZ(la, lo, origin.lat, origin.lon));

      // Build a Three.js Shape in the XZ plane (we treat X→x, Z→y for Shape)
      const shape = new T.Shape();
      shape.moveTo(pts2D[0][0], pts2D[0][1]);
      for (let i = 1; i < pts2D.length; i++) shape.lineTo(pts2D[i][0], pts2D[i][1]);
      shape.closePath();

      // Extrude UP with the correct height
      const geo = new T.ExtrudeGeometry(shape, {
        depth: height,
        bevelEnabled: false,
      });
      // Rotate so the extrusion goes up (Y axis) instead of along Z
      geo.rotateX(-Math.PI / 2);

      const mat = proposed
        ? new T.MeshPhongMaterial({
            color: new T.Color(color),
            shininess: 90,
            specular: new T.Color(0x4488ff),
            emissive: new T.Color(0x0a1a44),
            emissiveIntensity: 0.4,
          })
        : new T.MeshLambertMaterial({
            color: new T.Color(color),   // white/light gray — pure Lambert so color shows
          });

      const mesh = new T.Mesh(geo, mat);
      mesh.castShadow    = true;
      mesh.receiveShadow = true;
      return { mesh, geo, pts2D };
    }

    function addEdges(geo, color, opacity) {
      const edges = new T.LineSegments(
        new T.EdgesGeometry(geo),
        new T.LineBasicMaterial({ color, transparent: true, opacity })
      );
      scene.add(edges);
    }

    function addFloorLines(pts2D, height, color, opacity) {
      const floors = Math.max(1, Math.floor(height / 3));
      for (let f = 1; f < floors; f++) {
        const y = f * 3;
        for (let i = 0; i < pts2D.length - 1; i++) {
          const [ax, az] = pts2D[i], [bx, bz] = pts2D[i + 1];
          scene.add(new T.Line(
            new T.BufferGeometry().setFromPoints([new T.Vector3(ax, y, az), new T.Vector3(bx, y, bz)]),
            new T.LineBasicMaterial({ color, transparent: true, opacity })
          ));
        }
      }
    }

    function addFlatFill(coords, color, opacity, yOff = 0.2) {
      if (!coords || coords.length < 3) return;
      const pts2D = coords.map(([lo, la]) => toXZ(la, lo, origin.lat, origin.lon));
      const shape = new T.Shape();
      shape.moveTo(pts2D[0][0], pts2D[0][1]);
      pts2D.slice(1).forEach(p => shape.lineTo(p[0], p[1]));
      shape.closePath();
      const geo = new T.ShapeGeometry(shape);
      geo.rotateX(-Math.PI / 2);
      geo.translate(0, yOff, 0);
      scene.add(new T.Mesh(geo, new T.MeshBasicMaterial({
        color: new T.Color(color), transparent: true, opacity, side: T.DoubleSide, depthWrite: false,
      })));
    }

    function addOutline(coords, color, yOff = 0.3) {
      if (!coords || coords.length < 2) return;
      const pts2D = coords.map(([lo, la]) => toXZ(la, lo, origin.lat, origin.lon));
      pts2D.push(pts2D[0]);
      scene.add(new T.Line(
        new T.BufferGeometry().setFromPoints(pts2D.map(([x, z]) => new T.Vector3(x, yOff, z))),
        new T.LineBasicMaterial({ color: new T.Color(color), linewidth: 2 })
      ));
    }

    function addLabel(line1, line2, x, yTop, z, borderHex) {
      const lc = document.createElement("canvas");
      lc.width = 420; lc.height = 96;
      const ctx = lc.getContext("2d");
      ctx.fillStyle = "rgba(4,10,22,0.93)";
      ctx.beginPath(); ctx.roundRect(0, 0, 420, 96, 12); ctx.fill();
      ctx.strokeStyle = borderHex; ctx.lineWidth = 2.5;
      ctx.beginPath(); ctx.roundRect(1, 1, 418, 94, 11); ctx.stroke();
      ctx.fillStyle = borderHex; ctx.font = "bold 22px Arial"; ctx.textAlign = "center";
      ctx.fillText(line1, 210, 36);
      ctx.fillStyle = "#88aabb"; ctx.font = "15px Arial";
      ctx.fillText(line2, 210, 64);
      const tex = new T.CanvasTexture(lc);
      const lbl = new T.Mesh(
        new T.PlaneGeometry(30, 7),
        new T.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false, side: T.DoubleSide })
      );
      lbl.position.set(x, yTop + 5, z);
      lbl.userData.isLabel = true;
      scene.add(lbl);
    }

    // ── Draw neighbor buildings ─────────────────────────────────────────────
    const neighborPalette = [0xffffff, 0xeeeeee, 0xe0e8f0, 0xf0f0f0, 0xdde8f0];
    let seed = 42;
    const rng = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 0x100000000; };

    console.log("Drawing", neighbors.length, "neighbor buildings");

    // addSmallLabel: compact label above each neighbor building
    function addNeighborLabel(cx, cz, h, levels, type) {
      try {
        const lc = document.createElement("canvas");
        lc.width = 200; lc.height = 52;
        const ctx = lc.getContext("2d");
        ctx.fillStyle = "rgba(8,16,30,0.82)";
        ctx.beginPath(); ctx.roundRect(0,0,200,52,8); ctx.fill();
        ctx.strokeStyle = "#88aabb"; ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.roundRect(1,1,198,50,7); ctx.stroke();
        ctx.fillStyle = "#ddeeff"; ctx.font = "bold 18px Arial"; ctx.textAlign = "center";
        const lvlTxt = levels ? `P+${levels-1}` : `~${Math.round(h)}m`;
        ctx.fillText(lvlTxt, 100, 22);
        ctx.fillStyle = "#7799aa"; ctx.font = "12px Arial";
        ctx.fillText(`${Math.round(h)} m`, 100, 42);
        const tex = new T.CanvasTexture(lc);
        const lbl = new T.Mesh(
          new T.PlaneGeometry(10, 2.6),
          new T.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false, side: T.DoubleSide })
        );
        lbl.position.set(cx, h + 2.5, cz);
        lbl.userData.isLabel = true;
        scene.add(lbl);
      } catch(e) {}
    }

    neighbors.forEach((b, idx) => {
      if (!b.coords || b.coords.length < 3) return;
      const h   = Math.max(3, b.height);
      const col = neighborPalette[idx % neighborPalette.length];
      const result = buildingMesh(b.coords, h, col, false);
      if (!result) return;
      scene.add(result.mesh);
      addEdges(result.geo, 0x334455, 0.9);
      addFloorLines(result.pts2D, h, 0x556677, 0.7);

      // Height label above building
      const c2 = ctr(b.coords);
      const [lx, lz] = toXZ(c2.lat, c2.lon, origin.lat, origin.lon);
      addNeighborLabel(lx, lz, h, b.levels, b.type);
    });

    // ── Draw proposed buildings ─────────────────────────────────────────────
    const niveluri   = Math.max(1, Math.round(CUT / POT));
    const H_build    = niveluri * 3;
    const propColHex = ["#1166ff", "#00cc88", "#ff8800", "#ff2266"];
    const propCol3   = [0x1166ff,  0x00cc88,  0xff8800,  0xff2266];

    console.log("Drawing", parcels.length, "proposed buildings at H =", H_build);

    let fxSum = 0, fzSum = 0, fN = 0;

    parcels.forEach((p, i) => {
      if (!p.coords || p.coords.length < 3) return;
      const ret = shrink(p.coords, retragere);
      if (!ret || ret.length < 3) return;

      // Terrain highlight
      addFlatFill(p.coords, COLORS[i % 4], 0.18);
      addOutline(p.coords, COLORS[i % 4]);
      // Retragere line
      addFlatFill(ret, "#ffffff", 0.05, 0.35);
      addOutline(ret, "#ffffff", 0.35);

      // Proposed building
      const result = buildingMesh(ret, H_build, propCol3[i % 4], true);
      if (result) {
        scene.add(result.mesh);
        addEdges(result.geo, 0xffffff, 1.0);
        addFloorLines(result.pts2D, H_build, parseInt(COLORS[i % 4].slice(1), 16), 0.5);

        // Roof cap
        addFlatFill(ret, propColHex[i % 4], 0.85, H_build);
      }

      // Label
      const c2 = ctr(ret);
      const [lx, lz] = toXZ(c2.lat, c2.lon, origin.lat, origin.lon);
      fxSum += lx; fzSum += lz; fN++;

      addLabel(
        `Parcelă ${i + 1}  ·  P+${niveluri - 1}  ·  ${H_build} m`,
        `Arie: ${Math.round(polyArea(ret))} m²   ADC: ${Math.round(polyArea(ret) * POT) * niveluri} m²`,
        lx, H_build, lz, COLORS[i % 4]
      );
    });

    // Centre camera on proposed buildings
    if (fN > 0) {
      focus.current = { x: fxSum / fN, z: fzSum / fN, h: H_build };
      sph.current.r = 140;
    }

    // ── Camera controls ─────────────────────────────────────────────────────
    const updateCam = () => {
      const { theta, phi, r } = sph.current;
      const { x: fx, z: fz, h: fh } = focus.current;
      cam.position.set(
        fx + r * Math.sin(phi) * Math.sin(theta),
        r  * Math.cos(phi),
        fz + r * Math.sin(phi) * Math.cos(theta)
      );
      cam.lookAt(fx, fh * 0.35, fz);
    };
    updateCam();

    const onDown = e => { drag.current = true; last.current = { x: e.clientX, y: e.clientY }; };
    const onUp   = () => { drag.current = false; };
    const onMove = e => {
      if (!drag.current) return;
      sph.current.theta -= (e.clientX - last.current.x) * 0.007;
      sph.current.phi    = Math.max(0.08, Math.min(1.45, sph.current.phi + (e.clientY - last.current.y) * 0.007));
      last.current = { x: e.clientX, y: e.clientY };
      updateCam();
    };
    const onWheel = e => {
      sph.current.r = Math.max(20, Math.min(600, sph.current.r + e.deltaY * 0.3));
      updateCam();
      e.preventDefault();
    };
    const onTD = e => { if (e.touches.length === 1) { drag.current = true; last.current = { x: e.touches[0].clientX, y: e.touches[0].clientY }; } };
    const onTM = e => {
      if (!drag.current || e.touches.length !== 1) return;
      sph.current.theta -= (e.touches[0].clientX - last.current.x) * 0.007;
      sph.current.phi    = Math.max(0.08, Math.min(1.45, sph.current.phi + (e.touches[0].clientY - last.current.y) * 0.007));
      last.current = { x: e.touches[0].clientX, y: e.touches[0].clientY };
      updateCam();
    };

    const d = rend.domElement;
    d.addEventListener("mousedown", onDown);
    d.addEventListener("mouseup",   onUp);
    d.addEventListener("mousemove", onMove);
    d.addEventListener("wheel",     onWheel,  { passive: false });
    d.addEventListener("touchstart",onTD,     { passive: true });
    d.addEventListener("touchend",  onUp);
    d.addEventListener("touchmove", onTM,     { passive: true });

    const animate = () => {
      frameRef.current = requestAnimationFrame(animate);
      scene.children.forEach(o => { if (o.userData.isLabel) o.lookAt(cam.position); });
      rend.render(scene, cam);
    };
    animate();

    const onResize = () => {
      if (!mountRef.current) return;
      const nW = mountRef.current.clientWidth, nH = mountRef.current.clientHeight;
      if (nW > 0 && nH > 0) { cam.aspect = nW / nH; cam.updateProjectionMatrix(); rend.setSize(nW, nH); }
    };
    window.addEventListener("resize", onResize);

    return () => {
      cancelAnimationFrame(frameRef.current);
      window.removeEventListener("resize", onResize);
      d.removeEventListener("mousedown", onDown);
      d.removeEventListener("mouseup",   onUp);
      d.removeEventListener("mousemove", onMove);
      d.removeEventListener("wheel",     onWheel);
      d.removeEventListener("touchstart",onTD);
      d.removeEventListener("touchend",  onUp);
      d.removeEventListener("touchmove", onTM);
      try { rend.dispose(); if (mountRef.current && d.parentNode === mountRef.current) mountRef.current.removeChild(d); } catch(e) {}
    };
  }, [parcels, neighbors, retragere, POT, CUT]);

  const niveluri = Math.max(1, Math.round(CUT / POT));

  return (
    <div style={{ position:"fixed", inset:0, zIndex:1000, background:"#0a1422", display:"flex", flexDirection:"column" }}>
      {/* Top bar */}
      <div style={{ display:"flex", alignItems:"center", gap:14, padding:"10px 20px", background:"rgba(4,10,22,0.97)", borderBottom:"1px solid #1a3050", flexShrink:0, flexWrap:"wrap" }}>
        <div style={{ fontSize:17, fontWeight:"bold", color:"#2288ff", letterSpacing:3 }}>URBANX 3D</div>
        <div style={{ fontSize:13, color:"#6a9ab4" }}>
          {neighbors.length} clădiri OSM &nbsp;·&nbsp; {parcels.length} parcelă propusă &nbsp;·&nbsp; P+{niveluri-1} &nbsp;·&nbsp; {niveluri*3}m
        </div>
        <div style={{ flex:1 }}/>
        <div style={{ fontSize:12, color:"#3a6080", background:"rgba(0,0,0,.35)", border:"1px solid #1a3050", borderRadius:7, padding:"5px 12px" }}>
          🖱 Drag — rotire &nbsp;|&nbsp; Scroll — zoom
        </div>
        <button onClick={onClose} style={{ background:"rgba(180,30,30,.18)", border:"1px solid #cc3333", color:"#ff7777", borderRadius:8, padding:"7px 18px", cursor:"pointer", fontSize:13, fontFamily:"inherit", fontWeight:"bold" }}>
          ✕ Închide
        </button>
      </div>

      {/* Canvas */}
      <div ref={mountRef} style={{ flex:1, position:"relative" }}>
        {/* Legend */}
        <div style={{ position:"absolute", bottom:16, right:16, background:"rgba(4,10,22,.93)", border:"1px solid #1a3050", borderRadius:11, padding:"14px 18px", pointerEvents:"none" }}>
          <div style={{ fontSize:12, fontWeight:"bold", color:"#5a8aaa", letterSpacing:2, marginBottom:10 }}>LEGENDĂ</div>
          {[
            { c:"#1166ff", l:"Clădire propusă" },
            { c:"#ffffff", l:"Clădiri vecine OSM", b:"1px solid #aabbcc" },
            { c:"#2288ff",  l:"Contur parcelă",       op:0.6 },
            { c:"#ffffff",  l:"Linie retragere",      op:0.4 },
          ].map(({ c, l, op, b }) => (
            <div key={l} style={{ display:"flex", alignItems:"center", gap:9, marginBottom:7 }}>
              <div style={{ width:16, height:11, background:c, opacity:op||1, borderRadius:3, border:b||"none", flexShrink:0 }}/>
              <span style={{ fontSize:13, color:"#aac8e0" }}>{l}</span>
            </div>
          ))}
        </div>
        {/* Params */}
        <div style={{ position:"absolute", top:14, left:14, background:"rgba(4,10,22,.93)", border:"1px solid #1a3050", borderRadius:11, padding:"12px 16px", pointerEvents:"none" }}>
          <div style={{ fontSize:12, fontWeight:"bold", color:"#5a8aaa", letterSpacing:2, marginBottom:8 }}>PARAMETRI</div>
          {[
            ["POT",`${POT*100}%`],["CUT",CUT.toFixed(1)],
            ["Regim",`P+${niveluri-1}`],["Înălțime",`${niveluri*3} m`],["Retragere",`${retragere} m`],
          ].map(([l,v]) => (
            <div key={l} style={{ display:"flex", justifyContent:"space-between", gap:22, marginBottom:5 }}>
              <span style={{ fontSize:13, color:"#5a8aaa" }}>{l}</span>
              <span style={{ fontSize:13, color:"#44aaff", fontWeight:"bold" }}>{v}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

// ── Leaflet Map ────────────────────────────────────────────────────────────
function MapView({ parcels, onMapClick, leafletReady }) {
  const mapRef = useRef(null);
  const lmap   = useRef(null);
  const lyrs   = useRef([]);
  const cbRef  = useRef(onMapClick);
  useEffect(() => { cbRef.current = onMapClick; }, [onMapClick]);

  useEffect(() => {
    if (!leafletReady || !mapRef.current || lmap.current) return;
    const L = window.L;
    if (!L) return;
    lmap.current = L.map(mapRef.current, { center:[45.75,25.0], zoom:7 });
    L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom:19 }).addTo(lmap.current);
    lmap.current.on("click", e => cbRef.current(e.latlng.lat, e.latlng.lng));
  }, [leafletReady]);

  useEffect(() => {
    if (!lmap.current || !window.L) return;
    const L = window.L;
    lyrs.current.forEach(l => { try { l.remove(); } catch(e){} });
    lyrs.current = [];
    parcels.forEach((p, i) => {
      try {
        if (p.centru) {
          const icon = L.divIcon({ className:"", iconSize:[14,14], iconAnchor:[7,7],
            html:`<div style="width:14px;height:14px;border-radius:50%;background:${COLORS[i%4]};border:2px solid #fff;box-shadow:0 0 8px ${COLORS[i%4]}"></div>` });
          lyrs.current.push(L.marker(p.centru,{icon}).addTo(lmap.current));
          if (i === parcels.length-1) lmap.current.setView(p.centru, 17);
        }
        if (p.coords?.length > 2) {
          lyrs.current.push(L.polygon(p.coords.map(c=>[c[1],c[0]]),
            { color:COLORS[i%4], fillColor:COLORS[i%4], fillOpacity:0.18, weight:2 }).addTo(lmap.current));
        }
      } catch(e) {}
    });
  }, [parcels, leafletReady]);

  return (
    <div style={{ position:"relative", width:"100%", height:"100%" }}>
      <div ref={mapRef} style={{ width:"100%", height:"100%", borderRadius:10, overflow:"hidden" }}/>
      {!leafletReady && (
        <div style={{ position:"absolute", inset:0, display:"flex", alignItems:"center", justifyContent:"center", color:"#5a8aaa", fontSize:15, background:"#060e1c", borderRadius:10 }}>
          Se încarcă harta...
        </div>
      )}
    </div>
  );
}

// ── Main App ───────────────────────────────────────────────────────────────
export default function UrbanX() {
  const [mode, setMode]               = useState("cadastral");
  const [nrCad, setNrCad]             = useState("");
  const [oras, setOras]               = useState("");
  const [adresa, setAdresa]           = useState("");
  const [parcels, setParcels]         = useState([]);
  const [neighbors, setNeighbors]     = useState([]);
  const [retragere, setRetragere]     = useState(3);
  const [POT]                         = useState(0.4);
  const [CUT]                         = useState(1.2);
  const [tab, setTab]                 = useState("harta");
  const [loading, setLoading]         = useState(false);
  const [status, setStatus]           = useState({ type:"", msg:"" });
  const [show3D, setShow3D]           = useState(false);
  const [leafletReady, setLeafletReady] = useState(!!window.L);
  const [threeReady, setThreeReady]     = useState(!!window.THREE);

  useEffect(() => {
    if (window.L) { setLeafletReady(true); return; }
    const lk = document.createElement("link"); lk.rel="stylesheet";
    lk.href="https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.css";
    document.head.appendChild(lk);
    loadScript("https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.js")
      .then(() => setLeafletReady(true)).catch(()=>{});
  }, []);

  useEffect(() => {
    if (window.THREE) { setThreeReady(true); return; }
    loadScript("https://cdnjs.cloudflare.com/ajax/libs/three.js/r128/three.min.js")
      .then(() => setThreeReady(true)).catch(()=>{});
  }, []);

  // Generate simulated neighbor buildings around a point
  const simulateNeighbors = (lat, lon) => {
    const buildings = [];
    const rng = (s) => { let x = Math.sin(s) * 43758.5453; return x - Math.floor(x); };
    const offsets = [
      [-0.0003, -0.0002], [0.0003, -0.0002], [-0.0003, 0.0003],
      [0.0004,  0.0003],  [-0.0005, 0.0],    [0.0005,  0.0],
      [0.0,    -0.0004],  [0.0,     0.0004],  [0.0002, -0.0004],
      [-0.0004, 0.0002],  [0.0003,  0.0004],  [-0.0002, 0.0004],
    ];
    offsets.forEach(([dLon, dLat], i) => {
      const bLat = lat + dLat, bLon = lon + dLon;
      const w = 0.00008 + rng(i*7) * 0.00012;
      const h2 = 0.00006 + rng(i*13) * 0.00010;
      const types = ["apartments","house","commercial","office","house","apartments"];
      const type  = types[i % types.length];
      const lvls  = type==="apartments" ? 3+Math.floor(rng(i*3)*6) : type==="office" ? 4+Math.floor(rng(i*5)*4) : 2;
      buildings.push({
        coords: [[bLon-w,bLat-h2],[bLon+w,bLat-h2],[bLon+w,bLat+h2],[bLon-w,bLat+h2],[bLon-w,bLat-h2]],
        height: lvls * 3,
        levels: lvls,
        type,
        name: "",
        simulated: true,
      });
    });
    return buildings;
  };

  const fetchNeighbors = useCallback(async (lat, lon) => {
    // Try Overpass via allorigins CORS proxy (wraps response in {contents})
    const q = `[out:json];(way["building"](around:250,${lat},${lon}););out geom tags;`;
    const endpoints = [
      async () => {
        const url = `https://overpass-api.de/api/interpreter?data=${encodeURIComponent(q)}`;
        const r = await fetch(`https://api.allorigins.win/get?url=${encodeURIComponent(url)}`);
        const j = await r.json();
        return JSON.parse(j.contents);
      },
      async () => {
        const url = `https://overpass.kumi.systems/api/interpreter?data=${encodeURIComponent(q)}`;
        const r = await fetch(`https://api.allorigins.win/get?url=${encodeURIComponent(url)}`);
        const j = await r.json();
        return JSON.parse(j.contents);
      },
      async () => {
        const r = await fetch(`${CORS}${encodeURIComponent("https://overpass-api.de/api/interpreter?data="+encodeURIComponent(q))}`);
        return r.json();
      },
      async () => {
        const r = await fetch("https://overpass-api.de/api/interpreter", { method:"POST", body:"data="+encodeURIComponent(q) });
        return r.json();
      },
    ];

    let d = null;
    for (const ep of endpoints) {
      try {
        const result = await Promise.race([ep(), new Promise((_,rej)=>setTimeout(()=>rej(new Error("timeout")),8000))]);
        if (result?.elements) { d = result; break; }
      } catch(e) { console.warn("Endpoint failed:", e.message); }
    }

    if (d?.elements?.length > 0) {
      try {
        const list = (d.elements||[]).map(el => {
        const t = el.tags || {};
        // Try all OSM height tags in order of reliability
        let h = null;
        if (t["building:levels"])      h = parseInt(t["building:levels"]) * 3;
        else if (t["height"])          h = parseFloat(t["height"]);
        else if (t["building:height"]) h = parseFloat(t["building:height"]);
        else if (t["roof:levels"])     h = (parseInt(t["roof:levels"]) + 1) * 3;
        // Building-type based estimation if no height tag
        const type = t["building"] || "";
        if (!h) {
          if (type === "house" || type === "detached" || type === "semidetached_house") h = 6;
          else if (type === "bungalow")           h = 3.5;
          else if (type === "garage" || type === "shed") h = 2.5;
          else if (type === "apartments")         h = 12 + Math.random() * 12;
          else if (type === "commercial")         h = 9  + Math.random() * 9;
          else if (type === "office")             h = 12 + Math.random() * 18;
          else if (type === "industrial")         h = 8  + Math.random() * 6;
          else if (type === "church" || type === "cathedral") h = 18 + Math.random() * 12;
          else h = 5 + Math.random() * 16; // generic
        }
        return {
          coords: (el.geometry||[]).map(p=>[p.lon,p.lat]),
          height: Math.max(3, h),
          type: type,
          name: t["name"] || "",
          levels: t["building:levels"] ? parseInt(t["building:levels"]) : null,
        };
        }).filter(b => b.coords.length > 2);
        console.log("Fetched neighbors:", list.length, "real OSM buildings");
        setNeighbors(list);
        return;
      } catch(e) { console.warn("Parse error:", e); }
    }
    // Fallback: simulate buildings so 3D view is still useful
    console.warn("OSM unavailable — using simulated buildings");
    setNeighbors(simulateNeighbors(lat, lon));
  }, []);

  const addParcel = useCallback(async (lat, lon, nrC="", city="") => {
    let coords = null;
    try {
      const q = `[out:json];(way["building"](around:80,${lat},${lon}););out geom;`;
      let d = null;
      const epsP = [
        async () => { const r = await fetch(`https://api.allorigins.win/get?url=${encodeURIComponent("https://overpass-api.de/api/interpreter?data="+encodeURIComponent(q))}`); const j = await r.json(); return JSON.parse(j.contents); },
        async () => { const r = await fetch("https://overpass-api.de/api/interpreter", {method:"POST",body:"data="+encodeURIComponent(q)}); return r.json(); },
        async () => { const r = await fetch(CORS+encodeURIComponent("https://overpass-api.de/api/interpreter?data="+encodeURIComponent(q))); return r.json(); },
      ];
      for (const ep of epsP) {
        try { const res = await Promise.race([ep(), new Promise((_,rej)=>setTimeout(()=>rej(),5000))]); if (res?.elements) { d = res; break; } } catch {}
      }
      if (d.elements?.length) coords = d.elements[0].geometry.map(p=>[p.lon,p.lat]);
    } catch {}
    if (!coords) {
      const s = 0.00015;
      coords = [[lon-s,lat-s],[lon+s,lat-s],[lon+s,lat+s],[lon-s,lat+s],[lon-s,lat-s]];
    }
    let strada = "";
    try { const d = await revgeo(lat, lon); strada = d?.address?.road || d?.address?.suburb || ""; } catch {}
    const parcel = { id:Date.now(), coords, centru:[lat,lon], suprafata:Math.round(polyArea(coords)), strada, nrCad:nrC, oras:city };
    setParcels(prev => [...prev, parcel]);
    fetchNeighbors(lat, lon);
    return parcel;
  }, [fetchNeighbors]);

  const doSearch = useCallback(async () => {
    const q = mode==="cadastral" ? `${nrCad} ${oras} Romania` : `${adresa} Romania`;
    if (!q.trim() || q==="Romania" || q===" Romania") {
      setStatus({type:"error",msg:"Completează câmpurile."}); return;
    }
    setLoading(true); setStatus({type:"info",msg:"Căutare..."});
    const data = await geocode(q);
    if (data?.length) {
      await addParcel(parseFloat(data[0].lat), parseFloat(data[0].lon), nrCad, oras);
      setStatus({type:"success",msg:"✓ Parcelă adăugată"}); setTab("analiza");
    } else {
      setStatus({type:"error",msg:"Nu s-a găsit. Folosiți click pe hartă."}); setTab("harta");
    }
    setLoading(false);
  }, [mode,nrCad,oras,adresa,addParcel]);

  const onMapClick = useCallback(async (lat, lon) => {
    setLoading(true); setStatus({type:"info",msg:"Se detectează parcela..."});
    await addParcel(lat, lon, nrCad, oras);
    setStatus({type:"success",msg:"✓ Parcelă adăugată. Accesați tab-ul Volum 3D."}); setTab("analiza"); setLoading(false);
  }, [addParcel, nrCad, oras]);

  const removeParcel = i => setParcels(p => p.filter((_,j)=>j!==i));
  const niveluri = Math.max(1, Math.round(CUT/POT));
  const H_build  = niveluri * 3;

  const S = {
    card: { background:"linear-gradient(135deg,#0d1b2e,#0c2040)", border:"1px solid #1a3050", borderRadius:14, padding:"20px 24px" },
    lbl:  { fontSize:13, color:"#6a9ab4", letterSpacing:2, marginBottom:12, fontWeight:"bold" },
    val:  { fontSize:15, color:"#ddeeff", fontWeight:"bold" },
    key:  { fontSize:14, color:"#5a8aaa" },
    row:  { display:"flex", justifyContent:"space-between", alignItems:"center", padding:"10px 0", borderBottom:"1px solid #0c1e30" },
    inp:  { background:"#060e1c", border:"1px solid #1a3050", borderRadius:9, padding:"12px 16px", color:"#ddeeff", fontFamily:"inherit", fontSize:14, outline:"none", width:"100%", boxSizing:"border-box" },
    btn:  { background:"linear-gradient(135deg,#1166cc,#0044aa)", border:"none", borderRadius:9, padding:"12px 26px", color:"#fff", fontFamily:"inherit", fontSize:14, fontWeight:"bold", cursor:"pointer" },
  };

  return (
    <div style={{ minHeight:"100vh", background:"#07101e", color:"#ddeeff", fontFamily:"'Segoe UI',Arial,sans-serif", fontSize:14 }}>
      <style>{`
        @keyframes spin { to { transform:rotate(360deg); } }
        @keyframes fi   { from { opacity:0;transform:translateY(8px); } to { opacity:1;transform:translateY(0); } }
        .tb  { background:none;border:none;cursor:pointer;padding:12px 22px;font-family:inherit;font-size:14px;border-bottom:2px solid transparent;color:#5a8aaa;transition:all .2s; }
        .tb:hover { color:#aaccdd; }
        .tb.on  { color:#2288ff;border-bottom-color:#2288ff;font-weight:bold; }
        .pill   { background:none;border:1px solid #1a3050;cursor:pointer;padding:8px 18px;font-family:inherit;font-size:13px;border-radius:20px;transition:all .2s;color:#5a8aaa; }
        .pill.on { background:rgba(34,136,255,.12);border-color:#2288ff;color:#44aaff;font-weight:bold; }
        .pill:hover:not(.on) { border-color:#4a6a8a;color:#aaccdd; }
        input:focus { border-color:#2288ff!important;box-shadow:0 0 0 3px rgba(34,136,255,.15); }
        input[type=range] { -webkit-appearance:none;width:100%;height:6px;border-radius:3px;background:linear-gradient(to right,#2288ff 0%,#2288ff var(--v,30%),#1a3050 var(--v,30%),#1a3050 100%);outline:none; }
        input[type=range]::-webkit-slider-thumb { -webkit-appearance:none;width:20px;height:20px;border-radius:50%;background:#2288ff;cursor:pointer;box-shadow:0 0 10px rgba(34,136,255,.6); }
        .rm { background:none;border:1px solid #cc4444;color:#ff7777;border-radius:6px;padding:5px 10px;font-size:13px;cursor:pointer;font-family:inherit; }
        .rm:hover { background:rgba(200,50,50,.15); }
      `}</style>

      {show3D && threeReady && parcels.length > 0 && (
        <Viewer3D parcels={parcels} neighbors={neighbors} retragere={retragere} POT={POT} CUT={CUT} onClose={()=>setShow3D(false)} />
      )}

      {/* Header */}
      <div style={{ background:"linear-gradient(135deg,#0a1830,#0c2040)", borderBottom:"1px solid #1a3050", padding:"15px 28px", display:"flex", alignItems:"center", gap:16, flexWrap:"wrap" }}>
        <div style={{ width:44, height:44, background:"linear-gradient(135deg,#2288ff,#0055cc)", borderRadius:10, display:"flex", alignItems:"center", justifyContent:"center", fontSize:22, fontWeight:"bold", color:"#fff", boxShadow:"0 0 18px rgba(34,136,255,.5)", flexShrink:0 }}>U</div>
        <div>
          <div style={{ fontSize:22, fontWeight:"bold", letterSpacing:4, color:"#2288ff" }}>URBANX</div>
          <div style={{ fontSize:12, color:"#5a8aaa", letterSpacing:4 }}>ENTERPRISE · CADASTRU + AI</div>
        </div>
        <div style={{ marginLeft:"auto", display:"flex", gap:12, alignItems:"center", flexWrap:"wrap" }}>
          {parcels.length>0 && <div style={{ fontSize:14, color:"#5a8aaa" }}><span style={{ color:"#44aaff", fontWeight:"bold", fontSize:18 }}>{parcels.length}</span> {parcels.length===1?"parcelă":"parcele"}</div>}
          {parcels.length>0 && threeReady && (
            <button style={{ ...S.btn, boxShadow:"0 0 18px rgba(0,85,200,.4)" }} onClick={()=>setShow3D(true)}>🏙 Deschide 3D</button>
          )}
          {loading && (
            <div style={{ display:"flex", alignItems:"center", gap:8, color:"#44aaff", fontSize:14 }}>
              <div style={{ width:16, height:16, border:"2px solid #44aaff", borderTopColor:"transparent", borderRadius:"50%", animation:"spin .8s linear infinite" }}/>
              Procesare...
            </div>
          )}
        </div>
      </div>

      <div style={{ maxWidth:1280, margin:"0 auto", padding:"20px" }}>

        {/* Search */}
        <div style={{ ...S.card, marginBottom:14, animation:"fi .4s ease" }}>
          <div style={{ display:"flex", alignItems:"center", justifyContent:"space-between", marginBottom:16, flexWrap:"wrap", gap:10 }}>
            <div style={{ ...S.lbl, marginBottom:0 }}>01 · ADAUGĂ PARCELĂ</div>
            <div style={{ display:"flex", gap:8 }}>
              <button className={`pill${mode==="cadastral"?" on":""}`} onClick={()=>setMode("cadastral")}># Nr. Cadastral</button>
              <button className={`pill${mode==="adresa"?" on":""}`} onClick={()=>setMode("adresa")}>📍 Adresă</button>
            </div>
          </div>
          {mode==="cadastral" ? (
            <div style={{ display:"flex", gap:12, alignItems:"flex-end", flexWrap:"wrap" }}>
              <div style={{ flex:"0 0 170px", minWidth:130 }}>
                <div style={{ fontSize:12, color:"#5a8aaa", marginBottom:6 }}>NR. CADASTRAL</div>
                <input value={nrCad} onChange={e=>setNrCad(e.target.value)} onKeyDown={e=>e.key==="Enter"&&doSearch()} placeholder="ex: 123456" style={S.inp}/>
              </div>
              <div style={{ flex:1, minWidth:180 }}>
                <div style={{ fontSize:12, color:"#5a8aaa", marginBottom:6 }}>ORAȘ / JUDEȚ</div>
                <input value={oras} onChange={e=>setOras(e.target.value)} onKeyDown={e=>e.key==="Enter"&&doSearch()} placeholder="ex: Cluj-Napoca, Timișoara..." style={S.inp}/>
              </div>
              <button onClick={doSearch} disabled={loading} style={{ ...S.btn, opacity:loading?.5:1 }}>+ Adaugă</button>
            </div>
          ) : (
            <div style={{ display:"flex", gap:12, alignItems:"flex-end", flexWrap:"wrap" }}>
              <div style={{ flex:1, minWidth:200 }}>
                <div style={{ fontSize:12, color:"#5a8aaa", marginBottom:6 }}>ADRESĂ COMPLETĂ</div>
                <input value={adresa} onChange={e=>setAdresa(e.target.value)} onKeyDown={e=>e.key==="Enter"&&doSearch()} placeholder="ex: Str. Mihai Eminescu 10, Cluj-Napoca" style={S.inp}/>
              </div>
              <button onClick={doSearch} disabled={loading} style={{ ...S.btn, opacity:loading?.5:1 }}>+ Adaugă</button>
            </div>
          )}
          {status.msg && (
            <div style={{ marginTop:12, padding:"10px 16px", borderRadius:8, fontSize:13, lineHeight:1.5,
              background:status.type==="success"?"rgba(0,180,100,.08)":status.type==="error"?"rgba(255,80,80,.08)":"rgba(34,136,255,.08)",
              color:status.type==="success"?"#44dd88":status.type==="error"?"#ff6655":"#44aaff",
              border:`1px solid ${status.type==="success"?"rgba(0,180,100,.25)":status.type==="error"?"rgba(255,80,80,.25)":"rgba(34,136,255,.25)"}`}}>
              {status.msg}
            </div>
          )}
          <div style={{ marginTop:10, fontSize:13, color:"#3a6080" }}>
            💡 <strong style={{ color:"#4a7899" }}>Click direct pe hartă</strong> = localizare exactă
          </div>
        </div>

        {/* Parcel chips */}
        {parcels.length>0 && (
          <div style={{ ...S.card, marginBottom:14, animation:"fi .3s ease" }}>
            <div style={S.lbl}>PARCELE ACTIVE</div>
            <div style={{ display:"flex", flexWrap:"wrap", gap:10 }}>
              {parcels.map((p,i) => (
                <div key={p.id} style={{ display:"flex", alignItems:"center", gap:10, background:"#060e1c", border:`1px solid ${COLORS[i%4]}55`, borderRadius:10, padding:"10px 16px" }}>
                  <div style={{ width:10, height:10, borderRadius:"50%", background:COLORS[i%4], boxShadow:`0 0 6px ${COLORS[i%4]}` }}/>
                  <div>
                    <div style={{ fontSize:14, color:"#ddeeff", fontWeight:"bold" }}>Parcelă {i+1}{p.nrCad?` · #${p.nrCad}`:""}</div>
                    <div style={{ fontSize:12, color:"#5a8aaa" }}>{p.strada||p.oras||`${p.centru[0].toFixed(4)}, ${p.centru[1].toFixed(4)}`} · {p.suprafata} m²</div>
                  </div>
                  <button className="rm" onClick={()=>removeParcel(i)}>✕</button>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Tabs */}
        <div style={{ borderBottom:"1px solid #1a3050", marginBottom:20, display:"flex" }}>
          {[["harta","🗺 Hartă"],["analiza","📐 Analiză"],["volum","🏙 Volum 3D"]].map(([id,lbl])=>(
            <button key={id} className={`tb${tab===id?" on":""}`} onClick={()=>setTab(id)}>{lbl}</button>
          ))}
        </div>

        {/* HARTĂ */}
        {tab==="harta" && (
          <div style={{ animation:"fi .3s ease" }}>
            <div style={{ background:"#060e1c", border:"1px solid #1a3050", borderRadius:12, overflow:"hidden", height:520 }}>
              <MapView parcels={parcels} onMapClick={onMapClick} leafletReady={leafletReady}/>
            </div>
            <div style={{ marginTop:10, textAlign:"center", fontSize:13, color:"#5a8aaa" }}>
              🖱 Click pe hartă pentru a adăuga o parcelă
            </div>
          </div>
        )}

        {/* ANALIZĂ */}
        {tab==="analiza" && (
          <div style={{ animation:"fi .3s ease" }}>
            {parcels.length===0 ? (
              <div style={{ ...S.card, textAlign:"center", padding:48, color:"#5a8aaa", fontSize:15 }}>Adăugați parcele pentru a vedea analiza</div>
            ) : (
              <div style={{ display:"flex", flexDirection:"column", gap:16 }}>
                <div style={{ display:"grid", gridTemplateColumns:"repeat(auto-fill,minmax(300px,1fr))", gap:14 }}>
                  {parcels.map((p,i) => {
                    const ret  = shrink(p.coords, retragere);
                    const aRet = Math.round(polyArea(ret));
                    const aC   = Math.round(aRet * POT);
                    return (
                      <div key={p.id} style={{ ...S.card, border:`1px solid ${COLORS[i%4]}44` }}>
                        <div style={{ display:"flex", alignItems:"center", gap:10, marginBottom:14 }}>
                          <div style={{ width:10, height:10, borderRadius:"50%", background:COLORS[i%4] }}/>
                          <div style={{ fontSize:15, color:COLORS[i%4], fontWeight:"bold" }}>PARCELĂ {i+1}</div>
                        </div>
                        {[["Nr. Cadastral",p.nrCad||"—"],["Localitate",p.oras||"—"],["Stradă",p.strada||"—"],
                          ["Suprafață teren",`${p.suprafata} m²`],["Suprafață după retragere",`${aRet} m²`],
                          ["Arie construită (POT)",`${aC} m²`],["Arie desfășurată (ADC)",`${aC*niveluri} m²`],
                        ].map(([l,v])=>(
                          <div key={l} style={S.row}><span style={S.key}>{l}</span><span style={S.val}>{v}</span></div>
                        ))}
                      </div>
                    );
                  })}
                </div>
                <div style={S.card}>
                  <div style={S.lbl}>INDICATORI URBANISTICI</div>
                  <div style={{ display:"grid", gridTemplateColumns:"repeat(auto-fill,minmax(140px,1fr))", gap:12 }}>
                    {[["POT",`${POT*100}%`],["CUT",CUT.toFixed(1)],["Regim",`P+${niveluri-1}`],["Înălțime",`${H_build} m`]].map(([l,v])=>(
                      <div key={l} style={{ background:"#060e1c", borderRadius:10, padding:"16px", textAlign:"center" }}>
                        <div style={{ fontSize:13, color:"#5a8aaa", marginBottom:6 }}>{l}</div>
                        <div style={{ fontSize:26, color:"#44aaff", fontWeight:"bold" }}>{v}</div>
                      </div>
                    ))}
                  </div>
                </div>
                <div style={S.card}>
                  <div style={S.lbl}>RETRAGERI — {retragere} m</div>
                  <div style={{ display:"flex", alignItems:"center", gap:24 }}>
                    <div style={{ flex:1 }}>
                      <input type="range" min="1" max="10" value={retragere} style={{"--v":`${(retragere-1)/9*100}%`}} onChange={e=>setRetragere(+e.target.value)}/>
                      <div style={{ display:"flex", justifyContent:"space-between", marginTop:6, fontSize:12, color:"#3a6080" }}><span>1 m</span><span>10 m</span></div>
                    </div>
                    <div style={{ minWidth:64, textAlign:"right", fontSize:36, fontWeight:"bold", color:"#44aaff" }}>{retragere}m</div>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}

        {/* VOLUM 3D */}
        {tab==="volum" && (
          <div style={{ animation:"fi .3s ease" }}>
            {parcels.length===0 ? (
              <div style={{ ...S.card, textAlign:"center", padding:60, color:"#5a8aaa", fontSize:15 }}>Adăugați mai întâi parcele</div>
            ) : (
              <div style={{ ...S.card, textAlign:"center", padding:"44px 32px" }}>
                <div style={{ fontSize:60, marginBottom:14 }}>🏙</div>
                <div style={{ fontSize:22, color:"#44aaff", fontWeight:"bold", marginBottom:10 }}>Vizualizare 3D Fullscreen</div>
                <div style={{ fontSize:15, color:"#5a8aaa", lineHeight:1.8, marginBottom:6 }}>
                  {parcels.length} parcelă &nbsp;·&nbsp; {neighbors.length} clădiri OSM &nbsp;·&nbsp; P+{niveluri-1} &nbsp;·&nbsp; {H_build}m înălțime
                </div>
                <div style={{ fontSize:13, color:"#3a6080", lineHeight:1.7, marginBottom:28 }}>
                  Volumul propus apare în <strong style={{color:"#4488cc"}}>albastru</strong>, clădirile vecine din OSM în <strong style={{color:"#446688"}}>gri-albăstrui</strong>.<br/>
                  Detecție automată în raza de 250m.
                </div>
                {!threeReady ? (
                  <div style={{ color:"#5a8aaa", fontSize:14, display:"flex", alignItems:"center", gap:10, justifyContent:"center" }}>
                    <div style={{ width:20, height:20, border:"2px solid #44aaff", borderTopColor:"transparent", borderRadius:"50%", animation:"spin .8s linear infinite" }}/>
                    Se încarcă Three.js...
                  </div>
                ) : (
                  <button style={{ ...S.btn, fontSize:16, padding:"16px 44px", boxShadow:"0 0 28px rgba(0,100,200,.5)" }} onClick={()=>setShow3D(true)}>
                    🏙 Deschide 3D Fullscreen
                  </button>
                )}
              </div>
            )}
          </div>
        )}

      </div>
    </div>
  );
}
