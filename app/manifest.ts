import type { MetadataRoute } from "next";

export default function manifest(): MetadataRoute.Manifest {
  return {
    id: "/",
    name: "TagesPilot – Dein Tag. Klar im Blick.",
    short_name: "TagesPilot",
    description:
      "Aufgaben und ein sicherer Mock-WebUntis-Stundenplan in einer ruhigen Tagesansicht.",
    start_url: "/",
    scope: "/",
    display: "standalone",
    orientation: "any",
    background_color: "#F4F2ED",
    theme_color: "#146B4E",
    lang: "de-DE",
    categories: ["education", "productivity"],
    icons: [
      {
        src: "/tagespilot-icon-192.png",
        sizes: "192x192",
        type: "image/png",
        purpose: "any",
      },
      {
        src: "/tagespilot-icon-512.png",
        sizes: "512x512",
        type: "image/png",
        purpose: "maskable",
      },
      {
        src: "/tagespilot-icon.svg",
        sizes: "any",
        type: "image/svg+xml",
        purpose: "any",
      },
      {
        src: "/tagespilot-icon-maskable.svg",
        sizes: "any",
        type: "image/svg+xml",
        purpose: "maskable",
      },
    ],
    shortcuts: [
      {
        name: "Heute öffnen",
        short_name: "Heute",
        url: "/",
        icons: [{ src: "/tagespilot-icon-192.png", sizes: "192x192" }],
      },
    ],
  };
}
