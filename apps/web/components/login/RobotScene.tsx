"use client";

import { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";

/**
 * Interactive 3D hero scene for the login page (desktop viewport only).
 * Model: RobotExpressive from the three.js examples (CC0).
 * Source: https://github.com/mrdoob/three.js/tree/dev/examples/models/gltf/RobotExpressive
 */
export default function RobotScene() {
  const mountRef = useRef<HTMLDivElement>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;

    let disposed = false;
    let rafId = 0;
    let waveTimer: number | null = null;
    let resizeObserver: ResizeObserver | null = null;

    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(38, 1, 0.1, 80);
    camera.position.set(0, 1.55, 7.8);
    camera.lookAt(0, 1.35, 0);

    const renderer = new THREE.WebGLRenderer({
      alpha: true,
      antialias: true,
      powerPreference: "high-performance",
    });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setClearColor(0x000000, 0);
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.05;
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.domElement.style.display = "block";
    renderer.domElement.style.width = "100%";
    renderer.domElement.style.height = "100%";
    mount.appendChild(renderer.domElement);

    // Studio reflections for the glossy robot shell.
    const pmrem = new THREE.PMREMGenerator(renderer);
    const envTexture = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    scene.environment = envTexture;
    scene.environmentIntensity = 0.75;

    // Lighting: obsidian studio with violet and cyan rim lights.
    scene.add(new THREE.AmbientLight(0x8892ff, 0.35));
    const keyLight = new THREE.DirectionalLight(0xffffff, 2.6);
    keyLight.position.set(4, 6, 5);
    scene.add(keyLight);

    const violetLight = new THREE.PointLight(0x8b5cf6, 70, 20, 2);
    violetLight.position.set(-3.6, 2.8, 3.2);
    scene.add(violetLight);

    const cyanLight = new THREE.PointLight(0x22d3ee, 70, 20, 2);
    cyanLight.position.set(3.8, 2.1, 3.0);
    scene.add(cyanLight);

    const rimLight = new THREE.PointLight(0x60a5fa, 45, 16, 2);
    rimLight.position.set(0, 1.2, -4.5);
    scene.add(rimLight);

    // ── Holo platform ──────────────────────────────────────────────────
    const platform = new THREE.Group();
    scene.add(platform);

    const glowCanvas = document.createElement("canvas");
    glowCanvas.width = glowCanvas.height = 256;
    const glowCtx = glowCanvas.getContext("2d");
    if (glowCtx) {
      const grad = glowCtx.createRadialGradient(128, 128, 0, 128, 128, 128);
      grad.addColorStop(0, "rgba(139, 92, 246, 0.55)");
      grad.addColorStop(0.45, "rgba(34, 211, 238, 0.16)");
      grad.addColorStop(1, "rgba(0, 0, 0, 0)");
      glowCtx.fillStyle = grad;
      glowCtx.fillRect(0, 0, 256, 256);
    }
    const glowTexture = new THREE.CanvasTexture(glowCanvas);
    const floorGlow = new THREE.Mesh(
      new THREE.PlaneGeometry(9, 9),
      new THREE.MeshBasicMaterial({
        map: glowTexture,
        transparent: true,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    floorGlow.rotation.x = -Math.PI / 2;
    floorGlow.position.y = -0.02;
    scene.add(floorGlow);

    const grid = new THREE.GridHelper(10, 26, 0x22d3ee, 0x5b21b6);
    const gridMaterials = Array.isArray(grid.material) ? grid.material : [grid.material];
    for (const material of gridMaterials) {
      material.transparent = true;
      material.opacity = 0.24;
      material.depthWrite = false;
    }
    platform.add(grid);

    const ringA = new THREE.Mesh(
      new THREE.RingGeometry(1.45, 1.5, 72),
      new THREE.MeshBasicMaterial({
        color: 0x22d3ee,
        side: THREE.DoubleSide,
        transparent: true,
        opacity: 0.6,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    ringA.rotation.x = -Math.PI / 2;
    ringA.position.y = 0.03;
    platform.add(ringA);

    const ringB = new THREE.Mesh(
      new THREE.RingGeometry(2.05, 2.09, 72),
      new THREE.MeshBasicMaterial({
        color: 0x8b5cf6,
        side: THREE.DoubleSide,
        transparent: true,
        opacity: 0.5,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    ringB.rotation.x = -Math.PI / 2;
    ringB.position.y = 0.03;
    platform.add(ringB);

    // ── Orbit rings + satellites ───────────────────────────────────────
    const orbitGroup = new THREE.Group();
    orbitGroup.position.y = 1.9;
    scene.add(orbitGroup);

    const orbitRing1 = new THREE.Mesh(
      new THREE.TorusGeometry(2.15, 0.012, 8, 96),
      new THREE.MeshBasicMaterial({
        color: 0x8b5cf6,
        transparent: true,
        opacity: 0.65,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    orbitRing1.rotation.x = Math.PI * 0.42;
    orbitRing1.rotation.y = Math.PI * 0.14;
    orbitGroup.add(orbitRing1);

    const orbitRing2 = new THREE.Mesh(
      new THREE.TorusGeometry(2.45, 0.008, 8, 96),
      new THREE.MeshBasicMaterial({
        color: 0x22d3ee,
        transparent: true,
        opacity: 0.45,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    orbitRing2.rotation.x = -Math.PI * 0.36;
    orbitRing2.rotation.y = -Math.PI * 0.2;
    orbitGroup.add(orbitRing2);

    const satMatCyan = new THREE.MeshBasicMaterial({ color: 0x67e8f9 });
    const satMatViolet = new THREE.MeshBasicMaterial({ color: 0xc4b5fd });
    const sat1 = new THREE.Mesh(new THREE.SphereGeometry(0.055, 16, 16), satMatCyan);
    const sat2 = new THREE.Mesh(new THREE.SphereGeometry(0.045, 16, 16), satMatViolet);
    orbitGroup.add(sat1, sat2);

    // ── Floating particles ─────────────────────────────────────────────
    const particleCount = 150;
    const positions = new Float32Array(particleCount * 3);
    for (let i = 0; i < particleCount; i++) {
      positions[i * 3] = (Math.random() - 0.5) * 9;
      positions[i * 3 + 1] = 0.2 + Math.random() * 5.2;
      positions[i * 3 + 2] = (Math.random() - 0.5) * 6;
    }
    const particleGeo = new THREE.BufferGeometry();
    particleGeo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    const particles = new THREE.Points(
      particleGeo,
      new THREE.PointsMaterial({
        color: 0x7dd3fc,
        size: 0.04,
        transparent: true,
        opacity: 0.7,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    scene.add(particles);

    // ── Robot ──────────────────────────────────────────────────────────
    const robotPivot = new THREE.Group();
    scene.add(robotPivot);

    let mixer: THREE.AnimationMixer | null = null;
    let modelReady = false;
    let reveal = 0;

    const loader = new GLTFLoader();
    loader.load(
      "/models/robot-expressive.glb",
      (gltf) => {
        if (disposed) return;

        const model = gltf.scene;
        model.traverse((obj) => {
          const mesh = obj as THREE.Mesh;
          if (mesh.isMesh) {
            const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
            for (const material of materials) {
              const standard = material as THREE.MeshStandardMaterial;
              if (standard.isMeshStandardMaterial) {
                standard.envMapIntensity = 1.1;
                standard.needsUpdate = true;
              }
            }
            mesh.frustumCulled = false;
          }
        });

        // Fit to the scene: target height ~3.25 units, feet on the platform.
        model.updateMatrixWorld(true);
        const bounds = new THREE.Box3().setFromObject(model);
        const size = bounds.getSize(new THREE.Vector3());
        const fitScale = 3.25 / Math.max(size.y, 0.01);
        model.scale.setScalar(fitScale);
        model.updateMatrixWorld(true);
        bounds.setFromObject(model);
        model.position.x = -(bounds.min.x + bounds.max.x) / 2;
        model.position.z = -(bounds.min.z + bounds.max.z) / 2;
        model.position.y = -bounds.min.y;

        robotPivot.position.y = 0.02;
        robotPivot.add(model);

        mixer = new THREE.AnimationMixer(model);
        const clips = new Map(gltf.animations.map((clip) => [clip.name, clip]));
        const idleClip = clips.get("Idle") ?? gltf.animations[0];
        const waveClip = clips.get("Wave");

        let idleAction: THREE.AnimationAction | null = null;
        if (idleClip) {
          idleAction = mixer.clipAction(idleClip);
          idleAction.play();
        }

        if (waveClip && idleAction) {
          const waveAction = mixer.clipAction(waveClip);
          waveAction.setLoop(THREE.LoopOnce, 1);
          waveAction.clampWhenFinished = true;

          mixer.addEventListener("finished", (event) => {
            if (event.action === waveAction && idleAction) {
              idleAction.reset().fadeIn(0.4).play();
              waveAction.fadeOut(0.4);
            }
          });

          const scheduleWave = () => {
            if (disposed || reduceMotion) return;
            waveTimer = window.setTimeout(() => {
              if (!mixer || !idleAction || disposed) return;
              idleAction.fadeOut(0.35);
              waveAction.reset().fadeIn(0.35).play();
              scheduleWave();
            }, 6500);
          };
          scheduleWave();
        }

        modelReady = true;
        if (reduceMotion) {
          reveal = 1;
          robotPivot.scale.setScalar(1);
          renderer.render(scene, camera);
        }
        setReady(true);
      },
      undefined,
      (err) => {
        // Keep the page usable if the model fails to load.
        console.warn("[login] 3D model failed to load:", err);
      },
    );

    // ── Pointer interaction ────────────────────────────────────────────
    let targetX = 0;
    let targetY = 0;
    let pointerX = 0;
    let pointerY = 0;
    const onPointerMove = (ev: PointerEvent) => {
      targetX = (ev.clientX / window.innerWidth) * 2 - 1;
      targetY = (ev.clientY / window.innerHeight) * 2 - 1;
    };
    window.addEventListener("pointermove", onPointerMove, { passive: true });

    const resize = () => {
      const w = mount.clientWidth || 1;
      const h = mount.clientHeight || 1;
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h, false);
      if (reduceMotion) renderer.render(scene, camera);
    };
    resize();
    resizeObserver = new ResizeObserver(resize);
    resizeObserver.observe(mount);

    const timer = new THREE.Timer();
    const loop = () => {
      rafId = requestAnimationFrame(loop);
      timer.update();
      const dt = Math.min(timer.getDelta(), 0.05);
      const t = timer.getElapsed();

      pointerX += (targetX - pointerX) * 0.05;
      pointerY += (targetY - pointerY) * 0.05;

      if (modelReady) {
        reveal = Math.min(1, reveal + dt * 1.8);
        const eased = 1 - Math.pow(1 - reveal, 3);
        robotPivot.scale.setScalar(eased);
        robotPivot.position.y = 0.02 + Math.sin(t * 1.5) * 0.05;
        robotPivot.rotation.y = pointerX * 0.38 + Math.sin(t * 0.4) * 0.05;
        robotPivot.rotation.x = pointerY * 0.07;
      }

      mixer?.update(dt);

      camera.position.x = pointerX * 0.4;
      camera.position.y = 1.55 - pointerY * 0.22;
      camera.lookAt(0, 1.35, 0);

      orbitGroup.rotation.y = t * 0.22;
      orbitGroup.rotation.x = Math.sin(t * 0.3) * 0.08;

      sat1.position.set(Math.cos(t * 1.0) * 2.15, Math.sin(t * 1.7) * 0.18, Math.sin(t * 1.0) * 2.15);
      sat2.position.set(Math.cos(-t * 0.75 + 2.1) * 2.45, Math.cos(t * 1.3) * 0.2, Math.sin(-t * 0.75 + 2.1) * 2.45);

      particles.rotation.y = t * 0.035;
      particles.position.y = Math.sin(t * 0.6) * 0.07;

      floorGlow.material.opacity = 0.85 + Math.sin(t * 1.2) * 0.12;

      renderer.render(scene, camera);
    };

    if (!reduceMotion) {
      rafId = requestAnimationFrame(loop);
    }

    return () => {
      disposed = true;
      cancelAnimationFrame(rafId);
      if (waveTimer) clearTimeout(waveTimer);
      resizeObserver?.disconnect();
      window.removeEventListener("pointermove", onPointerMove);
      scene.traverse((obj) => {
        const mesh = obj as THREE.Mesh;
        if (mesh.geometry) mesh.geometry.dispose();
        if (mesh.material) {
          const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
          materials.forEach((material) => material.dispose());
        }
      });
      envTexture.dispose();
      pmrem.dispose();
      renderer.dispose();
      renderer.domElement.remove();
    };
  }, []);

  return (
    <div className="absolute inset-0" aria-hidden="true">
      <div ref={mountRef} className="pointer-events-none absolute inset-0" />
      {!ready && (
        <div className="pointer-events-none absolute inset-x-0 bottom-8 flex justify-center">
          <div className="inline-flex items-center gap-2.5 rounded-full border border-white/10 bg-black/30 px-4 py-2 font-mono text-[10px] uppercase tracking-[0.18em] text-cyan-200/70 backdrop-blur-md">
            <span className="spinner-gradient h-3 w-3" />
            Booting agents
          </div>
        </div>
      )}
    </div>
  );
}
