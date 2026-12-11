/* Virtual Office 3D — a small isometric-style office that keeps moving.
   Needs three.js on window.THREE. Public API: window.Office3D.attach(host, opts) / detach(). */
(function (global) {
  'use strict';
  var T = global.THREE;

  if (!T) {
    global.Office3D = { supported: function () { return false; }, attach: function () { return false; }, detach: function () { } };
    return;
  }

  /* ---------- floor plan constants (1 unit = 1 metre) ---------- */
  var RW = 9.2, RD = 8.2, CORR = 5.2, SIDE = 4.6, RGAP = 1.5, WALLH = 1.15, DOORW = 2.8;

  var S = {
    renderer: null, scene: null, camera: null, canvas: null, host: null,
    raf: 0, last: 0, world: null, reg: null,
    actors: [], hits: [], floors: [], layout: null, opts: null,
    cam: { az: -0.30, pol: 0.72, zoom: 1, wantZoom: 1, baseW: 40, baseH: 24, tgt: new T.Vector3(0, 0, 0) },
    pointers: {}, drag: null, moved: 0, downTime: 0, hover: null, clock: 0, paused: false
  };

  /* ---------- tiny helpers ---------- */
  function rand(a, b) { return a + Math.random() * (b - a); }
  function hash(s) { var h = 2166136261; s = String(s || ''); for (var i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0); }
  function hexToRgb(hex) { var n = parseInt(String(hex).replace('#', ''), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; }
  function mix(hex, target, amount) {
    var a = hexToRgb(hex), b = hexToRgb(target), o = '#';
    for (var i = 0; i < 3; i++) { var v = Math.round(a[i] + (b[i] - a[i]) * amount); o += ('0' + v.toString(16)).slice(-2); }
    return o;
  }
  function lerpAngle(a, b, t) {
    var d = ((b - a + Math.PI) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2) - Math.PI;
    return a + d * t;
  }

  function Reg() { this.g = []; this.m = []; this.tx = []; }
  Reg.prototype.geo = function (x) { this.g.push(x); return x; };
  Reg.prototype.mat = function (x) { this.m.push(x); return x; };
  Reg.prototype.tex = function (x) { this.tx.push(x); return x; };
  Reg.prototype.dispose = function () {
    this.g.forEach(function (x) { if (x && x.dispose) x.dispose(); });
    this.m.forEach(function (x) { if (x && x.dispose) x.dispose(); });
    this.tx.forEach(function (x) { if (x && x.dispose) x.dispose(); });
    this.g = []; this.m = []; this.tx = [];
  };

  /* ---------- 2D label sprites ---------- */
  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }
  function clip(ctx, text, maxW) {
    text = String(text == null ? '' : text);
    if (ctx.measureText(text).width <= maxW) return text;
    var lo = 0, hi = text.length;
    while (lo < hi) {
      var mid = Math.ceil((lo + hi) / 2);
      if (ctx.measureText(text.slice(0, mid) + '…').width <= maxW) lo = mid; else hi = mid - 1;
    }
    return text.slice(0, Math.max(1, lo)) + '…';
  }

  function makeLabel(reg, o) {
    var W = 512, H = o.h || 150;
    var c = document.createElement('canvas');
    c.width = W; c.height = H;
    var ctx = c.getContext('2d');
    ctx.clearRect(0, 0, W, H);
    if (o.bg !== 'none') {
      ctx.fillStyle = o.bg || 'rgba(255,255,255,0.95)';
      roundRect(ctx, 5, 5, W - 10, H - 10, 28); ctx.fill();
      ctx.strokeStyle = o.border || 'rgba(15,23,42,0.12)'; ctx.lineWidth = 3; ctx.stroke();
    }
    if (o.accent) {
      ctx.fillStyle = o.accent;
      var bx = o.rtl ? W - 5 - 16 : 5;
      roundRect(ctx, bx, 5, 16, H - 10, 8); ctx.fill();
    }
    var padL = o.rtl ? 26 : 40, padR = o.rtl ? 40 : 26;
    if (o.accent) { if (o.rtl) padR += 22; else padL += 22; }
    ctx.direction = o.rtl ? 'rtl' : 'ltr';
    ctx.textAlign = o.center ? 'center' : (o.rtl ? 'right' : 'left');
    var x = o.center ? W / 2 : (o.rtl ? W - padR : padL);
    var maxW = W - padL - padR;
    ctx.textBaseline = 'middle';
    ctx.fillStyle = o.fg || '#0f172a';
    ctx.font = '700 ' + (o.fs || 48) + 'px -apple-system,BlinkMacSystemFont,"Segoe UI","Noto Sans Arabic",Arial,sans-serif';
    ctx.fillText(clip(ctx, o.title, maxW), x, o.sub ? H * 0.36 : H * 0.5);
    if (o.sub) {
      ctx.fillStyle = o.subFg || '#64748b';
      ctx.font = '600 ' + (o.subFs || 34) + 'px -apple-system,BlinkMacSystemFont,"Segoe UI","Noto Sans Arabic",Arial,sans-serif';
      ctx.fillText(clip(ctx, o.sub, maxW), x, H * 0.71);
    }
    var tex = new T.CanvasTexture(c);
    tex.colorSpace = T.SRGBColorSpace;
    tex.anisotropy = 4;
    reg.tex(tex);
    var mat = new T.SpriteMaterial({ map: tex, transparent: true, depthWrite: false });
    reg.mat(mat);
    var sp = new T.Sprite(mat);
    var sw = o.w || 2.6;
    sp.scale.set(sw, sw * H / W, 1);
    return sp;
  }

  /* ---------- layout ---------- */
  function buildLayout(deps) {
    var n = Math.max(1, deps.length);
    var perRow = Math.min(n, Math.max(2, Math.ceil(Math.sqrt(n))));
    var rows = Math.ceil(n / perRow);
    var width = SIDE * 2 + perRow * RW + (perRow - 1) * RGAP;
    var depth = rows * (RD + CORR);
    var rooms = [];
    deps.forEach(function (dep, i) {
      var r = Math.floor(i / perRow), c = i % perRow;
      var cx = -width / 2 + SIDE + RW / 2 + c * (RW + RGAP);
      var zRow = -depth / 2 + r * (RD + CORR);
      var cz = zRow + RD / 2;
      rooms.push({
        dep: dep, cx: cx, cz: cz, w: RW, d: RD, row: r, col: c,
        x0: cx - RW / 2, x1: cx + RW / 2, z0: cz - RD / 2, z1: cz + RD / 2,
        corridorZ: zRow + RD + CORR / 2
      });
    });
    return {
      rooms: rooms, width: width, depth: depth, rows: rows, perRow: perRow,
      sideL: -width / 2 + SIDE / 2, sideR: width / 2 - SIDE / 2,
      lastCorridorZ: depth / 2 - CORR / 2
    };
  }

  function roomOf(L, x, z) {
    for (var i = 0; i < L.rooms.length; i++) {
      var r = L.rooms[i];
      if (x >= r.x0 - 0.2 && x <= r.x1 + 0.2 && z >= r.z0 - 0.2 && z <= r.z1 + 0.2) return r;
    }
    return null;
  }

  /* desk spots inside a room, plus a walkable spot in front of each desk */
  function roomSpots(room, count) {
    var spots = [];
    if (!count) return spots;
    var cols = count <= 2 ? count : (count <= 4 ? 2 : 3);
    var rowsN = Math.ceil(count / cols);
    var gapX = Math.min(3.1, (room.w - 3.0) / Math.max(1, cols));
    var gapZ = Math.min(2.9, (room.d - 3.6) / Math.max(1, rowsN));
    for (var i = 0; i < count; i++) {
      var c = i % cols, r = Math.floor(i / cols);
      var x = room.cx + (c - (cols - 1) / 2) * gapX;
      var z = room.z0 + 2.0 + r * gapZ;
      spots.push({ x: x, z: z, standX: x, standZ: z + 1.05, rot: Math.PI });
    }
    return spots;
  }

  /* ---------- route planning ---------- */
  function segCircle(a, b, cx, cz, r) {
    var dx = b.x - a.x, dz = b.z - a.z;
    var fx = a.x - cx, fz = a.z - cz;
    var A = dx * dx + dz * dz;
    if (A < 1e-6) return null;
    var B = 2 * (fx * dx + fz * dz);
    var C = fx * fx + fz * fz - r * r;
    var disc = B * B - 4 * A * C;
    if (disc < 0) return null;
    var sq = Math.sqrt(disc);
    var t1 = (-B - sq) / (2 * A), t2 = (-B + sq) / (2 * A);
    if (t1 > 0.02 && t1 < 0.98) return t1;
    if (t2 > 0.02 && t2 < 0.98) return t2;
    if (t1 <= 0.02 && t2 >= 0.98) return 0.02;
    return null;
  }

  function clearLeg(obstacles, a, b) {
    var out = [{ x: a.x, z: a.z }];
    var cur = { x: a.x, z: a.z };
    var guard = 0;
    while (guard++ < 8) {
      var hit = null, best = 2;
      for (var i = 0; i < obstacles.length; i++) {
        var o = obstacles[i];
        var t = segCircle(cur, b, o.x, o.z, o.r);
        if (t !== null && t < best) { best = t; hit = o; }
      }
      if (!hit) break;
      var dx = b.x - cur.x, dz = b.z - cur.z, len = Math.hypot(dx, dz) || 1;
      var px = -dz / len, pz = dx / len;
      var side = ((hit.x - cur.x) * px + (hit.z - cur.z) * pz) > 0 ? -1 : 1;
      var wp = { x: hit.x + px * (hit.r + 0.55) * side, z: hit.z + pz * (hit.r + 0.55) * side };
      out.push(wp);
      cur = wp;
    }
    out.push({ x: b.x, z: b.z });
    return out;
  }

  /* route between two points, through doors and corridors when rooms differ */
  function planRoute(L, from, to) {
    var ra = roomOf(L, from.x, from.z), rb = roomOf(L, to.x, to.z);
    var pts = [];
    if (!ra && !rb) { pts.push({ x: to.x, z: to.z }); return pts; }

    if (ra === rb) {
      var obs = ra.obstacles || [];
      var leg = clearLeg(obs, from, to);
      for (var i = 1; i < leg.length; i++) pts.push(leg[i]);
      return pts;
    }

    var cur = { x: from.x, z: from.z };
    if (ra) {
      var inA = { x: ra.cx, z: ra.z1 - 1.0 };
      var legA = clearLeg(ra.obstacles || [], from, inA);
      for (var j = 1; j < legA.length; j++) pts.push(legA[j]);
      pts.push({ x: ra.cx, z: ra.corridorZ });
      cur = { x: ra.cx, z: ra.corridorZ };
    } else {
      pts.push({ x: from.x, z: from.z === to.z ? from.z + 0.0001 : from.z });
    }

    var target = rb ? { x: rb.cx, z: rb.corridorZ } : { x: to.x, z: to.z };
    if (Math.abs(cur.z - target.z) > 0.6) {
      var useL = (Math.abs(cur.x - L.sideL) + Math.abs(target.x - L.sideL)) <=
                 (Math.abs(cur.x - L.sideR) + Math.abs(target.x - L.sideR));
      var sx = useL ? L.sideL : L.sideR;
      pts.push({ x: sx, z: cur.z });
      pts.push({ x: sx, z: target.z });
    }
    pts.push({ x: target.x, z: target.z });

    if (rb) {
      pts.push({ x: rb.cx, z: rb.z1 - 1.0 });
      var legB = clearLeg(rb.obstacles || [], { x: rb.cx, z: rb.z1 - 1.0 }, to);
      for (var k = 1; k < legB.length; k++) pts.push(legB[k]);
    }
    return pts;
  }

  /* ---------- scene pieces ---------- */
  function mat(reg, color, extra) {
    var o = { color: color };
    if (extra) for (var k in extra) o[k] = extra[k];
    return reg.mat(new T.MeshLambertMaterial(o));
  }
  function box(reg, w, h, d, m) { return new T.Mesh(reg.geo(new T.BoxGeometry(w, h, d)), m); }

  function makeDesk(reg, x, z, accent, ai) {
    var g = new T.Group();
    var wood = mat(reg, '#e9eef6');
    var top = box(reg, 1.7, 0.08, 0.95, wood);
    top.position.y = 0.74; top.castShadow = true; top.receiveShadow = true;
    g.add(top);
    var legMat = mat(reg, '#c8d2e2');
    [[-0.75, -0.4], [0.75, -0.4], [-0.75, 0.4], [0.75, 0.4]].forEach(function (p) {
      var leg = box(reg, 0.09, 0.74, 0.09, legMat);
      leg.position.set(p[0], 0.37, p[1]);
      g.add(leg);
    });
    var screen = box(reg, 0.72, 0.44, 0.05, mat(reg, ai ? '#0f172a' : '#1e293b'));
    screen.position.set(0, 1.02, -0.22);
    g.add(screen);
    var glow = box(reg, 0.64, 0.36, 0.02, mat(reg, ai ? '#22d3ee' : mix(accent, '#ffffff', 0.35), { emissive: ai ? '#0891b2' : '#000000', emissiveIntensity: ai ? 0.8 : 0 }));
    glow.position.set(0, 1.02, -0.19);
    g.add(glow);
    var kb = box(reg, 0.55, 0.03, 0.2, mat(reg, '#dbe3ef'));
    kb.position.set(0, 0.79, 0.22);
    g.add(kb);
    var chair = box(reg, 0.5, 0.09, 0.5, mat(reg, '#94a3b8'));
    chair.position.set(0, 0.46, 0.78); chair.castShadow = true;
    g.add(chair);
    var back = box(reg, 0.5, 0.42, 0.08, mat(reg, '#94a3b8'));
    back.position.set(0, 0.68, 1.0);
    g.add(back);
    var stem = box(reg, 0.08, 0.44, 0.08, mat(reg, '#64748b'));
    stem.position.set(0, 0.23, 0.78);
    g.add(stem);
    g.position.set(x, 0, z);
    return g;
  }

  function makePlant(reg, x, z, s) {
    var g = new T.Group();
    var pot = new T.Mesh(reg.geo(new T.CylinderGeometry(0.22, 0.16, 0.34, 12)), mat(reg, '#c08457'));
    pot.position.y = 0.17; pot.castShadow = true;
    g.add(pot);
    var leafMat = mat(reg, '#2f9e5f');
    for (var i = 0; i < 3; i++) {
      var leaf = new T.Mesh(reg.geo(new T.SphereGeometry(0.3 - i * 0.05, 10, 8)), leafMat);
      leaf.position.set(Math.sin(i * 2.1) * 0.12, 0.5 + i * 0.22, Math.cos(i * 2.1) * 0.12);
      leaf.scale.set(1, 0.85, 1);
      leaf.castShadow = true;
      g.add(leaf);
    }
    g.position.set(x, 0, z);
    if (s) g.scale.setScalar(s);
    return g;
  }

  function makePerson(reg, person, accent, skinIdx) {
    var g = new T.Group();
    var skin = ['#f3c9a4', '#e0ac69', '#c68642', '#8d5524', '#ffdbac'][skinIdx % 5];
    var assist = person.kind === 'assistant';
    var shirt = person.kind === 'ai' ? '#7c3aed' : (assist ? '#f59e0b' : mix(accent, '#ffffff', 0.15));
    var shirtMat = mat(reg, shirt, person.kind === 'ai' ? { emissive: '#4c1d95', emissiveIntensity: 0.25 }
      : (assist ? { emissive: '#b45309', emissiveIntensity: 0.22 } : null));
    var skinMat = mat(reg, skin);
    var darkMat = mat(reg, '#1f2937');

    var legL = new T.Group(), legR = new T.Group();
    [legL, legR].forEach(function (lg, i) {
      lg.position.set(i === 0 ? -0.12 : 0.12, 0.78, 0);
      var l = box(reg, 0.15, 0.78, 0.17, mat(reg, '#334155'));
      l.position.y = -0.39; l.castShadow = true;
      lg.add(l);
      var shoe = box(reg, 0.16, 0.08, 0.24, darkMat);
      shoe.position.set(0, -0.74, 0.04);
      lg.add(shoe);
      g.add(lg);
    });

    var torso = box(reg, 0.46, 0.58, 0.26, shirtMat);
    torso.position.y = 1.07; torso.castShadow = true;
    g.add(torso);
    var hip = box(reg, 0.44, 0.12, 0.26, mat(reg, '#334155'));
    hip.position.y = 0.79;
    g.add(hip);

    var armL = new T.Group(), armR = new T.Group();
    [armL, armR].forEach(function (ar, i) {
      ar.position.set(i === 0 ? -0.29 : 0.29, 1.3, 0);
      var a = box(reg, 0.11, 0.56, 0.13, shirtMat);
      a.position.y = -0.28; a.castShadow = true;
      ar.add(a);
      var hand = box(reg, 0.1, 0.1, 0.11, skinMat);
      hand.position.y = -0.6;
      ar.add(hand);
      g.add(ar);
    });

    var neck = box(reg, 0.12, 0.1, 0.12, skinMat);
    neck.position.y = 1.4;
    g.add(neck);
    var head = new T.Mesh(reg.geo(new T.SphereGeometry(0.17, 16, 12)), skinMat);
    head.position.y = 1.57; head.castShadow = true;
    head.scale.set(1, 1.06, 1);
    g.add(head);
    var hair = new T.Mesh(reg.geo(new T.SphereGeometry(0.175, 16, 12, 0, Math.PI * 2, 0, Math.PI * 0.62)), mat(reg, person.kind === 'ai' ? '#312e81' : (assist ? '#7c2d12' : ['#111827', '#3f2d1e', '#1f2937'][skinIdx % 3])));
    hair.position.y = 1.6;
    g.add(hair);

    var ringMat = reg.mat(new T.MeshBasicMaterial({ color: '#10b981', transparent: true, opacity: 0.5 }));
    var ring = new T.Mesh(reg.geo(new T.RingGeometry(0.42, 0.55, 24)), ringMat);
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.02;
    g.add(ring);

    return { group: g, legL: legL, legR: legR, armL: armL, armR: armR, head: head, ring: ring, ringMat: ringMat };
  }

  function availColor(a) { return a === 'busy' ? '#f59e0b' : (a === 'away' ? '#94a3b8' : '#10b981'); }

  /* ---------- world build ---------- */
  function clearWorld() {
    if (S.world) {
      S.scene.remove(S.world);
      S.world = null;
    }
    if (S.reg) S.reg.dispose();
    S.reg = new Reg();
    S.actors = []; S.hits = []; S.floors = [];
  }

  function buildWorld() {
    var opts = S.opts, state = opts.state, t = opts.t;
    var rtl = opts.lang === 'ar';
    var L = buildLayout(state.departments || []);
    S.layout = L;

    var prev = {};
    S.actors.forEach(function (a) {
      prev[a.id] = { x: a.x, z: a.z, face: a.face, mode: a.mode, timer: a.timer, path: a.path.slice(), returning: a.returning };
    });

    clearWorld();
    var reg = S.reg;
    var world = new T.Group();
    S.world = world;
    S.scene.add(world);

    /* ground */
    var groundMat = mat(reg, '#e4eaf3');
    var ground = new T.Mesh(reg.geo(new T.PlaneGeometry(L.width + 90, L.depth + 90)), groundMat);
    ground.rotation.x = -Math.PI / 2;
    ground.position.y = -0.02;
    ground.receiveShadow = true;
    world.add(ground);

    var grid = new T.GridHelper(Math.max(L.width, L.depth) + 90, Math.round((Math.max(L.width, L.depth) + 90) / 2), '#d3dcea', '#dfe7f1');
    grid.position.y = 0.001;
    world.add(grid);

    /* rooms */
    L.rooms.forEach(function (room) {
      var accent = (opts.colorOf && opts.colorOf(room.dep)) || '#6366f1';
      var members = (state.people || []).filter(function (p) { return p.deptId === room.dep.id; });
      var open = (state.tasks || []).filter(function (x) { return x.deptId === room.dep.id && x.status !== 'done'; });
      var late = open.filter(function (x) { return opts.isLate && opts.isLate(x); }).length;
      var spots = roomSpots(room, members.length);
      room.obstacles = [];

      /* carpet */
      var carpet = box(reg, room.w, 0.1, room.d, mat(reg, mix(accent, '#ffffff', room.dep.kind === 'ai' ? 0.55 : 0.64)));
      carpet.position.set(room.cx, 0.05, room.cz);
      carpet.receiveShadow = true;
      carpet.userData.deptId = room.dep.id;
      world.add(carpet);
      S.floors.push(carpet);

      /* carpet edge */
      var edge = new T.Mesh(reg.geo(new T.BoxGeometry(room.w + 0.14, 0.12, room.d + 0.14)), mat(reg, mix(accent, '#ffffff', 0.2)));
      edge.position.set(room.cx, 0.04, room.cz);
      world.add(edge);
      var carpet2 = box(reg, room.w - 0.1, 0.06, room.d - 0.1, mat(reg, mix(accent, '#ffffff', room.dep.kind === 'ai' ? 0.55 : 0.64)));
      carpet2.position.set(room.cx, 0.11, room.cz);
      carpet2.receiveShadow = true;
      world.add(carpet2);

      /* walls: back, left, right solid; front split by a door */
      var wallMat = reg.mat(new T.MeshLambertMaterial({ color: '#f8fafc', transparent: true, opacity: 0.72 }));
      var railMat = mat(reg, mix(accent, '#ffffff', 0.25));
      function wall(w, d, x, z) {
        var g = new T.Group();
        var p = box(reg, w, WALLH, d, wallMat);
        p.position.y = WALLH / 2;
        p.castShadow = false; p.receiveShadow = true;
        g.add(p);
        var rail = box(reg, w + 0.06, 0.07, d + 0.06, railMat);
        rail.position.y = WALLH;
        g.add(rail);
        var rail2 = box(reg, w + 0.06, 0.05, d + 0.06, railMat);
        rail2.position.y = 0.12;
        g.add(rail2);
        g.position.set(x, 0.1, z);
        world.add(g);
      }
      wall(room.w, 0.12, room.cx, room.z0);
      wall(0.12, room.d, room.x0, room.cz);
      wall(0.12, room.d, room.x1, room.cz);
      var sideW = (room.w - DOORW) / 2;
      wall(sideW, 0.12, room.x0 + sideW / 2, room.z1);
      wall(sideW, 0.12, room.x1 - sideW / 2, room.z1);

      /* room sign */
      var sign = makeLabel(reg, {
        title: room.dep.name,
        sub: members.length + ' ' + (members.length === 1 ? t('person_one') : t('people_word')) + ' · ' + open.length + ' ' + t('open_tasks'),
        accent: accent, rtl: rtl, w: 7.4, h: 150, fs: 40, subFs: 30
      });
      sign.position.set(room.cx, 1.15, room.z1 + 0.85);
      world.add(sign);

      if (late > 0) {
        var badge = makeLabel(reg, { title: late + ' ' + t('late'), rtl: rtl, w: 2.0, h: 130, fs: 40, bg: '#fee2e2', fg: '#b91c1c', border: '#fecaca' });
        badge.position.set(room.cx + room.w / 2 - 0.9, 2.05, room.z1 + 0.85);
        world.add(badge);
      }

      /* furniture */
      if (room.dep.kind === 'meeting') {
        var table = box(reg, 4.2, 0.12, 1.8, mat(reg, '#dbe3ef'));
        table.position.set(room.cx, 0.78, room.cz);
        table.castShadow = true; table.receiveShadow = true;
        world.add(table);
        [[-1.6, -0.7], [0, -0.7], [1.6, -0.7], [-1.6, 0.7], [0, 0.7], [1.6, 0.7]].forEach(function (p) {
          var ch = box(reg, 0.55, 0.1, 0.55, mat(reg, '#94a3b8'));
          ch.position.set(room.cx + p[0], 0.5, room.cz + p[1]);
          ch.castShadow = true;
          world.add(ch);
        });
        room.obstacles.push({ x: room.cx, z: room.cz, r: 2.4 });
        room.meetPoint = { x: room.cx, z: room.cz + 1.9 };
      } else if (room.dep.kind === 'reception') {
        var counter = box(reg, 3.2, 0.95, 0.6, mat(reg, mix(accent, '#ffffff', 0.35)));
        counter.position.set(room.cx, 0.5, room.cz - 0.4);
        counter.castShadow = true;
        world.add(counter);
        room.obstacles.push({ x: room.cx, z: room.cz - 0.4, r: 1.9 });
      }

      spots.forEach(function (sp, i) {
        var member = members[i];
        var ai = member && member.kind === 'ai';
        var desk = makeDesk(reg, sp.x, sp.z, accent, ai);
        world.add(desk);
        room.obstacles.push({ x: sp.x, z: sp.z, r: 1.05 });
        if (member) {
          sp.personId = member.id;
          sp.roomId = room.dep.id;
        }
      });

      if (!members.length && room.dep.kind !== 'meeting') {
        world.add(makePlant(reg, room.cx + 2.4, room.cz - 2.0, 1));
        world.add(makePlant(reg, room.cx - 2.4, room.cz + 1.6, 0.85));
      }

      room.spots = spots;
      room.members = members;
      room.accent = accent;
    });

    /* lounge in the last corridor */
    var lounge = { x: 0, z: L.lastCorridorZ };
    var loungeTop = new T.Mesh(reg.geo(new T.CylinderGeometry(0.95, 0.95, 0.09, 20)), mat(reg, '#e2e8f0'));
    loungeTop.position.set(lounge.x, 0.76, lounge.z);
    loungeTop.castShadow = true;
    world.add(loungeTop);
    var lstem = new T.Mesh(reg.geo(new T.CylinderGeometry(0.1, 0.1, 0.74, 10)), mat(reg, '#94a3b8'));
    lstem.position.set(lounge.x, 0.37, lounge.z);
    world.add(lstem);
    for (var s = 0; s < 4; s++) {
      var ang = s * Math.PI / 2 + 0.4;
      var st = new T.Mesh(reg.geo(new T.CylinderGeometry(0.26, 0.24, 0.44, 12)), mat(reg, mix('#0d9488', '#ffffff', 0.55)));
      st.position.set(lounge.x + Math.cos(ang) * 1.5, 0.22, lounge.z + Math.sin(ang) * 1.5);
      st.castShadow = true;
      world.add(st);
    }
    world.add(makePlant(reg, lounge.x - 3.2, lounge.z, 1.1));
    world.add(makePlant(reg, lounge.x + 3.2, lounge.z, 1.1));
    var loungeSign = makeLabel(reg, { title: t('lounge'), rtl: rtl, w: 2.6, h: 120, fs: 40, accent: '#0d9488' });
    loungeSign.position.set(lounge.x, 1.9, lounge.z - 0.2);
    world.add(loungeSign);
    S.lounge = lounge;

    /* people */
    var allSpots = [];
    L.rooms.forEach(function (r) { (r.spots || []).forEach(function (sp) { if (sp.personId) allSpots.push(sp); }); });

    (state.people || []).forEach(function (p, idx) {
      var spot = null;
      for (var i = 0; i < allSpots.length; i++) if (allSpots[i].personId === p.id) { spot = allSpots[i]; break; }
      var room = roomOf(L, spot ? spot.x : 0, spot ? spot.z : 0);
      var accent = room ? room.accent : '#6366f1';
      var home = spot ? { x: spot.standX, z: spot.standZ } : { x: -L.width / 2 + SIDE + idx * 1.4, z: L.lastCorridorZ - 1.2 };
      var built = makePerson(reg, p, accent, hash(p.id));
      var g = built.group;
      g.position.set(home.x, 0.14, home.z);
      g.rotation.y = spot ? spot.rot : Math.PI;
      world.add(g);

      var sub = p.role || '';
      if (p.kind === 'ai') sub = 'AI' + (p.role ? ' · ' + p.role : '');
      var label = makeLabel(reg, {
        title: p.name, sub: sub,
        accent: p.kind === 'assistant' ? '#d97706' : availColor(p.availability),
        bg: p.kind === 'assistant' ? 'rgba(255,251,235,0.98)' : null,
        border: p.kind === 'assistant' ? '#fcd34d' : null,
        rtl: rtl, w: 3.4, h: 132, fs: 46, subFs: 30
      });
      label.position.set(0, 2.18, 0);
      g.add(label);

      if (p.kind === 'assistant') {
        var star = makeLabel(reg, { title: '\u2605', rtl: false, center: true, w: 0.64, h: 430, fs: 300, bg: '#fde68a', fg: '#92400e', border: '#f59e0b' });
        star.position.set(0, 3.12, 0);
        g.add(star);
      }

      var bubble = makeLabel(reg, { title: '\u2026', rtl: false, w: 0.95, h: 110, fs: 64, bg: 'rgba(255,255,255,0.97)' });
      bubble.position.set(0.55, 2.62, 0);
      bubble.visible = false;
      g.add(bubble);

      var hit = new T.Mesh(reg.geo(new T.CylinderGeometry(0.55, 0.55, 2.0, 8)), reg.mat(new T.MeshBasicMaterial({ transparent: true, opacity: 0, depthWrite: false })));
      hit.position.y = 1.0;
      hit.userData.personId = p.id;
      g.add(hit);
      S.hits.push(hit);

      var keep = prev[p.id];
      var actor = {
        id: p.id, p: p, group: g, parts: built, label: label, bubble: bubble,
        x: home.x, z: home.z, home: home, homeRot: spot ? spot.rot : Math.PI,
        face: spot ? spot.rot : Math.PI, mode: 'work',
        timer: rand(2, 14), phase: rand(0, 6), walkBlend: 0,
        speed: rand(1.0, 1.45), path: [], returning: true, bob: 0,
        ringMat: built.ringMat, talk: 0
      };
      if (keep) {
        actor.x = keep.x; actor.z = keep.z; actor.face = keep.face;
        actor.mode = keep.mode; actor.timer = keep.timer;
        actor.path = keep.path; actor.returning = keep.returning;
      }
      g.position.set(actor.x, 0.14, actor.z);
      g.rotation.y = actor.face;
      S.actors.push(actor);
    });

    /* camera fit (only when the floor plan itself changed) */
    var sig = L.rooms.length + ':' + Math.round(L.width) + ':' + Math.round(L.depth);
    if (S.sig !== sig) {
      S.sig = sig;
      S.cam.tgt.set(0, 0.6, 0);
      fitCamera();
    } else if (!S.userZoom && !S.userPan) {
      fitCamera();
    }
    S.bounds = L;
  }

  /* ---------- simulation ---------- */
  function spotOf(actorId) {
    var L = S.layout;
    for (var i = 0; i < L.rooms.length; i++) {
      var sp = L.rooms[i].spots || [];
      for (var j = 0; j < sp.length; j++) if (sp[j].personId === actorId) return sp[j];
    }
    return null;
  }

  function decide(a) {
    var others = S.actors.filter(function (o) { return o !== a; });
    var away = a.p.availability === 'away';
    var busy = a.p.availability === 'busy';
    var r = Math.random();
    var target = null;

    if (!others.length || away) { a.timer = rand(18, 34); return; }

    if (r < (busy ? 0.32 : 0.62)) {
      /* go and talk to someone */
      var pick = others[Math.floor(Math.random() * others.length)];
      var stand = { x: pick.x, z: pick.z };
      var room = roomOf(S.layout, pick.x, pick.z);
      if (room) stand = { x: pick.x, z: pick.z };
      target = { x: stand.x + rand(-0.9, 0.9), z: stand.z + rand(0.9, 1.2) };
      a.talkTo = pick.id;
    } else if (r < (busy ? 0.6 : 0.82)) {
      /* coffee corner */
      target = { x: S.lounge.x + rand(-1.6, 1.6), z: S.lounge.z + rand(1.4, 2.0) };
      a.talkTo = null;
    } else {
      /* wander inside the room */
      var home = roomOf(S.layout, a.home.x, a.home.z);
      if (home) target = { x: home.cx + rand(-2.6, 2.6), z: home.cz + rand(-1.4, 2.4) };
      else target = { x: a.home.x + rand(-1.5, 1.5), z: a.home.z + rand(-1.5, 1.5) };
      a.talkTo = null;
    }
    if (!target) { a.timer = rand(10, 20); return; }
    a.path = planRoute(S.layout, { x: a.x, z: a.z }, target);
    a.mode = 'walk';
    a.returning = false;
    a.timer = 0;
  }

  function arrive(a) {
    if (a.returning) {
      a.mode = 'work';
      a.face = a.homeRot;
      a.timer = rand(9, 22);
      a.talkTo = null;
    } else {
      a.mode = 'visit';
      a.timer = rand(5, 12);
    }
  }

  function stepActor(a, dt) {
    if (a.mode === 'walk') {
      var wp = a.path[0];
      if (!wp) { arrive(a); }
      else {
        var dx = wp.x - a.x, dz = wp.z - a.z;
        var dist = Math.hypot(dx, dz);
        var step = a.speed * dt;
        if (dist <= step || dist < 1e-3) {
          a.x = wp.x; a.z = wp.z;
          a.path.shift();
          if (!a.path.length) arrive(a);
        } else {
          a.x += dx / dist * step;
          a.z += dz / dist * step;
          a.face = Math.atan2(dx, dz);
        }
        a.phase += dt * 7.2;
        a.walkBlend = Math.min(1, a.walkBlend + dt * 5);
      }
    } else {
      a.walkBlend = Math.max(0, a.walkBlend - dt * 5);
      a.timer -= dt;
      if (a.timer <= 0) {
        if (a.returning === false && a.mode === 'visit') {
          a.path = planRoute(S.layout, { x: a.x, z: a.z }, a.home);
          a.mode = 'walk';
          a.returning = true;
        } else {
          decide(a);
        }
      }
      /* face a conversation partner while visiting */
      if (a.mode === 'visit' && a.talkTo) {
        var other = S.actors.filter(function (o) { return o.id === a.talkTo; })[0];
        if (other) {
          a.face = Math.atan2(other.x - a.x, other.z - a.z);
          var dd = Math.hypot(other.x - a.x, other.z - a.z);
          if (dd < 1.7) { a.talking = true; other.talking = true; }
        }
      }
    }

    /* pose */
    var s = Math.sin(a.phase), w = a.walkBlend;
    var typing = a.mode === 'work' ? 1 : 0;
    var sway = Math.sin(S.clock * 1.7 + a.phase) * 0.05;
    a.parts.legL.rotation.x = 0.62 * s * w;
    a.parts.legR.rotation.x = -0.62 * s * w;
    a.parts.armL.rotation.x = -0.6 * s * w + typing * (-0.85 + 0.16 * Math.sin(S.clock * 7.3 + a.phase));
    a.parts.armR.rotation.x = 0.6 * s * w + typing * (-0.85 + 0.16 * Math.sin(S.clock * 7.1 + a.phase + 1.2));
    a.parts.armL.rotation.z = 0.06 + sway;
    a.parts.armR.rotation.z = -0.06 - sway;
    a.parts.head.rotation.y = a.mode === 'visit' ? Math.sin(S.clock * 1.3 + a.phase) * 0.18 : Math.sin(S.clock * 0.7 + a.phase) * 0.06;
    a.bob = w > 0.2 ? Math.abs(Math.sin(a.phase)) * 0.035 : Math.sin(S.clock * 2 + a.phase) * 0.008;

    a.group.position.set(a.x, 0.14 + a.bob, a.z);
    a.group.rotation.y = lerpAngle(a.group.rotation.y, a.face, Math.min(1, dt * 7));

    /* status ring */
    var c = availColor(a.p.availability);
    if (a.p.kind === 'ai') c = (S.opts && S.opts.aiState && S.opts.aiState(a.p) === 'connected') ? '#22d3ee' : '#94a3b8';
    if (a.p.kind === 'assistant') c = '#f59e0b';
    if (a.ringMat.color.getHexString() !== c.replace('#', '')) a.ringMat.color.set(c);
    a.ringMat.opacity = a.p.availability === 'available' ? 0.35 + 0.25 * Math.abs(Math.sin(S.clock * 1.6 + a.phase)) : 0.4;

    /* hover highlight */
    var scale = (S.hover === a.id) ? 1.12 : 1;
    a.label.scale.x += ((3.4 * scale) - a.label.scale.x) * Math.min(1, dt * 10);
    a.label.scale.y = a.label.scale.x * 132 / 512;

    /* speech bubble while talking */
    if (a.talking) { a.talk = Math.min(1, a.talk + dt * 4); } else { a.talk = Math.max(0, a.talk - dt * 3); }
    if (a.bubble) {
      a.bubble.visible = a.talk > 0.05;
      a.bubble.scale.x = 0.9 * a.talk; a.bubble.scale.y = 0.9 * a.talk * (110 / 512);
    }
    a.talking = false;
  }

  function separate() {
    for (var i = 0; i < S.actors.length; i++) {
      for (var j = i + 1; j < S.actors.length; j++) {
        var a = S.actors[i], b = S.actors[j];
        var dx = b.x - a.x, dz = b.z - a.z;
        var d = Math.hypot(dx, dz);
        if (d < 0.85 && d > 0.0001) {
          var push = (0.85 - d) * 0.5;
          dx /= d; dz /= d;
          if (a.mode !== 'work') { a.x -= dx * push; a.z -= dz * push; }
          if (b.mode !== 'work') { b.x += dx * push; b.z += dz * push; }
        }
      }
    }
  }

  var CAMDIST = 320;

  function camPos(dist) {
    var c = S.cam;
    return new T.Vector3(
      c.tgt.x + Math.sin(c.az) * Math.sin(c.pol) * dist,
      c.tgt.y + Math.cos(c.pol) * dist,
      c.tgt.z + Math.cos(c.az) * Math.sin(c.pol) * dist
    );
  }

  function applyFrustum() {
    var z = Math.max(0.2, S.cam.zoom);
    var hw = S.cam.baseW / 2 / z, hh = S.cam.baseH / 2 / z;
    S.camera.left = -hw; S.camera.right = hw;
    S.camera.top = hh; S.camera.bottom = -hh;
    S.camera.updateProjectionMatrix();
  }

  function panBy(dxPx, dyPx) {
    if (!S.canvas || !S.layout) return;
    var rect = S.canvas.getBoundingClientRect();
    var wpp = (S.cam.baseW / Math.max(0.2, S.cam.zoom)) / Math.max(1, rect.width);
    var az = S.cam.az;
    var rx = Math.cos(az), rz = -Math.sin(az);
    var fx = Math.sin(az), fz = Math.cos(az);
    var tx = S.cam.tgt.x - (rx * dxPx + fx * dyPx) * wpp;
    var tz = S.cam.tgt.z - (rz * dxPx + fz * dyPx) * wpp;
    var L = S.layout;
    S.userPan = true;
    S.cam.tgt.x = Math.max(-L.width / 2, Math.min(L.width / 2, tx));
    S.cam.tgt.z = Math.max(-L.depth / 2, Math.min(L.depth / 2, tz));
  }

  function stepCamera(dt) {
    var c = S.cam;
    if (Math.abs(c.wantZoom - c.zoom) > 0.001) {
      c.zoom += (c.wantZoom - c.zoom) * Math.min(1, dt * 7);
      applyFrustum();
    }
    S.camera.position.copy(camPos(CAMDIST));
    S.camera.lookAt(c.tgt);
  }

  /* exact framing: project the floor corners into camera space, size the frustum to them */
  function fitCamera() {
    if (!S.layout || !S.camera) return;
    var L = S.layout;
    var hw = L.width / 2 + 1.6, hd = L.depth / 2 + 1.6;
    var pts = [
      new T.Vector3(-hw, 0, -hd), new T.Vector3(hw, 0, -hd),
      new T.Vector3(-hw, 0, hd), new T.Vector3(hw, 0, hd),
      new T.Vector3(0, WALLH + 2.4, 0)
    ];
    S.camera.position.copy(camPos(CAMDIST));
    S.camera.lookAt(S.cam.tgt);
    S.camera.updateMatrixWorld(true);
    var inv = S.camera.matrixWorldInverse;
    var minX = 1e9, maxX = -1e9, minY = 1e9, maxY = -1e9;
    for (var i = 0; i < pts.length; i++) {
      var v = pts[i].clone().applyMatrix4(inv);
      if (v.x < minX) minX = v.x;
      if (v.x > maxX) maxX = v.x;
      if (v.y < minY) minY = v.y;
      if (v.y > maxY) maxY = v.y;
    }
    var w = maxX - minX, h = maxY - minY;
    var aspect = S.aspect || 1.7;
    if (w / h < aspect) w = h * aspect; else h = w / aspect;
    S.cam.baseW = w * 1.07;
    S.cam.baseH = h * 1.07;
    var initial = (S.aspect && S.aspect < 1) ? 1.45 : 1.08;
    S.cam.zoom = initial;
    S.cam.wantZoom = initial;
    applyFrustum();
  }

  function frame(now) {
    S.raf = requestAnimationFrame(frame);
    if (!S.renderer) return;
    var dt = S.last ? Math.min(0.05, (now - S.last) / 1000) : 0.016;
    S.last = now;
    S.clock += dt;
    stepCamera(dt);
    if (!S.paused) {
      for (var i = 0; i < S.actors.length; i++) stepActor(S.actors[i], dt);
      separate();
    }
    S.renderer.render(S.scene, S.camera);
  }

  /* ---------- picking ---------- */
  function pickAt(clientX, clientY) {
    if (!S.renderer || !S.hits.length) return null;
    var rect = S.canvas.getBoundingClientRect();
    var x = ((clientX - rect.left) / rect.width) * 2 - 1;
    var y = -((clientY - rect.top) / rect.height) * 2 + 1;
    var ray = new T.Raycaster();
    ray.setFromCamera(new T.Vector2(x, y), S.camera);
    var hit = ray.intersectObjects(S.hits, false);
    if (hit.length) return { type: 'person', id: hit[0].object.userData.personId };
    var floorHit = ray.intersectObjects(S.floors, false);
    if (floorHit.length) return { type: 'room', id: floorHit[0].object.userData.deptId };
    return null;
  }

  function bindInput() {
    var el = S.canvas;
    if (el.dataset.bound) return;
    el.dataset.bound = '1';

    el.addEventListener('pointerdown', function (e) {
      el.setPointerCapture && el.setPointerCapture(e.pointerId);
      S.pointers[e.pointerId] = { x: e.clientX, y: e.clientY };
      S.moved = 0;
      S.downTime = Date.now();
      if (Object.keys(S.pointers).length === 1) S.drag = { x: e.clientX, y: e.clientY };
    });

    el.addEventListener('pointermove', function (e) {
      var ids = Object.keys(S.pointers);
      if (S.pointers[e.pointerId]) {
        var prev = S.pointers[e.pointerId];
        var dx = e.clientX - prev.x, dy = e.clientY - prev.y;
        S.moved += Math.abs(dx) + Math.abs(dy);
        S.pointers[e.pointerId] = { x: e.clientX, y: e.clientY };
        if (ids.length >= 2) {
          var p1 = S.pointers[ids[0]], p2 = S.pointers[ids[1]];
          if (p1 && p2) {
            var dist = Math.hypot(p1.x - p2.x, p1.y - p2.y);
            var mid = { x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 };
            if (S.panMid) panBy(mid.x - S.panMid.x, mid.y - S.panMid.y);
            S.panMid = mid;
            if (S.pinch) { S.userZoom = true; S.cam.wantZoom = Math.max(0.35, Math.min(3.2, S.cam.wantZoom * ((dist || 1) / S.pinch))); }
            S.pinch = dist;
          }
        } else if (S.drag) {
          S.cam.az -= dx * 0.008;
          S.cam.pol = Math.max(0.22, Math.min(1.25, S.cam.pol - dy * 0.006));
        }
      } else if (!S.drag) {
        var h = pickAt(e.clientX, e.clientY);
        S.hover = h && h.type === 'person' ? h.id : null;
        el.style.cursor = h ? 'pointer' : 'grab';
      }
    });

    function endPointer(e) {
      var wasSingle = Object.keys(S.pointers).length === 1;
      delete S.pointers[e.pointerId];
      if (!Object.keys(S.pointers).length) { S.drag = null; S.pinch = null; S.panMid = null; }
      if (wasSingle && S.moved < 10 && Date.now() - S.downTime < 600) {
        var hit = pickAt(e.clientX, e.clientY);
        if (hit && S.opts) {
          if (hit.type === 'person' && S.opts.onPerson) S.opts.onPerson(hit.id);
          if (hit.type === 'room' && S.opts.onRoom) S.opts.onRoom(hit.id);
        }
      }
    }
    el.addEventListener('pointerup', endPointer);
    el.addEventListener('pointercancel', endPointer);
    el.addEventListener('wheel', function (e) {
      e.preventDefault();
      S.userZoom = true;
      S.cam.wantZoom = Math.max(0.35, Math.min(3.2, S.cam.wantZoom / (1 + e.deltaY * 0.0011)));
    }, { passive: false });
  }

  function fit() {
    if (!S.renderer || !S.host) return;
    var w = S.host.clientWidth || 800, h = S.host.clientHeight || 480;
    S.renderer.setSize(w, h, false);
    S.aspect = w / h;
    if (!S.userZoom) fitCamera(); else applyFrustum();
  }

  /* ---------- public ---------- */
  function supported() {
    try {
      var c = document.createElement('canvas');
      return !!(global.WebGLRenderingContext && (c.getContext('webgl') || c.getContext('experimental-webgl')));
    } catch (e) { return false; }
  }

  function attach(host, opts) {
    if (!host || !T) return false;
    S.opts = opts || {};
    var mobile = Math.min(global.innerWidth || 900, global.innerHeight || 700) < 700;

    if (!S.renderer) {
      if (!supported()) return false;
      try {
        S.renderer = new T.WebGLRenderer({ antialias: !mobile, powerPreference: 'high-performance' });
      } catch (e) { S.renderer = null; return false; }
      S.renderer.setPixelRatio(Math.min(global.devicePixelRatio || 1, mobile ? 2 : 2));
      S.renderer.shadowMap.enabled = true;
      S.renderer.shadowMap.type = T.PCFSoftShadowMap;
      S.canvas = S.renderer.domElement;
      S.canvas.className = 'scene-canvas';

      S.scene = new T.Scene();
      S.scene.background = new T.Color('#eaeff7');

      S.camera = new T.OrthographicCamera(-20, 20, 12, -12, 0.1, 2000);
      S.aspect = 1.7;

      var hemi = new T.HemisphereLight('#ffffff', '#c7d2e0', 1.05);
      S.scene.add(hemi);
      var dir = new T.DirectionalLight('#ffffff', 1.5);
      dir.position.set(26, 40, 20);
      dir.castShadow = true;
      dir.shadow.mapSize.set(mobile ? 1024 : 2048, mobile ? 1024 : 2048);
      var d = 46;
      dir.shadow.camera.left = -d; dir.shadow.camera.right = d;
      dir.shadow.camera.top = d; dir.shadow.camera.bottom = -d;
      dir.shadow.camera.near = 1; dir.shadow.camera.far = 160;
      dir.shadow.bias = -0.0006;
      dir.shadow.normalBias = 0.03;
      S.scene.add(dir);
      S.scene.add(dir.target);
      S.sun = dir;
      var fill = new T.DirectionalLight('#dbeafe', 0.35);
      fill.position.set(-20, 16, -18);
      S.scene.add(fill);

      bindInput();
    }

    S.host = host;
    if (S.canvas.parentNode !== host) host.appendChild(S.canvas);
    fit();
    var st = S.opts.state || {};
    var sig = [S.opts.lang,
      (st.departments || []).map(function (d) { return d.id + d.name + d.color + d.kind; }).join('|'),
      (st.people || []).map(function (p) {
        return p.id + p.name + (p.role || '') + p.kind + p.deptId + p.availability + (S.opts.aiState ? S.opts.aiState(p) : '');
      }).join('|'),
      (st.tasks || []).map(function (x) { return x.id + x.deptId + x.status + x.assigneeId; }).join('|'),
      (st.office && st.office.name) || ''
    ].join('#');
    if (S.world && S.worldSig === sig) {
      S.paused = false;
      S.last = 0;
      if (!S.raf) S.raf = requestAnimationFrame(frame);
      return true;
    }
    S.worldSig = sig;
    buildWorld();
    if (S.sun) {
      var span = Math.max(S.layout.width, S.layout.depth);
      var d2 = Math.max(46, span * 0.75);
      S.sun.shadow.camera.left = -d2; S.sun.shadow.camera.right = d2;
      S.sun.shadow.camera.top = d2; S.sun.shadow.camera.bottom = -d2;
      S.sun.shadow.camera.updateProjectionMatrix();
      S.sun.target.position.set(0, 0, 0);
    }
    S.paused = false;
    S.last = 0;
    if (!S.raf) S.raf = requestAnimationFrame(frame);
    return true;
  }

  function detach() {
    if (S.raf) { cancelAnimationFrame(S.raf); S.raf = 0; }
    if (S.canvas && S.canvas.parentNode) S.canvas.parentNode.removeChild(S.canvas);
    S.host = null;
  }

  function zoom(dir) {
    S.userZoom = true;
    S.cam.wantZoom = Math.max(0.35, Math.min(3.2, S.cam.wantZoom * (dir > 0 ? 1.25 : 0.8)));
  }

  function focus(id, z) {
    var a = null;
    for (var i = 0; i < S.actors.length; i++) if (S.actors[i].id === id) a = S.actors[i];
    if (!a) return false;
    S.cam.tgt.x = a.x;
    S.cam.tgt.z = a.z;
    S.cam.tgt.y = 0.6;
    S.userPan = true;
    S.userZoom = true;
    S.cam.wantZoom = Math.max(0.35, Math.min(3.2, z || 1.9));
    return true;
  }

  function resetView() {
    S.cam.az = -0.30; S.cam.pol = 0.72;
    S.cam.tgt.set(0, 0.6, 0);
    S.userZoom = false; S.userPan = false;
    fitCamera();
  }

  global.Office3D = {
    supported: supported, attach: attach, detach: detach, zoom: zoom, resetView: resetView, focus: focus,
    resize: fit,
    debug: function () {
      return {
        cam: { zoom: +S.cam.zoom.toFixed(2), baseW: +S.cam.baseW.toFixed(1), baseH: +S.cam.baseH.toFixed(1), az: +S.cam.az.toFixed(2), pol: +S.cam.pol.toFixed(2), aspect: +(S.aspect || 0).toFixed(2) },
        layout: S.layout ? { w: +S.layout.width.toFixed(1), d: +S.layout.depth.toFixed(1), rooms: S.layout.rooms.length } : null,
        actors: S.actors.map(function (a) {
          return { id: a.id, x: +a.x.toFixed(2), z: +a.z.toFixed(2), mode: a.mode, path: a.path.length };
        })
      };
    },
    step: function (seconds) {
      var n = Math.round((seconds || 1) / 0.05);
      for (var i = 0; i < n; i++) {
        S.clock += 0.05;
        for (var j = 0; j < S.actors.length; j++) stepActor(S.actors[j], 0.05);
        separate();
      }
      return true;
    },
    paths: function () {
      var L = S.layout, out = [];
      if (!L) return out;
      var spots = [];
      L.rooms.forEach(function (r) { if (r.spots && r.spots.length) spots.push({ room: r, sp: r.spots[0] }); });
      for (var i = 0; i < spots.length; i++) {
        for (var j = 0; j < spots.length; j++) {
          if (i === j) continue;
          out.push({
            from: spots[i].sp.roomId || spots[i].room.dep.id,
            to: spots[j].sp.roomId || spots[j].room.dep.id,
            pts: planRoute(L, { x: spots[i].sp.standX, z: spots[i].sp.standZ }, { x: spots[j].sp.standX, z: spots[j].sp.standZ })
          });
        }
      }
      return { rooms: L.rooms.map(function (r) { return { id: r.dep.id, x0: r.x0, x1: r.x1, z0: r.z0, z1: r.z1, cx: r.cx, door: DOORW }; }), routes: out };
    },
    stats: function () { return { actors: S.actors.length, rooms: S.layout ? S.layout.rooms.length : 0 }; }
  };
})(window);
