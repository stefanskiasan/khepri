import { gsap } from 'gsap';

// Khepri drives GSAP's global timeline with film time.
window.gsap = gsap;

gsap.timeline()
  .from('.title', { x: -200, opacity: 0, duration: 0.9, ease: 'back.out(1.6)' })
  .from('.subtitle', { y: 40, opacity: 0, duration: 0.6, ease: 'power2.out' }, '-=0.4')
  .from('.card', { scale: 0.5, rotation: 8, opacity: 0, duration: 0.8, ease: 'power3.out' }, 2)
  .to('.title', { y: -120, scale: 0.8, transformOrigin: 'left center', duration: 0.8, ease: 'power2.inOut' }, 2);
gsap.to('.sun', { rotation: 360, duration: 6, ease: 'none' });

declare global {
  interface Window { gsap?: unknown }
}
