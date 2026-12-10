// Asset imports resolve to URLs inside the bundle (esbuild `file` loader,
// configured by @khepri-video/cli).
declare module '*.woff2' {
  const url: string;
  export default url;
}
declare module '*.woff' {
  const url: string;
  export default url;
}
declare module '*.ttf' {
  const url: string;
  export default url;
}
declare module '*.otf' {
  const url: string;
  export default url;
}
