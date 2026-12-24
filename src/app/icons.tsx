const paths = {
  pull: "M6 8v8M3 5a3 3 0 1 0 6 0 3 3 0 1 0-6 0M3 19a3 3 0 1 0 6 0 3 3 0 1 0-6 0M15 19a3 3 0 1 0 6 0 3 3 0 1 0-6 0M18 16V9a4 4 0 0 0-4-4h-2m3-3-3 3 3 3",
  repo: "M5 19V5a2 2 0 0 1 2-2h12v18H7a2 2 0 1 1 0-4h12M9 7h6",
  log: "M9 5h12M9 12h12M9 19h12M3 5h1M3 12h1M3 19h1",
  chart: "M4 19V9m8 10V4m8 15v-6M2 22h20",
  refresh: "M20 11a8 8 0 1 0-2 6M20 4v7h-7",
  external: "M14 4h6v6m0-6-10 10M10 5H5a1 1 0 0 0-1 1v13a1 1 0 0 0 1 1h13a1 1 0 0 0 1-1v-5",
  branch: "M6 3v12m-3 3a3 3 0 1 0 6 0 3 3 0 1 0-6 0M15 6a3 3 0 1 0 6 0 3 3 0 1 0-6 0M18 9q0 8-9 8",
  commit: "M2 12h5m10 0h5M7 12a5 5 0 1 0 10 0 5 5 0 1 0-10 0",
  check: "m5 12 4 4L19 6",
  cross: "m6 6 12 12M6 18 18 6",
  lock: "M7 10V7a5 5 0 0 1 10 0v3M6 10h12a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2M12 14v3",
  clock: "M3 12a9 9 0 1 0 18 0 9 9 0 1 0-18 0M12 7v5l3 2",
  menu: "M3 5h18M3 12h18M3 19h18",
  right: "m9 5 7 7-7 7",
  arrow: "M4 12h16m-6-6 6 6-6 6",
  user: "M8 7a4 4 0 1 0 8 0 4 4 0 1 0-8 0M4 21v-2a6 6 0 0 1 6-6h4a6 6 0 0 1 6 6v2",
  database: "M4 6a8 3 0 1 0 16 0 8 3 0 1 0-16 0M4 6v12a8 3 0 0 0 16 0V6M4 12a8 3 0 0 0 16 0",
  layers: "m2 7 10-5 10 5-10 5zM2 12l10 5 10-5M2 17l10 5 10-5",
};
export function Icon({ name, size = 17 }: { name: keyof typeof paths; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={paths[name]} />
    </svg>
  );
}

export function Brand() {
  return (
    <div className="brand">
      <svg width="31" height="32" viewBox="0 0 32 32" fill="none" aria-hidden="true">
        <path fill="#6ee7c7" d="M2 28V9L16 2l14 7v19h-6V12l-8-4-8 4v16z" />
        <path fill="white" d="M12 29V14l8-4v15z" />
      </svg>
      Limpid Gate
    </div>
  );
}
