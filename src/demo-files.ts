// Every file under demo/<scenario>/, bundled as text at build time by Vite.
// Keys look like "../demo/k8s-cordoned-node/01-cluster-health-red.json".
export const DEMO_FILES = import.meta.glob<string>("../demo/*/*", {
  query: "?raw",
  import: "default",
  eager: true
});
