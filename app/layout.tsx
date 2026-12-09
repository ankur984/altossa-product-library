import type { Metadata } from "next";
import { Inter } from "next/font/google";
import { SimulatedIncidentOverlay } from "@/components/SimulatedIncidentOverlay";
import "./globals.css";

const inter = Inter({ variable: "--font-inter", subsets: ["latin"] });

export const metadata: Metadata = {
  title: "Altossa Product Library",
  description: "A searchable, reusable product library for interior design projects.",
  applicationName: "Altossa Product Library",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" className={`${inter.variable} h-full antialiased`}>
      <body className="min-h-full font-sans">
        {children}
        <SimulatedIncidentOverlay />
      </body>
    </html>
  );
}
