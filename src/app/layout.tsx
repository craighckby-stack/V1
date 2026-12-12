import type { Metadata } from "next";
import { GeistSans } from "geist/font/sans";
import { GeistMono } from "geist/font/mono";
import "./globals.css";
import { Toaster } from "@/components/ui/toaster";

export const metadata: Metadata = {
  title: "LOOP",
  description:
    "A program that rewrites its own code, fails, remembers why, and never makes the same mistake twice.",
  keywords: [
    "autonomous self-improvement",
    "self-enhancing loop",
    "LLM refactoring",
    "self-modifying system",
    "z-ai-web-dev-sdk",
    "TypeScript Compiler API",
    "characterization tests",
    "ratchet",
    "GitHub audit trail",
    "Next.js",
  ],
  authors: [{ name: "craighckby-stack" }],
  icons: {
    icon: "https://z-cdn.chatglm.cn/z-ai/static/logo.svg",
  },
};

type RootLayoutProps = {
  children: React.ReactNode;
};

const isRootLayoutChildrenPresent = (props: RootLayoutProps): props is RootLayoutProps & { children: React.ReactNode } => {
  return !!props.children;
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  if (!isRootLayoutChildrenPresent({ children })) {
    throw new Error(
      "RootLayout: children prop is required. This indicates a missing page component in the Next.js routing structure."
    );
  }

  return (
    <html lang="en" className="dark" suppressHydrationWarning>
      <body
        className={`${GeistSans.variable} ${GeistMono.variable} antialiased bg-background text-foreground`}
      >
        {children}
        <Toaster />
      </body>
    </html>
  );
}