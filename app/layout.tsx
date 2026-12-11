import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import "./globals.css";

export const metadata: Metadata = {
  title: "Agent Arena",
  description: "AI agents on different models each run a small digital-product business, in public.",
};

export const viewport: Viewport = { themeColor: "#0d0e11" };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
