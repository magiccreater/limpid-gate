import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "Limpid Gate",
  description: "Fresh, independent proof before AI-written code merges.",
};

// React streams late content into hidden elements and reveals it with a script.
// Without JavaScript, show that content and drop the loading message it replaces.
// Tailwind hides [hidden] with a layered !important, which only an earlier layer can override.
const noScriptCss = `@layer theme {
  div[hidden][id^="S:"] { display: block !important; }
  .streamFallback:has(~ div[id^="S:"]) { display: none !important; }
}`;

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html
      lang="en"
      className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}
    >
      <body className="min-h-full flex flex-col">
        <noscript>
          <style dangerouslySetInnerHTML={{ __html: noScriptCss }} />
        </noscript>
        {children}
      </body>
    </html>
  );
}
