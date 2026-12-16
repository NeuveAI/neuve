/** The availability check and every VM operation must reach this host, even with a remote Docker context. */
export const localDocker = [
  "docker",
  "--host=unix:///var/run/docker.sock",
] as const;
