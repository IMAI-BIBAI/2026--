'use strict';
/*
 * ブラウザ・プラネタリウム（WebGL / Three.js 版）
 *
 * このファイルの構成
 *   1. 設定と状態
 *   2. 天文計算（恒星時・歳差・地平座標・大気差）… Canvas 版と同じ
 *   3. 3D の舞台（Three.js）：星・星座線・空・天の川・地面・太陽/月/惑星
 *   4. 描画のまとめ役と文字（ラベル）の表示
 *   5. 操作（ドラッグ・ズーム・キーボード・設定パネル）と、逆行確認モード
 *   6. 自己テスト（index.html?test で実行）
 *   7. 起動
 *   （末尾）星のデータ
 *
 * Canvas 版との違い
 *   - 3D カメラ（透視投影）で、観測者を中心とした球の内側を見る
 *   - 星の位置の変換（歳差・恒星時・大気差）は GPU（シェーダー）で毎フレーム計算する
 *   - 天の川と空の色は画素ごとに計算する
 *   - 月は 3D の球に太陽の方向から光を当てて、満ち欠けを表す
 *
 * 星のデータ：d3-celestial（Olaf Frohn, BSD-3-Clause）のデータを変換して埋め込み。
 *   恒星は Hipparcos 星表の 6 等星まで。座標は J2000.0 分点。
 */

// ===== 1. 設定と状態 =====

const DEG = Math.PI / 180;

const state = {
  date: new Date(), // 表示している日時
  lat: 35.6895, // 観測地の緯度（北が正）
  lon: 139.6917, // 観測地の経度（東が正）
  placeName: '東京',
  view: { az: 180, alt: 30, fov: 90 }, // 視線の方位角・高度と視野（度、画面の短い辺の方向）
  limitMag: 5.0, // 見える星の限界等級
  speed: 1, // 時間の進む速さ（1 = 実時間、0 = 停止）
  playSpeed: 1, // 再生ボタンを押したときの速さ（速さの選択欄の値）
  selected: null, // クリックで選んだ天体 { kind: 'star', index } または { kind: 'body', id }
  show: {
    lines: true, // 星座線
    conNames: true, // 星座名
    starNames: true, // 星の名前
    ground: true, // 地面・地平線・方角
    milkyWay: true, // 天の川
    planets: true, // 太陽・月・惑星
    atmosphere: true, // 時間帯に応じた空の色
  },
};

// 3D カメラは視野を広げすぎると端が大きく引き伸ばされるので 100° まで
const VIEW_LIMITS = { minAlt: -20, maxAlt: 90, minFov: 5, maxFov: 100 };

// ===== 2. 天文計算 =====

function clamp(x, lo, hi) {
  return x < lo ? lo : x > hi ? hi : x;
}

function norm360(x) {
  x %= 360;
  return x < 0 ? x + 360 : x;
}

// ユリウス日（UT）
function julianDay(date) {
  return date.getTime() / 86400000 + 2440587.5;
}

// グリニッジ平均恒星時（度）IAU 1982 の式（Meeus『天体計算セミナー』12.4）
function gmstDeg(jd) {
  const d = jd - 2451545.0;
  const T = d / 36525;
  return norm360(280.46061837 + 360.98564736629 * d + 0.000387933 * T * T - (T * T * T) / 38710000);
}

// 歳差行列：J2000.0 の赤道座標 → その日の平均赤道座標（IAU 1976, Meeus 21.2）
function precessionMatrix(jd) {
  const T = (jd - 2451545.0) / 36525;
  const as = DEG / 3600;
  const zeta = (2306.2181 * T + 0.30188 * T * T + 0.017998 * T * T * T) * as;
  const z = (2306.2181 * T + 1.09468 * T * T + 0.018203 * T * T * T) * as;
  const th = (2004.3109 * T - 0.42665 * T * T - 0.041833 * T * T * T) * as;
  const cZe = Math.cos(zeta), sZe = Math.sin(zeta);
  const cZ = Math.cos(z), sZ = Math.sin(z);
  const cT = Math.cos(th), sT = Math.sin(th);
  return [
    cZe * cT * cZ - sZe * sZ, -sZe * cT * cZ - cZe * sZ, -sT * cZ,
    cZe * cT * sZ + sZe * cZ, -sZe * cT * sZ + cZe * cZ, -sT * sZ,
    cZe * sT, -sZe * sT, cT,
  ];
}

function mul3(A, B) {
  const C = new Array(9);
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      C[i * 3 + j] = A[i * 3] * B[j] + A[i * 3 + 1] * B[3 + j] + A[i * 3 + 2] * B[6 + j];
    }
  }
  return C;
}

// J2000 赤道座標 → 地平座標（東・北・天頂の 3 成分）へ変換する行列
//   歳差を補正してから、地方恒星時と緯度で回す
function horizonMatrix(date, latDeg, lonDeg) {
  const jd = julianDay(date);
  const P = precessionMatrix(jd);
  const th = (gmstDeg(jd) + lonDeg) * DEG; // 地方恒星時
  const ph = latDeg * DEG;
  const st = Math.sin(th), ct = Math.cos(th);
  const sp = Math.sin(ph), cp = Math.cos(ph);
  const H = [
    -st, ct, 0, // 東
    -sp * ct, -sp * st, cp, // 北
    cp * ct, cp * st, sp, // 天頂
  ];
  return mul3(H, P);
}

// 赤経・赤緯（度）→ 単位ベクトル
function radecToVec(raDeg, decDeg) {
  const a = raDeg * DEG, d = decDeg * DEG;
  return [Math.cos(d) * Math.cos(a), Math.cos(d) * Math.sin(a), Math.sin(d)];
}

// 大気差（度）：地平線近くの天体が浮き上がって見える量。Saemundsson の式
function refractionDeg(altDeg) {
  if (altDeg < -2) return 0;
  const h = Math.max(altDeg, -1.9);
  return Math.max(0, 1.02 / Math.tan((h + 10.3 / (h + 5.11)) * DEG) / 60);
}

// J2000 単位ベクトルの並び src を、行列 M で地平座標に変換して out に入れる（大気差込み）
function transformToHorizon(M, src, out) {
  for (let i = 0; i < src.length; i += 3) {
    const x = src[i], y = src[i + 1], z = src[i + 2];
    let e = M[0] * x + M[1] * y + M[2] * z;
    let n = M[3] * x + M[4] * y + M[5] * z;
    let u = M[6] * x + M[7] * y + M[8] * z;
    if (u > -0.035) {
      const alt = Math.asin(clamp(u, -1, 1)) / DEG;
      const alt2 = (alt + refractionDeg(alt)) * DEG;
      const h0 = Math.sqrt(e * e + n * n);
      if (h0 > 1e-9) {
        const f = Math.cos(alt2) / h0;
        e *= f;
        n *= f;
      }
      u = Math.sin(alt2);
    }
    out[i] = e;
    out[i + 1] = n;
    out[i + 2] = u;
  }
}

// 太陽の簡易位置（その日の分点の赤経・赤緯、度）。精度 0.01° 程度
//   Astronomy Engine が読み込めなかったときの空の色の計算に使う
function approxSunRaDec(date) {
  const n = julianDay(date) - 2451545.0;
  const L = 280.46 + 0.9856474 * n;
  const g = (357.528 + 0.9856003 * n) * DEG;
  const lam = (L + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * DEG;
  const eps = (23.439 - 0.0000004 * n) * DEG;
  return {
    ra: norm360(Math.atan2(Math.cos(eps) * Math.sin(lam), Math.cos(lam)) / DEG),
    dec: Math.asin(Math.sin(eps) * Math.sin(lam)) / DEG,
  };
}

// 地平座標ベクトル → 高度・方位角（度、方位は北 0°・東 90°）
function vecToAltAz(e, n, u) {
  return { alt: Math.asin(clamp(u, -1, 1)) / DEG, az: norm360(Math.atan2(e, n) / DEG) };
}

function altAzToVec(altDeg, azDeg) {
  const h = altDeg * DEG, a = azDeg * DEG;
  return [Math.cos(h) * Math.sin(a), Math.cos(h) * Math.cos(a), Math.sin(h)];
}

// B-V 色指数 → 星の色（青白〜赤）
const BV_COLORS = [
  [-0.4, [155, 176, 255]],
  [0.0, [202, 215, 255]],
  [0.4, [248, 247, 255]],
  [0.8, [255, 236, 214]],
  [1.2, [255, 214, 170]],
  [1.6, [255, 190, 127]],
  [2.0, [255, 170, 100]],
];

function bvToRgb(bv) {
  bv = clamp(bv, -0.4, 2.0);
  for (let i = 1; i < BV_COLORS.length; i++) {
    const [b1, c1] = BV_COLORS[i];
    if (bv <= b1) {
      const [b0, c0] = BV_COLORS[i - 1];
      const t = (bv - b0) / (b1 - b0);
      return c0.map((v, k) => Math.round(v + (c1[k] - v) * t));
    }
  }
  return BV_COLORS[BV_COLORS.length - 1][1];
}


// ===== 3. 3D の舞台（Three.js） =====
// 座標の決まり：地平座標（東・北・天頂）を Three.js の (x = 東, y = 天頂, z = -北) に置く。
// カメラは原点（観測者の目）にあり、星は半径 SKY_RADIUS の球面上にある。

const SKY_RADIUS = 100;
const canvas = typeof document !== 'undefined' ? document.getElementById('sky') : null; // WebGL で描く
const overlay = typeof document !== 'undefined' ? document.getElementById('labels') : null; // 文字を描く
let octx = null;
let renderer, scene, camera;
let dpr = 1;

// 地平座標ベクトル → Three.js の位置
function enuToWorld(e, n, u, r = SKY_RADIUS) {
  return new THREE.Vector3(e * r, u * r, -n * r);
}

// J2000 → 地平座標の行列。すべてのシェーダーで同じものを使う（時刻・場所が変わったときだけ更新）
const sharedM = { value: null };

// シェーダー共通部分：歳差・恒星時の行列をかけたあと、大気差で高度を持ち上げる（Canvas 版の refractionDeg と同じ式）
const GLSL_COMMON = /* glsl */ `
  uniform mat3 uM;
  vec3 applyRefraction(vec3 v) {
    if (v.z < -0.035) return v;
    float alt = degrees(asin(clamp(v.z, -1.0, 1.0)));
    float h = max(alt, -1.9);
    float R = max(0.0, 1.02 / tan(radians(h + 10.3 / (h + 5.11))) / 60.0);
    float alt2 = radians(alt + R);
    float h0 = length(v.xy);
    vec2 xy = h0 > 1e-6 ? v.xy * (cos(alt2) / h0) : v.xy;
    return vec3(xy, sin(alt2));
  }
  vec3 enuToWorld(vec3 v) { return vec3(v.x, v.z, -v.y) * ${SKY_RADIUS.toFixed(1)}; }
`;

// --- 星 ---
const stars = { count: 0, j2000: null, mag: null, hip: null, points: null };

const STAR_VERTEX = /* glsl */ `
  ${GLSL_COMMON}
  attribute float aMag;
  attribute vec3 aColor;
  uniform float uLimit;      // 見える限界の等級
  uniform float uZoomBoost;  // 拡大したときに星を少し大きく
  uniform float uGroundU;    // これより低い星は描かない（地平線）
  uniform float uPixelRatio;
  varying vec3 vColor;
  varying float vAlpha;
  varying float vRadius;
  varying float vSize;
  void main() {
    vec3 enu = applyRefraction(uM * position);
    float d = uLimit - aMag; // 限界等級までの余裕
    if (d < 0.0 || enu.z < uGroundU - 0.01) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0); // 画面の外へ
      gl_PointSize = 0.0;
      return;
    }
    gl_Position = projectionMatrix * viewMatrix * vec4(enuToWorld(enu), 1.0);
    float r = (0.45 + 0.42 * pow(d, 1.15)) * uZoomBoost; // Canvas 版と同じ大きさの決め方
    vAlpha = clamp(0.25 + d * 0.6, 0.25, 1.0);
    vColor = aColor;
    vRadius = r * uPixelRatio;
    vSize = (r > 1.8 ? r * 5.0 : r * 2.0 + 2.0) * uPixelRatio; // 明るい星は光芒の分だけ大きく
    gl_PointSize = vSize;
  }
`;

const STAR_FRAGMENT = /* glsl */ `
  varying vec3 vColor;
  varying float vAlpha;
  varying float vRadius;
  varying float vSize;
  void main() {
    float dist = length(gl_PointCoord - 0.5) * vSize; // 中心からの距離（ピクセル）
    float core = 1.0 - smoothstep(vRadius - 0.6, vRadius + 0.6, dist);
    float glow = vRadius > 1.8 ? exp(-dist * dist / (vRadius * vRadius * 2.2)) * 0.55 : 0.0;
    float a = (core + glow) * vAlpha;
    if (a < 0.003) discard;
    gl_FragColor = vec4(mix(vColor, vec3(1.0), core * 0.12), a); // 芯だけ少し白く
  }
`;

function prepareStars() {
  const n = STAR_DATA.length;
  stars.count = n;
  stars.j2000 = new Float32Array(n * 3);
  stars.mag = new Float32Array(n);
  stars.hip = new Int32Array(n);
  const colors = new Float32Array(n * 3);
  STAR_DATA.forEach(([ra, dec, mag, bv, hip], i) => {
    stars.j2000.set(radecToVec(ra, dec), i * 3);
    stars.mag[i] = mag;
    stars.hip[i] = hip;
    colors.set(bvToRgb(bv).map((c) => c / 255), i * 3);
  });
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(stars.j2000, 3));
  geometry.setAttribute('aMag', new THREE.BufferAttribute(stars.mag, 1));
  geometry.setAttribute('aColor', new THREE.BufferAttribute(colors, 3));
  stars.points = new THREE.Points(geometry, makeStarMaterial());
  stars.points.frustumCulled = false; // 位置はシェーダーで決まるので、Three.js の画面外判定は使わない
  stars.points.renderOrder = 2;
  scene.add(stars.points);
}

function makeStarMaterial() {
  return new THREE.ShaderMaterial({
    uniforms: {
      uM: sharedM,
      uLimit: { value: 5 },
      uZoomBoost: { value: 1 },
      uGroundU: { value: 0 },
      uPixelRatio: { value: 1 },
    },
    vertexShader: STAR_VERTEX,
    fragmentShader: STAR_FRAGMENT,
    transparent: true,
    depthTest: false,
    depthWrite: false,
    blending: THREE.AdditiveBlending, // 光を足し合わせる
  });
}

// --- 星座線・星座名・星の名前 ---
const constellations = { lines: null, labelJ2000: null, labelHor: null, labelNames: [] };
const namedStars = { index: [], names: [], j2000: null, hor: null };

function prepareConstellations() {
  const verts = [];
  Object.values(CONSTELLATION_LINES).forEach((segs) => {
    segs.forEach((seg) => {
      for (let k = 1; k < seg.length; k++) {
        verts.push(...radecToVec(...seg[k - 1]), ...radecToVec(...seg[k]));
      }
    });
  });
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(verts), 3));
  const material = new THREE.ShaderMaterial({
    uniforms: { uM: sharedM, uOpacity: { value: 0.45 } },
    vertexShader: /* glsl */ `
      ${GLSL_COMMON}
      varying float vUp;
      void main() {
        vec3 enu = applyRefraction(uM * position);
        vUp = enu.z;
        gl_Position = projectionMatrix * viewMatrix * vec4(enuToWorld(enu), 1.0);
      }`,
    fragmentShader: /* glsl */ `
      uniform float uOpacity;
      varying float vUp;
      void main() {
        if (vUp < 0.0) discard; // 地平線より下は描かない
        gl_FragColor = vec4(0.43, 0.59, 0.9, uOpacity);
      }`,
    transparent: true,
    depthTest: false,
    depthWrite: false,
  });
  constellations.lines = new THREE.LineSegments(geometry, material);
  constellations.lines.frustumCulled = false;
  constellations.lines.renderOrder = 1;
  scene.add(constellations.lines);

  // 文字の位置は CPU で計算する（数が少ないので軽い）
  const labels = [];
  Object.values(CONSTELLATION_NAMES).forEach(([name, ra, dec]) => {
    constellations.labelNames.push(name);
    labels.push(...radecToVec(ra, dec));
  });
  constellations.labelJ2000 = new Float32Array(labels);
  constellations.labelHor = new Float32Array(labels.length);

  const vecs = [];
  for (let i = 0; i < stars.count; i++) {
    const name = STAR_NAMES[stars.hip[i]];
    if (!name) continue;
    namedStars.index.push(i);
    namedStars.names.push(name);
    vecs.push(stars.j2000[i * 3], stars.j2000[i * 3 + 1], stars.j2000[i * 3 + 2]);
  }
  namedStars.j2000 = new Float32Array(vecs);
  namedStars.hor = new Float32Array(vecs.length);
}

// --- 空（天の川・空の色）：大きな球の内側に、画素ごとに色を計算して塗る ---
const MW_LEVEL_ALPHA = [0, 0.05, 0.08, 0.11, 0.14, 0.18]; // 天の川の明るさの段階ごとの濃さ
let skyDome = null;

// 天の川の点を、赤経・赤緯の地図（正距円筒図）の画像に描いておく。空のシェーダーがこれを読む
function makeMilkyWayTexture() {
  const W = 2048, H = 1024;
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const g = c.getContext('2d');
  g.fillStyle = '#000';
  g.fillRect(0, 0, W, H);
  // ぼかした光の粒
  const sprite = document.createElement('canvas');
  sprite.width = sprite.height = 64;
  const sg = sprite.getContext('2d');
  const grad = sg.createRadialGradient(32, 32, 0, 32, 32, 32);
  grad.addColorStop(0, 'rgba(255,255,255,1)');
  grad.addColorStop(0.5, 'rgba(255,255,255,0.45)');
  grad.addColorStop(1, 'rgba(255,255,255,0)');
  sg.fillStyle = grad;
  sg.fillRect(0, 0, 64, 64);

  g.globalCompositeOperation = 'lighter';
  const sizeY = ((1.2 * 2.6) / 180) * H; // 点の間隔の約 2.6 倍の大きさでぼかす（Canvas 版と同じ）
  for (let i = 0; i < MILKY_WAY_POINTS.length; i += 3) {
    const ra = MILKY_WAY_POINTS[i], dec = MILKY_WAY_POINTS[i + 1];
    g.globalAlpha = MW_LEVEL_ALPHA[MILKY_WAY_POINTS[i + 2]];
    const x = (ra / 360) * W, y = ((90 - dec) / 180) * H;
    const sizeX = Math.min(W, sizeY / Math.max(Math.cos(dec * DEG), 0.05)); // 地図の上下ほど横に伸びる
    for (const shift of [-W, 0, W]) {
      // 左右の端をまたぐ点は反対側にも描く
      if (x + shift + sizeX / 2 < 0 || x + shift - sizeX / 2 > W) continue;
      g.drawImage(sprite, x + shift - sizeX / 2, y - sizeY / 2, sizeX, sizeY);
    }
  }
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.minFilter = THREE.LinearFilter; // 赤経 0° の継ぎ目に線が出ないよう、縮小画像は使わない
  tex.generateMipmaps = false;
  return tex;
}

function prepareSky() {
  const material = new THREE.ShaderMaterial({
    uniforms: {
      uMInv: { value: new THREE.Matrix3() }, // 地平座標 → J2000（天の川の画像を引くため）
      uZenith: { value: new THREE.Vector3() },
      uHorizon: { value: new THREE.Vector3() },
      uSunDir: { value: new THREE.Vector3(0, -1, 0) },
      uSunGlow: { value: 0 },
      uMilkyWay: { value: makeMilkyWayTexture() },
      uMilkyWayVis: { value: 1 },
    },
    vertexShader: /* glsl */ `
      varying vec3 vDir;
      void main() {
        vDir = position;
        gl_Position = projectionMatrix * viewMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: /* glsl */ `
      uniform mat3 uMInv;
      uniform vec3 uZenith, uHorizon, uSunDir;
      uniform float uSunGlow, uMilkyWayVis;
      uniform sampler2D uMilkyWay;
      varying vec3 vDir;
      void main() {
        vec3 d = normalize(vDir);
        vec3 enu = vec3(d.x, -d.z, d.y);
        float alt = asin(clamp(enu.z, -1.0, 1.0));
        // 天頂 → 地平線のグラデーション（Canvas 版と同じく途中で 35% 混ぜた色を通る）
        float t = clamp(1.0 - alt / 1.5708, 0.0, 1.0);
        vec3 mid = mix(uZenith, uHorizon, 0.35);
        vec3 col = t < 0.65 ? mix(uZenith, mid, t / 0.65) : mix(mid, uHorizon, (t - 0.65) / 0.35);
        // 朝焼け・夕焼け：太陽のまわりを暖かい色に
        float s = max(dot(d, uSunDir), 0.0);
        col += vec3(1.0, 0.62, 0.35) * uSunGlow * (0.55 * pow(s, 24.0) + 0.18 * pow(s, 4.0));
        // 天の川：この方向の赤経・赤緯で画像を引く。地平線近くは大気で暗くなる
        if (uMilkyWayVis > 0.0) {
          vec3 eq = uMInv * enu;
          vec2 uv = vec2(fract(atan(eq.y, eq.x) / 6.2831853), 0.5 + asin(clamp(eq.z, -1.0, 1.0)) / 3.1415927);
          float mw = texture2D(uMilkyWay, uv).r;
          col += vec3(0.78, 0.82, 0.98) * mw * uMilkyWayVis * clamp(enu.z * 4.0 + 0.15, 0.0, 1.0);
        }
        gl_FragColor = vec4(col, 1.0);
      }`,
    side: THREE.BackSide,
    transparent: true,
    depthTest: false,
    depthWrite: false,
  });
  skyDome = new THREE.Mesh(new THREE.SphereGeometry(SKY_RADIUS * 4, 64, 32), material);
  skyDome.renderOrder = 0;
  scene.add(skyDome);
}

// --- 地面と地平線 ---
const ground = { mesh: null, line: null };

function prepareGround() {
  // 下半分の球（地平線より下を覆う）
  const geometry = new THREE.SphereGeometry(SKY_RADIUS * 2, 64, 16, 0, Math.PI * 2, Math.PI / 2, Math.PI / 2);
  ground.mesh = new THREE.Mesh(
    geometry,
    new THREE.ShaderMaterial({
      uniforms: { uColor: { value: new THREE.Vector3(0.043, 0.059, 0.051) } },
      vertexShader: 'void main() { gl_Position = projectionMatrix * viewMatrix * vec4(position, 1.0); }',
      fragmentShader: 'uniform vec3 uColor; void main() { gl_FragColor = vec4(uColor, 1.0); }',
      side: THREE.BackSide,
      transparent: true,
      depthTest: false,
      depthWrite: false,
    })
  );
  ground.mesh.renderOrder = 10; // 星より後に描いて、地平線の下を隠す
  scene.add(ground.mesh);

  const pts = [];
  for (let k = 0; k <= 256; k++) {
    const a = (k / 256) * Math.PI * 2;
    pts.push(new THREE.Vector3(Math.sin(a) * SKY_RADIUS * 1.5, 0, -Math.cos(a) * SKY_RADIUS * 1.5));
  }
  ground.line = new THREE.Line(
    new THREE.BufferGeometry().setFromPoints(pts),
    new THREE.ShaderMaterial({
      vertexShader: 'void main() { gl_Position = projectionMatrix * viewMatrix * vec4(position, 1.0); }',
      fragmentShader: 'void main() { gl_FragColor = vec4(0.51, 0.67, 0.55, 0.55); }',
      transparent: true,
      depthTest: false,
      depthWrite: false,
    })
  );
  ground.line.renderOrder = 11;
  scene.add(ground.line);
}

// --- 太陽・月・惑星の 3D の物体 ---
const bodyObjects = { sun: null, moon: null, moonLight: null, planets: null };
const PLANET_IDS = ['Mercury', 'Venus', 'Mars', 'Jupiter', 'Saturn', 'Uranus', 'Neptune'];

function makeGlowTexture(stops) {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const g = c.getContext('2d');
  const grad = g.createRadialGradient(64, 64, 0, 64, 64, 64);
  stops.forEach(([t, color]) => grad.addColorStop(t, color));
  g.fillStyle = grad;
  g.fillRect(0, 0, 128, 128);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

// "#rrggbb" → [0〜1, 0〜1, 0〜1]（シェーダーにそのまま渡す色）
function hexToRgb01(hex) {
  return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
}

function prepareBodies() {
  // 太陽：光のにじみを含めた 1 枚の画像
  bodyObjects.sun = new THREE.Sprite(
    new THREE.SpriteMaterial({
      map: makeGlowTexture([
        [0, 'rgba(255,250,230,1)'],
        [0.16, 'rgba(255,243,196,1)'],
        [0.19, 'rgba(255,235,170,0.45)'],
        [0.45, 'rgba(255,230,160,0.12)'],
        [1, 'rgba(255,230,160,0)'],
      ]),
      transparent: true,
      depthTest: false,
      depthWrite: false,
    })
  );
  bodyObjects.sun.renderOrder = 3;
  scene.add(bodyObjects.sun);

  // 月：球に太陽の方向から光を当てると、自然に満ち欠けの形になる
  bodyObjects.moon = new THREE.Mesh(
    new THREE.SphereGeometry(1, 48, 24),
    new THREE.MeshLambertMaterial({ color: 0xf4f1e0, transparent: true, depthTest: false, depthWrite: false })
  );
  bodyObjects.moon.renderOrder = 3;
  scene.add(bodyObjects.moon);
  bodyObjects.moonLight = new THREE.DirectionalLight(0xffffff, 3.2);
  scene.add(bodyObjects.moonLight, bodyObjects.moonLight.target);
  scene.add(new THREE.AmbientLight(0x8890b0, 0.12)); // 地球照：暗い部分もうっすら見える

  // 惑星：色と大きさを持つ点
  const n = PLANET_IDS.length;
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(n * 3), 3));
  geometry.setAttribute('aSize', new THREE.BufferAttribute(new Float32Array(n), 1));
  geometry.setAttribute(
    'aColor',
    new THREE.BufferAttribute(
      new Float32Array(PLANET_IDS.flatMap((id) => hexToRgb01(BODIES.find((b) => b.id === id).color))),
      3
    )
  );
  bodyObjects.planets = new THREE.Points(
    geometry,
    new THREE.ShaderMaterial({
      uniforms: { uPixelRatio: { value: 1 } },
      vertexShader: /* glsl */ `
        attribute float aSize;
        attribute vec3 aColor;
        uniform float uPixelRatio;
        varying vec3 vColor;
        varying float vSize;
        void main() {
          vColor = aColor;
          vSize = aSize * uPixelRatio;
          gl_PointSize = aSize > 0.0 ? vSize + 2.0 : 0.0;
          gl_Position = aSize > 0.0 ? projectionMatrix * viewMatrix * vec4(position, 1.0) : vec4(2.0, 2.0, 2.0, 1.0);
        }`,
      fragmentShader: /* glsl */ `
        varying vec3 vColor;
        varying float vSize;
        void main() {
          float dist = length(gl_PointCoord - 0.5) * (vSize + 2.0);
          float a = 1.0 - smoothstep(vSize / 2.0 - 0.7, vSize / 2.0 + 0.7, dist);
          if (a < 0.01) discard;
          gl_FragColor = vec4(vColor, a);
        }`,
      transparent: true,
      depthTest: false,
      depthWrite: false,
    })
  );
  bodyObjects.planets.frustumCulled = false;
  bodyObjects.planets.renderOrder = 3;
  scene.add(bodyObjects.planets);
}

// --- 太陽・月・惑星（Astronomy Engine で計算） ---
const BODIES = [
  { id: 'Sun', name: '太陽', color: '#fff3c4' },
  { id: 'Moon', name: '月', color: '#f4f1e0' },
  { id: 'Mercury', name: '水星', color: '#d8c8b0' },
  { id: 'Venus', name: '金星', color: '#fff6dc' },
  { id: 'Mars', name: '火星', color: '#ff9a6a' },
  { id: 'Jupiter', name: '木星', color: '#f3dcb5' },
  { id: 'Saturn', name: '土星', color: '#ecd59c' },
  { id: 'Uranus', name: '天王星', color: '#b5e3e8' },
  { id: 'Neptune', name: '海王星', color: '#9fb8ff' },
];
const hasAstronomy = typeof Astronomy !== 'undefined';
// 計算結果：{ body, e, n, u, mag, phase }（e, n, u は大気差込みの地平座標）
let bodyPositions = [];
let sunAltitude = -90;

function updateBodies() {
  bodyPositions = [];
  if (hasAstronomy) {
    const observer = new Astronomy.Observer(state.lat, skyLongitude(), 0);
    for (const body of BODIES) {
      if (hiddenInRetro(body.id)) continue;
      const equ = Astronomy.Equator(body.id, state.date, observer, true, true);
      const hor = Astronomy.Horizon(state.date, observer, equ.ra, equ.dec, 'normal');
      const [e, n, u] = altAzToVec(hor.altitude, hor.azimuth);
      const illum = Astronomy.Illumination(body.id, state.date);
      bodyPositions.push({ body, e, n, u, mag: illum.mag, phase: illum.phase_fraction });
      if (body.id === 'Sun') sunAltitude = hor.altitude;
    }
  } else {
    // ライブラリが読めないときは太陽の高度だけ自前で計算（空の色に使う）
    const sun = approxSunRaDec(state.date);
    const v = new Float32Array(3);
    transformToHorizon(skyCache.matrix, new Float32Array(radecToVec(sun.ra, sun.dec)), v);
    sunAltitude = vecToAltAz(v[0], v[1], v[2]).alt;
  }
}


// --- 時刻・場所が変わったときだけ計算し直す ---
// 星や星座線の位置は GPU が計算するので、CPU は行列 1 つと文字の位置（数百個）だけ計算すればよい
const skyCache = { key: '', matrix: null };

function updateSkyPositions() {
  const lon = skyLongitude();
  const key = `${state.date.getTime()}|${state.lat}|${lon}`;
  if (key === skyCache.key) return;
  skyCache.key = key;
  const M = horizonMatrix(state.date, state.lat, lon);
  skyCache.matrix = M;
  sharedM.value.set(...M); // Matrix3.set は行ごとの並びで受け取る
  skyDome.material.uniforms.uMInv.value.set(...M).transpose(); // 回転行列なので逆行列 = 転置
  transformToHorizon(M, constellations.labelJ2000, constellations.labelHor);
  transformToHorizon(M, namedStars.j2000, namedStars.hor);
  updateBodies();
}

// 1 つの星の地平座標（大気差込み）。クリックしたときなど、必要なときだけ計算する
function starHor(i) {
  const out = new Float32Array(3);
  transformToHorizon(skyCache.matrix, stars.j2000.subarray(i * 3, i * 3 + 3), out);
  return out;
}

// --- 空の明るさ ---
// 太陽の高度に応じた [太陽高度, 天頂の色, 地平線の色]
const SKY_COLORS = [
  [-18, [2, 4, 10], [8, 12, 26]],
  [-12, [5, 9, 26], [22, 30, 60]],
  [-6, [16, 28, 68], [105, 78, 92]],
  [-2, [38, 66, 126], [215, 140, 92]],
  [3, [68, 126, 205], [190, 208, 232]],
  [15, [48, 116, 214], [168, 202, 238]],
];

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function skyColorsFor(sunAlt) {
  const k = SKY_COLORS;
  if (sunAlt <= k[0][0]) return [k[0][1], k[0][2]];
  for (let i = 1; i < k.length; i++) {
    if (sunAlt <= k[i][0]) {
      const t = (sunAlt - k[i - 1][0]) / (k[i][0] - k[i - 1][0]);
      return [1, 2].map((c) => k[i - 1][c].map((v, j) => lerp(v, k[i][c][j], t)));
    }
  }
  return [k[k.length - 1][1], k[k.length - 1][2]];
}

// 0（夜）〜 1（昼）
function daylight() {
  if (!showsSkyColor()) return 0;
  return clamp((sunAltitude + 18) / 18, 0, 1);
}

// 空が明るいと暗い星は見えない。太陽高度から決まる「見える限界の等級」
function skyLimitMag() {
  if (!showsSkyColor()) return 99;
  const s = sunAltitude;
  if (s <= -18) return 99;
  if (s <= -12) return lerp(4, 7, (-12 - s) / 6);
  if (s <= -6) return lerp(1.5, 4, (-6 - s) / 6);
  if (s <= 0) return lerp(-1.5, 1.5, -s / 6);
  return -1.5;
}

// ズームすると暗い星まで見えるようにする（双眼鏡で覗くイメージ）
function effectiveLimitMag() {
  const zoom = Math.max(0, Math.log10(90 / state.view.fov));
  return Math.min(state.limitMag, skyLimitMag()) + zoom * 1.5;
}


// --- 画面上部の情報 ---
const DIRECTIONS = ['北', '北東', '東', '南東', '南', '南西', '西', '北西'];

function directionName(az) {
  return DIRECTIONS[Math.round(norm360(az) / 45) % 8];
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function formatDate(d) {
  return `${d.getFullYear()}/${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

// 日付入力欄の形式（端末の時刻帯）
function toInputValue(d) {
  return `${String(d.getFullYear()).padStart(4, '0')}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

// 画面の文字は変わったときだけ書き換える（毎フレーム DOM を触らないように）
function setText(el, text) {
  if (el.textContent !== text) el.textContent = text;
}

function updateStatus() {
  if (retro.on) {
    updateRetroStatus();
    return;
  }
  const v = state.view;
  setText(document.getElementById('status-time'), `${formatDate(state.date)}　${state.placeName}`);
  setText(
    document.getElementById('status-view'),
    `${v.alt >= 80 ? '真上' : directionName(v.az)}の空・高度 ${Math.round(v.alt)}°・視野 ${Math.round(v.fov)}°`
  );
  const dateInput = document.getElementById('input-date');
  if (document.activeElement !== dateInput) {
    const value = toInputValue(state.date);
    if (dateInput.value !== value) dateInput.value = value;
  }
  setText(document.getElementById('play-icon'), state.speed === 0 ? '▶' : '❚❚');
  setText(document.getElementById('play-label'), state.speed === 0 ? '再生' : '停止');
}

// --- クリックした天体の情報 ---
function bvColorName(bv) {
  if (bv < 0) return '青白';
  if (bv < 0.3) return '白';
  if (bv < 0.8) return '黄白〜黄';
  if (bv < 1.4) return 'オレンジ';
  return '赤';
}

function altAzText(e, n, u) {
  const { alt, az } = vecToAltAz(e, n, u);
  return `高度 ${alt.toFixed(1)}°・方位 ${az.toFixed(1)}°（${directionName(az)}）`;
}


// ===== 4. 描画のまとめ役と文字（ラベル）の表示 =====

// --- カメラ ---
// state.view.fov は「画面の短い辺の方向の視野」。Three.js のカメラは縦方向の視野なので換算する
function updateCamera(w, h) {
  const aspect = w / h;
  const fov = state.view.fov;
  camera.aspect = aspect;
  camera.fov = h <= w ? fov : (2 * Math.atan(Math.tan((fov * DEG) / 2) / aspect)) / DEG;
  camera.updateProjectionMatrix();
  // 方位角で左右に回し（Y 軸）、高度で上下に傾ける（X 軸）
  camera.rotation.set(state.view.alt * DEG, -state.view.az * DEG, 0, 'YXZ');
  camera.updateMatrixWorld();
  camForward.set(0, 0, -1).applyQuaternion(camera.quaternion); // カメラの向いている方向
}

// 画面中央付近で、1 ラジアンが何ピクセルか
function pxPerRadian() {
  return canvas.clientHeight / 2 / Math.tan((camera.fov * DEG) / 2);
}

// ドラッグしたとき、1 ピクセルで何度回すか
function degPerPixel() {
  return 1 / (pxPerRadian() * DEG);
}

// --- 空・星・地面の見た目（シェーダーに渡す値）を更新 ---
function updateUniforms() {
  const day = daylight();
  // 空の色
  let [zenith, horizon] = showsSkyColor() ? skyColorsFor(sunAltitude) : [[2, 4, 10], [2, 4, 10]];
  if (showsSkyColor()) {
    const pollution = clamp((6 - state.limitMag) / 3, 0, 1) * (1 - day);
    horizon = horizon.map((v, i) => v + [38, 28, 14][i] * pollution);
    zenith = zenith.map((v, i) => v + [6, 6, 8][i] * pollution);
  }
  const su = skyDome.material.uniforms;
  su.uZenith.value.set(...zenith.map((v) => v / 255));
  su.uHorizon.value.set(...horizon.map((v) => v / 255));
  // 朝焼け・夕焼け
  const sun = bodyPositions.find((p) => p.body.id === 'Sun');
  su.uSunGlow.value = 0;
  if (showsSkyColor() && sun && sunAltitude > -14) {
    su.uSunDir.value.copy(enuToWorld(sun.e, sun.n, sun.u, 1));
    su.uSunGlow.value = sunAltitude > 0 ? clamp(1 - sunAltitude / 25, 0.25, 1) : clamp((sunAltitude + 14) / 14, 0, 1);
  }
  // 天の川：空が明るい・光害が強いと見えない
  su.uMilkyWayVis.value = state.show.milkyWay
    ? (1 - clamp(day * 3, 0, 1)) * clamp((state.limitMag - 3.2) / 2.3, 0, 1)
    : 0;

  // 星
  const st = stars.points.material.uniforms;
  st.uLimit.value = effectiveLimitMag();
  st.uZoomBoost.value = clamp(Math.pow(60 / state.view.fov, 0.25), 0.8, 1.8);
  st.uPixelRatio.value = dpr;
  bodyObjects.planets.material.uniforms.uPixelRatio.value = dpr;

  // 星座線（昼間は薄く）
  constellations.lines.visible = state.show.lines;
  constellations.lines.material.uniforms.uOpacity.value = 0.45 * (1 - 0.55 * day);

  // 地面
  ground.mesh.visible = ground.line.visible = state.show.ground;
  ground.mesh.material.uniforms.uColor.value.set(lerp(11, 46, day) / 255, lerp(15, 58, day) / 255, lerp(13, 44, day) / 255);
}

// --- 太陽・月・惑星の位置と大きさ ---
// 見た目の大きさが小さすぎると見えないので、最低でも半径 7 ピクセルにする
//   3D カメラは画面の端ほど引き伸ばされる（中心から θ 離れると約 1/cos²θ 倍）ので、その分だけ最低サイズを小さくする
function angularRadiusToWorld(deg, minPx, dist, worldPos) {
  const cosT = Math.max(0.3, worldPos.clone().normalize().dot(camForward));
  return dist * Math.tan(Math.max(deg * DEG, (minPx * cosT * cosT) / pxPerRadian()));
}

function updateBodyObjects() {
  const { sun, moon, moonLight, planets } = bodyObjects;
  const show = state.show.planets;
  const limit = effectiveLimitMag();
  const dist = SKY_RADIUS * 0.9;
  sun.visible = moon.visible = false;
  const pos = planets.geometry.attributes.position, size = planets.geometry.attributes.aSize;
  size.array.fill(0);
  let sunDir = null;
  for (const p of bodyPositions) {
    const world = enuToWorld(p.e, p.n, p.u, dist);
    const visible = show && p.u >= -0.01;
    if (p.body.id === 'Sun') {
      sunDir = world.clone().normalize();
      sun.visible = visible;
      sun.position.copy(world);
      const r = angularRadiusToWorld(0.27, 7, dist, world);
      sun.scale.setScalar((r / 0.175) * 2); // 画像の中の円盤は半径の 17.5%
    } else if (p.body.id === 'Moon') {
      moon.visible = visible;
      moon.position.copy(world);
      moon.scale.setScalar(angularRadiusToWorld(0.26, 7, dist, world));
    } else {
      const k = PLANET_IDS.indexOf(p.body.id);
      pos.setXYZ(k, world.x, world.y, world.z);
      if (visible && p.mag <= limit) size.array[k] = 2 * clamp(2.2 + (1 - p.mag) * 0.55, 1.6, 4.5);
    }
  }
  // 月を照らす光：太陽の方向から
  if (sunDir) {
    moonLight.position.copy(moon.position).addScaledVector(sunDir, 10);
    moonLight.target.position.copy(moon.position);
    moonLight.target.updateMatrixWorld();
  }
  pos.needsUpdate = true;
  size.needsUpdate = true;
}

// --- 文字（ラベル）：WebGL の上に重ねた 2D キャンバスに描く ---
let sx = 0, sy = 0; // 画面座標（毎回オブジェクトを作らないように変数で受け渡す）
let labelVec = null, camForward = null;

// 地平座標ベクトル → 画面座標 (sx, sy)。カメラの後ろ側は false
function toScreen(e, n, u) {
  labelVec.set(e, u, -n);
  if (labelVec.dot(camForward) < 0.05) return false;
  labelVec.project(camera);
  sx = ((labelVec.x + 1) / 2) * canvas.clientWidth;
  sy = ((1 - labelVec.y) / 2) * canvas.clientHeight;
  return true;
}

function onScreen(x, y, margin) {
  return x > -margin && y > -margin && x < canvas.clientWidth + margin && y < canvas.clientHeight + margin;
}

function drawLabel(text, x, y, color) {
  if (hiddenByRetro(octx, text, x, y)) return;
  octx.strokeStyle = 'rgba(2, 4, 10, 0.8)';
  octx.lineWidth = 3;
  octx.strokeText(text, x, y);
  octx.fillStyle = color;
  octx.fillText(text, x, y);
}

function drawOverlay() {
  const w = canvas.clientWidth, h = canvas.clientHeight;
  octx.setTransform(dpr, 0, 0, dpr, 0, 0);
  octx.clearRect(0, 0, w, h);
  octx.lineJoin = 'round';
  camForward.set(0, 0, -1).applyQuaternion(camera.quaternion);
  const gu = 0; // 地平線（高度 0°）
  const guideAlpha = 1 - 0.55 * daylight();
  if (retro.on) drawRetro();

  // 星座名
  if (state.show.conNames) {
    const hor = constellations.labelHor;
    octx.globalAlpha = guideAlpha;
    octx.font = '12px sans-serif';
    octx.textAlign = 'center';
    octx.textBaseline = 'middle';
    constellations.labelNames.forEach((name, j) => {
      const i = j * 3;
      if (hor[i + 2] < gu + 0.02) return;
      if (!toScreen(hor[i], hor[i + 1], hor[i + 2]) || !onScreen(sx, sy, 40)) return;
      drawLabel(name, sx, sy, 'rgba(150, 180, 240, 0.75)');
    });
    octx.globalAlpha = 1;
  }

  // 星の名前（ズームするほど暗い星まで）
  if (state.show.starNames) {
    const nameLimit = Math.min(1.6 + 2 * Math.max(0, Math.log10(90 / state.view.fov)), effectiveLimitMag());
    const hor = namedStars.hor;
    octx.font = '12px sans-serif';
    octx.textAlign = 'left';
    octx.textBaseline = 'middle';
    namedStars.index.forEach((si, j) => {
      if (stars.mag[si] > nameLimit) return;
      const i = j * 3;
      if (hor[i + 2] < gu) return;
      if (!toScreen(hor[i], hor[i + 1], hor[i + 2]) || !onScreen(sx, sy, 60)) return;
      drawLabel(namedStars.names[j], sx + 7, sy - 6, 'rgba(255, 230, 170, 0.85)');
    });
  }

  // 太陽・月・惑星の名前
  if (state.show.planets) {
    const limit = effectiveLimitMag();
    octx.font = '13px sans-serif';
    octx.textAlign = 'left';
    octx.textBaseline = 'middle';
    for (const p of bodyPositions) {
      const id = p.body.id;
      if (p.u < gu - 0.01) continue;
      if (id !== 'Sun' && id !== 'Moon' && p.mag > limit) continue;
      if (!toScreen(p.e, p.n, p.u) || !onScreen(sx, sy, 50)) continue;
      const r = id === 'Sun' || id === 'Moon' ? Math.max(7, 0.27 * DEG * pxPerRadian()) : 4;
      drawLabel(p.body.name, sx + r + 5, sy - r * 0.6, 'rgba(255, 210, 150, 0.95)');
    }
  }

  // 方角（逆行確認モードの間は drawCompass で描く）
  if (state.show.ground && !retro.on) {
    octx.textAlign = 'center';
    octx.textBaseline = 'top';
    DIRECTIONS.forEach((label, k) => {
      const v = altAzToVec(0, k * 45);
      if (!toScreen(v[0], v[1], v[2]) || !onScreen(sx, sy, 20)) return;
      const main = k % 2 === 0;
      octx.font = main ? 'bold 16px sans-serif' : '13px sans-serif';
      drawLabel(label, sx, sy + 6, k === 0 ? 'rgba(255, 140, 130, 0.95)' : main ? 'rgba(220, 230, 255, 0.9)' : 'rgba(170, 185, 215, 0.8)');
    });
  }
}

// --- クリックした天体の情報 ---
function updateTooltip() {
  const tip = document.getElementById('tooltip');
  const sel = state.selected;
  let vec = null, html = '';
  if (sel && sel.kind === 'star') {
    const i = sel.index;
    vec = starHor(i);
    const name = STAR_NAMES[stars.hip[i]] || `HIP ${stars.hip[i]}`;
    html = `<strong>${name}</strong><br>${stars.mag[i].toFixed(2)} 等・${bvColorName(STAR_DATA[i][3])}色の星<br>${altAzText(...vec)}`;
  } else if (sel && sel.kind === 'body' && state.show.planets) {
    const p = bodyPositions.find((b) => b.body.id === sel.id);
    if (p) {
      vec = [p.e, p.n, p.u];
      const extra = p.body.id === 'Moon' ? `輝いている部分 ${Math.round(p.phase * 100)}%` : `${p.mag.toFixed(1)} 等`;
      html = `<strong>${p.body.name}</strong><br>${extra}<br>${altAzText(...vec)}`;
    }
  }
  // 地平線の下に沈んだ天体は描いていないので、情報も出さない
  if (!vec || vec[2] < -0.01 || !toScreen(vec[0], vec[1], vec[2]) || !onScreen(sx, sy, 0)) {
    tip.hidden = true;
    return;
  }
  if (tip.innerHTML !== html) tip.innerHTML = html;
  tip.hidden = false;
  const w = canvas.clientWidth, h = canvas.clientHeight;
  const x = Math.min(sx + 14, w - tip.offsetWidth - 8);
  const y = sy + 14 + tip.offsetHeight > h - (retro.on ? shownBar : 84) ? sy - tip.offsetHeight - 14 : sy + 14;
  tip.style.left = `${Math.max(8, x)}px`;
  tip.style.top = `${Math.max(8, y)}px`;
}

// 画面上の点 (x, y) に一番近い星・惑星を探す（クリックしたときだけ、全部の星を CPU で計算）
function pickObject(x, y) {
  let best = null, bestD = 14; // 14 ピクセル以内
  const limit = effectiveLimitMag();
  camForward.set(0, 0, -1).applyQuaternion(camera.quaternion);
  const hor = new Float32Array(stars.count * 3);
  transformToHorizon(skyCache.matrix, stars.j2000, hor);
  for (let i = 0; i < stars.count && stars.mag[i] <= limit; i++) {
    if (hor[i * 3 + 2] < 0) continue;
    if (!toScreen(hor[i * 3], hor[i * 3 + 1], hor[i * 3 + 2])) continue;
    const d = Math.hypot(sx - x, sy - y) - Math.max(0, 2 - stars.mag[i]); // 明るい星を少し選びやすく
    if (d < bestD) {
      bestD = d;
      best = { kind: 'star', index: i };
    }
  }
  if (state.show.planets) {
    for (const p of bodyPositions) {
      const id = p.body.id;
      if (id !== 'Sun' && id !== 'Moon' && p.mag > limit) continue; // 暗くて描いていない惑星
      if (p.u < 0 || !toScreen(p.e, p.n, p.u)) continue;
      const d = Math.hypot(sx - x, sy - y) - 4;
      if (d < bestD) {
        bestD = d;
        best = { kind: 'body', id };
      }
    }
  }
  return best;
}

// --- 描画のまとめ役 ---
function resizeCanvas() {
  dpr = Math.min(window.devicePixelRatio || 1, 2); // Retina 対応（重くなりすぎないよう 2 倍まで）
  const w = window.innerWidth, h = window.innerHeight;
  renderer.setPixelRatio(dpr);
  renderer.setSize(w, h);
  overlay.width = Math.round(w * dpr);
  overlay.height = Math.round(h * dpr);
  requestRender();
}

function render() {
  updateCamera(canvas.clientWidth, canvas.clientHeight);
  updateSkyPositions();
  updateUniforms();
  updateBodyObjects();
  renderer.render(scene, camera);
  drawOverlay();
  updateStatus();
  updateTooltip();
}

// requestAnimationFrame で描画をまとめる（同じフレームに何度頼まれても 1 回だけ描く）
let rafId = 0, lastFrameTime = 0, lastClockTime = 0, tickTimer = 0;

function requestRender() {
  if (!rafId) rafId = requestAnimationFrame(frame);
}

function frame(now) {
  rafId = 0;
  if (retro.on) {
    retroFrame(now);
    return;
  }
  const clock = Date.now();
  let dt = 0;
  if (lastFrameTime) {
    // 実時間のときは、別のタブを見ていた間やスリープ中の分も端末の時計どおりに進める
    // 早送り中は、戻ってきたときに一気に飛ばないよう 1 分までにする
    dt = state.speed === 1 ? clock - lastClockTime : Math.min(now - lastFrameTime, 1000 * 60);
  }
  lastFrameTime = now;
  lastClockTime = clock;
  if (state.speed !== 0) state.date = new Date(state.date.getTime() + dt * state.speed);
  render();
  if (state.speed !== 0) {
    if (Math.abs(state.speed) >= 30) {
      requestRender(); // 早送り中は毎フレーム
    } else if (!tickTimer) {
      // 実時間ならゆっくりしか動かないので 1 秒ごとで十分
      tickTimer = setTimeout(() => {
        tickTimer = 0;
        requestRender();
      }, 1000);
    }
  }
}

// ===== 5. 操作 =====

function setView(az, alt, fov) {
  const before = { ...state.view };
  state.view.az = norm360(az);
  state.view.alt = clamp(alt, VIEW_LIMITS.minAlt, VIEW_LIMITS.maxAlt);
  state.view.fov = clamp(fov, VIEW_LIMITS.minFov, VIEW_LIMITS.maxFov);
  if (retro.on) retroViewMoved(state.view.az !== before.az || state.view.alt !== before.alt);
  requestRender();
}

function setupInput() {
  const pointers = new Map();
  let pinchDist = 0;
  let down = null; // クリック判定用：押した位置

  canvas.addEventListener('pointerdown', (e) => {
    canvas.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    down = pointers.size === 1 ? { x: e.clientX, y: e.clientY } : null;
    canvas.classList.add('dragging');
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      pinchDist = Math.hypot(a.x - b.x, a.y - b.y);
    }
  });

  canvas.addEventListener('pointermove', (e) => {
    const p = pointers.get(e.pointerId);
    if (!p) return;
    const dx = e.clientX - p.x, dy = e.clientY - p.y;
    p.x = e.clientX;
    p.y = e.clientY;
    const v = state.view;
    if (pointers.size === 1) {
      // 空をつかんで動かす感覚：1 ピクセルあたりの角度だけ視線を回す
      const degPerPx = degPerPixel();
      setView(v.az - dx * degPerPx, v.alt + dy * degPerPx, v.fov);
    } else if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      if (pinchDist > 0) setView(v.az, v.alt, v.fov * (pinchDist / d));
      pinchDist = d;
    }
  });

  const endPointer = (e) => {
    // ほとんど動かさずに離したらクリック：近くの天体を選ぶ
    if (e.type === 'pointerup' && down && pointers.size === 1 && Math.hypot(e.clientX - down.x, e.clientY - down.y) < 5) {
      state.selected = pickObject(e.clientX, e.clientY);
      requestRender();
    }
    down = null;
    pointers.delete(e.pointerId);
    if (pointers.size === 0) canvas.classList.remove('dragging');
    pinchDist = 0;
  };
  canvas.addEventListener('pointerup', endPointer);
  canvas.addEventListener('pointercancel', endPointer);

  canvas.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      const v = state.view;
      setView(v.az, v.alt, v.fov * Math.exp(e.deltaY * 0.0012));
    },
    { passive: false }
  );

  window.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return; // Ctrl＋「-」などブラウザの操作はじゃましない
    if (e.target.closest && e.target.closest('input, select, textarea, button, dialog')) return;
    const v = state.view;
    const step = v.fov / 20;
    switch (e.key) {
      case 'ArrowLeft': setView(v.az - step, v.alt, v.fov); break;
      case 'ArrowRight': setView(v.az + step, v.alt, v.fov); break;
      case 'ArrowUp': setView(v.az, v.alt + step, v.fov); break;
      case 'ArrowDown': setView(v.az, v.alt - step, v.fov); break;
      case '+': case ';': setView(v.az, v.alt, v.fov / 1.2); break;
      case '-': setView(v.az, v.alt, v.fov * 1.2); break;
      case ' ': togglePlay(); break;
      case 'Escape': state.selected = null; requestRender(); break;
      default: return;
    }
    e.preventDefault();
  });

  window.addEventListener('resize', resizeCanvas);
}

// --- 時間の操作 ---
function setDate(d) {
  state.date = d;
  requestRender();
}

function setSpeed(speed) {
  state.speed = speed;
  lastFrameTime = 0; // 止まっていた時間の分だけ一気に進まないように
  requestRender();
}

function togglePlay() {
  if (retro.on) {
    toggleRetroPlay();
    return;
  }
  setSpeed(state.speed === 0 ? state.playSpeed : 0);
}

// --- 設定の保存（次に開いたときも同じ場所・表示で始まる。時間の速さは保存せず、いつも実時間で始める） ---
const SETTINGS_KEY = 'browser-planetarium-webgl-settings'; // Canvas 版とは別に保存

function saveSettings() {
  const { lat, lon, placeName, limitMag, show } = state;
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ lat, lon, placeName, limitMag, show }));
  } catch (e) {
    // 保存できない環境（プライベートモードなど）では何もしない
  }
}

function loadSettings() {
  try {
    const s = JSON.parse(localStorage.getItem(SETTINGS_KEY) || 'null');
    if (!s) return;
    if (typeof s.lat === 'number' && typeof s.lon === 'number') {
      state.lat = s.lat;
      state.lon = s.lon;
      state.placeName = String(s.placeName || '');
    }
    if (typeof s.limitMag === 'number') state.limitMag = clamp(s.limitMag, 1, 6.5);
    if (s.show) Object.keys(state.show).forEach((k) => typeof s.show[k] === 'boolean' && (state.show[k] = s.show[k]));
  } catch (e) {
    // 壊れた設定は無視する
  }
}

// --- 描画方式の切り替え（もう一方のアプリを、今の日時・場所・向き・表示のまま開く） ---
const OTHER_VERSION_URL = '../ブラウザ・プラネタリウムアプリ/index.html';
// 「逆行とは」の説明ページ（2 つの版で共通の 1 ファイル）。from は、戻る先の版
const RETRO_ARTICLE_URL = '../ブラウザ・プラネタリウムアプリ/retrograde.html#from=webgl';

function switchRenderer() {
  location.href = `${OTHER_VERSION_URL}?${stateParams()}`;
}

// 今の日時・場所・向き・表示を、URL で渡せる形にする
function stateParams() {
  // 逆行確認モードの間は、入る前の日時・速さ・向きを渡し、モードはモードとして引き継ぐ
  const { date, speed, playSpeed, view } = retro.on ? stateBeforeRetro() : state;
  const { az, alt, fov } = view;
  return new URLSearchParams({
    switch: '1',
    date: date.toISOString(),
    lat: state.lat,
    lon: state.lon,
    place: state.placeName,
    az,
    alt,
    fov,
    mag: state.limitMag,
    speed,
    play: playSpeed,
    show: Object.keys(state.show).filter((k) => state.show[k]).join(','),
    ...retroUrlParams(),
  });
}

// カーソルを合わせたボタンの詳しい説明を出す
//   設定パネルの中：パネルの左（狭い画面ではボタンの下か上）、時間のボタン：バーの上
function setupHints() {
  const hint = document.getElementById('hint');
  document.querySelectorAll('[data-hint]').forEach((b) => {
    const bar = b.closest('#timebar, #retro-bar');
    const isRenderer = !!b.closest('#renderer-switch');
    // 時間と空の暗さは、星空を見ながら続けて操作するので、カーソルの無いスマホでは星空を隠さないよう出さない
    if (!isRenderer && window.matchMedia('(hover: none)').matches) return;
    const show = (e) => {
      if (!isRenderer && e.type === 'focusin' && !e.target.matches(':focus-visible')) return; // キーボードで選んだときだけ
      if (b.getAttribute('aria-expanded') === 'true') return; // 速さの一覧と重ならないように
      hint.innerHTML = '';
      const title = document.createElement('strong');
      title.textContent = b.dataset.hintTitle;
      hint.append(title, document.createElement('br'), b.dataset.hint);
      hint.hidden = false;
      const rect = b.getBoundingClientRect();
      if (bar) {
        const left = rect.left + (rect.width - hint.offsetWidth) / 2;
        hint.style.left = `${clamp(left, 8, window.innerWidth - hint.offsetWidth - 8)}px`;
        hint.style.top = `${bar.getBoundingClientRect().top - hint.offsetHeight - 8}px`;
        return;
      }
      const edge = document.getElementById('panel-tab').getBoundingClientRect().left; // タブに重ならないように
      const fitsBeside = edge >= hint.offsetWidth + 16;
      const maxTop = window.innerHeight - hint.offsetHeight - 8;
      let top = rect.top;
      if (!fitsBeside) top = rect.bottom + 6 <= maxTop ? rect.bottom + 6 : rect.top - hint.offsetHeight - 6;
      hint.style.left = `${fitsBeside ? edge - hint.offsetWidth - 8 : Math.max(8, window.innerWidth - hint.offsetWidth - 8)}px`;
      hint.style.top = `${clamp(top, 8, maxTop)}px`;
    };
    const hide = () => (hint.hidden = true);
    b.addEventListener('mouseenter', show);
    b.addEventListener('mouseleave', hide);
    // スライダーは枠（label）に説明を付けているので、中の入力欄に移ったときも届く focusin を使う
    b.addEventListener('focusin', show);
    b.addEventListener('focusout', hide);
  });
}

// --- 設定パネル ---
function setLocation(lat, lon, name) {
  state.lat = clamp(lat, -90, 90);
  state.lon = clamp(lon, -180, 180);
  state.placeName = name;
  if (retro.on) turnRetroSky();
  syncPanel();
  saveSettings();
  requestRender();
}

function setLimitMag(mag) {
  state.limitMag = clamp(mag, 1, 6.5);
  syncPanel();
  saveSettings();
  requestRender();
}

// 郵便番号 → 緯度・経度
//   1. zipcloud（郵便番号検索 API）で住所を調べる
//   2. 国土地理院の住所検索 API で、その住所の緯度・経度を調べる
async function lookupPostalCode(zip) {
  const getJson = async (url) => {
    const res = await fetch(url);
    if (!res.ok) throw new Error();
    return res.json();
  };
  let addr;
  try {
    const data = await getJson(`https://zipcloud.ibsnet.co.jp/api/search?zipcode=${zip}`);
    addr = data.results && data.results[0];
  } catch (e) {
    throw new Error('住所を調べられませんでした。インターネットにつながっているか確認してください。');
  }
  if (!addr) throw new Error('その郵便番号は見つかりませんでした。');

  const full = `${addr.address1}${addr.address2}${addr.address3}`;
  // 町名まででうまく見つからないときは、市区町村までで探し直す
  for (const q of [full, `${addr.address1}${addr.address2}`]) {
    let hits;
    try {
      hits = await getJson(`https://msearch.gsi.go.jp/address-search/AddressSearch?q=${encodeURIComponent(q)}`);
    } catch (e) {
      throw new Error('緯度・経度を調べられませんでした。インターネットにつながっているか確認してください。');
    }
    if (hits.length > 0) {
      const [lon, lat] = hits[0].geometry.coordinates;
      return { lat, lon, name: `${addr.address2}${addr.address3}`, address: `〒${zip.slice(0, 3)}-${zip.slice(3)} ${full}` };
    }
  }
  throw new Error('住所は見つかりましたが、緯度・経度がわかりませんでした。');
}

// state の内容をパネルの表示に反映する
function syncPanel() {
  const $ = (id) => document.getElementById(id);
  $('input-lat').value = state.lat.toFixed(4);
  $('input-lon').value = state.lon.toFixed(4);
  const placeSelect = $('input-place');
  const match = [...placeSelect.options].find((o) => {
    if (o.value === 'custom') return false;
    const [la, lo] = o.value.split(',').map(Number);
    return Math.abs(la - state.lat) < 1e-3 && Math.abs(lo - state.lon) < 1e-3;
  });
  placeSelect.value = match ? match.value : 'custom';
  $('input-mag').value = state.limitMag;
  $('out-mag').textContent = state.limitMag.toFixed(1);
  document.querySelectorAll('#mag-presets button').forEach((b) => {
    b.classList.toggle('active', Math.abs(parseFloat(b.dataset.mag) - state.limitMag) < 0.05);
  });
  document.querySelectorAll('[data-show]').forEach((c) => (c.checked = state.show[c.dataset.show]));
  $('input-speed').value = String(state.playSpeed);
  updateSpeedButton();
}

// 速さのボタンの文字とメニューの選択中の項目を select の値に合わせる
function updateSpeedButton() {
  const select = document.getElementById('input-speed');
  const option = select.selectedOptions[0]; // URL で選択肢にない速さを指定されたときは無い
  document.getElementById('speed-text').textContent = option ? option.textContent : `${state.playSpeed}倍速`;
  document.querySelectorAll('#speed-menu li').forEach((li) =>
    li.setAttribute('aria-selected', String(li.dataset.value === select.value))
  );
}

// 速さのメニュー。ブラウザ標準のリストは下向きに開いて画面の外に出てしまうので、上向きに開く
function setupSpeedMenu() {
  const select = document.getElementById('input-speed');
  const button = document.getElementById('btn-speed');
  const menu = document.getElementById('speed-menu');
  const items = [...select.options].map((o) => {
    const li = document.createElement('li');
    li.setAttribute('role', 'option');
    li.dataset.value = o.value;
    li.textContent = o.textContent;
    li.addEventListener('click', () => choose(o.value));
    menu.appendChild(li);
    return li;
  });
  let focused = -1;

  const setFocused = (i) => {
    focused = (i + items.length) % items.length;
    items.forEach((li, k) => li.classList.toggle('focused', k === focused));
  };
  const openMenu = (open) => {
    menu.hidden = !open;
    button.setAttribute('aria-expanded', String(open));
    document.getElementById('hint').hidden = true; // 一覧と説明が重ならないように
    if (open) setFocused(select.selectedIndex);
  };
  const choose = (value) => {
    openMenu(false);
    button.focus();
    if (value === select.value) return;
    select.value = value;
    updateSpeedButton();
    select.dispatchEvent(new Event('change'));
  };

  button.addEventListener('click', () => openMenu(menu.hidden));
  button.addEventListener('keydown', (e) => {
    if (menu.hidden) {
      if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { openMenu(true); e.preventDefault(); }
      return;
    }
    switch (e.key) {
      case 'ArrowUp': setFocused(focused - 1); break;
      case 'ArrowDown': setFocused(focused + 1); break;
      case 'Enter': case ' ': choose(items[focused].dataset.value); break;
      case 'Escape': case 'Tab': openMenu(false); return;
      default: return;
    }
    e.preventDefault();
  });
  // 一覧を押してもボタンの選択状態が外れないように（外れると、選んだあとに説明が出てしまう）
  menu.addEventListener('mousedown', (e) => e.preventDefault());
  // メニューの外を押したら閉じる
  document.addEventListener('pointerdown', (e) => {
    if (!menu.hidden && !e.target.closest('.speed-picker')) openMenu(false);
  });
  updateSpeedButton();
}

function setupPanel() {
  const $ = (id) => document.getElementById(id);
  const panel = $('panel'), toggle = $('panel-toggle'), tab = $('panel-tab');

  const openPanel = (open) => {
    panel.classList.toggle('open', open);
    toggle.setAttribute('aria-expanded', String(open));
    tab.setAttribute('aria-expanded', String(open));
    $('panel-tab-arrow').textContent = open ? '›' : '‹';
    $('panel-tab-label').textContent = open ? 'しまう' : '設定';
    layoutRetro(); // 通り道がパネルに隠れないように
  };
  const togglePanel = () => openPanel(!panel.classList.contains('open'));
  toggle.addEventListener('click', togglePanel);
  // タブは、押すほかに、つかんで右に動かすとしまい、左に動かすと出す
  let tabX = null, tabMoved = false;
  tab.addEventListener('pointerdown', (e) => {
    tab.setPointerCapture(e.pointerId);
    tabX = e.clientX;
  });
  tab.addEventListener('pointermove', (e) => {
    if (tabX === null || Math.abs(e.clientX - tabX) < 20) return;
    openPanel(e.clientX < tabX);
    tabX = null;
    tabMoved = true;
  });
  const releaseTab = () => {
    tabX = null;
    setTimeout(() => (tabMoved = false)); // すぐ後に来るクリックだけを無視する
  };
  tab.addEventListener('pointerup', releaseTab);
  tab.addEventListener('pointercancel', releaseTab);
  tab.addEventListener('click', () => {
    if (!tabMoved) togglePanel();
  });
  // 広い画面では最初から開いておく
  openPanel(window.innerWidth > 1000);

  // 逆行確認モード。せまい画面では、星空が見えるようにパネルをしまう
  $('btn-retro-panel').addEventListener('click', () => {
    if (window.innerWidth <= 1000) openPanel(false);
    toggleRetroMode();
  });

  // 描画方式
  $('btn-switch-renderer').addEventListener('click', switchRenderer);
  setupHints();

  // 日時
  $('input-date').addEventListener('change', (e) => {
    const d = new Date(e.target.value);
    if (isNaN(d)) return;
    if (retro.on) goToRetroDate(d.getTime());
    else setDate(d);
  });
  document.querySelectorAll('[data-step]').forEach((b) =>
    b.addEventListener('click', () => setDate(new Date(state.date.getTime() + Number(b.dataset.step))))
  );
  $('btn-now').addEventListener('click', () => {
    state.playSpeed = 1;
    setDate(new Date());
    setSpeed(1);
    syncPanel();
  });
  $('btn-play').addEventListener('click', togglePlay);
  setupSpeedMenu();
  $('input-speed').addEventListener('change', (e) => {
    state.playSpeed = Number(e.target.value);
    setSpeed(state.playSpeed);
  });

  // 場所
  $('input-place').addEventListener('change', (e) => {
    const o = e.target.selectedOptions[0];
    if (o.value === 'custom') {
      $('input-lat').focus();
      return;
    }
    const [lat, lon] = o.value.split(',').map(Number);
    setLocation(lat, lon, o.textContent.replace(/（.*）/, ''));
  });
  const onLatLon = () => {
    const lat = parseFloat($('input-lat').value), lon = parseFloat($('input-lon').value);
    if (isNaN(lat) || isNaN(lon)) return;
    setLocation(lat, lon, `${lat.toFixed(2)}°, ${lon.toFixed(2)}°`);
  };
  $('input-lat').addEventListener('change', onLatLon);
  $('input-lon').addEventListener('change', onLatLon);
  // 現在地ボタン：郵便番号の入力欄を開く
  $('btn-geo').addEventListener('click', () => {
    const form = $('zip-form');
    form.hidden = !form.hidden;
    $('btn-geo').setAttribute('aria-expanded', String(!form.hidden));
    $('geo-message').textContent = '';
    if (!form.hidden) $('input-zip').focus();
  });
  $('zip-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const msg = $('geo-message');
    // 全角数字も受け付け、ハイフンなどは取り除く
    const zip = $('input-zip').value.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0)).replace(/\D/g, '');
    if (zip.length !== 7) {
      msg.textContent = '郵便番号は7桁の数字で入力してください。';
      return;
    }
    msg.textContent = '場所を調べています…';
    try {
      const place = await lookupPostalCode(zip);
      setLocation(place.lat, place.lon, place.name);
      msg.textContent = `${place.address} に設定しました。`;
      $('zip-form').hidden = true;
      $('btn-geo').setAttribute('aria-expanded', 'false');
    } catch (err) {
      msg.textContent = err.message;
    }
  });

  // 空の暗さ
  document.querySelectorAll('#mag-presets button').forEach((b) =>
    b.addEventListener('click', () => setLimitMag(parseFloat(b.dataset.mag)))
  );
  $('input-mag').addEventListener('input', (e) => setLimitMag(parseFloat(e.target.value)));

  // 表示の切り替え
  document.querySelectorAll('[data-show]').forEach((c) =>
    c.addEventListener('change', () => {
      state.show[c.dataset.show] = c.checked;
      saveSettings();
      requestRender();
    })
  );

  // 向き
  document.querySelectorAll('#view-presets button').forEach((b) =>
    b.addEventListener('click', () => {
      if (b.hasAttribute('data-zenith')) setView(state.view.az, 90, 180);
      else setView(Number(b.dataset.az), 30, Math.min(state.view.fov, 120));
    })
  );

  syncPanel();
}

// --- ページを開いたときの説明 ---
const GUIDE_KEY = 'browser-planetarium-hide-guide'; // 「次から表示しない」を選んだか（Canvas 版と WebGL 版で共通）

// 説明の枠を閉じる操作と、「次から表示しない」の保存
function setupGuideDialog(id, key) {
  const guide = document.getElementById(id);
  const hide = document.getElementById(`${id}-hide`);
  try {
    hide.checked = localStorage.getItem(key) === '1';
  } catch (e) {
    // 読み出せない環境では毎回表示する
  }
  document.getElementById(`btn-${id}-close`).addEventListener('click', () => guide.close());
  // 説明の外側を押しても閉じる
  guide.addEventListener('click', (e) => {
    if (e.target === guide) guide.close();
  });
  hide.addEventListener('change', () => {
    try {
      if (hide.checked) localStorage.setItem(key, '1');
      else localStorage.removeItem(key);
    } catch (e) {
      // 保存できない環境では何もしない
    }
  });
}

function setupGuide(showNow) {
  const guide = document.getElementById('guide');
  setupGuideDialog('guide', GUIDE_KEY);
  // 「？」は、逆行確認モードの間はそのモードの説明を出す
  document.getElementById('btn-guide').addEventListener('click', () => (retro.on ? openRetroGuide() : guide.showModal()));
  if (showNow && !document.getElementById('guide-hide').checked) guide.showModal();
}

// --- 逆行確認モードと画面の受け渡し ---
//   ctx：上に重ねて描くキャンバス、point：地平座標ベクトル → 画面の [x, y]（描けない向きは null）、
//   toRadius・toAngle：視線からの角度（度）と、画面の中心からの長さ（1 ラジアン分のピクセル数を 1 とする）の換算
const skyCanvas = {
  ctx: () => octx,
  point: (e, n, u) => (toScreen(e, n, u) ? [sx, sy] : null),
  toRadius: (deg) => Math.tan(deg * DEG),
  toAngle: (r) => Math.atan(r) / DEG,
};

// ===== 逆行確認モード（Canvas 版と WebGL 版で同じ内容。片方を直したら、もう片方も同じに直す） =====
//
// 今日までの 5 年間などを 1 日単位で早送りし、惑星の通り道を星空に重ねて描く。
// 毎日およそ 4 分ずつ早い時刻の空を描くので、星座と地面は止まって見え、惑星だけが動く。
//
// 描き方のちがう 2 つの版で同じものを使うため、画面との受け渡しは、このすぐ上の skyCanvas だけで行う。
// 天体の向きは J2000 の赤道座標（星のデータと同じ）で持ち、描くときに skyCache.matrix で地平座標に直す。

const DAY = 86400000; // 1 日（ミリ秒）
const PAST_YEARS = 5; // 「過去5年間」の年数。変えるときは、index.html の文も直す
const LONG_HALF = 365 * DAY; // 「約2年間」は、逆行のまん中の前後 1 年ずつ
const RETRO_MIN = new Date(1900, 0, 1).getTime(), RETRO_MAX = new Date(2100, 11, 31).getTime();
const COLOR_DIRECT = '127, 178, 255', COLOR_RETRO = '255, 160, 92'; // 順行（東へ進む）・逆行（西へ戻る）

// synodic：逆行がめぐってくる間隔（日）、pad：「逆行の前後」で前後に付ける日数、
// scan：逆行を探すときに調べる間隔（日）、inner：地球より内側を回る惑星か
const RETRO_PLANETS = [
  { id: 'Mercury', name: '水星', color: '#d8c8b0', synodic: 116, pad: 30, scan: 4, inner: true },
  { id: 'Venus', name: '金星', color: '#fff1c2', synodic: 584, pad: 45, scan: 8, inner: true },
  { id: 'Mars', name: '火星', color: '#ff8a5c', synodic: 780, pad: 60, scan: 10 },
  { id: 'Jupiter', name: '木星', color: '#f3dcb5', synodic: 399, pad: 60, scan: 10 },
  { id: 'Saturn', name: '土星', color: '#ecd59c', synodic: 378, pad: 60, scan: 10 },
  { id: 'Uranus', name: '天王星', color: '#b5e3e8', synodic: 370, pad: 60, scan: 10 },
  { id: 'Neptune', name: '海王星', color: '#9fb8ff', synodic: 367.5, pad: 60, scan: 10 },
];

const RETRO_SPEEDS = [
  { value: 'auto', label: 'おまかせ' },
  { value: 1, label: '1日/秒' },
  { value: 5, label: '5日/秒' },
  { value: 10, label: '10日/秒' },
  { value: 30, label: '30日/秒' },
  { value: -10, label: '逆再生' },
];

const retro = {
  on: false,
  planet: RETRO_PLANETS[2],
  t: 0, // 表示している日（ミリ秒）
  lst: 0, // 描いている空の恒星時（度）。この値の赤経の星が真南に来る
  range: 'past', // 見る期間：'past' = 過去5年間、'long' = 逆行の前後 1 年ずつ、'near' = 逆行の前後
  episode: null, // 選んでいる逆行 { start, end, width }。'past' では、表示している日にいちばん近い逆行
  baseLon: 0, // 仕組みの図の向きの基準
  win: { start: 0, end: 1 }, // 表示する期間（ミリ秒）
  track: { samples: [], episodes: [], j2000: null, hor: null, key: '' }, // 期間の中の、1 日ごとの惑星の位置
  playing: false,
  speed: 'auto', // 1 秒で進める日数。'auto' は逆行のところだけゆっくり
  connect: true, // 1 日ごとの点を線で結ぶか
  follow: true, // 惑星が画面から出ないように向きを合わせるか
  zoomed: false, // 自分で拡大・縮小したか
  fitted: 1, // 画面に合わせたときの拡大率（ピクセル / ラジアン）
  scrubbing: false, // つまみを動かしている最中か
  listShift: 0, // 一覧を過去・未来へずらした回数
  saved: null, // モードに入る前の日時・速さ・向き
};

// --- 小さな道具 ---
const byId = (id) => document.getElementById(id);

// 角度の差を -180〜180 度にそろえる
function wrap180(x) {
  return norm360(x + 180) - 180;
}

function dayStart(t) {
  const d = new Date(t);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function dayText(t) {
  const d = new Date(t);
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
}

// 期間。同じ年なら、終わりの年は省く
function periodText(a, b) {
  const x = new Date(a), y = new Date(b);
  return `${dayText(a)}〜${x.getFullYear() === y.getFullYear() ? `${y.getMonth() + 1}月${y.getDate()}日` : dayText(b)}`;
}

// --- 惑星の位置と、逆行の期間 ---

// 地球から見た向き（J2000 赤道座標の単位ベクトル）
function planetDirection(id, t) {
  const v = Astronomy.GeoVector(id, new Date(t), true), len = Math.hypot(v.x, v.y, v.z);
  return [v.x / len, v.y / len, v.z / len];
}

const raOf = (v) => norm360(Math.atan2(v[1], v[0]) / DEG);

// 赤道座標 → 黄道座標（どちらも J2000）
const COS_E = Math.cos(23.4392911 * DEG), SIN_E = Math.sin(23.4392911 * DEG);
const toEcliptic = ([x, y, z]) => [x, y * COS_E + z * SIN_E, -y * SIN_E + z * COS_E];
const eclipticLon = (v) => {
  const [x, y] = toEcliptic(v);
  return norm360(Math.atan2(y, x) / DEG);
};

// その日の春分点から測った黄経（度）。逆行の始まりと終わりを決めるのに使う
function apparentLongitude(id, t) {
  return Astronomy.Ecliptic(Astronomy.GeoVector(id, new Date(t), true)).elon;
}

// 1 日に動く黄経（度）。負なら逆行
function dailyMotion(id, t) {
  return wrap180(apparentLongitude(id, t + DAY / 2) - apparentLongitude(id, t - DAY / 2));
}

// from〜to にかかる逆行をすべて求める。黄経の動きの向きが変わる時刻（留）を二分法で絞り込む
function computeEpisodes({ id, scan }, from, to) {
  const list = [];
  let start = null;
  // 端で途中から始まる逆行を取りこぼさないよう、前後に 200 日広げて調べる
  let t = from - 200 * DAY, rate = dailyMotion(id, t);
  while (t < to + 200 * DAY) {
    const next = t + scan * DAY, nextRate = dailyMotion(id, next);
    if (rate > 0 !== nextRate > 0) {
      let a = t, b = next;
      for (let i = 0; i < 24; i++) {
        const m = (a + b) / 2;
        if (dailyMotion(id, m) > 0 === rate > 0) a = m;
        else b = m;
      }
      if (nextRate <= 0) {
        start = a;
      } else if (start !== null) {
        list.push({ start, end: a, width: norm360(apparentLongitude(id, start) - apparentLongitude(id, a)) });
        start = null;
      }
    }
    t = next;
    rate = nextRate;
  }
  return list.filter((e) => e.end >= from && e.start <= to);
}

const episodeCache = {}; // 一度調べた範囲は覚えておく

function episodesIn(planet, from, to) {
  let c = episodeCache[planet.id];
  if (!c || from < c.from || to > c.to) {
    const extra = Math.max(3 * 365, planet.synodic * 5) * DAY;
    c = { from: from - extra, to: to + extra };
    c.list = computeEpisodes(planet, c.from, c.to);
    episodeCache[planet.id] = c;
  }
  return c.list.filter((e) => e.end >= from && e.start <= to);
}

const middleOf = (e) => (e.start + e.end) / 2;
const daysFrom = (e, t) => Math.max(e.start - t, t - e.end, 0) / DAY; // 逆行の期間から何日離れているか（期間の中なら 0）
const nearestOf = (list, t) => list.reduce((a, b) => (daysFrom(b, t) < daysFrom(a, t) ? b : a));

function nearestEpisode(planet, t) {
  const span = planet.synodic * 1.5 * DAY;
  return episodesIn(planet, t - span, t + span).reduce((a, b) => (Math.abs(middleOf(b) - t) < Math.abs(middleOf(a) - t) ? b : a));
}

// 今日までに終わった、いちばん新しい逆行
function lastFinishedEpisode(planet) {
  const now = Date.now();
  return episodesIn(planet, now - planet.synodic * 2 * DAY, now).filter((e) => e.end <= now).pop();
}

// 前後 1 年を付けても、扱う範囲（1900〜2100 年）に収まる逆行か
const episodeInRange = (e) => e.start - LONG_HALF > RETRO_MIN && e.end + LONG_HALF < RETRO_MAX;

// 1 つ前（dir = -1）・1 つ次（dir = 1）の逆行。範囲の外なら null
function neighborEpisode(dir) {
  const e = retro.episode, span = retro.planet.synodic * 1.5 * DAY;
  const list = episodesIn(retro.planet, e.start - span, e.end + span);
  const next = dir < 0 ? list.filter((x) => x.end < e.start).pop() : list.find((x) => x.start > e.end);
  return next && episodeInRange(next) ? next : null;
}

// 「過去5年間」：今日から 5 年ずつさかのぼった区切り。
// 0 番が今日までの 5 年間、1 番がその前の 5 年間、-1 番が今日からの 5 年間
const TODAY = dayStart(Date.now());

function pastBound(k) {
  const d = new Date(TODAY);
  return new Date(d.getFullYear() - PAST_YEARS * k, d.getMonth(), d.getDate()).getTime();
}

function pastIndexOf(t) {
  let k = 0;
  while (t - DAY <= pastBound(k + 1)) k++;
  while (t - DAY > pastBound(k)) k--;
  return k;
}

// 始まりが逆行の途中に当たるときは、その逆行も初めから見られるように少し前から始める
function pastWindow(planet, k) {
  const start = pastBound(k + 1), cut = episodesIn(planet, start, start)[0];
  return { start: cut ? cut.start - 30 * DAY : start, end: pastBound(k) };
}

const isRetroAt = (t) => retro.track.episodes.some((e) => t >= e.start && t <= e.end);

// 期間の中の、1 日ごとの惑星の位置を求めておく
//   retro はこの点から次の点までが逆行か、day は 1 日ごとの点の番号（留の時刻に足した点は -1）
function buildTrack() {
  const { start, end } = retro.win, { id } = retro.planet, { track } = retro;
  track.episodes = episodesIn(retro.planet, start, end).map((e) => ({ ...e, midLon: eclipticLon(planetDirection(id, middleOf(e))) }));
  const points = [];
  for (let k = 0, t = start; t <= end; k++, t += DAY) points.push({ t, day: k });
  for (const e of track.episodes) for (const t of [e.start, e.end]) if (t > start && t < end) points.push({ t, day: -1 });
  points.sort((a, b) => a.t - b.t);
  track.samples = points.map(({ t, day }, i) => {
    const v = planetDirection(id, t), d = new Date(t + DAY / 24);
    const next = i + 1 < points.length ? points[i + 1].t : t;
    return { t, day, v, lon: eclipticLon(v), retro: isRetroAt((t + next) / 2), month: day >= 0 && d.getDate() === 1 ? d : null };
  });
  track.j2000 = new Float32Array(points.length * 3);
  track.samples.forEach((s, i) => track.j2000.set(s.v, i * 3));
  track.hor = new Float32Array(track.j2000.length);
  track.key = '';
}

// 今の様子：'direct' = 順行、'retro' = 逆行、'turning'・'returning' = 逆行の始まり・終わりの前後（留）
function phaseAt(t) {
  for (const e of retro.track.episodes) {
    const near = clamp((e.end - e.start) * 0.04, DAY, 5 * DAY); // 「留」とみなす日数
    if (Math.abs(t - e.start) <= near) return { kind: 'turning', episode: e };
    if (Math.abs(t - e.end) <= near) return { kind: 'returning', episode: e };
    if (t > e.start && t < e.end) return { kind: 'retro', episode: e };
  }
  return { kind: 'direct', episode: null };
}

// --- 空の向き ---

// 計算に使う経度。モードの間は、恒星時が retro.lst になる経度にずらして、狙った向きの空を描く
//   （同じ瞬間に、その経度の場所から見た空は、実際の場所で少しちがう時刻に見る空と同じになる）
function skyLongitude() {
  return retro.on ? wrap180(retro.lst - gmstDeg(julianDay(state.date))) : state.lon;
}

// 空の色を付けるか。モードの間は、昼間でも星が見えるように付けない
const showsSkyColor = () => state.show.atmosphere && !retro.on;

// モードの間は描かない天体。月は速く動きすぎてちらつき、選んだ惑星は通り道と一緒に描く
const hiddenInRetro = (id) => retro.on && (id === 'Moon' || id === retro.planet.id);

// 描いている空が、実際の場所で見える時刻。t の前後 12 時間から選ぶ
function clockForSky(t) {
  return t + (wrap180(retro.lst - gmstDeg(julianDay(new Date(t))) - state.lon) / 360.9856) * DAY;
}

// 惑星がいちばん高くなる向き。北半球では南、南半球では北
const facingAz = () => (state.lat >= 0 ? 180 : 0);

// その向きを向いた画面で、真ん中から angle 度ずれた惑星がどの高さに見えるか（度。真上をこえると 90 より大きい）
function heightFacing(v, angle) {
  const p = state.lat * DEG, cosD = Math.hypot(v[0], v[1]) * Math.cos(angle * DEG);
  const up = Math.sin(p) * v[2] + Math.cos(p) * cosD, south = Math.sin(p) * cosD - Math.cos(p) * v[2];
  return Math.atan2(up, state.lat >= 0 ? south : -south) / DEG;
}

// 惑星が真ん中から何度離れたら空を回すか
const turnLimit = () => (retro.range === 'near' ? 60 : clamp(((freeArea.width / retro.fitted) * 0.17) / DEG, 1, 20));

// 選んだ惑星（逆行の前後だけを見るときは、通り道のまん中）が真南（真北）に来るように、空の向きを決める
function alignSky() {
  retro.lst = raOf(planetDirection(retro.planet.id, retro.range === 'near' ? middleOf(retro.episode) : retro.t));
}

// 場所が変わったときに、空と見る向きを合わせ直す（setLocation から呼ばれる）
function turnRetroSky() {
  alignSky();
  resetRetroView();
}

// 惑星が離れすぎたら、その分だけ空を回す。それまでは回さないので、逆行の間は星座が止まって見える
function followSky() {
  const ra = raOf(planetDirection(retro.planet.id, retro.t)), limit = turnLimit(), angle = wrap180(retro.lst - ra);
  if (Math.abs(angle) > limit) retro.lst = norm360(ra + Math.sign(angle) * limit);
}

// --- 見る向きと大きさ ---

// 設定パネル・図・時間のバーに隠れない範囲
const freeArea = { left: 0, right: 1, top: 0, bottom: 1, width: 1, height: 1, middle: 0, boxes: [] };
let shownBar = 0;

function layoutRetro() {
  if (!retro.on) return;
  const w = window.innerWidth, h = window.innerHeight;
  const barTop = byId('retro-bar').getBoundingClientRect().top, bar = Math.ceil(h - barTop);
  if (bar !== shownBar) document.documentElement.style.setProperty('--retro-bar', `${(shownBar = bar)}px`);
  const status = byId('status').getBoundingClientRect(), box = byId('retro-diagram');
  const portrait = window.matchMedia('(max-width: 700px) and (orientation: portrait)').matches;
  box.style.top = portrait ? '' : `${Math.round(status.bottom + 8)}px`;
  box.style.maxHeight = portrait ? '' : `${Math.round(barTop - status.bottom - 16)}px`; // 入りきらない分は、中だけをスクロールする
  const diagram = box.getBoundingClientRect();
  if (portrait) {
    Object.assign(freeArea, { left: 0, right: w, top: status.bottom, bottom: Math.max(diagram.top, status.bottom + 80) });
  } else {
    Object.assign(freeArea, { left: Math.max(status.right, diagram.right) + 4, right: w - 30, top: 48, bottom: barTop });
    const open = byId('panel').classList.contains('open') ? w - 298 - 30 : freeArea.right;
    if (open - freeArea.left > 260) freeArea.right = open;
  }
  // 画面の中心から左右に同じだけ使える幅
  freeArea.width = 2 * Math.max(Math.min(w / 2 - freeArea.left, freeArea.right - w / 2), 90);
  freeArea.height = freeArea.bottom - freeArea.top;
  freeArea.middle = (freeArea.top + freeArea.bottom) / 2;
  freeArea.boxes = [status, diagram]; // 方角の文字が隠れるところ
  if (byId('panel').classList.contains('open')) freeArea.boxes.push({ left: w - 298 - 28, right: w, top: 0, bottom: h });
  diagramSize = byId('retro-diagram-body').hidden ? 0 : byId('retro-orbit').clientWidth;
  const canvasSize = Math.round(diagramSize * dpr);
  if (byId('retro-orbit').width !== canvasSize) byId('retro-orbit').width = byId('retro-orbit').height = canvasSize;
  byId('btn-retro-follow').style.top = `${freeArea.top + 8}px`;
  if (retro.episode && !retro.zoomed) fitRetro();
  requestRender();
}

const shortHalf = () => Math.min(window.innerWidth, window.innerHeight) / 2;
const skyScale = () => shortHalf() / skyCanvas.toRadius(state.view.fov / 2); // 画面の中心での、1 ラジアンのピクセル数
// 画面の中心から上に y ピクセル離れたところが、中心より何度高いか（下なら負）
const angleUp = (y, scale) => skyCanvas.toAngle(y / scale);
const HORIZON_ROOM = 28, TOP_ROOM = 40; // 地平線の下（方角の文字）と、惑星の上にあける余白（ピクセル）

// 通り道が入る範囲（黄経・黄緯）
function trackBounds() {
  let x = 0, last = null, minX = 0, maxX = 0, minY = 90, maxY = -90;
  for (const { v, lon } of retro.track.samples) {
    if (last !== null) x += wrap180(lon - last); // 1 周をこえて動く惑星もあるので、少しずつの動きを足していく
    last = lon;
    const y = Math.asin(toEcliptic(v)[2]) / DEG;
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
  }
  return { width: maxX - minX, height: maxY - minY, middle: (minX + maxX) / 2 };
}

// 通り道や地平線が画面に入る大きさにする
function fitRetro() {
  const { width: w, height: h } = freeArea, cy = window.innerHeight / 2, { track } = retro;
  let scale;
  if (retro.range === 'near') {
    const b = trackBounds(); // 地上から見ると通り道がななめになるので、縦にも広がりを足す
    scale = Math.min(w / (clamp(b.width * 1.3, 4, 110) * DEG), h / (clamp((b.width * 0.45 + b.height) * 1.4, 4, 110) * DEG));
  } else {
    // 地平線から、惑星がいちばん高くなるところまでを入れる
    const top = Math.max(...track.samples.map((s) => heightFacing(s.v, 15)));
    let lo = 20, hi = 20000;
    for (let i = 0; i < 40; i++) {
      const s = Math.sqrt(lo * hi);
      if (angleUp(cy - freeArea.top - TOP_ROOM, s) + angleUp(freeArea.bottom - HORIZON_ROOM - cy, s) > top) lo = s;
      else hi = s;
    }
    // 逆行の輪が小さくなりすぎるときは、拡大を優先する
    const width = track.episodes.reduce((sum, e) => sum + e.width, 0) / track.episodes.length;
    scale = Math.max(Math.min(lo, w / (60 * DEG)), clamp(Math.min(w, h) * 0.2, 50, 90) / (width * DEG));
  }
  state.view.fov = clamp(2 * skyCanvas.toAngle(shortHalf() / scale), VIEW_LIMITS.minFov, VIEW_LIMITS.maxFov);
  retro.fitted = skyScale();
}

// J2000 の向き → 今描いている空での高度・方位
const horOut = new Float32Array(3);

function altAzNow(v) {
  transformToHorizon(skyCache.matrix, new Float32Array(v), horOut);
  return vecToAltAz(horOut[0], horOut[1], horOut[2]);
}

// 惑星が見える向きに視線を合わせる。できるだけ地平線を入れ、逆行の間は動かさない。
// 拡大するほど惑星をまん中に近づけ、引くほど真上に近づけて、最後は空全体が見えるようにする
function lookAtPlanet() {
  const scale = skyScale(), cy = window.innerHeight / 2, { t, track } = retro, v = state.view;
  const zoomedIn = scale > retro.fitted * 1.001, near = retro.range === 'near';
  const lowest = Math.min(angleUp(freeArea.bottom - HORIZON_ROOM - cy, scale), 88); // 地平線が画面の下に来る向き
  const planet = planetDirection(retro.planet.id, t);
  v.az = facingAz();
  if (near) {
    const middle = altAzNow(track.samples[Math.floor(track.samples.length / 2)].v);
    v.az = middle.az;
    v.alt = Math.max(lowest, middle.alt - angleUp(cy - freeArea.middle, scale));
  } else {
    const y = lerp(freeArea.middle, freeArea.top + TOP_ROOM, Math.min(1, retro.fitted / scale)); // 惑星を置く高さ
    const altFor = (dir) => Math.max(lowest, heightFacing(dir, turnLimit()) - angleUp(cy - y, scale));
    const e = nearestOf(track.episodes, t);
    const still = Math.max(lowest, ...track.samples.filter((s) => s.t >= e.start && s.t <= e.end).map((s) => altFor(s.v)));
    const u = clamp(daysFrom(e, t) / 25, 0, 1);
    v.alt = lerp(still, altFor(planet), u * u * (3 - 2 * u));
  }
  if (zoomedIn) {
    // 拡大しているときは、惑星が画面の中ほどから出ない分だけ動かす
    const p = altAzNow(planet), shrink = Math.max(Math.cos(p.alt * DEG), 0.1); // 真上に近いほど、方位の 1 度がせまくなる
    const limX = angleUp(freeArea.width * 0.22, scale), dx = wrap180(p.az - v.az) * shrink;
    if (Math.abs(dx) > limX) v.az = norm360(p.az - (Math.sign(dx) * limX) / shrink);
    const room = freeArea.height * 0.22;
    v.alt = clamp(v.alt, p.alt - angleUp(cy - freeArea.middle + room, scale), p.alt - angleUp(cy - freeArea.middle - room, scale));
  }
  v.alt = clamp(v.alt, VIEW_LIMITS.minAlt, VIEW_LIMITS.maxAlt);
}

function resetRetroView() {
  retro.follow = true;
  retro.zoomed = false;
  byId('btn-retro-follow').hidden = true;
  fitRetro();
}

// ドラッグや拡大で、利用者が向きを変えたとき（setView から呼ばれる）
function retroViewMoved(turned) {
  if (!turned) {
    retro.zoomed = true;
    return;
  }
  retro.follow = false;
  const b = byId('btn-retro-follow');
  setText(b, `${retro.planet.name}を追う`);
  b.hidden = false;
}

// --- 時間を進める ---

// 今の速さ（1 秒で進める日数）。「おまかせ」は、逆行に近づくほどゆっくりにする
function retroSpeedAt(t) {
  if (retro.speed !== 'auto') return retro.speed;
  const FAST = retro.range === 'past' ? 25 : 15;
  let speed = FAST;
  for (const e of retro.track.episodes) {
    const length = (e.end - e.start) / DAY;
    const u = clamp((daysFrom(e, t) - length * 0.15) / 30, 0, 1);
    speed = Math.min(speed, lerp(clamp(length / 14, 4, 10), FAST, u * u * (3 - 2 * u)));
  }
  return speed;
}

let retroFrameTime = 0;

// モードの間の 1 コマ（frame から呼ばれる）
function retroFrame(now) {
  // 別のタブから戻ったときに一気に飛ばないよう、1 回に進めるのは 0.1 秒分まで
  const dt = retroFrameTime ? Math.min(now - retroFrameTime, 100) / 1000 : 0;
  retroFrameTime = retro.playing ? now : 0;
  if (retro.playing && !retro.scrubbing) advanceRetro(dt);
  prepareRetroSky();
  render();
  if (retro.playing) requestRender();
}

function prepareRetroSky() {
  updateFocus();
  followSky();
  state.date = new Date(retro.t);
  updateSkyPositions();
  if (retro.follow) lookAtPlanet();
}

function advanceRetro(seconds) {
  const { start, end } = retro.win, speed = retroSpeedAt(retro.t);
  retro.t += speed * seconds * DAY;
  if (speed > 0 && retro.t >= end) {
    retro.t = end;
    playRetro(false);
    const reached = end === TODAY ? '今日まで来ました。' : 'この期間の終わりまで来ました。';
    showRetroToast(neighborEpisode(-1) ? `${reached}「前の逆行」で、さらに過去へさかのぼれます。` : reached);
  } else if (speed < 0 && retro.t <= start) {
    retro.t = start;
    playRetro(false);
    showRetroToast('この期間のはじめまでさかのぼりました。');
  }
}

function playRetro(on) {
  retro.playing = on;
  retroFrameTime = 0;
  if (on) byId('retro-toast').hidden = true;
  setText(byId('retro-play-icon'), on ? '❚❚' : '▶');
  setText(byId('retro-play-label'), on ? '停止' : '再生');
  requestRender();
}

function toggleRetroPlay() {
  if (retro.playing) return playRetro(false);
  // 端まで来ているときは、反対の端から始める
  if (retro.speed < 0) {
    if (retro.t <= retro.win.start) retro.t = retro.win.end;
  } else if (retro.t >= retro.win.end) {
    retro.t = retro.win.start;
  }
  playRetro(true);
}

function playRetroFrom(t) {
  if (retro.speed < 0) setRetroSpeed('auto'); // 逆再生のままだと、始まったとたんに終わってしまう
  retro.t = t;
  alignSky();
  resetRetroView();
  playRetro(true);
}

function setRetroSpeed(value) {
  retro.speed = value;
  setText(byId('retro-speed-text'), RETRO_SPEEDS.find((s) => s.value === value).label);
  document.querySelectorAll('#retro-speed-menu li').forEach((li, i) => li.setAttribute('aria-selected', String(RETRO_SPEEDS[i].value === value)));
}

let toastTimer = 0;

function showRetroToast(text) {
  const el = byId('retro-toast');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 7000);
}

// --- 逆行と期間を選ぶ ---

// 選んだ逆行に合わせて、表示する期間を決める。at を渡すと、その日時が必ず入るようにする
function selectEpisode(e, at) {
  const { planet, range } = retro;
  retro.episode = e;
  retro.baseLon = eclipticLon(planetDirection(planet.id, middleOf(e)));
  let start = range === 'long' ? middleOf(e) - LONG_HALF : e.start - planet.pad * DAY;
  let end = range === 'long' ? middleOf(e) + LONG_HALF : e.end + planet.pad * DAY;
  if (range === 'past') {
    // 選んだ逆行が入る 5 年間。日付を指定されて、そこに入らないときは、その日付が入る 5 年間
    ({ start, end } = pastWindow(planet, pastIndexOf(e.end)));
    if (at < start || at > end + DAY) ({ start, end } = pastWindow(planet, pastIndexOf(at)));
  } else if (at !== undefined) {
    start = Math.min(start, at - 10 * DAY);
    end = Math.max(end, at + 10 * DAY);
  }
  retro.win = { start: dayStart(start), end: dayStart(end) };
  retro.t = clamp(at !== undefined ? at : start, retro.win.start, retro.win.end);
  buildTrack();
  alignSky();
  resetRetroView();
  syncEpisode();
  requestRender();
}

// 選んだ逆行を、始まる少し前から再生する
function playEpisode(e) {
  selectEpisode(e);
  playRetroFrom(retro.range === 'past' ? Math.max(retro.win.start, e.start - retro.planet.pad * DAY) : retro.win.start);
}

// 「過去5年間」では、時間が進むのに合わせて、選んでいる逆行をいちばん近いものに替えていく。
// 期間の終わりで途中までしか見えない逆行は、次の 5 年間に入れるので選ばない
function updateFocus() {
  if (retro.range !== 'past') return;
  const list = retro.track.episodes.filter((e) => e.end <= retro.win.end + DAY);
  if (!list.length) return;
  const e = nearestOf(list, retro.t);
  if (e.start === retro.episode.start) return;
  retro.episode = e;
  markEpisode();
}

function selectRetroPlanet(planet) {
  // 「過去5年間」では、同じ 5 年間のままにする
  const near = retro.range === 'past' ? retro.win.end - planet.synodic * DAY : middleOf(retro.episode);
  retro.planet = planet;
  selectEpisode(nearestEpisode(planet, near));
  syncRetroPanel();
  playRetroFrom(retro.win.start);
}

function goToRetroDate(date) {
  const t = clamp(date, RETRO_MIN, RETRO_MAX);
  playRetro(false);
  selectEpisode(nearestEpisode(retro.planet, t), t);
}

function setRetroRange(range) {
  const { t, playing } = retro;
  retro.range = range;
  selectEpisode(retro.episode);
  // 見ていた日が新しい期間にも入っていれば、その日のまま続ける
  if (t > retro.win.start && t < retro.win.end) {
    retro.t = t;
    alignSky();
  }
  playRetro(playing);
  syncRetroPanel();
}

// --- 通り道を描く ---
let retroPlaced = []; // すでに置いた文字の場所

// 重ならない場所を探して文字を描く。spots は [x のずれ, y のずれ, そろえ方] の候補
function retroLabel(ctx, text, x, y, color, font, spots, must) {
  ctx.font = font;
  const w = ctx.measureText(text).width, h = 15;
  let box = null;
  for (const [dx, dy, align] of spots) {
    const left = x + dx - (align === 'center' ? w / 2 : align === 'right' ? w : 0);
    const b = [left - 2, y + dy - h / 2, left + w + 2, y + dy + h / 2];
    const inside = b[0] >= freeArea.left && b[2] <= freeArea.right && b[1] >= freeArea.top && b[3] <= freeArea.bottom;
    if (inside && !retroPlaced.some((p) => b[0] < p[2] && b[2] > p[0] && b[1] < p[3] && b[3] > p[1])) {
      box = b;
      break;
    }
    if (must && !box) box = b;
  }
  if (!box) return;
  retroPlaced.push(box);
  outlinedText(ctx, text, box[0] + 2, (box[1] + box[3]) / 2, color, 'left');
}

function outlinedText(ctx, text, x, y, color, align) {
  ctx.textAlign = align;
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = 'rgba(2, 4, 10, 0.9)';
  ctx.lineWidth = 3.5;
  ctx.strokeText(text, x, y);
  ctx.fillStyle = color;
  ctx.fillText(text, x, y);
}

const SPOTS_AROUND = [[0, -16, 'center'], [0, 18, 'center'], [12, 0, 'left'], [-12, 0, 'right'], [0, -34, 'center'], [0, 36, 'center']];

// 画面での位置 [x, y]。地平線の下か、画面の後ろなら null
function pointOf(v) {
  transformToHorizon(skyCache.matrix, new Float32Array(v), horOut);
  return horOut[2] < 0 ? null : skyCanvas.point(horOut[0], horOut[1], horOut[2]);
}

function fillDot(ctx, [x, y], r, color) {
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fill();
}

// 点を打つ間隔（日）。遠い惑星は 1 日の動きが小さく点がくっついてしまうので、間引く
function dotInterval() {
  const { samples } = retro.track;
  let sum = 0;
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i].v, b = samples[i - 1].v;
    sum += Math.acos(clamp(a[0] * b[0] + a[1] * b[1] + a[2] * b[2], -1, 1));
  }
  const perDay = (sum / ((retro.win.end - retro.win.start) / DAY)) * skyScale(); // 1 日に動く平均のピクセル数
  return [1, 2, 5, 10, 30].find((n) => perDay * n >= 2.5) || 30;
}

// 星空の上に、通り道・惑星・方角を重ねる（星や星座の名前を描く前に呼ばれる）
function drawRetro() {
  const ctx = skyCanvas.ctx(), { t, track, planet } = retro;
  if (track.key !== skyCache.key) {
    transformToHorizon(skyCache.matrix, track.j2000, track.hor);
    track.key = skyCache.key;
  }
  ctx.save();
  retroPlaced = [[freeArea.left, freeArea.bottom - 26, freeArea.right, freeArea.bottom]]; // 方角の文字と重ならないように
  const now = planetDirection(planet.id, t), p = pointOf(now);
  if (p) retroPlaced.push([p[0] - 24, p[1] - 10, p[0] + 24, p[1] + 32]);
  drawTrack(ctx, t, now);
  if (p) drawRetroPlanet(ctx, t, p);
  drawCompass(ctx);
  ctx.restore();
  drawDiagram(t);
}

function drawTrack(ctx, t, now) {
  const { samples, hor } = retro.track, pad = retro.planet.pad * DAY, interval = dotInterval();
  const e = retro.track.episodes.find((x) => x.start === retro.episode.start) || retro.episode;
  setText(byId('retro-dot-interval'), interval === 1 ? ' 1 日ごと' : ` ${interval} 日ごと`);
  // これからの道すじは、選んだ逆行の前後だけをうすく描く（全部描くと、線が重なって見づらい）
  const visible = (s) => s.t <= t || (s.t >= e.start - pad && s.t <= e.end + pad);
  const alphaOf = (s) => (s.t > t ? 0.28 : clamp(1.2 - (t - s.t) / DAY / 420, s.retro ? 0.6 : 0.25, 1)); // 古い道すじほどうすく
  const points = samples.map((s, i) => (visible(s) && hor[i * 3 + 2] >= 0 ? skyCanvas.point(hor[i * 3], hor[i * 3 + 1], hor[i * 3 + 2]) : null));

  if (retro.connect) {
    let key = '', open = false;
    const flush = () => {
      if (open) ctx.stroke();
      open = false;
    };
    ctx.lineCap = 'butt';
    ctx.lineJoin = 'round';
    for (let i = 0; i + 1 < samples.length; i++) {
      const s = samples[i], a = points[i];
      const b = s.t <= t && samples[i + 1].t > t ? pointOf(now) : points[i + 1]; // 今の位置までの、最後の区間
      if (!a || !b) {
        flush();
        continue;
      }
      const alpha = Math.round(alphaOf(s) * 10) / 10, k = `${s.retro}|${alpha}`;
      if (k !== key || !open) {
        flush();
        key = k;
        ctx.strokeStyle = `rgba(${s.retro ? COLOR_RETRO : COLOR_DIRECT}, ${alpha})`;
        ctx.lineWidth = s.retro ? 3.5 : 2;
        ctx.beginPath();
        ctx.moveTo(...a);
        open = true;
      }
      ctx.lineTo(...b);
    }
    flush();
  }

  // 1 日ごとの点
  samples.forEach((s, i) => {
    if (!points[i] || s.day < 0 || s.day % interval || !onScreen(...points[i], 4)) return;
    fillDot(ctx, points[i], retro.connect ? 1.5 : 2.1, `rgba(${s.retro ? '255, 205, 165' : '205, 225, 255'}, ${alphaOf(s)})`);
  });

  // 逆行の始まりと終わり（留）。始まりは道すじの東の端、終わりは西の端になるので、名前はまずその外側に置いてみる
  const east = state.lat >= 0 ? [-12, 0, 'right'] : [12, 0, 'left'], west = state.lat >= 0 ? [12, 0, 'left'] : [-12, 0, 'right'];
  for (const ep of retro.track.episodes) {
    const old = t - ep.end > 400 * DAY && ep !== e;
    for (const [time, text, dy, beside] of [[ep.start, '逆行はじまり', -1, east], [ep.end, '逆行おわり', 1, west]]) {
      if (old || time < retro.win.start || time > retro.win.end || (time > t && ep !== e)) continue;
      const p = pointOf(planetDirection(retro.planet.id, time));
      if (!p || !onScreen(...p, 0)) continue;
      const alpha = time > t ? 0.55 : 1, d = new Date(time);
      fillDot(ctx, p, 6, 'rgba(4, 7, 15, 0.9)');
      fillDot(ctx, p, 5, `rgba(${COLOR_RETRO}, ${alpha})`);
      const spots = [beside, ...[18, 36, 54, 72].flatMap((v) => [[0, dy * v, 'center'], [0, -dy * v, 'center']])];
      retroLabel(ctx, `${text} ${d.getMonth() + 1}/${d.getDate()}`, ...p, `rgba(255, 190, 140, ${alpha})`, 'bold 12px sans-serif', spots);
    }
    // 1 年より前の逆行には、いつのものかだけを書く
    const p = old && ep.start >= retro.win.start && pointOf(planetDirection(retro.planet.id, middleOf(ep)));
    if (p && onScreen(...p, 0)) retroLabel(ctx, `${new Date(middleOf(ep)).getFullYear()}年の逆行`, ...p, 'rgba(255, 190, 140, 0.8)', '12px sans-serif', SPOTS_AROUND);
  }

  // 月の変わり目
  let last = [-99, -99];
  samples.forEach((s, i) => {
    const p = points[i];
    if (!s.month || !p || t - s.t > 400 * DAY || !onScreen(...p, 0) || Math.hypot(p[0] - last[0], p[1] - last[1]) < 16) return;
    last = p;
    const alpha = alphaOf(s), m = s.month.getMonth() + 1;
    fillDot(ctx, p, 2.8, `rgba(255, 255, 255, ${alpha})`);
    retroLabel(ctx, m === 1 ? `${s.month.getFullYear()}年1月` : `${m}月`, ...p, `rgba(200, 212, 240, ${Math.max(0.5, alpha)})`, '11px sans-serif', SPOTS_AROUND);
  });
}

// 通り道に付けた文字と重なるか。重なる星や星座の名前は描かない（drawLabel から呼ばれる）
function hiddenByRetro(ctx, text, x, y) {
  if (!retro.on) return false;
  const w = ctx.measureText(text).width, left = ctx.textAlign === 'center' ? x - w / 2 : x;
  return retroPlaced.some((p) => left < p[2] && left + w > p[0] && y - 7 < p[3] && y + 7 > p[1]);
}

// 選んだ惑星と、動いている向きの矢印
function drawRetroPlanet(ctx, t, [x, y]) {
  const { id, name, color } = retro.planet, { kind } = phaseAt(t);
  const ahead = kind === 'direct' || kind === 'retro' ? pointOf(planetDirection(id, t + DAY * 2)) : null;
  if (ahead) {
    const len = Math.hypot(ahead[0] - x, ahead[1] - y) || 1, ux = (ahead[0] - x) / len, uy = (ahead[1] - y) / len;
    ctx.strokeStyle = ctx.fillStyle = `rgb(${kind === 'retro' ? COLOR_RETRO : COLOR_DIRECT})`;
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(x + ux * 14, y + uy * 14);
    ctx.lineTo(x + ux * 34, y + uy * 34);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(x + ux * 43, y + uy * 43);
    ctx.lineTo(x + ux * 34 - uy * 6, y + uy * 34 + ux * 6);
    ctx.lineTo(x + ux * 34 + uy * 6, y + uy * 34 - ux * 6);
    ctx.fill();
  }
  const glow = ctx.createRadialGradient(x, y, 0, x, y, 22);
  glow.addColorStop(0, color);
  glow.addColorStop(0.35, `${color}66`);
  glow.addColorStop(1, `${color}00`);
  fillDot(ctx, [x, y], 22, glow);
  fillDot(ctx, [x, y], 7, color);
  retroPlaced.push([x - 12, y - 10, x + 12, y + 10]);
  retroLabel(ctx, name, x, y, color, 'bold 15px sans-serif', [[0, 24, 'center'], [0, -24, 'center']], true);
}

// 方角。地平線がバーの下に隠れたときは、バーのすぐ上に出す。画面の外にある東西南北は、端に矢印で示す
function drawCompass(ctx) {
  const { az, alt } = state.view, bottom = freeArea.bottom - 14, scale = skyScale();
  const left = freeArea.left + 8, right = Math.min(freeArea.right, window.innerWidth - 30) - 8;
  const altAt = (y) => alt - angleUp(y - window.innerHeight / 2, scale), altAtBottom = altAt(bottom);
  const hidden = altAt(freeArea.bottom - 22) > 0.2 || !state.show.ground;
  const write = (text, k, x, y, align) => {
    ctx.font = k % 2 === 0 ? 'bold 16px sans-serif' : '13px sans-serif';
    outlinedText(ctx, text, x, y, k === 0 ? 'rgba(255, 140, 130, 0.95)' : k % 2 === 0 ? 'rgba(220, 230, 255, 0.95)' : 'rgba(170, 185, 215, 0.9)', align);
  };
  const shown = DIRECTIONS.map((label, k) => {
    if (hidden && (altAtBottom > 80 || Math.abs(wrap180(k * 45 - az)) > 80)) return false; // 真上をこえた反対側は出さない
    const p = skyCanvas.point(...altAzToVec(hidden ? Math.max(altAtBottom, 0) : 0, k * 45));
    if (!p) return false;
    const [x] = p, y = hidden ? bottom : p[1] + 14, low = y > bottom - 22;
    // バーのすぐ上では、端の矢印と重なる「南東」などは出さない。それより上では、ほかの枠に隠れなければ出す
    const edge = k % 2 ? 62 : 12;
    if (low ? x < left + edge || x > right - edge || y > freeArea.bottom : x < 10 || x > window.innerWidth - 10 || y < 10) return false;
    if (freeArea.boxes.some((b) => x > b.left - 16 && x < b.right + 16 && y > b.top - 8 && y < b.bottom + 8)) return false;
    write(label, k, x, y, 'center');
    return true;
  });
  const outside = [0, 2, 4, 6].filter((k) => !shown[k]).map((k) => ({ k, turn: wrap180(k * 45 - az) })).filter((d) => Math.abs(d.turn) < 135);
  const toLeft = outside.filter((d) => d.turn < 0).sort((a, b) => b.turn - a.turn)[0];
  const toRight = outside.filter((d) => d.turn > 0).sort((a, b) => a.turn - b.turn)[0];
  if (toLeft) write(`← ${DIRECTIONS[toLeft.k]}`, toLeft.k, left, bottom, 'left');
  if (toRight) write(`${DIRECTIONS[toRight.k]} →`, toRight.k, right, bottom, 'right');
}

// --- 仕組みの図（太陽系を北から見下ろした図） ---
// 中心が太陽、外側の輪が星空。北から見るので、惑星はどれも反時計回りに動く。
// 星空は本当は限りなく遠いが、図では近くに描くしかない。まっすぐ延ばした線の先では
// 見える向きが正しく表せないので、惑星から輪までは、正しい向きの点へ曲げてつなぐ。
let diagramSize = 0; // 図の一辺（ピクセル）。閉じているときは 0
const orbitCache = {};

// 太陽から見た位置（黄道面に投影、天文単位）
function helioXY(id, t) {
  const v = Astronomy.HelioVector(id, new Date(t));
  return toEcliptic([v.x, v.y, v.z]);
}

// 1 周分の軌道。大きい軌道は、図に入るように半径 4 天文単位まで縮める
function orbitShape(id) {
  if (!orbitCache[id]) {
    const period = Astronomy.PlanetOrbitalPeriod(id) * DAY, t0 = Date.UTC(2000, 0, 1);
    const points = Array.from({ length: 121 }, (_, k) => helioXY(id, t0 + (period * k) / 120));
    const radii = points.map(([x, y]) => Math.hypot(x, y));
    orbitCache[id] = { points, max: Math.max(...radii), shrink: Math.min(1, (4 * radii.length) / radii.reduce((a, b) => a + b)) };
  }
  return orbitCache[id];
}

// 図の真上にする黄経。逆行の間は動かさず、次の逆行までの間に少しずつ回して向きを合わせる
function diagramLon(t) {
  // 水星は逆行が年に 3 回あり、合わせると地球が止まって見えるほど回ってしまうので、固定する
  if (retro.planet.id === 'Mercury') return retro.baseLon;
  const { episodes } = retro.track, before = episodes.filter((e) => e.start <= t).pop(), after = episodes.find((e) => e.start > t);
  if (!before || !after) return (before || after).midLon;
  const u = clamp((t - before.end) / (after.start - before.end), 0, 1);
  return before.midLon + wrap180(after.midLon - before.midLon) * u * u * (3 - 2 * u);
}

function drawDiagram(t) {
  if (!diagramSize) return;
  const ctx = byId('retro-orbit').getContext('2d');
  const size = diagramSize, c = size / 2, small = size < 200, { id, name, color } = retro.planet;
  const ring = size * 0.385, outer = size * 0.49;
  const earthOrbit = orbitShape('Earth'), planetOrbit = orbitShape(id);
  const scale = (ring * 0.62) / Math.max(earthOrbit.max, planetOrbit.max * planetOrbit.shrink);
  const turn = (90 - diagramLon(t)) * DEG, cosT = Math.cos(turn), sinT = Math.sin(turn);
  const place = ([x, y], k) => [c + (x * cosT - y * sinT) * scale * k, c - (x * sinT + y * cosT) * scale * k];
  const earthAt = (time) => place(helioXY('Earth', time), 1), planetAt = (time) => place(helioXY(id, time), planetOrbit.shrink);
  const onRing = (lon, r) => [c + r * Math.cos(lon * DEG + turn), c - r * Math.sin(lon * DEG + turn)];
  const line = (points) => {
    ctx.beginPath();
    points.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    ctx.stroke();
  };

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, size, size);
  // 星空の輪と軌道
  ctx.lineWidth = 1;
  ctx.strokeStyle = 'rgba(150, 175, 235, 0.45)';
  ctx.beginPath();
  ctx.arc(c, c, ring, 0, Math.PI * 2);
  ctx.stroke();
  for (let k = 0; k < 40; k++) fillDot(ctx, onRing(k * 9 + ((k * 37) % 7), ring + 2 + ((k * 53) % 10) * (outer - ring - 2) * 0.1), 0.7, 'rgba(200, 215, 255, 0.5)');
  ctx.strokeStyle = 'rgba(160, 175, 215, 0.4)';
  line(earthOrbit.points.map((p) => place(p, 1)));
  line(planetOrbit.points.map((p) => place(p, planetOrbit.shrink)));

  // 地球から見た向きの線
  const drawSight = (time, alpha, current) => {
    const e = earthAt(time), p = planetAt(time), q = onRing(eclipticLon(planetDirection(id, time)), ring);
    const d = Math.hypot(p[0] - e[0], p[1] - e[1]) || 1, rest = Math.hypot(q[0] - p[0], q[1] - p[1]) * 0.4;
    const ux = (p[0] - e[0]) / d, uy = (p[1] - e[1]) / d;
    ctx.strokeStyle = `rgba(${isRetroAt(time) ? COLOR_RETRO : COLOR_DIRECT}, ${alpha})`;
    ctx.lineWidth = current ? 2 : 1;
    line([e, p]);
    if (current) ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(...p);
    ctx.bezierCurveTo(p[0] + ux * rest, p[1] + uy * rest, q[0] - ((q[0] - c) / ring) * rest, q[1] - ((q[1] - c) / ring) * rest, ...q);
    ctx.stroke();
    ctx.setLineDash([]);
    return { e, p };
  };
  const gap = ({ Mercury: 4, Venus: 8, Mars: 10 }[id] || 15) * DAY, first = Math.max(retro.win.start, t - gap * 8);
  for (let time = Math.ceil(first / gap) * gap; time < t; time += gap) drawSight(time, 0.1 + 0.3 * (1 - (t - time) / (gap * 9)), false);

  // 最近の動き（地球と惑星）
  ctx.lineCap = 'round';
  ctx.lineWidth = small ? 2 : 3;
  for (const [at, rgb] of [[earthAt, '130, 200, 255'], [planetAt, '255, 235, 210']]) {
    let from = at(first);
    for (let k = 1; k <= 16; k++) {
      const to = at(lerp(first, t, k / 16));
      ctx.strokeStyle = `rgba(${rgb}, ${0.05 + 0.75 * (k / 16)})`;
      line([from, to]);
      from = to;
    }
  }

  // 輪の外に、見える向きの移り変わりを描く。新しいほど外側にずらし、行って戻る形を見えるようにする
  const span = Math.max((retro.episode.end - retro.episode.start) * 2.4, 60 * DAY);
  ctx.lineWidth = small ? 2 : 2.5;
  let prev = null;
  for (const s of retro.track.samples) {
    if (s.t < t - span) continue;
    const last = s.t > t, time = last ? t : s.t;
    const point = onRing(last ? eclipticLon(planetDirection(id, t)) : s.lon, lerp(ring + 3, outer - 3, 1 - (t - time) / span));
    if (prev) {
      ctx.strokeStyle = `rgb(${prev.retro ? COLOR_RETRO : COLOR_DIRECT})`;
      line([prev.point, point]);
    }
    prev = { point, retro: s.retro };
    if (last) break;
  }
  ctx.lineCap = 'butt';

  const { e, p } = drawSight(t, 1, true);
  if (prev) fillDot(ctx, prev.point, small ? 2.5 : 3.5, color);
  fillDot(ctx, [c, c], small ? 3.5 : 6, '#ffe48a');
  fillDot(ctx, e, small ? 3.5 : 5, '#6db8ff');
  fillDot(ctx, p, small ? 3.5 : 5, color);

  // 名前は、視線と直角の向きにずらして置く。太陽は、左右のうち惑星から遠いほうにする
  ctx.font = `${small ? 10 : 12}px sans-serif`;
  const dx = p[0] - e[0], dy = p[1] - e[1], len = Math.hypot(dx, dy) || 1, side = small ? 15 : 20;
  outlinedText(ctx, '地球', e[0] - (dy / len) * side, e[1] + (dx / len) * (side - 6), '#a8d6ff', 'center');
  outlinedText(ctx, name, p[0] + (dy / len) * side, p[1] - (dx / len) * (side - 6), color, 'center');
  if (!small) {
    const sx = (dy / len) * 22, sy = (-dx / len) * 16;
    const sign = Math.hypot(c + sx - p[0], c + sy - p[1]) > Math.hypot(c - sx - p[0], c - sy - p[1]) ? 1 : -1;
    outlinedText(ctx, '太陽', c + sx * sign, c + sy * sign, '#ffe9a8', 'center');
    outlinedText(ctx, '星空（はるか遠く）', c, c + ring - 11, 'rgba(180, 200, 245, 0.85)', 'center');
  }
}

// --- 画面の文字 ---

function diagramText(kind) {
  const { name, inner } = retro.planet, north = state.lat >= 0;
  const east = north ? '東（左）' : '東（右）', west = north ? '西（右）' : '西（左）';
  switch (kind) {
    case 'retro': return `内側を速く回る${inner ? `${name}が、地球` : `地球が、外側の${name}`}を追い越しています。そのため${name}は、${west}へ戻って見えます。本当に後ろへ動いているわけではありません。`;
    case 'turning': return `${inner ? `${name}が地球` : `地球が${name}`}に追いついてきました。星空ではほとんど止まって見えます（「留」といいます）。このあと${west}へ戻りはじめます。`;
    case 'returning': return `追い越しが終わるころです。星空ではほとんど止まって見えます（「留」といいます）。このあと、また${east}へ進みます。`;
    default: return `地球も${name}も、太陽のまわりを同じ向きに回っています。${name}は、星空を${east}へ進んで見えます。`;
  }
}

// モードの間の、画面上部の情報（updateStatus から呼ばれる）
function updateRetroStatus() {
  const { t, planet, win } = retro, { name, id } = planet, { kind, episode: e } = phaseAt(t);
  setText(byId('status-time'), `${dayText(t)}　${state.placeName}`);
  const phase = byId('status-view');
  if (kind === 'retro') {
    const total = Math.round((e.end - e.start) / DAY);
    setText(phase, `${name}は逆行中（${Math.min(Math.floor((t - e.start) / DAY) + 1, total)}日目／${total}日間）`);
  } else {
    setText(phase, kind === 'direct' ? `${name}は順行中（ふだんの向き）` : `${name}は向きを変えるところ（留）`);
  }
  phase.className = kind === 'direct' ? 'direct' : 'retro';

  const motion = dailyMotion(id, t), v = planetDirection(id, t), p = altAzNow(v);
  const con = CONSTELLATION_NAMES[Astronomy.Constellation(raOf(v) / 15, Math.asin(clamp(v[2], -1, 1)) / DEG).symbol];
  setText(byId('status-motion'), `${con ? `${con[0]}の方向・` : ''}1日に${Math.abs(motion).toFixed(2)}°${motion < 0 ? '西へ' : '東へ'}`);
  const hour = new Date(clockForSky(t) + DAY / 48).getHours(); // いちばん近い「時」
  setText(byId('status-sky'), p.alt < 0 ? 'ここからは見えません（地平線の下）' : `${directionName(p.az)}の空 高さ${Math.round(p.alt)}°・${hour}時ごろ${sunAltitude > 0 ? '（昼間）' : ''}`);
  setText(byId('retro-diagram-text'), diagramText(kind));

  const slider = byId('retro-time');
  if (!retro.scrubbing) slider.value = Math.round((t - win.start) / DAY);
  if (slider.getAttribute('aria-valuetext') !== dayText(t)) slider.setAttribute('aria-valuetext', dayText(t));
  const dateInput = byId('input-date');
  if (!retro.playing && document.activeElement !== dateInput) dateInput.value = toInputValue(new Date(t));
}

// 選んだ逆行が変わったときに、つまみと一覧を合わせる
function syncEpisode() {
  const { start, end } = retro.win, e = retro.episode, slider = byId('retro-time');
  slider.max = Math.round((end - start) / DAY);
  // つまみの幅の分だけ内側で動くので、塗り分けもそれに合わせる
  const at = (t) => `calc(7px + (100% - 14px) * ${clamp((t - start) / (end - start), 0, 1).toFixed(4)})`;
  const stops = retro.track.episodes.map((x) => `var(--direct) ${at(x.start)}, var(--retro) ${at(x.start)}, var(--retro) ${at(x.end)}, var(--direct) ${at(x.end)}`);
  slider.style.background = `linear-gradient(to right, var(--direct) 0, ${stops.join(', ')}, var(--direct) 100%)`;
  setText(byId('retro-start'), dayText(start));
  setText(byId('retro-end'), dayText(end));

  let shift = retro.listShift;
  while (e.end < listRange(shift)[0]) shift--;
  while (e.start > listRange(shift)[1]) shift++;
  const list = byId('retro-list');
  if (shift !== retro.listShift || list.dataset.planet !== retro.planet.id) {
    retro.listShift = shift;
    list.dataset.planet = retro.planet.id;
    renderRetroList();
  }
  markEpisode();
}

function listRange(shift) {
  const s = retro.planet.synodic * DAY, now = Date.now() + shift * 4 * s;
  return [now - 5.5 * s, now + 0.9 * s];
}

function renderRetroList() {
  const now = Date.now(), [from, to] = listRange(retro.listShift);
  byId('retro-list').replaceChildren(
    ...episodesIn(retro.planet, from, to).filter(episodeInRange).reverse().map((e) => {
      const li = document.createElement('li'), button = document.createElement('button');
      const period = document.createElement('b'), detail = document.createElement('small');
      button.type = 'button';
      button.dataset.start = e.start;
      period.textContent = periodText(e.start, e.end);
      const mark = e.start > now ? '・これから' : e.end > now ? '・いま逆行中' : '';
      detail.textContent = `${Math.round((e.end - e.start) / DAY)}日間・${e.width.toFixed(e.width < 10 ? 1 : 0)}°戻る${mark}`;
      button.append(period, detail);
      button.addEventListener('click', () => playEpisode(e));
      li.append(button);
      return li;
    })
  );
  byId('btn-retro-older').disabled = from < RETRO_MIN + LONG_HALF;
  byId('btn-retro-newer').disabled = to > RETRO_MAX - LONG_HALF;
  markEpisode();
}

function markEpisode() {
  document.querySelectorAll('#retro-list button').forEach((b) => {
    const on = Math.abs(Number(b.dataset.start) - retro.episode.start) < DAY;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', String(on));
  });
  byId('btn-retro-prev').disabled = !neighborEpisode(-1);
  byId('btn-retro-next').disabled = !neighborEpisode(1);
}

function syncRetroPanel() {
  const { planet } = retro;
  const mark = (selector, isOn) =>
    document.querySelectorAll(selector).forEach((b) => {
      b.classList.toggle('active', isOn(b));
      b.setAttribute('aria-pressed', String(isOn(b)));
    });
  mark('#retro-planets button', (b) => b.dataset.planet === planet.id);
  mark('#retro-range button', (b) => b.dataset.range === retro.range);
  mark('#retro-connect button', (b) => (b.dataset.connect === '1') === retro.connect);
  setText(byId('retro-list-title'), `${planet.name}の逆行の一覧`);
  const shrunk = orbitShape(planet.id).shrink < 1;
  setText(byId('retro-diagram-note'), `輪の外側の線は、見える向きの移り変わりです。${shrunk ? `${planet.name}の軌道は、実際より縮めて描いています。` : ''}`);
}

// --- モードの始まりと終わり ---

function toggleRetroMode() {
  if (retro.on) endRetro();
  else startRetro();
  // 押したボタンが選ばれたままだと、次にスペースキーを押したときにモードが切り替わってしまうので、再生ボタンに移す
  byId(retro.on ? 'btn-retro-play' : 'btn-play').focus();
  if (retro.on) offerRetroGuide();
}

// くわしい説明。読んでいる間は再生を止めておき、閉じたら続きから再生する
const RETRO_GUIDE_KEY = 'browser-planetarium-hide-retro-guide'; // 「次から表示しない」を選んだか（2 つの版で共通）
let playAfterGuide = false;

function openRetroGuide() {
  playAfterGuide = retro.playing;
  playRetro(false);
  byId('retro-guide').showModal();
}

// モードを始めたときに出す。「次から表示しない」を選んでいれば出さない
function offerRetroGuide() {
  if (!byId('retro-guide-hide').checked) openRetroGuide();
}

// options：planet（惑星の id）、range（見る期間）、date（ミリ秒。正しい日付なら、その日で止まった状態から始める）
function startRetro({ planet, range, date } = {}) {
  if (retro.on) return;
  if (!hasAstronomy) {
    showRetroToast('惑星の計算に使う部品を読み込めませんでした。インターネットにつながっているか確かめて、開き直してください。');
    return;
  }
  // at は state.date を最後に進めた時刻。実時間のときは 1 秒ごとにしか進めないので、今の時刻だと最大 1 秒ずれる
  retro.saved = { date: state.date, at: lastFrameTime ? lastClockTime : Date.now(), speed: state.speed, playSpeed: state.playSpeed, view: { ...state.view } };
  retro.planet = RETRO_PLANETS.find((p) => p.id === planet) || RETRO_PLANETS[2];
  retro.range = ['past', 'long', 'near'].includes(range) ? range : 'past';
  retro.on = true;
  state.speed = 0;
  state.selected = null;
  document.body.classList.add('retro-mode');
  setRetroEntry(true);
  retro.episode = null;
  layoutRetro();
  if (Number.isFinite(date)) goToRetroDate(date);
  else selectEpisode(lastFinishedEpisode(retro.planet));
  setRetroSpeed('auto');
  syncRetroPanel();
  prepareRetroSky();
  updateRetroStatus();
  layoutRetro(); // 文字が入って高さが決まったところで、もう一度合わせる
  resetRetroView();
  const still = Number.isFinite(date) || window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  playRetro(!still);
}

// モードに入る前の日時・速さ・向き。時間が実時間で進んでいたときは、その間にたった分だけ進める
function stateBeforeRetro() {
  const { date, at, speed, playSpeed, view } = retro.saved;
  return { date: speed === 1 ? new Date(date.getTime() + Date.now() - at) : date, speed, playSpeed, view };
}

function endRetro() {
  if (!retro.on) return;
  const { date, speed, playSpeed, view } = stateBeforeRetro();
  retro.on = retro.playing = false;
  document.body.classList.remove('retro-mode');
  setRetroEntry(false);
  byId('retro-toast').hidden = byId('btn-retro-follow').hidden = true;
  byId('hint').hidden = true;
  byId('status-view').className = '';
  state.playSpeed = playSpeed;
  state.date = date;
  setView(view.az, view.alt, view.fov);
  setSpeed(speed);
  syncPanel();
}

// 入口のボタンの文字
function setRetroEntry(on) {
  setText(byId('btn-retro'), on ? '✕ 終える' : '逆行を見る');
  byId('btn-retro').title = on ? '逆行確認モードを終えて、もとの星空に戻る' : '逆行確認モード：惑星の逆行を早送りで見る';
  setText(byId('btn-retro-panel'), on ? '逆行確認モードを終える' : '逆行確認モードをはじめる');
  byId('btn-guide').title = on ? '逆行確認モードの説明' : 'このページの説明と使い方';
  byId('btn-guide').setAttribute('aria-label', byId('btn-guide').title);
}

// 描画方式を切り替えるときや、説明ページから戻るときに引き継ぐ値
function retroUrlParams() {
  if (!retro.on) return {};
  const running = retro.playing || (byId('retro-guide').open && playAfterGuide);
  return { retro: retro.planet.id, range: retro.range, day: new Date(retro.t).toISOString(), ...(running && { run: '1' }) };
}

// 「逆行とは」の説明ページへのリンク。戻ったときに同じ星空になるように、押したときの日時や向きを渡す。
// at は日時を最後に進めた時刻（実時間のとき、読んでいた間の分を進めるのに使う）。場所も含むので、サーバーに送られない # の後ろに付ける
function setupRetroArticleLinks() {
  document.querySelectorAll('.retro-article').forEach((a) =>
    a.addEventListener('click', () => {
      const at = retro.on || !lastFrameTime ? Date.now() : lastClockTime;
      a.href = `${RETRO_ARTICLE_URL}&${stateParams()}&at=${at}`;
    })
  );
}

const RETRO_KEY = 'browser-planetarium-retro'; // 点を線で結ぶかどうかの保存（Canvas 版と WebGL 版で共通）

function setupRetro() {
  try {
    if (localStorage.getItem(RETRO_KEY) === 'dots') retro.connect = false;
  } catch (e) {
    // 読み出せない環境では、線で結ぶ
  }
  byId('btn-retro').addEventListener('click', toggleRetroMode);
  byId('btn-guide-retro').addEventListener('click', () => {
    byId('guide').close();
    if (!retro.on) toggleRetroMode();
  });
  setupGuideDialog('retro-guide', RETRO_GUIDE_KEY);
  byId('retro-guide').addEventListener('close', () => {
    if (playAfterGuide && retro.on) playRetro(true);
  });
  setRetroEntry(false);
  setupRetroArticleLinks();

  // 設定
  for (const p of RETRO_PLANETS) {
    const b = document.createElement('button'), dot = document.createElement('i');
    b.type = 'button';
    b.dataset.planet = p.id;
    dot.style.background = p.color;
    b.append(dot, p.name);
    b.addEventListener('click', () => selectRetroPlanet(p));
    byId('retro-planets').append(b);
  }
  document.querySelectorAll('#retro-range button').forEach((b) => b.addEventListener('click', () => setRetroRange(b.dataset.range)));
  document.querySelectorAll('#retro-connect button').forEach((b) =>
    b.addEventListener('click', () => {
      retro.connect = b.dataset.connect === '1';
      try {
        localStorage.setItem(RETRO_KEY, retro.connect ? 'line' : 'dots');
      } catch (e) {
        // 保存できない環境では何もしない
      }
      syncRetroPanel();
      requestRender();
    })
  );
  byId('btn-retro-older').addEventListener('click', () => {
    retro.listShift--;
    renderRetroList();
  });
  byId('btn-retro-newer').addEventListener('click', () => {
    retro.listShift++;
    renderRetroList();
  });

  // 時間
  const slider = byId('retro-time');
  slider.addEventListener('input', () => {
    retro.scrubbing = true;
    retro.t = retro.win.start + Number(slider.value) * DAY;
    requestRender();
  });
  slider.addEventListener('change', () => {
    retro.scrubbing = false;
    retroFrameTime = 0;
    requestRender();
  });
  const goTo = (dir) => {
    const e = neighborEpisode(dir);
    if (e) playEpisode(e);
  };
  byId('btn-retro-prev').addEventListener('click', () => goTo(-1));
  byId('btn-retro-next').addEventListener('click', () => goTo(1));
  byId('btn-retro-restart').addEventListener('click', () => playRetroFrom(retro.win.start));
  byId('btn-retro-play').addEventListener('click', toggleRetroPlay);
  byId('btn-retro-follow').addEventListener('click', () => {
    resetRetroView();
    requestRender();
  });
  setupRetroSpeedMenu();

  // 仕組みの図。せまい画面では、星空が広く見えるよう閉じておく
  const openDiagram = (open) => {
    byId('retro-diagram-body').hidden = !open;
    byId('retro-diagram-toggle').setAttribute('aria-expanded', String(open));
    setText(byId('retro-diagram-arrow'), open ? '▾' : '▸');
    layoutRetro();
  };
  byId('retro-diagram-toggle').addEventListener('click', () => openDiagram(byId('retro-diagram-body').hidden));
  openDiagram(window.innerWidth > 1000 && window.innerHeight >= 620);

  window.addEventListener('resize', layoutRetro);
  const observer = new ResizeObserver(layoutRetro);
  for (const id of ['status', 'retro-diagram', 'retro-bar']) observer.observe(byId(id));
}

// 速さのメニュー（上向きに開く）
function setupRetroSpeedMenu() {
  const button = byId('btn-retro-speed'), menu = byId('retro-speed-menu');
  let focused = 0;
  const items = RETRO_SPEEDS.map(({ value, label }) => {
    const li = document.createElement('li');
    li.setAttribute('role', 'option');
    li.textContent = label;
    li.addEventListener('click', () => choose(value));
    menu.append(li);
    return li;
  });
  const setFocused = (i) => {
    focused = (i + items.length) % items.length;
    items.forEach((li, k) => li.classList.toggle('focused', k === focused));
  };
  const openMenu = (open) => {
    menu.hidden = !open;
    button.setAttribute('aria-expanded', String(open));
    byId('hint').hidden = true; // 一覧と説明が重ならないように
    if (open) setFocused(RETRO_SPEEDS.findIndex((s) => s.value === retro.speed));
  };
  const choose = (value) => {
    openMenu(false);
    button.focus();
    setRetroSpeed(value);
  };
  button.addEventListener('click', () => openMenu(menu.hidden));
  button.addEventListener('keydown', (e) => {
    if (menu.hidden) {
      if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
      openMenu(true);
    } else {
      switch (e.key) {
        case 'ArrowUp': setFocused(focused - 1); break;
        case 'ArrowDown': setFocused(focused + 1); break;
        case 'Enter': case ' ': choose(RETRO_SPEEDS[focused].value); break;
        case 'Escape': case 'Tab': openMenu(false); return;
        default: return;
      }
    }
    e.preventDefault();
  });
  // 一覧を押してもボタンの選択状態が外れないように（外れると、選んだあとに説明が出てしまう）
  menu.addEventListener('mousedown', (e) => e.preventDefault());
  document.addEventListener('pointerdown', (e) => {
    if (!menu.hidden && !e.target.closest('.retro-speed')) openMenu(false);
  });
}

// 自己テスト：火星の留の時刻を公開されている資料（astro-seek、世界時）と比べ、描いている空の向きを確かめる
function retroSelfTest() {
  const known = ['2018-06-26T21:04Z', '2018-08-27T14:05Z', '2020-09-09T22:22Z', '2022-10-30T13:26Z', '2025-02-24T02:00Z', '2027-04-01T14:08Z'];
  const stations = episodesIn(RETRO_PLANETS[2], Date.UTC(2018, 0, 1), Date.UTC(2028, 0, 1)).flatMap((e) => [e.start, e.end]);
  const minutes = Math.max(...known.map((k) => Math.min(...stations.map((s) => Math.abs(s - Date.parse(k)))) / 60000));

  // モードで描く惑星の向きと、画面に出す時刻に実際の場所から見える向きの差
  const { date, lat, lon } = state, keep = { on: retro.on, lst: retro.lst };
  let worst = 0;
  retro.on = true;
  for (const [la, lo] of [[35.6895, 139.6917], [-33.8688, 151.2093]]) {
    state.lat = la;
    state.lon = lo;
    const observer = new Astronomy.Observer(la, lo, 0);
    RETRO_PLANETS.forEach(({ id }, i) => {
      const t = Date.UTC(2020, i * 9, 11);
      retro.lst = norm360(raOf(planetDirection(id, t)) + (i - 3) * 8);
      state.date = new Date(t);
      const out = new Float32Array(3), when = new Date(clockForSky(t));
      transformToHorizon(horizonMatrix(state.date, la, skyLongitude()), new Float32Array(planetDirection(id, when.getTime())), out);
      const eq = Astronomy.Equator(id, when, observer, true, true), hor = Astronomy.Horizon(when, observer, eq.ra, eq.dec, 'normal');
      const mine = vecToAltAz(out[0], out[1], out[2]);
      worst = Math.max(worst, angularDistance(mine.alt, mine.az, hor.altitude, hor.azimuth));
    });
  }
  Object.assign(state, { date, lat, lon });
  Object.assign(retro, keep);
  return [
    { name: '逆行確認モード：火星の留の時刻（資料との差、6 回のうち最大）', diff: minutes, limit: 30, ok: minutes <= 30, unit: '分' },
    { name: '逆行確認モード：描いている空と、その時刻に実際に見える空（東京・シドニー、14 通り）', diff: worst, limit: 0.5, ok: worst <= 0.5 },
  ];
}
// ===== 逆行確認モード（ここまで） =====

// ===== 6. 自己テスト（index.html?test で実行。結果は画面と開発者ツールのコンソールに出る） =====

// Stellarium で確かめた値をここに書き足すと、そのずれも ±0.5° 以内か確認できる
//   書き方：{ name: 'ベガ', hip: 91262, date: '2026-08-12T22:00:00+09:00', lat: 35.6895, lon: 139.6917, alt: 高度, az: 方位 }
//   Stellarium 側：観測地と日時を同じにして、大気差ありのまま、星の情報欄の「方位/高度」を書き写す
//   （Stellarium の方位は北 0°・東 90° で、このアプリと同じ）
const STELLARIUM_REFERENCE = [];

// 2 つの方向（高度・方位、度）のあいだの角度（度）
function angularDistance(alt1, az1, alt2, az2) {
  const a = altAzToVec(alt1, az1), b = altAzToVec(alt2, az2);
  return Math.acos(clamp(a[0] * b[0] + a[1] * b[1] + a[2] * b[2], -1, 1)) / DEG;
}

// このアプリの計算方法で、ある星の高度・方位を求める
function starAltAz(hip, date, lat, lon) {
  const row = STAR_DATA.find((r) => r[4] === hip);
  const out = new Float32Array(3);
  transformToHorizon(horizonMatrix(date, lat, lon), new Float32Array(radecToVec(row[0], row[1])), out);
  return { ...vecToAltAz(out[0], out[1], out[2]), ra: row[0], dec: row[1] };
}

function runSelfTest() {
  const results = [];
  const check = (name, diff, limit) => results.push({ name, diff, limit, ok: diff <= limit });

  // 1. 恒星時：Meeus『Astronomical Algorithms』例 12.a / 12.b の答えと比べる
  check('恒星時（Meeus 例12.a 1987/4/10 0h UT）', Math.abs(gmstDeg(2446895.5) - 197.693195), 0.001);
  check('恒星時（Meeus 例12.b 1987/4/10 19:21 UT）', Math.abs(gmstDeg(2446896.30625) - 128.737873), 0.001);

  // 2. 歳差：Meeus 例 21.b（ペルセウス座θ星、J2000 → 2028/11/13）。固有運動を加えたあとの座標から始める
  const v = radecToVec(41.054063, 49.22775);
  const P = precessionMatrix(2462088.69);
  const w = [0, 1, 2].map((i) => P[i * 3] * v[0] + P[i * 3 + 1] * v[1] + P[i * 3 + 2] * v[2]);
  const ra = norm360(Math.atan2(w[1], w[0]) / DEG), dec = Math.asin(w[2]) / DEG;
  check('歳差（Meeus 例21.b）', angularDistance(dec, ra, 49.348483, 41.547214), 0.001);

  // 3. 星の高度・方位を、精密な計算ライブラリ Astronomy Engine（章動・光行差込み）と比べる
  //    いろいろな星・日時・場所で、地平線より上にあるものすべてを調べ、一番大きいずれを見る
  if (hasAstronomy) {
    const starList = [32349, 91262, 11767, 80763, 30438, 27989, 69673, 113368, 37279, 24436]; // シリウス・ベガ・北極星など
    const dates = ['2000-01-01T12:00:00Z', '2026-01-15T12:00:00Z', '2026-08-12T13:00:00Z', '2026-10-07T10:30:00Z', '2040-03-01T18:30:00Z', '2050-06-21T00:00:00Z'];
    const places = [[35.6895, 139.6917], [43.0618, 141.3545], [26.2124, 127.6809], [-33.8688, 151.2093], [51.4769, 0]];
    let worst = 0, worstLow = 0, count = 0, lowCount = 0, worstCase = '';
    for (const hip of starList) {
      for (const iso of dates) {
        for (const [lat, lon] of places) {
          const date = new Date(iso);
          const mine = starAltAz(hip, date, lat, lon);
          Astronomy.DefineStar(Astronomy.Body.Star1, mine.ra / 15, mine.dec, 1000);
          const obs = new Astronomy.Observer(lat, lon, 0);
          const equ = Astronomy.Equator(Astronomy.Body.Star1, date, obs, true, true);
          const ref = Astronomy.Horizon(date, obs, equ.ra, equ.dec, 'normal');
          if (ref.altitude < 0) continue;
          const d = angularDistance(mine.alt, mine.az, ref.altitude, ref.azimuth);
          count++;
          if (d > worst) {
            worst = d;
            worstCase = `HIP ${hip} ${iso} (${lat}, ${lon})`;
          }
          if (ref.altitude < 10) {
            lowCount++;
            worstLow = Math.max(worstLow, d);
          }
        }
      }
    }
    check(`星の位置 vs Astronomy Engine（${count} 通り、最大は ${worstCase}）`, worst, 0.5);
    check(`  うち地平線近く（高度 10° 未満、${lowCount} 通り）`, worstLow, 0.5);
    results.push(...retroSelfTest());
  } else {
    results.push({ name: 'Astronomy Engine が読み込めないため、比較テストは省略', diff: NaN, limit: 0.5, ok: true });
  }

  // 4. Stellarium の値（登録されていれば）
  for (const r of STELLARIUM_REFERENCE) {
    const mine = starAltAz(r.hip, new Date(r.date), r.lat, r.lon);
    check(`Stellarium：${r.name}（${r.date}）`, angularDistance(mine.alt, mine.az, r.alt, r.az), 0.5);
  }
  if (STELLARIUM_REFERENCE.length === 0) {
    results.push({ name: 'Stellarium の値は未登録（STELLARIUM_REFERENCE に追加すると確認されます）', diff: NaN, limit: 0.5, ok: true });
  }
  return results;
}


// GPU（シェーダー）で計算した星の位置が、CPU で計算した位置と一致するか確かめる
//   CPU で求めた方向にカメラを向けて星を 1 つだけ描き、写った光の中心が画面の真ん中にあるかを見る
function gpuPositionTest() {
  const tokyo = [35.6895, 139.6917];
  const cases = [
    ['シリウス', 32349, '2026-01-15T13:00:00Z', ...tokyo],
    ['ベガ', 91262, '2026-08-12T13:00:00Z', ...tokyo],
    ['北極星', 11767, '2026-10-07T12:00:00Z', 43.0618, 141.3545],
    ['アンタレス', 80763, '2026-06-01T14:00:00Z', 26.2124, 127.6809],
    ['カノープス', 30438, '2026-01-15T13:00:00Z', -33.8688, 151.2093],
  ];
  // 大気差が一番大きい地平線すれすれ：東京から見たカノープス（高度 3° 未満になる時刻を探す）
  for (let k = 0; k < 96; k++) {
    const d = new Date(Date.UTC(2026, 1, 1, 0, 15 * k));
    const alt = starAltAz(30438, d, ...tokyo).alt;
    if (alt > 0.3 && alt < 3) {
      cases.push([`カノープス（東京・高度 ${alt.toFixed(1)}°）`, 30438, d.toISOString(), ...tokyo]);
      break;
    }
  }

  const size = 128, fovDeg = 2;
  const target = new THREE.WebGLRenderTarget(size, size);
  const cam = new THREE.PerspectiveCamera(fovDeg, 1, 0.1, 2000);
  const material = makeStarMaterial();
  material.uniforms.uM = { value: new THREE.Matrix3() };
  material.uniforms.uLimit.value = 10;
  material.uniforms.uGroundU.value = -2;
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(3), 3));
  geometry.setAttribute('aMag', new THREE.BufferAttribute(new Float32Array([0]), 1));
  geometry.setAttribute('aColor', new THREE.BufferAttribute(new Float32Array([1, 1, 1]), 3));
  const points = new THREE.Points(geometry, material);
  points.frustumCulled = false;
  const testScene = new THREE.Scene();
  testScene.add(points);
  const buf = new Uint8Array(size * size * 4);

  let worst = 0, detail = '';
  for (const [name, hip, iso, lat, lon] of cases) {
    const date = new Date(iso);
    const expected = starAltAz(hip, date, lat, lon); // CPU の計算（大気差込み）
    material.uniforms.uM.value.set(...horizonMatrix(date, lat, lon));
    geometry.attributes.position.array.set(stars.j2000.subarray(stars.hip.indexOf(hip) * 3, stars.hip.indexOf(hip) * 3 + 3));
    geometry.attributes.position.needsUpdate = true;
    cam.rotation.set(expected.alt * DEG, -expected.az * DEG, 0, 'YXZ');
    cam.updateMatrixWorld();
    renderer.setRenderTarget(target);
    renderer.setClearColor(0x000000, 1);
    renderer.clear();
    renderer.render(testScene, cam);
    renderer.readRenderTargetPixels(target, 0, 0, size, size, buf);
    // 明るさで重みをつけた光の中心
    let sw = 0, sxp = 0, syp = 0;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const v = buf[(y * size + x) * 4];
        sw += v;
        sxp += v * (x + 0.5);
        syp += v * (y + 0.5);
      }
    }
    const diff = sw > 0 ? (Math.hypot(sxp / sw - size / 2, syp / sw - size / 2) * fovDeg) / size : Infinity;
    if (diff > worst) {
      worst = diff;
      detail = name;
    }
  }
  renderer.setRenderTarget(null);
  target.dispose();
  material.dispose();
  geometry.dispose();
  return { name: `GPU と CPU の星の位置の一致（${cases.length} 通り、最大は ${detail}）`, diff: worst, limit: 0.05, ok: worst <= 0.05 };
}

// 描画にかかる時間（ミリ秒）を測る。60fps を保つには 1 フレーム 16ms 以内
//   GPU の処理は後回しにされるので、毎回 finish() で GPU が描き終わるまで待って測る
function measureRenderTime(times) {
  const gl = renderer.getContext();
  const az0 = state.view.az;
  const t0 = performance.now();
  for (let i = 0; i < times; i++) {
    state.view.az = norm360(az0 + i); // ドラッグ中と同じく、毎回視点を変えて
    render();
    gl.finish();
  }
  const ms = (performance.now() - t0) / times;
  state.view.az = az0;
  requestRender();
  return ms;
}

function showTestReport() {
  const results = runSelfTest();
  results.push(gpuPositionTest());
  const ms = measureRenderTime(30);
  results.push({ name: `描画時間 1 フレーム平均 ${ms.toFixed(1)} ms`, diff: ms, limit: 16, ok: ms <= 16, unit: 'ms' });
  console.table(results);
  const box = document.createElement('div');
  box.className = 'test-report';
  const allOk = results.every((r) => r.ok);
  box.innerHTML =
    `<h2>${allOk ? '✅ すべて合格' : '❌ 不合格あり'}</h2>` +
    results
      .map((r) => {
        const val = isNaN(r.diff) ? '' : `${r.unit === 'ms' ? '' : 'ずれ '}${r.diff < 0.01 && r.unit !== 'ms' ? r.diff.toExponential(1) : r.diff.toFixed(r.unit === 'ms' ? 1 : 3)}${r.unit || '°'}（基準 ${r.limit}${r.unit || '°'} 以内）`;
        return `<div class="${r.ok ? 'ok' : 'ng'}">${r.ok ? '○' : '×'} ${r.name}<br><small>${val}</small></div>`;
      })
      .join('') +
    '<button type="button">閉じる</button>';
  box.querySelector('button').addEventListener('click', () => box.remove());
  document.body.appendChild(box);
}

// URL で初期状態を指定できる（例：?date=2026-08-12T22:00&lat=35.7&lon=139.7&az=180&alt=40&fov=90&mag=6）
function applyUrlParams() {
  const q = new URLSearchParams(location.search);
  const num = (k) => (q.has(k) && !isNaN(parseFloat(q.get(k))) ? parseFloat(q.get(k)) : null);
  if (q.has('date')) {
    const d = new Date(q.get('date'));
    if (!isNaN(d)) {
      state.date = d;
      state.speed = 0;
    }
  }
  if (num('lat') !== null && num('lon') !== null) {
    state.lat = clamp(num('lat'), -90, 90);
    state.lon = clamp(num('lon'), -180, 180);
    state.placeName = q.get('place') || `${state.lat.toFixed(2)}°, ${state.lon.toFixed(2)}°`;
  }
  const v = state.view;
  setView(num('az') ?? v.az, num('alt') ?? v.alt, num('fov') ?? v.fov);
  if (num('mag') !== null) state.limitMag = clamp(num('mag'), 1, 6.5);
  // ここから下は描画方式の切り替えで渡される値
  if (num('play') !== null) state.playSpeed = num('play');
  if (num('speed') !== null) state.speed = num('speed');
  if (q.has('show')) {
    const on = q.get('show').split(',');
    Object.keys(state.show).forEach((k) => (state.show[k] = on.includes(k)));
  }
  if (q.has('switch')) {
    saveSettings();
    // 再読み込みしたときに切り替え時の値へ戻らないよう、URL から取り除く
    try {
      history.replaceState(null, '', location.pathname);
    } catch (e) {
      // 取り除けない環境ではそのままにする
    }
  }
}

// ===== 7. 起動 =====

function showFatal(message) {
  document.getElementById('status-time').textContent = message;
  document.getElementById('status-view').textContent = '';
  // 設定パネルは動かないので、ここから Canvas 版へ移れるようにする
  const link = document.createElement('a');
  link.href = OTHER_VERSION_URL;
  link.textContent = ' Canvas 版を開く';
  document.getElementById('status-time').appendChild(link);
}

function main() {
  try {
    renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  } catch (e) {
    showFatal('このブラウザでは WebGL（3D 表示）が使えません。Canvas 版をお使いください。');
    return;
  }
  octx = overlay.getContext('2d');
  scene = new THREE.Scene();
  camera = new THREE.PerspectiveCamera(60, 1, 0.1, 2000);
  sharedM.value = new THREE.Matrix3();
  labelVec = new THREE.Vector3();
  camForward = new THREE.Vector3();

  loadSettings();
  // 描画方式を切り替えたとき、自己テストのとき、逆行確認モードから始めるときは、説明を自動では出さない
  const params = new URLSearchParams(location.search);
  const showGuide = !params.has('switch') && !params.has('test') && !params.has('retro');
  applyUrlParams();
  prepareSky();
  prepareStars();
  prepareConstellations();
  prepareGround();
  prepareBodies();
  setupInput();
  setupPanel();
  setupRetro();
  resizeCanvas();
  if (new URLSearchParams(location.search).has('test')) {
    render();
    showTestReport();
  }
  setupGuide(showGuide);
  // URL で逆行確認モードから始める（例：?retro=Mars&range=past&day=2025-01-16）
  if (params.has('retro')) {
    startRetro({ planet: params.get('retro'), range: params.get('range'), date: Date.parse(params.get('day')) });
    if (params.has('run')) playRetro(true);
    if (!params.has('switch') || params.has('intro')) offerRetroGuide(); // intro：説明ページの「逆行を見る」から来たとき
  }
}

// （起動は、ファイル末尾の星データを読み込んだあとに行う）

// ===== 星のデータ（自動生成。手で編集しないでください） =====

// 恒星：[赤経(度, J2000), 赤緯(度, J2000), 等級, B-V色指数, HIP番号]（明るい順、6等まで 5044 個）
const STAR_DATA = [
  [101.29,-16.72,-1.44,0.01,32349],[95.99,-52.7,-0.62,0.16,30438],[213.92,19.18,-0.05,1.24,69673],[219.9,-60.83,-0.01,0.71,71683],[279.23,38.78,0.03,0,91262],[79.17,46,0.08,0.8,24608],[78.63,-8.2,0.18,-0.03,24436],[114.83,5.23,0.4,0.43,37279],
  [24.43,-57.24,0.45,-0.16,7588],[88.79,7.41,0.45,1.5,27989],[210.96,-60.37,0.61,-0.23,68702],[297.7,8.87,0.76,0.22,97649],[186.65,-63.1,0.77,-0.24,60718],[68.98,16.51,0.87,1.54,21421],[201.3,-11.16,0.98,-0.23,65474],[247.35,-26.43,1.06,1.87,80763],
  [116.33,28.03,1.16,0.99,37826],[344.41,-29.62,1.17,0.14,113368],[191.93,-59.69,1.25,-0.24,62434],[310.36,45.28,1.25,0.09,102098],[219.9,-60.84,1.35,0.9,71681],[152.09,11.97,1.36,-0.09,49669],[104.66,-28.97,1.5,-0.21,33579],[113.65,31.89,1.58,0.03,36850],
  [187.79,-57.11,1.59,1.6,61084],[263.4,-37.1,1.62,-0.23,85927],[81.28,6.35,1.64,-0.22,25336],[81.57,28.61,1.65,-0.13,25428],[138.3,-69.72,1.67,0.07,45238],[84.05,-1.2,1.69,-0.18,26311],[332.06,-46.96,1.73,-0.07,109268],[85.19,-1.94,1.74,-0.2,26727],
  [122.38,-47.34,1.75,-0.14,39953],[193.51,55.96,1.76,-0.02,62956],[51.08,49.86,1.79,0.48,15863],[276.04,-34.38,1.79,-0.03,90185],[165.93,61.75,1.81,1.06,54061],[107.1,-26.39,1.83,0.67,34444],[206.89,49.31,1.85,-0.1,67301],[125.63,-59.51,1.86,1.2,41037],
  [264.33,-43,1.86,0.41,86228],[89.88,44.95,1.9,0.08,28360],[252.17,-69.03,1.91,1.45,82273],[99.43,16.4,1.93,0,31681],[131.18,-54.71,1.93,0.04,42913],[306.41,-56.74,1.94,-0.12,100751],[37.95,89.26,1.97,0.64,11767],[95.67,-17.96,1.98,-0.24,30324],
  [141.9,-8.66,1.99,1.44,46390],[31.79,23.46,2.01,1.15,9884],[154.99,19.84,2.01,1.13,50583],[10.9,-17.99,2.04,1.02,3419],[283.82,-26.3,2.05,-0.13,92855],[211.67,-36.37,2.06,1.01,68933],[2.1,29.09,2.07,-0.04,677],[17.43,35.62,2.07,1.58,5447],
  [86.94,-9.67,2.07,-0.17,27366],[222.68,74.16,2.07,1.47,72607],[340.67,-46.88,2.07,1.61,112122],[263.73,12.56,2.08,0.16,86032],[47.04,40.96,2.09,0,14576],[30.97,42.33,2.1,1.37,9640],[177.26,14.57,2.14,0.09,57632],[14.18,60.72,2.15,-0.05,4427],
  [190.38,-48.96,2.2,-0.02,61932],[120.9,-40,2.21,-0.27,39429],[139.27,-59.28,2.21,0.19,45556],[233.67,26.71,2.22,0.03,76267],[137,-43.43,2.23,1.67,44816],[200.98,54.93,2.23,0.06,65378],[305.56,40.26,2.23,0.67,100453],[10.13,56.54,2.24,1.17,3179],
  [269.15,51.49,2.24,1.52,87833],[83,-0.3,2.25,-0.17,25930],[2.29,59.15,2.28,0.38,746],[204.97,-53.47,2.29,-0.17,66657],[240.08,-22.62,2.29,-0.12,78401],[252.54,-34.29,2.29,1.14,82396],[220.48,-47.39,2.3,-0.15,71860],[218.88,-42.16,2.33,-0.16,71352],
  [165.46,56.38,2.34,0.03,53910],[221.25,27.07,2.35,0.97,72105],[326.05,9.88,2.38,1.52,107315],[265.62,-39.03,2.39,-0.17,86670],[6.57,-42.31,2.4,1.08,2081],[178.46,53.69,2.41,0.04,58001],[257.59,-15.72,2.43,0.06,84012],[345.94,28.08,2.44,1.66,113881],
  [111.02,-29.3,2.45,-0.08,35904],[319.64,62.59,2.45,0.26,105199],[140.53,-55.01,2.47,-0.14,45941],[311.55,33.97,2.48,1.02,102488],[346.19,15.21,2.49,0,113963],[45.57,4.09,2.54,1.63,14135],[249.29,-10.57,2.54,0.04,81377],[208.88,-47.29,2.55,-0.18,68002],
  [168.53,20.52,2.56,0.13,54872],[241.36,-19.81,2.56,-0.06,78820],[83.18,-17.82,2.58,0.21,25985],[182.09,-50.72,2.58,-0.13,59196],[183.95,-17.54,2.58,-0.11,59803],[285.65,-29.88,2.6,0.06,93506],[229.25,-9.38,2.61,-0.07,74785],[236.07,6.43,2.63,1.17,77070],
  [28.66,20.81,2.64,0.17,8903],[84.91,-34.07,2.65,-0.12,26634],[89.93,37.21,2.65,-0.08,28380],[188.6,-23.4,2.65,0.89,61359],[21.45,60.24,2.66,0.16,6686],[208.67,18.4,2.68,0.58,67927],[224.63,-43.13,2.68,-0.18,73273],[74.25,33.17,2.69,1.49,23015],
  [161.69,-49.42,2.69,0.9,52727],[189.3,-69.14,2.69,-0.18,61585],[262.69,-37.3,2.7,-0.18,85696],[109.29,-37.1,2.71,1.62,35264],[275.25,-29.83,2.72,1.38,89931],[296.56,10.61,2.72,1.51,97278],[243.59,-3.69,2.73,1.58,79593],[246,61.51,2.73,0.91,80331],
  [160.74,-64.39,2.74,-0.22,52419],[190.42,-1.45,2.74,0.37,61941],[83.86,-5.91,2.75,-0.21,26241],[200.15,-36.71,2.75,0.07,65109],[222.72,-16.04,2.75,0.15,72622],[265.87,4.57,2.76,1.17,86742],[76.96,-5.09,2.78,0.16,23875],[247.56,21.49,2.78,0.95,80816],
  [258.66,14.39,2.78,1.16,84345],[183.79,-58.75,2.79,-0.19,59747],[262.61,52.3,2.79,0.95,85670],[233.79,-41.17,2.8,-0.22,76297],[82.06,-20.76,2.81,0.81,25606],[250.32,31.6,2.81,0.65,81693],[6.44,-77.25,2.82,0.62,2021],[248.97,-28.22,2.82,-0.21,81266],
  [276.99,-25.42,2.82,1.02,90496],[3.31,15.18,2.83,-0.19,1067],[121.89,-24.3,2.83,0.46,39757],[238.79,-63.43,2.83,0.32,77952],[58.53,31.88,2.84,0.27,18246],[261.33,-55.53,2.84,1.48,85258],[262.96,-49.88,2.84,-0.14,85792],[56.87,24.11,2.85,-0.09,17702],
  [195.54,10.96,2.85,0.93,63608],[326.76,-16.13,2.85,0.18,107556],[29.69,-61.57,2.86,0.29,9236],[296.24,45.13,2.86,0,97165],[95.74,22.51,2.87,1.62,30343],[229.73,-68.68,2.87,0.01,74946],[334.63,-60.26,2.87,1.39,110130],[44.57,-40.3,2.88,0.13,13847],
  [287.44,-21.02,2.88,0.38,94141],[111.79,8.29,2.89,-0.1,36188],[194.01,38.32,2.89,-0.11,63125],[239.71,-26.11,2.89,-0.18,78265],[59.46,40.01,2.9,-0.2,18532],[245.3,-25.59,2.9,0.3,80112],[322.89,-5.57,2.9,0.83,106278],[46.2,53.51,2.91,0.72,14328],
  [146.78,-65.07,2.92,0.27,48002],[340.75,30.22,2.93,0.85,112158],[102.48,-50.61,2.94,1.21,32768],[187.47,-16.52,2.94,-0.01,60965],[331.45,-0.32,2.95,0.97,109074],[59.51,-13.51,2.97,1.59,18543],[84.41,21.14,2.97,-0.15,26451],[146.46,23.77,2.97,0.81,47908],
  [271.45,-30.42,2.98,0.98,88635],[199.73,-23.17,2.99,0.92,64962],[266.9,-40.13,2.99,0.51,87073],[286.35,13.86,2.99,0.01,93747],[32.39,34.99,3,0.14,10064],[167.42,44.5,3,1.14,54539],[230.18,71.83,3,0.06,75097],[252.97,-38.05,3,-0.2,82514],
  [328.48,-37.36,3,-0.08,108085],[55.73,47.79,3.01,-0.12,17358],[95.08,-30.06,3.02,-0.16,30122],[105.76,-23.83,3.02,-0.08,33977],[182.53,-22.62,3.02,1.33,59316],[75.49,43.82,3.03,0.54,23416],[191.57,-68.11,3.04,-0.18,62322],[218.02,38.31,3.04,0.19,71075],
  [292.68,27.96,3.05,1.09,95947],[305.25,-14.78,3.05,0.79,100345],[100.98,25.13,3.06,1.38,32246],[155.58,41.5,3.06,1.6,50801],[288.14,67.66,3.07,0.99,94376],[274.41,-36.76,3.1,1.58,89642],[133.85,5.95,3.11,0.98,43813],[162.41,-16.19,3.11,1.23,52943],
  [173.95,-63.02,3.11,-0.04,56561],[309.39,-47.29,3.11,1,101772],[87.74,-35.77,3.12,1.15,27628],[134.8,48.04,3.12,0.22,44127],[254.66,-55.99,3.12,1.55,83081],[258.76,24.84,3.12,0.08,84379],[224.79,-42.1,3.13,-0.21,73334],[140.26,34.39,3.14,1.55,45860],
  [142.81,-57.03,3.16,1.54,46701],[258.76,36.81,3.16,1.44,84380],[99.44,-43.2,3.17,-0.1,31685],[143.21,51.68,3.17,0.48,46853],[257.2,65.71,3.17,-0.12,83895],[281.41,-26.99,3.17,-0.11,92041],[76.63,41.23,3.18,-0.15,23767],[220.63,-64.98,3.18,0.26,71908],
  [72.46,6.96,3.19,0.48,22449],[76.37,-22.37,3.19,1.46,23685],[254.42,9.38,3.19,1.16,83000],[267.46,-37.04,3.19,1.19,87261],[318.23,30.23,3.21,0.99,104732],[354.84,77.63,3.21,1.03,116727],[230.34,-40.65,3.22,-0.23,75141],[244.58,-4.69,3.23,0.97,79882],
  [275.33,-2.9,3.23,0.94,89962],[322.17,70.56,3.23,-0.2,106032],[102.05,-61.94,3.24,0.23,32607],[302.83,-0.82,3.24,-0.07,99473],[112.31,-43.3,3.25,1.51,36377],[211.59,-26.68,3.25,1.09,68895],[226.02,-25.28,3.25,1.67,73714],[284.74,32.69,3.25,-0.05,93194],
  [56.81,-74.24,3.26,1.59,17678],[9.83,30.86,3.27,1.27,3092],[260.5,-25,3.27,-0.19,84970],[343.66,-15.82,3.27,0.07,113136],[78.23,-16.21,3.29,-0.11,24305],[153.43,-70.04,3.29,-0.07,50099],[231.23,58.97,3.29,1.17,75458],[68.5,-55.04,3.3,-0.08,21281],
  [158.01,-61.69,3.3,-0.09,51576],[93.72,22.51,3.31,1.6,29655],[261.35,-56.38,3.31,-0.15,85267],[16.52,-46.72,3.32,0.89,5165],[46.29,38.84,3.32,1.53,14354],[183.86,57.03,3.32,0.08,59774],[258.04,-43.24,3.32,0.44,84143],[269.76,-9.77,3.32,0.99,88048],
  [286.74,-27.67,3.32,1.17,93864],[63.61,-62.47,3.33,0.92,19780],[168.56,15.43,3.33,0,54879],[117.32,-24.86,3.34,1.22,38170],[28.6,63.67,3.35,-0.15,8886],[81.12,-2.4,3.35,-0.24,25281],[101.32,12.9,3.35,0.44,32362],[127.57,60.72,3.35,0.86,41704],
  [291.37,3.11,3.36,0.32,95501],[230.67,-44.69,3.37,-0.19,75264],[131.69,6.42,3.38,0.69,43109],[203.67,-0.6,3.38,0.11,66249],[83.78,9.93,3.39,-0.16,26207],[154.27,-61.33,3.39,1.54,50371],[193.9,3.4,3.39,1.57,63090],[332.71,58.2,3.39,1.56,109492],
  [67.17,15.87,3.4,0.18,20894],[22.09,-43.32,3.41,1.54,6867],[60.17,12.49,3.41,-0.1,18724],[207.38,-41.69,3.41,-0.22,67464],[228.07,-52.1,3.41,0.92,74395],[311.32,61.84,3.41,0.91,102422],[340.37,10.83,3.41,-0.09,112029],[28.27,29.58,3.42,0.49,8796],
  [240.03,-38.4,3.42,-0.21,78384],[266.61,27.72,3.42,0.75,86974],[311.24,-66.2,3.42,0.16,102395],[137.74,-58.97,3.43,-0.19,45080],[154.17,23.42,3.43,0.31,50335],[286.56,-4.88,3.43,-0.1,93805],[154.27,42.91,3.45,0.03,50372],[12.28,57.82,3.46,0.59,3821],
  [17.15,-10.18,3.46,1.16,5364],[119.19,-52.98,3.46,-0.18,38827],[228.88,33.31,3.46,0.96,74666],[40.83,3.24,3.47,0.09,12706],[207.4,-42.47,3.47,-0.17,67472],[151.83,16.76,3.48,-0.03,49583],[250.72,38.92,3.48,0.92,81833],[26.02,-15.94,3.49,0.73,8102],
  [105.43,-27.93,3.49,1.73,33856],[169.62,33.09,3.49,1.4,55219],[225.49,40.39,3.49,0.96,73555],[276.74,-45.97,3.49,-0.18,90422],[342.14,-51.32,3.49,0.08,112623],[102.46,-32.51,3.5,-0.12,32759],[110.03,21.98,3.5,0.37,35550],[342.42,66.2,3.5,1.05,112724],
  [299.69,19.49,3.51,1.57,98337],[342.5,24.6,3.51,0.93,112748],[55.81,-9.76,3.52,0.92,17378],[145.29,9.89,3.52,0.52,47508],[149.22,-54.57,3.52,-0.07,48774],[282.52,33.36,3.52,0,92420],[284.43,-21.11,3.52,1.15,93085],[332.55,6.2,3.52,0.09,109427],
  [67.15,19.18,3.53,1.01,20889],[124.13,9.19,3.53,1.48,40526],[173.25,-31.86,3.54,0.95,56343],[237.41,-3.43,3.54,-0.04,77516],[264.4,-15.4,3.54,0.26,86263],[64.47,-33.8,3.55,-0.11,20042],[86.74,-14.82,3.55,0.1,27288],[214.85,-46.06,3.55,-0.18,69996],
  [275.26,72.73,3.55,0.49,89937],[302.18,-66.18,3.55,0.75,99240],[4.86,-8.82,3.56,1.21,1562],[34.13,-51.51,3.56,-0.12,10602],[169.84,-14.78,3.56,1.11,55282],[253.08,-38.02,3.56,-0.21,82545],[116.11,24.4,3.57,0.93,37740],[135.91,47.16,3.57,0.01,44471],
  [217.96,30.37,3.57,1.3,71053],[230.45,-36.26,3.57,1.53,75177],[109.52,16.54,3.58,0.11,35350],[304.51,-12.54,3.58,0.88,100064],[24.5,48.63,3.59,1.27,7607],[79.4,-6.84,3.59,-0.11,24674],[86.12,-22.45,3.59,0.48,27072],[177.67,1.76,3.59,0.52,57757],
  [185.34,-60.4,3.59,1.39,60260],[21.01,-8.18,3.6,1.07,6537],[103.2,33.96,3.6,0.1,33018],[130.07,-52.92,3.6,-0.17,42536],[142.68,-40.47,3.6,0.37,46651],[234.26,-28.14,3.6,1.36,76470],[262.77,-60.68,3.6,-0.1,85727],[42.5,27.26,3.61,-0.1,13209],
  [51.2,9.03,3.61,0.89,15900],[152.65,-12.35,3.61,1.01,49841],[195.57,-71.55,3.61,1.19,63613],[266.43,-64.72,3.61,1.16,86929],[22.87,15.35,3.62,0.97,7097],[57.29,24.05,3.62,-0.07,17847],[116.31,-37.97,3.62,1.71,37819],[253.65,-42.36,3.62,1.39,82729],
  [345.48,42.33,3.62,-0.1,113726],[176.4,-66.73,3.63,0.16,57363],[309.39,14.6,3.64,0.43,101769],[64.95,15.63,3.65,0.98,20205],[142.88,63.06,3.65,0.36,46733],[236.55,15.42,3.65,0.07,77233],[271.66,-50.09,3.65,-0.1,88714],[337.21,-0.02,3.65,0.41,110960],
  [231.96,29.11,3.66,0.32,75695],[234.66,-29.78,3.66,-0.18,76600],[211.1,64.38,3.67,-0.05,68756],[313.7,-58.45,3.67,1.25,103227],[72.8,5.61,3.68,-0.16,22549],[130.9,-33.19,3.68,-0.18,42828],[296.85,18.53,3.68,1.31,97365],[347.36,-21.17,3.68,1.2,114341],
  [9.24,53.9,3.69,-0.2,2920],[28.99,-51.61,3.69,0.84,9007],[75.62,41.08,3.69,1.15,23453],[146.31,-62.51,3.69,1.01,47854],[176.51,47.78,3.69,1.18,57399],[325.02,-16.66,3.69,0.32,106985],[49.88,-21.76,3.7,1.61,15474],[269.44,29.25,3.7,0.94,87933],
  [349.29,3.28,3.7,0.92,114971],[73.56,2.44,3.71,-0.18,22797],[89.1,-14.17,3.71,0.34,28103],[118.05,-40.58,3.71,1.01,38414],[237.7,4.48,3.71,0.15,77622],[271.84,9.56,3.71,0.16,88771],[298.83,6.41,3.71,0.86,98036],[53.23,-9.46,3.72,0.88,16537],
  [56.22,24.11,3.72,-0.1,17499],[89.88,54.28,3.72,1.01,28358],[316.23,43.93,3.72,1.61,104060],[51.79,9.73,3.73,-0.08,16083],[221.56,1.89,3.73,0,72220],[268.38,56.87,3.73,1.18,87585],[325.37,-77.39,3.73,1.01,107089],[343.15,-7.58,3.73,1.63,112961],
  [27.87,-10.33,3.74,1.14,8645],[245.48,19.15,3.74,0.3,80170],[318.7,38.05,3.74,0.39,104887],[136.04,-47.1,3.75,1.17,44511],[266.97,2.71,3.75,0.04,87108],[83.41,-62.49,3.76,0.64,26069],[87.83,-20.88,3.76,0.98,27654],[97.2,-7.03,3.76,-0.11,30867],
  [286.17,-21.74,3.76,1.01,93683],[292.43,51.73,3.76,0.15,95853],[337.82,50.28,3.76,0.03,111169],[42.67,55.9,3.77,1.69,13268],[56.3,42.58,3.77,0.43,17529],[65.73,17.54,3.77,0.98,20455],[84.69,-2.6,3.77,-0.19,26549],[126.43,-66.14,3.77,1.13,41312],
  [130.16,-46.65,3.77,0.67,42570],[252.45,-59.04,3.77,1.56,82363],[309.91,15.91,3.77,-0.06,101958],[321.67,-22.41,3.77,1,105881],[331.75,25.35,3.77,0.44,109176],[107.19,-70.5,3.78,1.01,34481],[111.43,27.8,3.78,1.02,36046],[147.75,59.04,3.78,0.29,48319],
  [163.37,-58.85,3.78,0.95,53253],[220.29,13.73,3.78,0.04,71795],[311.92,-9.5,3.78,0,102618],[47.37,44.86,3.79,0.98,14668],[163.33,34.21,3.79,1.04,53229],[169.55,31.53,3.79,0.61,55203],[48.02,-28.99,3.8,0.54,14879],[114.71,-26.8,3.8,-0.16,37229],
  [233.7,10.54,3.8,0.27,76276],[289.28,53.37,3.8,0.95,94779],[303.41,46.74,3.8,1.27,99675],[68.89,-30.56,3.81,0.96,21393],[156.97,-58.74,3.81,0.32,51232],[235.69,26.3,3.81,0.02,76952],[354.39,46.46,3.81,0.98,116584],[30.51,2.76,3.82,0.02,9487],
  [139.71,36.8,3.82,0.07,45688],[172.85,69.33,3.82,1.61,56211],[247.73,1.98,3.82,0.02,80883],[264.87,46.01,3.82,-0.18,86414],[156.52,-16.84,3.83,1.46,51069],[209.57,-42.1,3.83,-0.22,68245],[221.97,-79.04,3.83,1.43,72370],[56.05,-64.81,3.84,1.13,17440],
  [56.08,32.29,3.84,0.02,17448],[67.14,15.96,3.84,0.95,20885],[133.76,-60.64,3.84,-0.1,43783],[158.2,9.31,3.84,-0.15,51624],[159.33,-48.23,3.84,0.3,51986],[188.12,-72.13,3.84,-0.16,61199],[271.89,28.76,3.84,-0.02,88794],[273.44,-21.06,3.84,0.2,89341],
  [297.04,70.27,3.84,0.89,97433],[63.5,-42.29,3.85,1.09,19747],[86.82,-51.07,3.85,0.17,27321],[95.53,-33.44,3.85,0.86,30277],[153.68,-42.12,3.85,0.05,50191],[188.37,69.79,3.85,-0.12,61281],[189.43,-48.54,3.85,0.05,61622],[239.11,15.66,3.85,0.48,78072],
  [275.92,21.77,3.85,1.17,90139],[278.8,-8.24,3.85,1.32,91117],[14.19,38.5,3.86,0.13,4436],[69.55,-14.3,3.86,1.08,21594],[82.8,-35.47,3.86,1.13,25859],[243.86,-63.69,3.86,1.11,79664],[248.36,-78.9,3.86,0.92,81065],[269.06,37.25,3.86,1.35,87808],
  [335.41,-1.39,3.86,-0.06,110395],[56.46,24.37,3.87,-0.06,17573],[131.51,-46.04,3.87,0.02,43023],[209.67,-44.8,3.87,-0.21,68282],[220.77,-5.66,3.87,0.39,71957],[239.22,-29.21,3.87,-0.2,78104],[298.12,1.01,3.87,0.63,97804],[2.35,-45.75,3.88,1.01,765],
  [28.38,19.29,3.88,-0.05,8832],[148.19,26.01,3.88,1.22,48455],[227.98,-48.74,3.88,-0.03,74376],[347.59,-45.25,3.88,1,114421],[44.11,-8.9,3.89,1.09,13701],[103.53,-24.18,3.89,1.74,33152],[138.59,2.31,3.89,-0.06,45336],[184.98,-0.67,3.89,0.03,60129],
  [299.08,35.08,3.89,1.02,98110],[144.96,-1.14,3.9,1.31,47431],[170.25,-54.49,3.9,-0.16,55425],[202.76,-39.41,3.9,1.19,65936],[60.79,5.99,3.91,0.03,18907],[126.42,-3.91,3.91,-0.01,41307],[187.01,-50.23,3.91,-0.19,60823],[226.28,-47.05,3.91,-0.14,73807],
  [233.88,-14.79,3.91,1.01,76333],[244.94,46.31,3.91,-0.15,79992],[255.07,30.93,3.92,-0.02,83207],[290.42,-17.85,3.92,0.23,95168],[318.96,5.25,3.92,0.55,104987],[6.55,-43.68,3.93,0.18,2072],[22.81,-49.07,3.93,0.97,7083],[43.56,52.76,3.93,0.76,13531],
  [69.08,-3.35,3.93,-0.21,21444],[115.46,-72.61,3.93,1.03,37504],[167.15,-58.97,3.93,1.23,54463],[241.7,-20.67,3.93,-0.05,78933],[270.16,2.93,3.93,0.03,88192],[17.1,-55.25,3.94,-0.12,5348],[115.31,-9.55,3.94,1.02,37447],[115.95,-28.95,3.94,0.16,37677],
  [131.17,18.15,3.94,1.08,42911],[314.29,41.17,3.94,0.03,103413],[30.86,72.42,3.95,0,9598],[99.17,-19.26,3.95,1.04,31592],[62.17,47.71,3.96,-0.02,19343],[89.79,-42.82,3.96,1.15,28328],[135.16,41.78,3.96,0.46,44248],[137.82,-62.32,3.96,-0.18,45101],
  [290.66,-44.46,3.96,-0.08,95241],[290.97,-40.62,3.96,-0.1,95347],[303.87,47.71,3.96,1.45,99848],[350.74,-20.1,3.96,1.08,115438],[66.01,-34.02,3.97,1.47,20535],[87.87,39.15,3.97,1.13,27673],[109.21,-67.96,3.97,0.76,35228],[130.03,-35.31,3.97,0.94,42515],
  [182.91,-52.37,3.97,-0.16,59449],[237.74,-33.63,3.97,-0.04,77634],[300.15,-72.91,3.97,-0.03,98495],[337.32,-43.5,3.97,1.02,110997],[341.63,23.57,3.97,1.07,112440],[59.74,35.79,3.98,0.02,18614],[323.5,45.59,3.98,0.89,106481],[30,-21.08,3.99,1.55,9347],
  [93.71,-6.27,3.99,1.32,29651],[156.1,-74.03,3.99,0.37,50954],[201.31,54.99,3.99,0.17,65477],[349.36,-58.24,3.99,0.41,114996],[135.61,-66.4,4,0.14,44382],[170.98,10.53,4,0.42,55642],[243,-19.46,4,0.08,79374],[25.92,50.69,4.01,-0.1,8068],
  [71.38,-3.25,4.01,-0.15,22109],[106.03,20.57,4.01,0.9,34088],[108.7,-26.77,4.01,-0.15,35037],[220.49,-37.79,4.01,-0.16,71865],[240.47,58.57,4.01,0.53,78527],[244.96,-50.16,4.01,1.08,80000],[280.76,-71.43,4.01,1.13,91792],[307.35,30.37,4.01,0.4,101076],
  [132.63,-27.71,4.02,1.27,43409],[182.1,-24.73,4.02,0.33,59199],[284.91,15.07,4.02,1.08,93244],[285.42,-5.74,4.02,1.08,93429],[34.33,33.85,4.03,0.02,10670],[75.85,60.44,4.03,0.92,23522],[131.67,28.76,4.03,1.01,43103],[193.65,-57.18,4.03,-0.18,63003],
  [271.36,2.5,4.03,0.86,88601],[308.3,11.3,4.03,-0.12,101421],[359.83,6.86,4.03,0.42,118268],[62.97,-6.84,4.04,0.33,19587],[176.46,6.53,4.04,1.5,57380],[216.3,51.85,4.04,0.5,70497],[338.84,-0.12,4.04,-0.08,111497],[47.27,49.61,4.05,0.6,14632],
  [124.63,-76.92,4.05,0.41,40702],[131.1,-42.65,4.05,0.87,42884],[170.28,6.03,4.05,-0.06,55434],[207.37,15.8,4.05,1.52,67459],[215.14,-37.89,4.05,-0.03,70090],[219.47,-49.43,4.05,-0.15,71536],[342.4,-13.59,4.05,1.57,112716],[74.09,13.51,4.06,1.16,22957],
  [113.98,26.9,4.06,1.54,36962],[171.22,-17.68,4.06,0.22,55705],[184.39,-67.96,4.06,1.6,59929],[184.61,-64,4.06,-0.17,60009],[220.91,-35.17,4.06,1.36,72010],[254.9,-53.16,4.06,1.45,83153],[214,-6,4.07,0.51,69701],[227.21,-45.28,4.07,-0.16,74117],
  [229.38,-58.8,4.07,0.09,74824],[337.29,58.42,4.07,0.78,110991],[11.83,24.27,4.08,1.1,3693],[35.44,-68.66,4.08,0.03,11001],[39.87,0.33,4.08,-0.21,12387],[45.6,-23.62,4.08,0.16,14146],[103.55,-12.04,4.08,1.42,33160],[143.61,-59.23,4.08,-0.01,46974],
  [164.94,-18.3,4.08,1.08,53740],[283.83,43.95,4.08,1.4,92862],[316.49,-17.23,4.08,-0.01,104139],[320.52,19.8,4.08,1.11,105502],[84.23,9.29,4.09,0.95,26366],[237.18,18.14,4.09,1.62,77450],[24.2,41.41,4.1,0.54,7513],[41.05,49.23,4.1,0.51,12777],
  [117.31,-46.37,4.1,-0.16,38164],[277.21,-49.07,4.1,1,90568],[287.51,-39.34,4.1,1.16,94160],[40.17,-39.86,4.11,1.01,12486],[105.94,-15.63,4.11,-0.11,34045],[129.41,-42.99,4.11,0.11,42312],[147.87,-14.85,4.11,0.92,48356],[158.87,-78.61,4.11,1.58,51839],
  [176.63,-61.18,4.11,0.9,57439],[234.18,-66.32,4.11,1.16,76440],[287.37,-37.9,4.11,0.04,94114],[345.22,-52.75,4.11,0.96,113638],[39.9,-68.27,4.12,-0.06,12394],[63.72,48.41,4.12,0.94,19812],[90.6,9.65,4.12,0.17,28614],[181.3,8.73,4.12,0.97,58948],
  [298.82,-41.87,4.12,1.06,98032],[312.96,-26.92,4.12,1.63,102978],[337.44,-43.75,4.12,1.57,111043],[80.99,-7.81,4.13,0.94,25247],[97.24,20.21,4.13,-0.11,30883],[238.46,-16.73,4.13,1,77853],[311.52,-25.27,4.13,0.43,102485],[341.51,-81.38,4.13,0.21,112405],
  [354.99,5.63,4.13,0.51,116771],[52.72,12.94,4.14,1.11,16369],[56.58,23.95,4.14,-0.05,17608],[129.41,5.7,4.14,0,42313],[181.72,-64.61,4.14,0.35,59072],[233.23,31.36,4.14,-0.13,76127],[239.4,26.88,4.14,1.23,78159],[326.16,25.65,4.14,0.43,107354],
  [333.99,37.75,4.14,1.45,109937],[107.97,-0.49,4.15,0,34769],[260.92,37.15,4.15,-0.01,85112],[355.1,44.33,4.15,-0.07,116805],[91.03,23.26,4.16,0.84,28734],[112.28,31.78,4.16,0.32,36366],[241.09,-11.37,4.16,0.46,78727],[261.59,-24.18,4.16,0.28,85340],
  [8.25,62.93,4.17,0.13,2599],[57.36,-36.2,4.17,0.93,17874],[334.21,-7.78,4.17,0.98,110003],[213.22,-10.27,4.18,1.32,69427],[214.1,46.09,4.18,0.09,69732],[249.09,-35.26,4.18,1.54,81304],[333.76,57.04,4.18,0.28,109857],[340.16,-27.04,4.18,-0.1,111954],
  [207.36,-34.45,4.19,1.52,67457],[281.42,20.55,4.19,0.48,92043],[82.7,5.95,4.2,-0.14,25813],[119.21,-22.88,4.2,0.72,38835],[156.97,36.71,4.2,0.91,51233],[248.53,42.44,4.2,-0.01,81126],[341.67,12.17,4.2,0.5,112447],[343.99,-32.54,4.2,0.95,113246],
  [52.27,59.94,4.21,0.42,16228],[66.34,22.29,4.21,0.14,20635],[251.49,82.04,4.21,0.9,82080],[307.4,62.99,4.21,0.2,101093],[321.61,-65.37,4.21,0.49,105858],[42.65,38.32,4.22,0.34,13254],[56.71,-23.25,4.22,0.43,17651],[118.33,-48.1,4.22,-0.13,38518],
  [241.65,-36.8,4.22,-0.18,78918],[246.76,-18.46,4.22,0.22,80569],[275.19,71.34,4.22,-0.09,89908],[281.79,-4.75,4.22,1.09,92175],[283.05,-62.19,4.22,-0.15,92609],[283.63,36.9,4.22,1.58,92791],[311.42,30.72,4.22,1.05,102453],[319.35,39.39,4.22,0.1,105102],
  [348.58,-6.05,4.22,1.55,114724],[5.02,-64.87,4.23,0.58,1599],[115.83,28.88,4.23,1.12,37629],[197.97,27.88,4.23,0.57,64394],[206.42,-33.04,4.23,0.39,67153],[210.41,1.54,4.23,0.12,68520],[242.19,44.93,4.23,-0.04,79101],[250.77,-77.52,4.23,1.06,81852],
  [286.6,-37.06,4.23,0.52,93825],[325.88,58.78,4.23,2.24,107259],[326.7,49.31,4.23,-0.12,107533],[17.19,86.26,4.24,1.21,5372],[36.75,-47.7,4.24,-0.14,11407],[41.03,-13.86,4.24,-0.12,12770],[184.59,-79.31,4.24,-0.12,60000],[188.44,41.36,4.24,0.59,61317],
  [247.85,-34.7,4.24,-0.17,80911],[265.35,-12.88,4.24,0.09,86565],[348.97,-9.09,4.24,1.11,114855],[18.94,-68.88,4.25,0.48,5896],[61.65,50.35,4.25,-0.01,19167],[68.91,10.16,4.25,0.18,21402],[69.17,41.26,4.25,1.17,21476],[77.29,-8.75,4.25,-0.19,23972],
  [125.71,43.19,4.25,1.55,41075],[193.36,-40.18,4.25,0.22,62896],[216.88,75.7,4.25,1.43,70692],[326.36,61.12,4.25,0.47,107418],[17.38,47.24,4.26,0.01,5434],[26.35,9.16,4.26,0.94,8198],[49.98,-43.07,4.26,0.71,15510],[53.45,-21.63,4.26,-0.11,16611],
  [64.01,-51.49,4.26,0.31,19893],[73.51,66.34,4.26,-0.01,22783],[134.62,11.86,4.26,0.14,44066],[264.14,-38.64,4.26,1.08,86170],[270.38,21.6,4.26,0.41,88267],[330.95,64.63,4.26,0.38,108917],[15.74,7.89,4.27,0.95,4906],[41.24,10.11,4.27,0.31,12828],
  [63.88,8.89,4.27,-0.05,19860],[69.54,12.51,4.27,0.12,21589],[70.56,22.96,4.27,-0.11,21881],[196.73,-49.91,4.27,-0.18,64004],[229.63,-47.88,4.27,-0.09,74911],[290.8,-44.8,4.27,0.35,95294],[311.66,16.12,4.27,1.04,102532],[351.99,6.38,4.27,1.06,115830],
  [66.58,22.81,4.28,0.26,20711],[144.27,81.33,4.28,1.49,47193],[156.79,-31.07,4.28,1.43,51172],[261.84,-29.87,4.28,0.4,85423],[303.35,56.57,4.28,0.11,99655],[320.56,-16.83,4.28,0.89,105515],[332.5,33.18,4.28,0.47,109410],[346.72,-43.52,4.28,0.42,114131],
  [54.22,0.4,4.29,0.57,16852],[79.89,-13.18,4.29,-0.23,24845],[159.83,-55.6,4.29,1.02,52154],[178.23,-33.91,4.29,-0.1,57936],[236.01,77.79,4.29,0.04,77055],[247.78,-16.61,4.29,0.92,80894],[331.61,-13.87,4.29,-0.07,109139],[337.88,-32.35,4.29,0.01,111188],
  [354.53,43.27,4.29,-0.08,116631],[14.65,-29.36,4.3,-0.15,4577],[37.04,8.46,4.3,-0.05,11484],[56.3,24.47,4.3,-0.11,17531],[57.15,-37.62,4.3,-0.04,17797],[66.37,17.93,4.3,0.05,20648],[89.98,45.94,4.3,1.7,28404],[130.81,3.4,4.3,-0.19,42799],
  [163.9,24.75,4.3,0.02,53417],[174.24,-0.82,4.3,0.98,56647],[177.42,-63.79,4.3,-0.15,57669],[188.02,-16.2,4.3,0.39,61174],[215.08,-56.39,4.3,0.08,70069],[304.41,-12.51,4.3,0.93,100027],[130.15,-59.76,4.31,-0.12,42568],[216.73,-83.67,4.31,1.3,70638],
  [231.12,37.38,4.31,0.31,75411],[241.85,-20.87,4.31,0.83,78990],[309.58,-1.11,4.31,0.95,101847],[54.12,48.19,4.32,-0.06,16826],[70.11,-19.67,4.32,1.6,21763],[83.05,18.59,4.32,2.06,25945],[93.84,29.5,4.32,1.02,29696],[131.59,-13.55,4.32,0.9,43067],
  [142.93,22.97,4.32,1.54,46750],[180.76,-63.31,4.32,0.28,58758],[197.5,17.53,4.32,0.46,64241],[207.96,-32.99,4.32,-0.15,67669],[222.91,-43.58,4.32,-0.15,72683],[260.21,-12.85,4.32,0.04,84880],[112.04,8.93,4.33,1.43,36284],[193.28,-48.94,4.33,1.34,62867],
  [216.55,-45.38,4.33,0.43,70576],[258.84,-26.6,4.33,0.86,84405],[272.15,-63.67,4.33,0.23,88866],[274.97,36.06,4.33,1.16,89826],[9.22,33.72,4.34,-0.12,2912],[9.64,29.31,4.34,0.87,3031],[17.78,55.15,4.34,0.17,5542],[86.19,-65.74,4.34,0.22,27100],
  [97.96,-23.42,4.34,-0.24,31125],[125.16,-77.48,4.34,1.16,40888],[139.05,-57.54,4.34,1.6,45496],[144.21,-49.35,4.34,0.17,47175],[210.43,-45.6,4.34,0.6,68523],[234.51,-42.57,4.34,1.41,76552],[261.63,4.14,4.34,1.48,85355],[281.19,37.61,4.34,0.19,91971],
  [281.76,18.18,4.34,0.15,92161],[326.13,17.35,4.34,1.16,107348],[337.38,47.71,4.34,1.68,111022],[47.91,19.73,4.35,1.03,14838],[72.65,8.9,4.35,0.01,22509],[98.74,-52.98,4.35,-0.02,31407],[104.32,58.42,4.35,0.85,33449],[121.98,-68.62,4.35,-0.11,39794],
  [132.11,5.84,4.35,-0.04,43234],[186.73,28.27,4.35,1.13,60742],[229.46,-30.15,4.35,1.1,74857],[263.05,86.59,4.35,0.02,85822],[275.81,-61.49,4.35,1.46,90098],[289.09,38.13,4.35,1.26,94713],[326.24,-33.03,4.35,-0.05,107380],[7.89,-62.96,4.36,-0.06,2484],
  [10.84,-57.46,4.36,0.02,3405],[33.25,8.85,4.36,0.88,10324],[52.64,48,4.36,1.37,16335],[61.17,22.08,4.36,1.06,19038],[73.22,-5.45,4.36,0.26,22701],[78.31,-12.94,4.36,-0.09,24327],[89.38,-35.28,4.36,-0.16,28199],[104.03,-17.05,4.36,-0.06,33347],
  [122.15,-2.98,4.36,0.97,39863],[211.51,-41.18,4.36,-0.2,68862],[294.18,-1.29,4.36,-0.08,96468],[0.49,-6.01,4.37,1.63,154],[94.14,-35.14,4.37,0.98,29807],[109.68,-24.95,4.37,-0.13,35415],[165.04,-42.23,4.37,0.12,53773],[272.19,20.81,4.37,-0.16,88886],
  [299.93,-35.28,4.37,-0.15,98412],[197.49,-5.54,4.38,-0.01,64238],[302.22,77.71,4.38,-0.05,99255],[351.51,-20.64,4.38,1.46,115669],[353.24,-37.82,4.38,-0.09,116231],[28.41,-46.3,4.39,1.6,8837],[57.38,65.53,4.39,1.87,17884],[83.71,9.49,4.39,-0.16,26176],
  [88.6,20.28,4.39,0.59,27913],[95.94,4.59,4.39,0.22,30419],[120.57,2.33,4.39,1.25,39311],[151.98,10,4.39,1.45,49637],[225.73,2.09,4.39,1.03,73620],[253.5,10.17,4.39,-0.09,82673],[260.25,-21.11,4.39,0.39,84893],[295.02,18.01,4.39,0.78,96757],
  [295.26,17.48,4.39,1.04,96837],[319.97,-53.45,4.39,0.19,105319],[14.3,23.42,4.4,0.94,4463],[117.02,-25.94,4.4,-0.07,38070],[122.26,-19.24,4.4,-0.16,39906],[284.24,-67.23,4.4,0.53,93015],[329.48,-54.99,4.4,0.3,108431],[102.46,-53.62,4.41,0.9,32761],
  [107.78,30.25,4.41,1.26,34693],[215.76,-39.51,4.41,-0.18,70300],[262.68,26.11,4.41,1.43,85693],[269.63,30.19,4.41,0.38,87998],[319.48,34.9,4.41,-0.1,105138],[346.97,75.39,4.41,0.8,114222],[349.48,-9.18,4.41,-0.14,115033],[349.71,-32.53,4.41,1.11,115102],
  [91.89,14.77,4.42,-0.16,29038],[99.47,-18.24,4.42,1.14,31700],[108.38,-44.64,4.42,1.33,34922],[108.56,-26.35,4.42,-0.17,34981],[123.51,-40.35,4.42,1.17,40326],[165.58,20.18,4.42,0.05,53954],[222.57,-27.96,4.42,1.37,72571],[236.61,7.35,4.42,0.6,77257],
  [270.44,1.31,4.42,0.05,88290],[335.89,52.23,4.42,1.01,110538],[351.34,23.4,4.42,0.62,115623],[56.54,-12.1,4.43,1.6,17593],[63.82,-7.65,4.43,0.82,19849],[74.32,53.75,4.43,-0.02,23040],[288.44,39.15,4.43,-0.15,94481],[300.66,-27.71,4.43,1.64,98688],
  [305.97,32.19,4.43,1.33,100587],[310.86,15.07,4.43,0.3,102281],[311.93,-5.03,4.43,1.64,102624],[3.66,-18.93,4.44,1.64,1170],[12.17,7.59,4.44,1.5,3786],[64.12,-59.3,4.44,1.08,19921],[70.14,-41.86,4.44,0.34,21770],[94.91,59.01,4.44,0.03,30060],
  [113.51,-22.3,4.44,0.52,36795],[122.84,-39.62,4.44,1.59,40091],[124.64,-36.66,4.44,0.22,40706],[218.15,-50.46,4.44,-0.18,71121],[292.18,24.66,4.44,1.5,95771],[25.36,5.49,4.45,1.35,7884],[42.27,-32.41,4.45,0.98,13147],[78.07,-11.87,4.45,-0.1,24244],
  [92.99,14.21,4.45,-0.18,29426],[129.69,3.34,4.45,1.22,42402],[135.02,-41.25,4.45,0.65,44191],[158.9,-57.56,4.45,1.6,51849],[161.45,-80.54,4.45,-0.19,52633],[169.17,-3.65,4.45,0.21,55084],[248.03,-21.47,4.45,0.13,80975],[288.89,73.36,4.45,1.26,94648],
  [293.52,7.38,4.45,1.18,96229],[37.27,67.4,4.46,0.15,11569],[58.57,-2.95,4.46,0.67,18255],[78.32,2.86,4.46,1.17,24331],[137.22,51.6,4.46,0.29,44901],[167.91,-22.83,4.46,0.03,54682],[182.02,-50.66,4.46,-0.16,59173],[246.8,-47.55,4.46,-0.07,80582],
  [343.13,-32.88,4.46,-0.04,112948],[41.28,-18.57,4.47,0.48,12843],[50.08,29.05,4.47,1.56,15549],[74.64,1.71,4.47,1.37,23123],[97.04,-32.58,4.47,-0.17,30788],[98.23,7.33,4.47,0.02,31216],[119.56,-49.24,4.47,-0.18,38957],[136.29,-72.6,4.47,0.61,44599],
  [141.16,26.18,4.47,1.22,46146],[143.71,52.05,4.47,0.03,47006],[177.79,-45.17,4.47,1.28,57803],[218.67,29.75,4.47,0.36,71284],[224.3,-4.35,4.47,0.32,73165],[318.62,10.01,4.47,0.53,104858],[331.53,-39.54,4.47,1.35,109111],[11.18,48.28,4.48,-0.07,3504],
  [60.22,-62.16,4.48,1.5,18744],[66.59,15.62,4.48,0.26,20713],[101.97,2.41,4.48,1.1,32578],[151.98,-0.37,4.48,-0.03,49641],[230.84,-59.32,4.48,0.17,75323],[246.03,-20.04,4.48,1,80343],[345.97,3.82,4.48,-0.11,113889],[346.67,-23.74,4.48,0.89,114119],
  [30.49,70.91,4.49,0.16,9480],[68.38,-29.77,4.49,0.97,21248],[101,13.23,4.49,1.17,32249],[108.14,-46.76,4.49,0.32,34834],[118.16,-38.86,4.49,-0.19,38455],[151.86,35.24,4.49,0.19,49593],[220.18,16.42,4.49,0,71762],[294.11,50.22,4.49,0.4,96441],
  [316.78,-25.01,4.49,1.6,104234],[326.04,28.74,4.49,0.51,107310],[355.51,1.78,4.49,0.2,116928],[355.68,-14.54,4.49,-0.03,116971],[359.98,-65.58,4.49,-0.07,118322],[84.8,4.12,4.5,-0.1,26594],[87.46,-56.17,4.5,1.08,27530],[131.68,-56.77,4.5,-0.17,43105],
  [155.23,-56.04,4.5,-0.1,50676],[177,20.22,4.5,0.55,57565],[206.82,17.46,4.5,0.51,67275],[303.94,27.81,4.5,1.26,99874],[317.4,-11.37,4.5,0.93,104459],[322.18,-21.81,4.5,0.89,106039],[332.1,-32.99,4.5,0.05,109285],[333.47,39.71,4.5,1.39,109754],
  [340.13,44.28,4.5,1.32,111944],[4.58,36.79,4.51,0.05,1473],[17.92,30.09,4.51,1.09,5586],[87.29,39.18,4.51,0.95,27483],[142.31,-35.95,4.51,1.41,46515],[144.84,-61.33,4.51,-0.07,47391],[235.39,19.67,4.51,0.06,76852],[300.7,67.87,4.51,1.31,98702],
  [311.01,-51.92,4.51,0.28,102333],[324.27,-19.47,4.51,-0.18,106723],[336.83,-64.97,4.51,-0.03,110838],[358.6,57.5,4.51,1.19,117863],[41.98,29.25,4.52,1.11,13061],[200.66,-60.99,4.52,-0.14,65271],[201,-64.54,4.52,0.82,65387],[214.78,-13.37,4.52,0.13,69974],
  [226.11,26.95,4.52,1.24,73745],[272.81,-45.95,4.52,1.01,89112],[290.43,-15.95,4.52,0.08,95176],[311.34,57.58,4.52,0.54,102431],[322.49,23.64,4.52,1.62,106140],[337.62,43.12,4.52,-0.09,111104],[7.89,-62.97,4.53,0.15,2487],[12.45,41.08,4.53,-0.14,3881],
  [90.01,-3.07,4.53,1.2,28413],[114.34,-34.97,4.53,-0.08,37096],[213.37,51.79,4.53,0.23,69483],[261.66,-5.09,4.53,0.39,85365],[266.89,-27.83,4.53,0.6,87072],[311.85,36.49,4.53,-0.08,102589],[348.14,49.41,4.53,0.3,114570],[79.54,33.37,4.54,1.25,24727],
  [98.76,-22.96,4.54,-0.04,31416],[143,-1.18,4.54,0.11,46776],[143.56,36.4,4.54,0.91,46952],[143.62,69.83,4.54,0.78,46977],[222.85,19.1,4.54,0.72,72659],[228.06,-19.79,4.54,-0.07,74392],[230.79,-36.86,4.54,-0.15,75304],[299.24,-27.17,4.54,1.46,98162],
  [346.75,9.41,4.54,1.56,114144],[352.29,12.76,4.54,0.94,115919],[0.94,-17.34,4.55,-0.05,301],[52.48,58.88,4.55,0.49,16281],[76.1,-35.48,4.55,1.18,23595],[105.02,76.98,4.55,1.37,33694],[112.45,12.01,4.55,1.28,36425],[148.03,54.06,4.55,0.04,48402],
  [233.97,-44.96,4.55,-0.17,76371],[245.16,-24.17,4.55,0.76,80079],[272.02,-28.46,4.55,0.94,88839],[325.48,71.31,4.55,1.11,107119],[335.26,46.54,4.55,-0.1,110351],[336.13,49.48,4.55,0.09,110609],[42.88,35.06,4.56,1.55,13328],[59.69,-61.4,4.56,1.59,18597],
  [88.33,27.61,4.56,-0.01,27830],[136.63,38.45,4.56,1.04,44700],[168.8,23.1,4.56,1.66,54951],[216.53,-45.22,4.56,-0.15,70574],[263.92,-46.51,4.56,-0.02,86092],[313.03,27.1,4.56,0.84,103004],[316.65,47.65,4.56,1.57,104194],[54.27,-40.27,4.57,1.02,16870],
  [246.35,14.03,4.57,0,80463],[246.4,-23.45,4.57,0.23,80473],[265.48,72.15,4.57,0.43,86614],[283.69,22.65,4.57,0.78,92818],[287.09,-40.5,4.57,1.07,94005],[298.37,24.08,4.57,-0.05,97886],[83.85,-4.84,4.58,-0.18,26237],[147.92,-46.55,4.58,1.17,48374],
  [160.88,-60.57,4.58,1.7,52468],[198.07,-59.92,4.58,-0.07,64425],[207.86,64.72,4.58,1.57,67627],[243.08,-27.93,4.58,-0.17,79404],[264.46,-8.12,4.58,0.13,86284],[350.16,23.74,4.58,0.18,115250],[10.33,-46.08,4.59,0.95,3245],[55.71,-37.31,4.59,1.19,17351],
  [57.59,71.33,4.59,0.06,17959],[81.71,3.1,4.59,-0.2,25473],[130.05,64.33,4.59,1.18,42527],[142.29,-2.77,4.59,0.41,46509],[154.9,-55.03,4.59,1.6,50555],[168.15,-60.32,4.59,0.54,54751],[237.4,26.07,4.59,0.79,77512],[238.4,-25.33,4.59,-0.07,77840],
  [281.09,39.61,4.59,0.18,91926],[294.18,-24.88,4.59,-0.07,96465],[357.23,-28.13,4.59,0,117452],[64.56,50.3,4.6,0.04,20070],[151.28,-13.06,4.6,-0.09,49402],[164.18,-37.14,4.6,1.01,53502],[221.31,16.96,4.6,0.97,72125],[231.33,-38.73,4.6,0,75501],
  [238.17,42.45,4.6,0.56,77760],[290.17,65.71,4.6,0.03,95081],[1.33,-5.71,4.61,1.03,443],[4.27,38.68,4.61,0.06,1366],[28.39,3.19,4.61,0.93,8833],[47.82,39.61,4.61,1.12,14817],[111.68,49.21,4.61,0,36145],[119.97,-18.4,4.61,0.09,39095],
  [233.54,-10.06,4.61,1,76219],[308.48,35.25,4.61,1.59,101474],[14.17,59.18,4.62,0.96,4422],[59.98,-24.02,4.62,-0.12,18673],[75.77,21.59,4.62,0.16,23497],[82.98,-7.3,4.62,-0.26,25923],[137.01,-25.86,4.62,1.59,44824],[166.25,7.34,4.62,0.33,54182],
  [166.64,-62.42,4.62,0.99,54301],[173.69,-54.26,4.62,-0.08,56480],[191.59,-56.49,4.62,-0.15,62327],[193.66,-59.15,4.62,-0.15,63007],[246.95,-8.37,4.62,0.19,80628],[270.12,-3.69,4.62,0.39,88175],[278.38,-42.31,4.62,0.99,90982],[284.05,4.2,4.62,0.16,92946],
  [44.8,21.34,4.63,0.05,13914],[115.88,-28.41,4.63,1.63,37648],[118.27,-49.61,4.63,-0.23,38500],[130.92,-7.23,4.63,0.84,42835],[138.94,-37.41,4.63,0.47,45448],[189.97,-39.99,4.63,-0.08,61789],[205.18,54.68,4.63,1.63,66738],[224.4,65.93,4.63,1.59,73199],
  [237.74,-25.75,4.63,-0.07,77635],[240.88,-57.78,4.63,0.25,78662],[277.84,-62.28,4.63,-0.12,90797],[282.8,59.39,4.63,1.19,92512],[359.44,25.14,4.63,1.58,118131],[58.43,-24.61,4.64,-0.14,18216],[73.72,10.15,4.64,0.09,22845],[90.98,20.14,4.64,0.24,28716],
  [206.66,-51.43,4.64,0.96,67234],[234.84,36.64,4.64,-0.1,76669],[235.3,-44.66,4.64,0.41,76829],[252.46,-10.78,4.64,0.48,82369],[259.42,37.29,4.64,0.04,84606],[271.83,8.73,4.64,0.95,88765],[291.63,0.34,4.64,0.58,95585],[308.83,14.67,4.64,0.12,101589],
  [339.34,51.55,4.64,0.25,111674],[346.05,50.05,4.64,1.06,113919],[40.86,27.71,4.65,-0.12,12719],[68.46,14.84,4.65,0.26,21273],[76.14,15.4,4.65,-0.06,23607],[88.53,-63.09,4.65,1.02,27890],[109.58,-36.73,4.65,-0.1,35363],[112.68,-30.96,4.65,0.9,36514],
  [113.85,-28.37,4.65,-0.11,36917],[156.85,-57.64,4.65,0.47,51192],[180.22,6.61,4.65,0.12,58590],[240.8,-49.23,4.65,0.9,78639],[17.86,21.03,4.66,1.02,5571],[27.4,-10.69,4.66,0.33,8497],[100.24,9.9,4.66,-0.23,31978],[103.91,-20.14,4.66,0.37,33302],
  [109.15,-27.88,4.66,1.59,35205],[130.82,21.47,4.66,0.01,42806],[136.41,-70.54,4.66,-0.15,44626],[163.49,43.19,4.66,-0.04,53295],[189.81,-8,4.66,1.24,61740],[190.65,-48.81,4.66,1.08,62012],[234.94,-34.41,4.66,0.96,76705],[271.26,-29.58,4.66,0.77,88567],
  [274.51,-27.04,4.66,1.63,89678],[275.91,-8.93,4.66,0.93,90135],[300.28,27.75,4.66,0.18,98543],[18.44,24.58,4.67,1.05,5742],[52.34,49.51,4.67,-0.1,16244],[63.72,40.48,4.67,1.01,19811],[69.82,15.92,4.67,0.15,21683],[91.54,-14.94,4.67,0.05,28910],
  [123.05,17.65,4.67,0.53,40167],[137.73,63.51,4.67,0.38,45075],[270.01,16.75,4.67,1.25,88128],[277.3,-14.57,4.67,0.08,90595],[281.08,39.67,4.67,0.17,91919],[293.09,69.66,4.67,0.79,96100],[315.32,-32.26,4.67,0.89,103738],[23.48,59.23,4.68,0.99,7294],
  [28.73,-67.65,4.68,0.93,8928],[31.12,-29.3,4.68,-0.16,9677],[44.69,39.66,4.68,0.07,13879],[134.08,-52.72,4.68,-0.11,43878],[144.61,4.65,4.68,1.31,47310],[150.05,8.04,4.68,1.59,49029],[159.68,31.98,4.68,0.82,52098],[202.99,-6.26,4.68,1.61,66006],
  [203.61,49.02,4.68,0.13,66234],[245.09,-78.7,4.68,1.68,80047],[294.84,30.15,4.68,0.97,96683],[324.44,-7.85,4.68,0.18,106786],[340.9,-18.83,4.68,1.36,112211],[66.65,14.71,4.69,0.98,20732],[79.79,40.1,4.69,0.63,24813],[114.58,-25.36,4.69,-0.1,37173],
  [117.08,-47.08,4.69,1.04,38089],[120.31,-1.39,4.69,1.48,39211],[159.69,-59.18,4.69,1.56,52102],[191.41,-60.98,4.69,1.05,62268],[325.52,51.19,4.69,-0.12,107136],[330.84,-56.79,4.69,1.06,108870],[353.77,-42.62,4.69,0.08,116389],[80.11,-21.24,4.7,-0.05,24927],
  [174.17,-9.8,4.7,-0.07,56633],[175.05,-34.74,4.7,-0.07,56922],[253.5,-42.36,4.7,0.44,82671],[280.57,-9.05,4.7,0.36,91726],[298.96,-26.3,4.7,0.75,98066],[317.59,10.13,4.7,0.26,104521],[343.6,84.35,4.7,1.42,113116],[353.32,-20.91,4.7,0.02,116247],
  [44.93,8.91,4.71,-0.11,13954],[52.34,-62.94,4.71,0.41,16245],[73.13,14.25,4.71,1.77,22667],[76.38,-57.47,4.71,0.53,23693],[82.43,-1.09,4.71,1.59,25737],[83.18,32.19,4.71,0.28,25984],[140.37,-25.97,4.71,1.63,45902],[140.8,-28.83,4.71,0.89,46026],
  [176.19,-18.35,4.71,0.96,57283],[196.57,-48.46,4.71,-0.15,63945],[209.41,-63.69,4.71,1.08,68191],[298.56,8.46,4.71,1.02,97938],[319.48,-32.17,4.71,0.07,105140],[347.48,-22.46,4.71,0.67,114375],[21.48,68.13,4.72,1.05,6692],[80.44,-0.38,4.72,-0.17,25044],
  [87.76,37.31,4.72,1.62,27639],[92.57,-54.97,4.72,-0.23,29276],[122.82,-12.93,4.72,0.94,40084],[141.83,-22.34,4.72,1.15,46371],[156.48,33.8,4.72,0.26,51056],[157.58,-71.99,4.72,0.04,51438],[158.31,40.43,4.72,0.22,51658],[181.08,-63.17,4.72,-0.08,58867],
  [185.18,17.79,4.72,1.01,60202],[199.39,40.57,4.72,0.31,64844],[240.7,46.04,4.72,-0.09,78592],[259.15,-0.45,4.72,1.12,84514],[325.66,-18.87,4.72,0.87,107188],[36.41,50.28,4.73,1.53,11313],[103.66,13.18,4.73,0.32,33202],[122.86,-42.99,4.73,0.16,40096],
  [165.46,-2.48,4.73,1.59,53907],[241.62,-45.17,4.73,0.23,78914],[242.24,36.49,4.73,1.01,79119],[313.16,-8.98,4.73,0.33,103045],[7.94,54.52,4.74,-0.1,2505],[19.87,27.26,4.74,0.03,6193],[38.02,-15.24,4.74,0.45,11783],[39.95,-42.89,4.74,0.06,12413],
  [50,65.65,4.74,-0.11,15520],[52.65,-5.08,4.74,-0.09,16341],[122.25,-61.3,4.74,0.44,39903],[130.3,-47.32,4.74,0.14,42624],[135.64,67.63,4.74,1.54,44390],[199.6,-18.31,4.74,0.71,64924],[212.48,-53.44,4.74,0.94,69191],[237.82,20.98,4.74,1.53,77661],
  [269.95,-23.82,4.74,-0.03,88116],[285.78,-42.1,4.74,-0.03,93542],[292.94,34.45,4.74,-0.15,96052],[314.96,47.52,4.74,-0.08,103632],[330.83,-2.16,4.74,-0.1,108874],[354.46,-45.49,4.74,0.08,116602],[108.66,-48.27,4.75,-0.09,35020],[177.06,-66.81,4.75,1.52,57581],
  [208.3,-31.93,4.75,-0.11,67786],[214.04,51.37,4.75,0.24,69713],[235.49,-19.68,4.75,1.57,76880],[235.67,-34.71,4.75,-0.15,76945],[308.9,-60.58,4.75,0.29,101612],[349.66,68.11,4.75,0.84,115088],[7.85,-48.8,4.76,0.02,2472],[42.62,-75.07,4.76,1.34,13244],
  [42.76,-21,4.76,0.91,13288],[88.11,1.86,4.76,1.38,27750],[94.71,69.32,4.76,0.03,29997],[119.42,-30.33,4.76,0.15,38901],[145.32,-23.59,4.76,-0.12,47522],[160.56,-64.47,4.76,-0.14,52370],[169.78,38.19,4.76,0.11,55266],[186.01,51.56,4.76,0.88,60485],
  [194.73,17.41,4.76,1.57,63355],[201.86,-15.97,4.76,1.1,65639],[207.95,34.44,4.76,1.61,67665],[215.65,-58.46,4.76,0.8,70264],[260.5,-67.77,4.76,1.19,84969],[265.1,-49.42,4.76,0.42,86486],[289.05,21.39,4.76,-0.06,94703],[324.48,62.08,4.76,0.25,106801],
  [346.78,25.47,4.76,1.29,114155],[11.05,-10.61,4.77,1,3455],[46.39,56.71,4.77,1.02,14382],[84.72,-7.21,4.77,0.14,26563],[101.83,8.04,4.77,1.4,32533],[139.94,-11.97,4.77,0.93,45751],[172.58,-3,4.77,1.53,56127],[193.59,-9.54,4.77,1.59,62985],
  [264.24,68.76,4.77,0.43,86201],[270.77,-8.18,4.77,0.41,88404],[278.14,57.05,4.77,0.61,90905],[300.89,-37.94,4.77,1.42,98761],[304.45,38.03,4.77,0.38,100044],[305.17,-12.76,4.77,-0.05,100310],[307.22,-17.81,4.77,0.39,101027],[341.87,83.15,4.77,1.26,112519],
  [0.4,-77.07,4.78,1.25,122],[13.25,-1.14,4.78,1.55,4147],[32.12,37.86,4.78,0.12,9977],[56.51,63.35,4.78,0.75,17587],[67.64,16.19,4.78,0.17,21029],[74.98,-12.54,4.78,0.27,23231],[83.76,-6,4.78,-0.25,26199],[122.11,51.51,4.78,0.05,39847],
  [123.37,-35.9,4.78,-0.11,40274],[146.05,-27.77,4.78,0.52,47758],[154.93,19.47,4.78,0.45,50564],[185.63,25.85,4.78,0.52,60351],[199.4,5.47,4.78,1.64,64852],[215.18,-45.19,4.78,0.31,70104],[215.77,-27.75,4.78,1.3,70306],[262.85,-23.96,4.78,0.02,85755],
  [267.55,-40.09,4.78,0.26,87294],[281.36,-64.87,4.78,0.2,92024],[335.33,28.33,4.78,-0.01,110371],[336.96,4.7,4.78,1.04,110882],[3.65,20.21,4.79,1.57,1168],[29.48,23.6,4.79,0.29,9153],[73.16,36.7,4.79,1.41,22678],[125.63,-48.49,4.79,-0.15,41039],
  [140.24,-62.4,4.79,0.93,45856],[198.81,-67.89,4.79,-0.08,64661],[237.81,35.66,4.79,1,77655],[247.55,-25.12,4.79,-0.12,80815],[267.29,-31.7,4.79,-0.03,87220],[270.07,4.37,4.79,-0.1,88149],[303.82,25.59,4.79,-0.18,99824],[332.45,72.34,4.79,0.92,109400],
  [333.9,-41.35,4.79,0.79,109908],[10.52,50.51,4.8,-0.1,3300],[13.27,61.12,4.8,0.54,4151],[48.96,-8.82,4.8,0.23,15197],[65.39,46.5,4.8,-0.02,20354],[66.02,17.44,4.8,0.15,20542],[75.36,-7.17,4.8,-0.16,23364],[99.83,42.49,4.8,1.24,31832],
  [137.6,67.13,4.8,0.49,45038],[139.05,54.02,4.8,0.2,45493],[140.12,-9.56,4.8,0.91,45811],[161.03,-63.96,4.8,-0.13,52502],[188.71,22.63,4.8,0.01,61394],[196.79,27.62,4.8,1.48,64022],[212.21,77.55,4.8,1.37,69112],[214.5,35.51,4.8,1.06,69879],
  [220.86,26.53,4.8,1.67,71995],[225.53,25.01,4.8,1.51,73568],[244.57,-28.61,4.8,0.01,79881],[259.33,33.1,4.8,-0.17,84573],[303.33,46.82,4.8,0.1,99639],[313.31,44.39,4.8,-0.13,103089],[320.19,-40.81,4.8,0.03,105382],[336.32,1.38,4.8,-0.17,110672],
  [340.44,29.31,4.8,-0.01,112051],[77.42,15.6,4.81,0.31,24010],[78.44,-67.19,4.81,1.27,24372],[79.37,-34.9,4.81,0.99,24659],[89.5,25.95,4.81,-0.09,28237],[120.08,-63.57,4.81,-0.17,39138],[143.77,39.62,4.81,0.99,47029],[171.15,-10.86,4.81,1.56,55687],
  [217.05,-2.23,4.81,0.69,70755],[276.34,-20.54,4.81,1.31,90289],[309.63,21.2,4.81,-0.03,101867],[312.23,46.11,4.81,0.57,102724],[29.29,-47.39,4.82,0.86,9095],[78.36,38.48,4.82,0.19,24340],[99.82,-14.15,4.82,1.46,31827],[103.39,-20.22,4.82,-0.21,33092],
  [113.45,-14.52,4.82,1.36,36773],[155.58,-41.65,4.82,1.1,50799],[157.66,55.98,4.82,0.54,51459],[186.63,-51.45,4.82,-0.14,60710],[204.37,36.29,4.82,0.24,66458],[212.6,25.09,4.82,0.54,69226],[240.57,22.8,4.82,0.07,78554],[245.52,1.03,4.82,0.34,80179],
  [252.31,45.98,4.82,0.09,82321],[255.27,-4.22,4.82,1.48,83262],[276.5,65.56,4.82,1.18,90344],[283.6,71.3,4.82,1.15,92782],[316.1,-19.85,4.82,0.17,104019],[335.38,12.21,4.82,-0.13,110386],[337.66,-10.68,4.82,-0.05,111123],[349.44,49.02,4.82,1.67,115022],
  [355.44,-17.82,4.82,0.82,116901],[13.75,58.97,4.83,1.22,4292],[21.91,45.41,4.83,0.42,6813],[39.89,-11.87,4.83,0.45,12390],[41.39,-67.62,4.83,0.06,12876],[107.21,-39.66,4.83,-0.18,34495],[109.15,-23.32,4.83,1.6,35210],[125.35,-33.05,4.83,1.42,40945],
  [130.61,-53.11,4.83,-0.17,42726],[195.89,-49.53,4.83,0.03,63724],[225.95,47.65,4.83,0.65,73695],[228.21,-44.5,4.83,-0.18,74449],[247.16,41.88,4.83,1.29,80704],[256.21,-34.12,4.83,0.26,83574],[281.52,26.66,4.83,1.2,92088],[284.27,-5.85,4.83,1.06,93026],
  [284.68,-37.11,4.83,0.4,93174],[22.55,6.14,4.84,1.37,7007],[33.31,44.23,4.84,1.48,10340],[34.26,34.22,4.84,0.61,10644],[49.84,3.37,4.84,0.68,15457],[63.48,9.26,4.84,0.8,19740],[85.32,16.53,4.84,-0.12,26777],[114.86,-38.31,4.84,-0.19,37297],
  [128.83,-58.01,4.84,0.98,42134],[165.14,3.62,4.84,1.14,53807],[176.32,8.26,4.84,0.17,57328],[214.94,16.31,4.84,1.23,70027],[248.15,11.49,4.84,1.5,81008],[250.23,64.59,4.84,1.21,81660],[251.32,56.78,4.84,0.38,82020],[299.74,-26.2,4.84,0.88,98353],
  [340.87,-41.41,4.84,1.03,112203],[341.41,-53.5,4.84,1.18,112374],[346.65,59.42,4.84,-0.06,114104],[47.98,74.39,4.85,0.04,14862],[49.68,34.22,4.85,1.49,15416],[112.46,-23.02,4.85,0.24,36431],[152.23,-51.81,4.85,-0.12,49712],[198.01,-37.8,4.85,0.69,64408],
  [229.41,-63.61,4.85,1.26,74837],[269.2,-44.34,4.85,1.18,87846],[275.22,3.38,4.85,0.91,89918],[284.62,-52.94,4.85,-0.05,93148],[6.98,-33.01,4.86,1.63,2210],[49.59,-22.51,4.86,0.9,15382],[101.56,59.44,4.86,0.08,32438],[129.93,-29.56,4.86,0.9,42483],
  [158.77,75.71,4.86,0.96,51808],[199.3,-66.78,4.86,1.48,64820],[215.84,8.45,4.86,0.01,70327],[220.41,8.16,4.86,0.99,71832],[245.52,30.89,4.86,0.97,80181],[248.52,-44.05,4.86,0.05,81122],[249.69,48.93,4.86,1.56,81497],[263.07,55.17,4.86,0.28,85829],
  [265.86,-21.68,4.86,0.47,86736],[281.08,-35.64,4.86,-0.17,91918],[283.54,-22.74,4.86,1.41,92761],[288.89,-25.26,4.86,0.57,94643],[309.4,-61.53,4.86,0.45,101773],[331.42,5.06,4.86,1.44,109068],[20.59,45.53,4.87,1.08,6411],[38.97,5.59,4.87,0.88,12093],
  [48.73,21.04,4.87,-0.01,15110],[63.6,-10.26,4.87,1.16,19777],[108.31,-45.18,4.87,0,34899],[130.43,-15.94,4.87,1.06,42662],[133.88,-27.68,4.87,0.14,43825],[148.55,-25.93,4.87,1.2,48559],[159.31,-27.41,4.87,1.63,51979],[161.71,-64.38,4.87,-0.15,52736],
  [296.59,-19.76,4.87,1.06,97290],[323.69,38.53,4.87,1.09,106551],[36.49,-12.29,4.88,-0.03,11345],[81.91,21.94,4.88,-0.14,25539],[87.25,24.57,4.88,1.02,27468],[88.28,-33.8,4.88,-0.15,27810],[109.67,-24.56,4.88,-0.16,35412],[179.91,-78.22,4.88,-0.05,58484],
  [190.47,10.24,4.88,0.08,61960],[195.07,30.79,4.88,1.17,63462],[254.01,65.13,4.88,0.48,82860],[269.45,-41.72,4.88,1.62,87936],[280.88,-8.28,4.88,1.11,91845],[289.41,-18.95,4.88,1.01,94820],[293.8,-48.1,4.88,1.1,96341],[356.76,58.65,4.88,1.12,117301],
  [359.67,-3.56,4.88,0.93,118209],[359.75,55.75,4.88,-0.07,118243],[2.82,-15.47,4.89,0.49,910],[72.48,37.49,4.89,1.45,22453],[81.19,1.85,4.89,-0.2,25302],[87.39,12.65,4.89,-0.07,27511],[114.79,34.58,4.89,0.41,37265],[116.53,18.51,4.89,1.43,37908],
  [157.84,-53.72,4.89,0.5,51523],[159.39,-13.38,4.89,2.8,52009],[176.63,-40.5,4.89,0.66,57443],[177.96,-65.21,4.89,-0.12,57851],[193.32,21.24,4.89,0.9,62886],[214.56,-81.01,4.89,0.24,69896],[256.34,12.74,4.89,0.13,83613],[263.04,55.18,4.89,0.25,85819],
  [296.07,37.35,4.89,0.95,97118],[312.49,-33.78,4.89,1,102831],[339.82,39.05,4.89,-0.21,111841],[352.51,58.55,4.89,-0.12,115990],[12.21,50.97,4.9,-0.09,3801],[21.41,-14.6,4.9,1.23,6670],[85.62,1.47,4.9,1.14,26885],[104.4,45.09,4.9,0.03,33485],
  [192.67,-34,4.9,-0.03,62683],[198.56,-59.1,4.9,0.49,64583],[240.85,-38.6,4.9,-0.15,78655],[241.36,-19.8,4.9,-0.02,78821],[247.12,-70.08,4.9,0.56,80686],[297.77,22.61,4.9,-0.15,97679],[312.37,-46.23,4.9,1.49,102790],[40.56,40.19,4.91,0.58,12623],
  [67.97,-0.04,4.91,1.32,21139],[75.36,-20.05,4.91,-0.05,23362],[76.86,18.65,4.91,0.66,23835],[95,-2.94,4.91,1.61,30093],[107.56,-4.24,4.91,1.02,34622],[107.91,39.32,4.91,1.45,34752],[159.65,-16.88,4.91,0.92,52085],[190.49,-59.69,4.91,-0.04,61966],
  [203.7,37.18,4.91,0.4,66257],[225.24,-8.52,4.91,0,73473],[228.66,-31.52,4.91,0.37,74604],[250.39,-17.74,4.91,1.1,81724],[256.33,54.47,4.91,0.47,83608],[298.91,52.44,4.91,0.12,98055],[307.41,-2.89,4.91,1.16,101101],[309.18,-2.55,4.91,1.61,101692],
  [338.25,-61.98,4.91,1.61,111310],[343.81,8.82,4.91,0,113186],[29.17,-22.53,4.92,1.43,9061],[90.46,-10.6,4.92,-0.13,28574],[91.25,-16.48,4.92,0.2,28816],[96.22,49.29,4.92,1.91,30520],[105.97,-49.58,4.92,0.14,34059],[112.77,82.41,4.92,1.63,36547],
  [138.9,-38.57,4.92,1.08,45439],[166.33,-27.29,4.92,0.37,54204],[186.6,27.27,4.92,0.28,60697],[203.53,3.66,4.92,0.03,66200],[207.43,21.26,4.92,1.43,67480],[221.25,-35.19,4.92,0.01,72104],[231.05,-10.32,4.92,0.45,75379],[271.71,-43.43,4.92,0.26,88726],
  [275.07,21.96,4.92,1.59,89861],[277.94,-45.91,4.92,-0.1,90830],[283.31,50.71,4.92,0.9,92689],[311.22,25.27,4.92,1.18,102388],[62.71,-41.99,4.93,0.33,19515],[64.32,20.58,4.93,0.26,19990],[65.1,34.57,4.93,0.95,20252],[74.81,37.89,4.93,0.04,23179],
  [113.92,-52.53,4.93,1.37,36942],[115.75,58.71,4.93,0.1,37609],[119.93,-3.68,4.93,1.21,39079],[134.24,-59.23,4.93,-0.18,43937],[145.56,-23.92,4.93,0.53,47592],[173.07,-29.26,4.93,0.54,56280],[175.22,-62.09,4.93,1.11,56986],[184.09,23.95,4.93,0.96,59847],
  [192.92,27.54,4.93,0.68,62763],[195.18,56.37,4.93,0.37,63503],[212.71,-16.3,4.93,1.68,69269],[222.75,-2.3,4.93,0.99,72631],[226.83,24.87,4.93,0.43,73996],[243,-10.06,4.93,0.09,79375],[294.22,-7.03,4.93,-0.05,96483],[301.85,-52.88,4.93,1.59,99120],
  [302.36,36.84,4.93,-0.14,99303],[303.63,36.81,4.93,0.15,99770],[311.79,34.37,4.93,1.29,102571],[349.21,-7.73,4.93,1.61,114939],[356,29.36,4.93,0.94,117073],[33.09,30.3,4.94,0.77,10280],[44.77,35.18,4.94,1.24,13905],[104.07,-48.72,4.94,1.67,33357],
  [110.56,-19.02,4.94,-0.04,35727],[120.88,27.79,4.94,1.13,39424],[132.45,-45.31,4.94,0.04,43347],[148.72,-19.01,4.94,1.56,48615],[156.03,65.57,4.94,-0.05,50933],[157.76,-73.22,4.94,1.68,51495],[197.26,-23.12,4.94,1.05,64166],[198.43,40.15,4.94,1.06,64540],
  [247,68.77,4.94,-0.05,80650],[285,32.15,4.94,1.47,93279],[303.57,15.2,4.94,0.07,99742],[307.51,48.95,4.94,-0.09,101138],[332.54,-32.55,4.94,0.49,109422],[10.87,47.02,4.95,0.17,3414],[20.02,58.23,4.95,0.68,6242],[59.36,63.07,4.95,-0.07,18505],
  [85.21,-1.13,4.95,-0.2,26736],[93.01,16.13,4.95,-0.15,29434],[171.98,2.86,4.95,1,55945],[188.68,70.02,4.95,1.31,61384],[239.55,-14.28,4.95,-0.08,78207],[243.37,-54.63,4.95,1.02,79509],[244.38,75.76,4.95,0.39,79822],[298.97,38.49,4.95,-0.09,98068],
  [300.44,-59.38,4.95,1.36,98608],[343.01,43.31,4.95,1.56,112917],[351.73,1.26,4.95,0.04,115738],[356.6,3.49,4.95,2.51,117245],[25.15,40.58,4.96,-0.07,7818],[25.45,42.61,4.96,0.62,7918],[38.46,-28.23,4.96,-0.05,11918],[50.36,43.33,4.96,0.05,15648],
  [67.11,16.36,4.96,1.14,20877],[79.82,22.1,4.96,0.94,24822],[88.71,55.71,4.96,0.05,27949],[207.47,-18.13,4.96,1.06,67494],[239.45,54.75,4.96,0.27,78180],[240.84,-25.87,4.96,1.23,78650],[271.51,22.22,4.96,1.66,88657],[272.93,-23.7,4.96,1.06,89153],
  [272.98,31.41,4.96,1.64,89172],[351.21,62.28,4.96,1.68,115590],[18.8,-45.53,4.97,0.57,5862],[29,68.69,4.97,-0.08,9009],[55.59,33.97,4.97,-0.05,17313],[60.33,-61.08,4.97,1.39,18772],[65.09,27.35,4.97,1.15,20250],[88.87,-37.12,4.97,1.1,28010],
  [118.37,26.77,4.97,0.1,38538],[155.74,-66.9,4.97,-0.13,50847],[185.09,3.31,4.97,1.17,60172],[202.11,13.78,4.97,0.71,65721],[217.04,-29.49,4.97,-0.07,70753],[235.07,-23.82,4.97,1.3,76742],[244.25,-50.07,4.97,0.79,79790],[255.78,14.09,4.97,1.6,83430],
  [353.49,31.33,4.97,1.38,116310],[354.95,-14.22,4.97,0.26,116758],[356.51,46.42,4.97,1.09,117221],[25.68,-3.69,4.98,1.38,7999],[32.36,25.94,4.98,0.34,10053],[44.7,-64.07,4.98,0.13,13884],[76.67,51.6,4.98,0.34,23783],[83.82,-5.39,4.98,0.6,26220],
  [83.85,-5.42,4.98,-0.1,26235],[115.1,-15.26,4.98,1.54,37379],[130.01,-12.48,4.98,1.42,42509],[165.19,6.1,4.98,0.17,53824],[177.49,-70.23,4.98,1.36,57696],[186.75,26.83,4.98,0.09,60746],[232.95,40.9,4.98,0.09,76041],[240.36,29.85,4.98,-0.05,78493],
  [275.98,58.8,4.98,0.08,90156],[284.06,4.2,4.98,0.2,92951],[290.14,-5.42,4.98,0.94,95066],[298.98,58.85,4.98,1.58,98073],[1.13,-10.51,4.99,1.62,355],[30.58,54.49,4.99,-0.07,9505],[52.01,49.06,4.99,-0.09,16147],[55.56,-31.94,4.99,-0.16,17304],
  [59.28,61.11,4.99,1.44,18488],[69.72,-12.12,4.99,0.07,21644],[80.71,3.54,4.99,-0.1,25142],[102.69,41.78,4.99,1.26,32844],[102.72,-34.37,4.99,1.38,32855],[105.73,-4.24,4.99,-0.19,33971],[111.41,9.28,4.99,0.99,36041],[123.33,-15.79,4.99,1.07,40259],
  [136.49,5.09,4.99,1.19,44659],[137.77,-44.87,4.99,0.22,45085],[142.99,11.3,4.99,1.05,46771],[170.71,43.48,4.99,1,55560],[184.13,33.06,4.99,1.14,59856],[205.44,-54.56,4.99,-0.05,66821],[213.07,2.41,4.99,-0.12,69389],[230.53,-47.93,4.99,0.52,75206],
  [230.8,30.29,4.99,0.58,75312],[239.88,-41.74,4.99,0.99,78323],[273.47,64.4,4.99,0.44,89348],[291.03,29.62,4.99,-0.12,95372],[301.08,-32.06,4.99,1.21,98842],[332.11,-34.04,4.99,1.5,109289],[344.11,49.73,4.99,1.78,113288],[349.74,-9.61,4.99,-0.02,115115],
  [61.11,59.16,5,0.5,19018],[81.11,17.38,5,0.54,25278],[91.88,-37.25,5,-0.09,29034],[93.94,-13.72,5,-0.08,29735],[104.03,-14.04,5,1.18,33345],[109.63,49.46,5,0.09,35384],[144.3,6.84,5,1.05,47205],[170.8,-36.16,5,1.46,55588],
  [175.88,-62.49,5,0.78,57175],[232.85,77.35,5,1.55,76008],[242.02,17.05,5,0.93,79043],[269.77,-30.25,5,1.65,88060],[271.87,43.46,5,0.91,88788],[283.78,-22.67,5,1.35,92845],[285.36,46.93,5,0.19,93408],[288.48,57.71,5,1.16,94490],
  [293.65,19.77,5,-0.09,96275],[296.61,33.73,5,0.48,97295],[359.4,-64.3,5,0.06,118121],[2.58,46.07,5.01,0.41,841],[7.01,17.89,5.01,1.58,2219],[24.84,44.39,5.01,0.88,7719],[75.54,-26.27,5.01,1.06,23430],[78.85,32.69,5.01,0.22,24504],
  [92.81,-65.59,5.01,1.6,29353],[94.48,61.52,5.01,1.84,29919],[112.45,27.92,5.01,1.12,36429],[118.07,-34.71,5.01,0.47,38423],[128.68,-49.94,5.01,1.3,42088],[143.54,-51.26,5.01,-0.18,46950],[160.77,69.08,5.01,1.41,52425],[174.87,-65.4,5.01,0.8,56862],
  [184.75,-55.14,5.01,1.6,60059],[186.46,39.02,5.01,0.96,60646],[187.53,69.2,5.01,1.62,60998],[260.08,18.06,5.01,1.65,84833],[297.24,19.14,5.01,0.1,97496],[299.49,-15.49,5.01,0.06,98258],[67.21,13.05,5.02,0.22,20901],[81.16,37.39,5.02,1.45,25292],
  [143.3,-21.12,5.02,1.02,46880],[158.24,-47,5.02,1.05,51635],[163.93,33.51,5.02,1.1,53426],[209.14,27.49,5.02,1.44,68103],[223.21,-37.8,5.02,-0.15,72800],[229.27,71.82,5.02,1.37,74793],[267.27,50.78,5.02,0.04,87212],[267.36,76.96,5.02,0.52,87234],
  [275.39,49.12,5.02,1.62,89981],[281.21,2.06,5.02,-0.05,91975],[284.34,-20.66,5.02,0.14,93057],[291.32,-24.51,5.02,0.24,95477],[326.93,-30.9,5.02,0.04,107608],[31.64,22.65,5.03,0.12,9836],[72.55,-16.22,5.03,0.99,22479],[90.82,-26.28,5.03,1.34,28675],
  [109.21,-36.59,5.03,-0.16,35226],[116.49,-14.56,5.03,0.34,37891],[127.36,-44.72,5.03,-0.17,41639],[164.87,40.43,5.03,0.62,53721],[188.78,18.38,5.03,1.15,61418],[205.4,-8.7,5.03,1.62,66803],[213.74,-57.09,5.03,-0.07,69618],[252.94,24.66,5.03,1.25,82504],
  [255.47,-32.14,5.03,-0.1,83336],[259.65,10.86,5.03,1.54,84671],[280.66,55.54,5.03,-0.07,91755],[290.71,-54.42,5.03,0.02,95261],[292.67,-2.79,5.03,1.77,95937],[297.66,52.99,5.03,1.29,97635],[313.64,28.06,5.03,1.48,103200],[0.58,-29.72,5.04,-0.15,183],
  [17,43.94,5.04,0.11,5317],[26.53,-53.52,5.04,0.03,8241],[49.05,50.94,5.04,1.11,15219],[70.51,-37.14,5.04,0.39,21861],[89.77,-9.56,5.04,0.19,28325],[91.76,-62.15,5.04,1.26,28991],[94.11,12.27,5.04,0.43,29800],[100.77,44.52,5.04,1.48,32173],
  [110.87,25.05,5.04,0.9,35846],[114.87,17.67,5.04,1.62,37300],[115.74,-45.17,5.04,0.77,37606],[121.67,-45.27,5.04,1.49,39690],[181.19,-76.52,5.04,1.49,58905],[198.01,-16.2,5.04,0.46,64407],[201.28,-74.89,5.04,1.11,65468],[202.36,-51.17,5.04,0.06,65810],
  [229.24,-60.96,5.04,-0.08,74778],[229.83,1.77,5.04,0.54,74975],[232.73,40.83,5.04,1.59,75973],[238.33,-20.17,5.04,-0.01,77811],[319.61,43.95,5.04,-0.06,105186],[324.24,40.41,5.04,0.2,106711],[329.81,73.18,5.04,0.44,108535],[339.44,-4.23,5.04,1.14,111710],
  [49.78,50.1,5.05,-0.07,15444],[57.3,24.14,5.05,-0.08,17851],[76.24,-49.58,5.05,1.48,23649],[80,33.96,5.05,0.29,24879],[99.66,-48.22,5.05,1,31765],[115.13,87.02,5.05,1.6,37391],[129.78,-22.66,5.05,0.72,42430],[271.76,30.56,5.05,0.53,88745],
  [332.88,59.41,5.05,0.19,109556],[347.38,8.68,5.05,1.48,114347],[350.09,5.38,5.05,1.2,115227],[356.98,67.81,5.05,0.01,117371],[55.54,63.22,5.06,1.65,17296],[78.85,-26.94,5.06,-0.07,24505],[80.44,-24.77,5.06,0.66,25045],[92.18,-68.84,5.06,-0.07,29134],
  [92.97,-6.55,5.06,-0.2,29417],[96.99,-4.76,5.06,-0.17,30772],[113.58,-23.47,5.06,0.47,36817],[124.58,-65.61,5.06,1.13,40680],[151.55,-47.37,5.06,0.88,49485],[165.21,39.21,5.06,0.26,53838],[215.6,-80.11,5.06,-0.11,70248],[257.68,-44.56,5.06,0.87,84033],
  [295.21,45.52,5.06,0.43,96825],[295.63,-16.12,5.06,0.32,96950],[300.34,50.1,5.06,1.12,98571],[309.63,24.12,5.06,-0.13,101868],[312.52,44.06,5.06,0.2,102843],[312.88,-51.61,5.06,1.13,102950],[318.34,-70.13,5.06,1.58,104755],[358.12,19.12,5.06,1.59,117718],
  [8.18,-63.03,5.07,0.04,2578],[12.24,16.94,5.07,0.5,3810],[48.19,-1.2,5.07,0.57,14954],[67.71,-44.95,5.07,-0.19,21060],[69.98,53.08,5.07,1.08,21727],[81.12,-0.89,5.07,0.96,25282],[104.6,-34.11,5.07,-0.15,33558],[108.34,16.16,5.07,1.65,34909],
  [112.34,28.12,5.07,0.12,36393],[116.85,-38.51,5.07,-0.11,38010],[142.99,9.72,5.07,1.36,46774],[143.47,-80.94,5.07,-0.14,46928],[145.08,-14.33,5.07,-0.15,47452],[148.13,-8.1,5.07,0.04,48437],[158.7,6.95,5.07,0.92,51775],[172.94,-59.44,5.07,1.03,56243],
  [213.19,-27.26,5.07,1.13,69415],[249.06,52.92,5.07,-0.03,81292],[257.39,40.78,5.07,1.27,83947],[262.99,68.14,5.07,1.08,85805],[278.01,-45.76,5.07,-0.13,90853],[286.74,11.07,5.07,-0.05,93867],[309.78,10.09,5.07,0.7,101916],[327.46,30.17,5.07,0.01,107763],
  [331.29,62.28,5.07,0.24,109017],[9.03,54.17,5.08,-0.1,2854],[57.07,11.14,5.08,-0.12,17771],[69.79,15.8,5.08,0.14,21673],[72.84,18.84,5.08,0.21,22565],[80.64,79.23,5.08,0.51,25110],[81.91,34.48,5.08,1.4,25541],[92.56,-74.75,5.08,0.71,29271],
  [101.91,-9,5.08,1.8,32558],[119.33,-44.11,5.08,-0.17,38872],[126.9,-53.09,5.08,0.26,41483],[147.15,46.02,5.08,0.62,48113],[157.57,-0.64,5.08,-0.14,51437],[158.5,-23.75,5.08,1.6,51718],[159.09,-59.56,5.08,1.17,51912],[160.85,23.19,5.08,0.04,52457],
  [170.84,-18.78,5.08,0.44,55598],[193.65,-57.17,5.08,-0.09,63005],[224.18,-62.78,5.08,-0.02,73129],[283.68,-15.6,5.08,0.14,92814],[301.72,23.61,5.08,-0.16,99080],[306.83,-18.21,5.08,-0.05,100881],[328.32,-13.55,5.08,0.38,108036],[338.94,73.64,5.08,0.4,111532],
  [12.15,-74.92,5.09,1.35,3781],[29.34,17.82,5.09,0.92,9110],[52.5,55.45,5.09,0.02,16292],[75.09,81.19,5.09,1.3,23265],[98.41,-1.22,5.09,-0.13,31278],[110.49,20.44,5.09,1.53,35699],[111.59,-51.02,5.09,1.04,36114],[119.77,-23.31,5.09,1.11,39023],
  [123.49,-36.32,5.09,-0.18,40321],[132.64,-46.53,5.09,-0.2,43413],[141.57,-53.38,5.09,-0.1,46283],[146.63,57.13,5.09,1.59,47965],[147.49,-45.73,5.09,-0.1,48224],[170.84,-64.95,5.09,-0.06,55597],[184,14.9,5.09,0.07,59819],[237.82,-3.09,5.09,0.14,77660],
  [242.76,-29.42,5.09,1.13,79302],[267.2,25.62,5.09,1.14,87194],[275.58,-38.66,5.09,1.5,90037],[301.29,19.99,5.09,1.06,98920],[325.05,43.27,5.09,1.6,106999],[328.27,25.93,5.09,-0.15,108022],[331.51,45.01,5.09,1.57,109102],[335.01,-80.44,5.09,1.28,110256],
  [345.65,42.76,5.09,0.09,113788],[350.77,12.31,5.09,1.32,115444],[355.84,10.33,5.09,1.69,117020],[44.32,31.93,5.1,-0.01,13775],[50.69,20.74,5.1,1.23,15737],[62.51,80.7,5.1,0.59,19461],[65.97,9.46,5.1,0.07,20522],[87.47,-66.9,5.1,-0.13,27534],
  [177.19,-26.75,5.1,1.59,57613],[199.22,-31.51,5.1,0.96,64803],[216.05,5.82,5.1,0.12,70400],[240.31,17.82,5.1,0.99,78481],[251.67,-67.11,5.1,-0.08,82129],[261.05,-44.16,5.1,-0.05,85162],[272.22,20.05,5.1,0.18,88899],[289.64,1.09,5.1,1.14,94885],
  [324.89,2.24,5.1,1.03,106944],[326.25,-9.08,5.1,1.11,107382],[345.02,56.95,5.1,1.01,113561],[358.03,-82.02,5.1,0.93,117689],[22.4,-21.63,5.11,0.03,6960],[58.41,-34.73,5.11,-0.13,18213],[77.18,-4.46,5.11,0.46,23941],[103.43,68.89,5.11,-0.11,33104],
  [109.66,-36.74,5.11,-0.17,35406],[149.42,41.06,5.11,0.48,48833],[167.14,-61.95,5.11,0.2,54461],[201.53,-39.76,5.11,1.18,65535],[238.87,-68.6,5.11,1.11,77982],[276.06,39.51,5.11,0.05,90191],[280.95,-38.32,5.11,0.08,91875],[287.29,76.56,5.11,0.31,94083],
  [310.01,-60.55,5.11,0.54,101983],[312.12,-43.99,5.11,0.36,102693],[329.16,63.63,5.11,1.55,108317],[334.11,-41.63,5.11,0.93,109973],[339.66,56.8,5.11,1.54,111795],[341.02,41.82,5.11,0.96,112242],[28.59,-42.5,5.12,-0.06,8882],[45.9,-59.74,5.12,0.35,14240],
  [76.69,-4.66,5.12,-0.06,23794],[107.7,-48.93,5.12,1.25,34670],[110.51,36.76,5.12,1.08,35710],[115.92,-40.93,5.12,1.1,37664],[117.93,1.77,5.12,-0.12,38373],[139.1,-44.27,5.12,1.64,45505],[143.44,-49.01,5.12,-0.11,46914],[160.49,65.72,5.12,1.21,52353],
  [163.39,54.59,5.12,1.36,53261],[172.95,-59.52,5.12,0.43,56250],[188.94,-41.02,5.12,0.22,61468],[191.66,16.58,5.12,1.35,62356],[266.04,-51.83,5.12,0.69,86796],[275.25,28.87,5.12,0.21,89935],[277.86,-18.4,5.12,0.02,90806],[278.76,-10.98,5.12,0.93,91105],
  [292.69,27.97,5.12,-0.09,95951],[293.78,-10.56,5.12,1.12,96327],[297.76,10.42,5.12,0.56,97675],[308.48,-44.52,5.12,1,101477],[335.4,-21.6,5.12,1.06,110391],[345.87,-34.75,5.12,0.31,113860],[0.46,-3.03,5.13,-0.13,145],[3.62,-7.78,5.13,1.6,1158],
  [19.45,3.61,5.13,0.07,6061],[37.01,-33.81,5.13,0.09,11477],[51.17,64.59,5.13,2.04,15890],[83.82,-5.39,5.13,0.02,26221],[125.02,27.22,5.13,0.49,40843],[126.48,7.56,5.13,0.93,41325],[173.23,-31.09,5.13,1.58,56332],[211.98,43.85,5.13,1.49,69038],
  [226.33,-41.07,5.13,1.01,73826],[233.66,-28.05,5.13,1.31,76259],[243.81,-47.37,5.13,-0.11,79653],[260.23,24.5,5.13,0,84887],[287.92,56.86,5.13,1.01,94302],[316.18,-77.02,5.13,0.49,104043],[359.73,-52.75,5.13,1.12,118234],[9.19,44.49,5.14,1.59,2900],
  [18.6,-7.92,5.14,0.45,5799],[52.6,11.34,5.14,-0.04,16322],[57.39,33.09,5.14,0.06,17886],[81.58,-58.91,5.14,0.99,25429],[90.86,19.69,5.14,-0.1,28691],[102.48,-46.61,5.14,0.46,32765],[102.74,67.57,5.14,-0.15,32864],[105.21,-51.4,5.14,1.65,33779],
  [105.91,10.95,5.14,1.39,34033],[106.08,-56.75,5.14,-0.03,34105],[114.32,-4.11,5.14,0.44,37088],[116.88,33.42,5.14,1.64,38016],[119.47,-45.58,5.14,1.26,38917],[121.27,13.12,5.14,0.02,39567],[123.4,-46.99,5.14,-0.14,40285],[161.74,-56.76,5.14,-0.08,52742],
  [172.15,-42.67,5.14,-0.03,56000],[174.25,-61.28,5.14,1.11,56656],[183.05,77.62,5.14,0.36,59504],[185.23,-13.57,5.14,1.05,60221],[199.56,49.68,5.14,-0.05,64906],[214.89,-2.27,5.14,1.02,70012],[233.81,39.01,5.14,1.65,76307],[239.22,-33.97,5.14,0.13,78105],
  [259.5,-24.29,5.14,1.05,84626],[284.65,-60.2,5.14,1.36,93163],[288.43,2.29,5.14,-0.07,94477],[291.37,19.8,5.14,1,95498],[298.32,57.52,5.14,-0.12,97870],[304.66,34.98,5.14,0.66,100122],[310.49,-66.76,5.14,-0.06,102157],[17.78,31.42,5.15,0.26,5544],
  [30.43,-44.71,5.15,1.47,9459],[38.03,36.15,5.15,1.47,11784],[94.42,-16.82,5.15,1.29,29895],[116.66,37.52,5.15,1.59,37946],[130.92,-49.82,5.15,-0.2,42834],[132.99,43.73,5.15,0.97,43531],[137.1,66.87,5.15,1.51,44857],[145.74,72.25,5.15,1.03,47654],
  [153.38,-66.37,5.15,0.22,50083],[166.82,-42.64,5.15,0.03,54360],[174.53,-61.83,5.15,-0.04,56754],[180.91,-42.43,5.15,0.42,58803],[185.53,-67.52,5.15,0.2,60320],[196.97,-10.74,5.15,1.14,64078],[206.73,-36.25,5.15,-0.01,67244],[221.5,-25.44,5.15,0.32,72197],
  [222.67,-16,5.15,0.4,72603],[228.66,67.35,5.15,0.55,74605],[229.02,-41.49,5.15,0.56,74707],[232.16,1.84,5.15,0.25,75761],[251.46,8.58,5.15,1.54,82073],[299.98,37.04,5.15,-0.13,98425],[309.85,0.49,5.15,1.06,101936],[310.01,-18.14,5.15,1.65,101984],
  [311.66,16.12,5.15,0.5,102531],[347.93,8.72,5.15,0.14,114520],[5.28,37.97,5.16,0.44,1686],[35.59,55.85,5.16,0.37,11060],[44.16,-3.71,5.16,0.08,13717],[49.66,50.22,5.16,-0.07,15404],[87.72,-52.11,5.16,0.96,27621],[97.85,-12.39,5.16,1.26,31084],
  [117.94,-13.9,5.16,0.6,38382],[123.82,-62.92,5.16,0.09,40429],[137.34,22.05,5.16,0.97,44946],[158.79,57.08,5.16,0.35,51814],[208.68,-1.5,5.16,1.09,67929],[226.2,-64.03,5.16,0.94,73776],[231.45,15.43,5.16,1.65,75530],[233.61,-9.18,5.16,-0.09,76243],
  [278.09,-39.7,5.16,0.08,90887],[320.72,6.81,5.16,0.06,105570],[325.39,-14.05,5.16,0.67,107095],[343.1,9.84,5.16,0.49,112935],[7.59,-23.79,5.17,0.13,2381],[12.53,-10.64,5.17,0.51,3909],[17.07,54.92,5.17,0.7,5336],[39.51,72.82,5.17,0.9,12273],
  [41.24,12.45,5.17,0.23,12832],[65.92,-3.75,5.17,0.07,20507],[117.42,-17.23,5.17,1.28,38211],[134.72,-47.23,5.17,0.27,44093],[134.85,-59.08,5.17,0.42,44143],[179,-17.15,5.17,-0.02,58188],[181.96,-75.37,5.17,1.28,59151],[186.08,26.1,5.17,0.08,60514],
  [190.32,-13.01,5.17,0.43,61910],[194.27,-51.2,5.17,-0.07,63210],[268.33,40.01,5.17,1.17,87563],[286.58,-52.34,5.17,0.53,93815],[291.24,11.94,5.17,0.76,95447],[291.54,36.32,5.17,-0.12,95556],[294.16,44.69,5.17,0.93,96459],[316.31,-54.73,5.17,1.2,104085],
  [318.91,-20.65,5.17,1.16,104963],[357.84,-18.91,5.17,-0.12,117629],[5.38,-28.98,5.18,1.01,1708],[7.06,44.39,5.18,0.04,2225],[25.73,70.62,5.18,-0.02,8016],[61.65,27.6,5.18,-0.12,19171],[73.7,11.43,5.18,0.12,22833],[77.92,16.05,5.18,1.53,24197],
  [82.97,-76.34,5.18,1.13,25918],[84.93,25.9,5.18,-0.15,26640],[86.5,-32.31,5.18,-0.27,27204],[104.96,-67.92,5.18,1.4,33682],[111.17,-16.2,5.18,-0.04,35951],[125.34,-36.48,5.18,-0.19,40943],[126.38,-51.73,5.18,-0.16,41296],[129.99,-53.05,5.18,-0.15,42504],
  [138.59,61.42,5.18,0.61,45333],[160.89,46.2,5.18,0.32,52469],[169.32,2.01,5.18,1.51,55137],[171.43,-63.97,5.18,0.5,55779],[213.02,69.43,5.18,1.6,69373],[223.89,-60.11,5.18,1.16,73036],[283.17,-52.11,5.18,0.96,92646],[294.8,5.4,5.18,0,96665],
  [297.64,38.72,5.18,1.67,97630],[303.88,23.51,5.18,1.02,99853],[307.88,74.95,5.18,0.1,101260],[325.77,72.32,5.18,1.06,107230],[356.82,-50.23,5.18,-0.16,117315],[35.64,-23.82,5.19,0.61,11072],[36.1,50.01,5.19,0.98,11220],[76.89,-63.4,5.19,1.65,23840],
  [91.06,-6.71,5.19,-0.07,28744],[96.81,0.3,5.19,1.19,30717],[119.91,-60.59,5.19,1.76,39070],[129.77,-70.39,5.19,0.01,42425],[132.46,-32.78,5.19,0.88,43352],[157.37,-2.74,5.19,-0.05,51362],[174.01,69.32,5.19,0.97,56583],[199.19,9.42,5.19,0.59,64792],
  [226.66,-16.26,5.19,1.59,73945],[236.67,62.6,5.19,0.06,77277],[247.71,-61.63,5.19,1.24,80874],[261.5,-50.63,5.19,1.06,85312],[303.56,28.69,5.19,0.19,99738],[313.9,13.72,5.19,1.12,103294],[319.84,64.87,5.19,-0.04,105268],[339.66,63.58,5.19,0.08,111797],
  [349.78,-13.45,5.19,0.9,115125],[350.66,-15.04,5.19,0.2,115404],[7.53,29.75,5.2,0.27,2355],[8.81,-3.59,5.2,0.57,2762],[64.18,53.61,5.2,0.05,19949],[68.55,-8.23,5.2,1.71,21296],[88.74,59.89,5.2,0.01,27971],[93.71,19.16,5.2,0.43,29650],
  [97.37,-56.85,5.2,1.09,30932],[100.6,17.65,5.2,0.06,32104],[105.6,24.22,5.2,0.95,33927],[106.01,-42.34,5.2,0.2,34081],[108.98,59.64,5.2,1.08,35146],[111.93,21.45,5.2,0.46,36238],[122.4,-44.12,5.2,-0.17,39961],[130.08,-40.26,5.2,-0.03,42540],
  [130.49,-45.41,5.2,0.17,42679],[175.43,-32.5,5.2,1.48,57047],[185.14,-22.22,5.2,-0.09,60189],[196.44,35.8,5.2,-0.06,63901],[209.63,-24.97,5.2,-0.09,68269],[245.59,33.8,5.2,1.63,80197],[276.8,0.2,5.2,0.49,90441],[281.94,-40.41,5.2,0.78,92226],
  [284.26,32.9,5.2,0.59,93017],[286.86,32.5,5.2,0.37,93917],[316.6,-32.34,5.2,1.1,104174],[316.72,38.75,5.2,1.07,104214],[349.78,-13.46,5.2,0.79,115126],[16.95,-41.49,5.21,0.16,5300],[18.43,7.58,5.21,0.32,5737],[40.17,-54.55,5.21,0.41,12484],
  [61.75,29,5.21,0.36,19205],[89.71,0.55,5.21,0.01,28296],[96.04,-11.53,5.21,1.23,30457],[96.7,58.42,5.21,1.54,30679],[100.48,-9.17,5.21,1.53,32064],[171.37,-36.06,5.21,0.98,55756],[198.99,-19.94,5.21,1.01,64725],[203.24,-10.16,5.21,0.96,66098],
  [237.57,2.2,5.21,1.02,77578],[260.82,-47.47,5.21,-0.1,85079],[338.67,-20.71,5.21,0.45,111449],[11.19,-22.01,5.22,0.35,3505],[31.38,76.12,5.22,0.95,9763],[44.68,-2.78,5.22,0.01,13874],[63.65,10.01,5.22,-0.08,19799],[69.4,-2.47,5.22,0.28,21547],
  [76.54,58.97,5.22,-0.08,23734],[80.45,41.8,5.22,-0.13,25048],[97.95,11.54,5.22,0.19,31119],[101.91,48.79,5.22,1.13,32562],[105.48,-5.72,5.22,1.69,33878],[112.01,6.94,5.22,0.22,36265],[116.88,-46.61,5.22,-0.15,38020],[119.87,-39.3,5.22,0.4,39061],
  [134.31,15.32,5.22,0.15,43970],[168.19,-64.17,5.22,-0.08,54767],[171.65,-61.12,5.22,-0.08,55831],[180.53,43.05,5.22,0.28,58684],[191.4,7.67,5.22,0.32,62267],[214.96,-61.27,5.22,0.28,70035],[221.76,-52.38,5.22,0.98,72290],[251.94,5.25,5.22,0,82216],
  [282.42,-20.32,5.22,1.4,92390],[282.47,32.55,5.22,0.1,92405],[290.71,26.26,5.22,-0.12,95260],[300.37,64.82,5.22,1.6,98583],[322.36,46.54,5.22,0.97,106093],[352.82,39.24,5.22,1.03,116076],[20.28,28.74,5.23,1.4,6315],[33.2,21.21,5.23,0.46,10306],
  [46.64,-6.09,5.23,1.58,14456],[101.12,-31.07,5.23,-0.13,32292],[111.04,40.67,5.23,1.25,35907],[122.43,-47.94,5.23,-0.2,39970],[133.92,27.93,5.23,1,43834],[134.89,32.42,5.23,0.91,44154],[135.44,-52.19,5.23,-0.12,44337],[136.94,10.67,5.23,-0.09,44798],
  [149.72,-35.89,5.23,0.3,48926],[161.62,-64.26,5.23,-0.08,52701],[163.37,-20.14,5.23,0.48,53252],[193.87,65.44,5.23,0.3,63076],[221.94,-26.09,5.23,0.94,72357],[235.66,-37.42,5.23,0.99,76939],[243.67,33.86,5.23,0.6,79607],[252.89,-41.23,5.23,0.05,82493],
  [253.65,-6.15,5.23,1.1,82730],[263.75,61.87,5.23,0.6,86036],[287.25,6.07,5.23,0.35,94068],[300.51,24.94,5.23,0.37,98636],[2.93,-35.13,5.24,0.46,950],[12.67,-50.99,5.24,0.36,3949],[25.62,20.27,5.24,0.84,7981],[45.22,52.35,5.24,-0.05,14043],
  [49.55,-62.51,5.24,0.6,15371],[54.07,-17.47,5.24,-0.12,16803],[56.13,-1.16,5.24,-0.09,17457],[56.92,-23.87,5.24,0.08,17717],[57.58,25.58,5.24,0.23,17954],[65.47,-63.39,5.24,0.96,20384],[68.55,-8.97,5.24,1.47,21297],[80.87,57.54,5.24,-0.01,25197],
  [83.91,-4.86,5.24,0.27,26268],[101.68,43.58,5.24,0.57,32480],[109.64,-39.21,5.24,0.03,35393],[113.02,1.91,5.24,0.23,36641],[129.47,-26.25,5.24,-0.03,42334],[138.6,-43.23,5.24,-0.14,45344],[139.17,-6.35,5.24,1.17,45527],[174.62,8.13,5.24,1.5,56779],
  [197.85,-43.37,5.24,1.05,64348],[226.57,54.56,5.24,0.96,73909],[243.46,-11.84,5.24,1.39,79540],[246.93,-7.6,5.24,1.72,80620],[247.64,20.48,5.24,1.27,80843],[276.08,-44.11,5.24,-0.16,90200],[299.28,-58.9,5.24,0.01,98174],[309.82,-14.95,5.24,-0.13,101923],
  [314.77,4.29,5.24,0.46,103571],[325.5,-23.26,5.24,0.99,107128],[332.95,56.84,5.24,0.53,109572],[341.89,-19.61,5.24,0.94,112529],[356.05,-18.28,5.24,-0.08,117089],[25.54,-32.33,5.25,1.04,7955],[33.98,33.36,5.25,0,10559],[42.26,-62.81,5.25,0.1,13141],
  [80.88,-13.93,5.25,-0.22,25202],[98.09,-37.7,5.25,0.98,31165],[99.45,-32.34,5.25,1.18,31688],[116.57,10.77,5.25,0.02,37921],[121.07,-32.67,5.25,1.88,39487],[154.41,-8.07,5.25,0.34,50414],[157.77,82.56,5.25,0.4,51502],[234.46,40.35,5.25,0.89,76534],
  [264.52,-54.5,5.25,0.2,86305],[270.6,20.83,5.25,-0.1,88331],[275.7,17.83,5.25,1.25,90067],[281.44,74.09,5.25,0.95,92056],[286.83,36.1,5.25,-0.11,93903],[318.26,-39.42,5.25,0.46,104738],[340.37,40.23,5.25,-0.14,112031],[345.89,67.21,5.25,1.25,113864],
  [42.32,17.46,5.26,-0.07,13165],[46.07,-7.6,5.26,0.19,14293],[65.15,15.1,5.26,0.23,20261],[65.17,65.14,5.26,0.82,20266],[87,6.45,5.26,0.23,27386],[98.8,28.02,5.26,-0.01,31434],[138.57,-55.57,5.26,0.98,45328],[139.52,-51.05,5.26,-0.06,45631],
  [149.56,12.44,5.26,-0.04,48883],[152.18,-65.82,5.26,0.97,49698],[163.13,-57.24,5.26,0.13,53154],[173.98,-47.64,5.26,0.26,56573],[175.2,21.35,5.26,0.98,56975],[178.68,-25.71,5.26,0.88,58082],[208.02,-52.81,5.26,-0.08,67703],[212.07,49.46,5.26,1.64,69068],
  [232.35,-46.73,5.26,1.73,75828],[234.12,10.01,5.26,0.93,76425],[245.45,69.11,5.26,1.12,80161],[284.94,26.23,5.26,1.23,93256],[330.97,63.12,5.26,1.56,108924],[22.53,47.01,5.27,1,6999],[31.28,77.28,5.27,0.35,9727],[33.23,-30.72,5.27,-0.01,10320],
  [37.88,2.27,5.27,1.27,11738],[37.92,-79.11,5.27,0.98,11757],[50.31,21.15,5.27,-0.07,15627],[66.35,22.2,5.27,0.25,20641],[94.93,-7.82,5.27,-0.18,30073],[101.84,-37.93,5.27,-0.08,32537],[113.4,15.83,5.27,0.06,36760],[128.81,-58.22,5.27,-0.13,42129],
  [148.93,49.82,5.27,0.09,48682],[153.35,-51.23,5.27,0.26,50070],[157.22,-64.17,5.27,1.86,51313],[176.73,55.63,5.27,1.28,57477],[190.71,-63.06,5.27,0.2,62027],[201.68,-12.71,5.27,1.48,65581],[223.58,-24.64,5.27,1.34,72929],[245.11,-78.67,5.27,1.41,80057],
  [255.4,33.57,5.27,0.03,83313],[255.79,-53.24,5.27,0.5,83431],[284.77,13.62,5.27,0.57,93203],[304.23,40.37,5.27,1.65,99968],[327.73,-82.72,5.27,0.76,107843],[331.25,62.79,5.27,1.41,109005],[333.29,86.11,5.27,-0.03,109693],[355.62,-15.45,5.27,1.34,116957],
  [24.63,73.04,5.28,0.97,7650],[59.15,50.7,5.28,0.43,18453],[60.38,-1.55,5.28,-0.13,18788],[71.09,-59.73,5.28,0.21,22040],[76.95,20.42,5.28,0.12,23871],[84.44,-28.69,5.28,0.49,26460],[86.93,13.9,5.28,-0.16,27364],[91.92,-19.17,5.28,1.66,29048],
  [97.45,-50.24,5.28,0.37,30953],[101.71,-14.43,5.28,-0.02,32492],[102.89,21.76,5.28,-0.02,32921],[125.52,-73.4,5.28,0.01,41003],[131.81,-1.9,5.28,0.06,43142],[138.96,56.74,5.28,1.57,45455],[139.35,-74.89,5.28,0.02,45581],[144.59,40.24,5.28,0.22,47300],
  [176.43,-45.69,5.28,-0.12,57371],[180.21,-19.66,5.28,-0.19,58587],[184.95,48.98,5.28,1.62,60122],[228.62,29.16,5.28,0.06,74596],[246.99,-64.06,5.28,0.38,80645],[249.5,56.02,5.28,1.06,81437],[261.72,-45.84,5.28,-0.06,85389],[278.49,-33.02,5.28,-0.11,91014],
  [289.45,11.6,5.28,0.2,94834],[295.64,11.83,5.28,0.57,96957],[299.06,11.42,5.28,0.01,98103],[304.85,-19.12,5.28,1.39,100195],[336.15,-72.26,5.28,0.66,110618],[356.5,-18.68,5.28,0.3,117218],[2.51,-82.22,5.29,1.05,814],[3.04,-17.94,5.29,1.48,983],
  [26.41,-25.05,5.29,0.4,8209],[29.91,64.62,5.29,0,9312],[34.74,28.64,5.29,0.04,10793],[35.49,0.4,5.29,1.65,11021],[37.04,29.67,5.29,0.31,11486],[63.39,7.72,5.29,0.37,19719],[66.53,31.44,5.29,0.99,20704],[72,56.76,5.29,0.25,22287],
  [80,-12.32,5.29,-0.1,24873],[85.56,-34.67,5.29,-0.03,26868],[88.71,-52.64,5.29,0.3,27947],[103.95,-22.94,5.29,-0.16,33316],[109.71,-26.59,5.29,0.96,35427],[147.97,24.4,5.29,0.23,48390],[187.23,25.91,5.29,-0.06,60904],[213.71,10.1,5.29,1.01,69612],
  [273.8,-20.73,5.29,0.01,89439],[283.7,-87.61,5.29,1.3,92824],[321.72,48.84,5.29,0.11,105898],[323.02,-41.18,5.29,1.11,106327],[326.52,22.95,5.29,1.38,107472],[331.2,-0.91,5.29,0.23,108991],[10.28,39.46,5.3,0.89,3231],[39.35,-52.54,5.3,0.29,12225],
  [40.17,27.06,5.3,0.08,12489],[53.11,46.06,5.3,0.4,16499],[70.69,-50.48,5.3,0.98,21914],[70.73,43.37,5.3,0.03,21928],[75.68,-71.31,5.3,1,23467],[101.5,-14.8,5.3,0.08,32411],[108.07,-40.5,5.3,0.07,34802],[116.03,25.78,5.3,1.54,37704],
  [119.59,2.22,5.3,0.93,38962],[121.94,21.58,5.3,0.64,39780],[132.34,-3.44,5.3,-0.08,43305],[138.45,43.22,5.3,-0.13,45290],[145.18,-57.98,5.3,0.2,47479],[152.52,-12.82,5.3,0.37,49809],[172.27,39.34,5.3,0.02,56034],[260.84,-28.14,5.3,1.55,85084],
  [274.79,24.45,5.3,1.51,89773],[295.18,-16.29,5.3,1.11,96808],[299.96,-34.7,5.3,0.17,98421],[304.2,24.67,5.3,0.95,99951],[305.79,5.34,5.3,0.98,100541],[314.57,22.33,5.3,1.42,103511],[314.77,4.29,5.3,0.46,103569],[317.14,-21.19,5.3,0,104365],
  [321.84,37.12,5.3,-0.14,105942],[325.56,5.68,5.3,1.65,107151],[346.91,46.39,5.3,1.41,114200],[355.16,-32.07,5.3,0.97,116820],[358.15,10.95,5.3,0.19,117730],[33.4,51.07,5.31,0.93,10366],[34.82,47.38,5.31,0.01,10819],[86.61,-46.6,5.31,1.04,27243],
  [116.02,50.43,5.31,0,37701],[133.46,-47.52,5.31,0.28,43671],[139.24,-39.4,5.31,1.17,45544],[168.97,13.31,5.31,1.19,55016],[175.26,34.2,5.31,0.72,56997],[176.98,8.25,5.31,0.04,57562],[183.51,-45.72,5.31,1.4,59654],[198.55,-19.93,5.31,0.86,64577],
  [247.92,-41.82,5.31,0.3,80945],[262.6,-1.06,5.31,0.72,85667],[287.47,-68.42,5.31,0.9,94150],[318.94,-15.17,5.31,1.64,104974],[336.24,-57.8,5.31,0.67,110649],[17.66,68.78,5.32,-0.01,5518],[45.68,-7.69,5.32,0.94,14168],[50.81,49.21,5.32,-0.08,15770],
  [60.94,5.44,5.32,-0.08,18957],[69.31,1,5.32,-0.11,21515],[83.57,3.77,5.32,0.05,26126],[117.26,-24.91,5.32,0.75,38146],[126.27,-24.05,5.32,1.48,41260],[162.31,10.55,5.32,0.04,52911],[175.62,66.74,5.32,1.27,57111],[185.9,-35.41,5.32,-0.07,60449],
  [201.31,-64.49,5.32,0.41,65479],[222.33,-14.15,5.32,0.07,72489],[223.94,-33.86,5.32,0.05,73049],[228.8,4.94,5.32,1.09,74649],[245.62,-49.57,5.32,-0.05,80208],[258.12,10.59,5.32,1.59,84177],[297.96,-39.87,5.32,-0.04,97749],[300.47,-66.94,5.32,1.22,98624],
  [302.8,-36.1,5.32,0.87,99461],[315.74,-38.63,5.32,0.42,103882],[342.6,-80.12,5.32,-0.13,112781],[16.42,21.47,5.33,0,5131],[64.82,-44.27,5.33,1.07,20161],[73.34,2.51,5.33,1.63,22730],[73.7,7.78,5.33,1.21,22834],[76.97,8.5,5.33,0.34,23879],
  [121.83,-20.55,5.33,0.1,39734],[124.95,-71.51,5.33,-0.06,40817],[127.27,-47.93,5.33,-0.14,41616],[127.9,18.09,5.33,1.57,41822],[128.18,20.44,5.33,1.25,41909],[161.57,-64.51,5.33,-0.1,52678],[199.32,13.68,5.33,1.3,64823],[275.72,-36.67,5.33,-0.12,90074],
  [284.56,17.36,5.33,0.73,93124],[297.01,-56.36,5.33,0.2,97421],[300.01,17.52,5.33,1.58,98438],[333.58,-21.07,5.33,0.81,109786],[353.37,22.5,5.33,1.48,116264],[30.31,-30,5.34,0.88,9440],[43.43,38.34,5.34,0.42,13490],[56.42,6.05,5.34,-0.1,17563],
  [64.9,21.77,5.34,-0.11,20186],[79.8,2.6,5.34,0.41,24817],[83.17,-1.59,5.34,-0.19,25980],[83.25,-64.23,5.34,1.04,26001],[93.85,16.14,5.34,-0.1,29704],[95.44,53.45,5.34,0.45,30247],[99.7,39.9,5.34,-0.07,31789],[101.71,57.17,5.34,0.96,32489],
  [103.27,59.45,5.34,0.68,33048],[113.79,30.96,5.34,1.01,36896],[123.2,68.47,5.34,1.04,40215],[132.65,-66.79,5.34,0.42,43414],[141.04,-80.79,5.34,0.45,46107],[155.87,-38.01,5.34,0.25,50888],[181.16,-68.33,5.34,-0.01,58884],[182.06,-48.69,5.34,-0.01,59184],
  [193.99,-56.84,5.34,0.01,63117],[216.2,-24.81,5.34,0.96,70469],[235.45,12.85,5.34,0.03,76866],[253.24,31.7,5.34,0.32,82587],[293.67,42.41,5.34,0.06,96288],[313.42,-39.81,5.34,1.32,103127],[327.54,17.29,5.34,0.39,107788],[333.2,34.6,5.34,1.13,109654],
  [334.2,-12.83,5.34,1.13,110000],[344.27,48.68,5.34,-0.1,113327],[12.68,64.25,5.35,0.53,3951],[14.01,-11.27,5.35,1.51,4371],[21.56,19.17,5.35,0.4,6706],[71.51,11.71,5.35,0.2,22157],[91.65,38.48,5.35,0.25,28946],[92.5,58.94,5.35,1.1,29246],
  [111.18,-31.81,5.35,1.07,35957],[112.48,49.67,5.35,0.47,36439],[130.25,45.83,5.35,0.99,42604],[143.08,-40.65,5.35,0.9,46811],[205.77,3.54,5.35,1.09,66936],[230.26,0.72,5.35,1.19,75119],[238.66,43.14,5.35,1.65,77907],[242.03,-26.33,5.35,1.64,79050],
  [247.43,-46.24,5.35,0.49,80782],[253.84,18.43,5.35,1.41,82802],[264.16,48.59,5.35,1.14,86182],[284.07,-42.71,5.35,1,92953],[288.17,-7.94,5.35,0.09,94385],[335.05,-7.82,5.35,-0.05,110273],[350.48,31.81,5.35,-0.1,115355],[354.78,50.47,5.35,-0.06,116709],
  [9.98,21.44,5.36,1.16,3138],[11.64,15.48,5.36,1.56,3632],[16.83,-61.78,5.36,0.88,5268],[36.22,-60.31,5.36,0.4,11258],[38.04,-1.03,5.36,1,11791],[61.04,2.83,5.36,0.51,18993],[69.99,53.47,5.36,0.33,21730],[83.38,-1.16,5.36,-0.17,26063],
  [87.84,-7.52,5.36,-0.19,27658],[93.21,65.72,5.36,1.34,29490],[94.71,-9.39,5.36,1.24,29996],[108.58,3.11,5.36,1.19,34987],[108.84,-30.69,5.36,-0.15,35083],[116.4,-34.17,5.36,0.59,37853],[119.24,-43.5,5.36,-0.17,38846],[122.89,-7.77,5.36,0.89,40107],
  [138.81,14.94,5.36,1.32,45410],[145.93,14.02,5.36,1.61,47723],[160.67,-59.22,5.36,0.21,52405],[161.47,30.68,5.36,-0.05,52638],[179.99,3.66,5.36,0,58510],[200.75,-17.74,5.36,0.99,65301],[221.32,-62.88,5.36,0.31,72131],[231.19,-39.71,5.36,-0.09,75439],
  [234.73,-19.3,5.36,0.88,76628],[260.04,25.54,5.36,0.06,84821],[274.28,-56.02,5.36,-0.05,89605],[284.17,-37.34,5.36,-0.15,92989],[311.89,80.55,5.36,1.14,102599],[334.57,-53.63,5.36,0.61,110109],[355.39,-18.03,5.36,1.58,116889],[26.5,-5.73,5.37,1.52,8230],
  [75.7,-49.15,5.37,0.42,23482],[83.86,24.04,5.37,-0.09,26248],[91.66,-4.19,5.37,-0.12,28949],[93.92,60,5.37,1.34,29730],[96.37,-69.69,5.37,0.97,30565],[110.87,-27.83,5.37,1.54,35848],[111.24,11.67,5.37,0.11,35987],[120.05,73.92,5.37,1.42,39117],
  [150.25,31.92,5.37,0.68,49081],[168.14,-49.1,5.37,0.18,54746],[187.49,58.41,5.37,0.21,60978],[194.98,66.6,5.37,1.28,63432],[224.47,-76.66,5.37,1.44,73223],[244.31,59.76,5.37,1.55,79804],[246.01,-39.19,5.37,0.63,80337],[270.71,-24.28,5.37,0.5,88380],
  [277.77,-32.99,5.37,0.18,90763],[281.59,-22.39,5.37,1.59,92111],[281.59,75.43,5.37,0.05,92112],[332.48,-34.01,5.37,0.24,109404],[333.01,60.76,5.37,1.18,109592],[335.11,5.79,5.37,-0.04,110298],[346.17,-53.96,5.37,1.45,113957],[5.15,8.19,5.38,1.34,1645],
  [6.2,61.83,5.38,0.01,1960],[8.15,20.29,5.38,1.07,2568],[10.62,-65.47,5.38,0.52,3330],[38.95,34.69,5.38,1.65,12086],[60.65,-0.27,5.38,0.52,18859],[65.16,-20.64,5.38,-0.03,20264],[65.65,25.63,5.38,-0.04,20430],[69.78,7.87,5.38,0.26,21670],
  [79.75,33.75,5.38,-0.17,24799],[110.16,-52.09,5.38,-0.07,35589],[118.92,19.88,5.38,-0.04,38722],[139.32,-68.69,5.38,0.42,45571],[141.94,-6.07,5.38,0.64,46404],[185.71,-57.68,5.38,-0.1,60379],[186.87,-58.99,5.38,1.54,60781],[192.31,83.41,5.38,0.03,62572],
  [205.5,-58.79,5.38,-0.03,66849],[217.59,-49.52,5.38,0.06,70931],[224.07,-52.81,5.38,0.14,73095],[230.45,32.93,5.38,-0.05,75178],[238.47,-24.53,5.38,-0.01,77858],[260.16,32.47,5.38,0.62,84862],[277.42,-1.99,5.38,0.96,90642],[278.49,52.35,5.38,1.09,91013],
  [279.12,9.12,5.38,0.39,91217],[281.87,-5.71,5.38,1.28,92202],[289.09,-45.47,5.38,1.35,94712],[297.69,-10.76,5.38,0.4,97650],[301.59,35.97,5.38,0.85,99031],[307.06,81.42,5.38,1.01,100965],[315.3,46.16,5.38,-0.21,103732],[321.04,-20.85,5.38,1.18,105665],
  [332.79,50.82,5.38,0.15,109521],[15.71,-46.4,5.39,0.9,4890],[42.48,-27.94,5.39,0.01,13202],[58.99,47.87,5.39,-0.07,18396],[62.71,26.48,5.39,0.35,19513],[71.11,11.15,5.39,0.25,22044],[74.96,-10.26,5.39,0.8,23221],[94.28,9.94,5.39,0.11,29850],
  [101.72,-51.27,5.39,1.33,32494],[102.24,-15.14,5.39,-0.1,32677],[121.2,79.48,5.39,-0.04,39538],[142.89,35.1,5.39,1.54,46735],[171.01,1.41,5.39,0.94,55650],[173.41,-40.59,5.39,0.12,56391],[219.33,-46.13,5.39,0.93,71500],[219.71,44.4,5.39,0.03,71618],
  [236.52,-1.8,5.39,-0.04,77227],[240.26,33.3,5.39,0.61,78459],[242.46,-3.47,5.39,1.45,79195],[253.73,20.96,5.39,0.97,82764],[260.52,-70.12,5.39,-0.04,84979],[275.04,-15.83,5.39,1.47,89851],[285.06,50.53,5.39,-0.18,93299],[293.71,29.46,5.39,0.58,96302],
  [297.36,-72.5,5.39,0.23,97534],[308.49,13.03,5.39,0.09,101483],[321.92,27.61,5.39,0.05,105966],[347.51,9.82,5.39,-0.07,114389],[15.76,-4.84,5.4,1.11,4914],[40.64,-50.8,5.4,0.56,12653],[57.31,70.87,5.4,0.1,17854],[65.45,60.74,5.4,1.5,20376],
  [67.66,13.72,5.4,0.26,21036],[81.79,17.96,5.4,-0.09,25499],[84.66,30.49,5.4,0.45,26536],[99.14,38.45,5.4,2.77,31579],[110.75,-31.92,5.4,-0.16,35795],[133.56,30.58,5.4,1.05,43721],[142.11,9.06,5.4,0.61,46454],[142.17,45.6,5.4,0.99,46471],
  [143.91,35.81,5.4,0.77,47080],[168.44,-0.07,5.4,-0.02,54849],[202.11,59.95,5.4,-0.01,65728],[216.61,19.23,5.4,0.23,70602],[232.88,-73.39,5.4,-0.15,76013],[245.62,33.7,5.4,1.52,80214],[246.17,-29.7,5.4,0.63,80399],[281.24,-39.69,5.4,0.85,91989],
  [285.73,-3.7,5.4,0,93526],[286.23,53.4,5.4,-0.01,93713],[286.24,-4.03,5.4,1.12,93717],[301.39,62,5.4,1.19,98962],[319.49,-17.99,5.4,-0.12,105143],[2.89,-27.8,5.41,1.35,930],[11.32,55.22,5.41,0.02,3544],[24,-15.4,5.41,1.23,7450],
  [102.86,-70.96,5.41,-0.11,32912],[106.67,-11.29,5.41,0.03,34301],[110.88,-32.2,5.41,-0.17,35855],[112.27,-38.81,5.41,-0.15,36363],[115.32,-38.53,5.41,-0.13,37450],[189.43,-27.14,5.41,0.33,61621],[206.86,-17.86,5.41,1.62,67288],[214.82,13,5.41,0.39,69989],
  [236.02,-15.67,5.41,0.24,77060],[238.48,-23.98,5.41,-0.03,77859],[247.14,0.67,5.41,1.46,80693],[257.01,35.94,5.41,0.31,83838],[262.21,0.33,5.41,0.24,85537],[274.79,7.26,5.41,1.08,89772],[275.54,23.29,5.41,1.63,90023],[279.16,33.47,5.41,-0.1,91235],
  [294.86,42.82,5.41,-0.06,96693],[297.69,-59.19,5.41,0.08,97646],[310.55,50.34,5.41,-0.11,102177],[312.33,-68.78,5.41,1.12,102773],[318.32,-27.62,5.41,1.43,104750],[2.34,-27.99,5.42,0.41,761],[7.11,-39.91,5.42,1.56,2240],[11.94,74.85,5.42,-0.07,3721],
  [19.15,-2.5,5.42,0.89,5951],[21.17,-41.49,5.42,1.03,6592],[28.32,40.73,5.42,1.31,8814],[30.8,0.13,5.42,0.15,9589],[35.55,-0.88,5.42,0.34,11046],[66.76,80.82,5.42,1.18,20776],[98.46,-36.23,5.42,1.42,31299],[101.19,28.97,5.42,1.45,32311],
  [113.46,-36.34,5.42,-0.08,36778],[127.88,-19.58,5.42,-0.06,41817],[137,29.65,5.42,0.89,44818],[154.17,13.73,5.42,1.65,50333],[176.83,-57.7,5.42,1.66,57512],[188.41,33.25,5.42,1.01,61309],[191.28,45.44,5.42,2.99,62223],[217.17,-6.9,5.42,1.49,70794],
  [246.13,-37.57,5.42,-0.1,80390],[279.9,-43.19,5.42,1.65,91494],[309.45,11.38,5.42,0.05,101800],[321.94,66.81,5.42,-0.1,105972],[347.17,2.13,5.42,0.91,114273],[29.94,-20.82,5.43,1.64,9326],[30.11,-8.52,5.43,1.39,9372],[35.51,-10.78,5.43,0.36,11029],
  [41.02,44.3,5.43,0.9,12768],[77.33,9.83,5.43,0.25,23983],[82.54,63.07,5.43,1.7,25769],[97.96,-8.16,5.43,1.37,31121],[131.63,-45.91,5.43,0.24,43082],[134.17,-85.66,5.43,0.31,43908],[146.59,-76.78,5.43,0.9,47956],[158.05,14.14,5.43,1.7,51585],
  [166.23,-35.8,5.43,0.02,54173],[167.18,-28.08,5.43,0.07,54477],[191.89,66.79,5.43,1.57,62423],[229.7,-60.5,5.43,-0.09,74941],[234.71,-52.37,5.43,0.01,76618],[238.95,37.95,5.43,0.35,78012],[239.65,-24.83,5.43,-0.09,78246],[243.03,-8.55,5.43,0.12,79387],
  [257.45,-10.52,5.43,0.47,83962],[268.8,72.01,5.43,0.34,87728],[279.16,6.67,5.43,0.39,91237],[283.07,21.43,5.43,-0.07,92614],[330.21,-28.45,5.43,-0.09,108661],[332.66,-11.56,5.43,-0.12,109472],[342.44,55.9,5.43,1.17,112731],[342.76,-39.16,5.43,1.44,112832],
  [344.86,0.96,5.43,0.98,113521],[357.21,62.21,5.43,0.67,117447],[14.46,28.99,5.44,1.08,4510],[44.35,-23.86,5.44,0.24,13782],[50.08,77.73,5.44,0.21,15547],[57.09,23.42,5.44,-0.07,17776],[62.59,-6.92,5.44,0.94,19483],[78.09,73.95,5.44,-0.11,24254],
  [79.84,-50.61,5.44,0.52,24829],[84.96,-32.63,5.44,0.91,26649],[93.94,12.55,5.44,0.02,29736],[101.56,79.56,5.44,0.53,32439],[103.6,-1.13,5.44,0.17,33184],[107.85,-0.3,5.44,0.31,34724],[118.26,-36.36,5.44,1.16,38497],[133.98,11.63,5.44,1.46,43851],
  [134.24,32.91,5.44,0.18,43932],[144.3,-53.67,5.44,0.14,47204],[161.72,-17.3,5.44,0.11,52737],[179.56,-56.32,5.44,-0.06,58379],[197.03,-65.31,5.44,-0.03,64094],[234.05,-44.4,5.44,1.5,76397],[241.58,67.81,5.44,-0.02,78893],[244.82,-42.67,5.44,0.1,79963],
  [269.2,-4.08,5.44,1.16,87847],[276.73,-48.12,5.44,0.86,90414],[303.31,-1.01,5.44,1.43,99631],[307.83,49.22,5.44,1.57,101243],[346.29,-7.69,5.44,0.31,113996],[349.87,48.63,5.44,1.01,115152],[9.34,35.4,5.45,0.89,2942],[9.79,49.35,5.45,1.64,3083],
  [13.75,-69.53,5.45,1.1,4293],[39.7,21.96,5.45,0.17,12332],[46.36,25.26,5.45,-0.03,14376],[56.2,24.29,5.45,-0.03,17489],[60.99,8.2,5.45,0.37,18975],[62.32,-16.39,5.45,-0.15,19398],[63.7,-62.19,5.45,1.11,19805],[70.01,12.2,5.45,-0.12,21735],
  [83.21,-38.51,5.45,1.22,25993],[104.14,-79.42,5.45,0.04,33384],[104.39,-24.63,5.45,0.39,33478],[112.95,17.09,5.45,1.13,36616],[126.47,-42.15,5.45,-0.14,41323],[129.33,-62.85,5.45,1.01,42286],[129.85,-53.44,5.45,-0.13,42459],[135.68,24.45,5.45,-0.04,44405],
  [142.52,-51.52,5.45,-0.08,46594],[163.43,-2.13,5.45,0.97,53273],[182.77,-23.6,5.45,0.06,59394],[187.09,-39.04,5.45,-0.07,60855],[193.75,-85.12,5.45,0.99,63031],[225.75,-32.64,5.45,-0.13,73624],[227.82,-55.35,5.45,1.12,74305],[238.64,20.31,5.45,1.59,77902],
  [244.18,-53.81,5.45,1.7,79754],[273.97,-44.21,5.45,0.96,89507],[291.37,-23.96,5.45,1.44,95503],[294.45,-4.65,5.45,0.43,96556],[317.2,-88.96,5.45,0.28,104382],[329.09,-37.25,5.45,0.08,108294],[333.58,-27.77,5.45,-0.12,109789],[337.47,78.82,5.45,0.09,111056],
  [344.37,20.77,5.45,0.67,113357],[13.74,23.63,5.46,1.01,4288],[61.09,24.11,5.46,0.81,19009],[64.81,50.05,5.46,0.24,20156],[69.83,-14.36,5.46,1.05,21685],[80.06,41.09,5.46,0.12,24902],[82.54,-47.08,5.46,0.62,25768],[82.81,3.29,5.46,-0.18,25861],
  [86.48,49.83,5.46,0.03,27196],[87.57,-79.36,5.46,-0.08,27566],[91.63,-23.11,5.46,0.06,28943],[107.58,-27.49,5.46,1,34624],[108.35,51.43,5.46,1.64,34912],[109.06,-15.59,5.46,0.08,35180],[130.33,-78.96,5.46,-0.1,42637],[141.78,-71.6,5.46,1.08,46358],
  [142.9,-73.08,5.46,1.56,46741],[161.32,-80.47,5.46,0.96,52595],[173.09,61.08,5.46,0.52,56290],[174.39,-47.75,5.46,1.23,56700],[191,-28.32,5.46,1.35,62131],[193.83,-42.92,5.46,1.67,63066],[204.88,52.92,5.46,0.11,66634],[206.91,-50.32,5.46,1.35,67304],
  [211.68,-9.31,5.46,0.35,68940],[231.57,34.34,5.46,1.41,75572],[231.83,-36.77,5.46,-0.15,75647],[243.31,5.02,5.46,1.47,79488],[249.09,-42.86,5.46,0.34,81305],[253.51,-41.81,5.46,0.18,82676],[282.21,-43.68,5.46,0.13,92308],[283.72,41.6,5.46,1.03,92831],
  [289.43,23.03,5.46,0.02,94827],[290.15,-0.89,5.46,-0.04,95073],[292.47,-26.99,5.46,1.12,95865],[294.39,-14.3,5.46,0.5,96536],[299.31,40.37,5.46,-0.09,98194],[324.44,19.32,5.46,0.32,106787],[13.17,-24.01,5.47,1.27,4104],[44.96,47.22,5.47,0.87,13965],
  [53.04,48.02,5.47,-0.1,16470],[67.5,83.34,5.47,0.86,20982],[67.66,15.69,5.47,0.26,21039],[73.02,63.51,5.47,1.56,22626],[73.8,-74.94,5.47,1.52,22871],[82.32,25.15,5.47,-0.04,25695],[86.86,17.73,5.47,0.3,27338],[107.09,15.93,5.47,1.02,34440],
  [118.68,47.56,5.47,1.46,38639],[128.65,65.15,5.47,0.21,42080],[132.41,-40.32,5.47,0.07,43325],[137.4,-8.79,5.47,1,44961],[159.36,-58.73,5.47,0.5,52004],[165.06,45.53,5.47,1.47,53781],[184.71,75.16,5.47,0.05,60044],[187.36,24.11,5.47,0.45,60941],
  [187.75,24.57,5.47,0.06,61071],[200.16,-52.75,5.47,-0.12,65112],[210.59,-27.43,5.47,1.33,68581],[222.62,37.27,5.47,1.03,72582],[240.08,-16.53,5.47,0.52,78400],[259.77,-46.64,5.47,0.76,84720],[268.86,26.05,5.47,0.34,87747],[272.61,-62,5.47,0.59,89042],
  [273.3,-41.34,5.47,-0.15,89290],[275.9,-75.04,5.47,0.04,90133],[278.18,-14.87,5.47,2,90913],[278.21,30.55,5.47,-0.08,90923],[310.08,-33.43,5.47,1.12,102014],[313.47,33.44,5.47,1.52,103145],[322.19,-69.51,5.47,1.55,106044],[336.5,70.77,5.47,1.22,110725],
  [337.16,-39.13,5.47,0.96,110936],[36.2,10.61,5.48,-0.1,11249],[42.67,-35.68,5.48,1.26,13265],[58.17,-5.36,5.48,-0.09,18141],[79.42,-13.52,5.48,0.93,24679],[95.35,-11.77,5.48,0,30214],[116.99,-12.19,5.48,0.48,38048],[118.55,-35.88,5.48,-0.17,38593],
  [130.57,-48.1,5.48,-0.17,42712],[136.35,48.53,5.48,0.48,44613],[174.67,-13.2,5.48,0.52,56802],[188.44,-9.45,5.48,-0.04,61318],[222.86,59.29,5.48,1.37,72664],[224.19,-11.41,5.48,1.49,73133],[235.71,52.36,5.48,-0.04,76957],[242.71,75.88,5.48,-0.09,79280],
  [244.98,39.71,5.48,0.41,80008],[251.7,-39.38,5.48,0.98,82135],[252.58,7.25,5.48,0.11,82402],[254.3,-33.26,5.48,1.61,82960],[311.58,-39.2,5.48,-0.08,102497],[313.33,45.18,5.48,1.09,103094],[321.05,-12.88,5.48,0.3,105668],[321.32,-3.56,5.48,1.45,105767],
  [11.55,-22.52,5.49,0.98,3607],[23.23,-36.87,5.49,1.02,7213],[26.52,-50.82,5.49,1.62,8240],[46.53,79.42,5.49,1.57,14417],[49.45,44.03,5.49,-0.06,15338],[59.12,35.08,5.49,-0.06,18434],[71.9,-16.93,5.49,0.63,22263],[87.4,-14.48,5.49,0.87,27517],
  [92.24,-22.43,5.49,-0.01,29150],[116.51,-6.77,5.49,1.38,37901],[130.58,-53.1,5.49,-0.13,42715],[139.17,-8.74,5.49,-0.08,45526],[142.48,-26.59,5.49,1.35,46578],[154.06,29.31,5.49,0.02,50303],[161.61,14.19,5.49,0.91,52689],[187.92,-59.42,5.49,0.62,61136],
  [189.78,21.06,5.49,0.98,61724],[243.91,-8.37,5.49,0.65,79672],[272.01,36.4,5.49,1.16,88836],[273.57,-21.71,5.49,1.53,89369],[278.47,-24.03,5.49,1.8,91004],[286.1,-31.05,5.49,0.03,93667],[295.89,-15.47,5.49,0.46,97063],[314.23,-9.7,5.49,1.47,103401],
  [334.46,-77.51,5.49,0.31,110078],[354.49,18.4,5.49,0.01,116611],[356.99,-2.76,5.49,0.94,117375],[5.16,-69.62,5.5,-0.05,1647],[15.61,-31.55,5.5,0.08,4852],[15.7,31.8,5.5,-0.04,4889],[21.67,19.24,5.5,1.11,6732],[30.74,33.28,5.5,0.03,9570],
  [50.35,-23.64,5.5,0.89,15643],[51.08,24.72,5.5,1.19,15861],[64.86,21.14,5.5,-0.07,20171],[74.1,-5.17,5.5,-0.12,22958],[77.03,24.27,5.5,0.03,23900],[78.68,5.16,5.5,1.37,24450],[83.06,17.06,5.5,0,25950],[91.97,-42.15,5.5,0.01,29064],
  [105.81,-59.18,5.5,-0.12,34000],[110.09,-52.31,5.5,0.48,35564],[149.97,56.81,5.5,1.49,49005],[158.8,-39.56,5.5,3.02,51821],[161.6,18.89,5.5,1.13,52686],[173.74,-49.14,5.5,1.04,56497],[204.3,71.24,5.5,1.22,66435],[206.48,-12.43,5.5,0.9,67172],
  [233.15,-19.67,5.5,0.2,76106],[233.24,-1.19,5.5,1.09,76133],[242.47,-33.55,5.5,-0.07,79199],[248.58,-70.99,5.5,1.24,81141],[248.94,-65.5,5.5,0.95,81252],[272.67,3.32,5.5,1.2,89065],[295.93,25.77,5.5,0.94,97077],[305.51,24.45,5.5,-0.09,100435],
  [321.76,-42.55,5.5,0.39,105913],[329.82,-38.4,5.5,1,108543],[352.02,-87.48,5.5,1.28,115836],[8.92,-48,5.51,0.46,2802],[11.76,11.97,5.51,0.99,3675],[17.09,5.65,5.51,0.33,5346],[21.71,-13.06,5.51,0.32,6748],[34.25,-6.42,5.51,0.96,10642],
  [45.56,-71.9,5.51,-0.12,14131],[48.99,-77.39,5.51,0.44,15201],[62.29,19.61,5.51,1.08,19388],[67.06,83.81,5.51,-0.11,20860],[74.34,17.15,5.51,1.3,23043],[94.56,-19.97,5.51,-0.16,29941],[126.82,-70.09,5.51,-0.02,41451],[144.51,-43.19,5.51,0.99,47267],
  [160.05,-65.1,5.51,-0.16,52221],[160.76,26.33,5.51,0.16,52422],[165.81,-11.3,5.51,0.94,54029],[182.23,-41.23,5.51,-0.1,59232],[206.75,38.54,5.51,1.04,67250],[217.54,-45.32,5.51,-0.09,70915],[224.39,-0.17,5.51,1.13,73193],[230.04,29.62,5.51,1.01,75049],
  [252.85,1.22,5.51,0.06,82480],[260.09,46.24,5.51,1.59,84835],[267.6,29.32,5.51,1.07,87308],[282.9,52.98,5.51,0.84,92549],[283.11,-46.6,5.51,1.64,92630],[284.85,-12.84,5.51,-0.04,93225],[285.18,55.66,5.51,0.86,93340],[288.31,-12.28,5.51,1.44,94437],
  [296.51,-31.91,5.51,0.02,97260],[299.66,30.98,5.51,-0.06,98325],[301.03,7.28,5.51,1.06,98823],[302.64,26.9,5.51,0.09,99404],[302.95,26.81,5.51,1.4,99518],[314.61,10.84,5.51,0.93,103527],[319.82,58.62,5.51,1.11,105259],[325.78,41.16,5.51,1.62,107235],
  [337.49,4.43,5.51,0.39,111062],[344.9,-29.46,5.51,0.27,113532],[25.62,-53.74,5.52,0.55,7978],[42.87,15.08,5.52,-0.1,13327],[56.98,-30.17,5.52,0.97,17738],[62.15,38.04,5.52,0.52,19335],[73.76,55.26,5.52,0.02,22854],[79.02,11.34,5.52,-0.01,24555],
  [81.94,15.87,5.52,0.02,25555],[89.09,-31.38,5.52,0.38,28098],[99.15,-5.21,5.52,-0.08,31583],[120.69,-41.31,5.52,-0.15,39360],[121.27,-53.11,5.52,1.35,39566],[123.39,-50.2,5.52,1.65,40282],[125.95,53.22,5.52,0.13,41152],[126.67,-12.53,5.52,1.17,41395],
  [154.53,-28.99,5.52,0.28,50456],[156.04,33.72,5.52,1.19,50935],[157.42,84.25,5.52,0.24,51384],[166.73,1.96,5.52,0.96,54336],[185.08,26.62,5.52,1.09,60170],[203.22,-15.36,5.52,1.23,66091],[225.33,-2.75,5.52,1.69,73497],[225.78,35.21,5.52,1.02,73634],
  [229.1,-22.4,5.52,1.36,74732],[261.7,20.08,5.52,-0.12,85385],[271.95,-17.15,5.52,1.13,88816],[275.87,-36.24,5.52,1.01,90124],[289.3,-66.66,5.52,0.17,94789],[312.75,-37.91,5.52,1.38,102916],[327.7,-69.63,5.52,1.38,107835],[328.12,28.79,5.52,0.43,107975],
  [332.66,70.13,5.52,0.39,109474],[336.77,65.13,5.52,0.3,110817],[341.42,-46.55,5.52,1.3,112381],[0.33,-50.34,5.53,1.62,107],[28,55.15,5.53,-0.17,8704],[39,-7.83,5.53,1.61,12107],[49.44,-62.58,5.53,0.64,15330],[55.16,-5.21,5.53,-0.14,17167],
  [66.82,23,5.53,-0.1,20789],[67.13,1.38,5.53,-0.1,20884],[70.77,-70.93,5.53,-0.11,21949],[71.03,-18.67,5.53,0.03,22028],[82.78,-20.86,5.53,0.01,25853],[84.27,17.04,5.53,0.24,26382],[96.61,56.29,5.53,0.24,30651],[122.67,-13.8,5.53,0.49,40035],
  [150.18,-82.21,5.53,0.04,49065],[178.92,15.65,5.53,0.12,58159],[196.59,22.62,5.53,1.46,63950],[208.39,-35.66,5.53,0.44,67819],[213.32,-53.67,5.53,1.44,69462],[213.52,12.96,5.53,0.54,69536],[213.85,-18.2,5.53,0,69658],[233.23,-16.85,5.53,-0.15,76126],
  [237.24,-3.82,5.53,0.12,77464],[240.2,-8.41,5.53,0.04,78436],[244.89,-30.91,5.53,0.47,79980],[246.35,37.39,5.53,0.17,80460],[249.05,52.9,5.53,-0.06,81290],[254.57,-50.64,5.53,0.02,83057],[259.27,-32.66,5.53,0.51,84551],[265.71,-36.95,5.53,1.55,86698],
  [272.52,-30.73,5.53,0.98,89020],[286.66,28.63,5.53,0.3,93843],[289.91,12.37,5.53,0.27,94982],[310.26,32.31,5.53,0.87,102066],[316.02,-5.82,5.53,0.68,103981],[322.75,60.46,5.53,0.1,106227],[326.86,60.69,5.53,1.58,107586],[333.46,45.44,5.53,0.02,109745],
  [335.88,-24.76,5.53,0.98,110529],[343.69,-16.27,5.53,1.11,113148],[346.22,-68.82,5.53,0.4,113969],[351.65,-52.72,5.53,0.41,115713],[2.51,11.15,5.54,-0.06,813],[24.27,12.14,5.54,0.35,7535],[80.71,41.03,5.54,0.13,25143],[87.62,14.31,5.54,1.01,27581],
  [90.32,-33.91,5.54,1.58,28524],[92.54,-40.35,5.54,1.67,29263],[94.26,-37.74,5.54,1.13,29842],[102.05,55.7,5.54,0.6,32609],[108.96,47.24,5.54,0.58,35136],[111.41,-79.09,5.54,1.28,36039],[138.23,-59.41,5.54,0.85,45219],[172.62,18.41,5.54,1.06,56146],
  [175.33,-43.1,5.54,0.04,57013],[180.19,-10.45,5.54,0.76,58576],[185.21,57.86,5.54,1.45,60212],[230.28,-5.82,5.54,1.05,75127],[236.97,-65.44,5.54,0.23,77390],[239.31,14.41,5.54,1.14,78132],[258.14,62.87,5.54,0.22,84183],[263.69,-11.24,5.54,0.01,86019],
  [265.49,15.95,5.54,0.39,86623],[298.01,24.99,5.54,0.68,97765],[299.44,16.79,5.54,-0.05,98234],[313.91,12.57,5.54,0.13,103298],[314.86,59.44,5.54,1.41,103598],[329.23,12.08,5.54,0.05,108339],[349.54,-40.82,5.54,0.45,115054],[1.42,13.4,5.55,0.9,476],
  [8.42,-29.56,5.55,1.26,2661],[12.47,27.71,5.55,0.4,3885],[16.42,21.47,5.55,-0.05,5132],[24.53,57.98,5.55,1.39,7617],[36.87,31.8,5.55,1.11,11432],[48.11,6.66,5.55,1.01,14915],[50.55,27.61,5.55,1.1,15696],[54.96,3.06,5.55,0.93,17103],
  [55.28,37.58,5.55,-0.06,17203],[65.05,50.92,5.55,-0.03,20234],[79.57,42.79,5.55,1.49,24738],[88.72,-39.96,5.55,1.52,27955],[95.15,-34.14,5.55,-0.18,30143],[96.82,-0.28,5.55,1.38,30720],[96.84,2.91,5.55,1.03,30728],[106.55,34.47,5.55,0.91,34267],
  [112,-29.16,5.55,-0.05,36258],[115.51,14.21,5.55,1.64,37521],[124.88,75.76,5.55,0.9,40793],[132.89,-7.18,5.55,0.15,43496],[159.77,53.67,5.55,1.27,52136],[171.05,-72.26,5.55,0.02,55657],[192.44,-71.99,5.55,1.15,62608],[206.12,-16.18,5.55,0.81,67057],
  [215.04,-43.06,5.55,0.91,70054],[219.08,-46.25,5.55,1.49,71419],[220.43,11.66,5.55,0.94,71837],[246.43,78.96,5.55,0.25,80480],[250.47,-19.92,5.55,0.44,81754],[251.83,-58.34,5.55,-0.1,82171],[260.43,39.97,5.55,0.67,84949],[292.83,50.31,5.55,1.27,96014],
  [313.04,-5.51,5.55,-0.08,103005],[314.58,44.47,5.55,0.97,103519],[316.61,-41.39,5.55,1.35,104177],[330.52,58,5.55,0.02,108772],[330.82,-6.52,5.55,0.96,108868],[336.64,-16.74,5.55,0.62,110778],[345.33,-28.85,5.55,1.35,113669],[348.91,70.89,5.55,0.26,114831],
  [353.66,40.24,5.55,0.1,116354],[356.76,57.45,5.55,1.63,117299],[14.2,60.36,5.56,-0.05,4440],[16.99,20.74,5.56,0.12,5310],[17.86,64.2,5.56,-0.05,5566],[44.92,-2.46,5.56,-0.07,13951],[53.99,-11.19,5.56,0.92,16780],[56.24,-0.3,5.56,1.41,17506],
  [70.03,-24.48,5.56,0.93,21743],[82.06,-37.23,5.56,0.03,25608],[92.39,-14.58,5.56,1.15,29205],[95.66,-69.98,5.56,1.51,30321],[105.99,-43.61,5.56,0.62,34065],[126.68,12.65,5.56,1.61,41400],[130.07,-53.02,5.56,-0.12,42535],[135.34,-41.86,5.56,-0.13,44299],
  [138.13,-43.61,5.56,-0.11,45189],[140.46,-42.19,5.56,1.64,45924],[143.64,-5.91,5.56,1.16,46982],[145.93,-53.89,5.56,-0.04,47717],[147.73,-62.75,5.56,1.32,48310],[174.59,43.63,5.56,0.35,56770],[178.04,-56.99,5.56,0.07,57870],[186.72,-32.83,5.56,0.01,60735],
  [205.23,-85.79,5.56,0.18,66753],[216.28,-68.2,5.56,0.44,70492],[230.66,39.58,5.56,1.63,75257],[256.58,22.08,5.56,1.3,83692],[265.62,24.56,5.56,1.44,86667],[273.91,42.16,5.56,-0.11,89482],[283.88,-16.38,5.56,0.45,92882],[284.32,2.54,5.56,0,93051],
  [287.07,-19.29,5.56,-0.09,93996],[298.63,24.32,5.56,-0.02,97961],[337.16,-67.49,5.56,0.21,110935],[348.89,-3.5,5.56,0.06,114822],[349.85,-5.12,5.56,0.39,115142],[350.64,60.13,5.56,1.68,115395],[351.21,32.38,5.56,-0.07,115591],[351.75,87.31,5.56,0.25,115746],
  [1.61,64.2,5.57,-0.02,531],[2.26,18.21,5.57,1.04,729],[8.62,-52.37,5.57,0.47,2711],[9.34,-24.77,5.57,0.72,2941],[12,-21.72,5.57,-0.06,3741],[17.45,19.66,5.57,0.7,5454],[17.92,65.02,5.57,-0.07,5589],[25.59,68.04,5.57,-0.05,7965],
  [29.91,-42.03,5.57,1.05,9313],[33.56,-67.84,5.57,1.56,10418],[33.93,25.04,5.57,0.52,10535],[35.24,50.15,5.57,-0.09,10944],[52.4,-12.67,5.57,0.17,16263],[72.3,31.44,5.57,1.13,22393],[98.4,14.16,5.57,1.11,31277],[117.28,-56.41,5.57,1.12,38152],
  [134.16,64.6,5.57,0.88,43903],[144.18,31.16,5.57,1.59,47168],[157.4,-30.61,5.57,-0.04,51376],[158.38,34.99,5.57,0.03,51685],[162.85,59.32,5.57,1.16,53064],[190.49,6.81,5.57,0,61968],[197.14,-8.98,5.57,1.18,64122],[204.89,10.75,5.57,0.35,66640],
  [215.58,-34.79,5.57,-0.09,70243],[235.82,-84.47,5.57,0.12,76996],[236,32.52,5.57,1.08,77048],[236.35,5.45,5.57,0.04,77163],[242.33,-57.93,5.57,-0.02,79153],[250.34,-48.76,5.57,0.17,81702],[254.2,-23.15,5.57,-0.02,82925],[262.84,2.72,5.57,0.84,85749],
  [272.5,36.47,5.57,0.92,89008],[291.58,-21.78,5.57,1.23,95564],[292.34,14.6,5.57,1.05,95822],[311.95,6.01,5.57,-0.01,102633],[323.35,-44.85,5.57,1.04,106429],[326.63,-11.37,5.57,0,107517],[327.07,-47.3,5.57,0.6,107649],[330.74,44.65,5.57,-0.03,108845],
  [348.32,57.17,5.57,1,114622],[359.29,55.71,5.57,0.48,118077],[0.4,61.22,5.58,0.41,124],[6.07,52.02,5.58,-0.11,1921],[16.52,-9.84,5.58,0.01,5164],[24.72,-21.28,5.58,0.35,7679],[34.53,19.9,5.58,0.01,10732],[44.11,18.02,5.58,0.47,13702],
  [52.22,49.85,5.58,-0.05,16210],[64.99,14.04,5.58,0.28,20219],[67.54,15.64,5.58,0.32,20995],[72.73,-53.46,5.58,0.34,22531],[97.83,-51.83,5.58,0.53,31079],[108.71,-27.04,5.58,1.22,35044],[114.64,35.05,5.58,0.92,37204],[115.3,48.13,5.58,1.01,37441],
  [125.34,-20.08,5.58,0.77,40944],[126.62,27.89,5.58,1.42,41377],[146.63,-44.76,5.58,-0.18,47963],[156.7,-54.88,5.58,1.56,51140],[157.37,-29.66,5.58,1.42,51364],[166.71,-70.88,5.58,-0.07,54327],[171.4,16.46,5.58,0.39,55765],[178.76,8.44,5.58,0.94,58110],
  [188.39,-12.83,5.58,0.86,61296],[195.94,-20.58,5.58,0.55,63738],[217.16,49.84,5.58,0.86,70791],[268.35,-34.9,5.58,1.1,87569],[273.92,-63.06,5.58,0.94,89487],[276.26,-30.76,5.58,1.14,90260],[283.43,36.97,5.58,-0.14,92728],[283.86,6.62,5.58,1.04,92872],
  [288.83,15.08,5.58,1.07,94624],[304.62,37,5.58,0.06,100108],[305.52,45.8,5.58,1.08,100437],[320.27,23.86,5.58,1.06,105411],[332.31,33.17,5.58,0.99,109352],[333.44,-25.18,5.58,0.5,109737],[349.18,53.21,5.58,0.56,114924],[350.21,30.41,5.58,1.5,115271],
  [1.17,-71.44,5.59,-0.1,377],[7.92,52.84,5.59,1.16,2497],[12.36,-13.56,5.59,1.33,3849],[13.72,83.71,5.59,0.11,4283],[15.33,-38.92,5.59,1.19,4770],[30.75,64.39,5.59,0.33,9573],[43.99,61.52,5.59,0.45,13665],[55.89,-10.49,5.59,0.22,17395],
  [61.41,-27.65,5.59,0.32,19095],[69.19,-62.08,5.59,1.5,21479],[98.85,-36.78,5.59,-0.13,31457],[104.65,-25.41,5.59,-0.16,33575],[110.24,-14.36,5.59,0.97,35615],[113.3,3.29,5.59,0.32,36723],[119.45,-60.3,5.59,0.57,38908],[124.57,-35.45,5.59,1.25,40678],
  [132.9,-57.63,5.59,-0.1,43499],[137.49,-30.37,5.59,0.18,45001],[151.79,-17.14,5.59,1.49,49569],[153.88,-43.11,5.59,1.52,50241],[157.75,-13.59,5.59,-0.03,51491],[179.42,-62.45,5.59,-0.15,58326],[179.7,-64.34,5.59,0.17,58427],[180.41,36.04,5.59,1.02,58654],
  [196.65,-41.59,5.59,1.05,63972],[223.31,-73.19,5.59,0.82,72833],[226.36,48.15,5.59,0,73841],[229.73,-40.79,5.59,-0.1,74950],[239.23,-33.96,5.59,0.07,78106],[289.13,4.83,5.59,0.1,94727],[289.92,-35.42,5.59,-0.12,94986],[290.16,-22.4,5.59,0.28,95077],
  [293.34,-45.27,5.59,-0.02,96178],[305.03,68.88,5.59,1.47,100261],[309.27,26.46,5.59,-0.05,101716],[310.8,66.66,5.59,0.22,102253],[314.63,50.46,5.59,-0.14,103530],[321.33,46.71,5.59,0.34,105769],[357.99,2.93,5.59,1.53,117683],[359.87,-29.49,5.59,1.6,118277],
  [18.07,79.67,5.6,0.01,5626],[20.92,37.71,5.6,0.28,6514],[34.51,1.76,5.6,0.59,10723],[56.13,36.46,5.6,0.06,17460],[77.85,-11.85,5.6,1.35,24169],[81.26,-10.33,5.6,1.54,25329],[83.48,14.31,5.6,-0.12,26093],[83.81,10.24,5.6,0.15,26215],
  [87.74,27.97,5.6,0.98,27629],[88.09,14.17,5.6,-0.05,27743],[95.73,-56.37,5.6,0.24,30342],[98.1,-5.87,5.6,0.26,31167],[101.83,-55.54,5.6,1.55,32531],[111.78,-17.86,5.6,0.31,36186],[112.33,-1.91,5.6,1.49,36388],[115.8,-36.05,5.6,-0.13,37623],
  [117.54,-9.18,5.6,1.45,38253],[120.2,17.31,5.6,1.32,39177],[126.61,-3.99,5.6,0.22,41375],[137.18,-8.59,5.6,-0.06,44883],[141.35,-5.12,5.6,1.52,46221],[156.43,-7.06,5.6,1.53,51046],[183.04,20.54,5.6,0.96,59501],[200.08,40.15,5.6,1.2,65072],
  [203.53,55.35,5.6,-0.01,66198],[251.34,15.75,5.6,1.64,82028],[258.83,-33.55,5.6,-0.06,84401],[282.4,-43.43,5.6,-0.08,92382],[291.56,20.1,5.6,-0.01,95560],[298,47.03,5.6,-0.08,97757],[298.69,0.27,5.6,0.1,97980],[305.61,-42.05,5.6,0,100469],
  [311.96,47.83,5.6,1.47,102635],[317.16,30.21,5.6,-0.05,104371],[330.27,0.6,5.6,1.28,108691],[337.28,9.13,5.6,1.58,110986],[344.1,41.6,5.6,-0.15,113281],[347.09,-28.82,5.6,0.88,114254],[351.33,-56.85,5.6,1.06,115620],[351.82,70.36,5.6,0.16,115770],
  [5.44,-20.06,5.61,1.58,1728],[30.92,-4.1,5.61,1.59,9622],[48.84,30.56,5.61,0.01,15154],[59.88,-12.57,5.61,1.48,18647],[67.28,-13.05,5.61,-0.2,20922],[75.97,-24.39,5.61,0.09,23554],[95.98,-25.58,5.61,1.56,30436],[100.01,-80.81,5.61,0.21,31897],
  [117.4,-33.29,5.61,1.62,38200],[126.15,-3.75,5.61,0.48,41211],[127.62,-32.16,5.61,1.51,41723],[140.46,-55.51,5.61,0.19,45920],[145.5,39.76,5.61,0.95,47570],[156.31,8.78,5.61,1.63,51008],[162.49,-34.06,5.61,0.04,52965],[194,38.31,5.61,0.34,63121],
  [204.95,-40.05,5.61,1.3,66656],[207.16,31.19,5.61,1.03,67384],[213.68,-41.84,5.61,0.93,69598],[221.84,-25.62,5.61,-0.04,72323],[236.68,-34.68,5.61,-0.12,77286],[239.74,36.64,5.61,1.53,78276],[243.96,-57.91,5.61,0.14,79689],[247.95,45.6,5.61,0.13,80953],
  [263.37,-5.74,5.61,0.19,85922],[266.78,17.7,5.61,0.04,87044],[275.24,29.86,5.61,0.23,89925],[330.27,13.12,5.61,0.34,108693],[342.84,61.7,5.61,0.78,112864],[14.68,-11.38,5.62,0.95,4587],[23.66,-15.68,5.62,0.07,7345],[45.59,4.35,5.62,-0.11,14143],
  [49.59,-0.93,5.62,1.05,15383],[53.08,84.91,5.62,0.89,16489],[59.22,22.48,5.62,0.35,18471],[61.09,-12.79,5.62,1.06,19011],[85.61,65.7,5.62,1.25,26882],[88.14,-37.63,5.62,1.05,27766],[88.68,-11.77,5.62,1.52,27938],[93.89,-0.51,5.62,0.51,29716],
  [96,-36.71,5.62,1.03,30444],[98.65,-32.72,5.62,-0.08,31362],[101.38,-30.95,5.62,-0.14,32385],[116.14,-24.67,5.62,-0.19,37751],[117.93,-21.17,5.62,0.96,38375],[118.72,-57.3,5.62,1.3,38656],[123.29,29.66,5.62,-0.07,40240],[130.8,12.68,5.62,0.44,42795],
  [144.29,-32.18,5.62,1.02,47199],[147.83,-46.19,5.62,1.17,48348],[177.76,-5.33,5.62,1.06,57791],[224.13,-47.88,5.62,-0.04,73111],[228.95,0.37,5.62,0.18,74689],[242.95,36.43,5.62,1.35,79358],[250.42,-49.65,5.62,-0.04,81733],[268.96,22.46,5.62,1.25,87777],
  [278.88,23.61,5.62,1.01,91139],[284.11,65.26,5.62,0.94,92969],[301.15,32.22,5.62,0.76,98863],[327.5,-64.71,5.62,1.02,107773],[331.46,-59.64,5.62,1.47,109081],[335.78,-45.93,5.62,0.37,110506],[346.72,-38.89,5.62,0.01,114132],[25.17,43.3,5.63,0.21,7825],
  [25.51,35.25,5.63,-0.06,7943],[26.94,63.85,5.63,0.8,8362],[49.9,-24.12,5.63,1.66,15479],[91.24,4.16,5.63,1.04,28814],[106.02,-5.32,5.63,1.29,34086],[112.72,68.47,5.63,1.1,36528],[124.46,59.57,5.63,0.18,40646],[125,-71.51,5.63,-0.1,40834],
  [129.8,65.02,5.63,0.62,42438],[131.19,10.08,5.63,-0.07,42917],[160.68,-32.72,5.63,0.01,52407],[173.77,54.79,5.63,1.03,56510],[187.57,-23.7,5.63,1.67,61015],[196.73,-35.86,5.63,0.05,64003],[204.3,-61.69,5.63,0.49,66438],[205.26,22.5,5.63,1.01,66763],
  [222.59,82.51,5.63,0.67,72573],[224.1,49.63,5.63,0.53,73100],[238.88,-26.27,5.63,0.14,77984],[241.91,9.89,5.63,0.2,79007],[248.15,5.52,5.63,-0.04,81007],[256.38,-0.89,5.63,0.1,83635],[262.73,31.16,5.63,0.96,85715],[277.11,-39,5.63,0.14,90541],
  [277.55,-18.73,5.63,1.06,90687],[285.62,-24.85,5.63,1.23,93498],[286.24,31.74,5.63,1.55,93718],[298.33,-3.11,5.63,0.23,97871],[306.89,38.44,5.63,0.07,100907],[316.14,5.5,5.63,1.65,104031],[320.75,-22.67,5.63,1.64,105576],[326.81,2.69,5.63,0.01,107575],
  [351.81,-58.48,5.63,0.98,115769],[353.66,33.5,5.63,1.04,116355],[11.41,74.99,5.64,0.08,3572],[16.27,14.95,5.64,0.42,5081],[30.91,25.94,5.64,0.54,9621],[32.84,8.57,5.64,0.57,10212],[39.16,12.45,5.64,0.52,12153],[46.6,13.19,5.64,1.09,14439],
  [64.6,21.58,5.64,0.28,20087],[65.85,16.78,5.64,0.31,20484],[72.79,48.74,5.64,1.01,22545],[80.09,62.65,5.64,1.73,24914],[81.12,-16.98,5.64,0,25280],[105.27,-25.22,5.64,-0.16,33804],[109.06,-46.77,5.64,1.44,35181],[113.33,-19.41,5.64,1.12,36732],
  [115.7,-26.35,5.64,0.99,37590],[135.49,-0.48,5.64,1.16,44356],[145.89,29.97,5.64,0.11,47701],[152.73,-8.42,5.64,1.3,49865],[173.2,-40.44,5.64,1.58,56319],[173.81,-47.37,5.64,1.68,56518],[174.32,-75.9,5.64,0.36,56675],[196.47,45.27,5.64,1.14,63916],
  [198.63,11.33,5.64,1.51,64607],[224.9,39.27,5.64,0.34,73369],[232.06,-16.72,5.64,1.55,75730],[235.09,-73.45,5.64,-0.04,76750],[251.18,-40.84,5.64,-0.09,81972],[255.03,-54.6,5.64,0.19,83187],[276.41,8.03,5.64,0.88,90313],[283.56,27.91,5.64,1.36,92768],
  [294.01,-24.72,5.64,0.19,96406],[295.18,-0.62,5.64,0.12,96807],[305.97,-42.42,5.64,0.2,100591],[317.95,59.99,5.64,0.11,104642],[321.6,-37.83,5.64,1.19,105854],[337.51,32.57,5.64,-0.03,111068],[349.24,-62,5.64,0.52,114948],[33.2,-2.39,5.65,0.55,10305],
  [39.42,-3.4,5.65,1.02,12247],[57.52,44.97,5.65,0.78,17932],[74.76,-16.38,5.65,0.45,23166],[84.29,-80.47,5.65,0.6,26394],[90.2,-51.22,5.65,0.21,28484],[91.08,-32.17,5.65,-0.19,28756],[103.33,-19.03,5.65,0.28,33077],[111.75,-23.09,5.65,-0.13,36168],
  [120.31,4.88,5.65,0.01,39213],[146.6,1.79,5.65,0.34,47960],[163.57,-13.76,5.65,0.83,53316],[191.59,9.54,5.65,0.99,62325],[192.11,-27.6,5.65,0.95,62500],[201.46,-70.63,5.65,-0.02,65522],[202.3,10.82,5.65,1.05,65790],[224.66,-27.66,5.65,0.26,73284],
  [225.46,-83.23,5.65,0.96,73540],[226.2,-83.04,5.65,1.27,73771],[230.02,51.96,5.65,0.12,75043],[230.45,-48.32,5.65,0.64,75181],[230.79,-60.66,5.65,0.49,75308],[234.41,69.28,5.65,1.37,76519],[261.42,60.05,5.65,0.02,85290],[263.35,19.26,5.65,0.51,85912],
  [277.44,77.55,5.65,1.19,90647],[288.82,21.23,5.65,0.12,94620],[289.11,14.54,5.65,-0.02,94720],[300.08,-33.7,5.65,0.5,98470],[303.58,-52.45,5.65,1.5,99747],[330.29,8.26,5.65,1.44,108699],[350.31,-26.99,5.65,0.82,115312],[4.04,-31.45,5.66,1.35,1288],
  [11.11,47.86,5.66,-0.11,3478],[24.37,-84.77,5.66,0.94,7568],[32.17,58.42,5.66,0.6,9990],[56.29,24.84,5.66,-0.06,17527],[56.5,45.68,5.66,-0.08,17584],[58,6.53,5.66,0.05,18089],[70.35,48.3,5.66,0,21823],[70.79,-30.77,5.66,1.39,21958],
  [80.3,29.57,5.66,0.06,25001],[101.66,-10.11,5.66,-0.05,32474],[114.02,-14.49,5.66,-0.07,36981],[114.13,46.18,5.66,1.56,37023],[122.29,-48.68,5.66,-0.1,39919],[122.37,-16.25,5.66,-0.15,39943],[122.39,-56.09,5.66,0.2,39957],[129.59,53.4,5.66,0.96,42372],
  [142.3,-20.75,5.66,1.59,46511],[154.77,-64.68,5.66,0.04,50520],[155.07,-47.7,5.66,1.67,50609],[162.8,56.58,5.66,1.13,53043],[182.96,25.87,5.66,1.4,59468],[185.84,-24.84,5.66,1.15,60425],[208.8,-52.16,5.66,-0.07,67973],[247.45,-14.55,5.66,0.82,80793],
  [258.07,-39.51,5.66,0.04,84150],[262.96,28.41,5.66,0,85790],[291.74,-29.74,5.66,-0.01,95619],[294.26,-18.23,5.66,1.24,96496],[308.1,-9.85,5.66,0.69,101345],[312.87,28.25,5.66,0.62,102949],[324.63,5.77,5.66,0.27,106856],[325.54,1.29,5.66,1.45,107144],
  [339.71,-33.08,5.66,0.04,111809],[345.02,-25.16,5.66,1.25,113562],[352.25,-63.11,5.66,-0.14,115908],[354.41,-13.06,5.66,1.02,116591],[2.01,-33.53,5.67,1.12,655],[7.61,-48.21,5.67,0.37,2383],[17.58,42.08,5.67,0.6,5493],[33.87,-67.75,5.67,1.31,10513],
  [46.88,-78.99,5.67,0.3,14521],[53.15,-50.38,5.67,1.1,16509],[60.44,10,5.67,0.01,18805],[64.5,-80.21,5.67,0.84,20049],[68.53,5.57,5.67,0.06,21295],[77.68,46.96,5.67,0.45,24109],[83.38,18.54,5.67,-0.02,26064],[83.75,-6.01,5.67,-0.23,26197],
  [91.24,5.42,5.67,1.05,28812],[95.02,14.65,5.67,1.58,30099],[126.08,-80.91,5.67,1.02,41191],[126.23,-23.15,5.67,0.07,41242],[130.15,-45.19,5.67,1.66,42564],[133.14,32.47,5.67,0.22,43584],[146.6,11.81,5.67,1.49,47959],[158.76,8.65,5.67,0.06,51802],
  [166.13,-47.68,5.67,0.26,54137],[220.26,-36.13,5.67,-0.08,71783],[227.1,26.3,5.67,1.24,74087],[243.07,-28.42,5.67,0.01,79399],[245.95,61.7,5.67,0.96,80309],[247.06,-58.6,5.67,0.01,80675],[272.48,3.12,5.67,0.49,89000],[278.35,-38.73,5.67,-0.06,90968],
  [284.19,57.81,5.67,1.16,92997],[294.32,16.46,5.67,1.01,96516],[301.1,-0.71,5.67,1.3,98844],[312.91,-62.43,5.67,0.2,102962],[317.34,-73.17,5.67,0.59,104440],[321.14,26.17,5.67,0.32,105703],[1.17,67.17,5.68,1.05,379],[32.66,19.5,5.68,1.64,10155],
  [52.5,-78.35,5.68,0.93,16290],[55.58,19.7,5.68,-0.02,17309],[73.2,42.59,5.68,0.12,22699],[80.38,-0.42,5.68,-0.12,25028],[102.61,13.41,5.68,1.33,32814],[103,23.6,5.68,1.47,32968],[107.18,-70.5,5.68,0.44,34473],[114.58,-48.6,5.68,0.68,37174],
  [128.02,-53.21,5.68,0.58,41861],[134.4,15.58,5.68,0.21,44001],[144.25,-25.3,5.68,1.12,47187],[150.7,21.95,5.68,-0.18,49220],[177.61,-62.65,5.68,0.23,57741],[186.9,55.71,5.68,1.58,60795],[187.43,20.9,5.68,0.09,60957],[189.59,1.85,5.68,1.59,61658],
  [206.65,54.43,5.68,-0.04,67231],[221.38,0.72,5.68,-0.02,72154],[222.33,-24.25,5.68,1.27,72488],[222.42,48.72,5.68,0.5,72524],[229.6,20.57,5.68,0.97,74896],[259.7,28.82,5.68,0.98,84691],[263.41,16.32,5.68,1,85930],[267.62,-53.61,5.68,-0.1,87314],
  [280.97,31.93,5.68,0.36,91883],[283.5,-21.36,5.68,1.21,92747],[297.66,40.6,5.68,-0.06,97634],[299.79,23.1,5.68,0.35,98375],[306.42,21.41,5.68,0.92,100754],[309.75,30.33,5.68,1.09,101899],[310.49,41.72,5.68,-0.11,102155],[313.96,47.42,5.68,0.41,103312],
  [320.5,49.39,5.68,1.1,105497],[341.93,-14.06,5.68,-0.02,112542],[345.28,-50.95,5.68,1.41,113657],[346.94,49.3,5.68,0.45,114210],[347.43,59.33,5.68,0.32,114365],[347.68,17.59,5.68,1.33,114449],[354.1,2.1,5.68,0.45,116495],[8.1,6.96,5.69,-0.01,2548],
  [15.01,44.71,5.69,-0.01,4675],[23.36,58.33,5.69,1.44,7251],[24.04,-29.91,5.69,0.34,7463],[29.04,37.25,5.69,1.06,9021],[44.9,-25.27,5.69,0.43,13942],[64.22,61.85,5.69,-0.12,19968],[80.93,-0.16,5.69,-0.21,25223],[81.78,30.21,5.69,0.18,25492],
  [97.99,-58.75,5.69,-0.06,31137],[105.34,70.81,5.69,1.34,33827],[107.43,-25.23,5.69,-0.16,34579],[114.17,-19.7,5.69,-0.16,37036],[114.18,-48.83,5.69,-0.04,37043],[118.08,-14.85,5.69,0.37,38427],[166.49,-27.29,5.69,-0.07,54255],[184.03,40.66,5.69,1.59,59831],
  [200.42,2.09,5.69,0.05,65198],[201.73,-41.5,5.69,1.48,65593],[203.15,-28.69,5.69,0.04,66065],[211.33,-76.8,5.69,1.24,68815],[242.12,8.53,5.69,1.58,79072],[255.24,22.63,5.69,1.33,83254],[260.44,53.42,5.69,1.46,84950],[261,-62.86,5.69,-0.15,85147],
  [263.68,-32.58,5.69,0.05,86011],[267.1,20.57,5.69,0.94,87158],[269.98,45.5,5.69,1.56,88122],[277.48,-47.22,5.69,1.26,90662],[281.68,-10.12,5.69,0.58,92136],[284.03,18.11,5.69,1.09,92937],[285.32,26.29,5.69,-0.09,93393],[300.49,-13.64,5.69,0.08,98633],
  [305.3,63.98,5.69,1.56,100357],[309.68,13.32,5.69,1.51,101882],[315.12,19.33,5.69,1.59,103675],[316.5,-30.13,5.69,1.05,104148],[325.86,38.28,5.69,-0.01,107253],[328.41,19.67,5.69,0.01,108060],[331.39,28.96,5.69,-0.05,109056],[0.62,8.49,5.7,0.32,194],
  [1.58,-49.08,5.7,0.52,522],[11.93,-18.06,5.7,1.3,3717],[18.7,-0.97,5.7,0.43,5833],[25.45,-60.79,5.7,1.26,7921],[25.51,-36.83,5.7,-0.01,7941],[28.04,50.79,5.7,-0.07,8714],[29.64,49.2,5.7,1,9222],[50.28,3.68,5.7,0.96,15619],
  [58.6,-40.36,5.7,0.6,18262],[62.7,-8.82,5.7,1.06,19511],[89.72,12.81,5.7,0.87,28302],[92.24,2.5,5.7,0.07,29151],[94.32,5.1,5.7,0.61,29860],[99.66,39.39,5.7,1.37,31771],[99.93,-30.47,5.7,1.13,31870],[109.87,-16.4,5.7,0.35,35487],
  [112.21,48.18,5.7,-0.09,36348],[118.12,-54.37,5.7,-0.15,38438],[131.51,-2.05,5.7,1.1,43026],[133.8,-54.97,5.7,0.48,43797],[151.09,-24.29,5.7,0.3,49339],[152.94,-58.06,5.7,-0.12,49934],[164.81,-33.74,5.7,0.37,53699],[167.2,24.66,5.7,0.08,54487],
  [189.24,17.09,5.7,1.44,61571],[192.74,-52.79,5.7,0.13,62703],[196.91,-53.46,5.7,-0.06,64053],[203.88,-5.4,5.7,0.95,66320],[208.46,53.73,5.7,-0.03,67848],[220.81,-25,5.7,0.01,71974],[227.99,-48.74,5.7,0.14,74380],[241.48,-72.4,5.7,1.17,78868],
  [261.03,22.96,5.7,0.23,85157],[291.95,-54.33,5.7,1.41,95690],[292.35,-43.45,5.7,0.21,95823],[298.66,-8.23,5.7,-0.08,97966],[302.9,62.08,5.7,0.53,99500],[303.85,33.73,5.7,0.93,99841],[314.2,-26.3,5.7,0.51,103389],[321,24.27,5.7,0.31,105652],
  [323.71,-20.08,5.7,0.42,106559],[328,55.8,5.7,-0.08,107930],[338.07,76.23,5.7,0.02,111242],[357.64,-14.4,5.7,1.49,117567],[0.27,-48.81,5.71,0.91,88],[3.38,41.04,5.71,0.33,1086],[16.94,-9.79,5.71,0.45,5296],[48.14,-57.32,5.71,2.42,14930],
  [51.89,-35.68,5.71,1.28,16112],[62.83,5.52,5.71,0.36,19554],[68.48,-6.74,5.71,-0.13,21278],[73.78,-16.74,5.71,0.95,22860],[73.83,-16.42,5.71,0.87,22881],[76.32,-26.15,5.71,1.17,23668],[84.15,-6.06,5.71,-0.21,26345],[90.24,47.9,5.71,-0.01,28499],
  [92.45,-22.77,5.71,0.45,29234],[99.1,-18.66,5.71,0.85,31564],[108.64,12.12,5.71,1.01,35005],[125.48,-17.59,5.71,1.05,40990],[127.88,24.08,5.71,0.33,41816],[131.83,-46.16,5.71,0.55,43148],[148.71,-50.24,5.71,0.01,48613],[151.15,53.89,5.71,0.51,49363],
  [159.13,-12.23,5.71,0.53,51933],[167.33,36.31,5.71,1.4,54522],[174.15,-33.57,5.71,1.02,56620],[184.38,28.94,5.71,0.16,59923],[186.34,-35.19,5.71,-0.07,60610],[192.23,14.12,5.71,0.02,62541],[192.82,-60.33,5.71,0.34,62732],[208.3,17.93,5.71,0.85,67787],
  [225.45,-0.14,5.71,1.51,73536],[231.89,-64.53,5.71,1.65,75665],[236.82,14.12,5.71,0.09,77336],[272.39,3.99,5.71,0.36,88964],[275.8,-12.01,5.71,0.01,90096],[276.99,6.19,5.71,-0.03,90497],[277.98,-43.51,5.71,1.32,90842],[282.16,-65.08,5.71,0.27,92294],
  [291.55,-15.05,5.71,0.01,95557],[293.58,51.24,5.71,0.48,96258],[299.01,16.63,5.71,0.9,98085],[304.9,62.26,5.71,-0.04,100221],[321.3,-9.75,5.71,0.21,105761],[328.54,-4.28,5.71,1.19,108102],[6.28,53.05,5.72,-0.06,1982],[7.51,-3.96,5.72,1.55,2353],
  [10.44,-56.5,5.72,0.13,3277],[33.26,15.28,5.72,1.55,10328],[38.91,37.31,5.72,1.39,12072],[40.31,-0.7,5.72,0.51,12530],[49.67,-18.56,5.72,0.38,15411],[52.09,33.81,5.72,0.05,16168],[56.32,-47.36,5.72,0.96,17534],[64.28,57.86,5.72,1.11,19983],
  [65.51,14.08,5.72,0.32,20400],[67,21.62,5.72,0.27,20842],[71.27,-21.28,5.72,1.48,22086],[86.8,14.49,5.72,0.08,27316],[91.54,-66.04,5.72,-0.02,28909],[92.64,-27.15,5.72,1.07,29294],[99.31,-36.99,5.72,-0.11,31637],[102.42,32.61,5.72,1.3,32740],
  [108.69,-46.85,5.72,-0.11,35029],[128.87,-7.98,5.72,0,42146],[133.34,61.96,5.72,0.31,43644],[134.21,45.63,5.72,1.13,43923],[137.99,-19.75,5.72,0.98,45158],[142.12,8.19,5.72,1.05,46457],[145.56,69.24,5.72,1.13,47594],[147.67,-46.93,5.72,1.09,48287],
  [148.57,-45.28,5.72,-0.11,48561],[182.51,5.81,5.72,0.35,59309],[183.79,70.2,5.72,1.18,59746],[204.25,24.61,5.72,1.59,66417],[214.16,-66.59,5.72,-0.09,69763],[220.94,40.46,5.72,1.4,72012],[224.3,16.39,5.72,0.95,73166],[224.37,-21.42,5.72,1.02,73184],
  [230.66,63.34,5.72,1.32,75260],[230.97,-12.37,5.72,1.04,75352],[241.82,-36.76,5.72,0.3,78970],[243.87,18.81,5.72,1.13,79666],[261.99,-52.3,5.72,1.17,85470],[263.28,41.24,5.72,1.09,85888],[270.48,-22.78,5.72,-0.03,88298],[271.46,32.23,5.72,1.18,88636],
  [291.34,-13.9,5.72,1.37,95485],[333.68,42.95,5.72,0.01,109831],[338.42,56.62,5.72,0.97,111362],[340.22,14.55,5.72,0.72,111974],[343.8,-4.99,5.72,0.88,113184],[344.2,-47.97,5.72,0.23,113307],[359.39,-82.17,5.72,1.06,118114],[13.41,-62.87,5.73,1.57,4200],
  [41.36,-63.7,5.73,0.93,12871],[66.12,34.13,5.73,-0.05,20579],[70.33,28.62,5.73,0.02,21819],[80.85,-39.68,5.73,1.63,25194],[85.84,-18.56,5.73,-0.01,26966],[98.16,-32.03,5.73,-0.18,31190],[105.07,16.08,5.73,1.64,33715],[114.93,-38.14,5.73,-0.12,37322],
  [122.61,25.51,5.73,0.83,40023],[124.82,62.51,5.73,0.89,40772],[137.27,-18.33,5.73,0,44923],[144.26,16.44,5.73,1.22,47189],[155.54,41.23,5.73,0.53,50786],[163.74,34.03,5.73,1.03,53377],[171.49,55.85,5.73,0.99,55797],[175.39,31.75,5.73,0.44,57029],
  [177.42,34.93,5.73,0.47,57670],[185.55,-68.31,5.73,1.04,60329],[204.2,-26.5,5.73,0.22,66400],[205.17,19.96,5.73,0.02,66727],[207.95,-69.4,5.73,1.7,67664],[238.88,42.57,5.73,-0.1,77986],[240.88,76.79,5.73,0.05,78661],[252.66,29.81,5.73,1.63,82422],
  [256.1,-57.71,5.73,-0.1,83535],[265.84,24.33,5.73,0.68,86731],[281.2,37.59,5.73,0.28,91973],[285.82,-38.25,5.73,0.33,93552],[291.86,52.32,5.73,0,95656],[300.88,16.03,5.73,-0.09,98754],[300.91,29.9,5.73,0.75,98767],[303.82,-27.03,5.73,0.88,99825],
  [306.76,49.38,5.73,0.34,100859],[318.94,-53.26,5.73,0.19,104978],[324.05,-26.17,5.73,0.23,106654],[325.6,41.08,5.73,0.06,107162],[338.97,39.63,5.73,-0.16,111546],[343.94,36.35,5.73,-0.05,113222],[356.05,-64.4,5.73,1.39,117088],[4.24,61.53,5.74,0.9,1354],
  [12.1,5.28,5.74,0.89,3765],[38.68,-7.86,5.74,1.39,12002],[39.04,-30.04,5.74,1.02,12122],[40.59,20.01,5.74,-0.02,12640],[47.4,29.08,5.74,0.12,14677],[52,-11.29,5.74,1.1,16142],[55.68,59.97,5.74,1.74,17342],[66.94,-62.52,5.74,1,20825],
  [75.69,-22.8,5.74,1.19,23474],[84.15,54.43,5.74,1.67,26344],[91.74,-21.81,5.74,1.58,28984],[97.16,-32.37,5.74,-0.16,30840],[102.6,-31.71,5.74,0.09,32810],[103.83,25.38,5.74,0.57,33277],[106.96,7.47,5.74,1.18,34387],[110.32,45.23,5.74,0.34,35643],
  [119.08,-60.53,5.74,1.55,38783],[126.4,2.1,5.74,1.53,41299],[131.22,-37.15,5.74,-0.14,42923],[136,54.28,5.74,0.03,44504],[140.6,-46.05,5.74,0.9,45962],[143.09,-19.4,5.74,0.14,46813],[154.51,65.11,5.74,0.16,50448],[160.45,68.44,5.74,1.32,52338],
  [160.96,-64.25,5.74,0.01,52487],[168.38,-59.62,5.74,-0.11,54829],[172.42,15.41,5.74,1.37,56080],[188.15,-13.86,5.74,0.38,61212],[201.74,78.64,5.74,0.77,65595],[205,-49.95,5.74,1.5,66666],[208.7,-67.65,5.74,1.49,67942],[218.13,55.4,5.74,1.53,71111],
  [218.67,49.37,5.74,1.56,71280],[219.18,-40.21,5.74,-0.11,71453],[219.55,43.64,5.74,1.48,71568],[221.62,-47.44,5.74,0.07,72250],[229.15,-60.9,5.74,-0.06,74750],[232.73,64.21,5.74,0.98,75974],[237.78,-55.06,5.74,0.02,77645],[239.74,-65.04,5.74,-0.07,78279],
  [242.91,23.49,5.74,1.52,79349],[250.43,1.18,5.74,0.34,81734],[251.59,-58.5,5.74,-0.1,82110],[255.04,-24.99,5.74,0.41,83196],[259.9,80.14,5.74,1.5,84769],[264.54,-10.93,5.74,1.23,86313],[269.73,-36.86,5.74,0.92,88038],[270.04,80,5.74,0.52,88136],
  [271.56,-4.75,5.74,0.97,88684],[277.49,-57.52,5.74,0.99,90664],[278.41,-14.85,5.74,0.04,90991],[279.39,62.53,5.74,-0.04,91315],[299.67,-69.16,5.74,0.22,98332],[324.74,57.49,5.74,0.2,106886],[328.72,56.61,5.74,0.66,108165],[331.87,19.48,5.74,0.33,109209],
  [356.17,-78.79,5.74,1.11,117125],[356.82,-11.91,5.74,1.07,117314],[23.43,-7.03,5.75,0.64,7276],[25.44,-11.32,5.75,0.44,7916],[34.5,57.9,5.75,1.18,10718],[45.29,-7.66,5.75,1.04,14060],[62.75,33.59,5.75,1.41,19525],[74.03,52.87,5.75,0.11,22936],
  [78.62,-35.98,5.75,1.01,24426],[83.28,-35.14,5.75,1.09,26019],[92.43,23.11,5.75,0.19,29225],[97.14,30.49,5.75,0.78,30827],[100.12,78,5.75,1.49,31940],[102.08,-1.32,5.75,0.29,32617],[102.32,-2.27,5.75,-0.1,32698],[103.21,8.38,5.75,0.27,33024],
  [106.84,-23.84,5.75,-0.12,34360],[107.85,26.86,5.75,0.13,34722],[108.99,27.9,5.75,1.61,35152],[112.34,-10.33,5.75,1.62,36396],[127,-35.11,5.75,-0.15,41515],[133.8,-18.24,5.75,1.33,43798],[142.69,-31.89,5.75,0.07,46657],[149.9,29.65,5.75,1.06,48982],
  [168.41,-53.23,5.75,1.31,54840],[182.22,-44.33,5.75,0.24,59229],[193.34,-60.33,5.75,0.3,62894],[193.74,47.2,5.75,1.45,63024],[201.28,23.85,5.75,0.09,65466],[227.05,-40.58,5.75,-0.11,74066],[227.58,-26.33,5.75,1.05,74239],[228.58,-70.08,5.75,3.27,74582],
  [241.9,-12.75,5.75,0.02,79005],[246.11,55.21,5.75,0,80375],[261.13,16.3,5.75,0.07,85185],[266,53.8,5.75,0.02,86782],[297.18,11.82,5.75,0.55,97473],[300.1,-66.95,5.75,1.03,98478],[310.35,-31.6,5.75,1.55,102092],[310.65,82.53,5.75,0,102208],
  [317.14,-63.93,5.75,1.18,104364],[317.56,53.56,5.75,-0.11,104516],[319.87,49.51,5.75,-0.12,105282],[322.03,32.23,5.75,0.33,106003],[331.3,26.67,5.75,1.25,109023],[334.28,-5.39,5.75,0.88,110023],[334.55,62.8,5.75,1.26,110103],[351.06,-51.89,5.75,1.61,115537],
  [351.78,42.91,5.75,-0.01,115755],[24.95,-56.2,5.76,0.88,7751],[28.96,23.58,5.76,1.19,8993],[40.76,55.11,5.76,-0.11,12692],[43.95,18.33,5.76,1.45,13654],[52.48,-42.63,5.76,0.21,16285],[53.15,9.37,5.76,-0.07,16511],[56.48,24.55,5.76,-0.04,17579],
  [58.41,48.65,5.76,1.04,18212],[65.17,6.13,5.76,0.91,20268],[68.16,-3.21,5.76,-0.12,21192],[72.14,-16.33,5.76,0.54,22325],[83.81,-33.08,5.76,1.12,26219],[93.01,19.79,5.76,-0.07,29433],[94.92,-34.4,5.76,-0.08,30069],[96.43,-48.18,5.76,-0.06,30591],
  [97.16,-17.47,5.76,1.12,30836],[99.6,28.98,5.76,0,31737],[114.95,-38.26,5.76,-0.07,37329],[118.2,-5.43,5.76,0.41,38474],[128.68,36.42,5.76,0.05,42090],[137.3,-12.36,5.76,0.94,44936],[157.99,-45.07,5.76,-0.19,51561],[173.59,3.06,5.76,0.48,56445],
  [188.68,-44.67,5.76,0.68,61379],[192.32,27.55,5.76,0.05,62576],[198.14,11.56,5.76,1.5,64445],[200.24,-46.88,5.76,1.11,65144],[201.14,-5.16,5.76,0.42,65420],[209.66,21.7,5.76,0,68276],[221.99,-26.65,5.76,-0.01,72378],[222.33,46.12,5.76,0.48,72487],
  [227.37,-67.08,5.76,0.68,74184],[234.57,46.8,5.76,0.35,76568],[239.02,-60.48,5.76,0.09,78045],[245.11,-55.14,5.76,0.97,80054],[247.81,22.2,5.76,1.61,80898],[255.58,25.51,5.76,1.02,83367],[259.7,-44.13,5.76,-0.05,84690],[260.78,-56.53,5.76,0.99,85068],
  [261.08,-60.67,5.76,-0.07,85169],[264.38,24.31,5.76,0.11,86254],[269.17,-28.07,5.76,0.21,87836],[275.35,-18.86,5.76,0.67,89968],[277.77,16.93,5.76,0.05,90762],[279.4,-0.31,5.76,0.07,91322],[280.91,-64.55,5.76,0.97,91854],[291.6,13.02,5.76,0.46,95572],
  [293.22,-53.19,5.76,0.3,96141],[298.16,-54.97,5.76,0.92,97816],[298.53,-8.57,5.76,1.66,97928],[304.6,55.4,5.76,0.12,100097],[308.32,-80.96,5.76,1.12,101427],[315.09,-51.27,5.76,0.48,103673],[321.1,-41.01,5.76,-0.04,105696],[333.09,63.29,5.76,1.65,109620],
  [336.11,-13.53,5.76,0.97,110602],[336.66,4.39,5.76,0.52,110785],[337.91,-85.97,5.76,1.02,111196],[344.8,11.73,5.76,0.29,113503],[358.21,-9,5.76,1.17,117756],[3.73,-9.57,5.77,-0.08,1191],[6.35,1.94,5.77,0.86,2006],[17.14,58.26,5.77,-0.02,5361],
  [66.16,33.96,5.77,0.4,20591],[72.15,-5.67,5.77,0.63,22336],[82.01,17.24,5.77,1.63,25583],[82.48,1.79,5.77,-0.19,25751],[102.59,-17.08,5.77,1.44,32809],[108.28,-11.25,5.77,1.51,34888],[111.14,27.64,5.77,0.37,35941],[115.06,38.34,5.77,1.65,37369],
  [119.71,-60.82,5.77,-0.08,38994],[123,-46.64,5.77,0.63,40155],[123.56,-35.49,5.77,1.02,40344],[141.36,-61.95,5.77,0.14,46225],[143.72,72.21,5.77,0.53,47013],[153.2,4.61,5.77,1.18,50027],[160.84,4.75,5.77,1.17,52452],[168.31,-44.37,5.77,1.66,54811],
  [172.41,-24.46,5.77,0.07,56078],[183.35,-38.93,5.77,-0.14,59607],[198.88,40.86,5.77,0.2,64692],[207.95,-46.9,5.77,-0.15,67663],[210,-25.01,5.77,0.48,68390],[226.86,-49.09,5.77,0.92,74006],[233.99,54.63,5.77,0.05,76376],[249.09,-2.32,5.77,0.83,81300],
  [250.16,4.22,5.77,0,81641],[260.99,8.85,5.77,1.25,85139],[268.31,6.1,5.77,0.43,87558],[277.86,-10.8,5.77,0.38,90804],[316.63,31.18,5.77,0.55,104185],[323.24,49.98,5.77,-0.04,106393],[324.76,20.27,5.77,0.31,106897],[348.74,-41.11,5.77,1.16,114775],
  [350.22,38.18,5.77,0.47,115280],[357.36,1.08,5.77,0.17,117491],[357.84,9.31,5.77,1.66,117628],[1.08,-16.53,5.78,1.08,343],[3.33,-84.99,5.78,1.71,1074],[9.11,60.33,5.78,0.29,2876],[25.83,60.55,5.78,-0.01,8046],[27.17,32.69,5.78,0.57,8433],
  [28.22,-16.93,5.78,0.26,8778],[39.24,-34.58,5.78,0.65,12186],[41.14,15.31,5.78,-0.02,12803],[48.06,27.26,5.78,-0.11,14893],[51.12,33.54,5.78,0,15876],[57.97,34.36,5.78,-0.04,18081],[65.24,-81.58,5.78,0.36,20297],[68.01,53.91,5.78,0.12,21148],
  [69.54,16.03,5.78,0.31,21588],[71.02,-8.5,5.78,-0.08,22024],[80.43,8.43,5.78,-0.11,25041],[81.5,-19.7,5.78,0.44,25397],[86.72,9.52,5.78,0.89,27280],[92.9,48.71,5.78,0.1,29388],[93.08,32.69,5.78,1.65,29451],[96.06,-60.28,5.78,0,30463],
  [98.82,0.89,5.78,0,31446],[102.71,-0.54,5.78,0.4,32851],[105.57,15.34,5.78,1.14,33914],[106.41,9.19,5.78,1.51,34215],[108.91,7.98,5.78,1.54,35120],[112.27,-31.46,5.78,-0.18,36362],[113.65,-27.01,5.78,1.05,36848],[114.68,-36.5,5.78,-0.15,37223],
  [117.3,-60.28,5.78,0.43,38160],[117.42,-66.2,5.78,-0.04,38210],[120.34,59.05,5.78,0.42,39221],[133.45,-60.35,5.78,-0.09,43669],[137.89,-46.58,5.78,-0.22,45122],[153.37,-51.76,5.78,0.14,50078],[181.31,76.91,5.78,1.03,58952],[187.48,-56.52,5.78,1.57,60969],
  [189,-39.87,5.78,0,61498],[197.79,-42.23,5.78,0.52,64332],[221.52,15.13,5.78,1.34,72208],[223.6,-11.9,5.78,0.98,72934],[237.53,-53.21,5.78,-0.08,77562],[238.88,-60.18,5.78,0.36,77990],[239.34,-36.19,5.78,1.1,78142],[243.34,-55.54,5.78,0.37,79497],
  [253.74,-41.15,5.78,0.13,82775],[262.7,86.97,5.78,0.24,85699],[265.32,-46.92,5.78,0,86552],[267.9,-60.16,5.78,1.01,87393],[279.63,-23.5,5.78,-0.02,91405],[286.66,24.25,5.78,0.1,93845],[308.48,46.69,5.78,-0.14,101475],[313.7,-17.92,5.78,1.12,103226],
  [321.81,-21.2,5.78,1.44,105928],[327.89,19.83,5.78,-0.1,107887],[332.66,11.62,5.78,1.62,109471],[336.29,-70.43,5.78,0.4,110668],[358.69,0.11,5.78,1.47,117887],[5.19,32.91,5.79,1.6,1657],[22.93,-30.28,5.79,1.07,7118],[33.94,25.78,5.79,0.44,10540],
  [39.02,6.89,5.79,0.92,12114],[40.05,-9.45,5.79,0.52,12444],[48.95,57.14,5.79,0.64,15192],[53.4,39.9,5.79,0.14,16591],[56.5,67.2,5.79,0.35,17585],[68.39,-62.82,5.79,1.03,21253],[73.96,15.04,5.79,-0.08,22913],[74.45,23.95,5.79,1.11,23068],
  [74.54,25.05,5.79,0.02,23088],[83.69,-73.74,5.79,1.72,26169],[87.51,9.87,5.79,0.88,27549],[91.52,-29.76,5.79,0.04,28899],[94.75,-20.93,5.79,-0.15,30011],[100.27,0.5,5.79,-0.09,31992],[111.28,-13.75,5.79,0.43,35998],[111.36,-25.22,5.79,-0.1,36024],
  [111.97,-11.56,5.79,0.58,36251],[115.47,13.48,5.79,1.67,37508],[128.97,-50.97,5.79,-0.13,42177],[131.48,-79.5,5.79,1.6,43012],[133.2,-38.72,5.79,1.51,43603],[139.89,-15.83,5.79,1.29,45743],[140.43,56.7,5.79,1.51,45915],[147.8,-59.43,5.79,1.35,48339],
  [157.53,38.93,5.79,0.09,51420],[160.93,57.2,5.79,-0.04,52478],[167.47,-32.37,5.79,0.03,54561],[168.51,8.06,5.79,1.13,54863],[185.94,-38.91,5.79,-0.06,60463],[194.91,-3.81,5.79,0.2,63414],[197.3,10.02,5.79,1.02,64179],[205.04,-64.58,5.79,0.4,66681],
  [234.45,-23.14,5.79,1.07,76532],[240.83,36.63,5.79,0.59,78649],[247.06,-37.18,5.79,1.1,80672],[254.89,-69.27,5.79,-0.1,83150],[271.96,26.1,5.79,0.13,88817],[278.8,18.2,5.79,0.01,91118],[288.31,-25.91,5.79,1.39,94434],[292.25,1.95,5.79,0.09,95793],
  [298.7,37,5.79,0.77,97985],[310.14,-16.12,5.79,1,102026],[323.82,-3.98,5.79,1.11,106592],[330.46,52.88,5.79,-0.11,108758],[331.96,21.7,5.79,-0.08,109240],[336.03,-4.84,5.79,-0.03,110578],[337.29,26.76,5.79,1.25,110992],[343.42,44.75,5.79,0.28,113048],
  [346,-41.48,5.79,1.07,113902],[0.54,27.08,5.8,0.69,171],[1.28,61.31,5.8,-0.07,418],[11.44,-47.55,5.8,0.64,3583],[13.65,19.19,5.8,-0.02,4267],[17.79,37.72,5.8,-0.09,5550],[39.4,65.75,5.8,1.56,12239],[41.95,81.45,5.8,1.3,13055],
  [44.52,20.67,5.8,0.42,13834],[58.43,57.98,5.8,0.18,18217],[62.9,-20.36,5.8,0.17,19571],[77.08,-8.67,5.8,-0.06,23916],[82.35,-3.45,5.8,1.15,25708],[91.36,-35.51,5.8,0.03,28855],[103.76,-20.4,5.8,0.05,33248],[106.78,-40.89,5.8,-0.16,34339],
  [108.55,-3.9,5.8,1.59,34975],[110.72,55.28,5.8,-0.08,35785],[111.24,51.89,5.8,1.61,35984],[116.04,-36.06,5.8,0.32,37710],[119.25,15.79,5.8,1.29,38848],[125.09,20.75,5.8,1.14,40866],[128.51,-2.15,5.8,0.01,42028],[134.68,-16.13,5.8,0.52,44075],
  [135.19,-60.96,5.8,1.21,44256],[145.26,-57.26,5.8,1.08,47498],[146.54,6.71,5.8,1.64,47943],[152.38,-68.68,5.8,0.02,49764],[154.66,-56.11,5.8,0.48,50493],[162.58,-8.9,5.8,0.16,52980],[171.25,11.43,5.8,1.38,55716],[171.7,-53.16,5.8,0.52,55849],
  [174.07,27.78,5.8,0.25,56601],[184.37,53.19,5.8,1.33,59920],[221.53,-23.15,5.8,0.98,72210],[222.49,28.62,5.8,0.05,72552],[235.48,18.46,5.8,0.21,76878],[244.19,29.15,5.8,0.06,79757],[263.65,9.59,5.8,0.04,85998],[282.36,-45.81,5.8,0.89,92367],
  [300.2,-45.11,5.8,0.3,98512],[301.03,17.07,5.8,0.6,98819],[332.25,-18.52,5.8,-0.15,109332],[334.22,-9.04,5.8,1.16,110009],[339.3,75.37,5.8,1.59,111660],[343.37,-11.62,5.8,-0.08,113031],[17.58,25.46,5.81,1.47,5494],[34.98,-55.94,5.81,1.57,10871],
  [35.71,41.4,5.81,0.29,11090],[39.15,7.73,5.81,1.04,12148],[45.73,-46.97,5.81,1.3,14187],[52.72,-66.49,5.81,-0.05,16368],[57.15,-20.9,5.81,1.6,17798],[65.77,-24.89,5.81,1.51,20465],[79.56,73.27,5.81,-0.02,24732],[84.68,-40.71,5.81,-0.08,26545],
  [89.66,-44.03,5.81,1.06,28287],[101.47,-52.41,5.81,1.55,32402],[109.13,-38.32,5.81,-0.13,35202],[154.31,23.11,5.81,0.5,50384],[165,-43.81,5.81,-0.06,53762],[199.62,34.1,5.81,1.37,64927],[200.57,-52.18,5.81,0.07,65247],[204.68,-29.56,5.81,0.43,66563],
  [206.4,-26.12,5.81,0.02,67143],[238.07,55.83,5.81,0.97,77738],[265.49,72.16,5.81,0.53,86620],[274.3,-17.37,5.81,1.57,89609],[276.49,29.83,5.81,0.07,90342],[290.59,-0.25,5.81,1.09,95222],[301.56,53.17,5.81,0.45,99026],[303.37,60.64,5.81,1.48,99663],
  [320.27,7.35,5.81,1.66,105413],[346.81,-50.69,5.81,0.49,114167],[349.97,42.08,5.81,1.51,115191],[354.38,44.43,5.81,-0.06,116582],[359.87,33.72,5.81,0.54,118281],[22.81,70.26,5.82,0.49,7078],[44.52,-23.61,5.82,1.33,13835],[52.65,48.1,5.82,-0.03,16340],
  [54.2,0.59,5.82,0.89,16846],[57.4,63.3,5.82,0.19,17891],[72.87,-34.91,5.82,0.11,22573],[91.77,-34.31,5.82,-0.14,28992],[96.77,-58,5.82,1.28,30703],[97.8,-35.26,5.82,0.81,31072],[98.11,32.45,5.82,0.19,31173],[117.3,-46.86,5.82,-0.14,38159],
  [127.28,-44.16,5.82,-0.16,41621],[170.78,-56.78,5.82,0,55581],[183.75,-20.84,5.82,1.05,59728],[186.26,56.78,5.82,1.62,60584],[199.31,-43.98,5.82,0.19,64822],[201.53,72.39,5.82,1.65,65536],[209.08,-46.59,5.82,1.14,68079],[227.15,25.11,5.82,1.23,74096],
  [232.67,-16.61,5.82,1.06,75944],[233.51,-40.07,5.82,1.7,76207],[234.57,-21.02,5.82,1.08,76569],[240.21,4.43,5.82,1,78442],[261.18,-21.44,5.82,0.94,85207],[269.08,0.67,5.82,0.06,87812],[280,-7.79,5.82,1.54,91532],[281.21,-25.01,5.82,0.03,91974],
  [281.37,5.5,5.82,0.04,92027],[282.74,-9.77,5.82,0.59,92488],[285.88,1.82,5.82,0.18,93580],[292.24,24.77,5.82,1.02,95785],[305.09,17.79,5.82,1.5,100276],[339.15,-31.66,5.82,1.07,111600],[342.05,37.42,5.82,1.02,112590],[343.53,40.38,5.82,1.14,113084],
  [353.33,-77.39,5.82,0.68,116250],[10.51,66.15,5.83,1.04,3299],[16.08,61.58,5.83,0.57,5021],[27.54,22.28,5.83,0.74,8544],[42.13,18.28,5.83,1.22,13108],[84.29,26.92,5.83,-0.07,26396],[92.88,24.42,5.83,1.11,29379],[93.48,-3.74,5.83,0.91,29575],
  [93.65,-4.57,5.83,-0.15,29629],[110.61,-5.98,5.83,0.35,35749],[113.57,3.37,5.83,-0.02,36812],[120.77,-32.46,5.83,1.23,39380],[122.8,-48.46,5.83,-0.15,40077],[139.28,-14.57,5.83,1.05,45559],[139.68,-51.56,5.83,0.47,45675],[149.15,-33.42,5.83,1.2,48748],
  [172.27,61.78,5.83,0.38,56035],[178.99,56.6,5.83,1.1,58181],[192.16,60.32,5.83,0.47,62512],[208.49,-47.13,5.83,-0.05,67861],[216.8,-46.13,5.83,0.31,70663],[219.56,54.02,5.83,0.01,71573],[225.53,-28.06,5.83,0.16,73566],[246.05,6.95,5.83,0.02,80351],
  [249.05,46.61,5.83,1.04,81289],[249.61,-43.4,5.83,-0.05,81472],[261.68,48.26,5.83,0.12,85379],[262.86,-80.86,5.83,1.62,85760],[271.96,26.1,5.83,0.16,88818],[296.87,38.41,5.83,-0.09,97376],[304.53,40.73,5.83,0.07,100069],[314.11,50.73,5.83,0.34,103359],
  [315.54,56.67,5.83,-0.06,103810],[318.06,-40.27,5.83,0.45,104680],[319.55,-4.52,5.83,-0.13,105164],[330.83,11.39,5.83,-0.05,108875],[336.68,78.79,5.83,0.17,110787],[347.49,-42.86,5.83,0.48,114382],[2.58,-5.25,5.84,0.97,840],[2.68,-12.58,5.84,1,873],
  [20.88,-30.95,5.84,1.61,6502],[29.43,27.8,5.84,1.58,9132],[32.29,-43.52,5.84,1.2,10035],[38.22,34.54,5.84,1.08,11840],[39.58,-30.19,5.84,0.48,12288],[45.48,-9.96,5.84,1.09,14110],[49.36,-47.75,5.84,1.23,15305],[62.51,86.63,5.84,0.39,19454],
  [72.33,32.59,5.84,0.25,22407],[74.71,-82.47,5.84,0.93,23148],[76.98,21.7,5.84,0.17,23883],[107.92,-20.88,5.84,-0.04,34758],[108.67,24.89,5.84,1.55,35025],[113.29,-24.71,5.84,0.16,36721],[154.17,25.37,5.84,1.21,50336],[159.78,37.91,5.84,0.6,52139],
  [174.09,-61.05,5.84,-0.1,56606],[190.35,-46.15,5.84,1.48,61916],[194.07,54.1,5.84,0.2,63143],[198.57,-78.45,5.84,1.04,64587],[198.68,-48.96,5.84,1.06,64623],[214.37,15.26,5.84,1.68,69829],[217.82,-67.72,5.84,1.01,71002],[228.47,-26.19,5.84,1.14,74539],
  [234.64,50.42,5.84,0.85,76594],[239.42,-20.98,5.84,0.01,78168],[250.44,-33.15,5.84,0.65,81741],[253.61,-42.48,5.84,0.63,82716],[263.28,-41.17,5.84,0.04,85889],[268.08,-34.42,5.84,1.13,87472],[271.53,-8.32,5.84,0.18,88670],[279.81,-47.91,5.84,0.23,91461],
  [283.7,48.86,5.84,0.45,92822],[290.46,-18.31,5.84,1.06,95188],[291.62,19.89,5.84,1.56,95582],[292.09,2.93,5.84,0,95732],[303.11,-12.62,5.84,0.48,99572],[322.25,22.18,5.84,1.37,106062],[328.88,65.32,5.84,-0.04,108226],[339.72,19.52,5.84,0.92,111810],
  [341.54,44.55,5.84,0.36,112417],[40.75,53.53,5.85,1.13,12686],[59.72,-5.47,5.85,1,18606],[65.18,-7.59,5.85,-0.12,20271],[69.57,20.68,5.85,-0.02,21604],[104.13,46.27,5.85,-0.08,33377],[108.11,24.13,5.85,0.4,34819],[135.69,7.3,5.85,1.1,44406],
  [138.53,-44.15,5.85,-0.11,45314],[138.74,-37.6,5.85,0.83,45386],[149.11,8.93,5.85,1.13,48734],[162.35,-59.32,5.85,0.01,52922],[162.43,-9.85,5.85,1.07,52948],[177.92,-30.83,5.85,0.55,57841],[183.36,10.26,5.85,0.26,59608],[205.37,64.82,5.85,0.07,66798],
  [223.66,-33.3,5.85,1.43,72959],[227.16,-42.87,5.85,-0.12,74100],[234.38,54.51,5.85,1.1,76509],[236.91,55.38,5.85,0.25,77370],[279.72,-21.05,5.85,0.67,91438],[288.02,49.86,5.85,0.67,94336],[290.99,43.39,5.85,0.92,95352],[339.25,-40.59,5.85,0.06,111643],
  [345.18,3.01,5.85,1.34,113622],[348.36,11.07,5.85,1,114641],[358.13,-14.25,5.85,1.25,117722],[4.29,47.95,5.86,-0.08,1372],[12.04,72.67,5.86,1.01,3750],[27.05,16.96,5.86,-0.04,8387],[33.25,-21,5.86,1.01,10326],[42.92,46.84,5.86,0.9,13339],
  [54.62,-7.39,5.86,0.98,16989],[65.36,-0.1,5.86,1.32,20341],[70.84,49.97,5.86,0.01,21972],[75.69,-4.21,5.86,1.21,23475],[81.77,-40.94,5.86,0.24,25488],[82.9,-45.93,5.86,1.35,25887],[93.62,17.91,5.86,0.25,29616],[97.7,58.16,5.86,0.93,31039],
  [105.64,16.67,5.86,1.66,33937],[109.52,-43.99,5.86,-0.12,35347],[112.36,-7.55,5.86,0.49,36399],[118.88,8.86,5.86,0.37,38712],[123.6,-45.83,5.86,-0.18,40357],[132.51,-29.46,5.86,0.95,43370],[139.36,-74.73,5.86,-0.02,45585],[142.59,-15.58,5.86,1.19,46618],
  [142.89,-35.71,5.86,1.29,46736],[149.59,72.88,5.86,1.16,48893],[152.8,37.4,5.86,1.28,49893],[165.05,-14.08,5.86,1.5,53778],[188.78,21.88,5.86,1.24,61420],[189.76,-30.42,5.86,1.21,61720],[214.66,-18.72,5.86,0.01,69929],[218.37,-52.68,5.86,1.09,71182],
  [218.38,-55,5.86,0.48,71184],[222.57,23.91,5.86,0.58,72567],[236.01,2.52,5.86,0.68,77052],[237.49,-48.91,5.86,0.07,77541],[242.18,-23.69,5.86,0.02,79098],[242.82,-41.12,5.86,0.27,79320],[251.83,42.24,5.86,1.5,82172],[253.36,-20.42,5.86,0.69,82621],
  [260.73,-58.01,5.86,1.08,85049],[269.9,-4.82,5.86,1.56,88101],[272.77,-41.36,5.86,0.3,89099],[272.82,-75.89,5.86,1.25,89115],[273.14,-73.67,5.86,0.46,89234],[287.49,-41.89,5.86,-0.08,94157],[295.94,41.77,5.86,1.6,97081],[304.51,-21.81,5.86,1,100062],
  [306.36,-28.66,5.86,1.1,100738],[312.32,-25.78,5.86,-0.07,102772],[343.26,16.84,5.86,1.13,112997],[353.75,71.64,5.86,1.68,116380],[357.42,36.43,5.86,0.81,117503],[0.65,66.1,5.87,1.07,207],[19.05,71.74,5.87,2.04,5926],[19.95,-0.51,5.87,0.64,6226],
  [30.74,-15.31,5.87,0.97,9572],[66.87,11.21,5.87,0.05,20804],[84.5,7.54,5.87,-0.06,26487],[87.47,-22.97,5.87,0.06,27533],[88.88,-4.62,5.87,1.17,28011],[96.66,-1.51,5.87,0.07,30666],[99.41,56.86,5.87,0.01,31665],[102.46,16.2,5.87,-0.14,32753],
  [109.51,40.88,5.87,0.18,35341],[110.27,-25.89,5.87,1.6,35626],[112.5,-52.65,5.87,1.01,36444],[116.54,-37.93,5.87,-0.11,37915],[120.21,-54.15,5.87,-0.13,39184],[120.23,25.39,5.87,1.02,39191],[142.68,33.66,5.87,1.03,46652],[162.06,-31.69,5.87,0.03,52841],
  [171.39,-37.75,5.87,1.5,55763],[191.69,-33.32,5.87,1.33,62360],[192.54,37.52,5.87,0.17,62641],[208.43,-53.37,5.87,0.01,67836],[214.75,-25.82,5.87,0.52,69965],[216.78,-65.82,5.87,1.5,70657],[238.66,-25.24,5.87,-0.06,77909],[258.32,-67.2,5.87,1.07,84248],
  [264.29,72.46,5.87,1.02,86219],[266.18,-42.73,5.87,0.16,86847],[277.4,23.87,5.87,-0.1,90637],[299.95,-9.96,5.87,0.6,98416],[304,45.58,5.87,0.45,99889],[305.93,37.48,5.87,-0.17,100574],[312.67,-12.54,5.87,1.08,102891],[320.27,-4.56,5.87,0.91,105412],
  [333.41,28.61,5.87,1.17,109730],[4.66,31.52,5.88,-0.01,1493],[7.86,33.58,5.88,1.13,2475],[9.84,21.25,5.88,0.85,3093],[13.93,-7.35,5.88,1.52,4346],[24.48,-82.97,5.88,0.62,7601],[36.5,-15.34,5.88,0.12,11348],[37.63,25.24,5.88,0.41,11670],
  [45.41,-28.09,5.88,0.79,14086],[61.51,68.68,5.88,1.54,19129],[64.42,-63.26,5.88,-0.06,20020],[68.66,28.96,5.88,-0.05,21323],[77.94,1.04,5.88,0.66,24203],[85.56,-22.37,5.88,0.08,26865],[91.36,-10.24,5.88,0.37,28854],[93.79,-20.27,5.88,1.32,29679],
  [94.29,-37.25,5.88,0.14,29852],[96.32,-0.95,5.88,0.56,30545],[97.51,46.69,5.88,1.45,30972],[98.08,4.86,5.88,1,31159],[100.13,71.75,5.88,1.22,31946],[100.91,3.93,5.88,-0.05,32226],[104.23,46.71,5.88,1.09,33415],[123.46,56.45,5.88,1.02,40305],
  [125.71,-26.35,5.88,0.38,41074],[128.23,38.02,5.88,1.11,41935],[134.48,-48.57,5.88,1.06,44024],[142.6,-58.36,5.88,1.68,46620],[155.26,68.75,5.88,0.24,50685],[164.88,-16.35,5.88,1.6,53723],[169.17,49.48,5.88,1.1,55086],[188.04,-73,5.88,1.08,61181],
  [189.2,-5.83,5.88,0.07,61558],[191.83,62.78,5.88,0.22,62402],[200.83,-4.92,5.88,1.43,65323],[201.57,46.03,5.88,0.99,65550],[206.56,41.09,5.88,0.21,67194],[218.88,-41.52,5.88,-0.08,71353],[224.72,-11.14,5.88,1.27,73310],[225.3,-38.06,5.88,1.25,73493],
  [227.79,-84.79,5.88,-0.03,74296],[229.61,-0.46,5.88,1.51,74901],[254.99,-25.09,5.88,1.61,83176],[268.06,-34.8,5.88,-0.11,87460],[278.19,23.62,5.88,1.49,90915],[278.23,-73.97,5.88,0.99,90930],[287.11,52.43,5.88,1.09,94013],[288.85,30.53,5.88,1.67,94630],
  [298.05,-19.05,5.88,0.98,97783],[300.44,24.8,5.88,-0.13,98609],[316.6,71.43,5.88,0.39,104171],[325.77,-14.4,5.88,0.26,107232],[334.11,57.22,5.88,0.95,109972],[338.11,39.78,5.88,0.17,111259],[338.51,-1.57,5.88,0.98,111394],[340.09,-30.66,5.88,1.3,111934],
  [347.44,-28.09,5.88,1.31,114366],[5.1,30.94,5.89,-0.1,1630],[9.2,15.23,5.89,-0.15,2903],[10.11,-59.45,5.89,0.56,3170],[28.98,37.28,5.89,1.6,9001],[29.9,21.06,5.89,1.03,9307],[30.04,3.1,5.89,0.61,9353],[35.52,-17.66,5.89,1.23,11033],
  [36.65,-20.04,5.89,1.25,11381],[37.2,29.93,5.89,0.59,11548],[42.19,25.19,5.89,-0.03,13121],[44.92,41.03,5.89,1.45,13949],[46.83,64.06,5.89,-0.02,14502],[60.2,18.19,5.89,0.32,18735],[62,17.34,5.89,1.5,19284],[77.83,-2.49,5.89,0.46,24162],
  [89.21,11.52,5.89,1.11,28139],[89.6,1.84,5.89,0.22,28271],[114.14,5.86,5.89,0.6,37031],[116.14,-37.94,5.89,-0.11,37752],[117.6,-50.51,5.89,1.09,38267],[125.11,57.74,5.89,0.42,40875],[125.73,-52.12,5.89,0.02,41081],[127.44,67.3,5.89,0.97,41676],
  [128.43,4.76,5.89,1.07,42008],[131.73,12.11,5.89,0.12,43121],[135.29,-68.68,5.89,1.63,44283],[135.35,32.25,5.89,0.09,44307],[155.78,33.91,5.89,0.15,50860],[159.51,-57.26,5.89,-0.13,52043],[167.41,43.21,5.89,1.56,54537],[173.08,-66.96,5.89,1.14,56287],
  [178.75,-63.28,5.89,0.21,58103],[180.66,-69.19,5.89,-0.08,58720],[181.07,21.46,5.89,0.25,58858],[193.45,-60.38,5.89,0.2,62931],[193.74,-44.15,5.89,0.63,63033],[200.54,5.15,5.89,0.11,65241],[207.79,34.66,5.89,1.64,67605],[213.42,-0.85,5.89,0.49,69493],
  [222.16,-36.63,5.89,1.37,72432],[231.56,-68.31,5.89,1,75565],[237.14,28.16,5.89,0.61,77442],[242.95,42.37,5.89,1.46,79357],[245.62,-43.91,5.89,1.12,80212],[250.35,-68.3,5.89,-0.08,81710],[259.13,1.21,5.89,0.02,84500],[264.36,-50.06,5.89,1.11,86248],
  [270.97,-24.36,5.89,0.03,88469],[281.62,-0.96,5.89,0.13,92117],[282.22,19.33,5.89,0.02,92312],[284.51,38.27,5.89,-0.09,93104],[285.87,-68.76,5.89,0.55,93574],[292.84,26.62,5.89,0.92,96016],[293.54,-40.03,5.89,0.11,96234],[294.67,54.97,5.89,0.48,96620],
  [296.42,7.61,5.89,0.18,97229],[307.36,56.07,5.89,-0.05,101084],[309.58,-81.29,5.89,1.69,101843],[314.42,-16.03,5.89,0.18,103460],[319.84,38.24,5.89,0.51,105269],[342.76,85.37,5.89,1.34,112833],[348.65,74.23,5.89,-0.01,114745],[355.29,-11.68,5.89,0.98,116853],
  [355.49,7.25,5.89,0.1,116918],[1.06,62.29,5.9,0.27,330],[10.18,-4.35,5.9,1.09,3193],[11.05,-38.42,5.9,1.14,3456],[12.31,-24.14,5.9,0.94,3834],[23.57,37.24,5.9,-0.07,7321],[23.7,18.46,5.9,1.54,7359],[35.73,-51.09,5.9,0.21,11102],
  [61.33,22.01,5.9,0.62,19076],[67.1,14.74,5.9,0.33,20873],[78.2,-6.06,5.9,0.96,24294],[88.75,31.7,5.9,0.14,27973],[89.84,49.92,5.9,1.19,28343],[91.26,42.98,5.9,0.36,28823],[104.11,9.96,5.9,-0.08,33372],[108.56,-9.95,5.9,1.53,34982],
  [109.84,2.74,5.9,1.07,35476],[111.68,-34.14,5.9,-0.15,36143],[113.02,-8.88,5.9,0.54,36640],[116.8,-22.52,5.9,-0.18,37995],[120.41,-37.28,5.9,0.15,39251],[130.27,-48.92,5.9,-0.19,42614],[134.13,40.2,5.9,0.38,43894],[142.13,-66.7,5.9,0.01,46460],
  [145.4,31.28,5.9,1.58,47544],[148.43,5.96,5.9,1.66,48519],[157.96,32.38,5.9,0.11,51556],[164.28,-50.76,5.9,0.17,53530],[169.73,1.65,5.9,1.04,55249],[177.16,14.28,5.9,0.3,57606],[184.67,-0.79,5.9,0.17,60030],[198.35,-50.7,5.9,-0.01,64515],
  [209.12,1.05,5.9,0.22,68092],[219.56,18.3,5.9,1.1,71571],[221.77,-38.29,5.9,1.34,72296],[224.06,14.45,5.9,-0.03,73087],[228.02,18.98,5.9,1.41,74386],[231.96,60.67,5.9,1.44,75696],[241.53,-23.61,5.9,-0.07,78877],[261.8,-50.63,5.9,0.06,85409],
  [276.96,-29.82,5.9,0.52,90485],[296.08,69.34,5.9,0.07,97122],[300.25,8.56,5.9,1.53,98526],[307.33,36.45,5.9,0.41,101067],[347.54,-40.59,5.9,1.57,114407],[27.11,3.69,5.91,0.97,8404],[33.63,-41.17,5.91,0.97,10440],[38.28,-34.65,5.91,1.06,11867],
  [39.24,38.73,5.91,0.5,12181],[45.48,26.46,5.91,0.14,14109],[49.98,27.07,5.91,0.86,15514],[53.17,35.46,5.91,-0.08,16518],[56.54,6.8,5.91,0.99,17595],[56.61,-29.34,5.91,0.11,17618],[57.16,0.23,5.91,1.22,17805],[65.47,56.51,5.91,0.11,20380],
  [65.59,20.82,5.91,1.66,20417],[69.1,64.26,5.91,-0.01,21452],[75.46,0.72,5.91,1.27,23408],[93.79,13.85,5.91,-0.23,29678],[104.25,33.68,5.91,0.88,33421],[108.05,-25.94,5.91,-0.17,34798],[109.95,7.14,5.91,0.54,35509],[122.52,58.25,5.91,1.37,39995],
  [128.96,6.62,5.91,0.53,42172],[129.82,52.71,5.91,1.17,42452],[142.2,-62.27,5.91,1.1,46482],[142.88,-31.87,5.91,0.26,46734],[152.53,-8.41,5.91,0.03,49812],[153.44,-40.35,5.91,1.2,50103],[158.14,-44.62,5.91,0.92,51610],[163.38,69.85,5.91,1.01,53257],
  [163.93,0.74,5.91,0.43,53423],[164.01,6.19,5.91,1.26,53449],[183.09,-62.95,5.91,0.25,59517],[185.49,-56.37,5.91,1.53,60308],[190.91,-1.58,5.91,0.85,62103],[193.27,-54.95,5.91,1.31,62861],[197.45,16.85,5.91,1.45,64226],[197.51,38.5,5.91,0.29,64246],
  [198.2,-66.23,5.91,0.05,64466],[198.55,-58.68,5.91,1.08,64580],[204.35,-46.43,5.91,-0.11,66454],[205.66,78.06,5.91,1,66903],[208.29,28.65,5.91,0.2,67782],[218.14,22.26,5.91,0.39,71115],[222.19,-66.59,5.91,-0.11,72438],[223.15,-63.81,5.91,0.66,72773],
  [224.85,4.57,5.91,1.62,73350],[225.36,60.2,5.91,0.11,73507],[241.15,-37.86,5.91,0.41,78747],[243.59,-33.01,5.91,1.02,79596],[252.39,13.26,5.91,0.02,82350],[253.5,-57.91,5.91,1.59,82672],[255.91,13.61,5.91,0.01,83478],[255.96,-38.15,5.91,0.41,83491],
  [259.74,-34.99,5.91,1.08,84709],[260.73,-37.22,5.91,1.08,85048],[268.15,1.31,5.91,1.57,87491],[281.68,52.99,5.91,-0.1,92133],[284,-23.17,5.91,-0.02,92931],[284.7,13.91,5.91,0.25,93179],[288.66,-45.19,5.91,0.9,94556],[290.07,57.65,5.91,1.63,95038],
  [291.27,-29.31,5.91,1.28,95456],[297.56,-47.56,5.91,1.68,97598],[298.03,47.93,5.91,-0.17,97774],[303,26.48,5.91,-0.11,99531],[304.38,66.85,5.91,0.6,100017],[309.65,23.68,5.91,0.95,101870],[311.09,56.49,5.91,1.64,102358],[311.54,-21.51,5.91,0.07,102487],
  [316.37,78.13,5.91,-0.06,104105],[342.59,41.95,5.91,0.06,112778],[343.76,37.08,5.91,0.4,113174],[347.61,43.54,5.91,0.45,114430],[353.54,-1.25,5.91,0.3,116323],[12.07,7.3,5.92,1.1,3760],[15.9,61.07,5.92,0.51,4962],[21.09,-6.91,5.92,0.41,6564],
  [21.27,-64.37,5.92,1.56,6631],[22.6,-26.21,5.92,1.33,7016],[27.72,11.04,5.92,0.3,8588],[42.56,-35.84,5.92,0.9,13225],[47.93,81.47,5.92,0.15,14844],[48.11,-44.42,5.92,0.44,14913],[75.6,-31.77,5.92,1.17,23446],[81.7,34.39,5.92,0.14,25471],
  [83.52,-1.47,5.92,1.54,26108],[88.74,19.75,5.92,-0.14,27965],[97.55,-10.08,5.92,1.37,30986],[97.69,-27.77,5.92,-0.16,31037],[101.35,-31.79,5.92,0.49,32366],[101.64,8.59,5.92,-0.17,32463],[115.06,-19.66,5.92,1.16,37364],[125.13,24.02,5.92,-0.04,40881],
  [125.73,-7.54,5.92,1.64,41080],[128.41,-38.85,5.92,-0.11,42001],[129.27,9.66,5.92,0.08,42265],[133.16,-48.36,5.92,-0.15,43589],[138.39,-47.34,5.92,-0.05,45270],[143.36,-22.86,5.92,0.02,46897],[162.17,-1.96,5.92,1.61,52863],[192.28,83.42,5.92,0.02,62561],
  [197.96,-69.94,5.92,0.42,64390],[203.67,-13.21,5.92,0.02,66247],[205.6,82.75,5.92,0.99,66878],[206.58,38.5,5.92,0.95,67210],[206.87,-50.25,5.92,0.28,67292],[209.82,-50.37,5.92,0.96,68333],[225.05,-77.16,5.92,1.05,73415],[248.11,60.82,5.92,0.04,80991],
  [250.4,26.92,5.92,0.4,81729],[299.84,45.77,5.92,0.19,98383],[314.11,49.2,5.92,1.05,103360],[318.93,77.01,5.92,1.53,104968],[328.8,-61.89,5.92,0.39,108195],[335.88,-7.19,5.92,1,110532],[340.49,14.52,5.92,1.11,112067],[349.17,-44.49,5.92,1.05,114921],
  [1.95,-22.51,5.93,0.14,636],[8.29,54.9,5.93,1.04,2611],[17.93,-2.25,5.93,1.4,5594],[43.39,-38.44,5.93,0.44,13473],[43.4,-22.38,5.93,1.04,13479],[45.18,10.87,5.93,1.59,14036],[48.35,48.18,5.93,0.97,15004],[49.51,-28.8,5.93,0.34,15357],
  [51.59,-27.32,5.93,0.93,16029],[52.69,6.19,5.93,0.95,16358],[58.39,-46.89,5.93,1.22,18199],[60.17,-30.49,5.93,0.04,18723],[77.44,28.03,5.93,0.31,24019],[82.61,15.36,5.93,0.1,25790],[85.27,0.34,5.93,0.31,26762],[86.63,56.12,5.93,0.16,27249],
  [88.08,-57.16,5.93,0.66,27737],[91.17,-45.08,5.93,0.49,28790],[92.39,22.19,5.93,1.63,29196],[98.82,9.99,5.93,1.51,31448],[105.88,29.34,5.93,0.6,34017],[109.39,52.13,5.93,1.26,35304],[114.2,55.76,5.93,1.12,37046],[114.47,48.77,5.93,0.22,37140],
  [115.24,23.02,5.93,1.56,37428],[116.67,65.46,5.93,1.18,37949],[138.97,72.95,5.93,0.18,45461],[150.5,-60.42,5.93,0.26,49164],[155.86,-4.07,5.93,-0.05,50885],[156.25,-58.58,5.93,0.32,50993],[163.82,-60.52,5.93,1.07,53394],[171.79,-12.36,5.93,0.49,55874],
  [178.92,-28.48,5.93,1.5,58158],[194.13,-72.19,5.93,1.12,63165],[195.77,-71.48,5.93,0,63688],[210.86,-56.21,5.93,1.21,68670],[214.85,-37,5.93,0.08,69995],[220.18,13.53,5.93,0.24,71759],[234.12,16.12,5.93,0.35,76424],[236.09,-41.82,5.93,-0.01,77086],
  [240.52,52.92,5.93,1.5,78542],[242.25,3.45,5.93,1.47,79120],[242.3,6.38,5.93,0.99,79137],[244.8,49.04,5.93,1.37,79953],[249.77,-37.22,5.93,-0.04,81523],[257.2,-30.4,5.93,0.28,83896],[259.8,-59.69,5.93,1.39,84731],[262.16,-55.17,5.93,1.11,85520],
  [266.9,-14.73,5.93,0.01,87074],[269.08,-15.81,5.93,0.02,87813],[277.99,-1,5.93,0.17,90844],[279.48,-21.4,5.93,0.19,91347],[282.44,32.81,5.93,-0.15,92398],[285.99,-51.02,5.93,1.24,93624],[286.42,-15.66,5.93,-0.01,93763],[287.94,31.28,5.93,-0.06,94311],
  [295.69,32.43,5.93,0.12,96977],[315.61,-38.53,5.93,1.11,103836],[315.95,53.29,5.93,1,103956],[321.45,36.67,5.93,0.03,105811],[332.96,16.04,5.93,0.95,109577],[340.4,41.55,5.93,1,112041],[341.02,39.47,5.93,1.49,112241],[357.56,-9.97,5.93,1.13,117541],
  [358.23,-3.16,5.93,1.07,117761],[3.43,-26.02,5.94,1.55,1096],[7.58,59.98,5.94,0,2377],[8.89,-0.51,5.94,0.44,2787],[11.24,-42.68,5.94,0.3,3521],[24.61,-36.53,5.94,1.05,7643],[27.16,37.95,5.94,0.98,8423],[27.73,-50.21,5.94,0.15,8593],
  [32.9,-1.83,5.94,0.97,10234],[42.99,68.89,5.94,0.7,13367],[50.47,49.07,5.94,0.47,15669],[62.26,13.4,5.94,0.05,19376],[66.27,-61.24,5.94,1.53,20619],[68.38,72.53,5.94,0.31,21247],[81.16,31.14,5.94,0.03,25291],[99.42,61.48,5.94,0.9,31676],
  [102.93,-36.23,5.94,0.18,32938],[106.84,34.01,5.94,1.51,34358],[108.11,-36.54,5.94,-0.14,34817],[111.73,20.26,5.94,0.34,36156],[117.31,-35.24,5.94,-0.05,38167],[125.84,18.33,5.94,0.18,41117],[127.16,14.21,5.94,0.2,41578],[139.61,35.36,5.94,0.18,45661],
  [172.63,43.17,5.94,0.52,56148],[173.2,-7.83,5.94,1.38,56318],[174.45,-67.62,5.94,1.01,56727],[185.04,-22.18,5.94,0.82,60157],[216,8.24,5.94,0.07,70384],[236.64,55.47,5.94,1.4,77272],[254.12,-52.28,5.94,-0.07,82902],[257.91,-48.87,5.94,1.79,84105],
  [261.69,34.7,5.94,-0.02,85382],[264.4,-15.57,5.94,0.36,86266],[267.89,-40.77,5.94,1.57,87390],[271.6,-36.02,5.94,0.62,88694],[307.47,-18.58,5.94,0.06,101123],[316.36,5.96,5.94,0.54,104101],[326.22,62.46,5.94,0.31,107374],[330.77,-76.12,5.94,0.4,108849],
  [340.08,53.85,5.94,0.95,111925],[345.38,-4.71,5.94,0.99,113686],[15.73,41.35,5.95,0.16,4903],[18.19,-37.86,5.95,0.28,5661],[23.98,17.43,5.95,0.26,7447],[41.21,67.82,5.95,0.14,12821],[53.61,24.46,5.95,0.12,16664],[57.28,43.96,5.95,0.28,17846],
  [64.33,-6.47,5.95,1.08,19996],[65.06,41.81,5.95,0.96,20241],[67.16,-19.46,5.95,1.22,20892],[67.67,-35.65,5.95,1,21042],[75.08,39.39,5.95,0.42,23261],[86.65,1.17,5.95,0.77,27253],[88.03,-9.04,5.95,0.1,27713],[89.06,-22.84,5.95,1.11,28085],
  [99.19,-13.32,5.95,1.56,31599],[105.1,-8.41,5.95,-0.07,33729],[108.74,-41.43,5.95,-0.15,35054],[108.93,-10.58,5.95,1.17,35127],[112.21,-31.85,5.95,-0.16,36345],[112.63,-54.4,5.95,1.59,36496],[115.4,3.62,5.95,-0.03,37478],[124.6,-12.63,5.95,0.75,40693],
  [126.47,-64.6,5.95,0.97,41321],[128.87,-26.84,5.95,0.39,42147],[134.14,-16.71,5.95,1.54,43899],[137.2,26.63,5.95,0.65,44892],[137.21,33.88,5.95,0.59,44897],[143.23,-13.52,5.95,1.5,46859],[147.37,-37.19,5.95,1.25,48191],[148.46,-51.15,5.95,-0.15,48527],
  [154.13,23.5,5.95,0.66,50319],[161.27,67.41,5.95,2.38,52577],[162.77,-3.09,5.95,1.48,53035],[163.62,-61.83,5.95,1.74,53334],[165.9,0,5.95,1.22,54049],[173.68,16.8,5.95,-0.16,56473],[175.18,-53.97,5.95,1.67,56970],[179.82,33.17,5.95,1.15,58460],
  [181.24,-60.97,5.95,1.69,58921],[181.6,-65.71,5.95,0.61,59050],[182.42,1.9,5.95,1.12,59285],[186.3,-11.61,5.95,0.04,60595],[191.25,39.28,5.95,0.56,62207],[197.44,-10.33,5.95,1.49,64224],[208.91,-82.67,5.95,1.41,68009],[234.99,-59.91,5.95,0.51,76716],
  [235.48,-76.08,5.95,-0.03,76877],[238.75,-19.38,5.95,-0.01,77939],[244.27,-67.94,5.95,0.16,79797],[253.43,-43.05,5.95,1.64,82650],[255.15,-35.93,5.95,1.16,83235],[258.24,-32.44,5.95,0.07,84226],[258.9,-38.59,5.95,0.58,84425],[269.27,0.07,5.95,0.11,87875],
  [277.33,-80.23,5.95,1.17,90606],[286.73,-48.3,5.95,-0.02,93862],[300.07,-37.7,5.95,0.99,98461],[305.69,41.03,5.95,1.63,100501],[314.67,-14.48,5.95,0.24,103545],[337.44,-27.11,5.95,0.36,111045],[353.71,-15.25,5.95,1.35,116368],[354.79,75.29,5.95,0.12,116714],
  [356.65,66.78,5.95,-0.05,117265],[357.41,28.84,5.95,0.19,117500],[359.33,-62.96,5.95,0.1,118092],[5.37,-77.43,5.96,1.4,1706],[27.74,51.93,5.96,0.42,8598],[30.95,-0.34,5.96,0.85,9631],[33.16,24.17,5.96,1.37,10296],[51.4,-69.34,5.96,0.42,15968],
  [72.21,75.94,5.96,0.28,22361],[79.71,-18.13,5.96,0.57,24786],[84.66,-6.57,5.96,-0.22,26535],[87.55,4.42,5.96,1.36,27560],[88.1,19.87,5.96,0.55,27747],[104.74,3.6,5.96,1.06,33603],[105.61,17.76,5.96,1.52,33929],[105.82,9.14,5.96,0.13,34002],
  [106.81,-51.97,5.96,1,34349],[108.84,-52.5,5.96,1.1,35084],[121.18,-50.59,5.96,1.21,39527],[121.58,22.64,5.96,1.65,39659],[125.3,-57.97,5.96,-0.09,40932],[126.48,-14.93,5.96,0.17,41328],[129.58,32.8,5.96,1.11,42365],[133.05,45.31,5.96,1.23,43553],
  [133.15,28.33,5.96,0.87,43587],[139.38,46.82,5.96,0.06,45590],[144.37,-36.1,5.96,1.12,47224],[144.87,67.27,5.96,1.53,47401],[159.75,-58.82,5.96,1.69,52127],[173.62,-32.83,5.96,0.81,56452],[187.98,-63.51,5.96,0.26,61158],[204.28,-44.14,5.96,0.94,66427],
  [205.73,-41.4,5.96,1.02,66924],[205.92,-42.07,5.96,-0.07,66984],[210.22,-66.27,5.96,0.35,68455],[212.4,-51.5,5.96,-0.05,69174],[217.46,0.83,5.96,0.16,70894],[228.97,-48.07,5.96,0.21,74696],[251.17,-53.15,5.96,1.23,81966],[273.8,-20.39,5.96,-0.02,89440],
  [273.82,68.76,5.96,1.06,89448],[285.77,-19.25,5.96,1.16,93537],[305,13.55,5.96,0.3,100256],[307.36,81.09,5.96,0.94,101082],[314.14,44.92,5.96,0.02,103371],[324.01,45.37,5.96,1.34,106642],[326,-14.75,5.96,0.22,107302],[326.13,14.77,5.96,0.59,107350],
  [329.72,62.7,5.96,1.64,108505],[334.75,-13.3,5.96,1.08,110179],[349.85,-18.08,5.96,1.53,115144],[14.63,66.35,5.97,-0.01,4572],[17.64,2.45,5.97,1.49,5510],[18.53,16.13,5.97,-0.08,5778],[20.85,20.47,5.97,1.68,6492],[25.41,30.05,5.97,1.01,7906],
  [30.65,13.48,5.97,1.58,9533],[44.06,8.38,5.97,0.48,13679],[47.66,11.87,5.97,-0.06,14764],[49.44,39.28,5.97,0.06,15334],[54.75,-5.63,5.97,0.92,17027],[58.29,17.33,5.97,0.35,18170],[66.24,19.04,5.97,0.38,20614],[70.46,38.28,5.97,0.59,21847],
  [73.2,27.9,5.97,0.37,22697],[76.85,-12.49,5.97,0.61,23831],[84.27,11.04,5.97,1.59,26386],[85.72,-6.8,5.97,0.45,26926],[87.15,-4.09,5.97,0.64,27435],[87.63,2.02,5.97,0.95,27588],[89.12,9.51,5.97,-0.04,28110],[94.03,-16.62,5.97,-0.17,29771],
  [126.24,-42.77,5.97,-0.16,41250],[149.31,57.42,5.97,0.9,48802],[154.62,-41.67,5.97,-0.06,50480],[160.46,-79.78,5.97,-0.07,52340],[195.29,17.12,5.97,0.97,63533],[201.55,-1.19,5.97,0.18,65545],[206.68,25.7,5.97,0.52,67239],[207.44,61.49,5.97,0.97,67485],
  [226.64,-30.92,5.97,-0.08,73937],[233.82,53.92,5.97,1.18,76311],[244.75,-14.87,5.97,1.48,79938],[259.6,38.81,5.97,1.01,84656],[265.38,6.31,5.97,1.27,86575],[266.23,-57.55,5.97,0.91,86871],[272.63,54.29,5.97,0.94,89047],[295.03,-23.43,5.97,1.04,96760],
  [302.01,-0.68,5.97,1.02,99171],[310.01,43.46,5.97,1.19,101986],[318.33,-36.42,5.97,0.97,104752],[319.72,11.2,5.97,1.61,105224],[321.21,80.52,5.97,0.95,105727],[323.06,-33.94,5.97,0.05,106340],[331.15,-26.82,5.97,-0.17,108975],[333.03,24.95,5.97,1.5,109602],
  [338.9,-23.99,5.97,0.98,111515],[345.68,-20.87,5.97,0.95,113801],[346.87,21.13,5.97,0.26,114189],[1.57,58.44,5.98,0.69,518],[11.85,6.74,5.98,0.94,3697],[21.58,43.46,5.98,0.52,6711],[24.92,16.41,5.98,1.12,7740],[40.39,-14.55,5.98,0.43,12562],
  [49.15,32.18,5.98,0.99,15241],[52.65,-47.38,5.98,0.12,16339],[53.41,54.97,5.98,0.11,16599],[70.89,-8.79,5.98,0.65,21986],[73.71,0.47,5.98,-0.12,22840],[79.85,-27.37,5.98,-0.02,24831],[84.83,29.22,5.98,0.14,26606],[90.43,48.96,5.98,1.44,28562],
  [111.46,-5.77,5.98,0.9,36055],[111.93,-22.86,5.98,-0.09,36236],[119.76,-45.22,5.98,-0.14,39014],[127.44,-46.33,5.98,-0.13,41674],[133.04,42,5.98,1.25,43550],[138.81,34.63,5.98,0.84,45412],[152.66,-41.72,5.98,1.24,49844],[158.2,-58.67,5.98,0.29,51623],
  [162.02,-59.92,5.98,0.27,52827],[175.86,-37.19,5.98,1.45,57165],[196.85,-59.86,5.98,0.44,64033],[205.68,34.99,5.98,0.86,66907],[210.34,8.89,5.98,0.09,68498],[227.53,-38.79,5.98,0.87,74224],[228.53,31.79,5.98,1.55,74561],[237.06,13.79,5.98,1.27,77412],
  [255.11,-48.65,5.98,0.88,83216],[256.58,-37.23,5.98,0.08,83693],[257.06,-17.61,5.98,1.01,83854],[258.83,-14.58,5.98,1.1,84402],[261.91,-29.72,5.98,0.01,85442],[262.23,-36.78,5.98,1.11,85543],[271.21,-35.9,5.98,1.16,88550],[272.94,33.45,5.98,0.05,89156],
  [285.01,-66.65,5.98,0.98,93287],[292.8,-68.43,5.98,1.64,95999],[294.22,11.27,5.98,0.88,96481],[295.27,13.82,5.98,-0.08,96840],[315.02,7.52,5.98,0.28,103652],[325.5,35.51,5.98,2.5,107129],[332.64,-4.27,5.98,0.98,109466],[340.2,-57.42,5.98,1.45,111967],
  [349.6,41.77,5.98,0.22,115065],[354.84,74,5.98,0.89,116728],[2.07,-8.82,5.99,1.03,671],[6.81,-25.55,5.99,1.02,2159],[10.67,-60.26,5.99,1.32,3352],[14.56,33.95,5.99,1,4552],[16.01,52.5,5.99,1.45,4998],[34.52,57.52,5.99,1.04,10729],
  [35.72,-73.65,5.99,1.09,11095],[40.53,-38.38,5.99,0.92,12608],[58.82,-12.1,5.99,0.32,18339],[71.57,18.73,5.99,1.22,22176],[71.69,40.31,5.99,0.93,22220],[79.08,34.31,5.99,0.2,24575],[80.83,-8.42,5.99,-0.04,25187],[82.7,41.46,5.99,1.11,25816],
  [84.88,-3.56,5.99,0.29,26624],[88.68,0.97,5.99,1.33,27939],[93.82,-18.48,5.99,1.06,29692],[93.87,-4.91,5.99,0.1,29711],[99.95,12.98,5.99,0.06,31876],[108.35,-22.67,5.99,1.48,34914],[110.51,0.18,5.99,-0.07,35712],[114.99,-37.58,5.99,-0.04,37345],
  [120.38,16.46,5.99,-0.02,39236],[141.02,-61.65,5.99,1.06,46101],[145.45,-55.21,5.99,-0.12,47559],[163.43,-70.72,5.99,-0.02,53272],[164.89,36.09,5.99,1.6,53726],[169.82,-64.58,5.99,0.47,55280],[190.79,-56.18,5.99,-0.07,62058],[192.99,-39.68,5.99,-0.1,62786],
  [195.15,-3.37,5.99,1.12,63494],[215.95,-53.18,5.99,1.1,70363],[217.8,-38.87,5.99,1.06,70987],[230.66,62.05,5.99,-0.03,75256],[250.78,77.51,5.99,0.43,81854],[251.25,-28.51,5.99,0.1,81992],[253.32,47.42,5.99,1.33,82611],[253.85,-63.27,5.99,0.06,82806],
  [258.92,23.74,5.99,1.34,84431],[262.85,-56.92,5.99,-0.04,85751],[269.66,-28.76,5.99,-0.08,88012],[274.22,-3.01,5.99,0.89,89587],[275.65,12.03,5.99,0.06,90052],[282.42,-5.91,5.99,1.57,92391],[283.72,33.97,5.99,0.92,92833],[295.45,50.53,5.99,0.64,96895],
  [300.82,18.5,5.99,1.42,98738],[309.77,15.84,5.99,-0.14,101909],[310.51,-76.18,5.99,0.45,102162],[312.86,-5.63,5.99,0.46,102945],[313.68,75.93,5.99,0.95,103219],[320.73,-9.32,5.99,1.52,105574],[340.65,-47.21,5.99,0.58,112117],[342.84,-29.54,5.99,0.91,112862],
  [351.92,25.17,5.99,-0.07,115806],[354.6,-76.87,5.99,0.91,116653],[354.98,9.68,5.99,0.21,116768],[9.97,-44.8,6,1.14,3137],[30.72,64.9,6,0.03,9564],[32.84,-10.05,6,0.42,10215],[37.69,0.26,6,0.17,11687],[38.23,15.03,6,0.57,11843],
  [64.57,-20.72,6,1.6,20075],[65.88,20.98,6,0.03,20493],[76.62,61.17,6,1.38,23766],[86.69,15.82,6,-0.06,27265],[94.15,-39.26,6,0.16,29808],[95.65,12.57,6,0.32,30318],[106.33,22.64,6,-0.03,34182],[107.39,-16.23,6,0.04,34561],
  [110.23,-26.96,6,-0.17,35611],[123.13,-46.26,6,-0.11,40183],[125.17,72.41,6,1.54,40889],[132.59,-42.09,6,-0.11,43392],[154.86,48.4,6,1.02,50546],[156.86,-65.7,6,0.09,51194],[156.87,41.6,6,0.17,51200],[182.75,81.71,6,1.62,59384],
  [187.49,-41.74,6,1.52,60979],[189.69,-18.25,6,0.31,61688],[193.58,-11.65,6,0.07,62983],[194.7,75.47,6,1.03,63340],[196.59,21.15,6,0.39,63948],[200.2,-55.8,6,0.24,65129],[204.7,-57.62,6,1.14,66575],[205.73,-56.77,6,-0.1,66925],
  [207.6,5.5,6,0.9,67545],[209.14,-54.7,6,0.78,68101],[218.08,26.68,6,0.23,71094],[223.35,19.15,6,0.84,72848],[235.25,16.02,6,0.91,76810],[237.88,-47.06,6,1.15,77678],[240.89,-32,6,0.47,78665],[256.32,0.7,6,0.58,83601],
  [259.52,17.32,6,0.02,84631],[265.34,51.82,6,1.07,86561],[268.48,-34.75,6,-0.06,87616],[279.97,52.2,6,-0.07,91525],[286.72,-16.23,6,-0.02,93855],[293.42,49.26,6,1.55,96198],[296.95,25.38,6,0.99,97402],[297.26,-10.87,6,1.23,97499],
  [319.31,55.8,6,1.45,105080],[326.57,-9.28,6,1.63,107487],[330.03,6.72,6,-0.11,108612],[336.94,31.84,6,1.44,110873]
];

// 恒星の日本語名：{HIP番号: 名前}
const STAR_NAMES = {
  677:"アルフェラッツ",746:"カフ",1067:"アルゲニブ",1562:"デネブ・カイトス・シェマリ",3179:"シェダル",3419:"ディフダ",4422:"カストゥラ",5336:"マルファク",
  5364:"デネブ",5447:"ミラク",5542:"マルファク",6411:"アディル",6686:"ルクバー",7588:"アケルナル",8645:"バテン・カイトス",8796:"メタラー",
  8832:"メサルティム",8886:"セギン",8903:"シェラタン",9487:"アルレシャ",9640:"アルマク",9884:"ハマル",10324:"アル・カフ・アル・ジドマ",11767:"北極星",
  12706:"カファルジドマ",13268:"ミラム",13288:"アンゲテナール",13701:"アザー",13847:"アカマル",13954:"メンカル",14135:"メンカル",14576:"アルゴル",
  14838:"ボテイン",15863:"ミルファク",17378:"ラナ",17448:"アティク",17489:"ケレノ",17499:"エレクトラ",17531:"タイゲタ",17573:"マイア",
  17579:"アステローペ",17608:"メローペ",17702:"アルキオーネ",17847:"アトラス",17851:"プレイオネ",18246:"アティク",18543:"ザウラク",18614:"メンキブ",
  19587:"ベイド",19849:"ケイド",20042:"ベーミン",20205:"プリマ・ヒアデュム",20455:"セクンダ・ヒアデュム",20535:"ベーミン",20889:"アイン",21248:"ベーミン",
  21393:"テーミン",21421:"アルデバラン",22449:"タビト",23015:"ハッサレー",23364:"クルシ・アル・ジャウザI",23416:"アルマーズ",23767:"ヘドゥスI",23875:"クルサ",
  24436:"リゲル",24608:"カペラ",25336:"ベラトリックス",25428:"エルナト",25606:"ニハル",25930:"ミンタカ",25985:"アルネブ",26207:"メイサ",
  26220:"トラペジウム",26241:"ハチサ",26311:"アルニラム",26634:"ファクト",26727:"アルニタク",27366:"サイフ",27628:"ワズン",27654:"アルシュ・アル・ジャウザ",
  27989:"ベテルギウス",28360:"メンカリナン",29655:"プロプス",30122:"フルド",30324:"ミルザム",30438:"カノープス",31681:"アルヘナ",32246:"メブスタ",
  32349:"シリウス",33579:"アダラ",34045:"ムリフェイン",34088:"メクブダ",34444:"ウェゼン",35550:"ワサト",35904:"アルドラ",36188:"ゴメイサ",
  36850:"カストル",37279:"プロキオン",37826:"ポルックス",39429:"ナオス",40167:"テグミン",41704:"ムシダ",42806:"アセルス・ボレアリス",42911:"アルセス・アウストラリス",
  44066:"アクベンス",44127:"タリタ",44816:"スハイル",45238:"ミアプラキドス",45556:"アスピディスケ",45941:"マルケブ",46390:"アルファルド",46750:"アルテルフ",
  48455:"ラサラス",49669:"レグルス",50335:"アダフェラ",50372:"タニア・ボレアリス",50583:"アルギエバ",50801:"タニア・アウストラリス",53229:"プラエキプア",53740:"アルケス",
  53910:"メラク",54061:"ドゥベー",54872:"ゾスマ",54879:"シェルタン",55203:"アルラ・アウストラリス",55219:"アルラ・ボレアリス",56211:"ギャウサル",57632:"デネボラ",
  57757:"ザビヤバ",58001:"フェクダ",59199:"アルキバ",59316:"ミンカル",59774:"メグレズ",59803:"ギエナ",60129:"ザニア",60718:"アクルックス",
  60965:"アルゴラブ",61084:"ガクルクス",61317:"カラ",61359:"クラズ",61941:"ポリマ",62434:"ミモザ",62956:"アリオト",63090:"ミネラウバ",
  63125:"コルカロリ",63608:"ビンデミアトリクス",64241:"ディアデム",65378:"ミザール",65474:"スピカ",65477:"アルコル",66249:"ヘゼ",67301:"アルカイド",
  67927:"ムフリド",68002:"アルナイル",68702:"ハダール",68756:"ツバン",69673:"アルクトゥルス",69701:"シルマ",71075:"セギヌス",71681:"トリマン",
  71683:"リギル・ケンタウルス",72105:"イザル",72603:"ズベネルゲヌビ",72607:"コカブ",72622:"ズベネルゲヌビ",73473:"ズベン・エルアクリビ",73555:"ネッカル",73714:"ブラキウム",
  73945:"ズベン・ハクラビ",74785:"ズベネスカマリ",75097:"フェルカド",75411:"アルカルロプス",75458:"エダシク",75695:"ヌサカン",76267:"アルフェッカ",76333:"ズベネルハクラビ",
  76534:"ケギヌス",77070:"ウヌカルハイ",78727:"グラッフィアス",78820:"アクラブ",78933:"ジャバト・アクラビ",79043:"マルシク",79593:"イェッド・プリオル",79882:"イェッド・ポステリオル",
  80112:"アルニヤト",80463:"クヤム",80763:"アンタレス",80816:"コルネポロス",80883:"マルフィク",81377:"サイク",82273:"アトリア",83608:"アルラキス",
  84012:"サビク",84345:"ラスアルゲティ",84379:"サリン",85670:"ラスタバン",85693:"マシム",85696:"レサート",85819:"クマ",85822:"イルドゥン",
  85829:"クマ",85927:"シャウラ",86032:"ラスアルハゲ",86228:"サルガズ",86614:"ジバン",86742:"ケバルライ",87108:"ムリフェン",87585:"グルミウム",
  87833:"エルタニン",88635:"アルナスル",89931:"カウス・メディア",90185:"カウス・アウストラリス",90496:"カウス・ボレアリス",91262:"ベガ",91919:"ダブル・ダブル・スター",92420:"シェリアク",
  92855:"ヌンキ",92946:"アリア",93194:"スラファト",93244:"デネブ・アル・オカブ・ボレアリス",93506:"アスケラ",93805:"アル・タリマイン・プリオル",94114:"メリディアナ",94376:"アルタイス",
  94481:"アラドファル",95241:"アルカブ・プリオル",95294:"アルカブ・ポステリオル",95347:"ルクバト",95947:"アルビレオ",96468:"アル・タリマイン・ポステリオル",96757:"シャム",97278:"タラゼド",
  97433:"ティル",97649:"アルタイル",97938:"リベルタス",98036:"アルシャイン",100027:"プリマ・ギエディ",100064:"アルゲディ",100345:"ダビー",100453:"サドル",
  100751:"ピーコック",101138:"ルクバ",101769:"ロタネブ",101958:"スワロキン",102098:"デネブ",102488:"アルジェナー",102618:"アルバリ",104987:"キタルファ",
  105199:"アルデラミン",106032:"アルフィルク",106278:"サダルスウド",106985:"ナシラ",107136:"アゼルファファゲ",107259:"ガーネット・スター",107315:"エニフ",107418:"カストゥラ",
  107556:"デネブ・アルゲディ",108085:"アルダナブ",108917:"クラー",109074:"サダルメリク",109268:"アルナイル",109427:"ビハム",110003:"アンカ",110395:"サドアクビア",
  111056:"アル・カルブ・アルライ",112158:"マタール",112748:"サダルバリ",113136:"スカット",113368:"フォーマルハウト",113881:"シェアト",113963:"マルカブ"
};

// 星座名：{略符: [日本語名, ラベル位置の赤経, 赤緯]}
const CONSTELLATION_NAMES = {
  And:["アンドロメダ座",0.75,43],Ant:["ポンプ座",156,-36],Aps:["ふうちょう座",240,-74],Aqr:["みずがめ座",337.5,-5],
  Aql:["わし座",291,8],Ara:["さいだん座",258,-56],Ari:["おひつじ座",42,22],Aur:["ぎょしゃ座",82.5,37],
  Boo:["うしかい座",223.5,35],Cae:["ちょうこくぐ座",73.5,-42],Cam:["きりん座",84,72],Cnc:["かに座",128.25,27],
  CVn:["りょうけん座",192,43],CMa:["おおいぬ座",97.5,-26],CMi:["こいぬ座",109.5,5],Cap:["やぎ座",315,-22],
  Car:["りゅうこつ座",144,-66],Cas:["カシオペヤ座",354,55.5],Cen:["ケンタウルス座",199.5,-40],Cep:["ケフェウス座",337.5,71],
  Cet:["くじら座",28.5,-5],Cha:["カメレオン座",189,-81],Cir:["コンパス座",217.5,-67],Col:["はと座",85.5,-39],
  Com:["かみのけ座",193.5,24],CrA:["みなみのかんむり座",282,-40],CrB:["かんむり座",238.5,32],Crv:["からす座",186,-19.5],
  Crt:["コップ座",174.75,-15],Cru:["みなみじゅうじ座",193.5,-62],Cyg:["はくちょう座",307.5,50],Del:["いるか座",309,6],
  Dor:["かじき座",76.5,-64],Dra:["りゅう座",268.5,64],Equ:["こうま座",320.25,11.5],Eri:["エリダヌス座",52.5,-18],
  For:["ろ座",40.5,-28],Gem:["ふたご座",107.25,23.5],Gru:["つる座",342,-41.5],Her:["ヘルクレス座",253.5,35],
  Hor:["とけい座",51,-52],Hya:["うみへび座",150,-22],Hyi:["みずへび座",34.5,-72],Ind:["インディアン座",318,-55.5],
  Lac:["とかげ座",342,47],Leo:["しし座",159,15],LMi:["こじし座",157.5,30],Lep:["うさぎ座",88.5,-25],
  Lib:["てんびん座",231,-26],Lup:["おおかみ座",228.75,-35],Lyn:["やまねこ座",121.5,49],Lyr:["こと座",279,30],
  Men:["テーブルさん座",82.5,-80],Mic:["けんびきょう座",316.5,-37],Mon:["いっかくじゅう座",114.75,-6],Mus:["はえ座",195,-73],
  Nor:["じょうぎ座",243,-52],Oct:["はちぶんぎ座",300,-80],Oph:["へびつかい座",258,3],Ori:["オリオン座",84,13],
  Pav:["くじゃく座",297,-62],Peg:["ペガスス座",334.5,16],Per:["ペルセウス座",66,45],Phe:["ほうおう座",16.5,-43],
  Pic:["がか座",82.5,-50],Psc:["うお座",19.5,15],PsA:["みなみのうお座",333,-29],Pup:["とも座",111,-46],
  Pyx:["らしんばん座",132,-24],Ret:["レチクル座",55.5,-61],Sge:["や座",291,18],Sgr:["いて座",292.5,-34],
  Sco:["さそり座",249,-38],Scl:["ちょうこくしつ座",1.5,-33],Sct:["たて座",282,-12.5],Ser:["へび座",280.5,3],
  Sex:["ろくぶんぎ座",157.5,-7],Tau:["おうし座",54,15],Tel:["ぼうえんきょう座",277.5,-54],Tri:["さんかく座",27,34],
  TrA:["みなみのさんかく座",240,-67.5],Tuc:["きょしちょう座",348,-64],UMa:["おおぐま座",165,48],UMi:["こぐま座",226.5,68],
  Vel:["ほ座",143.25,-46],Vir:["おとめ座",199.5,-4],Vol:["とびうお座",111,-73],Vul:["こぎつね座",295.5,21]
};

// 星座線：{略符: [[[赤経, 赤緯], ...], ...]}
const CONSTELLATION_LINES = {
  And:[[[30.97,42.33],[17.43,35.62],[9.83,30.86],[2.1,29.09]],[[14.3,23.42],[11.83,24.27],[9.64,29.31],[9.83,30.86],[9.22,33.72],[354.53,43.27],[345.48,42.33]],[[354.53,43.27],[355.1,44.33],[354.39,46.46]],[[17.43,35.62],[14.19,38.5],[12.45,41.08],[17.38,47.24],[24.5,48.63]],[[355.1,44.33],[356.51,46.42]]],
  Ant:[[[142.31,-35.95],[156.79,-31.07],[164.18,-37.14]]],
  Aps:[[[221.97,-79.04],[245.09,-78.7],[250.77,-77.52],[248.36,-78.9]]],
  Aqr:[[[311.92,-9.5],[313.16,-8.98],[322.89,-5.57],[331.45,-0.32],[335.41,-1.39],[337.21,-0.02],[338.84,-0.12],[343.15,-7.58],[349.48,-9.18],[347.36,-21.17]],[[322.89,-5.57],[331.61,-13.87]],[[331.45,-0.32],[334.21,-7.78]],[[337.21,-0.02],[336.32,1.38]],[[350.74,-20.1],[349.48,-9.18],[355.44,-17.82]]],
  Aql:[[[296.56,10.61],[297.7,8.87],[298.83,6.41],[302.83,-0.82],[298.12,1.01],[291.37,3.11],[286.35,13.86],[297.7,8.87],[291.37,3.11],[286.56,-4.88]]],
  Ara:[[[261.35,-56.38],[262.77,-60.68],[252.45,-59.04],[254.66,-55.99],[254.9,-53.16],[262.96,-49.88],[261.33,-55.53]]],
  Ari:[[[42.5,27.26],[31.79,23.46],[28.66,20.81],[28.38,19.29]]],
  Aur:[[[89.88,44.95],[79.17,46],[76.63,41.23],[74.25,33.17],[81.57,28.61],[89.93,37.21],[89.88,44.95],[89.88,54.28],[79.17,46],[75.49,43.82],[75.62,41.08]]],
  Boo:[[[206.82,17.46],[208.67,18.4],[213.92,19.18],[217.96,30.37],[218.02,38.31],[225.49,40.39],[228.88,33.31],[221.25,27.07],[213.92,19.18],[220.29,13.73]],[[218.02,38.31],[214.1,46.09],[213.37,51.79],[216.3,51.85],[214.1,46.09]]],
  Cae:[[[67.71,-44.95],[70.14,-41.86],[70.51,-37.14],[76.1,-35.48]]],
  Cam:[[[74.32,53.75],[75.85,60.44],[73.51,66.34],[57.59,71.33],[57.38,65.53],[52.27,59.94]],[[73.51,66.34],[94.71,69.32],[105.02,76.98]]],
  Cnc:[[[134.62,11.86],[131.17,18.15],[130.82,21.47],[131.67,28.77]],[[131.17,18.15],[124.13,9.19]]],
  CVn:[[[194,38.31],[188.44,41.36]]],
  CMa:[[[95.67,-17.96],[101.29,-16.72],[105.76,-23.83],[107.1,-26.39],[105.43,-27.93],[104.66,-28.97],[95.08,-30.06]],[[111.02,-29.3],[107.1,-26.39]],[[101.29,-16.72],[104.03,-17.05],[105.94,-15.63],[103.55,-12.04],[104.03,-17.05]]],
  CMi:[[[114.83,5.23],[111.79,8.29]]],
  Cap:[[[304.41,-12.51],[305.25,-14.78],[307.22,-17.81],[311.52,-25.27],[312.96,-26.92],[321.67,-22.41],[326.76,-16.13],[325.02,-16.66],[320.56,-16.83],[316.49,-17.23],[304.41,-12.51]]],
  Car:[[[99.44,-43.2],[95.99,-52.7],[138.3,-69.72],[153.43,-70.04],[160.74,-64.39],[158.01,-61.69],[154.27,-61.33],[139.27,-59.28],[125.63,-59.51],[119.19,-52.98],[122.38,-47.34],[131.18,-54.71],[139.27,-59.28]],[[160.74,-64.39],[166.64,-62.42],[167.14,-61.95],[168.15,-60.32],[167.15,-58.97],[163.37,-58.85],[158.01,-61.69]]],
  Cas:[[[28.6,63.67],[21.45,60.24],[14.18,60.72],[10.13,56.54],[2.29,59.15]]],
  Cen:[[[170.25,-54.49],[182.09,-50.72],[187.01,-50.23],[190.38,-48.96],[204.97,-53.47],[208.88,-47.29],[207.4,-42.47],[207.38,-41.69],[211.67,-36.37],[218.88,-42.16],[224.79,-42.1]],[[207.38,-41.69],[200.15,-36.71]],[[219.9,-60.84],[204.97,-53.47],[210.96,-60.37]],[[187.01,-50.23],[182.91,-52.37],[172.94,-59.44]]],
  Cep:[[[307.4,62.99],[311.32,61.84],[319.64,62.59],[325.88,58.78],[333.76,57.04],[332.71,58.2],[337.29,58.42],[342.42,66.2],[354.84,77.63],[322.17,70.56],[319.64,62.59]],[[322.17,70.56],[342.42,66.2]]],
  Cet:[[[40.83,3.24],[38.97,5.59],[37.04,8.46],[41.24,10.11],[44.93,8.91],[45.57,4.09],[40.83,3.24],[39.87,0.33],[34.84,-2.98],[27.87,-10.33],[26.02,-15.94],[10.9,-17.99],[4.86,-8.82],[17.15,-10.18],[21.01,-8.18],[27.87,-10.33]]],
  Cha:[[[124.63,-76.92],[158.87,-78.61],[161.32,-80.47],[184.59,-79.31],[179.91,-78.22],[158.87,-78.61]]],
  Cir:[[[229.38,-58.8],[220.63,-64.98],[230.84,-59.32]]],
  Col:[[[95.53,-33.44],[87.74,-35.77],[84.91,-34.07],[82.8,-35.47]],[[87.74,-35.77],[89.79,-42.82]]],
  Com:[[[197.5,17.53],[197.97,27.88],[186.73,28.27]]],
  CrA:[[[284.68,-37.11],[286.6,-37.06],[287.37,-37.9],[287.51,-39.34],[287.09,-40.5],[285.78,-42.1],[282.4,-43.43],[278.38,-42.31]]],
  CrB:[[[233.23,31.36],[231.96,29.11],[233.67,26.71],[235.69,26.3],[237.4,26.07],[239.4,26.88],[240.36,29.85]]],
  Crv:[[[182.1,-24.73],[182.53,-22.62],[183.95,-17.54],[187.47,-16.52],[188.6,-23.4],[182.53,-22.62]]],
  Crt:[[[174.17,-9.8],[171.15,-10.86],[169.84,-14.78],[164.94,-18.3],[167.91,-22.83],[170.84,-18.78],[171.22,-17.68],[176.19,-18.35],[179,-17.15]],[[169.84,-14.78],[171.22,-17.68]]],
  Cru:[[[191.93,-59.69],[183.79,-58.75]],[[186.65,-63.1],[187.79,-57.11]]],
  Cyg:[[[318.23,30.23],[311.55,33.97],[305.56,40.26],[296.24,45.13],[292.43,51.73],[289.28,53.37]],[[310.36,45.28],[305.56,40.26],[299.08,35.08],[292.68,27.96]]],
  Del:[[[308.3,11.3],[309.39,14.6],[309.91,15.91],[311.66,16.12],[310.86,15.07],[309.39,14.6]]],
  Dor:[[[64.01,-51.49],[68.5,-55.04],[83.41,-62.49],[86.19,-65.74],[88.53,-63.09],[83.41,-62.49],[76.38,-57.47],[68.5,-55.04]]],
  Dra:[[[268.38,56.87],[269.15,51.49],[262.61,52.3],[263.07,55.17],[268.38,56.87],[288.14,67.66],[275.19,71.34],[257.2,65.71],[246,61.51],[240.47,58.57],[231.23,58.97],[211.1,64.38],[188.37,69.79],[172.85,69.33]],[[275.19,71.34],[275.26,72.73]],[[288.14,67.66],[297.04,70.27]]],
  Equ:[[[318.96,5.25],[318.62,10.01],[317.59,10.13]]],
  Eri:[[[76.96,-5.09],[71.38,-3.25],[69.08,-3.35],[62.97,-6.84],[59.51,-13.51],[56.54,-12.1],[55.81,-9.76],[53.23,-9.46],[44.11,-8.9],[41.03,-13.86],[41.28,-18.57],[45.6,-23.62],[49.88,-21.76],[53.45,-21.63],[56.71,-23.25],[68.89,-30.56],[66.01,-34.02],[64.47,-33.8],[57.36,-36.2],[54.27,-40.27],[49.98,-43.07],[44.57,-40.3],[40.17,-39.86],[36.75,-47.7],[34.13,-51.51],[28.99,-51.61],[24.43,-57.24]]],
  For:[[[48.02,-28.99],[42.27,-32.41],[31.12,-29.3]]],
  Gem:[[[93.72,22.51],[95.74,22.51],[100.98,25.13],[107.78,30.25],[113.65,31.89],[116.33,28.03],[113.98,26.9],[110.03,21.98],[106.03,20.57],[99.43,16.4],[101.32,12.9]],[[110.03,21.98],[109.52,16.54]]],
  Gru:[[[345.22,-52.75],[342.14,-51.32],[340.67,-46.88],[337.44,-43.75],[332.06,-46.96],[340.67,-46.88]],[[337.32,-43.5],[333.9,-41.35],[331.53,-39.54],[328.48,-37.36]]],
  Her:[[[245.48,19.15],[247.56,21.49],[250.32,31.6],[250.72,38.92],[248.53,42.44],[244.94,46.31],[242.19,44.93],[238.17,42.45]],[[250.32,31.6],[255.07,30.93]],[[250.72,38.92],[258.76,36.81]],[[269.06,37.25],[260.92,37.15],[258.76,36.81],[255.07,30.93],[258.76,24.84],[266.61,27.72],[269.44,29.25],[271.89,28.76]],[[258.66,14.39],[247.56,21.49]]],
  Hor:[[[63.5,-42.29],[40.64,-50.8],[39.35,-52.54],[40.17,-54.55],[45.9,-59.74],[44.7,-64.07]]],
  Hya:[[[131.69,6.42],[132.11,5.84],[130.81,3.4],[129.69,3.34],[129.41,5.7],[131.69,6.42],[133.85,5.95],[138.59,2.31],[144.96,-1.14],[141.9,-8.66],[147.87,-14.85],[152.65,-12.35],[156.52,-16.84],[162.41,-16.19],[173.25,-31.86],[178.23,-33.91],[199.73,-23.17],[211.59,-26.68],[222.57,-27.96]]],
  Hyi:[[[6.44,-77.25],[56.81,-74.24],[39.9,-68.27],[35.44,-68.66],[28.73,-67.65],[29.69,-61.57]]],
  Ind:[[[309.39,-47.29],[311.01,-51.92],[313.7,-58.45],[329.48,-54.99],[319.97,-53.45],[309.39,-47.29]]],
  Lac:[[[335.89,52.23],[337.82,50.28],[337.38,47.71],[335.26,46.54],[337.62,43.12],[340.13,44.28],[337.38,47.71],[336.13,49.48],[335.89,52.23]],[[337.62,43.12],[333.47,39.71],[333.99,37.75]]],
  Leo:[[[152.09,11.97],[151.83,16.76],[154.99,19.84],[168.53,20.52],[177.26,14.57],[168.56,15.43],[152.09,11.97]],[[154.99,19.84],[154.17,23.42],[148.19,26.01],[146.46,23.77]]],
  LMi:[[[151.86,35.24],[156.48,33.8],[163.33,34.21],[156.97,36.71],[151.86,35.24],[143.56,36.4]]],
  Lep:[[[91.54,-14.94],[89.1,-14.17],[86.74,-14.82],[83.18,-17.82],[78.23,-16.21],[76.37,-22.37],[82.06,-20.76],[86.12,-22.45],[87.83,-20.88]],[[78.31,-12.94],[78.23,-16.21],[79.89,-13.18]]],
  Lib:[[[226.02,-25.28],[222.72,-16.04],[229.25,-9.38],[233.88,-14.79],[234.26,-28.14],[234.66,-29.78]],[[222.72,-16.04],[233.88,-14.79]]],
  Lup:[[[237.74,-33.63],[234.94,-34.41],[230.45,-36.26],[230.34,-40.65],[224.63,-43.13],[220.48,-47.39],[228.07,-52.1],[229.63,-47.88],[230.67,-44.69],[233.79,-41.17],[240.03,-38.4],[241.65,-36.8]],[[230.34,-40.65],[233.79,-41.17]]],
  Lyn:[[[94.91,59.01],[104.32,58.42],[111.68,49.21],[125.71,43.19],[135.16,41.78],[139.71,36.8],[140.26,34.39]]],
  Lyr:[[[281.19,37.61],[281.09,39.61],[279.23,38.78],[281.19,37.61],[283.63,36.9],[284.74,32.69],[282.52,33.36],[281.19,37.61]]],
  Men:[[[92.56,-74.75],[82.97,-76.34],[73.8,-74.94],[75.68,-71.31]]],
  Mic:[[[312.49,-33.78],[312.12,-43.99],[320.19,-40.81],[319.48,-32.17],[315.32,-32.26],[312.49,-33.78]]],
  Mon:[[[115.31,-9.55],[122.15,-2.98],[107.97,-0.49],[97.2,-7.03],[93.71,-6.27]],[[107.97,-0.49],[101.97,2.41],[95.94,4.59],[98.23,7.33],[100.24,9.9]]],
  Mus:[[[176.4,-66.73],[184.39,-67.96],[189.3,-69.14],[191.57,-68.11],[195.57,-71.55],[188.12,-72.13],[189.3,-69.14]]],
  Nor:[[[241.62,-45.17],[246.8,-47.55],[244.96,-50.16],[240.8,-49.23],[241.62,-45.17]]],
  Oct:[[[216.73,-83.67],[341.51,-81.38],[325.37,-77.39],[216.73,-83.67]]],
  Oph:[[[269.76,-9.77],[266.97,2.71],[265.87,4.57],[263.73,12.56],[254.42,9.38],[247.73,1.98],[243.59,-3.69],[244.58,-4.69],[249.29,-10.57],[257.59,-15.72]],[[254.42,9.38],[249.29,-10.57],[247.78,-16.61],[246.76,-18.46],[246.03,-20.04],[246.4,-23.45]],[[265.87,4.57],[257.59,-15.72],[260.5,-25],[261.84,-29.87]]],
  Ori:[[[91.89,14.77],[88.6,20.28],[90.98,20.14],[92.99,14.21],[90.6,9.65],[88.79,7.41],[81.28,6.35],[73.72,10.15]],[[74.64,1.71],[73.56,2.44],[72.8,5.61],[72.46,6.96],[72.65,8.9],[73.72,10.15],[74.09,13.51],[76.14,15.4],[77.42,15.6]],[[78.63,-8.2],[81.12,-2.4],[83,-0.3],[81.28,6.35],[83.78,9.93],[88.79,7.41],[85.19,-1.94],[86.94,-9.67]],[[85.19,-1.94],[84.05,-1.2],[83,-0.3]]],
  Pav:[[[306.41,-56.74],[311.24,-66.2],[302.18,-66.18],[283.05,-62.19],[275.81,-61.49],[272.15,-63.67],[266.43,-64.72],[280.76,-71.43],[300.15,-72.91],[311.24,-66.2],[321.61,-65.37]]],
  Peg:[[[332.5,33.18],[340.75,30.22],[345.94,28.08],[2.1,29.09],[3.31,15.18],[346.19,15.21],[341.67,12.17],[340.37,10.83],[332.55,6.2],[326.05,9.88]],[[346.19,15.21],[345.94,28.08],[342.5,24.6],[341.63,23.57],[331.75,25.35],[326.16,25.65]]],
  Per:[[[56.08,32.29],[58.53,31.88],[59.74,35.79],[59.46,40.01],[56.3,42.58],[55.73,47.79],[54.12,48.19],[51.08,49.86],[46.2,53.51],[42.67,55.9],[43.56,52.76],[47.27,49.61],[47.37,44.86],[47.04,40.96],[47.82,39.61],[46.29,38.84],[44.69,39.66],[44.92,41.03],[47.04,40.96]],[[61.65,50.35],[63.72,48.41],[62.17,47.71],[55.73,47.79]],[[47.27,49.61],[41.05,49.23],[25.92,50.69]]],
  Phe:[[[6.57,-42.31],[16.52,-46.72],[22.09,-43.32],[22.81,-49.07],[17.1,-55.25],[16.52,-46.72],[2.35,-45.75],[6.57,-42.31]]],
  Pic:[[[102.05,-61.94],[87.46,-56.17],[86.82,-51.07]]],
  Psc:[[[18.44,24.58],[17.92,30.09],[19.87,27.26],[18.44,24.58],[17.86,21.03],[22.87,15.35],[26.35,9.16],[30.51,2.76],[28.39,3.19],[25.36,5.49],[22.55,6.14],[18.43,7.58],[15.74,7.89],[12.17,7.59],[359.83,6.86],[354.99,5.63],[351.99,6.38],[350.09,5.38],[349.29,3.28],[351.73,1.26],[355.51,1.78],[356.6,3.49],[354.99,5.63]],[[349.29,3.28],[345.97,3.82]]],
  PsA:[[[340.16,-27.04],[344.41,-29.62],[343.99,-32.54],[343.13,-32.88],[337.88,-32.35],[332.1,-32.99],[326.24,-33.03],[326.93,-30.9],[332.1,-32.99],[340.16,-27.04]]],
  Pup:[[[99.44,-43.2],[109.29,-37.1],[113.85,-28.37],[114.71,-26.8],[117.32,-24.86],[119.21,-22.88],[121.89,-24.3],[120.9,-40],[122.38,-47.34]],[[117.32,-24.86],[117.02,-25.94],[115.95,-28.95],[113.85,-28.37]]],
  Pyx:[[[120.9,-40],[130.03,-35.31],[130.9,-33.19],[132.63,-27.71]]],
  Ret:[[[63.61,-62.47],[64.12,-59.3],[59.69,-61.4],[56.05,-64.81],[63.61,-62.47]]],
  Sge:[[[295.02,18.01],[296.85,18.53],[299.69,19.49]],[[295.26,17.48],[296.85,18.53]]],
  Sgr:[[[274.41,-36.76],[276.04,-34.38],[275.25,-29.83],[276.99,-25.42],[273.44,-21.06]],[[290.66,-44.46],[290.97,-40.62],[285.65,-29.88],[281.41,-26.99],[276.99,-25.42]],[[298.82,-41.87],[299.93,-35.28],[298.96,-26.3],[294.18,-24.88],[291.32,-24.51],[288.89,-25.26],[283.82,-26.3],[281.41,-26.99],[275.25,-29.83],[271.45,-30.42],[276.04,-34.38],[285.65,-29.88],[286.74,-27.67],[283.82,-26.3],[286.17,-21.74],[287.44,-21.02],[289.41,-18.95],[290.42,-17.85],[290.43,-15.95]],[[286.17,-21.74],[284.43,-21.11],[283.54,-22.74],[283.82,-26.3]]],
  Sco:[[[239.71,-26.11],[240.08,-22.62],[241.36,-19.81]],[[240.08,-22.62],[245.3,-25.59],[247.35,-26.43],[248.97,-28.22],[252.54,-34.29],[252.97,-38.05],[253.65,-42.36],[258.04,-43.24],[264.33,-43],[266.9,-40.13],[265.62,-39.03],[263.4,-37.1]]],
  Scl:[[[14.65,-29.36],[357.23,-28.13],[349.71,-32.53],[353.24,-37.82]]],
  Sct:[[[278.8,-8.24],[281.79,-4.75],[280.57,-9.05],[277.3,-14.57],[278.8,-8.24]]],
  Ser:[[[257.59,-15.72],[264.4,-15.4],[269.76,-9.77],[270.77,-8.18],[275.33,-2.9],[284.05,4.2]]],
  Sex:[[[151.98,-0.37],[148.13,-8.1],[157.37,-2.74],[157.57,-0.64]]],
  Tau:[[[84.41,21.14],[68.98,16.51],[67.17,15.87],[64.95,15.63],[65.73,17.54],[67.15,19.18],[81.57,28.61]],[[64.95,15.63],[60.17,12.49],[51.79,9.73],[60.79,5.99]],[[51.79,9.73],[51.2,9.03],[54.22,0.4]]],
  Tel:[[[272.81,-45.95],[276.74,-45.97],[277.21,-49.07]]],
  Tri:[[[28.27,29.58],[32.39,34.99],[34.33,33.85],[28.27,29.58]]],
  TrA:[[[252.17,-69.03],[238.79,-63.43],[229.73,-68.68],[252.17,-69.03]]],
  Tuc:[[[334.63,-60.26],[349.36,-58.24],[7.89,-62.96],[5.02,-64.87],[359.98,-65.58],[336.83,-64.97],[334.63,-60.26]]],
  UMa:[[[183.86,57.03],[165.93,61.75],[165.46,56.38],[178.46,53.69],[183.86,57.03],[193.51,55.96],[200.98,54.93],[206.89,49.31]],[[178.46,53.69],[176.51,47.78],[169.62,33.09],[169.55,31.53]],[[176.51,47.78],[167.42,44.5],[155.58,41.5]],[[167.42,44.5],[154.27,42.91]],[[165.93,61.75],[142.88,63.06],[127.57,60.72],[147.75,59.04],[165.46,56.38]],[[165.46,56.38],[148.03,54.06],[143.21,51.68],[134.8,48.04]],[[135.91,47.16],[143.21,51.68]]],
  UMi:[[[236.01,77.79],[244.38,75.76],[230.18,71.83],[222.68,74.16],[236.01,77.79],[251.49,82.04],[263.05,86.59],[37.95,89.26]]],
  Vel:[[[131.18,-54.71],[140.53,-55.01],[149.22,-54.57],[161.69,-49.42],[153.68,-42.12],[142.68,-40.47],[137,-43.43],[122.38,-47.34]]],
  Vir:[[[176.46,6.53],[177.67,1.76],[184.98,-0.67],[190.42,-1.45],[197.49,-5.54],[201.3,-11.16],[214,-6],[220.77,-5.66]],[[195.54,10.96],[193.9,3.4],[190.42,-1.45]],[[197.49,-5.54],[203.67,-0.6],[210.41,1.54],[221.56,1.89]]],
  Vol:[[[135.61,-66.4],[126.43,-66.14],[121.98,-68.62],[109.21,-67.96],[107.19,-70.5],[121.98,-68.62],[135.61,-66.4]]],
  Vul:[[[289.05,21.39],[292.18,24.66],[298.37,24.08],[300.28,27.75],[303.94,27.81]]]
};

// 天の川：[赤経, 赤緯, 明るさの段階(1〜5), ...] の並び（4846 点、約1.2度間隔）
const MILKY_WAY_POINTS = [
  120,-89.4,1,280,-88.2,1,120,-88.2,1,272.5,-76.2,1,282.5,-76.2,1,287.5,-76.2,1,177.5,-76.2,1,182.14,-73.8,1,186.43,-73.8,1,190.71,-73.8,1,195,-73.8,1,199.29,-73.8,1,169.29,-73.8,1,177.86,-73.8,1,182,-72.6,1,186,-72.6,1,190,-72.6,1,194,-72.6,1,198,-72.6,1,202,-72.6,1,
  314,-72.6,1,118,-72.6,1,158,-72.6,1,162,-72.6,1,166,-72.6,1,170,-72.6,1,174,-72.6,1,178,-72.6,1,181.88,-71.4,1,185.63,-71.4,1,189.38,-71.4,1,193.13,-71.4,1,196.88,-71.4,1,200.63,-71.4,1,204.38,-71.4,1,238.13,-71.4,1,249.38,-71.4,1,260.63,-71.4,1,264.38,-71.4,1,290.63,-71.4,1,
  103.13,-71.4,1,114.38,-71.4,1,155.63,-71.4,1,159.38,-71.4,1,163.13,-71.4,1,166.88,-71.4,1,170.63,-71.4,1,174.38,-71.4,1,178.13,-71.4,1,181.76,-70.2,1,185.29,-70.2,1,188.82,-70.2,1,192.35,-70.2,1,195.88,-70.2,1,199.41,-70.2,1,202.94,-70.2,1,206.47,-70.2,1,210,-70.2,1,213.53,-70.2,1,217.06,-70.2,1,
  220.59,-70.2,1,153.53,-70.2,1,157.06,-70.2,1,160.59,-70.2,1,164.12,-70.2,1,167.65,-70.2,1,171.18,-70.2,1,174.71,-70.2,1,178.24,-70.2,1,181.67,-69,1,185,-69,1,188.33,-69,1,191.67,-69,1,195,-69,1,198.33,-69,1,201.67,-69,1,205,-69,1,208.33,-69,1,211.67,-69,1,215,-69,1,
  218.33,-69,1,221.67,-69,1,225,-69,1,228.33,-69,1,231.67,-69,1,235,-69,1,238.33,-69,1,241.67,-69,1,305,-69,1,151.67,-69,1,155,-69,1,158.33,-69,1,161.67,-69,1,165,-69,1,168.33,-69,1,171.67,-69,1,175,-69,1,178.33,-69,1,181.59,-67.8,1,184.78,-67.8,1,
  187.96,-67.8,1,191.15,-67.8,1,194.34,-67.8,1,197.52,-67.8,1,200.71,-67.8,1,203.89,-67.8,1,207.08,-67.8,1,210.27,-67.8,1,213.45,-67.8,1,216.64,-67.8,1,219.82,-67.8,1,223.01,-67.8,1,226.19,-67.8,1,229.38,-67.8,1,232.57,-67.8,1,235.75,-67.8,1,238.94,-67.8,1,242.12,-67.8,1,245.31,-67.8,1,146.55,-67.8,1,
  149.73,-67.8,1,152.92,-67.8,1,156.11,-67.8,1,159.29,-67.8,1,162.48,-67.8,1,165.66,-67.8,1,168.85,-67.8,1,172.04,-67.8,1,175.22,-67.8,1,178.41,-67.8,1,181.51,-66.6,1,184.54,-66.6,1,187.56,-66.6,2,190.59,-66.6,2,193.61,-66.6,2,196.64,-66.6,1,199.66,-66.6,1,202.69,-66.6,1,205.71,-66.6,1,208.74,-66.6,1,
  211.76,-66.6,1,214.79,-66.6,1,217.82,-66.6,1,220.84,-66.6,1,223.87,-66.6,1,226.89,-66.6,1,229.92,-66.6,1,232.94,-66.6,1,235.97,-66.6,1,238.99,-66.6,1,242.02,-66.6,1,245.04,-66.6,1,248.07,-66.6,1,145.21,-66.6,1,148.24,-66.6,1,151.26,-66.6,1,154.29,-66.6,1,157.31,-66.6,1,160.34,-66.6,1,163.36,-66.6,1,
  166.39,-66.6,1,169.41,-66.6,1,172.44,-66.6,1,175.46,-66.6,1,178.49,-66.6,1,181.44,-65.4,2,184.32,-65.4,3,187.2,-65.4,1,190.08,-65.4,2,192.96,-65.4,3,195.84,-65.4,3,198.72,-65.4,3,201.6,-65.4,2,204.48,-65.4,2,207.36,-65.4,2,210.24,-65.4,2,213.12,-65.4,2,216,-65.4,2,218.88,-65.4,2,221.76,-65.4,1,
  224.64,-65.4,1,227.52,-65.4,1,230.4,-65.4,2,233.28,-65.4,1,236.16,-65.4,1,239.04,-65.4,1,241.92,-65.4,1,244.8,-65.4,1,247.68,-65.4,1,250.56,-65.4,1,273.6,-65.4,1,144,-65.4,1,146.88,-65.4,1,149.76,-65.4,1,152.64,-65.4,1,155.52,-65.4,1,158.4,-65.4,1,161.28,-65.4,1,164.16,-65.4,1,167.04,-65.4,1,
  169.92,-65.4,1,172.8,-65.4,1,175.68,-65.4,1,178.56,-65.4,1,181.37,-64.2,2,184.12,-64.2,3,186.87,-64.2,1,192.37,-64.2,1,195.11,-64.2,2,197.86,-64.2,3,200.61,-64.2,3,203.36,-64.2,2,206.11,-64.2,2,208.85,-64.2,2,211.6,-64.2,2,214.35,-64.2,2,217.1,-64.2,2,219.85,-64.2,1,222.6,-64.2,1,225.34,-64.2,1,
  228.09,-64.2,1,230.84,-64.2,1,233.59,-64.2,1,236.34,-64.2,1,239.08,-64.2,1,241.83,-64.2,1,244.58,-64.2,1,247.33,-64.2,1,250.08,-64.2,1,252.82,-64.2,1,142.9,-64.2,1,145.65,-64.2,1,148.4,-64.2,1,151.15,-64.2,1,153.89,-64.2,1,156.64,-64.2,1,159.39,-64.2,1,162.14,-64.2,1,164.89,-64.2,1,167.63,-64.2,1,
  170.38,-64.2,1,173.13,-64.2,1,175.88,-64.2,1,178.63,-64.2,2,181.32,-63,2,183.97,-63,3,186.62,-63,2,197.21,-63,1,199.85,-63,3,202.5,-63,3,205.15,-63,1,207.79,-63,1,210.44,-63,1,213.09,-63,2,215.74,-63,2,218.38,-63,2,221.03,-63,1,223.68,-63,1,226.32,-63,1,228.97,-63,1,
  231.62,-63,2,234.26,-63,1,236.91,-63,1,239.56,-63,1,242.21,-63,1,244.85,-63,1,247.5,-63,1,250.15,-63,1,252.79,-63,1,138.97,-63,1,141.62,-63,1,144.26,-63,1,146.91,-63,1,149.56,-63,1,152.21,-63,2,154.85,-63,2,157.5,-63,2,160.15,-63,2,162.79,-63,1,165.44,-63,1,
  168.09,-63,1,170.74,-63,1,173.38,-63,2,176.03,-63,3,178.68,-63,3,181.27,-61.8,2,183.8,-61.8,2,186.34,-61.8,2,188.87,-61.8,1,199.01,-61.8,1,201.55,-61.8,1,204.08,-61.8,1,206.62,-61.8,1,209.15,-61.8,2,211.69,-61.8,1,214.23,-61.8,1,216.76,-61.8,2,219.3,-61.8,2,221.83,-61.8,2,224.37,-61.8,1,
  226.9,-61.8,1,229.44,-61.8,1,231.97,-61.8,1,234.51,-61.8,2,237.04,-61.8,1,239.58,-61.8,1,242.11,-61.8,1,244.65,-61.8,1,247.18,-61.8,1,249.72,-61.8,1,252.25,-61.8,1,254.79,-61.8,1,138.17,-61.8,1,140.7,-61.8,1,143.24,-61.8,1,145.77,-61.8,1,148.31,-61.8,1,150.85,-61.8,2,153.38,-61.8,3,155.92,-61.8,3,
  158.45,-61.8,3,160.99,-61.8,4,163.52,-61.8,4,166.06,-61.8,2,168.59,-61.8,1,171.13,-61.8,2,173.66,-61.8,2,176.2,-61.8,3,178.73,-61.8,4,181.22,-60.6,2,183.67,-60.6,2,186.12,-60.6,2,188.57,-60.6,2,191.02,-60.6,1,193.47,-60.6,1,195.92,-60.6,1,198.37,-60.6,1,200.82,-60.6,1,203.27,-60.6,2,205.71,-60.6,1,
  208.16,-60.6,1,210.61,-60.6,2,213.06,-60.6,1,215.51,-60.6,2,217.96,-60.6,2,220.41,-60.6,2,222.86,-60.6,1,225.31,-60.6,2,227.76,-60.6,2,230.2,-60.6,2,232.65,-60.6,1,235.1,-60.6,1,237.55,-60.6,1,240,-60.6,1,242.45,-60.6,2,244.9,-60.6,1,247.35,-60.6,1,249.8,-60.6,1,252.24,-60.6,1,254.69,-60.6,1,
  120,-60.6,1,137.14,-60.6,1,139.59,-60.6,1,142.04,-60.6,1,144.49,-60.6,1,146.94,-60.6,1,149.39,-60.6,2,151.84,-60.6,3,154.29,-60.6,3,156.73,-60.6,3,159.18,-60.6,4,161.63,-60.6,4,164.08,-60.6,4,166.53,-60.6,4,168.98,-60.6,3,171.43,-60.6,4,173.88,-60.6,4,176.33,-60.6,3,178.78,-60.6,3,181.18,-59.4,1,
  183.53,-59.4,1,185.88,-59.4,1,188.24,-59.4,2,190.59,-59.4,2,192.94,-59.4,2,195.29,-59.4,1,197.65,-59.4,1,200,-59.4,2,202.35,-59.4,2,204.71,-59.4,1,207.06,-59.4,2,209.41,-59.4,2,211.76,-59.4,2,214.12,-59.4,1,216.47,-59.4,2,218.82,-59.4,2,221.18,-59.4,1,223.53,-59.4,1,225.88,-59.4,1,228.24,-59.4,1,
  230.59,-59.4,3,232.94,-59.4,2,235.29,-59.4,2,237.65,-59.4,2,240,-59.4,2,242.35,-59.4,2,244.71,-59.4,2,247.06,-59.4,1,249.41,-59.4,1,251.76,-59.4,1,254.12,-59.4,1,256.47,-59.4,1,280,-59.4,1,120,-59.4,1,136.47,-59.4,1,138.82,-59.4,1,141.18,-59.4,1,143.53,-59.4,1,145.88,-59.4,1,148.24,-59.4,2,
  150.59,-59.4,3,152.94,-59.4,2,155.29,-59.4,3,157.65,-59.4,3,160,-59.4,5,162.35,-59.4,4,164.71,-59.4,4,167.06,-59.4,3,169.41,-59.4,3,171.76,-59.4,3,174.12,-59.4,3,176.47,-59.4,2,178.82,-59.4,2,181.14,-58.2,1,183.42,-58.2,1,185.7,-58.2,1,187.97,-58.2,1,190.25,-58.2,1,192.53,-58.2,2,194.81,-58.2,1,
  197.09,-58.2,1,199.37,-58.2,1,201.65,-58.2,1,203.92,-58.2,1,206.2,-58.2,2,208.48,-58.2,2,210.76,-58.2,1,213.04,-58.2,1,215.32,-58.2,1,217.59,-58.2,1,219.87,-58.2,1,222.15,-58.2,1,228.99,-58.2,1,231.27,-58.2,1,233.54,-58.2,2,235.82,-58.2,3,238.1,-58.2,3,240.38,-58.2,3,242.66,-58.2,3,244.94,-58.2,2,
  247.22,-58.2,1,249.49,-58.2,1,251.77,-58.2,1,254.05,-58.2,1,256.33,-58.2,1,133.29,-58.2,1,135.57,-58.2,1,137.85,-58.2,1,140.13,-58.2,1,142.41,-58.2,1,144.68,-58.2,1,146.96,-58.2,1,149.24,-58.2,2,151.52,-58.2,1,153.8,-58.2,2,156.08,-58.2,3,158.35,-58.2,3,160.63,-58.2,2,162.91,-58.2,3,165.19,-58.2,3,
  167.47,-58.2,3,169.75,-58.2,3,172.03,-58.2,2,174.3,-58.2,2,176.58,-58.2,1,178.86,-58.2,1,181.1,-57,1,183.31,-57,1,185.52,-57,1,187.73,-57,1,189.94,-57,1,192.15,-57,1,194.36,-57,1,196.56,-57,1,198.77,-57,1,200.98,-57,1,203.19,-57,1,205.4,-57,1,207.61,-57,2,209.82,-57,2,
  212.02,-57,1,214.23,-57,1,216.44,-57,1,218.65,-57,1,220.86,-57,1,223.07,-57,1,231.9,-57,1,234.11,-57,1,236.32,-57,3,238.53,-57,3,240.74,-57,2,242.94,-57,2,245.15,-57,2,247.36,-57,2,249.57,-57,1,251.78,-57,1,253.99,-57,1,256.2,-57,1,132.52,-57,1,134.72,-57,1,
  136.93,-57,1,139.14,-57,1,141.35,-57,1,143.56,-57,1,145.77,-57,1,147.98,-57,1,150.18,-57,1,152.39,-57,1,154.6,-57,1,156.81,-57,2,159.02,-57,2,161.23,-57,3,163.44,-57,2,165.64,-57,2,167.85,-57,2,170.06,-57,2,172.27,-57,2,174.48,-57,1,176.69,-57,2,178.9,-57,1,
  181.07,-55.8,1,183.2,-55.8,1,185.33,-55.8,1,187.46,-55.8,1,189.59,-55.8,1,191.72,-55.8,1,193.85,-55.8,1,195.98,-55.8,1,198.11,-55.8,1,200.24,-55.8,1,202.37,-55.8,1,204.5,-55.8,1,206.63,-55.8,1,208.76,-55.8,1,210.89,-55.8,2,213.02,-55.8,1,215.15,-55.8,1,217.28,-55.8,1,219.41,-55.8,1,221.54,-55.8,1,
  223.67,-55.8,1,225.8,-55.8,1,234.32,-55.8,1,236.45,-55.8,1,238.58,-55.8,2,240.71,-55.8,3,242.84,-55.8,3,244.97,-55.8,2,247.1,-55.8,2,249.23,-55.8,2,251.36,-55.8,2,253.49,-55.8,2,255.62,-55.8,1,129.94,-55.8,1,132.07,-55.8,1,134.2,-55.8,1,136.33,-55.8,1,138.46,-55.8,1,140.59,-55.8,2,142.72,-55.8,1,
  144.85,-55.8,1,146.98,-55.8,1,149.11,-55.8,1,151.24,-55.8,1,153.37,-55.8,1,155.5,-55.8,1,157.63,-55.8,1,159.76,-55.8,2,161.89,-55.8,2,164.02,-55.8,1,166.15,-55.8,1,168.28,-55.8,1,170.41,-55.8,1,172.54,-55.8,1,174.67,-55.8,1,176.8,-55.8,1,178.93,-55.8,1,181.03,-54.6,1,183.1,-54.6,1,185.17,-54.6,1,
  187.24,-54.6,1,189.31,-54.6,1,191.38,-54.6,1,193.45,-54.6,1,197.59,-54.6,1,199.66,-54.6,1,201.72,-54.6,1,203.79,-54.6,1,205.86,-54.6,1,207.93,-54.6,1,210,-54.6,1,212.07,-54.6,1,214.14,-54.6,1,216.21,-54.6,1,218.28,-54.6,1,220.34,-54.6,1,222.41,-54.6,1,224.48,-54.6,1,226.55,-54.6,1,228.62,-54.6,1,
  230.69,-54.6,1,232.76,-54.6,1,236.9,-54.6,1,238.97,-54.6,1,241.03,-54.6,3,243.1,-54.6,4,245.17,-54.6,4,247.24,-54.6,2,249.31,-54.6,2,251.38,-54.6,2,253.45,-54.6,2,255.52,-54.6,1,129.31,-54.6,1,131.38,-54.6,1,133.45,-54.6,1,135.52,-54.6,1,137.59,-54.6,1,139.66,-54.6,2,141.72,-54.6,2,143.79,-54.6,1,
  145.86,-54.6,1,147.93,-54.6,1,150,-54.6,1,152.07,-54.6,1,154.14,-54.6,1,156.21,-54.6,2,158.28,-54.6,2,160.34,-54.6,1,162.41,-54.6,1,164.48,-54.6,1,166.55,-54.6,1,168.62,-54.6,1,170.69,-54.6,1,172.76,-54.6,1,174.83,-54.6,1,176.9,-54.6,1,178.97,-54.6,1,181.01,-53.4,1,183.02,-53.4,1,185.03,-53.4,1,
  191.06,-53.4,1,201.12,-53.4,1,203.13,-53.4,1,205.14,-53.4,1,207.15,-53.4,1,209.16,-53.4,1,215.2,-53.4,1,217.21,-53.4,1,219.22,-53.4,1,221.23,-53.4,1,223.24,-53.4,1,225.25,-53.4,1,227.26,-53.4,1,229.27,-53.4,2,231.28,-53.4,1,233.3,-53.4,1,237.32,-53.4,1,239.33,-53.4,1,241.34,-53.4,3,243.35,-53.4,5,
  245.36,-53.4,4,247.37,-53.4,4,249.39,-53.4,3,251.4,-53.4,2,253.41,-53.4,2,255.42,-53.4,1,257.43,-53.4,1,128.72,-53.4,1,130.73,-53.4,1,132.74,-53.4,1,134.75,-53.4,1,136.76,-53.4,2,138.77,-53.4,2,140.78,-53.4,2,142.79,-53.4,1,144.8,-53.4,1,146.82,-53.4,1,148.83,-53.4,1,150.84,-53.4,1,152.85,-53.4,1,
  154.86,-53.4,1,156.87,-53.4,1,158.88,-53.4,1,160.89,-53.4,1,162.91,-53.4,1,164.92,-53.4,1,166.93,-53.4,1,168.94,-53.4,1,170.95,-53.4,1,172.96,-53.4,1,174.97,-53.4,1,176.98,-53.4,1,178.99,-53.4,1,180.98,-52.2,1,182.93,-52.2,1,204.46,-52.2,1,206.41,-52.2,1,216.2,-52.2,1,218.15,-52.2,1,220.11,-52.2,1,
  222.07,-52.2,1,224.02,-52.2,1,225.98,-52.2,1,227.93,-52.2,2,229.89,-52.2,1,231.85,-52.2,2,233.8,-52.2,1,235.76,-52.2,1,241.63,-52.2,2,243.59,-52.2,4,245.54,-52.2,5,247.5,-52.2,4,249.46,-52.2,3,251.41,-52.2,3,253.37,-52.2,2,255.33,-52.2,1,257.28,-52.2,1,259.24,-52.2,1,261.2,-52.2,1,263.15,-52.2,1,
  265.11,-52.2,1,128.15,-52.2,1,130.11,-52.2,1,132.07,-52.2,1,134.02,-52.2,1,135.98,-52.2,1,137.93,-52.2,2,139.89,-52.2,1,141.85,-52.2,1,143.8,-52.2,1,145.76,-52.2,1,147.72,-52.2,1,149.67,-52.2,1,151.63,-52.2,1,153.59,-52.2,1,155.54,-52.2,1,157.5,-52.2,1,159.46,-52.2,1,161.41,-52.2,1,163.37,-52.2,1,
  165.33,-52.2,1,167.28,-52.2,1,169.24,-52.2,1,171.2,-52.2,1,173.15,-52.2,1,175.11,-52.2,1,177.07,-52.2,1,179.02,-52.2,1,215.24,-51,1,217.14,-51,1,219.05,-51,1,220.95,-51,1,222.86,-51,1,224.76,-51,1,226.67,-51,1,228.57,-51,1,230.48,-51,2,232.38,-51,2,234.29,-51,2,236.19,-51,1,
  238.1,-51,1,241.9,-51,2,243.81,-51,3,245.71,-51,2,247.62,-51,2,249.52,-51,2,251.43,-51,2,253.33,-51,2,255.24,-51,2,257.14,-51,1,259.05,-51,2,260.95,-51,1,262.86,-51,1,264.76,-51,1,266.67,-51,1,280,-51,1,120,-51,1,127.62,-51,1,129.52,-51,1,131.43,-51,1,
  133.33,-51,1,135.24,-51,1,137.14,-51,1,139.05,-51,1,140.95,-51,1,142.86,-51,1,144.76,-51,1,146.67,-51,1,148.57,-51,1,150.48,-51,1,152.38,-51,1,154.29,-51,1,156.19,-51,1,158.1,-51,1,160,-51,1,161.9,-51,1,163.81,-51,1,165.71,-51,1,167.62,-51,1,169.52,-51,1,
  171.43,-51,1,173.33,-51,1,175.24,-51,1,177.14,-51,1,179.05,-51,1,216.19,-49.8,1,218.04,-49.8,1,219.9,-49.8,1,221.75,-49.8,1,223.61,-49.8,1,225.46,-49.8,1,227.32,-49.8,1,229.18,-49.8,1,231.03,-49.8,1,232.89,-49.8,2,234.74,-49.8,2,236.6,-49.8,1,242.16,-49.8,1,244.02,-49.8,2,245.88,-49.8,1,
  247.73,-49.8,1,249.59,-49.8,1,251.44,-49.8,1,253.3,-49.8,2,255.15,-49.8,1,257.01,-49.8,1,258.87,-49.8,2,260.72,-49.8,2,262.58,-49.8,2,264.43,-49.8,1,266.29,-49.8,1,268.14,-49.8,1,270,-49.8,1,119.69,-49.8,1,121.55,-49.8,1,125.26,-49.8,1,127.11,-49.8,1,128.97,-49.8,1,130.82,-49.8,1,132.68,-49.8,1,
  134.54,-49.8,1,136.39,-49.8,1,138.25,-49.8,1,140.1,-49.8,1,141.96,-49.8,1,143.81,-49.8,1,145.67,-49.8,1,147.53,-49.8,1,149.38,-49.8,1,151.24,-49.8,1,153.09,-49.8,1,154.95,-49.8,1,156.8,-49.8,1,158.66,-49.8,1,160.52,-49.8,1,162.37,-49.8,1,164.23,-49.8,1,166.08,-49.8,1,167.94,-49.8,1,169.79,-49.8,1,
  171.65,-49.8,1,173.51,-49.8,1,175.36,-49.8,1,177.22,-49.8,1,179.07,-49.8,1,219.09,-48.6,1,220.91,-48.6,1,222.73,-48.6,1,224.55,-48.6,1,226.36,-48.6,1,228.18,-48.6,1,230,-48.6,1,231.82,-48.6,1,233.64,-48.6,1,235.45,-48.6,1,237.27,-48.6,1,242.73,-48.6,1,244.55,-48.6,1,246.36,-48.6,2,248.18,-48.6,1,
  250,-48.6,1,251.82,-48.6,1,253.64,-48.6,2,255.45,-48.6,1,257.27,-48.6,1,259.09,-48.6,2,260.91,-48.6,2,262.73,-48.6,1,264.55,-48.6,1,266.36,-48.6,1,268.18,-48.6,1,270,-48.6,1,117.27,-48.6,1,119.09,-48.6,1,120.91,-48.6,1,122.73,-48.6,1,124.55,-48.6,1,126.36,-48.6,1,128.18,-48.6,1,130,-48.6,1,
  131.82,-48.6,1,133.64,-48.6,1,135.45,-48.6,1,137.27,-48.6,1,139.09,-48.6,1,140.91,-48.6,1,142.73,-48.6,1,144.55,-48.6,1,146.36,-48.6,1,148.18,-48.6,1,150,-48.6,1,151.82,-48.6,1,153.64,-48.6,1,155.45,-48.6,1,157.27,-48.6,1,159.09,-48.6,1,160.91,-48.6,1,162.73,-48.6,1,164.55,-48.6,1,166.36,-48.6,1,
  221.67,-47.4,1,223.45,-47.4,1,225.22,-47.4,1,227,-47.4,1,228.77,-47.4,1,230.54,-47.4,1,232.32,-47.4,1,234.09,-47.4,1,235.86,-47.4,1,237.64,-47.4,1,242.96,-47.4,1,244.73,-47.4,1,246.5,-47.4,1,248.28,-47.4,1,250.05,-47.4,3,251.82,-47.4,1,253.6,-47.4,1,255.37,-47.4,1,257.14,-47.4,1,258.92,-47.4,2,
  260.69,-47.4,1,262.46,-47.4,2,264.24,-47.4,1,266.01,-47.4,1,267.78,-47.4,1,269.56,-47.4,1,271.33,-47.4,1,273.1,-47.4,1,117.04,-47.4,1,118.82,-47.4,1,120.59,-47.4,1,122.36,-47.4,1,124.14,-47.4,1,125.91,-47.4,1,127.68,-47.4,2,129.46,-47.4,2,131.23,-47.4,2,133,-47.4,2,134.78,-47.4,1,136.55,-47.4,1,
  138.33,-47.4,1,140.1,-47.4,1,141.87,-47.4,1,143.65,-47.4,1,145.42,-47.4,1,147.19,-47.4,1,148.97,-47.4,1,150.74,-47.4,1,152.51,-47.4,1,154.29,-47.4,1,156.06,-47.4,1,157.83,-47.4,1,159.61,-47.4,1,225.87,-46.2,1,227.6,-46.2,1,229.33,-46.2,1,231.06,-46.2,1,232.79,-46.2,1,234.52,-46.2,1,236.25,-46.2,1,
  237.98,-46.2,1,239.71,-46.2,1,241.44,-46.2,1,243.17,-46.2,1,244.9,-46.2,1,246.63,-46.2,1,248.37,-46.2,2,250.1,-46.2,3,251.83,-46.2,1,253.56,-46.2,1,255.29,-46.2,1,257.02,-46.2,1,258.75,-46.2,2,260.48,-46.2,2,262.21,-46.2,2,263.94,-46.2,1,265.67,-46.2,1,267.4,-46.2,1,269.13,-46.2,1,270.87,-46.2,1,
  272.6,-46.2,1,274.33,-46.2,1,116.83,-46.2,1,118.56,-46.2,1,120.29,-46.2,1,122.02,-46.2,1,123.75,-46.2,1,125.48,-46.2,1,127.21,-46.2,1,128.94,-46.2,2,130.67,-46.2,2,132.4,-46.2,2,134.13,-46.2,1,135.87,-46.2,1,137.6,-46.2,1,139.33,-46.2,1,141.06,-46.2,1,142.79,-46.2,1,144.52,-46.2,1,146.25,-46.2,1,
  147.98,-46.2,1,149.71,-46.2,1,151.44,-46.2,1,226.7,-45,1,228.4,-45,1,230.09,-45,1,231.79,-45,1,233.49,-45,1,235.19,-45,1,236.89,-45,1,238.58,-45,1,240.28,-45,1,241.98,-45,1,243.68,-45,1,245.38,-45,1,247.08,-45,1,248.77,-45,2,250.47,-45,1,252.17,-45,2,253.87,-45,1,
  255.57,-45,1,257.26,-45,1,258.96,-45,1,260.66,-45,3,262.36,-45,3,264.06,-45,1,265.75,-45,1,267.45,-45,1,269.15,-45,1,270.85,-45,1,272.55,-45,1,274.25,-45,1,275.94,-45,1,116.32,-45,1,118.02,-45,1,119.72,-45,1,121.42,-45,1,123.11,-45,1,124.81,-45,1,126.51,-45,1,
  128.21,-45,1,129.91,-45,2,131.6,-45,1,133.3,-45,1,135,-45,1,136.7,-45,1,138.4,-45,1,140.09,-45,1,141.79,-45,1,143.49,-45,1,145.19,-45,1,146.89,-45,1,148.58,-45,1,233.92,-43.8,1,235.58,-43.8,1,237.24,-43.8,2,238.89,-43.8,1,240.55,-43.8,1,242.21,-43.8,1,243.87,-43.8,1,
  245.53,-43.8,1,247.19,-43.8,1,248.85,-43.8,1,250.51,-43.8,2,252.17,-43.8,1,253.82,-43.8,1,255.48,-43.8,1,257.14,-43.8,1,258.8,-43.8,1,260.46,-43.8,2,262.12,-43.8,3,263.78,-43.8,2,265.44,-43.8,2,267.1,-43.8,1,268.76,-43.8,1,270.41,-43.8,1,272.07,-43.8,1,273.73,-43.8,1,275.39,-43.8,1,277.05,-43.8,1,
  278.71,-43.8,1,116.13,-43.8,1,117.79,-43.8,1,119.45,-43.8,1,121.11,-43.8,2,122.76,-43.8,1,124.42,-43.8,1,126.08,-43.8,1,127.74,-43.8,1,129.4,-43.8,1,131.06,-43.8,1,132.72,-43.8,1,134.38,-43.8,1,136.04,-43.8,1,137.7,-43.8,1,139.35,-43.8,1,141.01,-43.8,1,142.67,-43.8,1,144.33,-43.8,1,145.99,-43.8,1,
  236.2,-42.6,1,237.83,-42.6,1,244.34,-42.6,1,245.97,-42.6,1,247.6,-42.6,1,249.23,-42.6,1,250.86,-42.6,1,252.49,-42.6,1,254.12,-42.6,1,255.75,-42.6,1,259,-42.6,1,260.63,-42.6,2,262.26,-42.6,2,263.89,-42.6,2,265.52,-42.6,2,267.15,-42.6,2,268.78,-42.6,2,270.41,-42.6,1,272.04,-42.6,1,273.67,-42.6,1,
  275.29,-42.6,1,276.92,-42.6,1,278.55,-42.6,1,280.18,-42.6,1,117.29,-42.6,1,118.91,-42.6,1,120.54,-42.6,1,122.17,-42.6,1,123.8,-42.6,1,125.43,-42.6,1,127.06,-42.6,1,128.69,-42.6,1,130.32,-42.6,1,131.95,-42.6,1,133.57,-42.6,1,135.2,-42.6,1,136.83,-42.6,1,138.46,-42.6,1,140.09,-42.6,1,141.72,-42.6,1,
  143.35,-42.6,1,246.4,-41.4,1,248,-41.4,1,249.6,-41.4,1,251.2,-41.4,2,252.8,-41.4,2,254.4,-41.4,1,259.2,-41.4,1,260.8,-41.4,1,262.4,-41.4,2,264,-41.4,3,265.6,-41.4,3,267.2,-41.4,2,268.8,-41.4,2,270.4,-41.4,2,272,-41.4,1,273.6,-41.4,2,275.2,-41.4,1,276.8,-41.4,1,278.4,-41.4,1,
  280,-41.4,2,294.4,-41.4,1,296,-41.4,1,300.8,-41.4,1,304,-41.4,1,116.8,-41.4,1,118.4,-41.4,1,120,-41.4,2,121.6,-41.4,1,123.2,-41.4,1,124.8,-41.4,1,126.4,-41.4,1,128,-41.4,1,129.6,-41.4,1,131.2,-41.4,1,132.8,-41.4,1,134.4,-41.4,1,136,-41.4,1,137.6,-41.4,1,139.2,-41.4,1,
  140.8,-41.4,1,142.4,-41.4,1,246.81,-40.2,1,248.38,-40.2,1,249.96,-40.2,2,251.53,-40.2,3,253.1,-40.2,2,254.67,-40.2,1,259.39,-40.2,1,260.96,-40.2,2,262.53,-40.2,1,264.1,-40.2,3,265.68,-40.2,3,267.25,-40.2,3,268.82,-40.2,3,270.39,-40.2,3,271.97,-40.2,2,273.54,-40.2,1,275.11,-40.2,1,276.68,-40.2,1,
  278.25,-40.2,1,279.83,-40.2,1,281.4,-40.2,1,116.33,-40.2,1,117.9,-40.2,1,119.48,-40.2,1,121.05,-40.2,1,122.62,-40.2,1,124.19,-40.2,1,125.76,-40.2,1,127.34,-40.2,1,128.91,-40.2,1,130.48,-40.2,1,132.05,-40.2,1,133.62,-40.2,1,135.2,-40.2,1,136.77,-40.2,1,138.34,-40.2,1,139.91,-40.2,1,247.21,-39,1,
  248.76,-39,1,250.3,-39,1,251.85,-39,1,253.39,-39,1,254.94,-39,1,256.48,-39,1,258.03,-39,1,259.57,-39,1,261.12,-39,2,262.66,-39,1,264.21,-39,2,265.75,-39,3,267.3,-39,4,268.84,-39,3,270.39,-39,3,271.93,-39,2,273.48,-39,2,275.02,-39,1,276.57,-39,1,278.11,-39,1,
  279.66,-39,1,281.2,-39,1,282.75,-39,1,114.33,-39,1,115.88,-39,1,117.42,-39,1,118.97,-39,1,120.52,-39,1,122.06,-39,1,123.61,-39,1,125.15,-39,1,126.7,-39,1,128.24,-39,1,129.79,-39,1,131.33,-39,1,132.88,-39,1,134.42,-39,1,135.97,-39,1,137.51,-39,1,139.06,-39,1,
  247.59,-37.8,1,249.11,-37.8,2,250.63,-37.8,1,252.15,-37.8,1,253.67,-37.8,2,255.19,-37.8,2,256.71,-37.8,1,258.23,-37.8,1,259.75,-37.8,1,261.27,-37.8,1,262.78,-37.8,2,264.3,-37.8,1,265.82,-37.8,3,267.34,-37.8,4,268.86,-37.8,4,270.38,-37.8,4,271.9,-37.8,3,273.42,-37.8,2,274.94,-37.8,2,276.46,-37.8,1,
  277.97,-37.8,1,279.49,-37.8,1,281.01,-37.8,1,282.53,-37.8,1,284.05,-37.8,1,285.57,-37.8,1,113.92,-37.8,1,115.44,-37.8,1,116.96,-37.8,1,118.48,-37.8,1,120,-37.8,2,121.52,-37.8,1,123.04,-37.8,2,124.56,-37.8,1,126.08,-37.8,1,127.59,-37.8,1,129.11,-37.8,1,130.63,-37.8,1,132.15,-37.8,1,133.67,-37.8,1,
  135.19,-37.8,1,136.71,-37.8,1,138.23,-37.8,1,247.97,-36.6,1,249.46,-36.6,1,250.95,-36.6,1,252.45,-36.6,1,253.94,-36.6,1,255.44,-36.6,1,256.93,-36.6,1,258.42,-36.6,1,259.92,-36.6,1,261.41,-36.6,1,262.9,-36.6,1,264.4,-36.6,1,265.89,-36.6,3,267.39,-36.6,4,268.88,-36.6,4,270.37,-36.6,4,271.87,-36.6,3,
  273.36,-36.6,3,274.85,-36.6,2,276.35,-36.6,2,277.84,-36.6,1,279.34,-36.6,1,280.83,-36.6,1,282.32,-36.6,1,283.82,-36.6,1,285.31,-36.6,1,115.02,-36.6,1,116.51,-36.6,1,118.01,-36.6,1,119.5,-36.6,1,121,-36.6,1,122.49,-36.6,2,123.98,-36.6,2,125.48,-36.6,2,126.97,-36.6,2,128.46,-36.6,1,129.96,-36.6,1,
  131.45,-36.6,1,132.95,-36.6,1,134.44,-36.6,1,135.93,-36.6,1,246.86,-35.4,1,248.33,-35.4,1,249.8,-35.4,1,252.73,-35.4,1,254.2,-35.4,1,255.67,-35.4,1,257.14,-35.4,1,261.55,-35.4,1,263.02,-35.4,1,264.49,-35.4,3,265.96,-35.4,4,267.43,-35.4,5,268.9,-35.4,5,270.37,-35.4,5,271.84,-35.4,4,273.31,-35.4,3,
  274.78,-35.4,3,276.24,-35.4,2,277.71,-35.4,1,279.18,-35.4,1,280.65,-35.4,1,282.12,-35.4,1,283.59,-35.4,1,285.06,-35.4,1,286.53,-35.4,1,114.61,-35.4,1,116.08,-35.4,1,117.55,-35.4,1,119.02,-35.4,1,120.49,-35.4,1,121.96,-35.4,1,123.43,-35.4,2,124.9,-35.4,2,126.37,-35.4,2,127.84,-35.4,2,129.31,-35.4,2,
  130.78,-35.4,1,132.24,-35.4,1,133.71,-35.4,1,244.6,-34.2,1,246.05,-34.2,1,247.5,-34.2,1,248.95,-34.2,1,250.4,-34.2,1,251.85,-34.2,1,253.31,-34.2,2,254.76,-34.2,2,256.21,-34.2,3,257.66,-34.2,2,259.11,-34.2,1,262.02,-34.2,1,263.47,-34.2,1,264.92,-34.2,3,266.37,-34.2,4,267.82,-34.2,5,269.27,-34.2,5,
  270.73,-34.2,5,272.18,-34.2,4,273.63,-34.2,4,275.08,-34.2,3,276.53,-34.2,2,277.98,-34.2,2,279.44,-34.2,1,280.89,-34.2,1,282.34,-34.2,1,283.79,-34.2,1,285.24,-34.2,1,286.69,-34.2,1,112.5,-34.2,1,113.95,-34.2,1,115.4,-34.2,1,116.85,-34.2,1,118.31,-34.2,1,119.76,-34.2,1,121.21,-34.2,1,122.66,-34.2,2,
  124.11,-34.2,3,125.56,-34.2,2,127.02,-34.2,1,128.47,-34.2,2,129.92,-34.2,1,131.37,-34.2,1,132.82,-34.2,1,243.57,-33,1,245,-33,1,246.43,-33,1,247.86,-33,1,249.29,-33,1,250.71,-33,1,252.14,-33,2,253.57,-33,3,255,-33,4,256.43,-33,4,257.86,-33,3,259.29,-33,1,262.14,-33,1,
  263.57,-33,1,265,-33,1,266.43,-33,3,267.86,-33,4,269.29,-33,4,270.71,-33,4,272.14,-33,4,273.57,-33,4,275,-33,3,276.43,-33,3,277.86,-33,2,279.29,-33,2,280.71,-33,1,282.14,-33,1,283.57,-33,1,285,-33,1,286.43,-33,1,305,-33,1,110.71,-33,1,112.14,-33,1,
  113.57,-33,1,115,-33,1,116.43,-33,1,117.86,-33,1,119.29,-33,1,120.71,-33,1,122.14,-33,1,123.57,-33,3,125,-33,3,126.43,-33,2,127.86,-33,2,129.29,-33,1,130.71,-33,1,132.14,-33,1,242.82,-31.8,1,244.24,-31.8,1,245.65,-31.8,1,247.06,-31.8,1,248.47,-31.8,1,249.88,-31.8,2,
  251.29,-31.8,1,252.71,-31.8,2,254.12,-31.8,3,255.53,-31.8,4,256.94,-31.8,4,258.35,-31.8,3,259.76,-31.8,1,261.18,-31.8,1,262.59,-31.8,1,264,-31.8,1,265.41,-31.8,1,266.82,-31.8,2,268.24,-31.8,4,269.65,-31.8,4,271.06,-31.8,5,272.47,-31.8,4,273.88,-31.8,4,275.29,-31.8,3,276.71,-31.8,3,278.12,-31.8,2,
  279.53,-31.8,2,280.94,-31.8,2,282.35,-31.8,1,283.76,-31.8,1,285.18,-31.8,1,286.59,-31.8,1,110.12,-31.8,2,111.53,-31.8,2,112.94,-31.8,1,114.35,-31.8,2,115.76,-31.8,1,117.18,-31.8,1,118.59,-31.8,1,120,-31.8,3,121.41,-31.8,2,122.82,-31.8,2,124.24,-31.8,2,125.65,-31.8,2,127.06,-31.8,2,128.47,-31.8,1,
  129.88,-31.8,1,131.29,-31.8,1,242.09,-30.6,1,243.49,-30.6,1,244.88,-30.6,1,246.28,-30.6,1,247.67,-30.6,1,249.07,-30.6,1,250.47,-30.6,1,251.86,-30.6,1,253.26,-30.6,3,254.65,-30.6,3,256.05,-30.6,3,257.44,-30.6,3,258.84,-30.6,2,260.23,-30.6,2,261.63,-30.6,2,263.02,-30.6,1,265.81,-30.6,1,267.21,-30.6,4,
  268.6,-30.6,4,270,-30.6,4,271.4,-30.6,5,272.79,-30.6,5,274.19,-30.6,4,275.58,-30.6,3,276.98,-30.6,3,278.37,-30.6,3,279.77,-30.6,2,281.16,-30.6,2,282.56,-30.6,1,283.95,-30.6,1,285.35,-30.6,1,286.74,-30.6,1,109.53,-30.6,1,110.93,-30.6,1,112.33,-30.6,2,113.72,-30.6,2,115.12,-30.6,2,116.51,-30.6,1,
  117.91,-30.6,1,119.3,-30.6,2,120.7,-30.6,3,122.09,-30.6,2,123.49,-30.6,2,124.88,-30.6,2,126.28,-30.6,2,127.67,-30.6,1,129.07,-30.6,1,130.47,-30.6,1,131.86,-30.6,1,241.38,-29.4,1,242.76,-29.4,1,244.14,-29.4,1,245.52,-29.4,1,246.9,-29.4,1,248.28,-29.4,1,249.66,-29.4,1,251.03,-29.4,2,252.41,-29.4,3,
  253.79,-29.4,3,255.17,-29.4,4,256.55,-29.4,3,257.93,-29.4,4,259.31,-29.4,3,260.69,-29.4,3,262.07,-29.4,2,263.45,-29.4,2,264.83,-29.4,1,266.21,-29.4,2,267.59,-29.4,5,268.97,-29.4,5,270.34,-29.4,5,271.72,-29.4,5,273.1,-29.4,5,274.48,-29.4,5,275.86,-29.4,4,277.24,-29.4,3,278.62,-29.4,3,280,-29.4,3,
  281.38,-29.4,2,282.76,-29.4,1,284.14,-29.4,1,285.52,-29.4,1,286.9,-29.4,1,108.97,-29.4,1,110.34,-29.4,1,111.72,-29.4,1,113.1,-29.4,2,114.48,-29.4,2,115.86,-29.4,2,117.24,-29.4,2,118.62,-29.4,2,120,-29.4,2,121.38,-29.4,2,122.76,-29.4,2,124.14,-29.4,2,125.52,-29.4,2,126.9,-29.4,1,128.28,-29.4,1,
  129.66,-29.4,1,131.03,-29.4,1,240.68,-28.2,1,242.05,-28.2,1,243.41,-28.2,1,244.77,-28.2,1,246.14,-28.2,1,247.5,-28.2,1,248.86,-28.2,1,250.23,-28.2,1,251.59,-28.2,2,252.95,-28.2,3,254.32,-28.2,3,255.68,-28.2,4,257.05,-28.2,3,258.41,-28.2,3,259.77,-28.2,2,261.14,-28.2,3,262.5,-28.2,2,263.86,-28.2,1,
  265.23,-28.2,1,266.59,-28.2,2,267.95,-28.2,4,269.32,-28.2,5,270.68,-28.2,5,272.05,-28.2,5,273.41,-28.2,5,274.77,-28.2,5,276.14,-28.2,4,277.5,-28.2,3,278.86,-28.2,3,280.23,-28.2,2,281.59,-28.2,2,282.95,-28.2,1,284.32,-28.2,1,285.68,-28.2,1,287.05,-28.2,1,108.41,-28.2,1,109.77,-28.2,1,111.14,-28.2,1,
  112.5,-28.2,2,113.86,-28.2,2,115.23,-28.2,2,116.59,-28.2,2,117.95,-28.2,2,119.32,-28.2,2,120.68,-28.2,2,122.05,-28.2,2,123.41,-28.2,2,124.77,-28.2,1,126.14,-28.2,1,127.5,-28.2,1,128.86,-28.2,1,130.23,-28.2,1,131.59,-28.2,1,241.35,-27,1,242.7,-27,1,244.04,-27,1,245.39,-27,1,246.74,-27,1,
  248.09,-27,1,249.44,-27,1,250.79,-27,2,252.13,-27,2,253.48,-27,3,254.83,-27,3,256.18,-27,3,257.53,-27,1,258.88,-27,1,260.22,-27,1,261.57,-27,1,262.92,-27,1,264.27,-27,1,265.62,-27,1,266.97,-27,1,268.31,-27,2,269.66,-27,4,271.01,-27,5,272.36,-27,5,273.71,-27,5,
  275.06,-27,5,276.4,-27,4,277.75,-27,3,279.1,-27,2,280.45,-27,2,281.8,-27,2,283.15,-27,1,284.49,-27,1,285.84,-27,1,287.19,-27,1,288.54,-27,1,107.87,-27,1,109.21,-27,2,110.56,-27,2,111.91,-27,1,113.26,-27,1,114.61,-27,2,115.96,-27,3,117.3,-27,2,118.65,-27,2,
  120,-27,2,121.35,-27,2,122.7,-27,2,124.04,-27,2,125.39,-27,1,126.74,-27,1,128.09,-27,1,129.44,-27,1,130.79,-27,1,240.67,-25.8,1,242,-25.8,1,243.33,-25.8,1,244.67,-25.8,1,246,-25.8,1,247.33,-25.8,1,248.67,-25.8,1,250,-25.8,1,251.33,-25.8,2,252.67,-25.8,2,254,-25.8,3,
  255.33,-25.8,3,256.67,-25.8,3,258,-25.8,2,259.33,-25.8,3,260.67,-25.8,2,264.67,-25.8,1,266,-25.8,1,267.33,-25.8,2,268.67,-25.8,2,270,-25.8,2,271.33,-25.8,4,272.67,-25.8,5,274,-25.8,5,275.33,-25.8,4,276.67,-25.8,4,278,-25.8,2,279.33,-25.8,2,280.67,-25.8,2,282,-25.8,1,283.33,-25.8,1,
  284.67,-25.8,1,286,-25.8,1,287.33,-25.8,1,288.67,-25.8,1,290,-25.8,1,314,-25.8,1,106,-25.8,1,107.33,-25.8,1,108.67,-25.8,1,110,-25.8,2,111.33,-25.8,1,112.67,-25.8,2,114,-25.8,2,115.33,-25.8,2,116.67,-25.8,3,118,-25.8,2,119.33,-25.8,2,120.67,-25.8,2,122,-25.8,2,123.33,-25.8,1,
  124.67,-25.8,1,126,-25.8,1,127.33,-25.8,1,128.67,-25.8,1,130,-25.8,1,241.32,-24.6,1,242.64,-24.6,1,243.96,-24.6,1,245.27,-24.6,1,246.59,-24.6,1,247.91,-24.6,1,249.23,-24.6,1,250.55,-24.6,1,251.87,-24.6,1,253.19,-24.6,2,254.51,-24.6,2,255.82,-24.6,3,257.14,-24.6,2,258.46,-24.6,1,259.78,-24.6,2,
  261.1,-24.6,2,263.74,-24.6,2,265.05,-24.6,2,266.37,-24.6,2,267.69,-24.6,2,269.01,-24.6,2,270.33,-24.6,2,271.65,-24.6,2,272.97,-24.6,4,274.29,-24.6,5,275.6,-24.6,4,276.92,-24.6,4,278.24,-24.6,3,279.56,-24.6,2,280.88,-24.6,2,282.2,-24.6,1,283.52,-24.6,1,284.84,-24.6,1,286.15,-24.6,1,287.47,-24.6,1,
  288.79,-24.6,1,290.11,-24.6,1,102.86,-24.6,1,104.18,-24.6,1,105.49,-24.6,1,106.81,-24.6,1,108.13,-24.6,1,109.45,-24.6,2,110.77,-24.6,1,112.09,-24.6,1,113.41,-24.6,1,114.73,-24.6,2,116.04,-24.6,3,117.36,-24.6,2,118.68,-24.6,2,120,-24.6,2,121.32,-24.6,2,122.64,-24.6,1,123.96,-24.6,1,125.27,-24.6,1,
  126.59,-24.6,1,127.91,-24.6,1,129.23,-24.6,1,242.18,-23.4,1,243.49,-23.4,1,244.8,-23.4,1,246.11,-23.4,1,247.42,-23.4,1,248.73,-23.4,1,250.04,-23.4,1,251.35,-23.4,1,252.65,-23.4,1,253.96,-23.4,1,255.27,-23.4,2,256.58,-23.4,2,257.89,-23.4,2,259.2,-23.4,2,260.51,-23.4,2,261.82,-23.4,1,263.13,-23.4,2,
  264.44,-23.4,3,265.75,-23.4,4,267.05,-23.4,2,268.36,-23.4,1,269.67,-23.4,2,270.98,-23.4,2,272.29,-23.4,2,273.6,-23.4,4,274.91,-23.4,5,276.22,-23.4,4,277.53,-23.4,4,278.84,-23.4,3,280.15,-23.4,2,281.45,-23.4,1,282.76,-23.4,2,284.07,-23.4,1,285.38,-23.4,1,286.69,-23.4,1,288,-23.4,1,289.31,-23.4,1,
  103.42,-23.4,1,104.73,-23.4,1,106.04,-23.4,1,107.35,-23.4,1,108.65,-23.4,1,109.96,-23.4,1,111.27,-23.4,1,112.58,-23.4,1,113.89,-23.4,2,115.2,-23.4,2,116.51,-23.4,2,117.82,-23.4,2,119.13,-23.4,2,120.44,-23.4,1,121.75,-23.4,2,123.05,-23.4,1,124.36,-23.4,1,125.67,-23.4,1,126.98,-23.4,1,128.29,-23.4,1,
  242.81,-22.2,1,244.1,-22.2,1,245.4,-22.2,1,246.69,-22.2,1,247.99,-22.2,1,249.28,-22.2,1,250.58,-22.2,1,251.87,-22.2,1,253.17,-22.2,1,254.46,-22.2,1,255.76,-22.2,1,257.05,-22.2,1,258.35,-22.2,1,259.64,-22.2,2,260.94,-22.2,1,262.23,-22.2,2,263.53,-22.2,3,264.82,-22.2,3,266.12,-22.2,3,267.41,-22.2,3,
  268.71,-22.2,1,270,-22.2,2,271.29,-22.2,2,272.59,-22.2,3,273.88,-22.2,4,275.18,-22.2,4,276.47,-22.2,4,277.77,-22.2,4,279.06,-22.2,3,280.36,-22.2,2,281.65,-22.2,2,282.95,-22.2,1,284.24,-22.2,1,285.54,-22.2,1,286.83,-22.2,1,288.13,-22.2,1,289.42,-22.2,1,102.95,-22.2,1,104.24,-22.2,1,105.54,-22.2,1,
  106.83,-22.2,1,108.13,-22.2,1,109.42,-22.2,1,110.72,-22.2,1,112.01,-22.2,1,113.31,-22.2,2,114.6,-22.2,2,115.9,-22.2,2,117.19,-22.2,2,118.49,-22.2,1,119.78,-22.2,1,121.08,-22.2,1,122.37,-22.2,1,123.67,-22.2,1,124.96,-22.2,1,126.26,-22.2,1,243.64,-21,1,244.93,-21,1,246.21,-21,1,247.5,-21,1,
  248.79,-21,1,250.07,-21,1,251.36,-21,1,252.64,-21,1,253.93,-21,1,255.21,-21,2,256.5,-21,1,257.79,-21,2,259.07,-21,2,260.36,-21,2,261.64,-21,2,262.93,-21,3,264.21,-21,3,265.5,-21,3,266.79,-21,2,268.07,-21,2,269.36,-21,1,270.64,-21,1,271.93,-21,2,273.21,-21,3,
  274.5,-21,2,275.79,-21,3,277.07,-21,3,278.36,-21,3,279.64,-21,3,280.93,-21,2,282.21,-21,2,283.5,-21,1,284.79,-21,1,286.07,-21,1,287.36,-21,1,288.64,-21,1,289.93,-21,1,103.5,-21,1,104.79,-21,1,106.07,-21,1,107.36,-21,1,108.64,-21,1,109.93,-21,1,111.21,-21,2,
  112.5,-21,2,113.79,-21,2,115.07,-21,2,116.36,-21,1,117.64,-21,1,118.93,-21,1,120.21,-21,1,121.5,-21,1,122.79,-21,1,124.07,-21,1,125.36,-21,1,244.47,-19.8,1,245.74,-19.8,1,247.02,-19.8,1,248.3,-19.8,1,249.57,-19.8,1,250.85,-19.8,1,252.13,-19.8,1,253.4,-19.8,1,254.68,-19.8,2,
  255.96,-19.8,2,257.23,-19.8,2,258.51,-19.8,3,259.79,-19.8,2,261.06,-19.8,2,262.34,-19.8,2,263.62,-19.8,2,264.89,-19.8,3,266.17,-19.8,3,267.45,-19.8,3,268.72,-19.8,2,270,-19.8,1,271.28,-19.8,1,272.55,-19.8,2,273.83,-19.8,1,275.11,-19.8,2,276.38,-19.8,3,277.66,-19.8,3,278.94,-19.8,3,280.21,-19.8,2,
  281.49,-19.8,2,282.77,-19.8,2,284.04,-19.8,2,285.32,-19.8,1,286.6,-19.8,1,287.87,-19.8,1,289.15,-19.8,1,290.43,-19.8,1,104.04,-19.8,1,105.32,-19.8,1,106.6,-19.8,1,107.87,-19.8,1,109.15,-19.8,1,110.43,-19.8,2,111.7,-19.8,1,112.98,-19.8,1,114.26,-19.8,1,115.53,-19.8,1,116.81,-19.8,1,118.09,-19.8,1,
  119.36,-19.8,1,120.64,-19.8,1,121.91,-19.8,1,123.19,-19.8,1,124.47,-19.8,1,249.08,-18.6,1,250.35,-18.6,1,251.62,-18.6,1,252.89,-18.6,1,254.15,-18.6,1,255.42,-18.6,1,256.69,-18.6,2,257.96,-18.6,3,259.23,-18.6,2,260.49,-18.6,2,261.76,-18.6,3,263.03,-18.6,4,264.3,-18.6,4,265.56,-18.6,3,266.83,-18.6,3,
  268.1,-18.6,2,269.37,-18.6,1,270.63,-18.6,1,271.9,-18.6,3,273.17,-18.6,4,274.44,-18.6,2,275.7,-18.6,3,276.97,-18.6,3,278.24,-18.6,3,279.51,-18.6,2,280.77,-18.6,3,282.04,-18.6,3,283.31,-18.6,2,284.58,-18.6,1,285.85,-18.6,1,287.11,-18.6,1,288.38,-18.6,1,289.65,-18.6,1,290.92,-18.6,1,103.31,-18.6,1,
  104.58,-18.6,1,105.85,-18.6,1,107.11,-18.6,1,108.38,-18.6,1,109.65,-18.6,1,110.92,-18.6,1,112.18,-18.6,1,113.45,-18.6,1,114.72,-18.6,1,115.99,-18.6,1,117.25,-18.6,1,118.52,-18.6,1,119.79,-18.6,1,121.06,-18.6,1,122.32,-18.6,1,249.86,-17.4,1,251.12,-17.4,1,252.38,-17.4,1,253.64,-17.4,1,254.9,-17.4,1,
  256.15,-17.4,1,257.41,-17.4,2,258.67,-17.4,3,259.93,-17.4,3,261.19,-17.4,3,262.45,-17.4,4,263.71,-17.4,4,264.97,-17.4,4,266.22,-17.4,4,267.48,-17.4,3,268.74,-17.4,2,270,-17.4,2,271.26,-17.4,1,272.52,-17.4,2,273.78,-17.4,2,275.03,-17.4,3,276.29,-17.4,3,277.55,-17.4,3,278.81,-17.4,3,280.07,-17.4,3,
  281.33,-17.4,2,282.59,-17.4,2,283.85,-17.4,2,285.1,-17.4,2,286.36,-17.4,1,287.62,-17.4,1,288.88,-17.4,1,290.14,-17.4,1,103.85,-17.4,1,105.1,-17.4,1,106.36,-17.4,1,107.62,-17.4,1,108.88,-17.4,1,110.14,-17.4,1,111.4,-17.4,1,112.66,-17.4,1,113.92,-17.4,1,115.17,-17.4,1,116.43,-17.4,1,117.69,-17.4,1,
  118.95,-17.4,1,120.21,-17.4,1,254.38,-16.2,1,255.63,-16.2,1,256.88,-16.2,1,258.13,-16.2,2,259.38,-16.2,2,260.63,-16.2,3,261.88,-16.2,3,263.13,-16.2,3,264.38,-16.2,4,265.63,-16.2,3,266.88,-16.2,3,268.13,-16.2,3,269.38,-16.2,3,270.63,-16.2,2,271.88,-16.2,2,273.13,-16.2,3,274.38,-16.2,2,275.63,-16.2,2,
  276.88,-16.2,3,278.13,-16.2,2,279.38,-16.2,3,280.63,-16.2,2,281.88,-16.2,2,283.13,-16.2,2,284.38,-16.2,1,285.63,-16.2,1,286.88,-16.2,1,288.13,-16.2,1,289.38,-16.2,1,290.63,-16.2,2,293.13,-16.2,1,103.13,-16.2,1,104.38,-16.2,1,105.63,-16.2,1,106.88,-16.2,1,108.13,-16.2,1,109.38,-16.2,1,110.63,-16.2,1,
  111.88,-16.2,1,113.13,-16.2,1,115.63,-16.2,1,116.88,-16.2,1,118.13,-16.2,1,119.38,-16.2,1,256.34,-15,1,257.59,-15,1,258.83,-15,1,260.07,-15,2,261.31,-15,2,262.55,-15,3,263.79,-15,3,265.03,-15,3,266.28,-15,3,267.52,-15,3,268.76,-15,3,270,-15,2,271.24,-15,2,272.48,-15,3,
  273.72,-15,2,274.97,-15,1,276.21,-15,3,277.45,-15,3,278.69,-15,3,279.93,-15,3,281.17,-15,2,282.41,-15,2,283.66,-15,1,284.9,-15,1,286.14,-15,1,287.38,-15,1,288.62,-15,1,289.86,-15,1,103.66,-15,1,104.9,-15,1,106.14,-15,1,107.38,-15,1,108.62,-15,1,109.86,-15,1,
  111.1,-15,1,112.34,-15,1,113.59,-15,1,114.83,-15,1,116.07,-15,1,117.31,-15,1,258.56,-13.8,1,259.79,-13.8,1,261.03,-13.8,1,262.27,-13.8,2,263.51,-13.8,3,264.74,-13.8,3,265.98,-13.8,3,267.22,-13.8,2,268.45,-13.8,2,269.69,-13.8,1,270.93,-13.8,1,272.16,-13.8,1,273.4,-13.8,1,274.64,-13.8,1,
  275.88,-13.8,2,277.11,-13.8,4,278.35,-13.8,3,279.59,-13.8,1,280.82,-13.8,1,282.06,-13.8,2,283.3,-13.8,1,284.54,-13.8,2,285.77,-13.8,1,287.01,-13.8,1,288.25,-13.8,1,289.48,-13.8,1,290.72,-13.8,1,102.68,-13.8,1,103.92,-13.8,1,105.15,-13.8,1,106.39,-13.8,1,107.63,-13.8,1,108.87,-13.8,1,110.1,-13.8,1,
  111.34,-13.8,2,112.58,-13.8,1,113.81,-13.8,1,115.05,-13.8,1,116.29,-13.8,1,259.25,-12.6,1,260.48,-12.6,1,261.71,-12.6,1,262.94,-12.6,1,264.16,-12.6,2,265.39,-12.6,2,266.62,-12.6,2,267.85,-12.6,2,269.08,-12.6,1,270.31,-12.6,1,271.54,-12.6,1,272.76,-12.6,1,273.99,-12.6,2,275.22,-12.6,1,276.45,-12.6,2,
  277.68,-12.6,3,278.91,-12.6,1,280.14,-12.6,1,281.37,-12.6,1,282.59,-12.6,2,283.82,-12.6,1,285.05,-12.6,1,286.28,-12.6,1,287.51,-12.6,1,288.74,-12.6,1,289.97,-12.6,1,103.21,-12.6,1,104.44,-12.6,1,105.67,-12.6,1,106.89,-12.6,1,108.12,-12.6,1,109.35,-12.6,1,110.58,-12.6,1,111.81,-12.6,1,113.04,-12.6,1,
  114.27,-12.6,1,115.49,-12.6,1,262.65,-11.4,1,263.88,-11.4,1,265.1,-11.4,1,266.33,-11.4,1,267.55,-11.4,1,268.78,-11.4,1,270,-11.4,1,271.22,-11.4,1,272.45,-11.4,1,273.67,-11.4,1,274.9,-11.4,2,276.12,-11.4,1,277.35,-11.4,1,278.57,-11.4,1,279.8,-11.4,2,281.02,-11.4,2,282.24,-11.4,2,283.47,-11.4,1,
  284.69,-11.4,1,285.92,-11.4,1,287.14,-11.4,1,288.37,-11.4,1,289.59,-11.4,1,290.82,-11.4,1,102.24,-11.4,1,103.47,-11.4,1,104.69,-11.4,1,105.92,-11.4,1,107.14,-11.4,1,108.37,-11.4,1,109.59,-11.4,1,110.82,-11.4,1,112.04,-11.4,1,113.27,-11.4,1,114.49,-11.4,1,264.81,-10.2,1,266.03,-10.2,1,267.25,-10.2,1,
  268.47,-10.2,1,269.69,-10.2,1,270.92,-10.2,1,272.14,-10.2,1,273.36,-10.2,1,274.58,-10.2,1,275.8,-10.2,1,279.46,-10.2,2,280.68,-10.2,3,281.9,-10.2,3,283.12,-10.2,3,284.34,-10.2,2,285.56,-10.2,1,286.78,-10.2,1,288,-10.2,1,289.22,-10.2,1,290.44,-10.2,1,101.29,-10.2,1,102.51,-10.2,1,103.73,-10.2,1,
  104.95,-10.2,1,106.17,-10.2,1,107.39,-10.2,1,108.61,-10.2,1,109.83,-10.2,1,111.05,-10.2,1,112.27,-10.2,1,113.49,-10.2,1,114.71,-10.2,1,266.96,-9,1,268.18,-9,1,269.39,-9,1,270.61,-9,1,271.82,-9,1,273.04,-9,1,274.26,-9,1,275.47,-9,1,276.69,-9,1,277.91,-9,1,279.12,-9,2,
  280.34,-9,3,281.55,-9,3,282.77,-9,4,283.99,-9,3,285.2,-9,2,286.42,-9,1,287.64,-9,1,288.85,-9,1,290.07,-9,1,100.34,-9,1,101.55,-9,1,102.77,-9,1,103.99,-9,1,105.2,-9,1,106.42,-9,1,107.64,-9,1,108.85,-9,1,110.07,-9,1,111.28,-9,1,112.5,-9,1,
  113.72,-9,1,269.09,-7.8,1,270.3,-7.8,1,271.52,-7.8,1,272.73,-7.8,1,273.94,-7.8,1,275.15,-7.8,1,276.36,-7.8,1,277.58,-7.8,1,278.79,-7.8,1,280,-7.8,4,281.21,-7.8,4,282.42,-7.8,5,283.64,-7.8,4,284.85,-7.8,3,286.06,-7.8,2,287.27,-7.8,1,288.48,-7.8,1,289.7,-7.8,1,290.91,-7.8,1,
  98.18,-7.8,1,99.39,-7.8,1,100.61,-7.8,1,101.82,-7.8,1,103.03,-7.8,1,104.24,-7.8,1,105.45,-7.8,1,106.67,-7.8,1,107.88,-7.8,1,109.09,-7.8,1,110.3,-7.8,1,111.52,-7.8,1,112.73,-7.8,1,113.94,-7.8,1,271.21,-6.6,1,272.42,-6.6,1,273.62,-6.6,1,274.83,-6.6,1,276.04,-6.6,1,277.25,-6.6,2,
  278.46,-6.6,1,279.66,-6.6,4,280.87,-6.6,5,282.08,-6.6,4,283.29,-6.6,4,284.5,-6.6,3,285.7,-6.6,2,286.91,-6.6,1,288.12,-6.6,1,289.33,-6.6,1,290.54,-6.6,1,97.25,-6.6,1,98.46,-6.6,1,99.66,-6.6,1,100.87,-6.6,1,102.08,-6.6,1,103.29,-6.6,1,104.5,-6.6,1,105.7,-6.6,1,106.91,-6.6,1,
  108.12,-6.6,1,109.33,-6.6,1,110.54,-6.6,1,111.74,-6.6,1,112.95,-6.6,1,272.11,-5.4,1,273.31,-5.4,2,274.52,-5.4,1,275.72,-5.4,1,276.92,-5.4,1,278.13,-5.4,1,279.33,-5.4,2,280.54,-5.4,4,281.74,-5.4,3,282.94,-5.4,3,284.15,-5.4,3,285.35,-5.4,2,286.56,-5.4,1,287.76,-5.4,1,288.96,-5.4,1,
  290.17,-5.4,1,95.12,-5.4,1,96.32,-5.4,1,97.53,-5.4,1,98.73,-5.4,1,99.93,-5.4,1,101.14,-5.4,1,102.34,-5.4,1,103.55,-5.4,1,104.75,-5.4,1,105.95,-5.4,1,107.16,-5.4,1,108.36,-5.4,1,109.57,-5.4,1,110.77,-5.4,1,111.97,-5.4,1,273.31,-4.2,1,274.52,-4.2,1,275.72,-4.2,1,276.92,-4.2,1,
  278.13,-4.2,1,279.33,-4.2,2,280.54,-4.2,2,281.74,-4.2,1,282.94,-4.2,2,284.15,-4.2,2,285.35,-4.2,1,286.56,-4.2,1,287.76,-4.2,1,288.96,-4.2,1,290.17,-4.2,1,93.91,-4.2,1,95.12,-4.2,1,96.32,-4.2,1,97.53,-4.2,1,98.73,-4.2,1,99.93,-4.2,1,101.14,-4.2,1,102.34,-4.2,1,103.55,-4.2,1,
  104.75,-4.2,1,105.95,-4.2,1,107.16,-4.2,1,108.36,-4.2,1,109.57,-4.2,1,110.77,-4.2,1,111.97,-4.2,1,276.6,-3,1,277.8,-3,1,279,-3,2,280.2,-3,1,281.4,-3,1,282.6,-3,1,283.8,-3,2,285,-3,2,286.2,-3,1,287.4,-3,1,288.6,-3,1,289.8,-3,2,291,-3,1,
  93,-3,1,94.2,-3,1,95.4,-3,1,96.6,-3,1,97.8,-3,1,99,-3,1,100.2,-3,1,101.4,-3,1,102.6,-3,1,103.8,-3,1,105,-3,1,106.2,-3,1,107.4,-3,1,108.6,-3,1,109.8,-3,1,111,-3,1,277.8,-1.8,1,279,-1.8,1,280.2,-1.8,2,281.4,-1.8,1,
  282.6,-1.8,1,283.8,-1.8,2,285,-1.8,3,286.2,-1.8,2,287.4,-1.8,2,288.6,-1.8,2,289.8,-1.8,3,291,-1.8,2,292.2,-1.8,1,93,-1.8,1,94.2,-1.8,1,95.4,-1.8,1,96.6,-1.8,1,97.8,-1.8,1,99,-1.8,1,100.2,-1.8,1,101.4,-1.8,1,102.6,-1.8,1,103.8,-1.8,1,105,-1.8,1,
  106.2,-1.8,1,107.4,-1.8,1,108.6,-1.8,1,109.8,-1.8,1,111,-1.8,1,269.4,-0.6,1,270.6,-0.6,1,271.8,-0.6,1,273,-0.6,1,274.2,-0.6,1,279,-0.6,1,280.2,-0.6,1,281.4,-0.6,1,282.6,-0.6,3,283.8,-0.6,3,285,-0.6,3,286.2,-0.6,3,287.4,-0.6,2,288.6,-0.6,3,289.8,-0.6,3,
  291,-0.6,2,292.2,-0.6,1,94.2,-0.6,1,95.4,-0.6,1,96.6,-0.6,1,97.8,-0.6,1,99,-0.6,1,100.2,-0.6,1,101.4,-0.6,1,102.6,-0.6,1,103.8,-0.6,1,105,-0.6,1,106.2,-0.6,1,107.4,-0.6,1,108.6,-0.6,1,109.8,-0.6,1,111,-0.6,1,268.2,0.6,1,269.4,0.6,1,270.6,0.6,1,
  271.8,0.6,1,273,0.6,1,274.2,0.6,1,275.4,0.6,1,280.2,0.6,1,281.4,0.6,1,282.6,0.6,1,283.8,0.6,1,285,0.6,2,286.2,0.6,2,287.4,0.6,3,288.6,0.6,2,289.8,0.6,3,291,0.6,1,292.2,0.6,1,293.4,0.6,1,95.4,0.6,1,96.6,0.6,1,97.8,0.6,1,99,0.6,1,
  100.2,0.6,1,101.4,0.6,1,102.6,0.6,1,103.8,0.6,1,105,0.6,1,106.2,0.6,1,107.4,0.6,1,108.6,0.6,1,109.8,0.6,1,267,1.8,1,268.2,1.8,1,269.4,1.8,1,270.6,1.8,1,271.8,1.8,2,273,1.8,1,274.2,1.8,1,275.4,1.8,1,276.6,1.8,1,281.4,1.8,1,285,1.8,1,
  286.2,1.8,2,287.4,1.8,3,288.6,1.8,2,289.8,1.8,3,291,1.8,2,292.2,1.8,1,293.4,1.8,1,95.4,1.8,1,96.6,1.8,1,97.8,1.8,1,99,1.8,1,100.2,1.8,1,101.4,1.8,1,102.6,1.8,1,103.8,1.8,1,105,1.8,1,106.2,1.8,1,107.4,1.8,1,108.6,1.8,1,109.8,1.8,1,
  267,3,1,268.2,3,1,269.4,3,1,270.6,3,1,271.8,3,1,273,3,1,274.2,3,1,275.4,3,1,276.6,3,1,277.8,3,1,279,3,1,280.2,3,1,285,3,1,286.2,3,3,287.4,3,3,288.6,3,2,289.8,3,3,291,3,3,292.2,3,2,293.4,3,1,
  294.6,3,1,94.2,3,1,95.4,3,1,96.6,3,1,97.8,3,1,99,3,1,100.2,3,1,101.4,3,1,102.6,3,1,103.8,3,1,105,3,1,106.2,3,1,107.4,3,1,108.6,3,1,109.8,3,1,268.49,4.2,1,269.7,4.2,1,270.9,4.2,1,272.11,4.2,1,273.31,4.2,2,
  274.52,4.2,1,275.72,4.2,1,276.92,4.2,1,278.13,4.2,1,279.33,4.2,1,280.54,4.2,1,285.35,4.2,1,286.56,4.2,2,287.76,4.2,2,288.96,4.2,2,290.17,4.2,2,291.37,4.2,3,292.58,4.2,2,293.78,4.2,1,294.98,4.2,1,93.91,4.2,1,95.12,4.2,1,96.32,4.2,1,97.53,4.2,1,98.73,4.2,1,
  99.93,4.2,1,101.14,4.2,1,102.34,4.2,1,103.55,4.2,1,104.75,4.2,1,105.95,4.2,1,107.16,4.2,1,108.36,4.2,1,109.57,4.2,1,268.49,5.4,1,269.7,5.4,1,270.9,5.4,1,272.11,5.4,1,273.31,5.4,2,274.52,5.4,2,275.72,5.4,1,276.92,5.4,1,278.13,5.4,1,279.33,5.4,2,280.54,5.4,1,
  281.74,5.4,1,285.35,5.4,1,286.56,5.4,1,287.76,5.4,2,288.96,5.4,1,290.17,5.4,2,291.37,5.4,2,292.58,5.4,2,293.78,5.4,2,294.98,5.4,2,296.19,5.4,1,92.71,5.4,1,93.91,5.4,1,95.12,5.4,1,96.32,5.4,1,97.53,5.4,1,98.73,5.4,1,99.93,5.4,1,101.14,5.4,1,102.34,5.4,1,
  103.55,5.4,1,104.75,5.4,1,105.95,5.4,1,107.16,5.4,1,108.36,5.4,1,109.57,5.4,1,270,6.6,1,271.21,6.6,1,272.42,6.6,1,273.62,6.6,1,274.83,6.6,1,276.04,6.6,1,277.25,6.6,1,278.46,6.6,2,279.66,6.6,2,280.87,6.6,1,282.08,6.6,1,286.91,6.6,1,288.12,6.6,2,289.33,6.6,1,
  290.54,6.6,2,291.74,6.6,3,292.95,6.6,3,294.16,6.6,2,295.37,6.6,1,296.58,6.6,1,297.79,6.6,1,91.21,6.6,1,92.42,6.6,1,93.62,6.6,1,94.83,6.6,1,96.04,6.6,1,97.25,6.6,1,98.46,6.6,1,99.66,6.6,1,100.87,6.6,1,102.08,6.6,1,103.29,6.6,1,104.5,6.6,1,105.7,6.6,1,
  106.91,6.6,1,108.12,6.6,1,271.52,7.8,1,272.73,7.8,1,273.94,7.8,1,275.15,7.8,1,276.36,7.8,2,277.58,7.8,2,278.79,7.8,2,280,7.8,1,281.21,7.8,1,282.42,7.8,1,283.64,7.8,1,284.85,7.8,1,287.27,7.8,1,288.48,7.8,1,289.7,7.8,2,290.91,7.8,3,292.12,7.8,3,293.33,7.8,3,
  294.55,7.8,2,295.76,7.8,1,296.97,7.8,1,298.18,7.8,1,299.39,7.8,1,89.7,7.8,1,90.91,7.8,1,92.12,7.8,1,93.33,7.8,1,94.55,7.8,1,95.76,7.8,1,96.97,7.8,1,98.18,7.8,1,99.39,7.8,1,100.61,7.8,1,101.82,7.8,1,103.03,7.8,1,104.24,7.8,1,105.45,7.8,1,106.67,7.8,1,
  273.04,9,1,274.26,9,1,275.47,9,1,276.69,9,1,277.91,9,2,279.12,9,2,280.34,9,2,281.55,9,1,282.77,9,1,283.99,9,1,285.2,9,1,286.42,9,1,288.85,9,1,290.07,9,2,291.28,9,2,292.5,9,3,293.72,9,3,294.93,9,2,296.15,9,2,297.36,9,2,
  298.58,9,1,299.8,9,1,301.01,9,1,88.18,9,1,89.39,9,1,90.61,9,1,91.82,9,1,93.04,9,1,94.26,9,1,95.47,9,1,96.69,9,1,97.91,9,1,99.12,9,1,100.34,9,1,101.55,9,1,102.77,9,1,103.99,9,1,105.2,9,1,106.42,9,1,274.58,10.2,1,
  275.8,10.2,1,277.02,10.2,2,278.24,10.2,1,279.46,10.2,2,280.68,10.2,2,281.9,10.2,2,283.12,10.2,2,284.34,10.2,1,285.56,10.2,1,286.78,10.2,1,289.22,10.2,1,290.44,10.2,1,291.66,10.2,2,292.88,10.2,3,294.1,10.2,2,295.32,10.2,2,296.54,10.2,1,297.76,10.2,1,298.98,10.2,1,300.2,10.2,1,
  301.42,10.2,1,302.64,10.2,1,86.64,10.2,1,87.86,10.2,1,89.08,10.2,1,90.31,10.2,1,91.53,10.2,1,92.75,10.2,1,93.97,10.2,1,95.19,10.2,1,96.41,10.2,1,97.63,10.2,1,98.85,10.2,1,100.07,10.2,1,101.29,10.2,1,102.51,10.2,1,103.73,10.2,1,104.95,10.2,1,274.9,11.4,1,276.12,11.4,1,
  277.35,11.4,1,278.57,11.4,1,279.8,11.4,2,281.02,11.4,2,282.24,11.4,3,283.47,11.4,3,284.69,11.4,2,285.92,11.4,1,287.14,11.4,1,289.59,11.4,1,290.82,11.4,1,292.04,11.4,3,293.27,11.4,4,294.49,11.4,3,295.71,11.4,2,296.94,11.4,2,298.16,11.4,1,299.39,11.4,1,300.61,11.4,1,301.84,11.4,1,
  303.06,11.4,1,86.33,11.4,1,87.55,11.4,1,88.78,11.4,1,90,11.4,1,91.22,11.4,1,92.45,11.4,1,93.67,11.4,1,94.9,11.4,1,96.12,11.4,1,97.35,11.4,1,98.57,11.4,1,99.8,11.4,1,101.02,11.4,1,102.24,11.4,1,103.47,11.4,1,104.69,11.4,1,276.45,12.6,1,277.68,12.6,1,278.91,12.6,1,
  280.14,12.6,1,281.37,12.6,2,282.59,12.6,2,283.82,12.6,2,285.05,12.6,1,286.28,12.6,2,287.51,12.6,2,291.19,12.6,1,292.42,12.6,4,293.65,12.6,3,294.88,12.6,3,296.11,12.6,3,297.34,12.6,2,298.57,12.6,1,299.8,12.6,1,301.02,12.6,1,302.25,12.6,1,303.48,12.6,1,304.71,12.6,1,84.78,12.6,1,
  86.01,12.6,1,87.24,12.6,1,88.46,12.6,1,89.69,12.6,1,90.92,12.6,1,92.15,12.6,1,93.38,12.6,1,94.61,12.6,1,95.84,12.6,1,97.06,12.6,1,98.29,12.6,1,99.52,12.6,1,100.75,12.6,1,101.98,12.6,1,103.21,12.6,1,104.44,12.6,1,280.82,13.8,1,282.06,13.8,1,283.3,13.8,1,284.54,13.8,2,
  285.77,13.8,2,287.01,13.8,2,288.25,13.8,1,290.72,13.8,1,291.96,13.8,1,293.2,13.8,2,294.43,13.8,3,295.67,13.8,3,296.91,13.8,2,298.14,13.8,1,299.38,13.8,1,300.62,13.8,1,301.86,13.8,1,303.09,13.8,1,304.33,13.8,1,305.57,13.8,1,82.89,13.8,1,84.12,13.8,1,85.36,13.8,1,86.6,13.8,1,
  87.84,13.8,1,89.07,13.8,1,90.31,13.8,1,91.55,13.8,1,92.78,13.8,1,94.02,13.8,1,95.26,13.8,1,96.49,13.8,1,97.73,13.8,1,98.97,13.8,1,100.21,13.8,1,101.44,13.8,1,102.68,13.8,1,103.92,13.8,1,105.15,13.8,1,279.93,15,1,281.17,15,1,282.41,15,2,283.66,15,1,284.9,15,1,
  286.14,15,2,287.38,15,1,288.62,15,2,289.86,15,1,292.34,15,1,293.59,15,1,294.83,15,3,296.07,15,3,297.31,15,2,298.55,15,2,299.79,15,1,301.03,15,1,302.28,15,1,303.52,15,1,304.76,15,1,306,15,1,81.31,15,1,82.55,15,1,83.79,15,1,85.03,15,1,
  86.28,15,1,87.52,15,1,88.76,15,1,90,15,1,91.24,15,1,92.48,15,1,93.72,15,1,94.97,15,1,96.21,15,1,97.45,15,1,98.69,15,1,99.93,15,1,101.17,15,1,102.41,15,1,103.66,15,1,104.9,15,1,280.63,16.2,1,281.88,16.2,1,283.13,16.2,1,284.38,16.2,1,
  285.63,16.2,2,286.88,16.2,1,288.13,16.2,1,289.38,16.2,1,290.63,16.2,1,291.88,16.2,1,293.13,16.2,2,294.38,16.2,3,295.63,16.2,3,296.88,16.2,3,298.13,16.2,2,299.38,16.2,2,300.63,16.2,1,301.88,16.2,1,303.13,16.2,1,304.38,16.2,1,305.63,16.2,1,306.88,16.2,1,80.63,16.2,1,81.88,16.2,1,
  83.13,16.2,1,84.38,16.2,1,85.63,16.2,1,86.88,16.2,1,88.13,16.2,1,89.38,16.2,1,90.63,16.2,1,91.88,16.2,1,93.13,16.2,1,94.38,16.2,1,95.63,16.2,1,96.88,16.2,1,98.13,16.2,1,99.38,16.2,1,100.63,16.2,1,101.88,16.2,1,103.13,16.2,1,104.38,16.2,1,105.63,16.2,1,280.07,17.4,1,
  281.33,17.4,1,282.59,17.4,1,283.85,17.4,1,285.1,17.4,1,286.36,17.4,1,287.62,17.4,1,288.88,17.4,1,291.4,17.4,1,292.66,17.4,1,293.92,17.4,1,295.17,17.4,3,296.43,17.4,3,297.69,17.4,3,298.95,17.4,2,300.21,17.4,1,301.47,17.4,1,302.73,17.4,1,303.99,17.4,1,305.24,17.4,1,306.5,17.4,1,
  307.76,17.4,1,81.19,17.4,1,82.45,17.4,1,83.71,17.4,1,84.97,17.4,1,86.22,17.4,1,87.48,17.4,1,88.74,17.4,1,90,17.4,1,91.26,17.4,1,92.52,17.4,1,93.78,17.4,1,95.03,17.4,1,96.29,17.4,1,97.55,17.4,1,98.81,17.4,1,100.07,17.4,1,101.33,17.4,1,102.59,17.4,1,103.85,17.4,1,
  105.1,17.4,1,279.51,18.6,1,280.77,18.6,1,282.04,18.6,1,283.31,18.6,1,284.58,18.6,1,285.85,18.6,2,287.11,18.6,1,288.38,18.6,1,292.18,18.6,1,293.45,18.6,1,294.72,18.6,2,295.99,18.6,3,297.25,18.6,3,298.52,18.6,3,299.79,18.6,1,301.06,18.6,1,302.32,18.6,1,303.59,18.6,1,304.86,18.6,1,
  306.13,18.6,1,307.39,18.6,1,308.66,18.6,1,81.76,18.6,1,83.03,18.6,1,84.3,18.6,1,85.56,18.6,1,86.83,18.6,1,88.1,18.6,1,89.37,18.6,1,90.63,18.6,1,91.9,18.6,1,93.17,18.6,1,94.44,18.6,1,95.7,18.6,1,96.97,18.6,1,98.24,18.6,1,99.51,18.6,1,100.77,18.6,1,102.04,18.6,1,
  103.31,18.6,1,104.58,18.6,1,105.85,18.6,1,280.21,19.8,1,281.49,19.8,1,282.77,19.8,1,284.04,19.8,1,285.32,19.8,1,286.6,19.8,1,287.87,19.8,1,289.15,19.8,1,292.98,19.8,1,294.26,19.8,1,295.53,19.8,1,296.81,19.8,3,298.09,19.8,3,299.36,19.8,2,300.64,19.8,2,301.91,19.8,1,303.19,19.8,1,
  304.47,19.8,1,305.74,19.8,1,307.02,19.8,1,308.3,19.8,1,309.57,19.8,1,82.34,19.8,1,83.62,19.8,1,84.89,19.8,1,86.17,19.8,1,87.45,19.8,1,88.72,19.8,1,90,19.8,1,91.28,19.8,1,92.55,19.8,1,93.83,19.8,1,95.11,19.8,1,96.38,19.8,1,97.66,19.8,1,98.94,19.8,1,100.21,19.8,1,
  101.49,19.8,1,102.77,19.8,1,104.04,19.8,1,105.32,19.8,1,106.6,19.8,1,280.93,21,1,282.21,21,1,283.5,21,1,284.79,21,1,286.07,21,1,287.36,21,1,288.64,21,1,289.93,21,1,291.21,21,1,292.5,21,1,293.79,21,1,295.07,21,1,296.36,21,2,297.64,21,2,298.93,21,2,
  300.21,21,2,301.5,21,1,302.79,21,1,304.07,21,1,305.36,21,1,306.64,21,1,307.93,21,1,309.21,21,1,310.5,21,1,82.93,21,1,84.21,21,1,85.5,21,1,86.79,21,1,88.07,21,1,89.36,21,1,90.64,21,1,91.93,21,1,93.21,21,1,94.5,21,1,95.79,21,1,
  97.07,21,1,98.36,21,1,99.64,21,1,100.93,21,1,102.21,21,1,103.5,21,1,104.79,21,1,106.07,21,1,107.36,21,1,281.65,22.2,1,282.95,22.2,1,284.24,22.2,1,285.54,22.2,1,286.83,22.2,1,288.13,22.2,1,289.42,22.2,1,290.72,22.2,1,292.01,22.2,1,293.31,22.2,1,295.9,22.2,1,
  297.19,22.2,1,298.49,22.2,1,299.78,22.2,1,301.08,22.2,1,302.37,22.2,1,303.67,22.2,1,304.96,22.2,1,306.26,22.2,1,307.55,22.2,1,308.85,22.2,1,310.14,22.2,1,311.44,22.2,1,84.82,22.2,1,86.12,22.2,1,87.41,22.2,1,88.71,22.2,1,90,22.2,1,91.29,22.2,1,92.59,22.2,1,93.88,22.2,1,
  95.18,22.2,1,96.47,22.2,1,97.77,22.2,1,99.06,22.2,1,100.36,22.2,1,101.65,22.2,1,102.95,22.2,1,104.24,22.2,1,105.54,22.2,1,106.83,22.2,1,108.13,22.2,1,281.45,23.4,1,282.76,23.4,1,284.07,23.4,1,285.38,23.4,1,286.69,23.4,1,288,23.4,1,289.31,23.4,1,290.62,23.4,1,291.93,23.4,1,
  293.24,23.4,2,294.55,23.4,1,297.16,23.4,1,298.47,23.4,1,299.78,23.4,1,301.09,23.4,1,302.4,23.4,1,303.71,23.4,1,305.02,23.4,1,306.33,23.4,1,307.64,23.4,1,308.95,23.4,1,310.25,23.4,1,311.56,23.4,1,83.78,23.4,1,85.09,23.4,1,86.4,23.4,1,87.71,23.4,1,89.02,23.4,1,90.33,23.4,1,
  91.64,23.4,1,92.95,23.4,1,94.25,23.4,1,95.56,23.4,1,96.87,23.4,1,98.18,23.4,1,99.49,23.4,1,100.8,23.4,1,102.11,23.4,1,103.42,23.4,1,104.73,23.4,1,106.04,23.4,1,107.35,23.4,1,282.2,24.6,1,283.52,24.6,1,284.84,24.6,1,286.15,24.6,1,287.47,24.6,1,288.79,24.6,1,290.11,24.6,2,
  291.43,24.6,2,292.75,24.6,1,294.07,24.6,1,295.38,24.6,1,298.02,24.6,1,299.34,24.6,1,300.66,24.6,1,301.98,24.6,1,303.3,24.6,1,304.62,24.6,1,305.93,24.6,1,307.25,24.6,1,308.57,24.6,1,309.89,24.6,1,311.21,24.6,1,312.53,24.6,1,83.08,24.6,1,84.4,24.6,1,85.71,24.6,1,87.03,24.6,1,
  88.35,24.6,1,89.67,24.6,1,90.99,24.6,1,92.31,24.6,1,93.63,24.6,1,94.95,24.6,1,96.26,24.6,1,97.58,24.6,1,98.9,24.6,1,100.22,24.6,1,101.54,24.6,1,102.86,24.6,1,104.18,24.6,1,105.49,24.6,1,106.81,24.6,1,108.13,24.6,1,283.33,25.8,1,284.67,25.8,1,286,25.8,1,287.33,25.8,1,
  288.67,25.8,1,290,25.8,2,291.33,25.8,2,292.67,25.8,2,294,25.8,1,295.33,25.8,1,296.67,25.8,1,299.33,25.8,1,300.67,25.8,1,302,25.8,1,303.33,25.8,1,304.67,25.8,1,306,25.8,1,307.33,25.8,1,308.67,25.8,1,310,25.8,1,311.33,25.8,1,312.67,25.8,1,314,25.8,2,82,25.8,1,
  83.33,25.8,1,84.67,25.8,1,86,25.8,1,87.33,25.8,1,88.67,25.8,1,90,25.8,1,91.33,25.8,1,92.67,25.8,1,94,25.8,1,95.33,25.8,1,96.67,25.8,1,98,25.8,1,99.33,25.8,1,100.67,25.8,1,102,25.8,1,103.33,25.8,1,104.67,25.8,1,106,25.8,1,284.49,27,1,285.84,27,1,
  287.19,27,1,288.54,27,1,289.89,27,1,291.24,27,2,292.58,27,2,293.93,27,3,295.28,27,1,296.63,27,1,297.98,27,1,302.02,27,1,303.37,27,1,304.72,27,1,306.07,27,1,307.42,27,1,308.76,27,1,310.11,27,1,311.46,27,1,312.81,27,1,314.16,27,1,80.9,27,1,
  82.25,27,1,83.6,27,1,84.94,27,1,86.29,27,1,87.64,27,1,88.99,27,1,90.34,27,1,91.69,27,1,93.03,27,1,94.38,27,1,95.73,27,1,97.08,27,1,98.43,27,1,99.78,27,1,101.12,27,1,102.47,27,1,103.82,27,1,105.17,27,1,285.68,28.2,1,287.05,28.2,1,
  288.41,28.2,1,289.77,28.2,2,291.14,28.2,2,292.5,28.2,3,293.86,28.2,4,295.23,28.2,3,296.59,28.2,3,297.95,28.2,2,299.32,28.2,1,302.05,28.2,1,303.41,28.2,1,304.77,28.2,1,306.14,28.2,1,307.5,28.2,1,308.86,28.2,1,310.23,28.2,1,311.59,28.2,1,312.95,28.2,1,314.32,28.2,1,315.68,28.2,1,
  79.77,28.2,1,81.14,28.2,1,82.5,28.2,1,83.86,28.2,1,85.23,28.2,1,86.59,28.2,1,87.95,28.2,1,89.32,28.2,1,90.68,28.2,1,92.05,28.2,1,93.41,28.2,1,94.77,28.2,1,96.14,28.2,1,97.5,28.2,1,98.86,28.2,1,100.23,28.2,1,101.59,28.2,1,102.95,28.2,1,104.32,28.2,1,285.52,29.4,1,
  286.9,29.4,1,288.28,29.4,1,289.66,29.4,2,291.03,29.4,2,292.41,29.4,3,293.79,29.4,4,295.17,29.4,4,296.55,29.4,3,297.93,29.4,2,299.31,29.4,2,300.69,29.4,1,302.07,29.4,1,303.45,29.4,1,304.83,29.4,1,306.21,29.4,1,307.59,29.4,1,308.97,29.4,1,310.34,29.4,1,311.72,29.4,1,313.1,29.4,1,
  314.48,29.4,1,315.86,29.4,1,317.24,29.4,1,80,29.4,1,81.38,29.4,1,82.76,29.4,1,84.14,29.4,1,85.52,29.4,1,86.9,29.4,1,88.28,29.4,1,89.66,29.4,1,91.03,29.4,1,92.41,29.4,1,93.79,29.4,1,95.17,29.4,1,96.55,29.4,1,97.93,29.4,1,99.31,29.4,1,100.69,29.4,1,102.07,29.4,1,
  103.45,29.4,1,285.35,30.6,1,286.74,30.6,1,288.14,30.6,1,289.53,30.6,1,290.93,30.6,2,292.33,30.6,3,293.72,30.6,3,295.12,30.6,4,296.51,30.6,3,297.91,30.6,2,299.3,30.6,3,300.7,30.6,1,303.49,30.6,1,304.88,30.6,1,306.28,30.6,1,307.67,30.6,1,309.07,30.6,1,310.47,30.6,1,311.86,30.6,1,
  313.26,30.6,1,314.65,30.6,1,316.05,30.6,1,317.44,30.6,1,318.84,30.6,1,78.84,30.6,1,80.23,30.6,1,81.63,30.6,1,83.02,30.6,1,84.42,30.6,1,85.81,30.6,1,87.21,30.6,1,88.6,30.6,1,90,30.6,1,91.4,30.6,1,92.79,30.6,1,94.19,30.6,1,95.58,30.6,1,96.98,30.6,1,98.37,30.6,1,
  99.77,30.6,1,101.16,30.6,1,102.56,30.6,1,285.18,31.8,1,286.59,31.8,1,288,31.8,1,289.41,31.8,1,290.82,31.8,1,292.24,31.8,2,293.65,31.8,3,295.06,31.8,3,296.47,31.8,3,297.88,31.8,3,299.29,31.8,2,300.71,31.8,2,302.12,31.8,1,303.53,31.8,1,304.94,31.8,1,306.35,31.8,1,307.76,31.8,1,
  309.18,31.8,1,310.59,31.8,1,312,31.8,1,313.41,31.8,1,314.82,31.8,1,316.24,31.8,1,317.65,31.8,1,319.06,31.8,1,79.06,31.8,1,80.47,31.8,1,81.88,31.8,1,83.29,31.8,1,84.71,31.8,1,86.12,31.8,1,87.53,31.8,1,88.94,31.8,1,90.35,31.8,1,91.76,31.8,1,93.18,31.8,1,94.59,31.8,1,
  96,31.8,1,97.41,31.8,1,98.82,31.8,1,100.24,31.8,1,101.65,31.8,1,285,33,1,286.43,33,1,287.86,33,1,289.29,33,1,290.71,33,1,292.14,33,1,293.57,33,3,295,33,3,296.43,33,3,297.86,33,2,299.29,33,3,300.71,33,2,302.14,33,1,303.57,33,1,305,33,2,
  306.43,33,1,307.86,33,1,309.29,33,1,310.71,33,2,312.14,33,2,313.57,33,1,315,33,1,316.43,33,1,317.86,33,1,319.29,33,1,77.86,33,1,79.29,33,1,80.71,33,2,82.14,33,1,83.57,33,1,85,33,1,86.43,33,1,87.86,33,1,89.29,33,1,90.71,33,1,
  92.14,33,1,93.57,33,1,95,33,1,96.43,33,1,97.86,33,1,99.29,33,1,100.71,33,1,286.69,34.2,1,288.15,34.2,1,289.6,34.2,1,291.05,34.2,1,292.5,34.2,2,293.95,34.2,3,295.4,34.2,3,296.85,34.2,3,298.31,34.2,2,299.76,34.2,2,301.21,34.2,2,302.66,34.2,2,304.11,34.2,1,
  305.56,34.2,1,307.02,34.2,1,308.47,34.2,1,309.92,34.2,1,311.37,34.2,2,312.82,34.2,2,314.27,34.2,1,315.73,34.2,1,317.18,34.2,1,318.63,34.2,1,320.08,34.2,1,321.53,34.2,1,77.66,34.2,1,79.11,34.2,1,80.56,34.2,1,82.02,34.2,1,83.47,34.2,1,84.92,34.2,1,86.37,34.2,1,87.82,34.2,1,
  89.27,34.2,1,90.73,34.2,1,92.18,34.2,1,93.63,34.2,1,95.08,34.2,1,96.53,34.2,1,97.98,34.2,1,286.53,35.4,1,288,35.4,1,289.47,35.4,1,290.94,35.4,1,292.41,35.4,2,293.88,35.4,2,295.35,35.4,3,296.82,35.4,3,298.29,35.4,2,299.76,35.4,2,301.22,35.4,3,302.69,35.4,3,304.16,35.4,1,
  305.63,35.4,1,307.1,35.4,1,308.57,35.4,1,310.04,35.4,2,311.51,35.4,2,312.98,35.4,2,314.45,35.4,1,315.92,35.4,1,317.39,35.4,1,318.86,35.4,1,320.33,35.4,1,321.8,35.4,1,323.27,35.4,1,76.41,35.4,1,77.88,35.4,1,79.35,35.4,1,80.82,35.4,1,82.29,35.4,2,83.76,35.4,1,85.22,35.4,1,
  86.69,35.4,1,88.16,35.4,1,89.63,35.4,1,91.1,35.4,1,92.57,35.4,1,94.04,35.4,1,95.51,35.4,1,288.3,36.6,1,289.79,36.6,1,291.29,36.6,1,292.78,36.6,1,294.27,36.6,2,295.77,36.6,2,297.26,36.6,3,298.76,36.6,4,300.25,36.6,3,301.74,36.6,3,303.24,36.6,2,304.73,36.6,1,306.22,36.6,1,
  307.72,36.6,1,309.21,36.6,1,310.71,36.6,2,312.2,36.6,2,313.69,36.6,2,315.19,36.6,2,316.68,36.6,2,318.17,36.6,1,319.67,36.6,1,321.16,36.6,1,322.66,36.6,1,324.15,36.6,1,74.69,36.6,1,76.18,36.6,1,77.68,36.6,1,79.17,36.6,1,80.66,36.6,1,82.16,36.6,1,83.65,36.6,1,85.15,36.6,1,
  86.64,36.6,1,88.13,36.6,1,89.63,36.6,1,91.12,36.6,1,92.61,36.6,1,288.61,37.8,1,290.13,37.8,1,291.65,37.8,1,293.16,37.8,1,294.68,37.8,2,296.2,37.8,3,297.72,37.8,3,299.24,37.8,3,300.76,37.8,3,302.28,37.8,3,303.8,37.8,2,305.32,37.8,1,306.84,37.8,1,308.35,37.8,1,309.87,37.8,1,
  311.39,37.8,1,312.91,37.8,2,314.43,37.8,1,315.95,37.8,1,317.47,37.8,2,318.99,37.8,2,320.51,37.8,1,322.03,37.8,1,323.54,37.8,1,325.06,37.8,1,326.58,37.8,1,74.43,37.8,1,75.95,37.8,1,77.47,37.8,1,78.99,37.8,1,80.51,37.8,1,82.03,37.8,1,83.54,37.8,1,85.06,37.8,1,86.58,37.8,1,
  88.1,37.8,1,89.62,37.8,1,288.93,39,1,290.47,39,1,292.02,39,1,293.56,39,1,295.11,39,2,296.65,39,2,298.2,39,3,299.74,39,3,301.29,39,3,302.83,39,2,304.38,39,2,305.92,39,1,307.47,39,1,309.01,39,1,310.56,39,1,312.1,39,1,313.65,39,1,315.19,39,1,
  316.74,39,1,318.28,39,1,319.83,39,1,321.37,39,1,322.92,39,1,324.46,39,1,326.01,39,1,327.55,39,1,71.07,39,1,72.62,39,1,74.16,39,1,75.71,39,1,77.25,39,1,78.8,39,1,80.34,39,1,81.89,39,1,83.43,39,1,84.98,39,1,86.52,39,1,88.07,39,1,
  89.61,39,1,289.26,40.2,1,290.83,40.2,1,292.4,40.2,1,293.97,40.2,1,295.55,40.2,1,297.12,40.2,2,298.69,40.2,3,300.26,40.2,3,301.83,40.2,3,303.41,40.2,2,304.98,40.2,1,306.55,40.2,1,308.12,40.2,1,309.69,40.2,1,311.27,40.2,1,312.84,40.2,1,314.41,40.2,1,315.98,40.2,1,317.55,40.2,1,
  319.13,40.2,1,320.7,40.2,1,322.27,40.2,1,323.84,40.2,1,325.41,40.2,1,326.99,40.2,1,328.56,40.2,1,330.13,40.2,1,69.17,40.2,1,70.74,40.2,1,72.31,40.2,1,73.89,40.2,1,75.46,40.2,2,77.03,40.2,1,78.6,40.2,1,80.17,40.2,1,81.75,40.2,1,83.32,40.2,1,84.89,40.2,1,86.46,40.2,1,
  291.2,41.4,1,292.8,41.4,1,294.4,41.4,1,296,41.4,1,297.6,41.4,2,299.2,41.4,2,300.8,41.4,2,302.4,41.4,2,304,41.4,1,305.6,41.4,1,307.2,41.4,1,308.8,41.4,1,310.4,41.4,1,312,41.4,1,313.6,41.4,1,315.2,41.4,1,316.8,41.4,1,318.4,41.4,1,320,41.4,1,321.6,41.4,1,
  323.2,41.4,1,324.8,41.4,1,326.4,41.4,1,328,41.4,1,329.6,41.4,1,59.2,41.4,1,60.8,41.4,1,62.4,41.4,1,64,41.4,1,65.6,41.4,1,67.2,41.4,1,68.8,41.4,1,70.4,41.4,1,72,41.4,1,73.6,41.4,1,75.2,41.4,2,76.8,41.4,2,78.4,41.4,1,80,41.4,1,81.6,41.4,1,
  83.2,41.4,1,84.8,41.4,1,86.4,41.4,1,293.21,42.6,1,294.84,42.6,1,296.47,42.6,1,298.1,42.6,2,299.73,42.6,2,301.36,42.6,2,302.99,42.6,1,304.62,42.6,1,306.24,42.6,1,307.87,42.6,1,309.5,42.6,1,311.13,42.6,1,312.76,42.6,1,314.39,42.6,1,316.02,42.6,1,317.65,42.6,2,319.28,42.6,1,
  320.9,42.6,2,322.53,42.6,1,324.16,42.6,1,325.79,42.6,1,327.42,42.6,1,329.05,42.6,1,330.68,42.6,1,57.01,42.6,1,58.64,42.6,1,60.27,42.6,1,61.9,42.6,1,63.53,42.6,1,65.16,42.6,1,66.79,42.6,1,68.42,42.6,1,70.05,42.6,1,71.67,42.6,1,73.3,42.6,2,74.93,42.6,2,76.56,42.6,1,
  78.19,42.6,1,79.82,42.6,1,81.45,42.6,1,83.08,42.6,1,84.71,42.6,1,291.98,43.8,1,293.64,43.8,1,295.3,43.8,1,296.96,43.8,1,298.62,43.8,2,300.28,43.8,2,301.94,43.8,1,303.59,43.8,1,305.25,43.8,1,306.91,43.8,1,308.57,43.8,1,310.23,43.8,1,311.89,43.8,1,313.55,43.8,1,315.21,43.8,2,
  316.87,43.8,2,318.53,43.8,2,320.18,43.8,2,321.84,43.8,2,323.5,43.8,1,325.16,43.8,1,326.82,43.8,1,328.48,43.8,1,330.14,43.8,1,331.8,43.8,1,49.77,43.8,1,51.43,43.8,1,53.09,43.8,1,54.75,43.8,1,56.41,43.8,1,58.06,43.8,1,59.72,43.8,1,61.38,43.8,1,63.04,43.8,1,64.7,43.8,1,
  66.36,43.8,1,68.02,43.8,1,69.68,43.8,1,71.34,43.8,2,73,43.8,2,74.65,43.8,1,76.31,43.8,1,77.97,43.8,1,79.63,43.8,1,81.29,43.8,1,82.95,43.8,1,292.92,45,1,294.62,45,1,296.32,45,1,298.02,45,1,299.72,45,2,301.42,45,1,303.11,45,1,304.81,45,1,306.51,45,2,
  308.21,45,2,309.91,45,2,311.6,45,1,313.3,45,3,315,45,3,316.7,45,2,318.4,45,3,320.09,45,2,321.79,45,2,323.49,45,2,325.19,45,2,326.89,45,2,328.58,45,1,330.28,45,1,331.98,45,1,46.7,45,1,48.4,45,1,50.09,45,1,51.79,45,1,53.49,45,1,
  55.19,45,1,56.89,45,1,58.58,45,1,60.28,45,1,61.98,45,1,63.68,45,1,65.38,45,1,67.08,45,1,68.77,45,1,70.47,45,1,72.17,45,1,75.57,45,1,77.26,45,1,78.96,45,1,80.66,45,1,293.37,46.2,1,295.1,46.2,1,296.83,46.2,1,298.56,46.2,1,300.29,46.2,1,
  302.02,46.2,1,303.75,46.2,2,305.48,46.2,2,307.21,46.2,1,308.94,46.2,2,310.67,46.2,3,312.4,46.2,3,314.13,46.2,3,315.87,46.2,4,317.6,46.2,3,319.33,46.2,1,321.06,46.2,3,322.79,46.2,3,324.52,46.2,2,326.25,46.2,2,327.98,46.2,2,329.71,46.2,2,331.44,46.2,2,333.17,46.2,1,334.9,46.2,1,
  338.37,46.2,1,355.67,46.2,1,42.4,46.2,1,44.13,46.2,1,45.87,46.2,1,47.6,46.2,1,49.33,46.2,1,51.06,46.2,1,52.79,46.2,1,54.52,46.2,1,56.25,46.2,1,59.71,46.2,1,61.44,46.2,1,63.17,46.2,1,64.9,46.2,1,296.16,47.4,1,297.93,47.4,1,299.7,47.4,1,301.48,47.4,1,303.25,47.4,1,
  305.02,47.4,1,306.8,47.4,2,308.57,47.4,2,310.34,47.4,2,312.12,47.4,3,313.89,47.4,2,315.67,47.4,3,317.44,47.4,2,319.21,47.4,1,320.99,47.4,2,322.76,47.4,3,324.53,47.4,2,326.31,47.4,1,328.08,47.4,2,329.85,47.4,2,331.63,47.4,2,333.4,47.4,2,335.17,47.4,2,336.95,47.4,1,338.72,47.4,1,
  340.49,47.4,1,342.27,47.4,1,344.04,47.4,1,345.81,47.4,1,347.59,47.4,1,349.36,47.4,1,351.13,47.4,1,352.91,47.4,1,354.68,47.4,1,356.45,47.4,1,358.23,47.4,1,40.79,47.4,1,42.56,47.4,1,44.33,47.4,1,46.11,47.4,1,47.88,47.4,1,49.66,47.4,1,51.43,47.4,1,53.2,47.4,1,54.98,47.4,1,
  60.3,47.4,1,62.07,47.4,1,63.84,47.4,1,297.27,48.6,1,299.09,48.6,1,300.91,48.6,1,302.73,48.6,1,304.55,48.6,1,306.36,48.6,2,308.18,48.6,2,310,48.6,1,311.82,48.6,1,313.64,48.6,1,315.45,48.6,2,317.27,48.6,2,319.09,48.6,2,320.91,48.6,2,322.73,48.6,3,324.55,48.6,3,326.36,48.6,2,
  328.18,48.6,3,330,48.6,3,331.82,48.6,2,333.64,48.6,2,335.45,48.6,2,337.27,48.6,2,339.09,48.6,1,340.91,48.6,1,342.73,48.6,1,344.55,48.6,1,346.36,48.6,1,348.18,48.6,1,350,48.6,1,351.82,48.6,1,353.64,48.6,1,355.45,48.6,1,357.27,48.6,1,359.09,48.6,1,0.91,48.6,1,39.09,48.6,1,
  40.91,48.6,1,42.73,48.6,1,44.55,48.6,1,50,48.6,1,51.82,48.6,1,53.64,48.6,1,60.91,48.6,1,62.73,48.6,1,64.55,48.6,1,297.84,49.8,1,299.69,49.8,1,301.55,49.8,1,303.4,49.8,1,305.26,49.8,1,307.11,49.8,1,308.97,49.8,1,310.82,49.8,1,312.68,49.8,1,314.54,49.8,1,316.39,49.8,1,
  318.25,49.8,1,320.1,49.8,2,321.96,49.8,2,323.81,49.8,4,325.67,49.8,3,327.53,49.8,3,329.38,49.8,3,331.24,49.8,3,333.09,49.8,2,334.95,49.8,2,336.8,49.8,2,338.66,49.8,2,340.52,49.8,1,342.37,49.8,1,344.23,49.8,1,346.08,49.8,1,347.94,49.8,1,349.79,49.8,1,351.65,49.8,1,353.51,49.8,1,
  355.36,49.8,1,357.22,49.8,1,359.07,49.8,1,0.93,49.8,1,28.76,49.8,1,30.62,49.8,1,32.47,49.8,1,34.33,49.8,1,36.19,49.8,1,38.04,49.8,1,39.9,49.8,1,41.75,49.8,1,51.03,49.8,1,62.16,49.8,1,64.02,49.8,1,65.88,49.8,1,299.05,51,1,300.95,51,1,302.86,51,2,304.76,51,2,
  306.67,51,2,308.57,51,2,310.48,51,1,312.38,51,1,314.29,51,1,320,51,2,321.9,51,2,323.81,51,3,325.71,51,2,327.62,51,3,329.52,51,3,331.43,51,3,333.33,51,3,335.24,51,3,337.14,51,2,339.05,51,2,340.95,51,2,342.86,51,1,344.76,51,1,346.67,51,1,
  348.57,51,1,350.48,51,1,352.38,51,1,354.29,51,1,356.19,51,1,358.1,51,1,0,51,1,1.9,51,1,3.81,51,1,24.76,51,1,26.67,51,1,28.57,51,1,30.48,51,1,32.38,51,1,34.29,51,1,36.19,51,1,38.1,51,1,40,51,1,41.9,51,1,64.76,51,1,
  302.28,52.2,1,304.24,52.2,2,306.2,52.2,2,308.15,52.2,2,310.11,52.2,2,312.07,52.2,1,314.02,52.2,1,319.89,52.2,1,321.85,52.2,1,323.8,52.2,3,325.76,52.2,3,327.72,52.2,3,329.67,52.2,3,331.63,52.2,3,333.59,52.2,3,335.54,52.2,3,337.5,52.2,3,339.46,52.2,2,341.41,52.2,2,343.37,52.2,2,
  345.33,52.2,1,347.28,52.2,1,349.24,52.2,1,351.2,52.2,1,353.15,52.2,1,355.11,52.2,1,357.07,52.2,1,359.02,52.2,1,0.98,52.2,1,2.93,52.2,1,4.89,52.2,1,6.85,52.2,1,20.54,52.2,1,22.5,52.2,1,24.46,52.2,1,26.41,52.2,1,28.37,52.2,1,30.33,52.2,1,32.28,52.2,1,34.24,52.2,1,
  36.2,52.2,1,38.15,52.2,1,303.69,53.4,1,305.7,53.4,2,307.71,53.4,1,309.72,53.4,1,311.73,53.4,1,313.74,53.4,1,319.78,53.4,1,321.79,53.4,1,323.8,53.4,2,325.81,53.4,2,327.82,53.4,3,329.83,53.4,3,331.84,53.4,3,333.85,53.4,3,335.87,53.4,3,337.88,53.4,3,339.89,53.4,2,341.9,53.4,2,
  343.91,53.4,2,345.92,53.4,2,347.93,53.4,2,349.94,53.4,1,351.96,53.4,1,353.97,53.4,1,355.98,53.4,1,357.99,53.4,1,0,53.4,1,2.01,53.4,1,4.02,53.4,1,6.03,53.4,1,8.04,53.4,1,18.1,53.4,1,20.11,53.4,1,22.12,53.4,1,24.13,53.4,1,26.15,53.4,1,28.16,53.4,1,30.17,53.4,1,
  32.18,53.4,1,34.19,53.4,1,36.2,53.4,1,38.21,53.4,1,303.1,54.6,1,305.17,54.6,1,307.24,54.6,1,309.31,54.6,2,311.38,54.6,1,313.45,54.6,1,319.66,54.6,1,321.72,54.6,1,323.79,54.6,1,325.86,54.6,2,327.93,54.6,2,330,54.6,3,332.07,54.6,4,334.14,54.6,3,336.21,54.6,3,338.28,54.6,3,
  340.34,54.6,2,342.41,54.6,2,344.48,54.6,2,346.55,54.6,2,348.62,54.6,2,350.69,54.6,2,352.76,54.6,2,354.83,54.6,1,356.9,54.6,1,358.97,54.6,1,1.03,54.6,1,3.1,54.6,1,5.17,54.6,1,7.24,54.6,1,9.31,54.6,1,13.45,54.6,1,15.52,54.6,1,17.59,54.6,1,19.66,54.6,1,21.72,54.6,1,
  23.79,54.6,1,25.86,54.6,1,27.93,54.6,1,30,54.6,1,32.07,54.6,1,34.14,54.6,1,36.21,54.6,1,38.28,54.6,1,40.34,54.6,1,304.62,55.8,1,306.75,55.8,1,308.88,55.8,1,311.01,55.8,1,313.14,55.8,1,319.53,55.8,1,321.66,55.8,1,323.79,55.8,1,325.92,55.8,1,328.05,55.8,1,330.18,55.8,2,
  332.31,55.8,3,334.44,55.8,3,336.57,55.8,3,338.7,55.8,2,340.83,55.8,2,342.96,55.8,2,345.09,55.8,2,347.22,55.8,2,349.35,55.8,2,351.48,55.8,1,353.61,55.8,1,355.74,55.8,1,357.87,55.8,1,0,55.8,1,2.13,55.8,1,4.26,55.8,1,6.39,55.8,1,8.52,55.8,1,10.65,55.8,1,12.78,55.8,1,
  14.91,55.8,1,17.04,55.8,1,19.17,55.8,1,21.3,55.8,1,23.43,55.8,1,25.56,55.8,1,27.69,55.8,1,29.82,55.8,1,31.95,55.8,1,34.08,55.8,1,36.21,55.8,1,38.34,55.8,1,40.47,55.8,1,304.79,57,1,306.99,57,1,309.2,57,1,311.41,57,1,313.62,57,1,318.04,57,1,320.25,57,1,
  322.45,57,1,324.66,57,2,326.87,57,1,329.08,57,2,331.29,57,2,333.5,57,2,335.71,57,2,337.91,57,3,340.12,57,3,342.33,57,2,344.54,57,2,346.75,57,1,348.96,57,1,351.17,57,1,353.37,57,1,355.58,57,1,357.79,57,1,0,57,1,2.21,57,1,4.42,57,1,
  6.63,57,1,8.83,57,1,11.04,57,1,13.25,57,1,15.46,57,1,17.67,57,1,19.88,57,1,22.09,57,1,24.29,57,1,26.5,57,1,28.71,57,1,30.92,57,1,33.13,57,2,35.34,57,2,37.55,57,1,39.75,57,1,41.96,57,1,306.46,58.2,1,311.01,58.2,1,317.85,58.2,1,
  320.13,58.2,1,322.41,58.2,1,324.68,58.2,1,326.96,58.2,1,329.24,58.2,1,331.52,58.2,1,333.8,58.2,1,336.08,58.2,2,338.35,58.2,2,340.63,58.2,2,342.91,58.2,2,345.19,58.2,2,347.47,58.2,1,349.75,58.2,1,352.03,58.2,1,354.3,58.2,1,356.58,58.2,1,358.86,58.2,1,1.14,58.2,1,3.42,58.2,1,
  5.7,58.2,1,7.97,58.2,1,10.25,58.2,1,12.53,58.2,1,14.81,58.2,1,17.09,58.2,1,19.37,58.2,1,21.65,58.2,1,23.92,58.2,1,26.2,58.2,1,28.48,58.2,1,30.76,58.2,1,33.04,58.2,1,35.32,58.2,1,37.59,58.2,1,39.87,58.2,1,42.15,58.2,1,46.71,58.2,1,48.99,58.2,1,51.27,58.2,1,
  320,59.4,1,322.35,59.4,1,324.71,59.4,1,327.06,59.4,1,329.41,59.4,1,331.76,59.4,1,334.12,59.4,1,341.18,59.4,1,343.53,59.4,1,345.88,59.4,2,348.24,59.4,1,350.59,59.4,1,352.94,59.4,1,355.29,59.4,1,357.65,59.4,1,0,59.4,1,2.35,59.4,1,4.71,59.4,1,7.06,59.4,1,9.41,59.4,1,
  11.76,59.4,1,14.12,59.4,1,16.47,59.4,1,18.82,59.4,1,21.18,59.4,1,23.53,59.4,1,25.88,59.4,1,28.24,59.4,1,30.59,59.4,1,32.94,59.4,1,35.29,59.4,1,37.65,59.4,1,40,59.4,1,42.35,59.4,1,44.71,59.4,1,47.06,59.4,1,49.41,59.4,1,51.76,59.4,1,320.82,60.6,1,323.27,60.6,1,
  325.71,60.6,1,328.16,60.6,1,330.61,60.6,1,333.06,60.6,1,342.86,60.6,1,345.31,60.6,1,347.76,60.6,1,350.2,60.6,2,352.65,60.6,1,355.1,60.6,1,357.55,60.6,1,0,60.6,2,2.45,60.6,1,4.9,60.6,1,7.35,60.6,1,9.8,60.6,1,12.24,60.6,1,14.69,60.6,1,17.14,60.6,1,19.59,60.6,1,
  22.04,60.6,1,24.49,60.6,2,26.94,60.6,1,29.39,60.6,1,31.84,60.6,1,34.29,60.6,1,36.73,60.6,1,39.18,60.6,1,41.63,60.6,1,44.08,60.6,1,46.53,60.6,1,48.98,60.6,1,51.43,60.6,1,320.7,61.8,1,323.24,61.8,1,325.77,61.8,2,328.31,61.8,1,330.85,61.8,2,333.38,61.8,1,335.92,61.8,1,
  346.06,61.8,1,348.59,61.8,1,351.13,61.8,1,353.66,61.8,1,356.2,61.8,2,358.73,61.8,2,1.27,61.8,1,3.8,61.8,1,6.34,61.8,2,8.87,61.8,1,11.41,61.8,1,13.94,61.8,1,16.48,61.8,1,19.01,61.8,1,21.55,61.8,1,24.08,61.8,1,26.62,61.8,1,29.15,61.8,1,31.69,61.8,1,34.23,61.8,1,
  36.76,61.8,1,39.3,61.8,1,41.83,61.8,1,44.37,61.8,1,46.9,61.8,1,49.44,61.8,1,321.62,63,1,324.26,63,1,326.91,63,1,329.56,63,1,332.21,63,1,334.85,63,1,337.5,63,1,353.38,63,1,356.03,63,1,358.68,63,2,1.32,63,2,3.97,63,2,6.62,63,2,9.26,63,1,
  14.56,63,1,17.21,63,1,19.85,63,1,22.5,63,1,25.15,63,1,27.79,63,1,30.44,63,1,33.09,63,1,35.74,63,1,38.38,63,1,41.03,63,1,43.68,63,1,46.32,63,1,327.02,64.2,1,329.77,64.2,1,332.52,64.2,1,335.27,64.2,1,338.02,64.2,1,340.76,64.2,1,0,64.2,1,
  2.75,64.2,1,5.5,64.2,1,8.24,64.2,1,13.74,64.2,1,16.49,64.2,1,19.24,64.2,1,21.98,64.2,1,24.73,64.2,1,27.48,64.2,1,30.23,64.2,1,32.98,64.2,1,35.73,64.2,1,38.47,64.2,1,41.22,64.2,1,328.32,65.4,1,331.2,65.4,1,334.08,65.4,1,336.96,65.4,1,339.84,65.4,1,2.88,65.4,1,
  14.4,65.4,1,17.28,65.4,1,20.16,65.4,1,23.04,65.4,1,25.92,65.4,1,329.75,66.6,1
];

// ===== 起動 =====
// Three.js は index.html でモジュールとして読み込み、準備ができたら 'three-ready' を知らせてくる
if (typeof document !== 'undefined') {
  if (window.THREE) {
    main();
  } else {
    window.addEventListener('three-ready', main, { once: true });
    setTimeout(() => {
      if (!window.THREE) showFatal('3D 表示のライブラリ（Three.js）を読み込めませんでした。インターネット接続を確認してください。');
    }, 10000);
  }
}
