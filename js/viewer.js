import * as THREE from '../vendor/three.module.js';
import { OrbitControls } from '../vendor/OrbitControls.js';
import { disposeObject } from './relief-core.js';

/**
 * 轻量 three.js 查看器：轨道控制、自适应取景、截图
 */
export class Viewer {
  constructor(host) {
    this.host = host;

    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha: true,
      preserveDrawingBuffer: true,
      powerPreference: 'high-performance',
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.NeutralToneMapping;
    this.renderer.toneMappingExposure = 1.0;
    this.renderer.setClearColor(0x000000, 0);
    host.appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(42, 1, 0.01, 400);
    this.camera.position.set(0, 0.25, 4.4);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.09;
    this.controls.rotateSpeed = 0.85;
    this.controls.zoomSpeed = 0.9;
    this.controls.minDistance = 0.4;
    this.controls.maxDistance = 40;
    this.controls.autoRotateSpeed = 1.1;
    this.controls.target.set(0, 0, 0);

    this._buildLights();

    this.modelRoot = new THREE.Group();
    this.scene.add(this.modelRoot);

    this.model = null;
    this._radius = 1;
    this._center = new THREE.Vector3();

    this._ro = new ResizeObserver(() => this.resize());
    this._ro.observe(host);
    this.resize();

    this._animate = this._animate.bind(this);
    this._tick = this._tick.bind(this);
    this._lastRaf = 0;
    this._frame = requestAnimationFrame(this._animate);

    // 兜底渲染：某些环境（离屏/后台标签）rAF 不触发，用定时器保证拖拽能实时出图
    this._timer = setInterval(() => {
      if (performance.now() - this._lastRaf > 260) this._tick();
    }, 33);
  }

  _buildLights() {
    const hemi = new THREE.HemisphereLight(0xdfe9ff, 0x141a24, 1.5);
    this.scene.add(hemi);

    // 主光：左上斜射，最能体现浮雕起伏
    const key = new THREE.DirectionalLight(0xfff4e6, 2.4);
    key.position.set(-2.6, 3.2, 3.4);
    this.scene.add(key);

    // 补光
    const fill = new THREE.DirectionalLight(0x9dbcff, 0.85);
    fill.position.set(3.6, 0.4, 2.2);
    this.scene.add(fill);

    // 轮廓光
    const rim = new THREE.DirectionalLight(0xffffff, 1.1);
    rim.position.set(0.6, -1.8, -3.4);
    this.scene.add(rim);

    const ambient = new THREE.AmbientLight(0xffffff, 0.18);
    this.scene.add(ambient);
  }

  resize() {
    const w = this.host.clientWidth || 1;
    const h = this.host.clientHeight || 1;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  setModel(group) {
    if (this.model) {
      this.modelRoot.remove(this.model);
      disposeObject(this.model);
    }
    this.model = group;
    this.modelRoot.add(group);
    this.fit();
    this.renderOnce();
  }

  renderOnce() {
    this.renderer.render(this.scene, this.camera);
  }

  fit() {
    if (!this.model) return;
    const box = new THREE.Box3().setFromObject(this.model);
    if (box.isEmpty()) return;
    const sphere = box.getBoundingSphere(new THREE.Sphere());
    this._center.copy(sphere.center);

    const size = box.getSize(new THREE.Vector3());
    const halfW = Math.max(size.x / 2, 1e-3);
    const halfH = Math.max(size.y / 2, 1e-3);
    const halfD = size.z / 2;
    this._radius = Math.max(sphere.radius, 0.001);

    const vFov = THREE.MathUtils.degToRad(this.camera.fov);
    const aspect = Math.max(this.camera.aspect, 0.2);
    const hFov = 2 * Math.atan(Math.tan(vFov / 2) * aspect);
    const dist =
      Math.max(halfH / Math.tan(vFov / 2), halfW / Math.tan(hFov / 2)) * 1.3 + halfD;

    const dir = new THREE.Vector3(0.5, 0.28, 1).normalize();
    this.camera.near = Math.max(0.01, dist * 0.02);
    this.camera.far = dist * 12;
    this.camera.updateProjectionMatrix();
    this.camera.position.copy(this._center).addScaledVector(dir, dist);

    this.controls.target.copy(this._center);
    this.controls.minDistance = this._radius * 0.4;
    this.controls.maxDistance = this._radius * 8;
    this.controls.update();
    this.renderOnce();
  }

  setWireframe(on) {
    if (!this.model) return;
    this.model.traverse((c) => {
      if (c.isMesh) {
        const mats = Array.isArray(c.material) ? c.material : [c.material];
        for (const m of mats) m.wireframe = !!on;
      }
    });
  }

  setTexture(on) {
    if (!this.model) return;
    const white = new THREE.Color(0xffffff);
    this.model.traverse((c) => {
      if (!c.isMesh) return;
      const m = c.material;
      if (!m) return;
      if (!m.userData.baseColor) m.userData.baseColor = m.color.clone();
      if (!m.userData.baseMap && m.map) m.userData.baseMap = m.map;
      if (on && m.userData.baseMap) {
        m.map = m.userData.baseMap;
        m.color.copy(white);
      } else {
        m.map = null;
        m.color.copy(m.userData.baseColor);
      }
      m.needsUpdate = true;
    });
  }

  setAutoRotate(on) {
    this.controls.autoRotate = !!on;
  }

  snapshot(scale = 2, type = 'image/png') {
    const w = this.host.clientWidth || 1;
    const h = this.host.clientHeight || 1;
    const oldRatio = this.renderer.getPixelRatio();

    this.renderer.setPixelRatio(Math.min(scale, 3));
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.render(this.scene, this.camera);
    const dataUrl = this.renderer.domElement.toDataURL(type);

    this.renderer.setPixelRatio(oldRatio);
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.render(this.scene, this.camera);

    return dataUrl;
  }

  /** 临时把相机摆到指定方向（相对模型中心），执行 fn 后还原视角 */
  withView(dir, fn) {
    const cam = this.camera;
    const savedPos = cam.position.clone();
    const savedTarget = this.controls.target.clone();
    const dist = savedPos.distanceTo(savedTarget) || this._radius * 3;
    const d = new THREE.Vector3(dir[0], dir[1], dir[2]).normalize();

    cam.position.copy(savedTarget).addScaledVector(d, dist);
    cam.up.set(0, 1, 0);
    cam.lookAt(savedTarget);
    cam.updateMatrixWorld(true);
    this.renderOnce();

    let out;
    try {
      out = fn();
    } finally {
      cam.position.copy(savedPos);
      cam.lookAt(savedTarget);
      this.controls.target.copy(savedTarget);
      cam.updateMatrixWorld(true);
      this.renderOnce();
    }
    return out;
  }

  _tick() {
    if (document.hidden) return;
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
  }

  _animate() {
    this._lastRaf = performance.now();
    this._frame = requestAnimationFrame(this._animate);
    this._tick();
  }

  dispose() {
    cancelAnimationFrame(this._frame);
    clearInterval(this._timer);
    this._ro.disconnect();
    if (this.model) disposeObject(this.model);
    this.renderer.dispose();
  }
}