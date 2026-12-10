// `import url from './x.worker.ts?worker'` — the khepri bundler builds the
// worker as its own script and gives you its URL.
declare module '*?worker' {
  const url: string;
  export default url;
}
