// Self-hosted fonts (replace next/font/google): Roboto body, Inter headings,
// Vazirmatn for Farsi/RTL. Every weight the UI uses (font-medium 500,
// font-semibold 600, font-bold 700, font-extrabold 800) is loaded for the
// faces that set it: without Vazirmatn 500/600 every RTL label and heading
// fell back to 400 and looked lighter than the same screen in English.
import "@fontsource/roboto/400.css";
import "@fontsource/roboto/500.css";
import "@fontsource/roboto/700.css";
import "@fontsource/inter/400.css";
import "@fontsource/inter/500.css";
import "@fontsource/inter/600.css";
import "@fontsource/inter/700.css";
import "@fontsource/inter/800.css";
import "@fontsource/vazirmatn/400.css";
import "@fontsource/vazirmatn/500.css";
import "@fontsource/vazirmatn/600.css";
import "@fontsource/vazirmatn/700.css";
import "@fontsource/vazirmatn/800.css";
import "./styles/globals.css";

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { installAsciiDigits } from "./lib/ascii-digits";

// Persian/Arabic-Indic digits typed into any numeric field become ASCII.
installAsciiDigits();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
