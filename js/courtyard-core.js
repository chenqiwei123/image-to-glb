/**
 * courtyard-core.js —— 多栋独立院落 3D 重建编排器
 * ------------------------------------------------------------------
 * 与单栋「建筑推断」(arch-core.buildArchGroup) 的区别：
 *   单栋 = 一张正立面 → 一栋带屋顶/台基/侧背面的完整建筑；
 *   院落 = 把整幅全景照片拆成【多栋彼此独立】的主体
 *          （中央主楼 / 左右攒尖亭 / 左右游廊 / 前景喷泉），
 *          每栋各自裁剪墙身、各自生成屋顶与侧背面，再按真实院落的
 *          中轴对称 + 前后进深关系摆放到统一的院落坐标里，
 *          最后铺石板院落平台、加接触阴影。
 *
 * 空间关系（依据谐奇趣实景照片 + 屋顶颜色连通域校准）：
 *   - 主楼居中靠后、体量最大，重檐庑殿顶；
 *   - 双攒尖亭在主楼两侧，亭身红柱、重檐攒尖顶；
 *   - 游廊从亭的【外侧】水平相接、同排展开（廊内端屋顶紧贴亭披檐，
 *     山墙被亭遮挡），廊顶低于亭的下层披檐，形成“亭—廊”连续围合；
 *   - 喷泉居前院中央，大型海棠形石池 + 鱼龙铜塑 + 一圈铜鹅 + 前景铜兽。
 *
 * 主体配置是数据驱动的（COURTYARD_PRESETS），后续可接自动检测 /
 * 人工框选增删改，而不必改建模代码。
 */
import * as THREE from '../vendor/three.module.js';
import { buildArchGroup, cropFacade, makeStoneCanvas } from './arch-core.js?v=35';

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

/* ---------------- 基础工具 ---------------- */

function texFromCanvas(c, rx = 1, ry = 1) {
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.anisotropy = 4;
  t.repeat.set(rx, ry);
  t.needsUpdate = true;
  return t;
}

/**
 * 归一化墙身框 → 原图像素 det → 复用 arch-core 的 cropFacade
 * （内部做去天空 deSky + 补前景遮挡 patchOccluder，例如主楼前的喷泉柱）。
 * f = { cx, bodyW, eaveY, bodyBottom }，全部为相对原图宽/高的 0..1 归一化值。
 */
function cropFacadeNorm(img, f, imgW, imgH, outW = 1200) {
  const det = {
    cx: f.cx * imgW,
    bodyW: f.bodyW * imgW,
    eaveY: f.eaveY * imgH,
    bodyBottom: f.bodyBottom * imgH,
  };
  return cropFacade(img, det, outW);
}

/** 石板院落铺装纹理（大规格青石板 + 错缝 + 噪点） */
function makePavingCanvas() {
  const S = 512;
  const c = document.createElement('canvas');
  c.width = c.height = S;
  const g = c.getContext('2d');
  g.fillStyle = '#b9b2a4';
  g.fillRect(0, 0, S, S);
  const n = 4;
  const cell = S / n;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      const shade = 188 + Math.floor(Math.random() * 22);
      g.fillStyle = `rgb(${shade},${shade - 7},${shade - 20})`;
      const off = j % 2 ? cell * 0.5 : 0;
      g.fillRect(i * cell + off + 2, j * cell + 2, cell - 4, cell - 4);
      if (off) g.fillRect(i * cell + off - cell + 2, j * cell + 2, cell - 4, cell - 4);
    }
  }
  g.strokeStyle = 'rgba(96,88,74,.55)';
  g.lineWidth = 3;
  for (let j = 0; j <= n; j++) {
    g.beginPath(); g.moveTo(0, j * cell); g.lineTo(S, j * cell); g.stroke();
  }
  for (let i = 0; i <= n * 2; i++) {
    const x = (i / (n * 2)) * S;
    g.beginPath(); g.moveTo(x, 0); g.lineTo(x, S); g.stroke();
  }
  const img = g.getImageData(0, 0, S, S);
  const d = img.data;
  for (let k = 0; k < d.length; k += 4) {
    const nz = (Math.random() - 0.5) * 14;
    d[k] += nz; d[k + 1] += nz; d[k + 2] += nz;
  }
  g.putImageData(img, 0, 0);
  return c;
}

let _shadowTex = null;
function shadowTexture() {
  if (_shadowTex) return _shadowTex;
  const S = 128;
  const c = document.createElement('canvas');
  c.width = c.height = S;
  const g = c.getContext('2d');
  const grd = g.createRadialGradient(S / 2, S / 2, 4, S / 2, S / 2, S / 2);
  grd.addColorStop(0, 'rgba(20,16,10,0.46)');
  grd.addColorStop(0.55, 'rgba(20,16,10,0.20)');
  grd.addColorStop(1, 'rgba(20,16,10,0)');
  g.fillStyle = grd;
  g.fillRect(0, 0, S, S);
  _shadowTex = c;
  return c;
}

/** 建筑落地接触阴影（径向渐变贴片，弥补未开实时阴影的落地感） */
function addContactShadow(parent, x, z, w, d, opacity = 0.9) {
  const m = new THREE.Mesh(
    new THREE.PlaneGeometry(w, d),
    new THREE.MeshBasicMaterial({
      map: texFromCanvas(shadowTexture()),
      transparent: true,
      depthWrite: false,
      opacity,
    })
  );
  m.rotation.x = -Math.PI / 2;
  m.position.set(x, 0.014, z);
  m.renderOrder = 1;
  parent.add(m);
}

/* ---------------- 主体配置（数据驱动，可被自动检测/人工编辑覆盖） ----------------
 * 坐标全部为相对原图宽/高的归一化值（0..1，原点左上）。
 * facade：该栋【屋檐以下、台基以上】的墙身框，交给 cropFacade 裁正立面；
 * layout：该栋在统一院落坐标系中的摆放（x 左右 / z 前后，z 越小越靠后 /
 *         scale 整体缩放 / rotY 朝向，单位为 buildArchGroup 的 W=2 基准）。
 * 坐标由 hall.webp 屋顶颜色连通域 + 目视校准。
 * 布局：亭在主楼两侧；廊从亭外侧水平相接、同排展开（内端山墙被亭遮挡）。
 * -------------------------------------------------------------------------- */

const XIEQIUQU_SUBJECTS = [
  {
    id: 'main-hall',
    name: '中央主楼（重檐楼阁）',
    type: 'hall',
    // 大屋顶檐口 y≈.178（避免裁入红瓦），台基/台阶顶 y≈.665，面阔 x≈.255~.745；
    // 腰檐檐口 y≈.31 → skirtAt≈.73，让程序化腰檐对准照片腰檐
    facade: { cx: 0.5, bodyW: 0.49, eaveY: 0.178, bodyBottom: 0.665 },
    params: { skirtAt: 0.73 },
    layout: { x: 0, z: -2.5, scale: 1.35, rotY: 0 },
  },
  {
    id: 'left-pavilion',
    name: '左攒尖亭',
    type: 'pavilion',
    // 亭身红柱中心 x≈.13，攒尖顶檐口 y≈.30，下层披檐底 y≈.475
    facade: { cx: 0.115, bodyW: 0.17, eaveY: 0.3, bodyBottom: 0.475 },
    layout: { x: -2.55, z: -1.55, scale: 0.82, rotY: 0.04 },
  },
  {
    id: 'right-pavilion',
    name: '右攒尖亭',
    type: 'pavilion',
    facade: { cx: 0.885, bodyW: 0.17, eaveY: 0.3, bodyBottom: 0.475 },
    layout: { x: 2.55, z: -1.55, scale: 0.82, rotY: -0.04 },
  },
  {
    id: 'left-corridor',
    name: '左游廊',
    type: 'corridor',
    // 游廊黄瓦顶 x[0,.268] y[.482,.530]，廊身至台基 y≈.70；
    // 廊在亭外侧水平相接（中心 x≈-4.66，内端屋顶紧贴亭披檐左缘）
    facade: { cx: 0.134, bodyW: 0.268, eaveY: 0.53, bodyBottom: 0.7 },
    layout: { x: -4.66, z: -1.25, scale: 1.1, rotY: 0 },
  },
  {
    id: 'right-corridor',
    name: '右游廊',
    type: 'corridor',
    facade: { cx: 0.866, bodyW: 0.268, eaveY: 0.527, bodyBottom: 0.7 },
    layout: { x: 4.66, z: -1.25, scale: 1.1, rotY: 0 },
  },
  {
    id: 'fountain',
    name: '前景喷泉（铜鹅鱼龙）',
    type: 'fountain',
    layout: { x: 0, z: 1.9, scale: 1.35, rotY: 0 },
  },
];

/**
 * 通用中轴对称院落模板（非谐奇趣图的兜底）：
 * 比例与谐奇趣一致，保证任意全景建筑图都能得到“主楼+双亭+双廊+前院”的院落结构，
 * 但墙身裁剪框为经验比例，精确复原仍建议使用匹配样本或人工框选。
 */
const GENERIC_SUBJECTS = [
  { id: 'main-hall', name: '中央主楼', type: 'hall',
    facade: { cx: 0.5, bodyW: 0.46, eaveY: 0.17, bodyBottom: 0.66 },
    layout: { x: 0, z: -2.5, scale: 1.3, rotY: 0 } },
  { id: 'left-pavilion', name: '左亭', type: 'pavilion',
    facade: { cx: 0.12, bodyW: 0.16, eaveY: 0.3, bodyBottom: 0.48 },
    layout: { x: -2.5, z: -1.5, scale: 0.8, rotY: 0.04 } },
  { id: 'right-pavilion', name: '右亭', type: 'pavilion',
    facade: { cx: 0.88, bodyW: 0.16, eaveY: 0.3, bodyBottom: 0.48 },
    layout: { x: 2.5, z: -1.5, scale: 0.8, rotY: -0.04 } },
  { id: 'left-corridor', name: '左游廊', type: 'corridor',
    facade: { cx: 0.14, bodyW: 0.26, eaveY: 0.53, bodyBottom: 0.7 },
    layout: { x: -4.55, z: -1.25, scale: 1.05, rotY: 0 } },
  { id: 'right-corridor', name: '右游廊', type: 'corridor',
    facade: { cx: 0.86, bodyW: 0.26, eaveY: 0.53, bodyBottom: 0.7 },
    layout: { x: 4.55, z: -1.25, scale: 1.05, rotY: 0 } },
  { id: 'fountain', name: '前景喷泉', type: 'fountain',
    layout: { x: 0, z: 1.9, scale: 1.3, rotY: 0 } },
];

/** 根据图片名 / 尺寸选择主体配置（谐奇趣样本用精确标定，其余用通用模板） */
export function resolveCourtyardSubjects(info = {}) {
  const hay = `${info.name || ''} ${info.src || ''}`.toLowerCase();
  const isXieqiqu =
    hay.includes('hall') || hay.includes('xieqiqu') || hay.includes('谐奇趣') ||
    (info.w === 1600 && info.h === 1041);
  return isXieqiqu ? XIEQIUQU_SUBJECTS : GENERIC_SUBJECTS;
}

export const COURTYARD_PRESETS = {
  xieqiqu: XIEQIUQU_SUBJECTS,
  generic: GENERIC_SUBJECTS,
};

/* ---------------- 程序化喷泉（椭圆石池 + 鱼龙铜塑 + 水柱 + 一圈铜鹅 + 铜兽） ---------------- */

function buildFountainGroup() {
  const g = new THREE.Group();
  g.name = 'Fountain';

  const stoneTex = texFromCanvas(makeStoneCanvas(), 2, 1);
  const matStone = new THREE.MeshStandardMaterial({ map: stoneTex, roughness: 0.85 });
  const matBronze = new THREE.MeshStandardMaterial({ color: 0x6f5a33, metalness: 0.78, roughness: 0.42 });
  const matWater = new THREE.MeshStandardMaterial({
    color: 0x2f4d3e, roughness: 0.12, metalness: 0.25, transparent: true, opacity: 0.9,
  });
  const matJet = new THREE.MeshStandardMaterial({
    color: 0xdceef6, roughness: 0.18, transparent: true, opacity: 0.55,
    emissive: 0x9fc6dc, emissiveIntensity: 0.18, side: THREE.DoubleSide,
  });

  // 椭圆池壁（开口圆柱）+ 池底 + 汉白玉池沿
  const wall = new THREE.Mesh(new THREE.CylinderGeometry(1.0, 1.07, 0.42, 72, 1, true), matStone);
  wall.scale.set(1.55, 1, 1.02);
  wall.position.y = 0.21;
  g.add(wall);

  const bottom = new THREE.Mesh(new THREE.CylinderGeometry(1.0, 1.0, 0.08, 72), matStone);
  bottom.scale.set(1.55, 1, 1.02);
  bottom.position.y = 0.04;
  g.add(bottom);

  const rim = new THREE.Mesh(new THREE.TorusGeometry(1.0, 0.085, 14, 72), matStone);
  rim.rotation.x = Math.PI / 2;
  rim.scale.set(1.55, 1.02, 1);
  rim.position.y = 0.43;
  g.add(rim);

  // 池水
  const water = new THREE.Mesh(new THREE.CircleGeometry(0.96, 72), matWater);
  water.rotation.x = -Math.PI / 2;
  water.scale.set(1.5, 1.0, 1);
  water.position.y = 0.34;
  g.add(water);

  // 中央石座 + 铜座
  const base = new THREE.Mesh(new THREE.CylinderGeometry(0.27, 0.35, 0.28, 28), matStone);
  base.position.y = 0.48;
  g.add(base);
  const ped = new THREE.Mesh(new THREE.CylinderGeometry(0.15, 0.2, 0.22, 24), matBronze);
  ped.position.y = 0.72;
  g.add(ped);

  // 鱼龙铜塑（抽象鲤鱼跃水：鱼身 + 头 + 尾 + 鳍）
  const fish = new THREE.Group();
  fish.position.set(0, 0.98, 0);
  fish.rotation.z = -0.32;
  const body = new THREE.Mesh(new THREE.SphereGeometry(0.2, 20, 14), matBronze);
  body.scale.set(1.7, 0.85, 0.85);
  fish.add(body);
  const head = new THREE.Mesh(new THREE.SphereGeometry(0.13, 16, 12), matBronze);
  head.position.set(0.32, 0.05, 0);
  head.scale.set(1.1, 0.9, 0.9);
  fish.add(head);
  const tail = new THREE.Mesh(new THREE.ConeGeometry(0.15, 0.36, 14), matBronze);
  tail.rotation.z = Math.PI / 2;
  tail.position.set(-0.4, 0.02, 0);
  tail.scale.set(1, 1, 0.5);
  fish.add(tail);
  const fin = new THREE.Mesh(new THREE.ConeGeometry(0.07, 0.2, 10), matBronze);
  fin.position.set(-0.02, 0.17, 0);
  fin.rotation.z = 0.35;
  fish.add(fin);
  g.add(fish);

  // 中央主水柱 + 顶部水花
  const jet = new THREE.Mesh(new THREE.CylinderGeometry(0.018, 0.052, 1.18, 12, 1, true), matJet);
  jet.position.set(0, 1.38, 0);
  g.add(jet);
  const splash = new THREE.Mesh(new THREE.SphereGeometry(0.09, 12, 10), matJet);
  splash.position.set(0, 1.98, 0);
  splash.scale.set(1, 0.7, 1);
  g.add(splash);

  // 一圈小水柱 + 铜鹅（沿椭圆池沿，鹅头朝向池心）
  const N = 16;
  for (let i = 0; i < N; i++) {
    const a = (i / N) * Math.PI * 2;
    const ex = Math.cos(a) * 1.62;
    const ez = Math.sin(a) * 1.08;

    const jh = 0.26 + 0.12 * Math.abs(Math.sin(i * 1.7));
    const j = new THREE.Mesh(new THREE.CylinderGeometry(0.012, 0.02, jh, 8, 1, true), matJet);
    j.position.set(ex * 0.9, 0.34 + jh / 2, ez * 0.9);
    g.add(j);

    const goose = new THREE.Group();
    const gb = new THREE.Mesh(new THREE.SphereGeometry(0.085, 12, 10), matBronze);
    gb.scale.set(1.35, 0.9, 0.9);
    goose.add(gb);
    const neck = new THREE.Mesh(new THREE.CylinderGeometry(0.018, 0.026, 0.17, 8), matBronze);
    neck.position.set(0.07, 0.1, 0);
    neck.rotation.z = -0.32;
    goose.add(neck);
    const gh = new THREE.Mesh(new THREE.SphereGeometry(0.04, 10, 8), matBronze);
    gh.position.set(0.115, 0.195, 0);
    goose.add(gh);
    goose.position.set(ex, 0.5, ez);
    // 鹅的 +x 轴（头部方向）指向池心
    goose.rotation.y = Math.atan2(ez, -ex);
    g.add(goose);
  }

  // 前景两只铜兽（简化铜羊：身 + 头 + 角 + 四腿），立于池外前方石板上
  const buildBeast = () => {
    const b = new THREE.Group();
    const bd = new THREE.Mesh(new THREE.SphereGeometry(0.16, 14, 10), matBronze);
    bd.scale.set(1.5, 0.9, 0.85);
    bd.position.y = 0.22;
    b.add(bd);
    const hd = new THREE.Mesh(new THREE.SphereGeometry(0.09, 12, 10), matBronze);
    hd.position.set(0.22, 0.34, 0);
    b.add(hd);
    const horn = new THREE.Mesh(new THREE.ConeGeometry(0.03, 0.13, 8), matBronze);
    horn.position.set(0.2, 0.45, 0);
    horn.rotation.z = -0.35;
    b.add(horn);
    for (const [lx, lz] of [[0.1, 0.07], [0.1, -0.07], [-0.1, 0.07], [-0.1, -0.07]]) {
      const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.024, 0.03, 0.2, 8), matBronze);
      leg.position.set(lx, 0.1, lz);
      b.add(leg);
    }
    return b;
  };
  const beastL = buildBeast();
  beastL.position.set(-1.15, 0, 1.32);
  beastL.rotation.y = Math.atan2(1.32, 1.15); // 朝向池心
  g.add(beastL);
  const beastR = buildBeast();
  beastR.position.set(1.15, 0, 1.32);
  beastR.rotation.y = Math.atan2(1.32, -1.15);
  g.add(beastR);

  return g;
}

/* ---------------- 院落编排器 ---------------- */

/**
 * 把多栋独立主体拼装成一个院落 Group。
 * @param {HTMLImageElement} img 原图（已解码）
 * @param {number} imgW/imgH 原图像素尺寸
 * @param {Array} [subjects] 主体配置；不传则按图片自动选择谐奇趣/通用模板
 * @param {object} [params] 全局建模参数（segments 等）
 */
export function buildCourtyardGroup({ img, imgW, imgH, subjects = null, params = {} } = {}) {
  const list = subjects && subjects.length ? subjects : resolveCourtyardSubjects({
    name: img && img.src ? img.src.split('/').pop() : '',
    src: img && img.src ? img.src : '',
    w: imgW, h: imgH,
  });

  const root = new THREE.Group();
  root.name = 'Courtyard';

  /* --- 石板院落平台（带厚度的沙盘底座，尺寸贴合建筑外接，避免空旷） --- */
  const PLAT_W = 12.6;
  const PLAT_D = 7.6;
  const PLAT_Z = 0.05;
  const baseMat = new THREE.MeshStandardMaterial({ map: texFromCanvas(makeStoneCanvas(), 4, 1), roughness: 0.9 });
  const platform = new THREE.Mesh(new THREE.BoxGeometry(PLAT_W, 0.3, PLAT_D), baseMat);
  platform.position.set(0, -0.15, PLAT_Z);
  platform.name = 'courtyard_platform';
  root.add(platform);

  const paving = new THREE.Mesh(
    new THREE.PlaneGeometry(PLAT_W, PLAT_D),
    new THREE.MeshStandardMaterial({ map: texFromCanvas(makePavingCanvas(), 7.5, 4.8), roughness: 0.96 })
  );
  paving.rotation.x = -Math.PI / 2;
  paving.position.set(0, 0.002, PLAT_Z);
  paving.name = 'courtyard_paving';
  root.add(paving);

  const seg = Math.max(72, Math.round((params.segments || 180) * 0.72));

  for (const s of list) {
    const L = s.layout || {};
    const scale = L.scale || 1;

    if (s.type === 'fountain') {
      const f = buildFountainGroup();
      f.position.set(L.x || 0, 0, L.z || 0);
      f.scale.setScalar(scale);
      f.rotation.y = L.rotY || 0;
      root.add(f);
      addContactShadow(root, L.x || 0, L.z || 0, 3.7 * scale, 2.7 * scale, 0.9);
      continue;
    }

    // 建筑：裁剪该栋墙身 → 独立生成完整建筑（屋顶/台基/侧背面）→ 摆放
    const f = s.facade;
    if (!f) continue;
    const facadeCanvas = cropFacadeNorm(img, f, imgW, imgH, 1200);
    const aspect = (f.bodyBottom - f.eaveY) / f.bodyW;

    const archParams = {
      archType: s.type,
      segments: seg,
      // 允许单个主体覆盖形制参数（如主楼 skirtAt 对准照片腰檐）
      ...(s.params || {}),
    };
    const b = buildArchGroup({
      facadeCanvas,
      reliefAt: () => 0.5, // 院落各栋正面以照片为主，浮雕起伏取均匀微凸
      aspect,
      params: archParams,
    });
    b.name = `subject_${s.id}`;
    b.position.set(L.x || 0, 0, L.z || 0);
    b.scale.setScalar(scale);
    b.rotation.y = L.rotY || 0;
    root.add(b);

    // 按该栋占地加接触阴影（W=2 基准 × scale，进深取形制默认）
    const depthRatio = s.type === 'pavilion' ? 0.95 : s.type === 'corridor' ? 0.2 : 0.55;
    const footW = 2 * scale * 1.18;
    const footD = depthRatio * 2 * scale * 1.35;
    addContactShadow(root, L.x || 0, L.z || 0, footW, footD, 0.85);
  }

  /* --- 统计（供 app.applyModel 显示顶点/三角面/包围尺寸） --- */
  let vertices = 0;
  let triangles = 0;
  root.traverse((o) => {
    if (o.isMesh && o.geometry) {
      const pos = o.geometry.attributes.position;
      if (pos) vertices += pos.count;
      if (o.geometry.index) triangles += o.geometry.index.count / 3;
      else if (pos) triangles += pos.count / 3;
    }
  });

  root.userData = {
    vertices,
    triangles: Math.round(triangles),
    width: PLAT_W,
    height: 4.4,
    depth: PLAT_D,
    courtyard: true,
    subjectCount: list.length,
    subjects: list.map((s) => ({ id: s.id, name: s.name, type: s.type })),
  };
  return root;
}

/* ==================================================================
 * 多主体编辑器支持：模板 / 自动识别 → 编辑器 items；编辑后的 items →
 * buildCourtyardGroup 需要的 subjects（裁剪框 + 3D 布局自动推算）。
 * 坐标约定：编辑器 rect 用“采样像素”（state.pixelW/H）；facade 用相对
 * 原图宽高的归一化值（0..1），与 cropFacadeNorm 一致。
 * ================================================================== */

const COURTYARD_TYPE_LABEL = {
  hall: '楼阁/主楼',
  pavilion: '攒尖亭',
  corridor: '游廊',
  fountain: '喷泉',
};

/** 各类型在院落坐标系里的默认摆放（由谐奇趣校准模板反推），用于把图像位置映射到 3D */
const LAYOUT_DEF = {
  // z 默认前后、scale 默认大小、wStd/bStd 为校准模板里的归一化面宽/台基底、
  // kx 为“归一化中轴偏移 → 3D x”的横向系数（亭/廊按各自展开宽度标定）
  hall: { z: -2.5, scale: 1.35, wStd: 0.49, bStd: 0.665, kx: 0 },
  pavilion: { z: -1.55, scale: 0.82, wStd: 0.17, bStd: 0.475, kx: 6.62 },
  corridor: { z: -1.25, scale: 1.1, wStd: 0.268, bStd: 0.7, kx: 12.73 },
  fountain: { z: 1.9, scale: 1.35, wStd: 0.44, bStd: 0.9, kx: 4.0 },
};

function clampNum(v, a, b) {
  return v < a ? a : v > b ? b : v;
}

/**
 * 标准模板（谐奇趣标定 / 通用对称）→ 多主体编辑器 items。
 * 建筑项的 rect 即“檐口→台基”的墙身框（与 facade 一致）；喷泉给前景中央框。
 */
export function templateSubjectItemsFor(name, iw, ih, pw, ph) {
  const tpl = resolveCourtyardSubjects({ name, w: iw, h: ih });
  return tpl.map((s, idx) => {
    let rect;
    if (s.type === 'fountain') {
      rect = { x: pw * 0.28, y: ph * 0.6, w: pw * 0.44, h: ph * 0.36 };
    } else {
      const f = s.facade;
      rect = {
        x: (f.cx - f.bodyW / 2) * pw,
        y: f.eaveY * ph,
        w: f.bodyW * pw,
        h: (f.bodyBottom - f.eaveY) * ph,
      };
    }
    return {
      id: s.id || `t${idx}`,
      type: s.type,
      name: s.name || COURTYARD_TYPE_LABEL[s.type] || s.type,
      rect,
      enabled: true,
      facade: s.facade ? { ...s.facade } : undefined,
    };
  });
}

/**
 * 自动识别入口（供「自动识别主体」按钮调用）。
 * 当前对谐奇趣样本返回按屋顶颜色连通域校准的 6 主体框（精确），
 * 其它图返回通用中轴对称模板；后续可在此接入红/黄瓦连通域 + detectHall
 * 的像素级检测，失败时回退模板，保证始终可用。
 */
export function detectCourtyardSubjects(img, pixels, pw, ph, iw, ih) {
  const name = img && img.src ? String(img.src).split('/').pop() : '';
  return templateSubjectItemsFor(name, iw, ih, pw, ph);
}

/** 编辑器 item → 归一化 facade（裁剪框）。模板项直接用保存的 facade；手拖项按框推算 */
function facadeFromItem(item, pw, ph) {
  if (item.facade) return { ...item.facade };
  const r = item.rect;
  return {
    cx: (r.x + r.w / 2) / pw,
    bodyW: r.w / pw,
    // 手拖框通常把屋顶也框进去：取框高上 15% 作为屋檐檐口，其余为墙身
    eaveY: (r.y + r.h * 0.15) / ph,
    bodyBottom: (r.y + r.h) / ph,
  };
}

/** 由归一化 facade 推算该栋在院落坐标系里的摆放（中轴左右、前后、大小） */
function layoutForSubject(type, f) {
  const d = LAYOUT_DEF[type] || LAYOUT_DEF.hall;
  const cx = f.cx;
  const b = f.bodyBottom;
  const w = f.bodyW;
  let x = 0;
  if (type === 'pavilion' || type === 'corridor') {
    x = clampNum((cx - 0.5) * d.kx, -5.8, 5.8);
  } else if (type === 'fountain') {
    x = clampNum((cx - 0.5) * d.kx, -1.6, 1.6);
  }
  const z = clampNum(d.z + (b - d.bStd) * (type === 'fountain' ? 1.5 : 2.0), -3.4, 3.2);
  const scale = clampNum(d.scale * (w / d.wStd), 0.6, 1.75);
  return { x, z, scale, rotY: 0 };
}

/**
 * 编辑器 items（采样像素框 + 类型 + 保留状态）→ buildCourtyardGroup 的 subjects。
 * 仅保留 enabled 且框有效的主体；建筑项带 facade，喷泉为程序化主体。
 */
export function courtyardSubjectsFromRects(items, iw, ih, pw, ph) {
  const out = [];
  for (const it of items || []) {
    if (it.enabled === false) continue;
    if (!it.rect || it.rect.w < 12 || it.rect.h < 12) continue;
    const type = it.type || 'hall';
    if (type === 'fountain') {
      const f = {
        cx: (it.rect.x + it.rect.w / 2) / pw,
        bodyW: it.rect.w / pw,
        bodyBottom: (it.rect.y + it.rect.h) / ph,
      };
      out.push({
        id: it.id,
        name: it.name || COURTYARD_TYPE_LABEL.fountain,
        type: 'fountain',
        layout: layoutForSubject('fountain', f),
      });
      continue;
    }
    const f = facadeFromItem(it, pw, ph);
    out.push({
      id: it.id,
      name: it.name || COURTYARD_TYPE_LABEL[type] || type,
      type,
      facade: f,
      // 主楼腰檐位置按谐奇趣照片校准（skirtAt≈0.73 对准照片腰檐）
      params: type === 'hall' ? { skirtAt: 0.73 } : undefined,
      layout: layoutForSubject(type, f),
    });
  }
  return out;
}
