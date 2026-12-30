"use client";

import ErrorPage from "./error";
import "./globals.css";

// Replaces the root layout when the layout itself fails, so it needs its own document.
export default function GlobalError(props: { error: unknown; retry: () => void }) {
  return (
    <html lang="en">
      <body>
        <title>Limpid Gate</title>
        <ErrorPage {...props} />
      </body>
    </html>
  );
}
