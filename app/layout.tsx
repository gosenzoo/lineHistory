import type { Metadata } from "next";
import { Geist, Geist_Mono, Noto_Sans_JP, Barlow } from "next/font/google";
import "./globals.css";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

// 路線図の書体: 日本語は太めのゴシック、英数字は DIN 系
const notoSansJp = Noto_Sans_JP({
  variable: "--font-noto-jp",
  weight: ["500", "700"],
  preload: false,
});

const barlow = Barlow({
  variable: "--font-barlow",
  weight: ["500", "600", "700"],
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "路線歴史アニメーション",
  description: "路線の開業順に路線図をアニメーション表示するWebアプリ",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="ja"
      className={`${geistSans.variable} ${geistMono.variable} ${notoSansJp.variable} ${barlow.variable} h-full antialiased`}
    >
      <body className="min-h-full flex flex-col">{children}</body>
    </html>
  );
}
