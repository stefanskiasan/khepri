/**
 * 3D in the browser — Three.js and a glTF model, driven by Khepri's clock.
 *
 *   npx khepri render examples/three/video.ts --gl cpu -o three.mp4
 *
 * WebGL is off unless you ask for it: `--gl cpu` renders on SwiftShader
 * (identical pixels on machines of the same CPU type), `--gl gpu` on your graphics card
 * (faster; pixels may differ between GPUs).
 *
 * The scene is a pure function of time: every frame sets the camera, the
 * model's own animation (exported from Blender) and the objects from
 * `seconds`, then draws once. No requestAnimationFrame loop, no
 * THREE.Clock, no state carried from one frame to the next.
 */

import { z } from 'zod';
import { defineComposition, Easing, interpolate } from '@khepri-video/core';
import { mount } from '@khepri-video/vanilla';
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import ring from './ring.glb';

const composition = defineComposition({
  id: 'three-scene',
  schema: z.object({
    color: z.string().regex(/^#[0-9a-f]{6}$/i),
  }),
  defaultProps: { color: '#4aa3ff' },
  fps: 30,
  durationInFrames: 90,
  size: '16:9',
});

mount(composition, {
  async setup({ root, props, width, height }) {
    const renderer = new THREE.WebGLRenderer({
      antialias: true,
      // Khepri captures the canvas after each frame is drawn.
      preserveDrawingBuffer: true,
    });
    renderer.setPixelRatio(1);
    renderer.setSize(width, height, false);
    renderer.shadowMap.enabled = true;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.setClearColor('#0d1020');
    renderer.domElement.style.cssText = 'position:absolute;inset:0;width:100%;height:100%';
    root.append(renderer.domElement);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(40, width / height, 0.1, 100);
    // A generated studio environment, so metals have something to reflect.
    scene.environment = new THREE.PMREMGenerator(renderer).fromScene(new RoomEnvironment(), 0.04).texture;
    scene.environmentIntensity = 0.6;

    scene.add(new THREE.HemisphereLight('#bcd4ff', '#20140a', 0.9));
    const sun = new THREE.DirectionalLight('#ffffff', 2.6);
    sun.position.set(4, 8, 5);
    sun.castShadow = true;
    sun.shadow.mapSize.set(1024, 1024);
    scene.add(sun);

    // The model and its animation come from Blender (examples/blender).
    // setup may be async: the first frame waits until the model is loaded.
    const gltf = await new GLTFLoader().loadAsync(ring);
    const model = gltf.scene;
    model.position.set(-1.9, 1.5, 0);
    model.traverse((o) => {
      if (o instanceof THREE.Mesh) o.castShadow = true;
    });
    scene.add(model);
    const mixer = new THREE.AnimationMixer(model);
    for (const clip of gltf.animations) mixer.clipAction(clip).play();

    const knot = new THREE.Mesh(
      new THREE.TorusKnotGeometry(0.8, 0.26, 256, 48),
      new THREE.MeshStandardMaterial({ color: props.color, metalness: 0.6, roughness: 0.3 }),
    );
    knot.castShadow = true;
    knot.position.set(1.9, 1.5, 0);
    scene.add(knot);

    const floor = new THREE.Mesh(
      new THREE.PlaneGeometry(30, 30),
      new THREE.MeshStandardMaterial({ color: '#1c2238', roughness: 0.9 }),
    );
    floor.rotation.x = -Math.PI / 2;
    floor.receiveShadow = true;
    scene.add(floor);

    return { renderer, scene, camera, mixer, knot };
  },

  render({ state, seconds, progress }) {
    const { renderer, scene, camera, mixer, knot } = state;
    const orbit = interpolate(progress, [0, 1], [-0.5, 0.5], { easing: Easing.inOutCubic });
    camera.position.set(Math.sin(orbit) * 8, 3.4, Math.cos(orbit) * 8);
    camera.lookAt(0, 1.3, 0);
    // setTime jumps to an absolute time — never mixer.update(delta).
    mixer.setTime(seconds);
    knot.rotation.set(seconds * 0.7, seconds * 1.1, 0);
    renderer.render(scene, camera);
  },
});
